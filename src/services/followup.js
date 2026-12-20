const config = require('../config');
const db = require('./db');
const mongo = require('./mongo');
const wa = require('./whatsapp');
const metrics = require('./metrics');
const records = require('./records');
const { logger } = require('../utils/logger');

const timers = new Map();
let scheduler = null;
let running = false;
const MAX_ATTEMPTS = 5;
const MAX_REMINDER_ATTEMPTS = 5;

function fallbackStore(phone, payload) {
  if (db.getMode() === 'sqlite') db.kvSet('followups', phone, payload, config.followupDelayMs + 24 * 60 * 60 * 1000);
}
function fallbackDelete(phone) {
  if (db.getMode() === 'sqlite') db.kvDelete('followups', phone);
}

async function deliver(phone, text) {
  const result = await wa.sendFollowUp(phone, text || undefined);
  if (!result.ok) throw Object.assign(new Error('WhatsApp follow-up delivery failed'), { code: result.status || result.error || 'send_failed' });
  try {
    await records.recordConversation(phone, 'assistant', text || 'Just checking in. Let me know if you still need help.');
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'conversation.persist_failed');
  }
  metrics.inc('followupsSent');
  logger.info({ to: 'redacted' }, 'followup.sent');
}

async function schedule(phone, text) {
  if (!config.followupEnabled || !phone) return;
  const dueAt = new Date(Date.now() + config.followupDelayMs);
  if (mongo.isEnabled()) {
    await (await mongo.collection('followups')).updateOne(
      { _id: phone },
      { $set: { phone, text: text || null, due_at: dueAt, status: 'pending', attempts: 0, updated_at: new Date() }, $setOnInsert: { created_at: new Date() } },
      { upsert: true },
    );
    return;
  }

  const existing = timers.get(phone);
  if (existing) clearTimeout(existing);
  fallbackStore(phone, { phone, text: text || null, dueAt: dueAt.getTime() });
  const timer = setTimeout(async () => {
    timers.delete(phone);
    fallbackDelete(phone);
    try { await deliver(phone, text); }
    catch (err) {
      metrics.inc('followupsFailed');
      logger.warn({ err: err.name, code: err.code }, 'followup.failed');
    }
  }, config.followupDelayMs);
  if (typeof timer.unref === 'function') timer.unref();
  timers.set(phone, timer);
}

async function cancel(phone) {
  if (mongo.isEnabled()) await (await mongo.collection('followups')).deleteOne({ _id: phone });
  const timer = timers.get(phone);
  if (timer) clearTimeout(timer);
  timers.delete(phone);
  fallbackDelete(phone);
}

async function drainMongo() {
  if (running) return;
  running = true;
  try {
    const collection = await mongo.collection('followups');
    const due = await collection.find({ status: 'pending', due_at: { $lte: new Date() } }).sort({ due_at: 1 }).limit(10).toArray();
    for (const item of due) {
      const claim = await collection.updateOne(
        { _id: item._id, status: 'pending', due_at: { $lte: new Date() } },
        { $set: { status: 'processing', processing_at: new Date(), updated_at: new Date() } },
      );
      if (!claim.modifiedCount) continue;
      try {
        await deliver(item.phone, item.text);
        await collection.deleteOne({ _id: item._id, status: 'processing' });
      } catch (err) {
        const attempts = Number(item.attempts || 0) + 1;
        const dead = attempts >= MAX_ATTEMPTS;
        await collection.updateOne(
          { _id: item._id, status: 'processing' },
          {
            $set: {
              status: dead ? 'dead' : 'pending',
              attempts,
              due_at: new Date(Date.now() + Math.min(300000, 30000 * (2 ** attempts))),
              last_error: `${err.name || 'Error'}${err.code ? ` (${err.code})` : ''}`.slice(0, 300),
              updated_at: new Date(),
            },
            $unset: { processing_at: '' },
          },
        );
        metrics.inc('followupsFailed');
        logger.warn({ id: item._id, attempts, dead, err: err.name, code: err.code }, 'followup.failed');
      }
    }
    await collection.updateMany(
      { status: 'processing', processing_at: { $lte: new Date(Date.now() - 120000) } },
      { $set: { status: 'pending', due_at: new Date(), updated_at: new Date() }, $unset: { processing_at: '' } },
    );
    await drainAdminReminders();
  } finally {
    running = false;
  }
}

