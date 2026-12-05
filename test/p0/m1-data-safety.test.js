'use strict';

/**
 * Milestone 1 — Data Safety & UTC-Safe Recurring Day Boundary tests.
 *
 * Covers:
 *   1. `startOfAppDay` returns the exact IST (UTC+05:30) midnight instant
 *      regardless of the host machine timezone (fixes 24h Render UTC delay).
 *   2. Wiring guards verifying `processRecurringExpenses`, `upsertManagedMerchant`,
 *      `DELETE /api/categories/:id`, and `POST /api/pending/:id/confirm`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { startOfAppDay, computeNextExecution, periodKey } = require('../../src/lib/schedule');

const SERVER_PATH = path.join(__dirname, '..', '..', 'src', 'server.js');
const serverSource = fs.readFileSync(SERVER_PATH, 'utf8');

test('startOfAppDay yields IST midnight for 18:30 UTC (00:00 IST) across host timezones', () => {
  // 2026-04-01T18:30:00.000Z is 2026-04-02 00:00:00 IST (when Render cron fires).
  const cronInstant = '2026-04-01T18:30:00.000Z';
  const expectedIso = '2026-04-01T18:30:00.000Z';

  // Previously `today.setHours(0,0,0,0)` on a UTC host truncated this back to
  // 2026-04-01T00:00:00.000Z, making nextExecution (2026-04-01T18:30:00Z) > today.
  const localResult = startOfAppDay(new Date(cronInstant));
  assert.equal(localResult.toISOString(), expectedIso);
  assert.equal(periodKey(localResult), '2026-04-02');

  // A rule scheduled for 2026-04-02 must be <= today at 00:00 IST.
  const scheduled = computeNextExecution('DAILY', null, null, new Date('2026-04-01T00:00:00.000Z'));
  assert.equal(periodKey(scheduled), '2026-04-02');
  assert.ok(
    scheduled.getTime() <= localResult.getTime(),
    `Expected scheduled ${scheduled.toISOString()} <= today ${localResult.toISOString()}`
  );

  // Verify stability across UTC, IST, and America/New_York child processes.
  const script = `const { startOfAppDay } = require(${JSON.stringify(
    path.join(__dirname, '..', '..', 'src', 'lib', 'schedule.js')
  )});
  process.stdout.write([
    startOfAppDay(new Date('2026-04-01T18:30:00.000Z')).toISOString(),
    startOfAppDay(new Date('2026-04-01T18:29:59.999Z')).toISOString(),
    startOfAppDay(new Date('2026-04-02T05:00:00.000Z')).toISOString(),
  ].join('|'));`;

  const expectedJoined = [
    '2026-04-01T18:30:00.000Z',
    '2026-03-31T18:30:00.000Z',
    '2026-04-01T18:30:00.000Z',
  ].join('|');

  for (const tz of ['UTC', 'Asia/Kolkata', 'America/New_York']) {
    const out = execFileSync(process.execPath, ['-e', script], {
      env: { ...process.env, TZ: tz },
      encoding: 'utf8',
    });
    assert.equal(out, expectedJoined, `startOfAppDay diverged under TZ=${tz}`);
  }
});

test('startOfAppDay returns null for invalid dates', () => {
  assert.equal(startOfAppDay(new Date('invalid')), null);
  assert.equal(startOfAppDay('not-a-date'), null);
});

test('wiring: processRecurringExpenses uses startOfAppDay instead of host-local setHours', () => {
  const fnStart = serverSource.indexOf('const processRecurringExpenses =');
  assert.ok(fnStart !== -1, 'processRecurringExpenses not found');
  const snippet = serverSource.slice(fnStart, fnStart + 800);
  assert.match(snippet, /startOfAppDay\(/);
  assert.doesNotMatch(snippet, /setHours\s*\(/);
});

test('wiring: upsertManagedMerchant forwards transaction client to resolveMerchantAlias', () => {
  const fnStart = serverSource.indexOf('const upsertManagedMerchant =');
  assert.ok(fnStart !== -1, 'upsertManagedMerchant not found');
  const snippet = serverSource.slice(fnStart, fnStart + 500);
  assert.match(snippet, /resolveMerchantAlias\(\s*userId,\s*name,\s*db\s*\)/);
});

test('wiring: DELETE /api/categories/:id blocks deletion when referenced by financial records', () => {
  const routeStart = serverSource.indexOf("'/api/categories/:id'");
  const deleteStart = serverSource.indexOf("app.delete(\n  '/api/categories/:id'");
  assert.ok(routeStart !== -1 && deleteStart !== -1, 'DELETE /api/categories/:id not found');
  const snippet = serverSource.slice(deleteStart, deleteStart + 2200);
  assert.match(snippet, /prisma\.\$transaction/);
  assert.match(snippet, /tx\.expense\.count/);
  assert.match(snippet, /tx\.budget\.count/);
  assert.match(snippet, /tx\.recurringRule\.count/);
  assert.match(snippet, /status:\s*409/);
});

test('wiring: POST /api/pending/:id/confirm atomically claims pending row inside $transaction', () => {
  const routeStart = serverSource.indexOf("'/api/pending/:id/confirm'");
  assert.ok(routeStart !== -1, 'POST /api/pending/:id/confirm not found');
  const snippet = serverSource.slice(routeStart, routeStart + 2200);
  assert.match(snippet, /prisma\.\$transaction/);
  assert.match(snippet, /tx\.pendingImport\.updateMany/);
  assert.match(snippet, /status:\s*'pending'/);
  assert.match(snippet, /claimed\.count === 0/);
});
