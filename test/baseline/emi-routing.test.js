'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  isLikelyEmiTransaction,
  matchBestLoan,
  buildEmiSuggestion,
} = require('../../src/lib/emiMatcher');
const { recordLoanPayment } = require('../../src/lib/loanPaymentRecorder');

test('isLikelyEmiTransaction identifies bank EMI & NACH loan debits and avoids false positives', () => {
  assert.equal(isLikelyEmiTransaction({ merchant: 'SBI Home Loan EMI', note: '' }).isLikelyEmi, true);
  assert.equal(
    isLikelyEmiTransaction({
      merchant: 'ICICI Bank',
      note: 'NACH/ECS Auto-debit towards Housing Loan A/C XX912',
    }).isLikelyEmi,
    true
  );
  assert.equal(
    isLikelyEmiTransaction({ merchant: 'Bajaj Finserv', note: 'Auto debit installment' }).isLikelyEmi,
    true
  );

  // Non-EMI expenses (including tricky words like "remix" or "email")
  assert.equal(isLikelyEmiTransaction({ merchant: 'Swiggy', note: 'Dinner order' }).isLikelyEmi, false);
  assert.equal(isLikelyEmiTransaction({ merchant: 'Spotify Premium', note: 'Music plan' }).isLikelyEmi, false);
  assert.equal(isLikelyEmiTransaction({ merchant: 'Amazon Email Receipt', note: 'Remix album' }).isLikelyEmi, false);
});

test('matchBestLoan & buildEmiSuggestion pick exact amount + lender + scheduled EMI', () => {
  const loans = [
    {
      id: 'loan-closed',
      name: 'Old Car Loan',
      lender: 'HDFC Bank',
      emiAmount: 38500,
      isActive: false,
      paymentAccountId: 'acc-1',
    },
    {
      id: 'loan-home',
      name: 'SBI Home Loan',
      lender: 'State Bank of India',
      emiAmount: 38500,
      isActive: true,
      paymentAccountId: 'acc-1',
      emiSchedules: [
        {
          id: 'sched-dec',
          dueDate: new Date('2026-12-05T00:00:00Z'),
          amount: 38500,
          status: 'SCHEDULED',
          confirmedPaymentId: null,
        },
      ],
    },
    {
      id: 'loan-personal',
      name: 'ICICI Personal Loan',
      lender: 'ICICI Bank',
      emiAmount: 14200,
      isActive: true,
      paymentAccountId: 'acc-2',
      emiSchedules: [],
    },
  ];

  const suggestion = buildEmiSuggestion({
    amount: 38500,
    date: '2026-12-06T00:00:00Z',
    merchant: 'SBI Loan EMI',
    note: 'NACH debit',
    accountId: 'acc-1',
    loans,
  });

  assert.ok(suggestion);
  assert.equal(suggestion.isLikelyEmi, true);
  assert.equal(suggestion.suggestedLoanId, 'loan-home');
  assert.equal(suggestion.suggestedScheduleId, 'sched-dec');
  assert.equal(suggestion.confidence, 'HIGH');

  // Single active loan fallback when explicit EMI has unusual amount
  const singleFallback = matchBestLoan({
    amount: 39100,
    date: '2026-12-06T00:00:00Z',
    merchant: 'Loan EMI Debit',
    note: 'Bank SI',
    loans: [loans[1]],
    isLikelyEmi: true,
  });
  assert.ok(singleFallback);
  assert.equal(singleFallback.loanId, 'loan-home');

  // Regular Swiggy spend produces no EMI suggestion
  assert.equal(
    buildEmiSuggestion({ amount: 450, merchant: 'Swiggy', note: 'Lunch', loans }),
    null
  );
});

test('recordLoanPayment allocates principal/interest, confirms matching schedule, and blocks duplicate externalRef', async () => {
  const loanRow = {
    id: 'loan-1',
    originalPrincipal: 1000000,
    currentPrincipal: 1000000,
    interestRate: 8.5,
    startDate: new Date('2026-01-01T00:00:00Z'),
  };

  const storedPayments = [];
  const schedules = [
    {
      id: 'sched-1',
      loanId: 'loan-1',
      sequence: 1,
      dueDate: new Date('2026-12-05T00:00:00Z'),
      amount: 10000,
      status: 'SCHEDULED',
      confirmedPaymentId: null,
    },
  ];

  const mockDb = {
    loanPayment: {
      findFirst: async ({ where }) =>
        storedPayments.find(
          (p) => p.loanId === where.loanId && p.externalRef === where.externalRef
        ) || null,
      findMany: async ({ where }) =>
        storedPayments.filter((p) => p.loanId === where.loanId),
      create: async ({ data }) => {
        const created = { id: `pay-${storedPayments.length + 1}`, createdAt: new Date(), ...data };
        storedPayments.push(created);
        return created;
      },
      update: async ({ where, data }) => {
        const idx = storedPayments.findIndex((p) => p.id === where.id);
        Object.assign(storedPayments[idx], data);
        return storedPayments[idx];
      },
    },
    loanEmiSchedule: {
      findFirst: async ({ where }) =>
        schedules.find((s) => s.id === where.id && s.loanId === where.loanId) || null,
      findMany: async ({ where }) =>
        schedules.filter((s) => s.loanId === where.loanId && s.status === where.status),
      update: async ({ where, data }) => {
        const row = schedules.find((s) => s.id === where.id);
        Object.assign(row, data);
        return row;
      },
    },
    loan: {
      update: async ({ data }) => Object.assign(loanRow, data),
    },
  };

  const first = await recordLoanPayment({
    db: mockDb,
    loan: loanRow,
    amount: 10000,
    date: new Date('2026-12-06T00:00:00Z'),
    kind: 'EMI',
    note: 'Bank EMI auto-debit',
    source: 'BANK_SMS',
    externalRef: 'UPI_RRN|415623987412',
  });

  assert.equal(first.status, 201);
  assert.equal(first.linkedScheduleId, 'sched-1');
  assert.equal(schedules[0].status, 'CONFIRMED');
  assert.equal(schedules[0].confirmedPaymentId, first.payment.id);
  assert.ok(loanRow.currentPrincipal < 1000000);

  const dup = await recordLoanPayment({
    db: mockDb,
    loan: loanRow,
    amount: 10000,
    date: new Date('2026-12-06T00:00:00Z'),
    kind: 'EMI',
    externalRef: 'UPI_RRN|415623987412',
  });
  assert.equal(dup.status, 409);
});

test('routes wire move-to-loan and pending confirm LOAN target cleanly', () => {
  const expensesSrc = fs.readFileSync(
    path.join(__dirname, '../../src/routes/expenses.js'),
    'utf8'
  );
  const gmailSrc = fs.readFileSync(
    path.join(__dirname, '../../src/routes/gmail.js'),
    'utf8'
  );

  assert.match(expensesSrc, /\/api\/expenses\/:id\/move-to-loan/);
  assert.match(expensesSrc, /recordLoanPayment\(/);
  assert.match(gmailSrc, /normalizedTarget === 'LOAN'/);
  assert.match(gmailSrc, /emiSuggestion:\s*buildEmiSuggestion\(/);
});
