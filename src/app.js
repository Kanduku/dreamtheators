const express = require('express');
const config = require('./config');
const db = require('./services/db');
const metrics = require('./services/metrics');
const webhook = require('./routes/webhook');
const admin = require('./routes/admin');
const path = require('path');
const fs = require('fs');
const { logger } = require('./utils/logger');
const { correlationMiddleware } = require('./middleware/correlation.middleware');
const { observabilityMiddleware } = require('./middleware/observability.middleware');

let helmet = null;
try { helmet = require('helmet'); } catch { /* optional */ }
let pinoHttp = null;
try { pinoHttp = require('pino-http'); } catch { /* optional */ }

function createApp() {
  const app = express();
  const frontendBuild = path.resolve(__dirname, '../../frontend/build');
  const hasFrontendBuild = fs.existsSync(frontendBuild);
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
  app.use(correlationMiddleware);
  app.use(observabilityMiddleware);
  // keep the raw body: required to verify Meta's signature
  app.use(express.json({ limit: '256kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

  app.get('/', (_req, res) => {
    if (hasFrontendBuild) return res.sendFile(path.join(frontendBuild, 'index.html'));
    return res.send('Personal WhatsApp bot is running.');
  });
  app.get('/health', (_req, res) => {
    const detailed = !config.isProduction;
    const body = {
      status: 'ok',
      uptime: Math.round(process.uptime()),
      version: config.version,
      responderId: config.responderId,
      phoneNumberIdSuffix: config.phoneNumberId ? String(config.phoneNumberId).slice(-4) : null,
    };
    if (detailed) {
      body.config = {
        verifyToken: Boolean(config.verifyToken),
        whatsappToken: Boolean(config.whatsappToken),
        phoneNumberId: Boolean(config.phoneNumberId),
        appSecret: Boolean(config.appSecret),
        ownerPhone: Boolean(config.ownerPhone),
        storage: db.getMode(),
        messageRetentionDays: config.messageRetentionDays,
        geminiModel: config.geminiModel,
        aiTemperature: config.aiTemperature,
        sentryEnabled: Boolean(config.sentryDsn),
      };
      body.metrics = metrics.snapshot();
    }
    return res.json(body);
  });
  app.use('/api/admin', admin);
  app.use('/webhook', webhook);
  if (hasFrontendBuild) {
    app.use(express.static(frontendBuild));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path.startsWith('/webhook')) return next();
      return res.sendFile(path.join(frontendBuild, 'index.html'));
    });
  }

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
