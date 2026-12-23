/**
 * Four-layer AI Memory Manager (Phase 3 — AI Intelligence).
 * Layers: profile, preference, episodic, semantic in `ai_memory`.
 * AI observations are always unverified, private_owner, and bounded confidence;
 * only owner/customer/system-sourced facts may be verified or customer_accessible.
 */
const { randomBytes } = require('crypto');
const { z } = require('zod');
const mongo = require('./mongo');
const records = require('./records');
const { redactSensitiveText } = require('../utils/privacy');
const { maskPhone } = require('../utils/format');
const { logger } = require('../utils/logger');

const LAYERS = ['profile', 'preference', 'episodic', 'semantic'];
const SOURCES = ['customer', 'owner', 'system', 'ai_observation'];
const STATUSES = ['verified', 'proposed', 'superseded', 'deleted'];
const VISIBILITIES = ['private_owner', 'customer_accessible'];
const VERIFIABLE_SOURCES = new Set(['customer', 'owner', 'system']);
const MAX_VALUE_CHARS = 400;
const MAX_KEY_CHARS = 80;
const MAX_SUMMARY_CHARS = 2200;

const RememberSchema = z.object({
  phone: z.string().min(8).max(15).optional(),
  scope: z.enum(['phone', 'global']).default('phone'),
  layer: z.enum(LAYERS),
  key: z.string().trim().min(1).max(MAX_KEY_CHARS),
  value: z.string().trim().min(1).max(MAX_VALUE_CHARS),
  source: z.enum(SOURCES).default('system'),
  confidence: z.number().min(0).max(1).default(0.6),
  visibility: z.enum(VISIBILITIES).default('private_owner'),
  status: z.enum(STATUSES).optional(),
  expiresInDays: z.number().min(1).max(365).optional(),
  correctionOf: z.string().max(60).optional(),
  correlationId: z.string().max(120).optional(),
});

function requireMongo() {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required for this request');
}

function createId() {
  return `MEM-${randomBytes(5).toString('hex').toUpperCase()}`;
}

function clean(value, max = MAX_VALUE_CHARS) {
  return redactSensitiveText(String(value || '')).trim().slice(0, max);
}

function normalizePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return /^\d{8,15}$/.test(digits) ? digits : null;
}

function isExpired(entry, now = new Date()) {
  return Boolean(entry?.expires_at && new Date(entry.expires_at) <= now);
}

async function audit(action, details) {
  if (typeof records?.logAudit === 'function') {
    await records.logAudit(action, details).catch((err) => {
      logger.warn({ err: err.name }, 'memory.audit_failed');
    });
  }
}

async function remember(input = {}) {
  requireMongo();
  const parsed = RememberSchema.safeParse(input);
  if (!parsed.success) {
    const err = new Error('INVALID_MEMORY');
    err.status = 400;
    err.details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw err;
  }
  const item = parsed.data;
  const phone = item.scope === 'global' ? null : normalizePhone(item.phone);
  if (item.scope === 'phone' && !phone) {
    const err = new Error('INVALID_PHONE');
    err.status = 400;
    throw err;
  }

  const fromAi = item.source === 'ai_observation';
  const status = fromAi ? 'proposed' : (item.status || 'verified');
  const visibility = fromAi ? 'private_owner' : item.visibility;
  const confidence = fromAi ? Math.min(item.confidence, 0.6) : item.confidence;

  if (status === 'verified' && !VERIFIABLE_SOURCES.has(item.source)) {
    const err = new Error('AI_ASSUMPTIONS_NEVER_VERIFIED');
    err.status = 400;
    throw err;
  }
  if (visibility === 'customer_accessible' && (status !== 'verified' || fromAi)) {
    const err = new Error('UNVERIFIED_CUSTOMER_MEMORY');
    err.status = 400;
    throw err;
  }

  const collection = await mongo.collection('ai_memory');
  const key = item.key.replace(/\s+/g, '_').toLowerCase();
  const value = clean(item.value);
  const scopeKey = { phone: phone || 'global', layer: item.layer, key };
  const existing = await collection.findOne(scopeKey);
  const now = new Date();
  const history = Array.isArray(existing?.history) ? existing.history.slice(-9) : [];
  if (existing && existing.value !== value) {
    history.push({ id: existing._id, value: existing.value, source: existing.source, at: existing.updated_at || now });
  }

  const record = {
    _id: existing?._id || createId(),
    phone: phone || 'global',
    scope: item.scope,
    layer: item.layer,
    key,
    value,
    source: item.source,
    confidence,
    status,
    visibility,
    timestamp: now,
    expires_at: item.expiresInDays ? new Date(now.getTime() + item.expiresInDays * 86400000) : null,
    correction_of: item.correctionOf || (existing && existing.value !== value ? existing._id : null),
    correlation_id: item.correlationId || null,
    history,
    created_at: existing?.created_at || now,
    updated_at: now,
  };
  await collection.updateOne(
    { _id: record._id },
    { $set: record, $setOnInsert: { created_at: now } },
    { upsert: true },
  );
  await audit('ai_memory_written', {
    memory_id: record._id,
    layer: record.layer,
    status: record.status,
    visibility: record.visibility,
    source: record.source,
    masked_phone: phone ? maskPhone(phone) : undefined,
  });
  return record;
}

