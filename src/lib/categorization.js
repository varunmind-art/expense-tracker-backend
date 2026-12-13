'use strict';

/**
 * Pure, zero-DB Self-Learning Categorization & Rule Evaluation Engine.
 * Evaluates explicit user rules, learned merchant defaults, and learned rules
 * with deterministic precedence and ReDoS-safe regex matching.
 */

const MATCH_FIELDS = Object.freeze(['MERCHANT', 'NOTE', 'ANY']);
const MATCH_TYPES = Object.freeze(['CONTAINS', 'EXACT', 'REGEX']);
const RULE_ENTRY_TYPES = Object.freeze(['EXPENSE', 'SAVINGS', 'TRANSFER']);
const RULE_SOURCES = Object.freeze(['USER', 'LEARNED']);
const MAX_AMOUNT = 99999999.99;

const GENERIC_MERCHANT_PLACEHOLDERS = new Set([
  'unknown',
  'yes bank transaction',
  'icici bank transaction',
  'amazon pay transaction',
  'hdfc bank transaction',
  'axis bank transaction',
  'sbi transaction',
  'union bank transaction',
  'bank transaction',
]);

const UNMATCHED_RESULT = Object.freeze({
  matched: false,
  categoryId: null,
  paymentChannel: null,
  entryType: null,
  matchedBy: null,
  ruleId: null,
  merchantId: null,
  merchantName: null,
});

/**
 * Reject overly long, invalid, or catastrophic-backtracking regex patterns.
 */
const isSafeRegexPattern = (pattern) => {
  if (typeof pattern !== 'string') return false;
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > 120) return false;

  // Guard against nested/stacked quantifiers that trigger ReDoS.
  if (
    /\([^)]*[+*{][^)]*\)[+*{]/.test(trimmed) ||
    /[+*]{2,}/.test(trimmed) ||
    /\{[0-9,]+\}[+*{]/.test(trimmed)
  ) {
    return false;
  }

  try {
    // eslint-disable-next-line no-new
    new RegExp(trimmed, 'i');
    return true;
  } catch {
    return false;
  }
};

const parseOptionalRuleAmount = (value, label) => {
  if (value === undefined) return { ok: true, provided: false, value: undefined };
  if (value === null || value === '') return { ok: true, provided: true, value: null };
  if (typeof value === 'boolean' || typeof value === 'object') {
    return { ok: false, error: `${label} must be a non-negative number.` };
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > MAX_AMOUNT) {
    return { ok: false, error: `${label} must be between 0 and ${MAX_AMOUNT}.` };
  }
  return { ok: true, provided: true, value: Number(num.toFixed(2)) };
};

/**
 * Validate create or partial-update payload for a CategorizationRule.
 */
