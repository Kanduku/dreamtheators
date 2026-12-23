/**
 * Best-effort, additive event publishing for existing code paths.
 * Never throws into legacy flows; only emits when MongoDB is enabled.
 */
const mongo = require('./mongo');
const { logger } = require('../utils/logger');

async function emit(name, payload = {}, options = {}) {
  if (!mongo.isEnabled()) return false;
  try {
    const eventEngine = require('./event-engine.service');
    await eventEngine.publish(name, payload, {
      correlationId: options.correlationId || null,
      actor: options.actor || 'system',
      source: options.source || 'legacy_hook',
      idempotencyKey: options.idempotencyKey || null,
    });
    return true;
  } catch (err) {
    logger.warn({ err: err.name, event: name }, 'event_emitter.publish_failed');
    return false;
  }
}

module.exports = { emit };
