// =============================================================================
// api.js — characterization safety net (docs/CHANGE_PLAN.md — PR1)
//
// These tests do not decide what api.js *should* do. They pin what it does
// today, including the behaviour REVIEW.md calls a bug, so that the fix PRs
// that follow (PR2 onwards) can show a real before/after diff instead of a
// claim. Anything that pins a known defect is marked "DOCUMENTS" with the
// review id, and the test must be updated by the PR that fixes it.
//
// No network, no live Supabase project, no new dependencies: node:test only.
// =============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

import { installBrowserGlobals, resetBrowserGlobals } from '../helpers/browser-globals.mjs';
import { createFakeDb } from '../helpers/fake-db.mjs';

// config.js reads localStorage/window at load time, and imports the SDK from a
// CDN URL. Install the globals, then redirect that import to a local stub.
installBrowserGlobals();
register('../helpers/cdn-loader.mjs', import.meta.url);

const api = await import('../../js/api.js');
const { setDbForTests } = await import('../../js/db.js');
const { getEgyptLocalDate, getEgyptLocalTimeMinutes, minutesToTime } = await import('../../js/utils.js');

/** Installs a fresh fake client and returns it for assertions. */
function useDb(script = {}) {
  const db = createFakeDb(script);
  setDbForTests(db);
  return db;
}

const BOOKING = {
  salon_id: 'salon-1',
  barber_id: 'barber-1',
  service_id: 'srv-1',
  client_name: '  أشرف  ',
  client_phone: '0020 101 234 5678',
  appointment_date: '2026-12-07',
  start_time: '12:30',
  end_time: '13:00',
  service_name: 'قص شعر',
  duration_minutes: 30,
  price: 70
};

// -----------------------------------------------------------------------------
// 1. Error translation (pure, no client)
// -----------------------------------------------------------------------------

test('1. translateDatabaseError turns database codes into Arabic messages', () => {
  const cases = [
    [{ code: '23P01', message: 'conflicting key value violates exclusion constraint' }, /تم حجزه للتو/],
    [{ code: '23514', message: 'new row violates check constraint' }, /تاريخ ماضٍ/],
    [{ code: '42501', message: 'new row violates row-level security policy' }, /ليس لديك الصلاحية/],
    [{ code: '23505', message: 'duplicate key value violates unique constraint' }, /قائمة الحظر/],
    [{ code: '23503', message: 'insert or update violates foreign key constraint' }, /البيانات المرتبطة غير متوفرة/],
    [{ message: 'TypeError: Failed to fetch' }, /تعذر الاتصال بالخادم/],
    [{ message: 'relation "appointments" does not exist' }, /حدث خطأ أثناء معالجة الطلب/],
    [null, /حدث خطأ غير متوقع/]
  ];

  for (const [input, expected] of cases) {
    assert.match(api.translateDatabaseError(input), expected, JSON.stringify(input));
  }
});

test('2. translateDatabaseError keeps clean Arabic and never leaks database jargon', () => {
  const clean = 'الخدمة غير متاحة حالياً، برجاء المحاولة لاحقاً';
  assert.equal(api.translateDatabaseError({ message: clean }), clean);

  // Arabic text that still contains database jargon falls back to the generic
  // message rather than reaching the client.
  const jargon = 'عمود column غير موجود';
  assert.equal(
    api.translateDatabaseError({ message: jargon }),
    'حدث خطأ أثناء معالجة الطلب، يرجى المحاولة مرة أخرى لاحقاً.'
  );
});

// -----------------------------------------------------------------------------
// 3-4. getSalonSettings (the entry point of every client page)
// -----------------------------------------------------------------------------

test('3. getSalonSettings: no identifier means no query, and slug vs UUID pick the right column', async () => {
  let db = useDb();
  assert.equal(await api.getSalonSettings(), null);
  assert.equal(db.calls.length, 0, 'no identifier must not hit the database');

  db = useDb({ 'salons:select': { data: { id: 'salon-1', slug: 'maqass' } } });
  assert.deepEqual(await api.getSalonSettings('  maqass  '), { id: 'salon-1', slug: 'maqass' });
  assert.equal(db.calls.length, 1);
  assert.equal(db.calls[0].table, 'salons');
  assert.equal(db.calls[0].mode, 'maybeSingle');
  assert.deepEqual(db.calls[0].filters, [['slug', 'maqass']]);

  const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';
  db = useDb({ 'salons:select': { data: { id: uuid } } });
  await api.getSalonSettings(uuid);
  assert.deepEqual(db.calls[0].filters, [['id', uuid]]);
});

