const { createHash, randomBytes } = require('crypto');
const mongo = require('./mongo');
const { redactSensitiveText } = require('../utils/privacy');
const { maskPhone } = require('../utils/format');

function requireMongo() {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required for this request');
}

function createId(prefix) {
  return `${prefix}-${randomBytes(4).toString('hex').toUpperCase()}`;
}

async function saveItem(phone, text, kind = 'note') {
  requireMongo();
  const content = redactSensitiveText(text).trim().slice(0, 900);
  if (!content) throw new Error('A non-empty note or task is required');
  const now = new Date();
  const record = {
    _id: createId(kind === 'task' ? 'TASK' : 'NOTE'),
    phone: String(phone),
    kind: kind === 'task' ? 'task' : 'note',
    text: content,
    status: kind === 'task' ? 'open' : 'saved',
    created_at: now,
    updated_at: now,
  };
  await (await mongo.collection('saved_items')).insertOne(record);
  return record;
}

async function listItems(phone, kind, limit = 5) {
  requireMongo();
  const filter = { phone: String(phone) };
  if (kind) filter.kind = kind;
  if (kind === 'task') filter.status = 'open';
  return (await mongo.collection('saved_items'))
    .find(filter, { projection: { _id: 1, kind: 1, text: 1, status: 1, created_at: 1 } })
    .sort({ created_at: -1 })
    .limit(Math.min(10, Math.max(1, Number(limit) || 5)))
    .toArray();
}

async function findItem(phone, id) {
  requireMongo();
  return (await mongo.collection('saved_items')).findOne(
    { _id: String(id), phone: String(phone) },
    { projection: { _id: 1, kind: 1, text: 1, status: 1 } },
  );
}

async function markTaskDone(phone, id) {
  requireMongo();
  const result = await (await mongo.collection('saved_items')).updateOne(
    { _id: String(id), phone: String(phone), kind: 'task', status: 'open' },
    { $set: { status: 'done', updated_at: new Date() } },
  );
  return result.matchedCount > 0;
}

async function deleteItem(phone, id) {
  requireMongo();
  const result = await (await mongo.collection('saved_items')).deleteOne({ _id: String(id), phone: String(phone) });
  return result.deletedCount > 0;
}

async function savePreference(phone, value) {
  requireMongo();
  const preference = redactSensitiveText(value).trim().slice(0, 300);
  if (!preference) throw new Error('A non-empty preference is required');
  const now = new Date();
  await (await mongo.collection('user_preferences')).updateOne(
    { _id: String(phone) },
    { $addToSet: { preferences: preference }, $set: { updated_at: now }, $setOnInsert: { created_at: now } },
    { upsert: true },
  );
  return preference;
}

async function getPreferences(phone) {
  requireMongo();
  const record = await (await mongo.collection('user_preferences')).findOne(
    { _id: String(phone) },
    { projection: { preferences: 1 } },
  );
  return Array.isArray(record?.preferences) ? record.preferences : [];
}

async function recordConversation(phone, role, text, options = {}) {
  if (!mongo.isEnabled()) return false;
  const content = redactSensitiveText(text).trim().slice(0, 900);
  if (!content) return false;
  const createdAt = new Date();
  const normalizedRole = role === 'assistant' ? 'assistant' : 'user';
  const row = {
    phone: String(phone),
    role: normalizedRole,
    speaker: options.speaker || (normalizedRole === 'assistant' ? 'bot' : 'customer'),
    source: options.source || 'text',
    text: content,
    created_at: createdAt,
    ...(options.messageId && { message_id: String(options.messageId) }),
    ...(options.turnId && { turn_id: String(options.turnId) }),
  };
  try {
    await (await mongo.collection('conversation_messages')).insertOne(row);
  } catch (err) {
    if (err.code === 11000 && options.messageId) return false;
    throw err;
  }
  const emitter = require('./event-emitter');
  const safePhone = String(phone || '').replace(/\D/g, '');
  if (/^\d{8,15}$/.test(safePhone)) {
    void emitter.emit(
      normalizedRole === 'assistant' ? 'message.sent' : 'message.received',
      normalizedRole === 'assistant'
        ? { phone: safePhone, kind: row.speaker }
        : { phone: safePhone, intent: 'freeform' },
      { idempotencyKey: `conversation:${safePhone}:${options.messageId || row.turn_id || createdAt.getTime()}`, source: 'records' },
    );
  }
  return true;
}

