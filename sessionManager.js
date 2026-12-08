import * as baileys from 'baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import { useMongoAuthState } from './mongoAuth.js';
import { handleMessage, startExpiryReminder } from './handler.js';
import { toJid, sentIds, rememberSent, digits } from './helpers.js';
import { config } from './config.js';
import { getSetting, setSetting } from './db.js';

const makeWASocket = baileys.makeWASocket || baileys.default;
const { DisconnectReason, fetchLatestBaileysVersion, Browsers, makeCacheableSignalKeyStore } = baileys;
const logger = pino({ level: process.env.LOG_LEVEL || 'silent' });

export class SessionManager {
  constructor() {
    this.sessions = new Map();
    this.starting = new Set();
    this.reminderStarted = false;
  }

  async restore() {
    const saved = await getSetting('wa_accounts', []);
    for (const item of saved || []) {
      if (item?.id && item.enabled !== false) {
        try { await this.start(item.id, item.number || '', false); }
        catch (e) { console.error('Could not restore account', item.id, e.message); }
      }
    }
  }

  async persist() {
    const rows = [...this.sessions.values()].map(s => ({
      id: s.id, number: s.number, label: s.label, enabled: s.enabled !== false,
    }));
    // Keep accounts that are currently disabled in storage as well.
    const old = await getSetting('wa_accounts', []);
    const activeIds = new Set(rows.map(x => x.id));
    for (const x of old || []) if (!activeIds.has(x.id)) rows.push(x);
    await setSetting('wa_accounts', rows);
  }

  async add(number, label = '') {
    const n = digits(number);
    if (n.length < 9 || n.length > 15) throw new Error('Enter a valid number with country code.');
    const id = n;
    label = String(label || '').replace(/[^a-zA-Z0-9 _.-]/g, '').slice(0, 50);
    if (this.sessions.has(id)) throw new Error('This number is already added.');
    const old = await getSetting('wa_accounts', []);
    if ((old || []).some(x => x.id === id)) throw new Error('This number already exists in the account list.');
    const item = { id, number: n, label: label || `WhatsApp +${n}`, enabled: true };
    await setSetting('wa_accounts', [...(old || []), item]);
    await this.start(id, n, true, item.label);
    return this.sessions.get(id);
  }

