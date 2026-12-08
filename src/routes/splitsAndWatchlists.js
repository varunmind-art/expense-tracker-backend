'use strict';

const { authorizeCategory } = require('../lib/authorization');
const { parseOptionalDate, parsePositiveAmount } = require('../lib/security');
const {
  monthRange,
  monthRangeForInstant,
} = require('../lib/dateRange');
const { toPaise, fromPaise } = require('../lib/cashflow');
const {
  VALID_WATCHLIST_TYPES,
  validateExpenseSplits,
  normaliseTagName,
  evaluateWatchlists,
} = require('../lib/splitsAndTags');

const registerSplitsAndWatchlistsRoutes = (app, { prisma, authenticateToken, helpers }) => {
  const { findOwnedCategory, normaliseMerchant } = helpers;

  const findOwnedExpense = (userId, id) =>
    prisma.expense.findFirst({
      where: { id, userId },
      include: {
        category: true,
        splits: {
          include: { category: true },
          orderBy: { createdAt: 'asc' },
        },
        tags: {
          include: { tag: true },
        },
      },
    });

  // ==========================================
  // 16. TRANSACTION SPLITS & REIMBURSABLES
  // ==========================================

  app.get('/api/expenses/:id/splits', authenticateToken, async (req, res) => {
    try {
      const expense = await findOwnedExpense(req.user.id, req.params.id);
      if (!expense) {
        return res.status(404).json({ error: 'Expense not found.' });
      }
      res.json({
        expenseId: expense.id,
        amount: Number(expense.amount),
        splits: expense.splits,
      });
    } catch (error) {
      console.error('Get splits error:', error);
      res.status(500).json({ error: 'Failed to fetch splits.' });
    }
  });

  app.put('/api/expenses/:id/splits', authenticateToken, async (req, res) => {
    try {
      const expense = await prisma.expense.findFirst({
        where: { id: req.params.id, userId: req.user.id },
      });
      if (!expense) {
        return res.status(404).json({ error: 'Expense not found.' });
      }
      if (expense.type !== 'EXPENSE') {
        return res.status(400).json({ error: 'Only EXPENSE entries can be split.' });
      }

      const validated = validateExpenseSplits(expense.amount, req.body?.splits);
      if (!validated.ok) {
        return res.status(400).json({ error: validated.error });
      }

      const distinctCatIds = [...new Set(validated.value.map((s) => s.categoryId))];
      for (const catId of distinctCatIds) {
        const check = await authorizeCategory(findOwnedCategory, req.user.id, catId, {
          requireValue: true,
        });
        if (!check.ok) {
          return res.status(check.status).json({ error: check.error });
        }
      }

      const updatedSplits = await prisma.$transaction(async (tx) => {
        await tx.expenseSplit.deleteMany({
          where: { expenseId: expense.id },
        });
        if (validated.value.length > 0) {
          await tx.expenseSplit.createMany({
            data: validated.value.map((s) => ({
              expenseId: expense.id,
              categoryId: s.categoryId,
              amount: s.amount,
              note: s.note,
              isReimbursable: s.isReimbursable,
              owedBy: s.owedBy,
              isSettled: s.isSettled,
              settledAt: s.isSettled ? new Date() : null,
            })),
          });
        }
        return tx.expenseSplit.findMany({
          where: { expenseId: expense.id },
          include: { category: true },
          orderBy: { createdAt: 'asc' },
        });
      });

      res.json({
        expenseId: expense.id,
        splits: updatedSplits,
      });
    } catch (error) {
      console.error('Save splits error:', error);
      res.status(500).json({ error: 'Failed to save transaction splits.' });
    }
  });

  app.patch('/api/expenses/:id/splits/:splitId/settle', authenticateToken, async (req, res) => {
    try {
      const expense = await prisma.expense.findFirst({
        where: { id: req.params.id, userId: req.user.id },
        select: { id: true },
      });
      if (!expense) {
        return res.status(404).json({ error: 'Expense not found.' });
      }

      const split = await prisma.expenseSplit.findFirst({
        where: { id: req.params.splitId, expenseId: expense.id },
      });
      if (!split) {
        return res.status(404).json({ error: 'Split not found.' });
      }
      if (!split.isReimbursable) {
        return res.status(400).json({ error: 'Only reimbursable splits can be settled.' });
      }

      const nextSettled =
        typeof req.body?.isSettled === 'boolean' ? req.body.isSettled : !split.isSettled;

      const updated = await prisma.expenseSplit.update({
        where: { id: split.id },
        data: {
          isSettled: nextSettled,
          settledAt: nextSettled ? new Date() : null,
        },
        include: { category: true },
      });

      res.json(updated);
    } catch (error) {
      console.error('Settle split error:', error);
      res.status(500).json({ error: 'Failed to update split settlement.' });
    }
  });

  app.get('/api/splits/reimbursable', authenticateToken, async (req, res) => {
    try {
      const includeSettled = req.query.settled === 'all';
      const rows = await prisma.expenseSplit.findMany({
        where: {
          isReimbursable: true,
          ...(includeSettled ? {} : { isSettled: false }),
          expense: { userId: req.user.id },
        },
        include: {
          category: { select: { id: true, name: true, icon: true, color: true } },
          expense: {
            select: {
              id: true,
              amount: true,
              date: true,
              merchant: true,
              note: true,
            },
          },
        },
        orderBy: [{ isSettled: 'asc' }, { createdAt: 'desc' }],
      });

      let pendingPaise = 0;
      let settledPaise = 0;
      for (const r of rows) {
        const p = toPaise(r.amount);
        if (r.isSettled) settledPaise += p;
        else pendingPaise += p;
      }

      res.json({
        items: rows,
        pendingTotal: fromPaise(pendingPaise),
        settledTotal: fromPaise(settledPaise),
      });
    } catch (error) {
      console.error('List reimbursables error:', error);
      res.status(500).json({ error: 'Failed to fetch reimbursable splits.' });
    }
  });

  // ==========================================
  // 17. CUSTOM TAGS
  // ==========================================

  app.get('/api/tags', authenticateToken, async (req, res) => {
    try {
      const tags = await prisma.tag.findMany({
        where: { userId: req.user.id },
        include: {
          _count: { select: { expenses: true } },
        },
        orderBy: { name: 'asc' },
      });
      res.json(tags);
    } catch (error) {
      console.error('Fetch tags error:', error);
      res.status(500).json({ error: 'Failed to fetch tags.' });
    }
  });

  app.post('/api/tags', authenticateToken, async (req, res) => {
    try {
      const nameCheck = normaliseTagName(req.body?.name);
      if (!nameCheck.ok) {
        return res.status(400).json({ error: nameCheck.error });
      }

      const color =
        typeof req.body?.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(req.body.color.trim())
          ? req.body.color.trim()
          : '#6366f1';

      const created = await prisma.tag.create({
        data: {
          userId: req.user.id,
          name: nameCheck.value,
          color,
        },
      });
      res.status(201).json(created);
    } catch (error) {
      if (error && error.code === 'P2002') {
        return res.status(409).json({ error: 'A tag with this name already exists.' });
      }
      console.error('Create tag error:', error);
      res.status(500).json({ error: 'Failed to create tag.' });
    }
  });

  app.put('/api/tags/:id', authenticateToken, async (req, res) => {
    try {
      const existing = await prisma.tag.findFirst({
        where: { id: req.params.id, userId: req.user.id },
      });
      if (!existing) {
        return res.status(404).json({ error: 'Tag not found.' });
      }

      let nextName;
      if (req.body?.name !== undefined) {
        const nameCheck = normaliseTagName(req.body.name);
        if (!nameCheck.ok) {
          return res.status(400).json({ error: nameCheck.error });
        }
        nextName = nameCheck.value;
      }

      const nextColor =
        typeof req.body?.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(req.body.color.trim())
          ? req.body.color.trim()
          : undefined;

      const updated = await prisma.tag.update({
        where: { id: existing.id },
        data: {
          ...(nextName !== undefined && { name: nextName }),
          ...(nextColor !== undefined && { color: nextColor }),
        },
      });
      res.json(updated);
    } catch (error) {
      if (error && error.code === 'P2002') {
        return res.status(409).json({ error: 'A tag with this name already exists.' });
      }
      console.error('Update tag error:', error);
      res.status(500).json({ error: 'Failed to update tag.' });
    }
  });

  app.delete('/api/tags/:id', authenticateToken, async (req, res) => {
    try {
      const existing = await prisma.tag.findFirst({
        where: { id: req.params.id, userId: req.user.id },
        select: { id: true },
      });
      if (!existing) {
        return res.status(404).json({ error: 'Tag not found.' });
      }
      await prisma.tag.delete({ where: { id: existing.id } });
      res.json({ message: 'Tag deleted.' });
    } catch (error) {
      console.error('Delete tag error:', error);
      res.status(500).json({ error: 'Failed to delete tag.' });
    }
  });

  // ==========================================
  // 18. SPENDING WATCHLISTS
  // ==========================================

  app.get('/api/watchlists', authenticateToken, async (req, res) => {
    try {
      const range = req.query.month
        ? monthRange(String(req.query.month))
        : monthRangeForInstant(new Date());
      if (!range) {
        return res.status(400).json({ error: 'month must be in YYYY-MM format.' });
      }

      const [watchlists, monthExpenses] = await Promise.all([
        prisma.watchlist.findMany({
          where: { userId: req.user.id },
          include: {
            category: { select: { id: true, name: true, icon: true, color: true } },
            tag: { select: { id: true, name: true, color: true } },
          },
          orderBy: [{ isActive: 'desc' }, { createdAt: 'asc' }],
        }),
        prisma.expense.findMany({
          where: {
            userId: req.user.id,
            type: 'EXPENSE',
            date: { gte: range.start, lt: range.end },
          },
          include: {
            splits: true,
            tags: { select: { tagId: true } },
          },
        }),
      ]);

      const evaluated = evaluateWatchlists(watchlists, monthExpenses);
      res.json({
        month: range.label,
        watchlists: evaluated,
      });
    } catch (error) {
      console.error('Fetch watchlists error:', error);
      res.status(500).json({ error: 'Failed to fetch watchlists.' });
    }
  });

  const validateWatchlistPayload = async (userId, body, { partial = false } = {}) => {
    const data = {};

    if (!partial || body.name !== undefined) {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 80) {
        return { ok: false, status: 400, error: 'Watchlist name must be 1–80 characters.' };
      }
      data.name = name;
    }

    if (!partial || body.targetType !== undefined) {
      const t = typeof body.targetType === 'string' ? body.targetType.trim().toUpperCase() : '';
      if (!VALID_WATCHLIST_TYPES.includes(t)) {
        return {
          ok: false,
          status: 400,
          error: `targetType must be one of: ${VALID_WATCHLIST_TYPES.join(', ')}.`,
        };
      }
      data.targetType = t;
    }

    if (!partial || body.monthlyCap !== undefined) {
      const parsedCap = parsePositiveAmount(body.monthlyCap);
      if (!parsedCap.ok) {
        return { ok: false, status: 400, error: parsedCap.error };
      }
      data.monthlyCap = parsedCap.value;
    }

    if (body.alertPercent !== undefined) {
      const pct = Number(body.alertPercent);
      if (!Number.isInteger(pct) || pct < 1 || pct > 100) {
        return { ok: false, status: 400, error: 'alertPercent must be an integer 1–100.' };
      }
      data.alertPercent = pct;
    }

    if (body.isActive !== undefined) {
      data.isActive = Boolean(body.isActive);
    }

    if (body.merchantName !== undefined) {
      data.merchantName = normaliseMerchant(body.merchantName);
    }

    if (body.categoryId !== undefined) {
      if (body.categoryId === null || body.categoryId === '') {
        data.categoryId = null;
      } else {
        const catCheck = await authorizeCategory(findOwnedCategory, userId, body.categoryId, {
          requireValue: true,
        });
        if (!catCheck.ok) {
          return { ok: false, status: catCheck.status, error: catCheck.error };
        }
        data.categoryId = body.categoryId;
      }
    }

    if (body.tagId !== undefined) {
      if (body.tagId === null || body.tagId === '') {
        data.tagId = null;
      } else {
        const ownedTag = await prisma.tag.findFirst({
          where: { id: String(body.tagId), userId },
          select: { id: true },
        });
        if (!ownedTag) {
          return { ok: false, status: 400, error: 'Invalid tag.' };
        }
        data.tagId = ownedTag.id;
      }
    }

    return { ok: true, data };
  };

  app.post('/api/watchlists', authenticateToken, async (req, res) => {
    try {
      const validated = await validateWatchlistPayload(req.user.id, req.body || {});
      if (!validated.ok) {
        return res.status(validated.status).json({ error: validated.error });
      }
      const d = validated.data;
      if (d.targetType === 'MERCHANT' && !d.merchantName) {
        return res.status(400).json({ error: 'merchantName is required for MERCHANT watchlists.' });
      }
      if (d.targetType === 'CATEGORY' && !d.categoryId) {
        return res.status(400).json({ error: 'categoryId is required for CATEGORY watchlists.' });
      }
      if (d.targetType === 'TAG' && !d.tagId) {
        return res.status(400).json({ error: 'tagId is required for TAG watchlists.' });
      }

      const created = await prisma.watchlist.create({
        data: {
          userId: req.user.id,
          name: d.name,
          targetType: d.targetType,
          merchantName: d.targetType === 'MERCHANT' ? d.merchantName : null,
          categoryId: d.targetType === 'CATEGORY' ? d.categoryId : null,
          tagId: d.targetType === 'TAG' ? d.tagId : null,
          monthlyCap: d.monthlyCap,
          alertPercent: d.alertPercent ?? 80,
          isActive: d.isActive ?? true,
        },
        include: {
          category: { select: { id: true, name: true, icon: true, color: true } },
          tag: { select: { id: true, name: true, color: true } },
        },
      });
      res.status(201).json(created);
    } catch (error) {
      console.error('Create watchlist error:', error);
      res.status(500).json({ error: 'Failed to create watchlist.' });
    }
  });

  app.put('/api/watchlists/:id', authenticateToken, async (req, res) => {
    try {
      const existing = await prisma.watchlist.findFirst({
        where: { id: req.params.id, userId: req.user.id },
      });
      if (!existing) {
        return res.status(404).json({ error: 'Watchlist not found.' });
      }

      const validated = await validateWatchlistPayload(req.user.id, req.body || {}, {
        partial: true,
      });
      if (!validated.ok) {
        return res.status(validated.status).json({ error: validated.error });
      }

      const updated = await prisma.watchlist.update({
        where: { id: existing.id },
        data: validated.data,
        include: {
          category: { select: { id: true, name: true, icon: true, color: true } },
          tag: { select: { id: true, name: true, color: true } },
        },
      });
      res.json(updated);
    } catch (error) {
      console.error('Update watchlist error:', error);
      res.status(500).json({ error: 'Failed to update watchlist.' });
    }
  });

  app.delete('/api/watchlists/:id', authenticateToken, async (req, res) => {
    try {
      const existing = await prisma.watchlist.findFirst({
        where: { id: req.params.id, userId: req.user.id },
        select: { id: true },
      });
      if (!existing) {
        return res.status(404).json({ error: 'Watchlist not found.' });
      }
      await prisma.watchlist.delete({ where: { id: existing.id } });
      res.json({ message: 'Watchlist deleted.' });
    } catch (error) {
      console.error('Delete watchlist error:', error);
      res.status(500).json({ error: 'Failed to delete watchlist.' });
    }
  });
};

module.exports = { registerSplitsAndWatchlistsRoutes };
