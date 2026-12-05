'use strict';

/**
 * Milestone 5 — Centralized JSON 404 & Error Handling Middleware.
 *
 * Maps common Prisma and Express parsing errors to accurate HTTP status codes
 * without leaking internal stack traces or raw database error messages.
 */

const notFoundHandler = (req, res) => {
  res.status(404).json({
    error: `Route not found: ${req.method} ${req.originalUrl}`,
  });
};

const classifyError = (err) => {
  if (!err) {
    return { status: 500, error: 'Internal server error.' };
  }

  // Express JSON body parse errors (malformed JSON)
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return { status: 400, error: 'Malformed JSON request body.' };
  }

  // Payload too large
  if (err.type === 'entity.too.large' || err.status === 413) {
    return { status: 413, error: 'Request payload too large.' };
  }

  // Prisma known request errors
  if (err.code === 'P2025') {
    return { status: 404, error: 'Requested record was not found.' };
  }
  if (err.code === 'P2002') {
    return { status: 409, error: 'A conflicting record already exists.' };
  }
  if (err.code === 'P2003' || err.code === 'P2009' || err.code === 'P2023') {
    return { status: 400, error: 'Invalid input or referenced record.' };
  }

  // Explicit HTTP status errors thrown by application code
  if (Number.isInteger(err.status) && err.status >= 400 && err.status < 500 && err.expose) {
    return { status: err.status, error: err.message || 'Bad request.' };
  }

  return { status: 500, error: 'Internal server error.' };
};

// Express requires the 4-argument signature to recognize an error middleware.
// eslint-disable-next-line no-unused-vars
const errorHandler = (err, req, res, _next) => {
  const { status, error } = classifyError(err);
  if (status >= 500) {
    console.error('Unhandled server error:', err);
  }
  if (res.headersSent) {
    return;
  }
  res.status(status).json({ error });
};

module.exports = {
  notFoundHandler,
  classifyError,
  errorHandler,
};
