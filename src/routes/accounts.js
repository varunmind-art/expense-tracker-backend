'use strict';

const { toCivil, fromCivil } = require('../lib/schedule');
const { parsePositiveAmount, parseOptionalDate } = require('../lib/security');

const registerAccountRoutes = (app, { prisma, authenticateToken, helpers }) => {
  const { VALID_ACCOUNT_TYPES, getOwnedAccount } = helpers;

// ==========================================
// 5. ACCOUNTS
// ==========================================

app.get(
  '/api/accounts',
  authenticateToken,
  async (req, res) => {
    try {
      const accounts =
        await prisma.account.findMany({
          where: {
            userId: req.user.id,
          },
          orderBy: [
            {
              isActive: 'desc',
            },
            {
              name: 'asc',
            },
          ],
        });

      res.json(accounts);
    } catch (error) {
      console.error(
        'Fetch accounts error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to fetch accounts.',
      });
    }
  }
);

app.post(
  '/api/accounts',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        name,
        type,
        institution,
        last4,
        currency,
      } = req.body;

      if (
        !name ||
        !name.trim()
      ) {
        return res.status(400).json({
          error:
            'Account name is required.',
        });
      }

      if (
        !VALID_ACCOUNT_TYPES.includes(
          type
        )
      ) {
        return res.status(400).json({
          error:
            'Invalid account type.',
        });
      }

      const cleanLast4 =
        last4?.trim() || null;

      if (
        cleanLast4 &&
        !/^\d{4}$/.test(cleanLast4)
      ) {
        return res.status(400).json({
          error:
            'Last 4 digits must contain exactly 4 numbers.',
        });
      }

      const account =
        await prisma.account.create({
          data: {
            name: name.trim(),
            type,

            institution:
              institution?.trim() ||
              null,

            last4: cleanLast4,

            currency:
              currency
                ?.trim()
                .toUpperCase() ||
              'INR',

            userId: req.user.id,
          },
        });

      res.status(201).json(
        account
      );
    } catch (error) {
      if (
        error.code === 'P2002'
      ) {
        return res.status(409).json({
          error:
            'An account with this name already exists.',
        });
      }

      console.error(
        'Create account error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to create account.',
      });
    }
  }
);

app.put(
  '/api/accounts/:id',
  authenticateToken,
  async (req, res) => {
    try {
      const existing =
        await prisma.account.findFirst({
          where: {
            id: req.params.id,
            userId: req.user.id,
          },
        });

      if (!existing) {
        return res.status(404).json({
          error:
            'Account not found.',
        });
      }

      const {
        name,
        type,
        institution,
        last4,
        currency,
      } = req.body;

      if (
        name !== undefined &&
        !name.trim()
      ) {
        return res.status(400).json({
          error:
            'Account name cannot be blank.',
        });
      }

      if (
        type !== undefined &&
        !VALID_ACCOUNT_TYPES.includes(
          type
        )
      ) {
        return res.status(400).json({
          error:
            'Invalid account type.',
        });
      }

      const cleanLast4 =
        last4 !== undefined
          ? last4?.trim() || null
          : undefined;

      if (
        cleanLast4 &&
        !/^\d{4}$/.test(cleanLast4)
      ) {
        return res.status(400).json({
          error:
            'Last 4 digits must contain exactly 4 numbers.',
        });
      }

      const updated =
        await prisma.account.update({
          where: {
            id: existing.id,
          },
          data: {
            ...(name !== undefined && {
              name: name.trim(),
            }),

            ...(type !== undefined && {
              type,
            }),

            ...(institution !==
              undefined && {
              institution:
                institution?.trim() ||
                null,
            }),

            ...(last4 !== undefined && {
              last4: cleanLast4,
            }),

            ...(currency !==
              undefined && {
              currency:
                currency
                  ?.trim()
                  .toUpperCase() ||
                'INR',
            }),
          },
        });

      res.json(updated);
    } catch (error) {
      if (
        error.code === 'P2002'
      ) {
        return res.status(409).json({
          error:
            'An account with this name already exists.',
        });
      }

      console.error(
        'Update account error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to update account.',
      });
    }
  }
);

app.patch(
  '/api/accounts/:id/toggle',
  authenticateToken,
  async (req, res) => {
    try {
      const existing =
        await prisma.account.findFirst({
          where: {
            id: req.params.id,
            userId: req.user.id,
          },
        });

      if (!existing) {
        return res.status(404).json({
          error:
            'Account not found.',
        });
      }

      const updated =
        await prisma.account.update({
          where: {
            id: existing.id,
          },
          data: {
            isActive:
              !existing.isActive,
          },
        });

      res.json(updated);
    } catch (error) {
      console.error(
        'Toggle account error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to update account.',
      });
    }
  }
);

