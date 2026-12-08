'use strict';

/**
 * Step 9 — Quick Natural-Language Entry Parser.
 *
 * Parses Indian natural-language phrases like:
 *   "450 lunch swiggy hdfc"
 *   "₹1,250.50 groceries @blinkit yesterday upi"
 *   "save 15000 nifty sip sbi"
 * Pure, deterministic, timezone-invariant (IST UTC+05:30).
 */

const { appLocalDateString } = require('./dateRange');
const { toCivil, fromCivil } = require('./schedule');

const SAVINGS_PREFIX_RE = /^(?:save|saved|saving|savings|invest|invested|sip|ppf|fd|rd)\b/i;

const CHANNEL_PATTERNS = [
  { channel: 'UPI', regex: /\b(?:upi|gpay|google\s*pay|phonepe|paytm|bhim|kiwi)\b/i },
  { channel: 'CARD', regex: /\b(?:credit\s*card|cc)\b/i },
  { channel: 'DEBIT_CARD', regex: /\b(?:debit\s*card|dc|atm)\b/i },
  { channel: 'CASH', regex: /\b(?:cash)\b/i },
  { channel: 'WALLET', regex: /\b(?:wallet|amazon\s*pay|mobikwik|payzapp)\b/i },
  { channel: 'BANK_TRANSFER', regex: /\b(?:neft|imps|rtgs|netbanking|bank\s*transfer)\b/i },
];

const BUILTIN_MERCHANTS = [
  'swiggy',
  'zomato',
  'amazon',
  'flipkart',
  'blinkit',
  'zepto',
  'instamart',
  'bigbasket',
  'uber',
  'ola',
  'rapido',
  'netflix',
  'spotify',
  'apple',
  'starbucks',
  'myntra',
  'nykaa',
  'airtel',
  'jio',
  'bescom',
  'irctc',
  'bookmyshow',
  'dmart',
  'reliance',
  'zerodha',
  'groww',
  'kuvera',
];

const CATEGORY_KEYWORDS = [
  { regex: /lunch|dinner|breakfast|coffee|tea|snack|food|swiggy|zomato|cafe|pizza|biryani|restaurant/i, catTerms: ['food', 'dining'] },
  { regex: /milk|grocer|vegetable|fruit|kirana|blinkit|zepto|instamart|bigbasket|dmart|supermarket/i, catTerms: ['grocer', 'food', 'shopping'] },
  { regex: /uber|ola|rapido|auto|cab|metro|petrol|diesel|fuel|flight|train|irctc|toll|parking/i, catTerms: ['transport', 'travel'] },
  { regex: /amazon|flipkart|myntra|nykaa|clothes|shoes|electronics/i, catTerms: ['shopping'] },
  { regex: /netflix|spotify|movie|cinema|bookmyshow|game/i, catTerms: ['entertainment'] },
  { regex: /electricity|water|wifi|broadband|recharge|airtel|jio|bescom|bill|rent/i, catTerms: ['bill', 'utilit', 'rent'] },
  { regex: /pharmacy|medicine|doctor|hospital|clinic|lab|health/i, catTerms: ['health', 'medical'] },
  { regex: /sip|mutual\s*fund|nifty|zerodha|groww|kuvera|ppf|epf/i, catTerms: ['mutual', 'stock', 'emergency', 'saving'] },
];

const titleCase = (s) =>
  s
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');

const extractQuickDate = (text, now) => {
  const nowCivil = toCivil(new Date(now));
  let working = text;
  let resolved = appLocalDateString(new Date(now));

  if (/\byesterday\b/i.test(working)) {
    working = working.replace(/\byesterday\b/gi, ' ');
    resolved = appLocalDateString(fromCivil(nowCivil.year, nowCivil.monthIndex, nowCivil.day - 1));
  } else if (/\btoday\b/i.test(working)) {
    working = working.replace(/\btoday\b/gi, ' ');
  } else {
    const daysAgo = /\b(\d{1,2})\s+days?\s+ago\b/i.exec(working);
    if (daysAgo) {
      const n = Number(daysAgo[1]);
      working = `${working.slice(0, daysAgo.index)} ${working.slice(daysAgo.index + daysAgo[0].length)}`;
      resolved = appLocalDateString(fromCivil(nowCivil.year, nowCivil.monthIndex, nowCivil.day - n));
    } else {
      const isoMatch = /\b(20\d{2}-\d{2}-\d{2})\b/.exec(working);
      if (isoMatch) {
        resolved = isoMatch[1];
        working = `${working.slice(0, isoMatch.index)} ${working.slice(isoMatch.index + isoMatch[0].length)}`;
      }
    }
  }

  return { date: resolved, text: working.replace(/\s+/g, ' ').trim() };
};

/**
 * Parses a natural-language transaction string against owned accounts, categories,
 * and merchants without any database side effects.
 */
