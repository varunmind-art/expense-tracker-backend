'use strict';

const { authorizeCategory } = require('../lib/authorization');
const { parsePositiveAmount, parseOptionalDate } = require('../lib/security');
const { toPaise, fromPaise } = require('../lib/cashflow');
const { computeGoalSummary } = require('../lib/budgetsAndGoals');

const VALID_GOAL_STATUSES = ['ACTIVE', 'COMPLETED', 'PAUSED'];

const parseNonNegativeAmount = (raw, label = 'savedOffset') => {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: undefined };
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    return { ok: false, error: `${label} must be a non-negative number.` };
  }
  return { ok: true, value: Number(num.toFixed(2)) };
};

const registerGoalRoutes = (app, { prisma, authenticateToken, helpers }) => {
  const { findOwnedCategory, getOwnedAccount } = helpers;

  // ==========================================
  // 19. SINKING FUNDS / SAVINGS GOALS
  // ==========================================

  app.get('/api/goals', authenticateToken, async (req, res) => {
    try {
      const [goals, linkedExpenses] = await Promise.all([
        prisma.goal.findMany({
          where: { userId: req.user.id },
          include: {
            category: { select: { id: true, name: true, icon: true, color: true, type: true } },
          },
          orderBy: [{ status: 'asc' }, { targetDate: 'asc' }, { createdAt: 'asc' }],
        }),
        prisma.expense.findMany({
          where: {
            userId: req.user.id,
            goalId: { not: null },
            type: 'SAVINGS',
          },
          orderBy: { date: 'desc' },
        }),
      ]);

      const byGoalId = new Map();
      for (const exp of linkedExpenses) {
        const list = byGoalId.get(exp.goalId) || [];
        list.push(exp);
        byGoalId.set(exp.goalId, list);
      }

      const now = new Date();
      const summaries = goals.map((g) => computeGoalSummary(g, byGoalId.get(g.id) || [], now));

      let totalTargetPaise = 0;
      let totalSavedPaise = 0;
      let totalMonthlyRequiredPaise = 0;
      let activeCount = 0;
      let completedCount = 0;

      for (const s of summaries) {
        totalTargetPaise += toPaise(s.targetAmount);
        totalSavedPaise += toPaise(s.currentSaved);
        if (s.status === 'COMPLETED') {
          completedCount += 1;
        } else if (s.status === 'ACTIVE') {
          activeCount += 1;
          if (s.requiredMonthlyContribution) {
            totalMonthlyRequiredPaise += toPaise(s.requiredMonthlyContribution);
          }
        }
      }

      res.json({
        goals: summaries,
        totals: {
          totalTarget: fromPaise(totalTargetPaise),
          totalSaved: fromPaise(totalSavedPaise),
          totalRemaining: fromPaise(Math.max(0, totalTargetPaise - totalSavedPaise)),
          totalMonthlyRequired: fromPaise(totalMonthlyRequiredPaise),
          activeCount,
          completedCount,
        },
      });
    } catch (error) {
      console.error('Fetch goals error:', error);
      res.status(500).json({ error: 'Failed to fetch goals.' });
    }
  });

  app.post('/api/goals', authenticateToken, async (req, res) => {
    try {
      const { name, targetAmount, savedOffset, targetDate, categoryId, icon, color, note } =
        req.body || {};

      const cleanName = typeof name === 'string' ? name.trim() : '';
      if (!cleanName || cleanName.length > 80) {
        return res.status(400).json({ error: 'Goal name must be 1–80 characters.' });
      }

      const parsedTarget = parsePositiveAmount(targetAmount);
      if (!parsedTarget.ok) {
        return res.status(400).json({ error: parsedTarget.error });
      }

      const parsedOffset = parseNonNegativeAmount(savedOffset, 'savedOffset');
      if (!parsedOffset.ok) {
        return res.status(400).json({ error: parsedOffset.error });
      }

      const parsedDate = parseOptionalDate(targetDate, 'targetDate');
      if (!parsedDate.ok) {
        return res.status(400).json({ error: parsedDate.error });
      }

      const categoryCheck = await authorizeCategory(findOwnedCategory, req.user.id, categoryId);
      if (!categoryCheck.ok) {
        return res.status(categoryCheck.status).json({ error: categoryCheck.error });
      }

      const created = await prisma.goal.create({
        data: {
          userId: req.user.id,
          name: cleanName,
          targetAmount: parsedTarget.value,
          savedOffset: parsedOffset.value ?? 0,
          targetDate: parsedDate.value ?? null,
          categoryId: categoryId || null,
          icon: typeof icon === 'string' && icon.trim() ? icon.trim().slice(0, 12) : '🎯',
          color:
            typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color.trim())
              ? color.trim()
              : '#10b981',
          note: typeof note === 'string' && note.trim() ? note.trim().slice(0, 240) : null,
        },
        include: {
          category: { select: { id: true, name: true, icon: true, color: true, type: true } },
        },
      });

      res.status(201).json(computeGoalSummary(created, []));
    } catch (error) {
      if (error && error.code === 'P2002') {
        return res.status(409).json({ error: 'A goal with this name already exists.' });
      }
      console.error('Create goal error:', error);
      res.status(500).json({ error: 'Failed to create goal.' });
    }
  });

  app.put('/api/goals/:id', authenticateToken, async (req, res) => {
    try {
      const existing = await prisma.goal.findFirst({
        where: { id: req.params.id, userId: req.user.id },
      });
      if (!existing) {
        return res.status(404).json({ error: 'Goal not found.' });
      }

      const {
        name,
        targetAmount,
        savedOffset,
        targetDate,
        categoryId,
        icon,
        color,
        note,
        status,
      } = req.body || {};

      const data = {};

      if (name !== undefined) {
        const cleanName = typeof name === 'string' ? name.trim() : '';
        if (!cleanName || cleanName.length > 80) {
          return res.status(400).json({ error: 'Goal name must be 1–80 characters.' });
        }
        data.name = cleanName;
      }

      if (targetAmount !== undefined) {
        const parsedTarget = parsePositiveAmount(targetAmount);
        if (!parsedTarget.ok) {
          return res.status(400).json({ error: parsedTarget.error });
        }
        data.targetAmount = parsedTarget.value;
      }

      if (savedOffset !== undefined) {
        const parsedOffset = parseNonNegativeAmount(savedOffset, 'savedOffset');
        if (!parsedOffset.ok) {
          return res.status(400).json({ error: parsedOffset.error });
        }
        data.savedOffset = parsedOffset.value ?? 0;
      }

      if (targetDate !== undefined) {
        if (targetDate === null || targetDate === '') {
          data.targetDate = null;
        } else {
          const parsedDate = parseOptionalDate(targetDate, 'targetDate');
          if (!parsedDate.ok) {
            return res.status(400).json({ error: parsedDate.error });
          }
          data.targetDate = parsedDate.value;
        }
      }

      if (categoryId !== undefined) {
        if (categoryId === null || categoryId === '') {
          data.categoryId = null;
        } else {
          const categoryCheck = await authorizeCategory(
            findOwnedCategory,
            req.user.id,
            categoryId,
            { requireValue: true }
          );
          if (!categoryCheck.ok) {
            return res.status(categoryCheck.status).json({ error: categoryCheck.error });
          }
          data.categoryId = categoryId;
        }
      }

      if (icon !== undefined) {
        data.icon = typeof icon === 'string' && icon.trim() ? icon.trim().slice(0, 12) : '🎯';
      }
      if (color !== undefined && typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color.trim())) {
        data.color = color.trim();
      }
      if (note !== undefined) {
        data.note = typeof note === 'string' && note.trim() ? note.trim().slice(0, 240) : null;
      }
      if (status !== undefined) {
        const normStatus = String(status).trim().toUpperCase();
        if (!VALID_GOAL_STATUSES.includes(normStatus)) {
          return res.status(400).json({
            error: `status must be one of: ${VALID_GOAL_STATUSES.join(', ')}.`,
          });
        }
        data.status = normStatus;
      }

      const [updated, linkedExpenses] = await Promise.all([
        prisma.goal.update({
          where: { id: existing.id },
          data,
          include: {
            category: { select: { id: true, name: true, icon: true, color: true, type: true } },
          },
        }),
        prisma.expense.findMany({
          where: { userId: req.user.id, goalId: existing.id, type: 'SAVINGS' },
        }),
      ]);

      res.json(computeGoalSummary(updated, linkedExpenses));
    } catch (error) {
      if (error && error.code === 'P2002') {
        return res.status(409).json({ error: 'A goal with this name already exists.' });
      }
      console.error('Update goal error:', error);
      res.status(500).json({ error: 'Failed to update goal.' });
    }
  });

  app.delete('/api/goals/:id', authenticateToken, async (req, res) => {
    try {
      const existing = await prisma.goal.findFirst({
        where: { id: req.params.id, userId: req.user.id },
        select: { id: true },
      });
      if (!existing) {
        return res.status(404).json({ error: 'Goal not found.' });
      }
      await prisma.goal.delete({ where: { id: existing.id } });
      res.json({ message: 'Goal deleted.' });
    } catch (error) {
      console.error('Delete goal error:', error);
      res.status(500).json({ error: 'Failed to delete goal.' });
    }
  });

  app.post('/api/goals/:id/contribute', authenticateToken, async (req, res) => {
    try {
      const goal = await prisma.goal.findFirst({
        where: { id: req.params.id, userId: req.user.id },
      });
      if (!goal) {
        return res.status(404).json({ error: 'Goal not found.' });
      }

      const { amount, date, note, accountId, categoryId } = req.body || {};
      const parsedAmount = parsePositiveAmount(amount);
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

      let effectiveCategoryId = categoryId || goal.categoryId || null;
      if (!effectiveCategoryId) {
        const fallbackCat =
          (await prisma.category.findFirst({
            where: { userId: req.user.id, type: 'SAVINGS' },
            orderBy: { name: 'asc' },
          })) ||
          (await prisma.category.findFirst({
            where: { userId: req.user.id },
          }));
        effectiveCategoryId = fallbackCat ? fallbackCat.id : null;
      }

      const categoryCheck = await authorizeCategory(
        findOwnedCategory,
        req.user.id,
        effectiveCategoryId,
        { requireValue: true }
      );
      if (!categoryCheck.ok) {
        return res.status(categoryCheck.status).json({ error: categoryCheck.error });
      }

      const expense = await prisma.expense.create({
        data: {
          amount: parsedAmount.value,
          date: parsedDate.value || new Date(),
          note: typeof note === 'string' && note.trim() ? note.trim() : `Goal contribution: ${goal.name}`,
          merchant: goal.name,
          type: 'SAVINGS',
          userId: req.user.id,
          categoryId: effectiveCategoryId,
          accountId: accountId || null,
          goalId: goal.id,
          source: 'GOAL_CONTRIBUTION',
        },
        include: {
          category: true,
          account: true,
        },
      });

      const linkedExpenses = await prisma.expense.findMany({
        where: { userId: req.user.id, goalId: goal.id, type: 'SAVINGS' },
      });

      res.status(201).json({
        expense,
        goal: computeGoalSummary(goal, linkedExpenses),
      });
    } catch (error) {
      console.error('Goal contribution error:', error);
      res.status(500).json({ error: 'Failed to record goal contribution.' });
    }
  });
};

module.exports = { registerGoalRoutes };
