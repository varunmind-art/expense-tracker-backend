'use strict';

/**
 * Pure bank loan account statement text parser (SBI Home Loan / Loan Protect
 * and compatible Debit/Credit/Balance tabular PDF statements).
 *
 * Input is plain text extracted client-side (via pdfjs-dist) or pasted from a
 * statement PDF. Nothing here touches the database or filesystem.
 */

const { LEDGER_KIND } = require('./loanLedger');
const { toPaise, fromPaise } = require('./loans');

const INDIAN_NUM_RE = /^[\d,]+(?:\.\d{1,2})?$/;
const ROW_START_RE = /^(\d{2})[/-](\d{2})[/-](\d{4})(?:\s+(\d{2})[/-](\d{2})[/-](\d{4}))?\b/;

const parseIndianNumber = (raw) => {
  if (raw === null || raw === undefined) return NaN;
  const cleaned = String(raw).replace(/[₹,\s]/g, '').trim();
  if (!cleaned || !/^\d+(?:\.\d{1,2})?$/.test(cleaned)) return NaN;
  const val = Number(cleaned);
  return Number.isFinite(val) ? fromPaise(toPaise(val)) : NaN;
};

const toIsoDate = (day, month, year) => {
  const d = Number(day);
  const m = Number(month);
  const y = Number(year);
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1970 || y > 2100) return null;
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCDate() !== d || check.getUTCMonth() !== m - 1) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
};

const parseDmyString = (str) => {
  const m = /(\d{2})[/-](\d{2})[/-](\d{4})/.exec(String(str || ''));
  if (!m) return null;
  return toIsoDate(m[1], m[2], m[3]);
};

const extractHeaderMetadata = (headerText) => {
  const metadata = {
    statementDate: null,
    statementPeriod: null,
    accountNumber: null,
    sanctionedAmount: null,
    statedBankBalance: null,
    interestRate: null,
    emiAmount: null,
    remainingTenureMonths: null,
  };

  const dateOfStmt =
    /Date\s+of\s+Statement\s*[:\-]?\s*(\d{2}[/-]\d{2}[/-]\d{4})/i.exec(headerText) ||
    /As\s+on\s*[:\-]?\s*(\d{2}[/-]\d{2}[/-]\d{4})/i.exec(headerText);
  if (dateOfStmt) {
    metadata.statementDate = parseDmyString(dateOfStmt[1]);
  }

  const periodMatch =
    /Statement\s*[:\-]?\s*(\d{2}[/-]\d{2}[/-]\d{4}\s+to\s+\d{2}[/-]\d{2}[/-]\d{4})/i.exec(headerText);
  if (periodMatch) {
    metadata.statementPeriod = periodMatch[1].replace(/\s+/g, ' ').trim();
  }

  const rateMatch =
    /Rate\s+of\s+Interest[\s\S]{0,160}?(\d{1,2}(?:\.\d{1,3})?)\s*%/i.exec(headerText) ||
    /\b(\d{1,2}\.\d{1,3})\s*%/.exec(headerText);
  if (rateMatch) {
    const r = Number(rateMatch[1]);
    if (Number.isFinite(r) && r >= 0 && r <= 50) metadata.interestRate = r;
  }

  const remainingMatch =
    /Remaining\s+Tenure\s*[:\-]\s*(\d{1,3})\s*Months?/i.exec(headerText);
  if (remainingMatch) {
    metadata.remainingTenureMonths = Number(remainingMatch[1]);
  } else if (/Loan\s+Term[\s\S]{0,160}?Remaining\s+Tenure/i.test(headerText)) {
    const monthNums = [...headerText.matchAll(/\b(\d{1,3})\s*Months?\b/gi)].map((m) => Number(m[1]));
    if (monthNums.length >= 2) metadata.remainingTenureMonths = monthNums[1];
  }

  // Inline key:value matches when PDF layout keeps label & value on the same line
  const sanctionedInline =
    /Sanctioned\s+Amount\s*[:\-]\s*(?:INR|Rs\.?|₹)?\s*([\d,]+\.\d{2})/i.exec(headerText);
  if (sanctionedInline) {
    metadata.sanctionedAmount = parseIndianNumber(sanctionedInline[1]);
  }

  const outstandingInline =
    /Outstanding\s+(?:Amount|Balance)\s*[:\-]\s*(?:INR|Rs\.?|₹)?\s*([\d,]+\.\d{2})/i.exec(headerText);
  if (outstandingInline) {
    metadata.statedBankBalance = parseIndianNumber(outstandingInline[1]);
  }

  const emiInline = /\bEMI\s*[:\-]\s*(?:INR|Rs\.?|₹)?\s*([\d,]+\.\d{2})/i.exec(headerText);
  if (emiInline) {
    metadata.emiAmount = parseIndianNumber(emiInline[1]);
  }

  // Account number: prefer explicit inline match, else 11-digit SBI account number near "Account No"
  const acctInline = /Account\s*No\.?\s*[:\-]\s*(\d{9,18})\b/i.exec(headerText);
  if (acctInline) {
    metadata.accountNumber = acctInline[1];
  } else {
    const acctBlock = /Account\s*No[\s\S]{0,160}/i.exec(headerText);
    if (acctBlock) {
      const nums = [...acctBlock[0].matchAll(/\b(\d{10,16})\b/g)].map((m) => m[1]);
      // When CIF NO and Account No both appear in column order, the second 11-digit number is Account No
      if (nums.length >= 2) metadata.accountNumber = nums[1];
      else if (nums.length === 1) metadata.accountNumber = nums[0];
    }
  }

  return metadata;
};

