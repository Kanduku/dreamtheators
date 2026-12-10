const fs = require('fs');
const path = require('path');
const config = require('../config');

/** Append a booking to <DATA_DIR>/bookings.jsonl (one JSON object per line). */
function saveBooking(booking) {
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.appendFileSync(path.join(config.dataDir, 'bookings.jsonl'), JSON.stringify(booking) + '\n');
  } catch (err) {
    console.error('[bookings] could not save:', err.message);
  }
}

module.exports = { saveBooking };
