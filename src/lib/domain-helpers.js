'use strict';

const { DEFAULT_PAYMENT_MODES, slugifyPaymentModeCode } = require('./paymentModes');

/**
 * Shared Prisma-backed domain helpers and payment-mode normalization.
 */
const createDomainHelpers = (prisma) => {
// ==========================================
// HELPERS
// ==========================================

const DEFAULT_CATEGORIES = [
  {
    name: 'Food & Dining',
    icon: '🍔',
    color: '#FF6B6B',
    type: 'EXPENSE',
  },
  {
    name: 'Transport',
    icon: '🚗',
    color: '#4ECDC4',
    type: 'EXPENSE',
  },
  {
    name: 'Shopping',
    icon: '🛍️',
    color: '#45B7D1',
    type: 'EXPENSE',
  },
  {
    name: 'Bills & Utilities',
    icon: '📄',
    color: '#96CEB4',
    type: 'EXPENSE',
  },
  {
    name: 'Entertainment',
    icon: '🎬',
    color: '#FFEEAD',
    type: 'EXPENSE',
  },
  {
    name: 'Healthcare',
    icon: '🏥',
    color: '#D4A5A5',
    type: 'EXPENSE',
  },
  {
    name: 'Education',
    icon: '📚',
    color: '#9B59B6',
    type: 'EXPENSE',
  },
  {
    name: 'Rent',
    icon: '🏠',
    color: '#E67E22',
    type: 'EXPENSE',
  },
  {
    name: 'Salary',
    icon: '💰',
    color: '#2ECC71',
    type: 'EXPENSE',
  },
  {
    name: 'Other',
    icon: '📌',
    color: '#95A5A6',
    type: 'EXPENSE',
  },
  {
    name: 'Mutual Funds',
    icon: '📈',
    color: '#2ECC71',
    type: 'SAVINGS',
  },
  {
    name: 'Emergency Fund',
    icon: '🛟',
    color: '#E74C3C',
    type: 'SAVINGS',
  },
  {
    name: 'Stocks',
    icon: '📊',
    color: '#3498DB',
    type: 'SAVINGS',
  },
];

const seedCategories = async (userId) => {
  const data = DEFAULT_CATEGORIES.map((cat) => ({
    ...cat,
    isDefault: true,
    userId,
  }));

  await prisma.category.createMany({ data });
};

const getUserDefaultCategory = async (userId, client) => {
  const db = client || prisma;
  let category = await db.category.findFirst({
    where: {
      userId,
      name: 'Other',
    },
  });

  if (!category) {
    category = await db.category.findFirst({
      where: {
        userId,
      },
    });
  }

  if (!category) {
    throw new Error('No category found for user.');
  }

  return category;
};

const normaliseMerchant = (merchant) => {
  if (merchant === null || merchant === undefined) {
    return null;
  }

  const trimmed = String(merchant).trim();

  if (!trimmed) {
    return null;
  }

  return trimmed.slice(0, 100);
};

const resolveMerchantAlias = async (
  userId,
  inputName
,
  client
) => {
  const db = client || prisma;
  const name = normaliseMerchant(inputName);

  if (!name) {
    return null;
  }

  const match = await db.merchant.findFirst({
    where: {
      userId,
      OR: [
        {
          name,
        },
        {
          aliases: {
            has: name,
          },
        },
      ],
    },
  });

  return match ? match.name : name;
};

const upsertManagedMerchant = async (
  userId,
  merchantName
,
  client
) => {
  const db = client || prisma;
  const name = normaliseMerchant(merchantName);

  if (!name) {
    return;
  }

  const resolved = await resolveMerchantAlias(
    userId,
    name,
    db
  );

  if (resolved !== name) {
    return;
  }

  try {
    await db.merchant.upsert({
      where: {
        userId_name: {
          userId,
          name,
        },
      },
      update: {},
      create: {
        userId,
        name,
        isActive: true,
      },
    });
  } catch (err) {
    console.error(
      'upsertManagedMerchant error:',
      err.message
    );
  }
};

// ==========================================
// ACCOUNT HELPERS
// ==========================================

const VALID_ACCOUNT_TYPES = [
  'BANK',
  'CREDIT_CARD',
  'CASH',
  'WALLET',
  'UPI',
  'OTHER',
];

const getOwnedAccount = async (
  userId,
  accountId
) => {
  if (!accountId) {
    return null;
  }

  return prisma.account.findFirst({
    where: {
      id: accountId,
      userId,
    },
  });
};

/**
 * Resolves a unique active owned Account matching `last4`.
 * Returns null if zero or multiple active accounts share those 4 digits so an
 * automated capture never links to an ambiguous account.
 */
const findOwnedAccountByLast4 = async (userId, last4) => {
  if (!userId || !last4) {
    return null;
  }

  const matches = await prisma.account.findMany({
    where: {
      userId,
      last4,
      isActive: true,
    },
    take: 2,
  });

  return matches.length === 1 ? matches[0] : null;
};

/**
 * P0-8: the Prisma-backed lookup behind authorizeCategory. It MUST filter by
 * userId; the helper is what enforces the decision, this is only the query.
 */
const findOwnedCategory = (args) =>
  prisma.category.findFirst({
    where: {
      id: args.id,
      userId: args.userId,
    },
    select: {
      id: true,
      userId: true,
      type: true,
    },
  });


// Payment modes accepted from the web form and the Android app. The column is
// Expense.paymentChannel; "payment mode" is the same concept and reuses it
// rather than adding a duplicate field.
const PAYMENT_MODES = ['UPI', 'CARD', 'DEBIT_CARD', 'BANK_TRANSFER', 'CASH', 'WALLET', 'OTHER'];

const PAYMENT_MODE_ALIASES = {
  'CREDIT CARD': 'CARD',
  'CREDIT CARD (DIRECT)': 'CARD',
  'CREDIT_CARD': 'CARD',
  'CARD': 'CARD',
  'DEBIT CARD': 'DEBIT_CARD',
  'DEBIT_CARD': 'DEBIT_CARD',
  'BANK TRANSFER': 'BANK_TRANSFER',
  'BANK_TRANSFER': 'BANK_TRANSFER',
  'NETBANKING': 'BANK_TRANSFER',
  'CASH': 'CASH',
  'WALLET': 'WALLET',
  'UPI': 'UPI',
  'OTHER': 'OTHER',
};

/**
 * @returns {{ok: boolean, value?: string|null, error?: string}}
 */
const normalisePaymentMode = (value) => {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, error: 'Payment mode must be a string.' };
  const trimmed = value.trim();
  if (trimmed === '') return { ok: true, value: null };
  const key = trimmed.toUpperCase();
  const mapped = PAYMENT_MODE_ALIASES[key] || (PAYMENT_MODES.includes(key) ? key : null);
  if (!mapped) return { ok: false, error: 'Invalid payment mode.' };
  return { ok: true, value: mapped };
};

