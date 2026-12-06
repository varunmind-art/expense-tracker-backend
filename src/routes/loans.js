'use strict';

const {
  LEDGER_KIND,
  reconcileLoanAccount,
  previewImport,
  buildEmiSchedule,
  stopSchedule,
  nextScheduledDeduction,
  canConfirmScheduleRow,
  effectiveRateFrom,
  summarizeLoanLedger,
} = require('../lib/loanLedger');
const {
  MAX_PERIODS,
  roundHalfUp,
  buildAmortizationSchedule,
  computePaymentAllocation,
  outstandingBalance,
  remainingTenure,
  prepaymentSavings,
  rateChangeImpact,
  summarizeLoan,
  deriveEmiIfMissing,
  validateLoanInput,
  addMonthsClamped,
  monthsBetween,
  startOfDay,
  repaymentTimeline,
  toPaise,
  fromPaise,
  num,
} = require('../lib/loans');

const registerLoanRoutes = (app, { prisma, authenticateToken, helpers }) => {
  const { getOwnedAccount } = helpers;

// ==========================================
// 13b. LOANS
// ==========================================
//
// Loan Tracker (P0-9). The mathematics lives in src/lib/loans.js; this section
// is only HTTP plumbing, ownership and persistence.
//
// Ownership rule (the P0-8 lesson): `LoanPayment` carries no `userId`, so every
// payment route resolves the PARENT loan with `{ id, userId: req.user.id }`
// first and only then looks up the payment by `{ id, loanId }`. A payment id on
// its own is never trusted, and a loan id on its own is never trusted either.
//
// Two invariants this section maintains:
//   1. Forecasts are never persisted. Schedules, payoff dates and prepayment
//      savings are computed on demand from src/lib/loans.js.
//   2. `Loan.currentPrincipal` is always RECOMPUTED from the payment history
//      rather than incremented, so it cannot drift away from the ledger.
//
// Decision A (final): recording a loan payment never creates an `Expense` row.
// `LoanPayment` is the single source of truth for actual loan payments.

const LOAN_PAYMENT_KINDS = ['EMI', 'PREPAYMENT', 'PART_PAYMENT', 'ADJUSTMENT'];

const loanNotFound = (res) => res.status(404).json({ error: 'Loan not found.' });

/** Date of the final row of a schedule, or null when there is nothing left to pay. */
const lastScheduleDateOf = (schedule) => {
  const rows = (schedule && schedule.rows) || [];
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index].date) return rows[index].date;
  }
  return null;
};

const paymentNotFound = (res) => res.status(404).json({ error: 'Payment not found.' });

/** Resolve a loan the caller owns. Never trusts a bare id. */
const findOwnedLoan = (userId, loanId) =>
  prisma.loan.findFirst({
    where: { id: loanId, userId },
  });

const decimalToNumber = (value) =>
  value === null || value === undefined ? null : Number(value);

/** Contractual tenure in months when the loan states both dates. */
const contractualMonths = (loan) => {
  const timeline = repaymentTimeline({
    startDate: loan.startDate,
    endDate: loan.endDate,
    emiDay: loan.emiDay,
    installments: loan.installments,
    emiAmount: loan.emiAmount ?? 0,
    interestRate: loan.interestRate ?? 0,
    originalPrincipal: loan.originalPrincipal,
  });
  return timeline.installments;
};

/** Never expose raw Decimal objects (they serialise as strings). */
const serializeLoan = (loan) => ({
  id: loan.id,
  name: loan.name,
  lender: loan.lender,
  loanType: loan.loanType,
  originalPrincipal: decimalToNumber(loan.originalPrincipal),
  currentPrincipal: decimalToNumber(loan.currentPrincipal),
  sanctionedLimit: decimalToNumber(loan.sanctionedLimit),
  disbursedPrincipal: decimalToNumber(loan.disbursedPrincipal),
  disbursementComplete: loan.disbursementComplete ?? false,
  preEmiActive: loan.preEmiActive ?? false,
  settlementPending: loan.settlementPending ?? false,
  statementAsOf: loan.statementAsOf ?? null,
  interestRate: decimalToNumber(loan.interestRate),
  emiAmount: decimalToNumber(loan.emiAmount),
  startDate: loan.startDate,
  endDate: loan.endDate,
  emiDay: loan.emiDay,
  isActive: loan.isActive,
  paymentAccountId: loan.paymentAccountId,
  createdAt: loan.createdAt,
  updatedAt: loan.updatedAt,
});

const serializePayment = (payment) => ({
  id: payment.id,
  loanId: payment.loanId,
  date: payment.date,
  totalAmount: decimalToNumber(payment.totalAmount),
  principalAmount: decimalToNumber(payment.principalAmount),
  interestAmount: decimalToNumber(payment.interestAmount),
  extraPrincipal: decimalToNumber(payment.extraPrincipal),
  outstandingAfter: decimalToNumber(payment.outstandingAfter),
  note: payment.note,
  // Provenance and confirmation. `allocationVerified` is false whenever the bank
  // did not disclose a principal/interest split, so a consumer can never mistake
  // a zero split for a verified one.
  source: payment.source ?? 'MANUAL',
  status: payment.status ?? 'CONFIRMED',
  allocationVerified: payment.allocationVerified ?? true,
  externalRef: payment.externalRef ?? null,
  scheduledDate: payment.scheduledDate ?? null,
  createdAt: payment.createdAt,
});

/** An optional paymentAccountId must belong to the caller. */
const ownedAccountExists = async (userId, accountId) => {
  if (!accountId) return true;
  const account = await prisma.account.findFirst({
    where: { id: accountId, userId },
    select: { id: true },
  });
  return Boolean(account);
};

/**
 * Recompute every `outstandingAfter` and the loan's `currentPrincipal` from the
 * immutable ledger, oldest payment first.
 *
 * The starting balance is recovered from the FIRST payment
 * (`outstandingAfter + principal + extra`), which preserves a loan imported
 * mid-term: such a loan opens below its original principal and the ledger anchor
 * must stay there. With no payments at all the loan simply sits at its original
 * principal.
 */
const ledgerAnchorPaise = (loan, orderedPayments) => {
  const first = orderedPayments.length > 0 ? orderedPayments[0] : null;
  if (!first || first.outstandingAfter === null || first.outstandingAfter === undefined) {
    return toPaise(loan.originalPrincipal);
  }
  // outstandingAfter = opening - principal - extra, so this sum IS the opening
  // balance the ledger started from. It is algebraically invariant under
  // resync, which is what makes recomputation safe to repeat.
  return toPaise(first.outstandingAfter) + toPaise(first.principalAmount) + toPaise(first.extraPrincipal);
};

/**
 * The balance immediately BEFORE a payment dated `cutover`.
 *
 * Only payments that precede it may reduce the balance. Subtracting a LATER
 * payment's principal (which `outstandingBalance` does, since it sums the whole
 * history) would compute the opening balance for the wrong point in the ledger
 * and produce a split for an impossible balance.
 *
 * `orderedPayments` must be the FULL ledger, oldest first, INCLUDING `excludeId`.
 * The anchor is read from the first row, and `outstandingAfter + principal +
 * extra` is algebraically invariant under a change to that row's own split, so
 * this stays correct even while the first payment is being edited. Reading the
 * anchor from a list that already had the edited row removed would instead
 * recover the opening balance of whichever row became first — a real defect that
 * produced a split for an impossible balance.
 *
 * @param {object} loan
 * @param {Array} orderedPayments every existing payment, oldest first
 * @param {Date} cutover when the payment being computed takes effect
 * @param {string|null} excludeId a payment to ignore when summing (the row being edited)
 */
const openingBalanceBefore = (loan, orderedPayments, cutover, excludeId = null) => {
  const cutoverMs = new Date(cutover).getTime();
  let reductionPaise = 0;

  for (const payment of orderedPayments) {
    if (excludeId !== null && payment.id === excludeId) continue;
    if (new Date(payment.date).getTime() < cutoverMs) {
      reductionPaise += toPaise(payment.principalAmount) + toPaise(payment.extraPrincipal);
    }
  }

  return fromPaise(Math.max(0, ledgerAnchorPaise(loan, orderedPayments) - reductionPaise));
};

const resyncLoanLedger = async (loan, client = prisma) => {
  const payments = await client.loanPayment.findMany({
    where: { loanId: loan.id },
    orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
  });

  if (payments.length === 0) {
    const currentPrincipal = Number(loan.originalPrincipal);
    if (toPaise(loan.currentPrincipal) !== toPaise(currentPrincipal)) {
      await client.loan.update({ where: { id: loan.id }, data: { currentPrincipal } });
    }
    return { payments, currentPrincipal };
  }

  let balancePaise = ledgerAnchorPaise(loan, payments);

  for (const payment of payments) {
    balancePaise -= toPaise(payment.principalAmount) + toPaise(payment.extraPrincipal);
    if (balancePaise < 0) balancePaise = 0;
    const outstandingAfter = fromPaise(balancePaise);
    if (toPaise(payment.outstandingAfter) !== toPaise(outstandingAfter)) {
      await client.loanPayment.update({
        where: { id: payment.id },
        data: { outstandingAfter },
      });
      payment.outstandingAfter = outstandingAfter;
    }
  }

  const currentPrincipal = fromPaise(balancePaise);
  if (toPaise(loan.currentPrincipal) !== toPaise(currentPrincipal)) {
    await client.loan.update({ where: { id: loan.id }, data: { currentPrincipal } });
  }

  return { payments, currentPrincipal };
};

