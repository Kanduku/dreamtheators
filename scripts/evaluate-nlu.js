const fs = require('node:fs');
const path = require('node:path');
const nlu = require('../src/services/nlu');

const FIXTURE_PATH = path.join(__dirname, '..', 'test', 'fixtures', 'nlu-evaluation.json');
const MIN_ACCURACY = 0.95;
const MIN_REVIEWED_HOLDOUT = 30;
const MIN_RISK_SUPPORT = 5;

function evaluateExamples(examples, classify = nlu.analyze) {
  if (!Array.isArray(examples) || examples.length === 0) {
    throw new Error('NLU evaluation requires at least one labeled example');
  }

  const confusion = {};
  const labels = new Set();
  const mistakes = [];
  let correct = 0;

  for (const [index, example] of examples.entries()) {
    if (!example || typeof example.text !== 'string' || !example.text.trim() || typeof example.intent !== 'string' || !example.intent.trim()) {
      throw new Error(`Invalid NLU evaluation example at index ${index}`);
    }
    const predicted = classify(example.text)?.intent;
    if (typeof predicted !== 'string' || !predicted) {
      throw new Error(`Classifier returned no intent for example at index ${index}`);
    }
    labels.add(example.intent);
    labels.add(predicted);
    confusion[example.intent] ||= {};
    confusion[example.intent][predicted] = (confusion[example.intent][predicted] || 0) + 1;
    if (predicted === example.intent) correct += 1;
    else mistakes.push({ text: example.text, expected: example.intent, predicted });
  }

  const perIntent = {};
  for (const intent of [...labels].sort()) {
    const truePositive = confusion[intent]?.[intent] || 0;
    const actualCount = Object.values(confusion[intent] || {}).reduce((total, count) => total + count, 0);
    const predictedCount = Object.values(confusion).reduce((total, row) => total + (row[intent] || 0), 0);
    const precision = predictedCount ? truePositive / predictedCount : 0;
    const recall = actualCount ? truePositive / actualCount : 0;
    const f1 = precision + recall ? 2 * precision * recall / (precision + recall) : 0;
    perIntent[intent] = { precision, recall, f1, support: actualCount };
  }

  const macroF1 = Object.values(perIntent).reduce((total, scores) => total + scores.f1, 0) / labels.size;
  return {
    total: examples.length,
    correct,
    accuracy: correct / examples.length,
    macroF1,
    perIntent,
    confusion,
    mistakes,
  };
}

function formatReport(report) {
  const lines = [
    `NLU evaluation: ${report.correct}/${report.total} correct (${(report.accuracy * 100).toFixed(1)}% accuracy)`,
    `Macro F1: ${(report.macroF1 * 100).toFixed(1)}%`,
    'Intent                 Precision  Recall  F1     Samples',
  ];
  for (const [intent, scores] of Object.entries(report.perIntent)) {
    lines.push(
      `${intent.padEnd(22)} ${(scores.precision * 100).toFixed(1).padStart(7)}%  ${(scores.recall * 100).toFixed(1).padStart(5)}%  ${(scores.f1 * 100).toFixed(1).padStart(5)}%  ${String(scores.support).padStart(7)}`,
    );
  }
  for (const mistake of report.mistakes) {
    lines.push(`  ${JSON.stringify(mistake.text)}: expected ${mistake.expected}, got ${mistake.predicted}`);
  }
  const mistakes = Object.entries(report.confusion).flatMap(([actual, predictions]) => (
    Object.entries(predictions)
      .filter(([predicted]) => predicted !== actual)
      .map(([predicted, count]) => `${actual} -> ${predicted}: ${count}`)
  ));
  lines.push(mistakes.length ? `Confusions: ${mistakes.join('; ')}` : 'Confusions: none');
  return lines.join('\n');
}

function compareClassifiers(examples, baseline = nlu.analyze, candidate = nlu.analyzeCandidate) {
  const current = evaluateExamples(examples, baseline);
  const shadow = evaluateExamples(examples, candidate);
  const disagreements = examples.flatMap((example) => {
    const currentIntent = baseline(example.text)?.intent;
    const candidateIntent = candidate(example.text)?.intent;
    return currentIntent === candidateIntent ? [] : [{
      expected: example.intent,
      baseline: currentIntent,
      candidate: candidateIntent,
    }];
  });
  return { current, shadow, disagreements };
}

