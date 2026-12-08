'use strict';

/**
 * Pure, zero-DB, IST (UTC+05:30) Unified Bill Calendar and 3-Day Proactive
 * Alert planner.
 */

const { isWithin } = require('./dateRange');
const { toCivil, fromCivil, periodKey, startOfAppDay } = require('./schedule');
const { toPaise, fromPaise, projectRecurringOccurrences } = require('./cashflow');
const { escapeHtml } = require('./security');

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const ALERT_LEAD_DAYS = 3;

const formatInr = (amount) =>
  `₹${new Intl.NumberFormat('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(amount || 0))}`;

const sumTransfersPaise = (transfers) =>
  (Array.isArray(transfers) ? transfers : []).reduce(
    (sum, t) => sum + toPaise(t?.amount),
    0
  );

const urgencyFor = (daysUntilDue) => {
  if (daysUntilDue < 0) return 'OVERDUE';
  if (daysUntilDue === 0) return 'DUE_TODAY';
  if (daysUntilDue <= ALERT_LEAD_DAYS) return 'DUE_SOON';
  return 'UPCOMING';
};

/**
 * Merge unpaid CardStatements, SCHEDULED LoanEmiSchedules, and active
 * RecurringRules into a single chronological bill calendar and daily grid.
 */
const buildUpcomingBillsCalendar = ({
  now = new Date(),
  days = 30,
  monthWindow = null,
  includeOverdue = true,
  cardStatements = [],
  scheduledEmis = [],
  recurringRules = [],
} = {}) => {
  const todayStart = startOfAppDay(now);
  if (!todayStart) {
    throw new Error('Invalid now instant.');
  }
  const todayCivil = toCivil(todayStart);

  const safeDays = Number.isInteger(days) && days >= 1 ? days : 30;
  const windowStart = monthWindow ? monthWindow.start : todayStart;
  const windowEnd = monthWindow
    ? monthWindow.end
    : fromCivil(todayCivil.year, todayCivil.monthIndex, todayCivil.day + safeDays);

  const mainWindow = { start: windowStart, end: windowEnd };
  const overdueEnabled = Boolean(includeOverdue && !monthWindow);
  const overdueCutoff = fromCivil(
    todayCivil.year,
    todayCivil.monthIndex,
    todayCivil.day - 30
  );

  const isIncludedInstant = (instant) => {
    if (isWithin(mainWindow, instant)) return true;
    if (!overdueEnabled) return false;
    const ms = new Date(instant).getTime();
    return ms >= overdueCutoff.getTime() && ms < todayStart.getTime();
  };

  const daysUntil = (dueInstant) => {
    const dueDayStart = startOfAppDay(dueInstant);
    return Math.round((dueDayStart.getTime() - todayStart.getTime()) / MS_PER_DAY);
  };

  const rawBills = [];

  for (const stmt of Array.isArray(cardStatements) ? cardStatements : []) {
    if (!stmt || !stmt.dueDate) continue;
    const due = new Date(stmt.dueDate);
    if (Number.isNaN(due.getTime()) || !isIncludedInstant(due)) continue;

    const totalPaise = toPaise(stmt.amount);
    const paidPaise = sumTransfersPaise(stmt.transfers);
    const remainingPaise = Math.max(0, totalPaise - paidPaise);
    if (remainingPaise <= 0) continue;

    const daysUntilDue = daysUntil(due);
    const cardName = stmt.account?.name || 'Credit Card';
    const cardLabel = stmt.account?.last4
      ? `${cardName} (••${stmt.account.last4})`
      : cardName;

    rawBills.push({
      id: `stmt_${stmt.id}`,
      sourceId: stmt.id,
      sourceType: 'CARD_STATEMENT',
      entryType: 'CARD_SETTLEMENT',
      dueDate: periodKey(due),
      daysUntilDue,
      urgency: urgencyFor(daysUntilDue),
      title: `${cardLabel} Statement Due`,
      subtitle: stmt.account?.institution || null,
      amountPaise: remainingPaise,
      totalAmountPaise: totalPaise,
      paidAmountPaise: paidPaise,
      accountId: stmt.account?.id || null,
    });
  }

  for (const emi of Array.isArray(scheduledEmis) ? scheduledEmis : []) {
    if (!emi || emi.status !== 'SCHEDULED' || !emi.dueDate) continue;
    const due = new Date(emi.dueDate);
    if (Number.isNaN(due.getTime()) || !isIncludedInstant(due)) continue;

    const amountPaise = toPaise(emi.amount);
    if (amountPaise <= 0) continue;

    const daysUntilDue = daysUntil(due);
    const kindLabel = emi.kind === 'PRE_EMI' ? 'Pre-EMI' : 'EMI';
    const loanName = emi.loan?.name || 'Loan';

    rawBills.push({
      id: `emi_${emi.id}`,
      sourceId: emi.id,
      sourceType: 'LOAN_EMI',
      entryType: 'LOAN_EMI',
      dueDate: periodKey(due),
      daysUntilDue,
      urgency: urgencyFor(daysUntilDue),
      title: `${loanName} ${kindLabel}`,
      subtitle: emi.loan?.lender || null,
      amountPaise,
      loanId: emi.loan?.id || null,
      sequence: emi.sequence ?? null,
    });
  }

  for (const rule of Array.isArray(recurringRules) ? recurringRules : []) {
    const occs = projectRecurringOccurrences(rule, windowStart, windowEnd);
    const entryType = rule?.category?.type === 'SAVINGS' ? 'SAVINGS' : 'EXPENSE';

    for (const occ of occs) {
      const daysUntilDue = daysUntil(occ.date);
      rawBills.push({
        id: `rec_${rule.id}_${occ.dateKey}`,
        sourceId: rule.id,
        sourceType: 'RECURRING_RULE',
        entryType,
        dueDate: occ.dateKey,
        daysUntilDue,
        urgency: urgencyFor(daysUntilDue),
        title: rule.description || 'Recurring Bill',
        subtitle: rule.category?.name || null,
        amountPaise: occ.amountPaise,
        frequency: rule.frequency,
        categoryId: rule.category?.id || null,
      });
    }
  }

  rawBills.sort((a, b) => {
    if (a.dueDate !== b.dueDate) return a.dueDate < b.dueDate ? -1 : 1;
    if (b.amountPaise !== a.amountPaise) return b.amountPaise - a.amountPaise;
    return String(a.id).localeCompare(String(b.id));
  });

  const byDateMap = new Map();
  let totalDuePaise = 0;
  let overdueTotalPaise = 0;
  let overdueCount = 0;
  let dueWithin3DaysTotalPaise = 0;
  let dueWithin3DaysCount = 0;
  let dueWithin7DaysTotalPaise = 0;

  const bySource = {
    CARD_STATEMENT: { count: 0, amountPaise: 0 },
    LOAN_EMI: { count: 0, amountPaise: 0 },
    RECURRING_RULE: { count: 0, amountPaise: 0 },
  };

  const bills = rawBills.map((b) => {
    const amount = fromPaise(b.amountPaise);
    const formatted = {
      id: b.id,
      sourceId: b.sourceId,
      sourceType: b.sourceType,
      entryType: b.entryType,
      dueDate: b.dueDate,
      daysUntilDue: b.daysUntilDue,
      urgency: b.urgency,
      title: b.title,
      subtitle: b.subtitle,
      amount,
      ...(b.totalAmountPaise !== undefined && {
        totalAmount: fromPaise(b.totalAmountPaise),
        paidAmount: fromPaise(b.paidAmountPaise),
      }),
      ...(b.accountId ? { accountId: b.accountId } : {}),
      ...(b.loanId ? { loanId: b.loanId } : {}),
      ...(b.sequence !== undefined && b.sequence !== null ? { sequence: b.sequence } : {}),
      ...(b.frequency ? { frequency: b.frequency } : {}),
      ...(b.categoryId ? { categoryId: b.categoryId } : {}),
    };

    totalDuePaise += b.amountPaise;
    if (b.daysUntilDue < 0) {
      overdueTotalPaise += b.amountPaise;
      overdueCount += 1;
    } else {
      if (b.daysUntilDue <= 3) {
        dueWithin3DaysTotalPaise += b.amountPaise;
        dueWithin3DaysCount += 1;
      }
      if (b.daysUntilDue <= 7) {
        dueWithin7DaysTotalPaise += b.amountPaise;
      }
    }

    const srcBucket = bySource[b.sourceType];
    if (srcBucket) {
      srcBucket.count += 1;
      srcBucket.amountPaise += b.amountPaise;
    }

    const dayBucket = byDateMap.get(b.dueDate) || {
      date: b.dueDate,
      totalPaise: 0,
      count: 0,
      hasAlert: false,
      bills: [],
    };
    dayBucket.totalPaise += b.amountPaise;
    dayBucket.count += 1;
    if (
      b.urgency === 'OVERDUE' ||
      b.urgency === 'DUE_TODAY' ||
      b.urgency === 'DUE_SOON'
    ) {
      dayBucket.hasAlert = true;
    }
    dayBucket.bills.push(formatted);
    byDateMap.set(b.dueDate, dayBucket);

    return formatted;
  });

  const calendarByDate = [...byDateMap.values()]
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    .map((d) => ({
      date: d.date,
      totalAmount: fromPaise(d.totalPaise),
      count: d.count,
      hasAlert: d.hasAlert,
      bills: d.bills,
    }));

  return {
    asOf: new Date(now).toISOString(),
    startDate: periodKey(windowStart),
    endDate: periodKey(new Date(windowEnd.getTime() - 1)),
    days: monthWindow ? null : safeDays,
    month: monthWindow?.label || null,
    summary: {
      totalDue: fromPaise(totalDuePaise),
      overdueTotal: fromPaise(overdueTotalPaise),
      dueWithin3DaysTotal: fromPaise(dueWithin3DaysTotalPaise),
      dueWithin7DaysTotal: fromPaise(dueWithin7DaysTotalPaise),
      totalCount: bills.length,
      overdueCount,
      dueWithin3DaysCount,
      bySource: {
        CARD_STATEMENT: {
          count: bySource.CARD_STATEMENT.count,
          amount: fromPaise(bySource.CARD_STATEMENT.amountPaise),
        },
        LOAN_EMI: {
          count: bySource.LOAN_EMI.count,
          amount: fromPaise(bySource.LOAN_EMI.amountPaise),
        },
        RECURRING_RULE: {
          count: bySource.RECURRING_RULE.count,
          amount: fromPaise(bySource.RECURRING_RULE.amountPaise),
        },
      },
    },
    bills,
    calendarByDate,
  };
};