/**
 * Attach actual payments to the periods of a lifetime schedule.
 * A row is PAID / PARTIAL / FORECAST, so the UI can style history and forecast
 * differently without a second source of truth.
 */
const annotateSchedule = (rows, payments) => {
  if (rows.length === 0) return [];

  const buckets = rows.map(() => []);
  for (const payment of payments) {
    const when = new Date(payment.date).getTime();
    // A payment belongs to the period it falls INSIDE: the last due date that is
    // not after the payment. A payment made before the first due date (an
    // up-front prepayment) is charged to period 1.
    let index = 0;
    for (let row = 0; row < rows.length; row += 1) {
      if (rows[row].date && new Date(rows[row].date).getTime() <= when) index = row;
    }
    buckets[index].push(payment);
  }

  return rows.map((row, index) => {
    const group = buckets[index];
    if (group.length === 0) {
      // An instalment whose due date has passed with nothing recorded is NOT a
      // forecast. It is an unrecorded historical instalment and must be visible.
      const dueMs = row.date ? startOfDay(row.date).getTime() : null;
      const isPastDue = dueMs !== null && dueMs < startOfDay(new Date()).getTime();
      return { ...row, status: isPastDue ? 'OVERDUE' : 'FORECAST', actual: null };
    }

    const sum = (key) => group.reduce((total, p) => total + toPaise(p[key]), 0);
    const actualPrincipal = sum('principalAmount');
    const actualExtra = sum('extraPrincipal');
    const actualInterest = sum('interestAmount');
    const plannedPaise = toPaise(row.principal) + toPaise(row.extraPrincipal);
    const paidPaise = actualPrincipal + actualExtra;

    return {
      ...row,
      status: paidPaise >= plannedPaise && plannedPaise > 0 ? 'PAID' : paidPaise > 0 ? 'PARTIAL' : 'UNPAID',
      actual: {
        totalAmount: fromPaise(sum('totalAmount')),
        principalAmount: fromPaise(actualPrincipal),
        interestAmount: fromPaise(actualInterest),
        extraPrincipal: fromPaise(actualExtra),
        count: group.length,
        date: group[group.length - 1].date,
        paymentIds: group.map((p) => p.id),
      },
    };
  });
};

/** Loan + payments, in the shape every read route returns. */
const loadLoanContext = async (userId, loanId) => {
  const loan = await findOwnedLoan(userId, loanId);
  if (!loan) return null;

  const payments = await prisma.loanPayment.findMany({
    where: { loanId: loan.id },
    orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
  });

  return { loan, payments };
};

// ---- list ----------------------------------------------------------------

app.get(
  '/api/loans',
  authenticateToken,
  async (req, res) => {
    try {
      const loans = await prisma.loan.findMany({
        where: { userId: req.user.id },
        orderBy: [{ isActive: 'desc' }, { createdAt: 'desc' }],
        include: {
          payments: { orderBy: [{ date: 'asc' }, { createdAt: 'asc' }] },
          disbursements: { orderBy: [{ date: 'asc' }] },
          interestPostings: { orderBy: [{ date: 'asc' }] },
          emiSchedules: { orderBy: { sequence: 'asc' } },
        },
      });

      const activeFilter = req.query.active;
      const filtered = activeFilter === undefined
        ? loans
        : loans.filter((loan) => String(loan.isActive) === String(activeFilter));

      res.json(
        filtered.map((loan) => {
          const summary = summarizeLoanLedger(loan, {
            payments: loan.payments,
            disbursements: loan.disbursements,
            interestPostings: loan.interestPostings,
            emiSchedules: loan.emiSchedules,
          });
          return {
            ...serializeLoan(loan),
            summary,
            // Kept as its own field for the existing client; by construction it
            // is the same date as `summary.nextDueDate`.
            nextEmiDate: summary.nextDueDate,
          };
        })
      );
    } catch (error) {
      console.error('Fetch loans error:', error);
      res.status(500).json({ error: 'Failed to fetch loans.' });
    }
  }
);

// ---- create --------------------------------------------------------------

app.post(
  '/api/loans',
  authenticateToken,
  async (req, res) => {
    try {
      const validation = validateLoanInput(req.body, { requireAll: true });
      if (!validation.ok) {
        return res.status(400).json({ error: validation.errors[0], errors: validation.errors });
      }

      const input = validation.value;

      if (!(await ownedAccountExists(req.user.id, input.paymentAccountId))) {
        return res.status(400).json({ error: 'Payment account not found.' });
      }

      const originalPrincipal = input.originalPrincipal;
      const currentPrincipal =
        input.currentPrincipal === undefined ? originalPrincipal : input.currentPrincipal;

      if (currentPrincipal > originalPrincipal) {
        return res.status(400).json({
          error: 'Current principal cannot exceed the original principal.',
        });
      }

      const interestRate = input.interestRate === undefined ? 0 : input.interestRate;

      // Fill in a missing EMI from the stated tenure, rounding UP so the derived
      // instalment actually clears that tenure instead of landing one period late.
      const emiAmount =
        input.emiAmount === undefined || input.emiAmount === null
          ? deriveEmiIfMissing({
              originalPrincipal,
              interestRate,
              startDate: input.startDate,
              endDate: input.endDate,
            })
          : input.emiAmount;

      // An EMI without an end date still implies one; derive it so the schedule
      // has a contractual tenure to close against.
      const seedTimeline = repaymentTimeline({
        startDate: input.startDate,
        endDate: input.endDate,
        emiDay: input.emiDay,
        installments: input.installments,
        emiAmount,
        interestRate,
        originalPrincipal,
      });

      let endDate = input.endDate ?? null;
      if (input.installments && seedTimeline.firstDueDate) {
        // An explicit instalment count fixes the maturity at the LAST due date,
        // so the timeline round-trips to exactly that count.
        endDate = addMonthsClamped(seedTimeline.firstDueDate, input.installments - 1);
      } else if (!endDate && seedTimeline.firstDueDate && emiAmount) {
        const months = remainingTenure(currentPrincipal, interestRate, emiAmount);
        if (months && months > 0) {
          endDate = addMonthsClamped(seedTimeline.firstDueDate, months - 1);
        }
      }

      const loan = await prisma.loan.create({
        data: {
          name: input.name,
          lender: input.lender ?? null,
          loanType: input.loanType ?? 'HOME_LOAN',
          originalPrincipal,
          currentPrincipal,
          sanctionedLimit: input.sanctionedLimit ?? null,
          settlementPending: input.settlementPending ?? false,
          statementAsOf: input.statementAsOf ?? null,
          interestRate,
          emiAmount: emiAmount ?? null,
          startDate: input.startDate ?? null,
          endDate,
          emiDay: input.emiDay ?? null,
          isActive: input.isActive === undefined ? true : input.isActive,
          paymentAccountId: input.paymentAccountId ?? null,
          userId: req.user.id,
        },
      });

      const createdSummary = summarizeLoanLedger(loan, { payments: [] });

      res.status(201).json({
        ...serializeLoan(loan),
        summary: createdSummary,
        nextEmiDate: createdSummary.nextDueDate,
      });
    } catch (error) {
      console.error('Create loan error:', error);
      res.status(500).json({ error: 'Failed to create loan.' });
    }
  }
);

// ---- detail --------------------------------------------------------------

app.get(
  '/api/loans/:id',
  authenticateToken,
  async (req, res) => {
    try {
      const context = await loadLoanLedgerContext(req.user.id, req.params.id);
      if (!context) return loanNotFound(res);

      const { loan, payments } = context;
      const detailSummary = summarizeLoanLedger(loan, {
        payments,
        disbursements: context.disbursements,
        interestPostings: context.interestPostings,
        emiSchedules: context.emiSchedules,
      });

      res.json({
        ...serializeLoan(loan),
        summary: detailSummary,
        nextEmiDate: detailSummary.nextDueDate,
        nextScheduledDueDate: detailSummary.nextScheduledDueDate,
        payments: payments.map(serializePayment),
      });
    } catch (error) {
      console.error('Fetch loan error:', error);
      res.status(500).json({ error: 'Failed to fetch loan.' });
    }
  }
);

// ---- update --------------------------------------------------------------

