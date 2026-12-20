/**
 * Follow-up scheduler.
 * - Redis/BullMQ: delayed job (shared across instances) when REDIS_URL is set.
 * - SQLite/JSON fallback: in-memory timers restored from durable store.
 */
const config = require('../config');
const db = require('./db');
const wa = require('./whatsapp');
const metrics = require('./metrics');
const { logger } = require('../utils/logger');

const timers = new Map(); // phone -> Timeout (fallback mode)
let queue = null;
let worker = null;

function canUseBull() { return Boolean(config.redisUrl); }

async function getQueue() {
  if (!canUseBull()) return null;
  if (queue) return queue;
  try {
    const { Queue, Worker } = require('bullmq');
    const IORedis = require('ioredis');
    const connection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null, enableReadyCheck: false });
    queue = new Queue('wa-followups', { connection });
    // Worker processes delayed follow-ups (runs in every instance; BullMQ distributes jobs).
    worker = new Worker('wa-followups', async (job) => {
      const { phone, text } = job.data || {};
      if (!phone) return;
      const r = await wa.sendFollowUp(phone, text || undefined);
      if (r.ok) { metrics.inc('followupsSent'); logger.info({ to: 'redacted' }, 'followup.sent'); }
      else { metrics.inc('followupsFailed'); throw new Error('followup_send_failed'); }
    }, { connection, concurrency: 2 });
    worker.on('failed', (job, err) => logger.warn({ jobId: job?.id, err: err?.message }, 'followup.job_failed'));
    return queue;
  } catch (err) {
    logger.warn({ err: err.message }, 'followup.bullmq_unavailable');
    return null;
  }
}

function fallbackStore(phone, payload) {
  if (db.getMode() === 'sqlite') db.kvSet('followups', phone, payload, config.followupDelayMs + 60000);
}
function fallbackDelete(phone) {
  if (db.getMode() === 'sqlite') db.kvDelete('followups', phone);
}

async function schedule(phone, text) {
  if (!config.followupEnabled || !phone) return;
  if (canUseBull()) {
    const q = await getQueue();
    if (q) {
      const jobId = `followup:${phone}`;
      try { await q.remove(jobId); } catch {}
      await q.add('followup', { phone, text: text || null }, {
        jobId,
        delay: config.followupDelayMs,
        attempts: 3,
        backoff: { type: 'exponential', delay: 30000 },
        removeOnComplete: 100,
        removeOnFail: 100,
      });
      return;
    }
  }
  // fallback
  const existing = timers.get(phone);
  if (existing) clearTimeout(existing);
  const payload = { phone, text: text || null, dueAt: Date.now() + config.followupDelayMs };
  fallbackStore(phone, payload);
  const t = setTimeout(async () => {
    timers.delete(phone);
    fallbackDelete(phone);
    try {
      const r = await wa.sendFollowUp(phone, text);
      if (r.ok) { metrics.inc('followupsSent'); logger.info('followup.sent'); }
      else { metrics.inc('followupsFailed'); }
    } catch (err) {
      metrics.inc('followupsFailed');
      logger.warn({ err: err.message }, 'followup.failed');
    }
  }, config.followupDelayMs);
  if (typeof t.unref === 'function') t.unref();
  timers.set(phone, t);
}

async function cancel(phone) {
  if (canUseBull()) {
    const q = await getQueue();
    if (q) { try { await q.remove(`followup:${phone}`); } catch {} }
  }
  const t = timers.get(phone);
  if (t) clearTimeout(t);
  timers.delete(phone);
  fallbackDelete(phone);
}

function restore() {
  if (canUseBull() || db.getMode() !== 'sqlite') return;
  const rows = db.kvEntries('followups');
  const now = Date.now();
  for (const [phone, value] of rows) {
    const dueAt = Number(value?.dueAt || 0);
    const delay = Math.max(0, dueAt - now);
    const text = value?.text || null;
    const t = setTimeout(async () => {
      timers.delete(phone);
      fallbackDelete(phone);
      try { const r = await wa.sendFollowUp(phone, text); if (r.ok) metrics.inc('followupsSent'); } catch { metrics.inc('followupsFailed'); }
    }, delay);
    if (typeof t.unref === 'function') t.unref();
    timers.set(phone, t);
  }
  if (rows.length) logger.info({ count: rows.length }, 'followup.restored');
}

function clearAll() {
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
}

async function stop() {
  clearAll();
  try { if (worker) await worker.close(); } catch {}
  try { if (queue) await queue.close(); } catch {}
  worker = null; queue = null;
}

module.exports = { schedule, cancel, restore, clearAll, getQueue, stop, _test: { timers } };
