// =============================================================================
// api.js in preview (demo) mode — the unconfigured deployment
// (docs/CHANGE_PLAN.md — PR0/D1 + PR2/B1)
//
// The fix in this PR says demo data may only appear when no real Supabase
// project is configured. This file proves the other half of that sentence:
// preview mode still works, and it never touches the database.
//
// It needs its own process because config.js reads the project URL from
// localStorage when it loads, and node --test gives every file its own process.
// =============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

import { installBrowserGlobals } from '../helpers/browser-globals.mjs';
import { createFakeDb } from '../helpers/fake-db.mjs';

// The placeholder values the README ships are what "not configured" looks like.
const env = installBrowserGlobals();
env.localStorage.setItem('MAQASS_SUPABASE_URL', 'https://YOUR_PROJECT_ID.supabase.co');
env.localStorage.setItem('MAQASS_SUPABASE_ANON_KEY', 'YOUR_SUPABASE_ANON_KEY');

register('../helpers/cdn-loader.mjs', import.meta.url);

const api = await import('../../js/api.js');
const { setDbForTests } = await import('../../js/db.js');
const { getEgyptLocalDate } = await import('../../js/utils.js');

function useDb(script = {}) {
  const db = createFakeDb(script);
  setDbForTests(db);
  return db;
}

test('an unconfigured deployment still serves the preview store and never queries the database', async () => {
  const db = useDb();

  assert.equal(api.isDemoMode(), true, 'nothing is configured, so preview mode is the only mode');

  const salon = await api.getSalonSettings('any-slug');
  assert.equal(salon.salon_name, 'صالون مِقَصْ للحلاقة');
  assert.equal(salon.total_views, 128);

  const activeServices = await api.getActiveServices('demo');
  assert.equal(activeServices.length, 5);

  const slots = await api.getBookedSlots(getEgyptLocalDate(), 'demo');
  assert.equal(slots.length, 3);

  const appointments = await api.getTodayAppointments(getEgyptLocalDate(), 'demo');
  assert.equal(appointments.length, 3);

  const blacklist = await api.getBlacklist('demo');
  assert.equal(blacklist.length, 1);

  assert.equal(db.calls.length, 0, 'preview mode must not reach the database at all');
});
