'use strict';

const { monthRange } = require('../lib/dateRange');
const { toCivil, fromCivil, periodKey, startOfAppDay } = require('../lib/schedule');
const {
  ALERT_LEAD_DAYS,
  buildUpcomingBillsCalendar,
  selectBillsDueForAlert,
  buildBillAlertEmail,
} = require('../lib/bills');

const parseBillsDays = (raw) => {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: 30 };
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    return { ok: false, error: 'days must be an integer between 1 and 180.' };
  }
  const value = Number.parseInt(str, 10);
  if (!Number.isInteger(value) || value < 1 || value > 180) {
    return { ok: false, error: 'days must be an integer between 1 and 180.' };
  }
  return { ok: true, value };
};

const registerBillRoutes = (app, { prisma, authenticateToken, transporter, getNow }) => {
  // ==========================================
  // 15. UNIFIED BILL CALENDAR & 3-DAY ALERTS
  // ==========================================

  app.get('/api/bills/upcoming', authenticateToken, async (req, res) => {
    try {
      const now = typeof getNow === 'function' ? getNow() : new Date();
      const { month, days: rawDays, includeOverdue: rawIncludeOverdue } = req.query || {};

      let monthWindow = null;
      if (month !== undefined && month !== null && month !== '') {
        monthWindow = monthRange(month);
        if (!monthWindow) {
          return res.status(400).json({ error: 'Invalid month. Expected YYYY-MM.' });
        }
      }

      const parsedDays = parseBillsDays(rawDays);
      if (!parsedDays.ok) {
        return res.status(400).json({ error: parsedDays.error });
      }
      const days = parsedDays.value;
      const includeOverdue = rawIncludeOverdue !== 'false';

      const todayStart = startOfAppDay(now);
      const todayCivil = toCivil(todayStart);
      const windowStart = monthWindow ? monthWindow.start : todayStart;
      const windowEnd = monthWindow
        ? monthWindow.end
        : fromCivil(todayCivil.year, todayCivil.monthIndex, todayCivil.day + days);
      const overdueCutoff = fromCivil(
        todayCivil.year,
        todayCivil.monthIndex,
        todayCivil.day - 30
      );
      const queryStart =
        includeOverdue && !monthWindow && overdueCutoff.getTime() < windowStart.getTime()
          ? overdueCutoff
          : windowStart;

      const [cardStatements, scheduledEmis, recurringRules] = await Promise.all([
        prisma.cardStatement.findMany({
          where: {
            userId: req.user.id,
            dueDate: { gte: queryStart, lt: windowEnd },
          },
          include: {
            account: {
              select: { id: true, name: true, last4: true, institution: true },
            },
            transfers: {
              where: { status: 'CONFIRMED' },
              select: { amount: true },
            },
          },
          orderBy: { dueDate: 'asc' },
        }),
        prisma.loanEmiSchedule.findMany({
          where: {
            status: 'SCHEDULED',
            dueDate: { gte: queryStart, lt: windowEnd },
            loan: { userId: req.user.id, isActive: true },
          },
          include: {
            loan: {
              select: { id: true, name: true, lender: true, loanType: true },
            },
          },
          orderBy: { dueDate: 'asc' },
        }),
        prisma.recurringRule.findMany({
          where: {
            userId: req.user.id,
            isActive: true,
          },
          include: {
            category: {
              select: { id: true, name: true, type: true, icon: true, color: true },
            },
          },
        }),
      ]);

      const calendar = buildUpcomingBillsCalendar({
        now,
        days,
        monthWindow,
        includeOverdue,
        cardStatements,
        scheduledEmis,
        recurringRules,
      });

      res.json(calendar);
    } catch (error) {
      console.error('Upcoming bills error:', error);
      res.status(500).json({ error: 'Failed to load upcoming bills.' });
    }
  });

  const processUpcomingBillAlerts = async ({
    now,
    leadDays = ALERT_LEAD_DAYS,
    skipConfigCheck = false,
  } = {}) => {
    if (
      !skipConfigCheck &&
      (!transporter || !process.env.EMAIL_USER || !process.env.EMAIL_APP_PASSWORD)
    ) {
      console.info('Skipping proactive bill alerts: email credentials not configured.');
      return {
        skipped: true,
        reason: 'email_not_configured',
        usersNotified: 0,
        billsNotified: 0,
        errors: [],
      };
    }

    const runNow = now || (typeof getNow === 'function' ? getNow() : new Date());
    const todayStart = startOfAppDay(runNow);
    const todayCivil = toCivil(todayStart);
    const targetStart = fromCivil(
      todayCivil.year,
      todayCivil.monthIndex,
      todayCivil.day + leadDays
    );
    const targetEnd = fromCivil(
      todayCivil.year,
      todayCivil.monthIndex,
      todayCivil.day + leadDays + 1
    );

    const [dueStatements, dueEmis] = await Promise.all([
      prisma.cardStatement.findMany({
        where: {
          dueDate: { gte: targetStart, lt: targetEnd },
        },
        include: {
          user: { select: { id: true, email: true, name: true } },
          account: { select: { id: true, name: true, last4: true, institution: true } },
          transfers: {
            where: { status: 'CONFIRMED' },
            select: { amount: true },
          },
        },
      }),
      prisma.loanEmiSchedule.findMany({
        where: {
          status: 'SCHEDULED',
          dueDate: { gte: targetStart, lt: targetEnd },
          loan: { isActive: true },
        },
        include: {
          loan: {
            select: {
              id: true,
              name: true,
              lender: true,
              loanType: true,
              userId: true,
              user: { select: { id: true, email: true, name: true } },
            },
          },
        },
      }),
    ]);

    const byUser = new Map();
    const ensureBucket = (userId, user) => {
      if (!userId) return null;
      let bucket = byUser.get(userId);
      if (!bucket) {
        bucket = { user: user || null, statements: [], emis: [] };
        byUser.set(userId, bucket);
      } else if (!bucket.user && user) {
        bucket.user = user;
      }
      return bucket;
    };

    for (const stmt of dueStatements) {
      const uid = stmt.userId || stmt.user?.id;
      const bucket = ensureBucket(uid, stmt.user);
      if (bucket) bucket.statements.push(stmt);
    }

    for (const emi of dueEmis) {
      const uid = emi.loan?.userId || emi.loan?.user?.id;
      const bucket = ensureBucket(uid, emi.loan?.user);
      if (bucket) bucket.emis.push(emi);
    }

    let usersNotified = 0;
    let billsNotified = 0;
    const errors = [];

    for (const [userId, bucket] of byUser.entries()) {
      const calendar = buildUpcomingBillsCalendar({
        now: runNow,
        days: leadDays + 1,
        includeOverdue: false,
        cardStatements: bucket.statements,
        scheduledEmis: bucket.emis,
        recurringRules: [],
      });

      const alertBills = selectBillsDueForAlert(calendar.bills, { leadDays });
      if (alertBills.length === 0 || !bucket.user?.email) continue;

      const email = buildBillAlertEmail({
        user: bucket.user,
        bills: alertBills,
        leadDays,
      });

      try {
        await transporter.sendMail({
          from: `"Expense Tracker" <${process.env.EMAIL_USER || 'noreply@expensetracker.local'}>`,
          to: email.to,
          subject: email.subject,
          html: email.html,
          text: email.text,
        });
        usersNotified += 1;
        billsNotified += alertBills.length;
      } catch (err) {
        console.error(`Failed to send bill alert for user ${userId}:`, err.message);
        errors.push({ userId, message: err.message });
      }
    }

    return {
      skipped: false,
      targetDate: periodKey(targetStart),
      usersNotified,
      billsNotified,
      errors,
    };
  };

  return { processUpcomingBillAlerts };
};

module.exports = { registerBillRoutes, parseBillsDays };
