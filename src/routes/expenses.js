'use strict';

const { appLocalDateString, rangeFromQueryParams } = require('../lib/dateRange');
const { buildExpenseCsv } = require('../lib/csv');
const { authorizeCategory } = require('../lib/authorization');
const {
  extractCanonicalUpiRrnRef,
  buildUpiRrnCrossSourceWhere,
  normaliseAccountLast4,
} = require('../lib/externalRef');
const { parseQuickEntryText } = require('../lib/quickEntry');
const { recordLoanPayment } = require('../lib/loanPaymentRecorder');
const {
  parsePositiveAmount,
  parseOptionalDate,
  validateEntryType,
} = require('../lib/security');

const registerExpenseRoutes = (app, { prisma, authenticateToken, helpers, categorization }) => {
  const {
    normaliseMerchant,
    resolveMerchantAlias,
    upsertManagedMerchant,
    getOwnedAccount,
    findOwnedAccountByLast4,
    findOwnedCategory,
    resolvePaymentMode,
  } = helpers;

// ==========================================
// 2. EXPENSES
// ==========================================

app.get(
  '/api/expenses',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        startDate,
        endDate,
        categoryId,
        search,
        type,
        merchant,
        tagId,
        goalId,
      } = req.query;

      const where = {
        userId: req.user.id,
      };

      const isCalendarDate = (v) =>
        typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.trim());

      if (startDate || endDate) {
        if (
          (!startDate || isCalendarDate(startDate)) &&
          (!endDate || isCalendarDate(endDate))
        ) {
          const parsedRange = rangeFromQueryParams({
            startDate: startDate || undefined,
            endDate: endDate || undefined,
          });
          if (!parsedRange.ok) {
            return res.status(400).json({ error: parsedRange.error });
          }
          if (parsedRange.range) {
            const dateFilter = {};
            if (parsedRange.range.start) dateFilter.gte = parsedRange.range.start;
            if (parsedRange.range.end) dateFilter.lt = parsedRange.range.end;
            where.date = dateFilter;
          }
        } else {
          const startParsed = parseOptionalDate(startDate, 'startDate');
          if (!startParsed.ok) {
            return res.status(400).json({ error: startParsed.error });
          }
          const endParsed = parseOptionalDate(endDate, 'endDate');
          if (!endParsed.ok) {
            return res.status(400).json({ error: endParsed.error });
          }
          const dateFilter = {};
          if (startParsed.value) dateFilter.gte = startParsed.value;
          if (endParsed.value) dateFilter.lte = endParsed.value;
          if (Object.keys(dateFilter).length > 0) {
            where.date = dateFilter;
          }
        }
      }

      if (categoryId) {
        where.categoryId = categoryId;
      }

      if (type) {
        where.type = type;
      }

      if (merchant) {
        where.merchant = merchant;
      }

      if (goalId) {
        where.goalId = goalId;
      }

      if (tagId) {
        where.tags = {
          some: {
            tagId,
            tag: { userId: req.user.id },
          },
        };
      }

      if (search) {
        where.OR = [
          {
            note: {
              contains: search,
              mode: 'insensitive',
            },
          },
          {
            merchant: {
              contains: search,
              mode: 'insensitive',
            },
          },
          {
            category: {
              name: {
                contains: search,
                mode: 'insensitive',
              },
            },
          },
        ];
      }

      let take;
      if (req.query.limit !== undefined && req.query.limit !== '') {
        const parsedLimit = Number.parseInt(req.query.limit, 10);
        if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000) {
          return res.status(400).json({ error: 'limit must be an integer between 1 and 1000.' });
        }
        take = parsedLimit;
      }

      let skip;
      if (req.query.offset !== undefined && req.query.offset !== '') {
        const parsedOffset = Number.parseInt(req.query.offset, 10);
        if (!Number.isInteger(parsedOffset) || parsedOffset < 0) {
          return res.status(400).json({ error: 'offset must be a non-negative integer.' });
        }
        skip = parsedOffset;
      }

      const expenses =
        await prisma.expense.findMany({
          where,
          include: {
            category: true,
            account: true,
            splits: {
              include: { category: true },
              orderBy: { createdAt: 'asc' },
            },
            tags: {
              include: { tag: true },
            },
            goal: {
              select: { id: true, name: true, icon: true, color: true },
            },
          },
          orderBy: {
            date: 'desc',
          },
          ...(take !== undefined && { take }),
          ...(skip !== undefined && { skip }),
        });

      res.json(expenses);
    } catch (error) {
      console.error(
        'Fetch expenses error:',
        error
      );

      res.status(500).json({
        error: 'Failed to fetch expenses.',
      });
    }
  }
);

