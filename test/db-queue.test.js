process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const config = require('../src/config');
const db = require('../src/services/db');

let sqliteAvailable = false;
try {
  require('node:sqlite');
  sqliteAvailable = true;
} catch {}

test('SQLite queue persists and claims a webhook event', { skip: !sqliteAvailable }, () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsapp-queue-'));
  const originalDataDir = config.dataDir;
  db.close();
  config.dataDir = dataDir;

  try {
    assert.equal(db.getMode(), 'sqlite');
    assert.equal(db.enqueueEvent('wa:test-event', 'wa_message', { from: '12345' }), true);
    assert.deepEqual(db.claimEvents(1).map((event) => ({
      id: event.id,
      kind: event.kind,
      payload: event.payload,
      attempts: event.attempts,
    })), [{
      id: 'wa:test-event',
      kind: 'wa_message',
      payload: { from: '12345' },
      attempts: 0,
    }]);
  } finally {
    db.close();
    config.dataDir = originalDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
