'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  YES_BANK_INBOX_QUERY,
  getHeader,
  extractEmailBody,
  isYesBankTransactionAlert,
  parseYesBankDate,
  parseYesBankEmail,
  listAllMatchingMessageIds,
} = require('../../src/lib/gmailParser');

test('YES_BANK_INBOX_QUERY targets all YES BANK - Transaction Alert emails in inbox without a date cutoff', () => {
  assert.equal(YES_BANK_INBOX_QUERY, 'in:inbox subject:"YES BANK - Transaction Alert"');
  assert.equal(YES_BANK_INBOX_QUERY.includes('after:'), false);
});

test('getHeader performs case-insensitive Gmail header lookup', () => {
  const headers = [
    { name: 'from', value: 'YES BANK Alerts <alerts@yes.bank.in>' },
    { name: 'SUBJECT', value: 'YES BANK - Transaction Alert' },
  ];
  assert.equal(getHeader(headers, 'From'), 'YES BANK Alerts <alerts@yes.bank.in>');
  assert.equal(getHeader(headers, 'Subject'), 'YES BANK - Transaction Alert');
  assert.equal(getHeader(headers, 'Missing'), '');
});

test('extractEmailBody strips style/script tags from nested base64url HTML parts', () => {
  const html = `<!doctype html><html><head><style>*{ font-family: Arial; } @media all { .a { width: 100px; } }</style></head>
  <body><p>Dear Customer,&nbsp;INR 124.00 has been spent on your YES BANK Credit Card ending with 3191 at UPI_GURU NANAK DAIRY on 06-12-2026 at 07:42:56 pm. Avl Bal INR 130,082.81.</p></body></html>`;

  const payload = {
    mimeType: 'multipart/mixed',
    parts: [
      {
        mimeType: 'multipart/alternative',
        parts: [
          {
            mimeType: 'text/html',
            body: { data: Buffer.from(html, 'utf8').toString('base64url') },
          },
        ],
      },
    ],
  };

  const text = extractEmailBody(payload);
  assert.equal(text.includes('font-family'), false);
  assert.ok(text.includes('INR 124.00 has been spent'));
  assert.ok(text.includes('UPI_GURU NANAK DAIRY'));
});

test('isYesBankTransactionAlert matches exact subject and yes.bank.in senders', () => {
  assert.equal(
    isYesBankTransactionAlert({
      subject: 'YES BANK - Transaction Alert',
      sender: 'forwarded@example.com',
    }),
    true
  );
  assert.equal(
    isYesBankTransactionAlert({
      subject: 'Card update',
      sender: 'YES BANK Alerts <alerts@yes.bank.in>',
    }),
    true
  );
  assert.equal(
    isYesBankTransactionAlert({
      subject: 'Your Swiggy order',
      sender: 'noreply@swiggy.in',
    }),
    false
  );
});

test('parseYesBankEmail extracts amount, clean merchant, card last4, UPI hint, and IST date from real alert', () => {
  const body =
    'YES Bank Dear Customer, Greetings from YES BANK. INR 70.00 has been spent on your YES BANK Credit Card ending with 3191 at UPI_RITIK MITAL on 06-12-2026 at 07:46:05 pm. Avl Bal INR 130,012.81.';

  const parsed = parseYesBankEmail('YES BANK - Transaction Alert', body);
  assert.equal(parsed.amount, 70);
  assert.equal(parsed.merchant, 'RITIK MITAL');
  assert.equal(parsed.rawMerchant, 'UPI_RITIK MITAL');
  assert.equal(parsed.cardLast4, '3191');
  assert.equal(parsed.paymentHint, 'UPI');
  assert.equal(parsed.note, 'YES BANK - Transaction Alert · Card ••3191 · UPI');
  assert.ok(parsed.transactionDate instanceof Date);
  assert.equal(parsed.transactionDate.toISOString(), '2026-12-06T14:16:05.000Z');
});

test('parseYesBankEmail handles special merchant characters, Rs. prefix, and never grabs Avl Bal', () => {
  const body =
    'Dear Customer, Rs. 1,320.50 has been spent on your YES BANK Credit Card ending with 3191 at M/S VISHAL MEGA MART & CO on 05-12-2026 at 11:15:00 am. Avl Bal INR 128,692.31.';

  const parsed = parseYesBankEmail('YES BANK - Transaction Alert', body);
  assert.equal(parsed.amount, 1320.5);
  assert.equal(parsed.merchant, 'M/S VISHAL MEGA MART & CO');
  assert.equal(parsed.cardLast4, '3191');
  assert.equal(parsed.paymentHint, 'CARD');

  const welcome = parseYesBankEmail(
    'YES BANK CREDIT CARD APPLICATION - WELCOME',
    'Dear Applicant, Thank you for applying for YES BANK Credit Card. Ref No : 2608311374292.'
  );
  assert.equal(welcome.amount, null);

  const balanceOnly = parseYesBankEmail(
    'YES BANK - Statement',
    'Thank you for banking with us. Avl Bal INR 130,012.81.'
  );
  assert.equal(balanceOnly.amount, null);
});

test('parseYesBankDate handles 12am and 12pm edge cases', () => {
  assert.equal(
    parseYesBankDate('on 06-12-2026 at 12:05:00 am').toISOString(),
    '2026-12-05T18:35:00.000Z'
  );
  assert.equal(
    parseYesBankDate('on 06-12-2026 at 12:30:00 pm').toISOString(),
    '2026-12-06T07:00:00.000Z'
  );
});

test('listAllMatchingMessageIds paginates across nextPageToken up to maxTotal', async () => {
  const pages = [
    { messages: [{ id: 'm1' }, { id: 'm2' }], nextPageToken: 'p2' },
    { messages: [{ id: 'm3' }, { id: 'm4' }], nextPageToken: 'p3' },
    { messages: [{ id: 'm5' }] },
  ];
  let call = 0;
  const mockGmail = {
    users: {
      messages: {
        list: async ({ pageToken }) => {
          const idx = pageToken === 'p2' ? 1 : pageToken === 'p3' ? 2 : 0;
          call += 1;
          return { data: pages[idx] };
        },
      },
    },
  };

  const all = await listAllMatchingMessageIds(mockGmail, YES_BANK_INBOX_QUERY, 10);
  assert.equal(call, 3);
  assert.deepEqual(
    all.map((m) => m.id),
    ['m1', 'm2', 'm3', 'm4', 'm5']
  );

  const capped = await listAllMatchingMessageIds(mockGmail, YES_BANK_INBOX_QUERY, 3);
  assert.equal(capped.length, 3);
});

test('wiring: gmail sync uses 422 GMAIL_REAUTH_REQUIRED instead of 401 so frontend session is preserved', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(
    path.resolve(__dirname, '../../src/routes/gmail.js'),
    'utf8'
  );
  assert.ok(src.includes('GMAIL_REAUTH_REQUIRED'));
  assert.equal(/createSyncError\([^)]*,\s*401\b/.test(src), false);
});
