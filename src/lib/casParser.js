'use strict';

/**
 * Zero-dependency CAMS / KFintech Consolidated Account Statement (CAS) PDF
 * and plain-text parser.
 *
 * Uses Node's built-in `zlib` module to inflate PDF FlateDecode streams,
 * extracts text from Tj / TJ operators, and parses mutual fund holdings
 * (folio, scheme name, ISIN, closing units, NAV, cost value, market value).
 */

const zlib = require('zlib');

const MAX_PDF_STREAMS = 500;
const MAX_INFLATED_STREAM_BYTES = 4 * 1024 * 1024;
const MAX_EXTRACTED_CHARS = 12 * 1024 * 1024;

const parseNum = (raw) => {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw).replace(/,/g, '').trim();
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
};

const unescapePdfString = (s) =>
  s
    .replace(/\\([()\\])/g, '$1')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\[0-7]{1,3}/g, (oct) => String.fromCharCode(parseInt(oct.slice(1), 8)));

/**
 * Extracts readable text fragments from a PDF stream content buffer.
 */
const extractPdfTextOperators = (content) => {
  const chunks = [];
  // Match [...] TJ arrays and (...) Tj operators
  const arrayOrSingleRe = /\[((?:\\[\s\S]|[^[\]])*)\]\s*TJ|\(((?:\\[\s\S]|[^()])*)\)\s*Tj/g;
  let match;
  while ((match = arrayOrSingleRe.exec(content)) !== null) {
    if (match[2] !== undefined) {
      chunks.push(unescapePdfString(match[2]));
    } else if (match[1] !== undefined) {
      const innerRe = /\(((?:\\[\s\S]|[^()])*)\)/g;
      let inner;
      let line = '';
      while ((inner = innerRe.exec(match[1])) !== null) {
        line += unescapePdfString(inner[1]);
      }
      if (line) chunks.push(line);
    }
  }
  return chunks.join('\n');
};

/**
 * Extracts text from a CAS PDF Buffer without third-party binaries.
 * @param {Buffer} buffer
 * @returns {{ ok: boolean, text?: string, error?: string }}
 */
const extractTextFromPdfBuffer = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) {
    return { ok: false, error: 'Invalid PDF buffer.' };
  }
  const header = buffer.subarray(0, 8).toString('latin1');
  if (!header.includes('%PDF')) {
    return { ok: false, error: 'File is not a valid PDF document.' };
  }

  const latin = buffer.toString('latin1');
  const streamRe = /stream\r?\n([\s\S]*?)endstream/g;
  const extracted = [];
  let streamCount = 0;
  let totalChars = 0;
  let match;

  while ((match = streamRe.exec(latin)) !== null) {
    streamCount += 1;
    if (streamCount > MAX_PDF_STREAMS) {
      break;
    }

    const rawStream = Buffer.from(match[1], 'latin1');
    let textStream = '';

    try {
      const inflated = zlib.inflateSync(rawStream, {
        maxOutputLength: MAX_INFLATED_STREAM_BYTES,
      });
      textStream = inflated.toString('utf8');
    } catch (err) {
      if (err && err.code === 'ERR_BUFFER_TOO_LARGE') {
        return { ok: false, error: 'CAS PDF stream exceeds safe decompression limit.' };
      }
      try {
        const inflatedRaw = zlib.inflateRawSync(rawStream, {
          maxOutputLength: MAX_INFLATED_STREAM_BYTES,
        });
        textStream = inflatedRaw.toString('utf8');
      } catch (rawErr) {
        if (rawErr && rawErr.code === 'ERR_BUFFER_TOO_LARGE') {
          return { ok: false, error: 'CAS PDF stream exceeds safe decompression limit.' };
        }
        // Fallback to uncompressed PDF content streams
        textStream = rawStream.toString('utf8');
      }
    }

    const opsText = extractPdfTextOperators(textStream);
    if (opsText && opsText.trim()) {
      totalChars += opsText.length;
      if (totalChars > MAX_EXTRACTED_CHARS) {
        return { ok: false, error: 'CAS PDF extracted text exceeds safe limit.' };
      }
      extracted.push(opsText);
    }
  }

  const combined = extracted.join('\n').trim();
  if (!combined) {
    if (/\/Encrypt\b/.test(latin)) {
      return {
        ok: false,
        error:
          'This PDF is password-protected. Enter the PDF password in the upload dialog to unlock it in your browser, or paste the statement summary text.',
      };
    }
    return {
      ok: false,
      error:
        'Could not extract selectable text from this PDF. Ensure it is an unlocked (decrypted) CAMS/KFintech CAS PDF, or paste the statement summary text.',
    };
  }

  return { ok: true, text: combined };
};

