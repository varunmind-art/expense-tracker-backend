'use strict';

/**
 * Pure, zero-dependency Gmail message decoding and multi-bank / payment provider
 * transaction alert parsing helpers.
 *
 * Supports YES BANK, ICICI Bank, Amazon Pay, HDFC Bank, Axis Bank, SBI,
 * Union Bank of India, and a generic fallback for other major Indian banks.
 * Designed to be unit-tested offline against sanitized real alert samples.
 */

const YES_BANK_INBOX_QUERY = 'in:inbox subject:"YES BANK - Transaction Alert"';

const ICICI_INBOX_QUERY =
  'in:inbox from:(icici.bank.in OR icicibank.com) -from:estatement -subject:statement -subject:"payment received"';

const AMAZON_PAY_INBOX_QUERY =
  'in:inbox from:amazonpay.in -subject:refund -subject:cashback -subject:failed';

const OTHER_BANKS_INBOX_QUERY =
  'in:inbox from:(hdfcbank.bank.in OR hdfcbank.net OR hdfc.bank.in OR axis.bank.in OR axisbank.com OR alerts.sbi.co.in OR sbi.co.in OR sbi.bank.in OR sbicard.com OR ubicreditcard.in OR unionbankofindia.bank.in OR unionbankofindia.co.in OR kotak.bank.in OR kotak.com OR idfcfirstbank.com OR indusind.com OR federalbank.co.in OR rblbank.com OR bobcard.co.in OR getonecard.app OR hsbc.co.in OR sc.com OR aubank.in OR canarabank.com OR bankofbaroda.in OR pnb.co.in) -from:estatement -from:emailstatements -from:bankstatements -from:cardstatement -subject:statement -subject:"bill is due" -subject:"bill reminder" -subject:"payment received" -subject:"loan on card"';

const GMAIL_SOURCE_LABELS = Object.freeze({
  GMAIL_YESBANK: 'YES BANK',
  GMAIL_ICICI: 'ICICI Bank',
  GMAIL_AMAZONPAY: 'Amazon Pay',
  GMAIL_HDFC: 'HDFC Bank',
  GMAIL_AXIS: 'Axis Bank',
  GMAIL_SBI: 'SBI',
  GMAIL_UNIONBANK: 'Union Bank',
  GMAIL_BANK: 'Bank Alert',
});

const MONTH_INDEX = Object.freeze({
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
});

const HTML_ENTITIES = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&#8377;': '₹',
  '&#x20b9;': '₹',
};

const getHeader = (headers = [], name = '') => {
  if (!Array.isArray(headers) || !name) return '';
  const target = name.toLowerCase();
  const found = headers.find((h) => String(h?.name || '').toLowerCase() === target);
  return found?.value ? String(found.value) : '';
};

const decodeBase64Url = (data) => {
  if (typeof data !== 'string' || !data) return '';
  try {
    return Buffer.from(data, 'base64url').toString('utf8');
  } catch {
    try {
      return Buffer.from(data, 'base64').toString('utf8');
    } catch {
      return '';
    }
  }
};

const stripHtmlToText = (html = '') => {
  if (typeof html !== 'string' || !html) return '';
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(?:br|\/p|\/div|\/tr|\/td|\/li|\/h[1-6])\b[^>]*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot|apos|#39|#8377|#x20b9);/gi, (match) =>
      HTML_ENTITIES[match.toLowerCase()] || ' '
    )
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
};

/**
 * Recursively extract readable text from a Gmail API message payload.
 * Prefers `text/plain`, falls back to stripped `text/html`, then `snippet`.
 */
const extractEmailBody = (payload, snippet = '') => {
  const plainChunks = [];
  const htmlChunks = [];

  const walk = (part) => {
    if (!part) return;
    const mime = String(part.mimeType || '').toLowerCase();
    if (mime === 'text/plain' && part.body?.data) {
      const text = decodeBase64Url(part.body.data).trim();
      if (text) plainChunks.push(text);
    } else if (mime === 'text/html' && part.body?.data) {
      const text = stripHtmlToText(decodeBase64Url(part.body.data));
      if (text) htmlChunks.push(text);
    } else if (!mime && part.body?.data) {
      const text = decodeBase64Url(part.body.data).trim();
      if (text) plainChunks.push(text);
    }

    if (Array.isArray(part.parts)) {
      for (const child of part.parts) {
        walk(child);
      }
    }
  };

  walk(payload);

  if (plainChunks.length > 0) return plainChunks.join('\n').trim();
  if (htmlChunks.length > 0) return htmlChunks.join(' ').trim();
  return String(snippet || '').trim();
};

/**
 * Strip trailing balance / credit limit clauses so fallback amount regexes never
 * capture "Avl Bal", "Available Credit Limit", or "Total Credit Limit".
 */
const stripBalanceClauses = (text = '') => {
  const safe = String(text || '').replace(/\u00a0/g, ' ');
  return (
    safe.split(
      /\b(?:The\s+Available\s+(?:Bal(?:ance)?|Credit\s+Limit)|Avl\.?\s*Bal(?:ance)?|Available\s+(?:Bal(?:ance)?|Credit\s+Limit)|Total\s+Credit\s+Limit|Current\s+Outstanding|Total\s+Amount\s+Due|Minimum\s+Amount\s+Due)\b/i
    )[0] || safe
  );
};

const normalizeCurrency = (raw = '') => {
  const token = String(raw || '').trim().toUpperCase();
  if (!token || token === 'INR' || token === 'RS' || token === 'RS.' || token === '₹') {
    return 'INR';
  }
  return token;
};

const parseAmountValue = (raw) => {
  if (raw === null || raw === undefined) return null;
  const num = parseFloat(String(raw).replace(/,/g, ''));
  return Number.isFinite(num) && num > 0 ? num : null;
};

