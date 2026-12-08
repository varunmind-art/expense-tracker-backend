'use strict';

const { authorizeCategory } = require('../lib/authorization');
const { APP_UTC_OFFSET_MINUTES } = require('../lib/schedule');
const {
  monthRange,
  monthRangeForInstant,
  previousMonthLabel,
  shiftMonths,
  isWithin,
} = require('../lib/dateRange');

const registerMerchantRoutes = (app, { prisma, authenticateToken, helpers }) => {
  const { normaliseMerchant, resolveMerchantAlias, findOwnedCategory, resolvePaymentMode } = helpers;

// ==========================================
// 3. MERCHANTS
// ==========================================

app.get(
  '/api/merchants',
  authenticateToken,
  async (req, res) => {
    try {
      const rows =
        await prisma.expense.findMany({
          where: {
            userId: req.user.id,
            merchant: {
              not: null,
            },
          },
          select: {
            merchant: true,
            date: true,
          },
          orderBy: {
            date: 'desc',
          },
        });

      const map = {};

      rows.forEach((row) => {
        const name =
          (row.merchant || '').trim();

        if (!name) {
          return;
        }

        if (!map[name]) {
          map[name] = {
            name,
            count: 0,
            lastDate: row.date,
          };
        }

        map[name].count += 1;

        if (
          row.date >
          map[name].lastDate
        ) {
          map[name].lastDate =
            row.date;
        }
      });

      res.json(
        Object.values(map).sort(
          (a, b) =>
            b.count - a.count
        )
      );
    } catch (error) {
      res.status(500).json({
        error:
          'Failed to fetch merchants.',
      });
    }
  }
);

// Merchant stats with alias resolution
// and category breakdown.
app.get(
  '/api/merchants/stats',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        month,
      } = req.query;

      // P0-6A: one shared, validated, half-open window for the selected month
      // and for the previous month. Both the database query below and the
      // in-memory filters derive from these objects, so they cannot disagree.
      const window = month
        ? monthRange(month)
        : monthRangeForInstant(new Date());

      if (!window) {
        return res.status(400).json({
          error: 'Invalid month. Expected YYYY-MM.',
        });
      }

      const prevWindow = monthRange(
        previousMonthLabel(window.label)
      );

      // Business logic preserved: the all-time figures remain a rolling
      // 12-month lookback from now. Only the arithmetic is hardened, because
      // setMonth(getMonth() - 12) on 29 February drifts to 1 March.
      const twelveMonthCutoff = shiftMonths(
        new Date(),
        -12
      );

      const allRecent =
        await prisma.expense.findMany({
          where: {
            userId: req.user.id,
            type: 'EXPENSE',
            merchant: {
              not: null,
            },
            date: {
              gte: twelveMonthCutoff,
            },
          },
          include: {
            category: true,
          },
          orderBy: {
            date: 'desc',
          },
        });

      const allMerchantRecords =
        await prisma.merchant.findMany({
          where: {
            userId: req.user.id,
          },
          select: {
            name: true,
            aliases: true,
          },
        });

      const aliasMap = {};

      allMerchantRecords.forEach(
        (merchantRecord) => {
          aliasMap[
            merchantRecord.name
          ] = merchantRecord.name;

          merchantRecord.aliases.forEach(
            (alias) => {
              aliasMap[alias] =
                merchantRecord.name;
            }
          );
        }
      );

      const merchantMap = {};

      allRecent.forEach((expense) => {
        const rawName =
          (expense.merchant || '').trim();

        if (!rawName) {
          return;
        }

        const name =
          aliasMap[rawName] ||
          rawName;

        if (!merchantMap[name]) {
          merchantMap[name] = {
            name,
            monthSpent: 0,
            monthCount: 0,
            prevMonthSpent: 0,
            prevMonthCount: 0,
            allTimeSpent: 0,
            allTimeCount: 0,
            lastDate: expense.date,
            categoryCounts: {},
            categoryIcons: {},
            categoryAmounts: {},
          };
        }

        const merchant =
          merchantMap[name];

        const amount =
          parseFloat(
            expense.amount || 0
          );

        merchant.allTimeSpent +=
          amount;

        merchant.allTimeCount += 1;

        if (
          expense.date >
          merchant.lastDate
        ) {
          merchant.lastDate =
            expense.date;
        }

        const categoryName =
          expense.category?.name ||
          'Uncategorized';

        const categoryIcon =
          expense.category?.icon ||
          '📌';

        merchant.categoryCounts[
          categoryName
        ] =
          (merchant.categoryCounts[
            categoryName
          ] || 0) + 1;

        merchant.categoryAmounts[
          categoryName
        ] =
          (merchant.categoryAmounts[
            categoryName
          ] || 0) + amount;

        merchant.categoryIcons[
          categoryName
        ] = categoryIcon;

        if (isWithin(window, expense.date)) {
          merchant.monthSpent +=
            amount;

          merchant.monthCount += 1;
        }

        if (isWithin(prevWindow, expense.date)) {
          merchant.prevMonthSpent +=
            amount;

          merchant.prevMonthCount +=
            1;
        }
      });

      const merchants =
        Object.values(merchantMap)
          .map((merchant) => {
            let primaryCategory =
              null;

            let maxCount = 0;

            Object.entries(
              merchant.categoryCounts
            ).forEach(
              ([name, count]) => {
                if (
                  count > maxCount
                ) {
                  maxCount = count;

                  primaryCategory = {
                    name,
                    icon:
                      merchant
                        .categoryIcons[
                        name
                      ] || '📌',
                  };
                }
              }
            );

            let trend = 'flat';

            if (
              merchant.prevMonthSpent ===
                0 &&
              merchant.monthSpent > 0
            ) {
              trend = 'new';
            } else if (
              merchant.prevMonthSpent > 0
            ) {
              const change =
                ((merchant.monthSpent -
                  merchant.prevMonthSpent) /
                  merchant.prevMonthSpent) *
                100;

              if (change > 10) {
                trend = 'up';
              } else if (
                change < -10
              ) {
                trend = 'down';
              }
            }

            return {
              name: merchant.name,

              monthSpent:
                merchant.monthSpent,

              monthCount:
                merchant.monthCount,

              monthAvg:
                merchant.monthCount > 0
                  ? merchant.monthSpent /
                    merchant.monthCount
                  : 0,

              prevMonthSpent:
                merchant.prevMonthSpent,

              allTimeSpent:
                merchant.allTimeSpent,

              allTimeCount:
                merchant.allTimeCount,

              lastDate:
                merchant.lastDate,

              primaryCategory,

              trend,

              categoryBreakdown:
                Object.entries(
                  merchant.categoryAmounts
                )
                  .map(
                    ([
                      name,
                      amount,
                    ]) => ({
                      name,

                      icon:
                        merchant
                          .categoryIcons[
                          name
                        ] || '📌',

                      amount,

                      count:
                        merchant
                          .categoryCounts[
                          name
                        ] || 0,

                      pct:
                        merchant
                          .allTimeSpent >
                        0
                          ? (amount /
                              merchant
                                .allTimeSpent) *
                            100
                          : 0,
                    })
                  )
                  .sort(
                    (a, b) =>
                      b.amount -
                      a.amount
                  ),
            };
          })
          .filter(
            (merchant) =>
              merchant.monthCount > 0 ||
              merchant.prevMonthCount >
                0
          )
          .sort(
            (a, b) =>
              b.monthSpent -
              a.monthSpent
          );

      res.json({
        month: window.label,
        merchants,
      });
    } catch (error) {
      console.error(
        'Merchant stats error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to fetch merchant stats.',
      });
    }
  }
);

