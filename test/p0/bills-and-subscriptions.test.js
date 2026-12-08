'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { monthRange } = require('../../src/lib/dateRange');
const {
  ALERT_LEAD_DAYS,
  buildUpcomingBillsCalendar,
  selectBillsDueForAlert,
  buildBillAlertEmail,
} = require('../../src/lib/bills');
const { analyzeSubscriptionsAndAnomalies } = require('../../src/lib/subscriptions');
const { registerBillRoutes } = require('../../src/routes/bills');
const { registerInsightsRoutes } = require('../../src/routes/insights');

const BACKEND_ROOT = path.join(__dirname, '..', '..');

const makeAppRecorder = () => {
  const routes = {};
  const app = {
    get: (p, _auth, fn) => {
      routes[`GET ${p}`] = fn;
    },
  };
  const invoke = async (key, { userId = 'u1', query = {} } = {}) => {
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
    await routes[key]({ user: { id: userId }, query }, res);
    return { statusCode, payload };
  };
  return { app, invoke };
};

test('buildUpcomingBillsCalendar merges card statements, scheduled EMIs, recurring rules, and overdue items', () => {
  const now = new Date('2026-12-08T04:00:00Z'); // 2026-12-08 09:30 IST

  const calendar = buildUpcomingBillsCalendar({
    now,
    days: 30,
    includeOverdue: true,
    cardStatements: [
      {
        id: 'cs_overdue',
        dueDate: new Date('2026-12-05T00:00:00Z'), // 2026-12-05 IST (-3 days)
        amount: 4000,
        account: { id: 'a1', name: 'Axis Ace', last4: '1111', institution: 'Axis Bank' },
        transfers: [{ amount: 1500 }], // 2500 remaining
      },
      {
        id: 'cs_paid',
        dueDate: new Date('2026-12-11T00:00:00Z'),
        amount: 5000,
        account: { id: 'a2', name: 'ICICI Amazon', last4: '2222' },
        transfers: [{ amount: 5000 }], // 0 remaining -> excluded
      },
      {
        id: 'cs_3day',
        dueDate: new Date('2026-12-11T00:00:00Z'), // +3 days
        amount: 12000,
        account: { id: 'a3', name: 'HDFC Millennia', last4: '3333', institution: 'HDFC' },
        transfers: [],
      },
    ],
    scheduledEmis: [
      {
        id: 'emi_confirmed',
        dueDate: new Date('2026-12-10T00:00:00Z'),
        amount: 25000,
        kind: 'EMI',
        status: 'CONFIRMED', // excluded
        loan: { id: 'l1', name: 'Home Loan', lender: 'SBI' },
      },
      {
        id: 'emi_3day',
        dueDate: new Date('2026-12-11T00:00:00Z'), // +3 days
        amount: 25000,
        kind: 'EMI',
        status: 'SCHEDULED',
        sequence: 15,
        loan: { id: 'l1', name: 'Home Loan', lender: 'SBI' },
      },
    ],
    recurringRules: [
      {
        id: 'rec_1',
        description: 'ACT Fibernet',
        amount: 1099,
        frequency: 'MONTHLY',
        dayOfMonth: 8,
        nextExecution: new Date('2026-12-07T18:30:00Z'), // 2026-12-08 IST (today)
        isActive: true,
        category: { id: 'c1', name: 'Bills', type: 'EXPENSE' },
      },
    ],
  });

  assert.equal(calendar.bills.length, 4);
  assert.equal(calendar.bills[0].dueDate, '2026-12-05');
  assert.equal(calendar.bills[0].urgency, 'OVERDUE');
  assert.equal(calendar.bills[0].amount, 2500);

  assert.equal(calendar.bills[1].dueDate, '2026-12-08');
  assert.equal(calendar.bills[1].urgency, 'DUE_TODAY');

  assert.equal(calendar.summary.overdueTotal, 2500);
  assert.equal(calendar.summary.overdueCount, 1);
  assert.equal(calendar.summary.dueWithin3DaysCount, 3);
  assert.equal(calendar.summary.dueWithin3DaysTotal, 1099 + 12000 + 25000);
  assert.equal(calendar.summary.totalDue, 2500 + 1099 + 12000 + 25000);
  assert.equal(calendar.summary.bySource.CARD_STATEMENT.count, 2);
  assert.equal(calendar.summary.bySource.LOAN_EMI.count, 1);
  assert.equal(calendar.summary.bySource.RECURRING_RULE.count, 1);

  const dec11 = calendar.calendarByDate.find((d) => d.date === '2026-12-11');
  assert.ok(dec11);
  assert.equal(dec11.count, 2);
  assert.equal(dec11.totalAmount, 37000);
  assert.equal(dec11.hasAlert, true);

  // Month window mode disables overdue lookback and respects month bounds
  const decOnly = buildUpcomingBillsCalendar({
    now,
    monthWindow: monthRange('2026-12'),
    includeOverdue: true,
    cardStatements: [
      {
        id: 'cs_nov',
        dueDate: new Date('2026-11-28T00:00:00Z'),
        amount: 1000,
        account: { id: 'a1', name: 'Card' },
        transfers: [],
      },
      {
        id: 'cs_dec',
        dueDate: new Date('2026-12-20T00:00:00Z'),
        amount: 3000,
        account: { id: 'a1', name: 'Card' },
        transfers: [],
      },
    ],
  });
  assert.equal(decOnly.month, '2026-12');
  assert.equal(decOnly.bills.length, 1);
  assert.equal(decOnly.bills[0].sourceId, 'cs_dec');
});

