'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isSafeRegexPattern,
  validateRuleInput,
  matchesRule,
  evaluateCategorization,
} = require('../../src/lib/categorization');
const { createCategorizationService } = require('../../src/lib/categorization-service');
const { createDomainHelpers } = require('../../src/lib/domain-helpers');
const { registerCategorizationRoutes } = require('../../src/routes/categorization');
const { registerExpenseRoutes } = require('../../src/routes/expenses');
const { registerGmailRoutes } = require('../../src/routes/gmail');
const { registerMerchantRoutes } = require('../../src/routes/merchants');

const makeAppRecorder = () => {
  const routes = {};
  const app = {
    get: (p, _auth, fn) => {
      routes[`GET ${p}`] = fn;
    },
    post: (p, _auth, fn) => {
      routes[`POST ${p}`] = fn;
    },
    put: (p, _auth, fn) => {
      routes[`PUT ${p}`] = fn;
    },
    patch: (p, _auth, fn) => {
      routes[`PATCH ${p}`] = fn;
    },
    delete: (p, _auth, fn) => {
      routes[`DELETE ${p}`] = fn;
    },
  };
  const invoke = async (key, { userId = 'u1', body = {}, params = {}, query = {} } = {}) => {
    let statusCode = 200;
    let payload = null;
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(data) {
        payload = data;
        return this;
      },
    };
    await routes[key]({ user: { id: userId }, body, params, query }, res);
    return { statusCode, payload };
  };
  return { app, invoke };
};