app.get(
  '/api/merchants/transactions',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        name,
        limit,
      } = req.query;

      if (!name) {
        return res.status(400).json({
          error:
            'Merchant name is required.',
        });
      }

      const take = Math.min(
        parseInt(limit) || 10,
        50
      );

      const merchant =
        await prisma.merchant.findFirst({
          where: {
            userId: req.user.id,
            name,
          },
        });

      const aliases =
        merchant?.aliases || [];

      const namesToMatch = [
        name,
        ...aliases,
      ];

      const transactions =
        await prisma.expense.findMany({
          where: {
            userId: req.user.id,
            merchant: {
              in: namesToMatch,
            },
          },
          include: {
            category: true,
          },
          orderBy: {
            date: 'desc',
          },
          take,
        });

      res.json({
        merchant: name,
        aliases,
        transactions,
      });
    } catch (error) {
      console.error(
        'Merchant transactions error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to fetch transactions.',
      });
    }
  }
);

app.get(
  '/api/merchants/frequency',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        name,
      } = req.query;

      if (!name) {
        return res.status(400).json({
          error:
            'Merchant name is required.',
        });
      }

      const merchantRec =
        await prisma.merchant.findFirst({
          where: {
            userId: req.user.id,
            name,
          },
        });

      const aliases =
        merchantRec?.aliases || [];

      const namesToMatch = [
        name,
        ...aliases,
      ];

      const expenses =
        await prisma.expense.findMany({
          where: {
            userId: req.user.id,
            merchant: {
              in: namesToMatch,
            },
            type: 'EXPENSE',
          },
          orderBy: {
            date: 'desc',
          },
        });

      const matrix =
        Array.from(
          {
            length: 5,
          },
          () => Array(7).fill(0)
        );

      const amountMatrix =
        Array.from(
          {
            length: 5,
          },
          () => Array(7).fill(0)
        );

      const byDayOfWeek =
        Array(7).fill(0);

      const byWeekOfMonth =
        Array(5).fill(0);

      const byHour =
        Array(24).fill(0);

      let totalVisits = 0;
      let totalAmount = 0;
      let earliestDate = null;
      let latestDate = null;

      expenses.forEach((expense) => {
        const date =
          new Date(expense.date);
        const appLocal = new Date(
          date.getTime() + APP_UTC_OFFSET_MINUTES * 60000
        );

        const dayOfWeek =
          appLocal.getUTCDay();

        const dayOfMonth =
          appLocal.getUTCDate();

        const week = Math.min(
          4,
          Math.floor(
            (dayOfMonth - 1) / 7
          )
        );

        const amount =
          parseFloat(
            expense.amount || 0
          );

        matrix[week][dayOfWeek] += 1;

        amountMatrix[
          week
        ][dayOfWeek] += amount;

        byDayOfWeek[
          dayOfWeek
        ] += 1;

        byWeekOfMonth[
          week
        ] += 1;

        byHour[
          appLocal.getUTCHours()
        ] += 1;

        totalVisits += 1;
        totalAmount += amount;

        if (
          !earliestDate ||
          date < earliestDate
        ) {
          earliestDate = date;
        }

        if (
          !latestDate ||
          date > latestDate
        ) {
          latestDate = date;
        }
      });

      const maxDow =
        Math.max(...byDayOfWeek);

      const busiestDowIndex =
        byDayOfWeek.indexOf(maxDow);

      const DAY_NAMES = [
        'Sunday',
        'Monday',
        'Tuesday',
        'Wednesday',
        'Thursday',
        'Friday',
        'Saturday',
      ];

      const maxHour =
        Math.max(...byHour);

      const busiestHourIndex =
        byHour.indexOf(maxHour);

      res.json({
        merchant: name,
        aliases,
        totalVisits,
        totalAmount,

        avgPerVisit:
          totalVisits > 0
            ? totalAmount /
              totalVisits
            : 0,

        earliestDate,
        latestDate,

        matrix,
        amountMatrix,
        byDayOfWeek,
        byWeekOfMonth,
        byHour,

        busiestDay:
          maxDow > 0
            ? DAY_NAMES[
                busiestDowIndex
              ]
            : null,

        busiestHour:
          maxHour > 0
            ? busiestHourIndex
            : null,
      });
    } catch (error) {
      console.error(
        'Frequency error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to fetch frequency.',
      });
    }
  }
);

