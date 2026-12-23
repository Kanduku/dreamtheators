/**
 * Analytics & Intelligence (Phase 5 — Advanced Intelligence).
 * Deterministic calculations with explicit uncertainty/estimate labels.
 * No AI side effects; Gemini narrative is optional and handled separately.
 */
const mongo = require('./mongo');
const config = require('../config');

function requireMongo() {
  if (!mongo.isEnabled()) throw new Error('MongoDB is required for this request');
}

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function pct(num, den) { return den > 0 ? round2((num / den) * 100) : 0; }
function mean(arr) { return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0; }
function stddev(arr) {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  return Math.sqrt(mean(arr.map((v) => (v - m) ** 2)));
}

function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
function daysAgo(n) { const d = startOfDay(new Date()); d.setDate(d.getDate() - n); return d; }

function estimateLabel(value, basis, confidence = 0.5) {
  return {
    value,
    estimate: true,
    label: 'Estimate (unverified)',
    basis,
    confidence: Math.max(0, Math.min(1, round2(confidence))),
  };
}

function hourBucket(dateLike) {
  const d = new Date(dateLike);
  return Number.isFinite(d.getTime()) ? d.getHours() : null;
}
function dayBucket(dateLike) {
  const d = new Date(dateLike);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : null;
}

async function getCollections() {
  requireMongo();
  const names = ['bookings', 'admin_expenses', 'whatsapp_contacts', 'customers', 'customer_activities', 'outbound_messages', 'inbound_messages', 'followups', 'scheduled_messages'];
  const entries = await Promise.all(names.map(async (n) => [n, await mongo.collection(n)]));
  return Object.fromEntries(entries);
}

async function demandInsights({ days = 30 } = {}) {
  const { bookings, inbound_messages } = await getCollections();
  const since = daysAgo(days);
  const [bookingRows, inboundRows] = await Promise.all([
    bookings.find({ created_at: { $gte: since } }).project({ created_at: 1, status: 1, preferred_date_time: 1, service: 1 }).toArray(),
    inbound_messages.find({ created_at: { $gte: since } }).project({ created_at: 1 }).toArray().catch(() => []),
  ]);
  const byDay = {};
  const byHour = {};
  const byService = {};
  for (const b of bookingRows) {
    const day = dayBucket(b.created_at); const hour = hourBucket(b.created_at);
    if (day) byDay[day] = (byDay[day] || 0) + 1;
    if (hour !== null) byHour[hour] = (byHour[hour] || 0) + 1;
    const svc = String(b.service || 'unspecified').slice(0, 80);
    byService[svc] = (byService[svc] || 0) + 1;
  }
  const dailyCounts = Object.values(byDay);
  const avgPerDay = round2(mean(dailyCounts));
  const peakDay = Object.entries(byDay).sort((a, b) => b[1] - a[1])[0] || null;
  const peakHour = Object.entries(byHour).sort((a, b) => b[1] - a[1])[0] || null;
  const next7d = estimateLabel(Math.round(avgPerDay * 7), `Average ${avgPerDay} bookings/day over last ${days} days`, Math.min(0.9, dailyCounts.length / Math.max(days, 1)));
  return {
    window_days: days,
    total_bookings: bookingRows.length,
    confirmed: bookingRows.filter((b) => b.status === 'confirmed').length,
    cancelled: bookingRows.filter((b) => b.status === 'cancelled').length,
    pending: bookingRows.filter((b) => b.status === 'pending_owner_confirmation').length,
    inbound_messages: inboundRows.length,
    avg_bookings_per_day: avgPerDay,
    peak_day: peakDay ? { date: peakDay[0], count: peakDay[1] } : null,
    peak_hour: peakHour ? { hour: Number(peakHour[0]), count: peakHour[1] } : null,
    by_service: Object.entries(byService).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([service, count]) => ({ service, count })),
    forecast_next_7_days: next7d,
    uncertainty: 'Estimate based on recent observed booking volume only; seasonality/promotions/external factors not modeled.',
  };
}