test('4. getSalonSettings: a wrong link is null, an unreachable database throws', async () => {
  // Wrong link: the query ran and answered "no such row".
  useDb({ 'salons:select': { data: null, error: null } });
  assert.equal(await api.getSalonSettings('missing-slug'), null);

  // Database down: the query itself failed. The page has to be able to tell
  // these two apart, so this throws instead of returning null (REVIEW.md — D1).
  useDb({ 'salons:select': { data: null, error: { code: '500', message: 'upstream unavailable' } } });
  await assert.rejects(
    () => api.getSalonSettings('maqass'),
    (err) => err instanceof api.BookingError && /حدث خطأ/.test(err.message)
  );

  // A thrown client exception (offline / DNS) reaches the page as the Arabic
  // network message, not as "this salon does not exist".
  useDb({ 'salons:select': { throws: new TypeError('Failed to fetch') } });
  await assert.rejects(
    () => api.getSalonSettings('maqass'),
    (err) => err instanceof api.BookingError && /تعذر الاتصال بالخادم/.test(err.message)
  );
});

// -----------------------------------------------------------------------------
// 5-6. getBookedSlots (the double-booking check every booking depends on)
// -----------------------------------------------------------------------------

test('5. getBookedSlots asks the RPC for salon + date and filters by barber in memory', async () => {
  const rows = [
    { id: 'a1', barber_id: 'b1', start_time: '12:00:00', end_time: '12:30:00', status: 'pending' },
    { id: 'a2', barber_id: 'b2', start_time: '13:00:00', end_time: '13:30:00', status: 'pending' }
  ];
  const db = useDb({ 'rpc:get_booked_slots': { data: rows } });

  assert.deepEqual(await api.getBookedSlots('2026-12-07', 'salon-1', 'any'), rows);
  assert.equal(db.calls[0].type, 'rpc');
  assert.equal(db.calls[0].name, 'get_booked_slots');
  assert.deepEqual(db.calls[0].params, { p_salon_id: 'salon-1', p_date: '2026-12-07' });

  const mine = await api.getBookedSlots('2026-12-07', 'salon-1', 'b2');
  assert.deepEqual(mine.map((s) => s.id), ['a2']);

  const none = await api.getBookedSlots('', 'salon-1');
  assert.deepEqual(none, []);
  assert.equal(db.calls.length, 2, 'a missing date must not reach the database');
});

test('6. getBookedSlots throws on a returned error and on a thrown one — never demo bookings', async () => {
  useDb({ 'rpc:get_booked_slots': { data: null, error: { code: '42501', message: 'permission denied' } } });
  await assert.rejects(
    () => api.getBookedSlots('2026-12-07', 'salon-1'),
    (err) => {
      assert.ok(err instanceof api.BookingError);
      assert.equal(err.code, '42501');
      return true;
    }
  );

  // Offline / DNS / CDN failure used to return the demo store's three bookings
  // for today. It now throws, so the wizard shows an error instead of quietly
  // displaying a day that belongs to nobody (REVIEW.md — B1).
  const db = useDb({ 'rpc:get_booked_slots': { throws: new TypeError('Failed to fetch') } });
  await assert.rejects(
    () => api.getBookedSlots(getEgyptLocalDate(), 'salon-1'),
    (err) => err instanceof api.BookingError && /تعذر الاتصال بالخادم/.test(err.message)
  );
  assert.equal(db.calls.length, 1, 'one RPC attempt, and no demo fallback');
});

// -----------------------------------------------------------------------------
// 7. checkBlacklist
// -----------------------------------------------------------------------------