// ==========================================
// 4. MANAGED MERCHANT LIST
// ==========================================

app.get(
  '/api/merchant-list',
  authenticateToken,
  async (req, res) => {
    try {
      const merchants =
        await prisma.merchant.findMany({
          where: {
            userId: req.user.id,
          },
          include: {
            defaultCategory: {
              select: { id: true, name: true, icon: true, color: true, type: true },
            },
          },
          orderBy: [
            {
              isActive: 'desc',
            },
            {
              name: 'asc',
            },
          ],
        });

      res.json(merchants);
    } catch (error) {
      console.error(
        'List merchant error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to fetch merchant list.',
      });
    }
  }
);

app.post(
  '/api/merchant-list',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        name,
        isActive,
        defaultCategoryId,
        defaultPaymentChannel,
      } = req.body;

      if (!name || !name.trim()) {
        return res.status(400).json({
          error:
            'Merchant name is required.',
        });
      }

      if (defaultCategoryId !== undefined && defaultCategoryId !== null && defaultCategoryId !== '') {
        const categoryCheck = await authorizeCategory(
          findOwnedCategory,
          req.user.id,
          defaultCategoryId
        );
        if (!categoryCheck.ok) {
          return res.status(categoryCheck.status).json({ error: categoryCheck.error });
        }
      }

      let resolvedChannel;
      if (defaultPaymentChannel !== undefined) {
        const modeCheck = await resolvePaymentMode(req.user.id, defaultPaymentChannel);
        if (!modeCheck.ok) {
          return res.status(400).json({ error: modeCheck.error });
        }
        resolvedChannel = modeCheck.value;
      }

      const merchant =
        await prisma.merchant.create({
          data: {
            name:
              name
                .trim()
                .slice(0, 100),
            isActive:
              isActive !== false,
            ...(defaultCategoryId !== undefined && {
              defaultCategoryId: defaultCategoryId || null,
            }),
            ...(resolvedChannel !== undefined && {
              defaultPaymentChannel: resolvedChannel,
            }),
            userId: req.user.id,
          },
          include: {
            defaultCategory: {
              select: { id: true, name: true, icon: true, color: true, type: true },
            },
          },
        });

      res.status(201).json(merchant);
    } catch (error) {
      if (
        error.code === 'P2002'
      ) {
        return res.status(409).json({
          error:
            'This merchant already exists.',
        });
      }

      console.error(
        'Create merchant error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to create merchant.',
      });
    }
  }
);

