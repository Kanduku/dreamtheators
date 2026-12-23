/**
 * Event Engine + Transactional Outbox (Phase 2 — Event & Automation Foundation).
 * - Typed event catalog validated with Zod
 * - Atomic business_events + outbox_events write when transactions are supported
 * - Idempotent conditional-upsert fallback for MongoDB Atlas shared tiers
 * - Lease-based dispatcher, exponential backoff, dead-letter + replay
 */
const { randomUUID } = require('crypto');
const { z } = require('zod');
const mongo = require('./mongo');
const { redactSensitiveText } = require('../utils/privacy');
const { logger } = require('../utils/logger');

const MAX_ATTEMPTS = 5;
const LEASE_MS = 120000;
const POLL_MS = 500;
const MAX_BATCH = 20;

const phoneField = z.string().trim().max(32);

const EVENT_SCHEMAS = {
  'customer.created': z.object({ phone: phoneField, name: z.string().max(120).optional(), source: z.string().max(80).optional() }),
  'customer.updated': z.object({ phone: phoneField, fields: z.array(z.string().max(80)).max(20).optional() }),
  'booking.requested': z.object({ phone: phoneField, booking_id: z.string().max(120), service: z.string().max(300).optional(), preferred_date_time: z.string().max(300).optional() }),
  'booking.confirmed': z.object({ phone: phoneField, booking_id: z.string().max(120) }),
  'booking.cancelled': z.object({ phone: phoneField, booking_id: z.string().max(120) }),
  'message.received': z.object({ phone: phoneField, message_id: z.string().max(160).optional(), intent: z.string().max(80).optional() }),
  'voice.note_received': z.object({ phone: phoneField, duration_seconds: z.number().optional(), language: z.string().max(20).optional(), transcript_length: z.number().int().min(0).optional() }),
  'message.sent': z.object({ phone: phoneField, message_id: z.string().max(160).optional(), kind: z.string().max(40).optional() }),
  'message.unanswered': z.object({ phone: phoneField.optional(), question: z.string().max(500).optional() }),
  'followup.sent': z.object({ phone: phoneField, followup_id: z.string().max(120).optional() }),
  'followup.failed': z.object({ phone: phoneField, reason: z.string().max(300).optional() }),
  'campaign.sent': z.object({ campaign_id: z.string().max(120), sent: z.number().int().min(0), failed: z.number().int().min(0) }),
  'handoff.started': z.object({ phone: phoneField, reason: z.string().max(200).optional() }),
  'handoff.resolved': z.object({ phone: phoneField }),
  'consent.granted': z.object({ phone: phoneField, source: z.string().max(80).optional() }),
  'consent.revoked': z.object({ phone: phoneField, source: z.string().max(80).optional() }),
  'expense.recorded': z.object({ expense_id: z.string().max(120), amount: z.number(), currency: z.string().max(8).nullable().optional(), owner_phone: phoneField.optional() }),
  'payment.recorded': z.object({ payment_id: z.string().max(120), phone: phoneField.optional(), amount: z.number(), currency: z.string().max(8).optional() }),
  'workflow.run_completed': z.object({ run_id: z.string().max(120), workflow_id: z.string().max(120) }),
  'workflow.run_failed': z.object({ run_id: z.string().max(120), workflow_id: z.string().max(120), error: z.string().max(300).optional() }),
  'approval.requested': z.object({ approval_id: z.string().max(120), run_id: z.string().max(120), title: z.string().max(200) }),
  'approval.granted': z.object({ approval_id: z.string().max(120), run_id: z.string().max(120), decided_by: z.string().max(80).optional() }),
  'approval.rejected': z.object({ approval_id: z.string().max(120), run_id: z.string().max(120), decided_by: z.string().max(80).optional() }),
};

const handlers = new Map();
let timer = null;
let delivering = false;
let builtinsRegistered = false;

function requireMongo() {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required for this request');
}

function sanitizeValue(value, depth = 0) {
  if (depth > 4 || value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return redactSensitiveText(value).slice(0, 500);
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value).slice(0, 25)) out[key] = sanitizeValue(item, depth + 1);
    return out;
  }
  return value;
}

function isTransactionUnsupported(err) {
  return err?.code === 20
    || err?.codeName === 'OperationNotSupportedInTransaction'
    || /Transaction numbers are only allowed/i.test(String(err?.message || ''))
    || /does not support transactions/i.test(String(err?.message || ''));
}