app.delete(
  '/api/accounts/:id',
  authenticateToken,
  async (req, res) => {
    try {
      const existing =
        await prisma.account.findFirst({
          where: {
            id: req.params.id,
            userId: req.user.id,
          },
        });

      if (!existing) {
        return res.status(404).json({
          error:
            'Account not found.',
        });
      }

      await prisma.account.delete({
        where: {
          id: existing.id,
        },
      });

      res.json({
        message:
          'Account deleted.',
      });
    } catch (error) {
      console.error(
        'Delete account error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to delete account.',
      });
    }
  }
);


// ==========================================
// 20. PAYMENT SOURCES, CARD STATEMENTS, TRANSFERS
// ==========================================

/** Money maths in paise so sums never drift. */
const psrcPaise = (value) => Math.round(Number(value || 0) * 100);
const psrcFrom = (paise) => Number((paise / 100).toFixed(2));

/** The billing cycle containing `reference`, given a cycle day (1-28) in IST. */
const psrcCycleBounds = (cycleDay, reference) => {
  const day = Number.isInteger(cycleDay) && cycleDay >= 1 && cycleDay <= 28 ? cycleDay : 1;
  const civil = toCivil(new Date(reference));

  let startYear = civil.year;
  let startMonth = civil.monthIndex;
  if (civil.day < day) {
    startMonth -= 1;
    if (startMonth < 0) {
      startMonth = 11;
      startYear -= 1;
    }
  }

  const start = fromCivil(startYear, startMonth, day);
  const end = fromCivil(startYear, startMonth + 1, day);
  const previousStart = fromCivil(startYear, startMonth - 1, day);
  return { start, end, previousStart };
};

const psrcMonthKey = (date) => {
  const civil = toCivil(new Date(date));
  return `${civil.year}-${String(civil.monthIndex + 1).padStart(2, '0')}`;
};

app.patch(
  '/api/accounts/:id/card-settings',
  authenticateToken,
  async (req, res) => {
    try {
      const account = await getOwnedAccount(req.user.id, req.params.id);
      if (!account) return res.status(404).json({ error: 'Account not found.' });

      const parseDay = (value) =>
        value === null || value === undefined || value === ''
          ? null
          : Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 28
            ? Number(value)
            : undefined;

      const cycleDay = parseDay(req.body.billingCycleDay);
      const dueDay = parseDay(req.body.paymentDueDay);
      if (cycleDay === undefined || dueDay === undefined) {
        return res.status(400).json({ error: 'Billing cycle and due day must be 1-28.' });
      }

      const updated = await prisma.account.update({
        where: { id: account.id },
        data: { billingCycleDay: cycleDay, paymentDueDay: dueDay },
      });
      res.json(updated);
    } catch (error) {
      console.error('Card settings error:', error);
      res.status(500).json({ error: 'Failed to update card settings.' });
    }
  }
);

/**
 * Account-level spending, and for a card the statement position.
 *
 * Everything here is "tracked": the app has no bank feed, so a calculated figure
 * is never presented as a bank-confirmed outstanding balance.
 */
