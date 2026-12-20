/**
 * Session store (durable + Redis-aware).
 * - Redis: optional shared state for deployments that configure it.
 * - SQLite (node:sqlite available): durable local.
 * - JSON file fallback: single-instance local.
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const db = require('./db');
const redis = require('./redis');
const { logger } = require('../utils/logger');

const SESSION_TTL_MS = 30 * 60 * 1000;
const sessions = new Map(); // memory mirror
const timers = new Map();
let onExpire = null;

const rkey = (phone) => `session:${phone}`;

function file() { return path.join(config.dataDir, 'sessions.json'); }
function ensureDir() { fs.mkdirSync(config.dataDir, { recursive: true }); }

async function persistToFile() {
  if (db.getMode() === 'sqlite' || redis.isEnabled()) return;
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
  if (db.getMode() === 'sqlite' || redis.isEnabled()) return;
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
  const t = setTimeout(async () => {
    const session = await get(phone);
    if (!session) return;
    sessions.delete(phone);
    timers.delete(phone);
    if (redis.isEnabled()) await redis.del(rkey(phone));
    else if (db.getMode() === 'sqlite') db.kvDelete('sessions', phone);
    else persist();
    if (typeof onExpire === 'function') { try { await onExpire(phone, session); } catch (err) { logger.error({ err: err.message }, 'sessions.expire_handler_failed'); } }
  }, SESSION_TTL_MS);
  if (typeof t.unref === 'function') t.unref();
  timers.set(phone, t);
}

function setExpireHandler(fn) { onExpire = fn; }

async function get(phone) {
  if (redis.isEnabled()) {
    const session = await redis.getJson(rkey(phone));
    if (!session) { sessions.delete(phone); clearTimer(phone); return null; }
    sessions.set(phone, session);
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
  sessions.set(phone, next);
  if (redis.isEnabled()) await redis.setJson(rkey(phone), next, SESSION_TTL_MS);
  else if (db.getMode() === 'sqlite') db.kvSet('sessions', phone, next, SESSION_TTL_MS);
  else persist();
  schedule(phone);
  return next;
}

async function clear(phone) {
  sessions.delete(phone); clearTimer(phone);
  if (redis.isEnabled()) await redis.del(rkey(phone));
  else if (db.getMode() === 'sqlite') db.kvDelete('sessions', phone);
  else persist();
}

async function touch(phone) {
  const session = await get(phone);
  if (session) { session.updatedAt = Date.now(); await set(phone, session); }
}

loadFromFile();

module.exports = { get, set, clear, touch, setExpireHandler, SESSION_TTL_MS, _test: { sessions, timers } };
