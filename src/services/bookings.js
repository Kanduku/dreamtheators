const fs = require('fs');
const path = require('path');
const config = require('../config');
const metrics = require('./metrics');

let writeQueue = Promise.resolve();
let warned = false;

async function writeLocal(booking) {
  await fs.promises.mkdir(config.dataDir, { recursive: true });
  await fs.promises.appendFile(
    path.join(config.dataDir, 'bookings.jsonl'),
    JSON.stringify(booking) + '\n',
    'utf8',
  );
}

async function postToSink(booking) {
  const response = await fetch(config.bookingWebhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(booking),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`sink returned ${response.status}`);
}

async function withRetry(task, attempts = 3) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await task();
    } catch (err) {
      if (i === attempts - 1) throw err;
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** i));
    }
  }
}

/** Append a booking locally and, when configured, mirror it to an external store. */
async function saveBooking(booking) {
  let localOk = false;
  let sinkOk = true;

  const job = writeQueue.then(() => writeLocal(booking));
  writeQueue = job.catch(() => {});
  try {
    await job;
    localOk = true;
  } catch (err) {
    console.error('[bookings] could not save locally:', err.message);
  }

  if (config.bookingWebhookUrl) {
    try {
      await withRetry(() => postToSink(booking));
    } catch (err) {
      sinkOk = false;
      console.error('[bookings] could not save to external sink:', err.message);
    }
  } else if (!warned && config.isProduction) {
    warned = true;
    console.warn('[bookings] BOOKING_WEBHOOK_URL not set - bookings only exist on local disk');
  }

  if (localOk || sinkOk) metrics.inc('bookings');
  return localOk && sinkOk;
}

module.exports = { saveBooking };
