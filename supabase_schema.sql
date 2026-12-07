-- =============================================================================
-- Maqass (مِقَصْ) — Multi-Salon & Multi-Barber SaaS Platform (Supabase Schema)
-- Production Hardened Edition: Strict RLS, Multi-Tenancy & Double-Booking by Barber
-- =============================================================================

-- Enable required extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "btree_gist";

-- =============================================================================
-- 1. SALONS TABLE (Multi-Tenant Salon Entities)
-- =============================================================================
CREATE TABLE IF NOT EXISTS salons (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id      UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  slug          TEXT UNIQUE NOT NULL,
  salon_name    TEXT NOT NULL DEFAULT 'صالون الحلاقة',
  phone         TEXT NOT NULL DEFAULT '01000000000',
  working_hours JSONB NOT NULL DEFAULT '{
    "0": { "day_ar": "الأحد",     "open": "11:00", "close": "23:00", "is_off": false },
    "1": { "day_ar": "الإثنين",   "open": "11:00", "close": "23:00", "is_off": false },
    "2": { "day_ar": "الثلاثاء",  "open": "11:00", "close": "23:00", "is_off": false },
    "3": { "day_ar": "الأربعاء",  "open": "11:00", "close": "23:00", "is_off": false },
    "4": { "day_ar": "الخميس",   "open": "11:00", "close": "23:59", "is_off": false },
    "5": { "day_ar": "الجمعة",    "open": "13:30", "close": "23:59", "is_off": false },
    "6": { "day_ar": "السبت",    "open": "11:00", "close": "23:00", "is_off": false }
  }'::jsonb,
  is_paused        BOOLEAN NOT NULL DEFAULT FALSE,
  is_suspended     BOOLEAN NOT NULL DEFAULT FALSE,
  suspended_reason TEXT DEFAULT NULL,
  total_views      BIGINT NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_salons_owner ON salons(owner_id);
CREATE INDEX IF NOT EXISTS idx_salons_slug ON salons(slug);

