const config = require('./config');
const { createApp } = require('./app');
const { getProfileIssues } = require('./data/content');

if (config.missing.length) {
  const message = `[config] Missing env vars: ${config.missing.join(', ')}`;
  if (config.strict) {
    console.error(`${message} - refusing to start in production. Set STRICT_CONFIG=false to override.`);
    process.exit(1);
  }
  console.warn(`${message} - copy .env.example to .env and fill them in.`);
}

const profileIssues = getProfileIssues();
if (profileIssues.length) {
  console.warn(`[content] Personalize src/data/content.js before going live: ${profileIssues.join('; ')}`);
}

createApp().listen(config.port, () => console.log(`Personal bot listening on port ${config.port}`));
