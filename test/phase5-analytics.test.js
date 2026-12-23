process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const config = require('../src/config');
const analytics = require('../src/services/analytics.service');
const { createApp } = require('../src/app');
const { setupMongoMock } = require('./helpers/mongo-mock');

function withMock(fn) {
  const mock = setupMongoMock();
  const previous = { adminDashboardToken: config.adminDashboardToken, businessTz: config.businessTz };
  config.adminDashboardToken = 'phase5-analytics-key-0123456789';
  config.businessTz = 'Asia/Kolkata';
  return Promise.resolve().then(() => fn(mock)).finally(() => {
    Object.assign(config, previous);
    mock.restore();
  });
}

function request(server, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1', port: server.address().port, method, path,
      headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}), ...headers },
    }, (res) => {
      let data = ''; res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('analytics math helpers are deterministic', () => {
  assert.equal(analytics._test.mean([1, 2, 3]), 2);
  assert.equal(analytics._test.round2(1.239), 1.24);
  assert.equal(analytics._test.pct(1, 4), 25);
  assert.ok(analytics._test.stddev([10, 10, 10, 10]) === 0);
  assert.ok(analytics._test.stddev([1, 2, 3, 4]) > 0);
  const est = analytics._test.estimateLabel(42, 'basis', 0.6);
  assert.equal(est.estimate, true);
  assert.equal(est.label, 'Estimate (unverified)');
  assert.equal(est.value, 42);
});

test('demand/finance/customer insights compute labeled estimates and anomaly signals', async () => {
  await withMock(async (mock) => {
    const now = new Date();
    const daysAgo = (n) => new Date(now.getTime() - n * 86400000);
    const bookings = mock.collections.get('bookings');
    const expenses = mock.collections.get('admin_expenses');
    const contacts = mock.collections.get('whatsapp_contacts');
    for (const row of [
      { _id: 'b1', phone: '919000000001', status: 'confirmed', service: 'Theatre', created_at: daysAgo(1) },
      { _id: 'b2', phone: '919000000001', status: 'confirmed', service: 'Theatre', created_at: daysAgo(10) },
      { _id: 'b3', phone: '919000000002', status: 'pending_owner_confirmation', service: 'Party', created_at: daysAgo(2) },
      { _id: 'b4', phone: '919000000003', status: 'cancelled', service: 'Theatre', created_at: daysAgo(40) },
    ]) await bookings.insertOne(row);
    for (const row of [
      { _id: 'e1', amount: 100, description: 'snacks', created_at: daysAgo(1) },
      { _id: 'e2', amount: 100, description: 'cleaning', created_at: daysAgo(2) },
      { _id: 'e3', amount: 100, description: 'supplies', created_at: daysAgo(3) },
      { _id: 'e4', amount: 100, description: 'misc', created_at: daysAgo(4) },
      { _id: 'e5', amount: 900, description: 'unexpected repair', created_at: daysAgo(5) },
    ]) await expenses.insertOne(row);
    for (const row of [
      { _id: 'c1', phone: '919000000001', opted_in: true, created_at: daysAgo(20) },
      { _id: 'c2', phone: '919000000002', opted_in: true, created_at: daysAgo(2) },
      { _id: 'c3', phone: '919000000003', opted_in: false, created_at: daysAgo(80) },
    ]) await contacts.insertOne(row);

    const demand = await analytics.demandInsights({ days: 30 });
    assert.equal(demand.total_bookings, 3); // b4 outside 30 day window
    assert.equal(demand.confirmed, 2);
    assert.equal(demand.forecast_next_7_days.estimate, true);
    assert.match(demand.forecast_next_7_days.label, /Estimate/);

    const finance = await analytics.financeInsights({ days: 30 });
    assert.equal(finance.expense_count, 5);
    assert.ok(finance.anomalies.some((a) => a.id === 'e5'));
    assert.equal(finance.projected_30_day_expense.estimate, true);
    assert.equal(finance.revenue_estimate.value, null);
    assert.match(finance.revenue_estimate.label, /unavailable/i);

    const customers = await analytics.customerInsights({ days: 90 });
    assert.equal(customers.total_customers, 3);
    assert.equal(customers.segments.opted_out, 1);
    assert.equal(customers.segments.returning, 1);
    assert.equal(customers.lead_conversion.estimate, true);
    assert.equal(customers.retention.estimate, true);
  });
});

test('smart follow-up recommendation respects opt-out and quiet hours', async () => {
  await withMock(async () => {
    const optedOut = await analytics.smartFollowUpRecommendation({ phone: '919000000001', optedIn: false });
    assert.equal(optedOut.should_follow_up, false);
    assert.match(optedOut.reason, /opted in/i);

    const realNow = Date.now;
    Date.now = () => new Date('2026-01-15T17:30:00.000Z').getTime(); // 23:00 IST (quiet hours)
    try {
      const rec = await analytics.smartFollowUpRecommendation({ phone: '919000000001', hasPendingBooking: true, optedIn: true });
      assert.equal(rec.should_follow_up, true);
      assert.equal(rec.quiet_hours.quiet_now, true);
      assert.match(rec.reason, /Quiet hours/);
      assert.match(rec.reason, /business hours/i);
      assert.equal(rec.estimate, true);
      // suggested time should not be in quiet hours local (09:00-21:00 window => hour >=9 and <21)
      const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(rec.next_suggested_at)).find((p) => p.type === 'hour').value);
      assert.ok(hour >= 9 && hour < 21, `expected business hours, got ${hour}`);
    } finally { Date.now = realNow; }
  });
});

test('analytics admin endpoints require auth and return labeled dashboard/report', async () => {
  await withMock(async () => {
    const app = createApp();
    const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const auth = { Authorization: `Bearer ${config.adminDashboardToken}` };
    try {
      assert.equal((await request(server, 'GET', '/api/admin/analytics/dashboard')).status, 401);
      const dash = await request(server, 'GET', '/api/admin/analytics/dashboard?days=30', null, auth);
      assert.equal(dash.status, 200);
      assert.equal(dash.body.demand.forecast_next_7_days.estimate, true);
      assert.equal(dash.body.finance.revenue_estimate.estimate, true);
      assert.equal(dash.body.customers.lead_conversion.estimate, true);
      const report = await request(server, 'POST', '/api/admin/analytics/report', { kind: 'weekly', days: 7 }, auth);
      assert.equal(report.status, 201);
      assert.equal(report.body.estimate, true);
      assert.match(report.body.label, /Estimate/);
      assert.ok(report.body.summary);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
