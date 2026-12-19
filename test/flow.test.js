process.env.VERIFY_TOKEN = 'test-token';
process.env.APP_SECRET = 'test-secret';
process.env.NODE_ENV = 'test';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const bot = require('../src/services/bot');
const wa = require('../src/services/whatsapp');
const sessions = require('../src/services/sessions');
const config = require('../src/config');
const metrics = require('../src/services/metrics');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pbot-'));
}

let orig = {};
let calls = [];
let dataDir;

beforeEach(() => {
  dataDir = tmpDir();
  config.dataDir = dataDir;
  config.ownerPhone = '919999999999';
  config.messageWebhookUrl = '';
  config.isProduction = false;
  metrics.reset();
  calls = [];
  bot._test.clearRateLimits();
  bot._test.setRateLimitEnabled(false);

  orig.text = wa.text;
  orig.list = wa.list;
  orig.buttons = wa.buttons;
  orig.markRead = wa.markRead;
  orig.callApi = wa.callApi;

  wa.text = async (to, body) => { calls.push({ type: 'text', to, body }); return { ok: true }; };
  wa.list = async (to, opts) => { calls.push({ type: 'list', to, opts }); return { ok: true }; };
  wa.buttons = async (to, body, btns) => { calls.push({ type: 'buttons', to, body, btns }); return { ok: true }; };
  wa.markRead = async (id) => { calls.push({ type: 'markRead', id }); return { ok: true }; };
  wa.callApi = async () => ({ ok: true, data: {} });
});

afterEach(() => {
  wa.text = orig.text;
  wa.list = orig.list;
  wa.buttons = orig.buttons;
  wa.markRead = orig.markRead;
  wa.callApi = orig.callApi;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function msg(from, body, id = 'wamid.1') {
  return { from, id, type: 'text', text: { body } };
}
function interactive(from, replyId, title, id = 'wamid.i') {
  return { from, id, type: 'interactive', interactive: { list_reply: { id: replyId, title } } };
}

const USER = '911234567890';

test('menu intent sends a list and marks read', async () => {
  await bot.handleMessage(msg(USER, 'hi', 'wamid.hi'));
  assert.ok(calls.find((c) => c.type === 'markRead' && c.id === 'wamid.hi'));
  const list = calls.find((c) => c.type === 'list');
  assert.ok(list);
  assert.equal(list.to, USER);
  assert.match(list.opts.body, /Personal Assistant/i);
});

test('about/projects/contact include follow-up buttons', async () => {
  await bot.handleMessage(msg(USER, 'about'));
  const buttons = calls.find((c) => c.type === 'buttons');
  assert.ok(buttons);
  assert.ok(buttons.btns.some((b) => b.id === 'message'));
  assert.match(buttons.body, /ABOUT/);
});

test('leave-a-message flow saves submission and notifies owner', async () => {
  await bot.handleMessage(msg(USER, 'I want to leave a message', 'wamid.m1'));
  await bot.handleMessage(msg(USER, 'Alex', 'wamid.m2'));
  await bot.handleMessage(msg(USER, 'alex@example.com', 'wamid.m3'));
  await bot.handleMessage(msg(USER, 'Hello there, loved your work!', 'wamid.m4'));
  // confirm prompt should be shown
  const confirm = calls.filter((c) => c.type === 'buttons').pop();
  assert.ok(confirm);
  assert.ok(confirm.btns.some((b) => b.id === 'confirm'));

  await bot.handleMessage(interactive(USER, 'confirm', 'Send message', 'wamid.m5'));

  const file = path.join(dataDir, 'messages.jsonl');
  assert.ok(fs.existsSync(file));
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'Alex');
  assert.equal(rows[0].contact, 'alex@example.com');
  assert.equal(rows[0].message, 'Hello there, loved your work!');
  assert.match(rows[0].id, /^MSG-/);

  // owner notified
  const ownerMsg = calls.find((c) => c.type === 'text' && c.to === config.ownerPhone && /New message/.test(c.body));
  assert.ok(ownerMsg);
  assert.match(ownerMsg.body, /Alex/);

  // user got confirmation
  const userConfirm = calls.find((c) => c.type === 'text' && c.to === USER && /Message received/.test(c.body));
  assert.ok(userConfirm);

  const m = metrics.snapshot();
  assert.equal(m.messages, 1);
  assert.equal(m.messageFlowCompleted, 1);
});

test('message flow supports skipping contact and validates length', async () => {
  await bot.handleMessage(msg(USER, 'message', 'wamid.s1'));
  await bot.handleMessage(msg(USER, 'Sam', 'wamid.s2'));
  await bot.handleMessage(msg(USER, 'skip', 'wamid.s3'));
  await bot.handleMessage(msg(USER, 'Hi', 'wamid.s4')); // too short? length 2 is allowed (>=2)
  // should go to confirm
  const confirm = calls.filter((c) => c.type === 'buttons').pop();
  assert.ok(confirm.btns.some((b) => b.id === 'confirm'));
});

test('cancel abandons flow and shows menu', async () => {
  await bot.handleMessage(msg(USER, 'message', 'wamid.c1'));
  await bot.handleMessage(msg(USER, 'cancel', 'wamid.c2'));
  const cancelled = calls.find((c) => c.type === 'text' && /Cancelled/.test(c.body));
  assert.ok(cancelled);
  const list = calls.find((c) => c.type === 'list');
  assert.ok(list);
  const m = metrics.snapshot();
  assert.equal(m.messageFlowAbandoned, 1);
});

test('unsupported message type is handled gracefully', async () => {
  await bot.handleMessage({ from: USER, id: 'wamid.img1', type: 'image', image: { id: 'x' } });
  const reply = calls.find((c) => c.type === 'text' && c.to === USER);
  assert.ok(reply);
  assert.match(reply.body, /text messages/i);
  // owner notified
  const owner = calls.find((c) => c.type === 'text' && c.to === config.ownerPhone && /Non-text message/.test(c.body));
  assert.ok(owner);
});
