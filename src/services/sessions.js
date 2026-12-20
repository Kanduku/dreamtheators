const fs = require('fs');
const path = require('path');
const config = require('../config');
const db = require('./db');

const TTL = 30 * 60 * 1000;
const sessions = new Map();
let loaded = false;
let writeQueue = Promise.resolve();

const file = () => path.join(config.dataDir, 'sessions.json');
const NS = 'sessions';

function load() {
  if (loaded) return;
  loaded = true;
  if (db.getMode() === 'sqlite') {
    for (const [phone, session] of db.kvEntries(NS)) {
      if (session && Date.now() - (session.ts || 0) <= TTL) sessions.set(phone, session);
    }
    return;
  }
  try {
    const rows = JSON.parse(fs.readFileSync(file(), 'utf8'));
    if (!Array.isArray(rows)) return;
    for (const [phone, session] of rows) {
      if (session && Date.now() - (session.ts || 0) <= TTL) sessions.set(phone, session);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('[sessions] could not load:', err.message);
  }
}

function prune() {
  let changed = false;
  for (const [phone, session] of sessions) {
    if (Date.now() - session.ts > TTL) {
      sessions.delete(phone);
      changed = true;
      if (db.getMode() === 'sqlite') db.kvDelete(NS, phone);
    }
  }
  return changed;
}

function persist() {
  if (db.getMode() === 'sqlite') return Promise.resolve();
  writeQueue = writeQueue
    .then(async () => {
      await fs.promises.mkdir(config.dataDir, { recursive: true });
      const target = file();
      const temp = `${target}.tmp`;
      await fs.promises.writeFile(temp, JSON.stringify([...sessions.entries()]), 'utf8');
      await fs.promises.rename(temp, target);
    })
    .catch((err) => console.warn('[sessions] could not persist:', err.message));
  return writeQueue;
}

async function get(phone) {
  load();
  const pruned = prune();
  const session = sessions.get(phone);
  if (!session) {
    if (pruned) await persist();
    return null;
  }
  if (Date.now() - session.ts > TTL) {
    sessions.delete(phone);
    if (db.getMode() === 'sqlite') db.kvDelete(NS, phone);
    else await persist();
    return null;
  }
  session.ts = Date.now();
  if (db.getMode() === 'sqlite') db.kvSet(NS, phone, session, TTL);
  else await persist(); // persist refreshed timestamp so active chats survive restarts
  return session;
}

async function set(phone, value) {
  load();
  prune();
  const session = { ...value, ts: Date.now() };
  sessions.set(phone, session);
  if (db.getMode() === 'sqlite') db.kvSet(NS, phone, session, TTL);
  else await persist();
}

async function remove(phone) {
  load();
  const removed = sessions.delete(phone);
  if (db.getMode() === 'sqlite') db.kvDelete(NS, phone);
  else if (removed) await persist();
  return removed;
}

module.exports = { get, set, remove, TTL };
