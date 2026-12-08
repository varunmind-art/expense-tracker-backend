'use strict';

/**
 * Pure domain helpers for Step 5: Transaction Splits (category + reimbursable
 * friend shares), Custom Tags, and Spending Watchlists.
 */

const { toPaise, fromPaise } = require('./cashflow');

const MAX_TAG_LENGTH = 32;
const MAX_SPLIT_NOTE_LENGTH = 200;
const MAX_OWED_BY_LENGTH = 80;
const VALID_WATCHLIST_TYPES = ['MERCHANT', 'CATEGORY', 'TAG'];

/**
 * Validates and normalises a replacement list of splits for a single Expense.
 *
 * Empty array clears splits cleanly. Non-empty arrays must sum in integer
 * paise to the parent expense amount.
 *
 * @param {number|string|object} expenseAmount
 * @param {unknown} rawSplits
 * @returns {{ ok: boolean, value?: Array<object>, error?: string }}
 */
const validateExpenseSplits = (expenseAmount, rawSplits) => {
  if (!Array.isArray(rawSplits)) {
    return { ok: false, error: 'splits must be an array.' };
  }

  if (rawSplits.length === 0) {
    return { ok: true, value: [] };
  }

  const parentPaise = toPaise(expenseAmount);
  if (parentPaise <= 0) {
    return { ok: false, error: 'Expense amount must be positive.' };
  }

  const normalised = [];
  let sumPaise = 0;

  for (let i = 0; i < rawSplits.length; i += 1) {
    const item = rawSplits[i];
    if (!item || typeof item !== 'object') {
      return { ok: false, error: `Split at index ${i} must be an object.` };
    }

    const splitPaise = toPaise(item.amount);
    if (splitPaise <= 0) {
      return { ok: false, error: `Split at index ${i} must have a positive amount.` };
    }

    if (typeof item.categoryId !== 'string' || item.categoryId.trim() === '') {
      return { ok: false, error: `Split at index ${i} must specify categoryId.` };
    }

    const isReimbursable = Boolean(item.isReimbursable);
    const isSettled = isReimbursable ? Boolean(item.isSettled) : false;

    const note =
      typeof item.note === 'string' && item.note.trim() !== ''
        ? item.note.trim().slice(0, MAX_SPLIT_NOTE_LENGTH)
        : null;

    const owedBy =
      isReimbursable && typeof item.owedBy === 'string' && item.owedBy.trim() !== ''
        ? item.owedBy.trim().slice(0, MAX_OWED_BY_LENGTH)
        : null;

    sumPaise += splitPaise;
    normalised.push({
      categoryId: item.categoryId.trim(),
      amount: fromPaise(splitPaise),
      amountPaise: splitPaise,
      note,
      isReimbursable,
      owedBy,
      isSettled,
    });
  }

  if (sumPaise !== parentPaise) {
    return {
      ok: false,
      error: `Split amounts (₹${fromPaise(sumPaise).toFixed(2)}) must sum exactly to expense amount (₹${fromPaise(parentPaise).toFixed(2)}).`,
    };
  }

  return { ok: true, value: normalised };
};

/**
 * Computes personal EXPENSE spend by category after applying category splits
 * and excluding reimbursable ("Owed to me") shares.
 *
 * @param {Array<object>} expenses
 */
const computePersonalSpendByCategory = (expenses) => {
  const byCategoryPaise = Object.create(null);
  let totalPersonalPaise = 0;
  let reimbursablePendingPaise = 0;
  let reimbursableSettledPaise = 0;

  for (const exp of expenses || []) {
    if (!exp || (exp.type && exp.type !== 'EXPENSE')) continue;

    if (Array.isArray(exp.splits) && exp.splits.length > 0) {
      for (const split of exp.splits) {
        const paise = toPaise(split.amount);
        if (paise <= 0) continue;

        if (split.isReimbursable) {
          if (split.isSettled) {
            reimbursableSettledPaise += paise;
          } else {
            reimbursablePendingPaise += paise;
          }
        } else if (split.categoryId) {
          byCategoryPaise[split.categoryId] = (byCategoryPaise[split.categoryId] || 0) + paise;
          totalPersonalPaise += paise;
        }
      }
    } else {
      const paise = toPaise(exp.amount);
      if (paise <= 0) continue;
      if (exp.categoryId) {
        byCategoryPaise[exp.categoryId] = (byCategoryPaise[exp.categoryId] || 0) + paise;
      }
      totalPersonalPaise += paise;
    }
  }

  return {
    byCategoryPaise,
    totalPersonalPaise,
    reimbursablePendingPaise,
    reimbursableSettledPaise,
  };
};

