/**
 * UTR Claim Verification Rules (UTR Payment Links).
 *
 * Pure, side-effect-free functions. A customer pays manually to the merchant VPA,
 * then submits the 12-digit UTR. The claim is verified ONLY against bank credit-alert
 * emails read directly from the merchant's Gmail (via gmail-observer, Gmail API) that:
 *
 *   1. come from a sender on the merchant's STORED trusted-sender allowlist (exact address),
 *   2. pass Gmail's own sender authentication (DMARC pass, or DKIM pass aligned with the
 *      From domain) unless the merchant explicitly disabled that check,
 *   3. contain the exact UTR as a standalone 12-digit token,
 *   4. describe a CREDIT with a parseable amount,
 *   5. were received after the payment link was created (minus a small clock slack).
 *
 * Mail from any other sender can never mark a link paid. One-time use of the UTR is
 * enforced in the database (utr_claims partial unique index) by the caller.
 */

export const UTR_LENGTH = 12;
export const DEFAULT_QR_MAX_PAISE = 200000; // ₹2000: QR shown up to and including this amount

/** Extracts a 12-digit UTR from user input (accepts pasted text containing it). */
export function normalizeUtr(input) {
  if (input == null) return null;
  const raw = String(input).trim();
  if (/^\d{12}$/.test(raw)) return raw;
  const digitsOnly = raw.replace(/[\s-]/g, '');
  if (/^\d{12}$/.test(digitsOnly)) return digitsOnly;
  const tokens = raw.match(/(?<!\d)\d{12}(?!\d)/g);
  if (tokens && tokens.length === 1) return tokens[0];
  return null;
}

export function isValidUtr(input) {
  return typeof input === 'string' && /^\d{12}$/.test(input);
}