app.get(
  '/api/accounts/:id/overview',
  authenticateToken,
  async (req, res) => {
    try {
      const account = await getOwnedAccount(req.user.id, req.params.id);
      if (!account) return res.status(404).json({ error: 'Account not found.' });

      const isCard = account.type === 'CREDIT_CARD';
      const now = new Date();

      const [expenses, transfers, statements] = await Promise.all([
        prisma.expense.findMany({
          where: { userId: req.user.id, accountId: account.id, type: 'EXPENSE' },
          include: { category: true },
          orderBy: { date: 'desc' },
        }),
        prisma.accountTransfer.findMany({
          where: { userId: req.user.id, OR: [{ fromAccountId: account.id }, { toAccountId: account.id }] },
          orderBy: { date: 'desc' },
        }),
        isCard
          ? prisma.cardStatement.findMany({
              where: { userId: req.user.id, accountId: account.id },
              orderBy: { periodEnd: 'desc' },
            })
          : Promise.resolve([]),
      ]);

      const totalPaise = expenses.reduce((sum, e) => sum + psrcPaise(e.amount), 0);

      const byCategoryMap = new Map();
      const byMonthMap = new Map();
      for (const expense of expenses) {
        const key = expense.categoryId;
        const bucket = byCategoryMap.get(key) || {
          categoryId: key,
          name: expense.category?.name || 'Uncategorised',
          paise: 0,
        };
        bucket.paise += psrcPaise(expense.amount);
        byCategoryMap.set(key, bucket);

        const month = psrcMonthKey(expense.date);
        byMonthMap.set(month, (byMonthMap.get(month) || 0) + psrcPaise(expense.amount));
      }

      const cycle = psrcCycleBounds(account.billingCycleDay, now);
      const inCycle = (start, end) =>
        expenses
          .filter((e) => new Date(e.date) >= start && new Date(e.date) < end)
          .reduce((sum, e) => sum + psrcPaise(e.amount), 0);

      const latest = statements[0] || null;
      let statement = null;

      if (latest) {
        const paidPaise = transfers
          .filter((t) => t.statementId === latest.id)
          .reduce((sum, t) => sum + psrcPaise(t.amount), 0);
        const duePaise = Math.max(0, psrcPaise(latest.amount) - paidPaise);
        statement = {
          id: latest.id,
          periodStart: latest.periodStart,
          periodEnd: latest.periodEnd,
          statementDate: latest.statementDate,
          dueDate: latest.dueDate,
          amount: psrcFrom(psrcPaise(latest.amount)),
          paid: psrcFrom(paidPaise),
          remaining: psrcFrom(duePaise),
          reference: latest.reference,
          note: latest.note,
        };
      }

      // Billed = spending up to the last statement period end; unbilled = after it.
      const billedPaise = latest
        ? expenses
            .filter((e) => new Date(e.date) <= new Date(latest.periodEnd))
            .reduce((sum, e) => sum + psrcPaise(e.amount), 0)
        : 0;

      const cardPayments = transfers
        .filter((t) => t.toAccountId === account.id)
        .map((t) => ({
          id: t.id,
          date: t.date,
          amount: psrcFrom(psrcPaise(t.amount)),
          fromAccountId: t.fromAccountId,
          statementId: t.statementId,
          reference: t.reference,
          status: t.status,
        }));

      const bankSettlements = transfers
        .filter((t) => t.fromAccountId === account.id && t.toAccountId !== account.id)
        .map((t) => ({
          id: t.id,
          date: t.date,
          amount: psrcFrom(psrcPaise(t.amount)),
          toAccountId: t.toAccountId,
          statementId: t.statementId,
          reference: t.reference,
          status: t.status,
        }));

      res.json({
        account,
        type: account.type,
        currency: account.currency || 'INR',
        // Never labelled as a bank-confirmed balance.
        trackedSpending: psrcFrom(totalPaise),
        expenseCount: expenses.length,
        byCategory: [...byCategoryMap.values()]
          .map((c) => ({ categoryId: c.categoryId, name: c.name, amount: psrcFrom(c.paise) }))
          .sort((a, b) => b.amount - a.amount),
        byMonth: [...byMonthMap.entries()]
          .map(([month, paise]) => ({ month, amount: psrcFrom(paise) }))
          .sort((a, b) => a.month.localeCompare(b.month)),
        currentCycle: {
          start: cycle.start,
          end: cycle.end,
          amount: psrcFrom(inCycle(cycle.start, cycle.end)),
        },
        previousCycle: {
          start: cycle.previousStart,
          end: cycle.start,
          amount: psrcFrom(inCycle(cycle.previousStart, cycle.start)),
        },
        billed: psrcFrom(billedPaise),
        unbilled: psrcFrom(totalPaise - billedPaise),
        statement,
        statements: statements.map((s) => ({
          id: s.id,
          periodStart: s.periodStart,
          periodEnd: s.periodEnd,
          statementDate: s.statementDate,
          dueDate: s.dueDate,
          amount: psrcFrom(psrcPaise(s.amount)),
          reference: s.reference,
          note: s.note,
        })),
        cardPayments,
        bankSettlements,
        transactions: expenses.slice(0, 100).map((e) => ({
          id: e.id,
          date: e.date,
          amount: psrcFrom(psrcPaise(e.amount)),
          merchant: e.merchant,
          note: e.note,
          category: e.category?.name || null,
          paymentChannel: e.paymentChannel,
        })),
      });
    } catch (error) {
      console.error('Account overview error:', error);
      res.status(500).json({ error: 'Failed to build the account overview.' });
    }
  }
);

app.get('/api/card-statements', authenticateToken, async (req, res) => {
  try {
    const where = { userId: req.user.id };
    if (req.query.accountId) where.accountId = req.query.accountId;
    const statements = await prisma.cardStatement.findMany({
      where,
      orderBy: { periodEnd: 'desc' },
    });
    res.json(statements);
  } catch (error) {
    console.error('List statements error:', error);
    res.status(500).json({ error: 'Failed to list statements.' });
  }
});