app.put(
  '/api/loans/:id',
  authenticateToken,
  async (req, res) => {
    try {
      const existing = await findOwnedLoan(req.user.id, req.params.id);
      if (!existing) return loanNotFound(res);

      const validation = validateLoanInput(req.body, { requireAll: false });
      if (!validation.ok) {
        return res.status(400).json({ error: validation.errors[0], errors: validation.errors });
      }

      const input = validation.value;
      const updates = { ...input };
      // `installments` is an input convenience, never a stored column.
      delete updates.installments;

      if (input.paymentAccountId !== undefined && !(await ownedAccountExists(req.user.id, input.paymentAccountId))) {
        return res.status(400).json({ error: 'Payment account not found.' });
      }

      const nextOriginal =
        input.originalPrincipal === undefined ? Number(existing.originalPrincipal) : input.originalPrincipal;
      const nextRate =
        input.interestRate === undefined ? Number(existing.interestRate ?? 0) : input.interestRate;

      const payments = await prisma.loanPayment.findMany({
        where: { loanId: existing.id },
        orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
      });

      if (input.currentPrincipal !== undefined) {
        updates.currentPrincipal = input.currentPrincipal;
      } else if (payments.length > 0) {
        // History exists: the ledger decides the balance, not the request body.
        updates.currentPrincipal = outstandingBalance(
          { originalPrincipal: nextOriginal },
          payments
        );
      } else if (input.originalPrincipal !== undefined && nextOriginal !== Number(existing.originalPrincipal)) {
        updates.currentPrincipal = nextOriginal;
      }

      if (updates.currentPrincipal !== undefined && updates.currentPrincipal > nextOriginal) {
        return res.status(400).json({
          error: 'Current principal cannot exceed the original principal.',
        });
      }

      // Keep the implied end date in step when the tenure inputs changed.
      if (updates.endDate === undefined && input.startDate !== undefined && !existing.endDate) {
        const emi = input.emiAmount === undefined ? Number(existing.emiAmount ?? 0) : input.emiAmount;
        const seed = repaymentTimeline({
          startDate: input.startDate,
          endDate: null,
          emiDay: input.emiDay === undefined ? existing.emiDay : input.emiDay,
          emiAmount: emi,
          interestRate: nextRate,
          originalPrincipal: nextOriginal,
        });
        if (emi > 0 && seed.firstDueDate) {
          const months = remainingTenure(updates.currentPrincipal ?? Number(existing.currentPrincipal), nextRate, emi);
          if (months && months > 0) {
            updates.endDate = addMonthsClamped(seed.firstDueDate, months - 1);
          }
        }
      }

      const loan = await prisma.loan.update({ where: { id: existing.id }, data: updates });
      const updatedSummary = summarizeLoanLedger(loan, {
        payments,
        disbursements: await prisma.loanDisbursement.findMany({ where: { loanId: loan.id } }),
        interestPostings: await prisma.loanInterestPosting.findMany({ where: { loanId: loan.id } }),
        emiSchedules: await prisma.loanEmiSchedule.findMany({ where: { loanId: loan.id } }),
      });

      res.json({
        ...serializeLoan(loan),
        summary: updatedSummary,
        nextEmiDate: updatedSummary.nextDueDate,
      });
    } catch (error) {
      console.error('Update loan error:', error);
      res.status(500).json({ error: 'Failed to update loan.' });
    }
  }
);

// ---- toggle + delete -----------------------------------------------------

app.patch(
  '/api/loans/:id/toggle',
  authenticateToken,
  async (req, res) => {
    try {
      const existing = await findOwnedLoan(req.user.id, req.params.id);
      if (!existing) return loanNotFound(res);

      const loan = await prisma.loan.update({
        where: { id: existing.id },
        data: { isActive: !existing.isActive },
      });

      const payments = await prisma.loanPayment.findMany({
        where: { loanId: loan.id },
        orderBy: [{ date: 'asc' }],
      });

      res.json({
        ...serializeLoan(loan),
        summary: summarizeLoan(loan, payments),
      });
    } catch (error) {
      console.error('Toggle loan error:', error);
      res.status(500).json({ error: 'Failed to update loan.' });
    }
  }
);

app.delete(
  '/api/loans/:id',
  authenticateToken,
  async (req, res) => {
    try {
      const existing = await findOwnedLoan(req.user.id, req.params.id);
      if (!existing) return loanNotFound(res);

      // LoanPayment has onDelete: Cascade, so the ledger goes with the loan.
      await prisma.loan.delete({ where: { id: existing.id } });

      res.json({ message: 'Loan deleted.', id: existing.id });
    } catch (error) {
      console.error('Delete loan error:', error);
      res.status(500).json({ error: 'Failed to delete loan.' });
    }
  }
);

// ---- payments: history, record, edit, delete -----------------------------

app.get(
  '/api/loans/:id/payments',
  authenticateToken,
  async (req, res) => {
    try {
      const context = await loadLoanContext(req.user.id, req.params.id);
      if (!context) return loanNotFound(res);

      const { loan, payments } = context;
      let totalInterest = 0;
      let totalPrincipal = 0;
      let totalExtra = 0;
      let totalPaid = 0;

      for (const payment of payments) {
        totalInterest += toPaise(payment.interestAmount);
        totalPrincipal += toPaise(payment.principalAmount);
        totalExtra += toPaise(payment.extraPrincipal);
        totalPaid += toPaise(payment.totalAmount);
      }

      res.json({
        loanId: loan.id,
        count: payments.length,
        totals: {
          totalPaid: fromPaise(totalPaid),
          totalPrincipal: fromPaise(totalPrincipal),
          totalExtra: fromPaise(totalExtra),
          totalInterest: fromPaise(totalInterest),
        },
        outstandingPrincipal: outstandingBalance(loan, payments),
        payments: payments.map(serializePayment),
      });
    } catch (error) {
      console.error('Fetch loan payments error:', error);
      res.status(500).json({ error: 'Failed to fetch payment history.' });
    }
  }
);

app.post(
  '/api/loans/:id/payments',
  authenticateToken,
  async (req, res) => {
    try {
      const loan = await findOwnedLoan(req.user.id, req.params.id);
      if (!loan) return loanNotFound(res);

      const body = req.body || {};
      const rawKind = String(body.kind || 'EMI').toUpperCase();
      if (!LOAN_PAYMENT_KINDS.includes(rawKind)) {
        return res.status(400).json({
          error: `Invalid payment kind. Expected one of: ${LOAN_PAYMENT_KINDS.join(', ')}.`,
        });
      }

      const amount = num(body.amount === undefined ? body.totalAmount : body.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ error: 'Payment amount must be greater than zero.' });
      }

      const date = body.date === undefined ? new Date() : new Date(body.date);
      if (Number.isNaN(date.getTime())) {
        return res.status(400).json({ error: 'Payment date is not a valid date.' });
      }

      const note = body.note === undefined || body.note === null ? null : String(body.note).slice(0, 500);

      const result = await prisma.$transaction(async (db) => {
        const history = await db.loanPayment.findMany({
          where: { loanId: loan.id },
          orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
        });

        const opening = openingBalanceBefore(loan, history, date);

        const allocation = computePaymentAllocation({
          openingBalance: opening,
          annualRatePercent: loan.interestRate ?? 0,
          amount,
          // An ADJUSTMENT is a labelled part-payment: principal only, no interest.
          kind: rawKind === 'ADJUSTMENT' ? 'PREPAYMENT' : rawKind,
          note,
          date,
        });

        if (!allocation.ok) return { error: allocation.error };

        let principalAmount = allocation.principalAmount;
        let interestAmount = allocation.interestAmount;
        let extraPrincipal = allocation.extraPrincipal;

        // The user may supply the split explicitly (the checkpoint allows it),
        // but it must reconcile against the total and against the balance.
        const explicitSplit = ['principalAmount', 'interestAmount', 'extraPrincipal'].some(
          (key) => body[key] !== undefined && body[key] !== null
        );

        if (explicitSplit) {
          const p = num(body.principalAmount);
          const i = num(body.interestAmount);
          const e = num(body.extraPrincipal);
          if (![p, i, e].every((value) => Number.isFinite(value) && value >= 0)) {
            return { error: 'Payment split amounts must be non-negative numbers.' };
          }
          // Reject an impossible balance before arguing about the split.
          if (toPaise(p) + toPaise(e) > toPaise(opening)) {
            return { error: 'Payment would drive the outstanding balance below zero.' };
          }
          if (toPaise(p) + toPaise(i) + toPaise(e) !== toPaise(allocation.totalAmount)) {
            return { error: 'The payment split must add up to the total amount.' };
          }
          principalAmount = fromPaise(toPaise(p));
          interestAmount = fromPaise(toPaise(i));
          extraPrincipal = fromPaise(toPaise(e));
        }

        const outstandingAfter = fromPaise(
          Math.max(0, toPaise(opening) - toPaise(principalAmount) - toPaise(extraPrincipal))
        );

        const payment = await db.loanPayment.create({
          data: {
            loanId: loan.id,
            date,
            totalAmount: fromPaise(toPaise(principalAmount) + toPaise(interestAmount) + toPaise(extraPrincipal)),
            principalAmount,
            interestAmount,
            extraPrincipal,
            outstandingAfter,
            note,
          },
        });

        const updatedLoan = await db.loan.update({
          where: { id: loan.id },
          data: {
            currentPrincipal: outstandingAfter,
            // A loan with no stated start date takes it from its first payment.
            ...(loan.startDate ? {} : { startDate: date }),
          },
        });

        return { payment, loan: updatedLoan };
      });

      if (result.error) return res.status(400).json({ error: result.error });

      // A back-dated payment can change the running balance of the rows after it;
      // resync the chain so outstandingAfter and currentPrincipal stay exact.
      await resyncLoanLedger(loan);
      const updatedLoan = await prisma.loan.findUnique({ where: { id: loan.id } });
      const payments = await prisma.loanPayment.findMany({
        where: { loanId: loan.id },
        orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
      });

      res.status(201).json({
        payment: serializePayment(payments.find((p) => p.id === result.payment.id) || result.payment),
        loan: serializeLoan(updatedLoan),
        summary: summarizeLoan(updatedLoan, payments),
      });
    } catch (error) {
      console.error('Record loan payment error:', error);
      res.status(500).json({ error: 'Failed to record payment.' });
    }
  }
);