app.put(
  '/api/merchant-list/:id',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        name,
        isActive,
        defaultCategoryId,
        defaultPaymentChannel,
      } = req.body;

      const existing =
        await prisma.merchant.findFirst({
          where: {
            id: req.params.id,
            userId: req.user.id,
          },
        });

      if (!existing) {
        return res.status(404).json({
          error:
            'Merchant not found.',
        });
      }

      if (defaultCategoryId !== undefined && defaultCategoryId !== null && defaultCategoryId !== '') {
        const categoryCheck = await authorizeCategory(
          findOwnedCategory,
          req.user.id,
          defaultCategoryId
        );
        if (!categoryCheck.ok) {
          return res.status(categoryCheck.status).json({ error: categoryCheck.error });
        }
      }

      let resolvedChannel;
      if (defaultPaymentChannel !== undefined) {
        const modeCheck = await resolvePaymentMode(req.user.id, defaultPaymentChannel);
        if (!modeCheck.ok) {
          return res.status(400).json({ error: modeCheck.error });
        }
        resolvedChannel = modeCheck.value;
      }

      const updated =
        await prisma.merchant.update({
          where: {
            id: req.params.id,
          },
          data: {
            ...(name !== undefined &&
              name.trim() && {
                name:
                  name
                    .trim()
                    .slice(0, 100),
              }),

            ...(isActive !==
              undefined && {
              isActive,
            }),

            ...(defaultCategoryId !== undefined && {
              defaultCategoryId: defaultCategoryId || null,
            }),

            ...(resolvedChannel !== undefined && {
              defaultPaymentChannel: resolvedChannel,
            }),
          },
          include: {
            defaultCategory: {
              select: { id: true, name: true, icon: true, color: true, type: true },
            },
          },
        });

      res.json(updated);
    } catch (error) {
      if (
        error.code === 'P2002'
      ) {
        return res.status(409).json({
          error:
            'A merchant with this name already exists.',
        });
      }

      console.error(
        'Update merchant error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to update merchant.',
      });
    }
  }
);

