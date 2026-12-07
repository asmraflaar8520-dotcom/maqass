-- =============================================================================
-- Maqass (مِقَصْ) — 004_anon_rate_limits.sql
-- Closes the two anonymous-abuse findings from the live sweep:
--   10. increment_salon_views is anon-callable, so the visit counter is inflatable
--   11. Anonymous booking still has no rate limit (REVIEW.md — B5, half-closed)
--
-- WHAT WAS WRONG
--   * public.increment_salon_views(uuid) is granted to anon and the anon key is
--     public in js/config.js, so one console loop adds a million views.
--     public.increment_views() — the legacy no-argument twin the page falls back
--     to — has exactly the same hole.
--   * An anonymous booking is a direct INSERT into appointments under RLS. Its
--     only guard is "2 active bookings per phone per day", so a script that
--     rotates the phone number can write as many rows as it likes, and every row
--     it writes is a real row in a real customer's day.
--
-- WHAT THIS FILE DOES
--   One small counter table (public.request_throttle) and one atomic helper
--   (public.throttle_hit), then:
--     * a salon's view counter moves at most once per client address per 30
--       minutes, and at most 300 times per salon per hour. A page reload does
--       not count twice. A loop does not count at all. A genuine visitor still
--       counts once.
--     * anonymous booking creation is limited to 6 per 10 minutes and 20 per
--       hour per client address. A signed-in owner is never limited: walk-ins
--       and phone bookings taken at the desk are their own work.
--
--   No new service, no captcha, no client change, nothing to pay for: one table
--   plus one helper, both inside the free tier.
--
-- WHY THE CLIENT ADDRESS
--   Postgres cannot see a browser session, and a script has no session to keep.
--   PostgREST hands the caller's address to the database in request.headers, so
--   that is the cheapest handle that separates a person from a loop. It is a
--   backstop, not an identity: Egyptian mobile carriers share addresses (CGNAT),
--   so both limits sit far above what a small salon sees in a day, and a limit
--   only ever delays the next request — it never deletes or rejects a row that
--   already exists.
--
-- HOW TO RUN IT
--   Supabase dashboard -> SQL Editor -> paste this whole file -> Run.
--   Safe to run more than once: every statement is CREATE ... IF NOT EXISTS or
--   CREATE OR REPLACE, the trigger is dropped and recreated by name, and the
--   REVOKEs are no-ops the second time.
--
-- HOW TO VERIFY AFTER APPLYING
--   The block at the bottom of this file. Every step runs inside a transaction
--   that ends in ROLLBACK, so it proves the guard and leaves nothing behind.
-- =============================================================================

-- =============================================================================
-- A. THE COUNTER TABLE AND ITS ONE HELPER
-- =============================================================================
-- One row per (bucket, subject, window). A bucket is a rule ("anon booking, per
-- 10 minutes"), a subject is who it is about ("203.0.113.9"), and window_start
-- is the start of the fixed window the row counts. Fixed windows keep this to a
-- single upsert per request with no scan of past rows.
CREATE TABLE IF NOT EXISTS public.request_throttle (
  bucket       TEXT        NOT NULL,
  subject      TEXT        NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  hits         INTEGER     NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, subject, window_start)
);

COMMENT ON TABLE public.request_throttle IS
  'Fixed-window counters for the anonymous guards in migrations/004. Read and written only by SECURITY DEFINER functions: RLS is on with no policies, and anon/authenticated have no grants.';

-- RLS on, no policies: a caller can neither read the counters nor reset them.
ALTER TABLE public.request_throttle ENABLE ROW LEVEL SECURITY;

-- Belt and braces: Supabase's default privileges grant new public tables to
-- anon/authenticated, so take that back explicitly.
REVOKE ALL ON TABLE public.request_throttle FROM anon, authenticated;

-- Housekeeping in increment_salon_views deletes by window_start.
CREATE INDEX IF NOT EXISTS idx_request_throttle_window
  ON public.request_throttle(window_start);

