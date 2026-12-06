'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_PAYMENT_MODES,
  slugifyPaymentModeCode,
  validatePaymentModeInput,
} = require('../../src/lib/paymentModes');
const { createDomainHelpers } = require('../../src/lib/domain-helpers');
const { registerPaymentModeRoutes } = require('../../src/routes/paymentModes');

const HEX_RE = /^#[0-9a-f]{6}$/;

test('DEFAULT_PAYMENT_MODES defines 7 unique defaults with valid hex colors', () => {
  assert.equal(DEFAULT_PAYMENT_MODES.length, 7);
  const codes = new Set(DEFAULT_PAYMENT_MODES.map((m) => m.code));
  assert.equal(codes.size, 7);
  for (const mode of DEFAULT_PAYMENT_MODES) {
    assert.ok(mode.label.length > 0);
    assert.ok(mode.icon.length > 0);
    assert.match(mode.color, HEX_RE);
    assert.equal(typeof mode.isDigital, 'boolean');
    assert.equal(mode.isDefault, true);
  }
  const cash = DEFAULT_PAYMENT_MODES.find((m) => m.code === 'CASH');
  assert.equal(cash.isDigital, false);
});

test('slugifyPaymentModeCode converts labels to stable uppercase codes', () => {
  assert.equal(slugifyPaymentModeCode('Pluxee Meal Card'), 'PLUXEE_MEAL_CARD');
  assert.equal(slugifyPaymentModeCode('  Auto-Pay (ECS)  '), 'AUTO_PAY_ECS');
  assert.equal(slugifyPaymentModeCode('!!!'), '');
  assert.equal(slugifyPaymentModeCode(null), '');
  assert.equal(slugifyPaymentModeCode('A'.repeat(60)).length, 40);
});

test('validatePaymentModeInput enforces create and partial update rules', () => {
  const created = validatePaymentModeInput({ label: 'Pluxee Meal Card', icon: '🍱', color: '#F59E0B', isDigital: true });
  assert.equal(created.ok, true);
  assert.deepEqual(created.data, {
    label: 'Pluxee Meal Card',
    code: 'PLUXEE_MEAL_CARD',
    icon: '🍱',
    color: '#f59e0b',
    isDigital: true,
  });

  const missingLabel = validatePaymentModeInput({ icon: '🍱' });
  assert.equal(missingLabel.ok, false);

  const badColor = validatePaymentModeInput({ label: 'Voucher', color: 'blue' });
  assert.equal(badColor.ok, false);

  const partial = validatePaymentModeInput({ label: 'UPI (GPay)' }, { partial: true });
  assert.equal(partial.ok, true);
  assert.deepEqual(partial.data, { label: 'UPI (GPay)' });
  assert.equal('code' in partial.data, false);
});

test('resolvePaymentMode accepts built-in codes, aliases, and custom user modes', async () => {
  const mockPrisma = {
    $executeRawUnsafe: async () => {},
    paymentMode: {
      findMany: async () => [
        { code: 'PLUXEE_MEAL_CARD', label: 'Pluxee Meal Card' },
        { code: 'AUTOPAY', label: 'AutoPay Mandate' },
      ],
    },
  };
  const { resolvePaymentMode } = createDomainHelpers(mockPrisma);

  assert.deepEqual(await resolvePaymentMode('u1', null), { ok: true, value: null });
  assert.deepEqual(await resolvePaymentMode('u1', ''), { ok: true, value: null });
  assert.deepEqual(await resolvePaymentMode('u1', 'upi'), { ok: true, value: 'UPI' });
  assert.deepEqual(await resolvePaymentMode('u1', 'credit_card'), { ok: true, value: 'CARD' });
  assert.deepEqual(await resolvePaymentMode('u1', 'PLUXEE_MEAL_CARD'), { ok: true, value: 'PLUXEE_MEAL_CARD' });
  assert.deepEqual(await resolvePaymentMode('u1', 'Pluxee Meal Card'), { ok: true, value: 'PLUXEE_MEAL_CARD' });
  assert.deepEqual(await resolvePaymentMode('u1', 'AutoPay Mandate'), { ok: true, value: 'AUTOPAY' });

  const unknown = await resolvePaymentMode('u1', 'BITCOIN_MOON');
  assert.equal(unknown.ok, false);
});

