const express = require('express');
const config = require('../config');
const db = require('../services/db');
const { validateWebhookPayload } = require('../utils/validate');
const { logger } = require('../utils/logger');
const metrics = require('../services/metrics');
const { verifySignature } = require('../utils/signature');
const { handleMessage } = require('../services/bot');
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

// De-dupe retried deliveries. Uses durable sqlite when available.
const SEEN_TTL = 5 * 60 * 1000;
const seen = new Map();

function isDuplicate(id) {
  if (!id) return false;
  const now = Date.now();
  if (db.getMode() === 'sqlite') {
    // Store a marker with TTL; duplicate if it already exists.
    const existing = db.kvGet('dedupe', id);
    if (existing) return true;
    db.kvSet('dedupe', id, { at: now }, SEEN_TTL);
    return false;
  }
  if (seen.size > 5000) {
    for (const [key, expires] of seen) if (expires < now) seen.delete(key);
  }
  const expires = seen.get(id);
  if (expires && expires > now) return true;
  seen.set(id, now + SEEN_TTL);
  return false;
}

// 1) Verification handshake: Meta calls this when you click "Verify and save"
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
router.post('/', (req, res) => {
  // POSTs are already authenticated by the signature, so don't rate-limit Meta's IP here.
  if (!verifySignature(req.rawBody, req.get('x-hub-signature-256'), config.appSecret)) {
    logger.warn('webhook.bad_signature');
    return res.sendStatus(401);
  }
  res.sendStatus(200); // ACK immediately, process afterwards

  const body = req.body;
  const payloadCheck = validateWebhookPayload(body);
  if (!payloadCheck.ok) { logger.warn({ errors: payloadCheck.errors }, 'webhook.invalid_payload'); return; }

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
        if (isDuplicate(msg.id)) continue;
        metrics.inc('messagesIn');
        // Persist before processing so ACKed messages survive restarts/crashes.
        Promise.resolve(enqueueWhatsAppMessage(msg)).then((enqueued) => {
          if (!enqueued) {
            // Fallback: process inline rather than lose the message.
            return handleMessage(msg);
          }
        }).catch((err) => logger.error({ err: err.message }, 'bot.enqueue_or_handle_error'));
      }
    }
  }
  return undefined;
});

module.exports = router;