async function recentConversation(phone, limit = 8) {
  requireMongo();
  return (await mongo.collection('conversation_messages'))
    .find({ phone: String(phone) }, { projection: { role: 1, speaker: 1, source: 1, text: 1, created_at: 1, message_id: 1, turn_id: 1 } })
    .sort({ created_at: -1, _id: -1 })
    .limit(Math.min(100, Math.max(1, Number(limit) || 8)))
    .toArray();
}

async function findOrder(phone, id) {
  requireMongo();
  const record = await (await mongo.collection('orders')).findOne({
    $and: [
      { $or: [{ _id: String(id) }, { order_id: String(id) }] },
      { $or: [{ phone: String(phone) }, { customer_phone: String(phone) }] },
    ],
  }, { projection: { _id: 1, order_id: 1, status: 1, updated_at: 1 } });
  return record || null;
}

async function findBooking(phone, id) {
  requireMongo();
  return (await mongo.collection('bookings')).findOne(
    { _id: String(id), phone: String(phone) },
    { projection: { _id: 1, status: 1, service: 1, preferred_date_time: 1, updated_at: 1 } },
  );
}

async function getBookingById(id) {
  requireMongo();
  return (await mongo.collection('bookings')).findOne(
    { _id: String(id) },
    { projection: { _id: 1, phone: 1, name: 1, service: 1, preferred_date_time: 1, status: 1 } },
  );
}

async function setBookingStatus(id, status, allowedFrom) {
  requireMongo();
  const booking = await (await mongo.collection('bookings')).findOne({ _id: String(id) });
  const result = await (await mongo.collection('bookings')).updateOne(
    { _id: String(id), status: { $in: allowedFrom } },
    { $set: { status: String(status), updated_at: new Date() } },
  );
  if (result.matchedCount && ['confirmed', 'cancelled'].includes(String(status))) {
    const phone = String(booking?.phone || '').replace(/\D/g, '');
    if (/^\d{8,15}$/.test(phone)) {
      void require('./event-emitter').emit(
        status === 'confirmed' ? 'booking.confirmed' : 'booking.cancelled',
        { phone, booking_id: String(id) },
        { idempotencyKey: `booking:${status}:${id}`, source: 'records' },
      );
    }
  }
  return result.matchedCount > 0;
}

