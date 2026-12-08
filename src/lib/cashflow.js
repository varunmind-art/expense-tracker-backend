'use strict';

/**
 * Pure, timezone-invariant (IST, UTC+05:30) Safe-to-Spend and 90-Day Cash-Flow
 * Forecast engine. Zero database dependencies and zero host-local Date calls.
 */

const {
  APP_UTC_OFFSET_MINUTES,
  parseMonth,
  monthRangeForInstant,
  isWithin,
} = require('./dateRange');
const {
  isSupportedFrequency,
  daysInMonth,
  toCivil,
  fromCivil,
  computeNextExecution,
  periodKey,
  startOfAppDay,
} = require('./schedule');

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Convert a Decimal/number/string amount into integer paise to prevent float drift. */
const toPaise = (value) => {
  const num = Number(value ?? 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100);
};

/** Convert integer paise back into a 2-decimal rupee number. */
const fromPaise = (paise) => Number((Number(paise || 0) / 100).toFixed(2));

/** Normalise a Budget row into a monthly-equivalent amount in integer paise. */
const normaliseBudgetToMonthlyPaise = (budget, monthDays) => {
  if (!budget) return 0;
  const amountPaise = toPaise(budget.amount);
  if (amountPaise <= 0) return 0;

  if (budget.period === 'MONTHLY') return amountPaise;
  if (budget.period === 'WEEKLY') {
    const days = Number.isInteger(monthDays) && monthDays > 0 ? monthDays : 30;
    return Math.round((amountPaise * days) / 7);
  }
  if (budget.period === 'YEARLY') {
    return Math.round(amountPaise / 12);
  }
  return 0;
};

/**
 * Project active recurring rule occurrences falling inside [rangeStart, rangeEnd).
 * Anchored at IST civil midnight of `rule.nextExecution` and advanced via
 * `computeNextExecution`.
 */
const projectRecurringOccurrences = (rule, rangeStart, rangeEnd, maxOccurrences = 400) => {
  if (!rule || rule.isActive === false) return [];
  if (!isSupportedFrequency(rule.frequency)) return [];

  const amountPaise = toPaise(rule.amount);
  if (amountPaise <= 0) return [];

  const nextExec = new Date(rule.nextExecution);
  if (Number.isNaN(nextExec.getTime())) return [];

  const startMs = new Date(rangeStart).getTime();
  const endMs = new Date(rangeEnd).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return [];

  const initialCivil = toCivil(nextExec);
  let cursor = fromCivil(initialCivil.year, initialCivil.monthIndex, initialCivil.day);

  const occurrences = [];
  for (let iterations = 0; iterations < maxOccurrences && cursor.getTime() < endMs; iterations += 1) {
    if (cursor.getTime() >= startMs) {
      occurrences.push({
        date: new Date(cursor),
        dateKey: periodKey(cursor),
        amountPaise,
      });
    }

    const next = computeNextExecution(rule.frequency, rule.dayOfMonth, rule.dayOfWeek, cursor);
    if (!next || next.getTime() <= cursor.getTime()) break;
    cursor = next;
  }

  return occurrences;
};

/**
 * Derive a monthly income baseline and typical payday (1..28) from prior
 * months' Income records in IST.
 */
const computeHistoricalIncomeBaseline = (
  historicalIncomes = [],
  offsetMinutes = APP_UTC_OFFSET_MINUTES
) => {
  if (!Array.isArray(historicalIncomes) || historicalIncomes.length === 0) {
    return {
      baselineMonthlyPaise: 0,
      monthsWithIncome: 0,
      paydayDayOfMonth: 1,
    };
  }

  const byMonth = new Map();
  const salaryDays = [];
  const allDays = [];

  for (const row of historicalIncomes) {
    if (!row || !row.date) continue;
    const instant = new Date(row.date);
    if (Number.isNaN(instant.getTime())) continue;

    const amountPaise = toPaise(row.amount);
    if (amountPaise <= 0) continue;

    const range = monthRangeForInstant(instant, offsetMinutes);
    if (range?.label) {
      byMonth.set(range.label, (byMonth.get(range.label) || 0) + amountPaise);
    }

    const day = toCivil(instant).day;
    allDays.push(day);
    if (String(row.source || '').toUpperCase() === 'SALARY') {
      salaryDays.push(day);
    }
  }

  const nonZeroMonths = [...byMonth.values()].filter((v) => v > 0);
  const monthsWithIncome = nonZeroMonths.length;
  const baselineMonthlyPaise =
    monthsWithIncome > 0
      ? Math.round(nonZeroMonths.reduce((sum, v) => sum + v, 0) / monthsWithIncome)
      : 0;

  const dayPool = (salaryDays.length > 0 ? salaryDays : allDays).slice().sort((a, b) => a - b);
  let paydayDayOfMonth = 1;
  if (dayPool.length > 0) {
    const mid = Math.floor(dayPool.length / 2);
    const medianDay = dayPool[mid];
    paydayDayOfMonth = Math.min(28, Math.max(1, medianDay));
  }

  return {
    baselineMonthlyPaise,
    monthsWithIncome,
    paydayDayOfMonth,
  };
};