const inferAmcInstitution = (schemeName) => {
  const s = (schemeName || '').toLowerCase();
  const known = [
    ['hdfc', 'HDFC Mutual Fund'],
    ['sbi', 'SBI Mutual Fund'],
    ['icici', 'ICICI Prudential MF'],
    ['axis', 'Axis Mutual Fund'],
    ['kotak', 'Kotak Mahindra MF'],
    ['parag parikh', 'PPFAS Mutual Fund'],
    ['ppfas', 'PPFAS Mutual Fund'],
    ['nippon', 'Nippon India MF'],
    ['mirae', 'Mirae Asset MF'],
    ['quant', 'quant Mutual Fund'],
    ['motilal', 'Motilal Oswal MF'],
    ['uti', 'UTI Mutual Fund'],
    ['tata', 'Tata Mutual Fund'],
    ['dsp', 'DSP Mutual Fund'],
    ['bandhan', 'Bandhan Mutual Fund'],
    ['canara', 'Canara Robeco MF'],
  ];
  for (const [needle, label] of known) {
    if (s.includes(needle)) return label;
  }
  return 'CAMS / KFintech CAS';
};

const MONTHS_SHORT = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

const parseCasDate = (raw) => {
  if (!raw) return null;
  const named = /(\d{1,2})[-/\s]([A-Za-z]{3})[a-z]*[-/\s](\d{2,4})/.exec(raw);
  if (named) {
    const day = Number(named[1]);
    const mIdx = MONTHS_SHORT[named[2].toLowerCase()];
    const rawYear = Number(named[3]);
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    if (mIdx !== undefined && day >= 1 && day <= 31) {
      return new Date(Date.UTC(year, mIdx, day) - 330 * 60000);
    }
  }
  const numeric = /(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})/.exec(raw);
  if (numeric) {
    const day = Number(numeric[1]);
    const month = Number(numeric[2]);
    const rawYear = Number(numeric[3]);
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return new Date(Date.UTC(year, month - 1, day) - 330 * 60000);
    }
  }
  return null;
};

