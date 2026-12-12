'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseLoanStatementText, classifyStatementRow } = require('../../src/lib/loanStatementParser');
const { previewImport, LEDGER_KIND } = require('../../src/lib/loanLedger');
const { registerLoanRoutes } = require('../../src/routes/loans');

const SAMPLE_SBI_STATEMENT_TEXT = `
Account Summary
STATEMENT OF ACCOUNT
Date of Statement : 11-12-2026
Outstanding Amount
Sanctioned Amount
Rate of Interest
Loan Term
Remaining Tenure
EMI
:
:
:
:
:
:
Account open Date :
70,00,000.00
44,76,448.00
7.75%
318 Months
308 Months
27,801.00
31-01-2026
State Bank of India
PANCHKULA
: CIF NO
: Account No
: Product
86262100531
44876945880
Home Loan
Statement : 01-09-2026 to 11-12-2026
As on 11-12-2026
Post Date
Value Date
Details
Ref No/Cheque
Debit Credit Balance
10/12/2026 10/12/2026
O.S. DEPOSIT TRANSFER
TRANSFER FROM TFR TO
32183252962
- - 20,000.00
44,76,448.00
DR
30/11/2026 30/11/2026 PART PERIOD INTEREST - 28,498.00 -
44,96,448.00
DR
10/11/2026 10/11/2026
O.S. DEPOSIT TRANSFER
TRANSFER FROM TFR TO
32183252962
- - 20,000.00
44,67,950.00
DR
31/10/2026 31/10/2026 PART PERIOD INTEREST - 28,959.00 -
44,87,950.00
DR
15/10/2026 15/10/2026 RATE CHANGED FM 7.500% TO
7.750%
- -
10/10/2026 10/10/2026
O.S. DEPOSIT TRANSFER
TRANSFER FROM TFR TO
32183252962
- - 20,000.00
44,58,991.00
DR
30/09/2026 30/09/2026 PART PERIOD INTEREST - 27,478.00 -
44,78,991.00
DR
10/09/2026 10/09/2026
O.S. DEPOSIT TRANSFER
TRANSFER FROM TFR FROM
32183252962
- - 20,000.00
44,51,513.00
DR
1 Page no-
`;

test('parseLoanStatementText extracts SBI metadata, chronological rows, and rate changes cleanly', () => {
  const parsed = parseLoanStatementText(SAMPLE_SBI_STATEMENT_TEXT);
  assert.equal(parsed.detectedFormat, 'SBI_LOAN_STATEMENT');
  assert.equal(parsed.warnings.length, 0);
  assert.equal(parsed.metadata.statementDate, '2026-12-11');
  assert.equal(parsed.metadata.statementPeriod, '01-09-2026 to 11-12-2026');
  assert.equal(parsed.metadata.accountNumber, '44876945880');
  assert.equal(parsed.metadata.statedBankBalance, 4476448);
  assert.equal(parsed.metadata.interestRate, 7.75);
  assert.equal(parsed.metadata.remainingTenureMonths, 308);

  assert.equal(parsed.rows.length, 7);
  assert.deepEqual(
    parsed.rows.map((r) => [r.date, r.kind, r.amount]),
    [
      ['2026-09-10', LEDGER_KIND.REPAYMENT, 20000],
      ['2026-09-30', LEDGER_KIND.INTEREST, 27478],
      ['2026-10-10', LEDGER_KIND.REPAYMENT, 20000],
      ['2026-10-31', LEDGER_KIND.INTEREST, 28959],
      ['2026-11-10', LEDGER_KIND.REPAYMENT, 20000],
      ['2026-11-30', LEDGER_KIND.INTEREST, 28498],
      ['2026-12-10', LEDGER_KIND.REPAYMENT, 20000],
    ]
  );

  assert.equal(parsed.rateChanges.length, 1);
  assert.equal(parsed.rateChanges[0].effectiveDate, '2026-10-15');
  assert.equal(parsed.rateChanges[0].annualRatePercent, 7.75);
});

test('classifyStatementRow handles disbursements, charges, charge settlements, interest, and repayments', () => {
  assert.equal(classifyStatementRow('PRINCIPAL NEFT TO CITI DEVELOPERS', 'DEBIT'), LEDGER_KIND.DISBURSEMENT);
  assert.equal(classifyStatementRow('PART PERIOD INTEREST', 'DEBIT'), LEDGER_KIND.INTEREST);
  assert.equal(classifyStatementRow('CERSAI CHARGES RECOVERY', 'DEBIT'), LEDGER_KIND.CHARGE);
  assert.equal(classifyStatementRow('SINGLE SIDED REPAYMENT OF CERSAI CHARGES', 'CREDIT'), LEDGER_KIND.CHARGE_SETTLEMENT);
  assert.equal(classifyStatementRow('O.S. DEPOSIT TRANSFER', 'CREDIT'), LEDGER_KIND.REPAYMENT);
});