async function drainAdminReminders() {
  const collection = await mongo.collection('admin_reminders');
  const now = new Date();
  const due = await collection.find({ status: 'pending', due_at: { $lte: now } })
    .sort({ due_at: 1 })
    .limit(10)
    .toArray();
  for (const reminder of due) {
    const claimed = await collection.updateOne(
      { _id: reminder._id, status: 'pending', due_at: { $lte: new Date() } },
      { $set: { status: 'processing', processing_at: new Date(), updated_at: new Date() } },
    );
    if (!claimed.modifiedCount) continue;
    try {
      const result = await wa.sendFollowUp(reminder.owner_phone, `⏰ Reminder: ${reminder.text}`);
      if (!result.ok) throw Object.assign(new Error('WhatsApp reminder delivery failed'), { code: result.status || result.error || 'send_failed' });
      await collection.updateOne(
        { _id: reminder._id, status: 'processing' },
        { $set: { status: 'delivered', delivered_at: new Date(), updated_at: new Date() }, $unset: { processing_at: '' } },
      );
      try {
        await records.recordConversation(reminder.owner_phone, 'assistant', `Reminder: ${reminder.text}`);
      } catch (err) {
        logger.error({ err: err.name, code: err.code }, 'conversation.persist_failed');
      }
      logger.info({ id: reminder._id }, 'reminder.sent');
    } catch (err) {
      const attempts = Number(reminder.attempts || 0) + 1;
      const dead = attempts >= MAX_REMINDER_ATTEMPTS;
      await collection.updateOne(
        { _id: reminder._id, status: 'processing' },
        {
          $set: {
            status: dead ? 'dead' : 'pending',
            attempts,
            due_at: new Date(Date.now() + Math.min(300000, 30000 * (2 ** attempts))),
            last_error: `${err.name || 'Error'}${err.code ? ` (${err.code})` : ''}`.slice(0, 300),
            updated_at: new Date(),
          },
          $unset: { processing_at: '' },
        },
      );
      logger.warn({ id: reminder._id, attempts, dead, err: err.name, code: err.code }, 'reminder.failed');
    }
  }
  await collection.updateMany(
    { status: 'processing', processing_at: { $lte: new Date(Date.now() - 120000) } },
    { $set: { status: 'pending', due_at: new Date(), updated_at: new Date() }, $unset: { processing_at: '' } },
  );
}

function start() {
  if (scheduler) return;
  scheduler = setInterval(() => {
    if (mongo.isEnabled()) void drainMongo().catch((err) => logger.error({ err: err.name, code: err.code }, 'followup.scheduler_failed'));
  }, 1000);
  if (typeof scheduler.unref === 'function') scheduler.unref();
  if (mongo.isEnabled()) void drainMongo().catch((err) => logger.error({ err: err.name, code: err.code }, 'followup.scheduler_failed'));
  logger.info({ mode: mongo.isEnabled() ? 'mongodb' : 'local' }, 'followup.scheduler_started');
}

function restore() {
  if (mongo.isEnabled()) { start(); return; }
  if (db.getMode() !== 'sqlite') return;
  const rows = db.kvEntries('followups');
  const now = Date.now();
  for (const [phone, value] of rows) {
    const dueAt = Number(value?.dueAt || 0);
    const delay = Math.max(0, dueAt - now);
    const timer = setTimeout(async () => {
      timers.delete(phone);
      fallbackDelete(phone);
      try { await deliver(phone, value?.text); }
      catch (err) {
        metrics.inc('followupsFailed');
        logger.warn({ err: err.name, code: err.code }, 'followup.failed');
      }
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
    timers.set(phone, timer);
  }
  if (rows.length) logger.info({ count: rows.length }, 'followup.restored');
}

function clearAll() {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
}

async function stop() {
  if (scheduler) clearInterval(scheduler);
  scheduler = null;
  clearAll();
  while (running) await new Promise((resolve) => setTimeout(resolve, 25));
}

module.exports = { schedule, cancel, restore, start, clearAll, stop, _test: { timers, drainMongo, drainAdminReminders } };
