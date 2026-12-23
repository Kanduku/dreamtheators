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
const MAX_SCHEDULED_ATTEMPTS = 5;

function fallbackStore(phone, payload) {
  if (db.getMode() === 'sqlite') db.kvSet('followups', phone, payload, config.followupDelayMs + 24 * 60 * 60 * 1000);
}
function fallbackDelete(phone) {
  if (db.getMode() === 'sqlite') db.kvDelete('followups', phone);
}

async function publishEvent(name, payload, options = {}) {
  await require('./event-emitter').emit(name, payload, options);
}

async function deliver(phone, text, followupId = null) {
  const result = await wa.sendFollowUp(phone, text || undefined);
  if (!result.ok) throw Object.assign(new Error('WhatsApp follow-up delivery failed'), { code: result.status || result.error || 'send_failed' });
  try {
    await records.recordConversation(phone, 'assistant', text || 'Just checking in. Let me know if you still need help.', {
      messageId: result.waMessageIds?.[0],
      turnId: followupId ? `followup:${followupId}` : null,
      speaker: 'bot',
      source: 'followup',
    });
  } catch (err) {
    logger.error({ err: err.name, code: err.code }, 'conversation.persist_failed');
  }
  metrics.inc('followupsSent');
  logger.info({ to: 'redacted' }, 'followup.sent');
  await publishEvent('followup.sent', { phone, followup_id: followupId ? String(followupId) : undefined }, { source: 'followup' });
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
        await deliver(item.phone, item.text, item._id);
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
        if (dead) await publishEvent('followup.failed', { phone: item.phone, reason: `${err.name || 'Error'}${err.code ? ` (${err.code})` : ''}` }, { source: 'followup' });
      }
    }
    await collection.updateMany(
      { status: 'processing', processing_at: { $lte: new Date(Date.now() - 120000) } },
      { $set: { status: 'pending', due_at: new Date(), updated_at: new Date() }, $unset: { processing_at: '' } },
    );
    await drainAdminReminders();
    await drainScheduledMessages();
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

