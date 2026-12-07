// =============================================================================
// A shift that runs past midnight must be read the same way by the walk-in flow
// and by generateSlots (the overnight-hours bug)
//
// These live in their own file so this branch and the duplicate-services branch
// do not both append to tests/unit/api.test.mjs: that made whichever of the two
// merged second conflict on the end of the file.
//
// No network, no live Supabase project, no new dependencies: node:test only.
// =============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

import { installBrowserGlobals } from '../helpers/browser-globals.mjs';
import { createFakeDb } from '../helpers/fake-db.mjs';

installBrowserGlobals();
register('../helpers/cdn-loader.mjs', import.meta.url);

const api = await import('../../js/api.js');
const { setDbForTests } = await import('../../js/db.js');
const { getEgyptLocalTimeMinutes } = await import('../../js/utils.js');

/** Installs a fresh fake client and returns it for assertions. */
function useDb(script = {}) {
  const db = createFakeDb(script);
  setDbForTests(db);
  return db;
}

/** Salon row as the walk-in flow reads it: suspension plus its own hours. */
function salonWithHours(hours) {
  return { data: { is_suspended: false, suspended_reason: null, working_hours: hours } };
}

// -----------------------------------------------------------------------------
// 31-34. A shift that runs past midnight is read the same way by the walk-in
//        flow and by generateSlots (the overnight-hours bug)
// -----------------------------------------------------------------------------

/** A salon open 20:00-02:00, every Sunday. */
const OVERNIGHT_SHIFT = {
  '0': { open: '20:00', close: '02:00', day_ar: 'الأحد', is_off: false }
};

const walkInScript = (hours, extra = {}) => ({
  'salons:select': salonWithHours(hours),
  'services:select': { data: { id: 'srv-1', name: 'قص شعر', duration_minutes: 30, price: 70 } },
  'rpc:get_booked_slots': { data: [] },
  'appointments:insert': { data: { id: 'walk-in-1' }, error: null },
  ...extra
});

test('31. a walk-in at 00:30 is inside a 20:00-02:00 shift', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-05T22:30:00Z') }); // 00:30 Cairo, Sunday
  assert.equal(getEgyptLocalTimeMinutes(), 30);

  const db = useDb(walkInScript(OVERNIGHT_SHIFT));
  const created = await api.addWalkInAppointment('srv-1', true, 'salon-1', 'b1');

  assert.equal(created.id, 'walk-in-1', 'the walk-in must not be refused as "closed"');
  const payload = db.callsFor('appointments', 'insert')[0].payload;
  assert.equal(payload.start_time, '00:30:00');
  assert.equal(payload.end_time, '01:00:00', '01:00 is still before the 02:00 close');
});

test('32. a walk-in at 03:00 is outside that shift and is refused', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-06T01:00:00Z') }); // 03:00 Cairo
  assert.equal(getEgyptLocalTimeMinutes(), 180);

  const db = useDb(walkInScript(OVERNIGHT_SHIFT));

  await assert.rejects(
    () => api.addWalkInAppointment('srv-1', true, 'salon-1', 'b1'),
    (err) =>
      err instanceof api.BookingError &&
      err.code === 'SALON_CLOSED' &&
      /08:00 م/.test(err.message) &&
      /02:00 ص/.test(err.message)
  );
  assert.equal(db.callsFor('services', 'select').length, 0);
  assert.equal(db.callsFor('appointments', 'insert').length, 0);
});

test('33. the slot limit after midnight is the real close time, not minute 120', async (t) => {
  // 01:30 Cairo with a 30-minute service ends exactly at 02:00: allowed.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-05T23:30:00Z') });
  assert.equal(getEgyptLocalTimeMinutes(), 90);

  let db = useDb(walkInScript(OVERNIGHT_SHIFT));
  await api.addWalkInAppointment('srv-1', true, 'salon-1', 'b1');
  let payload = db.callsFor('appointments', 'insert')[0].payload;
  assert.equal(payload.start_time, '01:30:00');
  assert.equal(payload.end_time, '02:00:00');

  // 01:45 Cairo with the same service would end at 02:15: refused.
  t.mock.timers.setTime(Date.parse('2026-12-05T23:45:00Z'));
  db = useDb(walkInScript(OVERNIGHT_SHIFT));
  await assert.rejects(
    () => api.addWalkInAppointment('srv-1', true, 'salon-1', 'b1'),
    (err) => err instanceof api.BookingError && err.code === 'NO_SLOT_BEFORE_CLOSE'
  );
  assert.equal(db.callsFor('appointments', 'insert').length, 0);
});

test('34. a booking already on the chair at 00:30 is seen, not skipped', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-05T22:30:00Z') }); // 00:30 Cairo

  const db = useDb(walkInScript(OVERNIGHT_SHIFT, {
    'rpc:get_booked_slots': {
      data: [{ start_time: '00:30:00', end_time: '01:00:00', barber_id: 'b1', status: 'in_progress' }]
    }
  }));

  await api.addWalkInAppointment('srv-1', true, 'salon-1', 'b1');
  const payload = db.callsFor('appointments', 'insert')[0].payload;
  assert.equal(
    payload.start_time,
    '01:00:00',
    'the chair is taken from 00:30 to 01:00, so the walk-in waits for it instead of taking 00:30'
  );
  assert.equal(payload.end_time, '01:30:00');
});

test('35. a walk-in that would end past midnight starts at 00:00 instead', async (t) => {
  // 23:45 Cairo on a Sunday with a 30-minute service would end at 00:15, and
  // the database CHECK rejects an end_time earlier than its start (REVIEW.md — B4).
  // generateSlots skips that slot; the walk-in now does the same.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-06T21:45:00Z') });
  assert.equal(getEgyptLocalTimeMinutes(), 23 * 60 + 45);

  const db = useDb(walkInScript(OVERNIGHT_SHIFT));
  await api.addWalkInAppointment('srv-1', true, 'salon-1', 'b1');

  const payload = db.callsFor('appointments', 'insert')[0].payload;
  assert.equal(payload.start_time, '00:00:00', 'the crossing slot must be skipped, not stored as 23:45-24:15');
  assert.equal(payload.end_time, '00:30:00');
});
