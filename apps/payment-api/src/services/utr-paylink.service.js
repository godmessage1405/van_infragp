import { toRupeesString } from '@youpi/common';
import { deriveInternalServiceToken } from '@youpi/common';
import {
  evaluateUtrClaim,
  normalizeUtr,
  payModeFor,
  buildUpiUri,
  DEFAULT_QR_MAX_PAISE
} from '@youpi/core';
import { chargeInfravanWalletForPayment } from './infravan-wallet.service.js';

/**
 * UTR Payment Links ("paylinks").
 *
 * A paylink is a payment_sessions row with method = 'UPI_UTR'. It never enters the
 * single-slot queue / timers / amount-only attribution engine (those only look at
 * ACTIVE / PROCESSING / PARTIALLY_PAID sessions of method UPI). Lifecycle:
 *
 *   AWAITING_UTR --(customer submits UTR)--> UTR_VERIFYING --(trusted Gmail credit alert)--> SUCCESS | PARTIAL
 *                                                 |--(not found within window)--> AWAITING_UTR (claim NOT_FOUND, may retry)
 *                                                 |--(UTR already used)---------> AWAITING_UTR (claim DUPLICATE)
 *   PARTIAL --(customer taps "Pay Remaining")--> child paylink for the remaining amount
 *
 * Every SUCCESS / PARTIAL is pushed to the merchant webhook (HMAC-SHA256, X-Gateway-Signature).
 */

export const PAYLINK_METHOD = 'UPI_UTR';
export const PaylinkStatus = Object.freeze({
  AWAITING_UTR: 'AWAITING_UTR',
  UTR_VERIFYING: 'UTR_VERIFYING',
  SUCCESS: 'SUCCESS',
  PARTIAL: 'PARTIAL',
  EXPIRED: 'EXPIRED'
});

const envNum = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

export function paylinkConfig() {
  return {
    qrMaxPaise: Math.round(envNum('UTR_QR_MAX_AMOUNT', DEFAULT_QR_MAX_PAISE / 100) * 100),
    verifyWindowMs: envNum('UTR_VERIFY_WINDOW_MS', 15 * 60 * 1000),
    verifyIntervalMs: envNum('UTR_VERIFY_INTERVAL_MS', 8000),
    requireEmailAuth: String(process.env.UTR_REQUIRE_EMAIL_AUTH ?? 'true').toLowerCase() !== 'false',
    lookbackDays: envNum('UTR_EMAIL_LOOKBACK_DAYS', 3),
    linkTtlMs: envNum('PAYLINK_TTL_HOURS', 72) * 3600 * 1000,
    maxClaimsPerHour: envNum('PAYLINK_MAX_UTR_SUBMISSIONS_PER_HOUR', 10)
  };
}

/**
 * Default Gmail lookup: asks the local gmail-observer (which reads the merchant inbox via the
 * Gmail API) for messages containing the UTR. Never uses the public observation-ingest endpoint,
 * so injected "observations" can not verify a claim.
 */
