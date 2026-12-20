const express = require('express');
const config = require('./config');
const db = require('./services/db');
const metrics = require('./services/metrics');
const webhook = require('./routes/webhook');
const { logger } = require('./utils/logger');

let helmet = null;
try { helmet = require('helmet'); } catch { /* optional */ }
let pinoHttp = null;
try { pinoHttp = require('pino-http'); } catch { /* optional */ }

function isHealthAuthorized(req) {
  if (!config.healthToken) return !config.isProduction; // public in dev; minimal in prod unless token is set
  const auth = String(req.get('authorization') || '');
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const token = bearer || String(req.query.token || '');
  return Boolean(token) && token === config.healthToken;
}

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  if (helmet) app.use(helmet());
  if (pinoHttp) {
    app.use(pinoHttp({
      logger,
      autoLogging: { ignore: (req) => req.url === '/health' || req.url === '/' },
      redact: ['req.headers.authorization', 'req.headers.cookie'],
    }));
  }
  // keep the raw body: required to verify Meta's signature
  app.use(express.json({ limit: '256kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

  app.get('/', (_req, res) => res.send('Personal WhatsApp bot is running.'));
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
        storage: db.getMode(),
        messageRetentionDays: config.messageRetentionDays,
        geminiModel: config.geminiModel,
        aiTemperature: config.aiTemperature,
        replyLanguageMode: config.replyLanguageMode,
        sentryEnabled: Boolean(config.sentryDsn),
        redisEnabled: Boolean(config.redisUrl),
      };
      body.metrics = metrics.snapshot();
    }
    return res.json(body);
  });
  app.use('/webhook', webhook);

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    logger.error({ err: err.message, path: req.path }, 'request.error');
    if (config.sentryDsn) {
      try { require('@sentry/node').captureException(err); } catch {}
    }
    res.status(500).json({ error: 'internal_error' });
  });
  return app;
}

module.exports = { createApp };
