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
  const m = /(\d{1,2})[-/]([A-Za-z]{3})[-/](\d{2,4})/.exec(raw);
  if (m) {
    const day = Number(m[1]);
    const mIdx = MONTHS_SHORT[m[2].toLowerCase()];
    const rawYear = Number(m[3]);
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    if (mIdx !== undefined && day >= 1 && day <= 31) {
      return new Date(Date.UTC(year, mIdx, day) - 330 * 60000);
    }
  }
  return null;
};

const FOLIO_RE = /Folio\s*(?:No\.?)?\s*[:#-]?\s*([A-Z0-9/-]{4,32})/i;
const ISIN_RE = /\bISIN\s*[:#-]?\s*(INF[A-Z0-9]{9})\b/i;
const SCHEME_PREFIX_RE = /^(?:[A-Z0-9]{2,10}[-–]\s*)?(.+?(?:Fund|Scheme|ETF|Index|Plan|Growth|IDCW|Dividend).*)$/i;
const UNITS_RE = /Closing\s+(?:Unit\s+)?Balance\s*[:#-]?\s*([0-9,]+\.?\d*)/i;
const NAV_RE = /NAV(?:\s+on\s+[0-9]{1,2}[-/][A-Za-z]{3}[-/][0-9]{2,4})?\s*[:#-]?\s*(?:INR|Rs\.?|₹)?\s*([0-9,]+\.?\d*)/i;
const COST_RE = /(?:Total\s+)?Cost\s+Value\s*[:#-]?\s*(?:INR|Rs\.?|₹)?\s*([0-9,]+\.?\d*)/i;
const MARKET_RE =
  /(?:Market\s+Value|Valuation(?:\s+on\s+([0-9]{1,2}[-/][A-Za-z]{3}[-/][0-9]{2,4}))?)\s*(?:on\s+([0-9]{1,2}[-/][A-Za-z]{3}[-/][0-9]{2,4}))?\s*[:#-]?\s*(?:INR|Rs\.?|₹)?\s*([0-9,]+\.?\d*)/i;

/**
 * Parses CAMS / KFintech CAS statement text into structured mutual fund holdings.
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
        !/closing\s+unit|valuation|market\s+value|cost\s+value|nav\s+on/i.test(line) &&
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

  // Deduplicate by (isin || lowercase name) + (folioNumber || '') keeping the latest entry
  const dedupedMap = new Map();
  for (const h of parsed) {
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

  return {
    holdings,
    summary: {
      count: holdings.length,
      totalInvested: Number(totalInvested.toFixed(2)),
      totalCurrentValue: Number(totalCurrentValue.toFixed(2)),
    },
    warnings: holdings.length === 0 ? ['No mutual fund holdings matched CAMS/KFintech CAS patterns.'] : [],
  };
};

module.exports = {
  MAX_PDF_STREAMS,
  MAX_INFLATED_STREAM_BYTES,
  extractTextFromPdfBuffer,
  parseCasText,
  inferAmcInstitution,
};
