'use strict';

const { monthRangeForInstant, isWithin } = require('../lib/dateRange');
const { createRateLimiter } = require('../lib/security');
const { toCivil, fromCivil } = require('../lib/schedule');
const { computeCashflowInsights } = require('../lib/cashflow');
const { buildUpcomingBillsCalendar } = require('../lib/bills');
const { computeNetWorthSnapshot } = require('../lib/netWorth');
const {
  redactPii,
  classifyIntent,
  runComparePeriodsTool,
  runExplainSpikeTool,
  runLoanPrepaymentTool,
  runNetWorthTool,
  runCashflowTool,
  runSpendingSummaryTool,
} = require('../lib/copilot');

const registerCopilotRoutes = (app, { prisma, authenticateToken, getNow }) => {
  const copilotRateLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxRequests: 60,
    keyFn: (req) => `copilot:${req.user?.id || req.ip || 'unknown'}`,
  });
  // ==========================================
  // 21. AI FINANCE COPILOT ("ASK YOUR MONEY")
  // ==========================================

  app.get('/api/copilot/prompts', authenticateToken, async (req, res) => {
    try {
      const [activeLoan, topCat, assetsCount] = await Promise.all([
        prisma.loan.findFirst({
          where: { userId: req.user.id, isActive: true, currentPrincipal: { gt: 0 } },
          select: { name: true, loanType: true },
          orderBy: { currentPrincipal: 'desc' },
        }),
        prisma.category.findFirst({
          where: { userId: req.user.id, type: 'EXPENSE' },
          select: { name: true },
        }),
        prisma.asset.count({ where: { userId: req.user.id, isActive: true } }),
      ]);

      const prompts = [
        'Compare this month vs last month spending',
        'Why was last month spending higher than average?',
        'How much did I spend on food delivery in Q3 vs Q4?',
        'What is my Safe-to-Spend balance and upcoming bills?',
        activeLoan
          ? `How much interest and tenure do I save if I prepay ₹2,00,000 on ${activeLoan.name}?`
          : 'How much interest do I save if I prepay ₹2,00,000 on my home loan?',
        assetsCount > 0
          ? 'What is my Net Worth and asset allocation?'
          : `How much did I spend on ${topCat?.name || 'Food & Dining'} this month?`,
      ];

      res.json({ prompts });
    } catch (error) {
      console.error('Copilot prompts error:', error);
      res.status(500).json({ error: 'Failed to load copilot prompts.' });
    }
  });

  app.post('/api/copilot/ask', authenticateToken, copilotRateLimiter, async (req, res) => {
    const startedAt = Date.now();
    try {
      const { question, optIn } = req.body || {};

      if (optIn !== true) {
        return res.status(403).json({
          error: 'Explicit user opt-in is required to query your ledger via AI Finance Copilot.',
          code: 'COPILOT_OPT_IN_REQUIRED',
        });
      }

      if (typeof question !== 'string' || !question.trim()) {
        return res.status(400).json({ error: 'Please enter a question.' });
      }
      if (question.trim().length > 500) {
        return res.status(400).json({ error: 'Question must be 500 characters or fewer.' });
      }

      const now = typeof getNow === 'function' ? getNow() : new Date();
      const intent = classifyIntent(question, now);
      let result;

      if (intent.tool === 'simulate_loan_prepayment') {
        const loans = await prisma.loan.findMany({
          where: { userId: req.user.id, isActive: true },
          select: {
            id: true,
            name: true,
            lender: true,
            loanType: true,
            originalPrincipal: true,
            currentPrincipal: true,
            interestRate: true,
            emiAmount: true,
            startDate: true,
            isActive: true,
          },
        });
        result = runLoanPrepaymentTool({ loans, params: intent.params });
      } else if (intent.tool === 'net_worth') {
        const [assets, loans, unpaidStatements] = await Promise.all([
          prisma.asset.findMany({
            where: { userId: req.user.id, isActive: true },
            include: { valuations: { orderBy: { asOfDate: 'asc' } } },
          }),
          prisma.loan.findMany({
            where: { userId: req.user.id, isActive: true },
            select: { id: true, name: true, loanType: true, currentPrincipal: true, isActive: true },
          }),
          prisma.cardStatement.findMany({
            where: { userId: req.user.id },
            select: {
              id: true,
              amount: true,
              dueDate: true,
              transfers: {
                where: { status: 'CONFIRMED' },
                select: { amount: true },
              },
            },
          }),
        ]);
        const snapshot = computeNetWorthSnapshot({ assets, loans, unpaidStatements, now, months: 6 });
        result = runNetWorthTool({ snapshot });
      } else if (intent.tool === 'cashflow_bills') {
        const currentMonthWindow = monthRangeForInstant(now);
        const nowCivil = toCivil(now);
        const lookbackStart = fromCivil(nowCivil.year, nowCivil.monthIndex - 3, 1);
        const horizonEnd = fromCivil(nowCivil.year, nowCivil.monthIndex, nowCivil.day + 95);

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
            where: { userId: req.user.id, date: { gte: lookbackStart, lt: currentMonthWindow.end } },
          }),
          prisma.expense.findMany({
            where: { userId: req.user.id, date: { gte: currentMonthWindow.start, lt: currentMonthWindow.end } },
            include: { category: { select: { id: true, name: true, type: true } } },
          }),
          prisma.loanEmiSchedule.findMany({
            where: {
              status: 'SCHEDULED',
              dueDate: { gte: currentMonthWindow.start, lt: horizonEnd },
              loan: { userId: req.user.id, isActive: true },
            },
            include: { loan: { select: { id: true, name: true, lender: true, loanType: true } } },
          }),
          prisma.loanPayment.findMany({
            where: {
              status: 'CONFIRMED',
              date: { gte: currentMonthWindow.start, lt: currentMonthWindow.end },
              loan: { userId: req.user.id },
            },
          }),
          prisma.cardStatement.findMany({
            where: { userId: req.user.id, dueDate: { gte: currentMonthWindow.start, lt: horizonEnd } },
            include: {
              account: { select: { id: true, name: true, institution: true } },
              transfers: { where: { status: 'CONFIRMED' }, select: { amount: true } },
            },
          }),
          prisma.recurringRule.findMany({
            where: { userId: req.user.id, isActive: true },
            include: { category: { select: { id: true, name: true, type: true, icon: true, color: true } } },
          }),
          prisma.budget.findMany({
            where: { userId: req.user.id },
            include: { category: { select: { id: true, name: true, type: true } } },
          }),
        ]);

        const monthIncomes = allIncomes.filter((r) => isWithin(currentMonthWindow, r.date));
        const cashflow = computeCashflowInsights({
          monthWindow: currentMonthWindow,
          now,
          horizonDays: 90,
          monthIncomes,
          historicalIncomes: allIncomes,
          monthExpenses: allExpenses,
          scheduledEmis,
          confirmedLoanPayments: allLoanPayments,
          cardStatements,
          recurringRules,
          budgets,
          currentMonthIncomes: monthIncomes,
          currentMonthExpenses: allExpenses,
          currentMonthLoanPayments: allLoanPayments,
        });
        const bills = buildUpcomingBillsCalendar({
          now,
          windowStart: now,
          windowEnd: fromCivil(nowCivil.year, nowCivil.monthIndex, nowCivil.day + 30),
          cardStatements,
          scheduledEmis,
          recurringRules,
        });
        result = runCashflowTool({ cashflow, bills });
      } else {
        // EXPENSE queries: compare_periods, explain_spike, spending_summary
        // Load user's catalog so Copilot matches real categories, saved merchants/aliases, and tags
        const [userCategories, userMerchants, userTags] = await Promise.all([
          prisma.category.findMany({
            where: { userId: req.user.id, type: 'EXPENSE' },
            select: { id: true, name: true, type: true },
          }),
          prisma.merchant.findMany({
            where: { userId: req.user.id },
            select: { id: true, name: true, aliases: true },
          }),
          prisma.tag.findMany({
            where: { userId: req.user.id },
            select: { id: true, name: true },
          }),
        ]);

        const refinedIntent = classifyIntent(question, now, {
          categories: userCategories,
          merchants: userMerchants,
          tags: userTags,
        });

        // Compute exact date range required (all-time queries omit date bounds completely)
        const expenseWhere = {
          userId: req.user.id,
          type: 'EXPENSE',
        };
        if (refinedIntent.tool === 'spending_summary') {
          const p = refinedIntent.params.period;
          if (p && !p.allTime && p.start && p.end) {
            expenseWhere.date = { gte: p.start, lt: p.end };
          }
        } else if (refinedIntent.tool === 'compare_periods') {
          const { periodA, periodB } = refinedIntent.params;
          if (periodA?.start && periodB?.start && periodA?.end && periodB?.end) {
            const minStart = periodA.start < periodB.start ? periodA.start : periodB.start;
            const maxEnd = periodA.end > periodB.end ? periodA.end : periodB.end;
            expenseWhere.date = { gte: minStart, lt: maxEnd };
          }
        } else if (refinedIntent.tool === 'explain_spike') {
          const target = refinedIntent.params.target;
          if (target?.start && target?.end) {
            const targetCivil = toCivil(target.start);
            const baselineStart = fromCivil(targetCivil.year, targetCivil.monthIndex - 6, 1);
            expenseWhere.date = { gte: baselineStart, lt: target.end };
          }
        }

        const expenses = await prisma.expense.findMany({
          where: expenseWhere,
          select: {
            id: true,
            amount: true,
            date: true,
            merchant: true,
            note: true,
            type: true,
            categoryId: true,
            category: { select: { id: true, name: true, icon: true } },
            tags: { select: { tagId: true, tag: { select: { id: true, name: true } } } },
            splits: {
              select: {
                amount: true,
                categoryId: true,
                note: true,
                isReimbursable: true,
                category: { select: { id: true, name: true } },
              },
            },
          },
        });

        if (refinedIntent.tool === 'compare_periods') {
          result = runComparePeriodsTool({ expenses, params: refinedIntent.params });
        } else if (refinedIntent.tool === 'explain_spike') {
          result = runExplainSpikeTool({ expenses, params: refinedIntent.params });
        } else {
          result = runSpendingSummaryTool({ expenses, params: refinedIntent.params });
        }
      }

      const latencyMs = Math.max(1, Date.now() - startedAt);
      const safePayload = redactPii({
        ...result,
        latencyMs,
        grounded: true,
        piiRedacted: true,
        mode: 'LOCAL_LEDGER_ENGINE',
      });

      res.json(safePayload);
    } catch (error) {
      console.error('Copilot ask error:', error);
      res.status(500).json({ error: 'Copilot query failed.' });
    }
  });
};

module.exports = { registerCopilotRoutes };
