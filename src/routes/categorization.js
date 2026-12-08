'use strict';

const { authorizeCategory } = require('../lib/authorization');
const { isSafeRegexPattern, validateRuleInput } = require('../lib/categorization');

const CATEGORY_SELECT = {
  id: true,
  name: true,
  icon: true,
  color: true,
  type: true,
};

const registerCategorizationRoutes = (
  app,
  { prisma, authenticateToken, helpers, categorization }
) => {
  const { normaliseMerchant, resolveMerchantAlias, findOwnedCategory, resolvePaymentMode } =
    helpers;

  // ==========================================
  // 14. CATEGORIZATION RULES & SELF-LEARNING
  // ==========================================

  app.get('/api/categorization-rules/sync', authenticateToken, async (req, res) => {
    try {
      const [merchants, rules] = await Promise.all([
        prisma.merchant.findMany({
          where: {
            userId: req.user.id,
            isActive: true,
            OR: [
              { defaultCategoryId: { not: null } },
              { defaultPaymentChannel: { not: null } },
              { aliases: { isEmpty: false } },
            ],
          },
          select: {
            id: true,
            name: true,
            aliases: true,
            defaultCategoryId: true,
            defaultPaymentChannel: true,
          },
          orderBy: { name: 'asc' },
        }),
        prisma.categorizationRule.findMany({
          where: {
            userId: req.user.id,
            isActive: true,
          },
          include: {
            category: { select: CATEGORY_SELECT },
          },
          orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
        }),
      ]);

      res.json({
        generatedAt: new Date().toISOString(),
        merchants,
        rules,
      });
    } catch (error) {
      console.error('Sync categorization rules error:', error);
      res.status(500).json({ error: 'Failed to sync categorization rules.' });
    }
  });

  app.post('/api/categorization-rules/suggest', authenticateToken, async (req, res) => {
    try {
      const { merchant, note, amount } = req.body || {};
      const rawMerchant = normaliseMerchant(merchant);
      const resolvedMerchant = rawMerchant
        ? await resolveMerchantAlias(req.user.id, rawMerchant)
        : null;

      const suggestion = categorization
        ? await categorization.suggestForTransaction(req.user.id, {
            merchant: resolvedMerchant,
            rawMerchant,
            note,
            amount,
          })
        : {
            matched: false,
            categoryId: null,
            paymentChannel: null,
            entryType: null,
            matchedBy: null,
            ruleId: null,
            merchantId: null,
            merchantName: null,
          };

      let category = null;
      if (suggestion.categoryId) {
        category = await prisma.category.findFirst({
          where: { id: suggestion.categoryId, userId: req.user.id },
          select: CATEGORY_SELECT,
        });
      }

      res.json({
        ...suggestion,
        resolvedMerchant,
        category,
      });
    } catch (error) {
      console.error('Suggest categorization error:', error);
      res.status(500).json({ error: 'Failed to suggest categorization.' });
    }
  });

  app.get('/api/categorization-rules', authenticateToken, async (req, res) => {
    try {
      const rules = await prisma.categorizationRule.findMany({
        where: { userId: req.user.id },
        include: {
          category: { select: CATEGORY_SELECT },
        },
        orderBy: [{ isActive: 'desc' }, { priority: 'asc' }, { createdAt: 'asc' }],
      });
      res.json(rules);
    } catch (error) {
      console.error('List categorization rules error:', error);
      res.status(500).json({ error: 'Failed to fetch categorization rules.' });
    }
  });

  app.post('/api/categorization-rules', authenticateToken, async (req, res) => {
    try {
      const parsed = validateRuleInput(req.body);
      if (!parsed.ok) {
        return res.status(400).json({ error: parsed.error });
      }

      const categoryCheck = await authorizeCategory(
        findOwnedCategory,
        req.user.id,
        parsed.data.categoryId
      );
      if (!categoryCheck.ok) {
        return res.status(categoryCheck.status).json({ error: categoryCheck.error });
      }

      const modeCheck = await resolvePaymentMode(req.user.id, parsed.data.defaultPaymentChannel);
      if (!modeCheck.ok) {
        return res.status(400).json({ error: modeCheck.error });
      }

      const created = await prisma.categorizationRule.create({
        data: {
          userId: req.user.id,
          name: parsed.data.name ?? null,
          pattern: parsed.data.pattern,
          matchField: parsed.data.matchField,
          matchType: parsed.data.matchType,
          minAmount: parsed.data.minAmount ?? null,
          maxAmount: parsed.data.maxAmount ?? null,
          categoryId: parsed.data.categoryId ?? null,
          defaultPaymentChannel: modeCheck.value ?? null,
          entryType: parsed.data.entryType ?? null,
          priority: parsed.data.priority,
          source: 'USER',
          isActive: parsed.data.isActive,
        },
        include: {
          category: { select: CATEGORY_SELECT },
        },
      });

      res.status(201).json(created);
    } catch (error) {
      console.error('Create categorization rule error:', error);
      res.status(500).json({ error: 'Failed to create categorization rule.' });
    }
  });

  app.put('/api/categorization-rules/:id', authenticateToken, async (req, res) => {
    try {
      const existing = await prisma.categorizationRule.findFirst({
        where: { id: req.params.id, userId: req.user.id },
      });
      if (!existing) {
        return res.status(404).json({ error: 'Categorization rule not found.' });
      }

      const parsed = validateRuleInput(req.body, { partial: true });
      if (!parsed.ok) {
        return res.status(400).json({ error: parsed.error });
      }

      const effectiveMatchType = parsed.data.matchType ?? existing.matchType;
      const effectivePattern = parsed.data.pattern ?? existing.pattern;
      if (effectiveMatchType === 'REGEX' && !isSafeRegexPattern(effectivePattern)) {
        return res.status(400).json({ error: 'Invalid or unsafe REGEX pattern.' });
      }

      const effectiveMin =
        parsed.data.minAmount !== undefined ? parsed.data.minAmount : existing.minAmount;
      const effectiveMax =
        parsed.data.maxAmount !== undefined ? parsed.data.maxAmount : existing.maxAmount;
      if (
        effectiveMin !== null &&
        effectiveMin !== undefined &&
        effectiveMax !== null &&
        effectiveMax !== undefined &&
        Number(effectiveMin) > Number(effectiveMax)
      ) {
        return res.status(400).json({ error: 'minAmount cannot exceed maxAmount.' });
      }

      if (parsed.data.categoryId !== undefined && parsed.data.categoryId !== null) {
        const categoryCheck = await authorizeCategory(
          findOwnedCategory,
          req.user.id,
          parsed.data.categoryId
        );
        if (!categoryCheck.ok) {
          return res.status(categoryCheck.status).json({ error: categoryCheck.error });
        }
      }

      let resolvedChannel;
      if (parsed.data.defaultPaymentChannel !== undefined) {
        const modeCheck = await resolvePaymentMode(
          req.user.id,
          parsed.data.defaultPaymentChannel
        );
        if (!modeCheck.ok) {
          return res.status(400).json({ error: modeCheck.error });
        }
        resolvedChannel = modeCheck.value;
      }

      const effectiveCategoryId =
        parsed.data.categoryId !== undefined ? parsed.data.categoryId : existing.categoryId;
      const effectiveChannel =
        resolvedChannel !== undefined ? resolvedChannel : existing.defaultPaymentChannel;
      const effectiveEntryType =
        parsed.data.entryType !== undefined ? parsed.data.entryType : existing.entryType;

      if (!effectiveCategoryId && !effectiveChannel && !effectiveEntryType) {
        return res.status(400).json({
          error:
            'Rule must specify at least one of categoryId, defaultPaymentChannel, or entryType.',
        });
      }

      const updated = await prisma.categorizationRule.update({
        where: { id: existing.id },
        data: {
          ...(parsed.data.name !== undefined && { name: parsed.data.name }),
          ...(parsed.data.pattern !== undefined && { pattern: parsed.data.pattern }),
          ...(parsed.data.matchField !== undefined && { matchField: parsed.data.matchField }),
          ...(parsed.data.matchType !== undefined && { matchType: parsed.data.matchType }),
          ...(parsed.data.minAmount !== undefined && { minAmount: parsed.data.minAmount }),
          ...(parsed.data.maxAmount !== undefined && { maxAmount: parsed.data.maxAmount }),
          ...(parsed.data.categoryId !== undefined && { categoryId: parsed.data.categoryId }),
          ...(resolvedChannel !== undefined && { defaultPaymentChannel: resolvedChannel }),
          ...(parsed.data.entryType !== undefined && { entryType: parsed.data.entryType }),
          ...(parsed.data.priority !== undefined && { priority: parsed.data.priority }),
          ...(parsed.data.isActive !== undefined && { isActive: parsed.data.isActive }),
        },
        include: {
          category: { select: CATEGORY_SELECT },
        },
      });

      res.json(updated);
    } catch (error) {
      console.error('Update categorization rule error:', error);
      res.status(500).json({ error: 'Failed to update categorization rule.' });
    }
  });

  app.patch('/api/categorization-rules/:id/toggle', authenticateToken, async (req, res) => {
    try {
      const existing = await prisma.categorizationRule.findFirst({
        where: { id: req.params.id, userId: req.user.id },
      });
      if (!existing) {
        return res.status(404).json({ error: 'Categorization rule not found.' });
      }

      const updated = await prisma.categorizationRule.update({
        where: { id: existing.id },
        data: { isActive: !existing.isActive },
        include: {
          category: { select: CATEGORY_SELECT },
        },
      });

      res.json(updated);
    } catch (error) {
      console.error('Toggle categorization rule error:', error);
      res.status(500).json({ error: 'Failed to toggle categorization rule.' });
    }
  });

  app.delete('/api/categorization-rules/:id', authenticateToken, async (req, res) => {
    try {
      const existing = await prisma.categorizationRule.findFirst({
        where: { id: req.params.id, userId: req.user.id },
      });
      if (!existing) {
        return res.status(404).json({ error: 'Categorization rule not found.' });
      }

      await prisma.categorizationRule.delete({
        where: { id: existing.id },
      });

      res.json({ message: 'Categorization rule deleted.' });
    } catch (error) {
      console.error('Delete categorization rule error:', error);
      res.status(500).json({ error: 'Failed to delete categorization rule.' });
    }
  });
};

module.exports = { registerCategorizationRoutes };