test('7. checkBlacklist normalizes the phone, and fails open when the RPC errors', async () => {
  const db = useDb({ 'rpc:is_client_blocked': { data: true } });
  assert.deepEqual(await api.checkBlacklist('+20 101 234 5678', 'salon-1'), { isBlocked: true, client: null });
  assert.deepEqual(db.calls[0].params, { p_salon_id: 'salon-1', p_phone: '01012345678' });

  assert.deepEqual(await api.checkBlacklist('', 'salon-1'), { isBlocked: false, client: null });
  assert.equal(db.calls.length, 1, 'an empty phone must not reach the database');

  // DOCUMENTS: an RPC error means "not blocked" today. The client is allowed
  // to book rather than being stopped by a database failure.
  useDb({ 'rpc:is_client_blocked': { data: null, error: { code: '42501', message: 'permission denied' } } });
  assert.deepEqual(await api.checkBlacklist('01012345678', 'salon-1'), { isBlocked: false, client: null });
});

// -----------------------------------------------------------------------------
// 8-10. createAppointment (the booking write itself)
// -----------------------------------------------------------------------------

test('8. createAppointment inserts a normalized pending/online row and reads no client data back', async () => {
  const db = useDb({ 'appointments:insert': { data: null, error: null } });
  const created = await api.createAppointment({ ...BOOKING });

  const inserts = db.callsFor('appointments', 'insert');
  assert.equal(inserts.length, 1, 'exactly one insert');
  assert.equal(inserts[0].mode, 'await', 'insert must not chain .select(): strict RLS zero-PII path');

  const row = inserts[0].payload;
  assert.match(row.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual(row, {
    id: row.id,
    salon_id: 'salon-1',
    barber_id: 'barber-1',
    service_id: 'srv-1',
    client_name: 'أشرف',
    client_phone: '01012345678',
    appointment_date: '2026-12-07',
    start_time: '12:30:00',
    end_time: '13:00:00',
    status: 'pending',
    booking_type: 'online'
  });
  assert.equal(created.id, row.id);
});

test("9. createAppointment resolves barber 'any' to the first active chair, and refuses a suspended salon", async () => {
  const db = useDb({
    'barbers:select': { data: { id: 'chair-1' } },
    'appointments:insert': { data: null, error: null }
  });
  await api.createAppointment({ ...BOOKING, barber_id: 'any' });

  const chairs = db.callsFor('barbers', 'select');
  assert.equal(chairs.length, 1);
  assert.deepEqual(chairs[0].filters, [['salon_id', 'salon-1'], ['is_active', true]]);
  assert.deepEqual(chairs[0].order, { column: 'created_at', ascending: true });
  assert.equal(chairs[0].limit, 1);
  assert.equal(db.callsFor('appointments', 'insert')[0].payload.barber_id, 'chair-1');

  const suspended = useDb({ 'salons:select': { data: { is_suspended: true, suspended_reason: 'مخالفة الشروط' } } });
  await assert.rejects(
    () => api.createAppointment({ ...BOOKING }),
    (err) => err instanceof api.BookingError && err.code === 'SALON_SUSPENDED' && /مخالفة الشروط/.test(err.message)
  );
  assert.equal(suspended.callsFor('appointments', 'insert').length, 0, 'nothing is written for a suspended salon');
});

test('10. createAppointment turns a 23P01 insert error into DOUBLE_BOOKING and keeps other errors generic', async () => {
  useDb({
    'appointments:insert': {
      data: null,
      error: { code: '23P01', message: 'conflicting key value violates exclusion constraint "no_double_booking"' }
    }
  });
  await assert.rejects(
    () => api.createAppointment({ ...BOOKING }),
    (err) => err instanceof api.BookingError && err.code === 'DOUBLE_BOOKING' && /تم حجزه للتو/.test(err.message)
  );

  useDb({ 'appointments:insert': { data: null, error: { code: '42501', message: 'row-level security' } } });
  await assert.rejects(
    () => api.createAppointment({ ...BOOKING }),
    (err) => err instanceof api.BookingError && /ليس لديك الصلاحية/.test(err.message)
  );
});

// -----------------------------------------------------------------------------
// 11. Reads that fall back to demo data
// -----------------------------------------------------------------------------

test('11. today/services/blacklist reads throw on failure instead of returning demo rows', async () => {
  const offline = new TypeError('Failed to fetch');
  useDb({
    'appointments:select': { throws: offline },
    'services:select': { throws: offline },
    'blacklist:select': { throws: offline }
  });

  const isNetworkError = (err) => err instanceof api.BookingError && /تعذر الاتصال بالخادم/.test(err.message);
  await assert.rejects(() => api.getTodayAppointments(getEgyptLocalDate(), 'salon-1'), isNetworkError);
  await assert.rejects(() => api.getAllServices('salon-1'), isNetworkError);
  await assert.rejects(() => api.getBlacklist('salon-1'), isNetworkError);

  // A returned PostgREST error is surfaced too, not swallowed.
  useDb({
    'appointments:select': { data: null, error: { message: 'boom' } },
    'services:select': { data: null, error: { message: 'boom' } },
    'blacklist:select': { data: null, error: { message: 'boom' } }
  });
  const isBookingError = (err) => err instanceof api.BookingError;
  await assert.rejects(() => api.getTodayAppointments(getEgyptLocalDate(), 'salon-1'), isBookingError);
  await assert.rejects(() => api.getAllServices('salon-1'), isBookingError);
  await assert.rejects(() => api.getBlacklist('salon-1'), isBookingError);
});

test('12. getTodayAppointments filters by date, salon and barber, and orders by start time', async () => {
  const db = useDb({ 'appointments:select': { data: [] } });
  await api.getTodayAppointments('2026-12-07', 'salon-1', 'barber-1');

  const query = db.callsFor('appointments', 'select')[0];
  assert.deepEqual(query.filters, [
    ['appointment_date', '2026-12-07'],
    ['salon_id', 'salon-1'],
    ['barber_id', 'barber-1']
  ]);
  assert.deepEqual(query.order, { column: 'start_time', ascending: true });

  const db2 = useDb({ 'appointments:select': { data: [] } });
  await api.getTodayAppointments('2026-12-07', 'salon-1', 'all');
  assert.deepEqual(
    db2.callsFor('appointments', 'select')[0].filters,
    [['appointment_date', '2026-12-07'], ['salon_id', 'salon-1']],
    "the 'all' barber filter is not sent to the database"
  );
});

// -----------------------------------------------------------------------------
// 13. Status changes and the no-show blacklist
// -----------------------------------------------------------------------------

test('13. updateAppointmentStatus writes the status by id, and a no-show bumps the blacklist and blocks on the second one', async () => {
  const db = useDb({
    'appointments:update': { data: { id: 'app-1', salon_id: 'salon-1', status: 'no_show' } },
    'blacklist:select': { data: { id: 'bl-1', no_show_count: 1, is_blocked: false } },
    'blacklist:update': { data: null, error: null }
  });

  const updated = await api.updateAppointmentStatus('app-1', 'no_show', '+20 109 998 8888', 'salon-1');
  assert.equal(updated.status, 'no_show');

  const appointmentUpdate = db.callsFor('appointments', 'update')[0];
  assert.deepEqual(appointmentUpdate.payload, { status: 'no_show' });
  assert.deepEqual(appointmentUpdate.filters, [['id', 'app-1']]);
  assert.equal(appointmentUpdate.mode, 'single');

  const blacklistRead = db.callsFor('blacklist', 'select')[0];
  assert.deepEqual(blacklistRead.filters, [['salon_id', 'salon-1'], ['client_phone', '01099988888']]);

  const blacklistWrite = db.callsFor('blacklist', 'update')[0];
  assert.equal(blacklistWrite.payload.no_show_count, 2);
  assert.equal(blacklistWrite.payload.is_blocked, true);
  assert.deepEqual(blacklistWrite.filters, [['id', 'bl-1']]);

  // A failed status write is reported as a BookingError, not a raw error.
  useDb({ 'appointments:update': { data: null, error: { code: '42501', message: 'permission denied' } } });
  await assert.rejects(
    () => api.updateAppointmentStatus('app-1', 'completed'),
    (err) => err instanceof api.BookingError && /فشل في تحديث حالة الموعد/.test(err.message)
  );
});

// -----------------------------------------------------------------------------
// 14-15. addWalkInAppointment (dashboard's one-tap flow)
// -----------------------------------------------------------------------------

test('14. addWalkInAppointment warns instead of writing when the next client starts inside the service duration', async (t) => {
  // Freeze the clock at 21:40 Cairo: the flow reads "now" itself, so a real
  // clock makes this test fail in the last hour of the Cairo day.
  const fixedNow = Date.parse('2026-12-06T19:40:00Z'); // 21:40 Africa/Cairo
  t.mock.timers.enable({ apis: ['Date'], now: fixedNow });

  const now = getEgyptLocalTimeMinutes();
  assert.equal(now, 21 * 60 + 40, 'the frozen clock must read 21:40 Cairo');
  const nextStart = now + 10;

  const db = useDb({
    'services:select': { data: { id: 'srv-1', name: 'قص شعر', duration_minutes: 30, price: 70 } },
    'rpc:get_booked_slots': {
      data: [
        {
          id: 'a1',
          barber_id: 'b1',
          start_time: minutesToTime(nextStart),
          end_time: minutesToTime(nextStart + 30),
          status: 'pending'
        }
      ]
    }
  });

  const result = await api.addWalkInAppointment('srv-1', false, 'salon-1', 'b1');
  assert.equal(result.warning, true);
  assert.equal(result.serviceId, 'srv-1');
  assert.ok(result.remainingMinutes > 0 && result.remainingMinutes < 30);
  assert.match(result.message, /متبقي .* دقيقة/);
  assert.equal(db.callsFor('appointments', 'insert').length, 0, 'a warning must not write a booking');

  // force = true skips the warning and takes the first free slot instead.
  useDb({
    'services:select': { data: { id: 'srv-1', name: 'قص شعر', duration_minutes: 30, price: 70 } },
    'rpc:get_booked_slots': {
      data: [
        {
          id: 'a1',
          barber_id: 'b1',
          start_time: minutesToTime(nextStart),
          end_time: minutesToTime(nextStart + 30),
          status: 'pending'
        }
      ]
    },
    'appointments:insert': { data: { id: 'walk-in-1' }, error: null }
  });
  const forced = await api.addWalkInAppointment('srv-1', true, 'salon-1', 'b1');
  assert.equal(forced.id, 'walk-in-1');
});

test('15. addWalkInAppointment refuses a suspended salon before reading services or writing', async () => {
  const db = useDb({ 'salons:select': { data: { is_suspended: true, suspended_reason: null } } });

  await assert.rejects(
    () => api.addWalkInAppointment('srv-1', false, 'salon-1'),
    (err) => err instanceof api.BookingError && err.code === 'SALON_SUSPENDED'
  );
  assert.equal(db.callsFor('services', 'select').length, 0);
  assert.equal(db.callsFor('appointments', 'insert').length, 0);
});

test('16. a configured deployment refuses demo mode and clears a leftover preview flag', async () => {
  localStorage.setItem('MAQASS_DEMO_MODE', 'true');
  assert.equal(api.isDemoMode(), false, 'a real project is configured, so demo mode must be off');
  assert.equal(localStorage.getItem('MAQASS_DEMO_MODE'), null, 'the stale preview flag is cleared');

  // And the read goes to the database instead of the demo store.
  const db = useDb({ 'services:select': { data: [{ id: 'real-1', name: 'قص شعر', duration_minutes: 30, price: 70, is_active: true }] } });
  const services = await api.getAllServices('salon-1');
  assert.deepEqual(services.map((s) => s.id), ['real-1']);
  assert.equal(db.callsFor('services', 'select').length, 1);
});

test('17. the reported bug: a configured site with a stale preview flag cannot show a demo salon for a wrong link', async () => {
  // This is exactly what the live site did with ?s=nonexistent-test: the browser
  // still had MAQASS_DEMO_MODE=true from an earlier preview, so a typo'd link
  // rendered a complete, bookable demo salon.
  localStorage.setItem('MAQASS_DEMO_MODE', 'true');
  const db = useDb({ 'salons:select': { data: null, error: null } });

  const salon = await api.getSalonSettings('nonexistent-test');
  assert.equal(salon, null, 'a link that does not exist must never resolve to a salon');
  assert.equal(db.callsFor('salons', 'select').length, 1, 'the real query actually ran');
});

test('18. addWalkInAppointment throws when the service lookup fails instead of inventing a demo service', async () => {
  const db = useDb({ 'services:select': { throws: new TypeError('Failed to fetch') } });

  await assert.rejects(
    () => api.addWalkInAppointment('srv-1', false, 'salon-1', 'b1'),
    (err) => err instanceof api.BookingError && /تعذر الاتصال بالخادم/.test(err.message)
  );
  assert.equal(db.callsFor('appointments', 'insert').length, 0, 'nothing is written when the service could not be read');

  // A service that does not exist gets the explicit message, not a demo one.
  useDb({ 'services:select': { data: null, error: { code: 'PGRST116', message: 'no rows returned' } } });
  await assert.rejects(
    () => api.addWalkInAppointment('missing-service', false, 'salon-1', 'b1'),
    (err) => err instanceof api.BookingError && err.code === 'SERVICE_NOT_FOUND'
  );
});

test.after(() => {
  resetBrowserGlobals();
});

// -----------------------------------------------------------------------------
// 19-20. saveSalonSettings guards working hours (docs/REVIEW.md — L4)
// -----------------------------------------------------------------------------

test('19. saveSalonSettings refuses a day with equal open and close times and writes nothing', async () => {
  const db = useDb({ 'salons:select': { data: { is_suspended: false } } });

  await assert.rejects(
    () => api.saveSalonSettings(
      {
        salon_name: 'صالون مِقَصْ',
        phone: '01012345678',
        working_hours: {
          '0': { day_ar: 'السبت', open: '11:00', close: '11:00', is_off: false }
        }
      },
      'salon-1'
    ),
    (err) => err instanceof api.BookingError
      && err.code === 'INVALID_WORKING_HOURS'
      && /متساويين/.test(err.message)
  );

  assert.equal(db.calls.length, 0, 'invalid hours must be refused before any database call');
  assert.equal(db.callsFor('salons', 'update').length, 0, 'nothing may be written');
});

test('20. saveSalonSettings still saves valid hours, including an off day with empty times', async () => {
  const db = useDb({
    'salons:select': { data: { is_suspended: false } },
    'salons:update': { data: null, error: null }
  });

  const saved = await api.saveSalonSettings(
    {
      salon_name: 'صالون مِقَصْ',
      phone: '01012345678',
      working_hours: {
        '0': { day_ar: 'السبت', open: '11:00', close: '23:00', is_off: false },
        '1': { day_ar: 'الأحد', open: '', close: '', is_off: true }
      }
    },
    'salon-1'
  );

  assert.equal(saved, true);
  const updates = db.callsFor('salons', 'update');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].payload.working_hours['0'].close, '23:00');
  assert.equal(updates[0].payload.working_hours['1'].is_off, true);
});

