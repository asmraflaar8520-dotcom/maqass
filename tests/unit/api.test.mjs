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

test('4. DOCUMENTS D1: getSalonSettings returns null for "not found" and for "connection failed" alike', async () => {
  useDb({ 'salons:select': { data: null, error: null } });
  assert.equal(await api.getSalonSettings('missing-slug'), null);

  useDb({ 'salons:select': { data: null, error: { code: '500', message: 'upstream unavailable' } } });
  assert.equal(await api.getSalonSettings('maqass'), null);

  // The page cannot tell "this link does not exist" from "the database is
  // down". PR0 splits these two; this test is the before-picture.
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

test('6. DOCUMENTS B1: getBookedSlots throws on a returned error but silently returns demo bookings on a thrown one', async () => {
  useDb({ 'rpc:get_booked_slots': { data: null, error: { code: '42501', message: 'permission denied' } } });
  await assert.rejects(
    () => api.getBookedSlots('2026-12-07', 'salon-1'),
    (err) => {
      assert.ok(err instanceof api.BookingError);
      assert.equal(err.code, '42501');
      return true;
    }
  );

  // A thrown client exception (offline, DNS, CDN) does not throw: it returns
  // the demo store's bookings for today. That is the bug PR2 removes.
  useDb({ 'rpc:get_booked_slots': { throws: new TypeError('Failed to fetch') } });
  const fallback = await api.getBookedSlots(getEgyptLocalDate(), 'salon-1');
  assert.equal(fallback.length, 3, 'demo store has three appointments today');
  assert.ok(fallback.every((slot) => slot.client_name === undefined), 'demo fallback carries no client PII');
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

test('11. DOCUMENTS B1: today/services/blacklist reads fall back to demo rows when the query throws', async () => {
  const offline = new TypeError('Failed to fetch');
  useDb({
    'appointments:select': { throws: offline },
    'services:select': { throws: offline },
    'blacklist:select': { throws: offline }
  });

  const appointments = await api.getTodayAppointments(getEgyptLocalDate(), 'salon-1');
  assert.equal(appointments.length, 3);
  assert.ok(appointments.every((a) => a.id.startsWith('app-demo-')));

  const services = await api.getAllServices('salon-1');
  assert.equal(services.length, 5);
  assert.ok(services.every((s) => s.id.startsWith('srv-')));

  const blacklist = await api.getBlacklist('salon-1');
  assert.equal(blacklist.length, 1);
  assert.equal(blacklist[0].id, 'bl-1');

  // A returned PostgREST error is surfaced instead of being swallowed.
  useDb({ 'appointments:select': { data: null, error: { message: 'boom' } } });
  await assert.rejects(
    () => api.getTodayAppointments(getEgyptLocalDate(), 'salon-1'),
    (err) => err instanceof api.BookingError
  );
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
  const now = getEgyptLocalTimeMinutes();
  if (now + 45 > 1439) {
    t.skip('too close to midnight in Cairo to place an upcoming booking deterministically');
    return;
  }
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

test.after(() => {
  resetBrowserGlobals();
});