app.post(
  '/api/expenses',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        amount,
        date,
        note,
        merchant,
        categoryId,
        receiptUrl,
        isRecurring,
        type,
        accountId,
        accountLast4,
        source,
        externalRef,
        paymentChannel,
        goalId,
        tagIds,
      } = req.body;

      // Idempotency: a client (the Android app) may supply an externalRef scoped
      // to a source. The same pair is only ever stored once per user.
      //
      // Over-long values are rejected rather than truncated: truncating could fold
      // two different transactions onto the same key and refuse a legitimate one.
      if (
        (source !== undefined && source !== null && typeof source !== 'string') ||
        (externalRef !== undefined && externalRef !== null && typeof externalRef !== 'string')
      ) {
        return res.status(400).json({
          error: 'source and externalRef must be strings.',
        });
      }

      const rawSource = typeof source === 'string' ? source.trim() : '';
      const rawRef = typeof externalRef === 'string' ? externalRef.trim() : '';

      if (rawSource.length > 32 || rawRef.length > 200) {
        return res.status(400).json({
          error: 'source or externalRef is too long.',
        });
      }

      const normSource = rawSource === '' ? null : rawSource.toUpperCase();
      const normExternalRef = rawRef === '' ? null : rawRef;

      const parsedLast4 = normaliseAccountLast4(accountLast4);
      if (!parsedLast4.ok) {
        return res.status(400).json({ error: parsedLast4.error });
      }

      const mode = await resolvePaymentMode(req.user.id, paymentChannel);
      if (!mode.ok) {
        return res.status(400).json({ error: mode.error });
      }
      const normChannel = mode.value;

      const rawMerchant =
        normaliseMerchant(merchant);

      const normMerchant = rawMerchant
        ? await resolveMerchantAlias(
            req.user.id,
            rawMerchant
          )
        : null;

      let resolvedAccountId = null;
      if (accountId) {
        const account =
          await getOwnedAccount(
            req.user.id,
            accountId
          );

        if (!account) {
          return res.status(400).json({
            error: 'Invalid account.',
          });
        }
        resolvedAccountId = accountId;
      } else if (parsedLast4.value && typeof findOwnedAccountByLast4 === 'function') {
        const matchedAccount = await findOwnedAccountByLast4(
          req.user.id,
          parsedLast4.value
        );
        resolvedAccountId = matchedAccount ? matchedAccount.id : null;
      }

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

      let suggestion = null;
      if (categorization && (normMerchant || rawMerchant || note)) {
        suggestion = await categorization.suggestForTransaction(req.user.id, {
          merchant: normMerchant,
          rawMerchant,
          note,
          amount: parsedAmount.value,
        });
      }

      const effectiveCategoryId = categoryId || suggestion?.categoryId || null;
      const effectiveChannel = normChannel || suggestion?.paymentChannel || null;
      const effectiveTypeInput =
        type !== undefined
          ? type
          : suggestion?.entryType === 'SAVINGS'
            ? 'SAVINGS'
            : undefined;

      // P0-8: the category must belong to the authenticated user. A foreign id
      // and a nonexistent one both yield the same 400, so the response cannot be
      // used to probe for another user's categories.
      const categoryCheck = await authorizeCategory(
        findOwnedCategory,
        req.user.id,
        effectiveCategoryId,
        { requireValue: true }
      );

      if (!categoryCheck.ok) {
        return res
          .status(categoryCheck.status)
          .json({
            error: categoryCheck.error,
          });
      }

      const parsedType = validateEntryType(effectiveTypeInput);
      if (!parsedType.ok) {
        return res.status(400).json({
          error: parsedType.error,
        });
      }

      let resolvedGoalId = null;
      if (goalId !== undefined && goalId !== null && goalId !== '') {
        if (parsedType.value !== 'SAVINGS') {
          return res.status(400).json({
            error: 'Goals can only be linked to SAVINGS entries.',
          });
        }
        const ownedGoal = await prisma.goal.findFirst({
          where: { id: String(goalId), userId: req.user.id },
          select: { id: true },
        });
        if (!ownedGoal) {
          return res.status(400).json({ error: 'Invalid goal.' });
        }
        resolvedGoalId = ownedGoal.id;
      }

      let resolvedTagIds = [];
      if (tagIds !== undefined) {
        if (!Array.isArray(tagIds)) {
          return res.status(400).json({ error: 'tagIds must be an array.' });
        }
        const uniqueTagIds = [...new Set(tagIds.filter((id) => typeof id === 'string' && id.trim() !== '').map((id) => id.trim()))];
        if (uniqueTagIds.length > 0) {
          const ownedTags = await prisma.tag.findMany({
            where: { userId: req.user.id, id: { in: uniqueTagIds } },
            select: { id: true },
          });
          if (ownedTags.length !== uniqueTagIds.length) {
            return res.status(400).json({ error: 'Invalid tag reference.' });
          }
          resolvedTagIds = ownedTags.map((t) => t.id);
        }
      }

      const upiRrn = extractCanonicalUpiRrnRef(normExternalRef);
      if (upiRrn) {
        const existingByUtr = await prisma.expense.findFirst({
          where: buildUpiRrnCrossSourceWhere(req.user.id, upiRrn),
          select: { id: true },
        });
        if (existingByUtr) {
          return res.status(409).json({
            error: 'This transaction has already been recorded.',
            code: 'DUPLICATE_EXTERNAL_REF',
          });
        }
      }

      const persistedExternalRef = upiRrn ? upiRrn.canonicalRef : normExternalRef;

      const expense =
        await prisma.expense.create({
          data: {
            amount: parsedAmount.value,
            date: parsedDate.value || new Date(),
            note,
            merchant: normMerchant,
            receiptUrl,
            isRecurring:
              isRecurring || false,
            type: parsedType.value,
            userId: req.user.id,
            categoryId: effectiveCategoryId,
            accountId: resolvedAccountId,
            goalId: resolvedGoalId,
            source: normSource,
            externalRef: persistedExternalRef,
            paymentChannel: effectiveChannel,
            ...(resolvedTagIds.length > 0 && {
              tags: {
                create: resolvedTagIds.map((id) => ({ tagId: id })),
              },
            }),
          },
          include: {
            category: true,
            account: true,
            splits: {
              include: { category: true },
              orderBy: { createdAt: 'asc' },
            },
            tags: {
              include: { tag: true },
            },
            goal: {
              select: { id: true, name: true, icon: true, color: true },
            },
          },
        });

      if (suggestion?.ruleId && categorization) {
        await categorization.recordRuleMatch(suggestion.ruleId);
      }

      if (normMerchant) {
        await upsertManagedMerchant(
          req.user.id,
          normMerchant
        );
        if (categorization) {
          await categorization.learnFromCorrection(req.user.id, {
            merchant: normMerchant,
            categoryId: effectiveCategoryId,
            paymentChannel: effectiveChannel,
            onlyIfUnset: true,
          });
        }
      }

      res.status(201).json(expense);
    } catch (error) {
      // A repeated share of the same receipt is not an error the client should
      // retry: report it as an existing record.
      if (error && error.code === 'P2002') {
        return res.status(409).json({
          error: 'This transaction has already been recorded.',
          code: 'DUPLICATE_EXTERNAL_REF',
        });
      }

      console.error(error);

      res.status(500).json({
        error: 'Failed to create expense.',
      });
    }
  }
);

