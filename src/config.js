require('dotenv').config();

const config = {
  port: Number(process.env.PORT) || 3000,
  verifyToken: process.env.VERIFY_TOKEN,
  whatsappToken: process.env.WHATSAPP_TOKEN,
  phoneNumberId: process.env.PHONE_NUMBER_ID,
  appSecret: process.env.APP_SECRET,
  graphVersion: process.env.GRAPH_VERSION || 'v21.0',
  ownerPhone: (process.env.OWNER_PHONE || '').replace(/\D/g, ''),
  dataDir: process.env.DATA_DIR || './data-store',
};

config.missing = ['verifyToken', 'whatsappToken', 'phoneNumberId'].filter((k) => !config[k]);
module.exports = config;
