const fs = require('fs');
const path = require('path');
const config = require('../config');
const db = require('./db');
const mongo = require('./mongo');

const TTL = 7 * 24 * 60 * 60 * 1000;
const MAX_SUMMARY_CHARS = 1000;
const NS = 'conversation_memory';

let loadedFor = null;
let entries = new Map();
let writeQueue = Promise.resolve();

const file = () => path.join(config.dataDir, 'ai-memory.json');

function load() {
  if (loadedFor === config.dataDir) return;
  loadedFor = config.dataDir;
  entries = new Map();
  if (mongo.isEnabled()) return;
  if (db.getMode() === 'sqlite') {
    for (const [phone, entry] of db.kvEntries(NS)) {
      if (entry && Date.now() - (entry.ts || 0) <= TTL) entries.set(phone, entry);
    }
    return;
  }
  try {
    const rows = JSON.parse(fs.readFileSync(file(), 'utf8'));
    if (!Array.isArray(rows)) return;
    for (const [phone, entry] of rows) {
      if (entry && Date.now() - (entry.ts || 0) <= TTL) entries.set(phone, entry);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('[memory] could not load:', err.message);
  }
}

function prune() {
  let changed = false;
  for (const [phone, entry] of entries) {
    if (Date.now() - (entry.ts || 0) > TTL) {
      entries.delete(phone);
      changed = true;
      if (db.getMode() === 'sqlite') db.kvDelete(NS, phone);
    }
  }
  if (changed && db.getMode() !== 'sqlite') void persist();
}

function persist() {
  if (db.getMode() === 'sqlite') return Promise.resolve();
  writeQueue = writeQueue
    .then(async () => {
      await fs.promises.mkdir(config.dataDir, { recursive: true });
      const target = file();
      const temp = `${target}.tmp`;
      await fs.promises.writeFile(temp, JSON.stringify([...entries.entries()]), 'utf8');
      await fs.promises.rename(temp, target);
    })
    .catch((err) => console.warn('[memory] could not persist:', err.message));
  return writeQueue;
}

async function get(phone) {
  if (mongo.isEnabled()) {
    const collection = await mongo.collection('conversation_memory');
    const now = Date.now();
    const entry = await collection.findOne({ _id: phone, expiresAt: { $gt: new Date(now) } });
    if (!entry) {
      await collection.deleteOne({ _id: phone });
      return '';
    }
    await collection.updateOne(
      { _id: phone },
      { $set: { ts: now, expiresAt: new Date(now + TTL) } },
    );
    return String(entry.summary || '');
  }
  load();
  prune();
  const entry = entries.get(phone);
  if (!entry) return '';
  entry.ts = Date.now();
  if (db.getMode() === 'sqlite') db.kvSet(NS, phone, entry, TTL);
  else await persist();
  return String(entry.summary || '');
}

async function set(phone, summary) {
  const entry = {
    summary: String(summary || '').replace(/\s+/g, ' ').trim().slice(0, MAX_SUMMARY_CHARS),
    ts: Date.now(),
  };
  if (mongo.isEnabled()) {
    await (await mongo.collection('conversation_memory')).updateOne(
      { _id: phone },
      { $set: { ...entry, expiresAt: new Date(entry.ts + TTL) } },
      { upsert: true },
    );
    return;
  }
  load();
  entries.set(phone, entry);
  if (db.getMode() === 'sqlite') db.kvSet(NS, phone, entry, TTL);
  else await persist();
}

async function remove(phone) {
  if (mongo.isEnabled()) {
    const result = await (await mongo.collection('conversation_memory')).deleteOne({ _id: phone });
    return result.deletedCount > 0;
  }
  load();
  const removed = entries.delete(phone);
  if (db.getMode() === 'sqlite') db.kvDelete(NS, phone);
  else if (removed) await persist();
  return removed;
}

/** Compact, non-verbatim summary of a chat. Never stores full transcripts. */
function compactSummary(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const userLines = list
    .filter((m) => m && m.role === 'user')
    .slice(-5)
    .map((m) => String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 100))
    .filter(Boolean);
  const assistant = [...list].reverse().find((m) => m && m.role === 'assistant');
  const lastReply = assistant
    ? String(assistant.content || '').replace(/\s+/g, ' ').trim().slice(0, 140)
    : '';

  const parts = [];
  if (userLines.length) parts.push(`Recently they asked/talked about: ${userLines.join(' | ')}`);
  if (lastReply) parts.push(`Last thing you told them: ${lastReply}`);
  return parts.join('. ');
}

function _testReset() {
  loadedFor = null;
  entries = new Map();
  writeQueue = Promise.resolve();
}

module.exports = { get, set, remove, compactSummary, TTL, _test: { reset: _testReset } };