// -----------------------------------------------------------------------------
// 21-24. No salon id must never mean "every salon" (docs/REVIEW.md — B2, S6)
// -----------------------------------------------------------------------------

test('21. getBookedSlots refuses to ask the RPC without a salon id', async () => {
  const db = useDb({ 'rpc:get_booked_slots': { data: [] } });

  await assert.rejects(
    () => api.getBookedSlots('2026-12-07'),
    (err) => err instanceof api.BookingError
      && err.code === 'SALON_REQUIRED'
      && /الصالون/.test(err.message)
  );
  await assert.rejects(
    () => api.getBookedSlots('2026-12-07', ''),
    (err) => err instanceof api.BookingError && err.code === 'SALON_REQUIRED'
  );

  assert.equal(db.calls.length, 0, 'a missing salon id must never reach the database');
});

test('22. checkBlacklist refuses to ask the RPC without a salon id', async () => {
  const db = useDb({ 'rpc:is_client_blocked': { data: true } });

  await assert.rejects(
    () => api.checkBlacklist('01012345678'),
    (err) => err instanceof api.BookingError
      && err.code === 'SALON_REQUIRED'
      && /الصالون/.test(err.message)
  );
  await assert.rejects(
    () => api.checkBlacklist('01012345678', ''),
    (err) => err instanceof api.BookingError && err.code === 'SALON_REQUIRED'
  );

  assert.equal(db.calls.length, 0, 'a missing salon id must never reach the database');
});

