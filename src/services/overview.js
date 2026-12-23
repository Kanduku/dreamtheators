/**
 * Baseline executive KPIs (Phase 1 — Data Foundation).
 * Read-only aggregations over existing + Phase 1 collections.
 */
const mongo = require('./mongo');

function daysAgo(days) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

async function countRows(name, filter = {}) {
  try {
    const collection = await mongo.collection(name);
    if (typeof collection?.countDocuments === 'function') return await collection.countDocuments(filter);
    if (typeof collection?.find !== 'function') return 0;
    return (await collection.find(filter).limit(1000).toArray()).length;
  } catch {
    return 0;
  }
}

async function getOverview() {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required for this request');
  const last7 = daysAgo(7);
  const last30 = daysAgo(30);
  const [
    customerTotal, customerOptedIn, customerNew7d,
    pendingBookings, confirmedBookings7d, openHandoffs, openTasks,
    inbound7d, outbound7d, unanswered7d,
    scheduledPending, campaignsSent7d, expenses30d,
    activities7d, exportsReady, deletionsPending,
  ] = await Promise.all([
    countRows('customers'),
    countRows('customers', { opted_in: true }),
    countRows('customers', { created_at: { $gte: last7 } }),
    countRows('bookings', { status: 'pending_owner_confirmation' }),
    countRows('bookings', { status: 'confirmed', updated_at: { $gte: last7 } }),
    countRows('human_handoffs', { status: 'active' }),
    countRows('saved_items', { kind: 'task', status: 'open' }),
    countRows('messages', { createdAt: { $gte: last7 } }),
    countRows('outbound_messages', { created_at: { $gte: last7 } }),
    countRows('unanswered_questions', { status: 'pending', created_at: { $gte: last7 } }),
    countRows('scheduled_messages', { status: { $in: ['pending', 'paused'] } }),
    countRows('scheduled_messages', { status: 'sent', updated_at: { $gte: last7 } }),
    countRows('admin_expenses', { created_at: { $gte: last30 } }),
    countRows('customer_activities', { created_at: { $gte: last7 } }),
    countRows('data_export_requests', { status: 'ready' }),
    countRows('data_deletion_requests', { status: 'pending' }),
  ]);
  return {
    generated_at: new Date().toISOString(),
    customers: { total: customerTotal, opted_in: customerOptedIn, new_7d: customerNew7d },
    requests: { pending_bookings: pendingBookings, confirmed_bookings_7d: confirmedBookings7d, open_handoffs: openHandoffs, open_tasks: openTasks },
    conversations: { inbound_7d: inbound7d, outbound_7d: outbound7d, unanswered_7d: unanswered7d },
    campaigns: { scheduled_pending: scheduledPending, sent_7d: campaignsSent7d },
    finance: { expenses_30d: expenses30d },
    activity: { events_7d: activities7d },
    governance: { exports_ready: exportsReady, deletions_pending: deletionsPending },
  };
}

module.exports = { getOverview };