app.put(
  '/api/loans/:id/payments/:paymentId',
  authenticateToken,
  async (req, res) => {
    try {
      const loan = await findOwnedLoan(req.user.id, req.params.id);
      if (!loan) return loanNotFound(res);

      const existing = await prisma.loanPayment.findFirst({
        where: { id: req.params.paymentId, loanId: loan.id },
      });
      if (!existing) return paymentNotFound(res);

      const body = req.body || {};
      const rawKind = body.kind === undefined ? null : String(body.kind).toUpperCase();
      if (rawKind !== null && !LOAN_PAYMENT_KINDS.includes(rawKind)) {
        return res.status(400).json({
          error: `Invalid payment kind. Expected one of: ${LOAN_PAYMENT_KINDS.join(', ')}.`,
        });
      }

      const date = body.date === undefined ? new Date(existing.date) : new Date(body.date);
      if (Number.isNaN(date.getTime())) {
        return res.status(400).json({ error: 'Payment date is not a valid date.' });
      }

      const amount = num(
        body.amount === undefined ? (body.totalAmount === undefined ? existing.totalAmount : body.totalAmount) : body.amount
      );
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ error: 'Payment amount must be greater than zero.' });
      }

      const note =
        body.note === undefined
          ? existing.note
          : body.note === null
            ? null
            : String(body.note).slice(0, 500);

      const result = await prisma.$transaction(async (db) => {
        // Re-derive the opening balance WITHOUT this payment's own effect, so
        // editing a row cannot compound itself. The full ledger is still needed
        // to recover the loan's opening anchor.
        const ledger = await db.loanPayment.findMany({
          where: { loanId: loan.id },
          orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
        });

        const opening = openingBalanceBefore(loan, ledger, date, existing.id);

        const allocation = computePaymentAllocation({
          openingBalance: opening,
          annualRatePercent: loan.interestRate ?? 0,
          amount,
          kind: (rawKind || 'EMI') === 'ADJUSTMENT' ? 'PREPAYMENT' : rawKind || 'EMI',
          note,
          date,
        });

        if (!allocation.ok) return { error: allocation.error };

        const payment = await db.loanPayment.update({
          where: { id: existing.id },
          data: {
            date,
            totalAmount: allocation.totalAmount,
            principalAmount: allocation.principalAmount,
            interestAmount: allocation.interestAmount,
            extraPrincipal: allocation.extraPrincipal,
            outstandingAfter: allocation.outstandingAfter,
            note,
          },
        });

        return { payment };
      });

      if (result.error) return res.status(400).json({ error: result.error });

      const { currentPrincipal } = await resyncLoanLedger(loan);
      const updatedLoan = await prisma.loan.findUnique({ where: { id: loan.id } });
      const payments = await prisma.loanPayment.findMany({
        where: { loanId: loan.id },
        orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
      });

      res.json({
        payment: serializePayment(result.payment),
        loan: serializeLoan(updatedLoan),
        summary: summarizeLoan({ ...updatedLoan, currentPrincipal }, payments),
      });
    } catch (error) {
      console.error('Update loan payment error:', error);
      res.status(500).json({ error: 'Failed to update payment.' });
    }
  }
);

app.delete(
  '/api/loans/:id/payments/:paymentId',
  authenticateToken,
  async (req, res) => {
    try {
      const loan = await findOwnedLoan(req.user.id, req.params.id);
      if (!loan) return loanNotFound(res);

      const existing = await prisma.loanPayment.findFirst({
        where: { id: req.params.paymentId, loanId: loan.id },
      });
      if (!existing) return paymentNotFound(res);

      await prisma.loanPayment.delete({ where: { id: existing.id } });
      await resyncLoanLedger(loan);

      const updatedLoan = await prisma.loan.findUnique({ where: { id: loan.id } });
      const payments = await prisma.loanPayment.findMany({
        where: { loanId: loan.id },
        orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
      });

      res.json({
        message: 'Payment deleted.',
        id: existing.id,
        loan: serializeLoan(updatedLoan),
        summary: summarizeLoan(updatedLoan, payments),
      });
    } catch (error) {
      console.error('Delete loan payment error:', error);
      res.status(500).json({ error: 'Failed to delete payment.' });
    }
  }
);

// ---- computed: summary, schedule, simulate, adjust ----------------------

app.get(
  '/api/loans/:id/summary',
  authenticateToken,
  async (req, res) => {
    try {
      const context = await loadLoanLedgerContext(req.user.id, req.params.id);
      if (!context) return loanNotFound(res);

      const { loan, payments } = context;
      const summary = summarizeLoanLedger(loan, {
        payments,
        disbursements: context.disbursements,
        interestPostings: context.interestPostings,
        emiSchedules: context.emiSchedules,
      });

      res.json({
        ...summary,
        nextEmiDate: summary.nextDueDate,
        contractualMonths: contractualMonths(loan),
        scheduledEmi: loan.emiAmount === null ? null : Number(loan.emiAmount),
      });
    } catch (error) {
      console.error('Fetch loan summary error:', error);
      res.status(500).json({ error: 'Failed to fetch loan summary.' });
    }
  }
);

app.get(
  '/api/loans/:id/schedule',
  authenticateToken,
  async (req, res) => {
    try {
      const context = await loadLoanContext(req.user.id, req.params.id);
      if (!context) return loanNotFound(res);

      const { loan, payments } = context;
      const rate = Number(loan.interestRate ?? 0);
      const emi = Number(loan.emiAmount ?? 0);
      const summary = summarizeLoan(loan, payments);
      const outstanding = summary.outstandingPrincipal;
      const months = summary.installments;

      // The loan's whole life, with actual payments marked against each period.
      // Dated from the contractual first due date, so period 1 is the first
      // instalment the borrower actually owes (5 May 2026), not the disbursement
      // day shifted by one month (1 May 2026).
      const lifetime = buildAmortizationSchedule({
        principal: Number(loan.originalPrincipal),
        annualRatePercent: rate,
        emi,
        startDate: loan.startDate,
        firstDueDate: summary.firstDueDate,
        periods: months,
      });

      // What is still to come, rebuilt from the CURRENT balance so every actual
      // prepayment is already reflected. Anchored on the next unpaid due date and
      // running the same number of instalments as the summary, which is what makes
      // the projected payoff date identical to the dashboard payoff date.
      const remainingMonths = summary.remainingMonths;
      const projection = emi > 0 && outstanding > 0 && summary.nextDueDate && remainingMonths > 0
        ? buildAmortizationSchedule({
            principal: outstanding,
            annualRatePercent: rate,
            emi,
            startDate: loan.startDate,
            firstDueDate: summary.nextDueDate,
            periods: remainingMonths,
          })
        : buildAmortizationSchedule({ principal: 0, annualRatePercent: rate, emi, startDate: null });

      res.json({
        loan: serializeLoan(loan),
        summary,
        contractualMonths: months,
        scheduledEmi: loan.emiAmount === null ? null : Number(loan.emiAmount),
        schedule: {
          rows: annotateSchedule(lifetime.rows, payments),
          planned: {
            periods: lifetime.periods,
            totalInterest: lifetime.totalInterest,
            totalPrincipal: lifetime.totalPrincipal,
            totalExtra: lifetime.totalExtra,
            totalPayments: lifetime.totalPayments,
            closesToZero: lifetime.closesToZero,
            amortizes: lifetime.amortizes,
          },
          actualTotals: {
            count: payments.length,
            totalPaid: fromPaise(payments.reduce((total, p) => total + toPaise(p.totalAmount), 0)),
            totalInterest: fromPaise(payments.reduce((total, p) => total + toPaise(p.interestAmount), 0)),
            totalPrincipal: fromPaise(payments.reduce((total, p) => total + toPaise(p.principalAmount), 0)),
            totalExtra: fromPaise(payments.reduce((total, p) => total + toPaise(p.extraPrincipal), 0)),
          },
        },
        projection: {
          fromBalance: outstanding,
          remainingMonths,
          periods: projection.periods,
          totalInterest: projection.totalInterest,
          totalPayments: projection.totalPayments,
          closesToZero: projection.closesToZero,
          amortizes: projection.amortizes,
          estimatedPayoffDate: lastScheduleDateOf(projection),
          rows: projection.rows,
        },
      });
    } catch (error) {
      console.error('Fetch loan schedule error:', error);
      res.status(500).json({ error: 'Failed to fetch amortization schedule.' });
    }
  }
);

