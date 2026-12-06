// =============================================================================
// client.js — a slug the database does not know must not keep a cached salon
//
// The live test after PR #3 opened ?s=nonexistent-test in a browser that had
// already cached a salon record for that slug: the not-found card appeared,
// but the header still showed the cached salon name and its view count.
// loadSalonProfile renders the cache first, and the network answer only
// replaced the body. This test seeds that cache, answers "no such salon" from
// the database, and checks the header and the cache are reset.
// =============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

import { installBrowserGlobals } from '../helpers/browser-globals.mjs';
import { createFakeDb } from '../helpers/fake-db.mjs';

const SLUG = 'ghost-salon';
const SALON_KEY = `maqass_cached_salon_${SLUG}`;
const SERVICES_KEY = 'maqass_cached_services_salon-x';

const env = installBrowserGlobals({ search: `?s=${SLUG}` });
register('../helpers/cdn-loader.mjs', import.meta.url);

// A browser that visited this bad link before the fix already holds a record.
env.localStorage.setItem(
  SALON_KEY,
  JSON.stringify({ id: 'salon-x', salon_name: 'صالون مِقَصْ للحاقة', views_count: 128, is_suspended: false })
);
env.localStorage.setItem(
  SERVICES_KEY,
  JSON.stringify([{ id: 'srv-1', name: 'قص شعر', duration_minutes: 30, price: 70 }])
);

const { setDbForTests } = await import('../../js/db.js');
const db = createFakeDb({ 'salons:select': { data: null, error: null } });
setDbForTests(db);

await import('../../js/client.js');

test('a slug the database does not know clears its cache and resets the header', async () => {
  const bootstrap = env.listeners.find((entry) => entry.type === 'DOMContentLoaded');
  assert.ok(bootstrap, 'client.js must register its DOMContentLoaded bootstrap');

  bootstrap.handler();
  // loadSalonProfile() is fired without await; let its network answer land.
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.equal(
    env.localStorage.getItem(SALON_KEY),
    null,
    'the cached salon for a slug that does not exist must be deleted'
  );
  assert.equal(
    env.localStorage.getItem(SERVICES_KEY),
    null,
    'its cached services must be deleted too'
  );

  const name = env.document.getElementById('salon-name-display');
  const views = env.document.getElementById('views-count');
  const status = env.document.getElementById('salon-status-indicator');

  assert.equal(name.textContent, 'مِقَصْ للحلاقة', 'the header must fall back to the brand name');
  assert.equal(views.textContent, '0', 'the view count must not show the cached salon views');
  assert.match(status.textContent, /غير صحيح/, 'the status line must say the link is wrong');
});
