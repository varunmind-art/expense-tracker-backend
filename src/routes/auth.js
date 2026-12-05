'use strict';

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const {
  signSessionToken,
  signResetToken,
  isResetPayload,
  passwordFingerprint,
  fingerprintsMatch,
  validateNewPassword,
  buildResetConsumeArgs,
} = require('../lib/auth-tokens');
const { planResetRequest, planResetDelivery } = require('../lib/auth-responses');
const { escapeHtml, normaliseEmail, isValidEmail } = require('../lib/security');

const registerAuthRoutes = (app, { prisma, authenticateToken, authRateLimiter, transporter, helpers }) => {
  const { seedCategories } = helpers;

// ==========================================
// 1. AUTH
// ==========================================

app.post('/api/auth/register', authRateLimiter, async (req, res) => {
  try {
    const {
      email,
      password,
      name,
    } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        error: 'Email and password required.',
      });
    }

    if (!isValidEmail(email)) {
      return res.status(400).json({
        error: 'Please enter a valid email address.',
      });
    }

    const passwordError = validateNewPassword(password);
    if (passwordError) {
      return res.status(400).json({
        error: passwordError,
      });
    }

    const cleanEmail = normaliseEmail(email);

    const existing =
      await prisma.user.findFirst({
        where: {
          email: {
            equals: cleanEmail,
            mode: 'insensitive',
          },
        },
      });

    if (existing) {
      return res.status(409).json({
        error: 'Email already registered.',
      });
    }

    const hashedPassword = await bcrypt.hash(
      password,
      10
    );

    const user = await prisma.user.create({
      data: {
        email: cleanEmail,
        password: hashedPassword,
        name: typeof name === 'string' ? name.trim() || null : null,
      },
    });

    await seedCategories(user.id);

    const token = signSessionToken(
      user,
      process.env.JWT_SECRET
    );

    res.status(201).json({
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
      },
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: 'Registration failed.',
    });
  }
});

app.post('/api/auth/login', authRateLimiter, async (req, res) => {
  try {
    const {
      email,
      password,
    } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        error: 'Email and password required.',
      });
    }

    const cleanEmail = normaliseEmail(email);
    const user =
      await prisma.user.findFirst({
        where: {
          email: {
            equals: cleanEmail,
            mode: 'insensitive',
          },
        },
      });

    if (!user) {
      return res.status(401).json({
        error: 'Invalid credentials.',
      });
    }

    const valid = await bcrypt.compare(
      password,
      user.password
    );

    if (!valid) {
      return res.status(401).json({
        error: 'Invalid credentials.',
      });
    }

    const token = signSessionToken(
      user,
      process.env.JWT_SECRET
    );

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
      },
    });
  } catch (error) {
    console.error(error);

    res.status(500).json({
      error: 'Login failed.',
    });
  }
});

app.post(
  '/api/auth/forgot-password',
  authRateLimiter,
  async (req, res) => {
    try {
      const {
        email,
      } = req.body;

      const cleanEmail = normaliseEmail(email);
      const user = cleanEmail
        ? await prisma.user.findFirst({
            where: {
              email: {
                equals: cleanEmail,
                mode: 'insensitive',
              },
            },
          })
        : null;

      // P0 (A-2): every outcome maps to one identical public response, so the
      // response cannot reveal whether the address is registered. The decision
      // lives in src/lib/auth-responses.js so it is executable-testable.
      const plan = planResetRequest({
        userExists: Boolean(user),
      });

      if (!plan.shouldSendMail) {
        // No mail is sent; the attempt is logged server-side without the
        // address, and the public response is byte-identical to the success
        // case.
        console.warn(
          'Password reset requested for an unknown email address.'
        );
        return res.json(plan.response);
      }

      // P0-2: typed, short-lived, and bound to the password hash in force at
      // issue time, so the link is spent as soon as the password changes.
      const resetToken = signResetToken(
        user,
        process.env.JWT_SECRET
      );

      const resetLink =
        `${process.env.FRONTEND_URL}` +
        `/reset-password?token=${resetToken}`;

      const safeName = escapeHtml(user.name || 'there');

      await transporter.sendMail({
        from:
          `"Expense Tracker" <` +
          `${process.env.EMAIL_USER}>`,
        to: user.email,
        subject: 'Reset Your Password',
        html:
          `<p>Hi ${safeName},</p>` +
          `<p>Click <a href="${resetLink}">here</a> ` +
          `to reset your password. ` +
          `This link expires in 15 minutes.</p>`,
      });

      res.json(plan.response);
    } catch (error) {
      // A delivery failure must not distinguish a registered address from an
      // unknown one, so the requester still receives the identical generic
      // response; only the server-side log level changes. No address is logged.
      const outcome = planResetDelivery({
        mailError: error,
      });

      console.error(
        'Password reset email delivery failed:',
        error
      );

      res.json(outcome.response);
    }
  }
);

