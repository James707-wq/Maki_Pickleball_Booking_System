const express = require('express');
const mongoose = require('mongoose');
const Booking = require('../models/Booking');
const Court = require('../models/Court');
const Promotion = require('../models/Promotion');
const Settings = require('../models/Settings');
const { protect } = require('../middleware/auth');
const U = require('../utils/bookingUtils');
const P = require('../utils/policy'); // AF-136 booking rules, AF-137 cancellation policy
const handleError = require('../utils/handleError');
const C = require('../utils/concurrency');

// txRouter: every write route below runs as a timestamped transaction (abort + restart on conflict)
const router = C.txRouter(express.Router());
router.use(protect);

const BOOKING_LIST_LIMIT = 100;

router.param('id', (req, res, next, id) => {
  if (!mongoose.isValidObjectId(id)) {
    return res.status(404).json({ success: false, message: 'Booking not found' });
  }
  next();
});

// booking references come from U.newReference() (shared with walk-in bookings)

/**
 * UF-116 Court Booking / UF-117 Details / UF-120 Reference / UF-121 Payment Status
 * POST /api/bookings   body: { courtId, date, startTime }
 * Every new booking starts as "pending" and is confirmed when an admin approves it (AF-116).
 */
router.get('/', async (req, res) => {
  try {
    const { scope = 'all', status } = req.query;
    if (!['all', 'upcoming', 'history'].includes(scope)) {
      return res.status(400).json({ success: false, message: 'Invalid booking scope' });
    }
    if (status && !['pending', 'confirmed', 'completed', 'cancelled', 'rejected'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid booking status' });
    }

    await U.autoCompleteBookings({ user: req.user._id });
    const filter = { user: req.user._id };

    if (status) {
      filter.status = status;
    } else if (scope === 'upcoming') {
      filter.status = { $in: ['pending', 'confirmed'] };
    } else if (scope === 'history') {
      filter.status = { $in: ['completed', 'cancelled', 'rejected'] };
    }

    let query = Booking.find(filter)
      .sort(scope === 'upcoming' ? { date: 1, startTime: 1 } : { date: -1, startTime: -1 })
      .populate('court', 'name location pricePerHour')
      .limit(BOOKING_LIST_LIMIT);
    let bookings = await query;

    if (!status && scope === 'upcoming') {
      bookings = bookings.filter((booking) => U.endInstant(booking) > new Date());
    }

    // the cancellation policy, so the page can say until when each booking can still be cancelled or moved
    res.json({ success: true, bookings, policy: P.publicView(await Settings.get()) });
  } catch (err) {
    handleError(res, err);
  }
});

router.get('/reference/:referenceNumber', async (req, res) => {
  try {
    const referenceNumber = String(req.params.referenceNumber || '').trim().toUpperCase();
    if (!referenceNumber) {
      return res.status(400).json({ success: false, message: 'Enter a booking reference number' });
    }

    const booking = await Booking.findOne({
      user: req.user._id,
      referenceNumber,
    }).populate('court', 'name location pricePerHour');

    if (!booking) {
      return res.status(404).json({ success: false, message: 'No booking found for that reference number' });
    }
    res.json({ success: true, booking });
  } catch (err) {
    handleError(res, err);
  }
});

router.post('/', async (req, res) => {
  try {
    const human = await require('../utils/integrations/turnstile').verifyTurnstile(req.body.captchaToken, req.ip);
    if (!human.ok) return res.status(400).json({ success: false, message: human.message });
    const { courtId, date, startTime } = req.body;
    if (!courtId || !date || !startTime) {
      return res.status(400).json({ success: false, message: 'courtId, date and startTime are required' });
    }
    if (!mongoose.isValidObjectId(courtId)) {
      return res.status(400).json({ success: false, message: 'Invalid courtId' });
    }

    const court = await Court.findById(courtId);
    if (!court) return res.status(404).json({ success: false, message: 'Court not found' });

    const check = await U.validateSlot(court, date, startTime);
    if (!check.ok) return res.status(check.code).json({ success: false, message: check.message });

    // AF-136 booking rules: how far ahead, how much notice, how many upcoming bookings one customer may hold
    const rules = P.rulesOf(await Settings.get());
    const now = new Date();
    const ruleProblem = P.bookingProblem(rules, new Date(check.bookingDate.getTime() + check.startMin * 60000), now);
    if (ruleProblem) return res.status(400).json({ success: false, message: ruleProblem });
    if (rules.maxUpcomingPerCustomer) {
      const mine = await Booking.find({ user: req.user._id, status: { $in: ['pending', 'confirmed'] }, date: { $gte: U.manilaMidnight(U.toDateStr(now)) } }).select('date endTime');
      const limitProblem = P.upcomingProblem(rules, mine.filter((b) => U.endInstant(b) > now).length);
      if (limitProblem) return res.status(400).json({ success: false, message: limitProblem });
    }

    // AF-127: optional promo code. Usage is claimed atomically so a limited promo can't be over-used.
    let totalFee = check.totalFee;
    let discount = 0;
    let promoCode = '';
    const rawCode = String(req.body.promoCode || '').trim().toUpperCase();
    let claimed = null;
    if (rawCode) {
      const promo = await Promotion.findOne({ code: rawCode });
      if (!promo) return res.status(400).json({ success: false, message: 'That promo code is not valid' });
      const problem = promo.problem();
      if (problem) return res.status(400).json({ success: false, message: problem });
      claimed = await Promotion.findOneAndUpdate(
        { _id: promo._id, active: true, $or: [{ usageLimit: 0 }, { $expr: { $lt: ['$usedCount', '$usageLimit'] } }] },
        { $inc: { usedCount: 1 } }, { new: true }
      );
      if (!claimed) return res.status(400).json({ success: false, message: 'This promo has been fully used' });
      discount = promo.discountFor(check.totalFee);
      totalFee = check.totalFee - discount;
      promoCode = promo.code;
    }

    let booking;
    try {
      booking = await Booking.create({
      user: req.user._id,
      court: court._id,
      courtName: court.name,
      date: check.bookingDate,
      startTime,
      endTime: check.endTime,
      referenceNumber: U.newReference(),
      totalFee,
      discount,
      promoCode,
      paymentStatus: totalFee === 0 ? 'paid' : 'pending', // a 100% promo needs no payment
      status: 'pending', // stays pending until staff approve it (AF-116)
      });
    } catch (e) {
      if (claimed) await Promotion.updateOne({ _id: claimed._id }, { $inc: { usedCount: -1 } }); // slot taken: give the use back
      throw e;
    }

    // Validation phase: if the court's schedule changed after we read it (a block, new hours, a status
    // change, another booking), undo this booking and restart the request with a new timestamp.
    await U.commitScheduleOrUndo(court, async () => {
      await Booking.deleteOne({ _id: booking._id });
      if (claimed) await Promotion.updateOne({ _id: claimed._id }, { $inc: { usedCount: -1 } });
    });

    await U.notify(
      req.user._id,
      `Booking ${booking.referenceNumber} received for ${court.name} on ${date}, ${startTime}. It will be confirmed once the facility approves it.`,
      { subject: `Booking received: ${court.name}, ${date} ${startTime}`, booking }
    );
    await U.notifyStaff(`New booking: ${req.user.firstName} ${req.user.lastName} booked ${court.name} on ${date}, ${startTime}-${booking.endTime} (${booking.referenceNumber}). It is waiting for approval.`,
      'bookings', { link: `#/bookings?q=${booking.referenceNumber}` });

    res.status(201).json({ success: true, booking });
  } catch (err) {
    handleError(res, err);
  }
});


/**
 * AF-137 - what cancelling would mean right now, before the customer confirms:
 * GET /api/bookings/:id/cancel-check -> { canCancel, message, paid, refund, totalFee, rule }
 */
router.get('/:id/cancel-check', async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);
    if (!booking || String(booking.user || '') !== String(req.user._id)) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }
    const check = P.cancelCheck(await Settings.get(), booking);
    res.json({ success: true, canCancel: check.ok, message: check.message || '', paid: check.paid, refund: check.refund, totalFee: booking.totalFee, rule: check.rule });
  } catch (err) {
    handleError(res, err);
  }
});

