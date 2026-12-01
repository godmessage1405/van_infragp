import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { Database } from '@youpi/db';
import { startServer } from '../index.js';
import { createAdminTokenForTests } from '../services/admin-auth.js';

const SECRET = 'test_paylink_shared_secret_0123456789abcdef';
const TRUSTED = 'alerts@hdfcbank.net';
const AUTH_OK = ['mx.google.com; dkim=pass header.i=@hdfcbank.net; spf=pass smtp.mailfrom=alerts@hdfcbank.net; dmarc=pass (p=REJECT) header.from=hdfcbank.net'];

describe('UTR Payment Links — create, verify (trusted Gmail only), partial, duplicate, webhook', () => {
  let srv, base, db, merchantId, hookServer, hookUrl;
  const hooks = [];
  const inbox = new Map(); // utr -> emails returned by the mocked Gmail lookup
  let lookupCalls = 0;

  const mail = (utr, rupees, over = {}) => ({
    id: `msg_${utr}`,
    from: `HDFC Bank InstaAlerts <${TRUSTED}>`,
    subject: 'UPI credit alert',
    body: `Rs.${rupees} has been credited to your account **4321 by VPA member@ybl. UPI Ref No ${utr}.`,
    date: new Date().toISOString(),
    authResults: AUTH_OK,
    ...over
  });

  before(async () => {
    hookServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const expected = 'sha256=' + crypto.createHmac('sha256', SECRET).update(raw).digest('hex');
        hooks.push({ headers: req.headers, raw, body: JSON.parse(raw), validSignature: req.headers['x-gateway-signature'] === expected });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"received":true}');
      });
    });
    await new Promise((r) => hookServer.listen(0, r));
    hookUrl = `http://127.0.0.1:${hookServer.address().port}/hook`;

    db = new Database({ inMemory: true });
    srv = await startServer(6198, db, {
      startPaylinkDaemon: false,
      paylinkConfig: { verifyIntervalMs: 50, verifyWindowMs: 400, requireEmailAuth: true },
      gmailLookup: async ({ utr, senders }) => {
        lookupCalls++;
        assert.ok(Array.isArray(senders));
        return { configured: true, emails: inbox.get(utr) || [] };
      }
    });
    base = `http://localhost:${srv.port}`;
    const { merchantRepo } = srv.app.context;
    const m = merchantRepo.getDefault();
    merchantId = m.id;
    merchantRepo.update(m.id, { webhookUrl: hookUrl, webhookSecret: SECRET });
  });

  after(async () => {
    await srv.close();
    db.close();
    await new Promise((r) => hookServer.close(r));
  });

  async function call(path, { method = 'GET', body, headers = {} } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
    });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  }

  function signed(bodyObj, { secret = SECRET, ts = Date.now(), mid = merchantId } = {}) {
    const raw = JSON.stringify(bodyObj);
    const sig = crypto.createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex');
    return { body: raw, headers: { 'X-Merchant-Id': mid, 'X-Timestamp': String(ts), 'X-Signature': `sha256=${sig}` } };
  }

  async function createLink(orderId, amount, metadata = {}) {
    const s = signed({ orderId, amount, metadata, returnUrl: 'https://bhisi.example/pay/due1?from=gateway' });
    return call('/api/v1/paylinks', { method: 'POST', ...s });
  }

  async function settle(linkId) {
    const svc = srv.app.context.paylinkService;
    for (let i = 0; i < 40; i++) {
      await svc.tick();
      const st = (await call(`/api/v1/paylinks/${linkId}`)).body;
      if (st.status !== 'UTR_VERIFYING') return st;
      await new Promise((r) => setTimeout(r, 30));
    }
    return (await call(`/api/v1/paylinks/${linkId}`)).body;
  }

  const waitHooks = async (n) => { for (let i = 0; i < 100 && hooks.length < n; i++) await new Promise((r) => setTimeout(r, 20)); };
  const admin = () => ({ Authorization: `Bearer ${createAdminTokenForTests()}` });

  test('merchant create requires a valid HMAC signature + fresh timestamp', async () => {
    const unsigned = await call('/api/v1/paylinks', { method: 'POST', body: { orderId: 'X1', amount: '100' } });
    assert.equal(unsigned.status, 401);
    const bad = await call('/api/v1/paylinks', { method: 'POST', ...signed({ orderId: 'X1', amount: '100' }, { secret: 'wrong' }) });
    assert.equal(bad.status, 401);
    const stale = await call('/api/v1/paylinks', { method: 'POST', ...signed({ orderId: 'X1', amount: '100' }, { ts: Date.now() - 3600_000 }) });
    assert.equal(stale.status, 401);
  });

  test('creates link; QR mode <= ₹2000, Copy & Pay above; idempotent per orderId', async () => {
    const big = await createLink('BH-INTENT-1', '3000', { intentId: 'INTENT-1', dueId: 'DUE-1', memberId: 'MEM-1' });
    assert.equal(big.status, 201);
    assert.match(big.body.paymentUrl, /\/paylink\/[0-9a-f-]{36}$/);
    const st = (await call(`/api/v1/paylinks/${big.body.linkId}`)).body;
    assert.equal(st.mode, 'COPY_PAY');
    assert.equal(st.amount, '3000.00');
    assert.equal(st.status, 'AWAITING_UTR');
    assert.equal(st.vpa, 'merchant@upi');
    assert.match(st.upiAppUri, /^upi:\/\/pay\?pa=merchant%40upi/);

    const again = await createLink('BH-INTENT-1', '3000', { intentId: 'INTENT-1' });
    assert.equal(again.status, 200);
    assert.equal(again.body.linkId, big.body.linkId);

    const small = await createLink('BH-SMALL', '2000');
    assert.equal((await call(`/api/v1/paylinks/${small.body.linkId}`)).body.mode, 'QR');
  });

  test('UTR must be exactly 12 digits', async () => {
    const l = await createLink('BH-VALID', '500');
    const r = await call(`/api/v1/paylinks/${l.body.linkId}/utr`, { method: 'POST', body: { utr: '12345' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'INVALID_UTR');
  });

  test('trusted-sender admin API requires an admin session', async () => {
    const noAuth = await call('/api/v1/admin/trusted-senders');
    assert.equal(noAuth.status, 401);
    const forged = await call('/api/v1/admin/trusted-senders', { method: 'POST', body: { email: 'evil@gmail.com' }, headers: { Authorization: 'Bearer abc.def' } });
    assert.equal(forged.status, 401);
    const invalid = await call('/api/v1/admin/trusted-senders', { method: 'POST', body: { email: 'not-an-email' }, headers: admin() });
    assert.equal(invalid.status, 400);
  });

  test('no trusted senders configured -> claim cannot verify', async () => {
    const l = await createLink('BH-NOSENDER', '700');
    inbox.set('300000000001', [mail('300000000001', '700.00')]);
    const r = await call(`/api/v1/paylinks/${l.body.linkId}/utr`, { method: 'POST', body: { utr: '300000000001' } });
    assert.equal(r.status, 202);
    assert.equal(r.body.status, 'UTR_VERIFYING');
    const st = await settle(l.body.linkId);
    assert.equal(st.status, 'AWAITING_UTR');
    assert.equal(st.claim.status, 'NOT_FOUND');
    assert.equal(st.claim.reason, 'NO_TRUSTED_SENDERS_CONFIGURED');
  });

  test('add trusted sender via admin API', async () => {
    const r = await call('/api/v1/admin/trusted-senders', { method: 'POST', body: { email: 'Alerts@HDFCBank.net', label: 'HDFC' }, headers: admin() });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.senders.map((s) => s.email), [TRUSTED]);
  });

  test('fake "₹3000 credited" mail from an untrusted or spoofed sender never marks paid', async () => {
    const l = await createLink('BH-FAKE', '3000', { intentId: 'INTENT-FAKE' });
    const utr = '300000000002';
    inbox.set(utr, [
      mail(utr, '3000.00', { from: 'HDFC Bank <hdfc.alerts.in@gmail.com>', authResults: ['mx.google.com; dkim=pass header.i=@gmail.com; dmarc=pass header.from=gmail.com'] }),
      mail(utr, '3000.00', { authResults: ['mx.google.com; spf=fail smtp.mailfrom=evil.com; dmarc=fail (p=NONE) header.from=hdfcbank.net'] })
    ]);
    const before = hooks.length;
    await call(`/api/v1/paylinks/${l.body.linkId}/utr`, { method: 'POST', body: { utr } });
    const st = await settle(l.body.linkId);
    assert.equal(st.status, 'AWAITING_UTR');
    assert.equal(st.claim.status, 'NOT_FOUND');
    assert.ok(['ONLY_UNTRUSTED_SENDER_MAIL', 'SENDER_NOT_AUTHENTICATED'].includes(st.claim.reason));
    assert.equal(hooks.length, before, 'no webhook for unverified claims');
  });

  let partialLinkId;
  test('partial payment -> PARTIAL state + signed PARTIAL webhook with metadata', async () => {
    const l = await createLink('BH-PART', '3000', { intentId: 'INTENT-P', dueId: 'DUE-P', memberId: 'MEM-P' });
    partialLinkId = l.body.linkId;
    const utr = '300000000003';
    inbox.set(utr, [mail(utr, '1000.00')]);
    await call(`/api/v1/paylinks/${partialLinkId}/utr`, { method: 'POST', body: { utr } });
    const st = await settle(partialLinkId);
    assert.equal(st.status, 'PARTIAL');
    assert.equal(st.paidAmount, '1000.00');
    assert.equal(st.remainingAmount, '2000.00');
    assert.equal(st.utr, utr);

    await waitHooks(1);
    const h = hooks.find((x) => x.body.linkId === partialLinkId);
    assert.ok(h, 'webhook delivered');
    assert.equal(h.validSignature, true);
    assert.equal(h.headers['x-gateway-event'], 'PARTIAL');
    assert.equal(h.body.event, 'PARTIAL');
    assert.equal(h.body.utr, utr);
    assert.equal(h.body.amountPaise, 100000);
    assert.equal(h.body.expectedAmountPaise, 300000);
    assert.equal(h.body.remainingPaise, 200000);
    assert.equal(h.body.partial, true);
    assert.deepEqual(h.body.metadata, { intentId: 'INTENT-P', dueId: 'DUE-P', memberId: 'MEM-P' });
  });

  test('same UTR can never be used again (one-time use)', async () => {
    const l = await createLink('BH-DUP', '1000');
    const r = await call(`/api/v1/paylinks/${l.body.linkId}/utr`, { method: 'POST', body: { utr: '300000000003' } });
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'UTR_ALREADY_USED');
  });

  test('a UTR pending on one link cannot be claimed on another', async () => {
    const a = await createLink('BH-RACE-A', '900');
    const b = await createLink('BH-RACE-B', '900');
    const utr = '300000000009';
    const r1 = await call(`/api/v1/paylinks/${a.body.linkId}/utr`, { method: 'POST', body: { utr } });
    assert.equal(r1.status, 202);
    const r2 = await call(`/api/v1/paylinks/${b.body.linkId}/utr`, { method: 'POST', body: { utr } });
    assert.equal(r2.status, 409);
  });

  test('Pay Remaining creates a child link for the balance; paying it -> SUCCESS webhook', async () => {
    const r = await call(`/api/v1/paylinks/${partialLinkId}/remaining`, { method: 'POST' });
    assert.equal(r.status, 201);
    assert.equal(r.body.amount, '2000.00');
    assert.equal(r.body.orderId, 'BH-PART-P2');
    const again = await call(`/api/v1/paylinks/${partialLinkId}/remaining`, { method: 'POST' });
    assert.equal(again.body.linkId, r.body.linkId, 'idempotent');

    const child = (await call(`/api/v1/paylinks/${r.body.linkId}`)).body;
    assert.equal(child.mode, 'QR');
    assert.equal(child.parentLinkId, partialLinkId);

    const utr = '300000000004';
    inbox.set(utr, [mail(utr, '2,000.00')]);
    await call(`/api/v1/paylinks/${r.body.linkId}/utr`, { method: 'POST', body: { utr } });
    const st = await settle(r.body.linkId);
    assert.equal(st.status, 'SUCCESS');
    await waitHooks(2);
    const h = hooks.find((x) => x.body.linkId === r.body.linkId);
    assert.equal(h.validSignature, true);
    assert.equal(h.body.event, 'SUCCESS');
    assert.equal(h.body.amountPaise, 200000);
    assert.equal(h.body.partial, false);
    assert.equal(h.body.parentLinkId, partialLinkId);
    assert.equal(h.body.rootOrderId, 'BH-PART');
    assert.equal(h.body.metadata.intentId, 'INTENT-P');
  });

  test('full payment -> SUCCESS; further UTR submissions are refused', async () => {
    const l = await createLink('BH-FULL', '1500');
    const utr = '300000000005';
    inbox.set(utr, [mail(utr, '1500.00')]);
    await call(`/api/v1/paylinks/${l.body.linkId}/utr`, { method: 'POST', body: { utr } });
    const st = await settle(l.body.linkId);
    assert.equal(st.status, 'SUCCESS');
    assert.equal(st.paidAmount, '1500.00');
    const again = await call(`/api/v1/paylinks/${l.body.linkId}/utr`, { method: 'POST', body: { utr: '300000000006' } });
    assert.equal(again.status, 409);
    assert.ok(lookupCalls > 0);
  });
});
