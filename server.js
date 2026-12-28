'use strict';

/**
 * Daobee Full-Stack Hardened Server (Zero Third-Party Dependencies)
 *  - REST API with HttpOnly SameSite=Strict JWT cookies + CSRF double-submit token
 *  - scrypt password hashing + RFC-6238 TOTP MFA + server-side rate limiting
 *  - SQLite persistence (node:sqlite) with atomic wallet & match settlement
 *  - Real-time RFC-6455 WebSocket matchmaking + WebRTC video signaling + server anti-cheat
 *  - Strict CSP, anti-clickjacking, nosniff, CORS allow-list, allow-listed static assets
 */

const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const { createDatabase, DAILY_FREE_GAMES } = require('./backend/db');
const {
  ALLOWED_EMOJI,
  AUTH_COOKIE,
  CSRF_COOKIE,
  JWT_TTL_SECONDS,
  MFA_TICKET_TTL_SECONDS,
  loadOrCreateSecret,
  hashPassword,
  verifyPassword,
  signJwt,
  verifyJwt,
  parseCookies,
  isHttpsRequest,
  buildCookie,
  generateCsrfToken,
  verifyCsrf,
  generateBase32Secret,
  buildOtpAuthUri,
  verifyTotp,
  RateLimiter,
  sanitizeName,
  normalizeEmail,
  isValidEmail,
  isStrongPassword,
  decodeAndValidateJpegDataUrl,
  hashIp,
} = require('./backend/security');
const {
  MIN_DEPOSIT,
  MAX_DEPOSIT,
  MIN_WITHDRAW,
  MAX_WITHDRAW,
  WITHDRAW_FEE_PCT,
  PAYOUT_WINDOW_HOURS,
  isUpiGatewayConfigured,
  getActivePaymentMode,
  getUpiGatewayConfig,
  generateOrderId,
  createSandboxDeposit,
  createWithdrawalRequest,
  createUpiGatewayOrder,
  checkUpiGatewayOrderStatus,
  verifyWebhookHmac,
} = require('./backend/payment_adapter');

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadDotEnv(path.join(__dirname, '.env'));
const { attachWebSocketServer } = require('./backend/ws');
const { createMatchmaker, TIERS } = require('./backend/matchmaker');

const ROOT = __dirname;
const PUBLIC_DIRS = ['css', 'js', 'assets'];
const ADMIN_COOKIE = 'daobee_admin';
const ADMIN_TTL_SECONDS = 12 * 60 * 60;
const MAX_JSON_BODY = 256 * 1024; // 256 KB max JSON body (avatars are <= 120 KB)
const UUID_JPG_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/i;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "worker-src 'self'",
  'upgrade-insecure-requests',
].join('; ');