function subscribe(eventName, handler) {
  if (typeof handler !== 'function') throw new Error('Event handler must be a function');
  if (!handlers.has(eventName)) handlers.set(eventName, new Set());
  handlers.get(eventName).add(handler);
  return () => handlers.get(eventName)?.delete(handler);
}

function clearHandlers() {
  handlers.clear();
  builtinsRegistered = false;
}

async function publish(name, payload = {}, options = {}) {
  requireMongo();
  const schema = EVENT_SCHEMAS[name];
  if (!schema) throw new Error(`Unknown event type: ${name}`);
  const safePayload = schema.parse(sanitizeValue(payload));
  const now = new Date();
  const key = options.idempotencyKey ? String(options.idempotencyKey).trim().slice(0, 160) : '';
  const id = key ? `evt:${key}` : `evt-${randomUUID()}`;
  const event = {
    _id: id,
    name,
    payload: safePayload,
    correlation_id: options.correlationId ? String(options.correlationId).slice(0, 120) : null,
    actor: options.actor ? String(options.actor).slice(0, 80) : 'system',
    source: options.source ? String(options.source).slice(0, 80) : 'api',
    status: 'pending',
    attempts: 0,
    created_at: now,
    next_run_at: now,
    updated_at: now,
  };
  const businessRecord = {
    _id: id,
    name,
    payload: safePayload,
    correlation_id: event.correlation_id,
    actor: event.actor,
    source: event.source,
    created_at: now,
  };

  try {
    await mongo.transaction(async (database, session) => {
      await database.collection('business_events').updateOne(
        { _id: id }, { $setOnInsert: businessRecord }, { upsert: true, session },
      );
      await database.collection('outbox_events').updateOne(
        { _id: id }, { $setOnInsert: event }, { upsert: true, session },
      );
    });
    return event;
  } catch (err) {
    if (!isTransactionUnsupported(err)) throw err;
    logger.warn({ err: err.name, code: err.code }, 'event_engine.transaction_fallback');
    await (await mongo.collection('outbox_events')).updateOne({ _id: id }, { $setOnInsert: event }, { upsert: true });
    await (await mongo.collection('business_events')).updateOne({ _id: id }, { $setOnInsert: businessRecord }, { upsert: true });
    return event;
  }
}

async function claimNext() {
  const collection = await mongo.collection('outbox_events');
  const result = await collection.findOneAndUpdate(
    { status: 'pending', next_run_at: { $lte: new Date() } },
    { $set: { status: 'processing', processing_at: new Date(), updated_at: new Date() } },
    { sort: { created_at: 1 }, returnDocument: 'after' },
  );
  return result?.value || result || null;
}

async function deliverOne(event) {
  const collection = await mongo.collection('outbox_events');
  const listeners = [...(handlers.get(event.name) || []), ...(handlers.get('*') || [])];
  try {
    for (const handler of listeners) await handler(event);
    await collection.updateOne(
      { _id: event._id, status: 'processing' },
      { $set: { status: 'delivered', delivered_at: new Date(), updated_at: new Date() }, $unset: { processing_at: '' } },
    );
    return 'delivered';
  } catch (err) {
    const attempts = Number(event.attempts || 0) + 1;
    const dead = attempts >= MAX_ATTEMPTS;
    const nextRunAt = new Date(Date.now() + Math.min(300000, 5000 * (2 ** (attempts - 1))));
    const errorMessage = `${err.name || 'Error'}: ${String(err.message || '').slice(0, 240)}`;
    await collection.updateOne(
      { _id: event._id, status: 'processing' },
      {
        $set: {
          status: dead ? 'dead' : 'pending',
          attempts,
          next_run_at: nextRunAt,
          last_error: errorMessage,
          updated_at: new Date(),
        },
        $unset: { processing_at: '' },
      },
    );
    if (dead) {
      await (await mongo.collection('dead_letter_events')).updateOne(
        { _id: `dlq:${event._id}` },
        {
          $setOnInsert: {
            _id: `dlq:${event._id}`,
            event_id: event._id,
            name: event.name,
            payload: event.payload,
            correlation_id: event.correlation_id,
            attempts,
            error: errorMessage,
            created_at: new Date(),
          },
          $set: { replayed: false },
        },
        { upsert: true },
      );
    }
    logger.warn({ event: event.name, attempts, dead, err: err.name }, 'event_engine.delivery_failed');
    return dead ? 'dead' : 'retried';
  }
}

