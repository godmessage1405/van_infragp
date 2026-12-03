import crypto from 'node:crypto';
import { HttpServer } from '../server.js';
import { toPaise, toRupeesString, generateHmac } from '@youpi/common';
import { TrustedSenderRepository } from '@youpi/db';
import { verifyAdminRequest } from '../services/admin-auth.js';
import { getInfravanWalletStatus } from '../services/infravan-wallet.service.js';

/**
 * UTR Payment Link routes.
 *
 * Merchant (server-to-server, signed):
 *   POST /api/v1/paylinks                      create a link for exactly one order/amount
 * Customer (public, link id is an unguessable UUID):
 *   GET  /api/v1/paylinks/:id                  state for the pay page (polled while processing)
 *   POST /api/v1/paylinks/:id/utr              submit 12-digit UTR -> verification starts
 *   POST /api/v1/paylinks/:id/remaining        PARTIAL link -> child link for the remaining amount
 * Admin (merchant-admin session token required):
 *   GET/POST /api/v1/admin/trusted-senders     list / replace|add trusted bank-alert senders
 *   DELETE   /api/v1/admin/trusted-senders/:id remove one sender
 *   GET      /api/v1/admin/utr-claims          recent UTR claims (audit)
 *
 * Merchant request signing (same shared secret as webhooks = merchant webhook secret):
 *   X-Merchant-Id: <merchant id>
 *   X-Timestamp:   <unix ms>
 *   X-Signature:   sha256=<hex HMAC-SHA256(webhookSecret, `${timestamp}.${rawBody}`)>
 */
