process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { redactSensitiveText, sanitizeIncomingMessage } = require('../src/utils/privacy');
const ai = require('../src/services/ai');

test('sensitive credentials, OTPs, security codes, and full card numbers are redacted', () => {
  const text = 'Password is swordfish. OTP code is 123456. CVV 123. Card number 4111111111111111.';
  const safe = redactSensitiveText(text);
  assert.doesNotMatch(safe, /swordfish|123456|4111111111111111|CVV 123/i);
  assert.equal((safe.match(/\[redacted\]/g) || []).length, 4);
});

test('incoming webhook message is sanitized without mutating its source object', () => {
  const message = { type: 'text', from: '12345', text: { body: 'OTP code is 123456' } };
  const safe = sanitizeIncomingMessage(message);
  assert.match(safe.text.body, /\[redacted\]/);
  assert.equal(message.text.body, 'OTP code is 123456');
});

test('reply sanitizer preserves non-English text and limits replies to four lines', () => {
  const reply = ai.sanitizeReply('नमस्ते\nदूसरी पंक्ति\nतीसरी पंक्ति\nचौथी पंक्ति\nपांचवीं पंक्ति');
  assert.match(reply, /नमस्ते/);
  assert.equal(reply.split('\n').length, 4);
});
