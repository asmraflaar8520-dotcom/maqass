// =============================================================================
// The two public RPCs must not answer without a salon (docs/REVIEW.md — B2, S6)
//
// CI has no Postgres, so this is a static check of the SQL that ships: it reads
// migrations/001_rpc_scope.sql (what Ashraf runs on the live project) and
// supabase_schema.sql (what a fresh project is built from), and asserts both
// refuse a NULL p_salon_id while keeping the same signatures and grants.
//
// The live behaviour after the migration is covered by the verification
// queries written at the bottom of the migration file.
// =============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const MIGRATION = readFileSync(new URL('../../migrations/001_rpc_scope.sql', import.meta.url), 'utf8');
const SCHEMA = readFileSync(new URL('../../supabase_schema.sql', import.meta.url), 'utf8');

/** SQL with `--` comment lines removed, so prose about the bug cannot match. */
const codeOnly = (sql) => sql
  .split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n');

const FILES = {
  'migrations/001_rpc_scope.sql': MIGRATION,
  'supabase_schema.sql': SCHEMA
};

test('neither file filters on "(p_salon_id IS NULL OR ...)" any more', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    const code = codeOnly(sql);
    assert.equal(
      code.includes('p_salon_id IS NULL OR'),
      false,
      `${name} still drops the salon filter when p_salon_id is NULL`
    );
  }
});

test('both functions raise 22023 for a NULL salon id in both files', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    const code = codeOnly(sql);
    const guards = code.match(/IF p_salon_id IS NULL THEN/g) || [];
    const raises = code.match(/RAISE EXCEPTION 'p_salon_id is required'/g) || [];
    const errcodes = code.match(/ERRCODE = '22023'/g) || [];

    assert.equal(guards.length, 2, `${name}: expected one NULL guard per function`);
    assert.equal(raises.length, 2, `${name}: expected one RAISE per function`);
    assert.equal(errcodes.length, 2, `${name}: expected SQLSTATE 22023 on both`);
  }
});

test('signatures, SECURITY DEFINER and grants are unchanged', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    assert.match(
      sql,
      /FUNCTION public\.get_booked_slots\(p_salon_id UUID, p_date DATE\)\s*\nRETURNS TABLE \(start_time TIME, end_time TIME, barber_id UUID, status TEXT\)/,
      `${name}: get_booked_slots signature changed`
    );
    assert.match(
      sql,
      /FUNCTION public\.is_client_blocked\(p_salon_id UUID, p_phone TEXT\)\s*\nRETURNS BOOLEAN/,
      `${name}: is_client_blocked signature changed`
    );
    assert.ok((sql.match(/SECURITY DEFINER/g) || []).length >= 2, `${name}: SECURITY DEFINER lost`);
    assert.match(
      sql,
      /GRANT EXECUTE ON FUNCTION public\.get_booked_slots\(UUID, DATE\) TO anon, authenticated;/,
      `${name}: get_booked_slots grant changed`
    );
    assert.match(
      sql,
      /GRANT EXECUTE ON FUNCTION public\.is_client_blocked\(UUID, TEXT\) TO anon, authenticated;/,
      `${name}: is_client_blocked grant changed`
    );
  }
});

test('the migration is idempotent: CREATE OR REPLACE only, no bare CREATE or DROP', () => {
  const code = codeOnly(MIGRATION);
  assert.equal((code.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 2);
  assert.equal((code.match(/CREATE FUNCTION/g) || []).length, 0, 'a bare CREATE FUNCTION would fail on a second run');
  assert.equal((code.match(/DROP FUNCTION/g) || []).length, 0, 'no drop: it would take the grants with it');
});

test('the migration carries the verification queries Ashraf runs by hand', () => {
  assert.match(MIGRATION, /VERIFICATION/);
  assert.match(MIGRATION, /get_booked_slots\(null, current_date\)/);
  assert.match(MIGRATION, /is_client_blocked\(null, '01012345678'\)/);
});
