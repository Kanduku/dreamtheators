const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const config = require('../config');
const db = require('./db');
const mongo = require('./mongo');
const bot = require('./bot');
const { logger } = require('../utils/logger');
const { sanitizeIncomingMessage } = require('../utils/privacy');
const observability = require('./observability.service');

const MAX_ATTEMPTS = 8;
const POLL_INTERVAL_MS = 500;
const LOCK_TTL_MS = 120000;
const BURST_WINDOW_MS = 2000;
const MAX_BURST_MESSAGES = 10;
const MAX_BURST_TEXT_CHARS = 4000;
let timer = null;
let workerInterval = null;
let draining = false;
let fileQueue = Promise.resolve();
const workerId = `${process.pid}:${randomUUID()}`;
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
    return raw.split('\n').filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function writeJsonl(file, rows) {
  ensureDir();
  const tmp = file + '.tmp';
  await fs.promises.writeFile(tmp, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
  await fs.promises.rename(tmp, file);
}

function eventId(msg) {
  return msg?.id ? `wa:${String(msg.id)}` : `wa:anonymous:${randomUUID()}`;
}

function burstText(message) {
  return message?.type === 'text' && typeof message.text?.body === 'string'
    ? message.text.body.trim()
    : '';
}

function isBurstCandidate(message) {
  const text = burstText(message);
  if (!text || message.context || text.length > MAX_BURST_TEXT_CHARS || text.startsWith('/')) return false;
  return !/^(?:stop|unsubscribe|cancel messages|opt out|remove me|no more messages|do not message me|don't message me|cancel|exit|reset|menu|help|about|projects|contact|message)[!. ]*$/i.test(text);
}

async function collectBurstEvents(event, events) {
  if (event.kind !== 'wa_message' || !isBurstCandidate(event.payload)) return [];
  const ownerPhone = String(config.ownerPhone || '').replace(/\D/g, '');
  if (ownerPhone && String(event.sender || '').replace(/\D/g, '') === ownerPhone) return [];
  const firstAt = new Date(event.created_at || 0).getTime();
  if (!Number.isFinite(firstAt) || firstAt <= 0) return [];
  const deadline = firstAt + BURST_WINDOW_MS;
  const waitMs = deadline - Date.now();
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));

  const following = await events.find({
    sender: event.sender,
    sequence: { $gt: event.sequence },
    status: 'pending',
  }).sort({ sequence: 1 }).limit(MAX_BURST_MESSAGES - 1).toArray();
  const selected = [];
  let totalChars = burstText(event.payload).length;

  for (const candidate of following) {
    const createdAt = new Date(candidate.created_at || 0).getTime();
    const text = burstText(candidate.payload);
    if (!Number.isFinite(createdAt) || createdAt > deadline || !isBurstCandidate(candidate.payload)) break;
    if (totalChars + text.length + 1 > MAX_BURST_TEXT_CHARS) break;

    const now = new Date();
    const claimed = await events.updateOne(
      { _id: candidate._id, status: 'pending', next_run_at: { $lte: now } },
      { $set: { status: 'processing', worker_id: workerId, processing_started_at: now, updated_at: now } },
    );
    if (!claimed.modifiedCount) break;
    selected.push(candidate);
    totalChars += text.length + 1;
  }
  return selected;
}

function mergeBurstPayload(events) {
  if (events.length < 2) return events[0].payload;
  const messages = events.map((event) => event.payload);
  return {
    ...messages[0],
    text: { ...messages[0].text, body: messages.map(burstText).join('\n') },
    burst_messages: messages,
  };
}

