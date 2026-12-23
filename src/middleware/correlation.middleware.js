const { randomUUID } = require('crypto');

const CORRELATION_HEADER = 'x-correlation-id';
const MAX_ID_LENGTH = 120;
const SAFE_ID = /^[a-zA-Z0-9_.:-]+$/;

function correlationMiddleware(req, res, next) {
  const supplied = String(req.get(CORRELATION_HEADER) || '').trim().slice(0, MAX_ID_LENGTH);
  const correlationId = SAFE_ID.test(supplied) ? supplied : `cor-${randomUUID()}`;
  req.correlationId = correlationId;
  res.setHeader('X-Correlation-Id', correlationId);
  return next();
}

module.exports = { correlationMiddleware, CORRELATION_HEADER };
