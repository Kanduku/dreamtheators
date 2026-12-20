let pino = null;
try { pino = require('pino'); } catch { /* optional */ }

const SENSITIVE = /token|secret|password|authorization|api[_-]?key|cookie/i;
const PHONE = /\b\d{8,15}\b/g;

function redactValue(value, key = '') {
  if (value == null) return value;
  if (SENSITIVE.test(key)) return '[REDACTED]';
  if (typeof value === 'string') {
    if (SENSITIVE.test(value)) return '[REDACTED]';
    return value.replace(PHONE, (m) => (m.length <= 4 ? '****' : `${m.slice(0, 2)}${'*'.repeat(Math.max(2, m.length - 4))}${m.slice(-2)}`));
  }
  if (Array.isArray(value)) return value.map((v) => redactValue(v, key));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, k);
    return out;
  }
  return value;
}

function makeLogger() {
  const level = process.env.LOG_LEVEL || (process.env.NODE_ENV === 'test' ? 'silent' : 'info');
  if (pino) {
    return pino({
      level,
      redact: {
        paths: ['req.headers.authorization', '*.token', '*.secret', '*.password', '*.apiKey', '*.GEMINI_API_KEY', '*.WHATSAPP_TOKEN', '*.APP_SECRET'],
        censor: '[REDACTED]',
      },
      base: undefined,
    });
  }
  const levels = ['fatal','error','warn','info','debug','trace','silent'];
  const min = levels.indexOf(level);
  const ok = (l) => levels.indexOf(l) <= min && level !== 'silent';
  const fmt = (l, msg, obj) => {
    const payload = obj ? ` ${JSON.stringify(redactValue(obj))}` : '';
    return `[${l}] ${msg}${payload}`;
  };
  return {
    fatal: (obj, msg) => ok('fatal') && console.error(fmt('fatal', msg || obj, msg ? obj : undefined)),
    error: (obj, msg) => ok('error') && console.error(fmt('error', msg || obj, msg ? obj : undefined)),
    warn:  (obj, msg) => ok('warn') && console.warn(fmt('warn', msg || obj, msg ? obj : undefined)),
    info:  (obj, msg) => ok('info') && console.log(fmt('info', msg || obj, msg ? obj : undefined)),
    debug: (obj, msg) => ok('debug') && console.log(fmt('debug', msg || obj, msg ? obj : undefined)),
    trace: (obj, msg) => ok('trace') && console.log(fmt('trace', msg || obj, msg ? obj : undefined)),
    child: () => makeLogger(),
  };
}

const logger = makeLogger();

module.exports = { logger, redactValue };