/**
 * UF-123..UF-126 - customer booking management. Cancelling follows the cancellation policy (AF-137).
 * A paid booking stays "paid" and goes to Payments -> Refunds with what the policy says to give back
 * (refundDue); it becomes "refunded" only when staff record the refund there (AF-122), which also
 * writes it to Transaction history and tells the customer.
 */
router.patch('/:id/cancel', async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);
    if (!booking || String(booking.user || '') !== String(req.user._id)) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }
    C.assertFresh(req, booking, 'booking');
    const check = P.cancelCheck(await Settings.get(), booking);
    if (!check.ok) return res.status(check.code).json({ success: false, message: check.message });

    const reason = String(req.body.reason || 'Customer cancelled this booking').trim().slice(0, 200) || 'Customer cancelled this booking';
    booking.status = 'cancelled';
    booking.statusReason = reason;
    booking.statusChangedAt = new Date();
    booking.statusChangedBy = req.user._id;
    if (check.paid) {
      booking.refundDue = check.refund;
      booking.refundRule = check.rule;
    }
    await booking.save();

    let refundNote = '';
    if (check.paid && check.refund > 0) {
      refundNote = check.refund < booking.totalFee
        ? ` Under the cancellation policy you get ${P.peso(check.refund)} of your ${P.peso(booking.totalFee)} back; the facility will send it to you.`
        : ` Your payment of ${P.peso(check.refund)} will be refunded by the facility.`;
    } else if (check.paid) {
      refundNote = ' Under the cancellation policy, a cancellation this close to the start time is not refunded.';
    }
    await U.notify(req.user._id, `Cancelled: your booking ${booking.referenceNumber} for ${booking.courtName} on ${U.toDateStr(booking.date)} at ${booking.startTime} was cancelled. Reason: ${reason}.${refundNote}`);
    // tell the facility: the slot is free again, and a paid booking may need money returned
    const who = [req.user.firstName, req.user.lastName].filter(Boolean).join(' ') || req.user.email;
    let staffRefund = '';
    if (check.paid && check.refund > 0) staffRefund = ` It was paid (${P.peso(booking.totalFee)}): refund ${P.peso(check.refund)} under Payments -> Refunds (${check.rule}).`;
    else if (check.paid) staffRefund = ` It was paid (${P.peso(booking.totalFee)}); no refund is due under the cancellation policy (${check.rule}).`;
    await U.notifyStaff(`Customer cancelled: ${who} cancelled booking ${booking.referenceNumber} (${booking.courtName}, ${U.toDateStr(booking.date)} ${booking.startTime}-${booking.endTime}). Reason: ${reason}.${staffRefund}`, 'bookings', { link: staffRefund ? '#/refunds' : `#/bookings?q=${booking.referenceNumber}` });
    res.json({ success: true, booking, refund: check.refund, rule: check.rule });
  } catch (err) {
    handleError(res, err);
  }
});

