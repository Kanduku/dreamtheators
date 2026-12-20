process.env.NODE_ENV = 'test';
process.env.GEMINI_API_KEY = '';
process.env.WHATSAPP_TOKEN = 'test-token';
process.env.PHONE_NUMBER_ID = 'test-phone-id';
process.env.APP_SECRET = 'test-secret';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const config = require('../src/config');
const db = require('../src/services/db');
const wa = require('../src/services/whatsapp');

test('outgoing WhatsApp messages preserve the user language and redact secrets', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsapp-english-'));
  const original = {
    dataDir: config.dataDir,
    phoneNumberId: config.phoneNumberId,
    whatsappToken: config.whatsappToken,
    geminiApiKey: config.geminiApiKey,
    fetch: global.fetch,
  };
  const payloads = [];
  db.close();
  config.dataDir = dataDir;
  config.phoneNumberId = 'test-phone-id';
  config.whatsappToken = 'test-token';
  config.geminiApiKey = '';
  global.fetch = async (_url, options) => {
    payloads.push(JSON.parse(options.body));
    return {
      ok: true,
      status: 200,
      json: async () => ({ messages: [{ id: `wamid.test-${payloads.length}` }] }),
    };
  };

  try {
    await wa.text('12345', 'नमस्ते। Password is swordfish. OTP code is 123456. Card number: 4111111111111111');
    await wa.buttons('12345', 'नमस्ते', [{ id: 'confirm', title: 'हाँ' }]);
    await wa.list('12345', {
      header: 'नमस्ते',
      body: 'नमस्ते',
      footer: 'नमस्ते',
      button: 'विकल्प',
      title: 'विकल्प',
      rows: [{ id: 'contact', title: 'संपर्क', description: 'नमस्ते' }],
    });

    assert.equal(payloads.length, 3);
    const sent = JSON.stringify(payloads);
    assert.match(sent, /[\u0900-\u097F]/);
    assert.doesNotMatch(sent, /swordfish|123456|4111111111111111/);
    assert.match(sent, /\[redacted\]/);
  } finally {
    db.close();
    config.dataDir = original.dataDir;
    config.phoneNumberId = original.phoneNumberId;
    config.whatsappToken = original.whatsappToken;
    config.geminiApiKey = original.geminiApiKey;
    global.fetch = original.fetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
