'use strict';

/**
 * Pure Indian bank EMI / loan repayment detection and active-loan matching.
 * No database or Express dependencies so both routes and baseline unit tests
 * can reuse it directly.
 */

const EMI_PATTERNS = [
  { reason: 'keyword_emi', re: /\bemi\b/i },
  {
    reason: 'loan_type_phrase',
    re: /\b(?:home|car|auto|personal|education|gold|bike|two[- ]?wheeler|property|mortgage|housing|consumer)\s+loan\b/i,
  },
  {
    reason: 'loan_action_phrase',
    re: /\bloan\s*(?:emi|repayment|installment|instalment|a\/c|acct|account|debit|recovery|payment)\b/i,
  },
  {
    reason: 'mandate_loan_forward',
    re: /\b(?:nach|ecs|e-?mandate|auto[- ]?debit|si\s+debit)\b[\s\S]{0,60}\b(?:loan|emi|hfc|housing|finance|finserv|capital|bank)\b/i,
  },
  {
    reason: 'mandate_loan_reverse',
    re: /\b(?:loan|emi|hfc|housing|finance|finserv|capital)\b[\s\S]{0,60}\b(?:nach|ecs|e-?mandate|auto[- ]?debit|si\s+debit)\b/i,
  },
  {
    reason: 'known_hfc_lender',
    re: /\b(?:lic\s*housing|hdfc\s*ltd|pnb\s*housing|bajaj\s*fin(?:serv|ance)|tata\s*capital|aditya\s*birla\s*finance|indiabulls\s*housing|icici\s*home\s*finance|sbi\s*home\s*loan|axis\s*finance|idfc\s*first\s*loan)\b/i,
  },
];

const STOP_TOKENS = new Set([
  'loan',
  'bank',
  'india',
  'ltd',
  'limited',
  'private',
  'pvt',
  'home',
  'car',
  'personal',
  'auto',
  'housing',
  'finance',
  'emi',
  'the',
  'and',
  'for',
  'from',
]);

const BANK_ALIASES = {
  sbi: ['state', 'bank', 'sbi'],
  'state bank': ['sbi', 'state'],
  hdfc: ['hdfc'],
  icici: ['icici'],
  axis: ['axis'],
  kotak: ['kotak'],
  bajaj: ['bajaj', 'finserv'],
  lic: ['lic', 'lichfl'],
  pnb: ['pnb', 'punjab'],
  bob: ['bob', 'baroda'],
  idfc: ['idfc'],
  yes: ['yes', 'yesbank'],
};

function tokenizeLenderText(text) {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim();
  if (!clean) return new Set();

  const tokens = new Set();
  for (const raw of clean.split(/\s+/)) {
    if (raw.length < 2 || STOP_TOKENS.has(raw)) continue;
    tokens.add(raw);
    if (BANK_ALIASES[raw]) {
      for (const alias of BANK_ALIASES[raw]) {
        if (!STOP_TOKENS.has(alias)) tokens.add(alias);
      }
    }
  }
  for (const [phrase, aliases] of Object.entries(BANK_ALIASES)) {
    if (phrase.includes(' ') && clean.includes(phrase)) {
      for (const alias of aliases) {
        if (!STOP_TOKENS.has(alias)) tokens.add(alias);
      }
    }
  }
  return tokens;
}

function isLikelyEmiTransaction({ merchant, note, categoryName, rawText } = {}) {
  const combined = [merchant, note, categoryName, rawText]
    .filter((v) => typeof v === 'string' && v.trim().length > 0)
    .join(' ')
    .trim();

  if (!combined) {
    return { isLikelyEmi: false, reasons: [] };
  }

  const reasons = [];
  for (const rule of EMI_PATTERNS) {
    if (rule.re.test(combined)) {
      reasons.push(rule.reason);
    }
  }

  return {
    isLikelyEmi: reasons.length > 0,
    reasons,
  };
}

function daysBetweenAbs(a, b) {
  const msA = new Date(a).getTime();
  const msB = new Date(b).getTime();
  if (!Number.isFinite(msA) || !Number.isFinite(msB)) return Infinity;
  return Math.abs(msA - msB) / 86400000;
}