const nextUpcomingDueDate = (candidateDate, emiDay, now = new Date()) => {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (candidateDate) {
    const parsed = new Date(candidateDate);
    if (!Number.isNaN(parsed.getTime()) && parsed.getTime() >= today.getTime()) {
      return parsed;
    }
  }
  const day = Number.isInteger(Number(emiDay)) && Number(emiDay) >= 1 && Number(emiDay) <= 31
    ? Number(emiDay)
    : today.getDate();
  const lastDayThisMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
  const thisMonthCandidate = new Date(
    today.getFullYear(),
    today.getMonth(),
    Math.min(day, lastDayThisMonth)
  );
  if (thisMonthCandidate.getTime() >= today.getTime()) {
    return thisMonthCandidate;
  }
  const nextMonth = today.getMonth() + 1;
  const nextYear = today.getFullYear() + Math.floor(nextMonth / 12);
  const nextMonthIdx = nextMonth % 12;
  const lastDayNextMonth = new Date(nextYear, nextMonthIdx + 1, 0).getDate();
  return new Date(nextYear, nextMonthIdx, Math.min(day, lastDayNextMonth));
};

app.post(
  '/api/loans/:id/simulate',
  authenticateToken,
  async (req, res) => {
    try {
      const context = await loadLoanLedgerContext(req.user.id, req.params.id);
      if (!context) return loanNotFound(res);

      const { loan, payments } = context;
      const body = req.body || {};
      const rate = Number(loan.interestRate ?? 0);
      const emi = Number(loan.emiAmount ?? 0);
      const summary = summarizeLoan(loan, payments);
      const ledgerSummary = summarizeLoanLedger(loan, {
        payments,
        disbursements: context.disbursements,
        interestPostings: context.interestPostings,
        emiSchedules: context.emiSchedules,
      });

      const usingBankBalance =
        ledgerSummary.outstandingPrincipal === null &&
        ledgerSummary.bankBalance !== null &&
        ledgerSummary.bankBalance !== undefined;
      const outstanding = usingBankBalance
        ? Number(ledgerSummary.bankBalance)
        : Number(ledgerSummary.outstandingPrincipal ?? summary.outstandingPrincipal);

      const extraAmount = num(body.extraAmount);
      const monthlyExtra = num(body.monthlyExtra);
      const keepEmi = body.keepEmi === undefined ? true : Boolean(body.keepEmi);

      if (!Number.isFinite(extraAmount) || extraAmount < 0) {
        return res.status(400).json({ error: 'extraAmount must be a non-negative number.' });
      }
      if (!Number.isFinite(monthlyExtra) || monthlyExtra < 0) {
        return res.status(400).json({ error: 'monthlyExtra must be a non-negative number.' });
      }

      if (emi <= 0) {
        return res.status(400).json({
          error: 'A payoff simulation needs an EMI. Set the loan EMI first.',
        });
      }

      // Preserve the contractual timeline when the loan amortizes normally;
      // for construction/ledger loans or non-amortizing loans where the legacy
      // schedule stopped in the past, anchor from the next upcoming due date.
      const hasContractualProjection =
        !usingBankBalance &&
        !ledgerSummary.projectionUnavailable &&
        summary.remainingMonths !== null &&
        summary.nextDueDate;

      const anchorDate = hasContractualProjection
        ? summary.nextDueDate
        : nextUpcomingDueDate(
            ledgerSummary.nextScheduledDueDate || summary.nextDueDate,
            loan.emiDay || summary.dueDay
          );

      // Decision B: the default scenario keeps the EMI and shortens the tenure.
      const prepayment = prepaymentSavings({
        principal: Number(loan.originalPrincipal),
        annualRatePercent: rate,
        emi,
        startDate: loan.startDate,
        currentBalance: outstanding,
        extraAmount,
        monthlyExtra,
        keepEmi,
        fromDate: anchorDate,
        firstDueDate: anchorDate,
        periods: hasContractualProjection ? summary.remainingMonths : null,
      });

      let rateChange = null;
      if (body.newRate !== undefined && body.newRate !== null && body.newRate !== '') {
        const newRate = num(body.newRate);
        if (!Number.isFinite(newRate) || newRate < 0 || newRate > 100) {
          return res.status(400).json({ error: 'newRate must be between 0 and 100.' });
        }
        rateChange = rateChangeImpact({
          originalPrincipal: Number(loan.originalPrincipal),
          annualRatePercent: rate,
          emi,
          startDate: loan.startDate,
          newRatePercent: newRate,
          fromPeriod: Number(body.fromPeriod ?? payments.length + 1) || payments.length + 1,
        });
        rateChange = {
          newRatePercent: newRate,
          changedFrom: rateChange.changedFrom,
          unaffectedPeriods: rateChange.unaffectedPeriods,
          balanceAtChange: rateChange.balanceAtChange,
          newTotalInterest: rateChange.newTotalInterest,
          totalInterestDelta: rateChange.totalInterestDelta,
          newPayoffDate: rateChange.newPayoffDate,
          monthsDelta: rateChange.monthsDelta,
          emiForSameTenure: rateChange.emiForSameTenure,
          baseline: rateChange.baseline,
          rows: rateChange.rows,
        };
      }

      res.json({
        loan: serializeLoan(loan),
        summary,
        simulationBasis: {
          balance: outstanding,
          source: usingBankBalance ? 'bankBalance' : 'outstandingPrincipal',
          anchorDate,
        },
        input: { extraAmount, monthlyExtra, keepEmi, newRate: body.newRate ?? null },
        prepayment,
        rateChange,
      });
    } catch (error) {
      console.error('Simulate loan error:', error);
      res.status(500).json({ error: 'Failed to simulate the loan.' });
    }
  }
);

app.post(
  '/api/loans/:id/adjust',
  authenticateToken,
  async (req, res) => {
    try {
      const loan = await findOwnedLoan(req.user.id, req.params.id);
      if (!loan) return loanNotFound(res);

      const amount = num(req.body?.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ error: 'Adjustment amount must be greater than zero.' });
      }

      const date = req.body?.date === undefined ? new Date() : new Date(req.body.date);
      if (Number.isNaN(date.getTime())) {
        return res.status(400).json({ error: 'Adjustment date is not a valid date.' });
      }

      const note =
        req.body?.note === undefined || req.body.note === null
          ? 'Manual balance adjustment'
          : String(req.body.note).slice(0, 500);

      const history = await prisma.loanPayment.findMany({
        where: { loanId: loan.id },
        orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
      });

      const opening = openingBalanceBefore(loan, history, date);
      const allocation = computePaymentAllocation({
        openingBalance: opening,
        annualRatePercent: loan.interestRate ?? 0,
        amount,
        kind: 'PREPAYMENT',
        note,
        date,
      });

      if (!allocation.ok) return res.status(400).json({ error: allocation.error });

      const payment = await prisma.loanPayment.create({
        data: {
          loanId: loan.id,
          date,
          totalAmount: allocation.totalAmount,
          principalAmount: allocation.principalAmount,
          interestAmount: allocation.interestAmount,
          extraPrincipal: allocation.extraPrincipal,
          outstandingAfter: allocation.outstandingAfter,
          note,
        },
      });

      await resyncLoanLedger(loan);
      const updatedLoan = await prisma.loan.findUnique({ where: { id: loan.id } });
      const payments = await prisma.loanPayment.findMany({
        where: { loanId: loan.id },
        orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
      });

      res.status(201).json({
        payment: serializePayment(payments.find((p) => p.id === payment.id) || payment),
        loan: serializeLoan(updatedLoan),
        summary: summarizeLoan(updatedLoan, payments),
      });
    } catch (error) {
      console.error('Adjust loan balance error:', error);
      res.status(500).json({ error: 'Failed to adjust the loan balance.' });
    }
  }
);

// ==========================================
// 13c. LOAN LEDGER (staged disbursement, interest, schedules, import)
// ==========================================
//
// A construction-linked loan is not one number. This section keeps four
// independent records — disbursements, bank-posted interest/charges, repayments
// and a contractual deduction schedule — and reconciles them.
//
// Two rules are enforced everywhere here:
//   1. Nothing in this section ever moves money. A schedule row is a
//      DESCRIPTION of a deduction; it becomes CONFIRMED only when a real payment
//      is recorded against it, and a confirmed row can never be confirmed twice.
//   2. A repayment whose principal/interest split the bank did not provide is
//      never given an invented split. It imports with `allocationVerified:false`
//      and only its total affects the bank-balance reconciliation.

const loadLoanLedgerContext = async (userId, loanId) => {
  const loan = await findOwnedLoan(userId, loanId);
  if (!loan) return null;

  const [disbursements, interestPostings, payments, emiSchedules] = await Promise.all([
    prisma.loanDisbursement.findMany({ where: { loanId: loan.id }, orderBy: [{ date: 'asc' }, { createdAt: 'asc' }] }),
    prisma.loanInterestPosting.findMany({ where: { loanId: loan.id }, orderBy: [{ date: 'asc' }, { createdAt: 'asc' }] }),
    prisma.loanPayment.findMany({ where: { loanId: loan.id }, orderBy: [{ date: 'asc' }, { createdAt: 'asc' }] }),
    prisma.loanEmiSchedule.findMany({ where: { loanId: loan.id }, orderBy: { sequence: 'asc' } }),
  ]);

  return { loan, disbursements, interestPostings, payments, emiSchedules };
};

