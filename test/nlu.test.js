process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const nlu = require('../src/services/nlu');
const { compareClassifiers, evaluateExamples, evaluateRolloutGate } = require('../scripts/evaluate-nlu');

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
  assert.equal(nlu.analyze('Where are you now?').intent, 'owner_location');
  assert.equal(nlu.analyze('Ekkada unnaru?').intent, 'owner_location');
  assert.equal(nlu.analyze('Enduku?').intent, 'question');
  assert.equal(nlu.analyze('How much does a website cost?').intent, 'pricing');
  assert.equal(nlu.analyze('What is DDoS?').intent, 'question');
  assert.equal(nlu.analyze('random words').intent, 'other');
});

test('NLP normalization and tokenization handle Unicode and repeated whitespace', () => {
  const result = nlu.analyze('  Ｈｅｌｌｏ   there  ');
  assert.equal(result.normalized, 'Hello there');
  assert.deepEqual(result.tokens, ['hello', 'there']);
  assert.equal(nlu.analyze('😊 Hi!!!').intent, 'greeting');
});

test('NLU extracts common entities and detects sentiment and urgency', () => {
  const result = nlu.analyze('I am frustrated. Please call me urgently at +1 202 555 0184 or email alex@example.com');
  assert.equal(result.sentiment, 'negative');
  assert.equal(result.urgent, true);
  assert.ok(result.entities.some((entity) => entity.type === 'email' && entity.value === 'alex@example.com'));
  assert.ok(result.entities.some((entity) => entity.type === 'phone'));
});

test('labeled NLU evaluation cases cover English, Telugu, and transliterated Telugu', () => {
  const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'nlu-evaluation.json'), 'utf8'));
  for (const example of cases) {
    assert.equal(
      nlu.analyze(example.text).intent,
      example.intent,
      `unexpected intent for ${JSON.stringify(example.text)}`,
    );
  }
  const report = evaluateExamples(cases);
  assert.equal(report.accuracy, 1);
  assert.equal(report.total, cases.length);
  assert.ok(report.macroF1 > 0.99);
  assert.deepEqual(Object.keys(report.confusion).sort(), [...new Set(cases.map(({ intent }) => intent))].sort());
  for (const scores of Object.values(report.perIntent)) {
    assert.equal(scores.precision, 1);
    assert.equal(scores.recall, 1);
  }
});

test('NLU exposes routing evidence without including the original message in diagnostics', () => {
  const telugu = nlu.analyze('Ekkadunnav?');
  assert.equal(telugu.intent, 'owner_location');
  assert.equal(telugu.language, 'telugu_transliteration');
  assert.equal(telugu.source, 'rule');
  assert.equal(nlu.analyze('maybe later').source, 'fallback');
  assert.equal(nlu.analyze('Why?').source, 'question');
});

test('NLU evaluator reports precision, recall, and confusions', () => {
  const report = evaluateExamples([
    { text: 'a', intent: 'greeting' },
    { text: 'b', intent: 'question' },
    { text: 'c', intent: 'question' },
  ], (text) => ({ intent: text === 'c' ? 'other' : text === 'a' ? 'greeting' : 'question' }));
  assert.equal(report.accuracy, 2 / 3);
  assert.equal(report.perIntent.question.recall, 0.5);
  assert.equal(report.perIntent.other.precision, 0);
  assert.equal(report.confusion.question.other, 1);
});

test('shadow analysis separates cancellation negation, correction, multi-intent, and location question types', () => {
  const negated = nlu.analyzeCandidate("Don't cancel my booking");
  assert.equal(negated.intent, 'negated_action');
  assert.equal(negated.action, 'preserve');

  const correction = nlu.extractTemporalSlots('Not the 3pm slot, the 4pm one');
  assert.equal(correction.correctedTime, '4pm');
  assert.equal(correction.timePhrase, '4pm');
  assert.equal(correction.correction, true);

  const multiple = nlu.analyzeCandidate('What does it cost, and can I book an appointment Friday?');
  assert.equal(multiple.multiIntent, true);
  assert.deepEqual(new Set(multiple.intents.map(({ area }) => area)), new Set(['pricing', 'booking']));
  assert.equal(multiple.needsClarification, true);

  assert.equal(nlu.analyzeCandidate('Where are you based?').questionType, 'profile_location');
  assert.equal(nlu.analyzeCandidate('Where are you right now?').questionType, 'live_location');
});

