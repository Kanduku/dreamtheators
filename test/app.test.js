process.env.VERIFY_TOKEN = 'test-token';
process.env.APP_SECRET = 'test-secret';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const C = require('../src/data/content');
const { keywordIntent } = require('../src/services/bot');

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

test('price estimate follows package rules', () => {
  const [swecha, anandha, ahladha] = C.packages;
  assert.deepEqual(C.estimate(swecha, 4), { extra: 0, total: 1299 });
  assert.equal(C.estimate(swecha, 5), null);
  assert.deepEqual(C.estimate(anandha, 9), { extra: 3, total: 2999 + 600 });
  assert.deepEqual(C.estimate(ahladha, 14), { extra: 6, total: 4699 + 1200 });
});

test('keyword intents', () => {
  assert.equal(keywordIntent('hi'), 'menu');
  assert.equal(keywordIntent('what is the price'), 'packages');
  assert.equal(keywordIntent('show slots'), 'slots');
  assert.equal(keywordIntent('i want to book'), 'book');
});
