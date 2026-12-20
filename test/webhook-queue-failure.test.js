process.env.VERIFY_TOKEN = 'test-token';
process.env.APP_SECRET = 'test-secret';
process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { once } = require('node:events');
const queue = require('../src/services/queue');

const originalEnqueue = queue.enqueueWhatsAppMessage;
queue.enqueueWhatsAppMessage = async () => false;
const { createApp } = require('../src/app');

const sign = (body) => 'sha256=' + crypto.createHmac('sha256', 'test-secret').update(body).digest('hex');

test('failed queue enqueue is not marked as a duplicate', async () => {
  const server = createApp().listen(0);
  await once(server, 'listening');
  const base = `http://localhost:${server.address().port}`;
  const payload = {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { messages: [{ from: '911234567890', id: 'wamid.queue-fail', type: 'text', text: { body: 'hello' } }] } }] }],
  };
  const body = JSON.stringify(payload);
  const headers = { 'Content-Type': 'application/json', 'x-hub-signature-256': sign(body) };

  try {
    const first = await fetch(`${base}/webhook`, { method: 'POST', headers, body });
    const retry = await fetch(`${base}/webhook`, { method: 'POST', headers, body });
    assert.equal(first.status, 503);
    assert.equal(retry.status, 503);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    queue.enqueueWhatsAppMessage = originalEnqueue;
  }
});

test('webhook ACK follows enqueue and subsequent delivery is deduplicated', async () => {
  let enqueues = 0;
  queue.enqueueWhatsAppMessage = async () => { enqueues += 1; return true; };
  const server = createApp().listen(0);
  await once(server, 'listening');
  const base = `http://localhost:${server.address().port}`;
  const payload = {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { messages: [{ from: '911234567890', id: 'wamid.queue-ok-test', type: 'text', text: { body: 'hello' } }] } }] }],
  };
  const body = JSON.stringify(payload);
  const headers = { 'Content-Type': 'application/json', 'x-hub-signature-256': sign(body) };
  try {
    const first = await fetch(`${base}/webhook`, { method: 'POST', headers, body });
    const duplicate = await fetch(`${base}/webhook`, { method: 'POST', headers, body });
    assert.equal(first.status, 200);
    assert.equal(duplicate.status, 200);
    assert.equal(enqueues, 1);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    queue.enqueueWhatsAppMessage = originalEnqueue;
  }
});
