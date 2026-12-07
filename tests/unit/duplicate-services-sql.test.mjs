// =============================================================================
// Duplicate services must be merged safely and must not come back
//
// The `main` salon held 8 service rows for 5 services (three names saved twice),
// so every one of them showed twice on the booking page. CI has no Postgres, so
// this is a static check of the SQL that ships: it reads
// migrations/003_duplicate_services.sql (what Ashraf runs on the live project)
// and supabase_schema.sql (what a fresh project is built from), and asserts the
// merge repoints bookings before it deletes, never deletes a row a booking still
// points at, and that both files add the same unique index.
//
// The live behaviour after the migration is covered by the verification queries
// written at the bottom of the migration file.
// =============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const MIGRATION = readFileSync(new URL('../../migrations/003_duplicate_services.sql', import.meta.url), 'utf8');
const SCHEMA = readFileSync(new URL('../../supabase_schema.sql', import.meta.url), 'utf8');

/** SQL with `--` comment lines removed, so prose about the bug cannot match. */
const codeOnly = (sql) => sql
  .split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n');

const CODE = codeOnly(MIGRATION);

/** The single DELETE statement that removes duplicate service rows. */
function deleteStatement(sql) {
  const match = sql.match(/DELETE FROM services[\s\S]*?;/);
  return match ? match[0] : null;
}

/** The CREATE UNIQUE INDEX statement for the per-salon service name. */
function uniqueIndex(sql) {
  const match = sql.match(/CREATE UNIQUE INDEX IF NOT EXISTS uq_services_salon_name[\s\S]*?;/);
  return match ? match[0] : null;
}

test('the merge repoints bookings before it deletes anything', () => {
  const repoint = CODE.indexOf('UPDATE appointments a');
  const remove = CODE.indexOf('DELETE FROM services');

  assert.notEqual(repoint, -1, 'the migration never repoints appointments');
  assert.notEqual(remove, -1, 'the migration never deletes the duplicate rows');
  assert.ok(
    repoint < remove,
    'the appointments must be repointed before the duplicate row they point at is deleted'
  );
  assert.match(
    CODE,
    /UPDATE appointments a\s*\n\s*SET service_id = r\.keep_id/,
    'the repoint must move the booking onto the kept row'
  );
});

test('a duplicate row is never deleted while a booking still points at it', () => {
  const statement = deleteStatement(CODE);
  assert.ok(statement, 'the migration has no DELETE FROM services statement');

  assert.match(
    statement,
    /NOT EXISTS \(SELECT 1 FROM appointments a WHERE a\.service_id = s\.id\)/,
    'the delete is not guarded: it could remove a service an appointment still references'
  );
  assert.match(
    statement,
    /WHERE s\.id = r\.id\s*\n\s*AND r\.place > 1/,
    'the delete must only touch rows that are not the kept row'
  );
});

test('both statements keep the same row of each duplicated name', () => {
  const keeperOrder = /ORDER BY s\.is_active DESC, s\.created_at, s\.id/g;
  const matches = CODE.match(keeperOrder) || [];

  assert.equal(matches.length, 2, 'the repoint and the delete must rank duplicates the same way');
  assert.equal(
    (CODE.match(/PARTITION BY s\.salon_id, lower\(btrim\(s\.name\)\)/g) || []).length,
    2,
    'duplicates are grouped by salon and by the trimmed, case-insensitive name'
  );
  assert.match(
    CODE,
    /first_value\(s\.id\) OVER w AS keep_id/,
    'the repoint must target the row the delete keeps'
  );
});

test('one service name per salon is enforced by the same index in both files', () => {
  const fromMigration = uniqueIndex(CODE);
  const fromSchema = uniqueIndex(codeOnly(SCHEMA));

  assert.ok(fromMigration, 'migrations/003_duplicate_services.sql adds no unique index');
  assert.ok(fromSchema, 'supabase_schema.sql adds no unique index, so a fresh install can still duplicate');
  assert.equal(
    fromSchema,
    fromMigration,
    'the two files must create the same index, or a fresh install and the live project drift apart'
  );
  assert.match(fromMigration, /ON services\(salon_id, lower\(btrim\(name\)\)\)/);
  assert.match(fromMigration, /WHERE salon_id IS NOT NULL/);
});

test('the migration is idempotent and runs as one transaction', () => {
  assert.match(CODE, /^BEGIN;$/m, 'the migration must run in a transaction');
  assert.match(CODE, /^COMMIT;$/m, 'the migration must commit that transaction');

  const indexStatements = CODE.match(/CREATE (?:UNIQUE )?INDEX[^;]*/g) || [];
  assert.equal(indexStatements.length, 1, 'exactly one index statement');
  assert.match(indexStatements[0], /IF NOT EXISTS/, 'a second run must not fail on the index');

  assert.doesNotMatch(CODE, /DROP\s+(TABLE|INDEX|COLUMN)/i, 'no drops: a second run must be harmless');
  assert.doesNotMatch(CODE, /TRUNCATE/i, 'a truncate would throw the catalogue away');
  assert.doesNotMatch(CODE, /00000000-0000/, 'no salon id may be hardcoded: the merge covers every salon');
});

test('the migration carries the verification queries Ashraf runs by hand', () => {
  assert.match(MIGRATION, /VERIFICATION/);
  assert.match(MIGRATION, /group by 1, 2 having count\(\*\) > 1/, 'a query that lists the duplicates before the merge');
  assert.match(MIGRATION, /select count\(\*\) from public\.appointments;/, 'a query proving no booking was lost');
  assert.match(MIGRATION, /uq_services_salon_name/, 'a query proving the guard exists');
});