async function enqueueWhatsAppMessage(msg) {
  const safeMessage = sanitizeIncomingMessage(msg);
  if (mongo.isEnabled()) {
    const id = eventId(msg);
    try {
      await mongo.transaction(async (database, session) => {
        const counter = await database.collection('webhook_sequences').findOneAndUpdate(
          { _id: 'webhook_events' },
          { $inc: { value: 1 } },
          { upsert: true, returnDocument: 'after', session },
        );
        const sequence = Number(counter?.value?.value ?? counter?.value);
        if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error('MongoDB did not allocate a queue sequence');
        await database.collection('webhook_events').insertOne({
          _id: id,
          kind: 'wa_message',
          payload: safeMessage,
          sender: String(safeMessage?.from || ''),
          sequence,
          status: 'pending',
          attempts: 0,
          next_run_at: new Date(),
          created_at: new Date(),
          updated_at: new Date(),
          last_error: null,
        }, { session });
      });
      return true;
    } catch (err) {
      if (err.code === 11000) return true;
      logger.error({ err: err.name, code: err.code }, 'queue.mongo_enqueue_failed');
      return false;
    }
  }

  const id = eventId(msg);
  if (db.getMode() === 'sqlite') {
    const ok = db.enqueueEvent(id, 'wa_message', safeMessage);
    if (ok) scheduleDrain(50);
    return ok;
  }

  const job = fileQueue.then(async () => {
    const rows = await readJsonl(queueFile());
    if (rows.some((row) => row.id === id)) return false;
    rows.push({ id, kind: 'wa_message', payload: safeMessage, attempts: 0, nextAt: Date.now(), createdAt: Date.now() });
    await writeJsonl(queueFile(), rows);
    return true;
  });
  fileQueue = job.then(() => {}, () => {});
  try {
    const ok = await job;
    scheduleDrain(50);
    return ok !== false;
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'queue.enqueue_failed');
    return false;
  }
}

async function acquireSenderLock(sender) {
  const locks = await mongo.collection('sender_locks');
  const token = `${workerId}:${randomUUID()}`;
  const now = new Date();
  const lease = new Date(now.getTime() + LOCK_TTL_MS);
  try {
    const updated = await locks.updateOne(
      { _id: sender, lease_until: { $lte: now } },
      { $set: { token, lease_until: lease, updated_at: now } },
    );
    if (updated.matchedCount) return token;
    await locks.insertOne({ _id: sender, token, lease_until: lease, updated_at: now });
    return token;
  } catch (err) {
    if (err.code === 11000) return null;
    throw err;
  }
}

async function processMongoEvent(event, events) {
  const sender = String(event.sender || event.payload?.from || event._id);
  const token = await acquireSenderLock(sender);
  if (!token) return;
  try {
    const earlier = await events.findOne({
      sender,
      sequence: { $lt: event.sequence },
      status: { $in: ['pending', 'processing'] },
    }, { projection: { _id: 1 } });
    if (earlier) return;

    const now = new Date();
    const claimed = await events.updateOne(
      { _id: event._id, status: 'pending', next_run_at: { $lte: now } },
      { $set: { status: 'processing', worker_id: workerId, processing_started_at: now, updated_at: now } },
    );
    if (!claimed.modifiedCount) return;

    let burstEvents = [];
    try {
      if (event.kind !== 'wa_message') throw new Error(`Unknown event kind: ${event.kind}`);
      burstEvents = await collectBurstEvents(event, events);
      const batch = [event, ...burstEvents];
      await bot.handleMessage(mergeBurstPayload(batch));
      await Promise.all(batch.map((item) => events.updateOne(
        { _id: item._id, status: 'processing', worker_id: workerId },
        { $set: { status: 'done', updated_at: new Date(), last_error: null }, $unset: { worker_id: '', processing_started_at: '' } },
      )));
    } catch (err) {
      const attempts = Number(event.attempts || 0) + 1;
      const dead = attempts >= MAX_ATTEMPTS;
      const delay = Math.min(300000, 1000 * (2 ** Math.min(attempts, 8)));
      const lastError = `${err.name || 'Error'}${err.code ? ` (${err.code})` : ''}`.slice(0, 300);
      const retryAt = new Date(Date.now() + delay);
      await events.updateOne(
        { _id: event._id, status: 'processing', worker_id: workerId },
        {
          $set: {
            status: dead ? 'dead' : 'pending',
            attempts,
            next_run_at: retryAt,
            last_error: lastError,
            updated_at: new Date(),
          },
          $unset: { worker_id: '', processing_started_at: '' },
        },
      );
      await Promise.all(burstEvents.map((item) => events.updateOne(
        { _id: item._id, status: 'processing', worker_id: workerId },
        { $set: { status: 'pending', next_run_at: retryAt, updated_at: new Date() }, $unset: { worker_id: '', processing_started_at: '' } },
      )));
      logger.error({ id: event._id, attempts, dead, err: err.name, code: err.code }, 'queue.event_failed');
    }
  } finally {
    await (await mongo.collection('sender_locks')).deleteOne({ _id: sender, token });
  }
}