const serializeDisbursement = (row) => ({
  id: row.id,
  loanId: row.loanId,
  date: row.date,
  amount: decimalToNumber(row.amount),
  reference: row.reference,
  note: row.note,
  createdAt: row.createdAt,
});

const serializeInterestPosting = (row) => ({
  id: row.id,
  loanId: row.loanId,
  date: row.date,
  amount: decimalToNumber(row.amount),
  kind: row.kind,
  reference: row.reference,
  note: row.note,
  createdAt: row.createdAt,
});

const serializeScheduleRow = (row) => ({
  id: row.id,
  loanId: row.loanId,
  sequence: row.sequence,
  dueDate: row.dueDate,
  amount: decimalToNumber(row.amount),
  kind: row.kind,
  status: row.status,
  paymentAccountId: row.paymentAccountId,
  confirmedPaymentId: row.confirmedPaymentId,
  stoppedAt: row.stoppedAt,
  note: row.note,
});

/**
 * `disbursedPrincipal` is derived from the ledger, never incremented, so it
 * cannot drift. With no ledger it equals the loan's principal.
 */
const resyncDisbursedPrincipal = async (loan) => {
  const agg = await prisma.loanDisbursement.aggregate({
    where: { loanId: loan.id },
    _sum: { amount: true },
    _count: true,
  });

  const ledgerPaise = agg._count > 0 ? toPaise(agg._sum.amount) : toPaise(loan.originalPrincipal);
  const disbursedPrincipal = fromPaise(ledgerPaise);

  if (toPaise(loan.disbursedPrincipal) !== ledgerPaise) {
    return prisma.loan.update({ where: { id: loan.id }, data: { disbursedPrincipal } });
  }
  return loan;
};

/** Reject a duplicate bank reference with a 409 rather than a Prisma error. */
const isUniqueViolation = (error) => error && error.code === 'P2002';

// ---- disbursements -------------------------------------------------------

app.get('/api/loans/:id/disbursements', authenticateToken, async (req, res) => {
  try {
    const context = await loadLoanLedgerContext(req.user.id, req.params.id);
    if (!context) return loanNotFound(res);

    const rows = context.disbursements.map(serializeDisbursement);
    const total = rows.reduce((sum, row) => sum + toPaise(row.amount), 0);

    res.json({
      loanId: context.loan.id,
      count: rows.length,
      totalDisbursed: fromPaise(total),
      sanctionedLimit: decimalToNumber(context.loan.sanctionedLimit),
      undrawnLimit:
        context.loan.sanctionedLimit === null || context.loan.sanctionedLimit === undefined
          ? null
          : fromPaise(Math.max(0, toPaise(context.loan.sanctionedLimit) - total)),
      disbursements: rows,
    });
  } catch (error) {
    console.error('Fetch disbursements error:', error);
    res.status(500).json({ error: 'Failed to fetch disbursements.' });
  }
});

app.post('/api/loans/:id/disbursements', authenticateToken, async (req, res) => {
  try {
    const loan = await findOwnedLoan(req.user.id, req.params.id);
    if (!loan) return loanNotFound(res);

    const amount = num(req.body?.amount);
    const date = req.body?.date === undefined ? new Date() : new Date(req.body.date);

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Disbursement amount must be greater than zero.' });
    }
    if (Number.isNaN(date.getTime())) {
      return res.status(400).json({ error: 'Disbursement date is not a valid date.' });
    }

    const reference = req.body?.reference === undefined || req.body.reference === null
      ? null
      : String(req.body.reference).trim().slice(0, 200) || null;

    const row = await prisma.loanDisbursement.create({
      data: {
        loanId: loan.id,
        date,
        amount: fromPaise(toPaise(amount)),
        reference,
        note: req.body?.note ? String(req.body.note).slice(0, 500) : null,
      },
    });

    await resyncDisbursedPrincipal(loan);
    res.status(201).json({ disbursement: serializeDisbursement(row) });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return res.status(409).json({ error: 'A disbursement with that bank reference already exists.' });
    }
    console.error('Create disbursement error:', error);
    res.status(500).json({ error: 'Failed to record the disbursement.' });
  }
});

app.delete('/api/loans/:id/disbursements/:disbursementId', authenticateToken, async (req, res) => {
  try {
    const loan = await findOwnedLoan(req.user.id, req.params.id);
    if (!loan) return loanNotFound(res);

    const existing = await prisma.loanDisbursement.findFirst({
      where: { id: req.params.disbursementId, loanId: loan.id },
    });
    if (!existing) return res.status(404).json({ error: 'Disbursement not found.' });

    await prisma.loanDisbursement.delete({ where: { id: existing.id } });
    await resyncDisbursedPrincipal(loan);

    res.json({ message: 'Disbursement removed.', id: existing.id });
  } catch (error) {
    console.error('Delete disbursement error:', error);
    res.status(500).json({ error: 'Failed to remove the disbursement.' });
  }
});

// ---- interest and charges ------------------------------------------------

app.get('/api/loans/:id/interest-postings', authenticateToken, async (req, res) => {
  try {
    const context = await loadLoanLedgerContext(req.user.id, req.params.id);
    if (!context) return loanNotFound(res);

    const rows = context.interestPostings.map(serializeInterestPosting);
    const interest = rows.filter((r) => String(r.kind).toUpperCase() !== 'CHARGE')
      .reduce((s, r) => s + toPaise(r.amount), 0);
    const charges = rows.filter((r) => String(r.kind).toUpperCase() === 'CHARGE')
      .reduce((s, r) => s + toPaise(r.amount), 0);

    res.json({
      loanId: context.loan.id,
      count: rows.length,
      totalInterest: fromPaise(interest),
      totalCharges: fromPaise(charges),
      postings: rows,
    });
  } catch (error) {
    console.error('Fetch interest postings error:', error);
    res.status(500).json({ error: 'Failed to fetch interest postings.' });
  }
});

app.post('/api/loans/:id/interest-postings', authenticateToken, async (req, res) => {
  try {
    const loan = await findOwnedLoan(req.user.id, req.params.id);
    if (!loan) return loanNotFound(res);

    const amount = num(req.body?.amount);
    const date = req.body?.date === undefined ? new Date() : new Date(req.body.date);
    const kind = String(req.body?.kind || 'INTEREST').toUpperCase();

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Posting amount must be greater than zero.' });
    }
    if (Number.isNaN(date.getTime())) {
      return res.status(400).json({ error: 'Posting date is not a valid date.' });
    }
    if (kind !== 'INTEREST' && kind !== 'CHARGE' && kind !== 'CHARGE_SETTLEMENT') {
      return res.status(400).json({
        error: 'Posting kind must be INTEREST, CHARGE or CHARGE_SETTLEMENT.',
      });
    }

    const reference = req.body?.reference === undefined || req.body.reference === null
      ? null
      : String(req.body.reference).trim().slice(0, 200) || null;

    const row = await prisma.loanInterestPosting.create({
      data: {
        loanId: loan.id,
        date,
        amount: fromPaise(toPaise(amount)),
        kind,
        reference,
        note: req.body?.note ? String(req.body.note).slice(0, 500) : null,
      },
    });

    res.status(201).json({ posting: serializeInterestPosting(row) });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return res.status(409).json({ error: 'An interest posting with that bank reference already exists.' });
    }
    console.error('Create interest posting error:', error);
    res.status(500).json({ error: 'Failed to record the interest posting.' });
  }
});

app.delete('/api/loans/:id/interest-postings/:postingId', authenticateToken, async (req, res) => {
  try {
    const loan = await findOwnedLoan(req.user.id, req.params.id);
    if (!loan) return loanNotFound(res);

    const existing = await prisma.loanInterestPosting.findFirst({
      where: { id: req.params.postingId, loanId: loan.id },
    });
    if (!existing) return res.status(404).json({ error: 'Interest posting not found.' });

    await prisma.loanInterestPosting.delete({ where: { id: existing.id } });
    res.json({ message: 'Interest posting removed.', id: existing.id });
  } catch (error) {
    console.error('Delete interest posting error:', error);
    res.status(500).json({ error: 'Failed to remove the interest posting.' });
  }
});

// ---- reconciliation view -------------------------------------------------

