'use strict';

/**
 * Phase 3 Steps 7, 8 & 9 — Offline unit tests for CAMS/KFintech CAS PDF Parser,
 * Net Worth Engine, AI Finance Copilot ("Ask Your Money"), and Quick NL Entry.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const { extractTextFromPdfBuffer, parseCasText } = require('../../src/lib/casParser');
const { computeNetWorthSnapshot } = require('../../src/lib/netWorth');
const {
  redactPii,
  parseIndianAmountToken,
  classifyIntent,
  runComparePeriodsTool,
  runExplainSpikeTool,
  runLoanPrepaymentTool,
} = require('../../src/lib/copilot');
const { parseQuickEntryText } = require('../../src/lib/quickEntry');

// ─────────────────────────────────────────────────────────────────────────────
// Step 8: CAS PDF Parser & Net Worth Engine
// ─────────────────────────────────────────────────────────────────────────────

test('parseCasText extracts multi-folio Indian mutual fund holdings accurately', () => {
  const sampleCas = `
Consolidated Account Statement
Folio No: 10293847 / 89
HDFC Flexi Cap Fund - Direct Plan - Growth (ISIN: INF179K01UT0)
Closing Unit Balance: 412.560  NAV on 08-Dec-2026: INR 218.4500
Total Cost Value: 65,000.00  Market Value on 08-Dec-2026: INR 90,123.73

Folio No: 99887766
Parag Parikh Flexi Cap Fund - Direct Plan - Growth (ISIN: INF879O01027)
Closing Unit Balance: 1,250.000
NAV on 08-Dec-2026: INR 88.20
Cost Value: 85,000.00
`;

  const res = parseCasText(sampleCas);
  assert.equal(res.holdings.length, 2);

  assert.equal(res.holdings[0].folioNumber, '10293847');
  assert.equal(res.holdings[0].isin, 'INF179K01UT0');
  assert.equal(res.holdings[0].units, 412.56);
  assert.equal(res.holdings[0].nav, 218.45);
  assert.equal(res.holdings[0].investedAmount, 65000);
  assert.equal(res.holdings[0].currentValue, 90123.73);
  assert.equal(res.holdings[0].institution, 'HDFC Mutual Fund');

  // Second holding computes currentValue = units * nav when Market Value line is absent
  assert.equal(res.holdings[1].isin, 'INF879O01027');
  assert.equal(res.holdings[1].units, 1250);
  assert.equal(res.holdings[1].currentValue, 110250);
  assert.equal(res.holdings[1].institution, 'PPFAS Mutual Fund');
  assert.equal(res.summary.totalInvested, 150000);
  assert.equal(res.summary.totalCurrentValue, 200373.73);
});

test('extractTextFromPdfBuffer inflates FlateDecode streams and extracts Tj/TJ text', () => {
  const pdfOps =
    'BT\n' +
    '(Folio No: 44556677) Tj\n' +
    '[(SBI Small Cap Fund - Direct Plan - Growth ) (\\(ISIN: INF200K01T51\\))] TJ\n' +
    '(Closing Unit Balance: 100.000 NAV on 08-Dec-2026: INR 185.00 Cost Value: 15000.00 Valuation on 08-Dec-2026: INR 18500.00) Tj\n' +
    'ET\n';
  const compressed = zlib.deflateSync(Buffer.from(pdfOps, 'utf8'));
  const fakePdf = Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n', 'latin1'),
    compressed,
    Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1'),
  ]);

  const extracted = extractTextFromPdfBuffer(fakePdf);
  assert.equal(extracted.ok, true);
  const parsed = parseCasText(extracted.text);
  assert.equal(parsed.holdings.length, 1);
  assert.equal(parsed.holdings[0].isin, 'INF200K01T51');
  assert.equal(parsed.holdings[0].currentValue, 18500);
});

test('computeNetWorthSnapshot calculates Total Assets + Bank - (Loans + Unpaid Cards)', () => {
  const now = new Date('2026-12-08T12:00:00.000Z');
  const snapshot = computeNetWorthSnapshot({
    now,
    months: 3,
    assets: [
      {
        id: 'a1',
        name: 'HDFC Flexi Cap',
        assetType: 'MUTUAL_FUND',
        investedAmount: '200000',
        currentValue: '260000',
        createdAt: new Date('2026-09-01T00:00:00Z'),
        valuations: [
          { value: '240000', asOfDate: new Date('2026-10-15T00:00:00Z') },
          { value: '250000', asOfDate: new Date('2026-11-15T00:00:00Z') },
        ],
      },
      {
        id: 'a2',
        name: 'EPF Corpus',
        assetType: 'EPF',
        investedAmount: '400000',
        currentValue: '500000',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        valuations: [],
      },
      {
        id: 'a3',
        name: 'HDFC Savings',
        assetType: 'BANK_BALANCE',
        investedAmount: '140000',
        currentValue: '140000',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        valuations: [],
      },
    ],
    loans: [{ id: 'l1', name: 'SBI Home Loan', currentPrincipal: '350000', isActive: true }],
    unpaidStatements: [{ id: 's1', totalDue: '25000', paidAmount: '5000', status: 'OPEN' }],
  });

  assert.equal(snapshot.totalAssets, 900000);
  assert.equal(snapshot.totalInvested, 740000);
  assert.equal(snapshot.unrealizedGain, 160000);
  assert.equal(snapshot.loanLiabilities, 350000);
  assert.equal(snapshot.cardLiabilities, 20000);
  assert.equal(snapshot.totalLiabilities, 370000);
  assert.equal(snapshot.netWorth, 530000);
  assert.equal(snapshot.history.length, 3);
  assert.equal(snapshot.history[0].month, '2026-10');
  assert.equal(snapshot.history[2].month, '2026-12');
  assert.equal(snapshot.history[2].netWorth, 530000);
});

// ─────────────────────────────────────────────────────────────────────────────
// Step 7: AI Finance Copilot
// ─────────────────────────────────────────────────────────────────────────────

test('parseIndianAmountToken and redactPii handle Indian amounts and strip sensitive PII', () => {
  assert.equal(parseIndianAmountToken('prepay ₹2,00,000 next month'), 200000);
  assert.equal(parseIndianAmountToken('if I prepay 2.5 lakh'), 250000);
  assert.equal(parseIndianAmountToken('extra 25k per month'), 25000);

  const sanitized = redactPii({
    answer: 'ok',
    nested: { email: 'user@test.com', last4: '4321', folioNumber: '1234/56', amount: 500 },
  });
  assert.equal(sanitized.nested.email, '[REDACTED]');
  assert.equal(sanitized.nested.last4, '[REDACTED]');
  assert.equal(sanitized.nested.folioNumber, '[REDACTED]');
  assert.equal(sanitized.nested.amount, 500);
});

test('Copilot answers Q3 vs Q4 food delivery, October spike, and Home Loan prepayment with exact ledger math', () => {
  const now = new Date('2026-12-08T12:00:00.000Z');
  const expenses = [
    { id: '1', type: 'EXPENSE', amount: '1200', merchant: 'Swiggy', date: '2026-07-15T10:00:00Z', category: { name: 'Food & Dining' }, splits: [] },
    { id: '2', type: 'EXPENSE', amount: '1800', merchant: 'Zomato', date: '2026-08-20T10:00:00Z', category: { name: 'Food & Dining' }, splits: [] },
    { id: '3', type: 'EXPENSE', amount: '900', merchant: 'Swiggy', date: '2026-10-05T10:00:00Z', category: { name: 'Food & Dining' }, splits: [] },
    { id: '4', type: 'EXPENSE', amount: '600', merchant: 'Zomato', date: '2026-11-10T10:00:00Z', category: { name: 'Food & Dining' }, splits: [] },
    { id: '5', type: 'EXPENSE', amount: '25000', merchant: 'Apple Store', date: '2026-10-12T10:00:00Z', category: { name: 'Shopping' }, splits: [] },
  ];

  // 1. Q3 vs Q4 food delivery
  const qIntent = classifyIntent('How much did I spend on food delivery in Q3 vs Q4?', now);
  assert.equal(qIntent.tool, 'compare_periods');
  const qRes = runComparePeriodsTool({ expenses, params: qIntent.params });
  assert.match(qRes.answer, /3,000/);
  assert.match(qRes.answer, /1,500/);
  assert.match(qRes.answer, /50%|-50%/);

  // 2. October spike
  const spikeIntent = classifyIntent('Why was October spending higher than average?', now);
  assert.equal(spikeIntent.tool, 'explain_spike');
  const spikeRes = runExplainSpikeTool({ expenses, params: spikeIntent.params });
  assert.match(spikeRes.answer, /25,900/);
  assert.match(spikeRes.answer, /Shopping/);

  // 3. Loan prepayment simulator
  const loanIntent = classifyIntent('How much interest and tenure do I save if I prepay ₹2,00,000 next month?', now);
  assert.equal(loanIntent.tool, 'simulate_loan_prepayment');
  assert.equal(loanIntent.params.extraAmount, 200000);
  const loanRes = runLoanPrepaymentTool({
    loans: [
      {
        id: 'loan-1',
        name: 'SBI MaxGain Home Loan',
        loanType: 'HOME_LOAN',
        originalPrincipal: '3000000',
        currentPrincipal: '2400000',
        interestRate: '8.5',
        emiAmount: '26000',
        startDate: '2024-01-05T00:00:00Z',
        isActive: true,
      },
    ],
    params: loanIntent.params,
  });
  assert.equal(loanRes.toolUsed, 'simulate_loan_prepayment');
  assert.ok(loanRes.metrics[0].value.startsWith('₹'));
  assert.match(loanRes.answer, /SBI MaxGain Home Loan/);
  assert.match(loanRes.answer, /months/);
});

// ─────────────────────────────────────────────────────────────────────────────
// Step 9: Quick Natural-Language Entry Parser
// ─────────────────────────────────────────────────────────────────────────────

test('parseQuickEntryText parses Indian NL expense and savings strings accurately', () => {
  const now = new Date('2026-12-08T10:00:00.000Z');
  const accounts = [
    { id: 'acc-hdfc', name: 'HDFC Regalia', type: 'CREDIT_CARD', institution: 'HDFC', last4: '4321' },
    { id: 'acc-sbi', name: 'SBI Savings', type: 'BANK', institution: 'SBI', last4: '9012' },
  ];
  const categories = [
    { id: 'cat-food', name: 'Food & Dining', type: 'EXPENSE' },
    { id: 'cat-groc', name: 'Groceries', type: 'EXPENSE' },
    { id: 'cat-mf', name: 'Mutual Funds', type: 'SAVINGS' },
  ];

  const ex1 = parseQuickEntryText('450 lunch swiggy hdfc', { accounts, categories, now });
  assert.equal(ex1.ok, true);
  assert.equal(ex1.parsed.amount, 450);
  assert.equal(ex1.parsed.type, 'EXPENSE');
  assert.equal(ex1.parsed.merchant, 'Swiggy');
  assert.equal(ex1.parsed.note, 'lunch');
  assert.equal(ex1.parsed.accountId, 'acc-hdfc');
  assert.equal(ex1.parsed.categoryId, 'cat-food');
  assert.equal(ex1.parsed.date, '2026-12-08');

  const ex2 = parseQuickEntryText('save 15000 nifty sip sbi yesterday', { accounts, categories, now });
  assert.equal(ex2.ok, true);
  assert.equal(ex2.parsed.type, 'SAVINGS');
  assert.equal(ex2.parsed.amount, 15000);
  assert.equal(ex2.parsed.accountId, 'acc-sbi');
  assert.equal(ex2.parsed.categoryId, 'cat-mf');
  assert.equal(ex2.parsed.date, '2026-12-07');

  const ex3 = parseQuickEntryText('₹1,250.50 milk @blinkit upi', { accounts, categories, now });
  assert.equal(ex3.ok, true);
  assert.equal(ex3.parsed.amount, 1250.5);
  assert.equal(ex3.parsed.merchant, 'Blinkit');
  assert.equal(ex3.parsed.paymentChannel, 'UPI');
  assert.equal(ex3.parsed.categoryId, 'cat-groc');
});

test('extractTextFromPdfBuffer blocks zip-bomb streams exceeding safe decompression limit', () => {
  const payload = Buffer.alloc(5 * 1024 * 1024, 'A');
  const compressed = zlib.deflateSync(payload);
  const bombPdf = Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n', 'latin1'),
    compressed,
    Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1'),
  ]);

  const res = extractTextFromPdfBuffer(bombPdf);
  assert.equal(res.ok, false);
  assert.match(res.error, /safe decompression limit/i);
});

test('Phase 1-3 hardening: rate limiters and full Phase 1-3 JSON backup fields are wired', () => {
  const root = path.join(__dirname, '..', '..');
  const copilotSrc = fs.readFileSync(path.join(root, 'src/routes/copilot.js'), 'utf8');
  const netWorthSrc = fs.readFileSync(path.join(root, 'src/routes/netWorth.js'), 'utf8');
  const expensesSrc = fs.readFileSync(path.join(root, 'src/routes/expenses.js'), 'utf8');

  assert.match(copilotSrc, /createRateLimiter/);
  assert.match(copilotSrc, /copilotRateLimiter/);
  assert.match(netWorthSrc, /createRateLimiter/);
  assert.match(netWorthSrc, /casImportRateLimiter/);
  assert.match(expensesSrc, /categorizationRules/);
  assert.match(expensesSrc, /watchlists/);
  assert.match(expensesSrc, /goals/);
  assert.match(expensesSrc, /assets/);
});

test('extractTextFromPdfBuffer reports password-protected error when PDF has /Encrypt dictionary', () => {
  const encryptedPdf = Buffer.from(
    '%PDF-1.7\n1 0 obj\n<< /Encrypt 2 0 R >>\nendobj\n%%EOF',
    'latin1'
  );
  const res = extractTextFromPdfBuffer(encryptedPdf);
  assert.equal(res.ok, false);
  assert.match(res.error, /password-protected/i);
});

test('parseCasText supports Closing Balance and 2-digit year valuation dates', () => {
  const text = `
Folio No: 55667788
Quant Small Cap Fund - Direct Plan - Growth (ISIN: INF966L01689)
Closing Balance: 200.500  NAV on 08-Dec-26: INR 250.00  Cost Value: 40,000.00  Market Value on 08-Dec-26: INR 50,125.00
`;
  const res = parseCasText(text);
  assert.equal(res.holdings.length, 1);
  assert.equal(res.holdings[0].units, 200.5);
  assert.equal(res.holdings[0].currentValue, 50125);
  assert.ok(res.holdings[0].asOfDate instanceof Date);
  assert.equal(res.holdings[0].asOfDate.getUTCFullYear(), 2026);
});

test('parseCasText parses tabular CAMS/KFintech Consolidated Account Summary PDFs (with Cost Value, wrapped lines, and scheme numbers)', () => {
  const camsSummary = `
Consolidated Account Summary
As on 12-Dec-2026
Folio No. ISIN Scheme Name Cost Value (INR) Unit Balance NAV Date NAV (INR) Market Value (INR) Registrar
10293847/89 INF179K01UT0 HDFC Nifty 50 Index Fund - Direct Plan - Growth 65,000.00 412.560 12-Dec-2026 218.4500 90,123.73 CAMS
99887766 / 0 INF879O01027 Parag Parikh Flexi Cap Fund - Direct Plan - 85,000.00 1,250.000 12-Dec-2026 88.2000 1,10,250.00 CAMS
Growth
55667788 INF200K01T51 SBI Small Cap Fund - Direct
Plan - Growth 40,000.00 200.000 12-Dec-2026 185.0000 37,000.00 KFINTECH
99999999 INF090I01239 Franklin Zero Balance Fund 0.00 0.000 12-Dec-2026 10.00 0.00 CAMS
Total 1,90,000.00 2,37,373.73
Page 1 of 2
`;

  const res = parseCasText(camsSummary);
  assert.equal(res.holdings.length, 3);

  assert.equal(res.holdings[0].isin, 'INF179K01UT0');
  assert.equal(res.holdings[0].folioNumber, '10293847/89');
  assert.equal(res.holdings[0].name, 'HDFC Nifty 50 Index Fund - Direct Plan - Growth');
  assert.equal(res.holdings[0].investedAmount, 65000);
  assert.equal(res.holdings[0].units, 412.56);
  assert.equal(res.holdings[0].nav, 218.45);
  assert.equal(res.holdings[0].currentValue, 90123.73);

  assert.equal(res.holdings[1].isin, 'INF879O01027');
  assert.equal(res.holdings[1].folioNumber, '99887766/0');
  assert.equal(res.holdings[1].name, 'Parag Parikh Flexi Cap Fund - Direct Plan - Growth');
  assert.equal(res.holdings[1].investedAmount, 85000);
  assert.equal(res.holdings[1].units, 1250);
  assert.equal(res.holdings[1].currentValue, 110250);

  assert.equal(res.holdings[2].isin, 'INF200K01T51');
  assert.equal(res.holdings[2].name, 'SBI Small Cap Fund - Direct Plan - Growth');
  assert.equal(res.holdings[2].investedAmount, 40000);
  assert.equal(res.holdings[2].currentValue, 37000);

  assert.equal(res.summary.totalInvested, 190000);
  assert.equal(res.summary.totalCurrentValue, 237373.73);
});

test('parseCasText parses classic CAMS Summary without Cost Value column and AMC Portfolio Summary fallback', () => {
  const noCostSummary = `
Consolidated Account Summary
Folio No. ISIN Scheme Name Unit Balance NAV Date NAV (INR) Market Value (INR) Registrar
12345678 INF846K01EW2 Axis Midcap 150 Fund - Direct Growth 500.000 12-Dec-2026 95.50 47,750.00 KFINTECH
`;
  const r1 = parseCasText(noCostSummary);
  assert.equal(r1.holdings.length, 1);
  assert.equal(r1.holdings[0].isin, 'INF846K01EW2');
  assert.equal(r1.holdings[0].units, 500);
  assert.equal(r1.holdings[0].nav, 95.5);
  assert.equal(r1.holdings[0].currentValue, 47750);
  assert.equal(r1.holdings[0].investedAmount, 47750);

  const amcOnly = `
PORTFOLIO SUMMARY
Mutual Fund Cost Value (INR) Market Value (INR)
HDFC Mutual Fund 65,000.00 90,123.73
PPFAS Mutual Fund 85,000.00 1,10,250.00
Total 1,50,000.00 2,00,373.73
`;
  const r2 = parseCasText(amcOnly);
  assert.equal(r2.holdings.length, 2);
  assert.equal(r2.holdings[0].name, 'HDFC Mutual Fund');
  assert.equal(r2.holdings[0].investedAmount, 65000);
  assert.equal(r2.holdings[0].currentValue, 90123.73);
  assert.equal(r2.holdings[1].currentValue, 110250);
});