app.put(
  '/api/expenses/:id',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        amount,
        date,
        note,
        merchant,
        categoryId,
        receiptUrl,
        type,
        accountId,
        paymentChannel,
        goalId,
        tagIds,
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

      if (accountId) {
        const account =
          await getOwnedAccount(
            req.user.id,
            accountId
          );

        if (!account) {
          return res.status(400).json({
            error: 'Invalid account.',
          });
        }
      }

      const updateMode = await resolvePaymentMode(req.user.id, paymentChannel);
      if (!updateMode.ok) {
        return res.status(400).json({ error: updateMode.error });
      }

      const rawMerchant =
        merchant !== undefined
          ? normaliseMerchant(merchant)
          : undefined;

      const normMerchant = rawMerchant
        ? await resolveMerchantAlias(
            req.user.id,
            rawMerchant
          )
        : rawMerchant;

      const parsedAmount =
        amount !== undefined ? parsePositiveAmount(amount) : { ok: true, value: undefined };
      if (!parsedAmount.ok) {
        return res.status(400).json({ error: parsedAmount.error });
      }

      const parsedDate = parseOptionalDate(date, 'date');
      if (!parsedDate.ok) {
        return res.status(400).json({ error: parsedDate.error });
      }

      const parsedType = validateEntryType(type, { allowUndefined: true });
      if (!parsedType.ok) {
        return res.status(400).json({ error: parsedType.error });
      }

      const existing = await prisma.expense.findFirst({
        where: {
          id: req.params.id,
          userId: req.user.id,
        },
      });

      if (!existing) {
        return res.status(404).json({ error: 'Expense not found.' });
      }

      const nextType = parsedType.value || existing.type;
      let updateGoalId;
      if (goalId !== undefined) {
        if (goalId === null || goalId === '') {
          updateGoalId = null;
        } else {
          if (nextType !== 'SAVINGS') {
            return res.status(400).json({ error: 'Goals can only be linked to SAVINGS entries.' });
          }
          const ownedGoal = await prisma.goal.findFirst({
            where: { id: String(goalId), userId: req.user.id },
            select: { id: true },
          });
          if (!ownedGoal) {
            return res.status(400).json({ error: 'Invalid goal.' });
          }
          updateGoalId = ownedGoal.id;
        }
      }

      let updateTagIds;
      if (tagIds !== undefined) {
        if (!Array.isArray(tagIds)) {
          return res.status(400).json({ error: 'tagIds must be an array.' });
        }
        const uniqueTagIds = [...new Set(tagIds.filter((id) => typeof id === 'string' && id.trim() !== '').map((id) => id.trim()))];
        if (uniqueTagIds.length > 0) {
          const ownedTags = await prisma.tag.findMany({
            where: { userId: req.user.id, id: { in: uniqueTagIds } },
            select: { id: true },
          });
          if (ownedTags.length !== uniqueTagIds.length) {
            return res.status(400).json({ error: 'Invalid tag reference.' });
          }
          updateTagIds = ownedTags.map((t) => t.id);
        } else {
          updateTagIds = [];
        }
      }

      const expense =
        await prisma.expense.update({
          where: {
            id: existing.id,
            userId: req.user.id,
          },
          data: {
            ...(parsedAmount.value !== undefined && {
              amount: parsedAmount.value,
            }),
            ...(parsedDate.value !== undefined && {
              date: parsedDate.value,
            }),
            ...(note !== undefined && { note }),
            ...(merchant !== undefined && {
              merchant: normMerchant,
            }),
            ...(categoryId !== undefined && { categoryId }),
            ...(receiptUrl !== undefined && { receiptUrl }),
            ...(parsedType.value !== undefined && {
              type: parsedType.value,
            }),
            ...(accountId !== undefined && {
              accountId:
                accountId || null,
            }),
            ...(paymentChannel !== undefined && {
              paymentChannel: updateMode.value,
            }),
            ...(updateGoalId !== undefined && {
              goalId: updateGoalId,
            }),
            ...(updateTagIds !== undefined && {
              tags: {
                deleteMany: {},
                ...(updateTagIds.length > 0 && {
                  create: updateTagIds.map((id) => ({ tagId: id })),
                }),
              },
            }),
          },
          include: {
            category: true,
            account: true,
            splits: {
              include: { category: true },
              orderBy: { createdAt: 'asc' },
            },
            tags: {
              include: { tag: true },
            },
            goal: {
              select: { id: true, name: true, icon: true, color: true },
            },
          },
        });

      if (normMerchant) {
        await upsertManagedMerchant(
          req.user.id,
          normMerchant
        );
      }

      if (
        categorization &&
        expense.merchant &&
        (categoryId !== undefined || merchant !== undefined || paymentChannel !== undefined)
      ) {
        await categorization.learnFromCorrection(req.user.id, {
          merchant: expense.merchant,
          previousMerchant: existing.merchant,
          categoryId: categoryId !== undefined ? expense.categoryId : undefined,
          paymentChannel: paymentChannel !== undefined ? expense.paymentChannel : undefined,
          onlyIfUnset: false,
        });
      }

      res.json(expense);
    } catch (error) {
      console.error(
        'Update expense error:',
        error
      );

      res.status(500).json({
        error: 'Failed to update expense.',
      });
    }
  }
);

