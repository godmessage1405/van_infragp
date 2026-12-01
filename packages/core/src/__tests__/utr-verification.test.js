import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeUtr,
  extractEmailAddress,
  isTrustedSender,
  checkEmailAuthentication,
  extractCreditAmountPaise,
  evaluateUtrClaim,
  payModeFor,
  buildUpiUri
} from '../utr-verification.js';

const UTR = '412345678901';
const TRUSTED = ['alerts@hdfcbank.net'];
const GOOD_AUTH = ['mx.google.com; dkim=pass header.i=@hdfcbank.net header.s=sel header.b=abc; spf=pass smtp.mailfrom=alerts@hdfcbank.net; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=hdfcbank.net'];
const created = new Date('2026-12-01T10:00:00Z');

function mail(overrides = {}) {
  return {
    id: 'm1',
    from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
    subject: 'You have received a UPI payment',
    body: `Dear Customer, Rs.3000.00 has been credited to your account **1234 by VPA payer@ybl on 01-12-26. Your UPI transaction reference number is ${UTR}. Available balance Rs 52,410.00`,
    date: '2026-12-01T10:05:00Z',
    authResults: GOOD_AUTH,
    ...overrides
  };
}

describe('UTR input validation', () => {
  test('accepts exactly 12 digits, also from pasted text', () => {
    assert.equal(normalizeUtr('412345678901'), UTR);
    assert.equal(normalizeUtr(' 4123 4567 8901 '), UTR);
    assert.equal(normalizeUtr('UPI Ref No: 412345678901 (copied)'), UTR);
    assert.equal(normalizeUtr('41234567890'), null);
    assert.equal(normalizeUtr('4123456789012'), null);
    assert.equal(normalizeUtr('abc'), null);
    assert.equal(normalizeUtr('111111111111 and 222222222222'), null);
  });
});

describe('Trusted sender allowlist', () => {
  test('extracts the address from a From header', () => {
    assert.equal(extractEmailAddress('HDFC <Alerts@HDFCBank.net>'), 'alerts@hdfcbank.net');
    assert.equal(extractEmailAddress('alerts@hdfcbank.net'), 'alerts@hdfcbank.net');
  });
  test('only exact allowlisted addresses are trusted', () => {
    assert.equal(isTrustedSender('HDFC <alerts@hdfcbank.net>', TRUSTED), true);
    assert.equal(isTrustedSender('Fake <alerts@hdfcbank.net.evil.com>', TRUSTED), false);
    assert.equal(isTrustedSender('"alerts@hdfcbank.net" <attacker@gmail.com>', TRUSTED), false);
    assert.equal(isTrustedSender('alerts@hdfcbank.net', []), false);
  });
});

describe('Gmail sender authentication (DKIM / DMARC)', () => {
  test('passes with DMARC pass aligned to From domain', () => {
    assert.equal(checkEmailAuthentication(GOOD_AUTH, 'alerts@hdfcbank.net').ok, true);
  });
  test('fails on dmarc/dkim fail or a forged lower header', () => {
    assert.equal(checkEmailAuthentication(['mx.google.com; dkim=fail header.i=@hdfcbank.net; spf=softfail; dmarc=fail (p=NONE) header.from=hdfcbank.net'], 'alerts@hdfcbank.net').ok, false);
    // Topmost header is Gmail's real verdict (fail); a forged "pass" lower down must be ignored.
    assert.equal(checkEmailAuthentication([
      'mx.google.com; spf=fail smtp.mailfrom=evil.com; dmarc=fail header.from=hdfcbank.net',
      'mx.google.com; dkim=pass header.i=@hdfcbank.net; dmarc=pass header.from=hdfcbank.net'
    ], 'alerts@hdfcbank.net').ok, false);
    assert.equal(checkEmailAuthentication(['evil.example; dkim=pass header.i=@hdfcbank.net'], 'alerts@hdfcbank.net').ok, false);
    assert.equal(checkEmailAuthentication([], 'alerts@hdfcbank.net').ok, false);
  });
  test('DKIM pass for another domain is not aligned', () => {
    assert.equal(checkEmailAuthentication(['mx.google.com; dkim=pass header.i=@gmail.com; dmarc=fail header.from=hdfcbank.net'], 'alerts@hdfcbank.net').ok, false);
  });
});

