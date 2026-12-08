'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { monthRange } = require('../../src/lib/dateRange');
const {
  normaliseBudgetToMonthlyPaise,
  projectRecurringOccurrences,
  computeHistoricalIncomeBaseline,
  computeCashflowInsights,
} = require('../../src/lib/cashflow');
const { registerInsightsRoutes } = require('../../src/routes/insights');

const BACKEND_ROOT = path.join(__dirname, '..', '..');

test('normaliseBudgetToMonthlyPaise handles MONTHLY, WEEKLY, YEARLY, and unknown periods', () => {
  assert.equal(normaliseBudgetToMonthlyPaise({ amount: 12000, period: 'MONTHLY' }, 31), 1200000);
  assert.equal(
    normaliseBudgetToMonthlyPaise({ amount: 700, period: 'WEEKLY' }, 30),
    300000
  );
  assert.equal(normaliseBudgetToMonthlyPaise({ amount: 12000, period: 'YEARLY' }, 31), 100000);
  assert.equal(normaliseBudgetToMonthlyPaise({ amount: 500, period: 'QUARTERLY' }, 30), 0);
});

test('projectRecurringOccurrences projects DAILY, WEEKLY, MONTHLY, and YEARLY accurately in IST', () => {
  const window = monthRange('2026-02'); // 28 days in 2026

  const monthly = projectRecurringOccurrences(
    {
      isActive: true,
      frequency: 'MONTHLY',
      dayOfMonth: 31,
      nextExecution: new Date('2026-01-31T18:30:00Z'), // 2026-02-01 IST
      amount: 1500,
    },
    window.start,
    window.end
  );
  assert.equal(monthly.length, 1);
  assert.equal(monthly[0].dateKey, '2026-02-01');
  assert.equal(monthly[0].amountPaise, 150000);

  const weekly = projectRecurringOccurrences(
    {
      isActive: true,
      frequency: 'WEEKLY',
      dayOfWeek: 1, // Monday
      nextExecution: new Date('2026-02-01T18:30:00Z'), // 2026-02-02 IST (Monday)
      amount: 500,
    },
    window.start,
    window.end
  );
  assert.deepEqual(
    weekly.map((o) => o.dateKey),
    ['2026-02-02', '2026-02-09', '2026-02-16', '2026-02-23']
  );

  const daily = projectRecurringOccurrences(
    {
      isActive: true,
      frequency: 'DAILY',
      nextExecution: new Date('2026-02-25T18:30:00Z'), // 2026-02-26 IST
      amount: 100,
    },
    window.start,
    window.end
  );
  assert.deepEqual(
    daily.map((o) => o.dateKey),
    ['2026-02-26', '2026-02-27', '2026-02-28']
  );

  const yearlyWindow = monthRange('2026-03');
  const yearly = projectRecurringOccurrences(
    {
      isActive: true,
      frequency: 'YEARLY',
      nextExecution: new Date('2025-03-14T18:30:00Z'), // 2025-03-15 IST -> 2026-03-15 IST
      amount: 999,
    },
    yearlyWindow.start,
    yearlyWindow.end
  );
  assert.deepEqual(
    yearly.map((o) => o.dateKey),
    ['2026-03-15']
  );
});

