process.env.VERIFY_TOKEN = 'test-token';
process.env.APP_SECRET = 'test-secret';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const C = require('../src/data/content');
const { keywordIntent } = require('../src/services/bot');
const { maskPhone } = require('../src/utils/format');

let server, base;
before(() => new Promise((resolve) => {
  server = createApp().listen(0, () => { base = `http://localhost:${server.address().port}`; resolve(); });
}));
after(() => server.close());

const sign = (body) => 'sha256=' + crypto.createHmac('sha256', 'test-secret').update(body).digest('hex');

test('GET /webhook returns challenge for correct token', async () => {
  const r = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=test-token&hub.challenge=777`);
  assert.equal(r.status, 200);
  assert.equal(await r.text(), '777');
});

test('GET /webhook rejects wrong token', async () => {
  const r = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1`);
  assert.equal(r.status, 403);
});

test('POST /webhook rejects missing/invalid signature', async () => {
  const r = await fetch(`${base}/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 401);
});

test('POST /webhook accepts valid signature', async () => {
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
  const r = await fetch(`${base}/webhook`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sign(body) }, body,
  });
  assert.equal(r.status, 200);
});

test('keyword intents map to personal bot actions', () => {
  assert.equal(keywordIntent('hi'), 'menu');
  assert.equal(keywordIntent('tell me about you'), 'about');
  assert.equal(keywordIntent('show your projects'), 'projects');
  assert.equal(keywordIntent('how can I contact you'), 'contact');
  assert.equal(keywordIntent('I want to leave a message'), 'message');
});

test('content exposes personal profile and menu', () => {
  assert.equal(typeof C.PROFILE.ownerName, 'string');
  assert.ok(C.menuRows.some((r) => r.id === 'about'));
  assert.ok(C.menuRows.some((r) => r.id === 'message'));
  assert.match(C.text.about(), /ABOUT/);
});

test('health reports configuration flags without exposing secrets', async () => {
  const r = await fetch(`${base}/health`);
  const body = await r.json();
  assert.equal(r.status, 200);
  assert.equal(body.status, 'ok');
  assert.equal(typeof body.config.appSecret, 'boolean');
  assert.equal(typeof body.metrics.messagesIn, 'number');
  assert.equal(typeof body.metrics.messages, 'number');
});

test('phone numbers are masked in logs', () => {
  assert.equal(maskPhone('916305038884'), '91********84');
  assert.equal(maskPhone(''), '-');
});