test('cancellation scope distinguishes request, negation, hypothetical, and completed actions', () => {
  assert.equal(nlu.classifyCancellationAction('Cancel my booking')?.act, 'request');
  assert.equal(nlu.classifyCancellationAction("Don't cancel my booking")?.act, 'negated');
  assert.equal(nlu.classifyCancellationAction('I might cancel my booking')?.act, 'conditional');
  assert.equal(nlu.classifyCancellationAction('I already cancelled my booking')?.act, 'completed');
  assert.equal(nlu.classifyCancellationAction('I am not asking to cancel my booking')?.act, 'negated');
  assert.equal(nlu.classifyCancellationAction('Cancel cheyyaku')?.act, 'negated');
  assert.equal(nlu.classifyCancellationAction('Can you cancel cheyyandi')?.act, 'request');
  assert.equal(nlu.classifyCancellationAction('Not the 3pm slot, the 4pm one'), null);
});

test('temporal extraction keeps ranges, windows, exclusions, and date corrections distinct', () => {
  const range = nlu.extractTemporalSlots('Book from Friday to Sunday between 3pm and 5pm, except Monday');
  assert.deepEqual(range.dateRange, ['Friday', 'Sunday']);
  assert.deepEqual(range.timeRange, ['3pm', '5pm']);
  assert.deepEqual(range.excludedWeekdays, ['monday']);
  assert.equal(range.hasDate, false);
  assert.equal(range.hasTime, false);

  const window = nlu.extractTemporalSlots('Friday evening');
  assert.equal(window.datePhrase, 'Friday');
  assert.equal(window.timeWindow, 'evening');
  assert.equal(window.hasTime, false);

  const correction = nlu.extractTemporalSlots('Actually, not Friday—Saturday');
  assert.equal(correction.correctedDate, 'Saturday');
  assert.equal(correction.dateAmbiguous, true);
  assert.equal(correction.correction, true);
});

test('normalization handles common noisy text and extracts configured multilingual entities', () => {
  const result = nlu.analyzeCandidate('Can I book an apointment Friday at 4pm kavali?');
  assert.equal(result.intent, 'appointment_request');
  assert.equal(result.languageSignals.transliteratedTelugu, true);
  assert.equal(result.languageSignals.mixed, true);
  assert.match(nlu.normalizeText('what is the prce?'), /price/i);

  const entities = nlu.extractEntities('My budget is ₹5k for website design, package starter.', {
    services: ['website design'],
    packages: ['starter'],
  });
  assert.ok(entities.some((entity) => entity.type === 'budget' && entity.normalizedValue === 5000 && entity.currency === 'INR'));
  assert.ok(entities.some((entity) => entity.type === 'service' && entity.value === 'website design'));
  assert.ok(entities.some((entity) => entity.type === 'package' && entity.value === 'starter'));
});

test('rollout gate requires a reviewed holdout and blocks cancellation false positives', () => {
  const cases = [
    { text: 'cancel', intent: 'cancellation_request', reviewed: true, split: 'holdout' },
    { text: 'cancel again', intent: 'cancellation_request', reviewed: true, split: 'holdout' },
    { text: 'negative', intent: 'negated_action', reviewed: true, split: 'holdout' },
    { text: 'negative again', intent: 'negated_action', reviewed: true, split: 'holdout' },
    { text: 'question', intent: 'question', reviewed: true, split: 'holdout' },
    { text: 'not held out', intent: 'question', reviewed: true, split: 'train' },
  ];
  const baseline = (text) => ({ intent: text === 'question' ? 'other' : text === 'not held out' ? 'question' : cases.find((example) => example.text === text).intent });
  const candidate = (text) => ({ intent: text === 'not held out' ? 'other' : cases.find((example) => example.text === text).intent });
  const eligible = evaluateRolloutGate(cases, { baseline, candidate, minimumCases: 4, minimumRiskSupport: 2 });
  assert.equal(eligible.holdoutCount, 5);
  assert.equal(eligible.eligible, true);

  const unsafe = evaluateRolloutGate(cases, {
    baseline,
    candidate: (text) => ({ intent: text === 'negative' ? 'cancellation_request' : candidate(text).intent }),
    minimumCases: 4,
    minimumRiskSupport: 2,
  });
  assert.equal(unsafe.riskyFalsePositives, 1);
  assert.equal(unsafe.checks.noHighRiskFalsePositives, false);
  assert.equal(unsafe.eligible, false);
});

test('shadow comparison reports differences without replacing the baseline classifier', () => {
  const cases = [{ text: "Don't cancel my booking", intent: 'negated_action' }];
  const comparison = compareClassifiers(cases, nlu.analyze, nlu.analyzeCandidate);
  assert.equal(comparison.current.accuracy, 0);
  assert.equal(comparison.shadow.accuracy, 1);
  assert.equal(comparison.disagreements.length, 1);
  assert.equal(nlu.analyze(cases[0].text).intent, 'other');
});