-- Counts one hit and returns the running total for this window.
-- The INSERT ... ON CONFLICT DO UPDATE is a single atomic statement, so two
-- requests arriving together cannot both read "1" and both write "2".
CREATE OR REPLACE FUNCTION public.throttle_hit(
  p_bucket         TEXT,
  p_subject        TEXT,
  p_window_seconds INTEGER
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_window_start TIMESTAMPTZ;
  v_hits INTEGER;
BEGIN
  -- Bad arguments are a programming error, not something a caller can reach:
  -- this function is revoked from PUBLIC. Default SQLSTATE P0001 is enough.
  IF p_bucket IS NULL OR p_subject IS NULL THEN
    RAISE EXCEPTION 'throttle_hit needs a bucket and a subject';
  END IF;

  IF p_window_seconds IS NULL OR p_window_seconds <= 0 THEN
    RAISE EXCEPTION 'throttle_hit needs a positive window in seconds';
  END IF;

  v_window_start := to_timestamp(
    (floor(extract(epoch FROM clock_timestamp()) / p_window_seconds) * p_window_seconds)::double precision
  );

  INSERT INTO public.request_throttle AS t (bucket, subject, window_start, hits)
  VALUES (p_bucket, left(p_subject, 120), v_window_start, 1)
  ON CONFLICT (bucket, subject, window_start)
  DO UPDATE SET hits = t.hits + 1
  RETURNING t.hits INTO v_hits;

  RETURN v_hits;
END;
$$;

-- Not callable from the outside: only the SECURITY DEFINER functions below use
-- it. Exposing it would let anyone burn another caller's quota or grow the table.
REVOKE ALL ON FUNCTION public.throttle_hit(TEXT, TEXT, INTEGER) FROM PUBLIC;

-- The caller's address, as far as PostgREST can tell. The first entry of
-- x-forwarded-for is the client; the rest are proxies. When no request context
-- exists (SQL Editor, cron), every caller shares the key 'unknown', which is
-- the safe direction: it can only undercount.
CREATE OR REPLACE FUNCTION public.request_client_key()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
DECLARE
  v_headers   JSON;
  v_forwarded TEXT;
BEGIN
  BEGIN
    v_headers := current_setting('request.headers', true)::json;
  EXCEPTION WHEN OTHERS THEN
    v_headers := NULL;
  END;

  IF v_headers IS NULL THEN
    RETURN 'unknown';
  END IF;

  v_forwarded := COALESCE(
    v_headers ->> 'x-forwarded-for',
    v_headers ->> 'x-real-ip',
    ''
  );
  v_forwarded := btrim(split_part(v_forwarded, ',', 1));

  IF v_forwarded = '' THEN
    RETURN 'unknown';
  END IF;

  RETURN left(v_forwarded, 64);
END;
$$;

REVOKE ALL ON FUNCTION public.request_client_key() FROM PUBLIC;

-- =============================================================================
-- B. THE VIEW COUNTER: ONE COUNT PER VISITOR PER WINDOW
-- =============================================================================
-- Same name, same argument, same BIGINT return, same grants. What changes is
-- that the UPDATE only runs when this caller has not already been counted for
-- this salon in the last 30 minutes, and when the salon has not already moved
-- 300 times in this hour.
--
-- The 300/hour ceiling is the guard against a script that forges
-- x-forwarded-for: rotating the header defeats the per-caller window, but it
-- cannot make one salon's counter move faster than 300 an hour. A small salon
-- sees nowhere near 300 page views an hour, and the client already sends one
-- call per browser session, so real traffic is one call per visitor.
CREATE OR REPLACE FUNCTION public.increment_salon_views(p_salon_id UUID)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_updated_views BIGINT;
  v_client        TEXT;
  v_salon_hits    INTEGER;
  v_client_hits   INTEGER;
BEGIN
  -- Same answer as before for an id that is not a salon (and for NULL): NULL,
  -- with nothing written.
  IF NOT EXISTS (SELECT 1 FROM salons WHERE id = p_salon_id) THEN
    RETURN NULL;
  END IF;

  v_client := public.request_client_key();

  -- 1. Ceiling first, so a forged-header loop cannot even grow the counter table.
  v_salon_hits := public.throttle_hit('salon_views_hour', p_salon_id::text, 3600);

  IF v_salon_hits = 1 THEN
    -- Housekeeping, once per salon per hour: the table only needs today's windows.
    DELETE FROM public.request_throttle WHERE window_start < now() - INTERVAL '1 day';
  END IF;

  IF v_salon_hits > 300 THEN
    SELECT total_views INTO v_updated_views FROM salons WHERE id = p_salon_id;
    RETURN v_updated_views;
  END IF;

  -- 2. One count per caller per 30 minutes: a reload is not a new visit.
  v_client_hits := public.throttle_hit(
    'salon_views_session',
    p_salon_id::text || '|' || v_client,
    1800
  );

  IF v_client_hits > 1 THEN
    SELECT total_views INTO v_updated_views FROM salons WHERE id = p_salon_id;
    RETURN v_updated_views;
  END IF;

  UPDATE salons
  SET total_views = total_views + 1,
      updated_at = now()
  WHERE id = p_salon_id
  RETURNING total_views INTO v_updated_views;

  RETURN v_updated_views;
END;
$$;

GRANT EXECUTE ON FUNCTION public.increment_salon_views(UUID) TO anon;
GRANT EXECUTE ON FUNCTION public.increment_salon_views(UUID) TO authenticated;

-- =============================================================================
-- C. THE LEGACY TWIN: increment_views() NOW GOES THROUGH THE SAME GUARD
-- =============================================================================
-- js/api.js falls back to this when it has no salon id. It used to bump the
-- default salon with no guard at all, which would have left the hole open.
-- Same signature, same BIGINT return, same grants; it just picks the salon and
-- hands over to increment_salon_views().
CREATE OR REPLACE FUNCTION public.increment_views()
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_salon_id UUID;
BEGIN
  SELECT id INTO v_salon_id
  FROM salons
  WHERE slug = 'main' OR id = '00000000-0000-0000-0000-000000000001'::uuid
  ORDER BY (slug = 'main') DESC
  LIMIT 1;

  IF v_salon_id IS NULL THEN
    RETURN NULL;
  END IF;

  RETURN public.increment_salon_views(v_salon_id);
END;
$$;

GRANT EXECUTE ON FUNCTION public.increment_views() TO anon;
GRANT EXECUTE ON FUNCTION public.increment_views() TO authenticated;

-- =============================================================================
-- D. ANONYMOUS BOOKING: A FAIR LIMIT PER CALLER
-- =============================================================================
-- validate_appointment_insert() is the BEFORE INSERT trigger on appointments
-- (supabase_schema.sql section 13). Steps 1-5 are unchanged; step 6 is new.
--
-- 6 bookings in 10 minutes and 20 in an hour, per caller address, for anonymous
-- callers only. A person books one, or three for the family. A script that
-- rotates phone numbers is the thing this stops, and it is the only thing it
-- stops: a signed-in owner keeps booking walk-ins and phone bookings with no
-- limit, and the limit never touches an appointment that already exists.
--
-- A rejected attempt is rolled back with its counters, so retries after a real
-- clash ("that slot was just taken") do not eat a customer's quota.
CREATE OR REPLACE FUNCTION public.validate_appointment_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_salon RECORD;
  v_sanitized_phone TEXT;
  v_active_count INT;
  v_client TEXT;
BEGIN
  -- 1. Ensure salon exists and check suspension & pause status
  SELECT is_suspended, is_paused, suspended_reason INTO v_salon
  FROM salons
  WHERE id = NEW.salon_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'الصالون المطلوب غير موجود' USING ERRCODE = 'P0001';
  END IF;

  IF v_salon.is_suspended THEN
    RAISE EXCEPTION 'هذا الصالون متوقف حالياً بقرار من إدارة المنصة ولا يقبل أي حجوزات جديدة' USING ERRCODE = 'P0001';
  END IF;

  IF v_salon.is_paused AND NEW.booking_type = 'online' THEN
    RAISE EXCEPTION 'عذراً، الصالون في استراحة مؤقتة حالياً ولا يستقبل حجوزات أونلاين' USING ERRCODE = 'P0001';
  END IF;

  -- 2. Validate barber belongs to this salon and is active
  IF NEW.barber_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM barbers
      WHERE id = NEW.barber_id AND salon_id = NEW.salon_id AND is_active = TRUE
    ) THEN
      RAISE EXCEPTION 'الحلاق المختار غير متاح أو لا يتبع هذا الصالون' USING ERRCODE = 'P0003';
    END IF;
  ELSE
    RAISE EXCEPTION 'يجب تحديد الحلاق لإتمام الحجز' USING ERRCODE = 'P0003';
  END IF;

  -- 3. Validate service belongs to this salon (or global template) and is active
  IF NOT EXISTS (
    SELECT 1 FROM services
    WHERE id = NEW.service_id AND (salon_id = NEW.salon_id OR salon_id IS NULL) AND is_active = TRUE
  ) THEN
    RAISE EXCEPTION 'الخدمة المطلوبة غير متاحة أو لا تتبع هذا الصالون' USING ERRCODE = 'P0004';
  END IF;

  -- 4. Check client phone against blacklist
  v_sanitized_phone := regexp_replace(regexp_replace(NEW.client_phone, '\s+', '', 'g'), '^(\+20|0020)', '0');

  IF EXISTS (
    SELECT 1 FROM blacklist
    WHERE salon_id = NEW.salon_id
      AND regexp_replace(regexp_replace(client_phone, '\s+', '', 'g'), '^(\+20|0020)', '0') = v_sanitized_phone
      AND is_blocked = TRUE
  ) THEN
    RAISE EXCEPTION 'هذا العميل مسجل في قائمة الحظر الخاصة بالصالون' USING ERRCODE = 'P0005';
  END IF;

  -- 5. Rate limit: Max 2 active appointments (pending / in_progress) per phone per day in this salon
  SELECT count(*) INTO v_active_count
  FROM appointments
  WHERE salon_id = NEW.salon_id
    AND appointment_date = NEW.appointment_date
    AND regexp_replace(regexp_replace(client_phone, '\s+', '', 'g'), '^(\+20|0020)', '0') = v_sanitized_phone
    AND status IN ('pending', 'in_progress');

  IF v_active_count >= 2 THEN
    RAISE EXCEPTION 'لا يمكن حجز أكثر من موعدين نشطين لنفس الرقم في نفس اليوم' USING ERRCODE = 'P0006';
  END IF;

  -- 6. Anonymous bookings are limited per caller address (REVIEW.md — B5).
  --    auth.uid() is NULL for the public page and set for a signed-in owner, so
  --    a walk-in or a phone booking taken at the desk is never limited.
  IF auth.uid() IS NULL AND NEW.booking_type = 'online' THEN
    v_client := public.request_client_key();

    IF public.throttle_hit('anon_booking_10m', v_client, 600) > 6 THEN
      RAISE EXCEPTION 'تم إرسال عدد كبير من الحجوزات من هذا الاتصال. يرجى المحاولة بعد بضع دقائق أو الاتصال بالصالون مباشرة.'
        USING ERRCODE = 'P0007';
    END IF;

    IF public.throttle_hit('anon_booking_1h', v_client, 3600) > 20 THEN
      RAISE EXCEPTION 'تم إرسال عدد كبير من الحجوزات من هذا الاتصال. يرجى المحاولة بعد قليل أو الاتصال بالصالون مباشرة.'
        USING ERRCODE = 'P0007';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_appointment_insert ON appointments;