app.delete(
  '/api/expenses/:id',
  authenticateToken,
  async (req, res) => {
    try {
      await prisma.expense.delete({
        where: {
          id: req.params.id,
          userId: req.user.id,
        },
      });

      res.json({
        message: 'Expense deleted.',
      });
    } catch (error) {
      res.status(500).json({
        error: 'Failed to delete expense.',
      });
    }
  }
);

app.post(
  '/api/expenses/quick-parse',
  authenticateToken,
  async (req, res) => {
    try {
      const { text } = req.body || {};
      if (typeof text !== 'string' || !text.trim()) {
        return res.status(400).json({ error: 'Enter quick transaction text to parse.' });
      }
      if (text.length > 240) {
        return res.status(400).json({ error: 'Quick entry text must be 240 characters or fewer.' });
      }

      const [accounts, categories, merchants] = await Promise.all([
        prisma.account.findMany({
          where: { userId: req.user.id, isActive: true },
          select: { id: true, name: true, type: true, institution: true, last4: true },
        }),
        prisma.category.findMany({
          where: { userId: req.user.id },
          select: { id: true, name: true, icon: true, type: true },
        }),
        prisma.merchant.findMany({
          where: { userId: req.user.id, isActive: true },
          select: { id: true, name: true, aliases: true },
        }),
      ]);

      const result = parseQuickEntryText(text, { accounts, categories, merchants });
      if (!result.ok) {
        return res.status(400).json({ error: result.error });
      }

      let matchedBy = result.matchedCategory ? 'KEYWORD' : null;
      if (categorization && (result.parsed.merchant || result.parsed.note)) {
        const suggestion = await categorization.suggestForTransaction(req.user.id, {
          merchant: result.parsed.merchant,
          rawMerchant: result.parsed.merchant,
          note: result.parsed.note,
          amount: result.parsed.amount,
        });
        if (suggestion?.categoryId) {
          const ownedCat = categories.find((c) => c.id === suggestion.categoryId);
          if (ownedCat) {
            result.parsed.categoryId = ownedCat.id;
            result.matchedCategory = ownedCat;
            matchedBy = suggestion.matchedBy || 'RULE';
          }
        }
        if (suggestion?.paymentChannel && !/upi|card|cash|neft|imps|wallet/i.test(text)) {
          result.parsed.paymentChannel = suggestion.paymentChannel;
        }
      }

      res.json({ ...result, matchedBy });
    } catch (error) {
      console.error('Quick parse error:', error);
      res.status(500).json({ error: 'Failed to parse quick entry.' });
    }
  }
);

