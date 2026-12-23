process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const config = require('../src/config');
const mongo = require('../src/services/mongo');
const { setupMongoMock } = require('./helpers/mongo-mock');
const eventEngine = require('../src/services/event-engine.service');
const approvals = require('../src/services/approval-engine.service');
const workflowEngine = require('../src/services/workflow-engine.service');
const executor = require('../src/services/workflow-executor.service');
const { validateDefinition } = require('../src/data/workflow-schema');
const { TEMPLATES } = require('../src/data/workflow-templates');
const { createApp } = require('../src/app');
const { correlationMiddleware } = require('../src/middleware/correlation.middleware');
const records = require('../src/services/records');
const knowledge = require('../src/services/knowledge');
const migration003 = require('../scripts/migrations/003-workflow-templates');

async function withMock(fn, options = {}) {
  const mock = setupMongoMock(options);
  const previous = { ownerPhone: config.ownerPhone };
  config.ownerPhone = '';
  eventEngine.clearHandlers();
  eventEngine.registerBuiltins();
  try {
    return await fn(mock);
  } finally {
    eventEngine.clearHandlers();
    Object.assign(config, previous);
    mock.restore();
  }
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
      res.on('end', () => {
        let json = null;
        try { json = data ? JSON.parse(data) : null; } catch { json = data; }
        resolve({ status: res.statusCode, body: json, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function sampleWorkflow(event = 'booking.requested') {
  return {
    name: 'Booking audit workflow',
    description: 'Log the request and tag the customer',
    trigger: { type: 'event', event },
    nodes: [
      { id: 'check', type: 'condition', config: { field: 'phone', operator: 'exists', on_true: 'log', on_false: 'skip' } },
      { id: 'log', type: 'action', config: { action: 'log_activity', type: 'booking_created', summary: 'Request {{booking_id}} from {{phone}}' } },
      { id: 'tag', type: 'action', config: { action: 'tag_customer', tag: 'vip' } },
      { id: 'skip', type: 'action', config: { action: 'log_activity', type: 'workflow_action', summary: 'Missing phone' } },
    ],
  };
}

test('event catalog validates payloads, redacts secrets, and is idempotent under transaction fallback', async () => {
  await withMock(async (mock) => {
    await assert.rejects(eventEngine.publish('unknown.event', {}), /Unknown event type/);
    await assert.rejects(eventEngine.publish('booking.confirmed', {}), /invalid_type|Required/);

    const first = await eventEngine.publish('booking.confirmed', {
      phone: '919876543210',
      booking_id: 'BKG-1',
      note: 'Dummy secret-like fixture value for schema stripping test',
    }, { idempotencyKey: 'test-booking-1', correlationId: 'cor-123', source: 'test' });
    const second = await eventEngine.publish('booking.confirmed', { phone: '919876543210', booking_id: 'BKG-1' }, { idempotencyKey: 'test-booking-1' });

    assert.equal(first._id, second._id);
    assert.equal(mock.collections.get('outbox_events').rows.length, 1);
    assert.equal(mock.collections.get('business_events').rows.length, 1);
    assert.equal(first.correlation_id, 'cor-123');
    assert.equal(first.payload.note, undefined);
  }, { transactionUnsupported: true });
});

test('outbox delivery retries, dead-letters, and replays failed events', async () => {
  await withMock(async (mock) => {
    let calls = 0;
    eventEngine.subscribe('customer.created', async () => {
      calls += 1;
      throw new Error('downstream unavailable');
    });
    await eventEngine.publish('customer.created', { phone: '919876543210' }, { idempotencyKey: 'retry-event' });

    for (let attempt = 1; attempt < eventEngine.MAX_ATTEMPTS; attempt += 1) {
      const outbox = mock.collections.get('outbox_events');
      for (const row of outbox.rows) row.next_run_at = new Date(0);
      const result = await eventEngine.deliverPending();
      assert.equal(result.retried, 1);
    }
    const outbox = mock.collections.get('outbox_events');
    for (const row of outbox.rows) row.next_run_at = new Date(0);
    const deadResult = await eventEngine.deliverPending();
    assert.equal(deadResult.dead, 1);
    assert.equal(calls, eventEngine.MAX_ATTEMPTS);
    assert.equal(mock.collections.get('dead_letter_events').rows.length, 1);

    const replay = await eventEngine.replayDeadLetter('dlq:evt:retry-event');
    assert.match(replay.replay_id, /^replay:/);
    assert.equal(mock.collections.get('dead_letter_events').rows[0].replayed, true);
    assert.equal(await eventEngine.replayDeadLetter('dlq:evt:retry-event'), null);
  });
});

test('stale processing leases are recovered by the dispatcher', async () => {
  await withMock(async (mock) => {
    const outbox = mock.collections.get('outbox_events');
    await outbox.insertOne({
      _id: 'evt-stale',
      name: 'customer.created',
      payload: { phone: '919876543210' },
      status: 'processing',
      attempts: 1,
      processing_at: new Date(Date.now() - 200000),
      next_run_at: new Date(),
    });
    let delivered = 0;
    eventEngine.subscribe('customer.created', async () => { delivered += 1; });
    const result = await eventEngine.deliverPending();
    assert.equal(result.delivered, 1);
    assert.equal(delivered, 1);
    assert.equal(mock.collections.get('outbox_events').rows[0].status, 'delivered');
  });
});

test('correlation middleware accepts safe IDs and generates safe ones otherwise', () => {
  const req = { get: (name) => (name === 'x-correlation-id' ? 'cor-abc_1:2.3' : undefined) };
  const headers = {};
  const res = { setHeader: (key, value) => { headers[key] = value; } };
  correlationMiddleware(req, res, () => {});
  assert.equal(req.correlationId, 'cor-abc_1:2.3');
  assert.equal(headers['X-Correlation-Id'], 'cor-abc_1:2.3');

  const unsafe = { get: (name) => (name === 'x-correlation-id' ? 'bad\nheader!!' : undefined) };
  correlationMiddleware(unsafe, { setHeader: () => {} }, () => {});
  assert.match(unsafe.correlationId, /^cor-[0-9a-f-]{36}$/);
});

test('workflow schema rejects invalid graphs and all 12 templates validate', () => {
  assert.equal(TEMPLATES.length, 12);
  for (const template of TEMPLATES) assert.doesNotThrow(() => validateDefinition(template.definition));

  assert.throws(() => validateDefinition({
    name: 'Bad', trigger: { type: 'manual' },
    nodes: [{ id: 'a', type: 'condition', config: { field: 'x', operator: 'eq', value: 1, on_true: 'missing' } }],
  }), /references unknown node/);
  assert.throws(() => validateDefinition({
    name: 'Bad', trigger: { type: 'manual' },
    nodes: [{ id: 'a', type: 'action', config: { action: 'send_campaign' } }],
  }), /Invalid action type/);
  assert.throws(() => validateDefinition({
    name: 'Bad', trigger: { type: 'manual' },
    nodes: [{ id: 'a', type: 'action', config: { action: 'log_activity' } }, { id: 'a', type: 'logic', config: { operation: 'merge' } }],
  }), /Duplicate node id/);
});

test('migration 003 installs 12 draft templates idempotently and refuses local-only mode', async () => {
  await assert.rejects(migration003.run(), /MONGODB_URI is required/);
  await withMock(async () => {
    const first = await migration003.run();
    const second = await migration003.run();
    const dry = await migration003.run({ dryRun: true });
    assert.equal(first.installed, 12);
    assert.equal(second.installed, 0);
    assert.equal(second.existing, 12);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.total, 12);
    assert.equal((await eventEngine.listEvents()).length, 0);
  });
});

test('workflow engine versions drafts, activates, and blocks edits to active definitions', async () => {
  await withMock(async () => {
    const created = await workflowEngine.createWorkflow(sampleWorkflow(), { actor: 'owner' });
    assert.equal(created.status, 'draft');
    assert.equal(created.version, 1);
    const v2 = await workflowEngine.updateWorkflow(created._id, sampleWorkflow('booking.confirmed'));
    assert.equal(v2.version, 2);
    assert.equal((await workflowEngine.listVersions(created._id)).length, 2);
    const active = await workflowEngine.activateWorkflow(created._id);
    assert.equal(active.status, 'active');
    await assert.rejects(workflowEngine.updateWorkflow(created._id, sampleWorkflow()), /WORKFLOW_ACTIVE_IMMUTABLE/);
    assert.equal((await workflowEngine.pauseWorkflow(created._id)).status, 'paused');
    assert.equal((await workflowEngine.archiveWorkflow(created._id)).status, 'archived');
  });
});

test('event-triggered workflow executes condition and actions with idempotent run creation', async () => {
  await withMock(async () => {
    const workflow = await workflowEngine.createWorkflow(sampleWorkflow());
    await workflowEngine.activateWorkflow(workflow._id);

    const event = await eventEngine.publish('booking.requested', {
      phone: '919876543210', booking_id: 'BKG-42',
    }, { idempotencyKey: 'event-42' });
    const deliveries = await eventEngine.deliverPending();
    assert.ok(deliveries.delivered >= 1);

    const runs = await executor.listRuns({ workflowId: workflow._id });
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'completed');
    assert.equal(runs[0].source_event_id, event._id);
    const executions = await executor.listExecutions(runs[0]._id);
    assert.equal(executions.length, 3);
    assert.ok(executions.every((item) => item.status === 'completed'));
    assert.equal((await eventEngine.listEvents({ name: 'workflow.run_completed' })).length, 1);

    await executor.startRunsForEvent(event);
    assert.equal((await executor.listRuns({ workflowId: workflow._id })).length, 1);
  });
});

test('dry-run simulates without writing activities or customer tags', async () => {
  await withMock(async () => {
    const dry = await executor.dryRun(sampleWorkflow(), { phone: '919876543210', booking_id: 'BKG-99' });
    assert.equal(dry.ok, true);
    assert.equal(dry.simulated, true);
    assert.equal(dry.steps.length, 3);
    assert.equal((await eventEngine.listEvents()).length, 0);
    assert.equal(await mongo.collection('customer_activities').then((c) => c.countDocuments()), 0);
  });
});

test('approval gate pauses a workflow and resumes or cancels on owner decision', async () => {
  await withMock(async () => {
    const workflow = await workflowEngine.createWorkflow({
      name: 'Approval gate test',
      trigger: { type: 'manual' },
      nodes: [
        { id: 'gate', type: 'approval', config: { title: 'Approve discount', risk: 'high', on_reject: 'rejected' } },
        { id: 'approved', type: 'action', config: { action: 'log_activity', type: 'workflow_action', summary: 'Approved' } },
        { id: 'rejected', type: 'action', config: { action: 'log_activity', type: 'workflow_action', summary: 'Rejected' } },
      ],
    });
    await workflowEngine.activateWorkflow(workflow._id);
    const first = await executor.startRun(workflow._id, { phone: '919876543210' });
    assert.equal(first.status, 'awaiting_approval');
    assert.equal((await approvals.listApprovals({ status: 'pending' })).length, 1);
    const approval = (await approvals.listApprovals())[0];
    assert.equal(approval.risk, 'high');

    await approvals.approve(approval._id, { note: 'Looks good' });
    const afterApprove = await executor.getRun(first._id);
    assert.equal(afterApprove.status, 'completed');
    assert.equal(afterApprove.approval_decision, 'approved');
    assert.equal((await eventEngine.listEvents({ name: 'approval.granted' })).length, 1);

    const second = await executor.startRun(workflow._id, { phone: '919876543210' });
    const secondApproval = (await approvals.listApprovals({ status: 'pending' }))[0];
    await approvals.reject(secondApproval._id, { note: 'No' });
    const afterReject = await executor.getRun(second._id);
    assert.equal(afterReject.status, 'completed');
    assert.equal(afterReject.approval_decision, 'rejected');
    const activities = await (await mongo.collection('customer_activities')).find({}).toArray();
    assert.deepEqual(activities.map((a) => a.summary).sort(), ['Approved', 'Rejected']);
  });
});

test('expired approvals cancel waiting runs', async () => {
  await withMock(async () => {
    const workflow = await workflowEngine.createWorkflow({
      name: 'Expiring approval',
      trigger: { type: 'manual' },
      nodes: [{ id: 'gate', type: 'approval', config: { title: 'Confirm', expiresInMinutes: 1 } }],
    });
    await workflowEngine.activateWorkflow(workflow._id);
    const run = await executor.startRun(workflow._id, { phone: '919876543210' });
    const approval = (await approvals.listApprovals({ status: 'pending' }))[0];
    const collection = await mongo.collection('automation_approvals');
    await collection.updateOne({ _id: approval._id }, { $set: { expires_at: new Date(Date.now() - 1000) } });

    assert.equal(await approvals.expireApprovals(), 1);
    const updated = await executor.getRun(run._id);
    assert.equal(updated.status, 'cancelled');
    assert.equal((await approvals.getApproval(approval._id)).status, 'expired');
  });
});

test('parallel branches, logic variables, delays, and run controls work together', async () => {
  await withMock(async () => {
    const dry = await executor.dryRun(TEMPLATES.find((t) => t._id === 'tpl-parallel-digest').definition, { phone: '919876543210' });
    assert.equal(dry.ok, true);
    assert.equal(dry.final_context.vars.digest_ready, true);

    const workflow = await workflowEngine.createWorkflow({
      name: 'Delay and parallel',
      trigger: { type: 'manual' },
      nodes: [
        { id: 'vars', type: 'logic', config: { operation: 'set_variable', key: 'stage', value: 'started' } },
        { id: 'wait', type: 'delay', config: { delayMinutes: 5 } },
        { id: 'done', type: 'action', config: { action: 'log_activity', type: 'workflow_action', summary: 'Stage {{vars.stage}}' } },
      ],
    });
    await workflowEngine.activateWorkflow(workflow._id);
    let run = await executor.startRun(workflow._id, { phone: '919876543210' });
    assert.equal(run.status, 'waiting');
    assert.ok(run.resume_at);
    assert.equal((await executor.pauseRun(run._id)).status, 'paused');
    assert.equal((await executor.resumeRun(run._id)).status, 'waiting');
    const runsCollection = await mongo.collection('workflow_runs');
    await runsCollection.updateOne({ _id: run._id }, { $set: { resume_at: new Date(Date.now() - 1000) } });
    assert.equal(await executor.resumeDueRuns(), 1);
    run = await executor.getRun(run._id);
    assert.equal(run.status, 'completed');
    const replay = await executor.replayRun(run._id);
    assert.equal(replay.status, 'waiting');
    assert.equal(replay.replayed_from, run._id);
  });
});

test('legacy operations publish typed events without changing their results', async () => {
  await withMock(async () => {
    await records.upsertContact({ phone: '919876543210', name: 'Asha', consent: true, tags: ['vip'] });
    const booking = await records.createBookingRequest({
      phone: '919876543210',
      service: 'Portrait',
      preferredDateTime: 'Tomorrow at 5pm',
      preferredDateTimeAt: '2027-01-01T11:30:00.000Z',
      timeZone: 'Asia/Kolkata',
    });
    assert.equal(booking.preferred_date_time_at.toISOString(), '2027-01-01T11:30:00.000Z');
    assert.equal(booking.time_zone, 'Asia/Kolkata');
    assert.equal(await records.setBookingStatus(booking._id, 'confirmed', ['pending_owner_confirmation']), true);
    assert.equal(await records.optOutContact('919876543210', 'test'), true);
    await knowledge.recordUnanswered({ phone: '919876543210', text: 'Do you do outdoor shoots?' });

    const names = (await eventEngine.listEvents({ limit: 50 })).map((e) => e.name);
    assert.ok(names.includes('customer.created'));
    assert.ok(names.includes('consent.granted'));
    assert.ok(names.includes('booking.requested'));
    assert.ok(names.includes('booking.confirmed'));
    assert.ok(names.includes('consent.revoked'));
    assert.ok(names.includes('message.unanswered'));
  });
});

test('NLU review cases redact identifiers, expire, accept owner labels, and follow user deletion', async () => {
  await withMock(async () => {
    const phone = '919876543210';
    const id = await knowledge.recordNluReview({
      phone,
      text: 'My name is Alex, please call +91 98765 43210 or email person@example.com about my booking',
      baseline: { intent: 'other', confidence: 0.35 },
      candidate: { intent: 'appointment_request', confidence: 0.82 },
    });
    const [row] = await knowledge.listNluReviews();
    assert.equal(row._id, id);
    assert.match(row.redacted_text, /\[phone\]/);
    assert.match(row.redacted_text, /\[email\]/);
    assert.match(row.redacted_text, /\[name\]/);
    assert.doesNotMatch(row.redacted_text, /98765|person@example\.com/);
    assert.ok(row.expires_at > new Date());

    await knowledge.labelNluReview(id, 'appointment_request', phone);
    assert.deepEqual(await knowledge.listNluReviews(), []);
    const reviewCollection = await mongo.collection('nlu_review_cases');
    const review = await reviewCollection.findOne({ _id: id });
    assert.equal(review.status, 'reviewed');
    assert.equal(review.reviewed_intent, 'appointment_request');

    const secondId = await knowledge.recordNluReview({
      phone,
      text: 'Where are you based?',
      baseline: { intent: 'question', confidence: 0.76 },
      candidate: { intent: 'owner_location', confidence: 0.93 },
    });
    const unrelatedId = await knowledge.recordNluReview({
      phone: '919123456789',
      text: 'How much does it cost?',
      baseline: { intent: 'question', confidence: 0.76 },
      candidate: { intent: 'pricing', confidence: 0.91 },
    });
    await records.deleteUserData(phone);
    assert.equal(await reviewCollection.findOne({ _id: secondId }), null);
    assert.equal(await reviewCollection.findOne({ _id: id }), null);
    assert.ok(await reviewCollection.findOne({ _id: unrelatedId }));
  });
});

test('Phase 2 admin endpoints enforce bearer auth and expose full automation lifecycle', async () => {
  await withMock(async () => {
    const app = createApp();
    const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const token = config.adminDashboardToken;
    const auth = { authorization: `Bearer ${token}` };
    try {
      assert.equal((await request(server, 'GET', '/api/admin/workflows')).status, 401);
      assert.equal((await request(server, 'GET', '/api/admin/events', null, auth)).status, 200);
      assert.equal((await request(server, 'GET', '/api/admin/workflow-runs', null, auth)).status, 200);
      assert.equal((await request(server, 'GET', '/api/admin/approvals', null, auth)).status, 200);
      assert.equal((await request(server, 'GET', '/api/admin/outbox', null, auth)).status, 200);
      assert.equal((await request(server, 'GET', '/api/admin/dead-letter', null, auth)).status, 200);

      const invalid = await request(server, 'POST', '/api/admin/workflows', {
        name: 'Broken', trigger: { type: 'manual' },
        nodes: [{ id: 'a', type: 'action', config: { action: 'not_allowed' } }],
      }, auth);
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.error, 'invalid_definition');

      const created = await request(server, 'POST', '/api/admin/workflows', sampleWorkflow(), auth);
      assert.equal(created.status, 201);
      const id = created.body._id;
      assert.equal((await request(server, 'GET', `/api/admin/workflows/${id}`, null, auth)).body.definition.name, 'Booking audit workflow');
      const dry = await request(server, 'POST', `/api/admin/workflows/${id}/dry-run`, { context: { phone: '919876543210', booking_id: 'BKG-7' } }, auth);
      assert.equal(dry.body.ok, true);
      assert.equal(dry.body.steps.length, 3);
      assert.equal((await request(server, 'POST', `/api/admin/workflows/${id}/activate`, null, auth)).body.status, 'active');
      assert.equal((await request(server, 'PUT', `/api/admin/workflows/${id}`, sampleWorkflow(), auth)).status, 409);

      const run = await request(server, 'POST', `/api/admin/workflows/${id}/run`, { context: { phone: '919876543210', booking_id: 'BKG-7' } }, auth);
      assert.equal(run.status, 202);
      assert.equal(run.body.status, 'completed');
      assert.equal((await request(server, 'GET', `/api/admin/workflow-runs/${run.body._id}/executions`, null, auth)).body.length, 3);
      assert.equal((await request(server, 'GET', `/api/admin/workflow-runs/${run.body._id}`, null, auth)).headers['x-correlation-id'].length > 0, true);
      assert.equal((await request(server, 'POST', `/api/admin/workflow-runs/${run.body._id}/replay`, null, auth)).status, 200);
      assert.equal((await request(server, 'POST', `/api/admin/workflows/${id}/pause`, null, auth)).body.status, 'paused');
      assert.equal((await request(server, 'DELETE', `/api/admin/workflows/${id}`, null, auth)).body.status, 'archived');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('Phase 2 collections are whitelisted in mongo.js', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/services/mongo.js'), 'utf8');
  for (const name of ['business_events', 'outbox_events', 'dead_letter_events', 'workflows', 'workflow_versions', 'workflow_runs', 'workflow_executions', 'automation_approvals']) {
    assert.ok(source.includes(`'${name}'`), `Missing whitelisted collection: ${name}`);
  }
});