describe('Credited amount extraction', () => {
  test('prefers the credited amount over balances', () => {
    assert.equal(extractCreditAmountPaise('Available balance Rs 52,410.00. Rs.3,000.00 has been credited to a/c'), 300000);
    assert.equal(extractCreditAmountPaise('Your a/c XX12 is credited with INR 1,250.50 on 01-12'), 125050);
    assert.equal(extractCreditAmountPaise('Amount Credited: ₹ 999'), 99900);
  });
});

describe('evaluateUtrClaim', () => {
  const base = { utr: UTR, expectedPaise: 300000, linkCreatedAt: created, trustedSenders: TRUSTED };

  test('full payment from trusted, authenticated sender -> MATCHED FULL', () => {
    const v = evaluateUtrClaim({ ...base, emails: [mail()] });
    assert.equal(v.outcome, 'MATCHED');
    assert.equal(v.kind, 'FULL');
    assert.equal(v.amountPaise, 300000);
    assert.equal(v.remainingPaise, 0);
  });

  test('partial payment -> MATCHED PARTIAL with remaining', () => {
    const v = evaluateUtrClaim({ ...base, emails: [mail({ body: `Rs.1000.00 has been credited to your account. UPI Ref ${UTR}` })] });
    assert.equal(v.outcome, 'MATCHED');
    assert.equal(v.kind, 'PARTIAL');
    assert.equal(v.amountPaise, 100000);
    assert.equal(v.remainingPaise, 200000);
  });

  test('fake "₹3000 credited" mail from an untrusted sender never matches', () => {
    const fake = mail({ from: 'HDFC Bank <hdfc.alerts.india@gmail.com>', authResults: ['mx.google.com; dkim=pass header.i=@gmail.com; dmarc=pass header.from=gmail.com'] });
    const v = evaluateUtrClaim({ ...base, emails: [fake] });
    assert.equal(v.outcome, 'NOT_FOUND');
    assert.equal(v.diagnostics.untrusted, 1);
  });

  test('spoofed From of the trusted address without DKIM/DMARC pass is rejected', () => {
    const spoof = mail({ authResults: ['mx.google.com; spf=fail smtp.mailfrom=evil.com; dmarc=fail (p=NONE) header.from=hdfcbank.net'] });
    const v = evaluateUtrClaim({ ...base, emails: [spoof] });
    assert.equal(v.outcome, 'NOT_FOUND');
    assert.equal(v.diagnostics.unauthenticated, 1);
  });

  test('mail without the exact UTR token does not match', () => {
    const v = evaluateUtrClaim({ ...base, emails: [mail({ body: 'Rs.3000.00 has been credited. Ref 4123456789019' })] });
    assert.equal(v.outcome, 'NOT_FOUND');
    assert.equal(v.diagnostics.withUtr, 0);
  });

  test('credit received long before the link was created is rejected', () => {
    const v = evaluateUtrClaim({ ...base, emails: [mail({ date: '2026-11-28T10:00:00Z' })] });
    assert.equal(v.outcome, 'NOT_FOUND');
    assert.equal(v.diagnostics.tooOld, 1);
  });

  test('debit alert with the UTR is not a credit', () => {
    const v = evaluateUtrClaim({ ...base, emails: [mail({ subject: 'Debit alert', body: `Rs.3000.00 has been debited from your account. UPI Ref ${UTR}` })] });
    assert.equal(v.outcome, 'NOT_FOUND');
  });

  test('no trusted senders configured -> never matches', () => {
    const v = evaluateUtrClaim({ ...base, trustedSenders: [], emails: [mail()] });
    assert.equal(v.outcome, 'NO_TRUSTED_SENDERS');
  });
});

describe('Pay page mode and UPI URIs', () => {
  test('QR up to ₹2000, Copy & Pay above', () => {
    assert.equal(payModeFor(200000), 'QR');
    assert.equal(payModeFor(200001), 'COPY_PAY');
    assert.equal(payModeFor(150000), 'QR');
  });
  test('builds UPI URIs with and without amount', () => {
    assert.equal(buildUpiUri({ vpa: 'shop@okhdfc', payeeName: 'Shop Name', amountPaise: 150000, note: 'O1' }), 'upi://pay?pa=shop%40okhdfc&pn=Shop%20Name&am=1500.00&cu=INR&tn=O1');
    assert.equal(buildUpiUri({ vpa: 'shop@okhdfc', payeeName: 'Shop', includeAmount: false }), 'upi://pay?pa=shop%40okhdfc&pn=Shop&cu=INR');
  });
});
