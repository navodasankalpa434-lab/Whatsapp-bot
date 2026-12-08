import 'dotenv/config';

const digits = (s) => String(s || '').replace(/[^0-9]/g, '');

export const config = {
  BOT_NAME: process.env.BOT_NAME || 'ShadowXcheatZz',
  PREFIX: process.env.PREFIX || '.',
  CURRENCY: process.env.CURRENCY || 'Rs',
  // Number the bot runs on (used for the pairing code). Country code, no "+".
  BOT_NUMBER: digits(process.env.BOT_NUMBER),
  // One or more owner numbers, comma separated. Owners have full control.
  OWNER_NUMBERS: String(process.env.OWNER_NUMBER || '')
    .split(',')
    .map(digits)
    .filter(Boolean),
  MONGODB_URI: process.env.MONGODB_URI || '',
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || '',
  SESSION_SECRET: process.env.SESSION_SECRET || '',
  // Minimum and maximum amount a user can request in one top-up.
  MIN_TOPUP: Number(process.env.MIN_TOPUP || 100),
  MAX_TOPUP: Number(process.env.MAX_TOPUP || 100000),
  // Set to "false" to make the bot ignore commands sent inside groups.
  ALLOW_GROUPS: String(process.env.ALLOW_GROUPS || 'true') !== 'false',
};

if (!config.MONGODB_URI) {
  console.error('MONGODB_URI is missing. Add it to your .env / Heroku config vars.');
  process.exit(1);
}
if (!config.ADMIN_PASSWORD) {
  console.error('ADMIN_PASSWORD is required for the web dashboard.');
  process.exit(1);
}
if (!config.SESSION_SECRET || config.SESSION_SECRET.length < 32) {
  console.error('SESSION_SECRET must be at least 32 characters.');
  process.exit(1);
}
if (!config.OWNER_NUMBERS.length) {
  console.warn('OWNER_NUMBER is not set. Only the bot number itself will have owner access.');
}
