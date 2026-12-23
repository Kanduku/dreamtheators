const crypto = require('crypto');
const express = require('express');
const config = require('../config');
const mongo = require('../services/mongo');
const records = require('../services/records');
const availability = require('../services/availability');
const bot = require('../services/bot');
const whatsapp = require('../services/whatsapp');
const customers = require('../services/customers');
const { logger } = require('../utils/logger');
const { maskPhone } = require('../utils/format');
const { redactSensitiveText } = require('../utils/privacy');
const { createRateLimit } = require('../middleware/rate-limit.middleware');

const router = express.Router();
const MAX_CAMPAIGN_RECIPIENTS = 25;
const MAX_CAMPAIGN_MESSAGE_LENGTH = 1000;
const WHATSAPP_SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

function normalizePhone(value) {
  if (typeof value !== 'string' || !/^\+?[\d\s().-]+$/.test(value.trim())) return null;
  const phone = value.replace(/\D/g, '');
  return /^\d{8,15}$/.test(phone) ? phone : null;
}

function normalizeSeparatedPhone(countryCode, localNumber) {
  if (typeof countryCode !== 'string' || typeof localNumber !== 'string') return null;
  if (!/^\+?[1-9]\d{0,2}$/.test(countryCode.trim()) || !/^\d{10}$/.test(localNumber)) return null;
  return `${countryCode.replace(/\D/g, '')}${localNumber}`;
}

function missingCountryCode(phone) {
  return /^\d{10}$/.test(phone);
}

function tokenMatches(candidate) {
  const expected = config.adminDashboardToken;
  if (!expected || typeof candidate !== 'string') return false;
  const actualBuffer = Buffer.from(candidate);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

// Keep the canonical customer projection aligned with legacy contact writes.
async function syncCustomerProjection(contact) {
  try {
    await customers.syncFromContact(contact);
  } catch (err) {
    logger.warn({ err: err.name }, 'admin.customer_projection_sync_failed');
  }
}

router.use(createRateLimit({ windowMs: 60_000, max: 120, name: 'admin' }));
router.use((req, res, next) => {
  if (!config.adminDashboardToken) return res.status(503).json({ error: 'dashboard_not_configured' });
  const authorization = req.get('authorization') || '';
  const match = authorization.match(/^Bearer (.+)$/i);
  const streamToken = req.path === '/stream' && typeof req.query?.token === 'string' ? req.query.token : '';
  const candidate = match ? match[1] : streamToken;
  if (!candidate || !tokenMatches(candidate)) return res.status(401).json({ error: 'unauthorized' });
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

router.get('/recipients', async (req, res) => {
  try {
    const tag = typeof req.query.tag === 'string' ? req.query.tag.trim().toLowerCase() : '';
    const optedInOnly = req.query.optedInOnly !== 'false';
    const filter = {};
    if (optedInOnly) filter.opted_in = true;
    if (tag) filter.tags = tag;
    const recipients = await (await mongo.collection('whatsapp_contacts'))
      .find(filter, { projection: { _id: 1, phone: 1, contact: 1, name: 1, tags: 1, opted_in: 1, created_at: 1, consent_at: 1, consent_source: 1, opted_out_at: 1 } })
      .sort({ created_at: -1 })
      .limit(1000)
      .toArray();
    return res.json(recipients);
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.recipients_read_failed');
    return res.status(503).json({ error: 'recipients_unavailable' });
  }
});

router.post('/recipients', async (req, res) => {
  const hasSeparatedPhone = req.body?.countryCode !== undefined || req.body?.localNumber !== undefined;
  const localContact = typeof req.body?.contact === 'string'
    ? req.body.contact.trim()
    : typeof req.body?.localNumber === 'string' ? req.body.localNumber.trim() : '';
  const phone = hasSeparatedPhone
    ? normalizeSeparatedPhone(req.body?.countryCode, req.body?.localNumber)
    : normalizePhone(req.body?.phone);
  const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 80) : '';
  const tags = records.normalizeTagList(req.body?.tags);
  if (!phone) return res.status(400).json({ error: 'invalid_phone' });
  if (missingCountryCode(phone)) return res.status(400).json({ error: 'country_code_required' });
  if (req.body?.contact !== undefined && normalizeSeparatedPhone('+91', localContact) !== phone) {
    return res.status(400).json({ error: 'invalid_phone' });
  }
  if (req.body?.consent !== true) return res.status(400).json({ error: 'consent_required' });

  try {
    const now = new Date();
    const collection = await mongo.collection('whatsapp_contacts');
    const existing = typeof collection.findOne === 'function' ? await collection.findOne({ phone }) : null;
    await collection.updateOne(
      { phone },
      {
        $set: { phone, ...(localContact && { contact: localContact }), name: name || existing?.name || '', tags, opted_in: true, consent_at: now, consent_source: 'owner_dashboard', opted_out_at: null, opt_out_source: null, updated_at: now },
        $setOnInsert: { _id: phone, created_at: now },
      },
      { upsert: true },
    );
    await syncCustomerProjection({
      phone,
      contact: localContact || existing?.contact || '',
      name: name || existing?.name || '',
      tags,
      opted_in: true,
      consent_source: 'owner_dashboard',
      updated_at: now,
    });
    await records.logAudit('contact_added', { phone, name, tags });
    return res.status(201).json({ _id: phone, phone, contact: localContact || existing?.contact || '', name: name || existing?.name || '', tags, opted_in: true, created_at: existing?.created_at || now });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.recipient_create_failed');
    return res.status(503).json({ error: 'recipient_save_failed' });
  }
});

router.post('/recipients/import', async (req, res) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!rows.length || rows.length > 1000) return res.status(400).json({ error: 'invalid_import_rows' });
  let imported = 0;
  let skipped = 0;
  try {
    const collection = await mongo.collection('whatsapp_contacts');
    for (const row of rows) {
      const phone = normalizePhone(row?.phone);
      const consent = row?.consent === true || String(row?.consent || '').toLowerCase() === 'true' || String(row?.consent || '') === '1';
      if (!phone || missingCountryCode(phone) || !consent) { skipped += 1; continue; }
      const existing = typeof collection.findOne === 'function' ? await collection.findOne({ phone }) : null;
      const now = new Date();
      await collection.updateOne(
        { phone },
        {
          $set: {
            phone,
            name: (typeof row?.name === 'string' ? row.name.trim().slice(0, 80) : '') || existing?.name || '',
            tags: records.normalizeTagList(row?.tags),
            opted_in: true,
            consent_at: now,
            consent_source: 'csv_import',
            opted_out_at: null,
            opt_out_source: null,
            updated_at: now,
          },
          $setOnInsert: { _id: phone, created_at: now },
        },
        { upsert: true },
      );
      await syncCustomerProjection({
        phone,
        name: (typeof row?.name === 'string' ? row.name.trim().slice(0, 80) : '') || existing?.name || '',
        tags: records.normalizeTagList(row?.tags),
        opted_in: true,
        consent_source: 'csv_import',
        updated_at: now,
      });
      imported += 1;
    }
    await records.logAudit('contacts_imported', { imported, skipped });
    return res.json({ imported, skipped });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.recipient_import_failed');
    return res.status(503).json({ error: 'recipient_import_failed' });
  }
});