  async start(id, number = '', save = true, label = '') {
    if (this.starting.has(id) || this.sessions.has(id)) return this.sessions.get(id);
    this.starting.add(id);
    try {
      const auth = await useMongoAuthState(`wa_session_${id}`);
      const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
      const sock = makeWASocket({
        version, logger, browser: Browsers.macOS('Chrome'),
        auth: { creds: auth.state.creds, keys: makeCacheableSignalKeyStore(auth.state.keys, logger) },
        markOnlineOnConnect: false, syncFullHistory: false,
        generateHighQualityLinkPreview: false,
      });
      const entry = {
        id, number: number || id, label: label || `WhatsApp +${id}`,
        sock, auth, status: auth.state.creds.registered ? 'connecting' : 'not-linked',
        connectedNumber: '', enabled: true, pairing: null,
      };
      this.sessions.set(id, entry);
      const originalSend = sock.sendMessage.bind(sock);
      sock.sendMessage = async (...args) => {
        const result = await originalSend(...args);
        rememberSent(result?.key?.id);
        return result;
      };
      sock.ev.on('creds.update', auth.saveCreds);
      sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
        if (connection === 'open') {
          entry.status = 'online';
          entry.connectedNumber = digits((sock.user?.id || '').split(':')[0]);
          console.log(`WhatsApp account ${id} connected as ${entry.connectedNumber}`);
          if (!this.reminderStarted) {
            startExpiryReminder(() => [...this.sessions.values()].find(x => x.sock?.user)?.sock || null);
            this.reminderStarted = true;
          }
          for (const owner of config.OWNER_NUMBERS) {
            sock.sendMessage(toJid(owner), { text: `✅ ${entry.label} is online.` }).catch(() => {});
          }
        }
        if (connection === 'close') {
          const code = new Boom(lastDisconnect?.error)?.output?.statusCode;
          entry.status = code === DisconnectReason.loggedOut ? 'logged-out' : 'offline';
          if (code === DisconnectReason.loggedOut) {
            await auth.clear();
            this.sessions.delete(id);
            await this.persist().catch(() => {});
            return;
          }
          if (this.sessions.has(id) && entry.enabled) {
            setTimeout(() => this.start(id, entry.number, false, entry.label).catch(console.error), 3500);
          }
        }
      });
      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        for (const m of messages) {
          try {
            if (!m.message || m.key.remoteJid === 'status@broadcast') continue;
            const controls = await getSetting('dashboard_settings', { maintenance:false, groups:true, readReceipts:false });
            if (controls.maintenance) continue;
            if (!controls.groups && m.key.remoteJid?.endsWith('@g.us')) continue;
            if (controls.readReceipts && !m.key.fromMe) sock.readMessages([m.key]).catch(() => {});
            if (m.key.fromMe && (sentIds.has(m.key.id) || m.key.id?.startsWith('3EB0'))) continue;
            if (type !== 'notify') {
              const ts = Number(m.messageTimestamp || 0) * 1000;
              if (!m.key.fromMe || Date.now() - ts > 60000) continue;
            }
            await handleMessage(sock, m);
          } catch (e) { console.error(`Message handler error (${id}):`, e); }
        }
      });
      if (!auth.state.creds.registered && number) {
        setTimeout(async () => {
          try {
            const code = await sock.requestPairingCode(number);
            entry.pairing = code?.match(/.{1,4}/g)?.join('-') || code;
            console.log(`Pairing code for ${number}: ${entry.pairing}`);
          } catch (e) { console.error(`Pairing code failed for ${number}:`, e.message); }
        }, 4000);
      }
      if (save) await this.persist();
      return entry;
    } finally { this.starting.delete(id); }
  }

  async pair(id) {
    const entry = this.sessions.get(id);
    if (!entry) throw new Error('Account not found.');
    if (entry.status === 'online') throw new Error('This WhatsApp account is already connected.');
    const code = await entry.sock.requestPairingCode(entry.number);
    entry.pairing = code?.match(/.{1,4}/g)?.join('-') || code;
    return entry.pairing;
  }

  list() {
    return [...this.sessions.values()].map(s => ({
      id: s.id, number: s.number, label: s.label, status: s.status,
      connectedNumber: s.connectedNumber, pairing: s.pairing,
    }));
  }

  async update(id, patch) {
    const entry = this.sessions.get(id);
    if (!entry) throw new Error('Account not found.');
    if (patch.label !== undefined) entry.label = String(patch.label).replace(/[^a-zA-Z0-9 _.-]/g, '').slice(0, 50) || `WhatsApp +${entry.number}`;
    const rows = await getSetting('wa_accounts', []);
    await setSetting('wa_accounts', rows.map(x => x.id === id ? { ...x, label: entry.label } : x));
    return entry;
  }

  async remove(id) {
    const entry = this.sessions.get(id);
    if (entry) {
      entry.enabled = false;
      try { entry.sock.end(undefined); } catch {}
      this.sessions.delete(id);
    }
    const rows = await getSetting('wa_accounts', []);
    await setSetting('wa_accounts', (rows || []).filter(x => x.id !== id));
    const mongoose = await import('mongoose');
    await mongoose.default.connection.db.collection(`wa_session_${id}`).deleteMany({});
  }

  async restart(id) {
    const entry = this.sessions.get(id);
    if (!entry) throw new Error('Account not found.');
    const { number, label } = entry;
    try { entry.sock.end(undefined); } catch {}
    this.sessions.delete(id);
    return this.start(id, number, false, label);
  }
}
