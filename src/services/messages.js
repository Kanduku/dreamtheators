const fs = require('fs');
const path = require('path');
const config = require('../config');
const metrics = require('./metrics');
const db = require('./db');
const mongo = require('./mongo');

let writeQueue = Promise.resolve();

async function writeLocal(record) {
  await fs.promises.mkdir(config.dataDir, { recursive: true });
  await fs.promises.appendFile(
    path.join(config.dataDir, 'messages.jsonl'),
    JSON.stringify(record) + '\n',
    'utf8',
  );
}

/** Persist a message in MongoDB when configured, otherwise use local storage. */
async function saveMessage(record) {
  if (mongo.isEnabled()) {
    try {
      const collection = await mongo.collection('messages');
      const saved = {
        ...record,
        phone: record.phone || record.from || '',
        createdAt: record.createdAt || new Date().toISOString(),
        status: record.status || 'new',
      };
      delete saved.id;
      await collection.updateOne({ _id: record.id }, { $set: saved }, { upsert: true });
      metrics.inc('messages');
      const days = Number(config.messageRetentionDays);
      if (Number.isFinite(days) && days > 0) {
        const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        try {
          await collection.deleteMany({ createdAt: { $lt: cutoff } });
        } catch (err) {
          console.warn('[messages] MongoDB retention cleanup failed:', err.name, err.code || '');
        }
      }
      return true;
    } catch (err) {
      console.error('[messages] could not save to MongoDB:', err.name, err.code || '');
      throw err;
    }
  }

  let localOk = false;

  if (db.getMode() === 'sqlite') {
    try {
      localOk = db.saveMessageRecord(record);
    } catch (err) {
      console.error('[messages] could not save to db:', err.message);
    }
  } else {
    const job = writeQueue.then(() => writeLocal(record));
    writeQueue = job.catch(() => {});
    try {
      await job;
      localOk = true;
    } catch (err) {
      console.error('[messages] could not save locally:', err.message);
    }
  }

  if (localOk) metrics.inc('messages');
  if (db.getMode() === 'sqlite') {
    try { db.pruneMessages(config.messageRetentionDays); } catch {}
  }
  return localOk;
}

async function listRecent(limit = 10) {
  if (mongo.isEnabled()) {
    const collection = await mongo.collection('messages');
    const rows = await collection.find({}).sort({ createdAt: -1 }).limit(Math.max(1, Number(limit) || 10)).toArray();
    return rows.map(({ _id, ...record }) => ({ ...record, id: _id, from: record.phone || record.from }));
  }
  if (db.getMode() === 'sqlite') return db.listMessages(limit);
  // JSONL fallback
  const file = path.join(config.dataDir, 'messages.jsonl');
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-limit).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean).reverse();
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function listPending(limit = 10) {
  if (mongo.isEnabled()) {
    const collection = await mongo.collection('messages');
    const rows = await collection.find({ status: { $ne: 'handled' } })
      .sort({ createdAt: -1 })
      .limit(Math.max(1, Number(limit) || 10))
      .toArray();
    return rows.map(({ _id, ...record }) => ({ ...record, id: _id, from: record.phone || record.from }));
  }
  return (await listRecent(100)).filter((record) => record.status !== 'handled').slice(0, Math.max(1, Number(limit) || 10));
}

async function getById(id) {
  if (mongo.isEnabled()) {
    const record = await (await mongo.collection('messages')).findOne({ _id: id });
    if (!record) return null;
    const { _id, ...data } = record;
    return { ...data, id: _id, from: data.phone || data.from };
  }
  if (db.getMode() === 'sqlite') return db.getMessageById(id);
  return (await listRecent(200)).find((m) => m && m.id === id) || null;
}

async function markHandled(id) {
  if (mongo.isEnabled()) {
    const result = await (await mongo.collection('messages')).updateOne({ _id: id }, { $set: { status: 'handled' } });
    return result.modifiedCount > 0 || result.matchedCount > 0;
  }
  if (db.getMode() === 'sqlite') return db.updateMessageStatus(id, 'handled');
  return false;
}

async function deleteById(id) {
  if (mongo.isEnabled()) {
    const result = await (await mongo.collection('messages')).deleteOne({ _id: id });
    return result.deletedCount > 0;
  }
  if (db.getMode() === 'sqlite') {
    // simple delete by marking and physical removal
    const d = db.open();
    if (!d) return false;
    const info = d.prepare('DELETE FROM messages WHERE id=?').run(id);
    return (info.changes || 0) > 0;
  }
  return false;
}

async function deleteForPhone(phone) {
  if (mongo.isEnabled()) {
    const result = await (await mongo.collection('messages')).deleteMany({ phone });
    return result.deletedCount || 0;
  }
  if (db.getMode() === 'sqlite') return db.deleteMessagesForPhone(phone);
  return 0;
}

module.exports = { saveMessage, listRecent, listPending, getById, markHandled, deleteById, deleteForPhone };
