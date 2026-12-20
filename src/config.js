require('dotenv').config();
const { validateEnv } = require('./utils/validate');

const raw = process.env;
const envCheck = validateEnv(raw);
if (!envCheck.ok) {
  console.error('[config] Invalid environment configuration:');
  for (const err of envCheck.errors) console.error(` - ${err}`);
}

const DEFAULT_COUNTRY_CODE = String(raw.DEFAULT_COUNTRY_CODE || '91').replace(/\D/g, '') || '91';

const normalizePhone = (value) => {
  const digits = String(value || '').replace(/\D/g, '');
  if (!digits) return '';
  if (/^\d{10}$/.test(digits)) return `${DEFAULT_COUNTRY_CODE}${digits}`;
  return digits;
};

const config = {
  version: require('../package.json').version,
  port: Number(raw.PORT) || 3000,
  verifyToken: raw.VERIFY_TOKEN,
  whatsappToken: raw.WHATSAPP_TOKEN,
  phoneNumberId: raw.PHONE_NUMBER_ID,
  appSecret: raw.APP_SECRET,
  graphVersion: raw.GRAPH_VERSION || 'v25.0',
  ownerPhone: normalizePhone(raw.OWNER_PHONE),
  dataDir: raw.DATA_DIR || './data-store',
  // Where to POST incoming "leave a message" submissions (Make/n8n/Sheets/DB webhook).
  messageWebhookUrl: raw.MESSAGE_WEBHOOK_URL || raw.BOOKING_WEBHOOK_URL || '',
  // Optional token required to view full /health details (Authorization: Bearer <token> or ?token=).
  healthToken: raw.HEALTH_TOKEN || '',
  // Country code assumed for 10-digit local numbers (default: 91 for India).
  defaultCountryCode: DEFAULT_COUNTRY_CODE,

  // Optional AI fallback - Google Gemini ONLY.
  // No URL is configurable: the Gemini REST endpoint is built in.
  geminiApiKey: raw.GEMINI_API_KEY || raw.AI_API_KEY || '',
  // Set deliberately to a stable model available to your account. No automatic multi-model fanout.
  geminiModel: raw.GEMINI_MODEL || raw.AI_MODEL || 'gemini-3.5-flash',
  aiTimeoutMs: Number(raw.AI_TIMEOUT_MS) || 15000,
  aiEnabled: String(raw.AI_ENABLED || 'true').toLowerCase() !== 'false',
  aiTemperature: Number.isFinite(Number(raw.AI_TEMPERATURE)) ? Number(raw.AI_TEMPERATURE) : 0.2,

  // Concurrency/capacity controls
  aiConcurrency: Number(raw.AI_CONCURRENCY) || 2,
  waSendConcurrency: Number(raw.WA_SEND_CONCURRENCY) || 5,
  queueConcurrency: Number(raw.QUEUE_CONCURRENCY) || 5,

  // Language behavior: 'english_only' (default, professional) or 'mirror_customer'
  replyLanguageMode: raw.REPLY_LANGUAGE_MODE || 'english_only',

  // Business hours / away replies
  businessTz: raw.BUSINESS_TZ || 'Asia/Kolkata',
  businessStart: raw.BUSINESS_START || '09:00',
  businessEnd: raw.BUSINESS_END || '21:00',
  businessDays: raw.BUSINESS_DAYS || '0-6',

  // Gentle follow-up after a conversation goes quiet
  followupEnabled: String(raw.FOLLOWUP_ENABLED || 'true').toLowerCase() !== 'false',
  followupDelayMs: Number(raw.FOLLOWUP_DELAY_MS) || 20 * 60 * 1000,

  // Approved template for re-engaging after the 24-hour window
  templateName: raw.TEMPLATE_NAME || 'hello_world',
  templateLang: raw.TEMPLATE_LANG || 'en_US',

  // In groups, only answer when addressed
  groupMentionOnly: String(raw.GROUP_MENTION_ONLY || 'true').toLowerCase() !== 'false',

  // Privacy / retention
  messageRetentionDays: Number(raw.MESSAGE_RETENTION_DAYS) || 30,
  privacyNotice: raw.PRIVACY_NOTICE || 'Your messages may be stored to help the owner respond. Type "delete my data" to remove your saved conversation data.',

  // Observability / infra
  sentryDsn: raw.SENTRY_DSN || '',
  redisUrl: raw.REDIS_URL || '',
  logLevel: raw.LOG_LEVEL || (raw.NODE_ENV === 'test' ? 'silent' : 'info'),

  envErrors: envCheck.errors,
};

config.missing = ['verifyToken', 'whatsappToken', 'phoneNumberId', 'appSecret'].filter((k) => !config[k]);
config.isProduction = raw.NODE_ENV === 'production' || raw.RENDER === 'true';
config.strict = config.isProduction && raw.STRICT_CONFIG !== 'false';

module.exports = config;
