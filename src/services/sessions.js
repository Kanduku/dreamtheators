/**
 * Session store backed by MongoDB in production, with local SQLite/JSON fallback.
 * - JSON file fallback: single-instance local.
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const db = require('./db');
const mongo = require('./mongo');
const { logger } = require('../utils/logger');

const SESSION_TTL_MS = 30 * 60 * 1000;
const sessions = new Map(); // memory mirror
const timers = new Map();
let onExpire = null;

function file() { return path.join(config.dataDir, 'sessions.json'); }
function ensureDir() { fs.mkdirSync(config.dataDir, { recursive: true }); }

async function persistToFile() {
  if (mongo.isEnabled() || db.getMode() === 'sqlite') return;
  ensureDir();
  const data = Object.fromEntries(sessions);
  const tmp = file() + '.tmp';
  try {
    await fs.promises.writeFile(tmp, JSON.stringify(data), 'utf8');
    await fs.promises.rename(tmp, file());
  } catch (err) { logger.warn({ err: err.message }, 'sessions.persist_failed'); }
}
function persist() { void persistToFile(); }

function loadFromFile() {
  if (mongo.isEnabled() || db.getMode() === 'sqlite') return;
  try {
    const raw = fs.readFileSync(file(), 'utf8');
    const data = JSON.parse(raw);
    const now = Date.now();
    for (const [phone, session] of Object.entries(data)) {
      if (now - (session.updatedAt || 0) < SESSION_TTL_MS) sessions.set(phone, session);
    }
  } catch (err) { if (err.code !== 'ENOENT') logger.warn({ err: err.message }, 'sessions.load_failed'); }
}

function clearTimer(phone) { const t = timers.get(phone); if (t) clearTimeout(t); timers.delete(phone); }
function schedule(phone) {
  clearTimer(phone);
  if (mongo.isEnabled()) return;
  const t = setTimeout(async () => {
    const session = await get(phone);
    if (!session) return;
    sessions.delete(phone);
    timers.delete(phone);
    if (db.getMode() === 'sqlite') db.kvDelete('sessions', phone);
    else persist();
    if (typeof onExpire === 'function') { try { await onExpire(phone, session); } catch (err) { logger.error({ err: err.message }, 'sessions.expire_handler_failed'); } }
  }, SESSION_TTL_MS);
  if (typeof t.unref === 'function') t.unref();
  timers.set(phone, t);
}

function setExpireHandler(fn) { onExpire = fn; }

async function get(phone) {
  if (mongo.isEnabled()) {
    const collection = await mongo.collection('sessions');
    const record = await collection.findOne({ _id: phone, expiresAt: { $gt: new Date() } });
    if (!record) {
      await collection.deleteOne({ _id: phone });
      sessions.delete(phone);
      clearTimer(phone);
      return null;
    }
    const session = { ...record };
    delete session._id;
    delete session.expiresAt;
    return session;
  }
  if (db.getMode() === 'sqlite') {
    const session = db.kvGet('sessions', phone);
    if (!session) { sessions.delete(phone); clearTimer(phone); return null; }
    sessions.set(phone, session);
    return session;
  }
  const session = sessions.get(phone);
  if (!session) return null;
  if (Date.now() - session.updatedAt > SESSION_TTL_MS) { sessions.delete(phone); clearTimer(phone); persist(); return null; }
  return session;
}

async function set(phone, patch) {
  const current = (await get(phone)) || { phone, step: null, data: {} };
  const next = { ...current, ...patch, phone, updatedAt: Date.now() };
  if (mongo.isEnabled()) sessions.delete(phone);
  else sessions.set(phone, next);
  if (mongo.isEnabled()) {
    const collection = await mongo.collection('sessions');
    await collection.replaceOne(
      { _id: phone },
      { ...next, _id: phone, expiresAt: new Date(Date.now() + SESSION_TTL_MS) },
      { upsert: true },
    );
  }
  else if (db.getMode() === 'sqlite') db.kvSet('sessions', phone, next, SESSION_TTL_MS);
  else persist();
  schedule(phone);
  return next;
}

async function clear(phone) {
  sessions.delete(phone); clearTimer(phone);
  if (mongo.isEnabled()) await (await mongo.collection('sessions')).deleteOne({ _id: phone });
  else if (db.getMode() === 'sqlite') db.kvDelete('sessions', phone);
  else persist();
}

async function touch(phone) {
  const session = await get(phone);
  if (session) { session.updatedAt = Date.now(); await set(phone, session); }
}

loadFromFile();

module.exports = {
  get, set, clear, touch, setExpireHandler, SESSION_TTL_MS,
  _test: {
    sessions, timers,
    clearAll: () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      sessions.clear();
    },
  },
};