test('previewImport deduplicates UTC-stored and IST-stored timestamps on the same IST calendar date', () => {
  const parsed = parseLoanStatementText(SAMPLE_SBI_STATEMENT_TEXT);
  const preview = previewImport({
    input: parsed.rows,
    loan: { originalPrincipal: 4491590, statedBankBalance: 4476448 },
    disbursements: [{ date: new Date('2026-01-31T00:00:00.000Z'), amount: 4491590 }],
    interestPostings: [
      { date: new Date('2026-08-31T00:00:00.000Z'), kind: 'INTEREST', amount: 151923 },
      // Stored at IST midnight (previous UTC date 18:30Z)
      { date: new Date('2026-09-29T18:30:00.000Z'), kind: 'INTEREST', amount: 27478 },
    ],
    payments: [
      { date: new Date('2026-08-10T00:00:00.000Z'), totalAmount: 172000, status: 'CONFIRMED' },
      // Stored at UTC midnight
      { date: new Date('2026-09-10T00:00:00.000Z'), totalAmount: 20000, status: 'CONFIRMED' },
      { date: new Date('2026-10-10T00:00:00.000Z'), totalAmount: 20000, status: 'CONFIRMED' },
    ],
  });

  assert.equal(preview.summary.duplicates, 3);
  assert.equal(preview.summary.new, 4);
  assert.equal(preview.reconciliation.bankBalance, 4476448);
  assert.equal(preview.reconciliation.variance, 0);
  assert.equal(preview.reconciliation.reconciled, true);
});

