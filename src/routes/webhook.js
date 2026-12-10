const express = require('express');
const config = require('../config');
const { verifySignature } = require('../utils/signature');
const { handleMessage } = require('../services/bot');

const router = express.Router();
const seen = new Set(); // de-dupe retried deliveries (Meta retries if we are slow)

// 1) Verification handshake: Meta calls this when you click "Verify and save"
router.get('/', (req, res) => {
  const { 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': challenge } = req.query;
  if (mode === 'subscribe' && config.verifyToken && token === config.verifyToken) {
    console.log('[webhook] verified');
    return res.status(200).send(challenge);
  }
  console.warn('[webhook] verification failed');
  res.sendStatus(403);
});

// 2) Incoming messages & status updates
router.post('/', (req, res) => {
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
      for (const s of value.statuses || []) console.log(`[webhook] status ${s.status} -> ${s.recipient_id}`);
      for (const msg of value.messages || []) {
        if (seen.has(msg.id)) continue;
        seen.add(msg.id);
        if (seen.size > 5000) seen.clear();
        handleMessage(msg).catch((err) => console.error('[bot] error:', err));
      }
    }
  }
});

module.exports = router;