function createAppServer(options = {}) {
  const host = options.host || process.env.HOST || (process.env.RENDER ? '0.0.0.0' : '127.0.0.1');
  const port = Number(options.port ?? process.env.PORT ?? 4173);
  const dataDir = options.dataDir || process.env.DATA_DIR || path.join(ROOT, 'data');

  const allowedOrigins = new Set(
    (options.allowedOrigins || process.env.ALLOWED_ORIGIN || `http://localhost:${port},http://127.0.0.1:${port}`)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  if (process.env.RENDER_EXTERNAL_URL) {
    allowedOrigins.add(process.env.RENDER_EXTERNAL_URL.trim().replace(/\/+$/, ''));
  }

  const defaultIceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];
  let staticIceServers = defaultIceServers;
  if (process.env.ICE_SERVERS_JSON) {
    try {
      const parsed = JSON.parse(process.env.ICE_SERVERS_JSON);
      if (Array.isArray(parsed)) staticIceServers = parsed;
    } catch {
      // keep defaults
    }
  }
  const meteredDomain = String(process.env.METERED_TURN_DOMAIN || '').trim().toLowerCase();
  const meteredApiKey = String(process.env.METERED_TURN_API_KEY || '').trim();
  const meteredAllowed = /^[a-z0-9-]+\.metered\.live$/.test(meteredDomain) && meteredApiKey.length > 0;
  let cachedIceServers = null;
  let cachedIceExpiresAt = 0;

  async function resolveIceServers() {
    if (!meteredAllowed) return staticIceServers;
    if (cachedIceServers && Date.now() < cachedIceExpiresAt) return cachedIceServers;
    try {
      const url = `https://${meteredDomain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(meteredApiKey)}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const list = await res.json();
        if (Array.isArray(list) && list.length > 0) {
          cachedIceServers = [...defaultIceServers, ...list];
          cachedIceExpiresAt = Date.now() + 5 * 60 * 1000;
          return cachedIceServers;
        }
      }
    } catch {
      // fallback to STUN/static ICE servers
    }
    return staticIceServers;
  }

  const secret = loadOrCreateSecret(dataDir);
  const db = createDatabase(dataDir);
  const limiter = new RateLimiter();
  const staticCache = new Map();
  const matchmaker = createMatchmaker({
    db,
    options: {
      countdownStepMs: options.countdownStepMs,
      durationOverrideMs: options.durationOverrideMs,
    },
  });

  function isOriginAllowed(origin, req) {
    if (!origin) return true;
    if (allowedOrigins.has(origin)) return true;
    const reqHost = req?.headers?.host;
    if (reqHost && (origin === `http://${reqHost}` || origin === `https://${reqHost}`)) {
      return true;
    }
    return false;
  }

  function securityHeaders(req, extra = {}) {
    const headers = {
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(self), microphone=(self), payment=(self), geolocation=(), usb=(), serial=()',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-DNS-Prefetch-Control': 'off',
      'Cache-Control': 'no-store',
      ...extra,
    };
    if (isHttpsRequest(req)) {
      headers['Strict-Transport-Security'] = 'max-age=63072000; includeSubDomains';
    }
    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin, req)) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Access-Control-Allow-Credentials'] = 'true';
      headers.Vary = 'Origin';
    }
    return headers;
  }

  function sendJson(req, res, status, payload, extraHeaders = {}) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.writeHead(status, securityHeaders(req, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      ...extraHeaders,
    }));
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  function sendText(req, res, status, text, extraHeaders = {}) {
    const body = Buffer.from(text, 'utf8');
    res.writeHead(status, securityHeaders(req, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': body.length,
      ...extraHeaders,
    }));
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  function readRawBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_JSON_BODY) {
          reject(Object.assign(new Error('Payload too large.'), { status: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', () => reject(Object.assign(new Error('Request error.'), { status: 400 })));
    });
  }

  async function readJsonBody(req) {
    const text = await readRawBody(req);
    if (!text) return {};
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      throw Object.assign(new Error('Invalid JSON payload.'), { status: 400 });
    }
  }

  function getClientIp(req) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      return xff.split(',')[0].trim();
    }
    return req.socket?.remoteAddress || 'unknown';
  }

  async function getAuthUser(req) {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[AUTH_COOKIE];
    if (!token) return null;
    const payload = verifyJwt(token, secret, 'session');
    if (!payload || !payload.sub) return null;
    return await db.getUserById(payload.sub);
  }

  function issueSessionCookies(req, userId) {
    const secure = isHttpsRequest(req);
    const jwt = signJwt({ sub: userId, purpose: 'session' }, secret, JWT_TTL_SECONDS);
    const csrf = generateCsrfToken();
    return [
      buildCookie(AUTH_COOKIE, jwt, { httpOnly: true, sameSite: 'Strict', secure, maxAge: JWT_TTL_SECONDS }),
      buildCookie(CSRF_COOKIE, csrf, { httpOnly: false, sameSite: 'Strict', secure, maxAge: JWT_TTL_SECONDS }),
    ];
  }

  function clearSessionCookies(req) {
    const secure = isHttpsRequest(req);
    const freshCsrf = generateCsrfToken();
    return [
      buildCookie(AUTH_COOKIE, '', { httpOnly: true, sameSite: 'Strict', secure, maxAge: 0 }),
      buildCookie(CSRF_COOKIE, freshCsrf, { httpOnly: false, sameSite: 'Strict', secure, maxAge: JWT_TTL_SECONDS }),
    ];
  }

  function ensureCsrfCookieHeader(req) {
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[CSRF_COOKIE]) return null;
    const secure = isHttpsRequest(req);
    return buildCookie(CSRF_COOKIE, generateCsrfToken(), { httpOnly: false, sameSite: 'Strict', secure, maxAge: JWT_TTL_SECONDS });
  }

  function resolvePublicFile(urlPath) {
    let pathname;
    try {
      pathname = decodeURIComponent(urlPath.split('?')[0].split('#')[0]);
    } catch {
      return null;
    }
    if (pathname.includes('\0') || pathname.includes('\\')) return null;
    if (pathname === '/' || pathname === '/index.html') pathname = '/index.html';
    if (pathname === '/admin' || pathname === '/admin.html') pathname = '/admin.html';

    const segments = pathname.split('/').filter(Boolean);
    if (segments.some((s) => s === '..' || s.startsWith('.'))) return null;

    const isRootHtml = pathname === '/index.html' || pathname === '/admin.html';
    if (!isRootHtml && !PUBLIC_DIRS.includes(segments[0])) return null;

    const ext = path.extname(pathname).toLowerCase();
    if (!MIME[ext]) return null;

    const full = path.join(ROOT, ...segments);
    if (full !== ROOT && !full.startsWith(ROOT + path.sep)) return null;
    return { full, ext };
  }

  async function handleApi(req, res, pathname) {
    const method = req.method;
    const ip = getClientIp(req);
    const ipKey = hashIp(ip, secret);

    // Strict Origin check on API requests
    if (req.headers.origin && !isOriginAllowed(req.headers.origin, req)) {
      sendJson(req, res, 403, { error: 'Origin not allowed.' });
      return;
    }

    if (method === 'OPTIONS') {
      if (req.headers.origin && isOriginAllowed(req.headers.origin, req)) {
        res.writeHead(204, securityHeaders(req, {
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, X-CSRF-Token',
          'Access-Control-Max-Age': '600',
        }));
        res.end();
      } else {
        sendText(req, res, 403, 'Forbidden');
      }
      return;
    }

    // General API rate limit
    const generalRl = limiter.check(`api:${ipKey}`, 180, 60 * 1000);
    if (!generalRl.ok) {
      sendJson(req, res, 429, { error: 'Too many requests. Please slow down.' }, { 'Retry-After': String(generalRl.retryAfterSec) });
      return;
    }

    // GET /api/health
    if (method === 'GET' && pathname === '/api/health') {
      await db.ready;
      sendJson(req, res, 200, { ok: true, db: db.mode, paymentMode: getActivePaymentMode() });
      return;
    }

    await db.ready;

    const checkProviderOrderStatus = (order) => checkUpiGatewayOrderStatus({ orderId: order.order_id });
    const pushWalletUpdate = (profile, extra = {}) => {
      if (profile?.id) {
        matchmaker.notifyUser(profile.id, { type: 'wallet_updated', profile, ...extra });
      }
    };

    // GET /api/config
    if (method === 'GET' && pathname === '/api/config') {
      const csrfCookie = ensureCsrfCookieHeader(req);
      const iceServers = await resolveIceServers();
      sendJson(
        req,
        res,
        200,
        {
          minDeposit: MIN_DEPOSIT,
          maxDeposit: MAX_DEPOSIT,
          minWithdraw: MIN_WITHDRAW,
          maxWithdraw: MAX_WITHDRAW,
          withdrawFeePct: WITHDRAW_FEE_PCT,
          payoutWindowHours: PAYOUT_WINDOW_HOURS,
          dailyFreeGames: DAILY_FREE_GAMES,
          tiers: TIERS,
          iceServers,
          paymentMode: getActivePaymentMode(),
        },
        csrfCookie ? { 'Set-Cookie': csrfCookie } : {},
      );
      return;
    }

    // GET /api/wallet/return (hosted gateway redirect callback after checkout)
    if (method === 'GET' && pathname === '/api/wallet/return') {
      const parsedUrl = new URL(req.url || '/', `http://localhost:${port}`);
      const orderId = String(parsedUrl.searchParams.get('order_id') || parsedUrl.searchParams.get('client_order_id') || '').trim();
      if (orderId && isUpiGatewayConfigured()) {
        const order = await db.getPaymentOrder(orderId);
        if (order && order.status === 'pending') {
          const statusRes = await checkProviderOrderStatus(order);
          const amountMatches = statusRes.amount <= 0 || Math.floor(statusRes.amount) === order.amount;
          if (statusRes.ok && statusRes.paid && amountMatches) {
            const credited = await db.markOrderPaidAndCreditAtomic({ orderId, userId: order.user_id, amount: order.amount });
            if (credited.ok && !credited.idempotent) {
              pushWalletUpdate(credited.profile, { creditedAmount: order.amount, reason: 'deposit' });
            }
            await db.writeAudit(order.user_id, `${order.provider}_paid_${order.amount}`, ipKey);
          }
        }
      }
      res.writeHead(302, securityHeaders(req, { Location: '/#lobby' }));
      res.end();
      return;
    }

    // POST /api/wallet/webhook (server-to-server callback from self-hosted UPI Gateway; exempt from browser CSRF)
    if (method === 'POST' && pathname === '/api/wallet/webhook') {
      const rawText = await readRawBody(req).catch(() => '');
      let payload = {};
      try {
        payload = JSON.parse(rawText);
      } catch {
        const params = new URLSearchParams(rawText);
        params.forEach((v, k) => { payload[k] = v; });
      }
      const orderId = String(
        payload.data?.client_order_id ||
        payload.client_order_id ||
        payload.order_id ||
        payload.orderId ||
        payload.data?.order_id ||
        payload.data?.orderId ||
        payload.result?.order_id ||
        payload.result?.orderId ||
        payload.out_trade_no ||
        payload.merchant_order_id ||
        '',
      ).trim();
      if (!orderId) {
        sendJson(req, res, 400, { error: 'Missing order_id.' });
        return;
      }
      const order = await db.getPaymentOrder(orderId);
      if (!order) {
        sendJson(req, res, 404, { error: 'Unknown order_id.' });
        return;
      }
      if (order.provider === 'upi_gateway') {
        const sig = req.headers['x-signature'];
        const { apiSecret } = getUpiGatewayConfig();
        if (sig && apiSecret && !verifyWebhookHmac(rawText, sig, apiSecret)) {
          sendJson(req, res, 401, { error: 'Invalid webhook signature.' });
          return;
        }
      }
      if (isUpiGatewayConfigured()) {
        // Always verify server-to-server with the gateway before crediting real money
        const check = await checkProviderOrderStatus(order);
        const amountMatches = check.amount <= 0 || Math.floor(check.amount) === order.amount;
        if (check.ok && check.paid && amountMatches) {
          const credited = await db.markOrderPaidAndCreditAtomic({ orderId, userId: order.user_id, amount: order.amount });
          if (credited.ok && !credited.idempotent) {
            pushWalletUpdate(credited.profile, { creditedAmount: order.amount, reason: 'deposit' });
          }
          await db.writeAudit(order.user_id, `${order.provider}_webhook_paid_${order.amount}`, ipKey);
        }
      }
      sendJson(req, res, 200, { ok: true });
      return;
    }

    // GET /api/avatars/:filename (strict UUID.jpg allow-list)
    if (method === 'GET' && pathname.startsWith('/api/avatars/')) {
      const filename = pathname.slice('/api/avatars/'.length);
      if (!UUID_JPG_RE.test(filename)) {
        sendText(req, res, 404, 'Not Found');
        return;
      }
      const data = await db.getAvatarFile(filename);
      if (!data) {
        sendText(req, res, 404, 'Not Found');
        return;
      }
      res.writeHead(200, securityHeaders(req, {
        'Content-Type': 'image/jpeg',
        'Content-Length': data.length,
        'Cache-Control': 'private, max-age=3600',
      }));
      res.end(data);
      return;
    }

    // GET /api/auth/me
    if (method === 'GET' && pathname === '/api/auth/me') {
      const user = await getAuthUser(req);
      const csrfCookie = ensureCsrfCookieHeader(req);
      if (!user) {
        sendJson(req, res, 200, { authenticated: false, user: null }, csrfCookie ? { 'Set-Cookie': csrfCookie } : {});
        return;
      }
      sendJson(
        req,
        res,
        200,
        { authenticated: true, user: await db.getUserProfile(user.id) },
        csrfCookie ? { 'Set-Cookie': csrfCookie } : {},
      );
      return;
    }

    // Enforce CSRF token on all state-changing API requests
    if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
      if (!verifyCsrf(req)) {
        sendJson(req, res, 403, { error: 'Invalid or missing CSRF token. Refresh the page and try again.' });
        return;
      }
    }

    let body = {};
    if (method === 'POST' || method === 'PUT') {
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(req, res, err.status || 400, { error: err.message });
        return;
      }
    }

    // POST /api/auth/signup
    if (method === 'POST' && pathname === '/api/auth/signup') {
      const authRl = limiter.check(`signup:${ipKey}`, 20, 15 * 60 * 1000);
      if (!authRl.ok) {
        sendJson(req, res, 429, { error: 'Too many signup attempts. Please wait and try again.' }, { 'Retry-After': String(authRl.retryAfterSec) });
        return;
      }
      const name = sanitizeName(body.name);
      const email = normalizeEmail(body.email);
      const password = String(body.password || '');
      const ageConfirmed = Boolean(body.ageConfirmed);

      if (!ageConfirmed) {
        sendJson(req, res, 400, { error: 'You must confirm you are 18+ and accept the Fair Play terms.' });
        return;
      }
      if (name.length < 2) {
        sendJson(req, res, 400, { error: 'Please enter a player name (at least 2 characters).' });
        return;
      }
      if (!isValidEmail(email)) {
        sendJson(req, res, 400, { error: 'Please enter a valid email address.' });
        return;
      }
      if (!isStrongPassword(password)) {
        sendJson(req, res, 400, { error: 'Password must be 8–128 chars with upper & lower case, a number, and a symbol.' });
        return;
      }
      if (await db.getUserByEmail(email)) {
        sendJson(req, res, 409, { error: 'An account with this email already exists. Try logging in instead.' });
        return;
      }

      const { salt, hash } = hashPassword(password);
      const user = await db.createUser({ name, email, passwordHash: hash, passwordSalt: salt, ageVerified: true });
      await db.writeAudit(user.id, 'signup', ipKey);

      sendJson(
        req,
        res,
        201,
        { user: await db.getUserProfile(user.id) },
        { 'Set-Cookie': issueSessionCookies(req, user.id) },
      );
      return;
    }

    // POST /api/auth/login
    if (method === 'POST' && pathname === '/api/auth/login') {
      const authRl = limiter.check(`login_ip:${ipKey}`, 25, 15 * 60 * 1000);
      if (!authRl.ok) {
        sendJson(req, res, 429, { error: 'Too many login attempts. Please wait and try again.' }, { 'Retry-After': String(authRl.retryAfterSec) });
        return;
      }

      const email = normalizeEmail(body.email);
      const password = String(body.password || '').slice(0, 129);
      const lockKey = `${ipKey}:${email}`;
      const waitSec = limiter.getLoginLockSeconds(lockKey);
      if (waitSec > 0) {
        sendJson(req, res, 429, { error: `Too many failed attempts. Try again in ${waitSec}s.` }, { 'Retry-After': String(waitSec) });
        return;
      }

      const user = await db.getUserByEmail(email);
      let ok = false;
      if (user && !user.is_guest) {
        ok = verifyPassword(password, user.password_salt, user.password_hash);
      } else {
        // Equalize timing to avoid revealing whether the email exists
        hashPassword('dummy-timing-password');
      }

      if (!ok) {
        limiter.recordLoginFailure(lockKey);
        await db.writeAudit(user?.id || null, 'login_failed', ipKey);
        sendJson(req, res, 401, { error: 'Invalid email or password.' });
        return;
      }

      limiter.clearLoginFailures(lockKey);

      if (user.mfa_enabled && user.mfa_secret) {
        const mfaTicket = signJwt({ sub: user.id, purpose: 'mfa' }, secret, MFA_TICKET_TTL_SECONDS);
        sendJson(req, res, 200, { mfaRequired: true, mfaTicket });
        return;
      }

      await db.writeAudit(user.id, 'login_ok', ipKey);
      sendJson(
        req,
        res,
        200,
        { mfaRequired: false, user: await db.getUserProfile(user.id) },
        { 'Set-Cookie': issueSessionCookies(req, user.id) },
      );
      return;
    }

    // POST /api/auth/mfa-verify
    if (method === 'POST' && pathname === '/api/auth/mfa-verify') {
      const mfaRl = limiter.check(`mfa:${ipKey}`, 15, 10 * 60 * 1000);
      if (!mfaRl.ok) {
        sendJson(req, res, 429, { error: 'Too many MFA attempts. Try again later.' }, { 'Retry-After': String(mfaRl.retryAfterSec) });
        return;
      }

      const ticket = verifyJwt(body.mfaTicket, secret, 'mfa');
      if (!ticket || !ticket.sub) {
        sendJson(req, res, 401, { error: 'MFA session expired. Please log in again.' });
        return;
      }
      const user = await db.getUserById(ticket.sub);
      if (!user || !user.mfa_enabled || !verifyTotp(user.mfa_secret, body.code)) {
        sendJson(req, res, 401, { error: 'Invalid 6-digit authenticator code.' });
        return;
      }

      await db.writeAudit(user.id, 'login_mfa_ok', ipKey);
      sendJson(
        req,
        res,
        200,
        { user: await db.getUserProfile(user.id) },
        { 'Set-Cookie': issueSessionCookies(req, user.id) },
      );
      return;
    }

    // POST /api/auth/logout
    if (method === 'POST' && pathname === '/api/auth/logout') {
      sendJson(req, res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookies(req) });
      return;
    }

    // --- Password-protected Admin routes (ADMIN_PASSWORD env var) ---
    const getAdminPassword = () => String(process.env.ADMIN_PASSWORD || '').trim();
    const isAdminAuthenticated = () => {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies[ADMIN_COOKIE];
      if (!token) return false;
      const payload = verifyJwt(token, secret, 'admin');
      return Boolean(payload && payload.sub === 'admin');
    };
    const verifyAdminPassword = (input) => {
      const expected = getAdminPassword();
      if (expected.length < 8 || typeof input !== 'string' || !input) return false;
      const hA = crypto.createHash('sha256').update(input, 'utf8').digest();
      const hB = crypto.createHash('sha256').update(expected, 'utf8').digest();
      return crypto.timingSafeEqual(hA, hB);
    };

    if (method === 'GET' && pathname === '/api/admin/me') {
      const csrfCookie = ensureCsrfCookieHeader(req);
      sendJson(
        req,
        res,
        200,
        { configured: getAdminPassword().length >= 8, authenticated: isAdminAuthenticated() },
        csrfCookie ? { 'Set-Cookie': csrfCookie } : {},
      );
      return;
    }

    if (method === 'POST' && pathname === '/api/admin/login') {
      const rl = limiter.check(`admin_login:${ipKey}`, 10, 15 * 60 * 1000);
      if (!rl.ok) {
        sendJson(req, res, 429, { error: 'Too many admin login attempts. Wait 15 minutes.' }, { 'Retry-After': String(rl.retryAfterSec) });
        return;
      }
      if (getAdminPassword().length < 8) {
        sendJson(req, res, 503, { error: 'ADMIN_PASSWORD is not set (min 8 chars) on the server.' });
        return;
      }
      if (!verifyAdminPassword(body.password)) {
        await db.writeAudit(null, 'admin_login_failed', ipKey);
        sendJson(req, res, 401, { error: 'Invalid admin password.' });
        return;
      }
      const secure = isHttpsRequest(req);
      const adminJwt = signJwt({ sub: 'admin', purpose: 'admin' }, secret, ADMIN_TTL_SECONDS);
      const csrf = generateCsrfToken();
      await db.writeAudit(null, 'admin_login_ok', ipKey);
      sendJson(req, res, 200, { ok: true }, {
        'Set-Cookie': [
          buildCookie(ADMIN_COOKIE, adminJwt, { httpOnly: true, sameSite: 'Strict', secure, maxAge: ADMIN_TTL_SECONDS }),
          buildCookie(CSRF_COOKIE, csrf, { httpOnly: false, sameSite: 'Strict', secure, maxAge: JWT_TTL_SECONDS }),
        ],
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/admin/logout') {
      const secure = isHttpsRequest(req);
      sendJson(req, res, 200, { ok: true }, {
        'Set-Cookie': buildCookie(ADMIN_COOKIE, '', { httpOnly: true, sameSite: 'Strict', secure, maxAge: 0 }),
      });
      return;
    }

    if (pathname.startsWith('/api/admin/')) {
      if (!isAdminAuthenticated()) {
        sendJson(req, res, 401, { error: 'Admin login required.' });
        return;
      }

      if (method === 'GET' && pathname === '/api/admin/deposits') {
        const parsedUrl = new URL(req.url || '/', `http://localhost:${port}`);
        const status = String(parsedUrl.searchParams.get('status') || 'pending');
        const allRows = await db.listPaymentOrders('all', 100);
        const pendingToCheck = allRows.filter((r) => r.status === 'pending').slice(0, 15);
        if (isUpiGatewayConfigured() && pendingToCheck.length > 0) {
          await Promise.all(pendingToCheck.map(async (row) => {
            try {
              const check = await checkUpiGatewayOrderStatus({ orderId: row.orderId });
              row.gatewayStatus = check.rawStatus || (check.ok ? 'PENDING' : 'UNKNOWN');
              row.submittedUtr = check.utr || '';
              const amountMatches = check.amount <= 0 || Math.floor(check.amount) === row.amount;
              if (check.ok && check.paid && amountMatches) {
                await db.markOrderPaidAndCreditAtomic({ orderId: row.orderId, userId: row.userId, amount: row.amount });
                row.status = 'paid';
              }
            } catch {
              row.gatewayStatus = 'UNKNOWN';
              row.submittedUtr = '';
            }
          }));
        }
        let pendingCount = 0;
        let reviewCount = 0;
        let pendingAmountTotal = 0;
        for (const r of allRows) {
          if (r.status === 'pending') {
            pendingCount += 1;
            pendingAmountTotal += r.amount;
            if (r.submittedUtr || r.gatewayStatus === 'REVIEW') {
              reviewCount += 1;
            }
          }
        }
        const deposits = status === 'all' ? allRows : allRows.filter((r) => r.status === status);
        sendJson(req, res, 200, {
          ok: true,
          deposits,
          summary: { pendingCount, reviewCount, pendingAmountTotal },
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/admin/deposits/approve') {
        const orderId = String(body.orderId || '').trim();
        const resCredit = await db.markOrderPaidAndCreditAtomic({ orderId });
        if (!resCredit.ok) {
          sendJson(req, res, 400, { error: resCredit.error });
          return;
        }
        if (!resCredit.idempotent) {
          const order = await db.getPaymentOrder(orderId);
          pushWalletUpdate(resCredit.profile, { creditedAmount: order?.amount || 0, reason: 'deposit' });
        }
        await db.writeAudit(null, 'admin_dep_approved', ipKey);
        sendJson(req, res, 200, { ok: true, idempotent: Boolean(resCredit.idempotent) });
        return;
      }

      if (method === 'POST' && pathname === '/api/admin/deposits/reject') {
        const orderId = String(body.orderId || '').trim();
        const resRej = await db.rejectPaymentOrder(orderId);
        if (!resRej.ok) {
          sendJson(req, res, 400, { error: resRej.error });
          return;
        }
        await db.writeAudit(null, 'admin_dep_rejected', ipKey);
        sendJson(req, res, 200, { ok: true });
        return;
      }

      if (method === 'GET' && pathname === '/api/admin/withdrawals') {
        const parsedUrl = new URL(req.url || '/', `http://localhost:${port}`);
        const status = String(parsedUrl.searchParams.get('status') || 'all');
        const allRows = await db.listWithdrawalRequests('all', 200);
        const withdrawals = status === 'all' ? allRows : allRows.filter((w) => w.status === status);
        let pendingCount = 0;
        let pendingNetTotal = 0;
        let totalFeesEarned = 0;
        for (const w of allRows) {
          if (w.status === 'pending_24h') {
            pendingCount += 1;
            pendingNetTotal += w.netAmount;
          }
          if (w.status !== 'rejected') {
            totalFeesEarned += w.feeAmount;
          }
        }
        sendJson(req, res, 200, {
          ok: true,
          withdrawals,
          summary: { pendingCount, pendingNetTotal, totalFeesEarned },
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/admin/withdrawals/mark-paid') {
        const wdRes = await db.markWithdrawalPaid(String(body.id || '').trim());
        if (!wdRes.ok) {
          sendJson(req, res, 400, { error: wdRes.error });
          return;
        }
        await db.writeAudit(null, 'admin_wd_paid', ipKey);
        sendJson(req, res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && pathname === '/api/admin/withdrawals/reject') {
        const wdRes = await db.rejectAndRefundWithdrawal(String(body.id || '').trim());
        if (!wdRes.ok) {
          sendJson(req, res, 400, { error: wdRes.error });
          return;
        }
        pushWalletUpdate(wdRes.profile, { creditedAmount: wdRes.refundedAmount, reason: 'withdrawal_refund' });
        await db.writeAudit(null, 'admin_wd_reject', ipKey);
        sendJson(req, res, 200, { ok: true, refundedAmount: wdRes.refundedAmount });
        return;
      }

      sendJson(req, res, 404, { error: 'Admin endpoint not found.' });
      return;
    }

    // --- Authenticated routes below (strict BOLA/IDOR owner scoping via JWT user.id) ---
    const user = await getAuthUser(req);
    if (!user) {
      sendJson(req, res, 401, { error: 'Authentication required. Please log in.' });
      return;
    }

    // POST /api/mfa/setup
    if (method === 'POST' && pathname === '/api/mfa/setup') {
      if (user.is_guest) {
        sendJson(req, res, 400, { error: 'Create a full account to enable Two-Factor Auth.' });
        return;
      }
      const pendingSecret = generateBase32Secret();
      await db.setMfaPending(user.id, pendingSecret);
      sendJson(req, res, 200, {
        secret: pendingSecret,
        otpauthUri: buildOtpAuthUri(user.email || user.name, pendingSecret),
      });
      return;
    }

    // POST /api/mfa/enable
    if (method === 'POST' && pathname === '/api/mfa/enable') {
      if (!user.mfa_pending_secret) {
        sendJson(req, res, 400, { error: 'Start MFA setup first.' });
        return;
      }
      if (!verifyTotp(user.mfa_pending_secret, body.code)) {
        sendJson(req, res, 400, { error: 'Invalid 6-digit code. Check your authenticator app.' });
        return;
      }
      await db.enableMfa(user.id, user.mfa_pending_secret);
      await db.writeAudit(user.id, 'mfa_enabled', ipKey);
      sendJson(req, res, 200, { user: await db.getUserProfile(user.id) });
      return;
    }

    // POST /api/mfa/disable
    if (method === 'POST' && pathname === '/api/mfa/disable') {
      if (!user.mfa_enabled) {
        sendJson(req, res, 200, { user: await db.getUserProfile(user.id) });
        return;
      }
      if (!verifyTotp(user.mfa_secret, body.code)) {
        sendJson(req, res, 400, { error: 'Invalid 6-digit authenticator code.' });
        return;
      }
      await db.disableMfa(user.id);
      await db.writeAudit(user.id, 'mfa_disabled', ipKey);
      sendJson(req, res, 200, { user: await db.getUserProfile(user.id) });
      return;
    }

    // POST /api/profile/avatar
    if (method === 'POST' && pathname === '/api/profile/avatar') {
      const avatarEmoji = ALLOWED_EMOJI.includes(body.avatarEmoji) ? body.avatarEmoji : user.avatar_emoji;

      if (body.removePhoto) {
        if (user.avatar_file) {
          await db.deleteAvatarFile(user.avatar_file);
        }
        const profile = await db.updateAvatar(user.id, { avatarFile: '', avatarEmoji });
        sendJson(req, res, 200, { user: profile });
        return;
      }

      if (body.avatarDataUrl) {
        const jpegBuf = decodeAndValidateJpegDataUrl(body.avatarDataUrl);
        if (!jpegBuf) {
          sendJson(req, res, 400, { error: 'Avatar must be a valid JPEG image (max 120 KB).' });
          return;
        }
        const filename = `${user.id}.jpg`;
        await db.saveAvatarFile(filename, jpegBuf);
        const profile = await db.updateAvatar(user.id, { avatarFile: filename, avatarEmoji });
        sendJson(req, res, 200, { user: profile });
        return;
      }

      const profile = await db.updateAvatar(user.id, { avatarFile: user.avatar_file, avatarEmoji });
      sendJson(req, res, 200, { user: profile });
      return;
    }

    // POST /api/wallet/deposit (Self-hosted UPI Gateway > Sandbox)
    if (method === 'POST' && pathname === '/api/wallet/deposit') {
      const rl = limiter.check(`wallet:${user.id}`, 30, 60 * 1000);
      if (!rl.ok) {
        sendJson(req, res, 429, { error: 'Too many wallet requests. Please wait a moment.' });
        return;
      }

      if (isUpiGatewayConfigured()) {
        const orderId = generateOrderId();
        const publicBase = String(
          process.env.PUBLIC_BASE_URL ||
          (req.headers.host ? `${isHttpsRequest(req) ? 'https' : 'http'}://${req.headers.host}` : '') ||
          process.env.RENDER_EXTERNAL_URL ||
          `http://localhost:${port}`,
        ).replace(/\/+$/, '');
        const redirectUrl = `${publicBase}/api/wallet/return?order_id=${encodeURIComponent(orderId)}`;
        const gwRes = await createUpiGatewayOrder({
          amount: body.amount,
          orderId,
          redirectUrl,
          customerName: user.name,
          customerEmail: user.email || '',
          note: `Daobee ${user.name}`.slice(0, 50),
        });
        if (!gwRes.ok) {
          sendJson(req, res, 400, { error: gwRes.error });
          return;
        }
        await db.createPaymentOrder({
          orderId,
          userId: user.id,
          amount: gwRes.amount,
          provider: 'upi_gateway',
          paymentUrl: gwRes.paymentUrl,
        });
        await db.writeAudit(user.id, `upigw_order_${gwRes.amount}`, ipKey);
        sendJson(req, res, 200, {
          mode: 'upi_gateway',
          orderId,
          paymentUrl: gwRes.paymentUrl,
          user: await db.getUserProfile(user.id),
        });
        return;
      }

      const order = createSandboxDeposit({ amount: body.amount, method: body.method });
      if (!order.ok) {
        sendJson(req, res, 400, { error: order.error });
        return;
      }
      const resDb = await db.atomicDeposit({
        userId: user.id,
        amount: order.amount,
        label: `Deposit via ${order.method} (Sandbox)`,
        refId: order.refId,
      });
      if (!resDb.ok) {
        sendJson(req, res, 400, { error: resDb.error });
        return;
      }
      await db.writeAudit(user.id, `deposit_${order.amount}`, ipKey);
      sendJson(req, res, 200, { user: resDb.profile, mode: 'sandbox', refId: order.refId });
      return;
    }

    // POST /api/wallet/verify-order (Checks UPI Gateway order status and credits idempotently)
    if (method === 'POST' && pathname === '/api/wallet/verify-order') {
      const orderId = String(body.orderId || '').trim();
      const order = await db.getPaymentOrder(orderId);
      if (!order || order.user_id !== user.id) {
        sendJson(req, res, 404, { error: 'Order not found.' });
        return;
      }
      if (order.status === 'paid') {
        sendJson(req, res, 200, { paid: true, user: await db.getUserProfile(user.id) });
        return;
      }
      const check = await checkProviderOrderStatus(order);
      if (!check.ok) {
        sendJson(req, res, 502, { error: check.error || 'Could not verify payment status.' });
        return;
      }
      if (!check.paid) {
        sendJson(req, res, 200, { paid: false, status: check.rawStatus || 'PENDING', user: await db.getUserProfile(user.id) });
        return;
      }
      if (check.amount > 0 && Math.floor(check.amount) !== order.amount) {
        await db.writeAudit(user.id, `${order.provider}_amount_mismatch_${order.amount}`, ipKey);
        sendJson(req, res, 400, { error: 'Payment amount mismatch detected. Contact support.' });
        return;
      }
      const credited = await db.markOrderPaidAndCreditAtomic({ orderId, userId: user.id, amount: order.amount });
      if (credited.ok && !credited.idempotent) {
        pushWalletUpdate(credited.profile, { creditedAmount: order.amount, reason: 'deposit' });
      }
      await db.writeAudit(user.id, `${order.provider}_paid_${order.amount}`, ipKey);
      sendJson(req, res, 200, { paid: true, user: credited.profile });
      return;
    }

    // POST /api/wallet/sync-pending (Reconciles up to 5 recent pending orders for the user)
    if (method === 'POST' && pathname === '/api/wallet/sync-pending') {
      const rl = limiter.check(`wallet:${user.id}`, 30, 60 * 1000);
      if (!rl.ok) {
        sendJson(req, res, 429, { error: 'Too many wallet requests. Please wait a moment.' });
        return;
      }
      const pending = await db.getPendingPaymentOrders(user.id, 5);
      let creditedCount = 0;
      let creditedAmount = 0;
      if (isUpiGatewayConfigured() && pending.length > 0) {
        for (const order of pending) {
          const check = await checkProviderOrderStatus(order);
          const amountMatches = check.amount <= 0 || Math.floor(check.amount) === order.amount;
          if (check.ok && check.paid && amountMatches) {
            const resCredit = await db.markOrderPaidAndCreditAtomic({
              orderId: order.order_id,
              userId: user.id,
              amount: order.amount,
            });
            if (resCredit.ok && !resCredit.idempotent) {
              creditedCount += 1;
              creditedAmount += order.amount;
              pushWalletUpdate(resCredit.profile, { creditedAmount: order.amount, reason: 'deposit' });
              await db.writeAudit(user.id, `${order.provider}_sync_paid_${order.amount}`, ipKey);
            }
          }
        }
      }
      sendJson(req, res, 200, {
        ok: true,
        creditedCount,
        creditedAmount,
        pendingCount: Math.max(0, pending.length - creditedCount),
        user: await db.getUserProfile(user.id),
      });
      return;
    }

    // POST /api/wallet/withdraw (Min ₹140, unlimited max, 6% service charge, 24h payout)
    if (method === 'POST' && pathname === '/api/wallet/withdraw') {
      const rl = limiter.check(`wallet:${user.id}`, 30, 60 * 1000);
      if (!rl.ok) {
        sendJson(req, res, 429, { error: 'Too many wallet requests. Please wait a moment.' });
        return;
      }
      const wd = createWithdrawalRequest({ amount: body.amount, upiId: body.upiId });
      if (!wd.ok) {
        sendJson(req, res, 400, { error: wd.error });
        return;
      }
      const resDb = await db.atomicRequestWithdrawal({
        userId: user.id,
        grossAmount: wd.grossAmount,
        feeAmount: wd.feeAmount,
        netAmount: wd.netAmount,
        upiId: wd.upiId,
        refId: wd.refId,
      });
      if (!resDb.ok) {
        sendJson(req, res, 400, { error: resDb.error });
        return;
      }
      await db.writeAudit(user.id, `withdraw_req_${wd.grossAmount}`, ipKey);
      sendJson(req, res, 200, {
        user: resDb.profile,
        mode: wd.mode,
        withdrawal: {
          id: resDb.withdrawalId,
          grossAmount: wd.grossAmount,
          feePct: wd.feePct,
          feeAmount: wd.feeAmount,
          netAmount: wd.netAmount,
          upiId: wd.upiId,
          eta: `${wd.payoutWindowHours} hours`,
        },
      });
      return;
    }

    sendJson(req, res, 404, { error: 'API endpoint not found.' });
  }

  const server = http.createServer((req, res) => {
    let pathname = '/';
    try {
      pathname = decodeURIComponent((req.url || '/').split('?')[0].split('#')[0]);
    } catch {
      sendText(req, res, 400, 'Bad Request');
      return;
    }

    if (pathname.startsWith('/api/')) {
      handleApi(req, res, pathname).catch(() => {
        sendJson(req, res, 500, { error: 'Internal server error.' });
      });
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendText(req, res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
      return;
    }

    const target = resolvePublicFile(req.url || '/');
    if (!target) {
      sendText(req, res, 404, 'Not Found');
      return;
    }

    fs.stat(target.full, (statErr, stat) => {
      if (statErr || !stat.isFile()) {
        sendText(req, res, 404, 'Not Found');
        return;
      }

      const sendCached = (entry) => {
        const acceptGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
        const body = acceptGzip ? entry.gzip : entry.raw;
        const isAsset = target.ext === '.css' || target.ext === '.js';
        const extra = {
          'Content-Type': MIME[target.ext],
          'Content-Length': body.length,
          'Vary': 'Accept-Encoding',
          'Cache-Control': isAsset ? 'public, max-age=300, stale-while-revalidate=3600' : 'no-store',
        };
        if (acceptGzip) extra['Content-Encoding'] = 'gzip';
        if (target.ext === '.html') {
          const csrfCookie = ensureCsrfCookieHeader(req);
          if (csrfCookie) extra['Set-Cookie'] = csrfCookie;
        }
        res.writeHead(200, securityHeaders(req, extra));
        res.end(req.method === 'HEAD' ? undefined : body);
      };

      const cached = staticCache.get(target.full);
      if (cached && cached.mtimeMs === stat.mtimeMs) {
        sendCached(cached);
        return;
      }

      fs.readFile(target.full, (err, raw) => {
        if (err) {
          sendText(req, res, 404, 'Not Found');
          return;
        }
        const entry = {
          raw,
          gzip: zlib.gzipSync(raw, { level: 6 }),
          mtimeMs: stat.mtimeMs,
        };
        staticCache.set(target.full, entry);
        sendCached(entry);
      });
    });
  });

  const wsServer = attachWebSocketServer(server, {
    path: '/ws',
    authenticate: getAuthUser,
    isOriginAllowed,
    onConnection: (ws) => matchmaker.handleConnection(ws),
  });

  server.on('clientError', (_err, socket) => {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  function close() {
    return new Promise((resolve) => {
      wsServer.closeAll();
      server.close(async () => {
        try {
          await db.close();
        } finally {
          resolve();
        }
      });
    });
  }

  return { server, db, matchmaker, secret, host, port, close };
}

if (require.main === module) {
  const app = createAppServer();
  app.db.ready
    .then(() => {
      app.server.listen(app.port, app.host, () => {
        process.stdout.write(`Daobee full-stack server running at http://${app.host === '127.0.0.1' ? 'localhost' : app.host}:${app.port} (db: ${app.db.mode})\n`);
      });
    })
    .catch((err) => {
      process.stderr.write(`Failed to initialize database (${app.db.mode}): ${err.message}\n`);
      process.exit(1);
    });
}

module.exports = { createAppServer };