function findMatchingScheduleRow(loan, amount, date) {
  const schedules = Array.isArray(loan?.emiSchedules) ? loan.emiSchedules : [];
  if (schedules.length === 0 || !Number.isFinite(amount) || amount <= 0 || !date) {
    return null;
  }

  let best = null;
  let bestDayDiff = Infinity;

  for (const row of schedules) {
    if (String(row.status || '').toUpperCase() !== 'SCHEDULED') continue;
    if (row.confirmedPaymentId) continue;
    const schedAmt = Number(row.amount);
    if (!Number.isFinite(schedAmt) || schedAmt <= 0) continue;
    const amtDiff = Math.abs(schedAmt - amount);
    const tol = Math.max(50, schedAmt * 0.05);
    if (amtDiff > tol) continue;

    const dayDiff = daysBetweenAbs(row.dueDate, date);
    if (dayDiff <= 15 && dayDiff < bestDayDiff) {
      bestDayDiff = dayDiff;
      best = row;
    }
  }

  return best;
}

function matchBestLoan({
  amount,
  date,
  merchant,
  note,
  accountId,
  loans = [],
  isLikelyEmi = false,
} = {}) {
  const activeLoans = Array.isArray(loans)
    ? loans.filter((l) => l && l.isActive !== false)
    : [];
  if (activeLoans.length === 0) return null;

  const numAmount = Number(amount);
  const textTokens = tokenizeLenderText([merchant, note].filter(Boolean).join(' '));

  let top = null;

  for (const loan of activeLoans) {
    let score = 0;
    const reasons = [];

    const emiAmount = loan.emiAmount !== null && loan.emiAmount !== undefined ? Number(loan.emiAmount) : null;
    if (Number.isFinite(numAmount) && numAmount > 0 && emiAmount !== null && Number.isFinite(emiAmount) && emiAmount > 0) {
      const diff = Math.abs(numAmount - emiAmount);
      if (diff <= 5) {
        score += 60;
        reasons.push('amount_exact');
      } else if (diff <= Math.max(100, emiAmount * 0.02)) {
        score += 40;
        reasons.push('amount_close');
      }
    }

    const schedRow = findMatchingScheduleRow(loan, numAmount, date);
    if (schedRow) {
      score += 35;
      reasons.push('schedule_match');
    }

    const loanTokens = tokenizeLenderText([loan.lender, loan.name].filter(Boolean).join(' '));
    let tokenOverlap = false;
    for (const tok of loanTokens) {
      if (textTokens.has(tok)) {
        tokenOverlap = true;
        break;
      }
    }
    if (tokenOverlap) {
      score += 30;
      reasons.push('lender_match');
    }

    if (accountId && loan.paymentAccountId && accountId === loan.paymentAccountId) {
      score += 15;
      reasons.push('account_match');
    }

    if (!top || score > top.score) {
      top = {
        loanId: loan.id,
        loanName: loan.name,
        lender: loan.lender ?? null,
        scheduleId: schedRow ? schedRow.id : null,
        score,
        reasons,
      };
    }
  }

  if (top && top.score >= 30) {
    return {
      ...top,
      confidence: top.score >= 70 ? 'HIGH' : top.score >= 40 ? 'MEDIUM' : 'LOW',
    };
  }

  if (isLikelyEmi && activeLoans.length === 1) {
    const sole = activeLoans[0];
    const schedRow = findMatchingScheduleRow(sole, numAmount, date);
    return {
      loanId: sole.id,
      loanName: sole.name,
      lender: sole.lender ?? null,
      scheduleId: schedRow ? schedRow.id : null,
      score: 20,
      confidence: 'LOW',
      reasons: ['only_active_loan'],
    };
  }

  return null;
}

function buildEmiSuggestion({
  amount,
  date,
  merchant,
  note,
  categoryName,
  accountId,
  loans = [],
} = {}) {
  const detection = isLikelyEmiTransaction({ merchant, note, categoryName });
  const match = matchBestLoan({
    amount,
    date,
    merchant,
    note,
    accountId,
    loans,
    isLikelyEmi: detection.isLikelyEmi,
  });

  const strongImplicitMatch = Boolean(match && match.score >= 60);
  if (!detection.isLikelyEmi && !strongImplicitMatch) {
    return null;
  }

  const reasons = Array.from(new Set([...detection.reasons, ...(match?.reasons || [])]));

  return {
    isLikelyEmi: detection.isLikelyEmi,
    suggestedLoanId: match ? match.loanId : null,
    suggestedLoanName: match ? match.loanName : null,
    suggestedLender: match ? match.lender : null,
    suggestedScheduleId: match ? match.scheduleId : null,
    confidence: match ? match.confidence : 'LOW',
    reasons,
  };
}

module.exports = {
  isLikelyEmiTransaction,
  matchBestLoan,
  buildEmiSuggestion,
};