app.post(
  '/api/auth/reset-password',
  authRateLimiter,
  async (req, res) => {
    try {
      const {
        token,
        newPassword,
      } = req.body;

      // P0-2: password strength was previously not validated at all.
      const passwordError =
        validateNewPassword(newPassword);

      if (passwordError) {
        return res.status(400).json({
          error: passwordError,
        });
      }

      let decoded;

      try {
        decoded = jwt.verify(
          token,
          process.env.JWT_SECRET
        );
      } catch (err) {
        return res.status(400).json({
          error: 'Invalid or expired token.',
        });
      }

      // P0-2: only a token explicitly issued for password reset is accepted
      // here. Pre-P0-2 any valid JWT worked, so a stolen session token could
      // be replayed to overwrite the password.
      if (!isResetPayload(decoded)) {
        return res.status(400).json({
          error: 'Invalid or expired token.',
        });
      }

      const user = await prisma.user.findUnique({
        where: { id: decoded.id },
        select: { id: true, password: true },
      });

      if (!user) {
        return res.status(400).json({
          error: 'Invalid or expired token.',
        });
      }

      // P0-2: the token is bound to the password hash that was in force when
      // it was issued. Once the password changes, outstanding links are spent.
      const currentFingerprint =
        passwordFingerprint(
          user.password,
          process.env.JWT_SECRET
        );

      if (
        !fingerprintsMatch(
          currentFingerprint,
          decoded.pwd
        )
      ) {
        return res.status(400).json({
          error: 'Invalid or expired token.',
        });
      }

      const hashed =
        await bcrypt.hash(
          newPassword,
          10
        );

      // P0-2: single-use is enforced atomically. updateMany() puts the stored
      // digest in the WHERE clause, so UPDATE ... WHERE id = ? AND password = ?
      // can match for exactly one concurrent request; every other sees
      // count === 0 and is rejected as a spent token.
      const consumeArgs =
        buildResetConsumeArgs(
          user.id,
          user.password,
          hashed
        );

      const consumed =
        await prisma.user.updateMany(
          consumeArgs
        );

      if (consumed.count === 0) {
        return res.status(400).json({
          error: 'Invalid or expired token.',
        });
      }

      res.json({
        message:
          'Password updated successfully.',
      });
    } catch (error) {
      res.status(400).json({
        error: 'Invalid or expired token.',
      });
    }
  }
);

app.post(
  '/api/auth/change-password',
  authenticateToken,
  authRateLimiter,
  async (req, res) => {
    try {
      const { currentPassword, newPassword } = req.body;

      if (!currentPassword || typeof currentPassword !== 'string') {
        return res.status(400).json({
          error: 'Current password is required.',
        });
      }

      const passwordError = validateNewPassword(newPassword);
      if (passwordError) {
        return res.status(400).json({ error: passwordError });
      }

      const user = await prisma.user.findUnique({
        where: { id: req.user.id },
      });

      if (!user) {
        return res.status(401).json({ error: 'Account not found.' });
      }

      const valid = await bcrypt.compare(currentPassword, user.password);
      if (!valid) {
        return res.status(401).json({ error: 'Current password is incorrect.' });
      }

      const hashedPassword = await bcrypt.hash(newPassword, 10);
      const updated = await prisma.user.update({
        where: { id: user.id },
        data: {
          password: hashedPassword,
          tokenVersion: { increment: 1 },
        },
      });

      // Return a fresh session token so the current device stays signed in
      // while every other device is immediately revoked via tokenVersion.
      const token = signSessionToken(updated, process.env.JWT_SECRET);
      res.json({
        message: 'Password changed. Other devices have been signed out.',
        token,
      });
    } catch (error) {
      console.error('Change password error:', error);
      res.status(500).json({ error: 'Failed to change password.' });
    }
  }
);

app.post(
  '/api/auth/logout-all',
  authenticateToken,
  async (req, res) => {
    try {
      await prisma.user.update({
        where: { id: req.user.id },
        data: {
          tokenVersion: { increment: 1 },
        },
      });

      res.json({
        message: 'Signed out of all devices.',
      });
    } catch (error) {
      console.error('Logout all error:', error);
      res.status(500).json({ error: 'Failed to sign out of all devices.' });
    }
  }
);

};

module.exports = { registerAuthRoutes };