CREATE TRIGGER trg_validate_appointment_insert
BEFORE INSERT ON appointments
FOR EACH ROW
EXECUTE FUNCTION public.validate_appointment_insert();

-- =============================================================================
-- VERIFICATION — paste one block at a time in the SQL Editor
-- =============================================================================
--
-- 0) The objects exist:
--      select proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--      where n.nspname = 'public'
--        and proname in ('throttle_hit','request_client_key','increment_salon_views',
--                        'increment_views','validate_appointment_insert')
--      order by 1;
--        -> 5 rows
--      select relrowsecurity from pg_class where oid = 'public.request_throttle'::regclass;
--        -> true
--      select count(*) from pg_policies
--      where schemaname = 'public' and tablename = 'request_throttle';
--        -> 0
--
-- 1) A reload no longer counts (the whole block runs and rolls back):
--      begin;
--      select public.increment_salon_views((select id from public.salons where slug = 'main'));
--        -> total_views + 1
--      select public.increment_salon_views((select id from public.salons where slug = 'main'));
--        -> the same number: this caller was already counted in this window
--      rollback;
--
-- 2) A genuine second visitor still counts (different address, rolls back):
--      begin;
--      set local request.headers = '{"x-forwarded-for":"203.0.113.7"}';
--      select public.increment_salon_views((select id from public.salons where slug = 'main'));
--        -> total_views + 1 again
--      rollback;
--
-- 3) A loop adds one count, not 305 (also rolls back):
--      begin;
--      set local request.headers = '{"x-forwarded-for":"203.0.113.9"}';
--      select public.increment_salon_views((select id from public.salons where slug = 'main'))
--      from generate_series(1, 305);
--        -> every row shows the same number: the loop moved the counter once
--      rollback;
--
--    The 300-per-hour ceiling on top of that is the backstop for a script that
--    forges a new x-forwarded-for on every request; it cannot be shown from the
--    editor (which sets one header per transaction), so it is pinned by the
--    static test in tests/unit/anon-rate-limit-sql.test.mjs instead.

