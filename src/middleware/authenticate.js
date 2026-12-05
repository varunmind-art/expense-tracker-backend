'use strict';

const jwt = require('jsonwebtoken');
const {
  isSessionPayload,
  decideSession,
  SESSION_DECISION,
} = require('../lib/auth-tokens');

/**
 * Creates the Express authentication middleware bound to `prisma`.
 * Enforces typed session JWTs and live monotonic `User.tokenVersion` checks.
 */
const createAuthenticateToken = (prisma) => async (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({
      error: 'Access denied. No token provided.',
    });
  }

  let payload;

  try {
    payload = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return res.status(401).json({
      error: 'Invalid or expired token.',
    });
  }

  // P0-2: a password-reset token must never authenticate an API request.
  // Legacy session tokens carry no `purpose` claim and are still accepted.
  if (!isSessionPayload(payload)) {
    return res.status(401).json({
      error: 'Invalid or expired token.',
    });
  }

  // P0-2 Phase B: session revocation via monotonic User.tokenVersion.
  let account;

  try {
    account = await prisma.user.findUnique({
      where: { id: payload.id },
      select: { tokenVersion: true },
    });
  } catch (error) {
    // Fail closed WITHOUT logging users out during a transient DB outage.
    console.error('Token-version lookup failed:', error);
    return res.status(500).json({
      error: 'Authentication temporarily unavailable.',
    });
  }

  const decision = decideSession(payload, account);

  if (decision !== SESSION_DECISION.OK) {
    return res.status(401).json({
      error: 'Invalid or expired token.',
    });
  }

  req.user = payload;
  next();
};

module.exports = {
  createAuthenticateToken,
};