router.post('/:id/checkin', async (req, res) => {
  try {
    const booking = await Booking.findOne({
      _id: req.params.id,
      user: req.user._id,
    });
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    C.assertFresh(req, booking, 'booking');
    if (!['confirmed', 'completed'].includes(booking.status)) {
      return res.status(400).json({ success: false, message: 'Only confirmed bookings can be checked in' });
    }
    if (U.toDateStr(booking.date) !== U.todayStr()) {
      return res.status(400).json({ success: false, message: 'Check-in is only available on the booking date' });
    }
    if (booking.checkedInAt) {
      return res.status(409).json({ success: false, message: 'You are already checked in' });
    }

    const checkedInAt = new Date();
    const updated = await Booking.findOneAndUpdate(
      {
        _id: booking._id,
        user: req.user._id,
        status: { $in: ['confirmed', 'completed'] },
        checkedInAt: { $exists: false },
      },
      { $set: { checkedInAt } },
      { new: true }
    );
    if (!updated) {
      return res.status(409).json({ success: false, message: 'This booking has already been checked in' });
    }
    require('../utils/integrations/webhook').queueChange(updated, 'booking.checked_in', { checkedInAt: [null, checkedInAt] });

    res.json({ success: true, booking: updated });
  } catch (err) {
    handleError(res, err);
  }
});