app.post(
  '/api/expenses/:id/move-to-loan',
  authenticateToken,
  async (req, res) => {
    const { loanId, kind = 'EMI', scheduleId = null } = req.body || {};

    if (!loanId || typeof loanId !== 'string') {
      return res.status(400).json({ error: 'Please select a loan.' });
    }

    try {
      const outcome = await prisma.$transaction(async (tx) => {
        const expense = await tx.expense.findFirst({
          where: { id: req.params.id, userId: req.user.id },
        });
        if (!expense) {
          return { status: 404, error: 'Expense not found.' };
        }

        const loan = await tx.loan.findFirst({
          where: { id: loanId, userId: req.user.id },
        });
        if (!loan) {
          return { status: 404, error: 'Loan not found.' };
        }

        const recorded = await recordLoanPayment({
          db: tx,
          loan,
          amount: Number(expense.amount),
          date: expense.date,
          kind: String(kind || 'EMI').toUpperCase(),
          note: expense.note || expense.merchant || 'Moved from Expenses',
          source: expense.source || 'MANUAL',
          externalRef: expense.externalRef || `expense:${expense.id}`,
          scheduleId: scheduleId || null,
        });

        if (recorded.status !== 201) {
          throw Object.assign(new Error(recorded.error || 'Failed to record loan payment.'), {
            statusCode: recorded.status || 400,
          });
        }

        await tx.expense.delete({ where: { id: expense.id } });

        return {
          status: 200,
          deletedExpenseId: expense.id,
          payment: recorded.payment,
          loan: recorded.loan,
          linkedScheduleId: recorded.linkedScheduleId,
        };
      });

      if (outcome.status !== 200) {
        return res.status(outcome.status).json({ error: outcome.error });
      }

      res.json({
        message: 'Expense moved to Loans.',
        deletedExpenseId: outcome.deletedExpenseId,
        payment: outcome.payment,
        loan: outcome.loan,
        linkedScheduleId: outcome.linkedScheduleId,
      });
    } catch (error) {
      if (error?.statusCode) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      if (error?.code === 'P2002') {
        return res.status(409).json({ error: 'This loan payment was already recorded.' });
      }
      console.error('Move expense to loan error:', error);
      res.status(500).json({ error: 'Failed to move expense to loan.' });
    }
  }
);