test('23. a real salon id is sent exactly as given, never as null', async () => {
  const db = useDb({ 'rpc:get_booked_slots': { data: [] } });
  await api.getBookedSlots('2026-12-07', 'salon-1');
  assert.deepEqual(db.calls[0].params, { p_salon_id: 'salon-1', p_date: '2026-12-07' });
});

test('24. a walk-in without a salon id is refused before anything is written', async () => {
  localStorage.removeItem('maqass_current_salon_id');
  const db = useDb({
    'services:select': { data: { id: 'srv-1', name: 'قص شعر', duration_minutes: 30, price: 70 } },
    'rpc:get_booked_slots': { data: [] },
    'appointments:insert': { data: { id: 'walk-in-x' }, error: null }
  });

  await assert.rejects(
    () => api.addWalkInAppointment('srv-1', true),
    (err) => err instanceof api.BookingError && err.code === 'SALON_REQUIRED'
  );
  assert.equal(db.callsFor('appointments', 'insert').length, 0, 'no walk-in may be written');
});

// -----------------------------------------------------------------------------
// 25-31. The walk-in hour guard and the mangled-link guard
//        (fix/walkin-hours — the walk-in hour gap found on 7 Dec + D1)
// -----------------------------------------------------------------------------

/** Salon row as the walk-in flow reads it: suspension plus its own hours. */
function salonWithHours(hours) {
  return { data: { is_suspended: false, suspended_reason: null, working_hours: hours } };
}

