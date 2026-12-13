'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  YES_BANK_INBOX_QUERY,
  buildInboxAlertQueries,
  parseIndianAlertDate,
  parseBankTransactionEmail,
} = require('../../src/lib/gmailParser');
const { registerGmailRoutes } = require('../../src/routes/gmail');

const encodePart = (text) => Buffer.from(text, 'utf8').toString('base64url');

test('buildInboxAlertQueries covers YES BANK, ICICI, Amazon Pay, and other major Indian banks in inbox', () => {
  const queries = buildInboxAlertQueries();
  assert.ok(queries.length >= 4);

  const byId = Object.fromEntries(queries.map((q) => [q.id, q.query]));
  assert.equal(byId.yesbank, YES_BANK_INBOX_QUERY);
  assert.ok(byId.icici.includes('in:inbox'));
  assert.ok(byId.icici.includes('icici.bank.in'));
  assert.ok(byId.icici.includes('icicibank.com'));
  assert.ok(byId.amazonpay.includes('in:inbox'));
  assert.ok(byId.amazonpay.includes('amazonpay.in'));
  assert.ok(byId.other_banks.includes('hdfcbank.bank.in'));
  assert.ok(byId.other_banks.includes('axis.bank.in'));
  assert.ok(byId.other_banks.includes('alerts.sbi.co.in'));
  assert.ok(byId.other_banks.includes('ubicreditcard.in'));
  assert.ok(byId.other_banks.includes('kotak.bank.in'));

  for (const entry of queries) {
    assert.equal(entry.query.includes('after:'), false);
  }
});

test('parseBankTransactionEmail parses ICICI Bank INR Credit Card spend', () => {
  const parsed = parseBankTransactionEmail({
    sender: 'credit_cards@icici.bank.in',
    subject: 'Transaction alert for your ICICI Bank Credit Card',
    body:
      'Dear Customer, Your ICICI Bank Credit Card XX1006 has been used for a transaction of INR 35,807.00 on Nov 01, 2026 at 11:47:00. Info: LIFEINSURANC. The Available Credit Limit on your card is INR 1,13,803.50 and Total Credit Limit is INR 1,50,000.00.',
  });

  assert.ok(parsed);
  assert.equal(parsed.source, 'GMAIL_ICICI');
  assert.equal(parsed.providerLabel, 'ICICI Bank');
  assert.equal(parsed.amount, 35807);
  assert.equal(parsed.currency, 'INR');
  assert.equal(parsed.merchant, 'LIFEINSURANC');
  assert.equal(parsed.cardLast4, '1006');
  assert.equal(parsed.paymentHint, 'CARD');
  assert.equal(parsed.transactionDate.toISOString(), '2026-11-01T06:17:00.000Z');
  assert.equal(
    parsed.note,
    'Transaction alert for your ICICI Bank Credit Card · Card ••1006 · CARD'
  );
});

test('parseBankTransactionEmail parses ICICI Bank FX USD spend without grabbing Available Credit Limit', () => {
  const parsed = parseBankTransactionEmail({
    sender: 'credit_cards@icicibank.com',
    subject: 'Transaction alert for your ICICI Bank Credit Card',
    body:
      'Dear Customer, Your ICICI Bank Credit Card XX1006 has been used for a transaction of USD 5.30 on Nov 12, 2026 at 09:58:31. Info: DeepSeek. The Available Credit Limit on your card is INR 1,05,254.20 and Total Credit Limit is INR 1,50,000.00.',
  });

  assert.ok(parsed);
  assert.equal(parsed.source, 'GMAIL_ICICI');
  assert.equal(parsed.amount, 5.3);
  assert.equal(parsed.currency, 'USD');
  assert.equal(parsed.merchant, 'DeepSeek');
  assert.equal(parsed.cardLast4, '1006');
  assert.equal(parsed.paymentHint, 'CARD');
  assert.ok(parsed.note.includes('FX: USD 5.3 — update to INR billed amount'));
  assert.ok(parsed.note.includes('Card ••1006'));
  assert.equal(parsed.transactionDate.toISOString(), '2026-11-12T04:28:31.000Z');
});

