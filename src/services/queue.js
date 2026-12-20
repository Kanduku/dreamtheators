const fs = require('fs');
const path = require('path');
const config = require('../config');
const db = require('./db');
const { handleMessage } = require('./bot');
const { logger } = require('../utils/logger');

let timer = null;
let draining = false;
let fileQueue = Promise.resolve();
let bull = null; // { queue, worker, events }

const queueFile = () => path.join(config.dataDir, 'event-queue.jsonl');
const deadFile = () => path.join(config.dataDir, 'event-dead.jsonl');

function ensureDir() { fs.mkdirSync(config.dataDir, { recursive: true }); }

async function appendJsonl(file, obj) {
  ensureDir();
  await fs.promises.appendFile(file, JSON.stringify(obj) + '\n', 'utf8');
}

async function readJsonl(file) {
  try {
    const raw = await fs.promises.readFile(file, 'utf8');
    return raw.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function writeJsonl(file, rows) {
  ensureDir();
  const tmp = file + '.tmp';
  await fs.promises.writeFile(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
  await fs.promises.rename(tmp, file);
}

function canUseBull() {
  return Boolean(config.redisUrl);
}

async function startBull() {
  if (bull || !canUseBull()) return bull;
  try {
    const { Queue, Worker } = require('bullmq');
    const IORedis = require('ioredis');
    const connection = new IORedis(config.redisUrl, { maxRetriesPerRequest: null, enableReadyCheck: false });
    const queue = new Queue('wa-events', { connection });
    const worker = new Worker('wa-events', async (job) => {
      if (job.name === 'wa_message') await handleMessage(job.data.msg);
      else logger.warn({ name: job.name }, 'queue.unknown_job');
    }, { connection, concurrency: Number(config.queueConcurrency) || 5 });
    worker.on('failed', async (job, err) => {
      const attempts = job?.opts?.attempts || 1;
      const made = job?.attemptsMade || 0;
      logger.error({ jobId: job?.id, attemptsMade: made, attempts, err: err?.message }, 'queue.job_failed');
      if (made >= attempts) {
        try { const { Queue } = require('bullmq'); const dlq = new Queue('wa-events-dlq', { connection }); await dlq.add('dead', { name: job?.name, data: job?.data, err: err?.message, failedAt: new Date().toISOString() }, { removeOnComplete: 1000 }); await dlq.close(); } catch {}
      }
    });
    bull = { queue, worker, connection };
    logger.info('queue.bullmq_enabled');
    return bull;
  } catch (err) {
    logger.warn({ err: err.message }, 'queue.bullmq_unavailable_fallback');
    return null;
  }
}

async function enqueueWhatsAppMessage(msg) {
  const id = msg?.id ? `wa:${msg.id}` : `wa:nomsg:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  if (canUseBull()) {
    const b = await startBull();
    if (b) {
      await b.queue.add('wa_message', { msg }, {
        jobId: id,
        attempts: 5,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: 1000,
        removeOnFail: 1000,
      });
      return true;
    }
  }
  if (db.getMode() === 'sqlite') {
    const ok = db.enqueueEvent(id, 'wa_message', msg);
    if (ok) scheduleDrain(50);
    return ok;
  }
  // JSON durable fallback (awaited so webhook can ACK only after persist)
  const job = fileQueue.then(async () => {
    const rows = await readJsonl(queueFile());
    if (rows.some((r) => r.id === id)) return false;
    rows.push({ id, kind: 'wa_message', payload: msg, attempts: 0, nextAt: Date.now(), createdAt: Date.now() });
    await writeJsonl(queueFile(), rows);
    return true;
  });
  fileQueue = job.then(() => {}, () => {});
  try {
    const ok = await job;
    scheduleDrain(50);
    return ok !== false;
  } catch (err) {
    logger.error({ err: err.message }, 'queue.enqueue_failed');
    return false;
  }
}

function scheduleDrain(delay = 500) {
  if (timer) return;
  timer = setTimeout(() => { timer = null; void drain(); }, delay);
  if (typeof timer.unref === 'function') timer.unref();
}

async function drainSqlite() {
  db.recoverStaleEvents(60000);
  for (;;) {
    const batch = db.claimEvents(10);
    if (!batch.length) break;
    for (const event of batch) {
      try {
        if (event.kind === 'wa_message') await handleMessage(event.payload);
        else logger.warn({ kind: event.kind }, 'queue.unknown_event');
        db.completeEvent(event.id);
      } catch (err) {
        logger.error({ id: event.id, err: err.message }, 'queue.event_failed');
        db.failEvent(event.id, event.attempts, err);
      }
    }
  }
}

async function drainJson() {
  await fileQueue;
  const rows = await readJsonl(queueFile());
  if (!rows.length) return;
  const now = Date.now();
  let changed = false;
  const remaining = [];
  for (const row of rows) {
    if (!row || row.nextAt > now) { remaining.push(row); continue; }
    try {
      if (row.kind === 'wa_message') await handleMessage(row.payload);
      changed = true; // processed, drop it
    } catch (err) {
      row.attempts = (row.attempts || 0) + 1;
      row.lastError = String(err?.message || err).slice(0, 500);
      if (row.attempts >= 5) {
        await appendJsonl(deadFile(), { ...row, failedAt: new Date().toISOString() });
      } else {
        row.nextAt = Date.now() + Math.min(30000, 1000 * 2 ** row.attempts);
        remaining.push(row);
      }
      changed = true;
      logger.error({ id: row.id, err: err.message }, 'queue.event_failed');
    }
  }
  if (changed) await writeJsonl(queueFile(), remaining.filter(Boolean));
}

async function drain() {
  if (draining) return;
  draining = true;
  try {
    if (db.getMode() === 'sqlite') await drainSqlite();
    else await drainJson();
  } catch (err) {
    logger.error({ err: err.message }, 'queue.drain_failed');
  } finally {
    draining = false;
  }
}

function start() {
  if (canUseBull()) {
    void startBull();
    logger.info('queue.mode_bullmq_requested');
    return { started: true, mode: 'bullmq' };
  }
  scheduleDrain(100);
  const sweep = setInterval(() => scheduleDrain(10), 5000);
  if (typeof sweep.unref === 'function') sweep.unref();
  logger.info({ mode: db.getMode() === 'sqlite' ? 'sqlite' : 'jsonl' }, 'queue.durable_enabled');
  return { started: true, mode: db.getMode() === 'sqlite' ? 'sqlite' : 'jsonl' };
}

async function stop() {
  if (timer) { clearTimeout(timer); timer = null; }
  if (bull) {
    try { await bull.worker.close(); await bull.queue.close(); await bull.connection.quit(); } catch {}
    bull = null;
  }
}

module.exports = { enqueueWhatsAppMessage, start, stop, drain, _test: { stop } };
