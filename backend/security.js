'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ALLOWED_EMOJI = ['🐝', '🦁', '🦊', '⚡', '🔥', '👑'];
const PASSWORD_RULE = /^(?=.*\d)(?=.*[a-z])(?=.*[A-Z])(?=.*[\W_]).{8,}$/;
const MAX_PASSWORD_LENGTH = 128;
const MAX_AVATAR_BYTES = 120 * 1024; // 120 KB JPEG
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const LEVEL_TIERS = [
  { level: 1, title: 'Rookie Bee', minWins: 0 },
  { level: 2, title: 'Hive Striker', minWins: 2 },
  { level: 3, title: 'Sonic Wasp', minWins: 5 },
  { level: 4, title: 'Thunder Swarm', minWins: 9 },
  { level: 5, title: 'Apex Roarer', minWins: 15 },
  { level: 6, title: 'Golden Sovereign', minWins: 23 },
];

const AUTH_COOKIE = 'daobee_auth';
const CSRF_COOKIE = 'daobee_csrf';
const JWT_TTL_SECONDS = 2 * 60 * 60; // 2 hours
const MFA_TICKET_TTL_SECONDS = 5 * 60; // 5 minutes

function getLevelInfo(wins = 0) {
  const cleanWins = Math.max(0, Math.floor(Number(wins) || 0));
  let current = LEVEL_TIERS[0];
  let next = LEVEL_TIERS[1] || null;

  for (let i = 0; i < LEVEL_TIERS.length; i += 1) {
    if (cleanWins >= LEVEL_TIERS[i].minWins) {
      current = LEVEL_TIERS[i];
      next = LEVEL_TIERS[i + 1] || null;
    }
  }

  if (!next) {
    return {
      level: current.level,
      title: current.title,
      currentWins: cleanWins,
      prevThreshold: current.minWins,
      nextThreshold: current.minWins,
      progressPct: 100,
      isMax: true,
    };
  }

  const span = next.minWins - current.minWins;
  const gained = cleanWins - current.minWins;
  return {
    level: current.level,
    title: current.title,
    currentWins: cleanWins,
    prevThreshold: current.minWins,
    nextThreshold: next.minWins,
    progressPct: Math.min(100, Math.max(0, Math.round((gained / span) * 100))),
    isMax: false,
  };
}

function loadOrCreateSecret(dataDir) {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 32) {
    return process.env.JWT_SECRET.trim();
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const secretPath = path.join(dataDir, '.jwt_secret');
  if (fs.existsSync(secretPath)) {
    const existing = fs.readFileSync(secretPath, 'utf8').trim();
    if (existing.length >= 32) return existing;
  }
  const generated = crypto.randomBytes(64).toString('hex');
  fs.writeFileSync(secretPath, generated, { mode: 0o600 });
  return generated;
}

/* ---------- Password Hashing (scrypt, per-user random salt) ---------- */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 });
  return { salt, hash: derived.toString('hex') };
}

function verifyPassword(password, salt, expectedHex) {
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 });
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/* ---------- Timing-safe string equality ---------- */
function safeEqualString(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/* ---------- Base64url & HS256 JWT ---------- */
function b64urlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function b64urlDecode(input) {
  return Buffer.from(String(input || ''), 'base64url');
}

function signJwt(payload, secret, ttlSeconds = JWT_TTL_SECONDS) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64urlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64urlEncode(JSON.stringify({ ...payload, iat: now, exp: now + ttlSeconds }));
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function verifyJwt(token, secret, expectedPurpose = 'session') {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  if (!safeEqualString(sig, expectedSig)) return null;

  try {
    const hdr = JSON.parse(b64urlDecode(header).toString('utf8'));
    if (hdr.alg !== 'HS256') return null;
    const payload = JSON.parse(b64urlDecode(body).toString('utf8'));
    const now = Math.floor(Date.now() / 1000);
    if (!payload || typeof payload.exp !== 'number' || payload.exp <= now) return null;
    if ((payload.purpose || 'session') !== expectedPurpose) return null;
    return payload;
  } catch {
    return null;
  }
}

/* ---------- Cookies & CSRF ---------- */
function parseCookies(cookieHeader) {
  const cookies = {};
  if (typeof cookieHeader !== 'string' || !cookieHeader) return cookies;
  cookieHeader.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx <= 0) return;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      cookies[k] = decodeURIComponent(v);
    } catch {
      cookies[k] = v;
    }
  });
  return cookies;
}

function isHttpsRequest(req) {
  return req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket?.encrypted);
}

