import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { GmailObserverServer } from '../server.js';
import { deriveInternalServiceToken } from '@youpi/common';

describe('Gmail observer internal UTR lookup endpoint', () => {
  let srv, base;
  const calls = [];
  before(async () => {
    const poller = { isRunning: false, searchByUtr: async (q) => { calls.push(q); return { configured: true, emails: [{ id: 'm1', from: 'alerts@hdfcbank.net' }] }; }, stop() {} };
    srv = new GmailObserverServer({ poller }).createServer();
    await new Promise((r) => srv.listen(0, r));
    base = `http://127.0.0.1:${srv.address().port}`;
  });
  after(() => new Promise((r) => srv.close(r)));

  test('rejects calls without the internal service token', async () => {
    const r = await fetch(`${base}/api/internal/utr-lookup`, { method: 'POST', body: JSON.stringify({ utr: '123456789012' }) });
    assert.equal(r.status, 401);
    const r2 = await fetch(`${base}/api/internal/utr-lookup`, { method: 'POST', headers: { 'X-Internal-Token': 'guess' }, body: '{}' });
    assert.equal(r2.status, 401);
    assert.equal(calls.length, 0);
  });

  test('returns Gmail matches for a valid internal call', async () => {
    const r = await fetch(`${base}/api/internal/utr-lookup`, {
      method: 'POST',
      headers: { 'X-Internal-Token': deriveInternalServiceToken('gmail-utr-lookup') },
      body: JSON.stringify({ utr: '123456789012', senders: ['alerts@hdfcbank.net'], newerThanDays: 2 })
    });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.emails.length, 1);
    assert.deepEqual(calls[0], { utr: '123456789012', senders: ['alerts@hdfcbank.net'], newerThanDays: 2 });
  });
});