function evaluateRolloutGate(examples, options = {}) {
  const holdout = examples.filter((example) => example?.reviewed === true && example?.split === 'holdout');
  const emptyReport = { total: 0, correct: 0, accuracy: 0, macroF1: 0, perIntent: {}, confusion: {}, mistakes: [] };
  const baseline = holdout.length ? evaluateExamples(holdout, options.baseline || nlu.analyze) : emptyReport;
  const candidate = holdout.length ? evaluateExamples(holdout, options.candidate || nlu.analyzeCandidate) : emptyReport;
  const minimumCases = Number.isInteger(options.minimumCases) ? options.minimumCases : MIN_REVIEWED_HOLDOUT;
  const minimumRiskSupport = Number.isInteger(options.minimumRiskSupport) ? options.minimumRiskSupport : MIN_RISK_SUPPORT;
  const riskyFalsePositives = holdout.filter((example) => (
    example.intent !== 'cancellation_request'
      && (options.candidate || nlu.analyzeCandidate)(example.text)?.intent === 'cancellation_request'
  )).length;
  const requiredRiskSupport = ['cancellation_request', 'negated_action'].map((intent) => ({
    intent,
    support: candidate.perIntent[intent]?.support || 0,
  }));
  const supportReady = requiredRiskSupport.every(({ support }) => support >= minimumRiskSupport);
  const regressions = Object.entries(candidate.perIntent)
    .filter(([intent, scores]) => {
      const before = baseline.perIntent[intent];
      return scores.support >= minimumRiskSupport && before && scores.f1 + 0.02 < before.f1;
    })
    .map(([intent]) => intent);
  const checks = {
    enoughReviewedHoldout: holdout.length >= minimumCases,
    enoughHighRiskExamples: supportReady,
    candidateImprovesAccuracy: candidate.accuracy > baseline.accuracy,
    noMaterialPerIntentRegression: regressions.length === 0,
    noHighRiskFalsePositives: riskyFalsePositives === 0,
  };
  return {
    eligible: Object.values(checks).every(Boolean),
    checks,
    holdoutCount: holdout.length,
    baseline,
    candidate,
    requiredRiskSupport,
    regressions,
    riskyFalsePositives,
    versions: { baseline: nlu.NLU_VERSION, candidate: nlu.CANDIDATE_VERSION },
  };
}

function formatGate(gate) {
  const lines = [
    `Reviewed holdout rollout gate: ${gate.eligible ? 'ELIGIBLE' : 'NOT ELIGIBLE'}`,
    `Holdout examples: ${gate.holdoutCount}; baseline ${gate.versions.baseline}; candidate ${gate.versions.candidate}`,
    `Accuracy: baseline ${(gate.baseline.accuracy * 100).toFixed(1)}%, candidate ${(gate.candidate.accuracy * 100).toFixed(1)}%`,
    `High-risk cancellation false positives: ${gate.riskyFalsePositives}`,
  ];
  for (const [check, passed] of Object.entries(gate.checks)) lines.push(`  ${passed ? 'PASS' : 'BLOCK'} ${check}`);
  if (gate.requiredRiskSupport.some(({ support }) => support < MIN_RISK_SUPPORT)) {
    lines.push(`  Required support: ${gate.requiredRiskSupport.map(({ intent, support }) => `${intent}=${support}/${MIN_RISK_SUPPORT}`).join(', ')}`);
  }
  if (gate.regressions.length) lines.push(`  Per-intent regressions: ${gate.regressions.join(', ')}`);
  return lines.join('\n');
}

if (require.main === module) {
  const examples = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
  const report = evaluateExamples(examples);
  console.log(formatReport(report));
  const comparison = compareClassifiers(examples);
  console.log('\nShadow candidate evaluation (comparison only; does not change live routing)');
  console.log(formatReport(comparison.shadow));
  console.log(`Baseline/candidate disagreements on this labeled set: ${comparison.disagreements.length}`);
  const gate = evaluateRolloutGate(examples);
  console.log(`\n${formatGate(gate)}`);
  if (!gate.eligible) process.exitCode = 1;
  if (report.accuracy < MIN_ACCURACY) process.exitCode = 1;
}

module.exports = { evaluateExamples, formatReport, compareClassifiers, evaluateRolloutGate, formatGate };