app.get('/api/loans/:id/reconciliation', authenticateToken, async (req, res) => {
  try {
    const context = await loadLoanLedgerContext(req.user.id, req.params.id);
    if (!context) return loanNotFound(res);

    let asOf = null;
    if (req.query.asOf !== undefined && req.query.asOf !== '') {
      asOf = new Date(req.query.asOf);
      if (Number.isNaN(asOf.getTime())) {
        return res.status(400).json({ error: 'asOf is not a valid date.' });
      }
    }

    let statedBankBalance = null;
    if (req.query.statedBalance !== undefined && req.query.statedBalance !== '') {
      statedBankBalance = num(req.query.statedBalance);
      if (!Number.isFinite(statedBankBalance)) {
        return res.status(400).json({ error: 'statedBalance must be a number.' });
      }
    }

    const reconciliation = reconcileLoanAccount({
      loan: { ...context.loan, statedBankBalance },
      disbursements: context.disbursements,
      interestPostings: context.interestPostings,
      payments: context.payments,
      asOf,
    });

    res.json({
      loanId: context.loan.id,
      ...reconciliation,
      // The two numbers people confuse, stated side by side and explicitly distinct.
      explanation:
        'bankBalance = disbursed + interest posted + charges - repayments. ' +
        'outstandingPrincipal = disbursed - principal repaid. They differ by unpaid interest and charges.',
    });
  } catch (error) {
    console.error('Loan reconciliation error:', error);
    res.status(500).json({ error: 'Failed to reconcile the loan account.' });
  }
});

// ---- import: dry run, then commit ---------------------------------------

app.post('/api/loans/:id/import/preview', authenticateToken, async (req, res) => {
  try {
    const context = await loadLoanLedgerContext(req.user.id, req.params.id);
    if (!context) return loanNotFound(res);

    const input = req.body?.csv !== undefined ? req.body.csv : req.body?.rows;
    if (input === undefined) {
      return res.status(400).json({ error: 'Provide `csv` text or a `rows` array.' });
    }

    const preview = previewImport({
      input,
      loan: context.loan,
      disbursements: context.disbursements,
      interestPostings: context.interestPostings,
      payments: context.payments,
    });

    res.json({
      loanId: context.loan.id,
      dryRun: true,
      committed: false,
      ...preview,
      // Nothing above this line wrote anything. The commit endpoint is separate
      // and refuses to run unless it is explicitly asked to.
    });
  } catch (error) {
    console.error('Import preview error:', error);
    res.status(500).json({ error: 'Failed to preview the import.' });
  }
});

app.post('/api/loans/:id/import/commit', authenticateToken, async (req, res) => {
  try {
    const loan = await findOwnedLoan(req.user.id, req.params.id);
    if (!loan) return loanNotFound(res);

    // Two explicit gates: the caller must re-state intent, and a preview with
    // unreadable rows cannot be committed at all.
    if (req.body?.confirm !== true) {
      return res.status(400).json({
        error: 'Import not committed. Re-send with `confirm: true` after reviewing the preview.',
      });
    }

    const context = await loadLoanLedgerContext(req.user.id, loan.id);
    const input = req.body?.csv !== undefined ? req.body.csv : req.body?.rows;
    if (input === undefined) {
      return res.status(400).json({ error: 'Provide `csv` text or a `rows` array.' });
    }

    const preview = previewImport({
      input,
      loan: context.loan,
      disbursements: context.disbursements,
      interestPostings: context.interestPostings,
      payments: context.payments,
    });

    if (preview.blocking) {
      return res.status(400).json({
        error: 'The import contains unreadable rows. Fix or remove them and preview again.',
        errors: preview.errors,
      });
    }

    const onlyNew = preview.rows.filter((row) => row.status === 'NEW');
    if (onlyNew.length === 0) {
      return res.json({
        message: 'Nothing to import: every row is already recorded.',
        imported: { disbursements: 0, interestPostings: 0, payments: 0 },
        skipped: preview.summary.duplicates,
      });
    }

    const result = await prisma.$transaction(async (db) => {
      let disbursements = 0;
      let interestPostings = 0;
      let paymentsCreated = 0;

      for (const row of onlyNew) {
        if (row.kind === 'DISBURSEMENT') {
          await db.loanDisbursement.create({
            data: {
              loanId: loan.id,
              date: row.date,
              amount: row.amount,
              reference: row.reference,
              note: row.note,
            },
          });
          disbursements += 1;
        } else if (
          row.kind === 'INTEREST' ||
          row.kind === 'CHARGE' ||
          // A fee offset is a CREDIT on the interest ledger, never a repayment.
          // Booking it as a payment overstates repayments and misstates every
          // running balance from that point on.
          row.kind === 'CHARGE_SETTLEMENT'
        ) {
          await db.loanInterestPosting.create({
            data: {
              loanId: loan.id,
              date: row.date,
              amount: row.amount,
              kind: row.kind,
              reference: row.reference,
              note: row.note,
            },
          });
          interestPostings += 1;
        } else {
          // A repayment. Its split is whatever the bank verified — possibly
          // nothing, in which case the split is zero and flagged unverified.
          const allocation = row.allocation || { principalAmount: 0, interestAmount: 0, extraPrincipal: 0 };
          await db.loanPayment.create({
            data: {
              loanId: loan.id,
              date: row.date,
              totalAmount: row.amount,
              principalAmount: allocation.principalAmount,
              interestAmount: allocation.interestAmount,
              extraPrincipal: allocation.extraPrincipal,
              outstandingAfter: null,
              note: row.note,
              source: 'IMPORT',
              status: 'CONFIRMED',
              allocationVerified: row.allocationVerified,
              externalRef: row.reference,
            },
          });
          paymentsCreated += 1;
        }
      }

      return { disbursements, interestPostings, payments: paymentsCreated };
    });

    // Recompute the derived columns from the ledger after an import.
    await resyncDisbursedPrincipal(loan);
    await resyncLoanLedger(loan);

    res.status(201).json({
      message: 'Import committed.',
      imported: result,
      skipped: preview.summary.duplicates,
      reconciliation: preview.reconciliation,
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return res.status(409).json({ error: 'A row with the same bank reference already exists.' });
    }
    console.error('Import commit error:', error);
    res.status(500).json({ error: 'Failed to commit the import.' });
  }
});

// ---- interest-rate history ----------------------------------------------
//
// A rate change is forward-looking: it re-prices projections from its effective
// date and never touches a stored interest posting. The ORIGINAL rate is stored
// as a row too, so setting `Loan.interestRate` to a new value cannot lose the
// rate the loan actually ran on.

app.get('/api/loans/:id/rate-changes', authenticateToken, async (req, res) => {
  try {
    const loan = await findOwnedLoan(req.user.id, req.params.id);
    if (!loan) return loanNotFound(res);

    const rows = await prisma.loanRateChange.findMany({
      where: { loanId: loan.id },
      orderBy: { effectiveDate: 'asc' },
    });

    res.json({
      loanId: loan.id,
      currentRate: decimalToNumber(loan.interestRate),
      count: rows.length,
      rateChanges: rows.map((row) => ({
        id: row.id,
        loanId: row.loanId,
        effectiveDate: row.effectiveDate,
        annualRatePercent: decimalToNumber(row.annualRatePercent),
        note: row.note,
      })),
    });
  } catch (error) {
    console.error('Fetch rate changes error:', error);
    res.status(500).json({ error: 'Failed to fetch the rate history.' });
  }
});

app.post('/api/loans/:id/rate-changes', authenticateToken, async (req, res) => {
  try {
    const loan = await findOwnedLoan(req.user.id, req.params.id);
    if (!loan) return loanNotFound(res);

    const rate = num(req.body?.annualRatePercent);
    const effectiveDate = req.body?.effectiveDate === undefined
      ? null
      : new Date(req.body.effectiveDate);

    if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
      return res.status(400).json({ error: 'annualRatePercent must be between 0 and 100.' });
    }
    if (!effectiveDate || Number.isNaN(effectiveDate.getTime())) {
      return res.status(400).json({ error: 'effectiveDate is not a valid date.' });
    }

    const created = await prisma.loanRateChange.create({
      data: {
        loanId: loan.id,
        effectiveDate,
        annualRatePercent: roundHalfUp(rate, 3),
        note: req.body?.note ? String(req.body.note).slice(0, 500) : null,
      },
    });

    // The loan's current rate is the rate of the LATEST recorded change.
    const rows = await prisma.loanRateChange.findMany({
      where: { loanId: loan.id },
      orderBy: { effectiveDate: 'asc' },
    });
    const latest = rows[rows.length - 1];
    const loan2 = await prisma.loan.update({
      where: { id: loan.id },
      data: { interestRate: decimalToNumber(latest.annualRatePercent) },
    });

    res.status(201).json({
      rateChange: {
        id: created.id,
        loanId: created.loanId,
        effectiveDate: created.effectiveDate,
        annualRatePercent: decimalToNumber(created.annualRatePercent),
        note: created.note,
      },
      currentRate: decimalToNumber(loan2.interestRate),
      count: rows.length,
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return res.status(409).json({ error: 'A rate change already exists for that effective date.' });
    }
    console.error('Create rate change error:', error);
    res.status(500).json({ error: 'Failed to record the rate change.' });
  }
});

// ---- EMI schedule (scheduled / assumed deductions) ----------------------

app.get('/api/loans/:id/emi-schedule', authenticateToken, async (req, res) => {
  try {
    const context = await loadLoanLedgerContext(req.user.id, req.params.id);
    if (!context) return loanNotFound(res);

    const rows = context.emiSchedules.map(serializeScheduleRow);
    const totalScheduled = rows
      .filter((r) => String(r.status).toUpperCase() === 'SCHEDULED')
      .reduce((s, r) => s + toPaise(r.amount), 0);

    res.json({
      loanId: context.loan.id,
      count: rows.length,
      totalScheduled: fromPaise(totalScheduled),
      nextDeduction: serializeScheduleRow(nextScheduledDeduction(context.emiSchedules) || {}) ,
      rows,
    });
  } catch (error) {
    console.error('Fetch EMI schedule error:', error);
    res.status(500).json({ error: 'Failed to fetch the deduction schedule.' });
  }
});

app.post('/api/loans/:id/emi-schedule/generate', authenticateToken, async (req, res) => {
  try {
    const loan = await findOwnedLoan(req.user.id, req.params.id);
    if (!loan) return loanNotFound(res);

    const existing = await prisma.loanEmiSchedule.count({ where: { loanId: loan.id } });
    if (existing > 0 && req.body?.replace !== true) {
      return res.status(409).json({
        error: `This loan already has ${existing} schedule rows. Send replace: true to rebuild the future ones.`,
      });
    }

    const firstDueDate = req.body?.firstDueDate ? new Date(req.body.firstDueDate) : loan.startDate;
    if (!firstDueDate || Number.isNaN(firstDueDate.getTime())) {
      return res.status(400).json({ error: 'A valid firstDueDate is required.' });
    }

    const installments = Number(req.body?.installments);
    const amount = num(req.body?.amount);
    const kind = String(req.body?.kind || 'EMI').toUpperCase();

    if (!Number.isInteger(installments) || installments <= 0 || installments > MAX_PERIODS) {
      return res.status(400).json({ error: `installments must be a whole number between 1 and ${MAX_PERIODS}.` });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'amount must be greater than zero.' });
    }
    if (kind !== 'EMI' && kind !== 'PRE_EMI') {
      return res.status(400).json({ error: 'kind must be EMI or PRE_EMI.' });
    }

    const built = buildEmiSchedule({
      firstDueDate,
      installments,
      amount,
      kind,
      dueDay: loan.emiDay,
      note: req.body?.note ? String(req.body.note).slice(0, 500) : null,
    });

    const created = await prisma.$transaction(async (db) => {
      // Never destroy history: only SCHEDULED rows are replaced.
      await db.loanEmiSchedule.deleteMany({ where: { loanId: loan.id, status: 'SCHEDULED' } });
      const rows = [];
      for (const row of built.rows) {
        rows.push(
          await db.loanEmiSchedule.create({
            data: {
              loanId: loan.id,
              sequence: row.sequence,
              dueDate: row.dueDate,
              amount: row.amount,
              kind: row.kind,
              status: 'SCHEDULED',
              paymentAccountId: loan.paymentAccountId,
              note: row.note,
            },
          })
        );
      }
      return rows;
    });

    res.status(201).json({
      loanId: loan.id,
      count: created.length,
      totalScheduled: built.total,
      rows: created.map(serializeScheduleRow),
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return res.status(409).json({ error: 'That schedule sequence already exists.' });
    }
    console.error('Generate EMI schedule error:', error);
    res.status(500).json({ error: 'Failed to build the deduction schedule.' });
  }
});

