const config = require('./config');
const db = require('./services/db');
const mongo = require('./services/mongo');
const { logger } = require('./utils/logger');

// Optional Sentry (alerts + diagnostics). No-op if not installed/configured.
if (config.sentryDsn) {
  try {
    const Sentry = require('@sentry/node');
    Sentry.init({
      dsn: config.sentryDsn,
      environment: config.isProduction ? 'production' : 'development',
      release: config.version,
      tracesSampleRate: 0,
    });
    logger.info('sentry.enabled');
  } catch (err) {
    logger.warn({ err: err.message }, 'sentry.init_failed');
  }
}

const { createApp } = require('./app');
const { getProfileIssues } = require('./data/content');
const followup = require('./services/followup');
const queue = require('./services/queue');
const eventEngine = require('./services/event-engine.service');
const executor = require('./services/workflow-executor.service');
let httpServer = null;
let shuttingDown = false;

async function start() {
  if (config.missing.length) {
    if (config.strict) {
      logger.error({ missing: config.missing }, 'config.missing_refusing_start');
      process.exitCode = 1;
      return;
    }
    logger.warn({ missing: config.missing }, 'config.missing');
  }

  if (config.envErrors && config.envErrors.length) {
    logger.warn({ errors: config.envErrors }, 'config.env_validation_warnings');
  }

  if (mongo.isEnabled()) {
    try {
      await mongo.connect();
      logger.info({ database: config.mongoDatabase }, 'mongodb.connected');
    } catch (err) {
      logger.error(mongo.connectionErrorDetails(err), 'mongodb.connection_failed');
      process.exitCode = 1;
      return;
    }
  }

  const profileIssues = getProfileIssues();
  if (profileIssues.length) {
    logger.warn({ issues: profileIssues }, 'content.personalization_needed');
  }

  const mode = db.getMode();
  logger.info({
    storage: mode,
    messageStorage: mongo.isEnabled() ? 'mongodb' : mode,
    sessionStorage: mongo.isEnabled() ? 'mongodb' : mode,
    ragCache: mongo.isEnabled() ? 'mongodb' : config.dataDir,
    dataDir: config.dataDir,
  }, 'storage.mode');
  logger.info({
    model: config.geminiModel || 'gemini-3.6-flash',
    aiEnabled: config.aiEnabled,
    hasGeminiKey: Boolean(config.geminiApiKey),
  }, 'ai.configuration');
  if (!mongo.isEnabled() && config.isProduction) {
    logger.error('mongodb.required_for_production');
    process.exitCode = 1;
    return;
  }
  logger.info({
    responderId: config.responderId,
    phoneNumberIdSuffix: config.phoneNumberId ? String(config.phoneNumberId).slice(-4) : null,
  }, 'service.identity');
  if (mode === 'sqlite') followup.restore();
  if (mongo.isEnabled()) {
    eventEngine.registerBuiltins();
    void executor.recoverStaleRuns().catch((err) => logger.warn({ err: err.name }, 'workflow_engine.recovery_failed'));
    eventEngine.start();
  }
  queue.start();
  followup.start();

  httpServer = createApp().listen(config.port, () => logger.info({ port: config.port }, 'server.listening'));
  httpServer.on('error', (err) => {
    logger.error({ err: err.name, code: err.code }, 'server.listen_failed');
    process.exitCode = 1;
  });
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'server.shutdown_started');
  const closeHttp = httpServer
    ? new Promise((resolve) => httpServer.close((err) => {
      if (err) logger.error({ err: err.name, code: err.code }, 'server.http_close_failed');
      resolve();
    }))
    : Promise.resolve();
  await Promise.all([eventEngine.stop(), queue.stop(), followup.stop(), closeHttp]);
  await mongo.close();
  db.close();
  logger.info('server.shutdown_complete');
}

process.once('SIGTERM', () => { void shutdown('SIGTERM').catch((err) => logger.error({ err: err.name }, 'server.shutdown_failed')); });
process.once('SIGINT', () => { void shutdown('SIGINT').catch((err) => logger.error({ err: err.name }, 'server.shutdown_failed')); });
process.on('unhandledRejection', (err) => logger.error({ err: err?.message || String(err) }, 'process.unhandled_rejection'));
process.on('uncaughtException', (err) => {
  logger.error({ err: err?.message || String(err) }, 'process.uncaught_exception');
});

void start();

