require('dotenv').config();

const DEFAULT_COUNTRY_CODE = String(process.env.DEFAULT_COUNTRY_CODE || '91').replace(/\D/g, '') || '91';

const normalizePhone = (value) => {
  const digits = String(value || '').replace(/\D/g, '');
  if (!digits) return '';
  if (/^\d{10}$/.test(digits)) return `${DEFAULT_COUNTRY_CODE}${digits}`;
  return digits;
};

const config = {
  version: require('../package.json').version,
  port: Number(process.env.PORT) || 3000,
  verifyToken: process.env.VERIFY_TOKEN,
  whatsappToken: process.env.WHATSAPP_TOKEN,
  phoneNumberId: process.env.PHONE_NUMBER_ID,
  appSecret: process.env.APP_SECRET,
  graphVersion: process.env.GRAPH_VERSION || 'v25.0',
  ownerPhone: normalizePhone(process.env.OWNER_PHONE),
  dataDir: process.env.DATA_DIR || './data-store',
  // Where to POST incoming "leave a message" submissions (Make/n8n/Sheets/DB webhook).
  messageWebhookUrl: process.env.MESSAGE_WEBHOOK_URL || process.env.BOOKING_WEBHOOK_URL || '',
  // Optional token required to view full /health details (Authorization: Bearer <token> or ?token=).
  healthToken: process.env.HEALTH_TOKEN || '',
  // Country code assumed for 10-digit local numbers (default: 91 for India).
  defaultCountryCode: DEFAULT_COUNTRY_CODE,
};

config.missing = ['verifyToken', 'whatsappToken', 'phoneNumberId', 'appSecret'].filter((k) => !config[k]);
config.isProduction = process.env.NODE_ENV === 'production' || process.env.RENDER === 'true';
config.strict = config.isProduction && process.env.STRICT_CONFIG !== 'false';

module.exports = config;
