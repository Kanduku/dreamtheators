const express = require('express');
const config = require('./config');
const metrics = require('./services/metrics');
const webhook = require('./routes/webhook');

function isHealthAuthorized(req) {
  if (!config.healthToken) return !config.isProduction; // public in dev; minimal in prod unless token is set
  const auth = String(req.get('authorization') || '');
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const token = bearer || String(req.query.token || '');
  return Boolean(token) && token === config.healthToken;
}

function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  // keep the raw body: required to verify Meta's signature
  app.use(express.json({ limit: '256kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

  app.get('/', (_req, res) => res.send('Personal WhatsApp bot is running 🤖'));
  app.get('/health', (req, res) => {
    const detailed = isHealthAuthorized(req);
    const body = { status: 'ok', uptime: Math.round(process.uptime()), version: config.version };
    if (detailed) {
      body.config = {
        verifyToken: Boolean(config.verifyToken),
        whatsappToken: Boolean(config.whatsappToken),
        phoneNumberId: Boolean(config.phoneNumberId),
        appSecret: Boolean(config.appSecret),
        ownerPhone: Boolean(config.ownerPhone),
        messageWebhookUrl: Boolean(config.messageWebhookUrl),
      };
      body.metrics = metrics.snapshot();
    }
    return res.json(body);
  });
  app.use('/webhook', webhook);
  return app;
}

module.exports = { createApp };
