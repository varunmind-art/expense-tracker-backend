'use strict';

const { google } = require('googleapis');
const { authorizeCategory } = require('../lib/authorization');
const {
  signGmailOAuthState,
  verifyGmailOAuthState,
  createGmailOAuthClient,
  parsePositiveAmount,
  parseOptionalDate,
} = require('../lib/security');
const {
  YES_BANK_INBOX_QUERY,
  getHeader,
  extractEmailBody,
  isYesBankTransactionAlert,
  parseYesBankEmail,
  listAllMatchingMessageIds,
} = require('../lib/gmailParser');
const { buildEmiSuggestion } = require('../lib/emiMatcher');
const { recordLoanPayment } = require('../lib/loanPaymentRecorder');

const registerGmailRoutes = (app, { prisma, authenticateToken, helpers, categorization }) => {
  const {
    getUserDefaultCategory,
    normaliseMerchant,
    resolveMerchantAlias,
    upsertManagedMerchant,
    getOwnedAccount,
    findOwnedCategory,
    resolvePaymentMode,
  } = helpers;

// ==========================================
// 12. GMAIL
// ==========================================

// Per-request OAuth2 client factory lives in src/lib/security.js so concurrent
// Gmail requests never share or overwrite credentials on a singleton client.

const createSyncError = (message, statusCode = 500, code = undefined) => {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
};

const processGmailReceipts =
  async (userId) => {
    console.log(
      `📧 Processing Gmail receipts for user ${userId}`
    );

    const user =
      await prisma.user.findUnique({
        where: {
          id: userId,
        },
      });

    if (!user) {
      throw createSyncError('User not found.', 404);
    }

    if (
      !user.gmailRefreshToken
    ) {
      throw createSyncError(
        'Gmail is not connected. Connect Gmail in Settings first.',
        400
      );
    }

    const userOAuthClient = createGmailOAuthClient(google);
    userOAuthClient.setCredentials({
      refresh_token:
        user.gmailRefreshToken,
    });

    try {
      const tokenRes = await userOAuthClient.getAccessToken();
      if (!tokenRes?.token) {
        throw new Error('Empty access token returned by Google OAuth.');
      }
    } catch (error) {
      console.error(
        '❌ Failed to refresh Gmail access token:',
        error.message
      );
      // Use 422 (never 401) so the frontend's app-session 401 interceptor
      // does not log the user out when upstream Google OAuth needs re-linking.
      throw createSyncError(
        'Gmail authorization expired or was revoked. Please click Disconnect and Connect Gmail again in Settings.',
        422,
        'GMAIL_REAUTH_REQUIRED'
      );
    }

    const gmail =
      google.gmail({
        version: 'v1',
        auth: userOAuthClient,
      });

    const sevenDaysAgo =
      new Date();

    sevenDaysAgo.setDate(
      sevenDaysAgo.getDate() - 7
    );

    const recentReceiptsQuery =
      `from:(amazon.in OR amazonpay.in OR ` +
      `swiggy.in OR zomato.com OR uber.com OR ` +
      `flipkart.com OR yesbank.in OR ` +
      `"syes.bank.in" OR "yes.bank.in" OR ` +
      `"yesbank" OR icici.bank.in) ` +
      `after:${Math.floor(
        sevenDaysAgo.getTime() /
          1000
      )}`;

    // 1. Fetch ALL "YES BANK - Transaction Alert" emails in Gmail inbox (no 7-day limit, paginated)
    // 2. Also fetch recent 7-day receipts from other configured senders
    let messages = [];

    try {
      const [yesBankInboxMessages, recentMessages] = await Promise.all([
        listAllMatchingMessageIds(gmail, YES_BANK_INBOX_QUERY, 500),
        listAllMatchingMessageIds(gmail, recentReceiptsQuery, 100),
      ]);

      const seenIds = new Set();
      for (const stub of [...yesBankInboxMessages, ...recentMessages]) {
        if (stub?.id && !seenIds.has(stub.id)) {
          seenIds.add(stub.id);
          messages.push(stub);
        }
      }
    } catch (error) {
      console.error(
        '❌ Gmail API list error:',
        error.message
      );

      const upstreamStatus = error?.code || error?.response?.status;
      if (upstreamStatus === 401 || /invalid_grant|invalid credentials/i.test(String(error?.message || ''))) {
        throw createSyncError(
          'Gmail authorization expired or was revoked. Please click Disconnect and Connect Gmail again in Settings.',
          422,
          'GMAIL_REAUTH_REQUIRED'
        );
      }

      throw error;
    }

    if (
      messages.length === 0
    ) {
      return {
        pendingImported: 0,
        alreadySynced: 0,
        expensesImported: 0,
        scannedMessages: 0,
        message: 'Inbox synced — no new YES BANK alerts or receipts found.',
      };
    }

    let defaultCategory = null;

    try {
      defaultCategory =
        await getUserDefaultCategory(
          userId
        );
    } catch (error) {
      console.warn(
        '⚠️ Could not resolve default category for auto-imports:',
        error.message
      );
    }

    let pendingImported = 0;
    let alreadySynced = 0;
    let importedCount = 0;

    for (
      const message of messages
    ) {
      try {
        const msgData =
          await gmail.users.messages.get({
            userId: 'me',
            id: message.id,
            format: 'full',
          });

        const payload =
          msgData.data.payload || {};
        const headers = payload.headers || [];
        const subject = getHeader(headers, 'Subject');
        const sender = getHeader(headers, 'From');
        const snippet = msgData.data.snippet || '';
        const body = extractEmailBody(payload, snippet);

        if (isYesBankTransactionAlert({ subject, sender })) {
          const parsed =
            parseYesBankEmail(
              subject,
              body,
              snippet
            );

          if (parsed.amount && parsed.amount > 0) {
            const existing =
              await prisma.pendingImport.findFirst({
                where: {
                  userId,
                  sourceId: message.id,
                  source: 'GMAIL_YESBANK',
                },
              });

            if (existing) {
              alreadySynced += 1;
            } else {
              const resolvedMerchant = await resolveMerchantAlias(
                userId,
                parsed.merchant || 'YES BANK Transaction'
              );
              const internalDate = msgData.data.internalDate
                ? new Date(parseInt(msgData.data.internalDate, 10))
                : new Date();
              const suggestion = categorization
                ? await categorization.suggestForTransaction(userId, {
                    merchant: resolvedMerchant,
                    rawMerchant: parsed.rawMerchant || parsed.merchant,
                    note: parsed.note || subject,
                    amount: parsed.amount,
                  })
                : null;

              await prisma.pendingImport.create({
                data: {
                  userId,
                  amount: parsed.amount,
                  date: parsed.transactionDate || internalDate,
                  merchant: resolvedMerchant || parsed.merchant || 'YES BANK Transaction',
                  note: parsed.note || subject,
                  categoryId: suggestion?.categoryId || null,
                  source: 'GMAIL_YESBANK',
                  sourceId: message.id,
                  status: 'pending',
                },
              });
              if (suggestion?.ruleId && categorization) {
                await categorization.recordRuleMatch(suggestion.ruleId);
              }
              pendingImported += 1;
            }
          }

          continue;
        }

        if (!defaultCategory) {
          continue;
        }

        let amountMatch =
          body.match(
            /(?:Rs|₹|INR)\s*([\d,]+(?:\.\d{2})?)/i
          );

        if (!amountMatch) {
          amountMatch =
            body.match(
              /([\d,]+\.\d{2})\s*(?:was paid|paid|spent)/i
            );
        }

        if (!amountMatch) {
          amountMatch =
            subject.match(
              /(?:Rs|₹|INR)\s*([\d,]+(?:\.\d{2})?)/i
            );
        }

        if (!amountMatch) {
          continue;
        }

        const amount =
          parseFloat(
            amountMatch[1].replace(
              /,/g,
              ''
            )
          );

        const subjectLower =
          subject.toLowerCase();

        const bodyLower =
          body.toLowerCase();

        const skipKeywords = [
          'cashback',
          'refund',
          'delivery',
          'order has been received',
          'delivered',
          'received',
        ];

        if (
          skipKeywords.some(
            (keyword) =>
              subjectLower.includes(
                keyword
              ) ||
              bodyLower.includes(
                keyword
              )
          )
        ) {
          continue;
        }

        const existing =
          await prisma.expense.findFirst({
            where: {
              userId,
              amount,

              note: {
                contains: subject,
              },

              date: {
                gte:
                  sevenDaysAgo,
              },
            },
          });

        if (existing) {
          continue;
        }

        let merchantName =
          'Unknown';

        if (
          sender.includes(
            'amazonpay'
          )
        ) {
          merchantName =
            'Amazon Pay';
        } else if (
          sender.includes(
            'amazon'
          )
        ) {
          merchantName =
            'Amazon';
        } else if (
          sender.includes(
            'swiggy'
          )
        ) {
          merchantName =
            'Swiggy';
        } else if (
          sender.includes(
            'zomato'
          )
        ) {
          merchantName =
            'Zomato';
        } else if (
          sender.includes(
            'uber'
          )
        ) {
          merchantName =
            'Uber';
        } else if (
          sender.includes(
            'flipkart'
          )
        ) {
          merchantName =
            'Flipkart';
        } else if (
          sender.includes(
            'icici'
          )
        ) {
          merchantName =
            'ICICI Bank';
        } else if (
          sender.includes(
            'yesbank'
          )
        ) {
          merchantName =
            'YES Bank';
        }

        const resolvedMerchant =
          await resolveMerchantAlias(
            userId,
            merchantName
          );

        const suggestion = categorization
          ? await categorization.suggestForTransaction(userId, {
              merchant: resolvedMerchant,
              rawMerchant: merchantName,
              note: subject,
              amount,
            })
          : null;

        await prisma.expense.create({
          data: {
            amount,

            date:
              new Date(
                parseInt(
                  msgData
                    .data
                    .internalDate
                )
              ),

            note:
              `Auto-import: ${subject}`,

            merchant:
              resolvedMerchant,

            isRecurring: false,
            type: suggestion?.entryType === 'SAVINGS' ? 'SAVINGS' : 'EXPENSE',
            paymentChannel: suggestion?.paymentChannel || null,

            userId,

            categoryId:
              suggestion?.categoryId || defaultCategory.id,
          },
        });

        if (suggestion?.ruleId && categorization) {
          await categorization.recordRuleMatch(suggestion.ruleId);
        }

        await upsertManagedMerchant(
          userId,
          resolvedMerchant
        );

        importedCount++;
      } catch (error) {
        console.error(
          `❌ Error processing email ${message.id}:`,
          error.message
        );
      }
    }

    console.log(
      `📊 Sync summary — pending: ${pendingImported} new (${alreadySynced} already synced), direct expenses: ${importedCount}.`
    );

    let summaryMessage;
    if (pendingImported > 0) {
      summaryMessage = `Imported ${pendingImported} YES BANK alert${
        pendingImported === 1 ? '' : 's'
      } to Pending${alreadySynced > 0 ? ` (${alreadySynced} already synced)` : ''}.`;
    } else if (importedCount > 0) {
      summaryMessage = `Imported ${importedCount} new receipt expense${
        importedCount === 1 ? '' : 's'
      }.`;
    } else if (alreadySynced > 0) {
      summaryMessage = `Inbox up to date — ${alreadySynced} YES BANK alert${
        alreadySynced === 1 ? '' : 's'
      } already synced.`;
    } else {
      summaryMessage = 'Inbox synced — no new YES BANK alerts or receipts found.';
    }

    return {
      pendingImported,
      alreadySynced,
      expensesImported: importedCount,
      scannedMessages: messages.length,
      message: summaryMessage,
    };
  };

app.get(
  '/api/auth/gmail',
  authenticateToken,
  (req, res) => {
    const client = createGmailOAuthClient(google);
    const signedState = signGmailOAuthState(
      req.user.id,
      process.env.JWT_SECRET
    );
    const authUrl =
      client.generateAuthUrl({
        access_type: 'offline',

        scope: [
          'https://www.googleapis.com/auth/gmail.readonly',
        ],

        prompt: 'consent',

        state: signedState,

        redirect_uri:
          process.env
            .GOOGLE_REDIRECT_URI,
      });

    res.json({
      authUrl,
    });
  }
);

app.get(
  '/api/auth/gmail/callback',
  async (req, res) => {
    const {
      code,
      state,
    } = req.query;

    if (!code || !state) {
      return res
        .status(400)
        .send(
          'Missing code or state'
        );
    }

    const verified = verifyGmailOAuthState(
      String(state),
      process.env.JWT_SECRET
    );
    if (!verified.ok) {
      return res
        .status(400)
        .send('Invalid or expired OAuth state.');
    }

    try {
      const client = createGmailOAuthClient(google);
      const {
        tokens,
      } =
        await client.getToken(
          String(code)
        );

      if (!tokens.refresh_token) {
        return res
          .status(400)
          .send(
            'Google did not return a refresh token. Please remove existing app access in Google Account settings and reconnect.'
          );
      }

      await prisma.user.update({
        where: {
          id: verified.userId,
        },
        data: {
          gmailRefreshToken:
            tokens.refresh_token,
        },
      });

      res.send(
        'Gmail connected successfully! You can close this tab.'
      );
    } catch (error) {
      console.error(
        'Gmail OAuth error:',
        error
      );

      res.status(500).send(
        'Failed to connect Gmail.'
      );
    }
  }
);

app.post(
  '/api/auth/gmail/disconnect',
  authenticateToken,
  async (req, res) => {
    try {
      const user = await prisma.user.findUnique({
        where: { id: req.user.id },
        select: { gmailRefreshToken: true },
      });

      if (user?.gmailRefreshToken) {
        try {
          const client = createGmailOAuthClient(google);
          await client.revokeToken(user.gmailRefreshToken);
        } catch (revokeErr) {
          // Best-effort remote revoke; always clear local token below.
          console.warn('Gmail token revoke warning:', revokeErr.message);
        }
      }

      await prisma.user.update({
        where: { id: req.user.id },
        data: { gmailRefreshToken: null },
      });

      res.json({
        connected: false,
        message: 'Gmail disconnected successfully.',
      });
    } catch (error) {
      console.error('Gmail disconnect error:', error);
      res.status(500).json({
        error: 'Failed to disconnect Gmail.',
      });
    }
  }
);

app.get(
  '/api/auth/gmail/status',
  authenticateToken,
  async (req, res) => {
    try {
      const user =
        await prisma.user.findUnique({
          where: {
            id: req.user.id,
          },
          select: {
            gmailRefreshToken:
              true,
          },
        });

      res.json({
        connected:
          !!user?.gmailRefreshToken,
      });
    } catch (error) {
      res.status(500).json({
        error:
          'Failed to check Gmail status',
      });
    }
  }
);

app.post(
  '/api/gmail/sync',
  authenticateToken,
  async (req, res) => {
    try {
      const summary = await processGmailReceipts(
        req.user.id
      );

      res.json({
        message:
          summary?.message || 'Gmail sync completed successfully!',
        pendingImported: summary?.pendingImported || 0,
        alreadySynced: summary?.alreadySynced || 0,
        expensesImported: summary?.expensesImported || 0,
        scannedMessages: summary?.scannedMessages || 0,
      });
    } catch (error) {
      console.error(
        'Manual sync error:',
        error
      );

      // Never forward 401 from upstream Google OAuth errors, as 401 is reserved
      // for the app's own JWT authentication middleware.
      const status =
        error.statusCode && error.statusCode !== 401 ? error.statusCode : 500;
      res.status(status).json({
        error:
          error.statusCode
            ? error.message
            : 'Sync failed. Check logs for details.',
        ...(error.code ? { code: error.code } : {}),
      });
    }
  }
);

// ==========================================
// 13. PENDING IMPORTS
// ==========================================

app.get(
  '/api/pending',
  authenticateToken,
  async (req, res) => {
    try {
      const [pending, activeLoans] = await Promise.all([
        prisma.pendingImport.findMany({
          where: {
            userId: req.user.id,
            status: 'pending',
          },

          orderBy: {
            date: 'desc',
          },

          include: {
            category: true,
          },
        }),
        prisma.loan.findMany({
          where: {
            userId: req.user.id,
            isActive: true,
          },
          include: {
            emiSchedules: {
              where: { status: 'SCHEDULED', confirmedPaymentId: null },
              orderBy: { sequence: 'asc' },
            },
          },
        }),
      ]);

      const enriched = pending.map((item) => ({
        ...item,
        emiSuggestion: buildEmiSuggestion({
          amount: Number(item.amount),
          date: item.date,
          merchant: item.merchant,
          note: item.note,
          categoryName: item.category?.name,
          loans: activeLoans,
        }),
      }));

      res.json(enriched);
    } catch (error) {
      res.status(500).json({
        error:
          'Failed to fetch pending imports.',
      });
    }
  }
);

app.put(
  '/api/pending/:id',
  authenticateToken,
  async (req, res) => {
    const {
      amount,
      merchant,
      date,
      note,
      categoryId,
    } = req.body;

      // P0-8: the category must belong to the authenticated user. A foreign id
      // and a nonexistent one both yield the same 400, so the response cannot be
      // used to probe for another user's categories.
      const categoryCheck = await authorizeCategory(
        findOwnedCategory,
        req.user.id,
        categoryId
      );

      if (!categoryCheck.ok) {
        return res
          .status(categoryCheck.status)
          .json({
            error: categoryCheck.error,
          });
      }

    const parsedAmount =
      amount !== undefined ? parsePositiveAmount(amount) : { ok: true, value: undefined };
    if (!parsedAmount.ok) {
      return res.status(400).json({ error: parsedAmount.error });
    }

    const parsedDate = parseOptionalDate(date, 'date');
    if (!parsedDate.ok) {
      return res.status(400).json({ error: parsedDate.error });
    }

    try {
      const existing = await prisma.pendingImport.findFirst({
        where: {
          id: req.params.id,
          userId: req.user.id,
        },
      });

      if (!existing) {
        return res.status(404).json({
          error: 'Pending import not found.',
        });
      }

      const pending =
        await prisma.pendingImport.update({
          where: {
            id: existing.id,
            userId: req.user.id,
          },

          data: {
            ...(parsedAmount.value !== undefined && {
              amount: parsedAmount.value,
            }),

            ...(merchant !== undefined && { merchant }),

            ...(parsedDate.value !== undefined && {
              date: parsedDate.value,
            }),

            ...(note !== undefined && { note }),

            ...(categoryId !== undefined && {
              categoryId: categoryId || null,
            }),
          },

          include: {
            category: true,
          },
        });

      if (
        categorization &&
        pending.merchant &&
        ((categoryId !== undefined && pending.categoryId) ||
          (merchant !== undefined && existing.merchant !== pending.merchant))
      ) {
        await categorization.learnFromCorrection(req.user.id, {
          merchant: pending.merchant,
          previousMerchant: existing.merchant,
          categoryId: pending.categoryId || undefined,
          onlyIfUnset: false,
        });
      }

      res.json(pending);
    } catch (error) {
      res.status(500).json({
        error:
          'Failed to update pending import.',
      });
    }
  }
);

app.delete(
  '/api/pending/:id',
  authenticateToken,
  async (req, res) => {
    try {
      await prisma.pendingImport.delete({
        where: {
          id: req.params.id,
          userId: req.user.id,
        },
      });

      res.json({
        message:
          'Pending import deleted.',
      });
    } catch (error) {
      res.status(500).json({
        error:
          'Failed to delete pending import.',
      });
    }
  }
);

app.post(
  '/api/pending/:id/confirm',
  authenticateToken,
  async (req, res) => {
    const {
      target,
      loanId,
      kind,
      scheduleId,
      categoryId,
      paymentChannel,
      accountId,
    } = req.body;

    const normalizedTarget = target ? String(target).toUpperCase() : (loanId ? 'LOAN' : 'EXPENSE');

    if (normalizedTarget === 'LOAN') {
      if (!loanId) {
        return res.status(400).json({ error: 'Please select a loan.' });
      }

      const ownedLoan = await prisma.loan.findFirst({
        where: { id: String(loanId), userId: req.user.id },
      });
      if (!ownedLoan) {
        return res.status(404).json({ error: 'Loan not found.' });
      }

      try {
        const outcome = await prisma.$transaction(async (tx) => {
          const pending = await tx.pendingImport.findFirst({
            where: {
              id: req.params.id,
              userId: req.user.id,
              status: 'pending',
            },
          });

          if (!pending) {
            return { status: 404, error: 'Pending import not found.' };
          }

          const claimed = await tx.pendingImport.updateMany({
            where: {
              id: pending.id,
              userId: req.user.id,
              status: 'pending',
            },
            data: { status: 'confirmed' },
          });

          if (claimed.count === 0) {
            return { status: 409, error: 'Pending import was already confirmed.' };
          }

          const recorded = await recordLoanPayment({
            db: tx,
            loan: ownedLoan,
            amount: Number(pending.amount),
            date: pending.date,
            kind: String(kind || 'EMI').toUpperCase(),
            note: pending.note || pending.merchant,
            source: pending.source || 'PENDING_IMPORT',
            externalRef: `${pending.source}:${pending.sourceId}`,
            scheduleId: scheduleId || null,
          });

          if (recorded.status !== 201) {
            throw Object.assign(new Error(recorded.error || 'Failed to record loan payment.'), {
              statusCode: recorded.status || 400,
            });
          }

          return {
            status: 200,
            payment: recorded.payment,
            loan: recorded.loan,
            linkedScheduleId: recorded.linkedScheduleId,
          };
        });

        if (outcome.status !== 200) {
          return res.status(outcome.status).json({ error: outcome.error });
        }

        return res.json({
          message: 'Loan payment recorded from pending import.',
          target: 'LOAN',
          payment: outcome.payment,
          loan: outcome.loan,
          linkedScheduleId: outcome.linkedScheduleId,
        });
      } catch (error) {
        if (error?.statusCode) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        console.error('Confirm pending loan error:', error);
        return res.status(500).json({ error: 'Failed to record loan payment from pending import.' });
      }
    }

      // P0-8: the category must belong to the authenticated user. A foreign id
      // and a nonexistent one both yield the same 400, so the response cannot be
      // used to probe for another user's categories.
      const categoryCheck = await authorizeCategory(
        findOwnedCategory,
        req.user.id,
        categoryId
      );

      if (!categoryCheck.ok) {
        return res
          .status(categoryCheck.status)
          .json({
            error: categoryCheck.error,
          });
      }

      const modeCheck = await resolvePaymentMode(req.user.id, paymentChannel);
      if (!modeCheck.ok) {
        return res.status(400).json({ error: modeCheck.error });
      }

      if (accountId) {
        const ownedAccount = await getOwnedAccount(req.user.id, accountId);
        if (!ownedAccount) {
          return res.status(400).json({ error: 'Invalid account.' });
        }
      }

    try {
      const outcome = await prisma.$transaction(async (tx) => {
        const pending = await tx.pendingImport.findFirst({
          where: {
            id: req.params.id,
            userId: req.user.id,
            status: 'pending',
          },
        });

        if (!pending) {
          return { status: 404, error: 'Pending import not found.' };
        }

        // Atomic conditional claim: only one concurrent confirmation can
        // transition a pending import from 'pending' to 'confirmed'.
        const claimed = await tx.pendingImport.updateMany({
          where: {
            id: pending.id,
            userId: req.user.id,
            status: 'pending',
          },
          data: {
            status: 'confirmed',
          },
        });

        if (claimed.count === 0) {
          return { status: 409, error: 'Pending import was already confirmed.' };
        }

        const resolvedMerchant = pending.merchant
          ? await resolveMerchantAlias(req.user.id, pending.merchant, tx)
          : null;

        let finalCategoryId = categoryId || pending.categoryId;
        let suggestion = null;

        if ((!finalCategoryId || !modeCheck.value) && categorization) {
          suggestion = await categorization.suggestForTransaction(
            req.user.id,
            {
              merchant: resolvedMerchant,
              rawMerchant: pending.merchant,
              note: pending.note,
              amount: pending.amount,
            },
            tx
          );
          if (!finalCategoryId && suggestion?.categoryId) {
            finalCategoryId = suggestion.categoryId;
          }
        }

        if (!finalCategoryId) {
          const fallback = await getUserDefaultCategory(req.user.id, tx);
          finalCategoryId = fallback.id;
        }

        const finalPaymentChannel = modeCheck.value || suggestion?.paymentChannel || null;

        const expense = await tx.expense.create({
          data: {
            amount: pending.amount,
            date: pending.date,
            note: pending.note || pending.merchant,
            merchant: resolvedMerchant,
            categoryId: finalCategoryId,
            userId: req.user.id,
            accountId: accountId || null,
            paymentChannel: finalPaymentChannel,
            isRecurring: false,
            type: suggestion?.entryType === 'SAVINGS' ? 'SAVINGS' : 'EXPENSE',
          },
        });

        if (suggestion?.ruleId && categorization) {
          await categorization.recordRuleMatch(suggestion.ruleId, tx);
        }

        if (resolvedMerchant) {
          await upsertManagedMerchant(req.user.id, resolvedMerchant, tx);
          if (categorization) {
            await categorization.learnFromCorrection(
              req.user.id,
              {
                merchant: resolvedMerchant,
                categoryId: finalCategoryId,
                paymentChannel: finalPaymentChannel || undefined,
                onlyIfUnset: false,
              },
              tx
            );
          }
        }

        return { status: 200, expense };
      });

      if (outcome.status !== 200) {
        return res.status(outcome.status).json({ error: outcome.error });
      }

      res.json({
        message: 'Expense created from pending import.',
        expense: outcome.expense,
      });
    } catch (error) {
      console.error(
        'Confirm error:',
        error
      );

      res.status(500).json({
        error:
          'Failed to confirm pending import.',
      });
    }
  }
);


  return { parseYesBankEmail, processGmailReceipts };
};

module.exports = { registerGmailRoutes };
