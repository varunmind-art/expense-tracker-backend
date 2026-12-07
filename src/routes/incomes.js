'use strict';

const {
  monthRange,
  monthRangeForInstant,
  extractAvailableMonths,
  rangeFromQueryParams,
} = require('../lib/dateRange');
const { parsePositiveAmount, parseOptionalDate } = require('../lib/security');

const registerIncomeRoutes = (app, { prisma, authenticateToken, helpers }) => {
  const { getOwnedAccount } = helpers;

// ==========================================
// 6. INCOME
// ==========================================

app.get(
  '/api/incomes',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        startDate,
        endDate,
        month,
      } = req.query;

      const where = {
        userId: req.user.id,
      };

      // P0-6: shared validated window; invalid input is a 400.
      if (month) {
        const window = monthRange(month);

        if (!window) {
          return res.status(400).json({
            error: 'Invalid month. Expected YYYY-MM.',
          });
        }

        where.date = {
          gte: window.start,
          lt: window.end,
        };
      } else {
        // P0-6B: validated custom range. A calendar end date is inclusive to the
        // user, so the internal bound becomes the exclusive start of the next
        // day; previously `lte: new Date(endDate)` silently dropped the whole
        // end day. Malformed or impossible dates are a 400, not a 500.
        const custom = rangeFromQueryParams({
          startDate,
          endDate,
        });

        if (!custom.ok) {
          return res.status(400).json({
            error: custom.error,
          });
        }

        if (custom.dateFilter) {
          where.date = custom.dateFilter;
        }
      }

      const incomes =
        await prisma.income.findMany({
          where,
          include: {
            account: true,
          },
          orderBy: {
            date: 'desc',
          },
        });

      res.json(incomes);
    } catch (error) {
      console.error(
        'Fetch incomes error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to fetch incomes.',
      });
    }
  }
);

app.post(
  '/api/incomes',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        amount,
        date,
        note,
        source,
        accountId,
      } = req.body;

      const parsedAmount = parsePositiveAmount(amount);
      if (!parsedAmount.ok) {
        return res.status(400).json({
          error: parsedAmount.error,
        });
      }

      const parsedDate = parseOptionalDate(date, 'date');
      if (!parsedDate.ok) {
        return res.status(400).json({
          error: parsedDate.error,
        });
      }

      if (accountId) {
        const account =
          await getOwnedAccount(
            req.user.id,
            accountId
          );

        if (!account) {
          return res.status(400).json({
            error:
              'Invalid account.',
          });
        }
      }

      const income =
        await prisma.income.create({
          data: {
            amount: parsedAmount.value,

            date: parsedDate.value || new Date(),

            note,

            source:
              source || 'SALARY',

            userId:
              req.user.id,

            accountId:
              accountId || null,
          },

          include: {
            account: true,
          },
        });

      res.status(201).json(income);
    } catch (error) {
      console.error(
        'Create income error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to create income.',
      });
    }
  }
);

app.put(
  '/api/incomes/:id',
  authenticateToken,
  async (req, res) => {
    try {
      const { amount, date, note, source, accountId } = req.body;

      const existing = await prisma.income.findFirst({
        where: { id: req.params.id, userId: req.user.id },
      });

      if (!existing) {
        return res.status(404).json({ error: 'Income not found.' });
      }

      const parsedAmount =
        amount !== undefined ? parsePositiveAmount(amount) : { ok: true, value: undefined };
      if (!parsedAmount.ok) {
        return res.status(400).json({ error: parsedAmount.error });
      }

      const parsedDate = parseOptionalDate(date, 'date');
      if (!parsedDate.ok) {
        return res.status(400).json({ error: parsedDate.error });
      }

      if (accountId) {
        const account = await getOwnedAccount(req.user.id, accountId);
        if (!account) {
          return res.status(400).json({ error: 'Invalid account.' });
        }
      }

      const updated = await prisma.income.update({
        where: { id: existing.id },
        data: {
          ...(parsedAmount.value !== undefined && { amount: parsedAmount.value }),
          ...(parsedDate.value !== undefined && { date: parsedDate.value }),
          ...(note !== undefined && { note }),
          ...(source !== undefined && { source: source || 'SALARY' }),
          ...(accountId !== undefined && { accountId: accountId || null }),
        },
        include: { account: true },
      });

      res.json(updated);
    } catch (error) {
      console.error('Update income error:', error);
      res.status(500).json({ error: 'Failed to update income.' });
    }
  }
);

