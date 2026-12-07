// =============================================================================
// The anonymous guards must ship in both files
// (live sweep — inflatable view counter; REVIEW.md — B5, anon booking without
// a rate limit)
//
// CI has no Postgres, so this is a static check of the SQL that ships: it reads
// migrations/004_anon_rate_limits.sql (what Ashraf runs on the live project) and
// supabase_schema.sql (what a fresh project is built from), and asserts each
// guard is present, wired in the right order, identical in both files, and still
// behind the same signatures and grants.
//
// What the guards do at runtime was checked by hand on PostgreSQL 16 before this
// file was written: three calls from one caller move the counter once, 400 forged
// callers move it by exactly 300, the 7th anonymous booking in ten minutes is
// refused with P0007, and a signed-in owner books 25 in a row untouched.
// =============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const MIGRATION = readFileSync(new URL('../../migrations/004_anon_rate_limits.sql', import.meta.url), 'utf8');
const SCHEMA = readFileSync(new URL('../../supabase_schema.sql', import.meta.url), 'utf8');

/** SQL with `--` comment lines removed, so prose about a bug cannot satisfy a check. */
const codeOnly = (sql) => sql
  .split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n');

const FILES = {
  'migrations/004_anon_rate_limits.sql': MIGRATION,
  'supabase_schema.sql': SCHEMA
};

/**
 * Body of one function, from its `AS $$` to the closing `$$;`, with trailing
 * whitespace trimmed so the two files can be compared line for line.
 * Scoped on purpose: the file also calls throttle_hit from the booking trigger,
 * so a file-wide match could pass while the view RPC had lost its guard.
 */
function functionBody(sql, name) {
  const start = sql.search(new RegExp(`FUNCTION\\s+(public\\.)?${name}\\(`));
  if (start === -1) return null;
  const bodyStart = sql.indexOf('AS $$', start);
  if (bodyStart === -1) return null;
  const bodyEnd = sql.indexOf('$$;', bodyStart + 5);
  if (bodyEnd === -1) return null;
  return sql.slice(bodyStart, bodyEnd).split('\n').map((line) => line.trimEnd()).join('\n');
}

test('the migration and the schema carry the same five function bodies', () => {
  // The migration is the mirror of section 14 and section 9/13. If one side is
  // edited alone, the live project and a fresh project drift apart silently.
  for (const name of [
    'throttle_hit',
    'request_client_key',
    'increment_salon_views',
    'increment_views',
    'validate_appointment_insert'
  ]) {
    const fromMigration = functionBody(MIGRATION, name);
    const fromSchema = functionBody(SCHEMA, name);
    assert.ok(fromMigration, `migrations/004: could not find the body of ${name}`);
    assert.ok(fromSchema, `supabase_schema.sql: could not find the body of ${name}`);
    assert.equal(fromMigration, fromSchema, `${name} differs between the migration and the schema`);
  }
});

test('the view counter cannot move without passing the guard first', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    const body = functionBody(sql, 'increment_salon_views');
    assert.ok(body, `${name}: could not find the body of increment_salon_views`);

    const guard = body.indexOf('throttle_hit');
    const bump = body.indexOf('total_views = total_views + 1');

    assert.notEqual(guard, -1, `${name}: increment_salon_views no longer calls throttle_hit`);
    assert.notEqual(bump, -1, `${name}: increment_salon_views lost its UPDATE`);
    assert.ok(guard < bump, `${name}: the counter is bumped before the guard runs`);
    assert.equal(
      (body.match(/total_views\s*=\s*total_views\s*\+\s*1/g) || []).length,
      1,
      `${name}: a second, unguarded UPDATE of total_views is back`
    );
    assert.equal(
      (body.match(/RETURN v_updated_views/g) || []).length,
      3,
      `${name}: both skip paths and the real path must still return the current count`
    );
  }
});

test('one count per caller per 30 minutes', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    const body = functionBody(sql, 'increment_salon_views');
    assert.match(body, /'salon_views_session'/, `${name}: the per-caller window is gone`);
    assert.match(body, /\b1800\b/, `${name}: the per-caller window is no longer 30 minutes`);
    assert.match(body, /v_client_hits > 1/, `${name}: a second call in the window is counted again`);
    assert.match(body, /request_client_key\(\)/, `${name}: the caller key is no longer read`);
  }
});