async function drainScheduledMessages() {
  const collection = await mongo.collection('scheduled_messages');
  const now = new Date();
  const due = await collection.find({ status: 'pending', send_at: { $lte: now } })
    .sort({ send_at: 1 })
    .limit(5)
    .toArray();
  for (const scheduled of due) {
    const claimed = await collection.updateOne(
      { _id: scheduled._id, status: 'pending', send_at: { $lte: new Date() } },
      { $set: { status: 'processing', processing_at: new Date(), updated_at: new Date() } },
    );
    if (!claimed.modifiedCount) continue;
    try {
      const ids = Array.isArray(scheduled.recipient_ids) ? scheduled.recipient_ids : [];
      if (!ids.length) throw new Error('Scheduled message has no recipients');
      const contacts = await (await mongo.collection('whatsapp_contacts'))
        .find({ _id: { $in: ids } }, { projection: { _id: 1, phone: 1, name: 1, opted_in: 1 } })
        .toArray();
      const contactsById = new Map(contacts.map((contact) => [String(contact._id), contact]));
      const existing = Array.isArray(scheduled.results) ? scheduled.results : [];
      const doneIds = new Set(existing.filter((r) => ['sent', 'skipped', 'failed'].includes(r.status)).map((r) => String(r.id)));
      const results = existing.slice();
      for (const id of ids) {
        const key = String(id);
        if (doneIds.has(key)) continue;
        const contact = contactsById.get(key);
        if (!contact || !contact.opted_in) {
          results.push({ id: key, phone: contact?.phone, status: 'skipped', reason: contact ? 'opted_out' : 'not_found', at: new Date() });
          doneIds.add(key);
          await collection.updateOne({ _id: scheduled._id }, { $set: { results, updated_at: new Date() } });
          continue;
        }
        if (/^\d{10}$/.test(String(contact.phone || ''))) {
          results.push({
            id: key,
            phone: contact.phone,
            status: 'failed',
            reason: 'Phone number is missing its country code; re-add it in international format.',
            at: new Date(),
          });
          doneIds.add(key);
          await collection.updateOne({ _id: scheduled._id }, { $set: { results, updated_at: new Date() } });
          continue;
        }
        const scheduledTracking = {
          scheduledMessageId: String(scheduled._id),
          scheduledRecipientId: key,
        };
        const sendingResult = { id: key, phone: contact.phone, status: 'sending', at: new Date(), wa_message_ids: [] };
        const previousResultIndex = results.findIndex((item) => String(item.id) === key);
        if (previousResultIndex >= 0) results[previousResultIndex] = sendingResult;
        else results.push(sendingResult);
        await collection.updateOne({ _id: scheduled._id }, { $set: { results, updated_at: new Date() } });
        const personalized = records.renderTemplateMessage(scheduled.message, contact);
        let result;
        if (scheduled.kind === 'template' && scheduled.template?.name) {
          result = await wa.template(contact.phone, scheduled.template.name, scheduled.template.languageCode || undefined, scheduled.template.components, scheduledTracking);
        } else if (scheduled.kind === 'media' && scheduled.media?.link) {
          result = await wa.media(contact.phone, { ...scheduled.media, caption: records.renderTemplateMessage(scheduled.media.caption || scheduled.message || '', contact), tracking: scheduledTracking });
        } else {
          result = await wa.text(contact.phone, personalized, scheduledTracking);
        }
        const savedScheduled = typeof collection.findOne === 'function'
          ? await collection.findOne({ _id: scheduled._id })
          : null;
        const savedResult = savedScheduled?.results?.find((item) => String(item.id) === key);
        const delivery = savedResult?.delivery_status
          ? { delivery_status: savedResult.delivery_status, ...(savedResult.delivery_error && { delivery_error: savedResult.delivery_error }) }
          : { delivery_status: result.ok ? 'accepted' : 'failed' };
        const waMessageIds = Array.isArray(result.waMessageIds)
          ? result.waMessageIds
          : result.waMessageId ? [result.waMessageId] : [];
        const resultIndex = results.findIndex((item) => String(item.id) === key);
        if (!result.ok) {
          results[resultIndex] = { ...sendingResult, ...delivery, wa_message_ids: waMessageIds, status: 'failed', reason: wa.failureReason(result), at: new Date() };
        } else {
          results[resultIndex] = { ...sendingResult, ...delivery, wa_message_ids: waMessageIds, status: 'sent', at: new Date() };
        }
        doneIds.add(key);
        await collection.updateOne({ _id: scheduled._id }, { $set: { results, updated_at: new Date() } });
      }
      const sentCount = results.filter((r) => r.status === 'sent').length;
      const failedCount = results.filter((r) => r.status === 'failed').length;
      const failureReason = results.find((result) => result.status === 'failed')?.reason || 'some recipients failed';
      const finalStatus = failedCount > 0 && sentCount > 0 ? 'partial' : failedCount > 0 ? 'dead' : 'sent';
      const nextRun = records.computeNextRun(scheduled.send_at, scheduled.recurrence);
      const update = nextRun
        ? {
            $set: {
              status: 'pending',
              send_at: nextRun,
              last_sent_at: new Date(),
              last_results: results,
              results: [],
              runs: Number(scheduled.runs || 0) + 1,
              attempts: 0,
              updated_at: new Date(),
              last_error: failedCount ? failureReason : null,
            },
            $unset: { processing_at: '' },
          }
        : {
            $set: { status: finalStatus, sent_at: new Date(), results, runs: Number(scheduled.runs || 0) + 1, updated_at: new Date(), last_error: failedCount ? failureReason : null },
            $unset: { processing_at: '' },
          };
      await collection.updateOne({ _id: scheduled._id, status: 'processing' }, update);
      logger.info({ id: scheduled._id, sent: sentCount, failed: failedCount, recurring: Boolean(nextRun) }, 'scheduled_message.sent');
    } catch (err) {
      const attempts = Number(scheduled.attempts || 0) + 1;
      const dead = attempts >= MAX_SCHEDULED_ATTEMPTS;
      await collection.updateOne(
        { _id: scheduled._id, status: 'processing' },
        {
          $set: {
            status: dead ? 'dead' : 'pending',
            attempts,
            send_at: new Date(Date.now() + Math.min(300000, 30000 * (2 ** attempts))),
            last_error: `${err.name || 'Error'}${err.code ? ` (${err.code})` : ''}`.slice(0, 300),
            updated_at: new Date(),
          },
          $unset: { processing_at: '' },
        },
      );
      logger.warn({ id: scheduled._id, attempts, dead, err: err.name, code: err.code }, 'scheduled_message.failed');
    }
  }
  await collection.updateMany(
    { status: 'processing', processing_at: { $lte: new Date(Date.now() - 120000) } },
    { $set: { status: 'pending', send_at: new Date(), updated_at: new Date() }, $unset: { processing_at: '' } },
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

module.exports = { schedule, cancel, restore, start, clearAll, stop, _test: { timers, drainMongo, drainAdminReminders, drainScheduledMessages } };
