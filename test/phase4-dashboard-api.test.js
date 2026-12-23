process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const config = require('../src/config');
const eventEngine = require('../src/services/event-engine.service');
const realtime = require('../src/services/realtime.service');
const { createApp } = require('../src/app');
const { setupMongoMock } = require('./helpers/mongo-mock');

function withMock(fn) {
  const mock = setupMongoMock();
  const previous = { adminDashboardToken: config.adminDashboardToken };
  config.adminDashboardToken = 'phase4-dashboard-key-0123456789';
  eventEngine.clearHandlers();
  eventEngine.registerBuiltins();
  return Promise.resolve().then(() => fn(mock)).finally(() => {
    eventEngine.clearHandlers();
    Object.assign(config, previous);
    mock.restore();
  });
}

function request(server, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port: server.address().port,
      method,
      path,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function openStream(server, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port: server.address().port, method: 'GET', path: '/api/admin/stream', headers,
    }, (res) => {
      let buffer = '';
      const chunks = [];
      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let index;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          if (frame.startsWith(':')) continue;
          const lines = frame.split('\n');
          const idLine = lines.find((l) => l.startsWith('id: '));
          const eventLine = lines.find((l) => l.startsWith('event: '));
          const dataLine = lines.find((l) => l.startsWith('data: '));
          chunks.push({ id: idLine?.slice(4), event: eventLine?.slice(7), data: dataLine ? JSON.parse(dataLine.slice(6)) : null });
        }
      });
      resolve({ req, res, chunks, close: () => req.destroy() });
    });
    req.on('error', reject);
    req.end();
  });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('realtime service filters events by role, formats SSE frames, and redacts sensitive fields', () => {
  assert.ok(realtime.allowedEventsForRole('owner').includes('booking.confirmed'));
  assert.equal(realtime.allowedEventsForRole('staff').includes('expense.recorded'), false);
  assert.equal(realtime.allowedEventsForRole('unknown').includes('expense.recorded'), false);
  assert.ok(realtime.allowedEventsForRole('unknown').length < realtime.allowedEventsForRole('owner').length);
  const frame = realtime.formatSse({ _id: 'evt-1', name: 'booking.confirmed' }, 'business_event');
  assert.match(frame, /^id: evt-1\nevent: business_event\ndata: /);
  const safe = realtime.safePayload({ phone: '919876543210', message: 'Hello', access_token: 'secret-123' });
  assert.equal(safe.access_token, undefined);
  assert.equal(safe.phone, '919876543210');
});

test('authenticated SSE stream enforces bearer auth, pushes live events, and replays after Last-Event-ID', async () => {
  await withMock(async () => {
    const app = createApp();
    const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    try {
      assert.equal((await request(server, 'GET', '/api/admin/stream')).status, 401);
      const auth = { Authorization: `Bearer ${config.adminDashboardToken}` };

      await eventEngine.publish('booking.requested', { phone: '919876543210', booking_id: 'BKG-1' }, { actor: 'test' });
      await eventEngine.publish('expense.recorded', { expense_id: 'EXP-1', amount: 500 });
      const replay = await realtime.replayEvents({ role: 'owner' });
      assert.equal(replay.length, 2);
      assert.equal((await realtime.replayEvents({ role: 'staff' })).length, 1);
      assert.equal((await realtime.replayEvents({ role: 'owner', lastEventId: replay[0].id })).length, 1);

      const client = await openStream(server, auth);
      try {
        await wait(60);
        assert.equal(client.chunks[0].event, 'ready');
        const ids = client.chunks.filter((c) => c.event === 'business_event').map((c) => c.id);
        assert.ok(ids.includes(replay[0].id) && ids.includes(replay[1].id));
        assert.equal(ids.length, 2); // dedupe by event id
        await eventEngine.publish('handoff.started', { phone: '919876543210', reason: 'Owner requested' });
        await eventEngine.tick();
        await wait(60);
        assert.ok(client.chunks.some((c) => c.data?.name === 'handoff.started'));
      } finally { client.close(); }

      const resumed = await openStream(server, { ...auth, 'Last-Event-ID': replay[0].id });
      try {
        await wait(60);
        assert.equal(resumed.chunks[0].event, 'ready');
        const resumedIds = resumed.chunks.filter((c) => c.event === 'business_event').map((c) => c.id);
        assert.equal(resumedIds.includes(replay[0].id), false);
        assert.ok(resumedIds.includes(replay[1].id));
      } finally { resumed.close(); }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('Phase 4 dashboard endpoints expose finance, tasks, team, reminders, and monitoring with auth', async () => {
  await withMock(async (mock) => {
    const app = createApp();
    const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const auth = { Authorization: `Bearer ${config.adminDashboardToken}` };
    try {
      assert.equal((await request(server, 'GET', '/api/admin/monitoring')).status, 401);
      assert.equal((await request(server, 'GET', '/api/admin/monitoring', null, auth)).status, 200);

      const expense = await request(server, 'POST', '/api/admin/expenses', { amount: 1250.5, description: 'Stage lights' }, auth);
      assert.equal(expense.status, 201);
      assert.equal((await request(server, 'GET', '/api/admin/expenses', null, auth)).body.length, 1);
      assert.equal((await request(server, 'POST', '/api/admin/expenses', { amount: -5, description: 'Bad' }, auth)).status, 400);

      const task = await request(server, 'POST', '/api/admin/tasks', { text: 'Call vendor', owner: 'manager' }, auth);
      assert.equal(task.status, 201);
      assert.equal(task.body.assignee, 'manager');
      assert.ok((await request(server, 'GET', '/api/admin/tasks', null, auth)).body.length >= 1);
      assert.equal((await request(server, 'POST', `/api/admin/tasks/${task.body._id}/done`, {}, auth)).status, 200);
      assert.equal((await request(server, 'DELETE', `/api/admin/tasks/${task.body._id}`, {}, auth)).status, 200);

      const reminder = await request(server, 'POST', '/api/admin/reminders', { text: 'Check lights', due_at: new Date(Date.now() + 3600000).toISOString() }, auth);
      assert.equal(reminder.status, 201);
      assert.equal((await request(server, 'GET', '/api/admin/reminders', null, auth)).body.length, 1);
      assert.equal((await request(server, 'POST', `/api/admin/reminders/${reminder.body._id}/cancel`, {}, auth)).status, 200);

      const member = await request(server, 'POST', '/api/admin/team', { name: 'Priya', role: 'manager' }, auth);
      assert.equal(member.status, 201);
      const updated = await request(server, 'PATCH', `/api/admin/team/${member.body._id}`, { active: false }, auth);
      assert.equal(updated.body.active, false);
      assert.equal((await request(server, 'GET', '/api/admin/team', null, auth)).body.length, 1);

      const monitoring = await request(server, 'GET', '/api/admin/monitoring', null, auth);
      assert.equal(monitoring.status, 200);
      assert.ok(monitoring.body.approvals);
      assert.ok(monitoring.body.events);
      assert.ok(mock.collections.has('team_members'));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
