import crypto from 'node:crypto';

const TARGET_WALLET_EMAIL = (process.env.INFRAVAN_WALLET_EMAIL || 'sachinkakade24jul@gmail.com').trim().toLowerCase();
const INFRAVAN_CONSOLE_BASE = (process.env.INFRAVAN_CONSOLE_API_BASE || 'https://infravan.tech').replace(/\/+$/, '');
const BRIDGE_SECRET = process.env.PG_WALLET_BRIDGE_SECRET || process.env.BRIDGE_SECRET_KEY || 'infravan_bridge_sec_99a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4';
const FEE_RATE = 0.019; // Exact 1.9% fee

let cachedWallet = null;
let cachedWalletAt = 0;
const WALLET_CACHE_TTL_MS = 4000;

function signText(text) {
  return crypto.createHmac('sha256', BRIDGE_SECRET).update(text).digest('hex');
}

export function ensureWalletChargesTable(db) {
  try {
    db.execute(`
      CREATE TABLE IF NOT EXISTS infravan_wallet_charges (
        id TEXT PRIMARY KEY,
        charge_key TEXT NOT NULL UNIQUE,
        merchant_id TEXT NOT NULL,
        payment_session_id TEXT NOT NULL,
        order_id TEXT NOT NULL,
        utr TEXT,
        payment_status TEXT NOT NULL,
        paid_paise INTEGER NOT NULL,
        paid_inr REAL NOT NULL,
        fee_inr REAL NOT NULL,
        fee_usd REAL NOT NULL DEFAULT 0,
        wallet_currency TEXT NOT NULL DEFAULT 'INR',
        wallet_after_formatted TEXT,
        sync_status TEXT NOT NULL DEFAULT 'PENDING',
        error_message TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
  } catch {}
}

function isTestEnvironment() {
  return process.env.NODE_ENV === 'test'
    || process.env.INFRAVAN_WALLET_DISABLE === 'true'
    || process.argv.includes('--test')
    || process.execArgv.includes('--test');
}

export function isWithoutWalletMode(db, merchantId = '00000000-0000-0000-0000-000000000001') {
  if (isTestEnvironment()) {
    return true;
  }
  try {
    const row = db.queryOne('SELECT branding FROM merchants WHERE id = ?', [merchantId]);
    if (!row || !row.branding) return false;
    const branding = typeof row.branding === 'string' ? JSON.parse(row.branding) : row.branding;
    return Boolean(branding?.withoutWalletMode);
  } catch {
    return false;
  }
}

export function setWithoutWalletMode(db, merchantId = '00000000-0000-0000-0000-000000000001', enabled = false) {
  const row = db.queryOne('SELECT branding FROM merchants WHERE id = ?', [merchantId]);
  let branding = {};
  if (row?.branding) {
    try {
      branding = typeof row.branding === 'string' ? JSON.parse(row.branding) : { ...row.branding };
    } catch {}
  }
  branding.withoutWalletMode = Boolean(enabled);
  db.execute('UPDATE merchants SET branding = ?, updated_at = datetime(\'now\') WHERE id = ?', [
    JSON.stringify(branding),
    merchantId
  ]);
  invalidateWalletCache();
  return branding.withoutWalletMode;
}

export function invalidateWalletCache() {
  cachedWallet = null;
  cachedWalletAt = 0;
}

export async function getInfravanWalletStatus(db, merchantId = '00000000-0000-0000-0000-000000000001', { forceRefresh = false, requiredAmountPaise = 0 } = {}) {
  const withoutWalletMode = isWithoutWalletMode(db, merchantId);

  if (isTestEnvironment()) {
    return {
      email: TARGET_WALLET_EMAIL,
      withoutWalletMode: true,
      balanceUsd: 0,
      currency: 'INR',
      symbol: '₹',
      balanceInCurrency: 0,
      formattedBalance: '₹0.00 INR',
      hasCredits: true,
      blocked: false,
      updatedAt: new Date().toISOString()
    };
  }

  const computeBlocked = (w) => {
    if (withoutWalletMode) return false;
    if (!w || !w.hasCredits) return true;
    const reqPaise = Number(requiredAmountPaise || 0);
    if (reqPaise > 0) {
      const requiredFeeInr = (reqPaise / 100) * FEE_RATE;
      const walletInr = w.currency === 'INR'
        ? Number(w.balanceInCurrency || 0)
        : Number(w.balanceUsd || 0) * Number(w.inrRate || 87.5);
      if (walletInr < requiredFeeInr) return true;
    }
    return false;
  };

  const now = Date.now();
  if (!forceRefresh && cachedWallet && (now - cachedWalletAt) < WALLET_CACHE_TTL_MS) {
    return {
      ...cachedWallet,
      withoutWalletMode,
      blocked: computeBlocked(cachedWallet)
    };
  }

  try {
    const ts = String(now);
    const sig = signText(`${TARGET_WALLET_EMAIL}:${ts}`);
    const url = `${INFRAVAN_CONSOLE_BASE}/api/pg-wallet?email=${encodeURIComponent(TARGET_WALLET_EMAIL)}&ts=${ts}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'x-pg-signature': sig,
        'Accept': 'application/json'
      },
      signal: controller.signal
    });
    clearTimeout(timer);

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }

    cachedWallet = {
      email: data.email || TARGET_WALLET_EMAIL,
      balanceUsd: Number(data.balanceUsd || 0),
      currency: data.currency || 'INR',
      symbol: data.symbol || '₹',
      exchangeRate: Number(data.exchangeRate || 87.5),
      inrRate: Number(data.inrRate || 87.5),
      balanceInCurrency: Number(data.balanceInCurrency || 0),
      formattedBalance: data.formattedBalance || '₹0.00 INR',
      hasCredits: Boolean(data.hasCredits),
      updatedAt: data.updatedAt || new Date().toISOString(),
      error: null
    };
    cachedWalletAt = Date.now();

    return {
      ...cachedWallet,
      withoutWalletMode,
      blocked: computeBlocked(cachedWallet)
    };
  } catch (err) {
    const fallback = cachedWallet || {
      email: TARGET_WALLET_EMAIL,
      balanceUsd: 0,
      currency: 'INR',
      symbol: '₹',
      inrRate: 87.5,
      balanceInCurrency: 0,
      formattedBalance: 'Syncing...',
      hasCredits: false,
      updatedAt: new Date().toISOString()
    };
    return {
      ...fallback,
      withoutWalletMode,
      blocked: computeBlocked(fallback),
      error: err.message
    };
  }
}