-- =============================================================================
-- 2. BARBERS TABLE (Staff / Chairs per Salon)
-- =============================================================================
CREATE TABLE IF NOT EXISTS barbers (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  salon_id    UUID NOT NULL REFERENCES salons(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  is_active   BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_barbers_salon ON barbers(salon_id, is_active);

-- =============================================================================
-- 3. SERVICES (Catalog with duration and pricing per salon)
-- =============================================================================
CREATE TABLE IF NOT EXISTS services (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  salon_id         UUID REFERENCES salons(id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  price            NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
  duration_minutes INTEGER NOT NULL DEFAULT 30 CHECK (duration_minutes > 0),
  is_active        BOOLEAN NOT NULL DEFAULT TRUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Backward compatibility: Ensure column salon_id exists if services table was created previously
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns 
    WHERE table_name = 'services' AND column_name = 'salon_id'
  ) THEN
    ALTER TABLE services ADD COLUMN salon_id UUID REFERENCES salons(id) ON DELETE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_services_salon ON services(salon_id, is_active);

-- One row per service name per salon: the same service cannot be saved twice.
-- Names are compared after trimming spaces and ignoring case, so "قص شعر" and
-- "قص شعر  " are the same service. NULL salon_id rows are the legacy global
-- templates and are left unconstrained. On an existing database that already
-- holds duplicates, run migrations/003_duplicate_services.sql first: it merges
-- them and then creates this same index.
CREATE UNIQUE INDEX IF NOT EXISTS uq_services_salon_name
  ON services(salon_id, lower(btrim(name)))
  WHERE salon_id IS NOT NULL;

-- =============================================================================
-- 4. APPOINTMENTS (Schedule, Queue & Walk-ins)
-- =============================================================================
CREATE TABLE IF NOT EXISTS appointments (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  salon_id         UUID REFERENCES salons(id) ON DELETE CASCADE,
  barber_id        UUID REFERENCES barbers(id) ON DELETE SET NULL,
  service_id       UUID NOT NULL REFERENCES services(id) ON DELETE RESTRICT,
  client_name      TEXT NOT NULL,
  client_phone     TEXT NOT NULL,
  appointment_date DATE NOT NULL,
  start_time       TIME NOT NULL,
  end_time         TIME NOT NULL,
  status           TEXT NOT NULL DEFAULT 'pending' 
                   CHECK (status IN ('pending', 'in_progress', 'completed', 'no_show', 'cancelled')),
  booking_type     TEXT NOT NULL DEFAULT 'online' 
                   CHECK (booking_type IN ('online', 'walk_in')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT chk_appointment_time_order CHECK (end_time > start_time)
);

-- Backward compatibility: Ensure columns exist if table was already created
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns 
    WHERE table_name = 'appointments' AND column_name = 'salon_id'
  ) THEN
    ALTER TABLE appointments ADD COLUMN salon_id UUID REFERENCES salons(id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns 
    WHERE table_name = 'appointments' AND column_name = 'barber_id'
  ) THEN
    ALTER TABLE appointments ADD COLUMN barber_id UUID REFERENCES barbers(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_appointments_salon_date_status 
  ON appointments(salon_id, appointment_date, status);

CREATE INDEX IF NOT EXISTS idx_appointments_barber_date 
  ON appointments(barber_id, appointment_date, start_time);

CREATE INDEX IF NOT EXISTS idx_appointments_client_phone 
  ON appointments(client_phone);

-- =============================================================================
-- 5. DOUBLE-BOOKING PREVENTION BY BARBER CHAIR (GiST Exclusion Constraint)
-- Two clients CAN book the same time slot IF they are on different barber chairs!
-- A single barber chair CANNOT have overlapping active appointments.
-- =============================================================================
ALTER TABLE appointments
  DROP CONSTRAINT IF EXISTS no_double_booking;

ALTER TABLE appointments
  ADD CONSTRAINT no_double_booking
  EXCLUDE USING gist (
    barber_id WITH =,
    appointment_date WITH =,
    tsrange(
      ('2000-01-01'::date + start_time)::timestamp,
      ('2000-01-01'::date + end_time)::timestamp,
      '[)'
    ) WITH &&
  )
  WHERE (status NOT IN ('cancelled', 'no_show') AND barber_id IS NOT NULL);

-- =============================================================================
-- 6. BLACKLIST (Clients flagged per salon)
-- =============================================================================
CREATE TABLE IF NOT EXISTS blacklist (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  salon_id      UUID REFERENCES salons(id) ON DELETE CASCADE,
  client_phone  TEXT NOT NULL,
  no_show_count INTEGER NOT NULL DEFAULT 1 CHECK (no_show_count >= 0),
  is_blocked    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns 
    WHERE table_name = 'blacklist' AND column_name = 'salon_id'
  ) THEN
    ALTER TABLE blacklist ADD COLUMN salon_id UUID REFERENCES salons(id) ON DELETE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_blacklist_salon_phone ON blacklist(salon_id, client_phone);

-- =============================================================================
-- 7. DEFAULT SALON SEED FOR SMOOTH BACKWARD COMPATIBILITY
-- Ensures existing installations continue operating without interruption
-- =============================================================================
INSERT INTO salons (id, slug, salon_name, phone, is_paused, total_views)
VALUES (
  '00000000-0000-0000-0000-000000000001'::uuid, 
  'main', 
  'مِقَصْ للحلاقة الرجالية', 
  '01012345678', 
  FALSE, 
  0
)
ON CONFLICT (slug) DO NOTHING;

INSERT INTO barbers (id, salon_id, name, is_active)
VALUES (
  '00000000-0000-0000-0000-000000000002'::uuid,
  '00000000-0000-0000-0000-000000000001'::uuid,
  'الأسطى الرئيسي',
  TRUE
)
ON CONFLICT (id) DO NOTHING;

-- Drop legacy date check trigger before updating legacy records to prevent failure on past appointments
DROP TRIGGER IF EXISTS trg_check_appointment_date ON appointments;

-- Populate salon_id and barber_id on legacy orphan records
UPDATE services SET salon_id = '00000000-0000-0000-0000-000000000001'::uuid WHERE salon_id IS NULL;
UPDATE appointments SET salon_id = '00000000-0000-0000-0000-000000000001'::uuid WHERE salon_id IS NULL;
-- Resolve legacy overlapping orphan appointments before assigning them to the primary chair
UPDATE appointments a
SET status = 'cancelled'
WHERE a.barber_id IS NULL
  AND a.status NOT IN ('cancelled', 'no_show')
  AND EXISTS (
    SELECT 1 FROM appointments b
    WHERE b.id <> a.id
      AND b.appointment_date = a.appointment_date
      AND b.status NOT IN ('cancelled', 'no_show')
      AND (
        b.barber_id = '00000000-0000-0000-0000-000000000002'::uuid
        OR (b.barber_id IS NULL AND (b.created_at, b.id) < (a.created_at, a.id))
      )
      AND a.start_time < b.end_time
      AND a.end_time > b.start_time
  );

UPDATE appointments SET barber_id = '00000000-0000-0000-0000-000000000002'::uuid WHERE barber_id IS NULL;
UPDATE blacklist SET salon_id = '00000000-0000-0000-0000-000000000001'::uuid WHERE salon_id IS NULL;

-- Default sample services if table is empty
INSERT INTO services (salon_id, name, price, duration_minutes, is_active)
SELECT 
  '00000000-0000-0000-0000-000000000001'::uuid,
  s.name, s.price, s.duration_minutes, TRUE
FROM (VALUES 
  ('قص شعر كلاسيكي / مودرن', 70.00, 30),
  ('تحديد وتهذيب اللحية', 40.00, 20),
  ('سشوار وتصفيف', 30.00, 15),
  ('ماسك وصنفرة بشرة بالبخار', 60.00, 25),
  ('باكيدج كامل (شعر + دقن + ماسك)', 150.00, 60)
) AS s(name, price, duration_minutes)
WHERE NOT EXISTS (SELECT 1 FROM services WHERE salon_id = '00000000-0000-0000-0000-000000000001'::uuid);

-- =============================================================================
-- 8. ROW LEVEL SECURITY (RLS) POLICIES — MULTI-TENANT ISOLATION
-- =============================================================================
ALTER TABLE salons       ENABLE ROW LEVEL SECURITY;
ALTER TABLE barbers      ENABLE ROW LEVEL SECURITY;
ALTER TABLE services     ENABLE ROW LEVEL SECURITY;
ALTER TABLE appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE blacklist    ENABLE ROW LEVEL SECURITY;

-- ---- SALONS POLICIES ----
DROP POLICY IF EXISTS "Public can view salons" ON salons;
CREATE POLICY "Public can view salons" 
  ON salons FOR SELECT 
  USING (TRUE);

DROP POLICY IF EXISTS "Authenticated can create salon" ON salons;
CREATE POLICY "Authenticated can create salon" 
  ON salons FOR INSERT 
  TO authenticated 
  WITH CHECK (owner_id = auth.uid());

DROP POLICY IF EXISTS "Owner can manage own salon" ON salons;
CREATE POLICY "Owner can manage own salon" 
  ON salons FOR ALL 
  TO authenticated 
  USING (owner_id = auth.uid()) 
  WITH CHECK (owner_id = auth.uid());

-- ---- BARBERS POLICIES ----
DROP POLICY IF EXISTS "Public can view active barbers" ON barbers;
CREATE POLICY "Public can view active barbers" 
  ON barbers FOR SELECT 
  USING (is_active = TRUE OR auth.role() = 'authenticated');

DROP POLICY IF EXISTS "Owner can manage barbers" ON barbers;
CREATE POLICY "Owner can manage barbers" 
  ON barbers FOR ALL 
  TO authenticated 
  USING (
    salon_id IN (SELECT id FROM salons WHERE owner_id = auth.uid())
  ) 
  WITH CHECK (
    salon_id IN (SELECT id FROM salons WHERE owner_id = auth.uid())
  );

-- ---- SERVICES POLICIES ----
DROP POLICY IF EXISTS "Public can view active services" ON services;
CREATE POLICY "Public can view active services" 
  ON services FOR SELECT 
  USING (is_active = TRUE OR auth.role() = 'authenticated');

DROP POLICY IF EXISTS "Owner can manage services" ON services;
CREATE POLICY "Owner can manage services" 
  ON services FOR ALL 
  TO authenticated 
  USING (
    salon_id IN (SELECT id FROM salons WHERE owner_id = auth.uid())
  ) 
  WITH CHECK (
    salon_id IN (SELECT id FROM salons WHERE owner_id = auth.uid())
  );

-- ---- APPOINTMENTS POLICIES (Privacy Hardened — Zero PII Leakage) ----
DROP POLICY IF EXISTS "Public can view appointments for slot calculation" ON appointments;
DROP POLICY IF EXISTS "Owner can view appointments" ON appointments;

-- Only authenticated salon owners can view their own salon's appointments with client details
CREATE POLICY "Owner can view appointments" 
  ON appointments FOR SELECT 
  TO authenticated 
  USING (
    salon_id IN (SELECT id FROM salons WHERE owner_id = auth.uid())
  );

DROP POLICY IF EXISTS "Public can book pending appointments" ON appointments;
DROP POLICY IF EXISTS "Anon can book pending online appointments" ON appointments;
CREATE POLICY "Anon can book pending online appointments" 
  ON appointments FOR INSERT 
  TO anon, authenticated
  WITH CHECK (
    status = 'pending' AND 
    booking_type = 'online' AND 
    salon_id IS NOT NULL AND 
    barber_id IS NOT NULL
  );

DROP POLICY IF EXISTS "Owner can insert own appointments" ON appointments;
CREATE POLICY "Owner can insert own appointments" 
  ON appointments FOR INSERT 
  TO authenticated 
  WITH CHECK (
    status IN ('pending', 'in_progress') AND 
    booking_type IN ('online', 'walk_in') AND 
    barber_id IS NOT NULL AND 
    salon_id IN (SELECT id FROM salons WHERE owner_id = auth.uid())
  );

DROP POLICY IF EXISTS "Owner can update appointments" ON appointments;
CREATE POLICY "Owner can update appointments" 
  ON appointments FOR UPDATE 
  TO authenticated 
  USING (
    salon_id IN (SELECT id FROM salons WHERE owner_id = auth.uid())
  ) 
  WITH CHECK (
    salon_id IN (SELECT id FROM salons WHERE owner_id = auth.uid())
  );

DROP POLICY IF EXISTS "Owner can delete appointments" ON appointments;
CREATE POLICY "Owner can delete appointments" 
  ON appointments FOR DELETE 
  TO authenticated 
  USING (
    salon_id IN (SELECT id FROM salons WHERE owner_id = auth.uid())
  );

-- Secure privacy-preserving RPC: Public can calculate occupied slots WITHOUT ever reading client names or phones
-- A NULL salon id raises instead of returning every salon's rows (REVIEW.md — B2).
-- migrations/001_rpc_scope.sql applies the same change to an existing project.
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

-- ---- BLACKLIST POLICIES (Privacy & Multi-Tenant Hardened) ----
DROP POLICY IF EXISTS "Public can check blacklist status" ON blacklist;
DROP POLICY IF EXISTS "Owner can view blacklist" ON blacklist;

CREATE POLICY "Owner can view blacklist" 
  ON blacklist FOR SELECT 
  TO authenticated 
  USING (
    salon_id IN (SELECT id FROM salons WHERE owner_id = auth.uid())
  );

DROP POLICY IF EXISTS "Owner can manage blacklist" ON blacklist;
CREATE POLICY "Owner can manage blacklist" 
  ON blacklist FOR ALL 
  TO authenticated 
  USING (
    salon_id IN (SELECT id FROM salons WHERE owner_id = auth.uid())
  ) 
  WITH CHECK (
    salon_id IN (SELECT id FROM salons WHERE owner_id = auth.uid())
  );

-- Enforce unique phone per salon
CREATE UNIQUE INDEX IF NOT EXISTS idx_blacklist_unique_salon_phone ON blacklist(salon_id, client_phone);

-- Secure verification RPC: Check if client is blocked WITHOUT exposing the full blacklist table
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
  -- A NULL salon id raises instead of checking every salon's blacklist (REVIEW.md — S6).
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
-- 9. ATOMIC RPC FUNCTIONS: increment_salon_views
--    Throttled: one count per caller per 30 minutes, and at most 300 counts per
--    salon per hour, so the anon key cannot inflate a counter (live sweep —
--    inflatable view counter). The guard lives in section 14.
-- =============================================================================
CREATE OR REPLACE FUNCTION increment_salon_views(p_salon_id UUID)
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

GRANT EXECUTE ON FUNCTION increment_salon_views(UUID) TO anon;
GRANT EXECUTE ON FUNCTION increment_salon_views(UUID) TO authenticated;

-- Maintain legacy increment_views() for backward compatibility.
-- js/api.js falls back to it when it has no salon id, so it must not be a way
-- around the guard: it picks the salon and hands over to increment_salon_views().
CREATE OR REPLACE FUNCTION increment_views()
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

GRANT EXECUTE ON FUNCTION increment_views() TO anon;
GRANT EXECUTE ON FUNCTION increment_views() TO authenticated;

-- =============================================================================
-- 10. AUTO-CONFIRM USERS TRIGGER (Zero Email Friction for Barbers)
-- Automatically activates any newly registered salon user immediately so they
-- can log in without waiting for or clicking email confirmation links.
-- =============================================================================
CREATE OR REPLACE FUNCTION public.auto_confirm_new_user()
RETURNS TRIGGER 
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
BEGIN
  NEW.email_confirmed_at = COALESCE(NEW.email_confirmed_at, now());
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created_auto_confirm ON auth.users;
CREATE TRIGGER on_auth_user_created_auto_confirm
  BEFORE INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.auto_confirm_new_user();

-- Auto-confirm any existing unconfirmed users
UPDATE auth.users 
SET email_confirmed_at = now() 
WHERE email_confirmed_at IS NULL;

-- =============================================================================
-- 11. SECURITY HARDENING: REMOVE INSECURE RPC & ADD DEFENSE TRIGGERS
-- =============================================================================
-- Drops legacy insecure function to completely eliminate account takeover vulnerability
DROP FUNCTION IF EXISTS public.secure_barber_auth(TEXT, TEXT);

-- 11.1 PREVENT SUSPENSION TAMPERING BY SALON OWNERS (Vulnerability 1.5)
CREATE OR REPLACE FUNCTION public.check_salon_suspension_tamper()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF (OLD.is_suspended IS DISTINCT FROM NEW.is_suspended) OR 
     (OLD.suspended_reason IS DISTINCT FROM NEW.suspended_reason) THEN
    -- If request originates from authenticated client that is NOT verified platform admin
    IF (auth.role() = 'authenticated' OR current_setting('request.jwt.claim.role', true) = 'authenticated') AND 
       NOT EXISTS (SELECT 1 FROM platform_admins WHERE email = current_setting('request.jwt.claim.email', true)) THEN
      RAISE EXCEPTION 'غير مصرح بتعديل حالة قفل الصالون إلا من خلال مالك المنصة الرئيسي' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_suspension_tamper ON salons;
CREATE TRIGGER trg_prevent_suspension_tamper
BEFORE UPDATE ON salons
FOR EACH ROW
EXECUTE FUNCTION public.check_salon_suspension_tamper();

-- 11.2 PREVENT PAST BOOKINGS (Smell 3.3)
CREATE OR REPLACE FUNCTION public.check_appointment_date_valid()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today_cairo DATE := (now() AT TIME ZONE 'Africa/Cairo')::date;
BEGIN
  IF (TG_OP = 'INSERT') OR (TG_OP = 'UPDATE' AND OLD.appointment_date IS DISTINCT FROM NEW.appointment_date) THEN
    IF NEW.appointment_date < v_today_cairo THEN
      RAISE EXCEPTION 'لا يمكن حجز موعد في تاريخ ماضٍ' USING ERRCODE = 'P0002';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_check_appointment_date ON appointments;
CREATE TRIGGER trg_check_appointment_date
BEFORE INSERT OR UPDATE ON appointments
FOR EACH ROW
EXECUTE FUNCTION public.check_appointment_date_valid();

-- 11.3 REMOVE AUTO-PROVISION PRIMARY BARBER (Prevent duplicate barber generation on salon signup)
DROP TRIGGER IF EXISTS trg_auto_provision_primary_barber ON salons;
DROP FUNCTION IF EXISTS public.auto_provision_primary_barber();

-- 11.4 REMOVE DIRECT PASSWORD RESET (Security hardening)
DROP FUNCTION IF EXISTS public.reset_salon_password_direct(TEXT, TEXT, TEXT);

-- =============================================================================
-- 12. SUPER ADMIN OWNER OVERVIEW & CONTROL (Lock & Oversee Salons)
-- =============================================================================
ALTER TABLE salons ADD COLUMN IF NOT EXISTS is_suspended BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE salons ADD COLUMN IF NOT EXISTS suspended_reason TEXT DEFAULT NULL;

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Dedicated table for verified platform administrators
CREATE TABLE IF NOT EXISTS platform_admins (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'super_admin',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Ensure table is independent and has password_hash and default UUID id
ALTER TABLE platform_admins DROP CONSTRAINT IF EXISTS platform_admins_id_fkey;
ALTER TABLE platform_admins ALTER COLUMN id SET DEFAULT gen_random_uuid();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns 
    WHERE table_name = 'platform_admins' AND column_name = 'password_hash'
  ) THEN
    ALTER TABLE platform_admins ADD COLUMN password_hash TEXT;
  END IF;
END $$;

-- Strict RLS: block direct client reads to protect password hashes
ALTER TABLE platform_admins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON platform_admins FROM anon, authenticated;

-- Dedicated table for active super admin sessions
CREATE TABLE IF NOT EXISTS admin_sessions (
  token      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id   UUID NOT NULL REFERENCES platform_admins(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '24 hours'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_token_expires ON admin_sessions(token, expires_at);

ALTER TABLE admin_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON admin_sessions FROM anon, authenticated;

-- Session verification helper RPC
CREATE OR REPLACE FUNCTION public.verify_admin_session(p_token UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_token IS NULL THEN
    RETURN FALSE;
  END IF;

  RETURN EXISTS (
    SELECT 1 FROM admin_sessions
    WHERE token = p_token
      AND expires_at > now()
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.verify_admin_session(UUID) TO anon, authenticated;

-- Super Admin Login RPC (Returns 24h session token)
-- S2 (REVIEW.md): one generic answer whether the email is unknown or the password is
-- wrong, plus a 15-minute lock after repeated failures. S1: a NULL password_hash
-- is a failure, not a session. Same table and same function
-- body as migrations/002_admin_login_throttle.sql, so a fresh project and an existing
-- one end up identical.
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

-- Super Admin Logout RPC
CREATE OR REPLACE FUNCTION public.super_admin_logout(p_token UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  DELETE FROM admin_sessions WHERE token = p_token;
  RETURN jsonb_build_object('success', true);
END;
$$;

GRANT EXECUTE ON FUNCTION public.super_admin_logout(UUID) TO anon, authenticated;

-- Overview function: accessible ONLY with a valid admin token
CREATE OR REPLACE FUNCTION public.super_admin_get_overview(p_token UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_salons JSONB;
  v_total_salons INT;
  v_active_salons INT;
  v_suspended_salons INT;
  v_total_barbers INT;
  v_total_appointments INT;
  v_today_appointments INT;
BEGIN
  IF NOT verify_admin_session(p_token) THEN
    RAISE EXCEPTION 'Unauthorized: Invalid or expired admin session' USING ERRCODE = '42501';
  END IF;

  SELECT count(*) INTO v_total_salons FROM salons;
  SELECT count(*) INTO v_active_salons FROM salons WHERE is_suspended = FALSE;
  SELECT count(*) INTO v_suspended_salons FROM salons WHERE is_suspended = TRUE;
  SELECT count(*) INTO v_total_barbers FROM barbers WHERE is_active = TRUE;
  SELECT count(*) INTO v_total_appointments FROM appointments;
  SELECT count(*) INTO v_today_appointments FROM appointments WHERE appointment_date = CURRENT_DATE;

  SELECT jsonb_agg(
    jsonb_build_object(
      'id', s.id,
      'salon_name', s.salon_name,
      'slug', s.slug,
      'phone', s.phone,
      'is_suspended', COALESCE(s.is_suspended, FALSE),
      'suspended_reason', s.suspended_reason,
      'is_paused', s.is_paused,
      'total_views', s.total_views,
      'created_at', s.created_at,
      'owner_email', u.email,
      'barbers_count', (SELECT count(*) FROM barbers b WHERE b.salon_id = s.id AND b.is_active = TRUE),
      'barber_names', (SELECT string_agg(b.name, '، ') FROM barbers b WHERE b.salon_id = s.id AND b.is_active = TRUE),
      'appointments_count', (SELECT count(*) FROM appointments a WHERE a.salon_id = s.id)
    ) ORDER BY s.created_at DESC
  ) INTO v_salons
  FROM salons s
  LEFT JOIN auth.users u ON u.id = s.owner_id;

  RETURN jsonb_build_object(
    'success', true,
    'metrics', jsonb_build_object(
      'total_salons', v_total_salons,
      'active_salons', v_active_salons,
      'suspended_salons', v_suspended_salons,
      'total_barbers', v_total_barbers,
      'total_appointments', v_total_appointments,
      'today_appointments', v_today_appointments
    ),
    'salons', COALESCE(v_salons, '[]'::jsonb)
  );
END;
$$;

-- Toggle lock function: accessible ONLY with a valid admin token
CREATE OR REPLACE FUNCTION public.super_admin_toggle_salon(
  p_token UUID,
  p_salon_id UUID,
  p_suspend BOOLEAN,
  p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
BEGIN
  IF NOT verify_admin_session(p_token) THEN
    RAISE EXCEPTION 'Unauthorized: Invalid or expired admin session' USING ERRCODE = '42501';
  END IF;

  UPDATE salons
  SET is_suspended = p_suspend,
      suspended_reason = CASE WHEN p_suspend THEN p_reason ELSE NULL END,
      updated_at = now()
  WHERE id = p_salon_id;

  RETURN jsonb_build_object('success', true, 'salon_id', p_salon_id, 'is_suspended', p_suspend);
END;
$$;

-- Get salon appointments for super admin: accessible ONLY with a valid admin token
CREATE OR REPLACE FUNCTION public.super_admin_get_salon_appointments(p_token UUID, p_salon_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_appointments JSONB;
BEGIN
  IF NOT verify_admin_session(p_token) THEN
    RAISE EXCEPTION 'Unauthorized: Invalid or expired admin session' USING ERRCODE = '42501';
  END IF;

  SELECT jsonb_agg(
    jsonb_build_object(
      'id', a.id,
      'salon_id', a.salon_id,
      'barber_id', a.barber_id,
      'service_id', a.service_id,
      'client_name', a.client_name,
      'client_phone', a.client_phone,
      'appointment_date', a.appointment_date,
      'start_time', a.start_time,
      'end_time', a.end_time,
      'status', a.status,
      'booking_type', a.booking_type,
      'created_at', a.created_at,
      'services', jsonb_build_object(
        'name', s.name,
        'price', s.price,
        'duration_minutes', s.duration_minutes
      ),
      'barbers', jsonb_build_object(
        'name', COALESCE(b.name, 'غير محدد')
      )
    ) ORDER BY a.appointment_date DESC, a.start_time DESC
  ) INTO v_appointments
  FROM (
    SELECT * FROM appointments
    WHERE salon_id = p_salon_id
    ORDER BY appointment_date DESC, start_time DESC
    LIMIT 100
  ) a
  LEFT JOIN services s ON s.id = a.service_id
  LEFT JOIN barbers b ON b.id = a.barber_id;

  RETURN jsonb_build_object(
    'success', true,
    'appointments', COALESCE(v_appointments, '[]'::jsonb)
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.super_admin_get_overview(UUID) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.super_admin_toggle_salon(UUID, UUID, BOOLEAN, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.super_admin_get_salon_appointments(UUID, UUID) TO anon, authenticated;

-- =============================================================================
-- 13. COMPREHENSIVE APPOINTMENT VALIDATION TRIGGER
-- Guards against suspended/paused salons, cross-salon tampering, blacklists & abuse
-- =============================================================================
DROP TRIGGER IF EXISTS trg_check_salon_suspended ON appointments;
DROP FUNCTION IF EXISTS public.check_salon_not_suspended();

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
-- 14. ANONYMOUS RATE LIMITS (live sweep — inflatable view counter; REVIEW.md — B5)
-- migrations/004_anon_rate_limits.sql applies the same changes to an existing
-- project. This section is what a fresh project is built from.
-- =============================================================================
-- One small counter table and one atomic helper, shared by the view counter
-- (section 9) and the anonymous booking guard (section 13).
CREATE TABLE IF NOT EXISTS public.request_throttle (
  bucket       TEXT        NOT NULL,
  subject      TEXT        NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  hits         INTEGER     NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, subject, window_start)
);

COMMENT ON TABLE public.request_throttle IS
  'Fixed-window counters for the anonymous guards. Read and written only by SECURITY DEFINER functions: RLS is on with no policies, and anon/authenticated have no grants.';

ALTER TABLE public.request_throttle ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.request_throttle FROM anon, authenticated;

CREATE INDEX IF NOT EXISTS idx_request_throttle_window
  ON public.request_throttle(window_start);

-- Counts one hit and returns the running total for this window. The
-- INSERT ... ON CONFLICT DO UPDATE is one atomic statement, so two requests
-- arriving together cannot both read "1" and both write "2".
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

-- Only the SECURITY DEFINER functions above use these two; exposing them would
-- let anyone burn another caller's quota or grow the table.
REVOKE ALL ON FUNCTION public.throttle_hit(TEXT, TEXT, INTEGER) FROM PUBLIC;

-- The caller's address, as far as PostgREST can tell: the first entry of
-- x-forwarded-for. With no request context (SQL Editor, cron) every caller
-- shares the key 'unknown', which can only undercount.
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