const SUNDAY_SHIFT = {
  '0': { open: '11:00', close: '23:00', day_ar: 'الأحد', is_off: false }
};

test('25. getSalonSettings: a mangled slug is a wrong link and never reaches the database', async () => {
  // Sent as-is these used to die at the edge with HTTP 403, and the page then
  // told the customer to check their internet (REVIEW.md — D1).
  for (const bad of ["x' OR 1=1--", '<script>alert(1)</script>', 'a,b', 'salon name', '#']) {
    const db = useDb();
    assert.equal(await api.getSalonSettings(bad), null, `${bad} must read as a wrong link`);
    assert.equal(db.calls.length, 0, `${bad} must not be sent to the database`);
  }
});

test('26. getSalonSettings: slugs are case-insensitive and an empty link is not a query', async () => {
  let db = useDb({ 'salons:select': { data: { id: 'salon-1', slug: 'main' } } });
  assert.deepEqual(await api.getSalonSettings('MAIN'), { id: 'salon-1', slug: 'main' });
  assert.deepEqual(db.calls[0].filters, [['slug', 'main']], 'the query uses the lowercased slug');

  db = useDb();
  assert.equal(await api.getSalonSettings('   '), null);
  assert.equal(await api.getSalonSettings(''), null);
  assert.equal(db.calls.length, 0, 'a blank link must not hit the database');
});

