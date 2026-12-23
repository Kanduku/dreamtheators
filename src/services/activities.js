/**
 * Unified customer activity timeline (Phase 1 — Data Foundation).
 * Additive: writes to customer_activities without altering existing collections.
 */
const { randomBytes } = require('crypto');
const mongo = require('./mongo');
const { redactSensitiveText } = require('../utils/privacy');

const ACTIVITY_TYPES = new Set([
  'message_in', 'message_out', 'booking_created', 'booking_confirmed', 'booking_cancelled',
  'order_created', 'note_added', 'task_created', 'consent_granted', 'consent_revoked',
  'handoff_started', 'handoff_resolved', 'followup_sent', 'ai_action',
  'customer_updated', 'data_exported', 'data_deleted', 'schedule_created', 'workflow_action',
]);

function requireMongo() {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required for this request');
}

function normalizePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return /^\d{8,15}$/.test(digits) ? digits : null;
}

function clampLimit(value, fallback = 50, max = 200) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.floor(n)) : fallback;
}

function createId() {
  return `ACT-${randomBytes(6).toString('hex').toUpperCase()}`;
}

async function logActivity({
  phone,
  type,
  summary = '',
  source = 'system',
  refId = null,
  actor = 'system',
  correlationId = null,
  idempotencyKey = null,
  metadata = null,
  createdAt = null,
}) {
  requireMongo();
  const normalized = normalizePhone(phone);
  if (!normalized) throw new Error('Invalid activity phone');
  if (!ACTIVITY_TYPES.has(String(type))) throw new Error('Invalid activity type');
  const collection = await mongo.collection('customer_activities');
  const key = idempotencyKey ? String(idempotencyKey).trim().slice(0, 200) : null;
  if (key) {
    const existing = await collection.findOne({ idempotency_key: key });
    if (existing) return existing;
  }
  const record = {
    _id: createId(),
    phone: normalized,
    type: String(type),
    summary: redactSensitiveText(summary).trim().slice(0, 300),
    source: String(source).trim().slice(0, 80),
    ref_id: refId ? String(refId).trim().slice(0, 120) : null,
    actor: String(actor).trim().slice(0, 80),
    correlation_id: correlationId ? String(correlationId).trim().slice(0, 120) : null,
    ...(key ? { idempotency_key: key } : {}),
    ...(metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? { metadata } : {}),
    created_at: createdAt instanceof Date && Number.isFinite(createdAt.getTime()) ? createdAt : new Date(),
  };
  try {
    await collection.insertOne(record);
    return record;
  } catch (err) {
    if (key && (err.code === 11000 || err.message?.includes('duplicate key'))) {
      return collection.findOne({ idempotency_key: key });
    }
    throw err;
  }
}

async function listActivities({ phone = '', type = '', from = null, to = null, limit = 50 } = {}) {
  requireMongo();
  const filter = {};
  if (phone) {
    const normalized = normalizePhone(phone);
    if (!normalized) throw new Error('Invalid phone');
    filter.phone = normalized;
  }
  if (type) {
    if (!ACTIVITY_TYPES.has(String(type))) throw new Error('Invalid activity type');
    filter.type = String(type);
  }
  const range = {};
  if (from) {
    const date = new Date(from);
    if (Number.isFinite(date.getTime())) range.$gte = date;
  }
  if (to) {
    const date = new Date(to);
    if (Number.isFinite(date.getTime())) range.$lte = date;
  }
  if (Object.keys(range).length) filter.created_at = range;
  return (await mongo.collection('customer_activities'))
    .find(filter)
    .sort({ created_at: -1 })
    .limit(clampLimit(limit))
    .toArray();
}

function toTimelineEntry(row) {
  return {
    id: row._id,
    type: row.type || row.kind || 'activity',
    summary: row.summary || row.text || '',
    source: row.source || 'legacy',
    refId: row.ref_id || row._id,
    actor: row.actor || 'system',
    correlationId: row.correlation_id || null,
    created_at: row.created_at || row.createdAt || null,
  };
}

/**
 * Merge curated activity records with bounded legacy records so a customer's
 * history is complete even before migration backfill runs.
 */
async function timelineFor(phone, limit = 50) {
  requireMongo();
  const normalized = normalizePhone(phone);
  if (!normalized) throw new Error('Invalid phone');
  const max = clampLimit(limit);
  const safeRead = async (name, filter, sort) => {
    try {
      return await (await mongo.collection(name)).find(filter).sort(sort).limit(max).toArray();
    } catch {
      return [];
    }
  };
  const [activities, bookings, orders, messages, savedItems] = await Promise.all([
    safeRead('customer_activities', { phone: normalized }, { created_at: -1 }),
    safeRead('bookings', { phone: normalized }, { created_at: -1 }),
    safeRead('orders', { $or: [{ phone: normalized }, { customer_phone: normalized }] }, { created_at: -1 }),
    safeRead('messages', { phone: normalized }, { createdAt: -1 }),
    safeRead('saved_items', { phone: normalized }, { created_at: -1 }),
  ]);
  const entries = [
    ...activities.map(toTimelineEntry),
    ...bookings.map((row) => toTimelineEntry({
      _id: `booking:${row._id}`,
      type: row.status === 'confirmed' ? 'booking_confirmed' : row.status === 'cancelled' ? 'booking_cancelled' : 'booking_created',
      summary: `Appointment ${row.status || 'requested'}: ${row.service || ''} ${row.preferred_date_time || ''}`.trim(),
      source: 'bookings',
      ref_id: row._id,
      created_at: row.created_at,
    })),
    ...orders.map((row) => toTimelineEntry({
      _id: `order:${row._id}`,
      type: 'order_created',
      summary: `Order ${row.order_id || row._id} (${row.status || 'recorded'})`,
      source: 'orders',
      ref_id: row._id,
      created_at: row.created_at,
    })),
    ...messages.map((row) => toTimelineEntry({
      _id: `message:${row._id || row.id}`,
      type: 'message_in',
      summary: row.text || row.body || 'Incoming WhatsApp message',
      source: 'messages',
      ref_id: row._id || row.id,
      created_at: row.createdAt || row.created_at,
    })),
    ...savedItems.map((row) => toTimelineEntry({
      _id: `saved:${row._id}`,
      type: row.kind === 'task' ? 'task_created' : 'note_added',
      summary: row.text || '',
      source: 'saved_items',
      ref_id: row._id,
      created_at: row.created_at,
    })),
  ];
  return entries
    .filter((entry) => entry.summary && entry.created_at)
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
    .slice(0, max);
}

module.exports = { ACTIVITY_TYPES, normalizePhone, logActivity, listActivities, timelineFor, toTimelineEntry };