test('computeCashflowInsights computes Safe-to-Spend accurately without double-counting', () => {
  const monthWindow = monthRange('2026-12');
  const now = new Date('2026-12-08T04:00:00Z'); // 2026-12-08 09:30 IST -> 24 days remaining (8..31)

  const result = computeCashflowInsights({
    monthWindow,
    now,
    horizonDays: 90,
    monthIncomes: [{ amount: 150000, date: new Date('2026-12-01T05:00:00Z'), source: 'SALARY' }],
    historicalIncomes: [],
    monthExpenses: [
      { amount: 12000, type: 'EXPENSE', date: new Date('2026-12-04T06:00:00Z') },
      { amount: 15000, type: 'SAVINGS', date: new Date('2026-12-05T06:00:00Z') },
    ],
    confirmedLoanPayments: [{ totalAmount: 25000, date: new Date('2026-12-05T04:00:00Z') }],
    scheduledEmis: [
      {
        id: 'emi_dec',
        dueDate: new Date('2026-12-15T00:00:00Z'),
        amount: 10000,
        kind: 'EMI',
        status: 'SCHEDULED',
        sequence: 12,
        loan: { id: 'l1', name: 'Home Loan', lender: 'SBI' },
      },
    ],
    cardStatements: [
      {
        id: 'stmt_partial',
        dueDate: new Date('2026-12-15T00:00:00Z'),
        amount: 20000,
        account: { id: 'a1', name: 'HDFC Millennia', last4: '1234' },
        transfers: [{ amount: 5000 }], // 15,000 remaining
      },
      {
        id: 'stmt_paid',
        dueDate: new Date('2026-12-18T00:00:00Z'),
        amount: 8000,
        account: { id: 'a2', name: 'ICICI Amazon', last4: '5678' },
        transfers: [{ amount: 8000 }], // 0 remaining
      },
    ],
    recurringRules: [
      {
        id: 'rec_exp',
        description: 'Broadband',
        amount: 1200,
        frequency: 'MONTHLY',
        dayOfMonth: 20,
        nextExecution: new Date('2026-12-19T18:30:00Z'), // 2026-12-20 IST
        isActive: true,
        category: { id: 'c1', name: 'Bills', type: 'EXPENSE' },
      },
      {
        id: 'rec_sav',
        description: 'Nifty 50 SIP',
        amount: 10000,
        frequency: 'MONTHLY',
        dayOfMonth: 22,
        nextExecution: new Date('2026-12-21T18:30:00Z'), // 2026-12-22 IST
        isActive: true,
        category: { id: 'c2', name: 'Mutual Funds', type: 'SAVINGS' },
      },
    ],
    budgets: [
      { id: 'b1', amount: 20000, period: 'MONTHLY', category: { id: 'c2', name: 'Mutual Funds', type: 'SAVINGS' } },
      { id: 'b2', amount: 30000, period: 'MONTHLY', category: { id: 'c3', name: 'Food', type: 'EXPENSE' } },
    ],
  });

  assert.equal(result.month, '2026-12');
  assert.equal(result.daysInMonth, 31);
  assert.equal(result.daysRemainingInMonth, 24);

  // Commitments:
  // EMIs = 25000 + 10000 = 35000
  // Card statements remaining = 15000 + 0 = 15000
  // Upcoming recurring expense = 1200
  // Savings commitment = max(20000 budget, 15000 mtdSaved + 10000 recSavings) = 25000
  // MTD Spend = 12000
  // Total commitments = 35000 + 15000 + 1200 + 25000 + 12000 = 88200
  // Monthly safe to spend = 150000 - 88200 = 61800
  // Daily safe to spend = 61800 / 24 = 2575
  assert.equal(result.safeToSpend.expectedIncome, 150000);
  assert.equal(result.safeToSpend.incomeSource, 'ACTUAL');
  assert.equal(result.safeToSpend.totalCommitments, 88200);
  assert.equal(result.safeToSpend.monthly, 61800);
  assert.equal(result.safeToSpend.daily, 2575);
  assert.equal(result.safeToSpend.status, 'HEALTHY');

  assert.equal(result.breakdown.committedEmis, 35000);
  assert.equal(result.breakdown.paidEmis, 25000);
  assert.equal(result.breakdown.upcomingScheduledEmis, 10000);
  assert.equal(result.breakdown.upcomingCardStatements, 15000);
  assert.equal(result.breakdown.cardStatementsTotal, 28000);
  assert.equal(result.breakdown.cardStatementsPaid, 13000);
  assert.equal(result.breakdown.upcomingRecurringExpenses, 1200);
  assert.equal(result.breakdown.upcomingRecurringSavings, 10000);
  assert.equal(result.breakdown.savingsTarget, 25000);
  assert.equal(result.breakdown.remainingSavingsTarget, 10000);
  assert.equal(result.breakdown.mtdSpend, 12000);
  assert.equal(result.breakdown.expenseBudgetTotal, 30000);
});

