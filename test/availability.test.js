const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongo = require('../src/services/mongo');
const availability = require('../src/services/availability');
const { localDateTimeToUtc, formatLocalTime, checkBusyTime } = availability;

test('dashboard preview interprets local date and time in the owner timezone', () => {
  assert.equal(
    localDateTimeToUtc('2026-12-21T09:00', 'Asia/Kolkata').toISOString(),
    '2026-12-21T03:30:00.000Z',
  );
  assert.equal(formatLocalTime('13:00'), '1:00 PM');
});

test('dashboard preview rejects invalid local date and time values', () => {
  assert.equal(localDateTimeToUtc('2026-02-30T09:00', 'Asia/Kolkata'), null);
  assert.equal(localDateTimeToUtc('2026-12-21T25:00', 'Asia/Kolkata'), null);
});

test('busy schedule checks use owner-local weekdays and treat the end time as available', async () => {
  const originalEnabled = mongo.isEnabled;
  const originalCollection = mongo.collection;
  mongo.isEnabled = () => true;
  mongo.collection = async () => ({
    findOne: async () => ({
      timezone: 'Asia/Kolkata',
      weeklyBusy: [{ id: 'class', label: 'Class', days: [1], start: '09:00', end: '13:00' }],
      exceptions: [],
    }),
  });
  try {
    const duringClass = await checkBusyTime(new Date('2026-12-21T04:30:00.000Z'));
    assert.equal(duringClass.label, 'Class');
    assert.equal(duringClass.end, '13:00');
    assert.equal(await checkBusyTime(new Date('2026-12-21T07:30:00.000Z')), null);
  } finally {
    mongo.isEnabled = originalEnabled;
    mongo.collection = originalCollection;
  }
});
