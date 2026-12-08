'use strict';

/**
 * Pure IST (UTC+05:30) domain logic for Step 6:
 * Rollover Budgets & Visual Sinking Funds (Goals).
 */

const { toCivil } = require('./schedule');
const { toPaise, fromPaise } = require('./cashflow');
const { computePersonalSpendByCategory } = require('./splitsAndTags');

/**
 * Computes monthly budget summaries including optional rollover carry-in from
 * the previous month's unused budget and split/reimbursable-aware spend.
 */
const computeRolloverBudgetSummaries = ({
  budgets,
  currentMonthExpenses,
  prevMonthExpenses,
  month,
}) => {
  const curSpend = computePersonalSpendByCategory(currentMonthExpenses || []);
  const prevSpend = computePersonalSpendByCategory(prevMonthExpenses || []);

  const summaries = (budgets || []).map((b) => {
    const basePaise = Math.max(0, toPaise(b.amount));
    const storedRolloverPaise = Math.max(0, toPaise(b.rolloverBalance || 0));
    const spentPaise = curSpend.byCategoryPaise[b.categoryId] || 0;

    let carryInPaise = 0;
    if (b.rolloverEnabled && b.period === 'MONTHLY') {
      const prevSpentPaise = prevSpend.byCategoryPaise[b.categoryId] || 0;
      const prevUnusedPaise = Math.max(0, basePaise - prevSpentPaise);
      carryInPaise = storedRolloverPaise > 0 ? storedRolloverPaise : prevUnusedPaise;
    }

    const effectiveLimitPaise = basePaise + carryInPaise;
    const remainingPaise = Math.max(0, effectiveLimitPaise - spentPaise);
    const overByPaise = Math.max(0, spentPaise - effectiveLimitPaise);
    const percentUsed =
      effectiveLimitPaise > 0
        ? Math.round((spentPaise / effectiveLimitPaise) * 1000) / 10
        : 0;

    let status = 'ON_TRACK';
    if (effectiveLimitPaise > 0 && spentPaise > effectiveLimitPaise) {
      status = 'EXCEEDED';
    } else if (effectiveLimitPaise > 0 && percentUsed >= 80) {
      status = 'WARNING';
    }

    return {
      id: b.id,
      categoryId: b.categoryId,
      category: b.category || null,
      period: b.period,
      amount: fromPaise(basePaise),
      rolloverEnabled: Boolean(b.rolloverEnabled),
      rolloverBalance: fromPaise(storedRolloverPaise),
      carryInAmount: fromPaise(carryInPaise),
      effectiveLimit: fromPaise(effectiveLimitPaise),
      spent: fromPaise(spentPaise),
      remaining: fromPaise(remainingPaise),
      overBy: fromPaise(overByPaise),
      percentUsed,
      status,
    };
  });

  return {
    month: month || null,
    budgets: summaries,
    reimbursablePending: fromPaise(curSpend.reimbursablePendingPaise),
    reimbursableSettled: fromPaise(curSpend.reimbursableSettledPaise),
  };
};

/**
 * Pure IST civil calendar month difference between two instants:
 * `(targetYear - nowYear) * 12 + (targetMonth - nowMonth)`, clamped at >= 0.
 */
const istMonthsBetween = (nowInstant, targetInstant) => {
  if (!targetInstant) return null;
  const target = new Date(targetInstant);
  if (Number.isNaN(target.getTime())) return null;

  const nowCivil = toCivil(new Date(nowInstant));
  const targetCivil = toCivil(target);

  const rawDiff =
    (targetCivil.year - nowCivil.year) * 12 + (targetCivil.monthIndex - nowCivil.monthIndex);
  return Math.max(0, rawDiff);
};

/**
 * Computes progress, required monthly contribution, and pacing status for a
 * sinking fund Goal linked to `SAVINGS` expenses.
 */
const computeGoalSummary = (goal, linkedSavingsExpenses = [], now = new Date()) => {
  const nowCivil = toCivil(new Date(now));
  const targetPaise = Math.max(0, toPaise(goal.targetAmount));
  const offsetPaise = Math.max(0, toPaise(goal.savedOffset || 0));

  let ledgerSavedPaise = 0;
  let currentMonthContributedPaise = 0;

  for (const exp of linkedSavingsExpenses || []) {
    if (!exp) continue;
    if (exp.type && exp.type !== 'SAVINGS') continue;
    const paise = Math.max(0, toPaise(exp.amount));
    ledgerSavedPaise += paise;

    if (exp.date) {
      const expCivil = toCivil(new Date(exp.date));
      if (expCivil.year === nowCivil.year && expCivil.monthIndex === nowCivil.monthIndex) {
        currentMonthContributedPaise += paise;
      }
    }
  }

  const currentSavedPaise = offsetPaise + ledgerSavedPaise;
  const remainingPaise = Math.max(0, targetPaise - currentSavedPaise);
  const progressPercent =
    targetPaise > 0 ? Math.min(100, Math.round((currentSavedPaise / targetPaise) * 1000) / 10) : 0;

  const monthsRemaining = goal.targetDate ? istMonthsBetween(now, goal.targetDate) : null;

  let requiredMonthlyPaise = null;
  if (remainingPaise === 0) {
    requiredMonthlyPaise = 0;
  } else if (monthsRemaining !== null) {
    const divisor = Math.max(1, monthsRemaining);
    requiredMonthlyPaise = Math.ceil(remainingPaise / divisor);
  }

  let pacingStatus = 'NO_DEADLINE';
  if (remainingPaise === 0 || goal.status === 'COMPLETED') {
    pacingStatus = 'COMPLETED';
  } else if (monthsRemaining !== null) {
    if (monthsRemaining === 0 && remainingPaise > 0) {
      pacingStatus = 'BEHIND';
    } else if (requiredMonthlyPaise !== null && currentMonthContributedPaise >= requiredMonthlyPaise) {
      pacingStatus = 'ON_PACE';
    } else {
      pacingStatus = currentMonthContributedPaise > 0 ? 'ON_TRACK' : 'BEHIND';
    }
  }

  return {
    id: goal.id,
    name: goal.name,
    icon: goal.icon || '🎯',
    color: goal.color || '#10b981',
    targetAmount: fromPaise(targetPaise),
    savedOffset: fromPaise(offsetPaise),
    ledgerSaved: fromPaise(ledgerSavedPaise),
    currentSaved: fromPaise(currentSavedPaise),
    remaining: fromPaise(remainingPaise),
    progressPercent,
    targetDate: goal.targetDate || null,
    monthsRemaining,
    requiredMonthlyContribution:
      requiredMonthlyPaise === null ? null : fromPaise(requiredMonthlyPaise),
    currentMonthContributed: fromPaise(currentMonthContributedPaise),
    pacingStatus,
    status: remainingPaise === 0 ? 'COMPLETED' : goal.status || 'ACTIVE',
    categoryId: goal.categoryId || null,
    category: goal.category || null,
    note: goal.note || null,
    contributionCount: (linkedSavingsExpenses || []).length,
    createdAt: goal.createdAt || null,
  };
};

module.exports = {
  computeRolloverBudgetSummaries,
  istMonthsBetween,
  computeGoalSummary,
};