app.delete(
  '/api/incomes/:id',
  authenticateToken,
  async (req, res) => {
    try {
      await prisma.income.delete({
        where: {
          id: req.params.id,
          userId: req.user.id,
        },
      });

      res.json({
        message: 'Income deleted.',
      });
    } catch (error) {
      res.status(500).json({
        error:
          'Failed to delete income.',
      });
    }
  }
);

// ==========================================
// 7. DASHBOARD SUMMARY
// ==========================================

app.get(
  '/api/dashboard/months',
  authenticateToken,
  async (req, res) => {
    try {
      const [expenseDates, incomeDates] = await Promise.all([
        prisma.expense.findMany({
          where: { userId: req.user.id },
          select: { date: true },
        }),
        prisma.income.findMany({
          where: { userId: req.user.id },
          select: { date: true },
        }),
      ]);

      const months = extractAvailableMonths([
        ...expenseDates.map((r) => r.date),
        ...incomeDates.map((r) => r.date),
      ]);

      res.json({ months });
    } catch (error) {
      console.error('Dashboard months error:', error);
      res.status(500).json({
        error: 'Failed to fetch available dashboard months.',
      });
    }
  }
);

app.get(
  '/api/dashboard/summary',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        month,
      } = req.query;

      // P0-6: one shared, validated, half-open window. An invalid month is a
      // 400, not a 500 from an Invalid Date, and out-of-range months are
      // rejected instead of silently rolling over.
      const window = month
        ? monthRange(month)
        : monthRangeForInstant(new Date());

      if (!window) {
        return res.status(400).json({
          error: 'Invalid month. Expected YYYY-MM.',
        });
      }

      const [
        incomes,
        expenseRows,
        savingsRows,
      ] = await Promise.all([
        prisma.income.findMany({
          where: {
            userId: req.user.id,
            date: {
              gte: window.start,
              lt: window.end,
            },
          },
        }),

        prisma.expense.findMany({
          where: {
            userId: req.user.id,
            type: 'EXPENSE',
            date: {
              gte: window.start,
              lt: window.end,
            },
          },
          include: {
            category: true,
          },
        }),

        prisma.expense.findMany({
          where: {
            userId: req.user.id,
            type: 'SAVINGS',
            date: {
              gte: window.start,
              lt: window.end,
            },
          },
          include: {
            category: true,
          },
        }),
      ]);

      const sumOf = (rows) =>
        rows.reduce(
          (sum, row) =>
            sum +
            parseFloat(
              row.amount || 0
            ),
          0
        );

      const totalIncome =
        sumOf(incomes);

      const spent =
        sumOf(expenseRows);

      const saved =
        sumOf(savingsRows);

      const unspent =
        totalIncome -
        spent -
        saved;

      const savingsRate =
        totalIncome > 0
          ? (saved /
              totalIncome) *
            100
          : 0;

      const breakdown = {};

      savingsRows.forEach(
        (row) => {
          const name =
            row.category?.name ||
            'Uncategorized';

          breakdown[name] =
            (breakdown[name] || 0) +
            parseFloat(
              row.amount || 0
            );
        }
      );

      const expenseBreakdown = {};

      expenseRows.forEach(
        (row) => {
          const name =
            row.category?.name ||
            'Uncategorized';

          expenseBreakdown[name] =
            (expenseBreakdown[
              name
            ] || 0) +
            parseFloat(
              row.amount || 0
            );
        }
      );

      res.json({
        month:
          window.label,

        income: totalIncome,
        spent,
        saved,
        unspent,

        savingsRate:
          Number(
            savingsRate.toFixed(2)
          ),

        savingsByCategory:
          Object.entries(
            breakdown
          ).map(
            ([name, amount]) => ({
              name,
              amount,
            })
          ),

        expensesByCategory:
          Object.entries(
            expenseBreakdown
          ).map(
            ([name, amount]) => ({
              name,
              amount,
            })
          ),

        counts: {
          income:
            incomes.length,

          expenses:
            expenseRows.length,

          savings:
            savingsRows.length,
        },
      });
    } catch (error) {
      console.error(
        'Dashboard summary error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to fetch dashboard summary.',
      });
    }
  }
);

};

module.exports = { registerIncomeRoutes };