async function createBookingRequest({
  id, phone, name, contact, service, preferredDateTime, preferredDateTimeAt, timeZone,
  slotStates = {}, slotHistory = [], constraints = {},
}) {
  requireMongo();
  const safeSlotStates = Object.fromEntries(Object.entries(slotStates && typeof slotStates === 'object' && !Array.isArray(slotStates) ? slotStates : {})
    .filter(([slot, state]) => ['service', 'date', 'time'].includes(slot) && state && typeof state === 'object')
    .map(([slot, state]) => [slot, {
      value: redactSensitiveText(String(state.value || '')).trim().slice(0, 300),
      certainty: ['missing', 'tentative', 'confirmed'].includes(state.certainty) ? state.certainty : 'tentative',
      source: 'customer',
    }]));
  const safeSlotHistory = (Array.isArray(slotHistory) ? slotHistory : []).slice(-12)
    .filter((item) => item && ['service', 'date', 'time'].includes(item.slot))
    .map((item) => ({
      slot: item.slot,
      from: redactSensitiveText(String(item.from || '')).slice(0, 300),
      to: redactSensitiveText(String(item.to || '')).slice(0, 300),
      at: Number.isFinite(Date.parse(item.at)) ? new Date(item.at) : new Date(),
    }));
  const weekdays = new Set(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']);
  const safeConstraints = {
    ...(Array.isArray(constraints?.dateRange) ? { dateRange: constraints.dateRange.slice(0, 2).map((value) => String(value).slice(0, 40)) } : {}),
    ...(Array.isArray(constraints?.timeRange) ? { timeRange: constraints.timeRange.slice(0, 2).map((value) => String(value).slice(0, 20)) } : {}),
    ...(typeof constraints?.timeWindow === 'string' ? { timeWindow: constraints.timeWindow.slice(0, 40) } : {}),
    ...(Array.isArray(constraints?.excludedWeekdays) ? { excludedWeekdays: constraints.excludedWeekdays.filter((day) => weekdays.has(day)).slice(0, 7) } : {}),
  };
  const now = new Date();
  const record = {
    _id: String(id || createId('BKG')),
    phone: String(phone),
    name: redactSensitiveText(name).trim().slice(0, 80),
    contact: redactSensitiveText(contact).trim().slice(0, 120),
    service: redactSensitiveText(service).trim().slice(0, 300),
    preferred_date_time: redactSensitiveText(preferredDateTime).trim().slice(0, 300),
    preferred_date_time_at: preferredDateTimeAt ? new Date(preferredDateTimeAt) : null,
    time_zone: String(timeZone || '').slice(0, 80) || null,
    slot_states: safeSlotStates,
    slot_history: safeSlotHistory,
    time_constraints: safeConstraints,
    status: 'pending_owner_confirmation',
    created_at: now,
    updated_at: now,
  };
  await (await mongo.collection('bookings')).updateOne(
    { _id: record._id },
    { $setOnInsert: record },
    { upsert: true },
  );
  void require('./event-emitter').emit('booking.requested', {
    phone: record.phone,
    booking_id: record._id,
    service: record.service || undefined,
    preferred_date_time: record.preferred_date_time || undefined,
    preferred_date_time_at: record.preferred_date_time_at || undefined,
    time_zone: record.time_zone || undefined,
    slot_states: record.slot_states,
    time_constraints: record.time_constraints,
  }, { idempotencyKey: `booking:requested:${record._id}`, source: 'records' });
  return record;
}

async function createExpense({ ownerPhone, amount, currency = null, description, spentAt = null }) {
  requireMongo();
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) throw new Error('Expense amount must be positive');
  const memo = redactSensitiveText(description).trim().slice(0, 300);
  if (!memo) throw new Error('Expense description is required');
  const code = /^[A-Z]{3}$/.test(String(currency || '').toUpperCase()) ? String(currency).toUpperCase() : null;
  const occurredAt = spentAt instanceof Date && Number.isFinite(spentAt.getTime()) ? spentAt : null;
  const now = new Date();
  const record = {
    _id: createId('EXP'),
    owner_phone: String(ownerPhone),
    amount: Math.round(numericAmount * 100) / 100,
    currency: code,
    description: memo,
    spent_at: occurredAt,
    created_at: now,
    updated_at: now,
  };
  await (await mongo.collection('admin_expenses')).insertOne(record);
  const ownerDigits = String(record.owner_phone || '').replace(/\D/g, '');
  void require('./event-emitter').emit('expense.recorded', {
    expense_id: record._id,
    amount: record.amount,
    currency: record.currency,
    owner_phone: /^\d{8,15}$/.test(ownerDigits) ? ownerDigits : undefined,
  }, { idempotencyKey: `expense:${record._id}`, source: 'records' });
  return record;
}

async function listExpenses(ownerPhone, limit = 10) {
  requireMongo();
  return (await mongo.collection('admin_expenses'))
    .find({ owner_phone: String(ownerPhone) })
    .sort({ created_at: -1 })
    .limit(Math.min(50, Math.max(1, Number(limit) || 10)))
    .toArray();
}

async function createReminder({ ownerPhone, text, dueAt }) {
  requireMongo();
  const reminderText = redactSensitiveText(text).trim().slice(0, 300);
  const due = dueAt instanceof Date ? dueAt : new Date(dueAt);
  if (!reminderText) throw new Error('Reminder text is required');
  if (!Number.isFinite(due.getTime()) || due.getTime() <= Date.now()) throw new Error('Reminder time must be in the future');
  const now = new Date();
  const reminder = {
    _id: createId('REM'),
    owner_phone: String(ownerPhone),
    text: reminderText,
    due_at: due,
    status: 'pending',
    attempts: 0,
    created_at: now,
    updated_at: now,
  };
  await (await mongo.collection('admin_reminders')).insertOne(reminder);
  return reminder;
}