test('selectBillsDueForAlert, buildBillAlertEmail, and processUpcomingBillAlerts enforce 3-day window, escaping, and user isolation', async () => {
  const now = new Date('2026-12-08T04:00:00Z'); // 2026-12-08 IST -> 3-day target is 2026-12-11 IST

  const calendar = buildUpcomingBillsCalendar({
    now,
    days: 10,
    cardStatements: [
      {
        id: 'cs_2d',
        dueDate: new Date('2026-12-10T00:00:00Z'),
        amount: 5000,
        account: { id: 'a1', name: 'TwoDay' },
        transfers: [],
      },
      {
        id: 'cs_3d',
        dueDate: new Date('2026-12-11T00:00:00Z'),
        amount: 12500,
        account: { id: 'a2', name: 'HDFC <Script>', last4: '4321', institution: 'HDFC' },
        transfers: [],
      },
      {
        id: 'cs_4d',
        dueDate: new Date('2026-12-12T00:00:00Z'),
        amount: 5000,
        account: { id: 'a3', name: 'FourDay' },
        transfers: [],
      },
    ],
    recurringRules: [
      {
        id: 'r_3d',
        description: 'Recurring Not Alerted',
        amount: 999,
        frequency: 'MONTHLY',
        dayOfMonth: 11,
        nextExecution: new Date('2026-12-10T18:30:00Z'), // 2026-12-11 IST
        isActive: true,
        category: { id: 'c1', name: 'Bills', type: 'EXPENSE' },
      },
    ],
  });

  const alertBills = selectBillsDueForAlert(calendar.bills);
  assert.equal(alertBills.length, 1);
  assert.equal(alertBills[0].sourceId, 'cs_3d');

  const email = buildBillAlertEmail({
    user: { name: 'Varun <admin>', email: 'varun@example.com' },
    bills: alertBills,
    leadDays: ALERT_LEAD_DAYS,
  });
  assert.equal(email.html.includes('<Script>'), false);
  assert.equal(email.html.includes('<admin>'), false);
  assert.ok(email.html.includes('&lt;Script&gt;'));
  assert.ok(email.html.includes('&lt;admin&gt;'));
  assert.ok(email.html.includes('12,500.00'));

  const sentEmails = [];
  const mockPrisma = {
    cardStatement: {
      findMany: async () => [
        {
          id: 's_u1',
          userId: 'u1',
          dueDate: new Date('2026-12-11T00:00:00Z'),
          amount: 10000,
          user: { id: 'u1', email: 'u1@example.com', name: 'User One' },
          account: { id: 'a1', name: 'HDFC Card', last4: '1234' },
          transfers: [],
        },
        {
          id: 's_u2_paid',
          userId: 'u2',
          dueDate: new Date('2026-12-11T00:00:00Z'),
          amount: 7000,
          user: { id: 'u2', email: 'u2@example.com', name: 'User Two' },
          account: { id: 'a2', name: 'Paid Card', last4: '5678' },
          transfers: [{ amount: 7000 }], // fully paid -> must NOT alert
        },
      ],
    },
    loanEmiSchedule: {
      findMany: async () => [
        {
          id: 'e_u1',
          dueDate: new Date('2026-12-11T00:00:00Z'),
          amount: 22000,
          kind: 'EMI',
          status: 'SCHEDULED',
          loan: {
            id: 'l1',
            name: 'Home Loan',
            lender: 'SBI',
            userId: 'u1',
            user: { id: 'u1', email: 'u1@example.com', name: 'User One' },
          },
        },
      ],
    },
  };

  const { app } = makeAppRecorder();
  const { processUpcomingBillAlerts } = registerBillRoutes(app, {
    prisma: mockPrisma,
    authenticateToken: (_req, _res, next) => next(),
    transporter: {
      sendMail: async (msg) => {
        sentEmails.push(msg);
      },
    },
    getNow: () => now,
  });

  const runSummary = await processUpcomingBillAlerts({ now, skipConfigCheck: true });
  assert.equal(runSummary.skipped, false);
  assert.equal(runSummary.targetDate, '2026-12-11');
  assert.equal(runSummary.usersNotified, 1);
  assert.equal(runSummary.billsNotified, 2);
  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0].to, 'u1@example.com');
  assert.ok(sentEmails[0].text.includes('HDFC Card'));
  assert.ok(sentEmails[0].text.includes('Home Loan EMI'));
});