test('statement import routes preview, commit unrecorded rows, confirm matching EMI schedules, and record rate changes', async () => {
  let seq = 1;
  const loanRow = {
    id: 'loan_1',
    userId: 'u1',
    name: 'SBI Main Home Loan',
    originalPrincipal: 4491590,
    currentPrincipal: 4491590,
    disbursedPrincipal: 4491590,
    sanctionedLimit: 7000000,
    interestRate: 7.5,
    statementAsOf: new Date('2026-09-30T00:00:00.000Z'),
  };
  const disbursements = [{ id: 'd1', loanId: 'loan_1', date: new Date('2026-01-31T00:00:00.000Z'), amount: 4491590 }];
  const interestPostings = [
    { id: 'i1', loanId: 'loan_1', date: new Date('2026-08-31T00:00:00.000Z'), kind: 'INTEREST', amount: 151923 },
    { id: 'i2', loanId: 'loan_1', date: new Date('2026-09-30T00:00:00.000Z'), kind: 'INTEREST', amount: 27478 },
  ];
  const payments = [
    { id: 'p1', loanId: 'loan_1', date: new Date('2026-08-10T00:00:00.000Z'), totalAmount: 172000, principalAmount: 0, interestAmount: 0, extraPrincipal: 0, status: 'CONFIRMED' },
    { id: 'p2', loanId: 'loan_1', date: new Date('2026-09-10T00:00:00.000Z'), totalAmount: 20000, principalAmount: 0, interestAmount: 0, extraPrincipal: 0, status: 'CONFIRMED' },
    { id: 'p3', loanId: 'loan_1', date: new Date('2026-10-10T00:00:00.000Z'), totalAmount: 20000, principalAmount: 0, interestAmount: 20000, extraPrincipal: 0, status: 'CONFIRMED' },
  ];
  const emiSchedules = [
    { id: 's1', loanId: 'loan_1', sequence: 1, dueDate: new Date('2026-10-10T00:00:00.000Z'), amount: 20000, kind: 'EMI', status: 'CONFIRMED', confirmedPaymentId: 'p3' },
    { id: 's2', loanId: 'loan_1', sequence: 2, dueDate: new Date('2026-11-10T00:00:00.000Z'), amount: 20000, kind: 'EMI', status: 'SCHEDULED', confirmedPaymentId: null },
    { id: 's3', loanId: 'loan_1', sequence: 3, dueDate: new Date('2026-12-10T00:00:00.000Z'), amount: 20000, kind: 'EMI', status: 'SCHEDULED', confirmedPaymentId: null },
    { id: 's4', loanId: 'loan_1', sequence: 4, dueDate: new Date('2027-01-10T00:00:00.000Z'), amount: 20000, kind: 'EMI', status: 'SCHEDULED', confirmedPaymentId: null },
  ];
  const rateChanges = [
    { id: 'r1', loanId: 'loan_1', effectiveDate: new Date('2026-01-31T00:00:00.000Z'), annualRatePercent: 7.5, note: 'Original' },
  ];

  const mockPrisma = {
    $transaction: async (fn) => fn(mockPrisma),
    loan: {
      findFirst: async ({ where }) => (where.id === loanRow.id && where.userId === loanRow.userId ? { ...loanRow } : null),
      update: async ({ data }) => Object.assign(loanRow, data),
    },
    loanDisbursement: {
      findMany: async () => [...disbursements],
      aggregate: async () => ({ _count: disbursements.length, _sum: { amount: disbursements.reduce((s, d) => s + d.amount, 0) } }),
      create: async ({ data }) => { const r = { id: `d_${seq++}`, ...data }; disbursements.push(r); return r; },
    },
    loanInterestPosting: {
      findMany: async () => [...interestPostings],
      create: async ({ data }) => { const r = { id: `i_${seq++}`, ...data }; interestPostings.push(r); return r; },
    },
    loanPayment: {
      findMany: async () => [...payments],
      create: async ({ data }) => { const r = { id: `p_${seq++}`, ...data }; payments.push(r); return r; },
      update: async ({ where, data }) => {
        const idx = payments.findIndex((p) => p.id === where.id);
        if (idx >= 0) payments[idx] = { ...payments[idx], ...data };
        return payments[idx];
      },
    },
    loanEmiSchedule: {
      findMany: async () => [...emiSchedules],
      update: async ({ where, data }) => {
        const idx = emiSchedules.findIndex((s) => s.id === where.id);
        if (idx >= 0) emiSchedules[idx] = { ...emiSchedules[idx], ...data };
        return emiSchedules[idx];
      },
    },
    loanRateChange: {
      findMany: async () => [...rateChanges],
      create: async ({ data }) => { const r = { id: `r_${seq++}`, ...data }; rateChanges.push(r); return r; },
    },
  };

  const routes = {};
  const app = {
    get: (p, _auth, fn) => { routes[`GET ${p}`] = fn; },
    post: (p, _auth, fn) => { routes[`POST ${p}`] = fn; },
    put: (p, _auth, fn) => { routes[`PUT ${p}`] = fn; },
    patch: (p, _auth, fn) => { routes[`PATCH ${p}`] = fn; },
    delete: (p, _auth, fn) => { routes[`DELETE ${p}`] = fn; },
  };
  registerLoanRoutes(app, {
    prisma: mockPrisma,
    authenticateToken: (_req, _res, next) => next(),
    helpers: { getOwnedAccount: async () => null },
  });

  const invoke = async (key, body) => {
    let statusCode = 200;
    let payload = null;
    const res = {
      status(c) { statusCode = c; return this; },
      json(d) { payload = d; return this; },
    };
    await routes[key]({ user: { id: 'u1' }, params: { id: 'loan_1' }, body }, res);
    return { statusCode, payload };
  };

  // 1. Preview
  const prev = await invoke('POST /api/loans/:id/import/preview', { statementText: SAMPLE_SBI_STATEMENT_TEXT });
  assert.equal(prev.statusCode, 200);
  assert.equal(prev.payload.summary.new, 4);
  assert.equal(prev.payload.summary.duplicates, 3);
  assert.equal(prev.payload.schedulesToConfirm.length, 2);
  assert.equal(prev.payload.rateChanges.length, 1);
  assert.equal(prev.payload.rateChanges[0].status, 'NEW');
  assert.equal(prev.payload.reconciliation.bankBalance, 4476448);
  assert.equal(prev.payload.reconciliation.variance, 0);

  // 2. Commit
  const commit = await invoke('POST /api/loans/:id/import/commit', {
    statementText: SAMPLE_SBI_STATEMENT_TEXT,
    confirm: true,
  });
  assert.equal(commit.statusCode, 201);
  assert.deepEqual(commit.payload.imported, {
    disbursements: 0,
    interestPostings: 2,
    payments: 2,
    schedulesConfirmed: 2,
    rateChanges: 1,
  });
  assert.equal(emiSchedules.find((s) => s.sequence === 2).status, 'CONFIRMED');
  assert.equal(emiSchedules.find((s) => s.sequence === 3).status, 'CONFIRMED');
  assert.equal(emiSchedules.find((s) => s.sequence === 4).status, 'SCHEDULED');
  assert.equal(loanRow.interestRate, 7.75);
  assert.equal(loanRow.statementAsOf.toISOString().slice(0, 10), '2026-12-11');

  // 3. Re-uploading the exact same statement is a clean no-op
  const repeat = await invoke('POST /api/loans/:id/import/commit', {
    statementText: SAMPLE_SBI_STATEMENT_TEXT,
    confirm: true,
  });
  assert.equal(repeat.statusCode, 200);
  assert.equal(repeat.payload.imported.payments, 0);
  assert.equal(repeat.payload.imported.interestPostings, 0);
  assert.equal(repeat.payload.skipped, 7);
});