test('isSafeRegexPattern and validateRuleInput reject unsafe/invalid rules and accept valid ones', () => {
  assert.equal(isSafeRegexPattern('^(zomato|swiggy)$'), true);
  assert.equal(isSafeRegexPattern('('), false);
  assert.equal(isSafeRegexPattern('(a+)+b'), false);
  assert.equal(isSafeRegexPattern('a**'), false);
  assert.equal(isSafeRegexPattern('a'.repeat(121)), false);

  assert.equal(validateRuleInput({ pattern: '   ', categoryId: 'c1' }).ok, false);
  assert.equal(
    validateRuleInput({ pattern: 'zomato', matchField: 'ACCOUNT', categoryId: 'c1' }).ok,
    false
  );
  assert.equal(
    validateRuleInput({ pattern: 'zomato', matchType: 'FUZZY', categoryId: 'c1' }).ok,
    false
  );
  assert.equal(
    validateRuleInput({ pattern: 'zomato', entryType: 'LOAN', categoryId: 'c1' }).ok,
    false
  );
  assert.equal(
    validateRuleInput({ pattern: 'zomato', minAmount: 500, maxAmount: 100, categoryId: 'c1' }).ok,
    false
  );
  assert.equal(validateRuleInput({ pattern: 'zomato' }).ok, false);
  assert.equal(
    validateRuleInput({ pattern: '(a+)+', matchType: 'REGEX', categoryId: 'c1' }).ok,
    false
  );

  const valid = validateRuleInput({
    name: 'Food Delivery',
    pattern: 'zomato|swiggy',
    matchField: 'ANY',
    matchType: 'REGEX',
    minAmount: 50,
    maxAmount: 5000,
    categoryId: 'cat_food',
    defaultPaymentChannel: 'UPI',
    entryType: 'EXPENSE',
    priority: 10,
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.data.matchField, 'ANY');
  assert.equal(valid.data.matchType, 'REGEX');
  assert.equal(valid.data.priority, 10);

  const partial = validateRuleInput({ priority: 5 }, { partial: true });
  assert.equal(partial.ok, true);
  assert.deepEqual(partial.data, { priority: 5 });
});

test('matchesRule and evaluateCategorization enforce precedence, amount bounds, and blank-safety', () => {
  assert.equal(
    matchesRule(
      { isActive: true, pattern: 'swiggy', matchField: 'MERCHANT', matchType: 'CONTAINS' },
      { merchant: '', rawMerchant: '', note: '' }
    ),
    false
  );

  const rules = [
    {
      id: 'rule_learned',
      source: 'LEARNED',
      isActive: true,
      priority: 1,
      pattern: 'swiggy',
      matchField: 'MERCHANT',
      matchType: 'CONTAINS',
      categoryId: 'cat_learned',
    },
    {
      id: 'rule_sbi_transfer',
      source: 'USER',
      isActive: true,
      priority: 20,
      pattern: 'SBI',
      matchField: 'ANY',
      matchType: 'CONTAINS',
      minAmount: 25000,
      maxAmount: 25000,
      categoryId: 'cat_loan',
      entryType: 'TRANSFER',
    },
    {
      id: 'rule_food',
      source: 'USER',
      isActive: true,
      priority: 10,
      pattern: 'swiggy',
      matchField: 'MERCHANT',
      matchType: 'CONTAINS',
      categoryId: 'cat_food',
    },
  ];

  const merchants = [
    {
      id: 'm_swiggy',
      name: 'Swiggy',
      aliases: ['UPI_SWIGGY'],
      isActive: true,
      defaultCategoryId: 'cat_dining_default',
      defaultPaymentChannel: 'UPI',
    },
    {
      id: 'm_uber',
      name: 'Uber',
      aliases: ['UBER INDIA'],
      isActive: true,
      defaultCategoryId: 'cat_transport',
      defaultPaymentChannel: 'CARD',
    },
  ];

  // USER rule wins over Merchant default and LEARNED rule, while filling missing paymentChannel from Merchant default
  const swiggy = evaluateCategorization({
    merchant: 'UPI_SWIGGY',
    amount: 320,
    rules,
    merchants,
  });
  assert.equal(swiggy.matched, true);
  assert.equal(swiggy.matchedBy, 'USER_RULE');
  assert.equal(swiggy.ruleId, 'rule_food');
  assert.equal(swiggy.categoryId, 'cat_food');
  assert.equal(swiggy.paymentChannel, 'UPI');

  // Merchant default matches by alias when no USER rule applies
  const uber = evaluateCategorization({
    merchant: 'UBER INDIA',
    amount: 210,
    rules,
    merchants,
  });
  assert.equal(uber.matched, true);
  assert.equal(uber.matchedBy, 'MERCHANT_DEFAULT');
  assert.equal(uber.categoryId, 'cat_transport');
  assert.equal(uber.paymentChannel, 'CARD');
  assert.equal(uber.merchantId, 'm_uber');

  // Amount-bounded rule matches exact SBI amount
  const sbiMatch = evaluateCategorization({
    note: 'NEFT to SBI Home Loan',
    amount: 25000,
    rules,
    merchants,
  });
  assert.equal(sbiMatch.matched, true);
  assert.equal(sbiMatch.ruleId, 'rule_sbi_transfer');
  assert.equal(sbiMatch.entryType, 'TRANSFER');

  const sbiMiss = evaluateCategorization({
    note: 'NEFT to SBI Home Loan',
    amount: 500,
    rules,
    merchants,
  });
  assert.equal(sbiMiss.matched, false);
});

test('learnFromCorrection persists defaults, respects onlyIfUnset, and safely learns aliases', async () => {
  const merchants = [
    {
      id: 'm_zomato',
      userId: 'u1',
      name: 'Zomato',
      aliases: [],
      isActive: true,
      defaultCategoryId: null,
      defaultPaymentChannel: null,
    },
    {
      id: 'm_other',
      userId: 'u1',
      name: 'Amazon',
      aliases: ['AMZN_PAY'],
      isActive: true,
      defaultCategoryId: 'cat_shop',
      defaultPaymentChannel: 'CARD',
    },
  ];

  const mockPrisma = {
    merchant: {
      findFirst: async ({ where }) => {
        return (
          merchants.find((m) => {
            if (m.userId !== where.userId) return false;
            if (where.NOT?.name && m.name === where.NOT.name) return false;
            if (where.name && m.name !== where.name) return false;
            if (where.OR) {
              return where.OR.some(
                (cond) =>
                  (cond.name && m.name === cond.name) ||
                  (cond.aliases?.has && m.aliases.includes(cond.aliases.has))
              );
            }
            return true;
          }) || null
        );
      },
      findUnique: async ({ where }) => {
        const { userId, name } = where.userId_name;
        return merchants.find((m) => m.userId === userId && m.name === name) || null;
      },
      create: async ({ data }) => {
        const row = { id: `m_${merchants.length + 1}`, ...data };
        merchants.push(row);
        return row;
      },
      update: async ({ where, data }) => {
        const idx = merchants.findIndex((m) => m.id === where.id);
        merchants[idx] = { ...merchants[idx], ...data };
        return merchants[idx];
      },
    },
  };

  const helpers = createDomainHelpers(mockPrisma);
  const service = createCategorizationService(mockPrisma, helpers);

  // Generic placeholder must be ignored
  assert.equal(
    await service.learnFromCorrection('u1', {
      merchant: 'YES BANK Transaction',
      categoryId: 'cat_other',
    }),
    null
  );

  // Learn initial defaults + safe alias
  await service.learnFromCorrection('u1', {
    merchant: 'Zomato',
    previousMerchant: 'UPI_ZOMATO',
    categoryId: 'cat_food',
    paymentChannel: 'UPI',
    onlyIfUnset: true,
  });
  assert.equal(merchants[0].defaultCategoryId, 'cat_food');
  assert.equal(merchants[0].defaultPaymentChannel, 'UPI');
  assert.deepEqual(merchants[0].aliases, ['UPI_ZOMATO']);

  // onlyIfUnset: true must not overwrite existing defaultCategoryId
  await service.learnFromCorrection('u1', {
    merchant: 'Zomato',
    categoryId: 'cat_other',
    onlyIfUnset: true,
  });
  assert.equal(merchants[0].defaultCategoryId, 'cat_food');

  // Explicit correction (onlyIfUnset: false) updates default and refuses conflicting alias owned by Amazon
  await service.learnFromCorrection('u1', {
    merchant: 'Zomato',
    previousMerchant: 'AMZN_PAY',
    categoryId: 'cat_groceries',
    onlyIfUnset: false,
  });
  assert.equal(merchants[0].defaultCategoryId, 'cat_groceries');
  assert.deepEqual(merchants[0].aliases, ['UPI_ZOMATO']);
});

test('categorization CRUD, suggest, and sync routes enforce tenant isolation and validation', async () => {
  const categories = [
    { id: 'cat_u1', userId: 'u1', name: 'Food', icon: '🍔', color: '#FF0000', type: 'EXPENSE' },
    { id: 'cat_u2', userId: 'u2', name: 'Secret', icon: '🔒', color: '#000000', type: 'EXPENSE' },
  ];
  const rules = [];
  const merchants = [
    {
      id: 'm1',
      userId: 'u1',
      name: 'Swiggy',
      aliases: ['SWIGGY_INSTA'],
      isActive: true,
      defaultCategoryId: 'cat_u1',
      defaultPaymentChannel: 'UPI',
    },
    {
      id: 'm2',
      userId: 'u2',
      name: 'ForeignMerchant',
      aliases: [],
      isActive: true,
      defaultCategoryId: 'cat_u2',
      defaultPaymentChannel: 'CARD',
    },
  ];
  let seq = 1;

  const mockPrisma = {
    $executeRawUnsafe: async () => {},
    category: {
      findFirst: async ({ where }) =>
        categories.find((c) => c.id === where.id && c.userId === where.userId) || null,
    },
    paymentMode: {
      findMany: async () => [],
    },
    merchant: {
      findMany: async ({ where }) =>
        merchants.filter((m) => m.userId === where.userId && m.isActive !== false),
      findFirst: async ({ where }) =>
        merchants.find(
          (m) =>
            m.userId === where.userId &&
            where.OR?.some(
              (o) =>
                (o.name && m.name === o.name) ||
                (o.aliases?.has && m.aliases.includes(o.aliases.has))
            )
        ) || null,
    },
    categorizationRule: {
      findMany: async ({ where }) =>
        rules
          .filter(
            (r) =>
              r.userId === where.userId &&
              (where.isActive === undefined || r.isActive === where.isActive)
          )
          .map((r) => ({
            ...r,
            category: categories.find((c) => c.id === r.categoryId) || null,
          })),
      findFirst: async ({ where }) =>
        rules.find((r) => r.id === where.id && r.userId === where.userId) || null,
      create: async ({ data }) => {
        const row = {
          id: `rule_${seq++}`,
          matchCount: 0,
          lastMatchedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        };
        rules.push(row);
        return {
          ...row,
          category: categories.find((c) => c.id === row.categoryId) || null,
        };
      },
      update: async ({ where, data }) => {
        const idx = rules.findIndex((r) => r.id === where.id);
        rules[idx] = { ...rules[idx], ...data, updatedAt: new Date() };
        return {
          ...rules[idx],
          category: categories.find((c) => c.id === rules[idx].categoryId) || null,
        };
      },
      delete: async ({ where }) => {
        const idx = rules.findIndex((r) => r.id === where.id);
        rules.splice(idx, 1);
      },
    },
  };

  const helpers = createDomainHelpers(mockPrisma);
  const categorization = createCategorizationService(mockPrisma, helpers);
  const { app, invoke } = makeAppRecorder();
  registerCategorizationRoutes(app, {
    prisma: mockPrisma,
    authenticateToken: (_req, _res, next) => next(),
    helpers,
    categorization,
  });

  // Rejects foreign categoryId
  const foreignCat = await invoke('POST /api/categorization-rules', {
    userId: 'u1',
    body: { pattern: 'Zomato', categoryId: 'cat_u2' },
  });
  assert.equal(foreignCat.statusCode, 400);

  // Create valid rule
  const created = await invoke('POST /api/categorization-rules', {
    userId: 'u1',
    body: {
      name: 'Zomato Rule',
      pattern: 'ZOMATO',
      matchField: 'MERCHANT',
      matchType: 'CONTAINS',
      categoryId: 'cat_u1',
      defaultPaymentChannel: 'upi',
      priority: 15,
    },
  });
  assert.equal(created.statusCode, 201);
  assert.equal(created.payload.defaultPaymentChannel, 'UPI');
  assert.equal(created.payload.category.name, 'Food');

  // Foreign user cannot update or toggle
  const foreignUpdate = await invoke('PUT /api/categorization-rules/:id', {
    userId: 'u2',
    params: { id: created.payload.id },
    body: { priority: 1 },
  });
  assert.equal(foreignUpdate.statusCode, 404);

  // Suggest resolves alias and hydrates category
  const suggestMerchant = await invoke('POST /api/categorization-rules/suggest', {
    userId: 'u1',
    body: { merchant: 'SWIGGY_INSTA', amount: 450 },
  });
  assert.equal(suggestMerchant.statusCode, 200);
  assert.equal(suggestMerchant.payload.matched, true);
  assert.equal(suggestMerchant.payload.resolvedMerchant, 'Swiggy');
  assert.equal(suggestMerchant.payload.category.id, 'cat_u1');
  assert.equal(suggestMerchant.payload.paymentChannel, 'UPI');

  // Sync only returns u1 records
  const syncRes = await invoke('GET /api/categorization-rules/sync', { userId: 'u1' });
  assert.equal(syncRes.statusCode, 200);
  assert.equal(syncRes.payload.merchants.length, 1);
  assert.equal(syncRes.payload.merchants[0].name, 'Swiggy');
  assert.equal(syncRes.payload.rules.length, 1);

  // Toggle and delete
  const toggled = await invoke('PATCH /api/categorization-rules/:id/toggle', {
    userId: 'u1',
    params: { id: created.payload.id },
  });
  assert.equal(toggled.statusCode, 200);
  assert.equal(toggled.payload.isActive, false);

  const deleted = await invoke('DELETE /api/categorization-rules/:id', {
    userId: 'u1',
    params: { id: created.payload.id },
  });
  assert.equal(deleted.statusCode, 200);
  assert.equal(rules.length, 0);
});

test('expenses, pending imports, and merchant-list routes integrate auto-categorization and learning', async () => {
  const categories = [
    { id: 'cat_food', userId: 'u1', name: 'Food', type: 'EXPENSE' },
    { id: 'cat_shop', userId: 'u1', name: 'Shopping', type: 'EXPENSE' },
    { id: 'cat_other', userId: 'u1', name: 'Other', type: 'EXPENSE' },
  ];
  const merchants = [
    {
      id: 'm_swiggy',
      userId: 'u1',
      name: 'Swiggy',
      aliases: ['UPI_SWIGGY'],
      isActive: true,
      defaultCategoryId: 'cat_food',
      defaultPaymentChannel: 'UPI',
    },
  ];
  const rules = [
    {
      id: 'r_amzn',
      userId: 'u1',
      pattern: 'AMAZON',
      matchField: 'MERCHANT',
      matchType: 'CONTAINS',
      categoryId: 'cat_shop',
      defaultPaymentChannel: 'CARD',
      priority: 10,
      source: 'USER',
      isActive: true,
      matchCount: 0,
    },
  ];
  const expenses = [];
  const pendingImports = [
    {
      id: 'p1',
      userId: 'u1',
      amount: 550,
      date: new Date('2026-12-08T05:00:00Z'),
      merchant: 'UPI_SWIGGY',
      note: 'Dinner',
      categoryId: null,
      status: 'pending',
    },
    {
      id: 'p2',
      userId: 'u1',
      amount: 299,
      date: new Date('2026-12-08T06:00:00Z'),
      merchant: 'UPI_ZEPTO_123',
      note: 'Groceries',
      categoryId: null,
      status: 'pending',
    },
  ];

  const mockPrisma = {
    $executeRawUnsafe: async () => {},
    $transaction: async (fn) => fn(mockPrisma),
    category: {
      findFirst: async ({ where }) =>
        categories.find(
          (c) =>
            c.userId === where.userId &&
            (where.id ? c.id === where.id : true) &&
            (where.name ? c.name === where.name : true)
        ) || null,
    },
    paymentMode: { findMany: async () => [] },
    account: { findFirst: async () => null },
    merchant: {
      findMany: async ({ where }) => merchants.filter((m) => m.userId === where.userId),
      findFirst: async ({ where }) =>
        merchants.find((m) => {
          if (m.userId !== where.userId) return false;
          if (where.NOT?.name && m.name === where.NOT.name) return false;
          if (where.id && m.id !== where.id) return false;
          if (where.name && m.name !== where.name) return false;
          if (where.OR) {
            return where.OR.some(
              (o) =>
                (o.name && m.name === o.name) ||
                (o.aliases?.has && m.aliases.includes(o.aliases.has))
            );
          }
          return true;
        }) || null,
      findUnique: async ({ where }) =>
        merchants.find(
          (m) => m.userId === where.userId_name.userId && m.name === where.userId_name.name
        ) || null,
      upsert: async ({ where, create }) => {
        let m = merchants.find(
          (x) => x.userId === where.userId_name.userId && x.name === where.userId_name.name
        );
        if (!m) {
          m = { id: `m_${merchants.length + 1}`, aliases: [], ...create };
          merchants.push(m);
        }
        return m;
      },
      create: async ({ data }) => {
        const m = { id: `m_${merchants.length + 1}`, aliases: [], ...data };
        merchants.push(m);
        return m;
      },
      update: async ({ where, data }) => {
        const idx = merchants.findIndex((m) => m.id === where.id);
        merchants[idx] = { ...merchants[idx], ...data };
        return merchants[idx];
      },
    },
    categorizationRule: {
      findMany: async ({ where }) =>
        rules.filter(
          (r) => r.userId === where.userId && (where.isActive === undefined || r.isActive)
        ),
      update: async ({ where, data }) => {
        const idx = rules.findIndex((r) => r.id === where.id);
        if (data.matchCount?.increment) {
          rules[idx].matchCount += data.matchCount.increment;
        }
        return rules[idx];
      },
    },
    expense: {
      findFirst: async ({ where }) =>
        expenses.find((e) => e.id === where.id && e.userId === where.userId) || null,
      create: async ({ data }) => {
        const row = { id: `exp_${expenses.length + 1}`, ...data };
        expenses.push(row);
        return row;
      },
      update: async ({ where, data }) => {
        const idx = expenses.findIndex((e) => e.id === where.id && e.userId === where.userId);
        expenses[idx] = { ...expenses[idx], ...data };
        return expenses[idx];
      },
    },
    pendingImport: {
      findFirst: async ({ where }) =>
        pendingImports.find(
          (p) =>
            p.id === where.id &&
            p.userId === where.userId &&
            (where.status ? p.status === where.status : true)
        ) || null,
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const p of pendingImports) {
          if (p.id === where.id && p.userId === where.userId && p.status === where.status) {
            Object.assign(p, data);
            count += 1;
          }
        }
        return { count };
      },
      update: async ({ where, data }) => {
        const idx = pendingImports.findIndex((p) => p.id === where.id);
        pendingImports[idx] = { ...pendingImports[idx], ...data };
        return pendingImports[idx];
      },
    },
  };

  const helpers = createDomainHelpers(mockPrisma);
  const categorization = createCategorizationService(mockPrisma, helpers);
  const { app, invoke } = makeAppRecorder();
  const deps = {
    prisma: mockPrisma,
    authenticateToken: (_req, _res, next) => next(),
    helpers,
    categorization,
  };
  registerExpenseRoutes(app, deps);
  registerGmailRoutes(app, deps);
  registerMerchantRoutes(app, deps);

  // 1. POST /api/expenses without categoryId auto-categorizes via rule and increments matchCount
  const autoExp = await invoke('POST /api/expenses', {
    body: { amount: 999, merchant: 'AMAZON INDIA' },
  });
  assert.equal(autoExp.statusCode, 201);
  assert.equal(autoExp.payload.categoryId, 'cat_shop');
  assert.equal(autoExp.payload.paymentChannel, 'CARD');
  assert.equal(rules[0].matchCount, 1);

  // 2. POST /api/expenses with null categoryId and no match still returns 400
  const unmatchedExp = await invoke('POST /api/expenses', {
    body: { amount: 5, categoryId: null },
  });
  assert.equal(unmatchedExp.statusCode, 400);

  // 3. PUT /api/expenses/:id learns corrected category + paymentChannel on merchant
  const edited = await invoke('PUT /api/expenses/:id', {
    params: { id: autoExp.payload.id },
    body: { categoryId: 'cat_food', paymentChannel: 'UPI' },
  });
  assert.equal(edited.statusCode, 200);
  const amazonMerchant = merchants.find((m) => m.name === 'AMAZON INDIA');
  assert.equal(amazonMerchant.defaultCategoryId, 'cat_food');
  assert.equal(amazonMerchant.defaultPaymentChannel, 'UPI');

  // 4. PUT /api/pending/:id learns corrected merchant alias + default category
  const pendingEdited = await invoke('PUT /api/pending/:id', {
    params: { id: 'p2' },
    body: { merchant: 'Zepto', categoryId: 'cat_shop' },
  });
  assert.equal(pendingEdited.statusCode, 200);
  const zeptoMerchant = merchants.find((m) => m.name === 'Zepto');
  assert.equal(zeptoMerchant.defaultCategoryId, 'cat_shop');
  assert.deepEqual(zeptoMerchant.aliases, ['UPI_ZEPTO_123']);

  // 5. POST /api/pending/:id/confirm auto-fills category/channel from learned Swiggy default
  const confirmed = await invoke('POST /api/pending/:id/confirm', {
    params: { id: 'p1' },
    body: {},
  });
  assert.equal(confirmed.statusCode, 200);
  assert.equal(confirmed.payload.expense.merchant, 'Swiggy');
  assert.equal(confirmed.payload.expense.categoryId, 'cat_food');
  assert.equal(confirmed.payload.expense.paymentChannel, 'UPI');

  // 6. PUT /api/merchant-list/:id updates defaultCategoryId and defaultPaymentChannel
  const updatedMerchant = await invoke('PUT /api/merchant-list/:id', {
    params: { id: 'm_swiggy' },
    body: { defaultCategoryId: 'cat_shop', defaultPaymentChannel: 'CARD' },
  });
  assert.equal(updatedMerchant.statusCode, 200);
  assert.equal(updatedMerchant.payload.defaultCategoryId, 'cat_shop');
  assert.equal(updatedMerchant.payload.defaultPaymentChannel, 'CARD');
});
