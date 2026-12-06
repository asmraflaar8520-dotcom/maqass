// =============================================================================
// Maqass (مِقَصْ) — Time rules: slot generation at midnight (B4) and
// invalid working hours (L4).
// Every test here fails on the code before the fix.
// =============================================================================

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateAvailableSlots,
  validateWorkingHours
} from '../../js/utils.js';

const oneBarber = [{ id: 'b1', name: 'كابتن أحمد' }];
const DAY = '2099-01-01';
const NEXT_DAY = '2099-01-02';

const slotsFor = (schedule, duration = 15) =>
  calculateAvailableSlots(schedule, [], duration, DAY, oneBarber, 'any');

describe('B4 — a slot that ends at midnight must never be offered', () => {
  it('22:00 → 01:00 never offers a slot ending at 00:00', () => {
    const slots = slotsFor({ open: '22:00', close: '01:00', is_off: false });

    assert.ok(slots.length > 0, 'the day must still produce slots');

    const endsAtMidnight = slots.filter(s => s.endTime === '00:00');
    assert.deepEqual(
      endsAtMidnight.map(s => s.time),
      [],
      'no slot may end at 00:00 (the database rejects end_time <= start_time)'
    );
  });

  it('22:00 → 01:00 keeps the 23:30 slot and still offers slots after midnight', () => {
    const slots = slotsFor({ open: '22:00', close: '01:00', is_off: false });
    const times = slots.map(s => s.time);

    assert.ok(times.includes('23:30'), '23:30 → 23:45 is a normal slot and must stay');
    assert.equal(times.includes('23:45'), false, '23:45 → 00:00 must be dropped');

    const firstAfterMidnight = slots.find(s => s.time === '00:00');
    assert.ok(firstAfterMidnight, '00:00 → 00:15 belongs to the next day and must be offered');
    assert.equal(firstAfterMidnight.endTime, '00:15');
    assert.equal(firstAfterMidnight.appointmentDate, NEXT_DAY);

    const last = slots[slots.length - 1];
    assert.equal(last.time, '00:45');
    assert.equal(last.endTime, '01:00', 'the last slot ends exactly at closing time');
    assert.equal(last.appointmentDate, NEXT_DAY);
  });

  it('a day that closes at 00:00 offers its last slot ending 23:45', () => {
    const slots = slotsFor({ open: '10:00', close: '00:00', is_off: false });

    assert.ok(slots.length > 0);
    assert.deepEqual(slots.filter(s => s.endTime === '00:00'), []);

    const last = slots[slots.length - 1];
    assert.equal(last.time, '23:30');
    assert.equal(last.endTime, '23:45');
  });

  it('every offered slot has an end later than its start on its own day', () => {
    for (const schedule of [
      { open: '22:00', close: '01:00', is_off: false },
      { open: '10:00', close: '00:00', is_off: false },
      { open: '09:00', close: '17:00', is_off: false }
    ]) {
      for (const slot of slotsFor(schedule, 30)) {
        assert.ok(
          slot.endMinutes > slot.startMinutes,
          `${schedule.open}→${schedule.close}: slot ${slot.time} ends at ${slot.endTime}`
        );
      }
    }
  });
});

describe('L4 — a day with no real opening hours must produce no slots', () => {
  it('11:00 → 11:00 (equal open and close) is not a 25-hour day', () => {
    const slots = slotsFor({ open: '11:00', close: '11:00', is_off: false }, 30);

    assert.deepEqual(slots, [], 'equal open/close must mean "no slots", not 25 hours');
  });

  it('an empty closing time produces no slots', () => {
    assert.deepEqual(slotsFor({ open: '11:00', close: '', is_off: false }, 30), []);
  });

  it('an empty opening time produces no slots', () => {
    assert.deepEqual(slotsFor({ open: '', close: '23:00', is_off: false }, 30), []);
  });

  it('a missing time produces no slots instead of a 00:00 opening', () => {
    assert.deepEqual(slotsFor({ open: '11:00', is_off: false }, 30), []);
  });

  it('a normal day still produces slots (no regression)', () => {
    const slots = slotsFor({ open: '10:00', close: '12:00', is_off: false }, 30);
    assert.deepEqual(
      slots.map(s => s.time),
      ['10:00', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30'],
      '15-minute grid, last slot ending at 12:00'
    );
  });
});

describe('L4 — validateWorkingHours guards the settings form', () => {
  const day = (open, close, extra = {}) => ({
    day_ar: 'السبت',
    open,
    close,
    is_off: false,
    ...extra
  });

  it('accepts a normal day', () => {
    assert.deepEqual(validateWorkingHours({ '0': day('11:00', '23:00') }), { ok: true, message: '' });
  });

  it('accepts a day that crosses midnight', () => {
    assert.equal(validateWorkingHours({ '0': day('22:00', '01:00') }).ok, true);
  });

  it('rejects opening equal to closing, naming the day', () => {
    const result = validateWorkingHours({ '0': day('11:00', '11:00') });
    assert.equal(result.ok, false);
    assert.ok(result.message.includes('السبت'), 'the message must name the day');
    assert.ok(result.message.includes('متساويين'));
  });

  it('rejects a missing closing time', () => {
    assert.equal(validateWorkingHours({ '0': day('11:00', '') }).ok, false);
  });

  it('rejects an unreadable time', () => {
    assert.equal(validateWorkingHours({ '0': day('25:00', '23:00') }).ok, false);
  });

  it('ignores days that are off', () => {
    assert.equal(validateWorkingHours({ '0': day('', '', { is_off: true }) }).ok, true);
  });

  it('agrees with calculateAvailableSlots for every day it rejects', () => {
    const rejected = [day('11:00', '11:00'), day('11:00', ''), day('', '23:00')];

    for (const badDay of rejected) {
      assert.equal(validateWorkingHours({ '0': badDay }).ok, false);
      assert.deepEqual(
        calculateAvailableSlots(badDay, [], 30, DAY, oneBarber, 'any'),
        [],
        `the form rejects ${badDay.open}→${badDay.close}, so slots must be empty too`
      );
    }
  });
});