async function financeInsights({ days = 30 } = {}) {
  const { admin_expenses, bookings } = await getCollections();
  const since = daysAgo(days);
  const expenses = await admin_expenses.find({ created_at: { $gte: since } }).project({ amount: 1, currency: 1, description: 1, created_at: 1, category: 1 }).toArray();
  const amounts = expenses.map((e) => Number(e.amount) || 0).filter((n) => n > 0);
  const total = round2(amounts.reduce((a, b) => a + b, 0));
  const avg = round2(mean(amounts));
  const sd = round2(stddev(amounts));
  const anomalyThreshold = avg + (2 * sd);
  const anomalies = expenses.filter((e) => Number(e.amount) >= anomalyThreshold && amounts.length >= 4).map((e) => ({
    id: e._id,
    amount: e.amount,
    currency: e.currency || null,
    description: String(e.description || '').slice(0, 120),
    created_at: e.created_at,
    reason: `Amount exceeds mean + 2*stddev (${avg} + 2*${sd} = ${round2(anomalyThreshold)})`,
    estimate: false,
  }));

  const byDay = {};
  for (const e of expenses) { const day = dayBucket(e.created_at); if (day) byDay[day] = round2((byDay[day] || 0) + (Number(e.amount) || 0)); }
  const daily = Object.values(byDay);
  const avgDailySpend = round2(mean(daily));
  const projected30d = estimateLabel(round2(avgDailySpend * 30), `Average daily spend ${avgDailySpend} over ${days} days`, Math.min(0.85, daily.length / Math.max(days, 1)));

  const confirmedBookings = await bookings.countDocuments({ status: 'confirmed', created_at: { $gte: since } }).catch(() => 0);
  const revenueNote = 'No payment/invoice ledger is recorded in system; revenue forecast unavailable. Confirmed bookings are shown as a demand signal only.';

  return {
    window_days: days,
    expense_count: expenses.length,
    total_expenses: total,
    average_expense: avg,
    stddev_expense: sd,
    anomaly_threshold: amounts.length >= 4 ? round2(anomalyThreshold) : null,
    anomalies,
    projected_30_day_expense: projected30d,
    confirmed_bookings_signal: confirmedBookings,
    revenue_estimate: { value: null, estimate: true, label: 'Estimate unavailable (insufficient data)', basis: revenueNote, confidence: 0 },
    uncertainty: 'Expense anomaly detection uses simple mean/stddev and needs >=4 data points; it is a signal, not proof of fraud/error.',
  };
}

async function customerInsights({ days = 90 } = {}) {
  const { customers, bookings, whatsapp_contacts } = await getCollections();
  const since = daysAgo(days);
  const [customerRows, contacts, recentBookingRows] = await Promise.all([
    customers.find({}).project({ phone: 1, name: 1, status: 1, tags: 1, last_seen_at: 1, created_at: 1, opted_in: 1 }).toArray().catch(() => []),
    whatsapp_contacts.find({}).project({ phone: 1, opted_in: 1, created_at: 1 }).toArray().catch(() => []),
    bookings.find({ created_at: { $gte: since } }).project({ phone: 1, status: 1, created_at: 1 }).toArray().catch(() => []),
  ]);
  const bookingsByPhone = new Map();
  for (const b of recentBookingRows) {
    const p = String(b.phone || ''); if (!p) continue;
    const row = bookingsByPhone.get(p) || { total: 0, confirmed: 0, cancelled: 0, last: null };
    row.total++; if (b.status === 'confirmed') row.confirmed++; if (b.status === 'cancelled') row.cancelled++;
    if (!row.last || new Date(b.created_at) > new Date(row.last)) row.last = b.created_at;
    bookingsByPhone.set(p, row);
  }
  const now = Date.now();
  const segments = { new: 0, active: 0, returning: 0, at_risk: 0, dormant: 0, opted_out: 0 };
  const rows = (customerRows.length ? customerRows : contacts).map((c) => {
    const phone = String(c.phone || c._id || '');
    const stats = bookingsByPhone.get(phone) || { total: 0, confirmed: 0, cancelled: 0, last: null };
    const lastSeen = c.last_seen_at || stats.last || c.created_at;
    const ageDays = lastSeen ? Math.floor((now - new Date(lastSeen).getTime()) / 86400000) : 9999;
    let segment = 'dormant';
    if (c.opted_in === false) segment = 'opted_out';
    else if (stats.confirmed >= 2) segment = 'returning';
    else if (ageDays <= 14 && stats.total <= 1) segment = 'new';
    else if (ageDays <= 30) segment = 'active';
    else if (ageDays <= 60) segment = 'at_risk';
    segments[segment] = (segments[segment] || 0) + 1;
    return { phone_masked: phone ? `${phone.slice(0, 2)}******${phone.slice(-2)}` : null, segment, bookings: stats.total, confirmed: stats.confirmed, last_seen_days_ago: ageDays === 9999 ? null : ageDays };
  });

  const totalLeads = rows.length;
  const converted = rows.filter((r) => r.confirmed > 0).length;
  const retained = rows.filter((r) => r.confirmed >= 2).length;
  return {
    window_days: days,
    total_customers: totalLeads,
    segments,
    lead_conversion: estimateLabel(pct(converted, totalLeads), `Confirmed bookings / known customers (${converted}/${totalLeads})`, totalLeads >= 5 ? 0.75 : 0.35),
    retention: estimateLabel(pct(retained, totalLeads), `Customers with >=2 confirmed bookings / known customers (${retained}/${totalLeads})`, totalLeads >= 5 ? 0.7 : 0.3),
    at_risk_customers: rows.filter((r) => r.segment === 'at_risk').slice(0, 20),
    uncertainty: 'Segmentation is heuristic (recency + booking count). It is not a predictive ML model.',
  };
}

