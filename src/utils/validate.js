let z = null;
try { z = require('zod'); } catch { /* optional dep; built-in checks used as fallback */ }

function asString(v, max = 5000) {
  const s = String(v ?? '').trim();
  return s.length > max ? s.slice(0, max) : s;
}

function optionalPhone(v) {
  const s = asString(v, 40).replace(/[^\d+]/g, '');
  return s;
}

function envSchema() {
  if (!z) return null;
  return z.object({
    PORT: z.coerce.number().int().min(1).max(65535).optional(),
    VERIFY_TOKEN: z.string().min(1).optional(),
    WHATSAPP_TOKEN: z.string().min(1).optional(),
    PHONE_NUMBER_ID: z.string().min(1).optional(),
    APP_SECRET: z.string().min(1).optional(),
    ADMIN_DASHBOARD_TOKEN: z.string().min(32).optional(),
    GRAPH_VERSION: z.string().optional(),
    OWNER_PHONE: z.string().optional(),
    DATA_DIR: z.string().optional(),
    GEMINI_API_KEY: z.string().optional(),
    GEMINI_MODEL: z.string().optional(),
    AI_ENABLED: z.string().optional(),
    AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).optional(),
    MONGODB_URI: z.string().optional(),
  });
}

function validateEnv(raw) {
  const schema = envSchema();
  if (schema) {
    const r = schema.safeParse(raw);
    if (!r.success) {
      return { ok: false, errors: r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`), data: raw };
    }
    const errors = [];
    if (raw.ADMIN_DASHBOARD_TOKEN && String(raw.ADMIN_DASHBOARD_TOKEN).length < 32) {
      errors.push('ADMIN_DASHBOARD_TOKEN must be at least 32 characters');
    }
    if (raw.MONGODB_URI && !/^mongodb(?:\+srv)?:\/\//i.test(String(raw.MONGODB_URI))) errors.push('MONGODB_URI must use the mongodb:// or mongodb+srv:// scheme');
    return { ok: errors.length === 0, errors, data: r.data };
  }
  // fallback minimal checks
  const errors = [];
  if (raw.PORT && (!Number.isFinite(Number(raw.PORT)) || Number(raw.PORT) < 1)) errors.push('PORT must be a valid port');
  if (raw.MONGODB_URI && !/^mongodb(?:\+srv)?:\/\//i.test(String(raw.MONGODB_URI))) {
    errors.push('MONGODB_URI must use the mongodb:// or mongodb+srv:// scheme');
  }
  return { ok: errors.length === 0, errors, data: raw };
}

function validateIncomingMessage(msg) {
  if (!z) {
    if (!msg || typeof msg !== 'object') return { ok: false, errors: ['message must be object'] };
    if (!asString(msg.from, 40)) return { ok: false, errors: ['message.from required'] };
    return { ok: true, errors: [], data: msg };
  }
  const schema = z.object({
    from: z.string().min(3).max(40),
    id: z.string().max(200).optional(),
    type: z.string().max(40).optional(),
    timestamp: z.string().max(40).optional(),
    text: z.object({ body: z.string().max(10000) }).optional(),
  }).passthrough();
  const r = schema.safeParse(msg);
  return r.success ? { ok: true, errors: [], data: r.data } : { ok: false, errors: r.error.issues.map((i) => i.message) };
}

function validateWebhookPayload(body) {
  if (!z) {
    const ok = body && body.object === 'whatsapp_business_account';
    return { ok, errors: ok ? [] : ['invalid webhook object'] };
  }
  const schema = z.object({
    object: z.literal('whatsapp_business_account'),
    entry: z.array(z.any()).optional(),
  }).passthrough();
  const r = schema.safeParse(body);
  return r.success ? { ok: true, errors: [], data: r.data } : { ok: false, errors: r.error.issues.map((i) => i.message) };
}

module.exports = { validateEnv, validateIncomingMessage, validateWebhookPayload, asString, optionalPhone };
