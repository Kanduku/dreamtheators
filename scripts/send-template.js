require('dotenv').config();

const config = require('../src/config');
const wa = require('../src/services/whatsapp');

const to = process.argv[2] || config.ownerPhone;

if (!to) {
  console.error('Missing recipient. Set OWNER_PHONE or run: npm run send-template -- 916305038884');
  process.exit(1);
}

if (!config.whatsappToken || !config.phoneNumberId) {
  console.error('Missing WHATSAPP_TOKEN or PHONE_NUMBER_ID in .env');
  process.exit(1);
}

wa.template(to, 'hello_world', 'en_US').then((result) => {
  const messageId = result?.data?.messages?.[0]?.id;
  if (!result?.ok || !messageId) {
    console.error('Template send failed. Check the API error above.');
    process.exit(1);
  }
  console.log(`Template sent to ${to}. Message ID: ${messageId}`);
});
