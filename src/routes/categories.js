'use strict';

const { authorizeCategory } = require('../lib/authorization');
const {
  parsePositiveAmount,
  parseOptionalDate,
  validateBudgetPeriod,
} = require('../lib/security');
const {
  monthRange,
  monthRangeForInstant,
} = require('../lib/dateRange');
const { computeRolloverBudgetSummaries } = require('../lib/budgetsAndGoals');

const registerCategoryRoutes = (app, { prisma, authenticateToken, helpers }) => {
  const { findOwnedCategory } = helpers;

// ==========================================
// 8. CATEGORIES
// ==========================================

app.get(
  '/api/categories',
  authenticateToken,
  async (req, res) => {
    try {
      const categories =
        await prisma.category.findMany({
          where: {
            userId: req.user.id,
          },
          orderBy: {
            name: 'asc',
          },
        });

      res.json(categories);
    } catch (error) {
      res.status(500).json({
        error:
          'Failed to fetch categories.',
      });
    }
  }
);

app.post(
  '/api/categories',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        name,
        icon,
        color,
        type,
      } = req.body;

      const category =
        await prisma.category.create({
          data: {
            name,
            icon,
            color,

            type:
              type === 'SAVINGS'
                ? 'SAVINGS'
                : 'EXPENSE',

            userId:
              req.user.id,

            isDefault:
              false,
          },
        });

      res.status(201).json(
        category
      );
    } catch (error) {
      if (
        error.code === 'P2002'
      ) {
        return res.status(409).json({
          error:
            'Category name already exists.',
        });
      }

      res.status(500).json({
        error:
          'Failed to create category.',
      });
    }
  }
);

app.put(
  '/api/categories/:id',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        name,
        icon,
        color,
        type,
      } = req.body;

      if (
        !name ||
        !name.trim()
      ) {
        return res.status(400).json({
          error:
            'Category name is required.',
        });
      }

      const category =
        await prisma.category.update({
          where: {
            id: req.params.id,
            userId: req.user.id,
          },
          data: {
            name: name.trim(),
            icon,
            color,

            ...(type && {
              type:
                type === 'SAVINGS'
                  ? 'SAVINGS'
                  : 'EXPENSE',
            }),
          },
        });

      res.json(category);
    } catch (error) {
      if (
        error.code === 'P2002'
      ) {
        return res.status(409).json({
          error:
            'A category with this name already exists.',
        });
      }

      console.error(
        'Update category error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to update category.',
      });
    }
  }
);

app.delete(
  '/api/categories/:id',
  authenticateToken,
  async (req, res) => {
    try {
      const outcome = await prisma.$transaction(async (tx) => {
        const category = await tx.category.findFirst({
          where: {
            id: req.params.id,
            userId: req.user.id,
          },
        });

        if (!category) {
          return { status: 404, error: 'Category not found.' };
        }

        if (category.isDefault) {
          return { status: 400, error: 'Default categories cannot be deleted.' };
        }

        // P0-1 data-safety guard: never cascade-delete financial history when
        // a custom category is still referenced by expenses, budgets or rules.
        const [expenseCount, budgetCount, recurringCount] = await Promise.all([
          tx.expense.count({ where: { userId: req.user.id, categoryId: category.id } }),
          tx.budget.count({ where: { userId: req.user.id, categoryId: category.id } }),
          tx.recurringRule.count({ where: { userId: req.user.id, categoryId: category.id } }),
        ]);

        const parts = [];
        if (expenseCount > 0) parts.push(`${expenseCount} expense${expenseCount === 1 ? '' : 's'}`);
        if (budgetCount > 0) parts.push(`${budgetCount} budget${budgetCount === 1 ? '' : 's'}`);
        if (recurringCount > 0) {
          parts.push(`${recurringCount} recurring rule${recurringCount === 1 ? '' : 's'}`);
        }

        if (parts.length > 0) {
          return {
            status: 409,
            error: `Cannot delete "${category.name}" while it is used by ${parts.join(', ')}. Reassign or remove them first.`,
            usage: { expenses: expenseCount, budgets: budgetCount, recurringRules: recurringCount },
          };
        }

        await tx.category.delete({
          where: { id: category.id },
        });

        return { status: 200 };
      });

      if (outcome.status !== 200) {
        const body = { error: outcome.error };
        if (outcome.usage) body.usage = outcome.usage;
        return res.status(outcome.status).json(body);
      }

      res.json({
        message: 'Category deleted.',
      });
    } catch (error) {
      console.error('Delete category error:', error);
      res.status(500).json({
        error: 'Failed to delete category.',
      });
    }
  }
);

