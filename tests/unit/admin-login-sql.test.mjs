// =============================================================================
// super_admin_login must not tell an anonymous caller who is an admin, and must
// not allow unlimited password guesses (docs/REVIEW.md — S2)
//
// CI has no Postgres, so this is a static check of the SQL that ships: it reads
// migrations/002_admin_login_throttle.sql (what Ashraf runs on the live
// project) and supabase_schema.sql (what a fresh project is built from), and
// asserts both answer a bad email and a bad password the same way, both throttle
// before they look the email up, and both keep the signature and the grant.
//
// The last test drives the client, so a lockout message is proven to reach the
// person trying to log in instead of being replaced by something revealing.
// =============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';

import { installBrowserGlobals } from '../helpers/browser-globals.mjs';
import { createFakeDb } from '../helpers/fake-db.mjs';

const MIGRATION = readFileSync(new URL('../../migrations/002_admin_login_throttle.sql', import.meta.url), 'utf8');
const SCHEMA = readFileSync(new URL('../../supabase_schema.sql', import.meta.url), 'utf8');
const API = readFileSync(new URL('../../js/api.js', import.meta.url), 'utf8');

/** SQL with `--` comment lines removed, so prose about the bug cannot match. */
const codeOnly = (sql) => sql
  .split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n');

const FILES = {
  'migrations/002_admin_login_throttle.sql': MIGRATION,
  'supabase_schema.sql': SCHEMA
};

/** Body of one function, from its `AS $$` to the closing `$$;`. */
function functionBody(sql, name) {
  const start = sql.indexOf(`FUNCTION public.${name}(`);
  if (start === -1) return null;
  const bodyStart = sql.indexOf('AS $$', start);
  if (bodyStart === -1) return null;
  const bodyEnd = sql.indexOf('$$;', bodyStart + 5);
  if (bodyEnd === -1) return null;
  return sql.slice(bodyStart, bodyEnd);
}

/** The `c_xxx CONSTANT TEXT := '...'` declarations, by name. */
function constantsOf(body) {
  const map = {};
  for (const m of body.matchAll(/(c_[a-z_]+)\s+CONSTANT TEXT := '([^']*)'/g)) map[m[1]] = m[2];
  return map;
}

/** The Arabic strings this function hands back, whether written out or named. */
function returnedMessages(body, consts = constantsOf(body)) {
  return [...body.matchAll(/'message',\s*(?:'([^']*)'|([a-z_][a-z0-9_]*))/g)]
    .map((m) => (m[1] !== undefined ? m[1] : consts[m[2]]));
}

const GENERIC = 'البريد الإلكتروني أو كلمة المرور غير صحيحة.';
const LOCKED = 'محاولات دخول كثيرة على هذا الحساب. استنى 15 دقيقة وجرب تاني.';
const EMPTY_INPUT = 'يرجى إدخال البريد الإلكتروني وكلمة المرور.';

// -----------------------------------------------------------------------------
// 1. One answer for both failures
// -----------------------------------------------------------------------------

test('1. both files answer a bad email and a bad password with the same message', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    const body = functionBody(sql, 'super_admin_login');
    assert.ok(body, `${name}: super_admin_login is missing`);

    const messages = returnedMessages(body);
    assert.deepEqual(
      [...new Set(messages)].sort(),
      [GENERIC, LOCKED, EMPTY_INPUT].sort(),
      `${name}: the function returns a message that is not one of the three allowed ones`
    );
    assert.ok(messages.includes(GENERIC), `${name}: the generic failure message is gone`);
    const consts = constantsOf(body);
    assert.equal(consts.c_generic, GENERIC, `${name}: c_generic changed`);
    assert.equal(consts.c_locked, LOCKED, `${name}: c_locked changed`);
  }
});

test('2. the two messages that named the failure are gone', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    const code = codeOnly(sql);
    assert.equal(
      code.includes('غير مسجل كمالك للمنصة'),
      false,
      `${name}: still tells the caller the email is not a platform admin`
    );
    assert.equal(
      /'message',\s*'كلمة المرور غير صحيحة\.'/.test(code),
      false,
      `${name}: still answers a wrong password with its own message`
    );
  }
});

// -----------------------------------------------------------------------------
// 2. Throttle before the lookup
// -----------------------------------------------------------------------------