test('analyzeSubscriptionsAndAnomalies detects subscriptions, >10% price hikes, and 48h duplicates', () => {
  const now = new Date('2026-12-08T04:00:00Z'); // 2026-12-08 IST

  const report = analyzeSubscriptionsAndAnomalies({
    now,
    merchants: [{ name: 'Netflix', aliases: ['NETFLIX.COM'] }],
    recurringRules: [
      {
        id: 'rule_spotify',
        description: 'Spotify Premium',
        amount: 119,
        isActive: true,
      },
    ],
    expenses: [
      // Unregistered monthly subscription with >10% price hike (499 -> 649 = +30.1%)
      {
        id: 'n1',
        merchant: 'NETFLIX.COM',
        amount: 499,
        date: new Date('2026-10-05T05:00:00Z'),
        type: 'EXPENSE',
        category: { id: 'c_ent', name: 'Entertainment' },
      },
      {
        id: 'n2',
        merchant: 'Netflix',
        amount: 499,
        date: new Date('2026-11-05T05:00:00Z'),
        type: 'EXPENSE',
        category: { id: 'c_ent', name: 'Entertainment' },
      },
      {
        id: 'n3',
        merchant: 'NETFLIX.COM',
        amount: 649,
        date: new Date('2026-12-05T05:00:00Z'),
        type: 'EXPENSE',
        category: { id: 'c_ent', name: 'Entertainment' },
      },
      // Registered monthly subscription with <=10% change (119 -> 129 = +8.4%) -> NOT a price hike
      {
        id: 's1',
        merchant: 'Spotify',
        amount: 119,
        date: new Date('2026-10-10T05:00:00Z'),
        type: 'EXPENSE',
      },
      {
        id: 's2',
        merchant: 'Spotify',
        amount: 119,
        date: new Date('2026-11-10T05:00:00Z'),
        type: 'EXPENSE',
      },
      {
        id: 's3',
        merchant: 'Spotify',
        amount: 129,
        date: new Date('2026-12-10T05:00:00Z'), // future vs Dec 8 -> filtered out unless <= Dec 8
        type: 'EXPENSE',
      },
      {
        id: 's0',
        merchant: 'Spotify',
        amount: 119,
        date: new Date('2026-09-10T05:00:00Z'),
        type: 'EXPENSE',
      },
      // Weekly subscription
      {
        id: 'w1',
        merchant: 'MilkBasket',
        amount: 350,
        date: new Date('2026-11-16T05:00:00Z'),
        type: 'EXPENSE',
      },
      {
        id: 'w2',
        merchant: 'MilkBasket',
        amount: 350,
        date: new Date('2026-11-23T05:00:00Z'),
        type: 'EXPENSE',
      },
      {
        id: 'w3',
        merchant: 'MilkBasket',
        amount: 350,
        date: new Date('2026-11-30T05:00:00Z'),
        type: 'EXPENSE',
      },
      {
        id: 'w4',
        merchant: 'MilkBasket',
        amount: 350,
        date: new Date('2026-12-07T05:00:00Z'),
        type: 'EXPENSE',
      },
      // Erratic spending (should NOT be detected as subscription)
      {
        id: 'g1',
        merchant: 'DMart',
        amount: 450,
        date: new Date('2026-10-01T05:00:00Z'),
        type: 'EXPENSE',
      },
      {
        id: 'g2',
        merchant: 'DMart',
        amount: 3900,
        date: new Date('2026-11-02T05:00:00Z'),
        type: 'EXPENSE',
      },
      {
        id: 'g3',
        merchant: 'DMart',
        amount: 800,
        date: new Date('2026-12-01T05:00:00Z'),
        type: 'EXPENSE',
      },
      // Duplicate charges within 48 hours (12 hours apart)
      {
        id: 'd1',
        merchant: 'Zomato',
        amount: 420,
        date: new Date('2026-12-06T08:00:00Z'),
        type: 'EXPENSE',
        note: 'Order 1',
      },
      {
        id: 'd2',
        merchant: 'Zomato',
        amount: 420,
        date: new Date('2026-12-06T20:00:00Z'),
        type: 'EXPENSE',
        note: 'Order 2',
      },
      // Same merchant & amount > 48 hours apart -> NOT a duplicate
      {
        id: 'd3',
        merchant: 'Zomato',
        amount: 420,
        date: new Date('2026-11-28T08:00:00Z'),
        type: 'EXPENSE',
      },
    ],
  });

  assert.equal(report.summary.detectedCount, 3);
  assert.equal(report.summary.unregisteredCount, 2); // Netflix + MilkBasket
  assert.equal(report.summary.priceHikeCount, 1);
  assert.equal(report.summary.duplicateChargeCount, 1);

  const netflix = report.unregisteredSubscriptions.find((s) => s.merchant === 'Netflix');
  assert.ok(netflix);
  assert.equal(netflix.cadence, 'MONTHLY');
  assert.equal(netflix.latestAmount, 649);
  assert.equal(netflix.nextExpectedDate, '2027-01-05');
  assert.equal(netflix.confidence, 'HIGH');

  const spotify = report.detectedSubscriptions.find((s) => s.merchant === 'Spotify');
  assert.ok(spotify);
  assert.equal(spotify.isRegistered, true);

  const milk = report.unregisteredSubscriptions.find((s) => s.merchant === 'MilkBasket');
  assert.ok(milk);
  assert.equal(milk.cadence, 'WEEKLY');
  assert.equal(milk.nextExpectedDate, '2026-12-14');

  assert.equal(report.priceHikes[0].merchant, 'Netflix');
  assert.equal(report.priceHikes[0].increaseAmount, 150);
  assert.equal(report.priceHikes[0].increasePct, 30.1);
  assert.equal(report.priceHikes[0].annualizedExtraCost, 1800);

  assert.equal(report.duplicateCharges[0].merchant, 'Zomato');
  assert.equal(report.duplicateCharges[0].amount, 420);
  assert.equal(report.duplicateCharges[0].hoursApart, 12);
});