async function listReminders(ownerPhone, limit = 10, status = 'pending') {
  requireMongo();
  return (await mongo.collection('admin_reminders'))
    .find({ owner_phone: String(ownerPhone), status })
    .sort({ due_at: 1 })
    .limit(Math.min(50, Math.max(1, Number(limit) || 10)))
    .toArray();
}

async function cancelReminder(ownerPhone, id) {
  requireMongo();
  const result = await (await mongo.collection('admin_reminders')).updateOne(
    { _id: String(id), owner_phone: String(ownerPhone), status: 'pending' },
    { $set: { status: 'cancelled', updated_at: new Date() } },
  );
  return result.matchedCount > 0;
}

function normalizeTagList(tags) {
  const values = Array.isArray(tags) ? tags : String(tags || '').split(',');
  return [...new Set(values.map((tag) => String(tag || '').trim().toLowerCase()).filter(Boolean))].slice(0, 10);
}

function renderTemplateMessage(text, contact = {}) {
  return String(text || '').replace(/\{\{\s*(name|phone)\s*\}\}/gi, (_match, key) => {
    if (key.toLowerCase() === 'name') return contact.name || 'there';
    if (key.toLowerCase() === 'phone') return contact.phone || '';
    return '';
  });
}

function computeNextRun(sendAt, recurrence) {
  const kind = String(recurrence?.kind || 'none').toLowerCase();
  if (!['daily', 'weekly', 'monthly'].includes(kind)) return null;
  const base = sendAt instanceof Date ? new Date(sendAt) : new Date(sendAt);
  if (!Number.isFinite(base.getTime())) return null;
  const next = new Date(base);
  if (kind === 'daily') next.setDate(next.getDate() + 1);
  if (kind === 'weekly') next.setDate(next.getDate() + 7);
  if (kind === 'monthly') next.setMonth(next.getMonth() + 1);
  const until = recurrence?.until ? new Date(recurrence.until) : null;
  if (until && Number.isFinite(until.getTime()) && next > until) return null;
  return next;
}

