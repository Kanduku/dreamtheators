const config = require('./config');
const db = require('./services/db');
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

if (config.missing.length) {
  const message = `Missing env vars: ${config.missing.join(', ')}`;
  if (config.strict) {
    logger.error({ missing: config.missing }, 'config.missing_refusing_start');
    process.exit(1);
  }
  logger.warn({ missing: config.missing }, 'config.missing');
}

if (config.envErrors && config.envErrors.length) {
  logger.warn({ errors: config.envErrors }, 'config.env_validation_warnings');
}

const profileIssues = getProfileIssues();
if (profileIssues.length) {
  logger.warn({ issues: profileIssues }, 'content.personalization_needed');
}

const mode = db.getMode();
logger.info({ storage: mode, dataDir: config.dataDir }, 'storage.mode');
if (mode === 'sqlite') {
  followup.restore();
  // Follow-up worker/queue is initialized lazily when Redis is configured.
  queue.start();
} else {
  queue.start();
  if (config.isProduction) {
    logger.warn('storage.sqlite_unavailable_using_jsonl_fallback');
  }
}

const server = createApp().listen(config.port, () => logger.info({ port: config.port }, 'server.listening'));

process.on('unhandledRejection', (err) => logger.error({ err: err?.message || String(err) }, 'process.unhandled_rejection'));
process.on('uncaughtException', (err) => {
  logger.error({ err: err?.message || String(err) }, 'process.uncaught_exception');
});