app.delete(
  '/api/merchant-list/:id',
  authenticateToken,
  async (req, res) => {
    try {
      await prisma.merchant.delete({
        where: {
          id: req.params.id,
          userId: req.user.id,
        },
      });

      res.json({
        message:
          'Merchant removed.',
      });
    } catch (error) {
      console.error(
        'Delete merchant error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to delete merchant.',
      });
    }
  }
);

app.post(
  '/api/merchant-list/import-existing',
  authenticateToken,
  async (req, res) => {
    try {
      const rows =
        await prisma.expense.findMany({
          where: {
            userId: req.user.id,
            merchant: {
              not: null,
            },
          },
          select: {
            merchant: true,
          },
        });

      const uniqueNames =
        new Set();

      rows.forEach((row) => {
        const name =
          (row.merchant || '').trim();

        if (name) {
          uniqueNames.add(name);
        }
      });

      const existing =
        await prisma.merchant.findMany({
          where: {
            userId: req.user.id,
          },
          select: {
            name: true,
          },
        });

      const existingSet =
        new Set(
          existing.map(
            (merchant) =>
              merchant.name
          )
        );

      let added = 0;
      let skipped = 0;

      for (
        const name of uniqueNames
      ) {
        if (
          existingSet.has(name)
        ) {
          skipped++;
          continue;
        }

        try {
          await prisma.merchant.create({
            data: {
              userId: req.user.id,
              name,
              isActive: true,
            },
          });

          existingSet.add(name);
          added++;
        } catch (err) {
          console.error(
            `Import skip for "${name}":`,
            err.message
          );

          skipped++;
        }
      }

      res.json({
        message: 'Import complete',
        added,
        skipped,
      });
    } catch (error) {
      console.error(
        'Import merchants error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to import merchants.',
      });
    }
  }
);

app.post(
  '/api/merchant-list/:id/aliases',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        alias,
      } = req.body;

      if (
        !alias ||
        !alias.trim()
      ) {
        return res.status(400).json({
          error: 'Alias is required.',
        });
      }

      const cleanAlias =
        alias
          .trim()
          .slice(0, 100);

      const merchant =
        await prisma.merchant.findFirst({
          where: {
            id: req.params.id,
            userId: req.user.id,
          },
        });

      if (!merchant) {
        return res.status(404).json({
          error:
            'Merchant not found.',
        });
      }

      const conflict =
        await prisma.merchant.findFirst({
          where: {
            userId: req.user.id,

            NOT: {
              id: merchant.id,
            },

            OR: [
              {
                name: cleanAlias,
              },
              {
                aliases: {
                  has: cleanAlias,
                },
              },
            ],
          },
        });

      if (conflict) {
        return res.status(409).json({
          error:
            `"${cleanAlias}" already belongs to ` +
            `${conflict.name}.`,
        });
      }

      if (
        merchant.aliases.includes(
          cleanAlias
        )
      ) {
        return res.json(
          merchant
        );
      }

      const updated =
        await prisma.merchant.update({
          where: {
            id: merchant.id,
          },
          data: {
            aliases: {
              push: cleanAlias,
            },
          },
        });

      res.json(updated);
    } catch (error) {
      console.error(
        'Add alias error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to add alias.',
      });
    }
  }
);

app.delete(
  '/api/merchant-list/:id/aliases/:alias',
  authenticateToken,
  async (req, res) => {
    try {
      const alias =
        decodeURIComponent(
          req.params.alias
        );

      const merchant =
        await prisma.merchant.findFirst({
          where: {
            id: req.params.id,
            userId: req.user.id,
          },
        });

      if (!merchant) {
        return res.status(404).json({
          error:
            'Merchant not found.',
        });
      }

      const updated =
        await prisma.merchant.update({
          where: {
            id: merchant.id,
          },
          data: {
            aliases:
              merchant.aliases.filter(
                (item) =>
                  item !== alias
              ),
          },
        });

      res.json(updated);
    } catch (error) {
      console.error(
        'Remove alias error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to remove alias.',
      });
    }
  }
);

};

module.exports = { registerMerchantRoutes };
