const express = require('express');
const config = require('../config');
const db = require('../services/db');
const { validateWebhookPayload } = require('../utils/validate');
const { logger } = require('../utils/logger');
const metrics = require('../services/metrics');
const { verifySignature } = require('../utils/signature');
const { enqueueWhatsAppMessage } = require('../services/queue');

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

// De-dupe retried deliveries. Durable in sqlite; shared in Redis when available.
const SEEN_TTL = 5 * 60 * 1000;
const seen = new Map();

async function isDuplicate(id) {
  if (!id) return false;
  const now = Date.now();
  // Redis/shared dedupe
  if (config.redisUrl) {
    try {
      const redis = require('../services/redis');
      const c = await redis.getClient();
      if (c) {
        const key = `dedupe:${id}`;
        return Boolean(await c.get(key));
      }
    } catch {}
  }
  if (db.getMode() === 'sqlite') {
    return Boolean(db.kvGet('dedupe', id));
  }
  if (seen.size > 5000) {
    for (const [key, expires] of seen) if (expires < now) seen.delete(key);
  }
  const expires = seen.get(id);
  return Boolean(expires && expires > now);
}

async function rememberMessage(id) {
  if (!id) return;
  const now = Date.now();
  if (config.redisUrl) {
    try {
      const redis = require('../services/redis');
      const c = await redis.getClient();
      if (c) {
        await c.set(`dedupe:${id}`, '1', 'PX', SEEN_TTL);
        return;
      }
    } catch {}
  }
  if (db.getMode() === 'sqlite') {
    db.kvSet('dedupe', id, { at: now }, SEEN_TTL);
    return;
  }
  seen.set(id, now + SEEN_TTL);
}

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

  try {
    // Persist/enqueue before ACK so accepted webhooks are not lost on restart.
    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        const value = change.value || {};
        for (const status of value.statuses || []) {
          if (status.id) {
            try { db.updateOutboundStatus(status.id, status.status, status); } catch {}
          }
          if (status.status === 'failed' || status.status === 'warning') {
            metrics.inc('deliveryFailures');
            logger.warn({ status: status.status, to: status.recipient_id, code: status.errors?.[0]?.code }, 'webhook.delivery_issue');
          } else {
            logger.info({ status: status.status, to: status.recipient_id }, 'webhook.status');
          }
        }

        for (const msg of value.messages || []) {
          if (await isDuplicate(msg.id)) continue;
          const enqueued = await enqueueWhatsAppMessage(msg);
          if (!enqueued) {
            // Last resort: do not ACK as safely queued.
            logger.error({ id: msg.id }, 'webhook.enqueue_failed');
            return res.status(503).json({ error: 'queue_unavailable' });
          }
          await rememberMessage(msg.id);
          metrics.inc('messagesIn');
        }
      }
    }
    return res.sendStatus(200);
  } catch (err) {
    logger.error({ err: err.message }, 'webhook.enqueue_error');
    // Do not ACK if we couldn't safely queue.
    return res.status(503).json({ error: 'queue_unavailable' });
  }
});

module.exports = router;
