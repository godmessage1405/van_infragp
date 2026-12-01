import crypto from 'node:crypto';

/**
 * Shared token for service-to-service calls on the same host (payment-api -> gmail-observer).
 * Derived from INTERNAL_SERVICE_TOKEN, or else from JWT_SECRET / ENCRYPTION_MASTER_KEY in the
 * root .env, so no extra configuration is needed. Never sent to browsers.
 * @param {string} purpose
 * @returns {string}
 */
export function deriveInternalServiceToken(purpose = 'internal') {
  const base = process.env.INTERNAL_SERVICE_TOKEN || process.env.JWT_SECRET || process.env.ENCRYPTION_MASTER_KEY || 'infravan_pg_admin_secure_secret_key_min_32_chars';
  return crypto.createHmac('sha256', base).update(`youpi-internal:${purpose}`).digest('hex');
}

/** Timing-safe comparison of a presented internal token. */
export function verifyInternalServiceToken(presented, purpose = 'internal') {
  if (!presented || typeof presented !== 'string') return false;
  const expected = deriveInternalServiceToken(purpose);
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