let paymentModeTableReady = false;

/**
 * Idempotent runtime safeguard so deployments that don't run `prisma migrate deploy`
 * automatically still have the PaymentMode table available immediately.
 */
const ensurePaymentModeTable = async () => {
  if (paymentModeTableReady || !prisma || typeof prisma.$executeRawUnsafe !== 'function') {
    return;
  }
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "PaymentMode" (
        "id" TEXT NOT NULL,
        "code" TEXT NOT NULL,
        "label" TEXT NOT NULL,
        "icon" TEXT NOT NULL DEFAULT '💳',
        "color" TEXT NOT NULL DEFAULT '#38bdf8',
        "isDigital" BOOLEAN NOT NULL DEFAULT true,
        "isDefault" BOOLEAN NOT NULL DEFAULT false,
        "sortOrder" INTEGER NOT NULL DEFAULT 0,
        "userId" TEXT NOT NULL,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "PaymentMode_pkey" PRIMARY KEY ("id")
      );
    `);
    await prisma.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "PaymentMode_userId_code_key" ON "PaymentMode"("userId", "code");`
    );
    await prisma.$executeRawUnsafe(
      `CREATE INDEX IF NOT EXISTS "PaymentMode_userId_sortOrder_idx" ON "PaymentMode"("userId", "sortOrder");`
    );
    paymentModeTableReady = true;
  } catch (err) {
    console.warn('ensurePaymentModeTable warning:', err.message);
  }
};

const ensurePaymentModesSeeded = async (userId) => {
  if (!prisma?.paymentMode) return [];
  await ensurePaymentModeTable();
  const existing = await prisma.paymentMode.findMany({
    where: { userId },
    orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
  });
  if (existing.length > 0) return existing;

  await prisma.paymentMode.createMany({
    data: DEFAULT_PAYMENT_MODES.map((m) => ({
      code: m.code,
      label: m.label,
      icon: m.icon,
      color: m.color,
      isDigital: m.isDigital,
      isDefault: m.isDefault,
      sortOrder: m.sortOrder,
      userId,
    })),
    skipDuplicates: true,
  });

  return prisma.paymentMode.findMany({
    where: { userId },
    orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
  });
};

/**
 * Resolve a submitted paymentChannel against both standard built-in codes/aliases
 * AND the authenticated user's custom PaymentMode rows.
 */
const resolvePaymentMode = async (userId, value) => {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, error: 'Payment mode must be a string.' };
  const trimmed = value.trim();
  if (trimmed === '') return { ok: true, value: null };

  const builtin = normalisePaymentMode(trimmed);
  if (builtin.ok) return builtin;

  if (prisma?.paymentMode && userId) {
    try {
      await ensurePaymentModeTable();
      const slug = slugifyPaymentModeCode(trimmed);
      const modes = await prisma.paymentMode.findMany({
        where: { userId },
        select: { code: true, label: true },
      });
      const matched = modes.find(
        (m) =>
          m.code.toUpperCase() === trimmed.toUpperCase() ||
          (slug && m.code.toUpperCase() === slug) ||
          m.label.toLowerCase() === trimmed.toLowerCase()
      );
      if (matched) return { ok: true, value: matched.code };
    } catch {
      // Fall through to validation error if DB lookup fails
    }
  }

  return { ok: false, error: 'Invalid payment mode.' };
};


  return {
    DEFAULT_CATEGORIES,
    seedCategories,
    getUserDefaultCategory,
    normaliseMerchant,
    resolveMerchantAlias,
    upsertManagedMerchant,
    VALID_ACCOUNT_TYPES,
    getOwnedAccount,
    findOwnedAccountByLast4,
    findOwnedCategory,
    PAYMENT_MODES,
    PAYMENT_MODE_ALIASES,
    normalisePaymentMode,
    ensurePaymentModeTable,
    ensurePaymentModesSeeded,
    resolvePaymentMode,
  };
};

module.exports = { createDomainHelpers };