const parseQuickEntryText = (
  rawText,
  { accounts = [], categories = [], merchants = [], now = new Date() } = {}
) => {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, error: 'Entry text is required.' };
  }

  let text = rawText.trim();
  let type = 'EXPENSE';

  if (SAVINGS_PREFIX_RE.test(text)) {
    type = 'SAVINGS';
    text = text.replace(SAVINGS_PREFIX_RE, '').trim();
  }

  // 1. Date token
  const dateOut = extractQuickDate(text, now);
  text = dateOut.text;

  // 2. Amount token (supports 2.5k, 1.5 lakh, ₹1,250.50, 450)
  let amount = null;
  let amountSpan = null;

  const lakhRe = /(?:₹|rs\.?\s*|inr\s*)?(\d+(?:\.\d+)?)\s*(?:lakh|lakhs|lac|lacs)\b/i;
  const kRe = /(?:₹|rs\.?\s*|inr\s*)?(\d+(?:\.\d+)?)\s*k\b/i;
  const numRe = /(?:^|\s)(?:₹|rs\.?\s*|inr\s*)?((?:\d{1,3}(?:,\d{2,3})+|\d+)(?:\.\d{1,2})?)(?=\s|$)/i;

  const lM = lakhRe.exec(text);
  const kM = kRe.exec(text);
  const nM = numRe.exec(text);

  if (lM) {
    amount = Math.round(Number(lM[1]) * 10000000) / 100;
    amountSpan = [lM.index, lM.index + lM[0].length];
  } else if (kM) {
    amount = Math.round(Number(kM[1]) * 100000) / 100;
    amountSpan = [kM.index, kM.index + kM[0].length];
  } else if (nM) {
    const parsedNum = Number(nM[1].replace(/,/g, ''));
    if (Number.isFinite(parsedNum) && parsedNum > 0) {
      amount = Number(parsedNum.toFixed(2));
      amountSpan = [nM.index, nM.index + nM[0].length];
    }
  }

  if (!amount || amount <= 0) {
    return { ok: false, error: 'Could not find a positive amount in that entry.' };
  }

  text = `${text.slice(0, amountSpan[0])} ${text.slice(amountSpan[1])}`
    .replace(/\s+/g, ' ')
    .trim();

  // 3. Explicit @merchant tag
  let merchant = '';
  const atMatch = /(?:^|\s)@([a-zA-Z0-9._-]+)/.exec(text);
  if (atMatch) {
    merchant = titleCase(atMatch[1].replace(/[._-]+/g, ' '));
    text = `${text.slice(0, atMatch.index)} ${text.slice(atMatch.index + atMatch[0].length)}`
      .replace(/\s+/g, ' ')
      .trim();
  }

  // 4. Payment channel
  let paymentChannel = null;
  for (const cp of CHANNEL_PATTERNS) {
    const m = cp.regex.exec(text);
    if (m) {
      paymentChannel = cp.channel;
      text = `${text.slice(0, m.index)} ${text.slice(m.index + m[0].length)}`
        .replace(/\s+/g, ' ')
        .trim();
      break;
    }
  }

  // 5. Account matching against user's accounts (last4, name tokens, institution)
  let matchedAccount = null;
  const words = text ? text.split(/\s+/).filter(Boolean) : [];
  const consumedIndices = new Set();

  for (let i = 0; i < words.length; i += 1) {
    const token = words[i].toLowerCase().replace(/[^a-z0-9]/g, '');
    if (token.length < 2) continue;
    const found = (accounts || []).find((acc) => {
      if (!acc) return false;
      if (acc.last4 && acc.last4 === token) return true;
      const accName = (acc.name || '').toLowerCase();
      const inst = (acc.institution || '').toLowerCase();
      return (
        accName.split(/\s+/).some((part) => part.length >= 3 && part === token) ||
        (inst && inst.includes(token) && token.length >= 3)
      );
    });
    if (found) {
      matchedAccount = found;
      consumedIndices.add(i);
      if (!paymentChannel) {
        paymentChannel = found.type === 'CREDIT_CARD' ? 'CARD' : 'UPI';
      }
      break;
    }
  }

  // 6. Merchant matching (user's Merchant table/aliases first, then built-in list)
  if (!merchant) {
    for (let i = 0; i < words.length; i += 1) {
      if (consumedIndices.has(i)) continue;
      const wLower = words[i].toLowerCase();
      const owned = (merchants || []).find(
        (m) =>
          (m.name && m.name.toLowerCase() === wLower) ||
          (Array.isArray(m.aliases) && m.aliases.some((a) => String(a).toLowerCase() === wLower))
      );
      if (owned) {
        merchant = owned.name;
        consumedIndices.add(i);
        break;
      }
      if (BUILTIN_MERCHANTS.includes(wLower)) {
        merchant = titleCase(words[i]);
        consumedIndices.add(i);
        break;
      }
    }
  }

  const noteWords = words.filter((_, idx) => !consumedIndices.has(idx));
  const note = noteWords.join(' ').trim();

  // 7. Category keyword suggestion against owned categories
  let matchedCategory = null;
  const searchSpace = `${merchant} ${note}`.toLowerCase();
  const pool =
    categories.filter((c) => (c.type || 'EXPENSE') === type).length > 0
      ? categories.filter((c) => (c.type || 'EXPENSE') === type)
      : categories;

  for (const rule of CATEGORY_KEYWORDS) {
    if (!rule.regex.test(searchSpace)) continue;
    for (const term of rule.catTerms) {
      const cat = pool.find((c) => (c.name || '').toLowerCase().includes(term));
      if (cat) {
        matchedCategory = cat;
        break;
      }
    }
    if (matchedCategory) break;
  }

  const confidence =
    amount && merchant && matchedCategory
      ? 'HIGH'
      : amount && (merchant || matchedCategory || matchedAccount)
        ? 'MEDIUM'
        : 'LOW';

  return {
    ok: true,
    parsed: {
      amount,
      type,
      date: dateOut.date,
      merchant: merchant || null,
      note: note || null,
      paymentChannel: paymentChannel || (type === 'EXPENSE' ? 'UPI' : null),
      accountId: matchedAccount ? matchedAccount.id : null,
      categoryId: matchedCategory ? matchedCategory.id : null,
    },
    confidence,
    matchedAccount: matchedAccount
      ? { id: matchedAccount.id, name: matchedAccount.name, type: matchedAccount.type }
      : null,
    matchedCategory: matchedCategory
      ? { id: matchedCategory.id, name: matchedCategory.name, icon: matchedCategory.icon, type: matchedCategory.type }
      : null,
  };
};

module.exports = {
  parseQuickEntryText,
};
