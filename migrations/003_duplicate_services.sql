-- =============================================================================
-- Maqass (مِقَصْ): 003_duplicate_services.sql
-- Merges duplicate services and stops the same service being saved twice
--
-- WHAT WAS WRONG
--   Nothing stopped the same service from being saved more than once on the
--   same salon, so the default catalogue could be inserted a second time. The
--   "main" salon (slug `main`) holds 8 rows where it has 5 services:
--       1987129f… / 27ee8718…   تحديد وتهذيب اللحية
--       91ee6e48… / fabfb168…   سشوار وتصفيف
--       feaf9ccc… / 8cece2a0…   باكيدج كامل (شعر + دقن + ماسك)
--   Each of those shows twice on the booking page and twice in the dashboard.
--
-- WHAT THIS FILE DOES
--   1. Repoints every appointment that references a duplicate onto the row that
--      is kept, so no booking loses its service.
--   2. Deletes the duplicate rows, and only those. A row that anything still
--      references is never deleted (appointments.service_id is ON DELETE
--      RESTRICT, and the delete is guarded by a NOT EXISTS on appointments).
--   3. Adds one unique index, so the same service name cannot be saved twice on
--      one salon again.
--
-- WHICH ROW IS KEPT
--   An active row if there is one, then the oldest (created_at, then id to break
--   ties), so the row clients have been booking against is the one that
--   survives and the salon never loses the only visible copy of a service.
--   Two rows count as the same service when they share a salon and their names
--   match after trimming spaces and ignoring case, so "قص شعر" and "قص شعر  "
--   are the same service.
--
-- HOW TO RUN IT
--   Supabase dashboard -> SQL Editor -> paste this whole file -> Run.
--   Safe to run more than once: a second run finds no duplicates, updates no
--   appointments, deletes nothing and creates nothing. The file is one
--   transaction, so if any statement fails the database is left as it was.
--
-- HOW TO VERIFY AFTER APPLYING
--   The verification queries are at the bottom of this file, as comments.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Repoint the appointments that point at a duplicate onto the kept row
-- -----------------------------------------------------------------------------
WITH ranked AS (
  SELECT
    s.id,
    first_value(s.id) OVER w AS keep_id,
    row_number()      OVER w AS place
  FROM services s
  WHERE s.salon_id IS NOT NULL
  WINDOW w AS (
    PARTITION BY s.salon_id, lower(btrim(s.name))
    ORDER BY s.is_active DESC, s.created_at, s.id
  )
)
UPDATE appointments a
   SET service_id = r.keep_id
  FROM ranked r
 WHERE a.service_id = r.id
   AND r.place > 1;

-- -----------------------------------------------------------------------------
-- 2. Delete the duplicates, but never one that a booking still references
-- -----------------------------------------------------------------------------
WITH ranked AS (
  SELECT
    s.id,
    row_number() OVER (
      PARTITION BY s.salon_id, lower(btrim(s.name))
      ORDER BY s.is_active DESC, s.created_at, s.id
    ) AS place
  FROM services s
  WHERE s.salon_id IS NOT NULL
)
DELETE FROM services s
 USING ranked r
 WHERE s.id = r.id
   AND r.place > 1
   AND NOT EXISTS (SELECT 1 FROM appointments a WHERE a.service_id = s.id);

-- -----------------------------------------------------------------------------
-- 3. Refuse the next duplicate: one service name per salon
-- -----------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS uq_services_salon_name
  ON services(salon_id, lower(btrim(name)))
  WHERE salon_id IS NOT NULL;

COMMIT;

-- =============================================================================
-- VERIFICATION: paste one block at a time in the SQL Editor
-- =============================================================================
--
-- 0) BEFORE this file, the duplicates are visible:
--      select salon_id, lower(btrim(name)) as service, count(*)
--      from public.services
--      where salon_id is not null
--      group by 1, 2 having count(*) > 1;
--        -> 3 rows for the `main` salon, each with count = 2
--      select count(*) from public.services;              -- 23
--      select count(*) from public.services
--        where salon_id = '00000000-0000-0000-0000-000000000001';  -- 8
--
-- 1) BEFORE this file, note which bookings point at a row that will be deleted:
--      with ranked as (
--        select s.id, row_number() over (
--                 partition by s.salon_id, lower(btrim(s.name))
--                 order by s.is_active desc, s.created_at, s.id) as place
--        from public.services s where s.salon_id is not null)
--      select a.id, a.appointment_date, a.service_id, r.place
--      from public.appointments a join ranked r on r.id = a.service_id
--      where r.place > 1;
--    After the file, run the same query: it must return 0 rows, because every
--    one of those bookings now points at the kept row.
--
-- 2) AFTER this file, no duplicates are left (must return 0 rows):
--      select salon_id, lower(btrim(name)) as service, count(*)
--      from public.services
--      where salon_id is not null
--      group by 1, 2 having count(*) > 1;
--
-- 3) AFTER this file, the row counts:
--      select count(*) from public.services;              -- 20  (was 23)
--      select count(*) from public.services
--        where salon_id = '00000000-0000-0000-0000-000000000001';  -- 5  (was 8)
--
-- 4) AFTER this file, no booking was lost (compare with the count you took
--    before running it; it must be identical):
--      select count(*) from public.appointments;
--
-- 5) AFTER this file, the guard is in place (must return 1 row, unique = true):
--      select indexname, indexdef from pg_indexes
--      where schemaname = 'public' and indexname = 'uq_services_salon_name';
--
-- 6) AFTER this file, the guard works. This must fail with
--    "duplicate key value violates unique constraint ... uq_services_salon_name":
--      insert into public.services (salon_id, name, price, duration_minutes)
--      select salon_id, name, price, duration_minutes from public.services
--      where salon_id = '00000000-0000-0000-0000-000000000001' limit 1;
--    and the same name on a different salon must still be accepted:
--      insert into public.services (salon_id, name, price, duration_minutes)
--      values ('<ANOTHER_SALON_UUID>', 'سشوار وتصفيف', 30, 15);
-- =============================================================================
