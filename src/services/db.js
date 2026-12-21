const fs = require('fs');
const path = require('path');
const config = require('../config');

let db = null;
let mode = 'none';

function hasSqlite() {
  try { require.resolve('node:sqlite'); return true; } catch { return false; }
}

function open() {
  if (db || mode === 'json') return db;
  if (!hasSqlite()) { mode = 'json'; return null; }
  try {
    const { DatabaseSync } = require('node:sqlite');
    fs.mkdirSync(config.dataDir, { recursive: true });
    db = new DatabaseSync(path.join(config.dataDir, 'bot.db'));
    db.exec('PRAGMA journal_mode=WAL;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS kv (
        ns TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
        expires_at INTEGER, updated_at INTEGER NOT NULL,
        PRIMARY KEY (ns, key)
      );
      CREATE INDEX IF NOT EXISTS idx_kv_expires ON kv(ns, expires_at);
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_events_status_next ON events(status, next_at);
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, from_phone TEXT, name TEXT, contact TEXT, message TEXT,
        created_at TEXT, status TEXT NOT NULL DEFAULT 'new', raw TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at);
      CREATE TABLE IF NOT EXISTS outbound (
        id INTEGER PRIMARY KEY AUTOINCREMENT, to_phone TEXT, kind TEXT,
        wa_message_id TEXT, status TEXT, created_at INTEGER NOT NULL, raw TEXT
      );
    `);
    mode = 'sqlite';
    return db;
  } catch (err) {
    console.warn('[db] sqlite unavailable, falling back to JSON files:', err.message);
    mode = 'json'; db = null; return null;
  }
}

function getMode() { open(); return mode; }
function now() { return Date.now(); }

function kvGet(ns, key) {
  const d = open(); if (!d) return undefined;
  const row = d.prepare('SELECT value, expires_at FROM kv WHERE ns=? AND key=?').get(ns, key);
  if (!row) return undefined;
  if (row.expires_at && row.expires_at <= now()) { d.prepare('DELETE FROM kv WHERE ns=? AND key=?').run(ns, key); return undefined; }
  try { return JSON.parse(row.value); } catch { return undefined; }
}
function kvSet(ns, key, value, ttlMs) {
  const d = open(); if (!d) return false;
  const expiresAt = ttlMs ? now() + ttlMs : null;
  d.prepare(`INSERT INTO kv(ns,key,value,expires_at,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(ns,key) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at, updated_at=excluded.updated_at`)
    .run(ns, key, JSON.stringify(value), expiresAt, now());
  return true;
}

// Atomically claim a key. An expired claim is reusable; a live claim is not.
function kvClaim(ns, key, value, ttlMs) {
  const d = open(); if (!d) return false;
  const expiresAt = ttlMs ? now() + ttlMs : null;
  const result = d.prepare(`INSERT INTO kv(ns,key,value,expires_at,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(ns,key) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at, updated_at=excluded.updated_at
    WHERE kv.expires_at IS NULL OR kv.expires_at <= ?`)
    .run(ns, key, JSON.stringify(value), expiresAt, now(), now());
  return result.changes > 0;
}
function kvDelete(ns, key) {
  const d = open(); if (!d) return false;
  return d.prepare('DELETE FROM kv WHERE ns=? AND key=?').run(ns, key).changes > 0;
}
function kvDeleteByPrefix(ns, prefix) {
  const d = open(); if (!d) return 0;
  return d.prepare('DELETE FROM kv WHERE ns=? AND key LIKE ?').run(ns, prefix + '%').changes || 0;
}
function kvEntries(ns) {
  const d = open(); if (!d) return [];
  const rows = d.prepare('SELECT key, value, expires_at FROM kv WHERE ns=?').all(ns);
  const out = [];
  for (const row of rows) {
    if (row.expires_at && row.expires_at <= now()) continue;
    try { out.push([row.key, JSON.parse(row.value)]); } catch {}
  }
  return out;
}
function kvPrune(ns) {
  const d = open(); if (!d) return 0;
  return d.prepare('DELETE FROM kv WHERE ns=? AND expires_at IS NOT NULL AND expires_at <= ?').run(ns, now()).changes || 0;
}

function enqueueEvent(id, kind, payload) {
  const d = open(); if (!d) return false;
  const ts = now();
  try {
    d.prepare(`INSERT INTO events(id,kind,payload,status,attempts,next_at,created_at,updated_at)
      VALUES(?,?,?,?,0,?,?,?) ON CONFLICT(id) DO NOTHING`).run(id, kind, JSON.stringify(payload), 'pending', ts, ts, ts);
    return true;
  } catch (err) { console.error('[db] enqueue failed:', err.message); return false; }
}
function claimEvents(limit = 10) {
  const d = open(); if (!d) return [];
  const ts = now();
  const rows = d.prepare(`SELECT id, kind, payload, attempts FROM events WHERE status='pending' AND next_at <= ? ORDER BY created_at ASC LIMIT ?`).all(ts, limit);
  for (const row of rows) d.prepare(`UPDATE events SET status='processing', updated_at=? WHERE id=? AND status='pending'`).run(ts, row.id);
  return rows.map((r) => { let payload = null; try { payload = JSON.parse(r.payload); } catch {} return payload ? { id: r.id, kind: r.kind, payload, attempts: r.attempts } : null; }).filter(Boolean);
}
function completeEvent(id) { const d = open(); if (d) d.prepare(`UPDATE events SET status='done', updated_at=?, last_error=NULL WHERE id=?`).run(now(), id); }
function failEvent(id, attempts, err) {
  const d = open(); if (!d) return;
  const max = 5; const status = attempts + 1 >= max ? 'dead' : 'pending';
  const delay = Math.min(30000, 1000 * 2 ** attempts);
  d.prepare(`UPDATE events SET status=?, attempts=?, next_at=?, updated_at=?, last_error=? WHERE id=?`).run(status, attempts + 1, now() + delay, now(), String(err?.message || err).slice(0, 500), id);
}
function recoverStaleEvents(ms = 60000) {
  const d = open(); if (!d) return 0;
  return d.prepare(`UPDATE events SET status='pending', updated_at=? WHERE status='processing' AND updated_at < ?`).run(now(), now() - ms).changes || 0;
}

function saveMessageRecord(record) {
  const d = open(); if (!d) return false;
  d.prepare(`INSERT INTO messages(id, from_phone, name, contact, message, created_at, status, raw) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET status=excluded.status, raw=excluded.raw`).run(
      record.id, record.from || record.phone || '', record.name || '', record.contact || '', record.message || '',
      record.createdAt || new Date().toISOString(), record.status || 'new', JSON.stringify(record));
  return true;
}
function listMessages(limit = 10) {
  const d = open(); if (!d) return [];
  return d.prepare(`SELECT id, from_phone as "from", name, contact, message, created_at as createdAt, status FROM messages ORDER BY created_at DESC LIMIT ?`).all(limit);
}
function getMessageById(id) { const d = open(); if (!d) return null; return d.prepare(`SELECT id, from_phone as "from", name, contact, message, created_at as createdAt, status, raw FROM messages WHERE id=?`).get(id) || null; }
function updateMessageStatus(id, status) { const d = open(); if (!d) return false; return d.prepare(`UPDATE messages SET status=? WHERE id=?`).run(status, id).changes > 0; }
function deleteMessagesForPhone(phone) { const d = open(); if (!d) return 0; return d.prepare(`DELETE FROM messages WHERE from_phone=?`).run(phone).changes || 0; }
function pruneMessages(retentionDays) {
  const d = open(); if (!d) return 0; const days = Number(retentionDays); if (!Number.isFinite(days) || days <= 0) return 0;
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  return d.prepare(`DELETE FROM messages WHERE created_at < ?`).run(cutoff).changes || 0;
}
function logOutbound(record) {
  const d = open(); if (!d) return false;
  d.prepare(`INSERT INTO outbound(to_phone, kind, wa_message_id, status, created_at, raw) VALUES(?,?,?,?,?,?)`)
    .run(record.to || '', record.kind || '', record.waMessageId || '', record.status || '', now(), JSON.stringify(record));
  return true;
}
function updateOutboundStatus(waMessageId, status, raw) {
  const d = open(); if (!d || !waMessageId) return false;
  return d.prepare(`UPDATE outbound SET status=?, raw=? WHERE wa_message_id=?`).run(status, JSON.stringify(raw || {}), waMessageId).changes > 0;
}
function close() { if (db && typeof db.close === 'function') db.close(); db = null; mode = 'none'; }

module.exports = {
  open, getMode,
  kvGet, kvSet, kvClaim, kvDelete, kvDeleteByPrefix, kvEntries, kvPrune,
  enqueueEvent, claimEvents, completeEvent, failEvent, recoverStaleEvents,
  saveMessageRecord, listMessages, getMessageById, updateMessageStatus, deleteMessagesForPhone, pruneMessages,
  logOutbound, updateOutboundStatus, close,
};