async function smartFollowUpRecommendation({ phone, hasPendingBooking = false, optedIn = true } = {}) {
  const tz = config.businessTz || 'Asia/Kolkata';
  const now = new Date(Date.now());
  const reasons = [];
  if (!optedIn) return { should_follow_up: false, reason: 'Contact has not opted in; do not send marketing/follow-up.', next_suggested_at: null, estimate: false };
  if (!phone) return { should_follow_up: false, reason: 'Missing phone.', next_suggested_at: null, estimate: false };

  const local = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const hour = Number(local.find((p) => p.type === 'hour')?.value || '12');
  const quiet = hour >= 21 || hour < 9;
  let delayMinutes = hasPendingBooking ? 120 : 24 * 60;
  if (quiet) { delayMinutes = Math.max(delayMinutes, 60); reasons.push('Quiet hours active (21:00-09:00 local); delay follow-up.'); }
  if (hasPendingBooking) reasons.push('Pending booking indicates higher urgency.');
  else reasons.push('No pending booking; use low-pressure next-day follow-up.');

  const suggested = new Date(now.getTime() + delayMinutes * 60000);
  const suggestedLocalHour = Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).formatToParts(suggested).find((p) => p.type === 'hour')?.value || '12');
  let adjusted = suggested;
  if (suggestedLocalHour >= 21 || suggestedLocalHour < 9) {
    adjusted = new Date(suggested.getTime() + ((9 - ((suggestedLocalHour + 24) % 24) + 24) % 24 + 0.5) * 3600000);
    reasons.push('Adjusted to business hours (09:30 local window).');
  }
  return {
    should_follow_up: true,
    next_suggested_at: adjusted.toISOString(),
    delay_minutes: Math.round((adjusted.getTime() - now.getTime()) / 60000),
    quiet_hours: { timezone: tz, quiet_now: quiet, window: '21:00-09:00' },
    reason: reasons.join(' '),
    estimate: true,
    label: 'Estimate (rule-based)',
    confidence: 0.7,
  };
}

async function dashboard({ days = 30 } = {}) {
  const [demand, finance, customers] = await Promise.all([
    demandInsights({ days }),
    financeInsights({ days }),
    customerInsights({ days: Math.max(days, 90) }),
  ]);
  return {
    generated_at: new Date().toISOString(),
    window_days: days,
    demand,
    finance,
    customers,
    notes: [
      'All forecasts are labeled estimates and based on limited observed data.',
      'No automatic booking confirmation, campaign send, or financial mutation is performed.',
    ],
  };
}

module.exports = {
  demandInsights,
  financeInsights,
  customerInsights,
  smartFollowUpRecommendation,
  dashboard,
  _test: { mean, stddev, estimateLabel, pct, round2 },
};