test('payment mode CRUD routes seed defaults, add, edit, guard duplicates, and delete non-destructively', async () => {
  const rows = [];
  let idSeq = 1;
  const expenses = [
    { userId: 'u1', paymentChannel: 'UPI' },
    { userId: 'u1', paymentChannel: 'UPI' },
    { userId: 'u1', paymentChannel: 'CASH' },
  ];

  const mockPrisma = {
    $executeRawUnsafe: async () => {},
    paymentMode: {
      findMany: async ({ where }) => {
        return rows
          .filter((r) => r.userId === where.userId && (!where.id?.not || r.id !== where.id.not))
          .sort((a, b) => a.sortOrder - b.sortOrder);
      },
      findFirst: async ({ where }) => rows.find((r) => r.id === where.id && r.userId === where.userId) || null,
      createMany: async ({ data }) => {
        for (const item of data) {
          if (!rows.some((r) => r.userId === item.userId && r.code === item.code)) {
            rows.push({ id: `pm_${idSeq++}`, createdAt: new Date(), ...item });
          }
        }
      },
      create: async ({ data }) => {
        const row = { id: `pm_${idSeq++}`, createdAt: new Date(), ...data };
        rows.push(row);
        return row;
      },
      update: async ({ where, data }) => {
        const idx = rows.findIndex((r) => r.id === where.id);
        rows[idx] = { ...rows[idx], ...data };
        return rows[idx];
      },
      count: async ({ where }) => rows.filter((r) => r.userId === where.userId).length,
      delete: async ({ where }) => {
        const idx = rows.findIndex((r) => r.id === where.id);
        rows.splice(idx, 1);
      },
    },
    expense: {
      groupBy: async ({ where }) => {
        const map = new Map();
        for (const e of expenses) {
          if (e.userId === where.userId && e.paymentChannel) {
            map.set(e.paymentChannel, (map.get(e.paymentChannel) || 0) + 1);
          }
        }
        return [...map.entries()].map(([paymentChannel, count]) => ({
          paymentChannel,
          _count: { _all: count },
        }));
      },
      count: async ({ where }) =>
        expenses.filter((e) => e.userId === where.userId && e.paymentChannel === where.paymentChannel).length,
    },
  };

  const routes = {};
  const app = {
    get: (p, _auth, fn) => { routes[`GET ${p}`] = fn; },
    post: (p, _auth, fn) => { routes[`POST ${p}`] = fn; },
    put: (p, _auth, fn) => { routes[`PUT ${p}`] = fn; },
    delete: (p, _auth, fn) => { routes[`DELETE ${p}`] = fn; },
  };
  const helpers = createDomainHelpers(mockPrisma);
  registerPaymentModeRoutes(app, { prisma: mockPrisma, authenticateToken: (_req, _res, next) => next(), helpers });

  const invoke = async (key, { body = {}, params = {} } = {}) => {
    let statusCode = 200;
    let payload = null;
    const res = {
      status(code) { statusCode = code; return this; },
      json(data) { payload = data; return this; },
    };
    await routes[key]({ user: { id: 'u1' }, body, params }, res);
    return { statusCode, payload };
  };

  // 1. GET seeds 7 defaults and attaches expenseCount
  const list1 = await invoke('GET /api/payment-modes');
  assert.equal(list1.statusCode, 200);
  assert.equal(list1.payload.length, 7);
  assert.equal(list1.payload.find((m) => m.code === 'UPI').expenseCount, 2);
  assert.equal(list1.payload.find((m) => m.code === 'CASH').expenseCount, 1);

  // 2. POST creates a custom mode
  const created = await invoke('POST /api/payment-modes', {
    body: { label: 'Pluxee Meal Card', icon: '🍱', color: '#f59e0b', isDigital: true },
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.payload.code, 'PLUXEE_MEAL_CARD');
  assert.equal(created.payload.isDefault, false);

  // 3. POST rejects duplicate
  const dup = await invoke('POST /api/payment-modes', {
    body: { label: 'pluxee meal card' },
  });
  assert.equal(dup.statusCode, 409);

  // 4. PUT edits label/icon/color while keeping code stable
  const upiId = list1.payload.find((m) => m.code === 'UPI').id;
  const updated = await invoke('PUT /api/payment-modes/:id', {
    params: { id: upiId },
    body: { label: 'UPI / GPay', color: '#22d3ee' },
  });
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.payload.code, 'UPI');
  assert.equal(updated.payload.label, 'UPI / GPay');
  assert.equal(updated.payload.expenseCount, 2);

  // 5. PUT rejects duplicate label with sibling
  const dupEdit = await invoke('PUT /api/payment-modes/:id', {
    params: { id: upiId },
    body: { label: 'Cash' },
  });
  assert.equal(dupEdit.statusCode, 409);

  // 6. DELETE removes saved mode without touching expenses
  const del = await invoke('DELETE /api/payment-modes/:id', {
    params: { id: created.payload.id },
  });
  assert.equal(del.statusCode, 200);
  assert.equal(expenses.length, 3);

  // 7. DELETE refuses removing the last remaining mode
  const remaining = [...rows];
  for (let i = 0; i < remaining.length - 1; i++) {
    const r = await invoke('DELETE /api/payment-modes/:id', { params: { id: remaining[i].id } });
    assert.equal(r.statusCode, 200);
  }
  const lastDel = await invoke('DELETE /api/payment-modes/:id', {
    params: { id: remaining[remaining.length - 1].id },
  });
  assert.equal(lastDel.statusCode, 400);
});