test('parseBankTransactionEmail parses ICICI Bank NEFT savings transfer', () => {
  const parsed = parseBankTransactionEmail({
    sender: '" customernotification@icici.bank.in" <customernotification@icici.bank.in>',
    subject: 'NEFT transaction through ICICI Bank iMobile.',
    body:
      'Dear Customer, You have made an online NEFT payment of Rs. 15,000.00 towards ACME RENTALS on Dec 01, 2026 at 08:13 p.m. from your ICICI Bank Savings Account XXXX6243. The Transaction ID is IN12633566811603.',
  });

  assert.ok(parsed);
  assert.equal(parsed.source, 'GMAIL_ICICI');
  assert.equal(parsed.amount, 15000);
  assert.equal(parsed.merchant, 'ACME RENTALS');
  assert.equal(parsed.accountLast4, '6243');
  assert.equal(parsed.paymentHint, 'BANK_TRANSFER');
  assert.equal(parsed.reference, 'IN12633566811603');
  assert.equal(parsed.transactionDate.toISOString(), '2026-12-01T14:43:00.000Z');
  assert.ok(parsed.note.includes('Acct ••6243'));
  assert.ok(parsed.note.includes('BANK_TRANSFER'));
});

test('parseBankTransactionEmail skips ICICI credits, card bill receipts, and statements', () => {
  assert.equal(
    parseBankTransactionEmail({
      sender: '<customernotification@icici.bank.in>',
      subject: 'Transaction alert for your ICICI Bank account',
      body:
        'Dear Customer, Your ICICI Bank Account XX243 has been credited with INR 2906 on 30-Sep-26. Info: XX243:Int.Pd.',
    }),
    null
  );

  assert.equal(
    parseBankTransactionEmail({
      sender: 'credit_cards@icici.bank.in',
      subject: 'Payment received on your ICICI Bank Credit Card',
      body: 'Dear Customer, We have received your payment of INR 12,500.00 on your ICICI Bank Credit Card XX1006.',
    }),
    null
  );

  assert.equal(
    parseBankTransactionEmail({
      sender: 'Estatement <estatement@icicibank.com>',
      subject: 'ICICI Bank Statement from November 01, 2026',
      body: 'Your monthly statement is ready. Total amount due INR 14,000.00.',
    }),
    null
  );

  assert.equal(
    parseBankTransactionEmail({
      sender: 'Kiwi <billreminder@kiwiclub.in>',
      subject: 'Your ICICI Bank Credit Card Bill is due',
      body: 'Please pay your bill of INR 9,000.00 before the due date.',
    }),
    null
  );
});

test('parseBankTransactionEmail parses Amazon Pay merchant payments and Amazon.in checkout', () => {
  const merchantPay = parseBankTransactionEmail({
    sender: 'Amazon Pay India <no-reply@amazonpay.in>',
    subject: 'Your payment of ₹ 137.69 to Zomato Limited was successful',
    body:
      'Hi User,\n\nYour payment to Zomato Limited is Approved.\n\nAmount: ₹137.69\nPayment date: Sunday, 13 December, 2026 10:13:04 AM IST\n\nThank you,\nAmazon Pay',
  });

  assert.ok(merchantPay);
  assert.equal(merchantPay.source, 'GMAIL_AMAZONPAY');
  assert.equal(merchantPay.amount, 137.69);
  assert.equal(merchantPay.merchant, 'Zomato Limited');
  assert.equal(merchantPay.paymentHint, 'WALLET');
  assert.equal(merchantPay.transactionDate.toISOString(), '2026-12-13T04:43:04.000Z');

  const amazonInPay = parseBankTransactionEmail({
    sender: 'Amazon Pay India <no-reply@amazonpay.in>',
    subject: 'Rs 406.00 was paid on Amazon.in',
    body: 'Hi User, Thanks for using Amazon Pay Balance. Your payment was successful.',
  });

  assert.ok(amazonInPay);
  assert.equal(amazonInPay.source, 'GMAIL_AMAZONPAY');
  assert.equal(amazonInPay.amount, 406);
  assert.equal(amazonInPay.merchant, 'Amazon.in');
  assert.equal(amazonInPay.paymentHint, 'WALLET');
});

