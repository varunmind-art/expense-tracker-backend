'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractAvailableMonths } = require('../../src/lib/dateRange');
const { registerIncomeRoutes } = require('../../src/routes/incomes');

test('extractAvailableMonths returns deduplicated IST YYYY-MM labels sorted newest-first', () => {
  const months = extractAvailableMonths([
    new Date('2026-08-15T10:00:00Z'),
    // 2026-10-31T18:30:00Z is 2026-11-01 00:00:00 IST -> 2026-11
    new Date('2026-10-31T18:30:00Z'),
    // 2026-10-31T18:29:59Z is 2026-10-31 23:59:59 IST -> 2026-10
    new Date('2026-10-31T18:29:59Z'),
    new Date('2026-12-02T05:00:00Z'),
    new Date('2026-12-07T09:00:00Z'),
    null,
    'not-a-date',
  ]);

  assert.deepEqual(months, ['2026-12', '2026-11', '2026-10', '2026-08']);
  assert.deepEqual(extractAvailableMonths([]), []);
  assert.deepEqual(extractAvailableMonths(null), []);
});

test('GET /api/dashboard/months merges expense and income dates scoped to authenticated user', async () => {
  const routes = {};
  const app = {
    get: (p, _auth, fn) => { routes[`GET ${p}`] = fn; },
    post: () => {},
    put: () => {},
    delete: () => {},
  };

  const capturedWhere = [];
  const mockPrisma = {
    expense: {
      findMany: async ({ where }) => {
        capturedWhere.push({ model: 'expense', where });
        return [
          { date: new Date('2026-12-05T10:00:00Z') },
          { date: new Date('2026-09-12T10:00:00Z') },
        ];
      },
    },
    income: {
      findMany: async ({ where }) => {
        capturedWhere.push({ model: 'income', where });
        return [
          { date: new Date('2026-11-01T10:00:00Z') },
          { date: new Date('2026-09-01T10:00:00Z') },
        ];
      },
    },
  };

  registerIncomeRoutes(app, {
    prisma: mockPrisma,
    authenticateToken: (_req, _res, next) => next(),
    helpers: { getOwnedAccount: async () => null },
  });

  let statusCode = 200;
  let payload = null;
  const res = {
    status(c) { statusCode = c; return this; },
    json(data) { payload = data; return this; },
  };

  await routes['GET /api/dashboard/months']({ user: { id: 'user_123' } }, res);

  assert.equal(statusCode, 200);
  assert.deepEqual(payload, { months: ['2026-12', '2026-11', '2026-09'] });
  assert.equal(capturedWhere.length, 2);
  assert.equal(capturedWhere[0].where.userId, 'user_123');
  assert.equal(capturedWhere[1].where.userId, 'user_123');
});