export function registerPaylinkRoutes(server, ctx) {
  const svc = ctx.paylinkService;
  const trustedRepo = ctx.trustedSenderRepo;
  const toleranceMs = Number(process.env.PAYLINK_SIGNATURE_TOLERANCE_MS || 5 * 60 * 1000);

  const readRaw = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 256 * 1024) { reject(new Error('Payload Too Large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

  const sendError = (res, err) => {
    const status = err.status || 500;
    HttpServer.json(res, status, { error: err.code || 'INTERNAL_ERROR', message: err.message });
  };

  const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim() || null;

  function resolveCheckoutBase(req) {
    if (process.env.PUBLIC_CHECKOUT_URL) return process.env.PUBLIC_CHECKOUT_URL.replace(/\/+$/, '');
    const fwdHost = req.headers['x-forwarded-host'];
    if (fwdHost && !/localhost|127\.0\.0\.1/.test(fwdHost)) {
      const proto = req.headers['x-forwarded-proto'] || 'https';
      return `${proto}://${String(fwdHost).replace(/^pg-api\./i, 'pg.').replace(/^pg-admin\./i, 'pg.')}`;
    }
    return (ctx.checkoutBaseUrl || 'http://localhost:7000').replace(/\/+$/, '');
  }

  /** Verifies the merchant HMAC request signature. Returns the merchant or throws. */
  function authenticateMerchant(req, rawBody) {
    const merchantId = String(req.headers['x-merchant-id'] || '');
    const ts = String(req.headers['x-timestamp'] || '');
    const sig = String(req.headers['x-signature'] || '').replace(/^sha256=/, '');
    const merchant = merchantId ? ctx.merchantRepo.findById(merchantId) : null;
    if (!merchant || !merchant.webhookSecret) throw Object.assign(new Error('Unknown merchant'), { status: 401, code: 'UNAUTHORIZED' });
    const tsNum = Number(ts);
    if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > toleranceMs) {
      throw Object.assign(new Error('Stale or missing X-Timestamp'), { status: 401, code: 'STALE_TIMESTAMP' });
    }
    const expected = generateHmac(`${ts}.${rawBody}`, merchant.webhookSecret);
    const a = Buffer.from(expected, 'hex');
    const b = Buffer.from(/^[0-9a-f]{64}$/i.test(sig) ? sig : '00', 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw Object.assign(new Error('Invalid X-Signature'), { status: 401, code: 'INVALID_SIGNATURE' });
    }
    return merchant;
  }

  const linkResponse = (req, link, created) => ({
    linkId: link.id,
    paymentId: link.id,
    orderId: link.orderId,
    amount: toRupeesString(link.amountPaise),
    amountPaise: Number(link.amountPaise),
    status: link.status,
    created,
    paymentUrl: `${resolveCheckoutBase(req)}/paylink/${link.id}`
  });

  // ------------------------------------------------------------------ merchant
  server.post('/api/v1/paylinks', async (req, res) => {
    try {
      const raw = await readRaw(req);
      const merchant = authenticateMerchant(req, raw);
      let body;
      try { body = JSON.parse(raw || '{}'); } catch { throw Object.assign(new Error('Malformed JSON'), { status: 400, code: 'BAD_JSON' }); }

      let amountPaise;
      if (body.amountPaise != null) amountPaise = Number(body.amountPaise);
      else {
        try { amountPaise = Number(toPaise(String(body.amount))); } catch { amountPaise = NaN; }
      }
      const { link, created } = svc.createLink({
        merchant,
        orderId: body.orderId,
        amountPaise,
        metadata: body.metadata,
        returnUrl: body.returnUrl,
        customer: body.customer,
        description: body.description
      });
      HttpServer.json(res, created ? 201 : 200, linkResponse(req, link, created));
    } catch (err) {
      sendError(res, err);
    }
  });

  // ------------------------------------------------------------------ public
  server.get('/api/v1/paylinks/:id', async (req, res, params) => {
    try {
      const state = svc.publicState(params.id);
      const wallet = await getInfravanWalletStatus(ctx.db, '00000000-0000-0000-0000-000000000001', {
        requiredAmountPaise: state.amountPaise
      });
      HttpServer.json(res, 200, { ...state, walletBlocked: Boolean(wallet.blocked) });
    } catch (err) {
      sendError(res, err);
    }
  });

  server.post('/api/v1/paylinks/:id/utr', async (req, res, params) => {
    try {
      const currentState = svc.publicState(params.id);
      const wallet = await getInfravanWalletStatus(ctx.db, '00000000-0000-0000-0000-000000000001', {
        requiredAmountPaise: currentState.amountPaise
      });
      if (wallet.blocked) {
        HttpServer.json(res, 402, {
          error: 'INSUFFICIENT_INFRAVAN_CREDITS',
          message: 'Infravan Credits are not Enough to Process this Transaction'
        });
        return;
      }
      const body = await HttpServer.parseBody(req);
      svc.submitUtr(params.id, body.utr, { clientIp: clientIp(req) });
      HttpServer.json(res, 202, { ...svc.publicState(params.id), walletBlocked: false });
    } catch (err) {
      sendError(res, err);
    }
  });

  server.post('/api/v1/paylinks/:id/remaining', async (req, res, params) => {
    try {
      const { link, created } = svc.createRemainingLink(params.id);
      HttpServer.json(res, created ? 201 : 200, linkResponse(req, link, created));
    } catch (err) {
      sendError(res, err);
    }
  });

  // ------------------------------------------------------------------ admin
  const resolveAdminMerchant = (req) => {
    const id = req.query?.merchantId || req.headers['x-merchant-id'];
    return (id && ctx.merchantRepo.findById(id)) || ctx.merchantRepo.getDefault();
  };

  const requireAdmin = (req, res) => {
    const session = verifyAdminRequest(req);
    if (!session) {
      HttpServer.json(res, 401, { error: 'UNAUTHORIZED', message: 'Admin authentication required. Please sign in.' });
      return null;
    }
    return session;
  };

  const senderPayload = (merchant) => ({
    merchantId: merchant.id,
    senders: trustedRepo.list(merchant.id),
    requireEmailAuth: svc.config.requireEmailAuth,
    note: 'Only Gmail credit alerts from these exact addresses can verify a UTR. Mail from any other sender is ignored.'
  });

  server.get('/api/v1/admin/trusted-senders', async (req, res) => {
    const session = requireAdmin(req, res);
    if (!session) return;
    HttpServer.json(res, 200, senderPayload(resolveAdminMerchant(req)));
  });

  // Body: { emails: [...] } replaces the list; or { email, label } adds one.
  server.post('/api/v1/admin/trusted-senders', async (req, res) => {
    const session = requireAdmin(req, res);
    if (!session) return;
    const merchant = resolveAdminMerchant(req);
    try {
      const body = await HttpServer.parseBody(req);
      if (Array.isArray(body.emails)) {
        trustedRepo.replace(merchant.id, body.emails, { createdBy: session.email || 'admin' });
      } else if (body.email) {
        if (!TrustedSenderRepository.normalizeEmail(body.email)) throw Object.assign(new Error('Invalid email address'), { status: 400, code: 'INVALID_EMAIL' });
        trustedRepo.add(merchant.id, body.email, { label: body.label, createdBy: session.email || 'admin' });
      } else {
        throw Object.assign(new Error('Provide emails[] or email'), { status: 400, code: 'BAD_INPUT' });
      }
      ctx.auditRepo?.log({ merchantId: merchant.id, entityType: 'TRUSTED_SENDERS', entityId: merchant.id, action: 'TRUSTED_SENDERS_UPDATED', actorType: 'ADMIN', actorId: session.email || null, details: { count: trustedRepo.list(merchant.id).length } });
      HttpServer.json(res, 200, senderPayload(merchant));
    } catch (err) {
      if (String(err.message).startsWith('INVALID_EMAIL')) {
        sendError(res, Object.assign(new Error(err.message), { status: 400, code: 'INVALID_EMAIL' }));
        return;
      }
      sendError(res, err);
    }
  });

  server.delete('/api/v1/admin/trusted-senders/:id', async (req, res, params) => {
    const session = requireAdmin(req, res);
    if (!session) return;
    const merchant = resolveAdminMerchant(req);
    const removed = trustedRepo.remove(merchant.id, decodeURIComponent(params.id));
    HttpServer.json(res, removed ? 200 : 404, { removed, ...senderPayload(merchant) });
  });

  server.get('/api/v1/admin/utr-claims', async (req, res) => {
    const session = requireAdmin(req, res);
    if (!session) return;
    const merchant = resolveAdminMerchant(req);
    const rows = ctx.db.query(`
      SELECT c.id, c.utr, c.status, c.reason, c.attempts, c.matched_amount_paise, c.matched_email_from, c.created_at, c.updated_at,
             s.order_id, s.amount_paise, s.status AS link_status
      FROM utr_claims c JOIN payment_sessions s ON s.id = c.payment_session_id
      WHERE c.merchant_id = ? ORDER BY c.created_at DESC LIMIT 100
    `, [merchant.id]);
    HttpServer.json(res, 200, { claims: rows });
  });
}
