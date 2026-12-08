'use strict';

/**
 * Step 4 Backend Alignment — accountLast4 auto-linking & cross-source
 * UPI_RRN|* idempotency on POST /api/expenses.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  extractCanonicalUpiRrnRef,
  buildUpiRrnCrossSourceWhere,
  normaliseAccountLast4,
} = require('../../src/lib/externalRef');
const { registerExpenseRoutes } = require('../../src/routes/expenses');

// ─────────────────────────────────────────────────────────────────────────────
// Pure helper tests
// ─────────────────────────────────────────────────────────────────────────────

test('extractCanonicalUpiRrnRef normalises canonical and legacy UPI refs', () => {
  assert.deepEqual(extractCanonicalUpiRrnRef('UPI_RRN|415623987412'), {
    canonicalRef: 'UPI_RRN|415623987412',
    utr: '415623987412',
  });
  assert.deepEqual(extractCanonicalUpiRrnRef(' upi_rrn|415623987412 '), {
    canonicalRef: 'UPI_RRN|415623987412',
    utr: '415623987412',
  });
  assert.deepEqual(extractCanonicalUpiRrnRef('KIWI|UPI|415623987412'), {
    canonicalRef: 'UPI_RRN|415623987412',
    utr: '415623987412',
  });
  assert.deepEqual(extractCanonicalUpiRrnRef('BANK_SMS|UPI|123456789012'), {
    canonicalRef: 'UPI_RRN|123456789012',
    utr: '123456789012',
  });

  // Non-12-digit or fingerprint refs stay isolated
  assert.equal(extractCanonicalUpiRrnRef('KIWI|KIWI|KX-88213477'), null);
  assert.equal(extractCanonicalUpiRrnRef('KIWI|FP|0123456789abcdef'), null);
  assert.equal(extractCanonicalUpiRrnRef('UPI_RRN|12345'), null);
  assert.equal(extractCanonicalUpiRrnRef(''), null);
  assert.equal(extractCanonicalUpiRrnRef(null), null);
});

test('normaliseAccountLast4 validates 4-digit strings strictly', () => {
  assert.deepEqual(normaliseAccountLast4(undefined), { ok: true, value: null });
  assert.deepEqual(normaliseAccountLast4(null), { ok: true, value: null });
  assert.deepEqual(normaliseAccountLast4('   '), { ok: true, value: null });
  assert.deepEqual(normaliseAccountLast4('4321'), { ok: true, value: '4321' });
  assert.deepEqual(normaliseAccountLast4(' 0012 '), { ok: true, value: '0012' });

  for (const bad of ['123', '12345', 'abcd', '12ab', 4321, {}]) {
    const res = normaliseAccountLast4(bad);
    assert.equal(res.ok, false, `expected invalid for ${JSON.stringify(bad)}`);
  }
});

test('buildUpiRrnCrossSourceWhere scopes by userId and checks both forms', () => {
  const where = buildUpiRrnCrossSourceWhere('user-1', {
    canonicalRef: 'UPI_RRN|415623987412',
    utr: '415623987412',
  });
  assert.equal(where.userId, 'user-1');
  assert.deepEqual(where.OR, [
    { externalRef: 'UPI_RRN|415623987412' },
    { externalRef: { endsWith: '|UPI|415623987412' } },
  ]);
});

// ─────────────────────────────────────────────────────────────────────────────
// Route-level mocked tests for POST /api/expenses
// ─────────────────────────────────────────────────────────────────────────────

const makeTestApp = ({ initialExpenses = [], accounts = [] } = {}) => {
  const expenses = initialExpenses.map((e) => ({ ...e }));
  const categories = [{ id: 'cat-1', userId: 'user-1', name: 'Food & Dining', type: 'EXPENSE' }];

  const matchesWhere = (row, where) => {
    if (!where) return true;
    if (where.userId && row.userId !== where.userId) return false;
    if (where.OR) {
      return where.OR.some((clause) => {
        if (clause.externalRef && typeof clause.externalRef === 'string') {
          return row.externalRef === clause.externalRef;
        }
        if (clause.externalRef?.endsWith) {
          return typeof row.externalRef === 'string' && row.externalRef.endsWith(clause.externalRef.endsWith);
        }
        return false;
      });
    }
    return true;
  };

  let seq = 1;
  const prisma = {
    expense: {
      findFirst: async ({ where }) => expenses.find((e) => matchesWhere(e, where)) || null,
      create: async ({ data }) => {
        if (
          data.source &&
          data.externalRef &&
          expenses.some(
            (e) =>
              e.userId === data.userId &&
              e.source === data.source &&
              e.externalRef === data.externalRef
          )
        ) {
          const err = new Error('Unique violation');
          err.code = 'P2002';
          throw err;
        }
        const created = { id: `exp-${seq++}`, ...data };
        expenses.push(created);
        return created;
      },
    },
  };

  const helpers = {
    normaliseMerchant: (m) => (m ? String(m).trim() : null),
    resolveMerchantAlias: async (_u, name) => name,
    upsertManagedMerchant: async () => {},
    getOwnedAccount: async (userId, id) =>
      accounts.find((a) => a.id === id && a.userId === userId) || null,
    findOwnedAccountByLast4: async (userId, last4) => {
      const matches = accounts.filter(
        (a) => a.userId === userId && a.last4 === last4 && a.isActive !== false
      );
      return matches.length === 1 ? matches[0] : null;
    },
    findOwnedCategory: ({ id, userId }) =>
      categories.find((c) => c.id === id && c.userId === userId) || null,
    resolvePaymentMode: async (_u, v) => ({ ok: true, value: v || null }),
  };

  const routes = {};
  const fakeApp = {
    get: (p, ...handlers) => { routes[`GET ${p}`] = handlers; },
    post: (p, ...handlers) => { routes[`POST ${p}`] = handlers; },
    put: (p, ...handlers) => { routes[`PUT ${p}`] = handlers; },
    patch: (p, ...handlers) => { routes[`PATCH ${p}`] = handlers; },
    delete: (p, ...handlers) => { routes[`DELETE ${p}`] = handlers; },
  };
  const authenticateToken = (req, _res, next) => {
    req.user = { id: 'user-1' };
    next();
  };

  registerExpenseRoutes(fakeApp, { prisma, authenticateToken, helpers, categorization: null });
  return { routes, expenses };
};

const postJson = async (routes, path, body) => {
  const handlers = routes[`POST ${path}`];
  assert.ok(handlers && handlers.length > 0, `Route POST ${path} must be registered`);

  const req = { body: body || {}, headers: {}, query: {}, params: {} };
  let statusCode = 200;
  let responseBody = null;
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      responseBody = payload;
      return this;
    },
  };

  for (const fn of handlers) {
    let nextCalled = false;
    await fn(req, res, () => {
      nextCalled = true;
    });
    if (!nextCalled && responseBody !== null) break;
  }

  return { status: statusCode, body: responseBody };
};

test('POST /api/expenses auto-links owned account by accountLast4 when accountId is omitted', async () => {
  const { routes } = makeTestApp({
    accounts: [
      { id: 'acc-hdfc', userId: 'user-1', name: 'HDFC Millennia', last4: '4321', isActive: true },
      { id: 'acc-foreign', userId: 'user-2', name: 'Other HDFC', last4: '4321', isActive: true },
    ],
  });

  const res = await postJson(routes, '/api/expenses', {
    amount: '450.00',
    date: '2026-12-08',
    merchant: 'Swiggy',
    categoryId: 'cat-1',
    accountLast4: '4321',
    source: 'GPAY',
    externalRef: 'UPI_RRN|415623987412',
    paymentChannel: 'UPI',
  });

  assert.equal(res.status, 201);
  assert.equal(res.body.accountId, 'acc-hdfc');
  assert.equal(res.body.externalRef, 'UPI_RRN|415623987412');
});

test('POST /api/expenses leaves accountId null if accountLast4 is unknown or ambiguous', async () => {
  const { routes } = makeTestApp({
    accounts: [
      { id: 'acc-1', userId: 'user-1', name: 'HDFC 1', last4: '9999', isActive: true },
      { id: 'acc-2', userId: 'user-1', name: 'HDFC 2', last4: '9999', isActive: true },
    ],
  });

  const unknown = await postJson(routes, '/api/expenses', {
    amount: '120.00',
    date: '2026-12-08',
    merchant: 'Tea Point',
    categoryId: 'cat-1',
    accountLast4: '1111',
  });
  assert.equal(unknown.status, 201);
  assert.equal(unknown.body.accountId, null);

  const ambiguous = await postJson(routes, '/api/expenses', {
    amount: '130.00',
    date: '2026-12-08',
    merchant: 'Tea Point',
    categoryId: 'cat-1',
    accountLast4: '9999',
  });
  assert.equal(ambiguous.status, 201);
  assert.equal(ambiguous.body.accountId, null);
});

test('POST /api/expenses explicit accountId takes precedence and rejects foreign accounts and bad last4', async () => {
  const { routes } = makeTestApp({
    accounts: [
      { id: 'acc-own', userId: 'user-1', name: 'SBI', last4: '1234', isActive: true },
      { id: 'acc-other', userId: 'user-2', name: 'Other', last4: '5678', isActive: true },
    ],
  });

  const explicit = await postJson(routes, '/api/expenses', {
    amount: '200.00',
    date: '2026-12-08',
    merchant: 'Metro',
    categoryId: 'cat-1',
    accountId: 'acc-own',
    accountLast4: '9999',
  });
  assert.equal(explicit.status, 201);
  assert.equal(explicit.body.accountId, 'acc-own');

  const foreign = await postJson(routes, '/api/expenses', {
    amount: '200.00',
    date: '2026-12-08',
    merchant: 'Metro',
    categoryId: 'cat-1',
    accountId: 'acc-other',
  });
  assert.equal(foreign.status, 400);

  const badLast4 = await postJson(routes, '/api/expenses', {
    amount: '200.00',
    date: '2026-12-08',
    merchant: 'Metro',
    categoryId: 'cat-1',
    accountLast4: '12AB',
  });
  assert.equal(badLast4.status, 400);
});

test('POST /api/expenses enforces cross-source UPI_RRN|* idempotency', async () => {
  const { routes, expenses } = makeTestApp({
    initialExpenses: [
      {
        id: 'exp-legacy',
        userId: 'user-1',
        source: 'KIWI',
        externalRef: 'KIWI|UPI|998877665544',
      },
    ],
  });

  // First post via GPAY with canonical key succeeds
  const first = await postJson(routes, '/api/expenses', {
    amount: '500.00',
    date: '2026-12-08',
    merchant: 'Swiggy',
    categoryId: 'cat-1',
    source: 'GPAY',
    externalRef: 'UPI_RRN|415623987412',
  });
  assert.equal(first.status, 201);

  // Second post via BANK_SMS with the same UPI_RRN returns 409 DUPLICATE_EXTERNAL_REF
  const second = await postJson(routes, '/api/expenses', {
    amount: '500.00',
    date: '2026-12-08',
    merchant: 'SWIGGY',
    categoryId: 'cat-1',
    source: 'BANK_SMS',
    externalRef: 'UPI_RRN|415623987412',
  });
  assert.equal(second.status, 409);
  assert.equal(second.body.code, 'DUPLICATE_EXTERNAL_REF');

  // Legacy KIWI|UPI|<utr> also blocks a new capture with UPI_RRN|<utr>
  const third = await postJson(routes, '/api/expenses', {
    amount: '350.00',
    date: '2026-12-08',
    merchant: 'Zomato',
    categoryId: 'cat-1',
    source: 'BANK_NOTIF',
    externalRef: 'UPI_RRN|998877665544',
  });
  assert.equal(third.status, 409);
  assert.equal(third.body.code, 'DUPLICATE_EXTERNAL_REF');

  // Other user with same UTR is unaffected (scoped by userId)
  assert.equal(expenses.length, 2);
});
