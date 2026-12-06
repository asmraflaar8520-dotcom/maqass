-- =============================================================================
-- Maqass (مِقَصْ) — 001_rpc_scope.sql
-- Closes the NULL salon_id hole in the two public RPCs (REVIEW.md — B2, S6)
--
-- WHAT WAS WRONG
--   Both functions filtered like this:
--       WHERE (p_salon_id IS NULL OR salon_id = p_salon_id)
--   so a caller that sent NULL (or sent nothing) got every salon's rows.
--   Both are granted to `anon`, and the anon key is public in js/config.js,
--   so anyone could read every salon's occupancy for a date, or ask whether a
--   phone number is blacklisted at any salon.
--
-- WHAT THIS FILE DOES
--   Recreates both functions with the same names, argument types, return types,
--   SECURITY DEFINER and grants. A NULL p_salon_id now raises SQLSTATE 22023
--   (invalid_parameter_value) instead of silently dropping the salon filter.
--   Nothing else changes: same columns, same status filter, same phone
--   normalisation, same return value for a normal call.
--
-- HOW TO RUN IT
--   Supabase dashboard -> SQL Editor -> paste this whole file -> Run.
--   Safe to run more than once: both statements are CREATE OR REPLACE and the
--   GRANTs are idempotent.
--
-- HOW TO VERIFY AFTER APPLYING
--   The verification queries are at the bottom of this file, as comments.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- B2 — get_booked_slots must not answer without a salon
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_booked_slots(p_salon_id UUID, p_date DATE)
RETURNS TABLE (start_time TIME, end_time TIME, barber_id UUID, status TEXT)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_salon_id IS NULL THEN
    RAISE EXCEPTION 'p_salon_id is required'
      USING ERRCODE = '22023',
            HINT = 'Pass the salon UUID. A NULL salon id used to return every salon''s bookings.';
  END IF;

  RETURN QUERY
    SELECT a.start_time, a.end_time, a.barber_id, a.status
    FROM appointments a
    WHERE a.salon_id = p_salon_id
      AND a.appointment_date = p_date
      AND a.status NOT IN ('cancelled', 'no_show');
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_booked_slots(UUID, DATE) TO anon, authenticated;

-- -----------------------------------------------------------------------------
-- S6 — is_client_blocked must not answer across salons
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_client_blocked(p_salon_id UUID, p_phone TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sanitized TEXT;
  v_blocked BOOLEAN := FALSE;
BEGIN
  IF p_salon_id IS NULL THEN
    RAISE EXCEPTION 'p_salon_id is required'
      USING ERRCODE = '22023',
            HINT = 'Pass the salon UUID. A NULL salon id used to check the blacklist of every salon.';
  END IF;

  v_sanitized := regexp_replace(regexp_replace(p_phone, '\s+', '', 'g'), '^(\+20|0020)', '0');

  SELECT b.is_blocked INTO v_blocked
  FROM blacklist b
  WHERE b.salon_id = p_salon_id
    AND regexp_replace(regexp_replace(b.client_phone, '\s+', '', 'g'), '^(\+20|0020)', '0') = v_sanitized
  LIMIT 1;

  RETURN COALESCE(v_blocked, FALSE);
END;
$$;

GRANT EXECUTE ON FUNCTION public.is_client_blocked(UUID, TEXT) TO anon, authenticated;

-- =============================================================================
-- VERIFICATION — paste one block at a time in the SQL Editor
-- =============================================================================
--
-- 0) BEFORE this file (on the old functions) these two leak:
--      select count(*) from public.get_booked_slots(null, current_date);
--        -> a count across every salon (not 0, unless no bookings today)
--      select public.is_client_blocked(null, '01012345678');
--        -> true if that phone is blocked at ANY salon
--
-- 1) AFTER this file, both must fail with SQLSTATE 22023:
--      select * from public.get_booked_slots(null, current_date);
--        -> ERROR: p_salon_id is required
--      select public.is_client_blocked(null, '01012345678');
--        -> ERROR: p_salon_id is required
--
-- 2) The normal path must still work (use a real salon id from
--    select id, slug, salon_name from public.salons;):
--      select count(*) from public.get_booked_slots('<SALON_UUID>'::uuid, current_date);
--      select public.is_client_blocked('<SALON_UUID>'::uuid, '01012345678');
--
-- 3) Scope check: with a real salon id, only that salon's rows come back.
--    This must return 0 rows:
--      select count(*) from public.get_booked_slots('<SALON_UUID>'::uuid, current_date) s
--      where not exists (
--        select 1 from public.appointments a
--        where a.salon_id = '<SALON_UUID>'::uuid
--          and a.appointment_date = current_date
--          and a.start_time = s.start_time
--          and a.barber_id is not distinct from s.barber_id
--      );
--
-- 4) Grants are unchanged (both must list anon and authenticated):
--      select p.proname, p.proacl
--      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--      where n.nspname = 'public'
--        and p.proname in ('get_booked_slots', 'is_client_blocked');
--
-- 5) From a browser console on the live site (uses the public anon key):
--      await supabase.rpc('get_booked_slots', { p_salon_id: null, p_date: '2026-12-07' })
--        -> { error: { code: '22023', message: 'p_salon_id is required' } }
-- =============================================================================
