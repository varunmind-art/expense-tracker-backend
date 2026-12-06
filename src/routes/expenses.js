'use strict';

const { appLocalDateString, rangeFromQueryParams } = require('../lib/dateRange');
const { buildExpenseCsv } = require('../lib/csv');
const { authorizeCategory } = require('../lib/authorization');
const {
  parsePositiveAmount,
  parseOptionalDate,
  validateEntryType,
} = require('../lib/security');

const registerExpenseRoutes = (app, { prisma, authenticateToken, helpers }) => {
  const {
    normaliseMerchant,
    resolveMerchantAlias,
    upsertManagedMerchant,
    getOwnedAccount,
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
        source,
        externalRef,
        paymentChannel,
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

      const mode = await resolvePaymentMode(req.user.id, paymentChannel);
      if (!mode.ok) {
        return res.status(400).json({ error: mode.error });
      }
      const normChannel = mode.value;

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

      const rawMerchant =
        normaliseMerchant(merchant);

      const normMerchant = rawMerchant
        ? await resolveMerchantAlias(
            req.user.id,
            rawMerchant
          )
        : null;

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

      const parsedType = validateEntryType(type);
      if (!parsedType.ok) {
        return res.status(400).json({
          error: parsedType.error,
        });
      }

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
            categoryId,
            accountId:
              accountId || null,
            source: normSource,
            externalRef: normExternalRef,
            paymentChannel: normChannel,
          },
          include: {
            category: true,
            account: true,
          },
        });

      if (normMerchant) {
        await upsertManagedMerchant(
          req.user.id,
          normMerchant
        );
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

      const expense =
        await prisma.expense.update({
          where: {
            id: req.params.id,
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
          },
          include: {
            category: true,
            account: true,
          },
        });

      if (normMerchant) {
        await upsertManagedMerchant(
          req.user.id,
          normMerchant
        );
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
      ] = await Promise.all([
        prisma.user.findUnique({
          where: { id: userId },
          select: { id: true, email: true, name: true, createdAt: true },
        }),
        prisma.category.findMany({ where: { userId }, orderBy: { name: 'asc' } }),
        prisma.account.findMany({ where: { userId }, orderBy: { name: 'asc' } }),
        prisma.merchant.findMany({ where: { userId }, orderBy: { name: 'asc' } }),
        prisma.expense.findMany({ where: { userId }, orderBy: { date: 'desc' } }),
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
      ]);

      const snapshot = {
        exportedAt: new Date().toISOString(),
        version: 1,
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
