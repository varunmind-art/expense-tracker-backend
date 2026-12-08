'use strict';

/**
 * Step 7 — Privacy-First Conversational AI Finance Copilot ("Ask Your Money").
 *
 * Uses strict server-side tool selection & deterministic execution against
 * pre-fetched user-scoped Prisma records (never raw LLM SQL, never raw PII).
 */

const { toPaise, fromPaise } = require('./cashflow');
const { personalExpensePaise } = require('./splitsAndTags');
const { prepaymentSavings } = require('./loans');
const { toCivil, fromCivil } = require('./schedule');
const { monthRangeForInstant, appLocalDateString } = require('./dateRange');

const PII_KEYS = new Set([
  'email',
  'password',
  'accountNumber',
  'last4',
  'folioNumber',
  'phone',
  'upiTransactionId',
  'externalRef',
  'gmailRefreshToken',
]);

const formatInr = (val) => {
  const num = Number(val || 0);
  if (!Number.isFinite(num)) return '₹0';
  return `₹${Math.abs(num).toLocaleString('en-IN', {
    minimumFractionDigits: num % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
};

/**
 * Recursively redacts sensitive PII fields before any optional external LLM prose polish.
 */
const redactPii = (value) => {
  if (Array.isArray(value)) return value.map(redactPii);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (PII_KEYS.has(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactPii(v);
    }
  }
  return out;
};

/**
 * Parses Indian rupee expressions such as "₹2,00,000", "2.5 lakh", "50k", "1 cr".
 */
const parseIndianAmountToken = (text) => {
  if (typeof text !== 'string' || !text.trim()) return null;

  const croreRe = /(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(?:cr|crore|crores)\b/i;
  const crMatch = croreRe.exec(text);
  if (crMatch) return Math.round(Number(crMatch[1]) * 10000000);

  const lakhRe = /(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(?:lakh|lakhs|lac|lacs|l)\b/i;
  const lMatch = lakhRe.exec(text);
  if (lMatch) return Math.round(Number(lMatch[1]) * 100000);

  const kRe = /(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*k\b/i;
  const kMatch = kRe.exec(text);
  if (kMatch) return Math.round(Number(kMatch[1]) * 1000);

  // Explicit currency prefix or 4+ digit plain number (avoid matching years 2024..2027)
  const currencyRe = /(?:₹|rs\.?|inr)\s*([0-9][0-9,]*(?:\.\d{1,2})?)/i;
  const cMatch = currencyRe.exec(text);
  if (cMatch) {
    const n = Number(cMatch[1].replace(/,/g, ''));
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  const plainRe = /\b([0-9][0-9,]{3,}(?:\.\d{1,2})?)\b/g;
  let m;
  while ((m = plainRe.exec(text)) !== null) {
    const raw = m[1].replace(/,/g, '');
    const n = Number(raw);
    // Skip calendar years unless comma-formatted
    if (!m[1].includes(',') && n >= 1990 && n <= 2035) continue;
    if (Number.isFinite(n) && n > 0) return n;
  }

  return null;
};

const MONTH_NAME_MAP = {
  january: 0,
  jan: 0,
  february: 1,
  feb: 1,
  march: 2,
  mar: 2,
  april: 3,
  apr: 3,
  may: 4,
  june: 5,
  jun: 5,
  july: 6,
  jul: 6,
  august: 7,
  aug: 7,
  september: 8,
  sep: 8,
  sept: 8,
  october: 9,
  oct: 9,
  november: 10,
  nov: 10,
  december: 11,
  dec: 11,
};

const quarterWindow = (year, q) => {
  const startMonth = (q - 1) * 3;
  const start = fromCivil(year, startMonth, 1);
  const end = fromCivil(startMonth + 3 >= 12 ? year + 1 : year, (startMonth + 3) % 12, 1);
  return { label: `Q${q} ${year}`, start, end };
};

const resolveMonthByName = (nameLower, now) => {
  const nowCivil = toCivil(new Date(now));
  const mIdx = MONTH_NAME_MAP[nameLower];
  if (mIdx === undefined) return null;
  const year = mIdx > nowCivil.monthIndex ? nowCivil.year - 1 : nowCivil.year;
  const range = monthRangeForInstant(fromCivil(year, mIdx, 1));
  return {
    label: range.label,
    start: range.start,
    end: range.end,
  };
};

const extractFilterKeyword = (question) => {
  const q = question.toLowerCase();
  const knownFilters = [
    ['food delivery', ['food', 'dining', 'swiggy', 'zomato']],
    ['swiggy', ['swiggy']],
    ['zomato', ['zomato']],
    ['groceries', ['grocer', 'blinkit', 'zepto', 'bigbasket', 'dmart']],
    ['dining', ['food', 'dining', 'restaurant', 'cafe', 'swiggy', 'zomato']],
    ['food', ['food', 'dining', 'swiggy', 'zomato']],
    ['transport', ['transport', 'uber', 'ola', 'fuel', 'petrol', 'cab', 'travel']],
    ['travel', ['travel', 'flight', 'indigo', 'hotel', 'irctc', 'trip']],
    ['shopping', ['shopping', 'amazon', 'flipkart', 'myntra']],
    ['utilities', ['utilities', 'bill', 'electricity', 'recharge', 'broadband']],
    ['entertainment', ['entertainment', 'netflix', 'spotify', 'movie']],
    ['healthcare', ['health', 'medical', 'pharmacy', 'hospital']],
  ];
  for (const [phrase, terms] of knownFilters) {
    if (q.includes(phrase)) {
      return { phrase, terms };
    }
  }
  return null;
};

/**
 * Classifies a natural-language question into one of the strict predefined tools.
 */
const classifyIntent = (question, now = new Date()) => {
  const raw = String(question || '').trim();
  const q = raw.toLowerCase();
  const nowCivil = toCivil(new Date(now));

  // 1. Loan Prepayment Simulator
  if (
    /prepay|prepayment|lump\s*sum|extra\s*emi|interest.*sav|tenure.*sav|pay\s*off.*loan/.test(q) ||
    (/\bloan\b/.test(q) && parseIndianAmountToken(raw) !== null)
  ) {
    const amount = parseIndianAmountToken(raw) || 100000;
    const isMonthly = /\b(?:every\s+month|per\s+month|monthly|\/mo)\b/.test(q);
    const keepEmi = !/\breduce\s+(?:my\s+)?emi\b/i.test(q);
    return {
      tool: 'simulate_loan_prepayment',
      params: {
        extraAmount: isMonthly ? 0 : amount,
        monthlyExtra: isMonthly ? amount : 0,
        keepEmi,
      },
    };
  }

  // 2. Period Comparison (e.g. "Q3 vs Q4", "October vs November", "this month vs last month")
  const qMatches = [...q.matchAll(/\bq([1-4])(?:\s*(\d{4}))?\b/g)];
  if (qMatches.length >= 2) {
    const yA = qMatches[0][2] ? Number(qMatches[0][2]) : nowCivil.year;
    const yB = qMatches[1][2] ? Number(qMatches[1][2]) : nowCivil.year;
    return {
      tool: 'compare_periods',
      params: {
        periodA: quarterWindow(yA, Number(qMatches[0][1])),
        periodB: quarterWindow(yB, Number(qMatches[1][1])),
        filter: extractFilterKeyword(raw),
      },
    };
  }

  const monthRegex = new RegExp(`\\b(${Object.keys(MONTH_NAME_MAP).join('|')})\\b`, 'gi');
  const monthMatches = [...q.matchAll(monthRegex)].map((m) => m[1].toLowerCase());
  const uniqueMonthNames = [...new Set(monthMatches)];

  if (uniqueMonthNames.length >= 2 || /\bvs\b|\bversus\b|\bcompare\b/.test(q)) {
    let periodA;
    let periodB;
    if (uniqueMonthNames.length >= 2) {
      periodA = resolveMonthByName(uniqueMonthNames[0], now);
      periodB = resolveMonthByName(uniqueMonthNames[1], now);
    } else {
      const curRange = monthRangeForInstant(now);
      const prevRange = monthRangeForInstant(new Date(curRange.start.getTime() - 1000));
      periodA = { label: prevRange.label, start: prevRange.start, end: prevRange.end };
      periodB = { label: curRange.label, start: curRange.start, end: curRange.end };
    }
    return {
      tool: 'compare_periods',
      params: {
        periodA,
        periodB,
        filter: extractFilterKeyword(raw),
      },
    };
  }

  // 3. Spending Anomaly / Spike Explanation
  if (/why.*(?:high|higher|more|spike|jump|expensive|increase)|what\s+happened|spike|unusual/.test(q)) {
    let target;
    if (uniqueMonthNames.length >= 1) {
      target = resolveMonthByName(uniqueMonthNames[0], now);
    } else if (/last\s+month/.test(q)) {
      const curRange = monthRangeForInstant(now);
      const prevRange = monthRangeForInstant(new Date(curRange.start.getTime() - 1000));
      target = { label: prevRange.label, start: prevRange.start, end: prevRange.end };
    } else {
      const curRange = monthRangeForInstant(now);
      target = { label: curRange.label, start: curRange.start, end: curRange.end };
    }
    return {
      tool: 'explain_spike',
      params: { target },
    };
  }

  // 4. Net Worth & Assets
  if (/net\s*worth|assets?|mutual\s*fund|portfolio|wealth|liabilit|epf|ppf/.test(q)) {
    return {
      tool: 'net_worth',
      params: {},
    };
  }

  // 5. Cashflow & Upcoming Bills
  if (/safe\s*to\s*spend|runway|upcoming\s+bill|bill\s+due|emi\s+due|card\s+due|cash\s*flow|afford/.test(q)) {
    return {
      tool: 'cashflow_bills',
      params: {},
    };
  }

  // 6. General Spending Summary (single quarter, single month, or current month)
  let period;
  if (qMatches.length === 1) {
    const yr = qMatches[0][2] ? Number(qMatches[0][2]) : nowCivil.year;
    period = quarterWindow(yr, Number(qMatches[0][1]));
  } else if (uniqueMonthNames.length >= 1) {
    period = resolveMonthByName(uniqueMonthNames[0], now);
  } else if (/last\s+month/.test(q)) {
    const curRange = monthRangeForInstant(now);
    const prevRange = monthRangeForInstant(new Date(curRange.start.getTime() - 1000));
    period = { label: prevRange.label, start: prevRange.start, end: prevRange.end };
  } else {
    const curRange = monthRangeForInstant(now);
    period = { label: curRange.label, start: curRange.start, end: curRange.end };
  }

  return {
    tool: 'spending_summary',
    params: {
      period,
      filter: extractFilterKeyword(raw),
    },
  };
};

const matchesKeywordFilter = (expense, filter) => {
  if (!filter || !Array.isArray(filter.terms)) return true;
  const hay = [
    expense.merchant || '',
    expense.note || '',
    expense.category?.name || '',
  ]
    .join(' ')
    .toLowerCase();
  return filter.terms.some((term) => hay.includes(term));
};

const filterByWindow = (expenses, window) => {
  if (!window) return [];
  const startMs = new Date(window.start).getTime();
  const endMs = new Date(window.end).getTime();
  return (expenses || []).filter((e) => {
    if (!e || (e.type && e.type !== 'EXPENSE')) return false;
    const t = new Date(e.date).getTime();
    return Number.isFinite(t) && t >= startMs && t < endMs;
  });
};

const sumExpensesPaise = (expenses, filter = null) => {
  let totalPaise = 0;
  let count = 0;
  for (const e of expenses || []) {
    if (filter && !matchesKeywordFilter(e, filter)) continue;
    const share = personalExpensePaise(e);
    if (share > 0) {
      totalPaise += share;
      count += 1;
    }
  }
  return { totalPaise, count };
};

const runComparePeriodsTool = ({ expenses = [], params }) => {
  const { periodA, periodB, filter } = params;
  const rowsA = filterByWindow(expenses, periodA);
  const rowsB = filterByWindow(expenses, periodB);

  const sumA = sumExpensesPaise(rowsA, filter);
  const sumB = sumExpensesPaise(rowsB, filter);

  const diffPaise = sumB.totalPaise - sumA.totalPaise;
  const pctChange =
    sumA.totalPaise > 0 ? Math.round((diffPaise / sumA.totalPaise) * 1000) / 10 : null;

  const subject = filter ? filter.phrase : 'total spending';
  const aVal = fromPaise(sumA.totalPaise);
  const bVal = fromPaise(sumB.totalPaise);
  const absDiff = fromPaise(Math.abs(diffPaise));
  const directionWord = diffPaise > 0 ? 'higher' : diffPaise < 0 ? 'lower' : 'unchanged';

  const answer =
    `For **${subject}**, you spent **${formatInr(aVal)}** in **${periodA.label}** (${sumA.count} txns) ` +
    `compared to **${formatInr(bVal)}** in **${periodB.label}** (${sumB.count} txns) — ` +
    (diffPaise === 0
      ? `**unchanged** overall.`
      : `**${formatInr(absDiff)} ${directionWord}**${pctChange !== null ? ` (${pctChange > 0 ? '+' : ''}${pctChange}%)` : ''}.`);

  return {
    toolUsed: 'compare_periods',
    answer,
    metrics: [
      { label: periodA.label, value: formatInr(aVal) },
      { label: periodB.label, value: formatInr(bVal) },
      {
        label: 'Change',
        value: `${diffPaise >= 0 ? '+' : '-'}${formatInr(absDiff)}${pctChange !== null ? ` (${pctChange > 0 ? '+' : ''}${pctChange}%)` : ''}`,
      },
    ],
    table: {
      columns: ['Period', 'Spend', 'Transactions'],
      rows: [
        [periodA.label, formatInr(aVal), String(sumA.count)],
        [periodB.label, formatInr(bVal), String(sumB.count)],
      ],
    },
    followUps: [
      `Why was ${periodB.label} higher than average?`,
      `What is my Safe-to-Spend right now?`,
    ],
  };
};

const runExplainSpikeTool = ({ expenses = [], params }) => {
  const { target } = params;
  const targetRows = filterByWindow(expenses, target);
  const targetTotalPaise = sumExpensesPaise(targetRows).totalPaise;

  // Baseline: trailing 6 months immediately before target.start
  const baselineEndMs = new Date(target.start).getTime();
  const baselineStartAnchor = fromCivil(
    toCivil(new Date(target.start)).year,
    toCivil(new Date(target.start)).monthIndex - 6,
    1
  );
  const baselineStartMs = baselineStartAnchor.getTime();

  const baselineByMonth = new Map();
  const baselineByCat = new Map();

  for (const e of expenses || []) {
    if (!e || (e.type && e.type !== 'EXPENSE')) continue;
    const ms = new Date(e.date).getTime();
    if (!Number.isFinite(ms) || ms < baselineStartMs || ms >= baselineEndMs) continue;
    const share = personalExpensePaise(e);
    if (share <= 0) continue;

    const mLabel = monthRangeForInstant(new Date(ms)).label;
    baselineByMonth.set(mLabel, (baselineByMonth.get(mLabel) || 0) + share);

    const catName = e.category?.name || 'Other';
    baselineByCat.set(catName, (baselineByCat.get(catName) || 0) + share);
  }

  const activeBaselineMonths = Math.max(1, baselineByMonth.size);
  let baselineSumPaise = 0;
  for (const v of baselineByMonth.values()) baselineSumPaise += v;
  const avgMonthlyPaise = Math.round(baselineSumPaise / activeBaselineMonths);

  const targetByCat = new Map();
  const targetByMerchant = new Map();
  for (const e of targetRows) {
    const share = personalExpensePaise(e);
    if (share <= 0) continue;
    const catName = e.category?.name || 'Other';
    targetByCat.set(catName, (targetByCat.get(catName) || 0) + share);
    const merch = e.merchant || e.note || 'Unlabeled';
    targetByMerchant.set(merch, (targetByMerchant.get(merch) || 0) + share);
  }

  const catDrivers = [...targetByCat.entries()]
    .map(([category, paise]) => {
      const catAvg = Math.round((baselineByCat.get(category) || 0) / activeBaselineMonths);
      return {
        category,
        spent: fromPaise(paise),
        avg: fromPaise(catAvg),
        delta: fromPaise(paise - catAvg),
      };
    })
    .sort((a, b) => b.delta - a.delta)
    .slice(0, 4);

  const topMerchants = [...targetByMerchant.entries()]
    .map(([merchant, paise]) => ({ merchant, spent: fromPaise(paise) }))
    .sort((a, b) => b.spent - a.spent)
    .slice(0, 3);

  const deltaPaise = targetTotalPaise - avgMonthlyPaise;
  const pct =
    avgMonthlyPaise > 0 ? Math.round((deltaPaise / avgMonthlyPaise) * 1000) / 10 : null;

  const targetVal = fromPaise(targetTotalPaise);
  const avgVal = fromPaise(avgMonthlyPaise);
  const leadDriver = catDrivers[0];

  let answer =
    `In **${target.label}**, spending totalled **${formatInr(targetVal)}** across ${targetRows.length} transactions`;
  if (baselineByMonth.size > 0) {
    answer +=
      ` vs your **${activeBaselineMonths}-month average of ${formatInr(avgVal)}** (` +
      `${deltaPaise >= 0 ? '+' : '-'}${formatInr(fromPaise(Math.abs(deltaPaise)))}` +
      `${pct !== null ? `, ${pct > 0 ? '+' : ''}${pct}%` : ''}).`;
  } else {
    answer += `.`;
  }
  if (leadDriver) {
    answer += ` Biggest category driver: **${leadDriver.category}** (${formatInr(leadDriver.spent)}).`;
  }

  return {
    toolUsed: 'explain_spike',
    answer,
    metrics: [
      { label: `${target.label} Spend`, value: formatInr(targetVal) },
      { label: 'Trailing Avg', value: baselineByMonth.size > 0 ? formatInr(avgVal) : 'N/A' },
      { label: 'Top Driver', value: leadDriver ? leadDriver.category : 'None' },
    ],
    table: {
      columns: ['Category / Merchant', 'Spent', 'Avg / Note'],
      rows: [
        ...catDrivers.map((c) => [
          c.category,
          formatInr(c.spent),
          `Avg ${formatInr(c.avg)} (${c.delta >= 0 ? '+' : '-'}${formatInr(Math.abs(c.delta))})`,
        ]),
        ...topMerchants.map((m) => [`🏪 ${m.merchant}`, formatInr(m.spent), 'Top merchant']),
      ],
    },
    followUps: [
      `How much did I spend on food delivery?`,
      `What is my Net Worth right now?`,
    ],
  };
};

const runLoanPrepaymentTool = ({ loans = [], params }) => {
  const activeLoans = (loans || []).filter((l) => l && l.isActive !== false && Number(l.currentPrincipal) > 0);
  if (activeLoans.length === 0) {
    return {
      toolUsed: 'simulate_loan_prepayment',
      answer: 'You have no active loans with an outstanding balance to simulate.',
      metrics: [],
      table: null,
      followUps: ['What is my Net Worth right now?', 'How much is Safe-to-Spend?'],
    };
  }

  // Pick home loan or largest active loan
  const targetLoan =
    activeLoans.find((l) => l.loanType === 'HOME_LOAN') ||
    [...activeLoans].sort((a, b) => Number(b.currentPrincipal) - Number(a.currentPrincipal))[0];

  const sim = prepaymentSavings({
    principal: Number(targetLoan.originalPrincipal),
    currentBalance: Number(targetLoan.currentPrincipal),
    annualRatePercent: Number(targetLoan.interestRate || 0),
    emi: Number(targetLoan.emiAmount || 0),
    startDate: targetLoan.startDate,
    extraAmount: params.extraAmount || 0,
    monthlyExtra: params.monthlyExtra || 0,
    keepEmi: params.keepEmi !== false,
  });

  const actionText =
    params.monthlyExtra > 0
      ? `adding **${formatInr(params.monthlyExtra)}/month** extra`
      : `prepaying a lump sum of **${formatInr(params.extraAmount)}**`;

  const savedText =
    sim.interestSaved !== null
      ? `saves **${formatInr(sim.interestSaved)}** in interest and cuts **${sim.monthsSaved} months** off your tenure`
      : `reduces your outstanding principal immediately by **${formatInr(sim.principalReducedImmediately)}**`;

  const answer =
    `On **${targetLoan.name}** (balance **${formatInr(targetLoan.currentPrincipal)}** @ **${targetLoan.interestRate}%**), ` +
    `${actionText} ${savedText}.` +
    (sim.newPayoffDate ? ` New estimated payoff: **${appLocalDateString(sim.newPayoffDate)}**.` : '');

  return {
    toolUsed: 'simulate_loan_prepayment',
    answer,
    metrics: [
      { label: 'Interest Saved', value: sim.interestSaved !== null ? formatInr(sim.interestSaved) : 'N/A' },
      { label: 'Tenure Saved', value: sim.monthsSaved !== null ? `${sim.monthsSaved} mo` : 'N/A' },
      { label: 'Current Balance', value: formatInr(targetLoan.currentPrincipal) },
    ],
    table: {
      columns: ['Scenario', 'Total Interest', 'Remaining Months'],
      rows: [
        [
          'Current Plan',
          sim.baseline.totalInterest !== null ? formatInr(sim.baseline.totalInterest) : 'N/A',
          sim.baseline.months !== null ? `${sim.baseline.months} mo` : 'N/A',
        ],
        [
          params.monthlyExtra > 0 ? `+${formatInr(params.monthlyExtra)}/mo` : `Prepay ${formatInr(params.extraAmount)}`,
          sim.scenario.totalInterest !== null ? formatInr(sim.scenario.totalInterest) : 'N/A',
          sim.scenario.months !== null ? `${sim.scenario.months} mo` : 'N/A',
        ],
      ],
    },
    followUps: [
      `What if I prepay ₹5,00,000 on my home loan?`,
      `What is my Net Worth right now?`,
    ],
  };
};

const runNetWorthTool = ({ snapshot }) => {
  const answer =
    `Your estimated **Net Worth** is **${snapshot.netWorth < 0 ? '-' : ''}${formatInr(snapshot.netWorth)}**: ` +
    `**${formatInr(snapshot.totalAssets)}** in total assets across ${snapshot.assetCount} holdings minus ` +
    `**${formatInr(snapshot.totalLiabilities)}** in liabilities (` +
    `${formatInr(snapshot.loanLiabilities)} loans + ${formatInr(snapshot.cardLiabilities)} unpaid cards).`;

  return {
    toolUsed: 'net_worth',
    answer,
    metrics: [
      { label: 'Net Worth', value: `${snapshot.netWorth < 0 ? '-' : ''}${formatInr(snapshot.netWorth)}` },
      { label: 'Total Assets', value: formatInr(snapshot.totalAssets) },
      { label: 'Total Liabilities', value: formatInr(snapshot.totalLiabilities) },
    ],
    table: {
      columns: ['Asset Class', 'Value', 'Share'],
      rows: (snapshot.allocation || []).map((a) => [
        a.label,
        formatInr(a.value),
        `${a.sharePercent}%`,
      ]),
    },
    followUps: [
      `How much interest do I save if I prepay ₹2,00,000?`,
      `What is my Safe-to-Spend balance?`,
    ],
  };
};

const runCashflowTool = ({ cashflow, bills }) => {
  const sts = cashflow?.safeToSpend || {};
  const upcoming = (bills?.bills || []).slice(0, 4);
  const answer =
    `Your **Safe-to-Spend** balance is **${formatInr(sts.safeToSpendBalance || 0)}** for the rest of **${cashflow.month}** ` +
    `(**${formatInr(sts.dailySafeToSpend || 0)}/day** across ${sts.daysRemainingInMonth || 0} days left). ` +
    `You have **${upcoming.length}** upcoming bills/EMIs in the next 30 days totalling **${formatInr(bills?.summary?.totalUpcoming || 0)}**.`;

  return {
    toolUsed: 'cashflow_bills',
    answer,
    metrics: [
      { label: 'Safe-to-Spend', value: formatInr(sts.safeToSpendBalance || 0) },
      { label: 'Daily Allowance', value: `${formatInr(sts.dailySafeToSpend || 0)}/day` },
      { label: '30d Bills Due', value: formatInr(bills?.summary?.totalUpcoming || 0) },
    ],
    table: {
      columns: ['Upcoming Bill', 'Due Date', 'Amount'],
      rows: upcoming.map((b) => [b.title, b.dueDate, formatInr(b.amount)]),
    },
    followUps: [
      `Why was last month higher than average?`,
      `What is my Net Worth right now?`,
    ],
  };
};

const runSpendingSummaryTool = ({ expenses = [], params }) => {
  const { period, filter } = params;
  const rows = filterByWindow(expenses, period);
  const { totalPaise, count } = sumExpensesPaise(rows, filter);
  const byCat = new Map();

  for (const e of rows) {
    if (filter && !matchesKeywordFilter(e, filter)) continue;
    const share = personalExpensePaise(e);
    if (share <= 0) continue;
    const name = e.category?.name || 'Other';
    byCat.set(name, (byCat.get(name) || 0) + share);
  }

  const topCats = [...byCat.entries()]
    .map(([name, paise]) => ({ name, spent: fromPaise(paise) }))
    .sort((a, b) => b.spent - a.spent)
    .slice(0, 5);

  const total = fromPaise(totalPaise);
  const subject = filter ? filter.phrase : 'expenses';
  const answer =
    `In **${period.label}**, your **${subject}** totalled **${formatInr(total)}** across **${count}** transactions.` +
    (topCats[0] ? ` Top category: **${topCats[0].name}** (${formatInr(topCats[0].spent)}).` : '');

  return {
    toolUsed: 'spending_summary',
    answer,
    metrics: [
      { label: `${period.label} Total`, value: formatInr(total) },
      { label: 'Transactions', value: String(count) },
      { label: 'Top Category', value: topCats[0] ? topCats[0].name : 'N/A' },
    ],
    table: {
      columns: ['Category', 'Personal Spend'],
      rows: topCats.map((c) => [c.name, formatInr(c.spent)]),
    },
    followUps: [
      `Compare this month vs last month`,
      `What is my Safe-to-Spend balance?`,
    ],
  };
};

module.exports = {
  redactPii,
  parseIndianAmountToken,
  classifyIntent,
  runComparePeriodsTool,
  runExplainSpikeTool,
  runLoanPrepaymentTool,
  runNetWorthTool,
  runCashflowTool,
  runSpendingSummaryTool,
};
