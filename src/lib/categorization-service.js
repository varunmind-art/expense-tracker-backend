'use strict';

const {
  GENERIC_MERCHANT_PLACEHOLDERS,
  UNMATCHED_RESULT,
  evaluateCategorization,
} = require('./categorization');

const hasNonEmptyText = (val) => typeof val === 'string' && val.trim().length > 0;

/**
 * Prisma-backed Categorization & Self-Learning Service.
 */
const createCategorizationService = (prisma, helpers) => {
  const { normaliseMerchant, resolveMerchantAlias } = helpers;

  /**
   * Suggest category, paymentChannel, and entryType for an incoming transaction.
   */
  const suggestForTransaction = async (
    userId,
    { merchant, rawMerchant, note, amount } = {},
    client = prisma
  ) => {
    const db = client || prisma;
    if (
      !userId ||
      (!hasNonEmptyText(merchant) && !hasNonEmptyText(rawMerchant) && !hasNonEmptyText(note))
    ) {
      return { ...UNMATCHED_RESULT };
    }

    const [rules, merchants] = await Promise.all([
      db.categorizationRule
        ? db.categorizationRule.findMany({
            where: { userId, isActive: true },
            orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
          })
        : Promise.resolve([]),
      db.merchant
        ? db.merchant.findMany({
            where: {
              userId,
              isActive: true,
              OR: [
                { defaultCategoryId: { not: null } },
                { defaultPaymentChannel: { not: null } },
              ],
            },
            select: {
              id: true,
              name: true,
              aliases: true,
              defaultCategoryId: true,
              defaultPaymentChannel: true,
              isActive: true,
            },
          })
        : Promise.resolve([]),
    ]);

    return evaluateCategorization({
      merchant,
      rawMerchant,
      note,
      amount,
      rules,
      merchants,
    });
  };

  /**
   * Best-effort rule telemetry increment. Never fails a transaction write.
   */
  const recordRuleMatch = async (ruleId, client = prisma) => {
    const db = client || prisma;
    if (!ruleId || !db?.categorizationRule?.update) return;
    try {
      await db.categorizationRule.update({
        where: { id: ruleId },
        data: {
          matchCount: { increment: 1 },
          lastMatchedAt: new Date(),
        },
      });
    } catch (err) {
      console.warn('recordRuleMatch warning:', err.message);
    }
  };

  /**
   * Persist learned category, payment channel, and safe alias on the canonical
   * Merchant record whenever a user creates, edits, or confirms a transaction.
   */
  const learnFromCorrection = async (
    userId,
    {
      merchant,
      previousMerchant,
      categoryId,
      paymentChannel,
      onlyIfUnset = false,
    } = {},
    client = prisma
  ) => {
    const db = client || prisma;
    if (!userId || !db?.merchant) return null;

    try {
      const normName = normaliseMerchant(merchant);
      if (!normName || GENERIC_MERCHANT_PLACEHOLDERS.has(normName.toLowerCase())) {
        return null;
      }

      const canonicalName = await resolveMerchantAlias(userId, normName, db);
      if (
        !canonicalName ||
        GENERIC_MERCHANT_PLACEHOLDERS.has(canonicalName.toLowerCase())
      ) {
        return null;
      }

      const existing =
        typeof db.merchant.findUnique === 'function'
          ? await db.merchant.findUnique({
              where: { userId_name: { userId, name: canonicalName } },
            })
          : await db.merchant.findFirst({
              where: { userId, name: canonicalName },
            });

      let safeAliasToAdd = null;
      const prev = normaliseMerchant(previousMerchant);
      if (
        prev &&
        !GENERIC_MERCHANT_PLACEHOLDERS.has(prev.toLowerCase()) &&
        prev.toLowerCase() !== canonicalName.toLowerCase()
      ) {
        const existingAliases = Array.isArray(existing?.aliases) ? existing.aliases : [];
        const alreadyInAliases = existingAliases.some(
          (a) => typeof a === 'string' && a.trim().toLowerCase() === prev.toLowerCase()
        );
        if (!alreadyInAliases) {
          const conflictingOwner = await db.merchant.findFirst({
            where: {
              userId,
              NOT: { name: canonicalName },
              OR: [{ name: prev }, { aliases: { has: prev } }],
            },
          });
          if (!conflictingOwner) {
            safeAliasToAdd = prev;
          }
        }
      }

      const normCatId =
        typeof categoryId === 'string' && categoryId.trim() ? categoryId.trim() : null;
      const normChannel =
        typeof paymentChannel === 'string' && paymentChannel.trim()
          ? paymentChannel.trim()
          : null;

      if (!existing) {
        return await db.merchant.create({
          data: {
            userId,
            name: canonicalName,
            isActive: true,
            aliases: safeAliasToAdd ? [safeAliasToAdd] : [],
            ...(normCatId ? { defaultCategoryId: normCatId } : {}),
            ...(normChannel ? { defaultPaymentChannel: normChannel } : {}),
          },
        });
      }

      const updateData = {};
      if (normCatId && !(onlyIfUnset && existing.defaultCategoryId)) {
        if (existing.defaultCategoryId !== normCatId) {
          updateData.defaultCategoryId = normCatId;
        }
      }
      if (normChannel && !(onlyIfUnset && existing.defaultPaymentChannel)) {
        if (existing.defaultPaymentChannel !== normChannel) {
          updateData.defaultPaymentChannel = normChannel;
        }
      }
      if (safeAliasToAdd) {
        updateData.aliases = [...(existing.aliases || []), safeAliasToAdd];
      }

      if (Object.keys(updateData).length === 0) {
        return existing;
      }

      return await db.merchant.update({
        where: { id: existing.id },
        data: updateData,
      });
    } catch (err) {
      console.warn('learnFromCorrection warning:', err.message);
      return null;
    }
  };

  return {
    suggestForTransaction,
    recordRuleMatch,
    learnFromCorrection,
  };
};

module.exports = { createCategorizationService };
