require('dotenv').config();
const { validateEnv } = require('./utils/validate');

const raw = process.env;
const envCheck = validateEnv(raw);
if (!envCheck.ok) {
  console.error('[config] Invalid environment configuration:');
  for (const err of envCheck.errors) console.error(` - ${err}`);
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
  verifyToken: String(raw.VERIFY_TOKEN || '').trim(),
  whatsappToken: String(raw.WHATSAPP_TOKEN || '').trim(),
  phoneNumberId: String(raw.PHONE_NUMBER_ID || '').trim(),
  appSecret: String(raw.APP_SECRET || '').trim(),
  graphVersion: String(raw.GRAPH_VERSION || 'v25.0').trim(),
  ownerPhone: normalizePhone(raw.OWNER_PHONE),
  dataDir: String(raw.DATA_DIR || './data-store').trim(),

  geminiApiKey: String(raw.GEMINI_API_KEY || '').trim(),
  geminiModel: 'gemini-3.5-flash',
  aiTimeoutMs: 15000,
  aiEnabled: true,
  aiTemperature: 0.2,
  aiConcurrency: 2,
  waSendConcurrency: 5,
  queueConcurrency: 5,
  replyLanguageMode: 'english_only',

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
  redisUrl: '',
  logLevel: raw.NODE_ENV === 'test' ? 'silent' : 'info',
  envErrors: envCheck.errors,
};

config.missing = ['verifyToken', 'whatsappToken', 'phoneNumberId', 'appSecret'].filter((key) => !config[key]);
config.isProduction = raw.NODE_ENV === 'production' || raw.RENDER === 'true';
config.strict = config.isProduction;

module.exports = config;