router.get('/recipients/export', async (_req, res) => {
  try {
    const recipients = await (await mongo.collection('whatsapp_contacts')).find({}).sort({ created_at: -1 }).limit(5000).toArray();
    const header = ['phone', 'name', 'tags', 'opted_in', 'consent_at', 'consent_source', 'opted_out_at'];
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = [header.join(',')].concat(recipients.map((r) => [r.phone, r.name || '', (r.tags || []).join('|'), r.opted_in ? 'true' : 'false', r.consent_at ? new Date(r.consent_at).toISOString() : '', r.consent_source || '', r.opted_out_at ? new Date(r.opted_out_at).toISOString() : ''].map(esc).join(',')));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="contacts.csv"');
    return res.send(rows.join('\n'));
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.recipients_export_failed');
    return res.status(503).json({ error: 'recipients_export_failed' });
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
    await syncCustomerProjection({ phone, opted_in: false, consent_source: 'owner_dashboard', opted_out_at: new Date() });
    return res.json({ ok: true });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.recipient_remove_failed');
    return res.status(503).json({ error: 'recipient_remove_failed' });
  }
});

router.post('/send', async (req, res) => {
  const { recipientIds, message, kind = 'text', media, template, confirm } = req.body || {};
  if (confirm !== true) return res.status(400).json({ error: 'confirmation_required' });
  if (!Array.isArray(recipientIds) || recipientIds.length === 0 || recipientIds.length > MAX_CAMPAIGN_RECIPIENTS) {
    return res.status(400).json({ error: 'invalid_recipient_count', maxRecipients: MAX_CAMPAIGN_RECIPIENTS });
  }
  const ids = recipientIds.map((id) => normalizePhone(id));
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length) {
    return res.status(400).json({ error: 'invalid_recipients' });
  }
  const safeKind = ['text', 'media', 'template'].includes(String(kind)) ? String(kind) : 'text';
  const text = typeof message === 'string' ? message.trim() : '';
  if (safeKind === 'text' && (!text || text.length > MAX_CAMPAIGN_MESSAGE_LENGTH)) {
    return res.status(400).json({ error: 'invalid_message', maxLength: MAX_CAMPAIGN_MESSAGE_LENGTH });
  }
  if (safeKind === 'media' && (!media || typeof media.link !== 'string' || !/^https?:\/\//i.test(media.link))) {
    return res.status(400).json({ error: 'invalid_media' });
  }
  if (safeKind === 'template' && (!template || typeof template.name !== 'string' || !template.name.trim())) {
    return res.status(400).json({ error: 'invalid_template' });
  }

  try {
    const contacts = await (await mongo.collection('whatsapp_contacts'))
      .find({ _id: { $in: ids }, opted_in: true }, { projection: { _id: 1, phone: 1, name: 1 } })
      .toArray();
    if (contacts.length !== ids.length) return res.status(400).json({ error: 'invalid_recipients' });
    if (contacts.some((contact) => missingCountryCode(String(contact.phone || '')))) {
      return res.status(400).json({ error: 'recipient_country_code_required' });
    }

    const contactsById = new Map(contacts.map((contact) => [String(contact._id), contact]));
    const results = [];
    for (const id of ids) {
      const contact = contactsById.get(id);
      try {
        const personalized = records.renderTemplateMessage(text, contact);
        let result;
        if (safeKind === 'template') {
          result = await whatsapp.template(contact.phone, template.name.trim(), template.languageCode || undefined, Array.isArray(template.components) ? template.components : undefined);
        } else if (safeKind === 'media') {
          result = await whatsapp.media(contact.phone, { type: media.type || 'image', link: media.link, caption: records.renderTemplateMessage(media.caption || text, contact), filename: media.filename });
        } else {
          result = await whatsapp.text(contact.phone, personalized);
        }
        results.push({ phone: contact.phone, name: contact.name, status: result.ok ? 'sent' : 'failed', reason: result.ok ? null : whatsapp.failureReason(result) });
      } catch (err) {
        logger.error({ err: err.name, code: err.code }, 'admin.campaign_recipient_send_failed');
        results.push({ phone: contact.phone, name: contact.name, status: 'failed', reason: err.message });
      }
      if (ids.length > 1) await new Promise((resolve) => setTimeout(resolve, 250));
    }

    const sent = results.filter((result) => result.status === 'sent').length;
    await records.logAudit('campaign_sent', { kind: safeKind, total: results.length, sent, failed: results.length - sent });
    void require('../services/event-emitter').emit('campaign.sent', {
      campaign_id: `CMP-${Date.now()}-${results.length}`,
      sent,
      failed: results.length - sent,
    }, { correlationId: req.correlationId, actor: 'owner_dashboard', source: 'admin' });
    return res.json({ total: results.length, sent, failed: results.length - sent, results });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.campaign_send_failed');
    return res.status(503).json({ error: 'campaign_unavailable' });
  }
});

