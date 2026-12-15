const express = require('express');
const config = require('./config');
const metrics = require('./services/metrics');
const webhook = require('./routes/webhook');

function createApp() {
  const app = express();
  // keep the raw body: required to verify Meta's signature
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));

  app.get('/', (_req, res) => res.send('Dream Theaters WhatsApp bot is running 🎬'));
  app.get('/health', (_req, res) => res.json({
    status: 'ok',
    uptime: process.uptime(),
    version: config.version,
    config: {
      verifyToken: Boolean(config.verifyToken),
      whatsappToken: Boolean(config.whatsappToken),
      phoneNumberId: Boolean(config.phoneNumberId),
      appSecret: Boolean(config.appSecret),
    },
    metrics: metrics.snapshot(),
  }));
  app.use('/webhook', webhook);
  return app;
}

module.exports = { createApp };