test('parseBankTransactionEmail skips Amazon Pay failed bill payment even when subject says successful', () => {
  const failedBill = parseBankTransactionEmail({
    sender: 'Amazon Pay India <no-reply@amazonpay.in>',
    subject: 'Your Electricity bill payment for Rs.974.00 is successful',
    body:
      'Hi User, We are sorry that your Electricity bill payment for Rs.974.00 has failed. Order Id: 407-3013185-7737938. You will receive your refund instantly.',
  });

  assert.equal(failedBill, null);
});

test('parseBankTransactionEmail parses HDFC Bank InstaAlert and cleans gateway prefix', () => {
  const parsed = parseBankTransactionEmail({
    sender: 'HDFC Bank InstaAlerts <alerts@hdfcbank.bank.in>',
    subject: 'A payment was made using your Credit Card',
    body:
      'Dear Customer, Greetings from HDFC Bank. We would like to inform you that Rs. 497.00 has been debited from your HDFC Bank Credit Card ending 9183 towards RSP*SWIGGY PVT LTD FOO on 01 Aug, 2026 at 20:47:37.',
  });

  assert.ok(parsed);
  assert.equal(parsed.source, 'GMAIL_HDFC');
  assert.equal(parsed.amount, 497);
  assert.equal(parsed.merchant, 'SWIGGY PVT LTD FOO');
  assert.equal(parsed.rawMerchant, 'RSP*SWIGGY PVT LTD FOO');
  assert.equal(parsed.cardLast4, '9183');
  assert.equal(parsed.paymentHint, 'CARD');
  assert.equal(parsed.transactionDate.toISOString(), '2026-08-01T15:17:37.000Z');
});

test('parseBankTransactionEmail parses Axis Bank tabular credit card alert', () => {
  const parsed = parseBankTransactionEmail({
    sender: 'Axis Bank Alerts <alerts@axis.bank.in>',
    subject: 'INR 7761 spent on credit card no. XX4033',
    body:
      "03-05-2026 Dear Customer, Here's the summary of your Axis Bank Credit Card Transaction: Transaction Amount: INR 7761 Merchant Name: Acko Genera Axis Bank Credit Card No. XX4033 Date & Time: 03-05-2026, 20:05:04 IST",
  });

  assert.ok(parsed);
  assert.equal(parsed.source, 'GMAIL_AXIS');
  assert.equal(parsed.amount, 7761);
  assert.equal(parsed.merchant, 'Acko Genera');
  assert.equal(parsed.cardLast4, '4033');
  assert.equal(parsed.paymentHint, 'CARD');
  assert.equal(parsed.transactionDate.toISOString(), '2026-05-03T14:35:04.000Z');
});

test('parseBankTransactionEmail parses SBI CBS and YONO debit alerts', () => {
  const cbs = parseBankTransactionEmail({
    sender: '<cbsalerts.sbi@alerts.sbi.co.in>',
    subject: 'CBSSBI ALERT',
    body:
      'Greetings from SBI ! Your A/C XXXXX252962 Debited INR 7,252.00 on 26/12/25 -Transferred to SBI LIFE INSURANCE C. Avl Balance INR 76,905.50-SBI',
  });

  assert.ok(cbs);
  assert.equal(cbs.source, 'GMAIL_SBI');
  assert.equal(cbs.amount, 7252);
  assert.equal(cbs.merchant, 'SBI LIFE INSURANCE C');
  assert.equal(cbs.accountLast4, '2962');
  assert.equal(cbs.paymentHint, 'BANK_TRANSFER');
  assert.equal(cbs.transactionDate.toISOString(), '2025-12-26T06:30:00.000Z');

  const yono = parseBankTransactionEmail({
    sender: 'yonobysbi@alerts.sbi.co.in',
    subject: 'Transaction success',
    body:
      'Dear Customer, SBI Ac x2962 debited Rs.50,000.00 for transfer to ALEX DOE Ac x6243 dt 18.01.26 Ref 601812616431.',
  });

  assert.ok(yono);
  assert.equal(yono.source, 'GMAIL_SBI');
  assert.equal(yono.amount, 50000);
  assert.equal(yono.merchant, 'ALEX DOE');
  assert.equal(yono.accountLast4, '2962');
  assert.equal(yono.reference, '601812616431');
});