router.get('/campaigns', async (_req, res) => {
  try {
    const campaigns = await (await mongo.collection('whatsapp_campaigns'))
      .find({}, { projection: { _id: 1, message: 1, recipients: 1, status: 1, scheduled_at: 1, time_zone: 1, created_at: 1, delivered_at: 1 } })
      .sort({ created_at: -1 })
      .limit(100)
      .toArray();
    return res.json(campaigns);
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.campaigns_read_failed');
    return res.status(503).json({ error: 'campaigns_unavailable' });
  }
});

router.post('/campaigns', async (req, res) => {
  const { recipientIds, message, scheduledAt } = req.body || {};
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
    const schedule = await availability.getSchedule();
    const dueAt = availability.localDateTimeToUtc(scheduledAt, schedule.timezone);
    if (!dueAt || dueAt.getTime() < Date.now() + 60 * 1000) {
      return res.status(400).json({ error: 'scheduled_time_too_soon' });
    }
    if (dueAt.getTime() > Date.now() + 365 * 24 * 60 * 60 * 1000) {
      return res.status(400).json({ error: 'scheduled_time_too_far' });
    }

    const contacts = await (await mongo.collection('whatsapp_contacts'))
      .find({ _id: { $in: ids }, opted_in: true }, { projection: { _id: 1, phone: 1, name: 1 } })
      .toArray();
    if (contacts.length !== ids.length) return res.status(400).json({ error: 'invalid_recipients' });
    if (contacts.some((contact) => missingCountryCode(String(contact.phone || '')))) {
      return res.status(400).json({ error: 'recipient_country_code_required' });
    }

    const contactsById = new Map(contacts.map((contact) => [String(contact._id), contact]));
    const now = new Date();
    const campaign = {
      _id: crypto.randomUUID(),
      message: message.trim(),
      recipients: ids.map((id) => {
        const contact = contactsById.get(id);
        return { phone: contact.phone, name: contact.name || '', status: 'pending' };
      }),
      status: 'pending',
      scheduled_at: dueAt,
      time_zone: schedule.timezone,
      attempts: 0,
      created_at: now,
      updated_at: now,
    };
    await (await mongo.collection('whatsapp_campaigns')).insertOne(campaign);
    return res.status(201).json(campaign);
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.campaign_schedule_failed');
    return res.status(503).json({ error: 'campaign_schedule_failed' });
  }
});