function buildCookie(name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path || '/'}`];
  if (options.httpOnly) parts.push('HttpOnly');
  parts.push(`SameSite=${options.sameSite || 'Strict'}`);
  if (options.secure) parts.push('Secure');
  if (typeof options.maxAge === 'number') parts.push(`Max-Age=${Math.floor(options.maxAge)}`);
  return parts.join('; ');
}

function generateCsrfToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function verifyCsrf(req) {
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[CSRF_COOKIE];
  const headerToken = req.headers['x-csrf-token'];
  if (!cookieToken || !headerToken || typeof headerToken !== 'string') return false;
  return safeEqualString(cookieToken, headerToken);
}

/* ---------- RFC-6238 TOTP Multi-Factor Auth ---------- */
function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < buffer.length; i += 1) {
    value = (value << 8) | buffer[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < clean.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateBase32Secret() {
  return base32Encode(crypto.randomBytes(20));
}

function buildOtpAuthUri(accountLabel, secret) {
  const issuer = 'Daobee';
  const label = encodeURIComponent(`${issuer}:${accountLabel}`);
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

function computeTotp(secretBase32, timeMs = Date.now(), stepOffset = 0) {
  const key = base32Decode(secretBase32);
  const counter = Math.floor(timeMs / 1000 / 30) + stepOffset;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(Math.max(0, counter)));
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = (
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff)
  ) % 1000000;
  return String(code).padStart(6, '0');
}

function verifyTotp(secretBase32, candidateCode, timeMs = Date.now()) {
  const clean = String(candidateCode || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean) || !secretBase32) return false;
  for (let offset = -1; offset <= 1; offset += 1) {
    if (safeEqualString(clean, computeTotp(secretBase32, timeMs, offset))) {
      return true;
    }
  }
  return false;
}

/* ---------- Server-Side Rate Limiting ---------- */
class RateLimiter {
  constructor() {
    this.windows = new Map();
    this.loginLocks = new Map();
  }

  check(key, maxRequests, windowMs) {
    const now = Date.now();
    const cutoff = now - windowMs;
    let bucket = this.windows.get(key);
    if (!bucket) {
      bucket = [];
      this.windows.set(key, bucket);
    }
    while (bucket.length > 0 && bucket[0] <= cutoff) {
      bucket.shift();
    }
    if (bucket.length >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket[0] + windowMs - now) / 1000));
      return { ok: false, retryAfterSec };
    }
    bucket.push(now);
    return { ok: true, remaining: maxRequests - bucket.length };
  }

  getLoginLockSeconds(key) {
    const entry = this.loginLocks.get(key);
    if (!entry || !entry.lockUntil) return 0;
    const wait = Math.ceil((entry.lockUntil - Date.now()) / 1000);
    return wait > 0 ? wait : 0;
  }

  recordLoginFailure(key) {
    const entry = this.loginLocks.get(key) || { fails: 0, lockUntil: 0 };
    entry.fails += 1;
    if (entry.fails >= 5) {
      const exp = entry.fails - 5;
      const secs = Math.min(900, 30 * (2 ** exp));
      entry.lockUntil = Date.now() + secs * 1000;
    }
    this.loginLocks.set(key, entry);
  }

  clearLoginFailures(key) {
    this.loginLocks.delete(key);
  }
}

/* ---------- Input Validation & Avatar Decoding ---------- */
function sanitizeName(name) {
  return String(name || '')
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .trim()
    .slice(0, 32);
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase().slice(0, 254);
}

function isValidEmail(email) {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
}

function isStrongPassword(password) {
  const pass = String(password || '');
  return pass.length >= 8 && pass.length <= MAX_PASSWORD_LENGTH && PASSWORD_RULE.test(pass);
}

function isValidUpi(upiId) {
  const clean = String(upiId || '').trim().slice(0, 64);
  return /^[A-Za-z0-9._-]{2,}@[A-Za-z][A-Za-z0-9.-]{1,}$/.test(clean);
}

function decodeAndValidateJpegDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const match = dataUrl.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return null;
  const buffer = Buffer.from(match[1], 'base64');
  if (buffer.length < 16 || buffer.length > MAX_AVATAR_BYTES) return null;
  // Check JPEG magic bytes FF D8 FF
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) return null;
  return buffer;
}

function hashIp(ip, secret) {
  if (!ip) return '';
  return crypto.createHmac('sha256', secret).update(String(ip)).digest('hex').slice(0, 24);
}

module.exports = {
  ALLOWED_EMOJI,
  AUTH_COOKIE,
  CSRF_COOKIE,
  JWT_TTL_SECONDS,
  MFA_TICKET_TTL_SECONDS,
  getLevelInfo,
  loadOrCreateSecret,
  hashPassword,
  verifyPassword,
  safeEqualString,
  signJwt,
  verifyJwt,
  parseCookies,
  isHttpsRequest,
  buildCookie,
  generateCsrfToken,
  verifyCsrf,
  generateBase32Secret,
  buildOtpAuthUri,
  computeTotp,
  verifyTotp,
  RateLimiter,
  sanitizeName,
  normalizeEmail,
  isValidEmail,
  isStrongPassword,
  isValidUpi,
  decodeAndValidateJpegDataUrl,
  hashIp,
};