test('27. addWalkInAppointment refuses a walk-in before the salon opens', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-06T05:00:00Z') }); // 07:00 Cairo, Sunday
  assert.equal(getEgyptLocalTimeMinutes(), 7 * 60);

  const db = useDb({ 'salons:select': salonWithHours(SUNDAY_SHIFT) });

  await assert.rejects(
    () => api.addWalkInAppointment('srv-1', true, 'salon-1', 'b1'),
    (err) =>
      err instanceof api.BookingError &&
      err.code === 'SALON_CLOSED' &&
      /الصالون مقفول دلوقتي/.test(err.message) &&
      /11:00 ص/.test(err.message) &&
      /11:00 م/.test(err.message)
  );
  assert.equal(db.callsFor('services', 'select').length, 0, 'no service is read for a closed salon');
  assert.equal(db.callsFor('appointments', 'insert').length, 0, 'nothing may be written');
});

test('28. addWalkInAppointment refuses a walk-in after closing', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-06T21:30:00Z') }); // 23:30 Cairo
  assert.equal(getEgyptLocalTimeMinutes(), 23 * 60 + 30);

  const db = useDb({ 'salons:select': salonWithHours(SUNDAY_SHIFT) });

  await assert.rejects(
    () => api.addWalkInAppointment('srv-1', true, 'salon-1', 'b1'),
    (err) => err instanceof api.BookingError && err.code === 'SALON_CLOSED'
  );
  assert.equal(db.callsFor('appointments', 'insert').length, 0);
});

test('29. addWalkInAppointment refuses a walk-in on the salon day off', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-06T12:00:00Z') }); // 14:00 Cairo, inside the shift

  const db = useDb({
    'salons:select': salonWithHours({
      '0': { open: '11:00', close: '23:00', day_ar: 'الأحد', is_off: true }
    })
  });

  await assert.rejects(
    () => api.addWalkInAppointment('srv-1', true, 'salon-1', 'b1'),
    (err) =>
      err instanceof api.BookingError &&
      err.code === 'SALON_CLOSED' &&
      /عطلة اليوم \(الأحد\)/.test(err.message)
  );
  assert.equal(db.callsFor('appointments', 'insert').length, 0);
});