router.patch('/:id/reschedule', async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);
    if (!booking || String(booking.user || '') !== String(req.user._id)) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }
    C.assertFresh(req, booking, 'booking');
    const rules = P.rulesOf(await Settings.get());
    const allowed = P.rescheduleCheck(rules, booking); // AF-137: until how long before the start
    if (!allowed.ok) return res.status(allowed.code).json({ success: false, message: allowed.message });

    const { date, startTime, courtId } = req.body;
    const targetCourtId = courtId || booking.court.toString();
    const targetDate = date || U.toDateStr(booking.date);
    const targetStart = startTime || booking.startTime;

    if (!mongoose.isValidObjectId(targetCourtId)) {
      return res.status(400).json({ success: false, message: 'Invalid courtId' });
    }

    const court = await Court.findById(targetCourtId);
    if (!court) return res.status(404).json({ success: false, message: 'Court not found' });

    // the same slot would only send a confirmed booking back to "waiting for approval"
    const sameCourt = String(court._id) === String(booking.court);
    if (sameCourt && targetDate === U.toDateStr(booking.date) && targetStart === booking.startTime) {
      return res.status(400).json({ success: false, message: 'That is already the date, time and court of this booking. Pick a different one.' });
    }

    const check = await U.validateSlot(court, targetDate, targetStart, { excludeBookingId: booking._id });
    if (!check.ok) {
      return res.status(check.code).json({ success: false, message: check.message });
    }

    // The price follows the new court, like when staff move a booking (with the same promo applied to it).
    // A paid booking can't change price here: the difference has to be settled at the front desk.
    const feeBefore = booking.totalFee;
    let totalFee = booking.totalFee;
    let discount = booking.discount || 0;
    if (!sameCourt && check.totalFee !== booking.totalFee + discount) {
      const promo = booking.promoCode ? await Promotion.findOne({ code: booking.promoCode }) : null;
      discount = promo ? promo.discountFor(check.totalFee) : Math.min(discount, check.totalFee);
      totalFee = check.totalFee - discount;
      if (totalFee !== feeBefore && booking.paymentStatus !== 'pending') {
        return res.status(409).json({
          success: false,
          message: `${court.name} costs ${P.peso(totalFee)} for this time, and this booking is already paid (${P.peso(feeBefore)}). Ask the facility to move it, or pick a time on ${booking.courtName}.`,
        });
      }
    }
    // AF-136: the new time follows the same booking rules as a new booking
    const ruleProblem = P.bookingProblem(rules, new Date(check.bookingDate.getTime() + check.startMin * 60000));
    if (ruleProblem) return res.status(400).json({ success: false, message: ruleProblem });
    // the customer can't move onto a time they already hold on another court
    const ownClash = await Booking.findOne({
      user: req.user._id, _id: { $ne: booking._id }, date: check.bookingDate, startTime: targetStart,
      status: { $in: ['pending', 'confirmed'] },
    });
    if (ownClash) {
      return res.status(409).json({ success: false, message: `You already have booking ${ownClash.referenceNumber} at that date and time. Please choose another time.` });
    }

    // everything this changes, so an undo puts the booking back exactly (a confirmed one stays confirmed)
    const before = {
      court: booking.court, courtName: booking.courtName, date: booking.date, startTime: booking.startTime,
      endTime: booking.endTime, status: booking.status, totalFee: booking.totalFee, discount: booking.discount || 0,
      statusChangedAt: booking.statusChangedAt, statusChangedBy: booking.statusChangedBy,
      statusReason: booking.statusReason, reminderSentAt: booking.reminderSentAt,
    };

    booking.court = court._id;
    booking.courtName = court.name;
    booking.date = check.bookingDate;
    booking.startTime = targetStart;
    booking.endTime = check.endTime;
    booking.totalFee = totalFee;
    booking.discount = discount;
    booking.status = 'pending'; // a new time needs approval again
    booking.reminderSentAt = undefined;
    booking.statusChangedAt = new Date();
    booking.statusChangedBy = req.user._id;
    booking.statusReason = 'Customer rescheduled booking';
    await booking.save(); // conditional on the booking's W-TS

    // the target court's schedule must not have changed since we checked the slot
    await U.commitScheduleOrUndo(court, () => Booking.updateOne({ _id: booking._id, writeTS: booking.writeTS }, { $set: before }));

    const feeNote = totalFee !== feeBefore ? ` The fee is now ${P.peso(totalFee)} (it was ${P.peso(feeBefore)}).` : '';
    await U.notify(req.user._id, `Your booking ${booking.referenceNumber} was rescheduled to ${court.name} on ${targetDate} at ${targetStart}. It will be confirmed once the facility approves the new time.${feeNote}`);
    await U.notifyStaff(`Schedule change: ${req.user.firstName} ${req.user.lastName} moved booking ${booking.referenceNumber} from ${before.courtName}, ${U.toDateStr(before.date)} ${before.startTime} to ${court.name}, ${targetDate} ${targetStart}. It is waiting for approval again.${feeNote}`,
      'bookings', { link: `#/bookings?q=${booking.referenceNumber}` });
    res.json({ success: true, booking, feeChanged: totalFee !== feeBefore });
  } catch (err) {
    handleError(res, err);
  }
});

/**
 * QR check-in code for the customer's own confirmed booking - GET /api/bookings/:id/checkin-code
 * The front desk scans it under admin -> Check-ins.
 */
router.get('/:id/checkin-code', async (req, res) => {
  try {
    const { isActive } = require('../utils/integrations');
    if (!(await isActive('qrCheckin'))) return res.status(404).json({ success: false, message: 'QR check-in is not available' });
    const booking = await Booking.findById(req.params.id).select('user status');
    if (!booking || String(booking.user || '') !== String(req.user._id)) {
      return res.status(404).json({ success: false, message: 'Booking not found' });
    }
    if (booking.status !== 'confirmed') return res.status(400).json({ success: false, message: 'The QR code appears once your booking is confirmed' });
    res.json({ success: true, code: require('../utils/integrations/qr').makeCheckinCode(booking._id) });
  } catch (err) {
    handleError(res, err);
  }
});

/** UF-117 / UF-119 / UF-122 - GET /api/bookings/:id (owner only) */
router.get('/:id', async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id).populate('court', 'name location pricePerHour');
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });
    if (String(booking.user || '') !== String(req.user._id)) {
      return res.status(403).json({ success: false, message: 'Not authorized to view this booking' });
    }
    res.json({ success: true, booking });
  } catch (err) {
    handleError(res, err);
  }
});

module.exports = router;