export async function chargeInfravanWalletForPayment(db, {
  merchantId = '00000000-0000-0000-0000-000000000001',
  paymentId,
  orderId,
  utr = null,
  status = 'SUCCESS',
  paidPaise
}) {
  ensureWalletChargesTable(db);

  const numericPaise = Number(paidPaise || 0);
  if (!Number.isFinite(numericPaise) || numericPaise <= 0) {
    return { charged: false, skipped: true, reason: 'ZERO_AMOUNT' };
  }

  const chargeKey = `${paymentId}:${utr || 'none'}`;
  const existing = db.queryOne('SELECT id, sync_status FROM infravan_wallet_charges WHERE charge_key = ?', [chargeKey]);
  if (existing && (existing.sync_status === 'SYNCED' || existing.sync_status === 'FREE_MODE')) {
    return { charged: true, alreadyProcessed: true, chargeKey };
  }

  const paidInr = Number((numericPaise / 100).toFixed(2));
  const feeInr = Number((paidInr * FEE_RATE).toFixed(4));
  const id = existing?.id || crypto.randomUUID();

  if (isWithoutWalletMode(db, merchantId)) {
    if (!existing) {
      db.execute(`
        INSERT INTO infravan_wallet_charges (id, charge_key, merchant_id, payment_session_id, order_id, utr, payment_status, paid_paise, paid_inr, fee_inr, fee_usd, wallet_currency, wallet_after_formatted, sync_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'INR', 'Free Calls Mode', 'FREE_MODE')
      `, [id, chargeKey, merchantId, paymentId, orderId || paymentId, utr, status, numericPaise, paidInr]);
    }
    return { charged: false, freeMode: true, chargeKey };
  }

  try {
    const rawBody = JSON.stringify({
      email: TARGET_WALLET_EMAIL,
      chargeKey,
      paymentId,
      orderId,
      utr,
      status,
      paidPaise: numericPaise
    });
    const sig = signText(rawBody);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    const res = await fetch(`${INFRAVAN_CONSOLE_BASE}/api/pg-wallet/charge`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-pg-signature': sig
      },
      body: rawBody,
      signal: controller.signal
    });
    clearTimeout(timer);

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }

    const feeUsd = Number(data.feeUsd || 0);
    const actualFeeInr = Number(data.feeInr ?? feeInr);
    const formattedAfter = data.formattedBalance || null;
    const currency = data.currency || 'INR';

    if (existing) {
      db.execute(`
        UPDATE infravan_wallet_charges
        SET fee_inr = ?, fee_usd = ?, wallet_currency = ?, wallet_after_formatted = ?, sync_status = 'SYNCED', error_message = NULL
        WHERE id = ?
      `, [actualFeeInr, feeUsd, currency, formattedAfter, id]);
    } else {
      db.execute(`
        INSERT INTO infravan_wallet_charges (id, charge_key, merchant_id, payment_session_id, order_id, utr, payment_status, paid_paise, paid_inr, fee_inr, fee_usd, wallet_currency, wallet_after_formatted, sync_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SYNCED')
      `, [id, chargeKey, merchantId, paymentId, orderId || paymentId, utr, status, numericPaise, paidInr, actualFeeInr, feeUsd, currency, formattedAfter]);
    }

    // Update cached wallet immediately
    cachedWallet = {
      email: TARGET_WALLET_EMAIL,
      balanceUsd: Number(data.balanceUsd || 0),
      currency,
      symbol: data.symbol || '₹',
      balanceInCurrency: Number(data.balanceInCurrency || 0),
      formattedBalance: formattedAfter || '₹0.00 INR',
      hasCredits: Number(data.balanceUsd || 0) > 0 && Number(data.balanceInCurrency || 0) > 0,
      updatedAt: new Date().toISOString(),
      error: null
    };
    cachedWalletAt = Date.now();

    return {
      charged: true,
      feeInr: actualFeeInr,
      feeUsd,
      formattedBalance: formattedAfter
    };
  } catch (err) {
    if (!existing) {
      db.execute(`
        INSERT INTO infravan_wallet_charges (id, charge_key, merchant_id, payment_session_id, order_id, utr, payment_status, paid_paise, paid_inr, fee_inr, fee_usd, sync_status, error_message)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'FAILED', ?)
      `, [id, chargeKey, merchantId, paymentId, orderId || paymentId, utr, status, numericPaise, paidInr, feeInr, err.message]);
    } else {
      db.execute(`UPDATE infravan_wallet_charges SET sync_status = 'FAILED', error_message = ? WHERE id = ?`, [err.message, id]);
    }
    return { charged: false, error: err.message };
  }
}

export function getWalletChargeHistory(db, merchantId = '00000000-0000-0000-0000-000000000001', limit = 100) {
  ensureWalletChargesTable(db);
  try {
    return db.query(`
      SELECT id, charge_key, payment_session_id, order_id, utr, payment_status,
             paid_paise, paid_inr, fee_inr, fee_usd, wallet_currency,
             wallet_after_formatted, sync_status, error_message, created_at
      FROM infravan_wallet_charges
      WHERE merchant_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `, [merchantId, limit]);
  } catch {
    return [];
  }
}