test('income baseline fallback handles empty current month, higher actual income, and past months', () => {
  const baseline = computeHistoricalIncomeBaseline([
    { amount: 100000, date: new Date('2026-09-02T05:00:00Z'), source: 'SALARY' },
    { amount: 120000, date: new Date('2026-10-03T05:00:00Z'), source: 'SALARY' },
    { amount: 110000, date: new Date('2026-11-05T05:00:00Z'), source: 'SALARY' },
  ]);
  assert.equal(baseline.baselineMonthlyPaise, 11000000);
  assert.equal(baseline.monthsWithIncome, 3);
  assert.equal(baseline.paydayDayOfMonth, 3);

  const now = new Date('2026-12-02T05:00:00Z'); // 2026-12-02 IST
  const fallback = computeCashflowInsights({
    monthWindow: monthRange('2026-12'),
    now,
    monthIncomes: [],
    historicalIncomes: [
      { amount: 100000, date: new Date('2026-09-02T05:00:00Z'), source: 'SALARY' },
      { amount: 120000, date: new Date('2026-10-03T05:00:00Z'), source: 'SALARY' },
      { amount: 110000, date: new Date('2026-11-05T05:00:00Z'), source: 'SALARY' },
    ],
  });
  assert.equal(fallback.safeToSpend.incomeSource, 'PROJECTED_BASELINE');
  assert.equal(fallback.safeToSpend.expectedIncome, 110000);
  assert.ok(
    fallback.upcomingEvents.some(
      (e) => e.type === 'PROJECTED_INCOME' && e.date === '2026-12-03' && e.amount === 110000
    )
  );

  const actualHigher = computeCashflowInsights({
    monthWindow: monthRange('2026-12'),
    now,
    monthIncomes: [{ amount: 130000, date: new Date('2026-12-01T05:00:00Z'), source: 'SALARY' }],
    historicalIncomes: [
      { amount: 100000, date: new Date('2026-11-05T05:00:00Z'), source: 'SALARY' },
    ],
  });
  assert.equal(actualHigher.safeToSpend.incomeSource, 'ACTUAL');
  assert.equal(actualHigher.safeToSpend.expectedIncome, 130000);

  const pastMonth = computeCashflowInsights({
    monthWindow: monthRange('2026-10'),
    now,
    monthIncomes: [{ amount: 90000, date: new Date('2026-10-01T05:00:00Z'), source: 'SALARY' }],
    historicalIncomes: [
      { amount: 150000, date: new Date('2026-09-01T05:00:00Z'), source: 'SALARY' },
    ],
  });
  assert.equal(pastMonth.daysRemainingInMonth, 0);
  assert.equal(pastMonth.safeToSpend.daily, 0);
  assert.equal(pastMonth.safeToSpend.expectedIncome, 90000);
  assert.equal(pastMonth.safeToSpend.incomeSource, 'ACTUAL');
});

test('Safe-to-Spend statuses (TIGHT, DEFICIT, NO_INCOME_DATA) and last-day divisor', () => {
  const lastDay = new Date('2026-12-31T10:00:00Z'); // 2026-12-31 IST

  const noData = computeCashflowInsights({
    monthWindow: monthRange('2026-12'),
    now: lastDay,
  });
  assert.equal(noData.daysRemainingInMonth, 1);
  assert.equal(noData.safeToSpend.status, 'NO_INCOME_DATA');

  const tight = computeCashflowInsights({
    monthWindow: monthRange('2026-12'),
    now: lastDay,
    monthIncomes: [{ amount: 100000, date: new Date('2026-12-01T05:00:00Z') }],
    monthExpenses: [{ amount: 95000, type: 'EXPENSE', date: new Date('2026-12-10T05:00:00Z') }],
  });
  assert.equal(tight.safeToSpend.status, 'TIGHT');
  assert.equal(tight.safeToSpend.monthly, 5000);
  assert.equal(tight.safeToSpend.daily, 5000);

  const deficit = computeCashflowInsights({
    monthWindow: monthRange('2026-12'),
    now: lastDay,
    monthIncomes: [{ amount: 50000, date: new Date('2026-12-01T05:00:00Z') }],
    monthExpenses: [{ amount: 65000, type: 'EXPENSE', date: new Date('2026-12-10T05:00:00Z') }],
  });
  assert.equal(deficit.safeToSpend.status, 'DEFICIT');
  assert.equal(deficit.safeToSpend.monthly, -15000);
  assert.equal(deficit.safeToSpend.daily, -15000);
});