test('parseBankTransactionEmail parses Union Bank debit alert and rejects credit alert', () => {
  const debit = parseBankTransactionEmail({
    sender: 'alerts <alerts@ubicreditcard.in>',
    subject: 'Transaction alert from Union Bank of India',
    body:
      'Dear Customer, The transaction details are as under: 1. Transaction Type: Debit 2. Transaction Amount: Rs. 1605.89 3. Transaction Date & Time: 13-APR-26 11:22:22 4. Transaction ID/RRN : 898287031036 5. Channel: UPI 6. Recipient / Payee Details : AMICA FINANCIAL TECHNOLOGIES P If you have not initiated above transaction, please report.',
  });

  assert.ok(debit);
  assert.equal(debit.source, 'GMAIL_UNIONBANK');
  assert.equal(debit.amount, 1605.89);
  assert.equal(debit.merchant, 'AMICA FINANCIAL TECHNOLOGIES P');
  assert.equal(debit.paymentHint, 'UPI');
  assert.equal(debit.reference, '898287031036');
  assert.equal(debit.transactionDate.toISOString(), '2026-04-13T05:52:22.000Z');

  const credit = parseBankTransactionEmail({
    sender: 'alerts <alerts@ubicreditcard.in>',
    subject: 'Transaction alert from Union Bank of India',
    body:
      '1. Transaction Type: Credit 2. Transaction Amount: Rs. 500.00 5. Channel: UPI 6. Recipient / Payee Details : REFUND',
  });

  assert.equal(credit, null);
});

test('parseBankTransactionEmail handles generic fallback for other major Indian banks', () => {
  const kotak = parseBankTransactionEmail({
    sender: 'Kotak Bank <bankalerts@kotak.bank.in>',
    subject: 'Kotak Bank Credit Card Transaction Alert',
    body:
      'INR 899.00 has been spent on your Kotak Credit Card ending 5544 at NETFLIX INDIA on 10-12-2026 at 09:15:00 pm. Avl Bal INR 45,000.00.',
  });

  assert.ok(kotak);
  assert.equal(kotak.source, 'GMAIL_BANK');
  assert.equal(kotak.amount, 899);
  assert.equal(kotak.merchant, 'NETFLIX INDIA');
  assert.equal(kotak.cardLast4, '5544');
  assert.equal(kotak.paymentHint, 'CARD');
});

test('parseIndianAlertDate supports dotted a.m./p.m. and full Amazon Pay dates', () => {
  assert.equal(
    parseIndianAlertDate('on Dec 01, 2026 at 08:13 p.m.').toISOString(),
    '2026-12-01T14:43:00.000Z'
  );
  assert.equal(
    parseIndianAlertDate('Payment date: Sunday, 13 December, 2026 10:13:04 AM IST').toISOString(),
    '2026-12-13T04:43:04.000Z'
  );
});

