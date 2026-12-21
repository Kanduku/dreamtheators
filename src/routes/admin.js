const crypto = require('crypto');
const express = require('express');
const config = require('../config');
const mongo = require('../services/mongo');
const records = require('../services/records');
const availability = require('../services/availability');
const bot = require('../services/bot');
const whatsapp = require('../services/whatsapp');
const { logger } = require('../utils/logger');

const router = express.Router();
const MAX_CAMPAIGN_RECIPIENTS = 25;
const MAX_CAMPAIGN_MESSAGE_LENGTH = 1000;

function normalizePhone(value) {
  if (typeof value !== 'string' || !/^\+?[\d\s().-]+$/.test(value.trim())) return null;
  const phone = value.replace(/\D/g, '');
  return /^\d{8,15}$/.test(phone) ? phone : null;
}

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

router.get('/recipients', async (_req, res) => {
  try {
    const recipients = await (await mongo.collection('whatsapp_contacts'))
      .find({ opted_in: true }, { projection: { _id: 1, phone: 1, name: 1, created_at: 1 } })
      .sort({ created_at: -1 })
      .limit(200)
      .toArray();
    return res.json(recipients);
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.recipients_read_failed');
    return res.status(503).json({ error: 'recipients_unavailable' });
  }
});

router.post('/recipients', async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 80) : '';
  if (!phone) return res.status(400).json({ error: 'invalid_phone' });
  if (req.body?.consent !== true) return res.status(400).json({ error: 'consent_required' });

  try {
    const now = new Date();
    await (await mongo.collection('whatsapp_contacts')).updateOne(
      { phone },
      {
        $set: { phone, name, opted_in: true, consent_at: now, consent_source: 'owner_dashboard', updated_at: now },
        $setOnInsert: { _id: phone, created_at: now },
      },
      { upsert: true },
    );
    return res.status(201).json({ _id: phone, phone, name, opted_in: true, created_at: now });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.recipient_create_failed');
    return res.status(503).json({ error: 'recipient_save_failed' });
  }
});

router.delete('/recipients/:id', async (req, res) => {
  const phone = normalizePhone(req.params.id);
  if (!phone) return res.status(400).json({ error: 'invalid_phone' });
  try {
    const result = await (await mongo.collection('whatsapp_contacts')).updateOne(
      { phone, opted_in: true },
      { $set: { opted_in: false, opted_out_at: new Date(), updated_at: new Date() } },
    );
    if (!result.matchedCount) return res.status(404).json({ error: 'recipient_not_found' });
    return res.json({ ok: true });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.recipient_remove_failed');
    return res.status(503).json({ error: 'recipient_remove_failed' });
  }
});

router.post('/send', async (req, res) => {
  const { recipientIds, message } = req.body || {};
  if (!Array.isArray(recipientIds) || recipientIds.length === 0 || recipientIds.length > MAX_CAMPAIGN_RECIPIENTS) {
    return res.status(400).json({ error: 'invalid_recipient_count', maxRecipients: MAX_CAMPAIGN_RECIPIENTS });
  }
  const ids = recipientIds.map((id) => normalizePhone(id));
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length) {
    return res.status(400).json({ error: 'invalid_recipients' });
  }
  if (typeof message !== 'string' || !message.trim() || message.trim().length > MAX_CAMPAIGN_MESSAGE_LENGTH) {
    return res.status(400).json({ error: 'invalid_message', maxLength: MAX_CAMPAIGN_MESSAGE_LENGTH });
  }

  try {
    const contacts = await (await mongo.collection('whatsapp_contacts'))
      .find({ _id: { $in: ids }, opted_in: true }, { projection: { _id: 1, phone: 1, name: 1 } })
      .toArray();
    if (contacts.length !== ids.length) return res.status(400).json({ error: 'invalid_recipients' });

    const contactsById = new Map(contacts.map((contact) => [String(contact._id), contact]));
    const results = [];
    for (const id of ids) {
      const contact = contactsById.get(id);
      try {
        const result = await whatsapp.text(contact.phone, message.trim());
        results.push({ phone: contact.phone, name: contact.name, status: result.ok ? 'sent' : 'failed' });
      } catch (err) {
        logger.error({ err: err.name, code: err.code }, 'admin.campaign_recipient_send_failed');
        results.push({ phone: contact.phone, name: contact.name, status: 'failed' });
      }
    }

    const sent = results.filter((result) => result.status === 'sent').length;
    return res.json({ total: results.length, sent, failed: results.length - sent, results });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.campaign_send_failed');
    return res.status(503).json({ error: 'campaign_unavailable' });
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

router.get('/scheduled-messages', async (_req, res) => {
  try {
    return res.json(await records.listScheduledMessages('', 50));
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.scheduled_messages_read_failed');
    return res.status(503).json({ error: 'scheduled_messages_unavailable' });
  }
});

router.post('/scheduled-messages', async (req, res) => {
  const { recipientIds, message, sendAt } = req.body || {};
  if (!Array.isArray(recipientIds) || recipientIds.length === 0 || recipientIds.length > MAX_CAMPAIGN_RECIPIENTS) {
    return res.status(400).json({ error: 'invalid_recipient_count', maxRecipients: MAX_CAMPAIGN_RECIPIENTS });
  }
  const ids = recipientIds.map((id) => normalizePhone(id));
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length) {
    return res.status(400).json({ error: 'invalid_recipients' });
  }
  if (typeof message !== 'string' || !message.trim() || message.trim().length > MAX_CAMPAIGN_MESSAGE_LENGTH) {
    return res.status(400).json({ error: 'invalid_message', maxLength: MAX_CAMPAIGN_MESSAGE_LENGTH });
  }
  const sendAtDate = new Date(sendAt);
  if (!Number.isFinite(sendAtDate.getTime()) || sendAtDate.getTime() <= Date.now()) {
    return res.status(400).json({ error: 'invalid_send_at' });
  }
  try {
    const contacts = await (await mongo.collection('whatsapp_contacts'))
      .find({ _id: { $in: ids }, opted_in: true }, { projection: { _id: 1, phone: 1, name: 1 } })
      .toArray();
    if (contacts.length !== ids.length) return res.status(400).json({ error: 'invalid_recipients' });
    const scheduled = await records.createScheduledMessage({
      ownerPhone: config.ownerPhone || 'owner',
      recipientIds: ids,
      message: message.trim(),
      sendAt: sendAtDate,
    });
    return res.status(201).json(scheduled);
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.scheduled_message_create_failed');
    return res.status(503).json({ error: 'scheduled_message_save_failed' });
  }
});

router.delete('/scheduled-messages/:id', async (req, res) => {
  try {
    const cancelled = await records.cancelScheduledMessage('', req.params.id);
    if (!cancelled) return res.status(404).json({ error: 'scheduled_message_not_found' });
    return res.json({ ok: true });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.scheduled_message_cancel_failed');
    return res.status(503).json({ error: 'scheduled_message_cancel_failed' });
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
