process.env.VERIFY_TOKEN = 'test-token';
process.env.APP_SECRET = 'test-secret';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const C = require('../src/data/content');
const { keywordIntent } = require('../src/services/bot');
const { parseBookingDate, isSlotPast } = require('../src/utils/date');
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

test('health reports configuration flags without exposing secrets', async () => {
  const r = await fetch(`${base}/health`);
  const body = await r.json();
  assert.equal(r.status, 200);
  assert.equal(body.status, 'ok');
  assert.equal(typeof body.config.appSecret, 'boolean');
  assert.equal(typeof body.metrics.messagesIn, 'number');
});

test('booking dates must be real and in the future', () => {
  const future = new Date();
  future.setFullYear(future.getFullYear() + 1);
  const label = future.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  assert.ok(parseBookingDate(label));
  assert.equal(parseBookingDate('25 Dec 2020'), null);
  assert.equal(parseBookingDate('not a date'), null);
  assert.equal(isSlotPast('2020-01-01', '11:00 AM – 12:30 PM'), true);
  assert.equal(isSlotPast('2999-01-01', '11:00 AM – 12:30 PM'), false);
});

test('known add-ons are priced from free text', () => {
  const priced = C.priceAddons('Fog Effect, HBD LED Letters');
  assert.equal(priced.items.length, 2);
  assert.equal(priced.total, 499 + 99);
  assert.deepEqual(C.priceAddons('none'), { items: [], total: 0 });
});

test('phone numbers are masked in logs', () => {
  assert.equal(maskPhone('916305038884'), '91********84');
  assert.equal(maskPhone(''), '-');
});
