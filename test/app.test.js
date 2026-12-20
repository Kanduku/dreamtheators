process.env.VERIFY_TOKEN = 'test-token';
process.env.APP_SECRET = 'test-secret';
process.env.NODE_ENV = 'test';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createApp } = require('../src/app');
const C = require('../src/data/content');
const bot = require('../src/services/bot');
const { keywordIntent } = bot;
const wa = require('../src/services/whatsapp');
const sessions = require('../src/services/sessions');
const config = require('../src/config');
const metrics = require('../src/services/metrics');
const { saveMessage } = require('../src/services/messages');
const { maskPhone } = require('../src/utils/format');
const ai = require('../src/services/ai');

let server, base;
before(() => new Promise((resolve) => {
  server = createApp().listen(0, () => { base = `http://localhost:${server.address().port}`; resolve(); });
}));
after(() => server.close());

const sign = (body) => 'sha256=' + crypto.createHmac('sha256', 'test-secret').update(body).digest('hex');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pbot-'));
}

function resetMetrics() {
  for (const k of Object.keys(metrics.snapshot())) metrics.snapshot()[k]; // no-op
  // reset by poking internal counters via inc with negative? not supported; instead rebuild via direct object
}

beforeEach(() => {
  // reset mutable config between tests
  config.ownerPhone = '';
  config.messageWebhookUrl = '';
  config.healthToken = '';
  config.isProduction = false;
  // reset metrics counters
  const m = metrics.snapshot();
  // metrics module exposes only inc/snapshot; reset via internal by reloading not easy.
  // We'll use a small workaround: set counters by incrementing negative? no. Instead mutate snapshot reference isn't live.
});

// Helper: directly reset metrics by requiring fresh state through a hack
function clearMetrics() {
  const snap = metrics.snapshot();
  for (const key of Object.keys(snap)) {
    // decrement to zero
    // no direct setter; use internal module state via require cache trick
  }
}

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
  assert.equal(keywordIntent('hi'), null); // greetings are handled conversationally
  assert.equal(keywordIntent('help'), 'help');
  assert.equal(keywordIntent('what can you do'), 'help');
  assert.equal(keywordIntent('tell me about you'), 'about');
  assert.equal(keywordIntent('show your projects'), 'projects');
  assert.equal(keywordIntent('how can I contact you'), 'contact');
  assert.equal(keywordIntent('I want to leave a message'), 'message');
  assert.equal(keywordIntent('random nonsense'), null);
  assert.equal(keywordIntent('thanks'), null); // small talk is handled conversationally
  assert.equal(keywordIntent('ok'), null);
});

test('AI prompt asks for human conversation and language mirroring', () => {
  const prompt = ai._test.systemPrompt();
  assert.match(prompt, /real person who owns this number/i);
  assert.match(prompt, /Do NOT sound like a bot/i);
  assert.match(prompt, /Mirror the user’s language AND script style/i);
  assert.match(prompt, /yalavunavu akadanunchi/i);
  assert.match(prompt, /ask a short clarifying question/i);
  assert.match(prompt, /Never translate unless the user explicitly asks/i);
  assert.doesNotMatch(prompt, /type menu/i);
});

test('chat memory keeps recent context and expires old threads', () => {
  const phone = '911111111111';
  ai._test.clearHistory(phone);
  for (let i = 0; i < ai._test.MAX_HISTORY + 5; i += 1) {
    ai._test.remember(phone, i % 2 ? 'assistant' : 'user', 'msg-' + i);
  }
  const recent = ai._test.getHistory(phone);
  assert.equal(recent.length, ai._test.MAX_HISTORY);
  assert.equal(recent[0].content, 'msg-5');
  assert.equal(recent[recent.length - 1].content, 'msg-' + (ai._test.MAX_HISTORY + 4));
  ai._test.clearHistory(phone);
});

test('content exposes personal profile and menu', () => {
  assert.equal(typeof C.PROFILE.ownerName, 'string');
  assert.ok(C.menuRows.some((r) => r.id === 'about'));
  assert.ok(C.menuRows.some((r) => r.id === 'message'));
  assert.match(C.text.about(), /ABOUT/);
  const issues = C.getProfileIssues();
  assert.ok(Array.isArray(issues));
  assert.ok(issues.length > 0); // placeholders should be detected
});

test('health reports minimal info without token in production mode', async () => {
  const prevProd = config.isProduction;
  const prevToken = config.healthToken;
  config.isProduction = true;
  config.healthToken = 'secret';
  const r = await fetch(`${base}/health`);
  const body = await r.json();
  assert.equal(r.status, 200);
  assert.equal(body.status, 'ok');
  assert.equal(body.config, undefined); // hidden without token
  assert.equal(body.metrics, undefined);
  const r2 = await fetch(`${base}/health?token=secret`);
  const body2 = await r2.json();
  assert.equal(typeof body2.config.appSecret, 'boolean');
  assert.equal(typeof body2.metrics.messagesIn, 'number');
  config.isProduction = prevProd;
  config.healthToken = prevToken;
});

test('phone numbers are masked in logs', () => {
  assert.equal(maskPhone('916305038884'), '91********84');
  assert.equal(maskPhone(''), '-');
});