/**
 * Returns the personal (non-reimbursable) portion of a single EXPENSE in paise.
 */
const personalExpensePaise = (expense) => {
  if (!expense || (expense.type && expense.type !== 'EXPENSE')) return 0;
  if (Array.isArray(expense.splits) && expense.splits.length > 0) {
    let sum = 0;
    for (const s of expense.splits) {
      if (!s.isReimbursable) sum += Math.max(0, toPaise(s.amount));
    }
    return sum;
  }
  return Math.max(0, toPaise(expense.amount));
};

/**
 * Normalises a custom tag name (strips leading #, collapses whitespace).
 * @param {unknown} raw
 */
const normaliseTagName = (raw) => {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Tag name must be a string.' };
  }
  const cleaned = raw.trim().replace(/^#+/, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    return { ok: false, error: 'Tag name is required.' };
  }
  if (cleaned.length > MAX_TAG_LENGTH) {
    return { ok: false, error: `Tag name cannot exceed ${MAX_TAG_LENGTH} characters.` };
  }
  return { ok: true, value: cleaned };
};

/**
 * Evaluates active/all watchlists against a list of IST-month expenses.
 */
const evaluateWatchlists = (watchlists, monthExpenses) => {
  const onlyExpenses = (monthExpenses || []).filter((e) => !e.type || e.type === 'EXPENSE');
  const { byCategoryPaise } = computePersonalSpendByCategory(onlyExpenses);

  return (watchlists || []).map((wl) => {
    const capPaise = Math.max(0, toPaise(wl.monthlyCap));
    const alertPct = Number.isInteger(wl.alertPercent) ? wl.alertPercent : 80;
    let spentPaise = 0;
    let txCount = 0;

    if (wl.targetType === 'CATEGORY' && wl.categoryId) {
      spentPaise = byCategoryPaise[wl.categoryId] || 0;
      for (const exp of onlyExpenses) {
        const matchesDirect =
          (!exp.splits || exp.splits.length === 0) && exp.categoryId === wl.categoryId;
        const matchesSplit =
          Array.isArray(exp.splits) &&
          exp.splits.some((s) => !s.isReimbursable && s.categoryId === wl.categoryId);
        if (matchesDirect || matchesSplit) txCount += 1;
      }
    } else if (wl.targetType === 'MERCHANT' && wl.merchantName) {
      const needle = wl.merchantName.trim().toLowerCase();
      for (const exp of onlyExpenses) {
        const hay = (exp.merchant || '').toLowerCase();
        if (needle && hay.includes(needle)) {
          const share = personalExpensePaise(exp);
          if (share > 0) {
            spentPaise += share;
            txCount += 1;
          }
        }
      }
    } else if (wl.targetType === 'TAG' && wl.tagId) {
      for (const exp of onlyExpenses) {
        const hasTag =
          Array.isArray(exp.tags) &&
          exp.tags.some((t) => t.tagId === wl.tagId || t.id === wl.tagId || t.tag?.id === wl.tagId);
        if (hasTag) {
          const share = personalExpensePaise(exp);
          if (share > 0) {
            spentPaise += share;
            txCount += 1;
          }
        }
      }
    }

    const percentUsed =
      capPaise > 0 ? Math.round((spentPaise / capPaise) * 1000) / 10 : 0;
    const remainingPaise = Math.max(0, capPaise - spentPaise);
    const overByPaise = Math.max(0, spentPaise - capPaise);

    let status = 'ON_TRACK';
    if (capPaise > 0 && spentPaise > capPaise) {
      status = 'EXCEEDED';
    } else if (capPaise > 0 && percentUsed >= alertPct) {
      status = 'WARNING';
    }

    return {
      ...wl,
      monthlyCap: fromPaise(capPaise),
      spent: fromPaise(spentPaise),
      remaining: fromPaise(remainingPaise),
      overBy: fromPaise(overByPaise),
      percentUsed,
      alertPercent: alertPct,
      status,
      transactionCount: txCount,
    };
  });
};

module.exports = {
  MAX_TAG_LENGTH,
  VALID_WATCHLIST_TYPES,
  validateExpenseSplits,
  computePersonalSpendByCategory,
  personalExpensePaise,
  normaliseTagName,
  evaluateWatchlists,
};
