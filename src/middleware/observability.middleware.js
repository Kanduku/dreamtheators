const observability = require('../services/observability.service');

function observabilityMiddleware(req, res, next) {
  const start = Date.now();
  res.on('finish', () => {
    const route = req.route?.path ? `${req.baseUrl || ''}${req.route.path}` : `${req.baseUrl || ''}${req.path || ''}`;
    observability.recordApi(route || req.originalUrl || 'unknown', res.statusCode, Date.now() - start);
  });
  next();
}

module.exports = { observabilityMiddleware };