const classifyStatementRow = (narration, direction) => {
  const text = String(narration || '').toLowerCase();

  if (direction === 'CREDIT') {
    if (
      /\b(single[\s-]*sided|cersai|processing\s*fee|fee\s*revers|charge\s*revers|charge\s*settl|fee\s*settl|settled\s+from)\b/.test(
        text
      )
    ) {
      return LEDGER_KIND.CHARGE_SETTLEMENT;
    }
    return LEDGER_KIND.REPAYMENT;
  }

  // DEBIT increases the loan balance (disbursement, interest, or charge)
  if (/\b(part\s*period\s*interest|interest\s*charged|interest\s*debit|int\.?\s*coll|interest)\b/.test(text)) {
    return LEDGER_KIND.INTEREST;
  }
  if (/\b(cersai|processing\s*fee|stamp\s*duty|documentation|charge|charges|fee|penalty|gst|inspection)\b/.test(text)) {
    return LEDGER_KIND.CHARGE;
  }
  if (/\b(disburs|principal\s*neft|neft|rtgs|sbilf|tranche|drawdown|release|builder|transfer)\b/.test(text)) {
    return LEDGER_KIND.DISBURSEMENT;
  }

  return LEDGER_KIND.DISBURSEMENT;
};

const cleanNarration = (raw) => {
  const collapsed = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;
  if (/^O\.S\.\s+DEPOSIT\s+TRANSFER\b/i.test(collapsed)) {
    return 'O.S. deposit transfer from linked savings account';
  }
  if (/^PART\s+PERIOD\s+INTEREST$/i.test(collapsed)) {
    return 'Part period interest';
  }
  return collapsed.slice(0, 500);
};

/**
 * Parse the trailing numeric columns of a single statement row:
 *   [Ref | '-']  [Debit | '-']  [Credit | '-']  [Balance]  [DR|CR]?
 */
const parseRowTail = (rest) => {
  const tokens = rest.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;

  let balanceSign = null;
  let end = tokens.length;
  if (end > 0 && /^(DR|CR)$/i.test(tokens[end - 1])) {
    balanceSign = tokens[end - 1].toUpperCase();
    end -= 1;
  }

  // Check if the last token is a formatted running balance (e.g. 44,76,448.00)
  let runningBalance = null;
  if (end > 0 && INDIAN_NUM_RE.test(tokens[end - 1]) && tokens[end - 1].includes('.')) {
    runningBalance = parseIndianNumber(tokens[end - 1]);
    end -= 1;
  }

  if (runningBalance === null || !Number.isFinite(runningBalance)) {
    return null;
  }

  // Inspect up to 3 column tokens before runningBalance: [ref?, debit, credit]
  const colEnd = end;
  const tMinus1 = colEnd >= 1 ? tokens[colEnd - 1] : null; // Credit slot
  const tMinus2 = colEnd >= 2 ? tokens[colEnd - 2] : null; // Debit slot
  const tMinus3 = colEnd >= 3 ? tokens[colEnd - 3] : null; // Ref slot

  const isDash = (t) => t === '-' || t === '—' || t === '--';
  const isMoney = (t) => Boolean(t && INDIAN_NUM_RE.test(t) && t.includes('.'));

  let debit = null;
  let credit = null;
  let ref = null;
  let narrationEnd = colEnd;

  if (isMoney(tMinus1) && isDash(tMinus2)) {
    // Credit column has money, Debit column is '-'
    credit = parseIndianNumber(tMinus1);
    narrationEnd = colEnd - 2;
    if (isDash(tMinus3)) {
      narrationEnd = colEnd - 3;
    } else if (tMinus3 && /^[A-Z0-9/_-]{4,}$/i.test(tMinus3) && /\d/.test(tMinus3) && !/^TFR$/i.test(tMinus3)) {
      ref = tMinus3;
      narrationEnd = colEnd - 3;
    }
  } else if (isDash(tMinus1) && isMoney(tMinus2)) {
    // Debit column has money, Credit column is '-'
    debit = parseIndianNumber(tMinus2);
    narrationEnd = colEnd - 2;
    if (isDash(tMinus3)) {
      narrationEnd = colEnd - 3;
    } else if (tMinus3 && /^[A-Z0-9/_-]{4,}$/i.test(tMinus3) && /\d/.test(tMinus3)) {
      ref = tMinus3;
      narrationEnd = colEnd - 3;
    }
  } else if (isMoney(tMinus1) && !isMoney(tMinus2)) {
    // Single money column without '-' placeholder (e.g. non-SBI PDF): infer later
    const amt = parseIndianNumber(tMinus1);
    narrationEnd = colEnd - 1;
    if (isDash(tMinus2)) narrationEnd = colEnd - 2;
    return {
      narration: tokens.slice(0, narrationEnd).join(' '),
      reference: ref,
      debit: null,
      credit: null,
      unassignedAmount: amt,
      runningBalance,
      balanceSign,
    };
  } else {
    return null;
  }

  return {
    narration: tokens.slice(0, narrationEnd).join(' '),
    reference: ref,
    debit,
    credit,
    unassignedAmount: null,
    runningBalance,
    balanceSign,
  };
};