const validateRuleInput = (body, { partial = false } = {}) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }

  const data = {};

  if (!partial || body.pattern !== undefined) {
    if (typeof body.pattern !== 'string' || !body.pattern.trim()) {
      return { ok: false, error: 'pattern is required and cannot be blank.' };
    }
    const trimmedPattern = body.pattern.trim();
    if (trimmedPattern.length > 200) {
      return { ok: false, error: 'pattern must be 200 characters or fewer.' };
    }
    data.pattern = trimmedPattern;
  }

  if (body.name !== undefined) {
    if (body.name === null || body.name === '') {
      data.name = null;
    } else if (typeof body.name !== 'string') {
      return { ok: false, error: 'name must be a string.' };
    } else {
      const trimmedName = body.name.trim();
      if (trimmedName.length > 100) {
        return { ok: false, error: 'name must be 100 characters or fewer.' };
      }
      data.name = trimmedName || null;
    }
  }

  if (!partial || body.matchField !== undefined) {
    const rawField =
      body.matchField === undefined || body.matchField === null || body.matchField === ''
        ? 'MERCHANT'
        : String(body.matchField).trim().toUpperCase();
    if (!MATCH_FIELDS.includes(rawField)) {
      return { ok: false, error: `matchField must be one of: ${MATCH_FIELDS.join(', ')}.` };
    }
    data.matchField = rawField;
  }

  if (!partial || body.matchType !== undefined) {
    const rawType =
      body.matchType === undefined || body.matchType === null || body.matchType === ''
        ? 'CONTAINS'
        : String(body.matchType).trim().toUpperCase();
    if (!MATCH_TYPES.includes(rawType)) {
      return { ok: false, error: `matchType must be one of: ${MATCH_TYPES.join(', ')}.` };
    }
    data.matchType = rawType;
  }

  if (data.matchType === 'REGEX' && data.pattern !== undefined && !isSafeRegexPattern(data.pattern)) {
    return { ok: false, error: 'Invalid or unsafe REGEX pattern.' };
  }

  const parsedMin = parseOptionalRuleAmount(body.minAmount, 'minAmount');
  if (!parsedMin.ok) return parsedMin;
  if (parsedMin.provided) data.minAmount = parsedMin.value;

  const parsedMax = parseOptionalRuleAmount(body.maxAmount, 'maxAmount');
  if (!parsedMax.ok) return parsedMax;
  if (parsedMax.provided) data.maxAmount = parsedMax.value;

  if (
    data.minAmount !== undefined &&
    data.minAmount !== null &&
    data.maxAmount !== undefined &&
    data.maxAmount !== null &&
    data.minAmount > data.maxAmount
  ) {
    return { ok: false, error: 'minAmount cannot exceed maxAmount.' };
  }

  if (!partial || body.priority !== undefined) {
    if (body.priority === undefined || body.priority === null || body.priority === '') {
      data.priority = 100;
    } else if (
      typeof body.priority === 'boolean' ||
      typeof body.priority === 'object' ||
      !Number.isInteger(Number(body.priority)) ||
      Number(body.priority) < 1 ||
      Number(body.priority) > 10000
    ) {
      return { ok: false, error: 'priority must be an integer between 1 and 10000.' };
    } else {
      data.priority = Number(body.priority);
    }
  }

  if (body.entryType !== undefined) {
    if (body.entryType === null || body.entryType === '') {
      data.entryType = null;
    } else if (typeof body.entryType !== 'string') {
      return { ok: false, error: 'entryType must be a string.' };
    } else {
      const upper = body.entryType.trim().toUpperCase();
      if (!RULE_ENTRY_TYPES.includes(upper)) {
        return {
          ok: false,
          error: `entryType must be one of: ${RULE_ENTRY_TYPES.join(', ')}.`,
        };
      }
      data.entryType = upper;
    }
  }

  if (!partial || body.isActive !== undefined) {
    if (body.isActive === undefined) {
      data.isActive = true;
    } else if (typeof body.isActive !== 'boolean') {
      return { ok: false, error: 'isActive must be a boolean.' };
    } else {
      data.isActive = body.isActive;
    }
  }

  if (body.categoryId !== undefined) {
    if (body.categoryId === null || body.categoryId === '') {
      data.categoryId = null;
    } else if (typeof body.categoryId !== 'string') {
      return { ok: false, error: 'categoryId must be a string.' };
    } else {
      data.categoryId = body.categoryId.trim() || null;
    }
  }

  if (body.defaultPaymentChannel !== undefined) {
    if (body.defaultPaymentChannel === null || body.defaultPaymentChannel === '') {
      data.defaultPaymentChannel = null;
    } else if (typeof body.defaultPaymentChannel !== 'string') {
      return { ok: false, error: 'defaultPaymentChannel must be a string.' };
    } else {
      data.defaultPaymentChannel = body.defaultPaymentChannel.trim() || null;
    }
  }

  if (!partial) {
    if (!data.categoryId && !data.defaultPaymentChannel && !data.entryType) {
      return {
        ok: false,
        error: 'Rule must specify at least one of categoryId, defaultPaymentChannel, or entryType.',
      };
    }
  }

  return { ok: true, data };
};

const collectCandidates = (matchField, tx) => {
  const raw = [];
  if (matchField === 'MERCHANT') {
    raw.push(tx?.merchant, tx?.rawMerchant);
  } else if (matchField === 'NOTE') {
    raw.push(tx?.note);
  } else if (matchField === 'ANY') {
    raw.push(tx?.merchant, tx?.rawMerchant, tx?.note);
  }

  const seen = new Set();
  const candidates = [];
  for (const val of raw) {
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(trimmed);
    }
  }
  return candidates;
};

/**
 * Evaluate whether a single CategorizationRule matches a transaction payload.
 */
const matchesRule = (rule, tx = {}) => {
  if (!rule || rule.isActive === false) return false;
  const pattern = typeof rule.pattern === 'string' ? rule.pattern.trim() : '';
  if (!pattern) return false;

  const hasAmount =
    tx.amount !== undefined &&
    tx.amount !== null &&
    tx.amount !== '' &&
    Number.isFinite(Number(tx.amount));
  const txAmount = hasAmount ? Number(tx.amount) : null;

  if (rule.minAmount !== undefined && rule.minAmount !== null) {
    const min = Number(rule.minAmount);
    if (txAmount === null || txAmount < min) return false;
  }
  if (rule.maxAmount !== undefined && rule.maxAmount !== null) {
    const max = Number(rule.maxAmount);
    if (txAmount === null || txAmount > max) return false;
  }

  const field = String(rule.matchField || 'MERCHANT').toUpperCase();
  const candidates = collectCandidates(field, tx);
  if (candidates.length === 0) return false;

  const matchType = String(rule.matchType || 'CONTAINS').toUpperCase();
  const patLower = pattern.toLowerCase();

  if (matchType === 'EXACT') {
    return candidates.some((c) => c.toLowerCase() === patLower);
  }

  if (matchType === 'CONTAINS') {
    return candidates.some((c) => c.toLowerCase().includes(patLower));
  }

  if (matchType === 'REGEX') {
    if (!isSafeRegexPattern(pattern)) return false;
    try {
      const re = new RegExp(pattern, 'i');
      return candidates.some((c) => re.test(c));
    } catch {
      return false;
    }
  }

  return false;
};

