-- =============================================================================
-- Maqass (مِقَصْ) — 002_admin_login_throttle.sql
-- Closes S2 and S1: super_admin_login told anyone which emails are platform
-- admins, had no limit on how many passwords you could try (REVIEW.md — S2),
-- and let anyone in when password_hash was NULL (REVIEW.md — S1)
--
-- WHAT WAS WRONG
--   The function is granted to `anon` (the superadmin page has no session yet,
--   so it has to be), and it answered with two different messages:
--       "البريد الإلكتروني غير مسجل كمالك للمنصة."   (email not registered)
--       "كلمة المرور غير صحيحة."                    (wrong password)
--   So an anonymous caller could test any email address and learn whether it is
--   a platform admin, and could keep guessing passwords with no limit at all.
--
-- WHAT THIS FILE DOES
--   1. One generic answer for both failures: "البريد الإلكتروني أو كلمة المرور
--      غير صحيحة." The email lookup no longer shows through the response.
--   2. An unknown email now costs the same bcrypt work as a real check, so the
--      answer time does not show it either.
--   3. Every failed attempt is recorded in admin_login_attempts (a new table
--      only this function can touch), and 5 failures for one email inside 15
--      minutes lock that email out; 25 failures from one IP inside the same
--      window lock that IP out. The lock answer is the same for a real and a
--      non-existent email, so the lock cannot be used to enumerate either.
--   4. A successful login clears that email's failures and still returns the
--      same session token, in the same shape, as before.
--   5. S1, in the same function: a NULL password_hash made the bcrypt
--      comparison NULL, which IF reads as false, so the code went on to create
--      a session for anyone. A NULL hash is now a failure, and it answers with
--      the same generic message as a wrong password.
--   Nothing else changes: same name, same argument types, same return value,
--   same SECURITY DEFINER, same grant to anon and authenticated.
--
-- HOW TO RUN IT
--   Supabase dashboard -> SQL Editor -> paste this whole file -> Run.
--   Safe to run more than once: CREATE TABLE IF NOT EXISTS, CREATE INDEX IF NOT
--   EXISTS, CREATE OR REPLACE FUNCTION, and the GRANT is idempotent.
--
-- HOW TO VERIFY AFTER APPLYING
--   The verification queries are at the bottom of this file, as comments.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Attempt log. No policies on purpose: with RLS on and no policy, no client
-- (anon or authenticated) can read or write it; the SECURITY DEFINER function
-- below is the only way in.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_login_attempts (
  id           BIGSERIAL PRIMARY KEY,
  email        TEXT NOT NULL,
  ip           TEXT,
  success      BOOLEAN NOT NULL DEFAULT false,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_admin_login_attempts_email_time
  ON public.admin_login_attempts (email, attempted_at DESC);

CREATE INDEX IF NOT EXISTS idx_admin_login_attempts_ip_time
  ON public.admin_login_attempts (ip, attempted_at DESC);

ALTER TABLE public.admin_login_attempts ENABLE ROW LEVEL SECURITY;

-- -----------------------------------------------------------------------------
-- S2 — one generic answer, and a 15-minute lock after repeated failures
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.super_admin_login(p_email TEXT, p_password TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  c_window          CONSTANT INTERVAL := interval '15 minutes';
  c_max_email_fails CONSTANT INT := 5;
  c_max_ip_fails    CONSTANT INT := 25;
  c_generic         CONSTANT TEXT := 'البريد الإلكتروني أو كلمة المرور غير صحيحة.';
  c_locked          CONSTANT TEXT := 'محاولات دخول كثيرة على هذا الحساب. استنى 15 دقيقة وجرب تاني.';

  v_clean_email TEXT := lower(trim(p_email));
  v_headers     JSONB;
  v_ip          TEXT;
  v_admin       RECORD;
  v_fails       INT;
  v_token       UUID;
BEGIN
  IF v_clean_email = '' OR p_password = '' THEN
    RETURN jsonb_build_object('success', false, 'message', 'يرجى إدخال البريد الإلكتروني وكلمة المرور.');
  END IF;

  -- Real client IP when the call came through PostgREST; NULL in the SQL editor.
  v_headers := nullif(current_setting('request.headers', true), '')::jsonb;
  v_ip := nullif(split_part(coalesce(v_headers ->> 'x-forwarded-for', ''), ',', 1), '');

  -- One day is far more than the 15-minute window; keeps the table tiny.
  DELETE FROM admin_login_attempts WHERE attempted_at < now() - interval '1 day';

  -- Throttle BEFORE the lookup: a locked real account and a locked unknown
  -- email answer exactly the same way.
  SELECT count(*) INTO v_fails
  FROM admin_login_attempts
  WHERE email = v_clean_email
    AND NOT success
    AND attempted_at > now() - c_window;

  IF v_fails >= c_max_email_fails THEN
    RETURN jsonb_build_object('success', false, 'message', c_locked);
  END IF;

  IF v_ip IS NOT NULL THEN
    SELECT count(*) INTO v_fails
    FROM admin_login_attempts
    WHERE ip = v_ip
      AND NOT success
      AND attempted_at > now() - c_window;

    IF v_fails >= c_max_ip_fails THEN
      RETURN jsonb_build_object('success', false, 'message', c_locked);
    END IF;
  END IF;

  -- 1. Lookup admin by email
  SELECT id, email, password_hash INTO v_admin
  FROM platform_admins
  WHERE lower(email) = v_clean_email;

  -- 2. Unknown email: spend the same bcrypt work as a real check, record the
  --    failure, and answer with the same message as a wrong password.
  IF v_admin.id IS NULL THEN
    PERFORM crypt(p_password, gen_salt('bf', 6));
    INSERT INTO admin_login_attempts (email, ip) VALUES (v_clean_email, v_ip);
    RETURN jsonb_build_object('success', false, 'message', c_generic);
  END IF;

  -- 3. Verify Bcrypt password hash. A NULL hash used to make this comparison
  --    NULL, which IF reads as false, so the code went on to create a session
  --    for anyone (REVIEW.md — S1). A NULL hash is now a failure, and it
  --    answers with the same generic message as a wrong password.
  IF v_admin.password_hash IS NULL
     OR v_admin.password_hash <> crypt(p_password, v_admin.password_hash) THEN
    INSERT INTO admin_login_attempts (email, ip) VALUES (v_clean_email, v_ip);
    RETURN jsonb_build_object('success', false, 'message', c_generic);
  END IF;

  -- 4. Create 24-hour session token
  INSERT INTO admin_sessions (admin_id, expires_at)
  VALUES (v_admin.id, now() + interval '24 hours')
  RETURNING token INTO v_token;

  -- A good login clears this email's recent failures.
  DELETE FROM admin_login_attempts WHERE email = v_clean_email AND NOT success;

  RETURN jsonb_build_object(
    'success', true,
    'token', v_token,
    'email', v_admin.email
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.super_admin_login(TEXT, TEXT) TO anon, authenticated;

-- =============================================================================
-- VERIFICATION — run these in the SQL Editor after applying. Use a made-up
-- email, never a real admin's, so the lock does not hit the real account.
--
-- 1) Same answer for a non-admin email and a wrong password on a real admin.
--    Both must be exactly 'البريد الإلكتروني أو كلمة المرور غير صحيحة.'
--      select public.super_admin_login('nobody@example.com', 'x');
--
-- 2) The lock: call it 5 more times, the 6th answer must be
--    'محاولات دخول كثيرة على هذا الحساب. استنى 15 دقيقة وجرب تاني.'
--      select public.super_admin_login('nobody@example.com', 'x');  -- x6
--
-- 3) The attempts really were recorded, and a locked unknown email looks the
--    same as a locked real one:
--      select email, success, count(*)
--      from public.admin_login_attempts
--      where attempted_at > now() - interval '15 minutes'
--      group by email, success;
--
-- 4) No client can read the table. The SQL Editor runs as the owner and always
--    sees it, so check from a browser console on the live site instead (public
--    anon key): supabase.from('admin_login_attempts').select('*')
--      -> an error, or 0 rows with no policy behind it
--
-- 5) The real admin still gets in: wait out the lock, then log in through
--    superadmin.html. The answer must still be {"success": true, "token": ...}.
--
-- 6) Clean up the test rows when you are done:
--      delete from public.admin_login_attempts where email = 'nobody@example.com';
-- =============================================================================
