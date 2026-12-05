'use strict';

/**
 * Payment sources, card statements and transfers — DATABASE-BACKED TESTS.
 *
 * The critical rule under test: a credit-card bill payment is a settlement
 * between the user's own accounts, never an expense. Purchases count once, when
 * they happen.
 *
 * Run with: npm run test:db
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { runPreflight } = require('./preflight');
runPreflight();

const nodemailer = require('nodemailer');
nodemailer.createTransport = () => ({ sendMail: async () => ({ messageId: 'src-stub' }) });

const { app, prisma } = require('../../src/server');
const { createFixtures, ID, SYNTHETIC_PASSWORD } = require('./fixtures');

const PREFIX = 'psrc-test-';

let server;
let baseUrl;
let token;
let bankId;
let cardId;

const api = async (method, path, { token: t = token, body } = {}) => {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: `Bearer ${t}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
};

const addExpense = async (accountId, amount, merchant, ref) =>
  api('POST', '/api/expenses', {
    body: {
      amount,
      date: '2026-10-23',
      merchant,
      type: 'EXPENSE',
      categoryId: ID.catAExpense,
      accountId,
      paymentChannel: 'UPI',
      ...(ref ? { source: 'KIWI', externalRef: ref } : {}),
    },
  });

test.before(async () => {
  await createFixtures(prisma);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const login = await api('POST', '/api/auth/login', {
    token: null,
    body: { email: 'p07-user-a@example.invalid', password: SYNTHETIC_PASSWORD },
  });
  assert.equal(login.status, 200, login.text);
  token = login.json.token;

  const card = await api('POST', '/api/accounts', {
    body: {
      name: `${PREFIX}YES BANK RuPay Credit Card`,
      type: 'CREDIT_CARD',
      institution: 'YES BANK',
      currency: 'INR',
    },
  });
  assert.equal(card.status, 201, card.text);
  cardId = card.json.id;
  bankId = ID.accountA1;
});

test.after(async () => {
  if (prisma) {
    await prisma.accountTransfer.deleteMany({ where: { userId: ID.userA, reference: { startsWith: PREFIX } } });
    await prisma.cardStatement.deleteMany({ where: { userId: ID.userA, reference: { startsWith: PREFIX } } });
    await prisma.expense.deleteMany({ where: { userId: ID.userA, externalRef: { startsWith: PREFIX } } });
    await prisma.expense.deleteMany({ where: { userId: ID.userA, merchant: { startsWith: PREFIX } } });
    await prisma.account.deleteMany({ where: { id: cardId } });
  }
  if (server) await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

test('card purchase + bank purchase + bill payment totals only the purchases', async () => {
  const card = await addExpense(cardId, '190.00', `${PREFIX}Govind`, `${PREFIX}ref-card-190`);
  const bank = await addExpense(bankId, '185.00', `${PREFIX}Shop`, `${PREFIX}ref-bank-185`);
  assert.equal(card.status, 201, card.text);
  assert.equal(bank.status, 201, bank.text);

  // Pay ₹1,000 of the card bill from the bank account: a settlement, not an expense.
  const transfer = await api('POST', '/api/account-transfers', {
    body: {
      fromAccountId: bankId,
      toAccountId: cardId,
      date: '2026-10-23',
      amount: '1000.00',
      reference: `${PREFIX}pay-1000`,
      note: 'Card bill payment',
    },
  });
  assert.equal(transfer.status, 201, transfer.text);

  const expenses = await api('GET', '/api/expenses');
  const ours = expenses.json.filter((e) => String(e.merchant || '').startsWith(PREFIX));
  const total = ours.reduce((sum, e) => sum + Math.round(Number(e.amount) * 100), 0);

  // 190 + 185 = 375. The 1,000 payment must not appear here.
  assert.equal(total, 37500);
  assert.equal(ours.length, 2);
});

test('a transfer is never returned as an expense', async () => {
  const expenses = await api('GET', '/api/expenses');
  assert.ok(!expenses.json.some((e) => Math.round(Number(e.amount) * 100) === 100000));
});

test('partial payments reduce the statement due without creating expenses', async () => {
  const statement = await api('POST', '/api/card-statements', {
    body: {
      accountId: cardId,
      periodStart: '2026-09-01',
      periodEnd: '2026-09-30',
      statementDate: '2026-10-01',
      dueDate: '2026-10-18',
      amount: '1000.00',
      reference: `${PREFIX}stmt-sept`,
    },
  });
  assert.equal(statement.status, 201, statement.text);

  const before = await api('GET', `/api/accounts/${cardId}/overview`);
  assert.equal(before.status, 200, before.text);
  assert.equal(before.json.statement.remaining, 1000);

  await api('POST', '/api/account-transfers', {
    body: {
      fromAccountId: bankId,
      toAccountId: cardId,
      date: '2026-10-05',
      amount: '400.00',
      statementId: statement.json.id,
      reference: `${PREFIX}pay-400`,
    },
  });

  const after = await api('GET', `/api/accounts/${cardId}/overview`);
  assert.equal(after.json.statement.remaining, 600);
  assert.equal(after.json.statement.paid, 400);

  // The payment did not become spending.
  assert.equal(after.json.trackedSpending, before.json.trackedSpending);
});

test('a repeated payment reference is rejected', async () => {
  const again = await api('POST', '/api/account-transfers', {
    body: {
      fromAccountId: bankId,
      toAccountId: cardId,
      date: '2026-10-05',
      amount: '400.00',
      reference: `${PREFIX}pay-400`,
    },
  });
  assert.equal(again.status, 409);
  assert.equal(again.json.code, 'DUPLICATE_TRANSFER');
});

test('with no statement the due is null, never fabricated', async () => {
  const fresh = await api('POST', '/api/accounts', {
    body: { name: `${PREFIX}Empty Card`, type: 'CREDIT_CARD', institution: 'YES BANK', currency: 'INR' },
  });
  assert.equal(fresh.status, 201, fresh.text);

  const overview = await api('GET', `/api/accounts/${fresh.json.id}/overview`);
  assert.equal(overview.status, 200, overview.text);
  assert.equal(overview.json.statement, null);
  assert.equal(overview.json.trackedSpending, 0);
  assert.equal(overview.json.billed, 0);

  await prisma.account.delete({ where: { id: fresh.json.id } });
});

test('card overview separates tracked spending from the statement position', async () => {
  const overview = await api('GET', `/api/accounts/${cardId}/overview`);
  assert.equal(overview.status, 200, overview.text);

  assert.equal(overview.json.type, 'CREDIT_CARD');
  assert.equal(overview.json.trackedSpending, 190);
  assert.equal(overview.json.statement.amount, 1000);
  assert.equal(overview.json.statement.remaining, 600);
  // Card payments are listed separately from spending.
  assert.equal(overview.json.cardPayments.length, 2);
  assert.ok(overview.json.byCategory.length > 0);
  assert.ok(overview.json.transactions.every((t) => t.paymentChannel === 'UPI'));
});

test('bank overview reports spending and settles card bills separately', async () => {
  const overview = await api('GET', `/api/accounts/${bankId}/overview`);
  assert.equal(overview.status, 200, overview.text);
  assert.equal(overview.json.type, 'BANK');
  assert.equal(overview.json.statement, null);
  // Spending from this account must not include the transfers it made.
  assert.ok(overview.json.bankSettlements.length >= 1);
  assert.ok(overview.json.trackedSpending >= 185);
});

test('a foreign account is not readable and cannot receive a transfer', async () => {
  const foreign = await api('GET', `/api/accounts/${ID.accountB1}/overview`);
  assert.equal(foreign.status, 404);

  const transfer = await api('POST', '/api/account-transfers', {
    body: {
      fromAccountId: bankId,
      toAccountId: ID.accountB1,
      date: '2026-10-05',
      amount: '10.00',
      reference: `${PREFIX}foreign`,
    },
  });
  assert.equal(transfer.status, 404);
});

test('a transfer between the same account is rejected', async () => {
  const res = await api('POST', '/api/account-transfers', {
    body: {
      fromAccountId: bankId,
      toAccountId: bankId,
      date: '2026-10-05',
      amount: '10.00',
      reference: `${PREFIX}self`,
    },
  });
  assert.equal(res.status, 400);
});

test('payment accounts summary exposes tracked spending and card due', async () => {
  const res = await api('GET', '/api/payment-accounts');
  assert.equal(res.status, 200, res.text);
  const card = res.json.accounts.find((a) => a.id === cardId);
  assert.equal(card.type, 'CREDIT_CARD');
  assert.equal(card.trackedSpending, 190);
  assert.equal(card.statementDue, 600);
});

test('manual entry accepts a payment mode and normalises the label', async () => {
  const res = await api('POST', '/api/expenses', {
    body: {
      amount: '42.00',
      date: '2026-10-24',
      merchant: `${PREFIX}Manual swipe`,
      type: 'EXPENSE',
      categoryId: ID.catAExpense,
      accountId: cardId,
      paymentChannel: 'Credit Card (direct)',
    },
  });
  assert.equal(res.status, 201, res.text);
  // The label is stored as the canonical code.
  assert.equal(res.json.paymentChannel, 'CARD');

  const updated = await api('PUT', `/api/expenses/${res.json.id}`, {
    body: {
      amount: '42.00',
      date: '2026-10-24',
      merchant: `${PREFIX}Manual swipe`,
      categoryId: ID.catAExpense,
      accountId: bankId,
      paymentChannel: 'CASH',
    },
  });
  assert.equal(updated.status, 200, updated.text);
  assert.equal(updated.json.paymentChannel, 'CASH');
  assert.equal(updated.json.accountId, bankId);

  await prisma.expense.delete({ where: { id: res.json.id } });
});

test('an invalid payment mode is rejected', async () => {
  const res = await api('POST', '/api/expenses', {
    body: {
      amount: '10.00',
      date: '2026-10-24',
      merchant: `${PREFIX}Bad mode`,
      type: 'EXPENSE',
      categoryId: ID.catAExpense,
      paymentChannel: 'Barter',
    },
  });
  assert.equal(res.status, 400);
});

test('a historical expense keeps its mode unspecified', async () => {
  const res = await api('POST', '/api/expenses', {
    body: {
      amount: '15.00',
      date: '2026-10-24',
      merchant: `${PREFIX}Legacy`,
      type: 'EXPENSE',
      categoryId: ID.catAExpense,
    },
  });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.paymentChannel, null);
  assert.equal(res.json.accountId, null);
  await prisma.expense.delete({ where: { id: res.json.id } });
});

test('a foreign funding account is rejected on manual entry', async () => {
  const res = await api('POST', '/api/expenses', {
    body: {
      amount: '10.00',
      date: '2026-10-24',
      merchant: `${PREFIX}Foreign`,
      type: 'EXPENSE',
      categoryId: ID.catAExpense,
      accountId: ID.accountB1,
      paymentChannel: 'UPI',
    },
  });
  assert.equal(res.status, 400);
});
