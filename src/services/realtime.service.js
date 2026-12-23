/**
 * Authenticated Server-Sent Events broker (Phase 4 — Dashboard Upgrade).
 * Mounted at /api/admin/stream behind the existing Bearer auth + Mongo guard.
 * - Role-filtered event catalog (currently owner-only bootstrap; ready for RBAC)
 * - Replay of recent business_events after Last-Event-ID for reconnect catch-up
 * - Bounded live push from the Phase 2 event engine with heartbeat
 * - Never leaks raw tokens or unredacted payloads
 */
const mongo = require('./mongo');
const { redactSensitiveText } = require('../utils/privacy');
const { logger } = require('../utils/logger');

const ROLE_EVENTS = {
  owner: [
    'customer.created', 'customer.updated',
    'booking.requested', 'booking.confirmed', 'booking.cancelled',
    'message.received', 'message.sent', 'message.unanswered', 'voice.note_received',
    'followup.sent', 'followup.failed', 'campaign.sent',
    'handoff.started', 'handoff.resolved',
    'consent.granted', 'consent.revoked',
    'expense.recorded', 'payment.recorded',
    'workflow.run_completed', 'workflow.run_failed',
    'approval.requested', 'approval.granted', 'approval.rejected',
  ],
  manager: [
    'booking.requested', 'booking.confirmed', 'booking.cancelled',
    'message.unanswered', 'voice.note_received', 'followup.sent', 'followup.failed', 'campaign.sent',
    'handoff.started', 'handoff.resolved',
    'workflow.run_completed', 'workflow.run_failed',
    'approval.requested', 'approval.granted', 'approval.rejected',
  ],
  staff: [
    'booking.requested', 'booking.confirmed', 'booking.cancelled',
    'handoff.started', 'handoff.resolved', 'message.unanswered',
  ],
};

const HEARTBEAT_MS = 25000;
const MAX_REPLAY = 100;

function allowedEventsForRole(role) {
  return ROLE_EVENTS[String(role || 'owner')] || ROLE_EVENTS.staff;
}

function formatSse(event, name = event?.name || 'event') {
  const id = String(event?._id || event?.id || '').replace(/[\r\n]/g, '');
  const data = JSON.stringify(event && typeof event === 'object' ? event : { value: event });
  return `${id ? `id: ${id}\n` : ''}event: ${String(name).replace(/[^a-zA-Z0-9._-]/g, '')}\ndata: ${data}\n\n`;
}

function safePayload(payload) {
  if (!payload || typeof payload !== 'object') return payload ?? null;
  if (Array.isArray(payload)) return payload.slice(0, 20).map(safePayload);
  const out = {};
  for (const [key, value] of Object.entries(payload).slice(0, 25)) {
    if (/token|secret|password|authorization|api_?key/i.test(key)) continue;
    out[key] = typeof value === 'string' ? redactSensitiveText(value).slice(0, 500) : safePayload(value);
  }
  return out;
}

function toStreamEvent(row) {
  return {
    id: String(row._id),
    name: row.name,
    payload: safePayload(row.payload),
    correlation_id: row.correlation_id || null,
    actor: row.actor || 'system',
    created_at: row.created_at || null,
  };
}

async function replayEvents({ role = 'owner', lastEventId = '' } = {}) {
  if (!mongo.isEnabled()) return [];
  const allowed = new Set(allowedEventsForRole(role));
  try {
    const rows = await (await mongo.collection('business_events'))
      .find({})
      .sort({ created_at: 1 })
      .limit(MAX_REPLAY * 3)
      .toArray();
    let filtered = rows.filter((row) => allowed.has(row.name));
    if (lastEventId) {
      const marker = filtered.find((row) => String(row._id) === String(lastEventId));
      if (marker) {
        const markerTime = new Date(marker.created_at || 0).getTime();
        filtered = filtered.filter((row) => new Date(row.created_at || 0).getTime() > markerTime);
      }
    }
    return filtered.slice(-MAX_REPLAY).map(toStreamEvent);
  } catch (err) {
    logger.warn({ err: err.name }, 'realtime.replay_failed');
    return [];
  }
}

/**
 * Subscribe one dashboard client. `send(chunk)` writes raw SSE bytes.
 * Returns a cleanup function that removes all listeners/timers.
 */
async function subscribeClient({ role = 'owner', lastEventId = '', send }) {
  if (typeof send !== 'function') throw new Error('send is required');
  const allowed = new Set(allowedEventsForRole(role));
  const seen = new Set();
  let closed = false;

  const emitUnique = (event) => {
    if (closed || !event) return;
    if (!allowed.has(event.name)) return;
    const id = String(event.id || event._id || '');
    if (id && seen.has(id)) return;
    if (id) seen.add(id);
    if (seen.size > 500) seen.delete(seen.values().next().value);
    try { send(formatSse(event, 'business_event')); } catch { /* client disconnected */ }
  };

  const replay = await replayEvents({ role, lastEventId });
  for (const event of replay) emitUnique(event);

  const eventEngine = require('./event-engine.service');
  const unsubscribe = eventEngine.subscribe('*', (event) => {
    emitUnique({
      id: String(event._id),
      name: event.name,
      payload: safePayload(event.payload),
      correlation_id: event.correlation_id || null,
      actor: event.actor || 'system',
      created_at: event.created_at || null,
    });
  });

  const heartbeat = setInterval(() => {
    if (closed) return;
    try { send(': ping\n\n'); } catch { /* client disconnected */ }
  }, HEARTBEAT_MS);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  return () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
  };
}

function stream(req, res, { role = 'owner' } = {}) {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const send = (chunk) => res.write(chunk);
  send(formatSse({ connected: true, role, at: new Date().toISOString() }, 'ready'));

  let cleanup = null;
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    if (cleanup) cleanup();
    try { res.end(); } catch { /* already ended */ }
  };

  subscribeClient({
    role,
    lastEventId: String(req.get('last-event-id') || req.query?.last_event_id || ''),
    send,
  }).then((unsubscribe) => {
    if (closing) unsubscribe();
    else cleanup = unsubscribe;
  }).catch((err) => {
    logger.warn({ err: err.name }, 'realtime.subscribe_failed');
    close();
  });

  // IncomingMessage 'close' fires when a GET request body finishes, before the
  // SSE stream ends; watch the response/socket instead so live push stays active.
  res.on('close', close);
  req.socket?.on('close', close);
  return close;
}

module.exports = {
  ROLE_EVENTS, allowedEventsForRole, formatSse, safePayload,
  replayEvents, subscribeClient, stream,
};