test('90-day runway computes cumulative balance, 30/60/90 milestones, and crunch dates', () => {
  const now = new Date('2026-12-08T04:00:00Z'); // 2026-12-08 IST
  const result = computeCashflowInsights({
    monthWindow: monthRange('2026-12'),
    now,
    horizonDays: 90,
    monthIncomes: [{ amount: 40000, date: new Date('2026-12-01T05:00:00Z'), source: 'SALARY' }],
    historicalIncomes: [{ amount: 80000, date: new Date('2026-11-05T05:00:00Z'), source: 'SALARY' }],
    monthExpenses: [{ amount: 10000, type: 'EXPENSE', date: new Date('2026-12-03T05:00:00Z') }],
    scheduledEmis: [
      {
        id: 'e1',
        dueDate: new Date('2026-12-15T00:00:00Z'), // 2026-12-15 IST
        amount: 25000,
        kind: 'EMI',
        status: 'SCHEDULED',
        loan: { id: 'l1', name: 'Home Loan' },
      },
      {
        id: 'e2',
        dueDate: new Date('2027-01-15T00:00:00Z'), // 2027-01-15 IST (within 60 days)
        amount: 25000,
        kind: 'EMI',
        status: 'SCHEDULED',
        loan: { id: 'l1', name: 'Home Loan' },
      },
    ],
    cardStatements: [
      {
        id: 'cs1',
        dueDate: new Date('2026-12-15T00:00:00Z'), // same day as e1 -> CLUSTERED + HEAVY + DEFICIT
        amount: 20000,
        account: { id: 'a1', name: 'HDFC Card', last4: '9999' },
        transfers: [],
      },
    ],
  });

  // Starting position = 40000 - 10000 = 30000
  assert.equal(result.runway.startingPosition, 30000);
  assert.equal(result.runway.daily.length, 90);
  assert.deepEqual(
    result.runway.horizons.map((h) => h.days),
    [30, 60, 90]
  );

  // On 2026-12-15: outflow = 25000 + 20000 = 45000, projectedBalance = 30000 - 45000 = -15000
  const crunch = result.runway.crunchDates.find((c) => c.date === '2026-12-15');
  assert.ok(crunch, 'Expected crunch date on 2026-12-15');
  assert.equal(crunch.totalOutflow, 45000);
  assert.equal(crunch.projectedBalance, -15000);
  assert.deepEqual(
    crunch.reasons.sort(),
    ['CLUSTERED_OBLIGATIONS', 'DEFICIT_BALANCE', 'HEAVY_OUTFLOW']
  );

  const h30 = result.runway.horizons.find((h) => h.days === 30);
  // Jan 5 projected salary (+80000) falls within 30 days from Dec 8 (ends Jan 6): 30000 - 45000 + 80000 = 65000
  assert.equal(h30.lowestBalance, -15000);
  assert.equal(h30.lowestBalanceDate, '2026-12-15');
  assert.equal(h30.endingBalance, 65000);
  assert.equal(h30.crunchDateCount, 1);
});

test('cashflow engine is timezone-invariant across UTC, Asia/Kolkata, and America/New_York', () => {
  const cashflowPath = path.join(BACKEND_ROOT, 'src', 'lib', 'cashflow.js');
  const src = fs.readFileSync(cashflowPath, 'utf8');
  for (const forbidden of [
    '.getDate(',
    '.getMonth(',
    '.getFullYear(',
    '.setHours(',
    '.setDate(',
    '.setMonth(',
  ]) {
    assert.equal(
      src.includes(forbidden),
      false,
      `cashflow.js must not use host-local Date method ${forbidden}`
    );
  }

  const script = `
    const { monthRange } = require(${JSON.stringify(path.join(BACKEND_ROOT, 'src', 'lib', 'dateRange.js'))});
    const { computeCashflowInsights } = require(${JSON.stringify(cashflowPath)});
    const out = computeCashflowInsights({
      monthWindow: monthRange('2026-12'),
      now: new Date('2026-12-08T18:45:00Z'),
      horizonDays: 90,
      monthIncomes: [{ amount: 100000, date: new Date('2026-11-30T18:30:00Z'), source: 'SALARY' }],
      historicalIncomes: [{ amount: 95000, date: new Date('2026-11-04T18:30:00Z'), source: 'SALARY' }],
      monthExpenses: [{ amount: 5000, type: 'EXPENSE', date: new Date('2026-12-07T19:00:00Z') }],
      scheduledEmis: [{ id: 'e1', dueDate: new Date('2026-12-14T18:30:00Z'), amount: 18000, kind: 'EMI', status: 'SCHEDULED', loan: { id: 'l1', name: 'HL' } }],
      cardStatements: [{ id: 's1', dueDate: new Date('2026-12-14T18:30:00Z'), amount: 12000, account: { id: 'a1', name: 'Card' }, transfers: [] }],
      recurringRules: [{ id: 'r1', description: 'Wifi', amount: 999, frequency: 'MONTHLY', dayOfMonth: 20, nextExecution: new Date('2026-12-19T18:30:00Z'), isActive: true, category: { id: 'c1', name: 'Bills', type: 'EXPENSE' } }],
      budgets: [{ id: 'b1', amount: 15000, period: 'MONTHLY', category: { id: 'c2', name: 'MF', type: 'SAVINGS' } }]
    });
    process.stdout.write(JSON.stringify(out));
  `;

  const outputs = ['UTC', 'Asia/Kolkata', 'America/New_York'].map((tz) =>
    execFileSync(process.execPath, ['-e', script], {
      env: { ...process.env, TZ: tz },
      encoding: 'utf8',
    })
  );

  assert.equal(outputs[0], outputs[1], 'UTC vs Asia/Kolkata output diverged');
  assert.equal(outputs[0], outputs[2], 'UTC vs America/New_York output diverged');
});

