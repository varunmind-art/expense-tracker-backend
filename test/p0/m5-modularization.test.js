'use strict';

/**
 * Milestone 5 — Backend Modularization & Centralized Error Middleware tests.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  classifyError,
  notFoundHandler,
  errorHandler,
} = require('../../src/middleware/errorHandler');

const SRC_DIR = path.join(__dirname, '..', '..', 'src');

test('classifyError maps malformed JSON, Prisma errors, and payload limits to accurate HTTP codes', () => {
  const syntaxErr = new SyntaxError('Unexpected token');
  syntaxErr.status = 400;
  syntaxErr.body = '{bad';
  assert.equal(classifyError(syntaxErr).status, 400);

  assert.equal(classifyError({ type: 'entity.too.large' }).status, 413);
  assert.equal(classifyError({ code: 'P2025' }).status, 404);
  assert.equal(classifyError({ code: 'P2002' }).status, 409);
  assert.equal(classifyError({ code: 'P2003' }).status, 400);
  assert.equal(classifyError({ code: 'P2009' }).status, 400);
  assert.equal(classifyError({ code: 'P2023' }).status, 400);

  const exposed = Object.assign(new Error('Custom bad request'), { status: 422, expose: true });
  assert.deepEqual(classifyError(exposed), { status: 422, error: 'Custom bad request' });

  // Internal errors never leak raw messages.
  const internal = new Error('SELECT * FROM secret_table failed');
  assert.deepEqual(classifyError(internal), { status: 500, error: 'Internal server error.' });
});

test('notFoundHandler responds with JSON 404 including method and path', () => {
  let statusCode;
  let body;
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
    },
  };

  notFoundHandler({ method: 'GET', originalUrl: '/api/nonexistent' }, res);
  assert.equal(statusCode, 404);
  assert.match(body.error, /GET \/api\/nonexistent/);
});

test('errorHandler sends classified JSON error and respects headersSent', () => {
  let statusCode;
  let body;
  const res = {
    headersSent: false,
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
    },
  };

  errorHandler({ code: 'P2025' }, {}, res, () => {});
  assert.equal(statusCode, 404);
  assert.equal(body.error, 'Requested record was not found.');

  // When headers are already sent, errorHandler is a safe no-op.
  let called = false;
  errorHandler(
    { code: 'P2002' },
    {},
    { headersSent: true, status: () => { called = true; } },
    () => {}
  );
  assert.equal(called, false);
});

test('src/server.js is a thin composition root (<250 LOC) mounting all 9 domain routers', () => {
  const serverText = fs.readFileSync(path.join(SRC_DIR, 'server.js'), 'utf8');
  const lineCount = serverText.split('\n').length;
  assert.ok(lineCount < 250, `Expected slim server.js (<250 LOC), got ${lineCount}`);

  const expectedRouters = [
    'auth.js',
    'expenses.js',
    'merchants.js',
    'accounts.js',
    'incomes.js',
    'categories.js',
    'recurring.js',
    'gmail.js',
    'loans.js',
  ];

  for (const file of expectedRouters) {
    assert.ok(
      fs.existsSync(path.join(SRC_DIR, 'routes', file)),
      `Missing expected route module src/routes/${file}`
    );
  }

  assert.match(serverText, /app\.use\(notFoundHandler\)/);
  assert.match(serverText, /app\.use\(errorHandler\)/);
});