router.delete('/campaigns/:id', async (req, res) => {
  try {
    const result = await (await mongo.collection('whatsapp_campaigns')).updateOne(
      { _id: req.params.id, status: 'pending' },
      { $set: { status: 'cancelled', cancelled_at: new Date(), updated_at: new Date() } },
    );
    if (!result.matchedCount) return res.status(409).json({ error: 'campaign_not_cancellable' });
    return res.json({ ok: true });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.campaign_cancel_failed');
    return res.status(503).json({ error: 'campaign_cancel_failed' });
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

router.get('/handoffs/:phone/conversation', async (req, res) => {
  const phone = normalizePhone(req.params.phone);
  if (!phone) return res.status(400).json({ error: 'invalid_phone' });
  try {
    const handoff = await (await mongo.collection('human_handoffs')).findOne({ _id: phone, status: 'active' });
    if (!handoff) return res.status(404).json({ error: 'handoff_not_found' });
    const rows = await records.recentConversation(phone, 20);
    const lastCustomerMessage = rows.find((row) => row.role === 'user');
    const lastCustomerAt = lastCustomerMessage?.created_at ? new Date(lastCustomerMessage.created_at) : null;
    const windowExpiresAt = lastCustomerAt && Number.isFinite(lastCustomerAt.getTime())
      ? new Date(lastCustomerAt.getTime() + WHATSAPP_SERVICE_WINDOW_MS)
      : null;
    return res.json({
      phone,
      reason: handoff.reason || 'Customer asked for a person',
      service_window_open: Boolean(windowExpiresAt && windowExpiresAt.getTime() > Date.now()),
      service_window_expires_at: windowExpiresAt,
      messages: rows.reverse().map((row) => ({
        role: row.role,
        speaker: row.speaker || (row.role === 'assistant' ? 'bot' : 'customer'),
        source: row.source || 'text',
        text: redactSensitiveText(row.text || '').slice(0, 900),
        created_at: row.created_at,
      })),
    });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.handoff_conversation_read_failed');
    return res.status(503).json({ error: 'handoff_conversation_unavailable' });
  }
});

router.post('/handoffs/:phone/reply', async (req, res) => {
  const phone = normalizePhone(req.params.phone);
  if (!phone) return res.status(400).json({ error: 'invalid_phone' });
  const text = redactSensitiveText(typeof req.body?.text === 'string' ? req.body.text : '').trim();
  if (!text || text.length > MAX_CAMPAIGN_MESSAGE_LENGTH) return res.status(400).json({ error: 'invalid_reply' });
  try {
    const handoff = await (await mongo.collection('human_handoffs')).findOne({ _id: phone, status: 'active' });
    if (!handoff) return res.status(404).json({ error: 'handoff_not_found' });
    const recent = await records.recentConversation(phone, 100);
    const lastCustomerMessage = recent.find((row) => row.role === 'user');
    const lastCustomerAt = lastCustomerMessage?.created_at ? new Date(lastCustomerMessage.created_at).getTime() : NaN;
    if (!Number.isFinite(lastCustomerAt) || Date.now() - lastCustomerAt < 0 || Date.now() - lastCustomerAt >= WHATSAPP_SERVICE_WINDOW_MS) {
      return res.status(409).json({ error: 'service_window_closed' });
    }

    const result = await whatsapp.text(phone, text);
    if (!result.ok) {
      logger.warn({ phone: maskPhone(phone), status: result.results?.find((item) => !item.ok)?.status }, 'admin.handoff_reply_send_failed');
      return res.status(502).json({ error: 'whatsapp_send_failed' });
    }

    const message = {
      role: 'assistant',
      speaker: 'owner',
      source: 'owner_dashboard',
      text,
      created_at: new Date(),
      message_id: result.waMessageIds?.[0] || null,
    };
    try {
      const recorded = await records.recordConversation(phone, 'assistant', text, {
        messageId: message.message_id,
        speaker: 'owner',
        source: 'owner_dashboard',
      });
      if (!recorded) throw new Error('conversation_record_rejected');
    } catch (err) {
      logger.error({ err: err.name, code: err.code, phone: maskPhone(phone) }, 'admin.handoff_reply_sent_but_not_recorded');
      return res.status(202).json({ ok: true, recorded: false, message });
    }
    try {
      await records.logAudit('owner_customer_reply_sent', { phone, message_id: message.message_id || undefined });
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'admin.handoff_reply_audit_failed');
    }
    return res.json({ ok: true, recorded: true, message });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.handoff_reply_failed');
    return res.status(503).json({ error: 'handoff_reply_failed' });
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
    return res.json(await records.listScheduledMessages('', 100));
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.scheduled_messages_read_failed');
    return res.status(503).json({ error: 'scheduled_messages_unavailable' });
  }
});

router.post('/scheduled-messages', async (req, res) => {
  const { recipientIds, message, sendAt, name, templateName, kind = 'text', media, template, recurrence, timezone, confirm } = req.body || {};
  if (confirm !== true) return res.status(400).json({ error: 'confirmation_required' });
  if (!Array.isArray(recipientIds) || recipientIds.length === 0 || recipientIds.length > MAX_CAMPAIGN_RECIPIENTS) {
    return res.status(400).json({ error: 'invalid_recipient_count', maxRecipients: MAX_CAMPAIGN_RECIPIENTS });
  }
  const ids = recipientIds.map((id) => normalizePhone(id));
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length) {
    return res.status(400).json({ error: 'invalid_recipients' });
  }
  const safeKind = ['text', 'media', 'template'].includes(String(kind)) ? String(kind) : 'text';
  const text = typeof message === 'string' ? message.trim() : '';
  if (safeKind === 'text' && (!text || text.length > MAX_CAMPAIGN_MESSAGE_LENGTH)) {
    return res.status(400).json({ error: 'invalid_message', maxLength: MAX_CAMPAIGN_MESSAGE_LENGTH });
  }
  if (safeKind === 'media' && (!media || typeof media.link !== 'string' || !/^https?:\/\//i.test(media.link))) {
    return res.status(400).json({ error: 'invalid_media' });
  }
  if (safeKind === 'template' && (!template || typeof template.name !== 'string' || !template.name.trim())) {
    return res.status(400).json({ error: 'invalid_template' });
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
      message: text,
      sendAt: sendAtDate,
      name,
      templateName,
      kind: safeKind,
      media,
      template,
      recurrence,
      timezone: timezone || (await availability.getSchedule()).timezone,
    });
    await records.logAudit('scheduled_message_created', { id: scheduled._id, sendAt: scheduled.send_at, recipients: ids.length, recurrence: scheduled.recurrence?.kind || 'none', kind: safeKind });
    return res.status(201).json(scheduled);
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.scheduled_message_create_failed');
    return res.status(503).json({ error: 'scheduled_message_save_failed', message: err.message });
  }
});

