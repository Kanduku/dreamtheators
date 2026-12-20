const config = require('../config');
const { logger } = require('../utils/logger');

let client = null;
let ready = false;

async function getClient() {
  if (!config.redisUrl) return null;
  if (client) return ready ? client : null;
  try {
    const IORedis = require('ioredis');
    client = new IORedis(config.redisUrl, { maxRetriesPerRequest: 2, enableReadyCheck: true, lazyConnect: true });
    client.on('error', (err) => logger.warn({ err: err.message }, 'redis.error'));
    await client.connect();
    ready = true;
    logger.info('redis.connected');
    return client;
  } catch (err) {
    logger.warn({ err: err.message }, 'redis.unavailable');
    client = null; ready = false;
    return null;
  }
}

function isEnabled() { return Boolean(config.redisUrl); }

async function getJson(key) {
  const c = await getClient(); if (!c) return null;
  const v = await c.get(key); if (!v) return null;
  try { return JSON.parse(v); } catch { return null; }
}
async function setJson(key, value, ttlMs) {
  const c = await getClient(); if (!c) return false;
  const payload = JSON.stringify(value);
  if (ttlMs) await c.set(key, payload, 'PX', Math.max(1, Math.floor(ttlMs)));
  else await c.set(key, payload);
  return true;
}
async function del(key) { const c = await getClient(); if (!c) return 0; return c.del(key); }
async function incrWithTtl(key, ttlMs) {
  const c = await getClient(); if (!c) return null;
  const n = await c.incr(key);
  if (n === 1) await c.pexpire(key, Math.max(1, Math.floor(ttlMs)));
  const pttl = await c.pttl(key);
  return { count: n, pttlMs: pttl };
}

module.exports = { getClient, isEnabled, getJson, setJson, del, incrWithTtl };