app.get(
  '/api/export/csv',
  authenticateToken,
  async (req, res) => {
    try {
      const expenses =
        await prisma.expense.findMany({
          where: {
            userId: req.user.id,
          },
          include: {
            category: true,
          },
          orderBy: {
            date: 'desc',
          },
        });

      // P0-6: RFC 4180 quoting, a formula-injection guard, and
      // application-local calendar dates so auto-created rows are no longer
      // exported one day early. Commas are preserved rather than rewritten into
      // semicolons, and a category name containing a comma can no longer inject
      // an extra column.
      const csv =
        buildExpenseCsv(
          expenses,
          (expense) =>
            appLocalDateString(
              expense.date
            )
        );

      res.header(
        'Content-Type',
        'text/csv'
      );

      res.attachment(
        'expenses_export.csv'
      );

      res.send(csv);
    } catch (error) {
      res.status(500).json({
        error: 'Export failed.',
      });
    }
  }
);

app.get(
  '/api/export/json',
  authenticateToken,
  async (req, res) => {
    try {
      const userId = req.user.id;
      const [
        user,
        categories,
        accounts,
        merchants,
        expenses,
        incomes,
        budgets,
        recurringRules,
        pendingImports,
        cardStatements,
        accountTransfers,
        loans,
        categorizationRules,
        tags,
        watchlists,
        goals,
        assets,
      ] = await Promise.all([
        prisma.user.findUnique({
          where: { id: userId },
          select: { id: true, email: true, name: true, createdAt: true },
        }),
        prisma.category.findMany({ where: { userId }, orderBy: { name: 'asc' } }),
        prisma.account.findMany({ where: { userId }, orderBy: { name: 'asc' } }),
        prisma.merchant.findMany({ where: { userId }, orderBy: { name: 'asc' } }),
        prisma.expense.findMany({
          where: { userId },
          include: {
            splits: true,
            tags: { include: { tag: { select: { id: true, name: true, color: true } } } },
          },
          orderBy: { date: 'desc' },
        }),
        prisma.income.findMany({ where: { userId }, orderBy: { date: 'desc' } }),
        prisma.budget.findMany({ where: { userId } }),
        prisma.recurringRule.findMany({ where: { userId } }),
        prisma.pendingImport.findMany({ where: { userId }, orderBy: { date: 'desc' } }),
        prisma.cardStatement.findMany({ where: { userId }, orderBy: { statementDate: 'desc' } }),
        prisma.accountTransfer.findMany({ where: { userId }, orderBy: { date: 'desc' } }),
        prisma.loan.findMany({
          where: { userId },
          include: {
            payments: { orderBy: { date: 'asc' } },
            disbursements: { orderBy: { date: 'asc' } },
            interestPostings: { orderBy: { date: 'asc' } },
            rateChanges: { orderBy: { effectiveDate: 'asc' } },
            emiSchedules: { orderBy: { sequence: 'asc' } },
          },
          orderBy: { createdAt: 'asc' },
        }),
        prisma.categorizationRule.findMany({
          where: { userId },
          orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
        }),
        prisma.tag.findMany({ where: { userId }, orderBy: { name: 'asc' } }),
        prisma.watchlist.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } }),
        prisma.goal.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } }),
        prisma.asset.findMany({
          where: { userId },
          include: { valuations: { orderBy: { asOfDate: 'asc' } } },
          orderBy: { createdAt: 'asc' },
        }),
      ]);

      const snapshot = {
        exportedAt: new Date().toISOString(),
        version: 2,
        user,
        categories,
        accounts,
        merchants,
        expenses,
        incomes,
        budgets,
        recurringRules,
        pendingImports,
        cardStatements,
        accountTransfers,
        loans,
        categorizationRules,
        tags,
        watchlists,
        goals,
        assets,
      };

      const filename = `expense-tracker-backup-${appLocalDateString(new Date())}.json`;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.attachment(filename);
      res.send(JSON.stringify(snapshot, null, 2));
    } catch (error) {
      console.error('JSON backup export error:', error);
      res.status(500).json({ error: 'Backup export failed.' });
    }
  }
);

};

module.exports = { registerExpenseRoutes };