const buildIstDate = (year, month, day, hours = 12, minutes = 0, seconds = 0, meridiem = null) => {
  const fullYear = year < 100 ? 2000 + year : year;
  if (
    !Number.isInteger(fullYear) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    fullYear < 2000 ||
    fullYear > 2100
  ) {
    return null;
  }

  let h = Number.isFinite(hours) ? hours : 12;
  const m = Number.isFinite(minutes) ? minutes : 0;
  const s = Number.isFinite(seconds) ? seconds : 0;

  const mer = meridiem ? String(meridiem).replace(/\./g, '').toLowerCase() : null;
  if (mer === 'pm' && h < 12) h += 12;
  if (mer === 'am' && h === 12) h = 0;

  if (h < 0 || h > 23 || m < 0 || m > 59 || s < 0 || s > 59) {
    return null;
  }

  const pad = (n) => String(n).padStart(2, '0');
  const iso = `${fullYear}-${pad(month)}-${pad(day)}T${pad(h)}:${pad(m)}:${pad(s)}+05:30`;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

/**
 * Parse a DD-MM-YYYY (with optional HH:MM[:SS] am/pm) timestamp in IST (+05:30).
 */
const parseYesBankDate = (text = '') => {
  const match = String(text || '').match(
    /\bon\s+(\d{2})[-/](\d{2})[-/](\d{4})(?:\s+at\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?)?/i
  );
  if (!match) return null;

  return buildIstDate(
    Number(match[3]),
    Number(match[2]),
    Number(match[1]),
    match[4] !== undefined ? Number(match[4]) : 12,
    match[5] !== undefined ? Number(match[5]) : 0,
    match[6] !== undefined ? Number(match[6]) : 0,
    match[7] || null
  );
};

/**
 * Parse Indian bank / payment alert date formats into a Date anchored to IST (+05:30).
 * Supports:
 *  - Amazon Pay: "Sunday, 13 December, 2026 10:13:04 AM IST"
 *  - ICICI: "on Nov 01, 2026 at 11:47:00" / "on Dec 01, 2026 at 08:13 p.m."
 *  - HDFC / Union Bank: "on 01 Aug, 2026 at 20:47:37" / "13-APR-26 11:22:22"
 *  - YES BANK / Axis / SBI: "on 06-12-2026 at 07:46:05 pm" / "03-05-2026, 20:05:04 IST" / "on 26/12/25" / "dt 18.01.26"
 */
const parseIndianAlertDate = (text = '') => {
  const safe = String(text || '').replace(/\u00a0/g, ' ');
  if (!safe) return null;

  // 1. Amazon Pay: "Payment date: Sunday, 13 December, 2026 10:13:04 AM IST"
  const amazonMatch = safe.match(
    /(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+(\d{1,2})\s+([A-Za-z]{3,9}),?\s+(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?/i
  );
  if (amazonMatch) {
    const month = MONTH_INDEX[amazonMatch[2].toLowerCase()];
    if (month) {
      const parsed = buildIstDate(
        Number(amazonMatch[3]),
        month,
        Number(amazonMatch[1]),
        Number(amazonMatch[4]),
        Number(amazonMatch[5]),
        amazonMatch[6] !== undefined ? Number(amazonMatch[6]) : 0,
        amazonMatch[7] || null
      );
      if (parsed) return parsed;
    }
  }

  // 2. Month-name first: "on Nov 01, 2026 at 11:47:00" / "on Dec 01, 2026 at 08:13 p.m."
  const mdyMatch = safe.match(
    /(?:\bon\s+|\bDate\s*&?\s*Time\s*:?\s*)([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{2,4})(?:(?:,?\s+at\s+|,\s*|\s+)(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?)?/i
  );
  if (mdyMatch) {
    const month = MONTH_INDEX[mdyMatch[1].toLowerCase()];
    if (month) {
      const parsed = buildIstDate(
        Number(mdyMatch[3]),
        month,
        Number(mdyMatch[2]),
        mdyMatch[4] !== undefined ? Number(mdyMatch[4]) : 12,
        mdyMatch[5] !== undefined ? Number(mdyMatch[5]) : 0,
        mdyMatch[6] !== undefined ? Number(mdyMatch[6]) : 0,
        mdyMatch[7] || null
      );
      if (parsed) return parsed;
    }
  }

  // 3. Day-MonthName-Year: "on 01 Aug, 2026 at 20:47:37" / "13-APR-26 11:22:22"
  const dmyNameMatch = safe.match(
    /(?:\bon\s+|\bDate\s*&?\s*Time\s*:?\s*|\bdt\s+|\s)(\d{1,2})[\s-]+([A-Za-z]{3,9})[\s,-]+(\d{2,4})(?:(?:,?\s+at\s+|,\s*|\s+)(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?)?/i
  );
  if (dmyNameMatch) {
    const month = MONTH_INDEX[dmyNameMatch[2].toLowerCase()];
    if (month) {
      const parsed = buildIstDate(
        Number(dmyNameMatch[3]),
        month,
        Number(dmyNameMatch[1]),
        dmyNameMatch[4] !== undefined ? Number(dmyNameMatch[4]) : 12,
        dmyNameMatch[5] !== undefined ? Number(dmyNameMatch[5]) : 0,
        dmyNameMatch[6] !== undefined ? Number(dmyNameMatch[6]) : 0,
        dmyNameMatch[7] || null
      );
      if (parsed) return parsed;
    }
  }

  // 4. Numeric DD-MM-YYYY / DD/MM/YY / DD.MM.YY (with optional time)
  const numericMatch = safe.match(
    /(?:\bon\s+|\bdt\s+|\bDate\s*&?\s*Time\s*:?\s*)(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})(?:(?:,?\s+at\s+|,\s*|\s+)(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?)?/i
  );
  if (numericMatch) {
    const parsed = buildIstDate(
      Number(numericMatch[3]),
      Number(numericMatch[2]),
      Number(numericMatch[1]),
      numericMatch[4] !== undefined ? Number(numericMatch[4]) : 12,
      numericMatch[5] !== undefined ? Number(numericMatch[5]) : 0,
      numericMatch[6] !== undefined ? Number(numericMatch[6]) : 0,
      numericMatch[7] || null
    );
    if (parsed) return parsed;
  }

  return null;
};

/**
 * Clean extracted merchant strings by trimming gateway prefixes and noise while
 * keeping human-readable business names intact.
 */
const cleanMerchantName = (raw = '', { stripGatewayPrefix = true } = {}) => {
  let cleaned = String(raw || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return '';

  cleaned = cleaned.replace(/^UPI[_\s/-]+/i, '').trim();

  if (stripGatewayPrefix) {
    cleaned = cleaned
      .replace(/^(?:RSP|RZP|RAZORPAY|PAYU|PAYTM|BHARATPE|CCAVENUE|INSTAMOJO|BILLDESK)\s*[*_-]\s*/i, '')
      .trim();
  }

  // Strip trailing sentence punctuation or stray ref suffixes
  cleaned = cleaned.replace(/[\s.,;:-]+$/, '').trim();
  if (cleaned.length > 120) {
    cleaned = cleaned.slice(0, 120).trim();
  }

  return cleaned;
};

/**
 * Determine whether an email is a non-expense notification (statement, credit,
 * refund, failed payment, bill reminder, card bill settlement, OTP, promo)
 * that should never be imported as an expense.
 */
const isNonExpenseAlert = ({ subject = '', body = '', sender = '' } = {}) => {
  const safeSubject = String(subject || '');
  const safeBody = String(body || '');
  const safeSender = String(sender || '').toLowerCase();

  // Statement / bill reminder sender addresses
  if (
    /\b(?:estatement|emailstatements|bankstatements|cardstatement|billreminder)\b/i.test(safeSender)
  ) {
    return true;
  }

  // Statement / bill due / bill payment received / promo / OTP / failed / refund subjects
  if (
    /\b(?:e-?statement|account\s+statement|credit\s+card\s+statement|bill\s+is\s+due|bill\s+reminder|new\s+bill\s+for|minimum\s+amount\s+due|payment\s+received\s+on\s+your|credit\s+card\s+bill\s+payment|loan\s+on\s+card|credit\s+limit|application\s*[-–—:]\s*welcome|dormancy|inactive|annual\s+tax|one\s*time\s*password|\botp\b|refund|cashback|reversal|cancelled|canceled|declined|failed|unsuccessful|item\s+cancelled|your\s+return\s+of)\b/i.test(
      safeSubject
    )
  ) {
    return true;
  }

  const bodyBeforeBalance = stripBalanceClauses(safeBody);

  // Explicit failed / declined / reversed / refunded transaction body
  // (Crucial for Amazon Pay where subject can say "is successful" while body says "has failed"!)
  if (
    /\b(?:has\s+failed|payment\s+(?:has\s+)?failed|transaction\s+(?:has\s+)?(?:failed|been\s+declined|declined|unsuccessful)|was\s+unsuccessful|could\s+not\s+be\s+processed|has\s+been\s+reversed|refund\s+(?:of|for)\s+(?:INR|Rs\.?|₹)|has\s+been\s+refunded)\b/i.test(
      bodyBeforeBalance
    )
  ) {
    return true;
  }

  // Explicit incoming credit / interest / card bill settlement
  if (
    /\bTransaction\s+Type\s*:\s*Credit\b/i.test(bodyBeforeBalance) ||
    /\byour\s+[^\n.]{0,60}\b(?:account|a\/c|acct|card)[^\n.]{0,40}\b(?:has\s+been|is|was)\s+credited\b/i.test(
      bodyBeforeBalance
    ) ||
    /\bcredited\s+(?:to|in(?:to)?)\s+your\s+(?:[^\n.]{0,30}\s+)?(?:account|a\/c|acct|card)\b/i.test(
      bodyBeforeBalance
    ) ||
    /\bpayment\s+(?:of\s+[^\n.]{0,30})?(?:has\s+been\s+)?received\s+(?:on|towards|for)\s+your\s+[^\n.]{0,40}credit\s+card\b/i.test(
      bodyBeforeBalance
    )
  ) {
    return true;
  }

  return false;
};

const isYesBankTransactionAlert = ({ subject = '', sender = '' } = {}) => {
  const subj = String(subject || '').toLowerCase();
  const from = String(sender || '').toLowerCase();

  if (/yes\s*bank\s*[-–—:]?\s*transaction\s*alert/i.test(subj)) {
    return true;
  }

  return (
    from.includes('yes bank') ||
    from.includes('yesbank') ||
    from.includes('yes.bank.in') ||
    from.includes('syes.bank.in')
  );
};

/**
 * Parse a YES BANK transaction alert email into structured pending-import fields.
 * Never grabs the "Avl Bal INR ..." figure as the transaction amount.
 */
const parseYesBankEmail = (subject = '', body = '', snippet = '') => {
  const safeSubject = String(subject || '').trim();
  const safeBody = String(body || '').trim() || String(snippet || '').trim();

  // Strip trailing balance clause so fallback amount regex cannot match Avl Bal.
  const bodyBeforeBalance = stripBalanceClauses(safeBody);

  const amountMatch =
    bodyBeforeBalance.match(
      /(?:INR|Rs\.?|₹)\s*([\d,]+(?:\.\d{1,2})?)\s*(?:has\s+been\s+(?:spent|debited|paid|used|withdrawn)|was\s+(?:spent|debited|paid)|spent|debited|paid)/i
    ) ||
    bodyBeforeBalance.match(
      /(?:spent|debited|paid|transaction\s+of|amount\s+of)\s*(?:INR|Rs\.?|₹)?\s*([\d,]+(?:\.\d{1,2})?)/i
    ) ||
    bodyBeforeBalance.match(/([\d,]+\.\d{2})\s*(?:has\s+been\s+spent|spent\s+on|debited)/i) ||
    bodyBeforeBalance.match(/(?:INR|Rs\.?|₹)\s*([\d,]+(?:\.\d{1,2})?)/i) ||
    safeSubject.match(/(?:INR|Rs\.?|₹)\s*([\d,]+(?:\.\d{1,2})?)/i);

  const amount = amountMatch ? parseAmountValue(amountMatch[1]) : null;

  const merchantMatch =
    bodyBeforeBalance.match(/\bat\s+(.+?)\s+on\s+\d{1,2}[-/]\d{1,2}[-/]\d{2,4}\b/i) ||
    bodyBeforeBalance.match(/\bat\s+([^\n.,;]+?)(?:\s+on\s+|\s+for\s+|\s+via\s+|\s*$)/i) ||
    bodyBeforeBalance.match(/\btowards\s+([^\n.,;]+?)(?:\s+on\s+|\s+for\s+|\s+Ref\b|\s*$)/i) ||
    bodyBeforeBalance.match(/\bto\s+(?:VPA\s+)?([^\n.,;]+?)(?:\s+on\s+|\s+for\s+|\s+Ref\b|\s*$)/i) ||
    safeSubject.match(/\bat\s+([^\n.,;]+)/i);

  const rawMerchant = merchantMatch ? merchantMatch[1].trim() : '';
  let merchant = rawMerchant;
  let paymentHint = null;

  if (/^UPI[_\s/-]+/i.test(merchant)) {
    paymentHint = 'UPI';
    merchant = merchant.replace(/^UPI[_\s/-]+/i, '').trim() || rawMerchant;
  }

  if (!paymentHint) {
    if (/\bUPI\b/i.test(bodyBeforeBalance)) {
      paymentHint = 'UPI';
    } else if (/\bCredit\s+Card\b/i.test(bodyBeforeBalance)) {
      paymentHint = 'CARD';
    } else if (/\bDebit\s+Card\b/i.test(bodyBeforeBalance)) {
      paymentHint = 'DEBIT_CARD';
    }
  }

  if (!merchant && amount) {
    merchant = 'YES BANK Transaction';
  }

  const cardMatch = bodyBeforeBalance.match(
    /(?:card\s+(?:ending\s+(?:with|in)|no\.?\s*x+)|ending\s+(?:with|in))\s*(\d{4})\b/i
  );
  const cardLast4 = cardMatch ? cardMatch[1] : null;

  const transactionDate =
    parseYesBankDate(bodyBeforeBalance) ||
    parseYesBankDate(safeBody) ||
    parseIndianAlertDate(bodyBeforeBalance);

  const noteParts = [safeSubject || 'YES BANK - Transaction Alert'];
  if (cardLast4) noteParts.push(`Card ••${cardLast4}`);
  if (paymentHint) noteParts.push(paymentHint);

  return {
    amount,
    currency: 'INR',
    merchant: merchant || null,
    rawMerchant: rawMerchant || null,
    cardLast4,
    accountLast4: cardLast4,
    paymentHint,
    reference: null,
    transactionDate,
    note: noteParts.join(' · '),
  };
};

const formatNote = ({ base, currency, amount, cardLast4, accountLast4, paymentHint, reference }) => {
  const parts = [base];
  if (currency && currency !== 'INR' && amount) {
    parts.push(`FX: ${currency} ${amount} — update to INR billed amount`);
  }
  if (cardLast4) {
    parts.push(`Card ••${cardLast4}`);
  } else if (accountLast4) {
    parts.push(`Acct ••${accountLast4}`);
  }
  if (paymentHint) {
    parts.push(paymentHint);
  }
  if (reference) {
    parts.push(`Ref ${reference}`);
  }
  return parts.filter(Boolean).join(' · ');
};

/**
 * Parse ICICI Bank transaction alerts (Credit Card INR & FX, NEFT/IMPS, Account/UPI debits).
 */
const parseIciciEmail = (subject = '', body = '', snippet = '', { sender = '' } = {}) => {
  const safeSubject = String(subject || '').trim();
  const safeBody = String(body || '').trim() || String(snippet || '').trim();

  if (isNonExpenseAlert({ subject: safeSubject, body: safeBody, sender })) {
    return null;
  }

  const bodyBeforeBalance = stripBalanceClauses(safeBody);

  // Match explicit spend/transaction/payment currency+amount before any balance text
  const amountMatch =
    bodyBeforeBalance.match(
      /(?:transaction\s+of|NEFT\s+payment\s+of|IMPS\s+payment\s+of|RTGS\s+payment\s+of|payment\s+of|debited\s+(?:with|for|by)|spent\s+(?:of)?|amount\s+of)\s*(INR|Rs\.?|₹|USD|EUR|GBP|AED|SGD|CAD|AUD)\s*([\d,]+(?:\.\d{1,2})?)/i
    ) ||
    bodyBeforeBalance.match(
      /(INR|Rs\.?|₹|USD|EUR|GBP|AED|SGD|CAD|AUD)\s*([\d,]+(?:\.\d{1,2})?)\s*(?:has\s+been\s+(?:spent|debited|paid|used)|was\s+(?:spent|debited|paid)|debited|spent)/i
    ) ||
    safeSubject.match(/(INR|Rs\.?|₹|USD|EUR|GBP)\s*([\d,]+(?:\.\d{1,2})?)/i);

  const amount = amountMatch ? parseAmountValue(amountMatch[2]) : null;
  if (!amount) return null;

  const currency = normalizeCurrency(amountMatch[1]);

  const cardMatch = bodyBeforeBalance.match(
    /(?:Credit|Debit)\s+Card\s+(?:ending\s+(?:with|in)\s+|no\.?\s*)?(?:X+|\*+)?(\d{4})\b/i
  );
  const cardLast4 = cardMatch ? cardMatch[1] : null;

  const acctMatch = !cardLast4
    ? bodyBeforeBalance.match(
        /(?:Savings\s+|Bank\s+)?(?:Account|Acct|A\/c)\s+(?:no\.?\s*)?(?:X+|\*+)?(\d{3,4})\b/i
      )
    : null;
  const accountLast4 = cardLast4 || (acctMatch ? acctMatch[1] : null);

  let rawMerchant = '';
  const infoMatch = bodyBeforeBalance.match(
    /\bInfo\s*:\s*([^\n.;]+?)(?:\.|\s+The\s+Available|\s+Avl|\s+In\s+case|\s*$)/i
  );
  if (infoMatch) {
    rawMerchant = infoMatch[1].trim();
    const upiSegment = rawMerchant.match(/^UPI\/(?:[A-Z0-9]+\/)?(?:\d{6,}\/)?(.+)$/i);
    if (upiSegment) {
      rawMerchant = upiSegment[1].trim();
    }
  } else {
    const mMatch =
      bodyBeforeBalance.match(/\btowards\s+([^\n.;]+?)(?:\s+on\s+|\s+from\s+|\s+via\s+|\s*$)/i) ||
      bodyBeforeBalance.match(/;\s*([^.;]+?)\s+credited\b/i) ||
      bodyBeforeBalance.match(/\bat\s+([^\n.;]+?)(?:\s+on\s+|\s+for\s+|\s*$)/i) ||
      bodyBeforeBalance.match(/\bto\s+(?:VPA\s+)?([^\n.;]+?)(?:\s+on\s+|\s+from\s+|\s+Ref\b|\s*$)/i);
    rawMerchant = mMatch ? mMatch[1].trim() : '';
  }

  let paymentHint = null;
  if (/\bUPI\b/i.test(bodyBeforeBalance) || /^UPI[_\s/-]/i.test(rawMerchant)) {
    paymentHint = 'UPI';
  } else if (/\bCredit\s+Card\b/i.test(bodyBeforeBalance) || /\bCredit\s+Card\b/i.test(safeSubject)) {
    paymentHint = 'CARD';
  } else if (/\bDebit\s+Card\b/i.test(bodyBeforeBalance) || /\bDebit\s+Card\b/i.test(safeSubject)) {
    paymentHint = 'DEBIT_CARD';
  } else if (/\b(?:NEFT|IMPS|RTGS|Fund\s+Transfer)\b/i.test(`${safeSubject} ${bodyBeforeBalance}`)) {
    paymentHint = 'BANK_TRANSFER';
  }

  const merchant = cleanMerchantName(rawMerchant) || 'ICICI Bank Transaction';

  const refMatch = bodyBeforeBalance.match(
    /(?:Transaction\s+ID|Ref(?:erence)?\s*(?:No\.?|ID)?|UTR)\s*(?:is|:)?\s*([A-Z0-9]{6,30})\b/i
  );
  const reference = refMatch ? refMatch[1] : null;

  const transactionDate =
    parseIndianAlertDate(bodyBeforeBalance) || parseIndianAlertDate(safeBody);

  return {
    amount,
    currency,
    merchant,
    rawMerchant: rawMerchant || null,
    cardLast4,
    accountLast4,
    paymentHint,
    reference,
    transactionDate,
    note: formatNote({
      base: safeSubject || 'ICICI Bank - Transaction Alert',
      currency,
      amount,
      cardLast4,
      accountLast4,
      paymentHint,
      reference,
    }),
  };
};

/**
 * Parse Amazon Pay India payment confirmation alerts.
 */
const parseAmazonPayEmail = (subject = '', body = '', snippet = '', { sender = '' } = {}) => {
  const safeSubject = String(subject || '').trim();
  const safeBody = String(body || '').trim() || String(snippet || '').trim();

  if (isNonExpenseAlert({ subject: safeSubject, body: safeBody, sender })) {
    return null;
  }

  let amount = null;
  let rawMerchant = '';

  // Pattern 1: "Your payment of ₹ 137.69 to Zomato Limited was successful"
  const merchantPaySubject = safeSubject.match(
    /Your\s+payment\s+of\s*(?:₹|Rs\.?|INR)\s*([\d,]+(?:\.\d{1,2})?)\s+to\s+(.+?)\s+(?:was|is)\s+(?:successful|approved|completed)/i
  );
  if (merchantPaySubject) {
    amount = parseAmountValue(merchantPaySubject[1]);
    rawMerchant = merchantPaySubject[2].trim();
  }

  // Pattern 2: "Rs 406.00 was paid on Amazon.in"
  if (!amount) {
    const paidOnSubject = safeSubject.match(
      /(?:₹|Rs\.?|INR)\s*([\d,]+(?:\.\d{1,2})?)\s+was\s+paid\s+(?:on|at|to)\s+(.+?)\s*$/i
    );
    if (paidOnSubject) {
      amount = parseAmountValue(paidOnSubject[1]);
      rawMerchant = paidOnSubject[2].trim();
    }
  }

  // Pattern 3: "Your Electricity bill payment for Rs.974.00 is successful"
  if (!amount) {
    const billPaySubject = safeSubject.match(
      /Your\s+(.+?\bbill|\b[A-Za-z\s]{2,30}?recharge)\s+payment\s+(?:of|for)\s*(?:₹|Rs\.?|INR)\s*([\d,]+(?:\.\d{1,2})?)\s+(?:was|is)\s+(?:successful|approved|completed)/i
    );
    if (billPaySubject) {
      amount = parseAmountValue(billPaySubject[2]);
      rawMerchant = billPaySubject[1].trim();
    }
  }

  // Pattern 4: Fallback to body for approved Amazon Pay alerts
  if (!amount && /\b(?:payment\s+(?:was\s+successful|is\s+approved)|paid\s+using\s+Amazon\s+Pay)\b/i.test(safeBody)) {
    const bodyAmt = safeBody.match(/Amount\s*:\s*(?:₹|Rs\.?|INR)\s*([\d,]+(?:\.\d{1,2})?)/i);
    if (bodyAmt) {
      amount = parseAmountValue(bodyAmt[1]);
    }
    const bodyMerch = safeBody.match(/Your\s+payment\s+to\s+(.+?)\s+(?:is\s+Approved|was\s+successful)/i);
    if (bodyMerch) {
      rawMerchant = bodyMerch[1].trim();
    }
  }

  if (!amount) return null;

  let paymentHint = 'WALLET';
  if (/\bUPI\b/i.test(safeBody)) {
    paymentHint = 'UPI';
  } else if (/\bCredit\s+Card\b/i.test(safeBody)) {
    paymentHint = 'CARD';
  } else if (/\bDebit\s+Card\b/i.test(safeBody)) {
    paymentHint = 'DEBIT_CARD';
  } else if (/\bAmazon\s+Pay\s+Balance\b/i.test(safeBody)) {
    paymentHint = 'WALLET';
  }

  const merchant = cleanMerchantName(rawMerchant) || 'Amazon Pay Transaction';
  const transactionDate = parseIndianAlertDate(safeBody);

  const orderMatch = safeBody.match(/Order\s+Id\s*:\s*([A-Z0-9-]{6,30})/i);
  const reference = orderMatch ? orderMatch[1] : null;

  return {
    amount,
    currency: 'INR',
    merchant,
    rawMerchant: rawMerchant || null,
    cardLast4: null,
    accountLast4: null,
    paymentHint,
    reference,
    transactionDate,
    note: formatNote({
      base: safeSubject || 'Amazon Pay Payment',
      currency: 'INR',
      amount,
      paymentHint,
      reference,
    }),
  };
};

/**
 * Parse HDFC Bank InstaAlerts (Credit Card, Debit Card, UPI, NetBanking).
 */
const parseHdfcEmail = (subject = '', body = '', snippet = '', { sender = '' } = {}) => {
  const safeSubject = String(subject || '').trim();
  const safeBody = String(body || '').trim() || String(snippet || '').trim();

  if (isNonExpenseAlert({ subject: safeSubject, body: safeBody, sender })) {
    return null;
  }

  const bodyBeforeBalance = stripBalanceClauses(safeBody);

  const amountMatch =
    bodyBeforeBalance.match(
      /(INR|Rs\.?|₹|USD|EUR|GBP|AED|SGD)\s*([\d,]+(?:\.\d{1,2})?)\s*(?:has\s+been\s+(?:debited|spent|used|paid|withdrawn)|is\s+debited|was\s+(?:spent|debited))/i
    ) ||
    bodyBeforeBalance.match(
      /(?:debited\s+(?:by|for|with)|spent\s+(?:of)?|transaction\s+of|payment\s+of)\s*(INR|Rs\.?|₹|USD|EUR|GBP)\s*([\d,]+(?:\.\d{1,2})?)/i
    );

  const amount = amountMatch ? parseAmountValue(amountMatch[2]) : null;
  if (!amount) return null;

  const currency = normalizeCurrency(amountMatch[1]);

  const cardMatch = bodyBeforeBalance.match(
    /(?:Credit|Debit)\s+Card\s+(?:ending\s+(?:with\s+|in\s+)?|no\.?\s*)?(?:X+|\*+)?(\d{4})\b/i
  );
  const cardLast4 = cardMatch ? cardMatch[1] : null;

  const acctMatch = !cardLast4
    ? bodyBeforeBalance.match(/(?:account|a\/c|acct)\s+(?:ending\s+)?(?:\*+|X+)?(\d{4})\b/i)
    : null;
  const accountLast4 = cardLast4 || (acctMatch ? acctMatch[1] : null);

  const merchantMatch =
    bodyBeforeBalance.match(/\btowards\s+([^\n.;]+?)(?:\s+on\s+\d|\s+at\s+\d|\s+via\s+|\s*$)/i) ||
    bodyBeforeBalance.match(/\bat\s+([^\n.;]+?)(?:\s+on\s+\d|\s+for\s+|\s*$)/i) ||
    bodyBeforeBalance.match(/\bto\s+(?:VPA\s+)?([^\n.;]+?)(?:\s+on\s+\d|\s+Ref\b|\s*$)/i);

  const rawMerchant = merchantMatch ? merchantMatch[1].trim() : '';
  const merchant = cleanMerchantName(rawMerchant) || 'HDFC Bank Transaction';

  let paymentHint = null;
  if (/\bUPI\b|\bVPA\b/i.test(bodyBeforeBalance)) {
    paymentHint = 'UPI';
  } else if (/\bCredit\s+Card\b/i.test(`${safeSubject} ${bodyBeforeBalance}`)) {
    paymentHint = 'CARD';
  } else if (/\bDebit\s+Card\b/i.test(`${safeSubject} ${bodyBeforeBalance}`)) {
    paymentHint = 'DEBIT_CARD';
  } else if (/\b(?:NEFT|IMPS|RTGS|NetBanking)\b/i.test(bodyBeforeBalance)) {
    paymentHint = 'BANK_TRANSFER';
  }

  const refMatch = bodyBeforeBalance.match(
    /(?:Ref(?:erence)?\s*(?:No\.?|Number|ID)?|UTR)\s*(?:is|:)?\s*([A-Z0-9]{6,30})\b/i
  );
  const reference = refMatch ? refMatch[1] : null;

  const transactionDate =
    parseIndianAlertDate(bodyBeforeBalance) || parseIndianAlertDate(safeBody);

  return {
    amount,
    currency,
    merchant,
    rawMerchant: rawMerchant || null,
    cardLast4,
    accountLast4,
    paymentHint,
    reference,
    transactionDate,
    note: formatNote({
      base: safeSubject || 'HDFC Bank - Transaction Alert',
      currency,
      amount,
      cardLast4,
      accountLast4,
      paymentHint,
      reference,
    }),
  };
};

/**
 * Parse Axis Bank Credit Card / Account transaction alerts (including tabular HTML alerts).
 */
const parseAxisEmail = (subject = '', body = '', snippet = '', { sender = '' } = {}) => {
  const safeSubject = String(subject || '').trim();
  const safeBody = String(body || '').trim() || String(snippet || '').trim();

  if (isNonExpenseAlert({ subject: safeSubject, body: safeBody, sender })) {
    return null;
  }

  const bodyBeforeBalance = stripBalanceClauses(safeBody);

  const amountMatch =
    bodyBeforeBalance.match(
      /Transaction\s+Amount\s*:?\s*(INR|Rs\.?|₹|USD|EUR|GBP|AED|SGD)\s*([\d,]+(?:\.\d{1,2})?)/i
    ) ||
    safeSubject.match(/(INR|Rs\.?|₹|USD|EUR|GBP)\s*([\d,]+(?:\.\d{1,2})?)\s*(?:was\s+)?(?:spent|debited)/i) ||
    bodyBeforeBalance.match(
      /(INR|Rs\.?|₹|USD|EUR|GBP)\s*([\d,]+(?:\.\d{1,2})?)\s*(?:was\s+|has\s+been\s+)?(?:spent|debited)/i
    );

  const amount = amountMatch ? parseAmountValue(amountMatch[2]) : null;
  if (!amount) return null;

  const currency = normalizeCurrency(amountMatch[1]);

  const cardMatch =
    `${safeSubject} ${bodyBeforeBalance}`.match(
      /(?:Credit|Debit)\s+Card\s+(?:no\.?\s*|ending\s+(?:with\s+|in\s+)?)?:?\s*(?:X+|\*+)?(\d{4})\b/i
    ) ||
    safeSubject.match(/card\s+no\.?\s*(?:X+|\*+)?(\d{4})\b/i);
  const cardLast4 = cardMatch ? cardMatch[1] : null;

  const acctMatch = !cardLast4
    ? bodyBeforeBalance.match(/(?:Account|A\/c)\s+(?:no\.?\s*)?:?\s*(?:X+|\*+)?(\d{4})\b/i)
    : null;
  const accountLast4 = cardLast4 || (acctMatch ? acctMatch[1] : null);

  const merchantMatch =
    bodyBeforeBalance.match(
      /Merchant\s+Name\s*:?\s*(.+?)(?:\s+(?:Axis\s+Bank|Card\s+No|Date\s*&?\s*Time|Available|Avl|Location|Transaction)\b|\s*$)/i
    ) ||
    bodyBeforeBalance.match(/\bat\s+([^\n.;]+?)(?:\s+on\s+\d|\s+for\s+|\s*$)/i) ||
    bodyBeforeBalance.match(/\bto\s+([^\n.;]+?)(?:\s+on\s+\d|\s+Ref\b|\s*$)/i);

  const rawMerchant = merchantMatch ? merchantMatch[1].trim() : '';
  const merchant = cleanMerchantName(rawMerchant) || 'Axis Bank Transaction';

  let paymentHint = null;
  if (/\bUPI\b/i.test(bodyBeforeBalance)) {
    paymentHint = 'UPI';
  } else if (/\bCredit\s+Card\b/i.test(`${safeSubject} ${bodyBeforeBalance}`)) {
    paymentHint = 'CARD';
  } else if (/\bDebit\s+Card\b/i.test(`${safeSubject} ${bodyBeforeBalance}`)) {
    paymentHint = 'DEBIT_CARD';
  } else if (/\b(?:NEFT|IMPS|RTGS)\b/i.test(bodyBeforeBalance)) {
    paymentHint = 'BANK_TRANSFER';
  }

  const transactionDate =
    parseIndianAlertDate(bodyBeforeBalance) || parseIndianAlertDate(safeBody);

  return {
    amount,
    currency,
    merchant,
    rawMerchant: rawMerchant || null,
    cardLast4,
    accountLast4,
    paymentHint,
    reference: null,
    transactionDate,
    note: formatNote({
      base: safeSubject || 'Axis Bank - Transaction Alert',
      currency,
      amount,
      cardLast4,
      accountLast4,
      paymentHint,
    }),
  };
};

/**
 * Parse SBI (CBS, YONO, SBI Card) debit / transfer alerts.
 */
const parseSbiEmail = (subject = '', body = '', snippet = '', { sender = '' } = {}) => {
  const safeSubject = String(subject || '').trim();
  const safeBody = String(body || '').trim() || String(snippet || '').trim();

  if (isNonExpenseAlert({ subject: safeSubject, body: safeBody, sender })) {
    return null;
  }

  const bodyBeforeBalance = stripBalanceClauses(safeBody);

  const amountMatch =
    bodyBeforeBalance.match(
      /\bDebited\s+(?:with\s+|for\s+|by\s+)?(INR|Rs\.?|₹|USD|EUR|GBP)\s*([\d,]+(?:\.\d{1,2})?)/i
    ) ||
    bodyBeforeBalance.match(
      /(?:spent|used\s+for|transaction\s+of|paid)\s+(?:of\s+)?(INR|Rs\.?|₹|USD|EUR|GBP)\s*([\d,]+(?:\.\d{1,2})?)/i
    ) ||
    bodyBeforeBalance.match(
      /(INR|Rs\.?|₹|USD|EUR|GBP)\s*([\d,]+(?:\.\d{1,2})?)\s*(?:has\s+been\s+)?(?:debited|spent|paid)/i
    );

  const amount = amountMatch ? parseAmountValue(amountMatch[2]) : null;
  if (!amount) return null;

  const currency = normalizeCurrency(amountMatch[1]);

  const cardMatch = bodyBeforeBalance.match(
    /(?:SBI\s+)?(?:Credit|Debit)\s+Card\s+(?:ending\s+(?:with\s+|in\s+)?|no\.?\s*)?(?:X+|\*+)?(\d{4})\b/i
  );
  const cardLast4 = cardMatch ? cardMatch[1] : null;

  const acctMatch = !cardLast4
    ? bodyBeforeBalance.match(/(?:A\/C|Ac|Acct|Account)\s+(?:no\.?\s*)?(?:X+|\*+)?\d*?(\d{4})\b/i)
    : null;
  const accountLast4 = cardLast4 || (acctMatch ? acctMatch[1] : null);

  const merchantMatch =
    bodyBeforeBalance.match(/Transferred\s+to\s+([^.\n]+?)(?:\s+Avl|\s+Ref|\s*\.|$)/i) ||
    bodyBeforeBalance.match(/for\s+transfer\s+to\s+(.+?)(?:\s+Ac\s+|\s+dt\s+|\s+Ref|\s*\.|$)/i) ||
    bodyBeforeBalance.match(/\bat\s+([^\n.;]+?)(?:\s+on\s+|\s+dt\s+|\s*$)/i) ||
    bodyBeforeBalance.match(/\btrf\s+to\s+([^\n.;]+?)(?:\s+Refno|\s+Ref|\s*\.|$)/i) ||
    bodyBeforeBalance.match(/\bto\s+([^\n.;]+?)(?:\s+on\s+|\s+dt\s+|\s+Ref|\s*\.|$)/i);

  const rawMerchant = merchantMatch ? merchantMatch[1].trim() : '';
  const merchant = cleanMerchantName(rawMerchant) || 'SBI Transaction';

  let paymentHint = null;
  if (/\bUPI\b/i.test(bodyBeforeBalance)) {
    paymentHint = 'UPI';
  } else if (/\bCredit\s+Card\b/i.test(`${safeSubject} ${bodyBeforeBalance}`) || /sbicard/i.test(sender)) {
    paymentHint = 'CARD';
  } else if (/\bDebit\s+Card\b|\bATM\b/i.test(bodyBeforeBalance)) {
    paymentHint = 'DEBIT_CARD';
  } else if (/\b(?:transfer|transferred|NEFT|IMPS|RTGS|debited)\b/i.test(bodyBeforeBalance)) {
    paymentHint = 'BANK_TRANSFER';
  }

  const refMatch = bodyBeforeBalance.match(/\bRef(?:no|erence)?\s*:?\s*([A-Z0-9]{6,30})\b/i);
  const reference = refMatch ? refMatch[1] : null;

  const transactionDate =
    parseIndianAlertDate(bodyBeforeBalance) || parseIndianAlertDate(safeBody);

  return {
    amount,
    currency,
    merchant,
    rawMerchant: rawMerchant || null,
    cardLast4,
    accountLast4,
    paymentHint,
    reference,
    transactionDate,
    note: formatNote({
      base: safeSubject || 'SBI - Transaction Alert',
      currency,
      amount,
      cardLast4,
      accountLast4,
      paymentHint,
      reference,
    }),
  };
};

/**
 * Parse Union Bank of India structured transaction alerts.
 */
const parseUnionBankEmail = (subject = '', body = '', snippet = '', { sender = '' } = {}) => {
  const safeSubject = String(subject || '').trim();
  const safeBody = String(body || '').trim() || String(snippet || '').trim();

  if (isNonExpenseAlert({ subject: safeSubject, body: safeBody, sender })) {
    return null;
  }

  const bodyBeforeBalance = stripBalanceClauses(safeBody);

  // Must explicitly be a debit/spend
  const isDebit =
    /\bTransaction\s+Type\s*:\s*Debit\b/i.test(bodyBeforeBalance) ||
    /\b(?:debited|spent|paid)\b/i.test(bodyBeforeBalance);
  if (!isDebit) return null;

  const amountMatch =
    bodyBeforeBalance.match(
      /Transaction\s+Amount\s*:?\s*(INR|Rs\.?|₹|USD|EUR|GBP)\s*([\d,]+(?:\.\d{1,2})?)/i
    ) ||
    bodyBeforeBalance.match(/(INR|Rs\.?|₹)\s*([\d,]+(?:\.\d{1,2})?)/i);

  const amount = amountMatch ? parseAmountValue(amountMatch[2]) : null;
  if (!amount) return null;

  const currency = normalizeCurrency(amountMatch[1]);

  const merchantMatch =
    bodyBeforeBalance.match(
      /Recipient\s*\/\s*Payee\s+Details\s*:?\s*(.+?)(?:\s+If\s+you\s+have|\s+Safe\s+Banking|\s+\d+\.\s+|\s*$)/i
    ) ||
    bodyBeforeBalance.match(/\bat\s+([^\n.;]+?)(?:\s+on\s+|\s*$)/i);

  const rawMerchant = merchantMatch ? merchantMatch[1].trim() : '';
  const merchant = cleanMerchantName(rawMerchant) || 'Union Bank Transaction';

  const channelMatch = bodyBeforeBalance.match(
    /Channel\s*:?\s*([A-Za-z0-9 _-]+?)(?:\s+\d+\.\s+|\s+Recipient|\s*$)/i
  );
  const rawChannel = channelMatch ? channelMatch[1].trim().toUpperCase() : '';

  let paymentHint = null;
  if (rawChannel.includes('UPI') || /\bUPI\b/i.test(bodyBeforeBalance)) {
    paymentHint = 'UPI';
  } else if (rawChannel.includes('DEBIT') || rawChannel.includes('ATM')) {
    paymentHint = 'DEBIT_CARD';
  } else if (
    rawChannel.includes('CREDIT') ||
    rawChannel.includes('POS') ||
    rawChannel.includes('ECOM') ||
    /creditcard/i.test(sender)
  ) {
    paymentHint = 'CARD';
  } else if (/(?:NEFT|IMPS|RTGS)/i.test(rawChannel)) {
    paymentHint = 'BANK_TRANSFER';
  }

  const refMatch = bodyBeforeBalance.match(/Transaction\s+ID\/RRN\s*:?\s*([A-Z0-9]{6,30})/i);
  const reference = refMatch ? refMatch[1] : null;

  const cardMatch = bodyBeforeBalance.match(/(?:Card|Account)\s+(?:ending\s+|no\.?\s*)?(?:X+|\*+)?(\d{4})\b/i);
  const cardLast4 = cardMatch ? cardMatch[1] : null;

  const transactionDate =
    parseIndianAlertDate(bodyBeforeBalance) || parseIndianAlertDate(safeBody);

  return {
    amount,
    currency,
    merchant,
    rawMerchant: rawMerchant || null,
    cardLast4,
    accountLast4: cardLast4,
    paymentHint,
    reference,
    transactionDate,
    note: formatNote({
      base: safeSubject || 'Union Bank - Transaction Alert',
      currency,
      amount,
      cardLast4,
      paymentHint,
      reference,
    }),
  };
};

const GENERIC_BANK_DOMAINS = [
  { pattern: /kotak\.(?:bank\.in|com)/i, label: 'Kotak Bank' },
  { pattern: /idfcfirstbank\.com/i, label: 'IDFC FIRST Bank' },
  { pattern: /indusind\.com/i, label: 'IndusInd Bank' },
  { pattern: /federalbank\.co\.in/i, label: 'Federal Bank' },
  { pattern: /rblbank\.com/i, label: 'RBL Bank' },
  { pattern: /bobcard\.co\.in/i, label: 'BOBCARD' },
  { pattern: /getonecard\.app/i, label: 'OneCard' },
  { pattern: /hsbc\.co\.in/i, label: 'HSBC' },
  { pattern: /sc\.com/i, label: 'Standard Chartered' },
  { pattern: /aubank\.in/i, label: 'AU Bank' },
  { pattern: /canarabank\.com/i, label: 'Canara Bank' },
  { pattern: /bankofbaroda\.in/i, label: 'Bank of Baroda' },
  { pattern: /pnb\.co\.in/i, label: 'PNB' },
];

const detectGenericBankLabel = (sender = '') => {
  for (const entry of GENERIC_BANK_DOMAINS) {
    if (entry.pattern.test(sender)) return entry.label;
  }
  return 'Bank';
};

/**
 * Generic fallback parser for debit/spend transaction alerts from other major Indian banks.
 * Requires an explicit spend/debit verb so non-transaction bank emails are ignored.
 */
const parseGenericBankEmail = (subject = '', body = '', snippet = '', { sender = '' } = {}) => {
  const safeSubject = String(subject || '').trim();
  const safeBody = String(body || '').trim() || String(snippet || '').trim();

  if (isNonExpenseAlert({ subject: safeSubject, body: safeBody, sender })) {
    return null;
  }

  const bodyBeforeBalance = stripBalanceClauses(safeBody);

  const amountMatch =
    bodyBeforeBalance.match(
      /(INR|Rs\.?|₹|USD|EUR|GBP|AED|SGD)\s*([\d,]+(?:\.\d{1,2})?)\s*(?:has\s+been\s+(?:spent|debited|paid|used|withdrawn)|was\s+(?:spent|debited|paid)|spent|debited|paid)/i
    ) ||
    bodyBeforeBalance.match(
      /(?:spent|debited\s+(?:by|for|with)?|paid|transaction\s+of|amount\s+of|charged\s+(?:for)?)\s*(INR|Rs\.?|₹|USD|EUR|GBP|AED|SGD)\s*([\d,]+(?:\.\d{1,2})?)/i
    ) ||
    safeSubject.match(
      /(INR|Rs\.?|₹|USD|EUR|GBP)\s*([\d,]+(?:\.\d{1,2})?)\s*(?:was\s+)?(?:spent|debited|paid)/i
    );

  const amount = amountMatch ? parseAmountValue(amountMatch[2]) : null;
  if (!amount) return null;

  const currency = normalizeCurrency(amountMatch[1]);
  const bankLabel = detectGenericBankLabel(sender);

  const cardMatch = `${safeSubject} ${bodyBeforeBalance}`.match(
    /(?:Credit|Debit)\s+Card\s+(?:ending\s+(?:with\s+|in\s+)?|no\.?\s*)?(?:X+|\*+)?(\d{4})\b/i
  );
  const cardLast4 = cardMatch ? cardMatch[1] : null;

  const acctMatch = !cardLast4
    ? bodyBeforeBalance.match(/(?:Account|Acct|A\/c)\s+(?:no\.?\s*)?(?:X+|\*+)?(\d{4})\b/i)
    : null;
  const accountLast4 = cardLast4 || (acctMatch ? acctMatch[1] : null);

  const merchantMatch =
    bodyBeforeBalance.match(/\bat\s+([^\n.;]+?)(?:\s+on\s+|\s+for\s+|\s+via\s+|\s*$)/i) ||
    bodyBeforeBalance.match(/\btowards\s+([^\n.;]+?)(?:\s+on\s+|\s+for\s+|\s+Ref\b|\s*$)/i) ||
    bodyBeforeBalance.match(/\bInfo\s*:\s*([^\n.;]+)/i) ||
    bodyBeforeBalance.match(/\bto\s+(?:VPA\s+)?([^\n.;]+?)(?:\s+on\s+|\s+for\s+|\s+Ref\b|\s*$)/i);

  const rawMerchant = merchantMatch ? merchantMatch[1].trim() : '';
  const merchant = cleanMerchantName(rawMerchant) || `${bankLabel} Transaction`;

  let paymentHint = null;
  if (/\bUPI\b|\bVPA\b/i.test(bodyBeforeBalance)) {
    paymentHint = 'UPI';
  } else if (/\bCredit\s+Card\b/i.test(`${safeSubject} ${bodyBeforeBalance}`)) {
    paymentHint = 'CARD';
  } else if (/\bDebit\s+Card\b/i.test(`${safeSubject} ${bodyBeforeBalance}`)) {
    paymentHint = 'DEBIT_CARD';
  } else if (/\b(?:NEFT|IMPS|RTGS|Fund\s+Transfer)\b/i.test(`${safeSubject} ${bodyBeforeBalance}`)) {
    paymentHint = 'BANK_TRANSFER';
  }

  const refMatch = bodyBeforeBalance.match(
    /(?:Transaction\s+ID|Ref(?:erence)?\s*(?:No\.?|ID)?|UTR)\s*(?:is|:)?\s*([A-Z0-9]{6,30})\b/i
  );
  const reference = refMatch ? refMatch[1] : null;

  const transactionDate =
    parseIndianAlertDate(bodyBeforeBalance) || parseIndianAlertDate(safeBody);

  return {
    amount,
    currency,
    merchant,
    rawMerchant: rawMerchant || null,
    cardLast4,
    accountLast4,
    paymentHint,
    reference,
    transactionDate,
    note: formatNote({
      base: safeSubject || `${bankLabel} - Transaction Alert`,
      currency,
      amount,
      cardLast4,
      accountLast4,
      paymentHint,
      reference,
    }),
  };
};

/**
 * Ordered registry of supported bank & payment email alert providers.
 */
const GMAIL_PROVIDERS = Object.freeze([
  {
    id: 'yesbank',
    source: 'GMAIL_YESBANK',
    label: GMAIL_SOURCE_LABELS.GMAIL_YESBANK,
    match: ({ subject, sender }) => isYesBankTransactionAlert({ subject, sender }),
    parse: (subject, body, snippet, ctx) => {
      if (isNonExpenseAlert({ subject, body, sender: ctx?.sender })) return null;
      const parsed = parseYesBankEmail(subject, body, snippet);
      return parsed?.amount && parsed.amount > 0 ? parsed : null;
    },
  },
  {
    id: 'icici',
    source: 'GMAIL_ICICI',
    label: GMAIL_SOURCE_LABELS.GMAIL_ICICI,
    match: ({ sender = '' }) => /icici\.bank\.in|icicibank\.com/i.test(sender),
    parse: parseIciciEmail,
  },
  {
    id: 'amazonpay',
    source: 'GMAIL_AMAZONPAY',
    label: GMAIL_SOURCE_LABELS.GMAIL_AMAZONPAY,
    match: ({ sender = '' }) => /amazonpay\.in|amazon\s+pay/i.test(sender),
    parse: parseAmazonPayEmail,
  },
  {
    id: 'hdfc',
    source: 'GMAIL_HDFC',
    label: GMAIL_SOURCE_LABELS.GMAIL_HDFC,
    match: ({ sender = '' }) => /hdfcbank\.(?:bank\.in|net|com)|hdfc\.bank\.in/i.test(sender),
    parse: parseHdfcEmail,
  },
  {
    id: 'axis',
    source: 'GMAIL_AXIS',
    label: GMAIL_SOURCE_LABELS.GMAIL_AXIS,
    match: ({ sender = '' }) => /axis\.bank\.in|axisbank\.com/i.test(sender),
    parse: parseAxisEmail,
  },
  {
    id: 'sbi',
    source: 'GMAIL_SBI',
    label: GMAIL_SOURCE_LABELS.GMAIL_SBI,
    match: ({ sender = '' }) => /alerts\.sbi\.co\.in|sbi\.co\.in|sbi\.bank\.in|sbicard\.com/i.test(sender),
    parse: parseSbiEmail,
  },
  {
    id: 'unionbank',
    source: 'GMAIL_UNIONBANK',
    label: GMAIL_SOURCE_LABELS.GMAIL_UNIONBANK,
    match: ({ sender = '', subject = '' }) =>
      /ubicreditcard\.in|unionbankofindia\.(?:bank\.in|co\.in)/i.test(sender) ||
      /union\s+bank\s+of\s+india/i.test(subject),
    parse: parseUnionBankEmail,
  },
  {
    id: 'generic_bank',
    source: 'GMAIL_BANK',
    label: GMAIL_SOURCE_LABELS.GMAIL_BANK,
    match: ({ sender = '' }) => GENERIC_BANK_DOMAINS.some((d) => d.pattern.test(sender)),
    parse: parseGenericBankEmail,
  },
]);

/**
 * Build the list of Gmail inbox search queries to cover all configured banks & Amazon Pay.
 */
const buildInboxAlertQueries = () => [
  { id: 'yesbank', query: YES_BANK_INBOX_QUERY, maxResults: 500 },
  { id: 'icici', query: ICICI_INBOX_QUERY, maxResults: 250 },
  { id: 'amazonpay', query: AMAZON_PAY_INBOX_QUERY, maxResults: 250 },
  { id: 'other_banks', query: OTHER_BANKS_INBOX_QUERY, maxResults: 250 },
];

/**
 * Match and parse any supported bank or payment provider email into a normalized
 * PendingImport payload. Returns `null` when the email is unsupported, non-expense
 * (credit/statement/failed/refund), or lacks a valid positive amount.
 */
const parseBankTransactionEmail = ({ subject = '', sender = '', body = '', snippet = '' } = {}) => {
  const provider = GMAIL_PROVIDERS.find((p) => p.match({ subject, sender }));
  if (!provider) return null;

  const parsed = provider.parse(subject, body, snippet, { sender });
  if (!parsed || !parsed.amount || parsed.amount <= 0) {
    return null;
  }

  return {
    ...parsed,
    source: provider.source,
    providerId: provider.id,
    providerLabel: provider.label,
  };
};

/**
 * Paginate through Gmail `users.messages.list` to collect all matching message stubs,
 * capped safely at `maxTotal` (default 500).
 */
const listAllMatchingMessageIds = async (gmail, q, maxTotal = 500) => {
  const collected = [];
  let pageToken;

  while (collected.length < maxTotal) {
    const remaining = maxTotal - collected.length;
    const response = await gmail.users.messages.list({
      userId: 'me',
      q,
      maxResults: Math.min(100, remaining),
      ...(pageToken ? { pageToken } : {}),
    });

    const batch = response?.data?.messages || [];
    for (const item of batch) {
      if (item?.id) {
        collected.push(item);
        if (collected.length >= maxTotal) break;
      }
    }

    pageToken = response?.data?.nextPageToken;
    if (!pageToken || batch.length === 0) break;
  }

  return collected;
};

module.exports = {
  YES_BANK_INBOX_QUERY,
  ICICI_INBOX_QUERY,
  AMAZON_PAY_INBOX_QUERY,
  OTHER_BANKS_INBOX_QUERY,
  GMAIL_SOURCE_LABELS,
  GMAIL_PROVIDERS,
  buildInboxAlertQueries,
  getHeader,
  decodeBase64Url,
  stripHtmlToText,
  stripBalanceClauses,
  extractEmailBody,
  isNonExpenseAlert,
  isYesBankTransactionAlert,
  parseYesBankDate,
  parseIndianAlertDate,
  cleanMerchantName,
  parseYesBankEmail,
  parseIciciEmail,
  parseAmazonPayEmail,
  parseHdfcEmail,
  parseAxisEmail,
  parseSbiEmail,
  parseUnionBankEmail,
  parseGenericBankEmail,
  parseBankTransactionEmail,
  listAllMatchingMessageIds,
};
