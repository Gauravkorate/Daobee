'use strict';

const crypto = require('crypto');
const { isValidUpi } = require('./security');

const MIN_DEPOSIT = 100;
const MAX_DEPOSIT = 100000;
const MIN_WITHDRAW = 240;
const MAX_WITHDRAW = null; // No upper limit beyond available wallet balance
const WITHDRAW_FEE_PCT = 6; // 6% platform service charge on withdrawals
const PAYOUT_WINDOW_HOURS = 24;
const ALLOWED_METHODS = ['UPI', 'Debit Card', 'Net Banking'];

const ALLOWED_RUPAYX_HOSTS = new Set(['rupayex.net', 'www.rupayex.net']);

function getRuPayXConfig() {
  const token = String(process.env.RUPAYX_API_TOKEN || '').trim();
  const baseUrl = String(process.env.RUPAYX_API_BASE_URL || 'https://rupayex.net/api').trim().replace(/\/+$/, '');
  let statusPath = String(process.env.RUPAYX_STATUS_PATH || '/order-status').trim();
  // Auto-normalize legacy placeholder path so existing Render env configs work immediately
  if (!statusPath || statusPath === '/check-order-status') statusPath = '/order-status';
  const webhookSecret = String(process.env.RUPAYX_WEBHOOK_SECRET || '').trim();
  return { token, baseUrl, statusPath, webhookSecret };
}

function getUpiGatewayConfig() {
  const baseUrl = String(process.env.UPI_GATEWAY_BASE_URL || '').trim().replace(/\/+$/, '');
  const apiKey = String(process.env.UPI_GATEWAY_API_KEY || '').trim();
  const apiSecret = String(process.env.UPI_GATEWAY_API_SECRET || '').trim();
  return { baseUrl, apiKey, apiSecret };
}

function isValidUpiGatewayBaseUrl(baseUrl) {
  if (!baseUrl) return false;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol === 'https:') return true;
    const host = parsed.hostname.toLowerCase();
    return parsed.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost');
  } catch {
    return false;
  }
}

function isUpiGatewayConfigured() {
  const { baseUrl, apiKey, apiSecret } = getUpiGatewayConfig();
  return Boolean(isValidUpiGatewayBaseUrl(baseUrl) && apiKey.length > 0 && apiSecret.length > 0);
}

function isRuPayXConfigured() {
  const { token } = getRuPayXConfig();
  return token.length > 0;
}

function getActivePaymentMode() {
  if (isUpiGatewayConfigured()) return 'upi_gateway';
  if (isRuPayXConfigured()) return 'rupayx';
  return 'sandbox';
}

function assertAllowedRuPayXUrl(urlString) {
  const parsed = new URL(urlString);
  if (parsed.protocol !== 'https:') {
    throw new Error('Payment gateway URL must use HTTPS.');
  }
  if (!ALLOWED_RUPAYX_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('Disallowed payment gateway host.');
  }
  return parsed.toString();
}

