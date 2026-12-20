const fs = require('fs');
const path = require('path');
const config = require('../config');
const metrics = require('./metrics');
const db = require('./db');

let writeQueue = Promise.resolve();

async function writeLocal(record) {
  await fs.promises.mkdir(config.dataDir, { recursive: true });
  await fs.promises.appendFile(
    path.join(config.dataDir, 'messages.jsonl'),
    JSON.stringify(record) + '\n',
    'utf8',
  );
}

/** Save a message locally, using SQLite when available and JSONL otherwise. */
async function saveMessage(record) {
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

function listRecent(limit = 10) {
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

function getById(id) {
  if (db.getMode() === 'sqlite') return db.getMessageById(id);
  return listRecent(200).find((m) => m && m.id === id) || null;
}

function markHandled(id) {
  if (db.getMode() === 'sqlite') return db.updateMessageStatus(id, 'handled');
  return false;
}

function deleteById(id) {
  if (db.getMode() === 'sqlite') {
    // simple delete by marking and physical removal
    const d = db.open();
    if (!d) return false;
    const info = d.prepare('DELETE FROM messages WHERE id=?').run(id);
    return (info.changes || 0) > 0;
  }
  return false;
}

function deleteForPhone(phone) {
  if (db.getMode() === 'sqlite') return db.deleteMessagesForPhone(phone);
  return 0;
}

module.exports = { saveMessage, listRecent, getById, markHandled, deleteById, deleteForPhone };
