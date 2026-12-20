require('dotenv').config();
const config = require('../src/config');
const mongo = require('../src/services/mongo');

async function main() {
  if (!config.mongoUri) {
    console.error('MongoDB check failed: set MONGODB_URI privately in your environment.');
    process.exitCode = 1;
    return;
  }

  try {
    const result = await mongo.ping();
    if (result.ok !== 1) throw new Error('Ping did not return ok: 1');
    console.log(`MongoDB connection successful. Database: ${config.mongoDatabase}`);
  } catch (err) {
    const details = [err.name, err.code ? `code ${err.code}` : ''].filter(Boolean).join(', ');
    console.error(`MongoDB connection failed${details ? ` (${details})` : ''}. Check the URI, Atlas IP access list, and database-user permissions.`);
    process.exitCode = 1;
  } finally {
    await mongo.close();
  }
}

void main();
