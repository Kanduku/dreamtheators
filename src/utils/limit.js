const config = require('../config');
const { logger } = require('./logger');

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

async function withRedisLock(key, ttlMs, fn) {
  if (!config.redisUrl) return limitByKeyLocal(key, fn);
  let redis;
  try { redis = require('../services/redis'); } catch { return limitByKeyLocal(key, fn); }
  const c = await redis.getClient();
  if (!c) return limitByKeyLocal(key, fn);

  const lockKey = `lock:${key}`;
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  const waitMs = 15000;
  const start = Date.now();
  while (Date.now() - start < waitMs) {
    const ok = await c.set(lockKey, token, 'PX', ttlMs, 'NX');
    if (ok === 'OK') {
      try {
        return await fn();
      } finally {
        // release only if owned
        const lua = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
        try { await c.eval(lua, 1, lockKey, token); } catch {}
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  logger.warn({ key }, 'lock.timeout');
  // Fall back to local ordering rather than dropping the message.
  return limitByKeyLocal(key, fn);
}

function limitByKey(key, fn) {
  // Preserve per-conversation order. Distributed when Redis is configured.
  return withRedisLock(`sender:${String(key || '__global__')}`, 30000, () => limitByKeyLocal(key, fn));
}

module.exports = { createLimiter, limitByKey, limitByKeyLocal, withRedisLock };
