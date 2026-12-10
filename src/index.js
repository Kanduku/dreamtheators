const config = require('./config');
const { createApp } = require('./app');

if (config.missing.length) {
  console.warn(`[config] Missing env vars: ${config.missing.join(', ')} - copy .env.example to .env and fill them in.`);
}
if (!config.appSecret) console.warn('[config] APP_SECRET not set - webhook signatures will NOT be checked.');

createApp().listen(config.port, () => console.log(`Dream Theaters bot listening on port ${config.port}`));
