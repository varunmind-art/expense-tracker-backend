'use strict';

/**
 * Milestone 2 — Personal Security & Input Validation tests.
 *
 * Covers:
 *   1. HMAC-signed Gmail OAuth state (signing, verification, tamper rejection,
 *      expiry, wrong secret, raw-userId rejection).
 *   2. Per-request Gmail OAuth2 client isolation.
 *   3. In-process auth rate limiter windowing, retry-after, and reset.
 *   4. CORS allowlist (no-origin Android/native, FRONTEND_URL, localhost dev vs prod).
 *   5. Security headers & HTML escaping for reset emails.
 *   6. Positive amount, date, email, entry type, budget period, and bounded int validators.
 *   7. Wiring guards confirming server.js mounts security controls and removes
 *      the shared oauth2Client singleton.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const sec = require('../../src/lib/security');

const SERVER_PATH = path.join(__dirname, '..', '..', 'src', 'server.js');
const serverSource = fs.readFileSync(SERVER_PATH, 'utf8');

test('Gmail OAuth state signs and verifies userId and rejects raw/tampered/expired values', () => {
  const secret = 'test-jwt-secret-value';
  const now = 1_700_000_000_000;

  const token = sec.signGmailOAuthState('user_123', secret, now);
  assert.notEqual(token, 'user_123');
  assert.deepEqual(sec.verifyGmailOAuthState(token, secret, now + 1000), {
    ok: true,
    userId: 'user_123',
  });

  // Raw userId (old vulnerable format) must fail closed.
  assert.equal(sec.verifyGmailOAuthState('user_123', secret, now).ok, false);

  // Tampered payload or signature must fail closed.
  const [payload, sig] = token.split('.');
  const flipped = `${payload}.${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
  assert.equal(sec.verifyGmailOAuthState(flipped, secret, now).ok, false);

  // Wrong secret must fail closed.
  assert.equal(sec.verifyGmailOAuthState(token, 'other-secret', now).ok, false);

  // Expired token must fail closed.
  assert.deepEqual(
    sec.verifyGmailOAuthState(token, secret, now + sec.GMAIL_STATE_TTL_MS + 1),
    { ok: false, reason: 'expired' }
  );
});

test('createGmailOAuthClient returns a fresh isolated instance per call', () => {
  const calls = [];
  const fakeGoogle = {
    auth: {
      OAuth2: class FakeOAuth2 {
        constructor(id, secret, uri) {
          this.id = id;
          this.secret = secret;
          this.uri = uri;
          calls.push(this);
        }
      },
    },
  };

  const env = {
    GOOGLE_CLIENT_ID: 'cid',
    GOOGLE_CLIENT_SECRET: 'csec',
    GOOGLE_REDIRECT_URI: 'https://example.com/cb',
  };

  const c1 = sec.createGmailOAuthClient(fakeGoogle, env);
  const c2 = sec.createGmailOAuthClient(fakeGoogle, env);
  assert.notEqual(c1, c2);
  assert.equal(calls.length, 2);
});

test('escapeHtml neutralizes HTML special characters in user names', () => {
  assert.equal(
    sec.escapeHtml('<script>alert("x")</script> & \'test\''),
    '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;test&#39;'
  );
  assert.equal(sec.escapeHtml(null), '');
});

test('buildCorsOptions permits configured FRONTEND_URL, native no-Origin, and dev localhost', () => {
  const prodCors = sec.buildCorsOptions({
    NODE_ENV: 'production',
    FRONTEND_URL: 'https://expense.example.com/',
  });
  assert.equal(prodCors.isOriginAllowed(undefined), true);
  assert.equal(prodCors.isOriginAllowed('https://expense.example.com'), true);
  assert.equal(prodCors.isOriginAllowed('https://evil.example.com'), false);
  assert.equal(prodCors.isOriginAllowed('http://localhost:5173'), false);

  const devCors = sec.buildCorsOptions({
    NODE_ENV: 'development',
    FRONTEND_URL: 'https://expense.example.com',
  });
  assert.equal(devCors.isOriginAllowed('http://localhost:5173'), true);
  assert.equal(devCors.isOriginAllowed('http://127.0.0.1:5173'), true);
  assert.equal(devCors.isOriginAllowed('https://evil.example.com'), false);
});

test('createRateLimiter enforces sliding window and recovers after expiry', () => {
  let clock = 1000;
  const limiter = sec.createRateLimiter({
    windowMs: 60_000,
    maxRequests: 3,
    now: () => clock,
  });

  assert.equal(limiter.check('1.2.3.4:/login').allowed, true);
  assert.equal(limiter.check('1.2.3.4:/login').allowed, true);
  assert.equal(limiter.check('1.2.3.4:/login').allowed, true);

  const blocked = limiter.check('1.2.3.4:/login');
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 1);

  // Different key stays unaffected.
  assert.equal(limiter.check('5.6.7.8:/login').allowed, true);

  // Advance past window — allowed again.
  clock += 60_001;
  assert.equal(limiter.check('1.2.3.4:/login').allowed, true);
});

test('parsePositiveAmount rejects NaN, non-numeric, <= 0, booleans, objects, and Decimal(10,2) overflow', () => {
  assert.deepEqual(sec.parsePositiveAmount(250.5), { ok: true, value: 250.5 });
  assert.deepEqual(sec.parsePositiveAmount('199.99'), { ok: true, value: 199.99 });

  for (const bad of ['', '   ', 'abc', '1e999', 0, -5, '-10', null, undefined, NaN, Infinity, true, {}, []]) {
    assert.equal(sec.parsePositiveAmount(bad).ok, false, `Expected reject for ${String(bad)}`);
  }
  assert.equal(sec.parsePositiveAmount(100_000_000).ok, false);
});

test('validateEntryType, validateBudgetPeriod, parseOptionalDate, parseBoundedInt, and email validators', () => {
  assert.deepEqual(sec.validateEntryType(undefined), { ok: true, value: 'EXPENSE' });
  assert.deepEqual(sec.validateEntryType(undefined, { allowUndefined: true }), { ok: true, value: undefined });
  assert.deepEqual(sec.validateEntryType('SAVINGS'), { ok: true, value: 'SAVINGS' });
  assert.equal(sec.validateEntryType('INVALID').ok, false);

  assert.deepEqual(sec.validateBudgetPeriod('MONTHLY'), { ok: true, value: 'MONTHLY' });
  assert.deepEqual(sec.validateBudgetPeriod('WEEKLY'), { ok: true, value: 'WEEKLY' });
  assert.deepEqual(sec.validateBudgetPeriod('YEARLY'), { ok: true, value: 'YEARLY' });
  assert.equal(sec.validateBudgetPeriod('DAILY').ok, false);

  assert.equal(sec.parseOptionalDate('2026-10-24').ok, true);
  assert.equal(sec.parseOptionalDate('not-a-date').ok, false);
  assert.deepEqual(sec.parseOptionalDate(undefined), { ok: true, value: undefined });

  assert.deepEqual(sec.parseBoundedInt(15, 1, 31, 'dayOfMonth'), { ok: true, value: 15 });
  assert.equal(sec.parseBoundedInt(32, 1, 31, 'dayOfMonth').ok, false);
  assert.equal(sec.parseBoundedInt(0, 1, 31, 'dayOfMonth').ok, false);
  assert.deepEqual(sec.parseBoundedInt(0, 0, 6, 'dayOfWeek'), { ok: true, value: 0 });
  assert.equal(sec.parseBoundedInt(7, 0, 6, 'dayOfWeek').ok, false);

  assert.equal(sec.normaliseEmail('  Varun@Example.COM '), 'varun@example.com');
  assert.equal(sec.isValidEmail('varun@example.com'), true);
  assert.equal(sec.isValidEmail('not-an-email'), false);
});

test('wiring: server.js removes singleton oauth2Client and mounts M2 hardening', () => {
  assert.doesNotMatch(serverSource, /\boauth2Client\b/);
  assert.match(serverSource, /app\.disable\('x-powered-by'\)/);
  assert.match(serverSource, /app\.use\(securityHeaders\)/);
  assert.match(serverSource, /cors\(buildCorsOptions\(process\.env\)\)/);
  assert.match(serverSource, /signGmailOAuthState\(/);
  assert.match(serverSource, /verifyGmailOAuthState\(/);
  assert.match(serverSource, /'\/api\/auth\/gmail\/disconnect'/);
  assert.match(serverSource, /escapeHtml\(user\.name/);
  assert.doesNotMatch(serverSource, /details:\s*error\.message/);
});
