'use strict';

const {
  monthRange,
  monthRangeForInstant,
  previousMonthLabel,
  isWithin,
} = require('../lib/dateRange');
const { toCivil, fromCivil, startOfAppDay } = require('../lib/schedule');
const { computeCashflowInsights } = require('../lib/cashflow');
const {
  DEFAULT_LOOKBACK_DAYS,
  DEFAULT_DUPLICATE_LOOKBACK_DAYS,
  analyzeSubscriptionsAndAnomalies,
} = require('../lib/subscriptions');

const parseBoundedQueryInt = (raw, min, max, fallback, label) => {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: fallback };
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    return { ok: false, error: `${label} must be an integer between ${min} and ${max}.` };
  }
  const value = Number.parseInt(str, 10);
  if (!Number.isInteger(value) || value < min || value > max) {
    return { ok: false, error: `${label} must be an integer between ${min} and ${max}.` };
  }
  return { ok: true, value };
};

const parseHorizonDays = (raw) =>
  parseBoundedQueryInt(raw, 7, 180, 90, 'horizonDays');

const minDate = (a, b) => (a.getTime() <= b.getTime() ? a : b);
const maxDate = (a, b) => (a.getTime() >= b.getTime() ? a : b);

const registerInsightsRoutes = (app, { prisma, authenticateToken, getNow }) => {
  // ==========================================
  // 13. INSIGHTS (SAFE-TO-SPEND & RUNWAY)
  // ==========================================

  app.get('/api/insights/cashflow', authenticateToken, async (req, res) => {
    try {
      const now = typeof getNow === 'function' ? getNow() : new Date();
      const { month, horizonDays: rawHorizonDays } = req.query || {};

      const monthWindow = month
        ? monthRange(month)
        : monthRangeForInstant(now);

      if (!monthWindow) {
        return res.status(400).json({
          error: 'Invalid month. Expected YYYY-MM.',
        });
      }

      const parsedHorizon = parseHorizonDays(rawHorizonDays);
      if (!parsedHorizon.ok) {
        return res.status(400).json({ error: parsedHorizon.error });
      }
      const horizonDays = parsedHorizon.value;

      const currentMonthWindow = monthRangeForInstant(now);
      const todayStart = startOfAppDay(now);
      const todayCivil = toCivil(todayStart);
      const horizonEnd = fromCivil(
        todayCivil.year,
        todayCivil.monthIndex,
        todayCivil.day + horizonDays
      );

      // Walk 3 complete IST calendar months back from target month for income baseline.
      let lookbackLabel = monthWindow.label;
      for (let i = 0; i < 3; i += 1) {
        lookbackLabel = previousMonthLabel(lookbackLabel);
      }
      const lookbackStartWindow = monthRange(lookbackLabel);
      const lookbackWindow = {
        start: lookbackStartWindow.start,
        end: monthWindow.start,
      };

      const incomeQueryStart = minDate(lookbackWindow.start, currentMonthWindow.start);
      const incomeQueryEnd = maxDate(monthWindow.end, currentMonthWindow.end);

      const activityQueryStart = minDate(monthWindow.start, currentMonthWindow.start);
      const activityQueryEnd = maxDate(monthWindow.end, currentMonthWindow.end);

      const obligationQueryStart = minDate(monthWindow.start, todayStart);
      const obligationQueryEnd = maxDate(monthWindow.end, horizonEnd);

      const [
        allIncomes,
        allExpenses,
        scheduledEmis,
        allLoanPayments,
        cardStatements,
        recurringRules,
        budgets,
      ] = await Promise.all([
        prisma.income.findMany({
          where: {
            userId: req.user.id,
            date: { gte: incomeQueryStart, lt: incomeQueryEnd },
          },
        }),
        prisma.expense.findMany({
          where: {
            userId: req.user.id,
            date: { gte: activityQueryStart, lt: activityQueryEnd },
          },
          include: { category: { select: { id: true, name: true, type: true } } },
        }),
        prisma.loanEmiSchedule.findMany({
          where: {
            status: 'SCHEDULED',
            dueDate: { gte: obligationQueryStart, lt: obligationQueryEnd },
            loan: { userId: req.user.id, isActive: true },
          },
          include: {
            loan: { select: { id: true, name: true, lender: true, loanType: true } },
          },
          orderBy: { dueDate: 'asc' },
        }),
        prisma.loanPayment.findMany({
          where: {
            status: 'CONFIRMED',
            date: { gte: activityQueryStart, lt: activityQueryEnd },
            loan: { userId: req.user.id },
          },
        }),
        prisma.cardStatement.findMany({
          where: {
            userId: req.user.id,
            dueDate: { gte: obligationQueryStart, lt: obligationQueryEnd },
          },
          include: {
            account: { select: { id: true, name: true, last4: true, institution: true } },
            transfers: {
              where: { status: 'CONFIRMED' },
              select: { amount: true },
            },
          },
          orderBy: { dueDate: 'asc' },
        }),
        prisma.recurringRule.findMany({
          where: {
            userId: req.user.id,
            isActive: true,
          },
          include: {
            category: { select: { id: true, name: true, type: true, icon: true, color: true } },
          },
        }),
        prisma.budget.findMany({
          where: { userId: req.user.id },
          include: {
            category: { select: { id: true, name: true, type: true } },
          },
        }),
      ]);

      const monthIncomes = allIncomes.filter((row) => isWithin(monthWindow, row.date));
      const historicalIncomes = allIncomes.filter((row) => isWithin(lookbackWindow, row.date));
      const monthExpenses = allExpenses.filter((row) => isWithin(monthWindow, row.date));
      const confirmedLoanPayments = allLoanPayments.filter((row) =>
        isWithin(monthWindow, row.date)
      );

      const sameMonth = monthWindow.label === currentMonthWindow.label;
      const currentMonthIncomes = sameMonth
        ? monthIncomes
        : allIncomes.filter((row) => isWithin(currentMonthWindow, row.date));
      const currentMonthExpenses = sameMonth
        ? monthExpenses
        : allExpenses.filter((row) => isWithin(currentMonthWindow, row.date));
      const currentMonthLoanPayments = sameMonth
        ? confirmedLoanPayments
        : allLoanPayments.filter((row) => isWithin(currentMonthWindow, row.date));

      const insights = computeCashflowInsights({
        monthWindow,
        now,
        horizonDays,
        monthIncomes,
        historicalIncomes,
        monthExpenses,
        scheduledEmis,
        confirmedLoanPayments,
        cardStatements,
        recurringRules,
        budgets,
        currentMonthIncomes,
        currentMonthExpenses,
        currentMonthLoanPayments,
      });

      res.json(insights);
    } catch (error) {
      console.error('Cashflow insights error:', error);
      res.status(500).json({ error: 'Failed to compute cash-flow insights.' });
    }
  });

  app.get('/api/insights/subscriptions', authenticateToken, async (req, res) => {
    try {
      const now = typeof getNow === 'function' ? getNow() : new Date();
      const {
        lookbackDays: rawLookbackDays,
        duplicateLookbackDays: rawDupLookbackDays,
      } = req.query || {};

      const parsedLookback = parseBoundedQueryInt(
        rawLookbackDays,
        30,
        365,
        DEFAULT_LOOKBACK_DAYS,
        'lookbackDays'
      );
      if (!parsedLookback.ok) {
        return res.status(400).json({ error: parsedLookback.error });
      }

      const parsedDupLookback = parseBoundedQueryInt(
        rawDupLookbackDays,
        1,
        90,
        DEFAULT_DUPLICATE_LOOKBACK_DAYS,
        'duplicateLookbackDays'
      );
      if (!parsedDupLookback.ok) {
        return res.status(400).json({ error: parsedDupLookback.error });
      }

      const lookbackDays = parsedLookback.value;
      const duplicateLookbackDays = parsedDupLookback.value;

      const todayStart = startOfAppDay(now);
      const todayCivil = toCivil(todayStart);
      const lookbackStart = fromCivil(
        todayCivil.year,
        todayCivil.monthIndex,
        todayCivil.day - lookbackDays
      );

      const [expenses, recurringRules, merchants] = await Promise.all([
        prisma.expense.findMany({
          where: {
            userId: req.user.id,
            type: 'EXPENSE',
            date: { gte: lookbackStart },
          },
          include: {
            category: { select: { id: true, name: true, icon: true, color: true } },
          },
          orderBy: { date: 'asc' },
        }),
        prisma.recurringRule.findMany({
          where: { userId: req.user.id, isActive: true },
          include: {
            category: { select: { id: true, name: true } },
          },
        }),
        prisma.merchant.findMany({
          where: { userId: req.user.id },
          select: { name: true, aliases: true },
        }),
      ]);

      const report = analyzeSubscriptionsAndAnomalies({
        expenses,
        recurringRules,
        merchants,
        now,
        lookbackDays,
        duplicateLookbackDays,
      });

      res.json(report);
    } catch (error) {
      console.error('Subscription insights error:', error);
      res.status(500).json({ error: 'Failed to analyze subscriptions and anomalies.' });
    }
  });
};

module.exports = { registerInsightsRoutes, parseHorizonDays, parseBoundedQueryInt };