test('bills.js and subscriptions.js are timezone-invariant across UTC, Asia/Kolkata, and America/New_York', () => {
  for (const rel of ['bills.js', 'subscriptions.js']) {
    const src = fs.readFileSync(path.join(BACKEND_ROOT, 'src', 'lib', rel), 'utf8');
    for (const forbidden of [
      '.getDate(',
      '.getMonth(',
      '.getFullYear(',
      '.setHours(',
      '.setDate(',
      '.setMonth(',
    ]) {
      assert.equal(src.includes(forbidden), false, `${rel} must not use ${forbidden}`);
    }
  }

  const script = `
    const { buildUpcomingBillsCalendar } = require(${JSON.stringify(
      path.join(BACKEND_ROOT, 'src', 'lib', 'bills.js')
    )});
    const { analyzeSubscriptionsAndAnomalies } = require(${JSON.stringify(
      path.join(BACKEND_ROOT, 'src', 'lib', 'subscriptions.js')
    )});
    const now = new Date('2026-12-08T18:45:00Z');
    const bills = buildUpcomingBillsCalendar({
      now,
      days: 30,
      cardStatements: [{ id: 's1', dueDate: new Date('2026-12-11T18:30:00Z'), amount: 5000, account: { id: 'a1', name: 'Card' }, transfers: [] }],
      scheduledEmis: [{ id: 'e1', dueDate: new Date('2026-12-11T18:30:00Z'), amount: 15000, kind: 'EMI', status: 'SCHEDULED', loan: { id: 'l1', name: 'HL' } }],
    });
    const subs = analyzeSubscriptionsAndAnomalies({
      now,
      expenses: [
        { id: '1', merchant: 'Netflix', amount: 499, date: new Date('2026-10-04T19:00:00Z'), type: 'EXPENSE' },
        { id: '2', merchant: 'Netflix', amount: 649, date: new Date('2026-11-04T19:00:00Z'), type: 'EXPENSE' },
        { id: '3', merchant: 'Netflix', amount: 649, date: new Date('2026-12-04T19:00:00Z'), type: 'EXPENSE' },
      ],
    });
    process.stdout.write(JSON.stringify({ bills, subs }));
  `;

  const outputs = ['UTC', 'Asia/Kolkata', 'America/New_York'].map((tz) =>
    execFileSync(process.execPath, ['-e', script], {
      env: { ...process.env, TZ: tz },
      encoding: 'utf8',
    })
  );

  assert.equal(outputs[0], outputs[1]);
  assert.equal(outputs[0], outputs[2]);
});