test('a salon cannot move more than 300 times an hour', () => {
  // The per-caller window is defeated by forging x-forwarded-for. This ceiling is
  // what is left standing when that happens, so it must not be dropped.
  for (const [name, sql] of Object.entries(FILES)) {
    const body = functionBody(sql, 'increment_salon_views');
    assert.match(body, /'salon_views_hour'/, `${name}: the per-salon ceiling is gone`);
    assert.match(body, /\b3600\b/, `${name}: the per-salon ceiling is no longer hourly`);
    assert.match(body, /v_salon_hits > 300\b/, `${name}: the ceiling no longer stops at 300`);
  }
});

test('the legacy increment_views() goes through the same guard', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    const body = functionBody(sql, 'increment_views');
    assert.ok(body, `${name}: could not find the body of increment_views`);
    assert.doesNotMatch(
      body,
      /total_views\s*=\s*total_views\s*\+\s*1/,
      `${name}: increment_views counts on its own again, around the guard`
    );
    assert.match(
      body,
      /RETURN\s+(public\.)?increment_salon_views\(v_salon_id\)/,
      `${name}: increment_views no longer delegates to increment_salon_views`
    );
  }
});

test('anonymous booking is gated on an anonymous caller and an online booking', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    const body = functionBody(sql, 'validate_appointment_insert');
    assert.ok(body, `${name}: could not find the body of validate_appointment_insert`);
    assert.match(body, /auth\.uid\(\) IS NULL/, `${name}: the guard no longer checks who is booking`);
    // Scoped to the gate line itself: step 1 also mentions NEW.booking_type = 'online'
    // when it refuses a paused salon, so a loose match would pass on that line alone.
    assert.match(
      body,
      /IF\s+auth\.uid\(\)\s+IS\s+NULL\s+AND\s+NEW\.booking_type\s*=\s*'online'\s+THEN/,
      `${name}: the guard no longer limits itself to an anonymous online booking`
    );
  }
});

test('the booking caps are 6 per 10 minutes and 20 per hour, refused before the row is accepted', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    const body = functionBody(sql, 'validate_appointment_insert');
    assert.match(body, /'anon_booking_10m'/, `${name}: the 10-minute booking cap is gone`);
    assert.match(body, /'anon_booking_1h'/, `${name}: the hourly booking cap is gone`);
    assert.match(body, />\s*6\s+THEN/, `${name}: the 10-minute cap is no longer 6`);
    assert.match(body, />\s*20\s+THEN/, `${name}: the hourly cap is no longer 20`);

    const refusal = body.indexOf("ERRCODE = 'P0007'");
    const accepted = body.indexOf('RETURN NEW');
    assert.notEqual(refusal, -1, `${name}: the booking refusal lost its SQLSTATE`);
    assert.ok(refusal < accepted, `${name}: the guard runs after the row has already been accepted`);
    assert.equal(
      (body.match(/ERRCODE = 'P0007'/g) || []).length,
      2,
      `${name}: one of the two booking caps no longer refuses with P0007`
    );
  }
});

test('the counter table is closed to anon', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    const code = codeOnly(sql);
    assert.match(
      code,
      /CREATE TABLE IF NOT EXISTS public\.request_throttle/,
      `${name}: the counter table is missing, or is created without IF NOT EXISTS`
    );
    assert.match(
      code,
      /PRIMARY KEY \(bucket, subject, window_start\)/,
      `${name}: the counter table lost the key that makes one row per window`
    );
    assert.match(
      code,
      /ALTER TABLE public\.request_throttle ENABLE ROW LEVEL SECURITY/,
      `${name}: RLS is off on the counter table`
    );
    assert.match(
      code,
      /REVOKE ALL ON TABLE public\.request_throttle FROM anon, authenticated/,
      `${name}: anon keeps its default grant on the counter table`
    );
    assert.doesNotMatch(
      code,
      /CREATE POLICY[\s\S]{0,200}?ON (public\.)?request_throttle/i,
      `${name}: a policy on the counter table would let a caller read or reset its own counter`
    );
    assert.doesNotMatch(
      code,
      /GRANT[\s\S]{0,200}?request_throttle[\s\S]{0,80}?TO[^;]*\banon/i,
      `${name}: the counter table is granted to anon again`
    );
  }
});

