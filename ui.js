import { generateWAMessageFromContent, prepareWAMessageMedia } from 'baileys';
import { getSetting, setSetting } from './db.js';
import { getLogo, rememberSent } from './helpers.js';

// ============================================================
//  Sessions: remember the last menu (number -> action) and
//  any step-by-step wizard the user is in. Kept in memory.
// ============================================================

const SESSION_TTL = 10 * 60 * 1000; // 10 minutes
const sessions = new Map();

export function getSession(userId) {
  const s = sessions.get(userId);
  if (!s) return null;
  if (Date.now() - s.at > SESSION_TTL) {
    sessions.delete(userId);
    return null;
  }
  return s;
}

export function updateSession(userId, patch) {
  const s = getSession(userId) || {};
  const next = { ...s, ...patch, at: Date.now() };
  sessions.set(userId, next);
  return next;
}

export function clearSession(userId) {
  sessions.delete(userId);
}

// ============================================================
//  Buttons on/off (stored in MongoDB, default from env)
// ============================================================

let buttonsCache = null;

export async function buttonsEnabled() {
  if (buttonsCache === null) {
    const def = String(process.env.BUTTONS || 'on').toLowerCase() !== 'off';
    const saved = await getSetting('buttons', null);
    buttonsCache = saved === null ? def : !!saved;
  }
  return buttonsCache;
}

export async function setButtons(on) {
  buttonsCache = !!on;
  await setSetting('buttons', !!on);
}

// ============================================================
//  Logo upload cache (so we don't re-upload it for every menu)
// ============================================================

let logoMedia = null;
let logoMediaAt = 0;

export function resetLogoMedia() {
  logoMedia = null;
}

async function getHeaderImage(sock, image) {
  if (image === true) {
    if (logoMedia && Date.now() - logoMediaAt < 6 * 3600000) return logoMedia;
    const m = await prepareWAMessageMedia({ image: await getLogo() }, { upload: sock.waUploadToServer });
    logoMedia = m.imageMessage;
    logoMediaAt = Date.now();
    return logoMedia;
  }
  const m = await prepareWAMessageMedia({ image }, { upload: sock.waUploadToServer });
  return m.imageMessage;
}

// ============================================================
//  Low level: send a native-flow interactive message
// ============================================================

async function sendInteractive(sock, jid, { image, body, footer, buttons }, quoted) {
  const header = image
    ? { title: '', hasMediaAttachment: true, imageMessage: await getHeaderImage(sock, image) }
    : { title: '', hasMediaAttachment: false };

  const content = {
    viewOnceMessage: {
      message: {
        messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
        interactiveMessage: {
          header,
          body: { text: body },
          footer: { text: footer || '' },
          nativeFlowMessage: { buttons, messageParamsJson: '' },
        },
      },
    },
  };

  const msg = generateWAMessageFromContent(jid, content, { userJid: sock.user?.id, quoted });
  await sock.relayMessage(jid, msg.message, {
    messageId: msg.key.id,
    additionalNodes: [
      {
        tag: 'biz',
        attrs: {},
        content: [{ tag: 'interactive', attrs: { type: 'native_flow', v: '1' }, content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }] }],
      },
    ],
  });
  rememberSent(msg.key.id);
  return msg;
}

// ============================================================
//  High level menu
// ============================================================

const NUM = ['0️⃣', '1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
const numIcon = (n) => NUM[n] || `*${n}.*`;

/**
 * Send a menu that works for everyone:
 *  - Buttons / list (if enabled and supported by the user's WhatsApp)
 *  - The same options as a numbered list in the text (reply with a number)
 *
 * options: [{ label, id, desc?, section? }]
 *   id = a command (".shop") or a wizard answer value
 * extra:  extra native buttons, e.g. copy-code buttons
 */
export async function sendMenu(sock, jid, userId, {
  text,
  footer = '',
  image = false,
  options = [],
  buttonText = '📋 Open menu',
  extra = [],
  quoted,
  numbered = true,
}) {
  const map = {};
  options.forEach((o, i) => (map[String(i + 1)] = o.id));
  if (userId && options.length) updateSession(userId, { options: map });

  let body = text;
  if (numbered && options.length) {
    let lastSection = null;
    const lines = [];
    options.forEach((o, i) => {
      if (o.section && o.section !== lastSection) {
        lines.push(`\n*${o.section}*`);
        lastSection = o.section;
      }
      lines.push(`${numIcon(i + 1)} ${o.label}`);
    });
    body += `\n\n${lines.join('\n').trim()}\n\n_Reply with a number_ 👆`;
  }

  if (await buttonsEnabled()) {
    try {
      const buttons = [];
      if (options.length && options.length <= 3) {
        for (const o of options) {
          buttons.push({ name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: o.label.slice(0, 20), id: o.id }) });
        }
      } else if (options.length) {
        const sections = [];
        for (const o of options) {
          const title = o.section || 'Options';
          let sec = sections.find((s) => s.title === title);
          if (!sec) sections.push((sec = { title, rows: [] }));
          sec.rows.push({ title: o.label.slice(0, 24), description: (o.desc || '').slice(0, 72), id: o.id });
        }
        buttons.push({ name: 'single_select', buttonParamsJson: JSON.stringify({ title: buttonText, sections }) });
      }
      buttons.push(...extra);
      if (buttons.length) return await sendInteractive(sock, jid, { image, body, footer, buttons }, quoted);
    } catch (e) {
      console.error('Buttons failed, falling back to text:', e.message);
    }
  }

  // Plain fallback
  const caption = footer ? `${body}\n\n_${footer}_` : body;
  if (image) {
    const img = image === true ? await getLogo() : image;
    return sock.sendMessage(jid, { image: img, caption }, { quoted });
  }
  return sock.sendMessage(jid, { text: caption }, { quoted });
}

/** A copy-to-clipboard button (for keys). */
export const copyButton = (label, code) => ({
  name: 'cta_copy',
  buttonParamsJson: JSON.stringify({ display_text: label, id: 'copy', copy_code: code }),
});

/** Read the selected id from any kind of button / list reply. */
export function getButtonReply(content) {
  if (!content) return '';
  const nf = content.interactiveResponseMessage?.nativeFlowResponseMessage;
  if (nf?.paramsJson) {
    try {
      const p = JSON.parse(nf.paramsJson);
      if (p.id) return String(p.id);
    } catch {}
  }
  return (
    content.buttonsResponseMessage?.selectedButtonId ||
    content.templateButtonReplyMessage?.selectedId ||
    content.listResponseMessage?.singleSelectReply?.selectedRowId ||
    ''
  );
}
