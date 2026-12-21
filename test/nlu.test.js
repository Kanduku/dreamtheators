process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const nlu = require('../src/services/nlu');

test('NLU classifies conversation actions and open-ended questions', () => {
  assert.equal(nlu.analyze('  HELLO! ').intent, 'greeting');
  assert.equal(nlu.analyze('Please leave a message for the owner').intent, 'message_request');
  assert.equal(nlu.analyze('Can you please book appointment?').intent, 'appointment_request');
  assert.equal(nlu.analyze('Appointment i want').intent, 'appointment_request');
  assert.equal(nlu.analyze('Fix the appointment at 10 pm today').intent, 'appointment_request');
  assert.equal(nlu.analyze('When you are free').intent, 'availability');
  assert.equal(nlu.analyze('What ca you do for me?').intent, 'capabilities');
  assert.equal(nlu.analyze('What doyou do?').intent, 'capabilities');
  assert.equal(nlu.analyze('What do you do?').intent, 'capabilities');
  assert.equal(nlu.analyze('What do you do for work?').intent, 'owner_profile');
  assert.equal(nlu.analyze('How much does a website cost?').intent, 'pricing');
  assert.equal(nlu.analyze('What is DDoS?').intent, 'question');
  assert.equal(nlu.analyze('random words').intent, 'other');
});

test('NLP normalization and tokenization handle Unicode and repeated whitespace', () => {
  const result = nlu.analyze('  Ｈｅｌｌｏ   there  ');
  assert.equal(result.normalized, 'Hello there');
  assert.deepEqual(result.tokens, ['hello', 'there']);
});

test('NLU extracts common entities and detects sentiment and urgency', () => {
  const result = nlu.analyze('I am frustrated. Please call me urgently at +1 202 555 0184 or email alex@example.com');
  assert.equal(result.sentiment, 'negative');
  assert.equal(result.urgent, true);
  assert.ok(result.entities.some((entity) => entity.type === 'email' && entity.value === 'alex@example.com'));
  assert.ok(result.entities.some((entity) => entity.type === 'phone'));
});
