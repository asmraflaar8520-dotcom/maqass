// =============================================================================
// Page modules still load (docs/CHANGE_PLAN.md — PR1)
//
// client.js (940 lines) and dashboard.js (1491 lines) are page scripts: they
// read window/document at load time and hold no exports, so their booking
// flows cannot be called directly in Node without a real DOM library (a new
// dependency, which PR1 rules out). What this file does prove is that both
// module graphs still evaluate and wire themselves up: a broken import, a
// typo at module scope, or an accidental database call during load fails here
// instead of in the browser.
//
// The behaviour of the booking path they drive is covered at the api.js
// contract instead (tests/unit/api.test.mjs, tests 8-15), which is the layer
// both pages depend on.
// =============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

import { installBrowserGlobals } from '../helpers/browser-globals.mjs';
import { createFakeDb } from '../helpers/fake-db.mjs';

const env = installBrowserGlobals({ search: '?s=maqass' });
register('../helpers/cdn-loader.mjs', import.meta.url);

const { setDbForTests } = await import('../../js/db.js');

// Any query during module load is a bug: the CDN stub throws on use, and this
// fake records calls so the assertion below can catch a load-time query.
const db = createFakeDb();
setDbForTests(db);

test('client.js evaluates and registers its DOMContentLoaded bootstrap', async () => {
  const module = await import('../../js/client.js');
  assert.equal(typeof module, 'object');
  assert.ok(
    env.listeners.some((entry) => entry.type === 'DOMContentLoaded'),
    'client.js should register a DOMContentLoaded handler'
  );
  assert.equal(db.calls.length, 0, 'client.js must not query the database while loading');
});

test('dashboard.js evaluates and registers its DOMContentLoaded bootstrap', async () => {
  await import('../../js/dashboard.js');
  assert.ok(
    env.listeners.filter((entry) => entry.type === 'DOMContentLoaded').length >= 2,
    'dashboard.js should register its own DOMContentLoaded handler'
  );
  assert.equal(db.calls.length, 0, 'dashboard.js must not query the database while loading');
});