async function drainMongo() {
  const events = await mongo.collection('webhook_events');
  await events.updateMany(
    { status: 'processing', processing_started_at: { $lte: new Date(Date.now() - LOCK_TTL_MS) } },
    {
      $set: { status: 'pending', next_run_at: new Date(), updated_at: new Date(), last_error: 'worker lease expired' },
      $unset: { worker_id: '', processing_started_at: '' },
    },
  );
  const candidates = await events.find({
    status: 'pending',
    next_run_at: { $lte: new Date() },
  }).sort({ sequence: 1 }).limit(Math.max(1, Number(config.queueConcurrency) || 1)).toArray();
  await Promise.all(candidates.map((event) => processMongoEvent(event, events)));
}

function scheduleDrain(delay = POLL_INTERVAL_MS) {
  if (timer) return;
  timer = setTimeout(() => { timer = null; void drain(); }, delay);
  if (typeof timer.unref === 'function') timer.unref();
}

async function drainSqlite() {
  db.recoverStaleEvents(LOCK_TTL_MS);
  for (;;) {
    const batch = db.claimEvents(10);
    if (!batch.length) break;
    for (const event of batch) {
      try {
        if (event.kind !== 'wa_message') throw new Error(`Unknown event kind: ${event.kind}`);
        await bot.handleMessage(event.payload);
        db.completeEvent(event.id);
      } catch (err) {
        logger.error({ id: event.id, err: err.name, code: err.code }, 'queue.event_failed');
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
      if (row.kind !== 'wa_message') throw new Error(`Unknown event kind: ${row.kind}`);
      await bot.handleMessage(row.payload);
      changed = true;
    } catch (err) {
      row.attempts = (row.attempts || 0) + 1;
      row.lastError = `${err.name || 'Error'}${err.code ? ` (${err.code})` : ''}`.slice(0, 300);
      if (row.attempts >= MAX_ATTEMPTS) {
        await appendJsonl(deadFile(), { ...row, failedAt: new Date().toISOString() });
      } else {
        row.nextAt = Date.now() + Math.min(300000, 1000 * (2 ** Math.min(row.attempts, 8)));
        remaining.push(row);
      }
      changed = true;
      logger.error({ id: row.id, attempts: row.attempts, err: err.name, code: err.code }, 'queue.event_failed');
    }
  }
  if (changed) await writeJsonl(queueFile(), remaining.filter(Boolean));
}

async function drain() {
  if (draining) return;
  draining = true;
  try {
    if (mongo.isEnabled()) await drainMongo();
    else if (db.getMode() === 'sqlite') await drainSqlite();
    else await drainJson();
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'queue.drain_failed');
  } finally {
    draining = false;
  }
}

function start() {
  if (workerInterval) return { started: true, mode: mongo.isEnabled() ? 'mongodb' : db.getMode() };
  workerInterval = setInterval(() => scheduleDrain(0), POLL_INTERVAL_MS);
  if (typeof workerInterval.unref === 'function') workerInterval.unref();
  timer = null;
  scheduleDrain(0);
  const mode = mongo.isEnabled() ? 'mongodb' : db.getMode() === 'sqlite' ? 'sqlite' : 'jsonl';
  logger.info({ mode, concurrency: config.queueConcurrency }, 'queue.worker_started');
  return { started: true, mode };
}

async function stop() {
  if (workerInterval) { clearInterval(workerInterval); workerInterval = null; }
  if (timer) { clearTimeout(timer); timer = null; }
  if (draining) {
    while (draining) await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

module.exports = { enqueueWhatsAppMessage, start, stop, drain, _test: { acquireSenderLock, processMongoEvent } };