test('throttle_hit is one atomic statement and not callable from outside', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    const body = functionBody(sql, 'throttle_hit');
    assert.ok(body, `${name}: could not find the body of throttle_hit`);
    assert.match(
      body,
      /INSERT INTO public\.request_throttle AS t[\s\S]*ON CONFLICT \(bucket, subject, window_start\)[\s\S]*DO UPDATE SET hits = t\.hits \+ 1/,
      `${name}: throttle_hit is no longer a single atomic upsert`
    );
    assert.match(
      sql,
      /FUNCTION public\.throttle_hit\([\s\S]{0,600}?SECURITY DEFINER/,
      `${name}: throttle_hit must not run as the caller`
    );

    assert.match(
      sql,
      /REVOKE ALL ON FUNCTION public\.throttle_hit\(TEXT, TEXT, INTEGER\) FROM PUBLIC/,
      `${name}: throttle_hit is callable by everyone again`
    );
    assert.doesNotMatch(
      sql,
      /GRANT EXECUTE ON FUNCTION public\.throttle_hit/i,
      `${name}: throttle_hit is granted to a caller again`
    );
    assert.match(
      sql,
      /REVOKE ALL ON FUNCTION public\.request_client_key\(\) FROM PUBLIC/,
      `${name}: request_client_key is callable by everyone again`
    );
  }
});

test('the migration is idempotent: safe to run twice', () => {
  const code = codeOnly(MIGRATION);
  assert.equal(
    (code.match(/CREATE\s+TABLE(?!\s+IF\s+NOT\s+EXISTS)/i) || []).length,
    0,
    'a bare CREATE TABLE would fail on a second run'
  );
  assert.equal(
    (code.match(/CREATE\s+INDEX(?!\s+IF\s+NOT\s+EXISTS)/i) || []).length,
    0,
    'a bare CREATE INDEX would fail on a second run'
  );
  assert.equal((code.match(/CREATE FUNCTION/g) || []).length, 0, 'a bare CREATE FUNCTION would fail on a second run');
  assert.equal((code.match(/DROP TABLE/gi) || []).length, 0, 'dropping the table would take the counters with it');
  assert.equal((code.match(/DROP FUNCTION/gi) || []).length, 0, 'no drop: it would take the grants with it');
  assert.ok(
    (code.match(/CREATE OR REPLACE FUNCTION/g) || []).length >= 5,
    'every function must be CREATE OR REPLACE'
  );

  const dropTrigger = code.indexOf('DROP TRIGGER IF EXISTS trg_validate_appointment_insert ON appointments;');
  const createTrigger = code.indexOf('CREATE TRIGGER trg_validate_appointment_insert');
  assert.notEqual(dropTrigger, -1, 'the trigger is created without a DROP IF EXISTS first');
  assert.ok(dropTrigger < createTrigger, 'the trigger must be dropped before it is recreated');
});

test('signatures and grants are unchanged', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    assert.match(
      sql,
      /FUNCTION\s+(public\.)?increment_salon_views\(p_salon_id UUID\)\s*\nRETURNS BIGINT/,
      `${name}: increment_salon_views signature changed`
    );
    assert.match(
      sql,
      /FUNCTION\s+(public\.)?increment_views\(\)\s*\nRETURNS BIGINT/,
      `${name}: increment_views signature changed`
    );
    assert.match(
      sql,
      /FUNCTION public\.validate_appointment_insert\(\)\s*\nRETURNS TRIGGER/,
      `${name}: validate_appointment_insert signature changed`
    );
    assert.match(
      sql,
      /GRANT EXECUTE ON FUNCTION (public\.)?increment_salon_views\(UUID\) TO anon;/,
      `${name}: the anon grant on increment_salon_views changed`
    );
    assert.match(
      sql,
      /GRANT EXECUTE ON FUNCTION (public\.)?increment_salon_views\(UUID\) TO authenticated;/,
      `${name}: the authenticated grant on increment_salon_views changed`
    );
    assert.match(
      sql,
      /GRANT EXECUTE ON FUNCTION (public\.)?increment_views\(\) TO anon;/,
      `${name}: the anon grant on increment_views changed`
    );
    assert.match(
      sql,
      /GRANT EXECUTE ON FUNCTION (public\.)?increment_views\(\) TO authenticated;/,
      `${name}: the authenticated grant on increment_views changed`
    );
  }
});

test('the migration carries the verification steps Ashraf runs by hand', () => {
  assert.match(MIGRATION, /WHAT WAS WRONG/);
  assert.match(MIGRATION, /HOW TO RUN IT/);
  assert.match(MIGRATION, /VERIFICATION/);
  assert.match(MIGRATION, /rollback;/);
  assert.match(
    MIGRATION,
    /set local request\.headers = '\{"x-forwarded-for":"203\.0\.113\.11"\}'/,
    'the anonymous-booking verification step is gone'
  );
});