app.patch('/api/loans/:id/emi-schedule/:scheduleId', authenticateToken, async (req, res) => {
  try {
    const loan = await findOwnedLoan(req.user.id, req.params.id);
    if (!loan) return loanNotFound(res);

    const row = await prisma.loanEmiSchedule.findFirst({
      where: { id: req.params.scheduleId, loanId: loan.id },
    });
    if (!row) return res.status(404).json({ error: 'Schedule row not found.' });

    if (String(row.status).toUpperCase() !== 'SCHEDULED') {
      return res.status(409).json({
        error: `A ${String(row.status).toLowerCase()} instalment cannot be re-priced; only scheduled rows can.`,
      });
    }

    const amount = num(req.body?.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'amount must be greater than zero.' });
    }

    const updated = await prisma.loanEmiSchedule.update({
      where: { id: row.id },
      data: {
        amount: fromPaise(toPaise(amount)),
        note: req.body?.note === undefined ? row.note : String(req.body.note || '').slice(0, 500) || null,
      },
    });

    res.json({ row: serializeScheduleRow(updated) });
  } catch (error) {
    console.error('Update schedule row error:', error);
    res.status(500).json({ error: 'Failed to update the schedule row.' });
  }
});

app.post('/api/loans/:id/emi-schedule/stop', authenticateToken, async (req, res) => {
  try {
    const loan = await findOwnedLoan(req.user.id, req.params.id);
    if (!loan) return loanNotFound(res);

    let fromDate = null;
    if (req.body?.fromDate !== undefined && req.body.fromDate !== null && req.body.fromDate !== '') {
      fromDate = new Date(req.body.fromDate);
      if (Number.isNaN(fromDate.getTime())) {
        return res.status(400).json({ error: 'fromDate is not a valid date.' });
      }
    }

    const existing = await prisma.loanEmiSchedule.findMany({
      where: { loanId: loan.id },
      orderBy: { sequence: 'asc' },
    });
    const planned = stopSchedule({
      existing,
      fromDate,
      reason: req.body?.reason ? String(req.body.reason).slice(0, 500) : 'Stopped',
    });

    // Only rows that actually changed are written, matched BY ID. Comparing by
    // array position would stop the wrong row whenever the database returns the
    // rows in a different order - including a CONFIRMED row, which must never
    // happen: confirmed instalments are recorded history.
    const plannedById = new Map(planned.map((row) => [row.id, row]));
    const toStop = existing.filter((before) => {
      const after = plannedById.get(before.id);
      return after && before.status !== after.status;
    }).map((before) => plannedById.get(before.id));

    const stopped = await prisma.$transaction(async (db) => {
      let count = 0;
      for (const row of toStop) {
        await db.loanEmiSchedule.update({
          where: { id: row.id },
          data: { status: 'STOPPED', stoppedAt: new Date(), note: row.note },
        });
        count += 1;
      }
      return count;
    });

    res.json({
      message: `Stopped ${stopped} future deduction${stopped === 1 ? '' : 's'}. Recorded history is unchanged.`,
      stopped,
      preserved: existing.filter((r) => String(r.status).toUpperCase() === 'CONFIRMED').length,
    });
  } catch (error) {
    console.error('Stop schedule error:', error);
    res.status(500).json({ error: 'Failed to stop the schedule.' });
  }
});

app.post('/api/loans/:id/emi-schedule/:scheduleId/confirm', authenticateToken, async (req, res) => {
  try {
    const loan = await findOwnedLoan(req.user.id, req.params.id);
    if (!loan) return loanNotFound(res);

    const row = await prisma.loanEmiSchedule.findFirst({
      where: { id: req.params.scheduleId, loanId: loan.id },
    });
    if (!row) return res.status(404).json({ error: 'Schedule row not found.' });

    // The duplicate-posting guard. A row that already has a payment cannot be
    // confirmed again, whatever the client asks for.
    const gate = canConfirmScheduleRow(row);
    if (!gate.ok) return res.status(409).json({ error: gate.reason });

    const amount = req.body?.amount === undefined ? decimalToNumber(row.amount) : num(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Confirmation amount must be greater than zero.' });
    }

    const date = req.body?.date === undefined ? new Date(row.dueDate) : new Date(req.body.date);
    if (Number.isNaN(date.getTime())) {
      return res.status(400).json({ error: 'Confirmation date is not a valid date.' });
    }

    const history = await prisma.loanPayment.findMany({
      where: { loanId: loan.id },
      orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
    });
    const opening = outstandingBalance({ originalPrincipal: loan.originalPrincipal }, history);

    const allocation = computePaymentAllocation({
      openingBalance: opening,
      annualRatePercent: loan.interestRate ?? 0,
      amount,
      kind: 'EMI',
      date,
    });
    if (!allocation.ok) return res.status(400).json({ error: allocation.error });

    const result = await prisma.$transaction(async (db) => {
      const payment = await db.loanPayment.create({
        data: {
          loanId: loan.id,
          date,
          totalAmount: allocation.totalAmount,
          principalAmount: allocation.principalAmount,
          interestAmount: allocation.interestAmount,
          extraPrincipal: allocation.extraPrincipal,
          outstandingAfter: allocation.outstandingAfter,
          note: req.body?.note ? String(req.body.note).slice(0, 500) : `Confirmed instalment #${row.sequence}`,
          source: 'SCHEDULED',
          status: 'CONFIRMED',
          allocationVerified: true,
          scheduledDate: row.dueDate,
        },
      });

      const scheduleRow = await db.loanEmiSchedule.update({
        where: { id: row.id },
        data: { status: 'CONFIRMED', confirmedPaymentId: payment.id },
      });

      return { payment, scheduleRow };
    });

    await resyncLoanLedger(loan);

    res.status(201).json({
      payment: serializePayment(result.payment),
      row: serializeScheduleRow(result.scheduleRow),
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return res.status(409).json({ error: 'This instalment is already confirmed.' });
    }
    console.error('Confirm schedule row error:', error);
    res.status(500).json({ error: 'Failed to confirm the instalment.' });
  }
});

};

module.exports = { registerLoanRoutes };
