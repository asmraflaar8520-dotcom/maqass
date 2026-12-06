// =============================================================================
// Maqass (مِقَصْ) — Database Client Layer (db.js)
// Single injection point for the Supabase client (docs/CHANGE_PLAN.md — PR1).
//
// Why this file exists:
// api.js used to import the Supabase client straight from config.js at load
// time. config.js pulls the SDK from a CDN URL, so in Node every function in
// api.js was unreachable for tests. api.js now asks for the client here, which
// means a test can hand it a fake one (tests/helpers/fake-db.mjs).
//
// Browser behaviour is unchanged: the default client is still the singleton
// created in config.js, and setDbForTests() is only ever called from tests.
// =============================================================================

import { supabase } from './config.js';

let db = supabase;

/**
 * Returns the active database client. In the browser this is the Supabase
 * singleton from config.js; in tests it is whatever setDbForTests() installed.
 * @returns {Object}
 */
export function getDb() {
  return db;
}

/**
 * Replaces the database client. Test-only seam.
 * @param {Object} client - Supabase-compatible client (or a fake one)
 */
export function setDbForTests(client) {
  db = client;
}
