const fs = require('fs');
const path = require('path');
const config = require('../config');
const metrics = require('./metrics');

let writeQueue = Promise.resolve();
let warned = false;

async function writeLocal(record) {
  await fs.promises.mkdir(config.dataDir, { recursive: true });
  await fs.promises.appendFile(
    path.join(config.dataDir, 'messages.jsonl'),
    JSON.stringify(record) + '\n',
    'utf8',
  );
}

async function postToSink(record) {
  const response = await fetch(config.messageWebhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(record),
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

/** Append a message locally and, when configured, mirror it to an external store. */
async function saveMessage(record) {
  let localOk = false;
  let sinkOk = true;

  const job = writeQueue.then(() => writeLocal(record));
  writeQueue = job.catch(() => {});
  try {
    await job;
    localOk = true;
  } catch (err) {
    console.error('[messages] could not save locally:', err.message);
  }

  if (config.messageWebhookUrl) {
    try {
      await withRetry(() => postToSink(record));
    } catch (err) {
      sinkOk = false;
      console.error('[messages] could not save to external sink:', err.message);
    }
  } else if (!warned && config.isProduction) {
    warned = true;
    console.warn('[messages] MESSAGE_WEBHOOK_URL not set - messages only exist on local disk');
  }

  if (localOk || sinkOk) metrics.inc('messages');
  return localOk && sinkOk;
}

module.exports = { saveMessage };
