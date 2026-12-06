'use strict';

/**
 * Pure helpers & default catalog for user-managed Payment Modes.
 *
 * Stored per-user in `PaymentMode`, with `code` matching `Expense.paymentChannel`.
 */

const DEFAULT_PAYMENT_MODES = Object.freeze([
  { code: 'UPI', label: 'UPI', icon: '⚡', color: '#38bdf8', isDigital: true, isDefault: true, sortOrder: 1 },
  { code: 'CARD', label: 'Credit Card', icon: '💳', color: '#a78bfa', isDigital: true, isDefault: true, sortOrder: 2 },
  { code: 'DEBIT_CARD', label: 'Debit Card', icon: '🏧', color: '#34d399', isDigital: true, isDefault: true, sortOrder: 3 },
  { code: 'BANK_TRANSFER', label: 'Bank Transfer', icon: '🏦', color: '#60a5fa', isDigital: true, isDefault: true, sortOrder: 4 },
  { code: 'WALLET', label: 'Wallet', icon: '👛', color: '#f472b6', isDigital: true, isDefault: true, sortOrder: 5 },
  { code: 'CASH', label: 'Cash', icon: '💵', color: '#fbbf24', isDigital: false, isDefault: true, sortOrder: 6 },
  { code: 'OTHER', label: 'Other', icon: '🧾', color: '#2dd4bf', isDigital: true, isDefault: true, sortOrder: 7 },
]);

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

/**
 * Convert a human label like "Pluxee Meal Card" into a stable paymentChannel
 * code like "PLUXEE_MEAL_CARD" (uppercase A-Z0-9_, max 40 chars).
 */
function slugifyPaymentModeCode(input) {
  if (typeof input !== 'string') return '';
  return input
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
}

/**
 * Validate create / update payload for a PaymentMode.
 *
 * @param {object} body
 * @param {{ partial?: boolean }} opts
 * @returns {{ ok: boolean, data?: object, error?: string }}
 */
function validatePaymentModeInput(body = {}, { partial = false } = {}) {
  const data = {};

  if (!partial || body.label !== undefined) {
    if (typeof body.label !== 'string' || !body.label.trim()) {
      return { ok: false, error: 'Payment mode name is required.' };
    }
    const label = body.label.trim();
    if (label.length > 50) {
      return { ok: false, error: 'Payment mode name must be 50 characters or fewer.' };
    }
    data.label = label;
  }

  if (!partial) {
    const rawCode = typeof body.code === 'string' && body.code.trim() ? body.code : data.label;
    const code = slugifyPaymentModeCode(rawCode);
    if (!code) {
      return { ok: false, error: 'Payment mode name must include letters or numbers.' };
    }
    data.code = code;
  }

  if (body.icon !== undefined) {
    if (typeof body.icon !== 'string' || !body.icon.trim() || body.icon.trim().length > 8) {
      return { ok: false, error: 'Icon must be a short emoji or symbol.' };
    }
    data.icon = body.icon.trim();
  } else if (!partial) {
    data.icon = '💳';
  }

  if (body.color !== undefined) {
    if (typeof body.color !== 'string' || !HEX_COLOR_RE.test(body.color.trim())) {
      return { ok: false, error: 'Color must be a 6-digit hex color (e.g. #38bdf8).' };
    }
    data.color = body.color.trim().toLowerCase();
  } else if (!partial) {
    data.color = '#38bdf8';
  }

  if (body.isDigital !== undefined) {
    data.isDigital = Boolean(body.isDigital);
  } else if (!partial) {
    data.isDigital = true;
  }

  if (body.sortOrder !== undefined) {
    const order = Number(body.sortOrder);
    if (!Number.isInteger(order) || order < 0 || order > 1000) {
      return { ok: false, error: 'sortOrder must be an integer between 0 and 1000.' };
    }
    data.sortOrder = order;
  }

  return { ok: true, data };
}

module.exports = {
  DEFAULT_PAYMENT_MODES,
  slugifyPaymentModeCode,
  validatePaymentModeInput,
};
