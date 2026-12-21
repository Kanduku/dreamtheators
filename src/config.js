require('dotenv').config();
const os = require('os');
const { validateEnv } = require('./utils/validate');

const raw = process.env;
const envCheck = validateEnv(raw);
if (!envCheck.ok) {
  console.error('[config] Invalid environment configuration:');
  for (const err of envCheck.errors) console.error(` - ${err}`);
}

const configuredGeminiModel = String(raw.GEMINI_MODEL || '').trim();
if (configuredGeminiModel === 'gemini-3.5-flash') {
  console.warn('[config] GEMINI_MODEL gemini-3.5-flash is deprecated; using gemini-3.6-flash.');
}

const normalizePhone = (value) => {
  const digits = String(value || '').replace(/\D/g, '');
  if (!digits) return '';
  if (/^\d{10}$/.test(digits)) return `91${digits}`;
  return digits;
};

const config = {
  version: require('../package.json').version,
  port: Number(raw.PORT) || 3000,
  responderId: String(raw.RESPONDER_ID || raw.SERVICE_INSTANCE_ID || raw.RENDER_INSTANCE_ID || `${os.hostname()}:${process.pid}`).trim(),
  verifyToken: String(raw.VERIFY_TOKEN || '').trim(),
  whatsappToken: String(raw.WHATSAPP_TOKEN || '').trim(),
  phoneNumberId: String(raw.PHONE_NUMBER_ID || '').trim(),
  appSecret: String(raw.APP_SECRET || '').trim(),
  graphVersion: String(raw.GRAPH_VERSION || 'v25.0').trim(),
  ownerPhone: normalizePhone(raw.OWNER_PHONE),
  adminDashboardToken: String(raw.ADMIN_DASHBOARD_TOKEN || '').trim(),
  dataDir: String(raw.DATA_DIR || './data-store').trim(),
  mongoUri: raw.NODE_ENV === 'test' ? '' : String(raw.MONGODB_URI || '').trim(),
  mongoDatabase: 'dream_theaters_bot',

  geminiApiKey: String(raw.GEMINI_API_KEY || '').trim(),
  geminiModel: configuredGeminiModel === 'gemini-3.5-flash'
    ? 'gemini-3.6-flash'
    : configuredGeminiModel || 'gemini-3.6-flash',
  aiTimeoutMs: Math.max(1000, Number(raw.AI_TIMEOUT_MS) || 15000),
  aiEnabled: !/^(false|0|no)$/i.test(String(raw.AI_ENABLED || 'true').trim()),
  aiTemperature: 0.2,
  aiConcurrency: 2,
  waSendConcurrency: 5,
  queueConcurrency: 5,
  replyLanguageMode: 'match_user',

  businessTz: 'Asia/Kolkata',
  businessStart: '09:00',
  businessEnd: '21:00',
  businessDays: '0-6',
  followupEnabled: true,
  followupDelayMs: 20 * 60 * 1000,
  templateName: 'hello_world',
  templateLang: 'en_US',
  groupMentionOnly: true,

  messageRetentionDays: 30,
  privacyNotice: 'Your messages may be stored to help the owner respond. Type "delete my data" to remove your saved conversation data.',
  sentryDsn: '',
  logLevel: raw.NODE_ENV === 'test' ? 'silent' : 'info',
  envErrors: envCheck.errors,
};

config.isProduction = raw.NODE_ENV === 'production' || raw.RENDER === 'true';
config.missing = ['verifyToken', 'whatsappToken', 'phoneNumberId', 'appSecret']
  .concat(config.isProduction ? ['mongoUri', 'adminDashboardToken'] : [])
  .filter((key) => !config[key]);
config.strict = config.isProduction;

module.exports = config;
