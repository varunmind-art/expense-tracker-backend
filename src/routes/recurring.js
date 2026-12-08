'use strict';

const {
  isSupportedFrequency,
  computeNextExecution,
  listDuePeriods,
  periodKey,
  startOfAppDay,
} = require('../lib/schedule');
const { authorizeCategory } = require('../lib/authorization');
const { parsePositiveAmount, parseBoundedInt } = require('../lib/security');

const registerRecurringRoutes = (app, { prisma, authenticateToken, helpers }) => {
  const {
    normaliseMerchant,
    resolveMerchantAlias,
    upsertManagedMerchant,
    findOwnedCategory,
  } = helpers;

// ==========================================
// 10. RECURRING RULES
// ==========================================

app.get(
  '/api/recurring-rules',
  authenticateToken,
  async (req, res) => {
    try {
      const rules =
        await prisma.recurringRule.findMany({
          where: {
            userId: req.user.id,
          },

          include: {
            category: true,
          },

          orderBy: [
            {
              isActive: 'desc',
            },
            {
              nextExecution: 'asc',
            },
          ],
        });

      res.json(rules);
    } catch (error) {
      res.status(500).json({
        error:
          'Failed to fetch recurring rules.',
      });
    }
  }
);

app.post(
  '/api/recurring-rules',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        description,
        amount,
        frequency,
        dayOfMonth,
        dayOfWeek,
        categoryId,
      } = req.body;

      // P0-8: the category must belong to the authenticated user. A foreign id
      // and a nonexistent one both yield the same 400, so the response cannot be
      // used to probe for another user's categories.
      const categoryCheck = await authorizeCategory(
        findOwnedCategory,
        req.user.id,
        categoryId,
        { requireValue: true }
      );

      if (!categoryCheck.ok) {
        return res
          .status(categoryCheck.status)
          .json({
            error: categoryCheck.error,
          });
      }

      if (
        !description ||
        !String(description).trim() ||
        amount === undefined ||
        amount === null ||
        amount === '' ||
        !frequency ||
        !categoryId
      ) {
        return res.status(400).json({
          error:
            'description, amount, frequency and categoryId are required.',
        });
      }

      const parsedAmount = parsePositiveAmount(amount);
      if (!parsedAmount.ok) {
        return res.status(400).json({ error: parsedAmount.error });
      }

      // P0-4: one shared allowlist, used identically on create and update.
      if (!isSupportedFrequency(frequency)) {
        return res.status(400).json({
          error: 'Invalid frequency.',
        });
      }

      const parsedDayOfMonth = parseBoundedInt(dayOfMonth, 1, 31, 'dayOfMonth');
      if (!parsedDayOfMonth.ok) {
        return res.status(400).json({ error: parsedDayOfMonth.error });
      }

      const parsedDayOfWeek = parseBoundedInt(dayOfWeek, 0, 6, 'dayOfWeek');
      if (!parsedDayOfWeek.ok) {
        return res.status(400).json({ error: parsedDayOfWeek.error });
      }

      const nextExecution =
        computeNextExecution(
          frequency,
          parsedDayOfMonth.value,
          parsedDayOfWeek.value
        );

      const rule =
        await prisma.recurringRule.create({
          data: {
            description:
              String(description).trim(),

            amount: parsedAmount.value,

            frequency,

            dayOfMonth: parsedDayOfMonth.value,

            dayOfWeek: parsedDayOfWeek.value,

            nextExecution,
            isActive: true,

            userId:
              req.user.id,

            categoryId,
          },

          include: {
            category: true,
          },
        });

      res.status(201).json(rule);
    } catch (error) {
      console.error(
        'Create recurring rule error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to create recurring rule.',
      });
    }
  }
);

