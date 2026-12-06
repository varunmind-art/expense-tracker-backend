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

const registerGmailRoutes = (app, { prisma, authenticateToken, helpers }) => {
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

const parseYesBankEmail = (
  subject,
  body
) => {
  const result = {
    amount: null,
    merchant: null,
  };

  let amountMatch =
    body.match(
      /(?:INR|₹)\s*([\d,]+(?:\.\d{2})?)/i
    );

  if (!amountMatch) {
    amountMatch =
      body.match(
        /([\d,]+\.\d{2})\s*(?:has been spent|spent on)/i
      );
  }

  if (!amountMatch) {
    amountMatch =
      subject.match(
        /(?:INR|₹)?\s*([\d,]+(?:\.\d{2})?)/i
      );
  }

  if (amountMatch) {
    result.amount =
      parseFloat(
        amountMatch[1].replace(
          /,/g,
          ''
        )
      );
  }

  let merchantMatch =
    body.match(
      /at\s+([A-Za-z0-9\s\.\-_]+?)(?:\s+on\s+|\s+for\s+|\s*$)/i
    );

  if (!merchantMatch) {
    merchantMatch =
      body.match(
        /at\s+([^\n,]+)/i
      );
  }

  if (!merchantMatch) {
    merchantMatch =
      subject.match(
        /at\s+([A-Za-z0-9\s\.\-_]+)/i
      );
  }

  if (merchantMatch) {
    result.merchant =
      merchantMatch[1].trim();
  }

  return result;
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
      return console.log(
        `❌ User ${userId} not found`
      );
    }

    if (
      !user.gmailRefreshToken
    ) {
      return console.log(
        `❌ No Gmail refresh token for user ${userId}`
      );
    }

    const userOAuthClient = createGmailOAuthClient(google);
    userOAuthClient.setCredentials({
      refresh_token:
        user.gmailRefreshToken,
    });

    try {
      await userOAuthClient.refreshAccessToken();
    } catch (error) {
      return console.error(
        '❌ Failed to refresh access token:',
        error.message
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

    const query =
      `from:(amazon.in OR amazonpay.in OR ` +
      `swiggy.in OR zomato.com OR uber.com OR ` +
      `flipkart.com OR yesbank.in OR ` +
      `"syes.bank.in" OR "yes.bank.in" OR ` +
      `"yesbank" OR icici.bank.in) ` +
      `after:${Math.floor(
        sevenDaysAgo.getTime() /
          1000
      )}`;

    let messages = [];

    try {
      const response =
        await gmail.users.messages.list({
          userId: 'me',
          q: query,
          maxResults: 50,
        });

      messages =
        response.data.messages ||
        [];
    } catch (error) {
      console.error(
        '❌ Gmail API list error:',
        error.message
      );

      throw error;
    }

    if (
      messages.length === 0
    ) {
      return;
    }

    let defaultCategory;

    try {
      defaultCategory =
        await getUserDefaultCategory(
          userId
        );
    } catch (error) {
      return console.error(
        '❌ Failed to get default category:',
        error.message
      );
    }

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
          msgData.data.payload;

        let subject = '';
        let body = '';

        const headers =
          payload.headers;

        headers.forEach(
          (header) => {
            if (
              header.name ===
              'Subject'
            ) {
              subject =
                header.value;
            }
          }
        );

        if (payload.parts) {
          for (
            const part
            of payload.parts
          ) {
            if (
              part.mimeType ===
              'text/plain'
            ) {
              body =
                Buffer.from(
                  part.body.data,
                  'base64'
                ).toString(
                  'utf8'
                );

              break;
            }
          }
        } else if (
          payload.body &&
          payload.body.data
        ) {
          body =
            Buffer.from(
              payload.body.data,
              'base64'
            ).toString('utf8');
        }

        if (
          !body &&
          payload.parts
        ) {
          for (
            const part
            of payload.parts
          ) {
            if (
              part.mimeType ===
              'text/html'
            ) {
              body =
                Buffer.from(
                  part.body.data,
                  'base64'
                )
                  .toString(
                    'utf8'
                  )
                  .replace(
                    /<[^>]*>/g,
                    ' '
                  )
                  .replace(
                    /\s+/g,
                    ' '
                  )
                  .trim();

              break;
            }
          }
        }

        const sender =
          headers.find(
            (header) =>
              header.name ===
              'From'
          )?.value || '';

        if (
          sender.includes(
            'YES BANK'
          ) ||
          sender.includes(
            'yesbank'
          ) ||
          sender.includes(
            'syes.bank.in'
          )
        ) {
          const parsed =
            parseYesBankEmail(
              subject,
              body
            );

          if (
            parsed.amount &&
            parsed.merchant
          ) {
            const existing =
              await prisma.pendingImport.findFirst({
                where: {
                  userId,

                  sourceId:
                    message.id,

                  source:
                    'GMAIL_YESBANK',
                },
              });

            if (!existing) {
              await prisma.pendingImport.create({
                data: {
                  userId,

                  amount:
                    parsed.amount,

                  date:
                    new Date(
                      parseInt(
                        msgData
                          .data
                          .internalDate
                      )
                    ),

                  merchant:
                    parsed.merchant,

                  note:
                    subject,

                  source:
                    'GMAIL_YESBANK',

                  sourceId:
                    message.id,

                  status:
                    'pending',
                },
              });
            }
          }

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
            type: 'EXPENSE',

            userId,

            categoryId:
              defaultCategory.id,
          },
        });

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
      `📊 Imported ${importedCount} new expenses.`
    );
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
      await processGmailReceipts(
        req.user.id
      );

      res.json({
        message:
          'Gmail sync completed successfully!',
      });
    } catch (error) {
      console.error(
        'Manual sync error:',
        error
      );

      res.status(500).json({
        error:
          'Sync failed. Check logs for details.',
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
      const pending =
        await prisma.pendingImport.findMany({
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
        });

      res.json(pending);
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
      const pending =
        await prisma.pendingImport.update({
          where: {
            id: req.params.id,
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
      categoryId,
      paymentChannel,
      accountId,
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

        let finalCategoryId = categoryId || pending.categoryId;

        if (!finalCategoryId) {
          const fallback = await getUserDefaultCategory(req.user.id, tx);
          finalCategoryId = fallback.id;
        }

        const resolvedMerchant = pending.merchant
          ? await resolveMerchantAlias(req.user.id, pending.merchant, tx)
          : null;

        const expense = await tx.expense.create({
          data: {
            amount: pending.amount,
            date: pending.date,
            note: pending.note || pending.merchant,
            merchant: resolvedMerchant,
            categoryId: finalCategoryId,
            userId: req.user.id,
            accountId: accountId || null,
            paymentChannel: modeCheck.value,
            isRecurring: false,
            type: 'EXPENSE',
          },
        });

        if (resolvedMerchant) {
          await upsertManagedMerchant(req.user.id, resolvedMerchant, tx);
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