export function createGmailObserverLookup(options = {}) {
  const baseUrl = options.baseUrl || process.env.GMAIL_OBSERVER_INTERNAL_URL || `http://127.0.0.1:${process.env.GMAIL_OBSERVER_PORT || 6003}`;
  return async ({ utr, senders, newerThanDays }) => {
    const res = await fetch(`${baseUrl}/api/internal/utr-lookup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Token': deriveInternalServiceToken('gmail-utr-lookup')
      },
      body: JSON.stringify({ utr, senders, newerThanDays }),
      signal: AbortSignal.timeout(20000)
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`GMAIL_LOOKUP_HTTP_${res.status}${text ? `: ${text.slice(0, 120)}` : ''}`);
    }
    return res.json();
  };
}

export class UtrPaylinkService {
  /**
   * @param {{
   *   db: any, sessionRepo: any, merchantRepo: any, accountRepo: any, auditRepo?: any,
   *   trustedSenderRepo: any, utrClaimRepo: any, webhookEngine: any, server?: any,
   *   gmailLookup?: (q: { utr: string, senders: string[], newerThanDays: number }) => Promise<{ configured?: boolean, emails: any[] }>,
   *   config?: Partial<ReturnType<typeof paylinkConfig>>,
   *   now?: () => number
   * }} deps
   */
  constructor(deps) {
    Object.assign(this, deps);
    this.config = { ...paylinkConfig(), ...(deps.config || {}) };
    this.gmailLookup = deps.gmailLookup || createGmailObserverLookup();
    this.now = deps.now || (() => Date.now());
    this.inFlight = new Set();
    this.timer = null;
  }

  // ---------------------------------------------------------------- creation

  /**
   * Creates a paylink. Idempotent per (merchant, orderId): a non-terminal existing link is returned.
   */
  createLink({ merchant, orderId, amountPaise, metadata = {}, returnUrl = null, customer = null, description = null, parentLinkId = null, rootOrderId = null, rootCreatedAt = null, sequence = 1 }) {
    const amt = Number(amountPaise);
    if (!Number.isSafeInteger(amt) || amt <= 0) throw httpError(400, 'INVALID_AMOUNT');
    if (!orderId || String(orderId).length > 120) throw httpError(400, 'INVALID_ORDER_ID');

    const existing = this.sessionRepo.findByOrderId(merchant.id, String(orderId));
    if (existing) {
      if (existing.method !== PAYLINK_METHOD) throw httpError(409, 'ORDER_ID_IN_USE');
      if (Number(existing.amountPaise) !== amt) throw httpError(409, 'ORDER_ID_AMOUNT_MISMATCH');
      return { link: existing, created: false };
    }

    const account = this.accountRepo.findActiveForMerchant(merchant.id);
    if (!account) throw httpError(500, 'NO_ACTIVE_UPI_ACCOUNT');

    const safeReturn = returnUrl && /^https?:\/\//i.test(String(returnUrl)) ? String(returnUrl).slice(0, 500) : null;
    const link = this.sessionRepo.create({
      merchantId: merchant.id,
      receivingAccountId: account.id,
      orderId: String(orderId),
      amountPaise: amt,
      currency: 'INR',
      method: PAYLINK_METHOD,
      status: PaylinkStatus.AWAITING_UTR,
      returnUrl: safeReturn,
      metadata: {
        ...(metadata && typeof metadata === 'object' ? metadata : {}),
        paylink: {
          vpa: account.upiId,
          payeeName: account.payeeName || merchant.businessName,
          description: description ? String(description).slice(0, 80) : null,
          customerName: customer?.name ? String(customer.name).slice(0, 80) : null,
          parentLinkId,
          rootOrderId: rootOrderId || String(orderId),
          sequence,
          rootCreatedAt: rootCreatedAt || new Date(this.now()).toISOString(),
          expiresAt: new Date(this.now() + this.config.linkTtlMs).toISOString()
        }
      }
    });
    this.audit(merchant.id, link.id, 'PAYLINK_CREATED', { orderId, amountPaise: amt, parentLinkId });
    return { link, created: true };
  }

  /** Creates (or returns) the child link for the remaining amount of a PARTIAL link. */
  createRemainingLink(linkId) {
    const link = this.requireLink(linkId);
    if (link.status !== PaylinkStatus.PARTIAL) throw httpError(409, 'LINK_NOT_PARTIAL');
    const result = link.metadata?.paylinkResult || {};
    const remaining = Number(result.remainingPaise || 0);
    if (remaining <= 0) throw httpError(409, 'NOTHING_REMAINING');

    const childId = link.metadata?.paylink?.childLinkId;
    if (childId) {
      const child = this.sessionRepo.findById(childId);
      if (child) return { link: child, created: false };
    }
    const merchant = this.merchantRepo.findById(link.merchantId);
    const { paylink, paylinkResult, ...merchantMeta } = link.metadata || {};
    const seq = Number(paylink?.sequence || 1) + 1;
    const root = paylink?.rootOrderId || link.orderId;
    const { link: child } = this.createLink({
      merchant,
      orderId: `${root}-P${seq}`,
      amountPaise: remaining,
      metadata: merchantMeta,
      returnUrl: link.returnUrl,
      customer: paylink?.customerName ? { name: paylink.customerName } : null,
      description: paylink?.description,
      parentLinkId: link.id,
      rootOrderId: root,
      rootCreatedAt: paylink?.rootCreatedAt || link.createdAt.toISOString(),
      sequence: seq
    });
    this.patchMetadata(link.id, (m) => ({ ...m, paylink: { ...(m.paylink || {}), childLinkId: child.id } }));
    return { link: child, created: true };
  }

  // ---------------------------------------------------------------- public state

  publicState(linkId) {
    const link = this.requireLink(linkId);
    const merchant = this.merchantRepo.findById(link.merchantId);
    const pl = link.metadata?.paylink || {};
    const result = link.metadata?.paylinkResult || null;
    const claim = this.utrClaimRepo.latestForSession(link.id);
    const amountPaise = Number(link.amountPaise);
    const mode = payModeFor(amountPaise, this.config.qrMaxPaise);
    const expired = pl.expiresAt && new Date(pl.expiresAt).getTime() < this.now() && link.status === PaylinkStatus.AWAITING_UTR;

    return {
      id: link.id,
      orderId: link.orderId,
      merchantName: merchant?.businessName || pl.payeeName || 'Merchant',
      description: pl.description || null,
      customerName: pl.customerName || null,
      amount: toRupeesString(BigInt(amountPaise)),
      amountPaise,
      currency: 'INR',
      vpa: pl.vpa,
      payeeName: pl.payeeName,
      mode,
      qrMaxAmount: toRupeesString(BigInt(this.config.qrMaxPaise)),
      upiUri: buildUpiUri({ vpa: pl.vpa, payeeName: pl.payeeName, amountPaise, note: link.orderId }),
      upiAppUri: buildUpiUri({ vpa: pl.vpa, payeeName: pl.payeeName, includeAmount: false }),
      status: expired ? PaylinkStatus.EXPIRED : link.status,
      paidPaise: result ? Number(result.amountReceivedPaise) : 0,
      paidAmount: result ? toRupeesString(BigInt(result.amountReceivedPaise)) : null,
      remainingPaise: result ? Number(result.remainingPaise) : amountPaise,
      remainingAmount: toRupeesString(BigInt(result ? Number(result.remainingPaise) || 0 : amountPaise)),
      utr: result?.utr || null,
      completedAt: link.completedAt ? link.completedAt.toISOString() : null,
      childLinkId: pl.childLinkId || null,
      parentLinkId: pl.parentLinkId || null,
      returnUrl: link.returnUrl || null,
      claim: claim ? {
        status: claim.status,
        reason: claim.reason,
        utrMasked: `********${claim.utr.slice(-4)}`,
        createdAt: claim.createdAt,
        expiresAt: claim.expiresAt
      } : null
    };
  }

  // ---------------------------------------------------------------- UTR submission

  submitUtr(linkId, rawUtr, { clientIp = null } = {}) {
    const link = this.requireLink(linkId);
    const utr = normalizeUtr(rawUtr);
    if (!utr) throw httpError(400, 'INVALID_UTR', 'UTR must be exactly 12 digits.');

    if (link.status === PaylinkStatus.SUCCESS) throw httpError(409, 'ALREADY_PAID');
    if (link.status === PaylinkStatus.PARTIAL) throw httpError(409, 'ALREADY_PARTIAL', 'Use "Pay Remaining Amount" for the balance.');
    const pl = link.metadata?.paylink || {};
    if (pl.expiresAt && new Date(pl.expiresAt).getTime() < this.now()) throw httpError(410, 'LINK_EXPIRED');

    const pending = this.utrClaimRepo.pendingForSession(link.id);
    if (pending) {
      if (pending.utr === utr) return { claim: pending, link: this.sessionRepo.findById(link.id) };
      throw httpError(409, 'VERIFICATION_IN_PROGRESS');
    }

    const hourAgo = new Date(this.now() - 3600 * 1000).toISOString();
    if (this.utrClaimRepo.countRecentForSession(link.id, hourAgo) >= this.config.maxClaimsPerHour) {
      throw httpError(429, 'TOO_MANY_ATTEMPTS');
    }

    if (this.isUtrConsumed(utr, link.id)) {
      this.audit(link.merchantId, link.id, 'UTR_DUPLICATE_REJECTED', { utrLast4: utr.slice(-4) });
      throw httpError(409, 'UTR_ALREADY_USED', 'This UTR has already been used for another payment.');
    }

    let claim;
    try {
      claim = this.db.transaction(() => {
        const c = this.utrClaimRepo.create({
          merchantId: link.merchantId,
          paymentSessionId: link.id,
          utr,
          expiresAt: new Date(this.now() + this.config.verifyWindowMs).toISOString(),
          clientIp
        });
        this.db.execute(
          "UPDATE payment_sessions SET status = ?, processing_started_at = ?, updated_at = ? WHERE id = ? AND status = ?",
          [PaylinkStatus.UTR_VERIFYING, new Date(this.now()).toISOString(), new Date().toISOString(), link.id, PaylinkStatus.AWAITING_UTR]
        );
        return c;
      });
    } catch (err) {
      if (err.message === 'UTR_ALREADY_USED') throw httpError(409, 'UTR_ALREADY_USED', 'This UTR has already been used for another payment.');
      throw err;
    }
    this.audit(link.merchantId, link.id, 'UTR_SUBMITTED', { claimId: claim.id, utrLast4: utr.slice(-4) });
    // Kick off the first verification right away (non-blocking).
    setImmediate(() => { this.verifyClaim(claim.id).catch(() => {}); });
    return { claim, link: this.sessionRepo.findById(link.id) };
  }

  /** UTR already consumed by a verified claim or a completed legacy session. */
  isUtrConsumed(utr, exceptSessionId = null) {
    const blocking = this.utrClaimRepo.findBlockingClaim(utr);
    if (blocking && blocking.paymentSessionId !== exceptSessionId) return true;
    if (blocking && blocking.status === 'VERIFIED') return true;
    const legacy = this.db.queryOne(`
      SELECT id FROM payment_sessions
      WHERE id != ? AND status IN ('SUCCESS', 'PARTIALLY_PAID', 'PARTIAL')
        AND (utr = ? OR json_extract(metadata, '$.attributedUtr') = ? OR json_extract(metadata, '$.submittedUtr') = ?)
      LIMIT 1
    `, [exceptSessionId || '', utr, utr, utr]);
    return Boolean(legacy);
  }

  // ---------------------------------------------------------------- verification

  async verifyClaim(claimId) {
    if (this.inFlight.has(claimId)) return { skipped: true };
    this.inFlight.add(claimId);
    try {
      const claim = this.utrClaimRepo.findById(claimId);
      if (!claim || claim.status !== 'PENDING') return { skipped: true };
      const link = this.sessionRepo.findById(claim.paymentSessionId);
      if (!link) return { skipped: true };

      const trusted = this.trustedSenderRepo.emails(link.merchantId);
      if (trusted.length === 0) {
        return this.retryOrGiveUp(claim, link, 'NO_TRUSTED_SENDERS_CONFIGURED');
      }

      let lookup;
      try {
        lookup = await this.gmailLookup({ utr: claim.utr, senders: trusted, newerThanDays: this.config.lookbackDays });
      } catch (err) {
        return this.retryOrGiveUp(claim, link, 'GMAIL_LOOKUP_FAILED');
      }
      if (lookup && lookup.configured === false) {
        return this.retryOrGiveUp(claim, link, 'GMAIL_NOT_CONNECTED');
      }

      const verdict = evaluateUtrClaim({
        utr: claim.utr,
        expectedPaise: Number(link.amountPaise),
        // Child links (Pay Remaining) accept credits made after the ROOT link was created.
        linkCreatedAt: link.metadata?.paylink?.rootCreatedAt || link.createdAt,
        emails: Array.isArray(lookup?.emails) ? lookup.emails : [],
        trustedSenders: trusted,
        requireAuth: this.config.requireEmailAuth
      });

      if (verdict.outcome !== 'MATCHED') {
        const d = verdict.diagnostics || {};
        const reason = d.untrusted ? 'ONLY_UNTRUSTED_SENDER_MAIL' : d.unauthenticated ? 'SENDER_NOT_AUTHENTICATED' : d.tooOld ? 'CREDIT_OLDER_THAN_LINK' : 'NOT_FOUND_YET';
        if (d.untrusted || d.unauthenticated) {
          this.audit(link.merchantId, link.id, 'UTR_UNTRUSTED_MAIL_IGNORED', { claimId, diagnostics: d });
        }
        return this.retryOrGiveUp(claim, link, reason);
      }

      return this.finalize(claim, link, verdict);
    } finally {
      this.inFlight.delete(claimId);
    }
  }

  retryOrGiveUp(claim, link, reason) {
    const nowMs = this.now();
    if (new Date(claim.expiresAt).getTime() <= nowMs) {
      this.db.transaction(() => {
        this.utrClaimRepo.setStatus(claim.id, 'NOT_FOUND', { reason });
        this.db.execute('UPDATE payment_sessions SET status = ?, updated_at = ? WHERE id = ? AND status = ?',
          [PaylinkStatus.AWAITING_UTR, new Date().toISOString(), link.id, PaylinkStatus.UTR_VERIFYING]);
      });
      this.audit(link.merchantId, link.id, 'UTR_NOT_FOUND', { claimId: claim.id, reason });
      return { outcome: 'NOT_FOUND', reason };
    }
    this.utrClaimRepo.markAttempt(claim.id, { nextAttemptAt: new Date(nowMs + this.config.verifyIntervalMs).toISOString(), reason });
    return { outcome: 'PENDING', reason };
  }

  finalize(claim, link, verdict) {
    const isFull = verdict.kind === 'FULL';
    const nowIso = new Date(this.now()).toISOString();
    let committed = false;
    try {
      this.db.transaction(() => {
        // One-time use re-check inside the transaction (legacy flow may have consumed it).
        if (this.isUtrConsumedByOthers(claim.utr, link.id)) throw new Error('UTR_ALREADY_USED');
        const fresh = this.db.queryOne('SELECT status FROM payment_sessions WHERE id = ?', [link.id]);
        if (!fresh || fresh.status !== PaylinkStatus.UTR_VERIFYING) throw new Error('LINK_STATE_CHANGED');

        this.utrClaimRepo.setStatus(claim.id, 'VERIFIED', {
          reason: isFull ? 'MATCHED_FULL' : 'MATCHED_PARTIAL',
          matchedAmountPaise: verdict.amountPaise,
          matchedEmailFrom: verdict.from,
          matchedEmailId: verdict.emailId
        });
        const meta = { ...(link.metadata || {}) };
        meta.paylinkResult = {
          utr: claim.utr,
          amountReceivedPaise: verdict.amountPaise,
          expectedAmountPaise: verdict.expectedPaise,
          remainingPaise: verdict.remainingPaise,
          overpaidPaise: verdict.overpaidPaise,
          verifiedBy: 'GMAIL_TRUSTED_SENDER',
          sender: verdict.from,
          creditReceivedAt: verdict.receivedAt,
          verifiedAt: nowIso
        };
        meta.attributedUtr = claim.utr;
        this.db.execute(`
          UPDATE payment_sessions
          SET status = ?, utr = ?, completed_at = ?, verification_level = 1, verification_sources = ?,
              verification_tag = 'GMAIL_TRUSTED_SENDER', metadata = ?, updated_at = ?
          WHERE id = ?
        `, [isFull ? PaylinkStatus.SUCCESS : PaylinkStatus.PARTIAL, claim.utr, nowIso, JSON.stringify(['GMAIL']), JSON.stringify(meta), nowIso, link.id]);
      });
      committed = true;
    } catch (err) {
      if (err.message === 'UTR_ALREADY_USED') {
        this.db.transaction(() => {
          this.utrClaimRepo.setStatus(claim.id, 'DUPLICATE', { reason: 'UTR_ALREADY_USED' });
          this.db.execute('UPDATE payment_sessions SET status = ?, updated_at = ? WHERE id = ? AND status = ?',
            [PaylinkStatus.AWAITING_UTR, new Date().toISOString(), link.id, PaylinkStatus.UTR_VERIFYING]);
        });
        return { outcome: 'DUPLICATE' };
      }
      throw err;
    }

    if (committed) {
      const updated = this.sessionRepo.findById(link.id);
      this.audit(link.merchantId, link.id, isFull ? 'PAYLINK_PAID' : 'PAYLINK_PARTIAL', {
        claimId: claim.id, amountPaise: verdict.amountPaise, remainingPaise: verdict.remainingPaise, sender: verdict.from
      });
      try { this.server?.broadcastSse(link.id, 'status_change', { status: updated.status }); } catch {}
      this.dispatchWebhook(updated).catch(() => {});
      chargeInfravanWalletForPayment(this.db, {
        merchantId: link.merchantId,
        paymentId: link.id,
        orderId: link.orderId,
        utr: claim.utr,
        status: updated.status,
        paidPaise: verdict.amountPaise
      }).catch(() => {});
    }
    return { outcome: isFull ? 'SUCCESS' : 'PARTIAL', amountPaise: verdict.amountPaise, remainingPaise: verdict.remainingPaise };
  }

  isUtrConsumedByOthers(utr, sessionId) {
    const other = this.db.queryOne(
      "SELECT id FROM utr_claims WHERE utr = ? AND status = 'VERIFIED' AND payment_session_id != ? LIMIT 1",
      [utr, sessionId]
    );
    if (other) return true;
    const legacy = this.db.queryOne(`
      SELECT id FROM payment_sessions
      WHERE id != ? AND status IN ('SUCCESS', 'PARTIALLY_PAID', 'PARTIAL')
        AND (utr = ? OR json_extract(metadata, '$.attributedUtr') = ?)
      LIMIT 1
    `, [sessionId, utr, utr]);
    return Boolean(legacy);
  }

  /** Builds the merchant webhook payload extras for a completed paylink. */
  webhookExtras(link) {
    const r = link.metadata?.paylinkResult || {};
    const pl = link.metadata?.paylink || {};
    const received = Number(r.amountReceivedPaise || 0);
    return {
      paymentLink: true,
      linkId: link.id,
      utr: r.utr || link.utr || null,
      partial: link.status === PaylinkStatus.PARTIAL,
      // For paylink events, amount/amountPaise are the amount RECEIVED in this payment.
      amount: toRupeesString(BigInt(Math.max(received, 1))),
      amountPaise: received,
      expectedAmountPaise: Number(r.expectedAmountPaise ?? link.amountPaise),
      remainingPaise: Number(r.remainingPaise || 0),
      overpaidPaise: Number(r.overpaidPaise || 0),
      parentLinkId: pl.parentLinkId || null,
      rootOrderId: pl.rootOrderId || link.orderId,
      verification: { source: 'GMAIL', sender: r.sender || null, creditReceivedAt: r.creditReceivedAt || null },
      metadata: Object.fromEntries(Object.entries(link.metadata || {}).filter(([k]) => !['paylink', 'paylinkResult', 'attributedUtr'].includes(k)))
    };
  }

  async dispatchWebhook(link) {
    const event = link.status === PaylinkStatus.SUCCESS ? 'SUCCESS' : 'PARTIAL';
    return this.webhookEngine.dispatch(event, link, this.webhookExtras(link));
  }

  // ---------------------------------------------------------------- daemon

  async tick() {
    const due = this.utrClaimRepo.duePending(new Date(this.now()).toISOString(), 20);
    for (const c of due) {
      try { await this.verifyClaim(c.id); } catch (err) { console.warn('[Paylink] verify error:', err.message); }
    }
    try { await this.webhookEngine.retryPending({ method: PAYLINK_METHOD }); } catch {}
    return due.length;
  }

  start(intervalMs = 4000) {
    if (this.timer) return;
    let busy = false;
    this.timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try { await this.tick(); } finally { busy = false; }
    }, intervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ---------------------------------------------------------------- helpers

  requireLink(linkId) {
    const link = this.sessionRepo.findById(String(linkId || ''));
    if (!link || link.method !== PAYLINK_METHOD) throw httpError(404, 'PAYLINK_NOT_FOUND');
    return link;
  }

  patchMetadata(linkId, fn) {
    const row = this.db.queryOne('SELECT metadata FROM payment_sessions WHERE id = ?', [linkId]);
    const next = fn(JSON.parse(row?.metadata || '{}'));
    this.db.execute('UPDATE payment_sessions SET metadata = ?, updated_at = ? WHERE id = ?', [JSON.stringify(next), new Date().toISOString(), linkId]);
  }

  audit(merchantId, entityId, action, details) {
    try {
      this.auditRepo?.log({ merchantId, entityType: 'PAYMENT_LINK', entityId, action, actorType: 'SYSTEM', details });
    } catch {}
  }
}

export function httpError(status, code, message) {
  const err = new Error(message || code);
  err.status = status;
  err.code = code;
  return err;
}
