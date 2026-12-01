import crypto from 'node:crypto';

/**
 * Verifies a merchant-admin session token inside payment-api.
 * Same format and secret as apps/merchant-admin/src/server.js (createAdminToken):
 *   token = base64url(JSON payload) + "." + hex(HMAC-SHA256(JWT_SECRET, payloadB64))
 * merchant-admin forwards the Authorization header / youpi_admin_session cookie when it proxies /api/*.
 */
function getJwtSecret() {
  return process.env.JWT_SECRET || process.env.ENCRYPTION_MASTER_KEY || 'infravan_pg_admin_secure_secret_key_min_32_chars';
}

export function verifyAdminToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  if (!/^[0-9a-f]+$/i.test(sig)) return null;
  const expectedSig = crypto.createHmac('sha256', getJwtSecret()).update(payloadB64).digest('hex');
  if (sig.length !== expectedSig.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expectedSig, 'hex'))) return null;
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (payload.exp && Date.now() > payload.exp) return null;
    if (payload.role && payload.role !== 'admin') return null;
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(header) {
  const out = {};
  for (const pair of String(header || '').split(';')) {
    const i = pair.indexOf('=');
    if (i > 0) out[pair.slice(0, i).trim()] = decodeURIComponent(pair.slice(i + 1).trim());
  }
  return out;
}

export function verifyAdminRequest(req) {
  const auth = req.headers['authorization'];
  if (auth && auth.startsWith('Bearer ')) {
    const p = verifyAdminToken(auth.slice(7).trim());
    if (p) return p;
  }
  const cookies = parseCookies(req.headers['cookie']);
  if (cookies.youpi_admin_session) return verifyAdminToken(cookies.youpi_admin_session);
  return null;
}

/** Test helper: mint a token exactly like merchant-admin does. */
export function createAdminTokenForTests(email = 'admin@test.local', ttlMs = 3600_000) {
  const payloadB64 = Buffer.from(JSON.stringify({ email, role: 'admin', iat: Date.now(), exp: Date.now() + ttlMs })).toString('base64url');
  const sig = crypto.createHmac('sha256', getJwtSecret()).update(payloadB64).digest('hex');
  return `${payloadB64}.${sig}`;
}
