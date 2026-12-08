'use strict';

/**
 * Canonical UPI RRN/UTR extraction & cross-source idempotency helpers and
 * accountLast4 validation for automated mobile/SMS expense capture.
 */

const CANONICAL_UPI_RRN_RE = /^UPI_RRN\|(\d{12})$/i;
const LEGACY_UPI_REF_RE = /^[A-Z0-9_-]+\|UPI\|(\d{12})$/i;
const ACCOUNT_LAST4_RE = /^\d{4}$/;

/**
 * Extracts a canonical 12-digit UPI RRN/UTR reference from an externalRef.
 *
 * Recognises both the canonical cross-source format (`UPI_RRN|<12-digit-UTR>`)
 * and legacy single-source Android format (`<SOURCE>|UPI|<12-digit-UTR>`).
 *
 * @param {unknown} externalRef
 * @returns {{ canonicalRef: string, utr: string } | null}
 */
const extractCanonicalUpiRrnRef = (externalRef) => {
  if (typeof externalRef !== 'string') return null;
  const trimmed = externalRef.trim();
  if (!trimmed) return null;

  const canonicalMatch = CANONICAL_UPI_RRN_RE.exec(trimmed);
  if (canonicalMatch) {
    const utr = canonicalMatch[1];
    return { canonicalRef: `UPI_RRN|${utr}`, utr };
  }

  const legacyMatch = LEGACY_UPI_REF_RE.exec(trimmed);
  if (legacyMatch) {
    const utr = legacyMatch[1];
    return { canonicalRef: `UPI_RRN|${utr}`, utr };
  }

  return null;
};

/**
 * Builds a userId-scoped Prisma `where` clause that detects any existing
 * Expense sharing the same 12-digit UPI UTR/RRN regardless of `source`.
 *
 * @param {string} userId
 * @param {{ canonicalRef: string, utr: string }} upiRrn
 */
const buildUpiRrnCrossSourceWhere = (userId, upiRrn) => ({
  userId,
  OR: [
    { externalRef: upiRrn.canonicalRef },
    { externalRef: { endsWith: `|UPI|${upiRrn.utr}` } },
  ],
});

/**
 * Validates optional 4-digit account last4 identifier.
 *
 * @param {unknown} value
 * @returns {{ ok: boolean, value?: string | null, error?: string }}
 */
const normaliseAccountLast4 = (value) => {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') {
    return { ok: false, error: 'accountLast4 must be a 4-digit string.' };
  }
  const trimmed = value.trim();
  if (trimmed === '') return { ok: true, value: null };
  if (!ACCOUNT_LAST4_RE.test(trimmed)) {
    return { ok: false, error: 'accountLast4 must be a 4-digit string.' };
  }
  return { ok: true, value: trimmed };
};

module.exports = {
  extractCanonicalUpiRrnRef,
  buildUpiRrnCrossSourceWhere,
  normaliseAccountLast4,
};
