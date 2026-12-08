'use strict';

/**
 * Phase 2 Steps 5 & 6 — Offline unit tests for Transaction Splits, Custom Tags,
 * Spending Watchlists, Rollover Budgets, and Sinking Funds (Goals).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  validateExpenseSplits,
  computePersonalSpendByCategory,
  normaliseTagName,
  evaluateWatchlists,
} = require('../../src/lib/splitsAndTags');
const {
  computeRolloverBudgetSummaries,
  istMonthsBetween,
  computeGoalSummary,
} = require('../../src/lib/budgetsAndGoals');

// ─────────────────────────────────────────────────────────────────────────────
// Transaction Splits & Reimbursable Shares
// ─────────────────────────────────────────────────────────────────────────────

test('validateExpenseSplits accepts valid multi-category and 100%-reimbursable splits', () => {
  const multi = validateExpenseSplits('1500.00', [
    { categoryId: 'cat-food', amount: '900', note: 'Groceries' },
    { categoryId: 'cat-shop', amount: '600', note: 'Household' },
  ]);
  assert.equal(multi.ok, true);
  assert.equal(multi.value.length, 2);
  assert.equal(multi.value[0].amountPaise, 90000);
  assert.equal(multi.value[1].amountPaise, 60000);

  const singleReimbursable = validateExpenseSplits('2400.00', [
    { categoryId: 'cat-food', amount: '2400.00', isReimbursable: true, owedBy: 'Rahul' },
  ]);
  assert.equal(singleReimbursable.ok, true);
  assert.equal(singleReimbursable.value[0].isReimbursable, true);
  assert.equal(singleReimbursable.value[0].owedBy, 'Rahul');

  const cleared = validateExpenseSplits('1500.00', []);
  assert.equal(cleared.ok, true);
  assert.deepEqual(cleared.value, []);
});

test('validateExpenseSplits rejects 1-paisa mismatches and invalid split amounts', () => {
  const mismatch = validateExpenseSplits('1000.00', [
    { categoryId: 'cat-1', amount: '500.00' },
    { categoryId: 'cat-2', amount: '499.99' },
  ]);
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error, /sum exactly/);

  const zeroSplit = validateExpenseSplits('1000.00', [
    { categoryId: 'cat-1', amount: '1000.00' },
    { categoryId: 'cat-2', amount: '0' },
  ]);
  assert.equal(zeroSplit.ok, false);

  const missingCat = validateExpenseSplits('100.00', [{ categoryId: '', amount: '100' }]);
  assert.equal(missingCat.ok, false);
});

test('computePersonalSpendByCategory credits split categories and excludes reimbursables from personal spend', () => {
  const expenses = [
    // Normal unsplit expense: ₹500 in cat-food
    { id: 'e1', type: 'EXPENSE', amount: '500.00', categoryId: 'cat-food', splits: [] },
    // Split Amazon order: ₹1,200 personal Electronics + ₹800 groceries + ₹1,000 owed by Amit (unsettled)
    {
      id: 'e2',
      type: 'EXPENSE',
      amount: '3000.00',
      categoryId: 'cat-shop',
      splits: [
        { categoryId: 'cat-shop', amount: '1200.00', isReimbursable: false, isSettled: false },
        { categoryId: 'cat-food', amount: '800.00', isReimbursable: false, isSettled: false },
        { categoryId: 'cat-shop', amount: '1000.00', isReimbursable: true, isSettled: false },
      ],
    },
    // Settled reimbursable dinner share: ₹600
    {
      id: 'e3',
      type: 'EXPENSE',
      amount: '1200.00',
      categoryId: 'cat-food',
      splits: [
        { categoryId: 'cat-food', amount: '600.00', isReimbursable: false, isSettled: false },
        { categoryId: 'cat-food', amount: '600.00', isReimbursable: true, isSettled: true },
      ],
    },
    // SAVINGS entry must not count toward EXPENSE categories
    { id: 'e4', type: 'SAVINGS', amount: '10000.00', categoryId: 'cat-mf', splits: [] },
  ];

  const result = computePersonalSpendByCategory(expenses);
  assert.equal(result.byCategoryPaise['cat-food'], 50000 + 80000 + 60000); // ₹1,900
  assert.equal(result.byCategoryPaise['cat-shop'], 120000); // ₹1,200 (parent ₹3,000 not double-counted!)
  assert.equal(result.totalPersonalPaise, 310000); // ₹3,100
  assert.equal(result.reimbursablePendingPaise, 100000); // ₹1,000
  assert.equal(result.reimbursableSettledPaise, 60000); // ₹600
});

// ─────────────────────────────────────────────────────────────────────────────
// Tags & Watchlists
// ─────────────────────────────────────────────────────────────────────────────

test('normaliseTagName strips leading # and rejects blank or overlong tags', () => {
  assert.deepEqual(normaliseTagName('  #GoaTrip  '), { ok: true, value: 'GoaTrip' });
  assert.deepEqual(normaliseTagName('##Tax  80C'), { ok: true, value: 'Tax 80C' });
  assert.equal(normaliseTagName('   ###  ').ok, false);
  assert.equal(normaliseTagName('x'.repeat(33)).ok, false);
});

test('evaluateWatchlists tracks MERCHANT, CATEGORY, and TAG caps with statuses', () => {
  const expenses = [
    {
      id: 'e1',
      type: 'EXPENSE',
      amount: '4200.00',
      merchant: 'Swiggy Instamart',
      categoryId: 'cat-food',
      tags: [{ tagId: 'tag-late' }],
    },
    {
      id: 'e2',
      type: 'EXPENSE',
      amount: '1500.00',
      merchant: 'Swiggy',
      categoryId: 'cat-food',
      tags: [],
      splits: [
        { categoryId: 'cat-food', amount: '1000.00', isReimbursable: false },
        { categoryId: 'cat-food', amount: '500.00', isReimbursable: true },
      ],
    },
    {
      id: 'e3',
      type: 'EXPENSE',
      amount: '3000.00',
      merchant: 'IndiGo',
      categoryId: 'cat-travel',
      tags: [{ tagId: 'tag-goa' }],
    },
  ];

  const watchlists = [
    { id: 'w1', name: 'Swiggy Cap', targetType: 'MERCHANT', merchantName: 'Swiggy', monthlyCap: '5000', alertPercent: 80 },
    { id: 'w2', name: 'Food Cap', targetType: 'CATEGORY', categoryId: 'cat-food', monthlyCap: '6000', alertPercent: 80 },
    { id: 'w3', name: 'Goa Tag Cap', targetType: 'TAG', tagId: 'tag-goa', monthlyCap: '10000', alertPercent: 75 },
  ];

  const evaluated = evaluateWatchlists(watchlists, expenses);
  assert.equal(evaluated[0].spent, 5200); // 4200 + 1000 personal share
  assert.equal(evaluated[0].status, 'EXCEEDED');
  assert.equal(evaluated[0].overBy, 200);

  assert.equal(evaluated[1].spent, 5200);
  assert.equal(evaluated[1].percentUsed, 86.7);
  assert.equal(evaluated[1].status, 'WARNING'); // >= 80% alertPercent

  assert.equal(evaluated[2].spent, 3000);
  assert.equal(evaluated[2].status, 'ON_TRACK');
});

// ─────────────────────────────────────────────────────────────────────────────
// Rollover Budgets & Sinking Funds (Goals)
// ─────────────────────────────────────────────────────────────────────────────

test('computeRolloverBudgetSummaries carries unused previous month cap forward when enabled', () => {
  const budgets = [
    {
      id: 'b1',
      categoryId: 'cat-food',
      category: { id: 'cat-food', name: 'Food & Dining' },
      period: 'MONTHLY',
      amount: '10000.00',
      rolloverEnabled: true,
      rolloverBalance: '0.00',
    },
    {
      id: 'b2',
      categoryId: 'cat-shop',
      category: { id: 'cat-shop', name: 'Shopping' },
      period: 'MONTHLY',
      amount: '5000.00',
      rolloverEnabled: false,
      rolloverBalance: '0.00',
    },
  ];

  const prevMonthExpenses = [
    { id: 'p1', type: 'EXPENSE', amount: '7500.00', categoryId: 'cat-food', splits: [] },
    { id: 'p2', type: 'EXPENSE', amount: '1000.00', categoryId: 'cat-shop', splits: [] },
  ];

  const currentMonthExpenses = [
    {
      id: 'c1',
      type: 'EXPENSE',
      amount: '11500.00',
      categoryId: 'cat-food',
      splits: [
        { categoryId: 'cat-food', amount: '9500.00', isReimbursable: false },
        { categoryId: 'cat-food', amount: '2000.00', isReimbursable: true },
      ],
    },
    { id: 'c2', type: 'EXPENSE', amount: '4200.00', categoryId: 'cat-shop', splits: [] },
  ];

  const summary = computeRolloverBudgetSummaries({
    budgets,
    currentMonthExpenses,
    prevMonthExpenses,
    month: '2026-12',
  });

  // Food had ₹2,500 unused in Nov -> carries forward to make ₹12,500 limit; personal spend ₹9,500 -> ₹3,000 left!
  const food = summary.budgets.find((b) => b.id === 'b1');
  assert.equal(food.carryInAmount, 2500);
  assert.equal(food.effectiveLimit, 12500);
  assert.equal(food.spent, 9500);
  assert.equal(food.remaining, 3000);
  assert.equal(food.status, 'ON_TRACK');

  // Shopping has rollover disabled -> carryIn is 0
  const shop = summary.budgets.find((b) => b.id === 'b2');
  assert.equal(shop.carryInAmount, 0);
  assert.equal(shop.effectiveLimit, 5000);
  assert.equal(shop.status, 'WARNING');

  assert.equal(summary.reimbursablePending, 2000);
});

test('computeGoalSummary computes IST calendar pacing, savedOffset + SAVINGS links, and TZ invariance', () => {
  // 2026-12-08T00:10:00 IST == 2026-12-07T18:40:00Z
  const nowIstBoundary = new Date('2026-12-07T18:40:00.000Z');
  const goal = {
    id: 'g1',
    name: 'Annual Car Insurance',
    targetAmount: '30000.00',
    savedOffset: '5000.00',
    targetDate: new Date('2027-05-01T00:00:00.000Z'), // May 2027 in IST -> 5 months from Dec 2026
    status: 'ACTIVE',
  };

  const linked = [
    { id: 's1', type: 'SAVINGS', amount: '5000.00', date: new Date('2026-11-15T10:00:00.000Z') },
    { id: 's2', type: 'SAVINGS', amount: '4000.00', date: new Date('2026-12-05T10:00:00.000Z') },
  ];

  assert.equal(istMonthsBetween(nowIstBoundary, goal.targetDate), 5);

  const summary = computeGoalSummary(goal, linked, nowIstBoundary);
  assert.equal(summary.savedOffset, 5000);
  assert.equal(summary.ledgerSaved, 9000);
  assert.equal(summary.currentSaved, 14000);
  assert.equal(summary.remaining, 16000);
  assert.equal(summary.monthsRemaining, 5);
  assert.equal(summary.requiredMonthlyContribution, 3200); // ceil(1600000 / 5) = 320000 paise
  assert.equal(summary.currentMonthContributed, 4000);
  assert.equal(summary.pacingStatus, 'ON_PACE'); // 4000 >= 3200 required monthly
});
