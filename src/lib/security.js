'use strict';

/**
 * Milestone 2 — Personal Security & Input Validation Helpers.
 *
 * Pure, zero-dependency utilities designed to be unit-tested offline without
 * touching Express or PostgreSQL:
 *   - HMAC-signed Gmail OAuth state (prevents cross-user OAuth CSRF binding)
 *   - Per-request Gmail OAuth2 client factory (eliminates shared mutable singleton)
 *   - Sliding-window in-process rate limiter for auth endpoints
 *   - CORS origin matcher and lightweight security headers middleware
 *   - HTML escaping for transactional emails
 *   - Consistent numeric, date, email, entry-type, and budget-period validators
 */

const crypto = require('node:crypto');

const GMAIL_STATE_PURPOSE = 'gmail-oauth';
const GMAIL_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_DECIMAL_10_2 = 99999999.99;

const ALLOWED_ENTRY_TYPES = Object.freeze(['EXPENSE', 'SAVINGS']);
const ALLOWED_BUDGET_PERIODS = Object.freeze(['WEEKLY', 'MONTHLY', 'YEARLY']);

// ---------------------------------------------------------------------------
// Gmail OAuth signed state & per-request client factory
// ---------------------------------------------------------------------------

const signStateHmac = (encodedPayload, secret) =>
  crypto.createHmac('sha256', secret).update(encodedPayload).digest('base64url');

/**
 * Produces a short-lived HMAC-signed `state` token binding an OAuth callback
 * to the authenticated `userId`.
 */
const signGmailOAuthState = (userId, secret, nowMs = Date.now()) => {
  if (typeof userId !== 'string' || !userId.trim()) {
    throw new Error('userId is required to sign Gmail OAuth state.');
  }
  if (typeof secret !== 'string' || !secret) {
    throw new Error('secret is required to sign Gmail OAuth state.');
  }

  const payload = {
    p: GMAIL_STATE_PURPOSE,
    uid: userId,
    nonce: crypto.randomBytes(12).toString('base64url'),
    exp: nowMs + GMAIL_STATE_TTL_MS,
  };

  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = signStateHmac(encoded, secret);
  return `${encoded}.${sig}`;
};

/**
 * Verifies an HMAC-signed Gmail OAuth `state` token. Fails closed on tamper,
 * wrong purpose, missing secret, malformed structure, or expiry.
 *
 * @returns {{ ok: true, userId: string } | { ok: false, reason: string }}
 */
const verifyGmailOAuthState = (state, secret, nowMs = Date.now()) => {
  if (typeof state !== 'string' || typeof secret !== 'string' || !secret) {
    return { ok: false, reason: 'missing' };
  }

  const parts = state.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, reason: 'malformed' };
  }

  const [encoded, suppliedSig] = parts;
  const expectedSig = signStateHmac(encoded, secret);

  const suppliedBuf = Buffer.from(suppliedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return { ok: false, reason: 'invalid_signature' };
  }

  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed_payload' };
  }

  if (
    !parsed ||
    parsed.p !== GMAIL_STATE_PURPOSE ||
    typeof parsed.uid !== 'string' ||
    !parsed.uid.trim() ||
    typeof parsed.exp !== 'number'
  ) {
    return { ok: false, reason: 'invalid_claims' };
  }

  if (nowMs > parsed.exp) {
    return { ok: false, reason: 'expired' };
  }

  return { ok: true, userId: parsed.uid };
};

/**
 * Creates a fresh OAuth2 client instance per request/sync so credentials from
 * one request can never leak into another.
 */
const createGmailOAuthClient = (googleLib, env = process.env) =>
  new googleLib.auth.OAuth2(
    env.GOOGLE_CLIENT_ID,
    env.GOOGLE_CLIENT_SECRET,
    env.GOOGLE_REDIRECT_URI
  );

// ---------------------------------------------------------------------------
// HTML escaping for emails
// ---------------------------------------------------------------------------

const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// ---------------------------------------------------------------------------
// HTTP hardening: security headers, CORS allowlist, in-process rate limiter
// ---------------------------------------------------------------------------

const securityHeaders = (_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
};

const normaliseOrigin = (value) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    return url.origin;
  } catch {
    return null;
  }
};

/**
 * Builds CORS options that allow:
 *  - Requests with no Origin header (Android companion, curl, server checks)
 *  - Origins listed in `FRONTEND_URL` / `CORS_ALLOWED_ORIGINS` (comma-separated)
 *  - `http://localhost:*` and `http://127.0.0.1:*` in non-production (or when
 *    no FRONTEND_URL is configured yet)
 */