app.put(
  '/api/recurring-rules/:id',
  authenticateToken,
  async (req, res) => {
    try {
      const {
        description,
        amount,
        frequency,
        dayOfMonth,
        dayOfWeek,
        categoryId,
        isActive,
      } = req.body;

      // P0-8: the category must belong to the authenticated user. A foreign id
      // and a nonexistent one both yield the same 400, so the response cannot be
      // used to probe for another user's categories.
      const categoryCheck = await authorizeCategory(
        findOwnedCategory,
        req.user.id,
        categoryId,
        { rejectNull: true }
      );

      if (!categoryCheck.ok) {
        return res
          .status(categoryCheck.status)
          .json({
            error: categoryCheck.error,
          });
      }

      const existing =
        await prisma.recurringRule.findFirst({
          where: {
            id: req.params.id,
            userId: req.user.id,
          },
        });

      if (!existing) {
        return res.status(404).json({
          error:
            'Recurring rule not found.',
        });
      }

      const newFrequency =
        frequency ||
        existing.frequency;

      // P0-4: PUT previously accepted ANY frequency string, which is how an
      // unsupported value reached the scheduler and duplicated the expense on
      // every run. Validating the resolved value also means a rule can never be
      // saved with an unusable schedule.
      if (!isSupportedFrequency(newFrequency)) {
        return res.status(400).json({
          error: 'Invalid frequency.',
        });
      }

      const parsedAmount =
        amount !== undefined ? parsePositiveAmount(amount) : { ok: true, value: undefined };
      if (!parsedAmount.ok) {
        return res.status(400).json({ error: parsedAmount.error });
      }

      const parsedDayOfMonth =
        dayOfMonth !== undefined
          ? parseBoundedInt(dayOfMonth, 1, 31, 'dayOfMonth')
          : { ok: true, value: existing.dayOfMonth };
      if (!parsedDayOfMonth.ok) {
        return res.status(400).json({ error: parsedDayOfMonth.error });
      }

      const parsedDayOfWeek =
        dayOfWeek !== undefined
          ? parseBoundedInt(dayOfWeek, 0, 6, 'dayOfWeek')
          : { ok: true, value: existing.dayOfWeek };
      if (!parsedDayOfWeek.ok) {
        return res.status(400).json({ error: parsedDayOfWeek.error });
      }

      const newDayOfMonth = parsedDayOfMonth.value;
      const newDayOfWeek = parsedDayOfWeek.value;

      const shouldRecompute =
        frequency !== undefined ||
        dayOfMonth !== undefined ||
        dayOfWeek !== undefined;

      const rule =
        await prisma.recurringRule.update({
          where: {
            id: req.params.id,
          },

          data: {
            ...(description && {
              description:
                String(description).trim(),
            }),

            ...(parsedAmount.value !== undefined && {
              amount: parsedAmount.value,
            }),

            ...(frequency && {
              frequency,
            }),

            ...(dayOfMonth !==
              undefined && {
              dayOfMonth:
                newDayOfMonth,
            }),

            ...(dayOfWeek !==
              undefined && {
              dayOfWeek:
                newDayOfWeek,
            }),

            ...(categoryId && {
              categoryId,
            }),

            ...(isActive !==
              undefined && {
              isActive,
            }),

            ...(shouldRecompute && {
              nextExecution:
                computeNextExecution(
                  newFrequency,
                  newDayOfMonth,
                  newDayOfWeek
                ),
            }),
          },

          include: {
            category: true,
          },
        });

      res.json(rule);
    } catch (error) {
      console.error(
        'Update recurring rule error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to update recurring rule.',
      });
    }
  }
);

app.patch(
  '/api/recurring-rules/:id/toggle',
  authenticateToken,
  async (req, res) => {
    try {
      const existing =
        await prisma.recurringRule.findFirst({
          where: {
            id: req.params.id,
            userId: req.user.id,
          },
        });

      if (!existing) {
        return res.status(404).json({
          error:
            'Recurring rule not found.',
        });
      }

      const updated =
        await prisma.recurringRule.update({
          where: {
            id: req.params.id,
          },
          data: {
            isActive:
              !existing.isActive,
          },
          include: {
            category: true,
          },
        });

      res.json(updated);
    } catch (error) {
      res.status(500).json({
        error:
          'Failed to toggle recurring rule.',
      });
    }
  }
);

app.delete(
  '/api/recurring-rules/:id',
  authenticateToken,
  async (req, res) => {
    try {
      await prisma.recurringRule.delete({
        where: {
          id: req.params.id,
          userId: req.user.id,
        },
      });

      res.json({
        message:
          'Recurring rule deleted.',
      });
    } catch (error) {
      res.status(500).json({
        error:
          'Failed to delete recurring rule.',
      });
    }
  }
);

// ==========================================
// 11. RECURRING CRON
// ==========================================

