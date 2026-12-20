const { z } = require('zod');
const config = require('../config');
const mongo = require('./mongo');

const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const weeklyBusySchema = z.object({
  id: z.string().min(1).max(80),
  label: z.string().trim().min(1).max(100),
  days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  start: z.string().regex(timePattern),
  end: z.string().regex(timePattern),
}).refine((item) => item.start < item.end, { message: 'Busy period end must be after its start' });
const exceptionSchema = z.object({
  id: z.string().min(1).max(80),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  label: z.string().trim().min(1).max(100),
  allDay: z.boolean(),
  start: z.string().regex(timePattern).optional(),
  end: z.string().regex(timePattern).optional(),
}).refine((item) => item.allDay || (item.start && item.end && item.start < item.end), {
  message: 'A timed exception needs a valid start and end',
}).refine((item) => {
  const [year, month, day] = item.date.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}, { message: 'Exception date must be a real calendar date' });
const scheduleSchema = z.object({
  timezone: z.string().min(1).max(80),
  weeklyBusy: z.array(weeklyBusySchema).max(100),
  exceptions: z.array(exceptionSchema).max(200),
});

function defaultSchedule() {
  return { timezone: config.businessTz, weeklyBusy: [], exceptions: [] };
}

async function getSchedule() {
  const record = await (await mongo.collection('owner_schedule')).findOne({ _id: 'owner' });
  if (!record) return defaultSchedule();
  return { timezone: record.timezone, weeklyBusy: record.weeklyBusy || [], exceptions: record.exceptions || [] };
}

async function saveSchedule(input) {
  const schedule = scheduleSchema.parse(input);
  try {
    new Intl.DateTimeFormat('en', { timeZone: schedule.timezone }).format(new Date());
  } catch {
    throw new Error('Invalid timezone');
  }
  await (await mongo.collection('owner_schedule')).updateOne(
    { _id: 'owner' },
    { $set: { ...schedule, updated_at: new Date() } },
    { upsert: true },
  );
  return schedule;
}

function partsFor(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

async function checkBusyTime(date) {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return null;
  if (!mongo.isEnabled()) return null;
  const schedule = await getSchedule();
  const local = partsFor(date, schedule.timezone);
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const day = weekdays.indexOf(local.weekday);
  const dateKey = `${local.year}-${local.month}-${local.day}`;
  const time = `${local.hour}:${local.minute}`;
  const exception = schedule.exceptions.find((item) => item.date === dateKey
    && (item.allDay || (time >= item.start && time < item.end)));
  if (exception) return { label: exception.label, end: exception.allDay ? null : exception.end, timezone: schedule.timezone };
  const weekly = schedule.weeklyBusy.find((item) => item.days.includes(day) && time >= item.start && time < item.end);
  return weekly ? { label: weekly.label, end: weekly.end, timezone: schedule.timezone } : null;
}

function formatLocalTime(time) {
  if (!time) return '';
  return new Intl.DateTimeFormat('en', {
    timeZone: 'UTC',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(`2000-01-01T${time}:00Z`));
}

function localDateTimeToUtc(value, timezone) {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const target = Date.UTC(year, month - 1, day, hour, minute);
  const valid = new Date(target);
  if (valid.getUTCFullYear() !== year || valid.getUTCMonth() !== month - 1 || valid.getUTCDate() !== day
    || hour > 23 || minute > 59) return null;
  let adjusted = target;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const local = partsFor(new Date(adjusted), timezone);
    const observed = Date.UTC(Number(local.year), Number(local.month) - 1, Number(local.day), Number(local.hour), Number(local.minute));
    adjusted += target - observed;
  }
  return new Date(adjusted);
}

module.exports = { defaultSchedule, getSchedule, saveSchedule, checkBusyTime, formatLocalTime, localDateTimeToUtc };
