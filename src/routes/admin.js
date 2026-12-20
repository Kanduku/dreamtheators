const crypto = require('crypto');
const express = require('express');
const config = require('../config');
const mongo = require('../services/mongo');
const records = require('../services/records');
const availability = require('../services/availability');
const bot = require('../services/bot');
const { logger } = require('../utils/logger');

const router = express.Router();

function tokenMatches(candidate) {
  const expected = config.adminDashboardToken;
  if (!expected || typeof candidate !== 'string') return false;
  const actualBuffer = Buffer.from(candidate);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

router.use((req, res, next) => {
  if (!config.adminDashboardToken) return res.status(503).json({ error: 'dashboard_not_configured' });
  const authorization = req.get('authorization') || '';
  const match = authorization.match(/^Bearer (.+)$/i);
  if (!match || !tokenMatches(match[1])) return res.status(401).json({ error: 'unauthorized' });
  if (!mongo.isEnabled()) return res.status(503).json({ error: 'mongodb_required' });
  return next();
});

router.get('/schedule', async (_req, res) => {
  try {
    return res.json(await availability.getSchedule());
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.schedule_read_failed');
    return res.status(503).json({ error: 'schedule_unavailable' });
  }
});

router.put('/schedule', async (req, res) => {
  try {
    return res.json(await availability.saveSchedule(req.body));
  } catch (err) {
    if (err.name === 'ZodError' || err.message === 'Invalid timezone') {
      return res.status(400).json({ error: 'invalid_schedule', details: err.issues?.map((issue) => issue.message) || [err.message] });
    }
    logger.error({ err: err.name, code: err.code }, 'admin.schedule_write_failed');
    return res.status(503).json({ error: 'schedule_unavailable' });
  }
});

router.get('/bookings', async (_req, res) => {
  try {
    const bookings = await (await mongo.collection('bookings'))
      .find({}, { projection: { _id: 1, phone: 1, name: 1, service: 1, preferred_date_time: 1, status: 1, created_at: 1, updated_at: 1 } })
      .sort({ created_at: -1 })
      .limit(100)
      .toArray();
    return res.json(bookings);
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.bookings_read_failed');
    return res.status(503).json({ error: 'bookings_unavailable' });
  }
});

router.patch('/bookings/:id', async (req, res) => {
  const { status } = req.body || {};
  if (!['confirmed', 'cancelled'].includes(status)) return res.status(400).json({ error: 'invalid_status' });
  try {
    const booking = await records.getBookingById(req.params.id);
    if (!booking) return res.status(404).json({ error: 'booking_not_found' });
    const allowedFrom = status === 'confirmed'
      ? ['pending_owner_confirmation']
      : ['pending_owner_confirmation', 'confirmed'];
    if (!await records.setBookingStatus(req.params.id, status, allowedFrom)) {
      return res.status(409).json({ error: 'booking_status_changed' });
    }
    const updated = await records.getBookingById(req.params.id);
    try {
      await bot.notifyBookingStatus({ ...booking, ...updated }, status);
    } catch (notificationError) {
      logger.error({ err: notificationError.name, code: notificationError.code }, 'admin.booking_notification_failed');
      return res.status(502).json({ error: 'booking_saved_notification_failed', status });
    }
    return res.json(updated);
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.booking_update_failed');
    return res.status(503).json({ error: 'booking_update_failed' });
  }
});

router.get('/handoffs', async (_req, res) => {
  try {
    const handoffs = await (await mongo.collection('human_handoffs'))
      .find({ status: 'active' }, { projection: { _id: 1, reason: 1, created_at: 1, updated_at: 1 } })
      .sort({ updated_at: -1 })
      .limit(100)
      .toArray();
    return res.json(handoffs);
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.handoffs_read_failed');
    return res.status(503).json({ error: 'handoffs_unavailable' });
  }
});

router.post('/handoffs/:phone/resume', async (req, res) => {
  const phone = String(req.params.phone || '').replace(/\D/g, '');
  if (!/^\d{8,15}$/.test(phone)) return res.status(400).json({ error: 'invalid_phone' });
  try {
    if (!await records.clearHandoff(phone)) return res.status(404).json({ error: 'handoff_not_found' });
    bot.resumeAutomatedReplies(phone);
    return res.json({ ok: true });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.handoff_resume_failed');
    return res.status(503).json({ error: 'handoff_resume_failed' });
  }
});

router.post('/preview', async (req, res) => {
  try {
    const schedule = await availability.getSchedule();
    const requestedAt = availability.localDateTimeToUtc(req.body?.dateTime, schedule.timezone);
    if (!requestedAt) return res.status(400).json({ error: 'invalid_date_time' });
    const busy = await availability.checkBusyTime(requestedAt);
    return res.json({
      busy,
      reply: busy
        ? `The owner is in ${busy.label}${busy.end ? ` until ${availability.formatLocalTime(busy.end)}` : ''}. What time after that would work for you? The owner will confirm the appointment.`
        : 'I don’t have a matching busy period for that time, but this is not a confirmed available slot. I can pass your request to the owner to confirm.',
    });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.preview_failed');
    return res.status(503).json({ error: 'preview_unavailable' });
  }
});

module.exports = router;