async function recoverStale() {
  const collection = await mongo.collection('outbox_events');
  const result = await collection.updateMany(
    { status: 'processing', processing_at: { $lte: new Date(Date.now() - LEASE_MS) } },
    { $set: { status: 'pending', next_run_at: new Date(), updated_at: new Date() }, $unset: { processing_at: '' } },
  );
  return result.modifiedCount || 0;
}

async function deliverPending({ limit = MAX_BATCH } = {}) {
  if (!mongo.isEnabled() || delivering) return { delivered: 0, retried: 0, dead: 0 };
  delivering = true;
  const counts = { delivered: 0, retried: 0, dead: 0 };
  try {
    const max = Math.min(MAX_BATCH, Math.max(1, Number(limit) || MAX_BATCH));
    await recoverStale();
    for (let i = 0; i < max; i += 1) {
      const event = await claimNext();
      if (!event) break;
      const outcome = await deliverOne(event);
      if (outcome in counts) counts[outcome] += 1;
    }
    return counts;
  } finally {
    delivering = false;
  }
}

async function listEvents({ name = '', status = '', correlationId = '', limit = 50 } = {}) {
  requireMongo();
  const filter = {};
  if (name) filter.name = String(name);
  if (status) filter.status = String(status);
  if (correlationId) filter.correlation_id = String(correlationId);
  return (await mongo.collection('business_events'))
    .find(filter)
    .sort({ created_at: -1 })
    .limit(Math.min(200, Math.max(1, Number(limit) || 50)))
    .toArray();
}

async function listOutbox({ status = '', limit = 50 } = {}) {
  requireMongo();
  const filter = status ? { status } : {};
  return (await mongo.collection('outbox_events'))
    .find(filter)
    .sort({ created_at: -1 })
    .limit(Math.min(200, Math.max(1, Number(limit) || 50)))
    .toArray();
}

async function listDeadLetters({ limit = 50 } = {}) {
  requireMongo();
  return (await mongo.collection('dead_letter_events'))
    .find({})
    .sort({ created_at: -1 })
    .limit(Math.min(200, Math.max(1, Number(limit) || 50)))
    .toArray();
}

async function replayDeadLetter(id) {
  requireMongo();
  const dead = await (await mongo.collection('dead_letter_events')).findOne({ _id: String(id), replayed: { $ne: true } });
  if (!dead) return null;
  const now = new Date();
  const original = await (await mongo.collection('outbox_events')).findOne({ _id: dead.event_id });
  const replayId = original ? `replay:${randomUUID()}` : dead.event_id;
  await (await mongo.collection('outbox_events')).updateOne(
    { _id: replayId },
    {
      $setOnInsert: {
        _id: replayId,
        name: dead.name,
        payload: dead.payload,
        correlation_id: dead.correlation_id || null,
        actor: 'system',
        source: 'dead_letter_replay',
        created_at: now,
      },
      $set: { status: 'pending', attempts: 0, next_run_at: now, updated_at: now },
      $unset: { last_error: '', processing_at: '' },
    },
    { upsert: true },
  );
  await (await mongo.collection('dead_letter_events')).updateOne({ _id: dead._id }, { $set: { replayed: true, replayed_at: now } });
  return { replay_id: replayId, name: dead.name };
}

async function tick() {
  await deliverPending();
}

function start() {
  if (timer || !mongo.isEnabled()) return;
  timer = setInterval(() => {
    void tick().catch((err) => logger.error({ err: err.name, code: err.code }, 'event_engine.tick_failed'));
  }, POLL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  void tick().catch((err) => logger.error({ err: err.name, code: err.code }, 'event_engine.initial_tick_failed'));
  logger.info('event_engine.started');
}

async function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

function registerBuiltins() {
  if (builtinsRegistered) return;
  builtinsRegistered = true;
  // Lazy require avoids a circular dependency: executor subscribes to events via this module.
  const executor = require('./workflow-executor.service');
  const approvals = require('./approval-engine.service');
  subscribe('*', (event) => executor.startRunsForEvent(event));
  subscribe('*', async (event) => {
    await executor.resumeDueRuns();
    await approvals.expireApprovals();
  });
}

module.exports = {
  EVENT_SCHEMAS, MAX_ATTEMPTS, subscribe, clearHandlers, publish, deliverPending, recoverStale,
  listEvents, listOutbox, listDeadLetters, replayDeadLetter, start, stop, tick, registerBuiltins,
};