async function createScheduledMessage({ ownerPhone, recipientIds, message, sendAt, name = '', templateName = '', kind = 'text', media = null, template = null, recurrence = null, timezone = '' }) {
  requireMongo();
  const ids = Array.isArray(recipientIds) ? [...new Set(recipientIds.map((id) => String(id).replace(/\D/g, '')).filter(Boolean))] : [];
  if (!ids.length) throw new Error('At least one recipient is required');
  if (ids.length > 25) throw new Error('A maximum of 25 recipients is allowed');
  const text = redactSensitiveText(message).trim().slice(0, 1000);
  const safeKind = ['text', 'media', 'template'].includes(String(kind)) ? String(kind) : 'text';
  if (safeKind === 'text' && !text) throw new Error('Message is required');
  if (safeKind === 'media' && (!media || typeof media.link !== 'string' || !/^https?:\/\//i.test(media.link))) throw new Error('A valid media URL is required');
  if (safeKind === 'template' && (!template || !template.name)) throw new Error('Template name is required');
  const due = sendAt instanceof Date ? sendAt : new Date(sendAt);
  if (!Number.isFinite(due.getTime()) || due.getTime() <= Date.now()) throw new Error('Scheduled time must be in the future');
  const recKind = String(recurrence?.kind || 'none').toLowerCase();
  const safeRecurrence = ['daily', 'weekly', 'monthly'].includes(recKind)
    ? { kind: recKind, until: recurrence?.until ? new Date(recurrence.until) : null }
    : { kind: 'none' };
  const now = new Date();
  const record = {
    _id: createId('SCH'),
    owner_phone: String(ownerPhone || ''),
    recipient_ids: ids,
    name: redactSensitiveText(name).trim().slice(0, 80),
    template_name: redactSensitiveText(templateName).trim().slice(0, 80),
    kind: safeKind,
    message: text,
    media: safeKind === 'media' ? {
      type: ['image', 'document', 'video', 'audio'].includes(media.type) ? media.type : 'image',
      link: String(media.link).trim().slice(0, 1000),
      caption: redactSensitiveText(media.caption || text).trim().slice(0, 1000),
      filename: redactSensitiveText(media.filename || '').trim().slice(0, 255),
    } : null,
    template: safeKind === 'template' ? {
      name: String(template.name).trim().slice(0, 128),
      languageCode: String(template.languageCode || '').trim().slice(0, 32),
      components: Array.isArray(template.components) ? template.components.slice(0, 20) : [],
    } : null,
    recurrence: safeRecurrence,
    timezone: String(timezone || '').trim().slice(0, 80),
    send_at: due,
    status: 'pending',
    attempts: 0,
    runs: 0,
    created_at: now,
    updated_at: now,
  };
  await (await mongo.collection('scheduled_messages')).insertOne(record);
  return record;
}

async function listScheduledMessages(ownerPhone, limit = 20) {
  requireMongo();
  const filter = {};
  if (ownerPhone) filter.owner_phone = String(ownerPhone);
  return (await mongo.collection('scheduled_messages'))
    .find(filter)
    .sort({ send_at: -1 })
    .limit(Math.min(100, Math.max(1, Number(limit) || 20)))
    .toArray();
}

async function cancelScheduledMessage(ownerPhone, id) {
  requireMongo();
  const filter = { _id: String(id), status: { $in: ['pending', 'processing', 'paused'] } };
  if (ownerPhone) filter.owner_phone = String(ownerPhone);
  const result = await (await mongo.collection('scheduled_messages')).updateOne(
    filter,
    { $set: { status: 'cancelled', updated_at: new Date() } },
  );
  return result.matchedCount > 0;
}

async function retryFailedScheduledMessage(ownerPhone, id) {
  requireMongo();
  const filter = { _id: String(id) };
  if (ownerPhone) filter.owner_phone = String(ownerPhone);
  const existing = await (await mongo.collection('scheduled_messages')).findOne(filter);
  if (!existing) return null;
  const failedIds = (Array.isArray(existing.results) ? existing.results : []).filter((r) => r.status === 'failed').map((r) => String(r.id));
  if (!failedIds.length) return existing;
  const result = await (await mongo.collection('scheduled_messages')).findOneAndUpdate(
    { ...filter, status: { $in: ['sent', 'dead', 'partial'] } },
    { $set: { status: 'pending', recipient_ids: failedIds, send_at: new Date(), attempts: 0, updated_at: new Date() }, $unset: { processing_at: '' } },
    { returnDocument: 'after' },
  );
  return result?.value || result;
}

async function pauseScheduledMessage(ownerPhone, id) {
  requireMongo();
  const filter = { _id: String(id), status: 'pending' };
  if (ownerPhone) filter.owner_phone = String(ownerPhone);
  const result = await (await mongo.collection('scheduled_messages')).updateOne(filter, { $set: { status: 'paused', updated_at: new Date() } });
  return result.matchedCount > 0;
}

async function resumeScheduledMessage(ownerPhone, id) {
  requireMongo();
  const filter = { _id: String(id), status: 'paused' };
  if (ownerPhone) filter.owner_phone = String(ownerPhone);
  const result = await (await mongo.collection('scheduled_messages')).updateOne(filter, { $set: { status: 'pending', updated_at: new Date() } });
  return result.matchedCount > 0;
}

async function logAudit(action, details = {}) {
  if (!mongo.isEnabled()) return null;
  try {
    const record = { _id: createId('AUD'), action: String(action).slice(0, 80), details, created_at: new Date() };
    await (await mongo.collection('audit_logs')).insertOne(record);
    return record;
  } catch {
    return null;
  }
}

async function listAuditLogs(limit = 50) {
  requireMongo();
  return (await mongo.collection('audit_logs')).find({}).sort({ created_at: -1 }).limit(Math.min(200, Math.max(1, Number(limit) || 50))).toArray();
}

async function saveMessageTemplate({ name, message }) {
  requireMongo();
  const cleanName = redactSensitiveText(name).trim().slice(0, 80);
  const text = redactSensitiveText(message).trim().slice(0, 1000);
  if (!cleanName || !text) throw new Error('Template name and message are required');
  const now = new Date();
  const record = { _id: cleanName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 60) || createId('TPL'), name: cleanName, message: text, updated_at: now, created_at: now };
  await (await mongo.collection('message_templates')).updateOne(
    { _id: record._id },
    { $set: { name: record.name, message: record.message, updated_at: now }, $setOnInsert: { created_at: now } },
    { upsert: true },
  );
  return record;
}

async function listMessageTemplates(limit = 50) {
  requireMongo();
  return (await mongo.collection('message_templates')).find({}).sort({ updated_at: -1 }).limit(Math.min(200, Math.max(1, Number(limit) || 50))).toArray();
}

async function deleteMessageTemplate(id) {
  requireMongo();
  const result = await (await mongo.collection('message_templates')).deleteOne({ _id: String(id) });
  return result.deletedCount > 0;
}

async function cancelBooking(phone, id) {
  requireMongo();
  const result = await (await mongo.collection('bookings')).updateOne(
    { _id: String(id), phone: String(phone), status: { $in: ['pending_owner_confirmation', 'confirmed'] } },
    { $set: { status: 'cancelled', updated_at: new Date() } },
  );
  if (result.matchedCount && /^\d{8,15}$/.test(String(phone))) {
    void require('./event-emitter').emit('booking.cancelled', { phone: String(phone), booking_id: String(id) }, { idempotencyKey: `booking:cancelled:${id}`, source: 'records' });
  }
  return result.matchedCount > 0;
}

async function setHandoff(phone, reason) {
  requireMongo();
  const now = new Date();
  await (await mongo.collection('human_handoffs')).updateOne(
    { _id: String(phone) },
    { $set: { status: 'active', reason: String(reason || 'human requested').slice(0, 200), updated_at: now }, $setOnInsert: { created_at: now } },
    { upsert: true },
  );
  if (/^\d{8,15}$/.test(String(phone))) {
    void require('./event-emitter').emit('handoff.started', {
      phone: String(phone),
      reason: String(reason || 'human requested').slice(0, 200),
    }, { idempotencyKey: `handoff:started:${phone}:${now.getTime()}`, source: 'records' });
  }
}

async function hasActiveHandoff(phone) {
  if (!mongo.isEnabled()) return false;
  const record = await (await mongo.collection('human_handoffs')).findOne({ _id: String(phone), status: 'active' });
  return Boolean(record);
}

async function clearHandoff(phone) {
  requireMongo();
  const result = await (await mongo.collection('human_handoffs')).updateOne(
    { _id: String(phone), status: 'active' },
    { $set: { status: 'resolved', updated_at: new Date() } },
  );
  if (result.matchedCount && /^\d{8,15}$/.test(String(phone))) {
    void require('./event-emitter').emit('handoff.resolved', { phone: String(phone) }, { idempotencyKey: `handoff:resolved:${phone}:${Date.now()}`, source: 'records' });
  }
  return result.matchedCount > 0;
}

async function optOutContact(phone, source = 'whatsapp_keyword') {
  if (!mongo.isEnabled()) return false;
  const normalized = String(phone || '').replace(/\D/g, '');
  if (!normalized) return false;
  const now = new Date();
  await (await mongo.collection('whatsapp_contacts')).updateOne(
    { phone: normalized },
    { $set: { phone: normalized, opted_in: false, opted_out_at: now, opt_out_source: source, updated_at: now }, $setOnInsert: { _id: normalized, created_at: now } },
    { upsert: true },
  );
  void require('./event-emitter').emit('consent.revoked', { phone: normalized, source }, { idempotencyKey: `consent:revoked:${normalized}:${now.getTime()}`, source: 'records' });
  return true;
}

async function upsertContact({ phone, name = '', consent = false, tags = [], consentSource = 'owner_dashboard' }) {
  requireMongo();
  const normalized = String(phone || '').replace(/\D/g, '');
  if (!/^\d{8,15}$/.test(normalized)) throw new Error('Invalid phone number');
  const now = new Date();
  const cleanTags = normalizeTagList(tags);
  const cleanName = redactSensitiveText(name).trim().slice(0, 80);
  const existing = await (await mongo.collection('whatsapp_contacts')).findOne({ phone: normalized });
  const optedIn = consent === true ? true : Boolean(existing?.opted_in);
  await (await mongo.collection('whatsapp_contacts')).updateOne(
    { phone: normalized },
    {
      $set: {
        phone: normalized,
        name: cleanName || existing?.name || '',
        tags: cleanTags,
        opted_in: optedIn,
        ...(consent === true ? { consent_at: now, consent_source: consentSource, opted_out_at: null, opt_out_source: null } : {}),
        updated_at: now,
      },
      $setOnInsert: { _id: normalized, created_at: now },
    },
    { upsert: true },
  );
  const saved = await (await mongo.collection('whatsapp_contacts')).findOne({ phone: normalized });
  const emitter = require('./event-emitter');
  void emitter.emit('customer.created', { phone: normalized, name: saved?.name || undefined, source: consentSource }, {
    idempotencyKey: `customer:created:${normalized}`, source: 'records',
  });
  if (consent === true) {
    void emitter.emit('consent.granted', { phone: normalized, source: consentSource }, {
      idempotencyKey: `consent:granted:${normalized}:${now.getTime()}`, source: 'records',
    });
  }
  return saved;
}

async function listContacts({ tag = '', optedInOnly = false, limit = 500 } = {}) {
  requireMongo();
  const filter = {};
  if (optedInOnly) filter.opted_in = true;
  if (tag) filter.tags = String(tag).trim().toLowerCase();
  return (await mongo.collection('whatsapp_contacts')).find(filter).sort({ created_at: -1 }).limit(Math.min(1000, Math.max(1, Number(limit) || 500))).toArray();
}

async function deleteUserData(phone) {
  requireMongo();
  const sender = String(phone);
  const maskedPhone = maskPhone(sender);
  return mongo.transaction(async (database, session) => {
    const unanswered = database.collection('unanswered_questions');
    const unansweredRows = await unanswered.find(
      { masked_phone: maskedPhone },
      { projection: { _id: 1 }, session },
    ).toArray();
    const questionIds = unansweredRows.map((row) => row._id);
    const results = await Promise.all([
      database.collection('messages').deleteMany({ phone: sender }, { session }),
      database.collection('conversation_messages').deleteMany({ phone: sender }, { session }),
      database.collection('saved_items').deleteMany({ phone: sender }, { session }),
      database.collection('user_preferences').deleteOne({ _id: sender }, { session }),
      database.collection('webhook_events').deleteMany({ sender }, { session }),
      database.collection('outbound_messages').deleteMany({ recipient: sender }, { session }),
      database.collection('unanswered_questions').deleteMany({ masked_phone: maskedPhone }, { session }),
      database.collection('nlu_review_cases').deleteMany(
        { phone_hash: createHash('sha256').update(sender).digest('hex') },
        { session },
      ),
      database.collection('conversation_memory').deleteOne({ _id: sender }, { session }),
      database.collection('sessions').deleteOne({ _id: sender }, { session }),
      database.collection('followups').deleteOne({ _id: sender }, { session }),
      database.collection('human_handoffs').deleteOne({ _id: sender }, { session }),
      database.collection('admin_expenses').deleteMany({ owner_phone: sender }, { session }),
      database.collection('admin_reminders').deleteMany({ owner_phone: sender }, { session }),
      questionIds.length
        ? database.collection('reply_feedback').deleteMany({ question_id: { $in: questionIds } }, { session })
        : Promise.resolve({ deletedCount: 0 }),
    ]);
    return results.reduce((sum, result) => sum + Number(result.deletedCount || 0), 0);
  });
}

module.exports = {
  saveItem, listItems, markTaskDone, deleteItem, savePreference, getPreferences,
  findItem,
  recordConversation, recentConversation, findOrder, findBooking, createBookingRequest,
  getBookingById, setBookingStatus, cancelBooking, createExpense, listExpenses,
  createReminder, listReminders, cancelReminder, setHandoff, hasActiveHandoff, clearHandoff, deleteUserData,
  createScheduledMessage, listScheduledMessages, cancelScheduledMessage, pauseScheduledMessage, resumeScheduledMessage, retryFailedScheduledMessage,
  logAudit, listAuditLogs, saveMessageTemplate, listMessageTemplates, deleteMessageTemplate,
  optOutContact, upsertContact, listContacts, renderTemplateMessage, normalizeTagList, computeNextRun,
};