function generateOrderId() {
  return `DAOBEE_${Date.now().toString(36).toUpperCase()}_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

function calculateWithdrawal(amount) {
  const grossAmount = Math.floor(Number(amount));
  if (!Number.isSafeInteger(grossAmount) || grossAmount < MIN_WITHDRAW) {
    return { ok: false, error: `Minimum withdrawal is ₹${MIN_WITHDRAW}.` };
  }
  const feeAmount = Math.round((grossAmount * WITHDRAW_FEE_PCT) / 100);
  const netAmount = grossAmount - feeAmount;
  return {
    ok: true,
    grossAmount,
    feePct: WITHDRAW_FEE_PCT,
    feeAmount,
    netAmount,
    payoutWindowHours: PAYOUT_WINDOW_HOURS,
  };
}

function createSandboxDeposit({ amount, method = 'UPI' }) {
  const cleanAmount = Math.floor(Number(amount));
  if (!Number.isSafeInteger(cleanAmount) || cleanAmount < MIN_DEPOSIT) {
    return { ok: false, error: `Minimum deposit is ₹${MIN_DEPOSIT}.` };
  }
  if (cleanAmount > MAX_DEPOSIT) {
    return { ok: false, error: `Maximum deposit is ₹${MAX_DEPOSIT} per transaction.` };
  }
  const cleanMethod = ALLOWED_METHODS.includes(method) ? method : 'UPI';
  const refId = `sbx_dep_${crypto.randomBytes(12).toString('hex')}`;
  return {
    ok: true,
    mode: 'sandbox',
    amount: cleanAmount,
    method: cleanMethod,
    refId,
  };
}

function createWithdrawalRequest({ amount, upiId }) {
  const calc = calculateWithdrawal(amount);
  if (!calc.ok) return calc;

  const cleanUpi = String(upiId || '').trim().slice(0, 64);
  if (!isValidUpi(cleanUpi)) {
    return { ok: false, error: 'Enter a valid UPI ID (e.g. name@upi) to withdraw.' };
  }

  const activeMode = getActivePaymentMode();
  const refId = `wd_${crypto.randomBytes(10).toString('hex')}`;
  return {
    ok: true,
    mode: activeMode === 'sandbox' ? 'sandbox_pending_24h' : `${activeMode}_pending_24h`,
    ...calc,
    upiId: cleanUpi,
    refId,
  };
}

async function createRuPayXOrder({ amount, orderId, redirectUrl, customerMobile = '', remark1 = 'Daobee Deposit' }) {
  const cfg = getRuPayXConfig();
  if (!cfg.token) {
    return { ok: false, error: 'RuPayX API token is not configured in .env.' };
  }

  const cleanAmount = Math.floor(Number(amount));
  if (!Number.isSafeInteger(cleanAmount) || cleanAmount < MIN_DEPOSIT || cleanAmount > MAX_DEPOSIT) {
    return { ok: false, error: `Deposit amount must be between ₹${MIN_DEPOSIT} and ₹${MAX_DEPOSIT}.` };
  }

  const endpoint = assertAllowedRuPayXUrl(`${cfg.baseUrl}/create-order`);
  const form = new URLSearchParams();
  form.set('user_token', cfg.token);
  form.set('amount', String(cleanAmount));
  form.set('order_id', String(orderId));
  form.set('redirect_url', String(redirectUrl));
  if (customerMobile) form.set('customer_mobile', String(customerMobile).slice(0, 15));
  if (remark1) form.set('remark1', String(remark1).slice(0, 80));

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'X-Api-Token': cfg.token,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(12000),
    });

    const data = await res.json().catch(() => ({}));
    const paymentUrl = (
      data?.result?.payment_url ||
      data?.payment_url ||
      data?.data?.payment_url ||
      data?.url ||
      ''
    );

    if (!res.ok || !paymentUrl || (data?.status === false)) {
      return {
        ok: false,
        error: data?.message || data?.msg || `RuPayX order creation failed (HTTP ${res.status}).`,
      };
    }

    return {
      ok: true,
      mode: 'rupayx',
      orderId,
      amount: cleanAmount,
      paymentUrl: String(paymentUrl),
    };
  } catch {
    return { ok: false, error: 'Could not reach RuPayX payment gateway right now. Please try again.' };
  }
}

async function checkRuPayXOrderStatus({ orderId }) {
  const cfg = getRuPayXConfig();
  if (!cfg.token) {
    return { ok: false, paid: false, error: 'RuPayX API token is not configured.' };
  }

  const safePath = cfg.statusPath.startsWith('/') ? cfg.statusPath : `/${cfg.statusPath}`;
  const endpoint = assertAllowedRuPayXUrl(
    `${cfg.baseUrl}${safePath}?order_id=${encodeURIComponent(String(orderId))}`,
  );

  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: {
        'X-Api-Token': cfg.token,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(12000),
    });

    const data = await res.json().catch(() => ({}));
    if (data?.order_id && String(data.order_id) !== String(orderId)) {
      return { ok: false, paid: false, rawStatus: 'ORDER_MISMATCH', amount: 0, error: 'Order ID mismatch from gateway.' };
    }

    const rawStatus = String(
      data?.payment_status ||
      data?.trade_status ||
      data?.result?.payment_status ||
      data?.result?.txnStatus ||
      data?.result?.status ||
      data?.data?.payment_status ||
      data?.data?.status ||
      '',
    ).toUpperCase();

    const paid = ['SUCCESS', 'COMPLETED', 'PAID', 'SETTLED', 'SUCCESSFUL', 'CAPTURED'].includes(rawStatus);
    const amount = Number(data?.amount || data?.result?.amount || data?.data?.amount || 0);

    return {
      ok: res.ok,
      paid,
      rawStatus,
      amount,
    };
  } catch {
    return { ok: false, paid: false, error: 'Could not verify order status with RuPayX.' };
  }
}

function verifyWebhookHmac(rawBody, signatureHeader, webhookSecret) {
  if (!rawBody || !signatureHeader || !webhookSecret) return false;
  const expected = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
  const bufA = Buffer.from(String(signatureHeader).trim(), 'utf8');
  const bufB = Buffer.from(expected, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function createUpiGatewayOrder({ amount, orderId, redirectUrl = '', customerName = '', customerEmail = '', note = 'Daobee Deposit' }) {
  const cfg = getUpiGatewayConfig();
  if (!isUpiGatewayConfigured()) {
    return { ok: false, error: 'Self-hosted UPI Gateway is not configured.' };
  }

  const cleanAmount = Math.floor(Number(amount));
  if (!Number.isSafeInteger(cleanAmount) || cleanAmount < MIN_DEPOSIT || cleanAmount > MAX_DEPOSIT) {
    return { ok: false, error: `Deposit amount must be between ₹${MIN_DEPOSIT} and ₹${MAX_DEPOSIT}.` };
  }

  const endpoint = `${cfg.baseUrl}/api/v1/orders`;
  const basePayload = {
    amount: cleanAmount,
    client_order_id: String(orderId).slice(0, 64),
    customer_name: String(customerName || 'Daobee Player').slice(0, 100),
    customer_email: customerEmail ? String(customerEmail).slice(0, 255) : undefined,
    note: String(note || 'Daobee Deposit').slice(0, 50),
  };

  const canRedirect = typeof redirectUrl === 'string' && redirectUrl.startsWith('https://');
  const sendRequest = async (includeRedirect) => {
    const body = includeRedirect && canRedirect ? { ...basePayload, redirect_url: redirectUrl } : basePayload;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'X-Api-Key': cfg.apiKey,
        'X-Api-Secret': cfg.apiSecret,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => ({}));
    return { res, data };
  };

  try {
    let { res, data } = await sendRequest(canRedirect);
    // If redirect_url fails domain allowlist validation before merchant finishes Settings, retry without it
    if (res.status === 422 && canRedirect && data?.errors?.redirect_url) {
      ({ res, data } = await sendRequest(false));
    }

    const paymentUrl = String(data?.data?.payment_url || '');
    if (!res.ok || !paymentUrl || data?.success === false) {
      return {
        ok: false,
        error: data?.message || `UPI Gateway order creation failed (HTTP ${res.status}).`,
      };
    }

    return {
      ok: true,
      mode: 'upi_gateway',
      orderId,
      gatewayOrderId: String(data?.data?.order_id || ''),
      amount: cleanAmount,
      paymentUrl,
    };
  } catch {
    return { ok: false, error: 'Could not reach self-hosted UPI Gateway right now. Please try again.' };
  }
}

async function checkUpiGatewayOrderStatus({ orderId }) {
  const cfg = getUpiGatewayConfig();
  if (!isUpiGatewayConfigured()) {
    return { ok: false, paid: false, error: 'Self-hosted UPI Gateway is not configured.' };
  }

  const endpoint = `${cfg.baseUrl}/api/v1/orders/${encodeURIComponent(String(orderId))}`;
  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: {
        'X-Api-Key': cfg.apiKey,
        'X-Api-Secret': cfg.apiSecret,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(12000),
    });

    const data = await res.json().catch(() => ({}));
    const orderData = data?.data || {};
    if (orderData.client_order_id && String(orderData.client_order_id) !== String(orderId)) {
      return { ok: false, paid: false, rawStatus: 'ORDER_MISMATCH', amount: 0, error: 'Order ID mismatch from gateway.' };
    }

    const rawStatus = String(orderData.status || '').toUpperCase();
    const paid = ['PAID', 'SUCCESS', 'COMPLETED', 'SETTLED'].includes(rawStatus);
    const amount = Number(orderData.amount || 0);

    return {
      ok: res.ok,
      paid,
      rawStatus,
      amount,
    };
  } catch {
    return { ok: false, paid: false, error: 'Could not verify order status with UPI Gateway.' };
  }
}

module.exports = {
  MIN_DEPOSIT,
  MAX_DEPOSIT,
  MIN_WITHDRAW,
  MAX_WITHDRAW,
  WITHDRAW_FEE_PCT,
  PAYOUT_WINDOW_HOURS,
  ALLOWED_METHODS,
  isUpiGatewayConfigured,
  isRuPayXConfigured,
  getActivePaymentMode,
  getUpiGatewayConfig,
  generateOrderId,
  calculateWithdrawal,
  createSandboxDeposit,
  createWithdrawalRequest,
  createUpiGatewayOrder,
  checkUpiGatewayOrderStatus,
  createRuPayXOrder,
  checkRuPayXOrderStatus,
  verifyWebhookHmac,
};