test('3. the lock is checked before the email is looked up, in both files', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    const body = functionBody(sql, 'super_admin_login');
    const emailCountIndex = body.indexOf('WHERE email = v_clean_email');
    const lookupIndex = body.indexOf('FROM platform_admins');

    assert.notEqual(emailCountIndex, -1, `${name}: no per-email attempt counter`);
    assert.notEqual(lookupIndex, -1, `${name}: no platform_admins lookup`);
    assert.ok(
      emailCountIndex < lookupIndex,
      `${name}: the per-email counter runs after the lookup, so a locked email answers differently`
    );
    assert.match(
      body,
      /WHERE email = v_clean_email\s*\n\s*AND NOT success/,
      `${name}: no per-email failure count`
    );
    assert.match(
      body,
      /IF v_fails >= c_max_email_fails THEN\s*\n\s*RETURN jsonb_build_object\('success', false, 'message', c_locked\)/,
      `${name}: the per-email limit is never compared`
    );
    assert.match(body, /interval '15 minutes'/, `${name}: the 15-minute window is gone`);
    assert.match(body, /NOT success/, `${name}: the counter must only count failures`);
    assert.match(body, /c_max_email_fails\s+CONSTANT INT := 5\s*;/, `${name}: the per-email limit changed`);
  }
});

test('4. a locked email and a locked non-email get the same lock message', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    const body = functionBody(sql, 'super_admin_login');
    const lockReturns = returnedMessages(body).filter((m) => m === LOCKED);
    assert.equal(lockReturns.length, 2, `${name}: expected the email lock and the IP lock, each returning the same text`);
    assert.ok(
      body.indexOf('c_max_email_fails') < body.indexOf('FROM platform_admins'),
      `${name}: the email lock must be decided before the lookup`
    );
  }
});

// -----------------------------------------------------------------------------
// 3. An unknown email costs the same work and is recorded
// -----------------------------------------------------------------------------

test('5. an unknown email does the bcrypt work and is counted like a real failure', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    const body = functionBody(sql, 'super_admin_login');
    const unknown = body.slice(body.indexOf('IF v_admin.id IS NULL THEN'));
    const branch = unknown.slice(0, unknown.indexOf('END IF;'));

    assert.match(branch, /PERFORM crypt\(p_password, gen_salt\('bf'/, `${name}: an unknown email answers without the bcrypt cost`);
    assert.match(branch, /INSERT INTO admin_login_attempts/, `${name}: an unknown email is not counted, so the lock would reveal it`);
    assert.deepEqual(
      returnedMessages(branch, constantsOf(body)),
      [GENERIC],
      `${name}: the unknown-email branch answers with something else`
    );
  }
});

// -----------------------------------------------------------------------------
// 4. The attempt log itself
// -----------------------------------------------------------------------------

test('6. the attempt log exists in both files, with RLS on and no client policy', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    const code = codeOnly(sql);
    assert.match(code, /CREATE TABLE IF NOT EXISTS public\.admin_login_attempts \(/, `${name}: the attempt log is missing`);
    assert.match(
      code,
      /ALTER TABLE public\.admin_login_attempts ENABLE ROW LEVEL SECURITY;/,
      `${name}: the attempt log is readable by clients`
    );
    assert.equal(
      /CREATE POLICY[^;]*ON public\.admin_login_attempts/.test(code),
      false,
      `${name}: a policy on the attempt log would expose who tried to log in`
    );
    assert.match(code, /ON public\.admin_login_attempts \(email, attempted_at DESC\)/, `${name}: no email/time index`);
    assert.match(code, /ON public\.admin_login_attempts \(ip, attempted_at DESC\)/, `${name}: no ip/time index`);
  }
});

// -----------------------------------------------------------------------------
// 5. Nothing else about the login changed
// -----------------------------------------------------------------------------

test('7. the signature, SECURITY DEFINER and the anon grant are unchanged', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    assert.match(
      sql,
      /FUNCTION public\.super_admin_login\(p_email TEXT, p_password TEXT\)\s*\nRETURNS JSONB/,
      `${name}: the signature changed, so superadmin.html would break`
    );
    assert.match(
      sql,
      /GRANT EXECUTE ON FUNCTION public\.super_admin_login\(TEXT, TEXT\) TO anon, authenticated;/,
      `${name}: the grant changed`
    );
    const body = functionBody(sql, 'super_admin_login');
    assert.ok(body, `${name}: super_admin_login is missing`);
    assert.ok(
      sql.slice(sql.indexOf('FUNCTION public.super_admin_login(')).includes('SECURITY DEFINER'),
      `${name}: SECURITY DEFINER was lost`
    );
  }
});