router.delete('/scheduled-messages/:id', async (req, res) => {
  try {
    const cancelled = await records.cancelScheduledMessage('', req.params.id);
    if (!cancelled) return res.status(404).json({ error: 'scheduled_message_not_found' });
    await records.logAudit('scheduled_message_cancelled', { id: req.params.id });
    return res.json({ ok: true });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.scheduled_message_cancel_failed');
    return res.status(503).json({ error: 'scheduled_message_cancel_failed' });
  }
});

router.post('/scheduled-messages/:id/pause', async (req, res) => {
  try {
    const ok = await records.pauseScheduledMessage('', req.params.id);
    if (!ok) return res.status(404).json({ error: 'scheduled_message_not_found' });
    await records.logAudit('scheduled_message_paused', { id: req.params.id });
    return res.json({ ok: true });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.scheduled_message_pause_failed');
    return res.status(503).json({ error: 'scheduled_message_pause_failed' });
  }
});

router.post('/scheduled-messages/:id/resume', async (req, res) => {
  try {
    const ok = await records.resumeScheduledMessage('', req.params.id);
    if (!ok) return res.status(404).json({ error: 'scheduled_message_not_found' });
    await records.logAudit('scheduled_message_resumed', { id: req.params.id });
    return res.json({ ok: true });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.scheduled_message_resume_failed');
    return res.status(503).json({ error: 'scheduled_message_resume_failed' });
  }
});