async function recall({ phone, audience = 'owner', layers = [], includeExpired = false, limit = 30 } = {}) {
  requireMongo();
  const normalized = normalizePhone(phone);
  const filter = {};
  if (audience === 'customer') {
    if (!normalized) return [];
    filter.phone = normalized;
    filter.visibility = 'customer_accessible';
    filter.status = 'verified';
  } else if (normalized) {
    filter.$or = [{ phone: normalized }, { scope: 'global' }];
  }
  const allowedLayers = layers.filter((layer) => LAYERS.includes(layer));
  if (allowedLayers.length) filter.layer = { $in: allowedLayers };

  const rows = await (await mongo.collection('ai_memory'))
    .find(filter)
    .sort({ updated_at: -1 })
    .limit(Math.min(100, Math.max(1, Number(limit) || 30)))
    .toArray();
  const now = new Date();
  return rows.filter((entry) => (includeExpired || !isExpired(entry, now)) && entry.status !== 'deleted');
}

async function summarize({ phone, audience = 'owner', maxChars = MAX_SUMMARY_CHARS, layers = [] } = {}) {
  const entries = await recall({ phone, audience, layers, limit: 25 });
  const lines = [];
  let total = 0;
  for (const entry of entries) {
    const statusTag = entry.status === 'proposed' ? ' (unverified assumption)' : '';
    const line = `- [${entry.layer}] ${clean(entry.key, MAX_KEY_CHARS)}: ${clean(entry.value, 220)}${statusTag}`;
    if (total + line.length > maxChars) break;
    lines.push(line);
    total += line.length + 1;
  }
  return lines.join('\n');
}

async function getMemory(id) {
  requireMongo();
  return (await mongo.collection('ai_memory')).findOne({ _id: String(id) });
}

async function listMemory({ phone, audience = 'owner', status = '', layer = '', limit = 50 } = {}) {
  requireMongo();
  let rows = await recall({ phone, audience, layers: layer ? [layer] : [], limit });
  if (status) rows = rows.filter((row) => row.status === status);
  return rows;
}

async function correct(id, { value, actor = 'owner_dashboard', status } = {}) {
  requireMongo();
  const existing = await getMemory(id);
  if (!existing || existing.status === 'deleted') return null;
  const nextValue = clean(value);
  if (!nextValue) throw new Error('INVALID_MEMORY');
  const now = new Date();
  const history = Array.isArray(existing.history) ? existing.history.slice(-9) : [];
  history.push({ id: existing._id, value: existing.value, source: existing.source, at: existing.updated_at || now });
  const nextStatus = status || (VERIFIABLE_SOURCES.has(actor) ? 'verified' : 'proposed');
  if (nextStatus === 'verified' && !VERIFIABLE_SOURCES.has(actor)) {
    const err = new Error('AI_ASSUMPTIONS_NEVER_VERIFIED');
    err.status = 400;
    throw err;
  }
  const update = {
    $set: {
      value: nextValue,
      status: nextStatus,
      visibility: nextStatus === 'verified' ? existing.visibility : 'private_owner',
      correction_of: existing._id,
      history,
      timestamp: now,
      updated_at: now,
    },
  };
  await (await mongo.collection('ai_memory')).updateOne({ _id: existing._id }, update);
  await audit('ai_memory_corrected', { memory_id: existing._id, actor: clean(actor, 80), masked_phone: maskPhone(existing.phone) });
  return getMemory(existing._id);
}

async function forget(id, { actor = 'owner_dashboard', reason = '' } = {}) {
  requireMongo();
  const existing = await getMemory(id);
  if (!existing || existing.status === 'deleted') return false;
  const now = new Date();
  await (await mongo.collection('ai_memory')).updateOne(
    { _id: existing._id },
    { $set: { status: 'deleted', value: '[deleted]', deleted_at: now, updated_at: now, deleted_by: clean(actor, 80) } },
  );
  await audit('ai_memory_forgotten', {
    memory_id: existing._id,
    actor: clean(actor, 80),
    reason: clean(reason, 200),
    masked_phone: maskPhone(existing.phone),
  });
  return true;
}

async function forgetAllForPhone(phone, { actor = 'data_deletion_request' } = {}) {
  requireMongo();
  const normalized = normalizePhone(phone);
  if (!normalized) return 0;
  const result = await (await mongo.collection('ai_memory')).updateMany(
    { phone: normalized, status: { $ne: 'deleted' } },
    { $set: { status: 'deleted', value: '[deleted]', deleted_at: new Date(), updated_at: new Date(), deleted_by: clean(actor, 80) } },
  );
  await audit('ai_memory_phone_erased', { masked_phone: maskPhone(normalized), deleted_count: result.modifiedCount || 0 });
  return result.modifiedCount || 0;
}

module.exports = {
  LAYERS, SOURCES, STATUSES, VISIBILITIES,
  remember, recall, summarize, getMemory, listMemory, correct, forget, forgetAllForPhone,
};