test('GET /api/bills/upcoming and GET /api/insights/subscriptions validate params and scope Prisma queries to req.user.id', async () => {
  const captured = [];
  const mockPrisma = {
    cardStatement: {
      findMany: async (args) => {
        captured.push({ model: 'cardStatement', where: args.where });
        return [];
      },
    },
    loanEmiSchedule: {
      findMany: async (args) => {
        captured.push({ model: 'loanEmiSchedule', where: args.where });
        return [];
      },
    },
    recurringRule: {
      findMany: async (args) => {
        captured.push({ model: 'recurringRule', where: args.where });
        return [];
      },
    },
    expense: {
      findMany: async (args) => {
        captured.push({ model: 'expense', where: args.where });
        return [];
      },
    },
    merchant: {
      findMany: async (args) => {
        captured.push({ model: 'merchant', where: args.where });
        return [];
      },
    },
  };

  const { app, invoke } = makeAppRecorder();
  const deps = {
    prisma: mockPrisma,
    authenticateToken: (_req, _res, next) => next(),
    transporter: null,
    getNow: () => new Date('2026-12-08T04:00:00Z'),
  };
  registerBillRoutes(app, deps);
  registerInsightsRoutes(app, deps);

  assert.equal(
    (await invoke('GET /api/bills/upcoming', { query: { month: '2026-13' } })).statusCode,
    400
  );
  assert.equal(
    (await invoke('GET /api/bills/upcoming', { query: { days: '0' } })).statusCode,
    400
  );
  assert.equal(
    (await invoke('GET /api/bills/upcoming', { query: { days: '30x' } })).statusCode,
    400
  );

  const billsOk = await invoke('GET /api/bills/upcoming', {
    userId: 'user_99',
    query: { days: '45' },
  });
  assert.equal(billsOk.statusCode, 200);
  assert.equal(billsOk.payload.days, 45);

  assert.equal(
    (await invoke('GET /api/insights/subscriptions', { query: { lookbackDays: '10' } })).statusCode,
    400
  );
  assert.equal(
    (await invoke('GET /api/insights/subscriptions', { query: { duplicateLookbackDays: '100' } }))
      .statusCode,
    400
  );

  const subsOk = await invoke('GET /api/insights/subscriptions', {
    userId: 'user_99',
    query: { lookbackDays: '120', duplicateLookbackDays: '14' },
  });
  assert.equal(subsOk.statusCode, 200);
  assert.equal(subsOk.payload.lookbackDays, 120);
  assert.equal(subsOk.payload.duplicateLookbackDays, 14);

  assert.equal(captured.length, 6);
  for (const q of captured) {
    if (q.model === 'loanEmiSchedule') {
      assert.equal(q.where.loan.userId, 'user_99');
    } else {
      assert.equal(q.where.userId, 'user_99');
    }
  }
});