test('processGmailReceipts syncs multiple banks to Pending, deduplicates, and respects soft-reject', async () => {
  const routes = {};
  const fakeApp = {
    get: (p, ...h) => {
      routes[`GET ${p}`] = h[h.length - 1];
    },
    post: (p, ...h) => {
      routes[`POST ${p}`] = h[h.length - 1];
    },
    put: (p, ...h) => {
      routes[`PUT ${p}`] = h[h.length - 1];
    },
    delete: (p, ...h) => {
      routes[`DELETE ${p}`] = h[h.length - 1];
    },
  };

  const pendingStore = [
    {
      id: 'existing-yb',
      userId: 'u1',
      amount: 70,
      date: new Date('2026-12-06T14:16:05.000Z'),
      merchant: 'RITIK MITAL',
      note: 'YES BANK - Transaction Alert · Card ••3191 · UPI',
      categoryId: null,
      source: 'GMAIL_YESBANK',
      sourceId: 'msg-yb-old',
      status: 'confirmed',
    },
  ];

  const mockPrisma = {
    user: {
      findUnique: async ({ where }) =>
        where.id === 'u1' ? { id: 'u1', gmailRefreshToken: 'tok-123' } : null,
    },
    pendingImport: {
      findMany: async ({ where }) =>
        pendingStore.filter((row) => {
          if (where.userId && row.userId !== where.userId) return false;
          if (where.status && row.status !== where.status) return false;
          if (where.sourceId?.in && !where.sourceId.in.includes(row.sourceId)) return false;
          return true;
        }),
      findFirst: async ({ where }) =>
        pendingStore.find(
          (row) =>
            row.userId === where.userId &&
            (where.sourceId ? row.sourceId === where.sourceId : true) &&
            (where.id ? row.id === where.id : true)
        ) || null,
      create: async ({ data }) => {
        const created = { id: `p-${pendingStore.length + 1}`, ...data };
        pendingStore.push(created);
        return created;
      },
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const row of pendingStore) {
          if (
            (!where.id || row.id === where.id) &&
            (!where.userId || row.userId === where.userId) &&
            (!where.status || row.status === where.status)
          ) {
            Object.assign(row, data);
            count += 1;
          }
        }
        return { count };
      },
    },
  };

  const mockHelpers = {
    getUserDefaultCategory: async () => ({ id: 'cat-default', name: 'Other' }),
    normaliseMerchant: (m) => m,
    resolveMerchantAlias: async (_u, m) => m,
    upsertManagedMerchant: async () => {},
    getOwnedAccount: async () => null,
    findOwnedCategory: async () => null,
    resolvePaymentMode: async () => ({ ok: true, value: null }),
  };

  const mockCategorization = {
    suggestForTransaction: async (_u, tx) =>
      tx.merchant.toLowerCase().includes('zomato')
        ? { matched: true, categoryId: 'cat-food', ruleId: 'r-food' }
        : { matched: false, categoryId: null, ruleId: null },
    recordRuleMatch: async () => {},
    learnFromCorrection: async () => {},
  };

  const { processGmailReceipts } = registerGmailRoutes(fakeApp, {
    prisma: mockPrisma,
    authenticateToken: (_req, _res, next) => next(),
    helpers: mockHelpers,
    categorization: mockCategorization,
  });

  const fixtureMessages = {
    'msg-yb-old': {
      headers: [
        { name: 'From', value: 'YES BANK Alerts <alerts@yes.bank.in>' },
        { name: 'Subject', value: 'YES BANK - Transaction Alert' },
      ],
      body: 'INR 70.00 has been spent on your YES BANK Credit Card ending with 3191 at UPI_RITIK MITAL on 06-12-2026 at 07:46:05 pm.',
    },
    'msg-icici-cc': {
      headers: [
        { name: 'From', value: 'credit_cards@icici.bank.in' },
        { name: 'Subject', value: 'Transaction alert for your ICICI Bank Credit Card' },
      ],
      body: 'Your ICICI Bank Credit Card XX1006 has been used for a transaction of INR 2,450.00 on Dec 10, 2026 at 14:20:00. Info: APOLLO PHARMACY. The Available Credit Limit on your card is INR 1,20,000.00.',
    },
    'msg-icici-credit': {
      headers: [
        { name: 'From', value: 'customernotification@icici.bank.in' },
        { name: 'Subject', value: 'Transaction alert for your ICICI Bank account' },
      ],
      body: 'Your ICICI Bank Account XX243 has been credited with INR 2906 on 30-Sep-26.',
    },
    'msg-apay-zomato': {
      headers: [
        { name: 'From', value: 'Amazon Pay India <no-reply@amazonpay.in>' },
        { name: 'Subject', value: 'Your payment of ₹ 137.69 to Zomato Limited was successful' },
      ],
      body: 'Your payment to Zomato Limited is Approved. Amount: ₹137.69 Payment date: Sunday, 13 December, 2026 10:13:04 AM IST',
    },
    'msg-apay-failed': {
      headers: [
        { name: 'From', value: 'Amazon Pay India <no-reply@amazonpay.in>' },
        { name: 'Subject', value: 'Your Electricity bill payment for Rs.974.00 is successful' },
      ],
      body: 'We are sorry that your Electricity bill payment for Rs.974.00 has failed.',
    },
    'msg-hdfc-cc': {
      headers: [
        { name: 'From', value: 'HDFC Bank InstaAlerts <alerts@hdfcbank.bank.in>' },
        { name: 'Subject', value: 'A payment was made using your Credit Card' },
      ],
      body: 'Rs. 497.00 has been debited from your HDFC Bank Credit Card ending 9183 towards RSP*SWIGGY on 01 Aug, 2026 at 20:47:37.',
    },
  };

  let getCalls = 0;
  const mockGmail = {
    users: {
      messages: {
        list: async ({ q }) => {
          if (q.includes('YES BANK')) return { data: { messages: [{ id: 'msg-yb-old' }] } };
          if (q.includes('icici')) {
            return { data: { messages: [{ id: 'msg-icici-cc' }, { id: 'msg-icici-credit' }] } };
          }
          if (q.includes('amazonpay')) {
            return { data: { messages: [{ id: 'msg-apay-zomato' }, { id: 'msg-apay-failed' }] } };
          }
          return { data: { messages: [{ id: 'msg-hdfc-cc' }] } };
        },
        get: async ({ id }) => {
          getCalls += 1;
          const m = fixtureMessages[id];
          return {
            data: {
              id,
              internalDate: String(Date.now()),
              snippet: m.body.slice(0, 80),
              payload: {
                headers: m.headers,
                mimeType: 'text/plain',
                body: { data: encodePart(m.body) },
              },
            },
          };
        },
      },
    },
  };

  // Sync #1: imports ICICI, Amazon Pay, HDFC; skips ICICI credit & Amazon Pay failed; skips already-synced YES BANK without calling messages.get on it
  const first = await processGmailReceipts('u1', { gmail: mockGmail });
  assert.equal(first.pendingImported, 3);
  assert.equal(first.alreadySynced, 1);
  assert.equal(first.expensesImported, 0);
  assert.deepEqual(first.bySource, {
    GMAIL_ICICI: 1,
    GMAIL_AMAZONPAY: 1,
    GMAIL_HDFC: 1,
  });
  assert.equal(getCalls, 5); // 6 messages - 1 already synced skipped before messages.get!

  const zomatoRow = pendingStore.find((p) => p.sourceId === 'msg-apay-zomato');
  assert.ok(zomatoRow);
  assert.equal(zomatoRow.source, 'GMAIL_AMAZONPAY');
  assert.equal(zomatoRow.categoryId, 'cat-food');
  assert.equal(zomatoRow.merchant, 'Zomato Limited');

  // Sync #2: completely idempotent
  const getCallsBeforeSecond = getCalls;
  const second = await processGmailReceipts('u1', { gmail: mockGmail });
  assert.equal(second.pendingImported, 0);
  assert.equal(second.alreadySynced, 4);
  // Only the 2 skipped non-expense emails get fetched again; the 4 stored PendingImports cost 0 get calls
  assert.equal(getCalls - getCallsBeforeSecond, 2);

  // Soft-reject the ICICI row via DELETE /api/pending/:id
  let deleteStatus = 200;
  let deleteBody = null;
  await routes['DELETE /api/pending/:id'](
    { params: { id: pendingStore.find((p) => p.sourceId === 'msg-icici-cc').id }, user: { id: 'u1' } },
    {
      status: (s) => {
        deleteStatus = s;
        return { json: (b) => { deleteBody = b; } };
      },
      json: (b) => {
        deleteBody = b;
      },
    }
  );
  assert.equal(deleteStatus, 200);
  assert.equal(deleteBody.message, 'Pending import rejected.');
  assert.equal(pendingStore.find((p) => p.sourceId === 'msg-icici-cc').status, 'rejected');

  // Sync #3: rejected ICICI row is NOT re-imported!
  const third = await processGmailReceipts('u1', { gmail: mockGmail });
  assert.equal(third.pendingImported, 0);
  assert.equal(third.alreadySynced, 4);
});