/**
 * Find the first active Merchant row matching `merchant` or `rawMerchant`
 * (by canonical name or aliases[]) that carries a learned default.
 */
const findMatchingMerchantDefault = (merchants = [], { merchant, rawMerchant } = {}) => {
  const inputs = [];
  for (const val of [merchant, rawMerchant]) {
    if (typeof val === 'string' && val.trim()) {
      inputs.push(val.trim().toLowerCase());
    }
  }
  if (inputs.length === 0 || !Array.isArray(merchants)) return null;

  for (const m of merchants) {
    if (!m || m.isActive === false) continue;
    if (!m.defaultCategoryId && !m.defaultPaymentChannel) continue;

    const names = [m.name, ...(Array.isArray(m.aliases) ? m.aliases : [])]
      .filter((n) => typeof n === 'string' && n.trim())
      .map((n) => n.trim().toLowerCase());

    if (inputs.some((inp) => names.includes(inp))) {
      return m;
    }
  }

  return null;
};

const sortRulesDeterministically = (rules = []) =>
  rules
    .filter((r) => r && r.isActive !== false)
    .slice()
    .sort((a, b) => {
      const pA = Number.isInteger(a.priority) ? a.priority : 100;
      const pB = Number.isInteger(b.priority) ? b.priority : 100;
      if (pA !== pB) return pA - pB;

      const tA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const tB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      if (tA !== tB) return tA - tB;

      return String(a.id || '').localeCompare(String(b.id || ''));
    });

/**
 * Evaluate categorization suggestion with deterministic precedence:
 *   1. Active USER rules (priority ASC, createdAt ASC)
 *   2. Learned Merchant defaults
 *   3. Active LEARNED rules
 */
const evaluateCategorization = ({
  merchant,
  rawMerchant,
  note,
  amount,
  rules = [],
  merchants = [],
} = {}) => {
  const tx = { merchant, rawMerchant, note, amount };
  const sortedRules = sortRulesDeterministically(rules);
  const userRules = sortedRules.filter((r) => r.source !== 'LEARNED');
  const learnedRules = sortedRules.filter((r) => r.source === 'LEARNED');
  const merchantMatch = findMatchingMerchantDefault(merchants, { merchant, rawMerchant });

  const matchedUserRule = userRules.find((r) => matchesRule(r, tx));
  if (matchedUserRule) {
    return {
      matched: true,
      categoryId: matchedUserRule.categoryId || merchantMatch?.defaultCategoryId || null,
      paymentChannel:
        matchedUserRule.defaultPaymentChannel || merchantMatch?.defaultPaymentChannel || null,
      entryType: matchedUserRule.entryType || null,
      matchedBy: 'USER_RULE',
      ruleId: matchedUserRule.id || null,
      merchantId: merchantMatch?.id || null,
      merchantName: merchantMatch?.name || null,
    };
  }

  if (merchantMatch) {
    return {
      matched: true,
      categoryId: merchantMatch.defaultCategoryId || null,
      paymentChannel: merchantMatch.defaultPaymentChannel || null,
      entryType: null,
      matchedBy: 'MERCHANT_DEFAULT',
      ruleId: null,
      merchantId: merchantMatch.id || null,
      merchantName: merchantMatch.name || null,
    };
  }

  const matchedLearnedRule = learnedRules.find((r) => matchesRule(r, tx));
  if (matchedLearnedRule) {
    return {
      matched: true,
      categoryId: matchedLearnedRule.categoryId || null,
      paymentChannel: matchedLearnedRule.defaultPaymentChannel || null,
      entryType: matchedLearnedRule.entryType || null,
      matchedBy: 'LEARNED_RULE',
      ruleId: matchedLearnedRule.id || null,
      merchantId: null,
      merchantName: null,
    };
  }

  return { ...UNMATCHED_RESULT };
};

module.exports = {
  MATCH_FIELDS,
  MATCH_TYPES,
  RULE_ENTRY_TYPES,
  RULE_SOURCES,
  GENERIC_MERCHANT_PLACEHOLDERS,
  UNMATCHED_RESULT,
  isSafeRegexPattern,
  validateRuleInput,
  matchesRule,
  findMatchingMerchantDefault,
  evaluateCategorization,
};
