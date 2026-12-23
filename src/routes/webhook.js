const express = require('express');
const { randomUUID } = require('crypto');
const config = require('../config');
const db = require('../services/db');
const { validateWebhookPayload, validateIncomingMessage } = require('../utils/validate');
const { logger } = require('../utils/logger');
const metrics = require('../services/metrics');
const { verifySignature } = require('../utils/signature');
const queue = require('../services/queue');
const mongo = require('../services/mongo');
const observability = require('../services/observability.service');

const router = express.Router();

// Lightweight per-IP rate limit for the verification endpoint.
const RATE_WINDOW = 60 * 1000;
const RATE_MAX = 30;
const attempts = new Map();

function rateLimited(req) {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const entry = attempts.get(ip);
  if (!entry || now > entry.reset) {
    if (attempts.size > 1000) attempts.clear();
    attempts.set(ip, { count: 1, reset: now + RATE_WINDOW });
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_MAX;
}

// In production, dedupe keys are shared and durable in MongoDB.
const SEEN_TTL = 5 * 60 * 1000;
const seen = new Map();
const claimKey = (id) => `webhook:${String(id)}`;

function cleanupSeen(now = Date.now()) {
  if (seen.size <= 5000) return;
  for (const [key, value] of seen) if (value.expiresAt <= now) seen.delete(key);
}

async function updateScheduledDeliveryStatus(messageId, status) {
  if (!mongo.isEnabled()) return;
  const outbound = await (await mongo.collection('outbound_messages')).findOne(
    { wa_message_id: messageId },
    { projection: { scheduled_message_id: 1, scheduled_recipient_id: 1 } },
  );
  if (!outbound?.scheduled_message_id || !outbound.scheduled_recipient_id) return;

  const scheduledCollection = await mongo.collection('scheduled_messages');
  const scheduled = await scheduledCollection.findOne({ _id: outbound.scheduled_message_id });
  if (!scheduled) return;
  const error = status.errors?.[0];
  const deliveryError = error
    ? `${error.code ? `WhatsApp error ${error.code}: ` : ''}${error.message || error.title || 'Delivery failed'}`.slice(0, 200)
    : null;
  const updateResults = (items, allowInFlightFallback = false) => Array.isArray(items) ? items.map((item) => (
    (Array.isArray(item.wa_message_ids) && item.wa_message_ids.includes(messageId))
    || (allowInFlightFallback && item.status === 'sending' && String(item.id) === String(outbound.scheduled_recipient_id))
      ? { ...item, delivery_status: status.status, ...(deliveryError ? { delivery_error: deliveryError } : { delivery_error: null }) }
      : item
  )) : items;
  const patch = { updated_at: new Date() };
  if (Array.isArray(scheduled.results)) patch.results = updateResults(scheduled.results, true);
  if (Array.isArray(scheduled.last_results)) patch.last_results = updateResults(scheduled.last_results);
  await scheduledCollection.updateOne({ _id: scheduled._id }, { $set: patch });
}

// Atomically claim the webhook ID before enqueueing so concurrent Meta retries cannot both enqueue.
async function claimMessage(id) {
  if (!id) return { ok: true, token: null };
  const key = claimKey(id);
  const token = randomUUID();
  const now = Date.now();
  const expiresAt = new Date(now + SEEN_TTL);

  if (mongo.isEnabled()) {
    try {
      const result = await (await mongo.collection('dedupe_keys')).updateOne(
        { _id: key, $or: [{ expiresAt: { $lte: new Date(now) } }, { expiresAt: { $exists: false } }] },
        { $set: { expiresAt, token, kind: 'webhook_claim', updated_at: new Date(now) }, $setOnInsert: { created_at: new Date(now) } },
        { upsert: true },
      );
      if (result.upsertedCount || result.modifiedCount || result.matchedCount) return { ok: true, token };
      return { ok: false, token: null };
    } catch (err) {
      if (err.code === 11000) return { ok: false, token: null };
      logger.warn({ err: err.name, code: err.code }, 'webhook.claim_local_fallback');
    }
  }

  if (db.getMode() === 'sqlite') {
    return { ok: db.kvClaim('dedupe', key, { token }, SEEN_TTL), token };
  }

  cleanupSeen(now);
  const existing = seen.get(key);
  if (existing && existing.expiresAt > now) return { ok: false, token: null };
  seen.set(key, { token, expiresAt: now + SEEN_TTL });
  return { ok: true, token };
}

async function releaseMessage(id, token) {
  if (!id || !token) return;
  const key = claimKey(id);
  // Clear local fallbacks too: Mongo may have been unavailable when the claim was made.
  if (seen.get(key)?.token === token) seen.delete(key);
  if (db.getMode() === 'sqlite' && db.kvGet('dedupe', key)?.token === token) {
    db.kvDelete('dedupe', key);
  }
  if (mongo.isEnabled()) {
    try {
      await (await mongo.collection('dedupe_keys')).deleteOne({ _id: key, token });
    } catch (err) {
      logger.warn({ err: err.name, code: err.code }, 'webhook.claim_release_failed');
    }
  }
}

router._test = { clearSeen: () => seen.clear(), updateScheduledDeliveryStatus };

// 1) Verification handshake
router.get('/', (req, res) => {
  if (rateLimited(req)) return res.sendStatus(429);
  const { 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': challenge } = req.query;
  if (mode === 'subscribe' && config.verifyToken && token === config.verifyToken) {
    logger.info('webhook.verified');
    return res.status(200).send(challenge);
  }
  logger.warn('webhook.verification_failed');
  return res.sendStatus(403);
});

// 2) Incoming messages & status updates
router.post('/', async (req, res) => {
  if (!verifySignature(req.rawBody, req.get('x-hub-signature-256'), config.appSecret)) {
    logger.warn('webhook.bad_signature');
    return res.sendStatus(401);
  }

  const body = req.body;
  const payloadCheck = validateWebhookPayload(body);
  if (!payloadCheck.ok) {
    logger.warn({ errors: payloadCheck.errors }, 'webhook.invalid_payload');
    return res.sendStatus(400);
  }

  const entries = Array.isArray(body.entry) ? body.entry : [];
  const changes = entries.flatMap((entry) => Array.isArray(entry?.changes) ? entry.changes : []);
  const messageCount = changes.reduce((total, change) => (
    total + (Array.isArray(change?.value?.messages) ? change.value.messages.length : 0)
  ), 0);
  const statusCount = changes.reduce((total, change) => (
    total + (Array.isArray(change?.value?.statuses) ? change.value.statuses.length : 0)
  ), 0);
  logger.info({ entryCount: entries.length, messageCount, statusCount, correlationId: req.correlationId }, 'webhook.payload_received');
  observability.recordWebhook('received');

  try {
    // Persist/enqueue before ACK so accepted webhooks are not lost on restart.
    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        const value = change.value || {};
        for (const status of value.statuses || []) {
          if (status.id) {
            try {
              if (mongo.isEnabled()) {
                await (await mongo.collection('outbound_messages')).updateOne(
                  { wa_message_id: status.id },
                  { $set: { wa_message_id: status.id, status: status.status, recipient: status.recipient_id || '', status_payload: status, updated_at: new Date() }, $setOnInsert: { created_at: new Date(), kind: 'unknown' } },
                  { upsert: true },
                );
                await updateScheduledDeliveryStatus(status.id, status);
              } else db.updateOutboundStatus(status.id, status.status, status);
            } catch (err) {
              logger.error({ id: status.id, status: status.status, err: err.name, code: err.code }, 'webhook.outbound_status_persist_failed');
              return res.status(503).json({ error: 'status_persist_failed' });
            }
          }
          if (status.status === 'failed' || status.status === 'warning') {
            metrics.inc('deliveryFailures');
            logger.warn({ status: status.status, to: status.recipient_id, code: status.errors?.[0]?.code }, 'webhook.delivery_issue');
          } else {
            logger.info({ status: status.status, to: status.recipient_id }, 'webhook.status');
          }
        }

        for (const msg of value.messages || []) {
          const messageCheck = validateIncomingMessage(msg);
          if (!messageCheck.ok) {
            logger.warn({ id: msg?.id, errors: messageCheck.errors }, 'webhook.invalid_message');
            return res.sendStatus(400);
          }
          const claim = await claimMessage(msg.id);
          if (!claim.ok) {
            metrics.inc('duplicateMessagesSkipped');
            logger.info({ id: msg.id }, 'webhook.duplicate_skipped');
            continue;
          }
          const enqueued = await queue.enqueueWhatsAppMessage({ ...msg, correlation_id: req.correlationId });
          if (!enqueued) {
            // Allow Meta's retry to enqueue instead of burning the claim.
            await releaseMessage(msg.id, claim.token);
            observability.recordWebhook('enqueueFailures');
            logger.error({ id: msg.id, correlationId: req.correlationId }, 'webhook.enqueue_failed');
            return res.status(503).json({ error: 'queue_unavailable' });
          }
          metrics.inc('messagesIn');
          observability.recordWebhook('accepted');
        }
      }
    }
    return res.sendStatus(200);
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'webhook.enqueue_error');
    // Do not ACK if we couldn't safely queue.
    return res.status(503).json({ error: 'queue_unavailable' });
  }
});

module.exports = router;
