/**
 * Tests for real calendar dates and the customer's own reschedule (PATCH /api/bookings/:id/reschedule), run: npm test.
 * No database: the models, the slot check, the schedule commit and notifications are replaced by stand-ins.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const auth = require('../middleware/auth');
const Booking = require('../models/Booking');
const Court = require('../models/Court');
const Promotion = require('../models/Promotion');
const Settings = require('../models/Settings');
const U = require('../utils/bookingUtils');
const { WriteConflictError } = require('../utils/concurrency');

test('only real calendar days are dates (no rolling 31 February over into March)', () => {
  for (const d of ['2026-11-26', '2028-02-29', '2026-12-31']) assert.equal(U.isDateStr(d), true, d);
  for (const d of ['2026-02-31', '2026-02-29', '2026-04-31', '2026-13-01', '2026-00-10', '26-11-26', '']) assert.equal(U.isDateStr(d), false, d);
});

/* ---------- PATCH /api/bookings/:id/reschedule ---------- */
const USER = '64b0000000000000000000aa';
const COURTS = {
  '64b000000000000000000001': { _id: '64b000000000000000000001', name: 'Court 1', pricePerHour: 400 },
  '64b000000000000000000002': { _id: '64b000000000000000000002', name: 'Court 2', pricePerHour: 600 },
  '64b000000000000000000003': { _id: '64b000000000000000000003', name: 'Court 3', pricePerHour: 400 },
};
const [C1, C2, C3] = Object.keys(COURTS);
const BOOKING_ID = '64b0000000000000000000b1';

let booking;
let saves;
let undone;
let notes;
let commit; // what the schedule commit does: null = succeeds
function fakeBooking(fields = {}) {
  // a ₱400 slot on Court 1 with a 20% promo (₱80 off), confirmed and not paid yet
  booking = {
    _id: BOOKING_ID, user: USER, court: C1, courtName: 'Court 1', date: U.manilaMidnight('2027-01-10'), startTime: '09:00', endTime: '10:00',
    status: 'confirmed', totalFee: 320, discount: 80, promoCode: 'SAVE20', paymentStatus: 'pending', referenceNumber: 'MKI-TEST',
    writeTS: new Date('2026-11-01T00:00:00Z'), ...fields,
  };
  booking.save = async () => { saves.push({ ...booking }); };
  return booking;
}

auth.protect = (req, res, next) => { req.user = { _id: USER, firstName: 'Pat', lastName: 'Player', email: 'pat@example.com' }; next(); };
Settings.get = async () => ({});
Booking.findById = async (id) => (id === BOOKING_ID ? booking : null);
Booking.findOne = async () => null; // no booking of their own at the new time
Booking.updateOne = async (filter, update) => { undone = update.$set; return { modifiedCount: 1 }; };
Court.findById = async (id) => COURTS[id] || null;
Promotion.findOne = async ({ code }) => (code === 'SAVE20' ? { code, discountFor: (fee) => Math.round(fee * 0.2) } : null);
U.validateSlot = async (court, date, startTime) => ({
  ok: true, bookingDate: U.manilaMidnight(date), startMin: U.toMinutes(startTime), endTime: U.toHHMM(U.toMinutes(startTime) + 60), totalFee: court.pricePerHour,
});
U.commitScheduleOrUndo = async (court, undo) => {
  if (!commit) return;
  await undo();
  throw new WriteConflictError('The court schedule changed while this was being saved. Please try again.', { retryable: false });
};
U.notify = async (user, message) => { notes.push(message); };
U.notifyStaff = async (message) => { notes.push(message); };

async function reschedule(body) {
  const app = express();
  app.use(express.json());
  app.use('/api/bookings', require('../routes/bookingRoutes'));
  const s = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
  try {
    const res = await fetch(`http://127.0.0.1:${s.address().port}/api/bookings/${BOOKING_ID}/reschedule`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  } finally { s.close(); }
}
const reset = () => { saves = []; undone = null; notes = []; commit = null; };

test('the same date, time and court is refused, so a confirmed booking is not sent back for approval', async () => {
  reset(); fakeBooking();
  const r = await reschedule({ courtId: C1, date: '2027-01-10', startTime: '09:00' });
  assert.equal(r.status, 400);
  assert.match(r.json.message, /already the date, time and court/);
  assert.equal(saves.length, 0);
  assert.equal(booking.status, 'confirmed');
});

test('moving to a court with another price: the new price, with the same promo, and the customer is told', async () => {
  reset(); fakeBooking();
  const r = await reschedule({ courtId: C2, date: '2027-01-10', startTime: '10:00' });
  assert.equal(r.status, 200);
  assert.equal(r.json.feeChanged, true);
  assert.deepEqual([saves[0].totalFee, saves[0].discount, saves[0].status], [480, 120, 'pending'], '₱600 less 20%');
  assert.ok(notes.some((n) => /fee is now ₱480 \(it was ₱320\)/.test(n)), notes.join(' | '));
});

test('moving to a court with the same price, or only to another time, keeps the fee', async () => {
  for (const body of [{ courtId: C3, date: '2027-01-10', startTime: '09:00' }, { courtId: C1, date: '2027-01-11', startTime: '09:00' }]) {
    reset(); fakeBooking();
    const r = await reschedule(body);
    assert.equal(r.status, 200);
    assert.equal(r.json.feeChanged, false);
    assert.deepEqual([saves[0].totalFee, saves[0].discount], [320, 80]);
  }
});

test('a paid booking cannot change price here (the desk settles the difference); the same price is fine', async () => {
  reset(); fakeBooking({ paymentStatus: 'paid' });
  const r = await reschedule({ courtId: C2, date: '2027-01-10', startTime: '10:00' });
  assert.equal(r.status, 409);
  assert.match(r.json.message, /already paid/);
  assert.equal(saves.length, 0);

  reset(); fakeBooking({ paymentStatus: 'paid' });
  assert.equal((await reschedule({ courtId: C3, date: '2027-01-10', startTime: '10:00' })).status, 200);
});

test('when the move has to be undone, the booking gets back its status and fee too', async () => {
  reset(); fakeBooking(); commit = 'conflict';
  const r = await reschedule({ courtId: C2, date: '2027-01-10', startTime: '10:00' });
  assert.equal(r.status, 409);
  assert.deepEqual([undone.status, undone.totalFee, undone.discount, undone.courtName, undone.startTime], ['confirmed', 320, 80, 'Court 1', '09:00']);
});
