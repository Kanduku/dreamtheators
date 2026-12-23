/**
 * Lightweight in-process observability (Phase 6).
 * Keeps bounded counters/latency samples for admin monitoring; durable source of
 * truth remains Mongo collections/logs. No secrets/PII stored.
 */
const mongo = require('./mongo');

const state = {
  startedAt: Date.now(),
  api: { count: 0, errors: 0, totalMs: 0, maxMs: 0, byRoute: {} },
  webhooks: { received: 0, accepted: 0, duplicates: 0, rejected: 0, enqueueFailures: 0 },
  queue: { enqueued: 0, processed: 0, failed: 0, deadLettered: 0 },
  whatsapp: { sent: 0, failed: 0, totalMs: 0, maxMs: 0 },
  ai: { calls: 0, failures: 0, totalMs: 0, maxMs: 0, estimatedTokens: 0 },
};

function pushSample(bucket, ms) {
  bucket.count += 1;
  bucket.totalMs += ms;
  if (ms > bucket.maxMs) bucket.maxMs = ms;
}

function recordApi(route, status, ms) {
  pushSample(state.api, ms);
  if (status >= 400) state.api.errors += 1;
  const key = String(route || 'unknown').slice(0, 120);
  const row = state.api.byRoute[key] || (state.api.byRoute[key] = { count: 0, errors: 0, totalMs: 0, maxMs: 0 });
  pushSample(row, ms);
  if (status >= 400) row.errors += 1;
}

function recordWebhook(event) { if (state.webhooks[event] !== undefined) state.webhooks[event] += 1; }
function recordQueue(event) { if (state.queue[event] !== undefined) state.queue[event] += 1; }
function recordWhatsApp({ ok, ms = 0 }) {
  if (ok) state.whatsapp.sent += 1; else state.whatsapp.failed += 1;
  pushSample(state.whatsapp, ms);
}
function recordAi({ ok, ms = 0, estimatedTokens = 0 }) {
  if (ok) state.ai.calls += 1; else { state.ai.calls += 1; state.ai.failures += 1; }
  pushSample(state.ai, ms);
  state.ai.estimatedTokens += Math.max(0, Number(estimatedTokens) || 0);
}

async function safeCount(name, filter = {}) {
  if (!mongo.isEnabled()) return null;
  try {
    const col = await mongo.collection(name);
    if (typeof col.countDocuments === 'function') return await col.countDocuments(filter);
    return (await col.find(filter).toArray()).length;
  } catch { return null; }
}

async function snapshot() {
  const [queueDepth, deadLetters, outboundAccepted, outboundFailed, webhookEvents, auditLogs] = await Promise.all([
    safeCount('webhook_events', { status: { $in: ['pending', 'processing'] } }),
    safeCount('dead_letter_events'),
    safeCount('outbound_messages', { status: 'accepted' }),
    safeCount('outbound_messages', { status: 'failed' }),
    safeCount('webhook_events'),
    safeCount('audit_logs'),
  ]);
  const avg = (b) => b.count ? Math.round(b.totalMs / b.count) : 0;
  return {
    generated_at: new Date().toISOString(),
    uptime_seconds: Math.round((Date.now() - state.startedAt) / 1000),
    process: { pid: process.pid, memory_mb: Math.round(process.memoryUsage().rss / 1048576) },
    api: { ...state.api, avg_ms: avg(state.api), byRoute: Object.fromEntries(Object.entries(state.api.byRoute).slice(0, 30).map(([k, v]) => [k, { ...v, avg_ms: avg(v) }])) },
    webhooks: state.webhooks,
    queue: { ...state.queue, depth: queueDepth },
    dead_letters: deadLetters,
    whatsapp: { ...state.whatsapp, avg_ms: avg(state.whatsapp), outbound_accepted: outboundAccepted, outbound_failed: outboundFailed },
    ai: { ...state.ai, avg_ms: avg(state.ai), estimated_cost_usd_estimate: null, cost_note: 'Token/cost estimate unavailable without provider billing metadata; counts are approximate.' },
    storage: { webhook_events: webhookEvents, audit_logs: auditLogs },
  };
}

module.exports = { recordApi, recordWebhook, recordQueue, recordWhatsApp, recordAi, snapshot, _state: state };
