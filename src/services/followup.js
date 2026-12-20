const config = require('../config');
const wa = require('./whatsapp');
const metrics = require('./metrics');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TEXT = 'Hey, did you get a chance to reply? 😊';

const timers = new Map();

function cancel(to) {
  const entry = timers.get(to);
  if (!entry) return false;
  clearTimeout(entry.timer);
  timers.delete(to);
  return true;
}

function touch(to) {
  const entry = timers.get(to);
  if (entry) entry.lastInboundAt = Date.now();
}

async function fire(to, entry) {
  timers.delete(to);
  const age = Date.now() - entry.lastInboundAt;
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

  const entry = { timer: null, text, lastInboundAt: Date.now() };
  entry.timer = setTimeout(() => void fire(to, entry), delayMs);
  if (typeof entry.timer.unref === 'function') entry.timer.unref();
  timers.set(to, entry);
  return true;
}

function clearAll() {
  for (const entry of timers.values()) clearTimeout(entry.timer);
  timers.clear();
}

module.exports = { schedule, cancel, touch, clearAll, DAY_MS, DEFAULT_TEXT, _test: { clearAll } };