const sumByPaise = (rows, getter) =>
  (Array.isArray(rows) ? rows : []).reduce((sum, row) => sum + toPaise(getter(row)), 0);

const buildCardStatementMeta = (stmt) => {
  const totalPaise = toPaise(stmt?.amount);
  const paidPaise = sumByPaise(stmt?.transfers, (t) => t?.amount);
  const remainingPaise = Math.max(0, totalPaise - paidPaise);
  return { totalPaise, paidPaise, remainingPaise };
};

/**
 * Compute monthly Safe-to-Spend and a daily 30/60/90-day cash-flow runway.
 */
const computeCashflowInsights = ({
  monthWindow,
  now = new Date(),
  horizonDays = 90,
  monthIncomes = [],
  historicalIncomes = [],
  monthExpenses = [],
  scheduledEmis = [],
  confirmedLoanPayments = [],
  cardStatements = [],
  recurringRules = [],
  budgets = [],
  currentMonthIncomes,
  currentMonthExpenses,
  currentMonthLoanPayments,
} = {}) => {
  if (!monthWindow || !monthWindow.start || !monthWindow.end || !monthWindow.label) {
    throw new Error('Valid monthWindow is required.');
  }

  const parsedMonth = parseMonth(monthWindow.label);
  if (!parsedMonth) {
    throw new Error('Invalid monthWindow.label.');
  }

  const todayStart = startOfAppDay(now);
  if (!todayStart) {
    throw new Error('Invalid now instant.');
  }
  const todayCivil = toCivil(todayStart);

  const totalDaysInMonth = daysInMonth(parsedMonth.year, parsedMonth.monthIndex);
  const isPastMonth = monthWindow.end.getTime() <= todayStart.getTime();
  const isCurrentMonth =
    todayStart.getTime() >= monthWindow.start.getTime() &&
    todayStart.getTime() < monthWindow.end.getTime();

  const daysRemainingInMonth = isCurrentMonth
    ? totalDaysInMonth - todayCivil.day + 1
    : isPastMonth
      ? 0
      : totalDaysInMonth;

  // 1. Expected income
  const actualIncomePaise = sumByPaise(monthIncomes, (i) => i?.amount);
  const { baselineMonthlyPaise, paydayDayOfMonth } = computeHistoricalIncomeBaseline(
    historicalIncomes,
    APP_UTC_OFFSET_MINUTES
  );

  let expectedIncomePaise = 0;
  let incomeSource = 'NONE';
  if (isPastMonth) {
    expectedIncomePaise = actualIncomePaise;
    incomeSource = actualIncomePaise > 0 ? 'ACTUAL' : 'NONE';
  } else if (actualIncomePaise > 0 && baselineMonthlyPaise > 0) {
    expectedIncomePaise = Math.max(actualIncomePaise, baselineMonthlyPaise);
    incomeSource = actualIncomePaise >= baselineMonthlyPaise ? 'ACTUAL' : 'PROJECTED_BASELINE';
  } else if (actualIncomePaise > 0) {
    expectedIncomePaise = actualIncomePaise;
    incomeSource = 'ACTUAL';
  } else if (baselineMonthlyPaise > 0) {
    expectedIncomePaise = baselineMonthlyPaise;
    incomeSource = 'PROJECTED_BASELINE';
  }

  // 2. Monthly outflows & commitments (zero double-counting)
  const expenseRows = Array.isArray(monthExpenses) ? monthExpenses : [];
  const mtdSpendPaise = sumByPaise(
    expenseRows.filter((e) => e?.type !== 'SAVINGS'),
    (e) => e?.amount
  );
  const mtdSavedPaise = sumByPaise(
    expenseRows.filter((e) => e?.type === 'SAVINGS'),
    (e) => e?.amount
  );

  const paidEmisPaise = sumByPaise(confirmedLoanPayments, (p) => p?.totalAmount);
  const scheduledEmiList = Array.isArray(scheduledEmis) ? scheduledEmis : [];
  const upcomingEmisInMonthPaise = sumByPaise(
    scheduledEmiList.filter(
      (e) => e?.status === 'SCHEDULED' && e?.dueDate && isWithin(monthWindow, e.dueDate)
    ),
    (e) => e?.amount
  );
  const committedEmisPaise = paidEmisPaise + upcomingEmisInMonthPaise;

  const statementList = Array.isArray(cardStatements) ? cardStatements : [];
  let upcomingCardStatementsPaise = 0;
  let cardStatementsTotalPaise = 0;
  let cardStatementsPaidPaise = 0;

  for (const stmt of statementList) {
    if (!stmt || !stmt.dueDate || !isWithin(monthWindow, stmt.dueDate)) continue;
    const meta = buildCardStatementMeta(stmt);
    cardStatementsTotalPaise += meta.totalPaise;
    cardStatementsPaidPaise += meta.paidPaise;
    upcomingCardStatementsPaise += meta.remainingPaise;
  }

  const ruleList = Array.isArray(recurringRules) ? recurringRules : [];
  let upcomingRecurringExpensesPaise = 0;
  let upcomingRecurringSavingsPaise = 0;

  for (const rule of ruleList) {
    const occs = projectRecurringOccurrences(rule, monthWindow.start, monthWindow.end);
    const occSum = occs.reduce((sum, o) => sum + o.amountPaise, 0);
    if (rule?.category?.type === 'SAVINGS') {
      upcomingRecurringSavingsPaise += occSum;
    } else {
      upcomingRecurringExpensesPaise += occSum;
    }
  }

  const budgetList = Array.isArray(budgets) ? budgets : [];
  let savingsBudgetTargetPaise = 0;
  let expenseBudgetTotalPaise = 0;
  for (const budget of budgetList) {
    const monthlyPaise = normaliseBudgetToMonthlyPaise(budget, totalDaysInMonth);
    if (budget?.category?.type === 'SAVINGS') {
      savingsBudgetTargetPaise += monthlyPaise;
    } else {
      expenseBudgetTotalPaise += monthlyPaise;
    }
  }

  const savingsCommitmentPaise = Math.max(
    savingsBudgetTargetPaise,
    mtdSavedPaise + upcomingRecurringSavingsPaise
  );
  const remainingSavingsTargetPaise = Math.max(0, savingsCommitmentPaise - mtdSavedPaise);

  const totalCommitmentsPaise =
    committedEmisPaise +
    upcomingCardStatementsPaise +
    upcomingRecurringExpensesPaise +
    savingsCommitmentPaise +
    mtdSpendPaise;

  const monthlySafeToSpendPaise = expectedIncomePaise - totalCommitmentsPaise;
  const dailySafeToSpendPaise =
    daysRemainingInMonth > 0 ? Math.round(monthlySafeToSpendPaise / daysRemainingInMonth) : 0;

  let status = 'HEALTHY';
  if (monthlySafeToSpendPaise < 0) {
    status = 'DEFICIT';
  } else if (expectedIncomePaise === 0 && totalCommitmentsPaise === 0) {
    status = 'NO_INCOME_DATA';
  } else if (expectedIncomePaise > 0 && monthlySafeToSpendPaise / expectedIncomePaise < 0.1) {
    status = 'TIGHT';
  }

  // 3. 30/60/90-Day Cash-Flow Runway anchored at todayStart
  const safeHorizonDays = Number.isInteger(horizonDays) && horizonDays >= 1 ? horizonDays : 90;
  const horizonEnd = fromCivil(
    todayCivil.year,
    todayCivil.monthIndex,
    todayCivil.day + safeHorizonDays
  );
  const horizonWindow = { start: todayStart, end: horizonEnd };

  const curIncomes =
    currentMonthIncomes !== undefined
      ? currentMonthIncomes
      : isCurrentMonth
        ? monthIncomes
        : [];
  const curExpenses =
    currentMonthExpenses !== undefined
      ? currentMonthExpenses
      : isCurrentMonth
        ? expenseRows
        : [];
  const curLoanPayments =
    currentMonthLoanPayments !== undefined
      ? currentMonthLoanPayments
      : isCurrentMonth
        ? confirmedLoanPayments
        : [];

  const currentMonthActualIncomePaise = sumByPaise(curIncomes, (i) => i?.amount);
  const curSpendPaise = sumByPaise(
    (Array.isArray(curExpenses) ? curExpenses : []).filter((e) => e?.type !== 'SAVINGS'),
    (e) => e?.amount
  );
  const curSavedPaise = sumByPaise(
    (Array.isArray(curExpenses) ? curExpenses : []).filter((e) => e?.type === 'SAVINGS'),
    (e) => e?.amount
  );
  const curLoanPaidPaise = sumByPaise(curLoanPayments, (p) => p?.totalAmount);

  const startingBalancePaise =
    currentMonthActualIncomePaise - curSpendPaise - curSavedPaise - curLoanPaidPaise;

  const events = [];

  for (const emi of scheduledEmiList) {
    if (!emi || emi.status !== 'SCHEDULED' || !emi.dueDate) continue;
    const due = new Date(emi.dueDate);
    if (Number.isNaN(due.getTime()) || !isWithin(horizonWindow, due)) continue;
    const amountPaise = toPaise(emi.amount);
    if (amountPaise <= 0) continue;

    const kindLabel = emi.kind === 'PRE_EMI' ? 'Pre-EMI' : 'EMI';
    const loanName = emi.loan?.name || 'Loan';
    events.push({
      dateKey: periodKey(due),
      type: 'LOAN_EMI',
      direction: 'OUTFLOW',
      amountPaise,
      title: `${loanName} ${kindLabel}`,
      referenceId: emi.id || null,
      loanId: emi.loan?.id || null,
      lender: emi.loan?.lender || null,
      sequence: emi.sequence ?? null,
    });
  }

  for (const stmt of statementList) {
    if (!stmt || !stmt.dueDate) continue;
    const due = new Date(stmt.dueDate);
    if (Number.isNaN(due.getTime()) || !isWithin(horizonWindow, due)) continue;
    const { remainingPaise } = buildCardStatementMeta(stmt);
    if (remainingPaise <= 0) continue;

    const cardLabel = stmt.account?.last4
      ? `${stmt.account.name} (••${stmt.account.last4})`
      : stmt.account?.name || 'Credit Card';
    events.push({
      dateKey: periodKey(due),
      type: 'CARD_STATEMENT',
      direction: 'OUTFLOW',
      amountPaise: remainingPaise,
      title: `${cardLabel} Bill Due`,
      referenceId: stmt.id || null,
      accountId: stmt.account?.id || null,
    });
  }

  for (const rule of ruleList) {
    const occs = projectRecurringOccurrences(rule, todayStart, horizonEnd);
    const isSavings = rule?.category?.type === 'SAVINGS';
    for (const occ of occs) {
      events.push({
        dateKey: occ.dateKey,
        type: isSavings ? 'RECURRING_SAVINGS' : 'RECURRING_EXPENSE',
        direction: 'OUTFLOW',
        amountPaise: occ.amountPaise,
        title: rule.description || (isSavings ? 'Recurring Savings' : 'Recurring Expense'),
        referenceId: rule.id || null,
        categoryName: rule.category?.name || null,
      });
    }
  }

  if (baselineMonthlyPaise > 0) {
    let cursorYear = todayCivil.year;
    let cursorMonth = todayCivil.monthIndex;

    while (fromCivil(cursorYear, cursorMonth, 1).getTime() < horizonEnd.getTime()) {
      const clampedDay = Math.min(
        paydayDayOfMonth,
        daysInMonth(cursorYear, cursorMonth)
      );
      const payInstant = fromCivil(cursorYear, cursorMonth, clampedDay);
      const isSameAsCurrentMonth =
        cursorYear === todayCivil.year && cursorMonth === todayCivil.monthIndex;

      if (isWithin(horizonWindow, payInstant)) {
        if (isSameAsCurrentMonth) {
          if (currentMonthActualIncomePaise < baselineMonthlyPaise) {
            const deltaPaise = baselineMonthlyPaise - currentMonthActualIncomePaise;
            events.push({
              dateKey: periodKey(payInstant),
              type: 'PROJECTED_INCOME',
              direction: 'INFLOW',
              amountPaise: deltaPaise,
              title: 'Expected Remaining Monthly Income',
              referenceId: null,
            });
          }
        } else {
          events.push({
            dateKey: periodKey(payInstant),
            type: 'PROJECTED_INCOME',
            direction: 'INFLOW',
            amountPaise: baselineMonthlyPaise,
            title: 'Projected Monthly Income',
            referenceId: null,
          });
        }
      }

      cursorMonth += 1;
      if (cursorMonth > 11) {
        cursorMonth = 0;
        cursorYear += 1;
      }
    }
  }

  const eventsByDate = new Map();
  for (const ev of events) {
    const bucket = eventsByDate.get(ev.dateKey) || [];
    bucket.push(ev);
    eventsByDate.set(ev.dateKey, bucket);
  }

  const daily = [];
  const crunchDates = [];
  let runningBalancePaise = startingBalancePaise;
  const heavyOutflowThresholdPaise =
    expectedIncomePaise > 0 ? Math.round(expectedIncomePaise * 0.25) : 0;

  for (let offset = 0; offset < safeHorizonDays; offset += 1) {
    const dayInstant = new Date(todayStart.getTime() + offset * MS_PER_DAY);
    const dateKey = periodKey(dayInstant);
    const dayEvents = eventsByDate.get(dateKey) || [];

    let inflowPaise = 0;
    let outflowPaise = 0;
    const outflowEvents = [];

    for (const ev of dayEvents) {
      if (ev.direction === 'INFLOW') {
        inflowPaise += ev.amountPaise;
      } else {
        outflowPaise += ev.amountPaise;
        outflowEvents.push(ev);
      }
    }

    const netPaise = inflowPaise - outflowPaise;
    runningBalancePaise += netPaise;

    const reasons = [];
    if (outflowPaise > 0) {
      if (outflowEvents.length >= 2) {
        reasons.push('CLUSTERED_OBLIGATIONS');
      }
      if (heavyOutflowThresholdPaise > 0 && outflowPaise >= heavyOutflowThresholdPaise) {
        reasons.push('HEAVY_OUTFLOW');
      }
      if (runningBalancePaise < 0) {
        reasons.push('DEFICIT_BALANCE');
      }
    }

    const isCrunchDate = reasons.length > 0;

    daily.push({
      date: dateKey,
      inflow: fromPaise(inflowPaise),
      outflow: fromPaise(outflowPaise),
      net: fromPaise(netPaise),
      projectedBalance: fromPaise(runningBalancePaise),
      eventCount: dayEvents.length,
      isCrunchDate,
    });

    if (isCrunchDate) {
      crunchDates.push({
        date: dateKey,
        totalOutflow: fromPaise(outflowPaise),
        projectedBalance: fromPaise(runningBalancePaise),
        reasons,
        events: dayEvents.map((ev) => ({
          type: ev.type,
          direction: ev.direction,
          amount: fromPaise(ev.amountPaise),
          title: ev.title,
        })),
      });
    }
  }

  const milestoneDays = [30, 60, 90].filter((d) => d <= safeHorizonDays);
  if (!milestoneDays.includes(safeHorizonDays)) {
    milestoneDays.push(safeHorizonDays);
  }

  const horizons = milestoneDays.map((days) => {
    const slice = daily.slice(0, days);
    let inflowSumPaise = 0;
    let outflowSumPaise = 0;
    let lowestBalancePaise = null;
    let lowestBalanceDate = null;
    let crunchDateCount = 0;

    for (const row of slice) {
      inflowSumPaise += toPaise(row.inflow);
      outflowSumPaise += toPaise(row.outflow);
      const balPaise = toPaise(row.projectedBalance);
      if (lowestBalancePaise === null || balPaise < lowestBalancePaise) {
        lowestBalancePaise = balPaise;
        lowestBalanceDate = row.date;
      }
      if (row.isCrunchDate) {
        crunchDateCount += 1;
      }
    }

    const lastRow = slice[slice.length - 1];
    return {
      days,
      endDate: lastRow ? lastRow.date : periodKey(todayStart),
      totalInflow: fromPaise(inflowSumPaise),
      totalOutflow: fromPaise(outflowSumPaise),
      netChange: fromPaise(inflowSumPaise - outflowSumPaise),
      endingBalance: lastRow ? lastRow.projectedBalance : fromPaise(startingBalancePaise),
      lowestBalance:
        lowestBalancePaise !== null
          ? fromPaise(lowestBalancePaise)
          : fromPaise(startingBalancePaise),
      lowestBalanceDate: lowestBalanceDate || periodKey(todayStart),
      crunchDateCount,
    };
  });

  const upcomingEvents = events
    .slice()
    .sort((a, b) => {
      if (a.dateKey !== b.dateKey) return a.dateKey < b.dateKey ? -1 : 1;
      if (a.direction !== b.direction) return a.direction === 'OUTFLOW' ? -1 : 1;
      return b.amountPaise - a.amountPaise;
    })
    .map((ev) => ({
      date: ev.dateKey,
      type: ev.type,
      direction: ev.direction,
      amount: fromPaise(ev.amountPaise),
      title: ev.title,
      ...(ev.referenceId ? { referenceId: ev.referenceId } : {}),
      ...(ev.accountId ? { accountId: ev.accountId } : {}),
      ...(ev.loanId ? { loanId: ev.loanId } : {}),
      ...(ev.categoryName ? { categoryName: ev.categoryName } : {}),
    }));

  const startDate = periodKey(todayStart);
  const endDate = daily.length > 0 ? daily[daily.length - 1].date : startDate;

  return {
    month: monthWindow.label,
    asOf: new Date(now).toISOString(),
    daysInMonth: totalDaysInMonth,
    daysRemainingInMonth,
    safeToSpend: {
      monthly: fromPaise(monthlySafeToSpendPaise),
      daily: fromPaise(dailySafeToSpendPaise),
      status,
      incomeSource,
      expectedIncome: fromPaise(expectedIncomePaise),
      actualIncome: fromPaise(actualIncomePaise),
      historicalMonthlyIncome: fromPaise(baselineMonthlyPaise),
      totalCommitments: fromPaise(totalCommitmentsPaise),
    },
    breakdown: {
      committedEmis: fromPaise(committedEmisPaise),
      paidEmis: fromPaise(paidEmisPaise),
      upcomingScheduledEmis: fromPaise(upcomingEmisInMonthPaise),
      upcomingCardStatements: fromPaise(upcomingCardStatementsPaise),
      cardStatementsTotal: fromPaise(cardStatementsTotalPaise),
      cardStatementsPaid: fromPaise(cardStatementsPaidPaise),
      upcomingRecurringExpenses: fromPaise(upcomingRecurringExpensesPaise),
      upcomingRecurringSavings: fromPaise(upcomingRecurringSavingsPaise),
      savingsTarget: fromPaise(savingsCommitmentPaise),
      savingsBudgetTarget: fromPaise(savingsBudgetTargetPaise),
      mtdSaved: fromPaise(mtdSavedPaise),
      remainingSavingsTarget: fromPaise(remainingSavingsTargetPaise),
      mtdSpend: fromPaise(mtdSpendPaise),
      expenseBudgetTotal: fromPaise(expenseBudgetTotalPaise),
    },
    runway: {
      horizonDays: safeHorizonDays,
      startDate,
      endDate,
      startingPosition: fromPaise(startingBalancePaise),
      startingPositionNote:
        'Tracked current-month net cash position (not a bank-confirmed balance).',
      horizons,
      crunchDates,
      daily,
    },
    upcomingEvents,
  };
};

module.exports = {
  toPaise,
  fromPaise,
  normaliseBudgetToMonthlyPaise,
  projectRecurringOccurrences,
  computeHistoricalIncomeBaseline,
  computeCashflowInsights,
};
