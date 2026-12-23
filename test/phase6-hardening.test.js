process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../src/app');
const config = require('../src/config');
const observability = require('../src/services/observability.service');
const { createRateLimit } = require('../src/middleware/rate-limit.middleware');

function request(server, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1', port: server.address().port, method, path,
      headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}), ...headers },
    }, (res) => {
      let data = ''; res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('correlation middleware returns x-correlation-id and preserves safe supplied id', async () => {
  const app = createApp();
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  try {
    const a = await request(server, 'GET', '/health');
    assert.equal(a.status, 200);
    assert.match(String(a.headers['x-correlation-id'] || ''), /^cor-/);

    const b = await request(server, 'GET', '/health', null, { 'x-correlation-id': 'trace-123_abc' });
    assert.equal(b.headers['x-correlation-id'], 'trace-123_abc');

    const c = await request(server, 'GET', '/health', null, { 'x-correlation-id': 'bad header value !!!' });
    assert.match(String(c.headers['x-correlation-id'] || ''), /^cor-/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('rate limit middleware returns 429 after threshold', async () => {
  const app = require('express')();
  app.use(createRateLimit({ windowMs: 60_000, max: 2, name: 'test' }));
  app.get('/x', (_req, res) => res.json({ ok: true }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  try {
    assert.equal((await request(server, 'GET', '/x')).status, 200);
    assert.equal((await request(server, 'GET', '/x')).status, 200);
    const third = await request(server, 'GET', '/x');
    assert.equal(third.status, 429);
    assert.match(third.body, /rate_limited/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('observability snapshot exposes bounded runtime metrics', async () => {
  observability.recordWebhook('received');
  observability.recordQueue('enqueued');
  observability.recordQueue('processed');
  observability.recordWhatsApp({ ok: true, ms: 12 });
  observability.recordAi({ ok: false, ms: 30, estimatedTokens: 42 });
  const snap = await observability.snapshot();
  assert.equal(typeof snap.uptime_seconds, 'number');
  assert.equal(typeof snap.webhooks.received, 'number');
  assert.equal(typeof snap.queue.enqueued, 'number');
  assert.equal(typeof snap.whatsapp.sent, 'number');
  assert.equal(typeof snap.ai.calls, 'number');
  assert.ok(snap.ai.estimatedTokens >= 42);
  assert.equal(snap.ai.estimated_cost_usd_estimate, null);
});
