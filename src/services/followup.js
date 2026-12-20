const config = require('../config');
const wa = require('./whatsapp');
const metrics = require('./metrics');
const db = require('./db');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TEXT = 'Just checking in. If you would like to continue, I am here to assist you.';
const NS = 'followups';

const timers = new Map();

function cancel(to) {
  const entry = timers.get(to);
  if (entry) clearTimeout(entry.timer);
  timers.delete(to);
  if (db.getMode() === 'sqlite') db.kvDelete(NS, to);
  return Boolean(entry);
}

function touch(to) {
  const entry = timers.get(to);
  if (entry) entry.lastInboundAt = Date.now();
  if (db.getMode() === 'sqlite') {
    const rec = db.kvGet(NS, to);
    if (rec) { rec.lastInboundAt = Date.now(); db.kvSet(NS, to, rec); }
  }
}

async function fire(to, entry) {
  timers.delete(to);
  if (db.getMode() === 'sqlite') db.kvDelete(NS, to);
  const age = Date.now() - (entry.lastInboundAt || Date.now());
  try {
    if (age >= DAY_MS) {
      // Outside the 24-hour window: only an approved template can reach them.
      await wa.template(to, config.templateName, config.templateLang);
    } else {
      await wa.text(to, entry.text || DEFAULT_TEXT);
    }
    metrics.inc('followupsSent');
  } catch (err) {
    console.warn('[followup] send failed:', err.message);
  }
}

function schedule(to, text = DEFAULT_TEXT, delayMs = config.followupDelayMs) {
  if (!config.followupEnabled || !to || to === config.ownerPhone) return false;
  cancel(to);

  const dueAt = Date.now() + delayMs;
  const entry = { timer: null, text, lastInboundAt: Date.now(), dueAt };
  const fireIn = Math.max(0, dueAt - Date.now());
  entry.timer = setTimeout(() => void fire(to, entry), fireIn);
  if (typeof entry.timer.unref === 'function') entry.timer.unref();
  timers.set(to, entry);
  if (db.getMode() === 'sqlite') db.kvSet(NS, to, { text, lastInboundAt: entry.lastInboundAt, dueAt });
  return true;
}

function restore() {
  if (db.getMode() !== 'sqlite') return 0;
  let n = 0;
  for (const [to, rec] of db.kvEntries(NS)) {
    if (!rec || !rec.dueAt) continue;
    const delay = Math.max(0, Number(rec.dueAt) - Date.now());
    const entry = { timer: null, text: rec.text || DEFAULT_TEXT, lastInboundAt: rec.lastInboundAt || Date.now(), dueAt: rec.dueAt };
    entry.timer = setTimeout(() => void fire(to, entry), delay);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
    timers.set(to, entry);
    n += 1;
  }
  if (n) console.log(`[followup] restored ${n} pending follow-up(s)`);
  return n;
}

function clearAll() {
  for (const entry of timers.values()) clearTimeout(entry.timer);
  timers.clear();
}

module.exports = { schedule, cancel, touch, restore, clearAll, DAY_MS, DEFAULT_TEXT, _test: { clearAll } };