test('GET /api/insights/cashflow validates query params and scopes every Prisma query to req.user.id', async () => {
  const routes = {};
  const app = {
    get: (p, _auth, fn) => {
      routes[`GET ${p}`] = fn;
    },
  };

  const capturedQueries = [];
  const mockPrisma = {
    income: {
      findMany: async (args) => {
        capturedQueries.push({ model: 'income', where: args.where });
        return [{ amount: 100000, date: new Date('2026-12-01T05:00:00Z'), source: 'SALARY' }];
      },
    },
    expense: {
      findMany: async (args) => {
        capturedQueries.push({ model: 'expense', where: args.where });
        return [{ amount: 10000, type: 'EXPENSE', date: new Date('2026-12-03T05:00:00Z') }];
      },
    },
    loanEmiSchedule: {
      findMany: async (args) => {
        capturedQueries.push({ model: 'loanEmiSchedule', where: args.where });
        return [];
      },
    },
    loanPayment: {
      findMany: async (args) => {
        capturedQueries.push({ model: 'loanPayment', where: args.where });
        return [];
      },
    },
    cardStatement: {
      findMany: async (args) => {
        capturedQueries.push({ model: 'cardStatement', where: args.where });
        return [];
      },
    },
    recurringRule: {
      findMany: async (args) => {
        capturedQueries.push({ model: 'recurringRule', where: args.where });
        return [];
      },
    },
    budget: {
      findMany: async (args) => {
        capturedQueries.push({ model: 'budget', where: args.where });
        return [];
      },
    },
  };

  registerInsightsRoutes(app, {
    prisma: mockPrisma,
    authenticateToken: (_req, _res, next) => next(),
    getNow: () => new Date('2026-12-08T04:00:00Z'),
  });

  const invoke = async (query) => {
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
    await routes['GET /api/insights/cashflow']({ user: { id: 'user_abc' }, query }, res);
    return { statusCode, payload };
  };

  for (const badMonth of ['abc', '2026-13', '2026-00']) {
    const r = await invoke({ month: badMonth });
    assert.equal(r.statusCode, 400);
    assert.match(r.payload.error, /Invalid month/);
  }

  for (const badHorizon of ['0', '5', '181', '90x', '30.5']) {
    const r = await invoke({ horizonDays: badHorizon });
    assert.equal(r.statusCode, 400);
    assert.match(r.payload.error, /horizonDays/);
  }

  const ok = await invoke({ month: '2026-12', horizonDays: '60' });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.payload.month, '2026-12');
  assert.equal(ok.payload.runway.horizonDays, 60);
  assert.equal(ok.payload.safeToSpend.monthly, 90000);

  assert.equal(capturedQueries.length, 7);
  for (const q of capturedQueries) {
    if (q.model === 'loanEmiSchedule' || q.model === 'loanPayment') {
      assert.equal(q.where.loan.userId, 'user_abc');
    } else {
      assert.equal(q.where.userId, 'user_abc');
    }
  }
});

test('Phase 1 schema.prisma and additive migration declare CategorizationRule, Merchant defaults, and indexes', () => {
  const schema = fs.readFileSync(path.join(BACKEND_ROOT, 'prisma', 'schema.prisma'), 'utf8');
  assert.match(schema, /model CategorizationRule \{/);
  assert.match(schema, /defaultCategoryId\s+String\?/);
  assert.match(schema, /defaultPaymentChannel\s+String\?/);
  assert.match(schema, /@@index\(\[status, dueDate\]\)/);
  assert.match(schema, /@@index\(\[userId, dueDate\]\)/);

  const migrationPath = path.join(
    BACKEND_ROOT,
    'prisma',
    'migrations',
    '20261208100000_phase1_cashflow_and_categorization_rules',
    'migration.sql'
  );
  assert.ok(fs.existsSync(migrationPath), 'Phase 1 migration.sql is missing');
  const sql = fs.readFileSync(migrationPath, 'utf8');
  assert.match(sql, /ALTER TABLE "Merchant" ADD COLUMN IF NOT EXISTS "defaultCategoryId"/);
  assert.match(sql, /ALTER TABLE "Merchant" ADD COLUMN IF NOT EXISTS "defaultPaymentChannel"/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS "CategorizationRule"/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS "LoanEmiSchedule_status_dueDate_idx"/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS "CardStatement_userId_dueDate_idx"/);
});
