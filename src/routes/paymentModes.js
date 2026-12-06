'use strict';

const { validatePaymentModeInput } = require('../lib/paymentModes');

const registerPaymentModeRoutes = (app, { prisma, authenticateToken, helpers }) => {
  const { ensurePaymentModeTable, ensurePaymentModesSeeded } = helpers;

  // GET /api/payment-modes — list user's saved payment modes (seeding 7 defaults on first call)
  app.get('/api/payment-modes', authenticateToken, async (req, res) => {
    try {
      const modes = await ensurePaymentModesSeeded(req.user.id);
      const usageRows = await prisma.expense.groupBy({
        by: ['paymentChannel'],
        where: {
          userId: req.user.id,
          paymentChannel: { not: null },
        },
        _count: { _all: true },
      });

      const countsByCode = new Map(
        usageRows.map((row) => [String(row.paymentChannel || '').toUpperCase(), row._count._all])
      );

      res.json(
        modes.map((m) => ({
          ...m,
          expenseCount: countsByCode.get(m.code.toUpperCase()) || 0,
        }))
      );
    } catch (error) {
      console.error('Fetch payment modes error:', error);
      res.status(500).json({ error: 'Failed to load payment modes.' });
    }
  });

  // POST /api/payment-modes — create a new custom payment mode
  app.post('/api/payment-modes', authenticateToken, async (req, res) => {
    try {
      const parsed = validatePaymentModeInput(req.body, { partial: false });
      if (!parsed.ok) {
        return res.status(400).json({ error: parsed.error });
      }

      const existing = await ensurePaymentModesSeeded(req.user.id);
      if (
        existing.some(
          (m) =>
            m.code.toUpperCase() === parsed.data.code.toUpperCase() ||
            m.label.toLowerCase() === parsed.data.label.toLowerCase()
        )
      ) {
        return res.status(409).json({ error: 'A payment mode with this name already exists.' });
      }
      const maxOrder = existing.reduce((max, m) => Math.max(max, m.sortOrder || 0), 0);

      const created = await prisma.paymentMode.create({
        data: {
          code: parsed.data.code,
          label: parsed.data.label,
          icon: parsed.data.icon,
          color: parsed.data.color,
          isDigital: parsed.data.isDigital,
          isDefault: false,
          sortOrder: parsed.data.sortOrder ?? maxOrder + 1,
          userId: req.user.id,
        },
      });

      res.status(201).json({ ...created, expenseCount: 0 });
    } catch (error) {
      if (error.code === 'P2002') {
        return res.status(409).json({ error: 'A payment mode with this name already exists.' });
      }
      console.error('Create payment mode error:', error);
      res.status(500).json({ error: 'Failed to create payment mode.' });
    }
  });

  // PUT /api/payment-modes/:id — rename or restyle an existing payment mode (code stays stable)
  app.put('/api/payment-modes/:id', authenticateToken, async (req, res) => {
    try {
      await ensurePaymentModeTable();
      const existing = await prisma.paymentMode.findFirst({
        where: { id: req.params.id, userId: req.user.id },
      });
      if (!existing) {
        return res.status(404).json({ error: 'Payment mode not found.' });
      }

      const parsed = validatePaymentModeInput(req.body, { partial: true });
      if (!parsed.ok) {
        return res.status(400).json({ error: parsed.error });
      }

      if (Object.keys(parsed.data).length === 0) {
        return res.status(400).json({ error: 'Provide at least one field to update.' });
      }

      if (parsed.data.label) {
        const siblings = await prisma.paymentMode.findMany({
          where: { userId: req.user.id, id: { not: existing.id } },
          select: { label: true },
        });
        if (siblings.some((m) => m.label.toLowerCase() === parsed.data.label.toLowerCase())) {
          return res.status(409).json({ error: 'A payment mode with this name already exists.' });
        }
      }

      const updated = await prisma.paymentMode.update({
        where: { id: existing.id },
        data: parsed.data,
      });

      const expenseCount = await prisma.expense.count({
        where: { userId: req.user.id, paymentChannel: updated.code },
      });

      res.json({ ...updated, expenseCount });
    } catch (error) {
      console.error('Update payment mode error:', error);
      res.status(500).json({ error: 'Failed to update payment mode.' });
    }
  });

  // DELETE /api/payment-modes/:id — remove a saved payment mode (historical expenses stay intact)
  app.delete('/api/payment-modes/:id', authenticateToken, async (req, res) => {
    try {
      await ensurePaymentModeTable();
      const existing = await prisma.paymentMode.findFirst({
        where: { id: req.params.id, userId: req.user.id },
      });
      if (!existing) {
        return res.status(404).json({ error: 'Payment mode not found.' });
      }

      const totalCount = await prisma.paymentMode.count({
        where: { userId: req.user.id },
      });
      if (totalCount <= 1) {
        return res.status(400).json({ error: 'Keep at least one payment mode.' });
      }

      await prisma.paymentMode.delete({
        where: { id: existing.id },
      });

      res.json({ message: 'Payment mode deleted.', id: existing.id, code: existing.code });
    } catch (error) {
      console.error('Delete payment mode error:', error);
      res.status(500).json({ error: 'Failed to delete payment mode.' });
    }
  });
};

module.exports = { registerPaymentModeRoutes };