app.post('/api/card-statements', authenticateToken, async (req, res) => {
  try {
    const { accountId, periodStart, periodEnd, statementDate, dueDate, amount, reference, note } = req.body;

    const account = await getOwnedAccount(req.user.id, accountId);
    if (!account) return res.status(404).json({ error: 'Account not found.' });
    if (account.type !== 'CREDIT_CARD') {
      return res.status(400).json({ error: 'Statements are only supported for credit cards.' });
    }

    const dates = [periodStart, periodEnd, statementDate, dueDate].map((d) => new Date(d));
    if (dates.some((d) => Number.isNaN(d.getTime()))) {
      return res.status(400).json({ error: 'Invalid statement dates.' });
    }
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) {
      return res.status(400).json({ error: 'Statement amount must be positive.' });
    }

    const statement = await prisma.cardStatement.create({
      data: {
        userId: req.user.id,
        accountId: account.id,
        periodStart: dates[0],
        periodEnd: dates[1],
        statementDate: dates[2],
        dueDate: dates[3],
        amount: value,
        reference: reference?.trim() || null,
        note: note?.trim() || null,
      },
    });
    res.status(201).json(statement);
  } catch (error) {
    console.error('Create statement error:', error);
    res.status(500).json({ error: 'Failed to record the statement.' });
  }
});

app.put('/api/card-statements/:id', authenticateToken, async (req, res) => {
  try {
    const existing = await prisma.cardStatement.findFirst({
      where: { id: req.params.id, userId: req.user.id },
    });
    if (!existing) return res.status(404).json({ error: 'Statement not found.' });

    const { periodStart, periodEnd, statementDate, dueDate, amount, reference, note } = req.body;
    const data = {};

    for (const [key, raw] of Object.entries({ periodStart, periodEnd, statementDate, dueDate })) {
      if (raw !== undefined) {
        const parsed = parseOptionalDate(raw, key);
        if (!parsed.ok || !parsed.value) {
          return res.status(400).json({ error: `Invalid ${key}.` });
        }
        data[key] = parsed.value;
      }
    }

    if (amount !== undefined) {
      const parsedAmount = parsePositiveAmount(amount);
      if (!parsedAmount.ok) return res.status(400).json({ error: parsedAmount.error });
      data.amount = parsedAmount.value;
    }

    if (reference !== undefined) data.reference = reference?.trim() || null;
    if (note !== undefined) data.note = note?.trim() || null;

    const updated = await prisma.cardStatement.update({
      where: { id: existing.id },
      data,
    });
    res.json(updated);
  } catch (error) {
    console.error('Update statement error:', error);
    res.status(500).json({ error: 'Failed to update the statement.' });
  }
});

app.delete('/api/card-statements/:id', authenticateToken, async (req, res) => {
  try {
    const existing = await prisma.cardStatement.findFirst({
      where: { id: req.params.id, userId: req.user.id },
    });
    if (!existing) return res.status(404).json({ error: 'Statement not found.' });

    await prisma.cardStatement.delete({ where: { id: existing.id } });
    res.json({ message: 'Statement deleted.' });
  } catch (error) {
    console.error('Delete statement error:', error);
    res.status(500).json({ error: 'Failed to delete the statement.' });
  }
});

app.get('/api/account-transfers', authenticateToken, async (req, res) => {
  try {
    const transfers = await prisma.accountTransfer.findMany({
      where: { userId: req.user.id },
      orderBy: { date: 'desc' },
    });
    res.json(transfers);
  } catch (error) {
    console.error('List transfers error:', error);
    res.status(500).json({ error: 'Failed to list transfers.' });
  }
});

/**
 * Records a settlement between the user's own accounts (e.g. paying the card bill
 * from the bank). This is never an Expense and never touches spending totals.
 */
