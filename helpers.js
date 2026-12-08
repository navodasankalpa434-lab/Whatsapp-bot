import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { config } from './config.js';
import { getSetting, setSetting } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LOGO = path.join(__dirname, '..', 'assets', 'logo.jpg');

// IDs of messages the bot sent itself (so it never answers its own messages)
export const sentIds = new Set();
export function rememberSent(id) {
  if (!id) return;
  sentIds.add(id);
  if (sentIds.size > 2000) sentIds.delete(sentIds.values().next().value);
}

export const digits = (s) => String(s || '').replace(/[^0-9]/g, '');

export const money = (n) => `${config.CURRENCY} ${Number(n || 0).toLocaleString('en-US')}`;

export const fmtDate = (d) =>
  d
    ? new Date(d).toLocaleString('en-GB', {
        timeZone: process.env.TZ || 'Asia/Colombo',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '-';

export const daysLeft = (d) => {
  const ms = new Date(d).getTime() - Date.now();
  return ms <= 0 ? 0 : Math.ceil(ms / 86400000);
};

export const toJid = (num) => `${digits(num)}@s.whatsapp.net`;

// ---------- Logo (cached in memory, stored in MongoDB) ----------
let logoCache = null;

export async function getLogo() {
  if (logoCache) return logoCache;
  const saved = await getSetting('logo');
  logoCache = saved ? Buffer.from(saved, 'base64') : fs.readFileSync(DEFAULT_LOGO);
  return logoCache;
}

export async function setLogo(buffer) {
  await setSetting('logo', buffer.toString('base64'));
  logoCache = buffer;
}

export async function resetLogo() {
  await setSetting('logo', null);
  logoCache = null;
}

// ---------- Admins ----------
export async function getAdmins() {
  const extra = (await getSetting('admins', [])) || [];
  return [...new Set([...config.OWNER_NUMBERS, ...extra])];
}

export const box = (title, lines) =>
  `╭━━━〔 *${title}* 〕━━━⬣\n${lines.map((l) => (l === '' ? '┃' : `┃ ${l}`)).join('\n')}\n╰━━━━━━━━━━━━━━━━⬣`;
