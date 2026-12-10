const crypto = require('crypto');

/** Verify Meta's X-Hub-Signature-256 header against the raw request body. */
function verifySignature(rawBody, header, secret) {
  if (!secret) return true; // not configured -> skip
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody || '').digest('hex');
  const a = Buffer.from(header || '');
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { verifySignature };
