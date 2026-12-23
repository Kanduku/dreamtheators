const buckets = new Map();

function createRateLimit({ windowMs, max, key = (req) => req.ip || req.socket.remoteAddress || 'unknown', name = 'rate_limit' }) {
  return function rateLimitMiddleware(req, res, next) {
    const now = Date.now();
    const id = `${name}:${key(req)}`;
    const entry = buckets.get(id);
    if (!entry || now > entry.reset) {
      if (buckets.size > 5000) {
        for (const [k, v] of buckets) if (now > v.reset) buckets.delete(k);
      }
      buckets.set(id, { count: 1, reset: now + windowMs });
      return next();
    }
    entry.count += 1;
    if (entry.count > max) {
      res.setHeader('Retry-After', Math.ceil((entry.reset - now) / 1000));
      return res.status(429).json({ error: 'rate_limited' });
    }
    return next();
  };
}

module.exports = { createRateLimit };
