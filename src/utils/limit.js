const config = require('../config');

function createLimiter(concurrency) {
  const max = Math.max(1, Number(concurrency) || 1);
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || queue.length === 0) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve().then(fn).then(
      (v) => { active--; next(); resolve(v); },
      (e) => { active--; next(); reject(e); },
    );
  };
  return function limit(fn) {
    return new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
  };
}

// In-process per-key ordering (single instance).
const map = new Map();
function limitByKeyLocal(key, fn) {
  const k = String(key || '__global__');
  const prev = map.get(k) || Promise.resolve();
  const run = prev.then(fn, fn);
  const marker = run.catch(() => {});
  map.set(k, marker);
  return run.finally(() => { if (map.get(k) === marker) map.delete(k); });
}

function limitByKey(key, fn) { return limitByKeyLocal(key, fn); }

const geminiLimiter = createLimiter(config.aiConcurrency);
const whatsappLimiter = createLimiter(config.waSendConcurrency);

module.exports = { createLimiter, limitByKey, limitByKeyLocal, geminiLimiter, whatsappLimiter };
