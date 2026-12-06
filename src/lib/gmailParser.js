'use strict';

/**
 * Pure, zero-dependency Gmail message decoding and YES BANK alert parsing helpers.
 * Designed to be unit-tested offline against real YES BANK alert samples.
 */

const YES_BANK_INBOX_QUERY = 'in:inbox subject:"YES BANK - Transaction Alert"';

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
 * Parse a DD-MM-YYYY (with optional HH:MM[:SS] am/pm) timestamp in IST (+05:30).
 */
const parseYesBankDate = (text = '') => {
  const match = text.match(
    /\bon\s+(\d{2})[-/](\d{2})[-/](\d{4})(?:\s+at\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?)?/i
  );
  if (!match) return null;

  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 2000 || year > 2100) {
    return null;
  }

  let hours = match[4] !== undefined ? Number(match[4]) : 12;
  const minutes = match[5] !== undefined ? Number(match[5]) : 0;
  const seconds = match[6] !== undefined ? Number(match[6]) : 0;
  const meridiem = match[7] ? match[7].toLowerCase() : null;

  if (meridiem === 'pm' && hours < 12) hours += 12;
  if (meridiem === 'am' && hours === 12) hours = 0;

  const pad = (n) => String(n).padStart(2, '0');
  const iso = `${year}-${pad(month)}-${pad(day)}T${pad(hours)}:${pad(minutes)}:${pad(seconds)}+05:30`;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

/**
 * Parse a YES BANK transaction alert email into structured pending-import fields.
 * Never grabs the "Avl Bal INR ..." figure as the transaction amount.
 */
const parseYesBankEmail = (subject = '', body = '', snippet = '') => {
  const safeSubject = String(subject || '').trim();
  const safeBody = String(body || '').trim() || String(snippet || '').trim();

  // Strip trailing balance clause so fallback amount regex cannot match Avl Bal.
  const bodyBeforeBalance = safeBody.split(/\b(?:Avl\.?\s*Bal|Available\s+(?:Bal|Balance|Credit\s+Limit))\b/i)[0] || safeBody;

  let amountMatch =
    bodyBeforeBalance.match(
      /(?:INR|Rs\.?|₹)\s*([\d,]+(?:\.\d{1,2})?)\s*(?:has\s+been\s+(?:spent|debited|paid|used|withdrawn)|was\s+(?:spent|debited|paid)|spent|debited|paid)/i
    ) ||
    bodyBeforeBalance.match(
      /(?:spent|debited|paid|transaction\s+of|amount\s+of)\s*(?:INR|Rs\.?|₹)?\s*([\d,]+(?:\.\d{1,2})?)/i
    ) ||
    bodyBeforeBalance.match(/([\d,]+\.\d{2})\s*(?:has\s+been\s+spent|spent\s+on|debited)/i) ||
    bodyBeforeBalance.match(/(?:INR|Rs\.?|₹)\s*([\d,]+(?:\.\d{1,2})?)/i) ||
    safeSubject.match(/(?:INR|Rs\.?|₹)\s*([\d,]+(?:\.\d{1,2})?)/i);

  let amount = null;
  if (amountMatch) {
    const parsedNum = parseFloat(amountMatch[1].replace(/,/g, ''));
    if (Number.isFinite(parsedNum) && parsedNum > 0) {
      amount = parsedNum;
    }
  }

  let merchantMatch =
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

  const transactionDate = parseYesBankDate(bodyBeforeBalance) || parseYesBankDate(safeBody);

  const noteParts = [safeSubject || 'YES BANK - Transaction Alert'];
  if (cardLast4) noteParts.push(`Card ••${cardLast4}`);
  if (paymentHint) noteParts.push(paymentHint);

  return {
    amount,
    merchant: merchant || null,
    rawMerchant: rawMerchant || null,
    cardLast4,
    paymentHint,
    transactionDate,
    note: noteParts.join(' · '),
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
  getHeader,
  decodeBase64Url,
  stripHtmlToText,
  extractEmailBody,
  isYesBankTransactionAlert,
  parseYesBankDate,
  parseYesBankEmail,
  listAllMatchingMessageIds,
};