const FOLIO_RE = /Folio\s*(?:No\.?)?\s*[:#-]?\s*([A-Z0-9/-]{4,32})/i;
const ISIN_RE = /\bISIN\s*[:#-]?\s*(INF[A-Z0-9]{9})\b/i;
const BARE_MF_ISIN_RE = /\b(INF[A-Z0-9]{9})\b/i;
const SCHEME_PREFIX_RE = /^(?:[A-Z0-9]{2,10}[-–]\s*)?(.+?(?:Fund|Scheme|ETF|Index|Plan|Growth|IDCW|Dividend).*)$/i;
const UNITS_RE = /Closing\s+(?:Unit\s+)?Balance\s*[:#-]?\s*([0-9,]+\.?\d*)/i;
const NAV_RE = /NAV(?:\s+on\s+[0-9]{1,2}[-/][A-Za-z]{3}[-/][0-9]{2,4})?\s*[:#-]?\s*(?:INR|Rs\.?|₹)?\s*([0-9,]+\.?\d*)/i;
const COST_RE = /(?:Total\s+)?Cost\s+Value\s*[:#-]?\s*(?:INR|Rs\.?|₹)?\s*([0-9,]+\.?\d*)/i;
const MARKET_RE =
  /(?:Market\s+Value|Valuation(?:\s+on\s+([0-9]{1,2}[-/][A-Za-z]{3}[-/][0-9]{2,4}))?)\s*(?:on\s+([0-9]{1,2}[-/][A-Za-z]{3}[-/][0-9]{2,4}))?\s*[:#-]?\s*(?:INR|Rs\.?|₹)?\s*([0-9,]+\.?\d*)/i;

const TABULAR_STOP_LINE_RE =
  /^(?:Total|Grand\s+Total|Sub\s*Total|Loads?\s+and\s+Fees|Disclaimer|Note\s*:|Please\s+note\b|Page\s+\d+\s+of\s+\d+|CAMSCASWS|Version\s*:|End\s+of\s+Statement|\*{3,})/i;
const TABULAR_SKIP_LINE_RE =
  /^(?:Consolidated\s+Account\s+(?:Summary|Statement)|Folio\s+No\.?\s+ISIN\b|ISIN\s+Scheme\b|Email\s+Id\s*:|Mobile\s*:|PAN\s*:|As\s+on\s+\d|Portfolio\s+Summary\b|Mutual\s+Fund\s+Cost\s+Value)/i;
const NAV_DATE_TOKEN_RE =
  /\b(\d{1,2}[-/](?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[-/]\d{2,4}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4})\b/i;
const DECIMAL_NUM_RE =
  /(?:^|\s)(?:INR|Rs\.?|₹)?\s*([0-9]{1,3}(?:,[0-9]{2,3})*\.[0-9]{1,4}|[0-9]+\.[0-9]{1,4})(?=\s|$)/gi;
const REGISTRAR_TOKEN_RE = /\b(?:CAMS|KFINTECH|KARVY|FTAMIL|FRANKLIN\s+TEMPLETON)\b/gi;

const cleanTabularSchemeName = (raw = '') =>
  String(raw || '')
    .replace(REGISTRAR_TOKEN_RE, ' ')
    .replace(/^[A-Z0-9]{2,10}\s*[-–]\s*/, '')
    .replace(/\(\s*Advisor\s*:[^)]*\)/gi, '')
    .replace(/\(\s*Non-?Demat\s*\)/gi, '')
    .replace(/^[-–:\s/]+|[-–:\s/]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const extractFolioFromPrefix = (prefix = '') => {
  const cleaned = String(prefix || '')
    .replace(/^Folio\s*(?:No\.?)?\s*[:#-]?\s*/i, '')
    .replace(/\s*\/\s*/g, '/')
    .trim();
  if (!cleaned) return null;
  const m = /([A-Z0-9][A-Z0-9/-]{3,31})$/i.exec(cleaned);
  return m ? m[1].trim() : null;
};

const isApproxProduct = (a, b, product) => {
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(product)) return false;
  if (a < 0 || b < 0 || product <= 0) return false;
  const expected = a * b;
  const diff = Math.abs(expected - product);
  return diff <= Math.max(2, product * 0.03);
};

/**
 * Resolve (units, nav, investedAmount, currentValue) from numeric tokens in a
 * tabular CAS Summary row using NAV-date anchoring plus `units * nav ≈ marketValue`
 * cross-verification so column order variations (Cost before/after Units, with/without
 * Cost Value) are handled deterministically.
 */
const resolveTabularNumbers = (beforeDateNums = [], afterDateNums = [], { hasDate = false } = {}) => {
  if (hasDate && afterDateNums.length >= 2) {
    const nav = afterDateNums[0];
    const marketValue = afterDateNums[1];

    if (beforeDateNums.length >= 2) {
      const a = beforeDateNums[0];
      const b = beforeDateNums[beforeDateNums.length - 1];
      const bMatches = isApproxProduct(b, nav, marketValue);
      const aMatches = isApproxProduct(a, nav, marketValue);

      if (bMatches && !aMatches) {
        return { investedAmount: a, units: b, nav, currentValue: marketValue };
      }
      if (aMatches && !bMatches) {
        return { units: a, investedAmount: b, nav, currentValue: marketValue };
      }
      // Default CAMS Summary order: Cost Value (INR), Unit Balance, NAV Date, NAV, Market Value
      return { investedAmount: a, units: b, nav, currentValue: marketValue };
    }

    if (beforeDateNums.length === 1) {
      const units = beforeDateNums[0];
      // Some layouts put Cost Value after Market Value
      const extraCost =
        afterDateNums.length >= 3 && afterDateNums[2] > 0 && isApproxProduct(units, nav, marketValue)
          ? afterDateNums[2]
          : null;
      return {
        units,
        nav,
        currentValue: marketValue,
        investedAmount: extraCost ?? marketValue,
      };
    }
  }

  const all = [...beforeDateNums, ...afterDateNums];
  if (all.length >= 3) {
    // Search for a triple (u, n, mv) satisfying u * n ≈ mv (preferring later index as mv)
    let best = null;
    for (let mvIdx = all.length - 1; mvIdx >= 0; mvIdx -= 1) {
      const mv = all[mvIdx];
      if (mv <= 0) continue;
      for (let uIdx = 0; uIdx < all.length; uIdx += 1) {
        if (uIdx === mvIdx) continue;
        for (let nIdx = uIdx + 1; nIdx < all.length; nIdx += 1) {
          if (nIdx === mvIdx) continue;
          if (isApproxProduct(all[uIdx], all[nIdx], mv)) {
            const relErr = Math.abs(all[uIdx] * all[nIdx] - mv) / mv;
            if (!best || relErr < best.relErr) {
              const leftover = all.filter((_, i) => i !== uIdx && i !== nIdx && i !== mvIdx);
              best = {
                relErr,
                units: all[uIdx],
                nav: all[nIdx],
                currentValue: mv,
                investedAmount: leftover.length > 0 ? leftover[0] : mv,
              };
            }
          }
        }
      }
    }
    if (best) {
      return {
        units: best.units,
        nav: best.nav,
        currentValue: best.currentValue,
        investedAmount: best.investedAmount,
      };
    }
  }

  if (all.length === 2 && all[1] > 0) {
    return {
      units: null,
      nav: null,
      investedAmount: all[0],
      currentValue: all[1],
    };
  }

  return null;
};

/**
 * Parse tabular CAMS / KFintech / MFCentral / NSDL / CDSL Consolidated Account
 * Summary PDFs where each holding row is anchored by a mutual fund ISIN (`INF...`).
 */
const parseTabularSummaryHoldings = (lines = []) => {
  let docAsOfDate = null;
  for (const line of lines.slice(0, 20)) {
    const asOn = /\bAs\s+on\s+(\d{1,2}[-/\s][A-Za-z]{3}[a-z]*[-/\s]\d{2,4}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4})/i.exec(
      line
    );
    if (asOn) {
      docAsOfDate = parseCasDate(asOn[1]);
      if (docAsOfDate) break;
    }
  }

  const records = [];
  let active = null;
  let prevLineFolio = null;

  const flushActive = () => {
    if (active) {
      records.push(active);
      active = null;
    }
  };

  for (const line of lines) {
    if (TABULAR_STOP_LINE_RE.test(line)) {
      flushActive();
      prevLineFolio = null;
      continue;
    }
    if (TABULAR_SKIP_LINE_RE.test(line)) {
      prevLineFolio = null;
      continue;
    }

    const isinMatch = BARE_MF_ISIN_RE.exec(line);
    if (isinMatch) {
      flushActive();
      const beforeIsin = line.slice(0, isinMatch.index).trim();
      const afterIsin = line.slice(isinMatch.index + isinMatch[0].length).trim();
      const folio = extractFolioFromPrefix(beforeIsin) || prevLineFolio;
      active = {
        isin: isinMatch[1].toUpperCase(),
        folioNumber: folio,
        beforeIsin,
        afterChunks: afterIsin ? [afterIsin] : [],
      };
      prevLineFolio = null;
      continue;
    }

    if (active) {
      // Allow up to 4 wrapped continuation lines per table row
      if (active.afterChunks.length < 4) {
        active.afterChunks.push(line);
      }
      continue;
    }

    // Track standalone folio lines immediately preceding an ISIN row
    const standaloneFolio =
      /^(?:Folio\s*(?:No\.?)?\s*[:#-]?\s*)?([A-Z0-9]{4,20}(?:\s*\/\s*[A-Z0-9]{1,8})?)$/i.exec(line);
    prevLineFolio = standaloneFolio ? standaloneFolio[1].replace(/\s*\/\s*/g, '/') : null;
  }

  flushActive();

  const holdings = [];
  for (const rec of records) {
    const joined = rec.afterChunks.join(' ').replace(/\s+/g, ' ').trim();
    if (!joined) continue;

    const dateMatch = NAV_DATE_TOKEN_RE.exec(joined);
    const hasDate = Boolean(dateMatch);
    const asOfDate = (dateMatch ? parseCasDate(dateMatch[1]) : null) || docAsOfDate;

    const numMatches = [];
    DECIMAL_NUM_RE.lastIndex = 0;
    let m;
    while ((m = DECIMAL_NUM_RE.exec(joined)) !== null) {
      const val = parseNum(m[1]);
      if (val !== null) {
        const tokenStart = m.index + m[0].indexOf(m[1]);
        numMatches.push({
          val,
          start: tokenStart,
          end: tokenStart + m[1].length,
        });
      }
    }

    if (numMatches.length < 2) continue;

    let beforeDateNums = [];
    let afterDateNums = [];
    if (hasDate) {
      const dateStart = dateMatch.index;
      const dateEnd = dateStart + dateMatch[0].length;
      beforeDateNums = numMatches.filter((n) => n.end <= dateStart).map((n) => n.val);
      afterDateNums = numMatches.filter((n) => n.start >= dateEnd).map((n) => n.val);
    } else {
      beforeDateNums = numMatches.map((n) => n.val);
    }

    const resolved = resolveTabularNumbers(beforeDateNums, afterDateNums, { hasDate });
    if (!resolved || resolved.currentValue === null || resolved.currentValue <= 0) {
      continue;
    }

    // Extract scheme name from text before the first numeric column (+ any wrapped scheme tail after the last numeric column/registrar)
    const firstMetricIdx = Math.min(
      numMatches[0].start,
      hasDate ? dateMatch.index : Number.MAX_SAFE_INTEGER
    );
    const lastMetricEnd = Math.max(
      numMatches[numMatches.length - 1].end,
      hasDate ? dateMatch.index + dateMatch[0].length : 0
    );

    let namePart = joined.slice(0, firstMetricIdx).trim();
    const trailingAfterMetrics = cleanTabularSchemeName(joined.slice(lastMetricEnd));

    // If scheme name wrapped onto the line below the numbers (e.g. "Growth", "Direct Plan - Growth"),
    // append short non-numeric continuation words to complete the scheme name.
    if (
      trailingAfterMetrics &&
      trailingAfterMetrics.length <= 60 &&
      !/\d{4,}|@|www\.|http/i.test(trailingAfterMetrics)
    ) {
      namePart = `${namePart} ${trailingAfterMetrics}`.trim();
    }

    // If scheme name actually appeared BEFORE the ISIN (some NSDL/CDSL tables), use that
    if (cleanTabularSchemeName(namePart).length < 4 && rec.beforeIsin) {
      const altName = cleanTabularSchemeName(
        rec.beforeIsin.replace(rec.folioNumber || '', '')
      );
      if (altName.length >= 4) namePart = altName;
    }

    const schemeName = cleanTabularSchemeName(namePart);
    if (!schemeName || schemeName.length < 3) continue;

    holdings.push({
      name: schemeName.slice(0, 140),
      assetType: 'MUTUAL_FUND',
      institution: inferAmcInstitution(schemeName),
      folioNumber: rec.folioNumber || null,
      isin: rec.isin,
      units: resolved.units,
      nav: resolved.nav,
      investedAmount: Number((resolved.investedAmount ?? resolved.currentValue).toFixed(2)),
      currentValue: Number(resolved.currentValue.toFixed(2)),
      asOfDate,
    });
  }

  return holdings;
};

/**
 * Last-resort fallback for CAMS Portfolio Summary AMC-level tables when a PDF
 * contains only AMC totals (`HDFC Mutual Fund  65,000.00  90,123.73`).
 */
const parsePortfolioSummaryFallback = (lines = []) => {
  const holdings = [];
  const amcRowRe =
    /^([A-Za-z][A-Za-z0-9 &()./-]{3,80}?(?:Mutual\s+Fund|\bMF\b|Asset\s+Management))\s+(?:INR|Rs\.?|₹)?\s*([0-9,]+\.\d{2})\s+(?:INR|Rs\.?|₹)?\s*([0-9,]+\.\d{2})\b/i;

  for (const line of lines) {
    if (/^(?:Total|Grand\s+Total|Sub\s*Total)\b/i.test(line)) continue;
    const m = amcRowRe.exec(line);
    if (!m) continue;
    const name = m[1].replace(/\s+/g, ' ').trim();
    const cost = parseNum(m[2]);
    const market = parseNum(m[3]);
    if (market === null || market <= 0) continue;

    holdings.push({
      name: name.slice(0, 140),
      assetType: 'MUTUAL_FUND',
      institution: inferAmcInstitution(name),
      folioNumber: null,
      isin: null,
      units: null,
      nav: null,
      investedAmount: cost !== null ? Number(cost.toFixed(2)) : Number(market.toFixed(2)),
      currentValue: Number(market.toFixed(2)),
      asOfDate: null,
    });
  }

  return holdings;
};

/**
 * Parses CAMS / KFintech CAS statement text into structured mutual fund holdings.
 * Supports:
 *   1. Detailed CAMS / KFintech CAS (`Folio No:`, `ISIN:`, `Closing Unit Balance:`, `Market Value:`)
 *   2. Tabular CAMS / KFintech / MFCentral / NSDL / CDSL Consolidated Account Summary PDFs
 *   3. AMC-level Portfolio Summary table fallback
 *
 * @param {string} rawText
 */
const parseCasText = (rawText) => {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return {
      holdings: [],
      summary: { count: 0, totalInvested: 0, totalCurrentValue: 0 },
      warnings: ['CAS text is empty.'],
    };
  }

  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  let currentFolio = null;
  let current = null;
  const parsed = [];

  const flushCurrent = () => {
    if (!current || !current.name) {
      current = null;
      return;
    }

    let currentValue = current.currentValue;
    if (
      (currentValue === null || currentValue === undefined) &&
      current.units !== null &&
      current.nav !== null
    ) {
      currentValue = Number((current.units * current.nav).toFixed(2));
    }

    if (currentValue !== null && currentValue !== undefined && currentValue >= 0) {
      parsed.push({
        name: current.name.slice(0, 140),
        assetType: 'MUTUAL_FUND',
        institution: inferAmcInstitution(current.name),
        folioNumber: current.folioNumber || currentFolio || null,
        isin: current.isin || null,
        units: current.units ?? null,
        nav: current.nav ?? null,
        investedAmount: current.investedAmount ?? currentValue,
        currentValue,
        asOfDate: current.asOfDate || null,
      });
    }
    current = null;
  };

  for (const line of lines) {
    const folioMatch = FOLIO_RE.exec(line);
    if (folioMatch) {
      currentFolio = folioMatch[1].trim();
      if (current && !current.folioNumber) current.folioNumber = currentFolio;
    }

    const isinMatch = ISIN_RE.exec(line);
    const looksLikeNewScheme =
      Boolean(isinMatch) ||
      (SCHEME_PREFIX_RE.test(line) &&
        !/closing\s+(?:unit\s+)?balance|valuation|market\s+value|cost\s+value|nav\s+on/i.test(line) &&
        line.length >= 12 &&
        line.length <= 160);

    if (isinMatch) {
      const beforeIsin = line.slice(0, isinMatch.index).replace(/\(\s*$/, '').trim();
      const cleanedName = beforeIsin.replace(/^[A-Z0-9]{2,10}\s*[-–]\s*/, '').replace(/[-–:\s]+$/, '').trim();
      if (current && (current.isin !== isinMatch[1] || current.currentValue !== null || current.units !== null)) {
        flushCurrent();
      }
      if (!current) {
        current = {
          name: cleanedName || current?.name || null,
          isin: isinMatch[1],
          folioNumber: currentFolio,
          units: null,
          nav: null,
          investedAmount: null,
          currentValue: null,
          asOfDate: null,
        };
      } else {
        current.isin = current.isin || isinMatch[1];
        if (!current.name && cleanedName) current.name = cleanedName;
      }
    } else if (looksLikeNewScheme && (!current || current.units !== null || current.currentValue !== null)) {
      flushCurrent();
      const m = SCHEME_PREFIX_RE.exec(line);
      current = {
        name: (m ? m[1] : line).trim(),
        isin: null,
        folioNumber: currentFolio,
        units: null,
        nav: null,
        investedAmount: null,
        currentValue: null,
        asOfDate: null,
      };
    }

    if (!current) continue;

    const unitsMatch = UNITS_RE.exec(line);
    if (unitsMatch) current.units = parseNum(unitsMatch[1]);

    const navMatch = NAV_RE.exec(line);
    if (navMatch) current.nav = parseNum(navMatch[1]);

    const costMatch = COST_RE.exec(line);
    if (costMatch) current.investedAmount = parseNum(costMatch[1]);

    const mktMatch = MARKET_RE.exec(line);
    if (mktMatch) {
      const dateRaw = mktMatch[1] || mktMatch[2];
      const d = parseCasDate(dateRaw);
      if (d) current.asOfDate = d;
      current.currentValue = parseNum(mktMatch[3]);
    }
  }

  flushCurrent();

  const warnings = [];
  let effectiveParsed = parsed;

  if (effectiveParsed.length === 0) {
    effectiveParsed = parseTabularSummaryHoldings(lines);
  }

  if (effectiveParsed.length === 0) {
    const amcFallback = parsePortfolioSummaryFallback(lines);
    if (amcFallback.length > 0) {
      effectiveParsed = amcFallback;
      warnings.push(
        'Parsed AMC-level Portfolio Summary totals (no scheme-level rows were found in this PDF).'
      );
    }
  }

  // Deduplicate by (isin || lowercase name) + (folioNumber || '') keeping the latest entry
  const dedupedMap = new Map();
  for (const h of effectiveParsed) {
    const key = `${h.isin || h.name.toLowerCase()}|${h.folioNumber || ''}`;
    dedupedMap.set(key, h);
  }
  const holdings = [...dedupedMap.values()];

  let totalInvested = 0;
  let totalCurrentValue = 0;
  for (const h of holdings) {
    totalInvested += Number(h.investedAmount || 0);
    totalCurrentValue += Number(h.currentValue || 0);
  }

  if (holdings.length === 0) {
    warnings.push('No mutual fund holdings matched CAMS/KFintech CAS patterns.');
  }

  return {
    holdings,
    summary: {
      count: holdings.length,
      totalInvested: Number(totalInvested.toFixed(2)),
      totalCurrentValue: Number(totalCurrentValue.toFixed(2)),
    },
    warnings,
  };
};

module.exports = {
  MAX_PDF_STREAMS,
  MAX_INFLATED_STREAM_BYTES,
  extractTextFromPdfBuffer,
  parseCasText,
  inferAmcInstitution,
};