/**
 * Filter normalized bills down to unpaid CardStatements and SCHEDULED Loan EMIs
 * whose due date is exactly `leadDays` away.
 */
const selectBillsDueForAlert = (bills = [], { leadDays = ALERT_LEAD_DAYS } = {}) =>
  (Array.isArray(bills) ? bills : []).filter(
    (b) =>
      b &&
      (b.sourceType === 'CARD_STATEMENT' || b.sourceType === 'LOAN_EMI') &&
      b.daysUntilDue === leadDays &&
      Number(b.amount) > 0
  );

/**
 * Build an HTML-escaped reminder email for bills due in `leadDays` days.
 */
const buildBillAlertEmail = ({ user, bills = [], leadDays = ALERT_LEAD_DAYS } = {}) => {
  const safeName = escapeHtml(user?.name || 'there');
  const count = bills.length;
  const totalPaise = bills.reduce((sum, b) => sum + toPaise(b?.amount), 0);
  const totalFormatted = formatInr(fromPaise(totalPaise));

  const subject =
    count === 1
      ? `Reminder: ${bills[0].title} (${formatInr(bills[0].amount)}) due in ${leadDays} days`
      : `Reminder: ${count} upcoming bills (${totalFormatted}) due in ${leadDays} days`;

  const rowsHtml = bills
    .map((bill) => {
      const safeTitle = escapeHtml(bill.title);
      const safeSubtitle = bill.subtitle ? ` (${escapeHtml(bill.subtitle)})` : '';
      const safeType = escapeHtml(
        bill.sourceType === 'CARD_STATEMENT' ? 'Credit Card Bill' : 'Loan EMI'
      );
      const safeDate = escapeHtml(bill.dueDate);
      const safeAmt = escapeHtml(formatInr(bill.amount));
      return (
        `<tr>` +
        `<td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${safeTitle}${safeSubtitle}</td>` +
        `<td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${safeType}</td>` +
        `<td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;">${safeDate}</td>` +
        `<td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;text-align:right;font-weight:600;">${safeAmt}</td>` +
        `</tr>`
      );
    })
    .join('');

  const html =
    `<div style="font-family:system-ui,-apple-system,sans-serif;color:#111827;max-width:600px;">` +
    `<p>Hi ${safeName},</p>` +
    `<p>You have <strong>${count}</strong> upcoming ${count === 1 ? 'bill' : 'bills'} due in <strong>${leadDays} days</strong> totaling <strong>${escapeHtml(totalFormatted)}</strong>:</p>` +
    `<table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px;">` +
    `<thead><tr style="background:#f3f4f6;text-align:left;">` +
    `<th style="padding:8px 12px;">Bill</th>` +
    `<th style="padding:8px 12px;">Type</th>` +
    `<th style="padding:8px 12px;">Due Date</th>` +
    `<th style="padding:8px 12px;text-align:right;">Amount</th>` +
    `</tr></thead>` +
    `<tbody>${rowsHtml}</tbody>` +
    `</table>` +
    `<p style="color:#6b7280;font-size:12px;">Sent by Expense Tracker Proactive Bill Alerts.</p>` +
    `</div>`;

  const linesText = bills.map(
    (b) =>
      `- ${b.title}${b.subtitle ? ` (${b.subtitle})` : ''}: ${formatInr(b.amount)} due ${b.dueDate}`
  );
  const text =
    `Hi ${user?.name || 'there'},\n\n` +
    `You have ${count} upcoming ${count === 1 ? 'bill' : 'bills'} due in ${leadDays} days totaling ${totalFormatted}:\n` +
    `${linesText.join('\n')}\n\n` +
    `Sent by Expense Tracker Proactive Bill Alerts.`;

  return {
    to: user?.email,
    subject,
    html,
    text,
  };
};

module.exports = {
  ALERT_LEAD_DAYS,
  buildUpcomingBillsCalendar,
  selectBillsDueForAlert,
  buildBillAlertEmail,
};