test('30. addWalkInAppointment still works inside the shift and stops at closing time', async (t) => {
  // 22:30 Cairo: a 30-minute walk-in fits exactly until 23:00.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-06T20:30:00Z') });
  assert.equal(getEgyptLocalTimeMinutes(), 22 * 60 + 30);

  let db = useDb({
    'salons:select': salonWithHours(SUNDAY_SHIFT),
    'services:select': { data: { id: 'srv-1', name: 'قص شعر', duration_minutes: 30, price: 70 } },
    'rpc:get_booked_slots': { data: [] },
    'appointments:insert': { data: { id: 'walk-in-1' }, error: null }
  });

  const created = await api.addWalkInAppointment('srv-1', true, 'salon-1', 'b1');
  assert.equal(created.id, 'walk-in-1');
  const payload = db.callsFor('appointments', 'insert')[0].payload;
  assert.equal(payload.start_time, '22:30:00');
  assert.equal(payload.end_time, '23:00:00', 'a walk-in may not run past closing');

  // 22:45 Cairo with a 60-minute service: it would end at 23:45, after closing.
  t.mock.timers.setTime(Date.parse('2026-12-06T20:45:00Z'));
  db = useDb({
    'salons:select': salonWithHours(SUNDAY_SHIFT),
    'services:select': { data: { id: 'srv-1', name: 'باكيدج', duration_minutes: 60, price: 150 } },
    'rpc:get_booked_slots': { data: [] }
  });

  await assert.rejects(
    () => api.addWalkInAppointment('srv-1', true, 'salon-1', 'b1'),
    (err) =>
      err instanceof api.BookingError &&
      err.code === 'NO_SLOT_BEFORE_CLOSE' &&
      /قبل إغلاق الصالون/.test(err.message)
  );
  assert.equal(db.callsFor('appointments', 'insert').length, 0);
});

// -----------------------------------------------------------------------------
// 31-33. manageService: a duplicate service name says so
//
// services holds one row per name per salon (unique index uq_services_salon_name,
// migrations/003_duplicate_services.sql). Without this mapping the owner reads
// "فشل في حفظ بيانات الخدمة." and retries the same save, which cannot work.
// -----------------------------------------------------------------------------

const DUPLICATE_SERVICE_ERROR = {
  code: '23505',
  message: 'duplicate key value violates unique constraint "uq_services_salon_name"',
  details: 'Key (salon_id, lower(btrim(name)))=(salon-1, سشوار وتصفيف) already exists.'
};

test('31. manageService: adding a name the salon already has says so', async () => {
  const db = useDb({
    'salons:select': { data: { is_suspended: false } },
    'services:insert': { error: DUPLICATE_SERVICE_ERROR }
  });

  await assert.rejects(
    () => api.manageService({ salon_id: 'salon-1', name: 'سشوار وتصفيف', duration_minutes: 15, price: 30 }),
    (err) =>
      err instanceof api.BookingError &&
      err.message === 'هذه الخدمة موجودة بالفعل.' &&
      err.code === '23505'
  );
  assert.equal(db.callsFor('services', 'insert').length, 1, 'the insert must still be attempted once');
});

test('32. manageService: renaming a service onto an existing name says the same thing', async () => {
  const db = useDb({
    'salons:select': { data: { is_suspended: false } },
    'services:update': { error: DUPLICATE_SERVICE_ERROR }
  });

  await assert.rejects(
    () => api.manageService({ id: 'srv-9', salon_id: 'salon-1', name: 'سشوار وتصفيف', duration_minutes: 15, price: 30 }),
    (err) =>
      err instanceof api.BookingError &&
      err.message === 'هذه الخدمة موجودة بالفعل.' &&
      err.code === '23505'
  );
  assert.equal(db.callsFor('services', 'update').length, 1);
});

test('33. manageService: any other save failure keeps the generic message', async () => {
  useDb({
    'salons:select': { data: { is_suspended: false } },
    'services:insert': { error: { code: '23503', message: 'insert or update violates foreign key constraint' } }
  });

  await assert.rejects(
    () => api.manageService({ salon_id: 'salon-1', name: 'خدمة جديدة', duration_minutes: 15, price: 30 }),
    (err) => err instanceof api.BookingError && err.message === 'فشل في حفظ بيانات الخدمة.'
  );
});