-- 4) The booking limit, as an anonymous caller (7th insert is refused, then
--    everything is rolled back; nothing is kept):
--      begin;
--      set local request.headers = '{"x-forwarded-for":"203.0.113.11"}';
--      insert into public.appointments
--        (salon_id, barber_id, service_id, client_name, client_phone,
--         appointment_date, start_time, end_time, status, booking_type)
--      select s.id, b.id, sv.id, 'اختبار', '0100000000' || g,
--             current_date + 1,
--             (time '10:00' + (g || ' hours')::interval),
--             (time '10:30' + (g || ' hours')::interval),
--             'pending', 'online'
--      from generate_series(1, 7) g,
--           lateral (select id from public.salons where slug = 'main') s,
--           lateral (select id from public.barbers where salon_id = s.id and is_active limit 1) b,
--           lateral (select id from public.services where salon_id = s.id and is_active limit 1) sv;
--        -> ERROR: تم إرسال عدد كبير من الحجوزات من هذا الاتصال... (SQLSTATE P0007)
--           the 7th row trips the limit, so the whole statement rolls back
--      rollback;
--
-- 5) The limit does not touch the salon owner. Same block, signed in through
--    the dashboard instead of the SQL Editor: 7 walk-ins in a row still save.
--
-- 6) The one fact that only the live project can show: the caller address is
--    reaching Postgres. Open the site on two different connections (phone on
--    mobile data, laptop on wifi), then:
--      select bucket, subject, window_start from public.request_throttle
--      where bucket = 'salon_views_session' order by window_start desc limit 5;
--        -> two different subject values, one per connection
--        -> if every row says 'unknown', PostgREST is not passing the address
--           through and every visitor shares one window. Say so and I will
--           switch the key to another header; nothing else breaks either way.
--
-- 7) From a browser console on the live site (public anon key), this is what a
--    script gets:
--      for (let i = 0; i < 5; i++)
--        await supabase.rpc('increment_salon_views', { p_salon_id: '<SALON_UUID>' })
--          .then(r => console.log(r.data));
--        -> the first call is a count (or none, if this browser was already
--           counted), the rest repeat the same number
-- =============================================================================