router.post('/scheduled-messages/:id/retry-failed', async (req, res) => {
  try {
    const updated = await records.retryFailedScheduledMessage('', req.params.id);
    if (!updated) return res.status(404).json({ error: 'scheduled_message_not_found' });
    await records.logAudit('scheduled_message_retry_failed', { id: req.params.id });
    return res.json(updated.value || updated);
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.scheduled_message_retry_failed');
    return res.status(503).json({ error: 'scheduled_message_retry_failed' });
  }
});

router.get('/scheduled-messages/export', async (_req, res) => {
  try {
    const items = await records.listScheduledMessages('', 500);
    const header = ['id', 'name', 'kind', 'status', 'send_at', 'recurrence', 'recipients', 'sent', 'failed', 'skipped', 'last_error'];
    const esc = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    const rows = [header.join(',')].concat(items.map((item) => {
      const results = Array.isArray(item.results) ? item.results : [];
      return [
        item._id,
        item.name || '',
        item.kind || 'text',
        item.status || '',
        item.send_at ? new Date(item.send_at).toISOString() : '',
        item.recurrence?.kind || 'none',
        (item.recipient_ids || []).length,
        results.filter((r) => r.status === 'sent').length,
        results.filter((r) => r.status === 'failed').length,
        results.filter((r) => r.status === 'skipped').length,
        item.last_error || '',
      ].map(esc).join(',');
    }));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="scheduled-messages.csv"');
    return res.send(rows.join('\n'));
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.scheduled_messages_export_failed');
    return res.status(503).json({ error: 'scheduled_messages_export_failed' });
  }
});

router.get('/templates', async (_req, res) => {
  try { return res.json(await records.listMessageTemplates(200)); }
  catch (err) { logger.error({ err: err.name, code: err.code }, 'admin.templates_read_failed'); return res.status(503).json({ error: 'templates_unavailable' }); }
});

router.post('/templates', async (req, res) => {
  try {
    const template = await records.saveMessageTemplate({ name: req.body?.name, message: req.body?.message });
    await records.logAudit('template_saved', { id: template._id, name: template.name });
    return res.status(201).json(template);
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.template_save_failed');
    return res.status(400).json({ error: 'template_save_failed', message: err.message });
  }
});

router.delete('/templates/:id', async (req, res) => {
  try {
    const ok = await records.deleteMessageTemplate(req.params.id);
    if (!ok) return res.status(404).json({ error: 'template_not_found' });
    await records.logAudit('template_deleted', { id: req.params.id });
    return res.json({ ok: true });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'admin.template_delete_failed');
    return res.status(503).json({ error: 'template_delete_failed' });
  }
});

router.get('/audit-logs', async (_req, res) => {
  try { return res.json(await records.listAuditLogs(100)); }
  catch (err) { logger.error({ err: err.name, code: err.code }, 'admin.audit_logs_read_failed'); return res.status(503).json({ error: 'audit_logs_unavailable' }); }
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

// Phase 1 — Data Foundation routes (inherit bearer auth + Mongo guard above)
router.use(require('./admin/data.routes'));
// Phase 2 — Event & Automation Foundation routes
router.use(require('./admin/automation.routes'));
// Phase 3 — AI Intelligence routes
router.use(require('./admin/ai.routes'));
// Phase 4 — Dashboard Upgrade routes
router.get('/stream', (req, res) => require('../services/realtime.service').stream(req, res, { role: 'owner' }));
router.use(require('./admin/dashboard.routes'));
// Phase 5 — Advanced Intelligence routes
router.use(require('./admin/analytics.routes'));

module.exports = router;
