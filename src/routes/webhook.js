const express = require('express');
const config = require('../config');
const metrics = require('../services/metrics');
const { verifySignature } = require('../utils/signature');
const { handleMessage } = require('../services/bot');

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

// De-dupe retried deliveries with a TTL instead of an ever-growing Set.
const SEEN_TTL = 5 * 60 * 1000;
const seen = new Map();

function isDuplicate(id) {
  if (!id) return false;
  const now = Date.now();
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
    console.log('[webhook] verified');
    return res.status(200).send(challenge);
  }
  console.warn('[webhook] verification failed');
  return res.sendStatus(403);
});

// 2) Incoming messages & status updates
router.post('/', (req, res) => {
  // POSTs are already authenticated by the signature, so don't rate-limit Meta's IP here.
  if (!verifySignature(req.rawBody, req.get('x-hub-signature-256'), config.appSecret)) {
    console.warn('[webhook] bad signature');
    return res.sendStatus(401);
  }
  res.sendStatus(200); // ACK immediately, process afterwards

  const body = req.body;
  if (body?.object !== 'whatsapp_business_account') return;

  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      for (const status of value.statuses || []) {
        if (status.status === 'failed' || status.status === 'warning') {
          metrics.inc('deliveryFailures');
          console.warn('[webhook] delivery issue', status.status, status.recipient_id, status.errors?.[0]?.code);
        } else {
          console.log(`[webhook] status ${status.status} -> ${status.recipient_id}`);
        }
      }
      for (const msg of value.messages || []) {
        if (isDuplicate(msg.id)) continue;
        metrics.inc('messagesIn');
        handleMessage(msg).catch((err) => console.error('[bot] error:', err));
      }
    }
  }
  return undefined;
});

module.exports = router;
