'use strict';

/**
 * Test helper for static wiring guards across the modularized backend source.
 * Reads `src/server.js`, `src/middleware/*.js`, `src/routes/*.js`, and
 * `src/lib/domain-helpers.js` without ever importing `server.js` (preserving
 * the P0 no-server-import DB safety invariant).
 */

const fs = require('node:fs');
const path = require('node:path');

const SRC_ROOT = path.join(__dirname, '..', '..', 'src');

const listJsFiles = (dir) => {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => path.join(dir, name));
};

const readBackendAppSource = () => {
  const files = [
    path.join(SRC_ROOT, 'server.js'),
    ...listJsFiles(path.join(SRC_ROOT, 'middleware')),
    ...listJsFiles(path.join(SRC_ROOT, 'routes')),
    ...(fs.existsSync(path.join(SRC_ROOT, 'lib', 'domain-helpers.js'))
      ? [path.join(SRC_ROOT, 'lib', 'domain-helpers.js')]
      : []),
  ];
  return files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
};

const readSourceFile = (...segments) =>
  fs.readFileSync(path.join(SRC_ROOT, ...segments), 'utf8');

module.exports = {
  SRC_ROOT,
  readBackendAppSource,
  readSourceFile,
};
