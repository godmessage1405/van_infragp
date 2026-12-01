import crypto from 'node:crypto';

/**
 * Per-merchant allowlist of bank credit-alert email senders.
 * Only Gmail messages whose From address is in this list can verify a UTR claim.
 */
export class TrustedSenderRepository {
  /**
   * @param {import('../database.js').Database} db
   */
  constructor(db) {
    this.db = db;
  }

  static normalizeEmail(email) {
    const clean = String(email || '').trim().toLowerCase();
    // Strict single-address shape: local@domain.tld (no display names, no wildcards)
    if (!/^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/.test(clean)) return null;
    return clean;
  }

  list(merchantId) {
    return this.db.query(
      'SELECT id, merchant_id, email, label, created_by, created_at FROM trusted_email_senders WHERE merchant_id = ? ORDER BY email ASC',
      [merchantId]
    ).map(r => ({
      id: r.id,
      merchantId: r.merchant_id,
      email: r.email,
      label: r.label || null,
      createdBy: r.created_by || null,
      createdAt: r.created_at
    }));
  }

  emails(merchantId) {
    return this.list(merchantId).map(r => r.email);
  }

  add(merchantId, email, { label = null, createdBy = null } = {}) {
    const clean = TrustedSenderRepository.normalizeEmail(email);
    if (!clean) throw new Error('INVALID_EMAIL');
    const existing = this.db.queryOne(
      'SELECT id FROM trusted_email_senders WHERE merchant_id = ? AND email = ?',
      [merchantId, clean]
    );
    if (existing) return { id: existing.id, email: clean, created: false };
    const id = crypto.randomUUID();
    this.db.execute(
      'INSERT INTO trusted_email_senders (id, merchant_id, email, label, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [id, merchantId, clean, label ? String(label).slice(0, 80) : null, createdBy, new Date().toISOString()]
    );
    return { id, email: clean, created: true };
  }

  remove(merchantId, idOrEmail) {
    const key = String(idOrEmail || '').trim().toLowerCase();
    const res = this.db.execute(
      'DELETE FROM trusted_email_senders WHERE merchant_id = ? AND (id = ? OR email = ?)',
      [merchantId, idOrEmail, key]
    );
    return Number(res.changes || 0) > 0;
  }

  /** Replaces the whole list atomically. Returns the new list. */
  replace(merchantId, emails, { createdBy = null } = {}) {
    const cleaned = [];
    for (const e of emails || []) {
      const c = TrustedSenderRepository.normalizeEmail(e);
      if (!c) throw new Error(`INVALID_EMAIL:${String(e).slice(0, 80)}`);
      if (!cleaned.includes(c)) cleaned.push(c);
    }
    this.db.transaction(() => {
      this.db.execute('DELETE FROM trusted_email_senders WHERE merchant_id = ?', [merchantId]);
      const now = new Date().toISOString();
      for (const c of cleaned) {
        this.db.execute(
          'INSERT INTO trusted_email_senders (id, merchant_id, email, label, created_by, created_at) VALUES (?, ?, ?, NULL, ?, ?)',
          [crypto.randomUUID(), merchantId, c, createdBy, now]
        );
      }
    });
    return this.list(merchantId);
  }
}

/**
 * UTR claims submitted by customers on a UTR payment link.
 * One-time use is enforced by the partial unique index idx_utr_claims_one_time_use
 * (a UTR may be PENDING or VERIFIED only once across the gateway).
 */
export class UtrClaimRepository {
  /**
   * @param {import('../database.js').Database} db
   */
  constructor(db) {
    this.db = db;
  }

  mapRow(r) {
    if (!r) return null;
    return {
      id: r.id,
      merchantId: r.merchant_id,
      paymentSessionId: r.payment_session_id,
      utr: r.utr,
      status: r.status,
      reason: r.reason || null,
      attempts: Number(r.attempts || 0),
      nextAttemptAt: r.next_attempt_at || null,
      expiresAt: r.expires_at,
      matchedAmountPaise: r.matched_amount_paise != null ? Number(r.matched_amount_paise) : null,
      matchedEmailFrom: r.matched_email_from || null,
      matchedEmailId: r.matched_email_id || null,
      clientIp: r.client_ip || null,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    };
  }

  findById(id) {
    return this.mapRow(this.db.queryOne('SELECT * FROM utr_claims WHERE id = ?', [id]));
  }

  /** Active (PENDING) or consumed (VERIFIED) claim holding this UTR, if any. */
  findBlockingClaim(utr) {
    return this.mapRow(this.db.queryOne(
      "SELECT * FROM utr_claims WHERE utr = ? AND status IN ('PENDING', 'VERIFIED') LIMIT 1",
      [utr]
    ));
  }

  latestForSession(sessionId) {
    return this.mapRow(this.db.queryOne(
      'SELECT * FROM utr_claims WHERE payment_session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      [sessionId]
    ));
  }

  pendingForSession(sessionId) {
    return this.mapRow(this.db.queryOne(
      "SELECT * FROM utr_claims WHERE payment_session_id = ? AND status = 'PENDING' LIMIT 1",
      [sessionId]
    ));
  }

  countRecentForSession(sessionId, sinceIso) {
    return Number(this.db.queryOne(
      'SELECT COUNT(*) AS c FROM utr_claims WHERE payment_session_id = ? AND created_at >= ?',
      [sessionId, sinceIso]
    )?.c || 0);
  }

  /** Inserts a PENDING claim. Throws 'UTR_ALREADY_USED' when the one-time-use index rejects it. */
  create({ merchantId, paymentSessionId, utr, expiresAt, clientIp = null }) {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    try {
      this.db.execute(`
        INSERT INTO utr_claims (id, merchant_id, payment_session_id, utr, status, attempts, next_attempt_at, expires_at, client_ip, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'PENDING', 0, ?, ?, ?, ?, ?)
      `, [id, merchantId, paymentSessionId, utr, now, expiresAt, clientIp, now, now]);
    } catch (err) {
      if (/UNIQUE/i.test(String(err?.message))) throw new Error('UTR_ALREADY_USED');
      throw err;
    }
    return this.findById(id);
  }

  duePending(nowIso, limit = 20) {
    return this.db.query(
      "SELECT * FROM utr_claims WHERE status = 'PENDING' AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY next_attempt_at ASC LIMIT ?",
      [nowIso, limit]
    ).map(r => this.mapRow(r));
  }

  markAttempt(id, { nextAttemptAt, reason = null }) {
    this.db.execute(
      'UPDATE utr_claims SET attempts = attempts + 1, next_attempt_at = ?, reason = COALESCE(?, reason), updated_at = ? WHERE id = ?',
      [nextAttemptAt, reason, new Date().toISOString(), id]
    );
  }

  setStatus(id, status, extra = {}) {
    this.db.execute(`
      UPDATE utr_claims
      SET status = ?, reason = ?, matched_amount_paise = COALESCE(?, matched_amount_paise),
          matched_email_from = COALESCE(?, matched_email_from), matched_email_id = COALESCE(?, matched_email_id),
          next_attempt_at = NULL, updated_at = ?
      WHERE id = ?
    `, [
      status,
      extra.reason || null,
      extra.matchedAmountPaise != null ? Number(extra.matchedAmountPaise) : null,
      extra.matchedEmailFrom || null,
      extra.matchedEmailId || null,
      new Date().toISOString(),
      id
    ]);
  }
}