/**
 * Parse raw extracted text from a bank loan account statement PDF.
 */
const parseLoanStatementText = (rawText) => {
  const text = String(rawText || '').replace(/\r\n?/g, '\n');
  const lines = text
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return {
      detectedFormat: null,
      metadata: extractHeaderMetadata(''),
      rows: [],
      rateChanges: [],
      warnings: ['Statement text is empty.'],
    };
  }

  // Locate where the transaction table begins: prefer right after the table header
  // ("Debit Credit Balance" / "Post Date ... Balance"), else the first double-date row
  // ("DD/MM/YYYY DD/MM/YYYY"), else the first date-prefixed line.
  const DOUBLE_DATE_START_RE = /^(\d{2})[/-](\d{2})[/-](\d{4})\s+(\d{2})[/-](\d{2})[/-](\d{4})\b/;
  const tableHeaderIdx = lines.findIndex((line) =>
    /(?:Debit\s+Credit\s+Balance|Post\s+Date\s+Value\s+Date\s+Details|Txn\s+Date\s+Value\s+Date)/i.test(line)
  );
  let firstRowIdx = -1;
  if (tableHeaderIdx >= 0) {
    const afterHeader = lines.slice(tableHeaderIdx + 1).findIndex((line) => ROW_START_RE.test(line));
    if (afterHeader >= 0) firstRowIdx = tableHeaderIdx + 1 + afterHeader;
  }
  if (firstRowIdx < 0) {
    firstRowIdx = lines.findIndex((line) => DOUBLE_DATE_START_RE.test(line));
  }
  if (firstRowIdx < 0) {
    firstRowIdx = lines.findIndex((line) => ROW_START_RE.test(line));
  }
  const headerLines = firstRowIdx >= 0 ? lines.slice(0, firstRowIdx) : lines;
  const tableLines = firstRowIdx >= 0 ? lines.slice(firstRowIdx) : [];

  const headerText = headerLines.join('\n');
  const metadata = extractHeaderMetadata(headerText);
  const isSbi = /state\s+bank\s+of\s+india|\bSBI\b|SBIN\d{7}/i.test(text);

  // Strip repeating page footers/headers inside the table region
  const isTableNoise = (line) =>
    /^(?:Page\s+no[\s-]*\d*|\d+\s+Page\s+no[\s-]*|Post\s+Date|Value\s+Date|Details|Ref\s+No\/Cheque|Debit\s+Credit\s+Balance|Post\s+Date\s+Value\s+Date|This\s+is\s+a\s+computer\s+generated|\*\*End\s+of\s+Statement\*\*)$/i.test(
      line
    );

  // Group multi-line wrapped rows into logical records starting at each date line
  const grouped = [];
  let current = null;

  for (const line of tableLines) {
    if (isTableNoise(line)) continue;
    if (ROW_START_RE.test(line)) {
      if (current) grouped.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) grouped.push(current);

  const parsedEntries = [];
  const rateChanges = [];
  const warnings = [];

  for (let i = 0; i < grouped.length; i += 1) {
    const joined = grouped[i].join(' ').replace(/\s+/g, ' ').trim();
    const dateMatch = ROW_START_RE.exec(joined);
    if (!dateMatch) continue;

    // Prefer Value Date when present, else Post Date
    const postIso = toIsoDate(dateMatch[1], dateMatch[2], dateMatch[3]);
    const valueIso = dateMatch[4] ? toIsoDate(dateMatch[4], dateMatch[5], dateMatch[6]) : null;
    const isoDate = valueIso || postIso;
    if (!isoDate) {
      warnings.push(`Skipped row with invalid date: ${joined.slice(0, 80)}`);
      continue;
    }

    const rest = joined.slice(dateMatch[0].length).trim();

    // Informational rate-change row (e.g., "RATE CHANGED FM 7.500% TO 7.750% - -")
    const rateChangeMatch = /RATE\s+CHANGED\s+(?:FM|FROM)\s+(\d{1,2}(?:\.\d{1,3})?)\s*%?\s+TO\s+(\d{1,2}(?:\.\d{1,3})?)\s*%?/i.exec(
      rest
    );
    if (rateChangeMatch) {
      const fromRate = Number(rateChangeMatch[1]);
      const toRate = Number(rateChangeMatch[2]);
      if (Number.isFinite(toRate) && toRate >= 0 && toRate <= 50) {
        rateChanges.push({
          effectiveDate: isoDate,
          fromRate: Number.isFinite(fromRate) ? fromRate : null,
          annualRatePercent: toRate,
          note: `Rate changed from ${rateChangeMatch[1]}% to ${rateChangeMatch[2]}% (SBI statement)`,
        });
      }
      continue;
    }

    const tail = parseRowTail(rest);
    if (!tail) {
      warnings.push(`Could not parse amounts in row on ${isoDate}: ${rest.slice(0, 80)}`);
      continue;
    }

    parsedEntries.push({
      originalOrder: i,
      date: isoDate,
      rawNarration: tail.narration,
      note: cleanNarration(tail.narration),
      reference: tail.reference,
      debit: tail.debit,
      credit: tail.credit,
      unassignedAmount: tail.unassignedAmount,
      runningBalance: tail.runningBalance,
      balanceSign: tail.balanceSign,
    });
  }

  // Detect whether the statement is reverse-chronological (newest first, like SBI)
  // and normalise to chronological (oldest -> newest) for deterministic import.
  let isReverseChronological = false;
  if (parsedEntries.length >= 2) {
    const first = parsedEntries[0].date;
    const last = parsedEntries[parsedEntries.length - 1].date;
    if (first > last) isReverseChronological = true;
  }

  const chronological = isReverseChronological ? [...parsedEntries].reverse() : [...parsedEntries];

  // Resolve any unassignedAmount rows using runningBalance delta or narration
  const rows = [];
  for (let i = 0; i < chronological.length; i += 1) {
    const entry = chronological[i];
    let direction = null;
    let amount = null;

    if (entry.debit !== null && entry.debit > 0) {
      direction = 'DEBIT';
      amount = entry.debit;
    } else if (entry.credit !== null && entry.credit > 0) {
      direction = 'CREDIT';
      amount = entry.credit;
    } else if (entry.unassignedAmount !== null && entry.unassignedAmount > 0) {
      amount = entry.unassignedAmount;
      if (i > 0 && chronological[i - 1].runningBalance !== null) {
        direction =
          entry.runningBalance >= chronological[i - 1].runningBalance ? 'DEBIT' : 'CREDIT';
      } else {
        direction = /\b(repay|deposit|emi|credit|settled|single.?sided)\b/i.test(entry.rawNarration)
          ? 'CREDIT'
          : 'DEBIT';
      }
    }

    if (!amount || amount <= 0) continue;

    const kind = classifyStatementRow(entry.rawNarration, direction);
    rows.push({
      date: entry.date,
      amount,
      kind,
      note: entry.note,
      reference: entry.reference || null,
      runningBalance: entry.runningBalance,
      direction,
    });
  }

  // Chronologically latest transaction row's runningBalance is the authoritative
  // closing balance on the statement (immune to PDF header column-order swaps).
  if (rows.length > 0 && Number.isFinite(rows[rows.length - 1].runningBalance)) {
    metadata.statedBankBalance = rows[rows.length - 1].runningBalance;
  }

  if (!metadata.statementDate && rows.length > 0) {
    metadata.statementDate = rows[rows.length - 1].date;
  }

  rateChanges.sort((a, b) => (a.effectiveDate < b.effectiveDate ? -1 : a.effectiveDate > b.effectiveDate ? 1 : 0));

  return {
    detectedFormat: rows.length > 0 || rateChanges.length > 0 ? (isSbi ? 'SBI_LOAN_STATEMENT' : 'BANK_LOAN_STATEMENT') : null,
    metadata,
    rows,
    rateChanges,
    warnings,
  };
};

module.exports = {
  parseLoanStatementText,
  extractHeaderMetadata,
  classifyStatementRow,
};
