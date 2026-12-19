process.env.VERIFY_TOKEN = 'test-token';
process.env.APP_SECRET = 'test-secret';
process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');

const sign = (body) => 'sha256=' + crypto.createHmac('sha256', 'test-secret').update(body).digest('hex');

test('POST webhook dedupes repeated message ids and counts once', async () => {
  const { once } = require('node:events');
  const bot = require('../src/services/bot');
  bot._test.setRateLimitEnabled(false);
  const app = createApp();
  const server = app.listen(0);
  await once(server, 'listening');
  const base = `http://localhost:${server.address().port}`;
  const metrics = require('../src/services/metrics');
  metrics.reset();
  const before = metrics.snapshot().messagesIn;

  const payload = {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { messages: [{ from: '911234567890', id: 'wamid.dup1', type: 'text', text: { body: 'hi' } }] } }] }],
  };
  const body = JSON.stringify(payload);
  const headers = { 'Content-Type': 'application/json', 'x-hub-signature-256': sign(body) };
  const r1 = await fetch(`${base}/webhook`, { method: 'POST', headers, body });
  const r2 = await fetch(`${base}/webhook`, { method: 'POST', headers, body });
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);

  // give async handler a tick
  await new Promise((r) => setTimeout(r, 150));
  const after = metrics.snapshot().messagesIn;
  assert.equal(after - before, 1);
  server.close();
});
