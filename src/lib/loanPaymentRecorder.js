'use strict';

const {
  computePaymentAllocation,
  toPaise,
  fromPaise,
  num,
} = require('./loans');
const { canConfirmScheduleRow } = require('./loanLedger');

const LOAN_PAYMENT_KINDS = ['EMI', 'PREPAYMENT', 'PART_PAYMENT', 'ADJUSTMENT'];

/**
 * Recover the opening balance from the first row in an ordered ledger so
 * mid-term imported loans keep their historical anchor across resyncs.
 */
const ledgerAnchorPaise = (loan, orderedPayments) => {
  const first = orderedPayments.length > 0 ? orderedPayments[0] : null;
  if (!first || first.outstandingAfter === null || first.outstandingAfter === undefined) {
    return toPaise(loan.originalPrincipal);
  }
  return (
    toPaise(first.outstandingAfter) +
    toPaise(first.principalAmount) +
    toPaise(first.extraPrincipal)
  );
};

/** Balance immediately BEFORE a payment dated `cutover`, excluding `excludeId`. */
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

/** Recompute `outstandingAfter` on every payment row and `Loan.currentPrincipal`. */
const resyncLoanLedger = async (loan, client) => {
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
 * Shared atomic LoanPayment recorder used by POST /api/loans/:id/payments,
 * POST /api/pending/:id/confirm (target=LOAN), and POST /api/expenses/:id/move-to-loan.
 */
async function recordLoanPayment({
  db,
  loan,
  amount,
  date,
  kind = 'EMI',
  note = null,
  source = 'MANUAL',
  externalRef = null,
  scheduleId = null,
  explicitSplit = null,
  autoMatchSchedule = true,
} = {}) {
  const rawKind = String(kind || 'EMI').toUpperCase();
  if (!LOAN_PAYMENT_KINDS.includes(rawKind)) {
    return {
      status: 400,
      error: `Invalid payment kind. Expected one of: ${LOAN_PAYMENT_KINDS.join(', ')}.`,
    };
  }

  const numericAmount = num(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return { status: 400, error: 'Payment amount must be greater than zero.' };
  }

  const paymentDate = date === undefined ? new Date() : new Date(date);
  if (Number.isNaN(paymentDate.getTime())) {
    return { status: 400, error: 'Payment date is not a valid date.' };
  }

  const normalizedSource = String(source || 'MANUAL').trim().toUpperCase().slice(0, 32) || 'MANUAL';
  const normalizedRef =
    externalRef !== undefined && externalRef !== null && String(externalRef).trim() !== ''
      ? String(externalRef).trim().slice(0, 200)
      : null;

  if (normalizedRef && typeof db.loanPayment?.findFirst === 'function') {
    const duplicate = await db.loanPayment.findFirst({
      where: { loanId: loan.id, externalRef: normalizedRef },
      select: { id: true },
    });
    if (duplicate) {
      return { status: 409, error: 'This loan payment was already recorded.' };
    }
  }

  const cleanNote =
    note === undefined || note === null || String(note).trim() === ''
      ? null
      : String(note).slice(0, 500);

  const history = await db.loanPayment.findMany({
    where: { loanId: loan.id },
    orderBy: [{ date: 'asc' }, { createdAt: 'asc' }],
  });

  const opening = openingBalanceBefore(loan, history, paymentDate);

  const allocation = computePaymentAllocation({
    openingBalance: opening,
    annualRatePercent: loan.interestRate ?? 0,
    amount: numericAmount,
    kind: rawKind === 'ADJUSTMENT' ? 'PREPAYMENT' : rawKind,
    note: cleanNote,
    date: paymentDate,
  });

  if (!allocation.ok) {
    return { status: 400, error: allocation.error };
  }

  let principalAmount = allocation.principalAmount;
  let interestAmount = allocation.interestAmount;
  let extraPrincipal = allocation.extraPrincipal;

  if (explicitSplit) {
    const p = num(explicitSplit.principalAmount);
    const i = num(explicitSplit.interestAmount);
    const e = num(explicitSplit.extraPrincipal);
    if (![p, i, e].every((v) => Number.isFinite(v) && v >= 0)) {
      return { status: 400, error: 'Payment split amounts must be non-negative numbers.' };
    }
    if (toPaise(p) + toPaise(e) > toPaise(opening)) {
      return { status: 400, error: 'Payment would drive the outstanding balance below zero.' };
    }
    if (toPaise(p) + toPaise(i) + toPaise(e) !== toPaise(allocation.totalAmount)) {
      return { status: 400, error: 'The payment split must add up to the total amount.' };
    }
    principalAmount = fromPaise(toPaise(p));
    interestAmount = fromPaise(toPaise(i));
    extraPrincipal = fromPaise(toPaise(e));
  }

  let matchedSchedule = null;
  if (scheduleId && typeof db.loanEmiSchedule?.findFirst === 'function') {
    const row = await db.loanEmiSchedule.findFirst({
      where: { id: scheduleId, loanId: loan.id },
    });
    if (!row) {
      return { status: 404, error: 'Schedule row not found.' };
    }
    const gate = canConfirmScheduleRow(row);
    if (!gate.ok) {
      return { status: 409, error: gate.reason };
    }
    matchedSchedule = row;
  } else if (
    autoMatchSchedule &&
    rawKind === 'EMI' &&
    typeof db.loanEmiSchedule?.findMany === 'function'
  ) {
    const candidates = await db.loanEmiSchedule.findMany({
      where: { loanId: loan.id, status: 'SCHEDULED', confirmedPaymentId: null },
      orderBy: { sequence: 'asc' },
    });
    const payMs = paymentDate.getTime();
    const matches = (candidates || []).filter((row) => {
      if (row.confirmedPaymentId || String(row.status || '').toUpperCase() !== 'SCHEDULED') {
        return false;
      }
      const schedAmt = Number(row.amount);
      if (!Number.isFinite(schedAmt) || schedAmt <= 0) return false;
      const amtDiff = Math.abs(schedAmt - numericAmount);
      const tol = Math.max(5, schedAmt * 0.02);
      if (amtDiff > tol) return false;
      const dueMs = new Date(row.dueDate).getTime();
      if (!Number.isFinite(dueMs)) return false;
      return Math.abs(dueMs - payMs) <= 10 * 86400000;
    });
    if (matches.length === 1) {
      matchedSchedule = matches[0];
    }
  }

  const outstandingAfter = fromPaise(
    Math.max(0, toPaise(opening) - toPaise(principalAmount) - toPaise(extraPrincipal))
  );

  const payment = await db.loanPayment.create({
    data: {
      loanId: loan.id,
      date: paymentDate,
      totalAmount: fromPaise(
        toPaise(principalAmount) + toPaise(interestAmount) + toPaise(extraPrincipal)
      ),
      principalAmount,
      interestAmount,
      extraPrincipal,
      outstandingAfter,
      note: cleanNote,
      source: normalizedSource,
      status: 'CONFIRMED',
      allocationVerified: true,
      externalRef: normalizedRef,
      scheduledDate: matchedSchedule?.dueDate ?? null,
    },
  });

  if (matchedSchedule && typeof db.loanEmiSchedule?.update === 'function') {
    await db.loanEmiSchedule.update({
      where: { id: matchedSchedule.id },
      data: { status: 'CONFIRMED', confirmedPaymentId: payment.id },
    });
  }

  let updatedLoan = await db.loan.update({
    where: { id: loan.id },
    data: {
      currentPrincipal: outstandingAfter,
      ...(loan.startDate ? {} : { startDate: paymentDate }),
    },
  });

  const resynced = await resyncLoanLedger(updatedLoan, db);
  updatedLoan = { ...updatedLoan, currentPrincipal: resynced.currentPrincipal };
  const syncedPayment =
    resynced.payments.find((p) => p.id === payment.id) || payment;

  return {
    status: 201,
    payment: syncedPayment,
    loan: updatedLoan,
    payments: resynced.payments,
    linkedScheduleId: matchedSchedule?.id ?? null,
  };
}

module.exports = {
  LOAN_PAYMENT_KINDS,
  ledgerAnchorPaise,
  openingBalanceBefore,
  resyncLoanLedger,
  recordLoanPayment,
};