const buildCorsOptions = (env = process.env) => {
  const configured = new Set();
  for (const rawList of [env.FRONTEND_URL, env.CORS_ALLOWED_ORIGINS]) {
    if (typeof rawList !== 'string') continue;
    for (const part of rawList.split(',')) {
      const origin = normaliseOrigin(part);
      if (origin) configured.add(origin);
    }
  }

  const isProd = env.NODE_ENV === 'production';

  const isOriginAllowed = (origin) => {
    if (!origin) return true;
    const norm = normaliseOrigin(origin);
    if (!norm) return false;
    if (configured.has(norm)) return true;
    if (!isProd || configured.size === 0) {
      if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(norm)) {
        return true;
      }
    }
    return false;
  };

  return {
    origin: (origin, callback) => {
      if (isOriginAllowed(origin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    isOriginAllowed,
  };
};

/**
 * Zero-dependency in-process sliding-window rate limiter for auth routes.
 * Single-instance protection suitable for personal deployment on Render.
 */
const createRateLimiter = ({
  windowMs = 15 * 60 * 1000,
  maxRequests = 20,
  now = () => Date.now(),
  keyFn = (req) => `${req.ip || req.socket?.remoteAddress || 'unknown'}:${req.path || ''}`,
  disabled = false,
} = {}) => {
  const buckets = new Map();
  let opsSinceSweep = 0;

  const sweep = (cutoff) => {
    for (const [key, timestamps] of buckets.entries()) {
      const fresh = timestamps.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        buckets.delete(key);
      } else {
        buckets.set(key, fresh);
      }
    }
  };

  const check = (key) => {
    const ts = now();
    const cutoff = ts - windowMs;
    opsSinceSweep += 1;
    if (opsSinceSweep >= 200) {
      opsSinceSweep = 0;
      sweep(cutoff);
    }

    const existing = buckets.get(key);
    const fresh = existing ? existing.filter((t) => t > cutoff) : [];

    if (fresh.length >= maxRequests) {
      buckets.set(key, fresh);
      const retryAfterSec = Math.max(1, Math.ceil((fresh[0] + windowMs - ts) / 1000));
      return { allowed: false, remaining: 0, retryAfterSec };
    }

    fresh.push(ts);
    buckets.set(key, fresh);
    return { allowed: true, remaining: maxRequests - fresh.length, retryAfterSec: 0 };
  };

  const middleware = (req, res, next) => {
    if (disabled || process.env.DISABLE_RATE_LIMIT === 'true') {
      return next();
    }
    const result = check(keyFn(req));
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSec));
      return res.status(429).json({
        error: 'Too many requests. Please wait a moment and try again.',
      });
    }
    return next();
  };

  middleware.check = check;
  middleware.reset = () => buckets.clear();
  return middleware;
};

// ---------------------------------------------------------------------------
// Input validation helpers
// ---------------------------------------------------------------------------

const normaliseEmail = (value) => {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase();
};

const isValidEmail = (value) => {
  const email = normaliseEmail(value);
  if (!email || email.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
};

/**
 * Parses and validates a positive finite monetary amount fitting Decimal(10,2).
 * Rejects NaN, Infinity, <= 0, non-numeric strings, booleans, arrays, objects.
 */
const parsePositiveAmount = (raw, { max = MAX_DECIMAL_10_2 } = {}) => {
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') {
    return { ok: false, error: 'A positive amount is required.' };
  }
  if (typeof raw === 'object') {
    return { ok: false, error: 'A positive amount is required.' };
  }
  const str = typeof raw === 'string' ? raw.trim() : String(raw);
  if (!str) {
    return { ok: false, error: 'A positive amount is required.' };
  }
  const num = Number(str);
  if (!Number.isFinite(num) || num <= 0) {
    return { ok: false, error: 'A positive amount is required.' };
  }
  if (num > max) {
    return { ok: false, error: `Amount must not exceed ${max}.` };
  }
  return { ok: true, value: num };
};

/**
 * Parses an optional date value, rejecting unparseable strings with a 400 error
 * instead of letting Invalid Date reach Prisma.
 */
const parseOptionalDate = (raw, fieldName = 'date') => {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: undefined };
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return { ok: false, error: `Invalid ${fieldName}.` };
  }
  return { ok: true, value: parsed };
};

const validateEntryType = (raw, { allowUndefined = false } = {}) => {
  if (raw === undefined) {
    return allowUndefined
      ? { ok: true, value: undefined }
      : { ok: true, value: 'EXPENSE' };
  }
  if (typeof raw !== 'string' || !ALLOWED_ENTRY_TYPES.includes(raw)) {
    return { ok: false, error: 'Invalid type. Must be EXPENSE or SAVINGS.' };
  }
  return { ok: true, value: raw };
};

const validateBudgetPeriod = (raw, { allowUndefined = false } = {}) => {
  if (raw === undefined) {
    return allowUndefined
      ? { ok: true, value: undefined }
      : { ok: false, error: 'Invalid period. Must be WEEKLY, MONTHLY, or YEARLY.' };
  }
  if (typeof raw !== 'string' || !ALLOWED_BUDGET_PERIODS.includes(raw)) {
    return { ok: false, error: 'Invalid period. Must be WEEKLY, MONTHLY, or YEARLY.' };
  }
  return { ok: true, value: raw };
};

const parseBoundedInt = (raw, min, max, fieldName) => {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: null };
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    return { ok: false, error: `${fieldName} must be an integer between ${min} and ${max}.` };
  }
  return { ok: true, value: num };
};

module.exports = {
  GMAIL_STATE_PURPOSE,
  GMAIL_STATE_TTL_MS,
  MAX_DECIMAL_10_2,
  ALLOWED_ENTRY_TYPES,
  ALLOWED_BUDGET_PERIODS,
  signGmailOAuthState,
  verifyGmailOAuthState,
  createGmailOAuthClient,
  escapeHtml,
  securityHeaders,
  normaliseOrigin,
  buildCorsOptions,
  createRateLimiter,
  normaliseEmail,
  isValidEmail,
  parsePositiveAmount,
  parseOptionalDate,
  validateEntryType,
  validateBudgetPeriod,
  parseBoundedInt,
};