app.post(
  '/api/seed-savings-categories',
  authenticateToken,
  async (req, res) => {
    try {
      const savingsDefaults = [
        {
          name: 'Mutual Funds',
          icon: '📈',
          color: '#2ECC71',
          type: 'SAVINGS',
        },
        {
          name:
            'Emergency Fund',
          icon: '🛟',
          color: '#E74C3C',
          type: 'SAVINGS',
        },
        {
          name: 'Stocks',
          icon: '📊',
          color: '#3498DB',
          type: 'SAVINGS',
        },
      ];

      const created = [];
      const skipped = [];

      for (
        const categoryData
        of savingsDefaults
      ) {
        const existing =
          await prisma.category.findFirst({
            where: {
              userId:
                req.user.id,
              name:
                categoryData.name,
            },
          });

        if (existing) {
          if (
            existing.type !==
            'SAVINGS'
          ) {
            await prisma.category.update({
              where: {
                id: existing.id,
              },
              data: {
                type: 'SAVINGS',
              },
            });

            skipped.push(
              `${categoryData.name} ` +
              '(upgraded to SAVINGS)'
            );
          } else {
            skipped.push(
              `${categoryData.name} ` +
              '(already exists)'
            );
          }

          continue;
        }

        const category =
          await prisma.category.create({
            data: {
              ...categoryData,
              userId:
                req.user.id,
              isDefault: true,
            },
          });

        created.push(
          category.name
        );
      }

      res.json({
        message: 'Seed complete',
        created,
        skipped,
      });
    } catch (error) {
      console.error(
        'Seed error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to seed savings categories.',
      });
    }
  }
);

// ==========================================
// 9. BUDGETS
// ==========================================

app.get(
  '/api/budgets',
  authenticateToken,
  async (req, res) => {
    try {
      const budgets =
        await prisma.budget.findMany({
          where: {
            userId: req.user.id,
          },
          include: {
            category: true,
          },
        });

      res.json(budgets);
    } catch (error) {
      res.status(500).json({
        error:
          'Failed to fetch budgets.',
      });
    }
  }
);

app.get(
  '/api/budgets/summary',
  authenticateToken,
  async (req, res) => {
    try {
      const curRange = req.query.month
        ? monthRange(String(req.query.month))
        : monthRangeForInstant(new Date());
      if (!curRange) {
        return res.status(400).json({ error: 'month must be in YYYY-MM format.' });
      }

      // 1 second before current IST month start always lies inside the previous IST month
      const prevRange = monthRangeForInstant(new Date(curRange.start.getTime() - 1000));

      const [budgets, currentMonthExpenses, prevMonthExpenses] = await Promise.all([
        prisma.budget.findMany({
          where: { userId: req.user.id },
          include: { category: true },
        }),
        prisma.expense.findMany({
          where: {
            userId: req.user.id,
            type: 'EXPENSE',
            date: { gte: curRange.start, lt: curRange.end },
          },
          include: { splits: true },
        }),
        prisma.expense.findMany({
          where: {
            userId: req.user.id,
            type: 'EXPENSE',
            date: { gte: prevRange.start, lt: prevRange.end },
          },
          include: { splits: true },
        }),
      ]);

      const result = computeRolloverBudgetSummaries({
        budgets,
        currentMonthExpenses,
        prevMonthExpenses,
        month: curRange.label,
      });

      res.json(result);
    } catch (error) {
      console.error('Budget summary error:', error);
      res.status(500).json({ error: 'Failed to compute budget summary.' });
    }
  }
);

