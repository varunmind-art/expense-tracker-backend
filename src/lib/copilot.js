'use strict';

/**
 * Step 7 — Privacy-First Conversational AI Finance Copilot ("Ask Your Money").
 *
 * Uses strict server-side tool selection & deterministic execution against
 * pre-fetched user-scoped Prisma records (never raw LLM SQL, never raw PII).
 */

const { toPaise, fromPaise } = require('./cashflow');
const { personalExpensePaise } = require('./splitsAndTags');
const { prepaymentSavings } = require('./loans');
const { toCivil, fromCivil } = require('./schedule');
const { monthRangeForInstant, appLocalDateString } = require('./dateRange');

const PII_KEYS = new Set([
  'email',
  'password',
  'accountNumber',
  'last4',
  'folioNumber',
  'phone',
  'upiTransactionId',
  'externalRef',
  'gmailRefreshToken',
]);

const formatInr = (val) => {
  const num = Number(val || 0);
  if (!Number.isFinite(num)) return '₹0';
  return `₹${Math.abs(num).toLocaleString('en-IN', {
    minimumFractionDigits: num % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
};

/**
 * Recursively redacts sensitive PII fields before any optional external LLM prose polish.
 */
const redactPii = (value) => {
  if (Array.isArray(value)) return value.map(redactPii);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (PII_KEYS.has(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactPii(v);
    }
  }
  return out;
};

/**
 * Parses Indian rupee expressions such as "₹2,00,000", "2.5 lakh", "50k", "1 cr".
 */
const parseIndianAmountToken = (text) => {
  if (typeof text !== 'string' || !text.trim()) return null;

  const croreRe = /(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(?:cr|crore|crores)\b/i;
  const crMatch = croreRe.exec(text);
  if (crMatch) return Math.round(Number(crMatch[1]) * 10000000);

  const lakhRe = /(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(?:lakh|lakhs|lac|lacs|l)\b/i;
  const lMatch = lakhRe.exec(text);
  if (lMatch) return Math.round(Number(lMatch[1]) * 100000);

  const kRe = /(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*k\b/i;
  const kMatch = kRe.exec(text);
  if (kMatch) return Math.round(Number(kMatch[1]) * 1000);

  // Explicit currency prefix or 4+ digit plain number (avoid matching years 2024..2027)
  const currencyRe = /(?:₹|rs\.?|inr)\s*([0-9][0-9,]*(?:\.\d{1,2})?)/i;
  const cMatch = currencyRe.exec(text);
  if (cMatch) {
    const n = Number(cMatch[1].replace(/,/g, ''));
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  const plainRe = /\b([0-9][0-9,]{3,}(?:\.\d{1,2})?)\b/g;
  let m;
  while ((m = plainRe.exec(text)) !== null) {
    const raw = m[1].replace(/,/g, '');
    const n = Number(raw);
    // Skip calendar years unless comma-formatted
    if (!m[1].includes(',') && n >= 1990 && n <= 2035) continue;
    if (Number.isFinite(n) && n > 0) return n;
  }

  return null;
};

const MONTH_NAME_MAP = {
  january: 0,
  jan: 0,
  february: 1,
  feb: 1,
  march: 2,
  mar: 2,
  april: 3,
  apr: 3,
  may: 4,
  june: 5,
  jun: 5,
  july: 6,
  jul: 6,
  august: 7,
  aug: 7,
  september: 8,
  sep: 8,
  sept: 8,
  october: 9,
  oct: 9,
  november: 10,
  nov: 10,
  december: 11,
  dec: 11,
};

const MONTH_PATTERN = Object.keys(MONTH_NAME_MAP).join('|');

const MONTH_SHORT_LABELS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

const escapeRegExp = (str) => String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const normalizeText = (value) =>
  String(value || '')
    .toLowerCase()
    .replace(/&/g, ' ')
    .replace(/[^a-z0-9#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const TOPIC_STOPWORDS = new Set([
  'a', 'an', 'the', 'my', 'our', 'your', 'i', 'me', 'have', 'has', 'had', 'did',
  'do', 'does', 'is', 'are', 'was', 'were', 'be', 'been', 'in', 'on', 'at', 'for',
  'to', 'of', 'by', 'with', 'from', 'into', 'about', 'and', 'or', 'vs', 'versus',
  'how', 'what', 'why', 'when', 'where', 'which', 'compare', 'compared', 'show',
  'tell', 'give', 'total', 'all', 'any', 'much', 'many', 'more', 'most', 'spent',
  'spend', 'spending', 'expense', 'expenses', 'money', 'paid', 'pay', 'cost',
  'costs', 'outflow', 'transaction', 'transactions', 'everything', 'overall',
  'ever', 'altogether', 'higher', 'lower', 'average', 'normal', 'usual',
  'monthly', 'daily', 'weekly', 'yearly', 'annual', 'month', 'months', 'year',
  'years', 'week', 'weeks', 'day', 'days', 'today', 'yesterday', 'this', 'last',
  'past', 'previous', 'current', 'now', 'till', 'until', 'far', 'so', 'date',
  'time', 'ytd', 'lifetime', 'right', 'currently', 'yet',
]);

const tokenizeMeaningful = (value) =>
  normalizeText(value)
    .replace(/#/g, '')
    .split(' ')
    .filter((tok) => tok.length >= 2 && !TOPIC_STOPWORDS.has(tok));

const containsWholePhrase = (normalizedHaystack, normalizedNeedle) => {
  if (!normalizedHaystack || !normalizedNeedle) return false;
  const re = new RegExp(`(?:^| )${escapeRegExp(normalizedNeedle)}(?: |$)`);
  return re.test(normalizedHaystack);
};

const quarterWindow = (year, q) => {
  const startMonth = (q - 1) * 3;
  const start = fromCivil(year, startMonth, 1);
  const end = fromCivil(startMonth + 3 >= 12 ? year + 1 : year, (startMonth + 3) % 12, 1);
  return { label: `Q${q} ${year}`, start, end };
};

const yearWindow = (year) => ({
  label: String(year),
  start: fromCivil(year, 0, 1),
  end: fromCivil(year + 1, 0, 1),
});

const resolveMonthByName = (nameLower, now, explicitYear = null) => {
  const nowCivil = toCivil(new Date(now));
  const mIdx = MONTH_NAME_MAP[nameLower];
  if (mIdx === undefined) return null;
  let year;
  if (Number.isInteger(explicitYear)) {
    year = explicitYear;
  } else {
    year = mIdx > nowCivil.monthIndex ? nowCivil.year - 1 : nowCivil.year;
  }
  const range = monthRangeForInstant(fromCivil(year, mIdx, 1));
  return {
    label: range.label,
    start: range.start,
    end: range.end,
  };
};

const extractMonthMentions = (questionLower) => {
  const re = new RegExp(`\\b(${MONTH_PATTERN})(?:\\s+'?(\\d{2,4}))?\\b`, 'gi');
  const seen = new Set();
  const mentions = [];
  let m;
  while ((m = re.exec(questionLower)) !== null) {
    const name = m[1].toLowerCase();
    let year = null;
    if (m[2]) {
      const parsed = Number(m[2]);
      if (m[2].length === 2 && parsed >= 15 && parsed <= 40) {
        year = 2000 + parsed;
      } else if (m[2].length === 4 && parsed >= 2000 && parsed <= 2099) {
        year = parsed;
      }
    }
    const key = `${name}:${year ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    mentions.push({ name, year });
  }
  return mentions;
};

const KNOWN_SYNONYM_FILTERS = [
  ['food delivery', ['food delivery', 'food', 'dining', 'swiggy', 'zomato']],
  ['swiggy', ['swiggy']],
  ['zomato', ['zomato']],
  ['groceries', ['grocer', 'blinkit', 'zepto', 'bigbasket', 'dmart']],
  ['dining', ['food', 'dining', 'restaurant', 'cafe', 'swiggy', 'zomato']],
  ['food', ['food', 'dining', 'swiggy', 'zomato']],
  ['transport', ['transport', 'uber', 'ola', 'fuel', 'petrol', 'cab', 'travel']],
  ['travel', ['travel', 'flight', 'indigo', 'hotel', 'irctc', 'trip']],
  ['shopping', ['shopping', 'amazon', 'flipkart', 'myntra']],
  ['utilities', ['utilities', 'bill', 'electricity', 'recharge', 'broadband']],
  ['entertainment', ['entertainment', 'netflix', 'spotify', 'movie']],
  ['healthcare', ['health', 'medical', 'pharmacy', 'hospital']],
];

const stripTemporalAndFillerClauses = (rawCandidate) => {
  let text = String(rawCandidate || '')
    .replace(/[?!.,;:]+$/g, '')
    .trim();

  // Strip comparison tail ("in Q3 vs Q4", "vs last month", "compared to ...")
  text = text.replace(/\b(?:vs|versus|compared\s+to)\b.*$/i, '').trim();

  const trailingPatterns = [
    /\s+\b(?:in|for|during|over|from|since)\s+(?:the\s+)?(?:last|past|this|previous|current)\s+(?:\d+\s+)?(?:months?|weeks?|years?|days?)\b.*$/i,
    /\s+\b(?:in|for|during|over|from|since)\s+q[1-4](?:\s+\d{4})?\b.*$/i,
    new RegExp(`\\s+\\b(?:in|for|during|from|since)\\s+(?:${MONTH_PATTERN})(?:\\s+'?\\d{2,4})?\\b.*$`, 'i'),
    /\s+\b(?:in|for|during|from|since)\s+20\d{2}(?:-(?:0[1-9]|1[0-2]))?\b.*$/i,
    /\s+\b(?:till|until|up\s*to)\s+(?:now|today|date)\b.*$/i,
    /\s+\b(?:so\s+far|all[\s-]*time|in\s+total|overall|altogether|to\s+date|ever|lifetime|yet|right\s+now|currently)\b.*$/i,
    /\s+\b(?:this|last|past|previous|current)\s+(?:\d+\s+)?(?:months?|weeks?|years?|days?)\b.*$/i,
    /\s+\b(?:ytd|year\s+to\s+date|today|yesterday)\b.*$/i,
    new RegExp(`\\s+\\b(?:${MONTH_PATTERN})(?:\\s+'?\\d{2,4})?\\b$`, 'i'),
    /\s+\b20\d{2}(?:-(?:0[1-9]|1[0-2]))?\b$/,
  ];

  let changed = true;
  while (changed) {
    changed = false;
    for (const pat of trailingPatterns) {
      const next = text.replace(pat, '').trim();
      if (next !== text) {
        text = next;
        changed = true;
      }
    }
  }

  // Strip leading determiners / possessives / prepositions ("my home decor" -> "home decor")
  text = text.replace(/^(?:on|for|at|towards?|to|in)\s+/i, '').trim();
  text = text.replace(/^(?:my|our|the|a|an|all|total|any)\s+/i, '').trim();
  // Strip trailing dangling prepositions
  text = text.replace(/\s+(?:in|on|for|at|to|of|from|during|since)$/i, '').trim();

  return text;
};

const isTemporalOrGenericPhrase = (phrase) => {
  const norm = normalizeText(phrase).replace(/#/g, '').trim();
  if (!norm || norm.length < 2) return true;
  if (/^20\d{2}(?:\s+\d{2})?$/.test(norm)) return true;
  if (/^q[1-4](?:\s+20\d{2})?$/.test(norm)) return true;
  if (MONTH_NAME_MAP[norm] !== undefined) return true;
  const tokens = norm.split(' ').filter(Boolean);
  return tokens.every((t) => TOPIC_STOPWORDS.has(t) || MONTH_NAME_MAP[t] !== undefined || /^20\d{2}$/.test(t));
};

const extractDynamicTopicPhrase = (question) => {
  const raw = String(question || '').trim();
  if (!raw) return null;

  // Explicit hashtag query: "#GoaTrip"
  const hashMatch = /#([a-z0-9][a-z0-9_-]*)/i.exec(raw);
  if (hashMatch) {
    const tagText = hashMatch[1];
    return {
      kind: 'tag',
      phrase: `#${tagText}`,
      tagIds: [],
      terms: [normalizeText(tagText)],
      tokens: tokenizeMeaningful(tagText),
    };
  }

  const patterns = [
    /(?:spent|spend|spending|paid|pay|expenses?|cost|costs|outflow)(?:\s+(?:in\s+total|overall|so\s+far|altogether))?\s+(?:on|for|at|towards?|to)\s+(.+)/i,
    /(?:compare\b.+?\b)(?:on|for|at)\s+(.+)/i,
    /(?:how\s+much(?:\s+in\s+total)?(?:\s+money)?(?:\s+(?:have|did|do)\s+i)?)\s+(?:on|for|at|towards?)\s+(.+)/i,
    /(?:total|sum)\s+(?:spent\s+)?(?:on|for|at|of)\s+(.+)/i,
    /(?:spent|spend|spending|expenses?)\s+in\s+(?:the\s+)?(.+)/i,
    /^(?:what(?:'s|\s+is)\s+)?(?:my\s+)?(?:total\s+|overall\s+|all[\s-]*time\s+)?([a-z0-9][a-z0-9\s&-]{1,40}?)\s+(?:spend|spending|expenses?)(?:\b|$)/i,
  ];

  for (const pat of patterns) {
    const m = pat.exec(raw);
    if (!m || !m[1]) continue;
    const cleaned = stripTemporalAndFillerClauses(m[1]);
    if (!cleaned || isTemporalOrGenericPhrase(cleaned)) continue;

    const normPhrase = normalizeText(cleaned).replace(/#/g, '').trim();
    const tokens = tokenizeMeaningful(cleaned);
    if (!normPhrase || tokens.length === 0) continue;

    return {
      kind: 'topic',
      phrase: cleaned,
      normPhrase,
      terms: [normPhrase],
      tokens,
    };
  }

  return null;
};

const extractFilterKeyword = (question, catalog = {}) => {
  const raw = String(question || '').trim();
  const normQ = normalizeText(raw);
  const categories = Array.isArray(catalog?.categories) ? catalog.categories : [];
  const merchants = Array.isArray(catalog?.merchants) ? catalog.merchants : [];
  const tags = Array.isArray(catalog?.tags) ? catalog.tags : [];

  // 1. Exact match against user's actual Expense Categories (longest normalized name first)
  const sortedCategories = [...categories]
    .filter((c) => c && typeof c.name === 'string' && (!c.type || c.type === 'EXPENSE'))
    .map((c) => ({ ...c, _norm: normalizeText(c.name) }))
    .filter((c) => c._norm.length >= 2 && !TOPIC_STOPWORDS.has(c._norm))
    .sort((a, b) => b._norm.length - a._norm.length);

  for (const cat of sortedCategories) {
    if (containsWholePhrase(normQ, cat._norm)) {
      return {
        kind: 'category',
        phrase: cat.name,
        normPhrase: cat._norm,
        categoryIds: [cat.id],
        terms: [cat._norm],
        tokens: tokenizeMeaningful(cat.name),
      };
    }
  }

  // 2. Match against user's actual Tags (explicit #tag or whole phrase)
  const sortedTags = [...tags]
    .filter((t) => t && typeof t.name === 'string')
    .map((t) => ({ ...t, _norm: normalizeText(t.name) }))
    .filter((t) => t._norm.length >= 2 && !TOPIC_STOPWORDS.has(t._norm))
    .sort((a, b) => b._norm.length - a._norm.length);

  for (const tag of sortedTags) {
    if (
      containsWholePhrase(normQ, `#${tag._norm}`) ||
      containsWholePhrase(normQ, tag._norm)
    ) {
      return {
        kind: 'tag',
        phrase: `#${tag.name}`,
        normPhrase: tag._norm,
        tagIds: [tag.id],
        terms: [tag._norm],
        tokens: tokenizeMeaningful(tag.name),
      };
    }
  }

  // 3. Match against user's actual Saved Merchants and their aliases (longest first)
  const sortedMerchants = [...merchants]
    .filter((m) => m && typeof m.name === 'string')
    .map((m) => {
      const aliasNorms = Array.isArray(m.aliases)
        ? m.aliases.map((a) => normalizeText(a)).filter((a) => a.length >= 2 && !TOPIC_STOPWORDS.has(a))
        : [];
      const nameNorm = normalizeText(m.name);
      return {
        ...m,
        _norm: nameNorm,
        _allTerms: [...new Set([nameNorm, ...aliasNorms].filter((t) => t.length >= 2 && !TOPIC_STOPWORDS.has(t)))],
      };
    })
    .filter((m) => m._allTerms.length > 0)
    .sort((a, b) => b._norm.length - a._norm.length);

  for (const mer of sortedMerchants) {
    if (mer._allTerms.some((term) => containsWholePhrase(normQ, term))) {
      return {
        kind: 'merchant',
        phrase: mer.name,
        normPhrase: mer._norm,
        terms: mer._allTerms,
        tokens: tokenizeMeaningful(mer.name),
      };
    }
  }

  // 4. Known semantic synonym clusters (e.g. "food delivery", "groceries")
  for (const [phrase, terms] of KNOWN_SYNONYM_FILTERS) {
    if (containsWholePhrase(normQ, normalizeText(phrase))) {
      return {
        kind: 'synonym',
        phrase,
        normPhrase: normalizeText(phrase),
        terms,
        tokens: tokenizeMeaningful(phrase),
      };
    }
  }

  // 5. Dynamic natural-language topic extraction (e.g. "spent on home decor till now")
  return extractDynamicTopicPhrase(raw);
};

/**
 * Classifies a natural-language question into one of the strict predefined tools.
 */
const classifyIntent = (question, now = new Date(), catalog = {}) => {
  const raw = String(question || '').trim();
  const q = raw.toLowerCase();
  const nowCivil = toCivil(new Date(now));

  // 1. Loan Prepayment Simulator
  if (
    /prepay|prepayment|lump\s*sum|extra\s*emi|interest.*sav|tenure.*sav|pay\s*off.*loan/.test(q) ||
    (/\bloan\b/.test(q) && parseIndianAmountToken(raw) !== null)
  ) {
    const amount = parseIndianAmountToken(raw) || 100000;
    const isMonthly = /\b(?:every\s+month|per\s+month|monthly|\/mo)\b/.test(q);
    const keepEmi = !/\breduce\s+(?:my\s+)?emi\b/i.test(q);
    return {
      tool: 'simulate_loan_prepayment',
      params: {
        extraAmount: isMonthly ? 0 : amount,
        monthlyExtra: isMonthly ? amount : 0,
        keepEmi,
      },
    };
  }

  // 2. Period Comparison (e.g. "Q3 vs Q4", "October vs November", "this month vs last month")
  const qMatches = [...q.matchAll(/\bq([1-4])(?:\s*(\d{4}))?\b/g)];
  if (qMatches.length >= 2) {
    const yA = qMatches[0][2] ? Number(qMatches[0][2]) : nowCivil.year;
    const yB = qMatches[1][2] ? Number(qMatches[1][2]) : nowCivil.year;
    return {
      tool: 'compare_periods',
      params: {
        periodA: quarterWindow(yA, Number(qMatches[0][1])),
        periodB: quarterWindow(yB, Number(qMatches[1][1])),
        filter: extractFilterKeyword(raw, catalog),
      },
    };
  }

  const monthMentions = extractMonthMentions(q);

  if (monthMentions.length >= 2 || /\bvs\b|\bversus\b|\bcompare\b/.test(q)) {
    let periodA;
    let periodB;
    if (monthMentions.length >= 2) {
      periodA = resolveMonthByName(monthMentions[0].name, now, monthMentions[0].year);
      periodB = resolveMonthByName(monthMentions[1].name, now, monthMentions[1].year);
    } else {
      const curRange = monthRangeForInstant(now);
      const prevRange = monthRangeForInstant(new Date(curRange.start.getTime() - 1000));
      periodA = { label: prevRange.label, start: prevRange.start, end: prevRange.end };
      periodB = { label: curRange.label, start: curRange.start, end: curRange.end };
    }
    return {
      tool: 'compare_periods',
      params: {
        periodA,
        periodB,
        filter: extractFilterKeyword(raw, catalog),
      },
    };
  }

  // 3. Spending Anomaly / Spike Explanation
  if (/why.*(?:high|higher|more|spike|jump|expensive|increase)|what\s+happened|spike|unusual/.test(q)) {
    let target;
    if (monthMentions.length >= 1) {
      target = resolveMonthByName(monthMentions[0].name, now, monthMentions[0].year);
    } else if (/last\s+month|previous\s+month/.test(q)) {
      const curRange = monthRangeForInstant(now);
      const prevRange = monthRangeForInstant(new Date(curRange.start.getTime() - 1000));
      target = { label: prevRange.label, start: prevRange.start, end: prevRange.end };
    } else {
      const curRange = monthRangeForInstant(now);
      target = { label: curRange.label, start: curRange.start, end: curRange.end };
    }
    return {
      tool: 'explain_spike',
      params: { target },
    };
  }

  // 4. Net Worth & Assets
  if (/net\s*worth|assets?|mutual\s*fund|portfolio|wealth|liabilit|epf|ppf/.test(q)) {
    return {
      tool: 'net_worth',
      params: {},
    };
  }

  // 5. Cashflow & Upcoming Bills
  if (/safe\s*to\s*spend|runway|upcoming\s+bill|bill\s+due|emi\s+due|card\s+due|cash\s*flow|afford/.test(q)) {
    return {
      tool: 'cashflow_bills',
      params: {},
    };
  }

  // 6. General Spending Summary (quarter, explicit month, rolling window, year, all-time, or current month)
  let period;
  const isoMonthMatch = /\b(20\d{2})-(0[1-9]|1[0-2])\b/.exec(q);
  const lastNMonthsMatch = /\b(?:last|past)\s+(\d{1,2})\s+months?\b/i.exec(q);
  const explicitYearMatch = /\b(?:in|for|during)\s+(20\d{2})\b/i.exec(q) || /\b(20[1-3]\d)\b/.exec(q);
  const hasAllTimeCue =
    /\b(?:till\s+now|until\s+now|up\s*to\s+now|so\s+far|all[\s-]*time|ever|overall|since\s+(?:the\s+)?(?:beginning|start)|lifetime|to\s+date|in\s+total|altogether)\b/i.test(
      q
    );

  if (qMatches.length === 1) {
    const yr = qMatches[0][2] ? Number(qMatches[0][2]) : nowCivil.year;
    period = quarterWindow(yr, Number(qMatches[0][1]));
  } else if (isoMonthMatch) {
    const range = monthRangeForInstant(
      fromCivil(Number(isoMonthMatch[1]), Number(isoMonthMatch[2]) - 1, 1)
    );
    period = { label: range.label, start: range.start, end: range.end };
  } else if (monthMentions.length >= 1) {
    period = resolveMonthByName(monthMentions[0].name, now, monthMentions[0].year);
  } else if (lastNMonthsMatch) {
    const n = Math.max(1, Math.min(60, Number(lastNMonthsMatch[1])));
    const curRange = monthRangeForInstant(now);
    const start = fromCivil(nowCivil.year, nowCivil.monthIndex - (n - 1), 1);
    period = {
      label: `Last ${n} month${n === 1 ? '' : 's'}`,
      start,
      end: curRange.end,
    };
  } else if (/\b(?:last|previous)\s+month\b/.test(q)) {
    const curRange = monthRangeForInstant(now);
    const prevRange = monthRangeForInstant(new Date(curRange.start.getTime() - 1000));
    period = { label: prevRange.label, start: prevRange.start, end: prevRange.end };
  } else if (/\b(?:this|current)\s+month\b/.test(q)) {
    const curRange = monthRangeForInstant(now);
    period = { label: curRange.label, start: curRange.start, end: curRange.end };
  } else if (/\b(?:this\s+year|ytd|year\s+to\s+date)\b/.test(q)) {
    period = yearWindow(nowCivil.year);
  } else if (/\b(?:last|previous)\s+year\b/.test(q)) {
    period = yearWindow(nowCivil.year - 1);
  } else if (explicitYearMatch) {
    period = yearWindow(Number(explicitYearMatch[1]));
  } else if (hasAllTimeCue) {
    period = { label: 'All-time', allTime: true, start: null, end: null };
  } else {
    const curRange = monthRangeForInstant(now);
    period = { label: curRange.label, start: curRange.start, end: curRange.end };
  }

  return {
    tool: 'spending_summary',
    params: {
      period,
      filter: extractFilterKeyword(raw, catalog),
    },
  };
};

const textMatchesFilter = (normHay, filter) => {
  if (!normHay || !filter) return false;
  if (filter.kind === 'synonym') {
    return (filter.terms || []).some((term) => normHay.includes(normalizeText(term)));
  }
  if (filter.normPhrase && containsWholePhrase(normHay, filter.normPhrase)) {
    return true;
  }
  if (Array.isArray(filter.terms) && filter.terms.some((t) => containsWholePhrase(normHay, t))) {
    return true;
  }
  if (Array.isArray(filter.tokens) && filter.tokens.length >= 2) {
    return filter.tokens.every((tok) => normHay.includes(tok));
  }
  if (Array.isArray(filter.tokens) && filter.tokens.length === 1) {
    const tok = filter.tokens[0];
    return containsWholePhrase(normHay, tok) || (tok.length >= 4 && normHay.includes(tok));
  }
  return false;
};

const matchesKeywordFilter = (expense, filter) => {
  if (!filter) return true;

  if (
    filter.kind === 'category' &&
    Array.isArray(filter.categoryIds) &&
    filter.categoryIds.length > 0 &&
    filter.categoryIds.includes(expense.categoryId)
  ) {
    return true;
  }

  const expenseTags = Array.isArray(expense.tags) ? expense.tags : [];
  if (filter.kind === 'tag') {
    if (
      Array.isArray(filter.tagIds) &&
      filter.tagIds.length > 0 &&
      expenseTags.some((t) => filter.tagIds.includes(t.tagId || t.tag?.id || t.id))
    ) {
      return true;
    }
    const tagNorms = expenseTags
      .map((t) => normalizeText(t.tag?.name || t.name || ''))
      .filter(Boolean);
    if (tagNorms.some((tn) => (filter.terms || []).includes(tn))) {
      return true;
    }
  }

  const catNorm = normalizeText(expense.category?.name || '');
  const merchNorm = normalizeText(expense.merchant || '');
  const noteNorm = normalizeText(expense.note || '');
  const tagNorm = expenseTags
    .map((t) => normalizeText(t.tag?.name || t.name || ''))
    .filter(Boolean)
    .join(' ');

  if (filter.kind === 'merchant') {
    const merchantHay = [merchNorm, noteNorm].filter(Boolean).join(' ');
    return textMatchesFilter(merchantHay, filter);
  }

  const fullHay = [catNorm, merchNorm, noteNorm, tagNorm].filter(Boolean).join(' ');
  return textMatchesFilter(fullHay, filter);
};

const splitMatchesFilter = (split, filter) => {
  if (!filter || !split) return false;
  if (
    filter.kind === 'category' &&
    Array.isArray(filter.categoryIds) &&
    filter.categoryIds.includes(split.categoryId)
  ) {
    return true;
  }
  const splitHay = [
    normalizeText(split.category?.name || ''),
    normalizeText(split.note || ''),
  ]
    .filter(Boolean)
    .join(' ');
  return textMatchesFilter(splitHay, filter);
};

/**
 * Returns the personal expense share in paise attributable to `filter` (split-aware).
 */
const matchedExpensePaise = (expense, filter = null) => {
  if (!filter) return personalExpensePaise(expense);

  const splits = Array.isArray(expense.splits) ? expense.splits : [];
  if (splits.length > 0) {
    const matchingSplits = splits.filter(
      (s) => !s.isReimbursable && splitMatchesFilter(s, filter)
    );
    if (matchingSplits.length > 0) {
      return matchingSplits.reduce((sum, s) => sum + toPaise(s.amount), 0);
    }
  }

  if (!matchesKeywordFilter(expense, filter)) return 0;
  return personalExpensePaise(expense);
};

const filterByWindow = (expenses, window) => {
  if (!window) return [];
  if (window.allTime) {
    return (expenses || []).filter((e) => e && (!e.type || e.type === 'EXPENSE'));
  }
  const startMs = new Date(window.start).getTime();
  const endMs = new Date(window.end).getTime();
  return (expenses || []).filter((e) => {
    if (!e || (e.type && e.type !== 'EXPENSE')) return false;
    const t = new Date(e.date).getTime();
    return Number.isFinite(t) && t >= startMs && t < endMs;
  });
};

const sumExpensesPaise = (expenses, filter = null) => {
  let totalPaise = 0;
  let count = 0;
  for (const e of expenses || []) {
    const share = matchedExpensePaise(e, filter);
    if (share > 0) {
      totalPaise += share;
      count += 1;
    }
  }
  return { totalPaise, count };
};

const runComparePeriodsTool = ({ expenses = [], params }) => {
  const { periodA, periodB, filter } = params;
  const rowsA = filterByWindow(expenses, periodA);
  const rowsB = filterByWindow(expenses, periodB);

  const sumA = sumExpensesPaise(rowsA, filter);
  const sumB = sumExpensesPaise(rowsB, filter);

  const diffPaise = sumB.totalPaise - sumA.totalPaise;
  const pctChange =
    sumA.totalPaise > 0 ? Math.round((diffPaise / sumA.totalPaise) * 1000) / 10 : null;

  const subject = filter ? filter.phrase : 'total spending';
  const aVal = fromPaise(sumA.totalPaise);
  const bVal = fromPaise(sumB.totalPaise);
  const absDiff = fromPaise(Math.abs(diffPaise));
  const directionWord = diffPaise > 0 ? 'higher' : diffPaise < 0 ? 'lower' : 'unchanged';

  const answer =
    `For **${subject}**, you spent **${formatInr(aVal)}** in **${periodA.label}** (${sumA.count} txns) ` +
    `compared to **${formatInr(bVal)}** in **${periodB.label}** (${sumB.count} txns) — ` +
    (diffPaise === 0
      ? `**unchanged** overall.`
      : `**${formatInr(absDiff)} ${directionWord}**${pctChange !== null ? ` (${pctChange > 0 ? '+' : ''}${pctChange}%)` : ''}.`);

  return {
    toolUsed: 'compare_periods',
    answer,
    metrics: [
      { label: periodA.label, value: formatInr(aVal) },
      { label: periodB.label, value: formatInr(bVal) },
      {
        label: 'Change',
        value: `${diffPaise >= 0 ? '+' : '-'}${formatInr(absDiff)}${pctChange !== null ? ` (${pctChange > 0 ? '+' : ''}${pctChange}%)` : ''}`,
      },
    ],
    table: {
      columns: ['Period', 'Spend', 'Transactions'],
      rows: [
        [periodA.label, formatInr(aVal), String(sumA.count)],
        [periodB.label, formatInr(bVal), String(sumB.count)],
      ],
    },
    followUps: [
      `Why was ${periodB.label} higher than average?`,
      `What is my Safe-to-Spend right now?`,
    ],
  };
};

const runExplainSpikeTool = ({ expenses = [], params }) => {
  const { target } = params;
  const targetRows = filterByWindow(expenses, target);
  const targetTotalPaise = sumExpensesPaise(targetRows).totalPaise;

  // Baseline: trailing 6 months immediately before target.start
  const baselineEndMs = new Date(target.start).getTime();
  const baselineStartAnchor = fromCivil(
    toCivil(new Date(target.start)).year,
    toCivil(new Date(target.start)).monthIndex - 6,
    1
  );
  const baselineStartMs = baselineStartAnchor.getTime();

  const baselineByMonth = new Map();
  const baselineByCat = new Map();

  for (const e of expenses || []) {
    if (!e || (e.type && e.type !== 'EXPENSE')) continue;
    const ms = new Date(e.date).getTime();
    if (!Number.isFinite(ms) || ms < baselineStartMs || ms >= baselineEndMs) continue;
    const share = personalExpensePaise(e);
    if (share <= 0) continue;

    const mLabel = monthRangeForInstant(new Date(ms)).label;
    baselineByMonth.set(mLabel, (baselineByMonth.get(mLabel) || 0) + share);

    const catName = e.category?.name || 'Other';
    baselineByCat.set(catName, (baselineByCat.get(catName) || 0) + share);
  }

  const activeBaselineMonths = Math.max(1, baselineByMonth.size);
  let baselineSumPaise = 0;
  for (const v of baselineByMonth.values()) baselineSumPaise += v;
  const avgMonthlyPaise = Math.round(baselineSumPaise / activeBaselineMonths);

  const targetByCat = new Map();
  const targetByMerchant = new Map();
  for (const e of targetRows) {
    const share = personalExpensePaise(e);
    if (share <= 0) continue;
    const catName = e.category?.name || 'Other';
    targetByCat.set(catName, (targetByCat.get(catName) || 0) + share);
    const merch = e.merchant || e.note || 'Unlabeled';
    targetByMerchant.set(merch, (targetByMerchant.get(merch) || 0) + share);
  }

  const catDrivers = [...targetByCat.entries()]
    .map(([category, paise]) => {
      const catAvg = Math.round((baselineByCat.get(category) || 0) / activeBaselineMonths);
      return {
        category,
        spent: fromPaise(paise),
        avg: fromPaise(catAvg),
        delta: fromPaise(paise - catAvg),
      };
    })
    .sort((a, b) => b.delta - a.delta)
    .slice(0, 4);

  const topMerchants = [...targetByMerchant.entries()]
    .map(([merchant, paise]) => ({ merchant, spent: fromPaise(paise) }))
    .sort((a, b) => b.spent - a.spent)
    .slice(0, 3);

  const deltaPaise = targetTotalPaise - avgMonthlyPaise;
  const pct =
    avgMonthlyPaise > 0 ? Math.round((deltaPaise / avgMonthlyPaise) * 1000) / 10 : null;

  const targetVal = fromPaise(targetTotalPaise);
  const avgVal = fromPaise(avgMonthlyPaise);
  const leadDriver = catDrivers[0];

  let answer =
    `In **${target.label}**, spending totalled **${formatInr(targetVal)}** across ${targetRows.length} transactions`;
  if (baselineByMonth.size > 0) {
    answer +=
      ` vs your **${activeBaselineMonths}-month average of ${formatInr(avgVal)}** (` +
      `${deltaPaise >= 0 ? '+' : '-'}${formatInr(fromPaise(Math.abs(deltaPaise)))}` +
      `${pct !== null ? `, ${pct > 0 ? '+' : ''}${pct}%` : ''}).`;
  } else {
    answer += `.`;
  }
  if (leadDriver) {
    answer += ` Biggest category driver: **${leadDriver.category}** (${formatInr(leadDriver.spent)}).`;
  }

  return {
    toolUsed: 'explain_spike',
    answer,
    metrics: [
      { label: `${target.label} Spend`, value: formatInr(targetVal) },
      { label: 'Trailing Avg', value: baselineByMonth.size > 0 ? formatInr(avgVal) : 'N/A' },
      { label: 'Top Driver', value: leadDriver ? leadDriver.category : 'None' },
    ],
    table: {
      columns: ['Category / Merchant', 'Spent', 'Avg / Note'],
      rows: [
        ...catDrivers.map((c) => [
          c.category,
          formatInr(c.spent),
          `Avg ${formatInr(c.avg)} (${c.delta >= 0 ? '+' : '-'}${formatInr(Math.abs(c.delta))})`,
        ]),
        ...topMerchants.map((m) => [`🏪 ${m.merchant}`, formatInr(m.spent), 'Top merchant']),
      ],
    },
    followUps: [
      `How much did I spend on food delivery?`,
      `What is my Net Worth right now?`,
    ],
  };
};

const runLoanPrepaymentTool = ({ loans = [], params }) => {
  const activeLoans = (loans || []).filter((l) => l && l.isActive !== false && Number(l.currentPrincipal) > 0);
  if (activeLoans.length === 0) {
    return {
      toolUsed: 'simulate_loan_prepayment',
      answer: 'You have no active loans with an outstanding balance to simulate.',
      metrics: [],
      table: null,
      followUps: ['What is my Net Worth right now?', 'How much is Safe-to-Spend?'],
    };
  }

  // Pick home loan or largest active loan
  const targetLoan =
    activeLoans.find((l) => l.loanType === 'HOME_LOAN') ||
    [...activeLoans].sort((a, b) => Number(b.currentPrincipal) - Number(a.currentPrincipal))[0];

  const sim = prepaymentSavings({
    principal: Number(targetLoan.originalPrincipal),
    currentBalance: Number(targetLoan.currentPrincipal),
    annualRatePercent: Number(targetLoan.interestRate || 0),
    emi: Number(targetLoan.emiAmount || 0),
    startDate: targetLoan.startDate,
    extraAmount: params.extraAmount || 0,
    monthlyExtra: params.monthlyExtra || 0,
    keepEmi: params.keepEmi !== false,
  });

  const actionText =
    params.monthlyExtra > 0
      ? `adding **${formatInr(params.monthlyExtra)}/month** extra`
      : `prepaying a lump sum of **${formatInr(params.extraAmount)}**`;

  const savedText =
    sim.interestSaved !== null
      ? `saves **${formatInr(sim.interestSaved)}** in interest and cuts **${sim.monthsSaved} months** off your tenure`
      : `reduces your outstanding principal immediately by **${formatInr(sim.principalReducedImmediately)}**`;

  const answer =
    `On **${targetLoan.name}** (balance **${formatInr(targetLoan.currentPrincipal)}** @ **${targetLoan.interestRate}%**), ` +
    `${actionText} ${savedText}.` +
    (sim.newPayoffDate ? ` New estimated payoff: **${appLocalDateString(sim.newPayoffDate)}**.` : '');

  return {
    toolUsed: 'simulate_loan_prepayment',
    answer,
    metrics: [
      { label: 'Interest Saved', value: sim.interestSaved !== null ? formatInr(sim.interestSaved) : 'N/A' },
      { label: 'Tenure Saved', value: sim.monthsSaved !== null ? `${sim.monthsSaved} mo` : 'N/A' },
      { label: 'Current Balance', value: formatInr(targetLoan.currentPrincipal) },
    ],
    table: {
      columns: ['Scenario', 'Total Interest', 'Remaining Months'],
      rows: [
        [
          'Current Plan',
          sim.baseline.totalInterest !== null ? formatInr(sim.baseline.totalInterest) : 'N/A',
          sim.baseline.months !== null ? `${sim.baseline.months} mo` : 'N/A',
        ],
        [
          params.monthlyExtra > 0 ? `+${formatInr(params.monthlyExtra)}/mo` : `Prepay ${formatInr(params.extraAmount)}`,
          sim.scenario.totalInterest !== null ? formatInr(sim.scenario.totalInterest) : 'N/A',
          sim.scenario.months !== null ? `${sim.scenario.months} mo` : 'N/A',
        ],
      ],
    },
    followUps: [
      `What if I prepay ₹5,00,000 on my home loan?`,
      `What is my Net Worth right now?`,
    ],
  };
};

const runNetWorthTool = ({ snapshot }) => {
  const answer =
    `Your estimated **Net Worth** is **${snapshot.netWorth < 0 ? '-' : ''}${formatInr(snapshot.netWorth)}**: ` +
    `**${formatInr(snapshot.totalAssets)}** in total assets across ${snapshot.assetCount} holdings minus ` +
    `**${formatInr(snapshot.totalLiabilities)}** in liabilities (` +
    `${formatInr(snapshot.loanLiabilities)} loans + ${formatInr(snapshot.cardLiabilities)} unpaid cards).`;

  return {
    toolUsed: 'net_worth',
    answer,
    metrics: [
      { label: 'Net Worth', value: `${snapshot.netWorth < 0 ? '-' : ''}${formatInr(snapshot.netWorth)}` },
      { label: 'Total Assets', value: formatInr(snapshot.totalAssets) },
      { label: 'Total Liabilities', value: formatInr(snapshot.totalLiabilities) },
    ],
    table: {
      columns: ['Asset Class', 'Value', 'Share'],
      rows: (snapshot.allocation || []).map((a) => [
        a.label,
        formatInr(a.value),
        `${a.sharePercent}%`,
      ]),
    },
    followUps: [
      `How much interest do I save if I prepay ₹2,00,000?`,
      `What is my Safe-to-Spend balance?`,
    ],
  };
};

const runCashflowTool = ({ cashflow, bills }) => {
  const sts = cashflow?.safeToSpend || {};
  const upcoming = (bills?.bills || []).slice(0, 4);
  const answer =
    `Your **Safe-to-Spend** balance is **${formatInr(sts.safeToSpendBalance || 0)}** for the rest of **${cashflow.month}** ` +
    `(**${formatInr(sts.dailySafeToSpend || 0)}/day** across ${sts.daysRemainingInMonth || 0} days left). ` +
    `You have **${upcoming.length}** upcoming bills/EMIs in the next 30 days totalling **${formatInr(bills?.summary?.totalUpcoming || 0)}**.`;

  return {
    toolUsed: 'cashflow_bills',
    answer,
    metrics: [
      { label: 'Safe-to-Spend', value: formatInr(sts.safeToSpendBalance || 0) },
      { label: 'Daily Allowance', value: `${formatInr(sts.dailySafeToSpend || 0)}/day` },
      { label: '30d Bills Due', value: formatInr(bills?.summary?.totalUpcoming || 0) },
    ],
    table: {
      columns: ['Upcoming Bill', 'Due Date', 'Amount'],
      rows: upcoming.map((b) => [b.title, b.dueDate, formatInr(b.amount)]),
    },
    followUps: [
      `Why was last month higher than average?`,
      `What is my Net Worth right now?`,
    ],
  };
};

const formatMonthShortYear = (instant) => {
  const civil = toCivil(new Date(instant));
  return `${MONTH_SHORT_LABELS[civil.monthIndex]} ${civil.year}`;
};

const runSpendingSummaryTool = ({ expenses = [], params }) => {
  const { period, filter } = params;
  const rows = filterByWindow(expenses, period);
  const byCat = new Map();
  const byMerchant = new Map();
  let totalPaise = 0;
  let count = 0;
  let earliestMs = Infinity;
  let latestMs = -Infinity;

  for (const e of rows) {
    const share = matchedExpensePaise(e, filter);
    if (share <= 0) continue;

    totalPaise += share;
    count += 1;

    const ms = new Date(e.date).getTime();
    if (Number.isFinite(ms)) {
      if (ms < earliestMs) earliestMs = ms;
      if (ms > latestMs) latestMs = ms;
    }

    const catName =
      filter?.kind === 'category' && filter.phrase && !filter.categoryIds?.includes(e.categoryId)
        ? filter.phrase
        : e.category?.name || 'Other';
    const curCat = byCat.get(catName) || { paise: 0, count: 0 };
    curCat.paise += share;
    curCat.count += 1;
    byCat.set(catName, curCat);

    const merchLabel = (e.merchant || e.note || e.category?.name || 'Unlabeled').trim();
    const curMerch = byMerchant.get(merchLabel) || { paise: 0, count: 0 };
    curMerch.paise += share;
    curMerch.count += 1;
    byMerchant.set(merchLabel, curMerch);
  }

  const topCats = [...byCat.entries()]
    .map(([name, info]) => ({ name, spent: fromPaise(info.paise), count: info.count }))
    .sort((a, b) => b.spent - a.spent)
    .slice(0, 6);

  const topMerchants = [...byMerchant.entries()]
    .map(([name, info]) => ({ name, spent: fromPaise(info.paise), count: info.count }))
    .sort((a, b) => b.spent - a.spent)
    .slice(0, 6);

  const total = fromPaise(totalPaise);
  const subject = filter ? filter.phrase : 'expenses';
  const spanSuffix =
    period.allTime && Number.isFinite(earliestMs) && Number.isFinite(latestMs)
      ? (() => {
          const fromLabel = formatMonthShortYear(earliestMs);
          const toLabel = formatMonthShortYear(latestMs);
          return fromLabel === toLabel ? ` (${fromLabel})` : ` (${fromLabel} – ${toLabel})`;
        })()
      : '';
  const periodPhrase = period.allTime
    ? `Across **all logged time**${spanSuffix}`
    : `In **${period.label}**`;

  const showMerchantBreakdown = Boolean(filter && topCats.length <= 1 && topMerchants.length > 0);

  let answer;
  if (count === 0 && filter) {
    answer = `${periodPhrase}, no expenses matched **${subject}** (**₹0** across **0** transactions).`;
  } else if (filter) {
    answer =
      `${periodPhrase}, you spent **${formatInr(total)}** on **${subject}** across **${count}** transaction${count === 1 ? '' : 's'}.` +
      (showMerchantBreakdown && topMerchants[0]
        ? ` Top merchant/item: **${topMerchants[0].name}** (${formatInr(topMerchants[0].spent)}).`
        : topCats[0]
          ? ` Top category: **${topCats[0].name}** (${formatInr(topCats[0].spent)}).`
          : '');
  } else {
    answer =
      `${periodPhrase}, your **expenses** totalled **${formatInr(total)}** across **${count}** transaction${count === 1 ? '' : 's'}.` +
      (topCats[0] ? ` Top category: **${topCats[0].name}** (${formatInr(topCats[0].spent)}).` : '');
  }

  const thirdMetric =
    count === 0
      ? { label: filter ? 'Matched' : 'Top Category', value: 'None' }
      : showMerchantBreakdown
        ? { label: 'Top Merchant', value: topMerchants[0]?.name || 'N/A' }
        : { label: 'Top Category', value: topCats[0]?.name || 'N/A' };

  const table =
    count === 0
      ? null
      : showMerchantBreakdown
        ? {
            columns: ['Merchant / Item', 'Transactions', 'Personal Spend'],
            rows: topMerchants.map((m) => [m.name, String(m.count), formatInr(m.spent)]),
          }
        : {
            columns: ['Category', 'Transactions', 'Personal Spend'],
            rows: topCats.map((c) => [c.name, String(c.count), formatInr(c.spent)]),
          };

  return {
    toolUsed: 'spending_summary',
    answer,
    metrics: [
      { label: `${period.label} Total`, value: formatInr(total) },
      { label: 'Transactions', value: String(count) },
      thirdMetric,
    ],
    table,
    followUps: filter
      ? [
          `Compare this month vs last month on ${filter.phrase}`,
          `What is my Safe-to-Spend balance?`,
        ]
      : [
          `Compare this month vs last month`,
          `What is my Safe-to-Spend balance?`,
        ],
  };
};

module.exports = {
  redactPii,
  parseIndianAmountToken,
  classifyIntent,
  runComparePeriodsTool,
  runExplainSpikeTool,
  runLoanPrepaymentTool,
  runNetWorthTool,
  runCashflowTool,
  runSpendingSummaryTool,
};