test('8. a good login still returns the same session token and clears the failures', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    const body = functionBody(sql, 'super_admin_login');
    assert.match(body, /INSERT INTO admin_sessions \(admin_id, expires_at\)/, `${name}: the session insert is gone`);
    assert.match(body, /interval '24 hours'/, `${name}: the 24-hour session length changed`);
    assert.match(body, /'success', true,[\s\S]*'token', v_token,[\s\S]*'email', v_admin\.email/, `${name}: the success shape changed`);
    assert.match(
      body,
      /DELETE FROM admin_login_attempts WHERE email = v_clean_email AND NOT success;/,
      `${name}: a good login must clear that email's failures`
    );
  }
});

// -----------------------------------------------------------------------------
// 6. A NULL password_hash is a failure, not a session (S1)
// -----------------------------------------------------------------------------

test('13. a NULL password_hash fails with the same generic message as a wrong password', () => {
  for (const [name, sql] of Object.entries(FILES)) {
    const body = functionBody(sql, 'super_admin_login');

    assert.match(
      body,
      /IF v_admin\.password_hash IS NULL\s*\n\s*OR v_admin\.password_hash <> crypt\(p_password, v_admin\.password_hash\) THEN/,
      `${name}: a NULL password_hash still makes the comparison NULL, so the login falls through`
    );
    assert.equal(
      /IF v_admin\.password_hash IS NULL THEN/.test(body),
      false,
      `${name}: a separate NULL branch could answer with its own message`
    );

    const guardIndex = body.indexOf('IF v_admin.password_hash IS NULL');
    const guard = body.slice(guardIndex);
    const guardBlock = guard.slice(0, guard.indexOf('END IF;'));

    assert.deepEqual(
      returnedMessages(guardBlock, constantsOf(body)),
      [GENERIC],
      `${name}: the NULL-hash failure must answer with the same generic message`
    );
    assert.match(guardBlock, /INSERT INTO admin_login_attempts/, `${name}: a NULL-hash failure is not counted`);
  }
});

// -----------------------------------------------------------------------------
// 7. The migration is safe to run twice
// -----------------------------------------------------------------------------

test('9. the migration only creates what is missing and replaces the function', () => {
  const code = codeOnly(MIGRATION);
  assert.equal((code.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 1);
  assert.equal((code.match(/CREATE FUNCTION/g) || []).length, 0, 'a bare CREATE FUNCTION would fail on a second run');
  assert.equal((code.match(/DROP FUNCTION/g) || []).length, 0, 'no drop: it would take the grant with it');
  assert.equal((code.match(/CREATE TABLE IF NOT EXISTS/g) || []).length, 1);
  assert.equal((code.match(/CREATE INDEX IF NOT EXISTS/g) || []).length, 2);
  assert.equal((code.match(/CREATE TABLE (?!IF NOT EXISTS)/g) || []).length, 0);
});

// -----------------------------------------------------------------------------
// 8. The client keeps the same single answer, and shows a lockout
// -----------------------------------------------------------------------------

installBrowserGlobals();
register('../helpers/cdn-loader.mjs', import.meta.url);

const api = await import('../../js/api.js');
const { setDbForTests } = await import('../../js/db.js');

test('10. api.js carries no message that names the failure', () => {
  assert.equal(API.includes('غير مسجل كمالك للمنصة'), false, 'api.js still has the admin-only message');
  assert.match(API, /'البريد الإلكتروني أو كلمة المرور غير صحيحة\.'/, 'api.js must fall back to the generic message');
});

test('11. the lockout reaches the person logging in, unchanged', async () => {
  const db = createFakeDb({ 'rpc:super_admin_login': { data: { success: false, message: LOCKED } } });
  setDbForTests(db);

  await assert.rejects(
    () => api.loginSuperAdmin({ email: 'nobody@example.com', password: 'x' }),
    (err) => {
      assert.ok(err instanceof api.BookingError);
      assert.equal(err.message, LOCKED, 'the lock message must not be rewritten on the way to the page');
      return true;
    }
  );
  assert.equal(db.calls.length, 1);
  assert.equal(db.calls[0].name, 'super_admin_login');
  assert.deepEqual(db.calls[0].params, { p_email: 'nobody@example.com', p_password: 'x' });
});

test('12. a generic failure also reaches the page unchanged', async () => {
  const db = createFakeDb({ 'rpc:super_admin_login': { data: { success: false, message: GENERIC } } });
  setDbForTests(db);

  await assert.rejects(
    () => api.loginSuperAdmin({ email: 'nobody@example.com', password: 'x' }),
    (err) => err instanceof api.BookingError && err.message === GENERIC
  );
});