app.post('/api/account-transfers', authenticateToken, async (req, res) => {
  try {
    const { fromAccountId, toAccountId, date, amount, statementId, reference, note, status } = req.body;

    const [from, to] = await Promise.all([
      getOwnedAccount(req.user.id, fromAccountId),
      getOwnedAccount(req.user.id, toAccountId),
    ]);
    if (!from || !to) return res.status(404).json({ error: 'Account not found.' });
    if (from.id === to.id) {
      return res.status(400).json({ error: 'Transfer accounts must differ.' });
    }

    const when = new Date(date);
    if (Number.isNaN(when.getTime())) return res.status(400).json({ error: 'Invalid date.' });

    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) {
      return res.status(400).json({ error: 'Amount must be positive.' });
    }

    if (statementId) {
      const statement = await prisma.cardStatement.findFirst({
        where: { id: statementId, userId: req.user.id },
      });
      if (!statement) return res.status(404).json({ error: 'Statement not found.' });
    }

    const transfer = await prisma.accountTransfer.create({
      data: {
        userId: req.user.id,
        fromAccountId: from.id,
        toAccountId: to.id,
        date: when,
        amount: value,
        statementId: statementId || null,
        reference: reference?.trim() || null,
        note: note?.trim() || null,
        status: status === 'PENDING' ? 'PENDING' : 'CONFIRMED',
      },
    });
    res.status(201).json(transfer);
  } catch (error) {
    if (error.code === 'P2002') {
      return res.status(409).json({ error: 'This payment was already recorded.', code: 'DUPLICATE_TRANSFER' });
    }
    console.error('Create transfer error:', error);
    res.status(500).json({ error: 'Failed to record the payment.' });
  }
});

app.delete('/api/account-transfers/:id', authenticateToken, async (req, res) => {
  try {
    const existing = await prisma.accountTransfer.findFirst({
      where: { id: req.params.id, userId: req.user.id },
    });
    if (!existing) return res.status(404).json({ error: 'Payment record not found.' });

    await prisma.accountTransfer.delete({ where: { id: existing.id } });
    res.json({ message: 'Payment record deleted.' });
  } catch (error) {
    console.error('Delete transfer error:', error);
    res.status(500).json({ error: 'Failed to delete the payment record.' });
  }
});

/** Compact payment-account summary used by Web & Android (batched, no N+1). */
app.get('/api/payment-accounts', authenticateToken, async (req, res) => {
  try {
    const accounts = await prisma.account.findMany({
      where: { userId: req.user.id, isActive: true },
      orderBy: [{ type: 'asc' }, { name: 'asc' }],
    });

    if (accounts.length === 0) {
      return res.json({ accounts: [] });
    }

    const accountIds = accounts.map((a) => a.id);
    const cardAccountIds = accounts
      .filter((a) => a.type === 'CREDIT_CARD')
      .map((a) => a.id);

    const [expenseSums, allCardStatements] = await Promise.all([
      prisma.expense.groupBy({
        by: ['accountId'],
        where: {
          userId: req.user.id,
          accountId: { in: accountIds },
          type: 'EXPENSE',
        },
        _sum: { amount: true },
      }),
      cardAccountIds.length > 0
        ? prisma.cardStatement.findMany({
            where: {
              userId: req.user.id,
              accountId: { in: cardAccountIds },
            },
            orderBy: { periodEnd: 'desc' },
          })
        : Promise.resolve([]),
    ]);

    const trackedByAccount = new Map();
    for (const row of expenseSums) {
      if (row.accountId) {
        trackedByAccount.set(row.accountId, Math.round(Number(row._sum.amount || 0) * 100));
      }
    }

    const latestStatementByAccount = new Map();
    for (const stmt of allCardStatements) {
      if (!latestStatementByAccount.has(stmt.accountId)) {
        latestStatementByAccount.set(stmt.accountId, stmt);
      }
    }

    const latestStatementIds = [...latestStatementByAccount.values()].map((s) => s.id);
    const paymentSums = latestStatementIds.length > 0
      ? await prisma.accountTransfer.groupBy({
          by: ['statementId'],
          where: {
            userId: req.user.id,
            statementId: { in: latestStatementIds },
          },
          _sum: { amount: true },
        })
      : [];

    const paidByStatement = new Map();
    for (const row of paymentSums) {
      if (row.statementId) {
        paidByStatement.set(row.statementId, Math.round(Number(row._sum.amount || 0) * 100));
      }
    }

    const summaries = accounts.map((account) => {
      const trackedPaise = trackedByAccount.get(account.id) || 0;
      let due = null;
      if (account.type === 'CREDIT_CARD') {
        const statement = latestStatementByAccount.get(account.id);
        if (statement) {
          const paidPaise = paidByStatement.get(statement.id) || 0;
          const stmtPaise = Math.round(Number(statement.amount || 0) * 100);
          due = Math.max(0, stmtPaise - paidPaise) / 100;
        }
      }

      return {
        id: account.id,
        name: account.name,
        type: account.type,
        institution: account.institution,
        last4: account.last4,
        currency: account.currency,
        trackedSpending: trackedPaise / 100,
        statementDue: due,
      };
    });

    res.json({ accounts: summaries });
  } catch (error) {
    console.error('Payment accounts error:', error);
    res.status(500).json({ error: 'Failed to load payment accounts.' });
  }
});


};

module.exports = { registerAccountRoutes };