/** "HDFC Bank InstaAlerts <alerts@hdfcbank.net>" -> "alerts@hdfcbank.net" */
export function extractEmailAddress(fromHeader) {
  if (!fromHeader) return null;
  const s = String(fromHeader);
  const angle = s.match(/<\s*([^<>\s]+@[^<>\s]+)\s*>/);
  const candidate = angle ? angle[1] : (s.match(/[^\s<>"',;]+@[^\s<>"',;]+/) || [])[0];
  if (!candidate) return null;
  const clean = candidate.trim().toLowerCase().replace(/^mailto:/, '');
  return /^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/.test(clean) ? clean : null;
}

export function domainOf(email) {
  const at = String(email || '').lastIndexOf('@');
  return at > 0 ? String(email).slice(at + 1).toLowerCase() : '';
}

export function isTrustedSender(fromHeader, trustedEmails) {
  const addr = extractEmailAddress(fromHeader);
  if (!addr || !Array.isArray(trustedEmails) || trustedEmails.length === 0) return false;
  return trustedEmails.map(e => String(e).trim().toLowerCase()).includes(addr);
}

function aligned(authDomain, fromDomain) {
  const a = String(authDomain || '').toLowerCase().replace(/^@/, '');
  const f = String(fromDomain || '').toLowerCase();
  if (!a || !f) return false;
  return a === f || f.endsWith(`.${a}`) || a.endsWith(`.${f}`);
}

/**
 * Validates Gmail's own Authentication-Results header for the From domain.
 * Only the TOPMOST Authentication-Results header is considered, and it must be stamped by
 * Gmail (authserv-id mx.google.com) — lower headers can be forged by the sender.
 * @param {string[]} authResults Authentication-Results header values in message order (top first)
 * @param {string} fromEmail
 */
export function checkEmailAuthentication(authResults, fromEmail) {
  const list = (Array.isArray(authResults) ? authResults : [authResults]).filter(Boolean).map(String);
  if (list.length === 0) return { ok: false, reason: 'NO_AUTH_RESULTS' };
  const top = list[0];
  const authserv = top.split(';')[0].trim().toLowerCase();
  if (authserv !== 'mx.google.com') return { ok: false, reason: 'AUTHSERV_NOT_GMAIL' };
  const fromDomain = domainOf(fromEmail);

  const dmarc = top.match(/\bdmarc=(\w+)[^;]*?header\.from=([^\s;]+)/i);
  if (dmarc && dmarc[1].toLowerCase() === 'pass' && aligned(dmarc[2], fromDomain)) {
    return { ok: true, method: 'DMARC' };
  }
  const dkimRe = /\bdkim=(\w+)\s+header\.(?:i|d)=@?([^\s;]+)/gi;
  let m;
  while ((m = dkimRe.exec(top)) !== null) {
    if (m[1].toLowerCase() === 'pass' && aligned(m[2], fromDomain)) {
      return { ok: true, method: 'DKIM' };
    }
  }
  return { ok: false, reason: 'SENDER_NOT_AUTHENTICATED' };
}

/** True when `text` contains the UTR as a standalone 12-digit token. */
export function textContainsUtr(text, utr) {
  if (!text || !isValidUtr(utr)) return false;
  return new RegExp(`(?<!\\d)${utr}(?!\\d)`).test(String(text));
}

function toPaiseNumber(raw) {
  const clean = String(raw).replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) return null;
  const [w, f = ''] = clean.split('.');
  const paise = Number(w) * 100 + Number(f.padEnd(2, '0'));
  return Number.isSafeInteger(paise) && paise > 0 ? paise : null;
}

const AMT = '(?:rs\\.?|inr|₹)\\s*([\\d,]+(?:\\.\\d{1,2})?)';

/**
 * Extracts the CREDITED amount (paise) from a bank alert. Prefers an amount directly tied
 * to a credit verb so balances / limits elsewhere in the mail are ignored.
 * @returns {number|null}
 */
export function extractCreditAmountPaise(text) {
  if (!text) return null;
  const t = String(text).replace(/\s+/g, ' ');
  const patterns = [
    new RegExp(`${AMT}\\s*(?:has been|have been|is|was|got)?\\s*(?:successfully\\s*)?(?:credited|received|deposited)`, 'i'),
    new RegExp(`(?:credited|received|deposited|credit of|credit alert)[^.₹]{0,60}?(?:with|by|for|of)?\\s*(?:an amount of\\s*)?${AMT}`, 'i'),
    new RegExp(`(?:amount|amt)\\s*(?:credited|received)?\\s*[:\\-]?\\s*${AMT}`, 'i')
  ];
  for (const re of patterns) {
    const m = t.match(re);
    if (m && m[1]) {
      const p = toPaiseNumber(m[1]);
      if (p) return p;
    }
  }
  return null;
}

export function looksLikeCredit(text) {
  const t = String(text || '');
  const credit = /(credited|received|deposited|credit alert|upi\/cr)/i.test(t);
  const debitOnly = /(debited|withdrawn|sent to|paid to)/i.test(t) && !credit;
  return credit && !debitOnly;
}

/**
 * Evaluates a UTR claim against candidate emails.
 * @param {{
 *   utr: string,
 *   expectedPaise: number,
 *   linkCreatedAt: Date|string,
 *   emails: Array<{ id?: string, from: string, subject?: string, body?: string, date?: string|Date|number, authResults?: string[] }>,
 *   trustedSenders: string[],
 *   requireAuth?: boolean,
 *   slackMs?: number,
 * }} input
 */
export function evaluateUtrClaim(input) {
  const {
    utr,
    expectedPaise,
    linkCreatedAt,
    emails = [],
    trustedSenders = [],
    requireAuth = true,
    slackMs = 30 * 60 * 1000
  } = input;

  const diagnostics = { scanned: 0, withUtr: 0, untrusted: 0, unauthenticated: 0, tooOld: 0, notCredit: 0, noAmount: 0 };
  if (!isValidUtr(utr)) return { outcome: 'INVALID_UTR', diagnostics };
  if (!trustedSenders || trustedSenders.length === 0) return { outcome: 'NO_TRUSTED_SENDERS', diagnostics };

  const createdMs = new Date(linkCreatedAt).getTime();
  const minMs = Number.isFinite(createdMs) ? createdMs - slackMs : 0;

  for (const email of emails) {
    diagnostics.scanned++;
    const text = `${email.subject || ''}\n${email.body || ''}`;
    if (!textContainsUtr(text, utr)) continue;
    diagnostics.withUtr++;

    const fromAddr = extractEmailAddress(email.from);
    if (!fromAddr || !isTrustedSender(fromAddr, trustedSenders)) { diagnostics.untrusted++; continue; }

    if (requireAuth) {
      const auth = checkEmailAuthentication(email.authResults || [], fromAddr);
      if (!auth.ok) { diagnostics.unauthenticated++; continue; }
    }

    const dateMs = email.date != null ? new Date(email.date).getTime() : NaN;
    if (!Number.isFinite(dateMs) || dateMs < minMs) { diagnostics.tooOld++; continue; }

    if (!looksLikeCredit(text)) { diagnostics.notCredit++; continue; }
    const amountPaise = extractCreditAmountPaise(text);
    if (!amountPaise) { diagnostics.noAmount++; continue; }

    const expected = Number(expectedPaise);
    const kind = amountPaise >= expected ? 'FULL' : 'PARTIAL';
    return {
      outcome: 'MATCHED',
      kind,
      amountPaise,
      expectedPaise: expected,
      remainingPaise: Math.max(0, expected - amountPaise),
      overpaidPaise: Math.max(0, amountPaise - expected),
      emailId: email.id || null,
      from: fromAddr,
      receivedAt: new Date(dateMs).toISOString(),
      diagnostics
    };
  }

  return { outcome: 'NOT_FOUND', diagnostics };
}

/** Display mode for the pay page: QR up to the threshold, manual Copy & Pay above it. */
export function payModeFor(amountPaise, qrMaxPaise = DEFAULT_QR_MAX_PAISE) {
  return Number(amountPaise) <= Number(qrMaxPaise) ? 'QR' : 'COPY_PAY';
}

/** Standard UPI deep link. `includeAmount=false` opens the app on the payee only. */
export function buildUpiUri({ vpa, payeeName, amountPaise, note, includeAmount = true }) {
  const params = new URLSearchParams();
  params.set('pa', vpa);
  if (payeeName) params.set('pn', payeeName);
  if (includeAmount && amountPaise) params.set('am', (Number(amountPaise) / 100).toFixed(2));
  params.set('cu', 'INR');
  if (note) params.set('tn', String(note).slice(0, 50));
  return `upi://pay?${params.toString().replace(/\+/g, '%20')}`;
}