const processRecurringExpenses =
  async (options = {}) => {
    // P0-5C.1a: injectable Prisma client and clock so tests can run genuinely
    // independent workers. Defaults preserve production behaviour exactly.
    const db = options.prisma || prisma;
    console.log(
      '🔄 Running recurring job...'
    );

    const today = startOfAppDay(options.now ? new Date(options.now) : new Date());

    const rules =
      await db.recurringRule.findMany({
        where: {
          isActive: true,

          nextExecution: {
            lte: today,
          },
        },

        include: {
          user: true,
          category: true,
        },
      });

    for (const rule of rules) {
      try {
        const entryType =
          rule.category?.type ===
          'SAVINGS'
            ? 'SAVINGS'
            : 'EXPENSE';

        // P0-5: advance from the rule's OWN nextExecution rather than from
        // "today", and materialise every period that has come due (bounded by
        // the documented catch-up cap) instead of silently dropping them.
        const due = listDuePeriods(
          rule.frequency,
          rule.dayOfMonth,
          rule.dayOfWeek,
          rule.nextExecution,
          today
        );

        // P0-4: an unusable schedule is skipped and reported. Previously an
        // unsupported frequency fell through the scheduler, which left
        // nextExecution at today and re-fired the rule on every run, creating a
        // duplicate expense indefinitely.
        if (due.invalid) {
          console.error(
            `Skipping recurring rule ${rule.id}: unusable schedule ` +
              `(frequency="${rule.frequency}")`
          );
          continue;
        }

        if (due.periods.length === 0) {
          continue;
        }

        const rawMerchant =
          normaliseMerchant(
            rule.description
          );

        const normMerchant =
          rawMerchant
            ? await resolveMerchantAlias(
                rule.userId,
                rawMerchant,
                db
              )
            : rawMerchant;

        // P0-5A: keep the EXACT timestamp read from PostgreSQL for the
        // concurrency claim, and keep the calendar occurrence date separate.
        // Previously the normalised calendar date was used as the claim key, so
        // any stored value that was not already at local midnight never matched:
        // the claim returned 0, nothing was created and the rule never advanced.
        //
        // `expectedStored` is chained: the first iteration claims on the value as
        // read, and each successful claim sets it to the value just written. A
        // row stored under an older convention is therefore converted on its
        // first successful claim, without touching historical financial records.
        let expectedStored = rule.nextExecution;

        for (const period of due.periods) {
          // Advance from the STORED value; computeNextExecution normalises
          // internally, so the resulting calendar date stays correct.
          const nextExec =
            computeNextExecution(
              rule.frequency,
              rule.dayOfMonth,
              rule.dayOfWeek,
              expectedStored
            );

          if (!nextExec) {
            console.error(
              `Skipping recurring rule ${rule.id}: cannot advance past ` +
                `${expectedStored.toISOString()}`
            );
            break;
          }

          // Idempotency across retries AND concurrent executions.
          //
          // updateMany() puts the stored nextExecution in the WHERE clause, so
          // the claim only matches while it still equals the value this worker
          // read. Of two concurrent runs, exactly one claims each period and the
          // other receives count === 0 and skips it.
          //
          // The claim and the expense are written in ONE transaction, so a
          // failure to insert rolls the claim back rather than losing the
          // period. That makes this at-most-once (no duplicates) WITHOUT being
          // at-most-once-and-lossy.
          const created = await db.$transaction(
            async (tx) => {
              const claim =
                await tx.recurringRule.updateMany({
                  where: {
                    id: rule.id,
                    nextExecution: expectedStored,
                    isActive: true,
                  },
                  data: {
                    nextExecution: nextExec,
                  },
                });

              if (claim.count === 0) {
                return null;
              }

              return tx.expense.create({
                data: {
                  amount: rule.amount,

                  // Dated at the period it was DUE, not at the run date, so a
                  // catch-up entry lands in the correct month.
                  date: period,

                  note:
                    `${rule.description} ` +
                    '(Auto - Recurring)',

                  merchant: normMerchant,

                  isRecurring: true,

                  type: entryType,

                  userId: rule.userId,

                  categoryId: rule.categoryId,
                },
              });
            }
          );

          if (created) {
            expectedStored = nextExec;
            console.log(
              `✅ Auto-created ${entryType} ` +
                `for "${rule.description}" (${periodKey(period)})`
            );
          } else {
            // P0-5A diagnostics: never silently treat an unmatched claim as
            // successful processing. Distinguish an expected concurrency
            // conflict from an unexpected timestamp mismatch, and log only
            // identifiers and timestamps - never amounts or other financial
            // detail.
            const current = await db.recurringRule.findUnique({
              where: { id: rule.id },
              select: { nextExecution: true },
            });
            const movedOn =
              current &&
              current.nextExecution.getTime() !== expectedStored.getTime();

            if (movedOn) {
              console.warn(
                `ℹ️ Recurring rule ${rule.id}: occurrence already claimed ` +
                  `(expected ${expectedStored.toISOString()}, stored ` +
                  `${current.nextExecution.toISOString()}).`
              );
            } else {
              console.warn(
                `⚠️ Recurring rule ${rule.id}: claim matched no row while the ` +
                  `stored nextExecution is unchanged ` +
                  `(expected ${expectedStored.toISOString()}) - occurrence NOT ` +
                  `created; likely a timestamp-convention mismatch.`
              );
            }
            // Stop rather than burning through the remaining catch-up periods
            // against a claim that cannot match. The occurrence stays eligible,
            // so a later run retries it safely.
            break;
          }
        }

        if (normMerchant) {
          await upsertManagedMerchant(
            rule.userId,
            normMerchant,
            db
          );
        }

        if (due.hasMore) {
          console.warn(
            `⚠️ Recurring rule ${rule.id} is further behind than the ` +
              `catch-up cap; the remaining periods will be created on the next run.`
          );
        }
      } catch (error) {
        console.error(
          `❌ Failed to process recurring rule ${rule.id}:`,
          error
        );
      }
    }
  };


  return { processRecurringExpenses };
};

module.exports = { registerRecurringRoutes };
