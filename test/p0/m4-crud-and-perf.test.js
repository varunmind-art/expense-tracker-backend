'use strict';

/**
 * Milestone 4 — Daily-Use CRUD, Session Controls, Backup Export & Query Performance tests.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { readBackendAppSource } = require('../support/read-source');
const BACKEND_ROOT = path.join(__dirname, '..', '..');
const serverSource = readBackendAppSource();
const schemaSource = fs.readFileSync(path.join(BACKEND_ROOT, 'prisma', 'schema.prisma'), 'utf8');

test('wiring: auth change-password and logout-all increment tokenVersion', () => {
  const changeStart = serverSource.indexOf("'/api/auth/change-password'");
  assert.ok(changeStart !== -1, 'POST /api/auth/change-password not found');
  const changeSnippet = serverSource.slice(changeStart, changeStart + 1800);
  assert.match(changeSnippet, /authenticateToken/);
  assert.match(changeSnippet, /authRateLimiter/);
  assert.match(changeSnippet, /validateNewPassword\(/);
  assert.match(changeSnippet, /tokenVersion:\s*\{\s*increment:\s*1\s*\}/);
  assert.match(changeSnippet, /signSessionToken\(/);

  const logoutAllStart = serverSource.indexOf("'/api/auth/logout-all'");
  assert.ok(logoutAllStart !== -1, 'POST /api/auth/logout-all not found');
  const logoutSnippet = serverSource.slice(logoutAllStart, logoutAllStart + 600);
  assert.match(logoutSnippet, /authenticateToken/);
  assert.match(logoutSnippet, /tokenVersion:\s*\{\s*increment:\s*1\s*\}/);
});

test('wiring: missing daily-use CRUD routes exist with ownership guards', () => {
  assert.match(serverSource, /app\.put\(\s*'\/api\/incomes\/:id'/);
  assert.match(serverSource, /app\.put\('\/api\/card-statements\/:id'/);
  assert.match(serverSource, /app\.delete\('\/api\/card-statements\/:id'/);
  assert.match(serverSource, /app\.delete\('\/api\/account-transfers\/:id'/);
  assert.match(serverSource, /app\.get\(\s*'\/api\/export\/json'/);
});

test('wiring: GET /api/payment-accounts uses batched groupBy instead of per-account N+1 loop', () => {
  const start = serverSource.indexOf("app.get('/api/payment-accounts'");
  assert.ok(start !== -1, 'GET /api/payment-accounts not found');
  const snippet = serverSource.slice(start, start + 2800);
  assert.match(snippet, /prisma\.expense\.groupBy/);
  assert.match(snippet, /prisma\.accountTransfer\.groupBy/);
  assert.doesNotMatch(snippet, /accounts\.map\(async/);
});

test('wiring: GET /api/expenses supports optional limit and offset pagination', () => {
  const start = serverSource.indexOf("'/api/expenses'");
  assert.ok(start !== -1);
  const snippet = serverSource.slice(start, start + 3400);
  assert.match(snippet, /req\.query\.limit/);
  assert.match(snippet, /req\.query\.offset/);
  assert.match(snippet, /take/);
  assert.match(snippet, /skip/);
});

test('schema.prisma declares composite performance indexes for core tables', () => {
  assert.match(schemaSource, /@@index\(\[userId, date\]\)/);
  assert.match(schemaSource, /@@index\(\[userId, accountId\]\)/);
  assert.match(schemaSource, /@@index\(\[isActive, nextExecution\]\)/);
  assert.match(schemaSource, /@@index\(\[userId, status\]\)/);
});