app.post(
  '/api/budgets',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        amount,
        period,
        startDate,
        categoryId,
        rolloverEnabled,
        rolloverBalance,
      } = req.body;

      // P0-8: the category must belong to the authenticated user. A foreign id
      // and a nonexistent one both yield the same 400, so the response cannot be
      // used to probe for another user's categories.
      const categoryCheck = await authorizeCategory(
        findOwnedCategory,
        req.user.id,
        categoryId,
        { requireValue: true }
      );

      if (!categoryCheck.ok) {
        return res
          .status(categoryCheck.status)
          .json({
            error: categoryCheck.error,
          });
      }

      const parsedAmount = parsePositiveAmount(amount);
      if (!parsedAmount.ok) {
        return res.status(400).json({ error: parsedAmount.error });
      }

      const parsedPeriod = validateBudgetPeriod(period);
      if (!parsedPeriod.ok) {
        return res.status(400).json({ error: parsedPeriod.error });
      }

      const parsedStartDate = parseOptionalDate(startDate, 'startDate');
      if (!parsedStartDate.ok) {
        return res.status(400).json({ error: parsedStartDate.error });
      }

      let parsedRolloverBalance = 0;
      if (rolloverBalance !== undefined && rolloverBalance !== null && rolloverBalance !== '') {
        const rb = Number(rolloverBalance);
        if (!Number.isFinite(rb) || rb < 0) {
          return res.status(400).json({ error: 'rolloverBalance must be a non-negative number.' });
        }
        parsedRolloverBalance = Number(rb.toFixed(2));
      }

      const budget =
        await prisma.budget.create({
          data: {
            amount: parsedAmount.value,

            period: parsedPeriod.value,

            startDate: parsedStartDate.value || new Date(),

            rolloverEnabled: Boolean(rolloverEnabled),

            rolloverBalance: parsedRolloverBalance,

            userId:
              req.user.id,

            categoryId,
          },

          include: {
            category: true,
          },
        });

      res.status(201).json(
        budget
      );
    } catch (error) {
      if (
        error.code === 'P2002'
      ) {
        return res.status(409).json({
          error:
            'Budget for this category and period already exists.',
        });
      }

      res.status(500).json({
        error:
          'Failed to set budget.',
      });
    }
  }
);

app.put(
  '/api/budgets/:id',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        amount,
        period,
        categoryId,
        startDate,
        rolloverEnabled,
        rolloverBalance,
      } = req.body;

      // P0-8: the category must belong to the authenticated user. A foreign id
      // and a nonexistent one both yield the same 400, so the response cannot be
      // used to probe for another user's categories.
      const categoryCheck = await authorizeCategory(
        findOwnedCategory,
        req.user.id,
        categoryId,
        { rejectNull: true }
      );

      if (!categoryCheck.ok) {
        return res
          .status(categoryCheck.status)
          .json({
            error: categoryCheck.error,
          });
      }

      const existing =
        await prisma.budget.findFirst({
          where: {
            id: req.params.id,
            userId: req.user.id,
          },
        });

      if (!existing) {
        return res.status(404).json({
          error:
            'Budget not found.',
        });
      }

      const parsedAmount =
        amount !== undefined ? parsePositiveAmount(amount) : { ok: true, value: undefined };
      if (!parsedAmount.ok) {
        return res.status(400).json({ error: parsedAmount.error });
      }

      const parsedPeriod = validateBudgetPeriod(period, { allowUndefined: true });
      if (!parsedPeriod.ok) {
        return res.status(400).json({ error: parsedPeriod.error });
      }

      const parsedStartDate = parseOptionalDate(startDate, 'startDate');
      if (!parsedStartDate.ok) {
        return res.status(400).json({ error: parsedStartDate.error });
      }

      let parsedRolloverBalance;
      if (rolloverBalance !== undefined && rolloverBalance !== null && rolloverBalance !== '') {
        const rb = Number(rolloverBalance);
        if (!Number.isFinite(rb) || rb < 0) {
          return res.status(400).json({ error: 'rolloverBalance must be a non-negative number.' });
        }
        parsedRolloverBalance = Number(rb.toFixed(2));
      }

      const updated =
        await prisma.budget.update({
          where: {
            id: req.params.id,
          },
          data: {
            ...(parsedAmount.value !== undefined && {
              amount: parsedAmount.value,
            }),

            ...(parsedPeriod.value !== undefined && {
              period: parsedPeriod.value,
            }),

            ...(categoryId && {
              categoryId,
            }),

            ...(parsedStartDate.value !== undefined && {
              startDate: parsedStartDate.value,
            }),

            ...(rolloverEnabled !== undefined && {
              rolloverEnabled: Boolean(rolloverEnabled),
            }),

            ...(parsedRolloverBalance !== undefined && {
              rolloverBalance: parsedRolloverBalance,
            }),
          },

          include: {
            category: true,
          },
        });

      res.json(updated);
    } catch (error) {
      if (
        error.code === 'P2002'
      ) {
        return res.status(409).json({
          error:
            'A budget for this category and period already exists.',
        });
      }

      console.error(
        'Update budget error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to update budget.',
      });
    }
  }
);

app.delete(
  '/api/budgets/:id',
  authenticateToken,
  async (req, res) => {
    try {
      await prisma.budget.delete({
        where: {
          id: req.params.id,
          userId: req.user.id,
        },
      });

      res.json({
        message:
          'Budget deleted.',
      });
    } catch (error) {
      res.status(500).json({
        error:
          'Failed to delete budget.',
      });
    }
  }
);

};

module.exports = { registerCategoryRoutes };
