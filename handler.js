import { downloadMediaMessage, getContentType, normalizeMessageContent } from 'baileys';
import pino from 'pino';
import { config } from './config.js';
import {
  User, Product, Plan, Key, Order, Topup, Tx,
  nextId, getSetting, setSetting, getOrCreateUser, changeBalance,
} from './db.js';
import {
  digits, money, fmtDate, daysLeft, toJid, getLogo, setLogo, resetLogo, getAdmins, box,
} from './helpers.js';
import {
  sendMenu, copyButton, getButtonReply, getSession, updateSession, clearSession,
  buttonsEnabled, setButtons, resetLogoMedia,
} from './ui.js';

const P = config.PREFIX;
const LOW_STOCK = Number(process.env.LOW_STOCK || 3);
const logger = pino({ level: 'silent' });

// Common navigation options
const HOME = { label: '🏠 Main Menu', id: `${P}menu` };
const ADMIN_HOME = { label: '🛡️ Admin Panel', id: `${P}admin` };
const CANCEL = { label: '❌ Cancel', id: `${P}cancel` };

// ============================================================
//  Message helpers
// ============================================================

function getText(content) {
  if (!content) return '';
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    ''
  );
}

/** Find an image in the message itself or in the message it replies to. */
function findImage(m, content) {
  if (content?.imageMessage) return { key: m.key, message: content };
  const type = getContentType(content);
  const quoted = content?.[type]?.contextInfo?.quotedMessage;
  const q = normalizeMessageContent(quoted);
  if (q?.imageMessage) return { key: m.key, message: q };
  return null;
}

async function downloadImage(ctx) {
  const img = findImage(ctx.m, ctx.content);
  if (!img) return null;
  return downloadMediaMessage(img, 'buffer', {}, { logger, reuploadRequest: ctx.sock.updateMediaMessage });
}

const bare = (jid) => digits(String(jid || '').split('@')[0].split(':')[0]);

/** In Baileys v7 chats may use LIDs; prefer the real phone number when available. */
function getSender(m, sock) {
  const k = m.key;
  const isGroup = k.remoteJid?.endsWith('@g.us');
  if (k.fromMe) {
    const me = bare(sock.user?.id);
    return { id: me, jid: toJid(me) };
  }
  const raw = isGroup ? k.participant : k.remoteJid;
  const alt = isGroup ? k.participantAlt : k.remoteJidAlt;
  const pn = [raw, alt].find((j) => j && j.endsWith('@s.whatsapp.net'));
  return { id: bare(pn || raw), jid: pn || raw };
}

/** Get a target number from args, a mention, or a replied message. */
function getTarget(ctx) {
  const fromArg = digits(ctx.args[0]);
  if (fromArg.length >= 8) return fromArg;
  const type = getContentType(ctx.content);
  const info = ctx.content?.[type]?.contextInfo;
  const j = info?.mentionedJid?.[0] || info?.participant;
  if (j && j.endsWith('@s.whatsapp.net')) return bare(j);
  return null;
}

const splitPipe = (s) => s.split('|').map((x) => x.trim()).filter(Boolean);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function notifyAdmins(sock, content) {
  for (const a of await getAdmins()) {
    try {
      await sock.sendMessage(toJid(a), content);
    } catch (e) {
      console.error('notifyAdmins failed for', a, e.message);
    }
  }
}

async function userJid(userId) {
  const u = await User.findOne({ id: userId }).lean();
  return u?.jid || toJid(userId);
}

async function notifyUser(sock, userId, text) {
  try {
    await sock.sendMessage(await userJid(userId), { text });
  } catch (e) {
    console.error('notifyUser failed for', userId, e.message);
  }
}

// ============================================================
//  Choice lists used by wizards
// ============================================================

async function productChoices() {
  const list = await Product.find({ active: true }).sort({ createdAt: 1 }).lean();
  return list.map((p) => ({ label: `🎮 ${p.name}`, value: p.name, desc: p.desc }));
}

async function planChoices() {
  const list = await Plan.find({ active: true }).sort({ product: 1, days: 1 }).lean();
  const out = [];
  for (const pl of list) {
    const stock = await Key.countDocuments({ plan: pl.pid, used: false });
    out.push({
      label: `${pl.pid} • ${pl.days}d • ${money(pl.price)}`,
      value: pl.pid,
      desc: `${stock} in stock`,
      section: pl.product,
    });
  }
  return out;
}

// ============================================================
//  Wizards (step by step questions)
// ============================================================
// Step types: text, number (positive), signed (+/- whole number), phone, image, pick

const WIZ = {
  topup: {
    steps: [
      { key: 'amount', type: 'number', q: () => `💵 *How much do you want to top up?*\n\nSend the amount (${money(config.MIN_TOPUP)} – ${money(config.MAX_TOPUP)})`, min: () => config.MIN_TOPUP, max: () => config.MAX_TOPUP },
      { key: 'slip', type: 'image', q: (v) => `📸 *Send your payment slip*\n\nPay *${money(v.amount)}* using the payment details, then send the slip / screenshot here.` },
    ],
    run: (ctx, v) => createTopup(ctx, v.amount),
  },
  addproduct: {
    admin: true,
    steps: [
      { key: 'name', type: 'text', q: '📦 Send the *product name*\n\nExample: Drip Client' },
      { key: 'desc', type: 'text', optional: true, q: '📝 Send a short *description*\n\n(send - to skip)' },
    ],
    run: (ctx, v) => runCommand(ctx, 'addproduct', `${v.name} | ${v.desc}`),
  },
  delproduct: {
    admin: true,
    steps: [{ key: 'name', type: 'pick', q: '🗑️ Select the product to remove', choices: productChoices, empty: 'No products yet.' }],
    run: (ctx, v) => runCommand(ctx, 'delproduct', v.name),
  },
  addplan: {
    admin: true,
    steps: [
      { key: 'product', type: 'pick', q: '📦 Select the product for this plan', choices: productChoices, empty: `No products yet. Add one first with *${P}addproduct*` },
      { key: 'days', type: 'number', q: (v) => `📅 How many *days* for *${v.product}*?\n\n(any number, e.g. 1, 5, 12, 30)` },
      { key: 'price', type: 'number', q: (v) => `💵 *Price* for ${v.days} day(s)?` },
    ],
    run: (ctx, v) => runCommand(ctx, 'addplan', `${v.product} | ${v.days} | ${v.price}`),
  },
  editplan: {
    admin: true,
    steps: [
      { key: 'pid', type: 'pick', q: '✏️ Select the plan to edit', choices: planChoices, empty: 'No plans yet.' },
      { key: 'days', type: 'number', optional: true, q: '📅 New number of *days*?\n\n(send - to keep the same)' },
      { key: 'price', type: 'number', optional: true, q: '💵 New *price*?\n\n(send - to keep the same)' },
    ],
    run: async (ctx, v) => {
      const plan = await Plan.findOne({ pid: v.pid }).lean();
      if (!plan) return ctx.reply('❌ Plan not found.');
      return runCommand(ctx, 'editplan', `${v.pid} | ${v.days || plan.days} | ${v.price || plan.price}`);
    },
  },
  delplan: {
    admin: true,
    steps: [{ key: 'pid', type: 'pick', q: '🗑️ Select the plan to remove', choices: planChoices, empty: 'No plans yet.' }],
    run: (ctx, v) => runCommand(ctx, 'delplan', v.pid),
  },
  addkey: {
    admin: true,
    steps: [
      { key: 'pid', type: 'pick', q: '🔑 Select the plan to add keys to', choices: planChoices, empty: `No plans yet. Add one with *${P}addplan*` },
      { key: 'keys', type: 'text', q: (v) => `🔑 Send the keys for *${v.pid}*\n\nOne key per line:\nKEY-AAAA-1111\nKEY-BBBB-2222` },
    ],
    run: (ctx, v) => runCommand(ctx, 'addkey', `${v.pid}\n${v.keys}`),
  },
  delkey: {
    admin: true,
    steps: [
      { key: 'pid', type: 'pick', q: '🗑️ Select the plan', choices: planChoices, empty: 'No plans yet.' },
      {
        key: 'key', type: 'pick', q: '🗑️ Select the key to delete',
        choices: async (ctx, v) => (await Key.find({ plan: v.pid, used: false }).sort({ createdAt: 1 }).limit(30).lean()).map((k) => ({ label: k.key, value: k.key })),
        empty: 'This plan has no unsold keys.',
      },
    ],
    run: (ctx, v) => runCommand(ctx, 'delkey', `${v.pid} ${v.key}`),
  },
  setpay: {
    admin: true,
    steps: [{ key: 'text', type: 'text', q: '🏦 Send your *payment details*\n\nExample:\nBank: BOC\nName: ...\nAccount: ...\neZ Cash: 07X XXX XXXX' }],
    run: (ctx, v) => runCommand(ctx, 'setpay', v.text),
  },
  addbal: {
    admin: true,
    steps: [
      { key: 'num', type: 'phone', q: '👤 Send the user\'s *WhatsApp number*\n\nExample: 94771234567' },
      { key: 'amount', type: 'number', q: (v) => `💵 How much to *add* to wa.me/${v.num}?` },
    ],
    run: (ctx, v) => runCommand(ctx, 'addbal', `${v.num} ${v.amount}`),
  },
  deductbal: {
    admin: true,
    steps: [
      { key: 'num', type: 'phone', q: '👤 Send the user\'s *WhatsApp number*' },
      { key: 'amount', type: 'number', q: (v) => `💵 How much to *deduct* from wa.me/${v.num}?` },
    ],
    run: (ctx, v) => runCommand(ctx, 'deductbal', `${v.num} ${v.amount}`),
  },
  checkbal: {
    admin: true,
    steps: [{ key: 'num', type: 'phone', q: '👤 Send the user\'s *WhatsApp number*' }],
    run: (ctx, v) => runCommand(ctx, 'checkbal', v.num),
  },
  extend: {
    admin: true,
    steps: [
      { key: 'oid', type: 'text', q: '🧾 Send the *order ID*\n\nExample: O1001' },
      { key: 'days', type: 'signed', q: '📅 How many days?\n\nAdd days: *5*\nRemove days: *-2*' },
    ],
    run: (ctx, v) => runCommand(ctx, 'extend', `${v.oid} ${v.days}`),
  },
  userinfo: {
    admin: true,
    steps: [{ key: 'num', type: 'phone', q: '👤 Send the user\'s *WhatsApp number*' }],
    run: (ctx, v) => runCommand(ctx, 'userinfo', v.num),
  },
  ban: {
    admin: true,
    steps: [{ key: 'num', type: 'phone', q: '🚫 Send the number to *ban*' }],
    run: (ctx, v) => runCommand(ctx, 'ban', v.num),
  },
  unban: {
    admin: true,
    steps: [{ key: 'num', type: 'phone', q: '✅ Send the number to *unban*' }],
    run: (ctx, v) => runCommand(ctx, 'unban', v.num),
  },
  broadcast: {
    admin: true,
    steps: [{ key: 'text', type: 'text', q: '📢 Send the *message* to broadcast to all users' }],
    run: (ctx, v) => runCommand(ctx, 'broadcast', v.text),
  },
  setlogo: {
    admin: true,
    steps: [{ key: 'img', type: 'image', q: '🖼️ Send the *new logo* image' }],
    run: (ctx) => runCommand(ctx, 'setlogo', ''),
  },
  addadmin: {
    owner: true,
    steps: [{ key: 'num', type: 'phone', q: '🛡️ Send the number to make *admin*' }],
    run: (ctx, v) => runCommand(ctx, 'addadmin', v.num),
  },
  deladmin: {
    owner: true,
    steps: [{ key: 'num', type: 'phone', q: '🛡️ Send the admin number to *remove*' }],
    run: (ctx, v) => runCommand(ctx, 'deladmin', v.num),
  },
};

async function startWizard(ctx, name, preset = {}) {
  const def = WIZ[name];
  if (!def) return;
  if (def.owner && !ctx.isOwner) return ctx.reply('👑 This is for the owner only.');
  if (def.admin && !ctx.isAdmin) return ctx.reply('🛡️ This is for admins only.');
  updateSession(ctx.user.id, { wiz: { name, values: { ...preset } }, options: null });
  return nextStep(ctx);
}

async function nextStep(ctx) {
  const sess = getSession(ctx.user.id);
  const wiz = sess?.wiz;
  if (!wiz) return;
  const def = WIZ[wiz.name];
  const step = def.steps.find((s) => !(s.key in wiz.values));
  if (!step) {
    updateSession(ctx.user.id, { wiz: null, options: null });
    return def.run(ctx, wiz.values);
  }
  const q = typeof step.q === 'function' ? step.q(wiz.values) : step.q;

  if (step.type === 'pick') {
    const choices = await step.choices(ctx, wiz.values);
    if (!choices.length) {
      updateSession(ctx.user.id, { wiz: null });
      return ctx.menu({ text: `⚠️ ${step.empty || 'Nothing to select.'}`, options: [ctx.isAdmin ? ADMIN_HOME : HOME] });
    }
    updateSession(ctx.user.id, { choices: choices.map((c) => c.value) });
    return ctx.menu({
      text: q,
      footer: 'Send 0 to cancel',
      buttonText: '📋 Select',
      options: [...choices.map((c) => ({ label: c.label, id: c.value, desc: c.desc, section: c.section })), CANCEL],
    });
  }
  return ctx.menu({ text: q, footer: 'Send 0 to cancel', options: [CANCEL], numbered: false });
}

async function handleWizardInput(ctx, raw) {
  const sess = getSession(ctx.user.id);
  const wiz = sess.wiz;
  const def = WIZ[wiz.name];
  const step = def.steps.find((s) => !(s.key in wiz.values));
  if (!step) return nextStep(ctx);

  const mappedId = step.type === 'pick' ? sess.options?.[raw] : null;
  if (raw === '0' || /^cancel$/i.test(raw) || mappedId === CANCEL.id) {
    updateSession(ctx.user.id, { wiz: null, options: null });
    return ctx.menu({ text: '❌ Cancelled.', options: [ctx.isAdmin ? ADMIN_HOME : HOME] });
  }

  const retry = async (msg) => {
    await ctx.reply(msg);
    return nextStep(ctx);
  };

  let value;
  if (step.optional && raw === '-') value = '';
  else if (step.type === 'pick') {
    const mapped = sess.options?.[raw] ?? raw;
    const allowed = sess.choices || [];
    value = allowed.find((c) => c.toLowerCase() === String(mapped).toLowerCase());
    if (value === undefined) return retry('❌ Invalid choice. Pick one from the list.');
  } else if (step.type === 'number') {
    value = Number(digits(raw));
    if (!value) return retry('❌ Please send a valid number.');
    const min = step.min?.() ?? 1;
    const max = step.max?.() ?? Infinity;
    if (value < min || value > max) return retry(`❌ Must be between ${min} and ${max}.`);
  } else if (step.type === 'signed') {
    value = parseInt(raw.replace(/\s/g, ''), 10);
    if (!Number.isInteger(value) || value === 0) return retry('❌ Send a whole number like 5 or -2.');
  } else if (step.type === 'phone') {
    value = digits(raw);
    if (value.length < 8 || value.length > 15) return retry('❌ Send the number with country code, e.g. 94771234567');
  } else if (step.type === 'image') {
    if (!findImage(ctx.m, ctx.content)) return retry('📸 Please send an *image*.');
    value = true;
  } else {
    value = raw.trim();
    if (!value) return retry('❌ Please send some text.');
  }

  wiz.values[step.key] = value;
  updateSession(ctx.user.id, { wiz, options: null, choices: null });
  return nextStep(ctx);
}

// ============================================================
//  Top-up creation (used by .topup and the top-up wizard)
// ============================================================

async function createTopup(ctx, amount) {
  if (amount < config.MIN_TOPUP || amount > config.MAX_TOPUP) {
    return ctx.reply(`❌ Top-up amount must be between ${money(config.MIN_TOPUP)} and ${money(config.MAX_TOPUP)}.`);
  }
  const pendingCount = await Topup.countDocuments({ user: ctx.user.id, status: 'pending' });
  if (pendingCount >= 3) return ctx.reply('⏳ You already have 3 pending top-ups. Please wait until they are verified.');

  let slip;
  try {
    slip = await downloadImage(ctx);
  } catch {}
  if (!slip) return ctx.reply('❌ Could not read the slip image. Please send it again.');

  const tid = await nextId('topup', 'T');
  await Topup.create({ tid, user: ctx.user.id, amount, slip });

  await ctx.menu({
    text: box('TOP-UP REQUEST SENT', [
      `🆔 Request ID: *${tid}*`,
      `💵 Amount: *${money(amount)}*`,
      '📌 Status: *Pending verification* ⏳',
      '',
      'An admin will verify your payment soon.',
      'You will get a message once it is approved.',
    ]),
    options: [{ label: '📜 My Top-ups', id: `${P}mytopups` }, HOME],
  });

  const text = `💳 *New top-up request*\n\n🆔 ID: *${tid}*\n👤 User: ${ctx.pushName || '-'} (wa.me/${ctx.user.id})\n💵 Amount: *${money(amount)}*\n💰 Current balance: ${money(ctx.user.balance)}\n\nCheck the slip, then approve or reject.`;
  for (const a of await getAdmins()) {
    try {
      await sendMenu(ctx.sock, toJid(a), a, {
        text,
        image: slip,
        options: [
          { label: '✅ Approve', id: `${P}approve ${tid}` },
          { label: '❌ Reject', id: `${P}reject ${tid}` },
        ],
      });
    } catch (e) {
      console.error('Top-up notify failed for', a, e.message);
    }
  }
}

// ============================================================
//  Commands
// ============================================================

const commands = {};
const add = (names, opts, fn) => {
  for (const n of names) commands[n] = { ...opts, fn };
};

export async function runCommand(ctx, name, argText = '') {
  const command = commands[name];
  if (!command) return;
  if (command.owner && !ctx.isOwner) return ctx.reply('👑 This command is for the owner only.');
  if (command.admin && !ctx.isAdmin) return ctx.reply('🛡️ This command is for admins only.');
  ctx.argText = argText;
  ctx.args = argText.trim() ? argText.trim().split(/\s+/) : [];
  // No arguments given -> guide the user step by step
  if (command.wiz && !argText.trim() && !(command.wizImage && findImage(ctx.m, ctx.content))) {
    return startWizard(ctx, command.wiz);
  }
  return command.fn(ctx);
}

// ---------------- User: menus ----------------

add(['menu', 'start', 'list'], {}, async (ctx) => {
  const options = [
    { label: '🛒 Shop', id: `${P}shop`, desc: 'Products, plans & prices' },
    { label: '🔑 My Keys', id: `${P}mykeys`, desc: 'Your keys & days left' },
    { label: '💰 My Wallet', id: `${P}wallet`, desc: 'Balance & history' },
    { label: '💳 Top Up Wallet', id: `${P}topup`, desc: 'Add money with a slip' },
    { label: '🏦 Payment Details', id: `${P}pay`, desc: 'Where to send money' },
    { label: '📜 My Top-ups', id: `${P}mytopups`, desc: 'Top-up request status' },
    { label: '📞 Contact Owner', id: `${P}owner` },
  ];
  if (ctx.isAdmin) options.push({ label: '🛡️ Admin Panel', id: `${P}admin`, desc: 'Manage the shop' });
  await ctx.menu({
    image: true,
    text: box(config.BOT_NAME, [
      `👋 Hello *${ctx.pushName || 'there'}*`,
      `💰 Wallet: *${money(ctx.user.balance)}*`,
    ]),
    footer: config.BOT_NAME,
    options,
  });
});

add(['help', 'cmds', 'commands'], {}, async (ctx) => {
  const lines = [
    '🛒 *SHOP*',
    `${P}menu • ${P}shop • ${P}buy <planId>`,
    `${P}mykeys • ${P}wallet • ${P}pay`,
    `${P}topup <amount> • ${P}mytopups`,
    `${P}owner • ${P}ping`,
  ];
  if (ctx.isAdmin) {
    lines.push(
      '', '🛡️ *ADMIN* (send without details for step-by-step)',
      `${P}addproduct name | desc • ${P}delproduct name`,
      `${P}addplan product | days | price`,
      `${P}editplan P1 | days | price • ${P}delplan P1`,
      `${P}addkey P1 (keys on new lines) • ${P}stock • ${P}delkey P1 KEY`,
      `${P}pending • ${P}approve T1001 [amount] • ${P}reject T1001 [reason]`,
      `${P}setpay • ${P}addbal num amount • ${P}deductbal num amount • ${P}checkbal num`,
      `${P}extend O1001 days • ${P}orders [num]`,
      `${P}userinfo • ${P}ban • ${P}unban • ${P}users • ${P}stats`,
      `${P}broadcast msg • ${P}setlogo • ${P}resetlogo • ${P}buttons on/off`,
      `${P}addadmin • ${P}deladmin • ${P}admins`
    );
  }
  await ctx.menu({ text: box('ALL COMMANDS', lines), options: [HOME] });
});

add(['cancel'], {}, async (ctx) => {
  updateSession(ctx.user.id, { wiz: null, options: null });
  await ctx.menu({ text: '❌ Cancelled.', options: [ctx.isAdmin ? ADMIN_HOME : HOME] });
});

add(['ping'], {}, async (ctx) => {
  await ctx.reply(`🏓 Pong!\n⏱️ Uptime: ${Math.floor(process.uptime() / 60)} min`);
});

add(['owner'], {}, async (ctx) => {
  const owners = config.OWNER_NUMBERS;
  if (!owners.length) return ctx.reply('Owner contact is not set.');
  await ctx.menu({ text: `👑 *${config.BOT_NAME} Owner*\n\n${owners.map((o) => `wa.me/${o}`).join('\n')}`, options: [HOME] });
});

// ---------------- User: shop & buying ----------------

add(['shop', 'products', 'plans', 'price'], {}, async (ctx) => {
  const products = await Product.find({ active: true }).sort({ createdAt: 1 }).lean();
  if (!products.length) return ctx.menu({ text: '🛒 The shop is empty right now. Please check back later.', options: [HOME] });
  const lines = [];
  const options = [];
  for (const p of products) {
    lines.push(`🎮 *${p.name}*`);
    if (p.desc) lines.push(`   _${p.desc}_`);
    const plans = await Plan.find({ product: p.name, active: true }).sort({ days: 1 }).lean();
    if (!plans.length) lines.push('   No plans yet');
    for (const pl of plans) {
      const stock = await Key.countDocuments({ plan: pl.pid, used: false });
      lines.push(`   ▸ ${pl.days} day${pl.days === 1 ? '' : 's'} • ${money(pl.price)} • ${stock ? `✅ ${stock} left` : '❌ Sold out'}`);
      if (stock) {
        options.push({ label: `${pl.days} Days • ${money(pl.price)}`, id: `${P}buy ${pl.pid}`, desc: `${stock} in stock`, section: `🎮 ${p.name}` });
      }
    }
    lines.push('');
  }
  lines.push(`💰 Your wallet: *${money(ctx.user.balance)}*`);
  options.push({ ...HOME, section: '⚙️ More' });
  await ctx.menu({ image: true, text: box('SHOP', lines), buttonText: '🛒 Buy a plan', options });
});

add(['buy', 'order'], {}, async (ctx) => {
  const pid = (ctx.args[0] || '').toUpperCase();
  if (!pid) return runCommand(ctx, 'shop');
  const plan = await Plan.findOne({ pid, active: true }).lean();
  if (!plan) return ctx.menu({ text: `❌ Plan *${pid}* not found.`, options: [{ label: '🛒 Shop', id: `${P}shop` }, HOME] });

  const stock = await Key.countDocuments({ plan: pid, used: false });
  if (!stock) return ctx.menu({ text: `❌ *${plan.product} – ${plan.days} days* is sold out. Please try again later.`, options: [{ label: '🛒 Shop', id: `${P}shop` }, HOME] });

  if (ctx.user.balance < plan.price) {
    return ctx.menu({
      text: `❌ *Insufficient balance*\n\n🎮 ${plan.product} – ${plan.days} days\n💵 Price: ${money(plan.price)}\n💰 Your wallet: ${money(ctx.user.balance)}\n➕ Needed: ${money(plan.price - ctx.user.balance)}`,
      options: [{ label: '💳 Top Up Wallet', id: `${P}topup` }, { label: '🛒 Shop', id: `${P}shop` }, HOME],
    });
  }

  // Ask for confirmation first
  if ((ctx.args[1] || '').toLowerCase() !== 'confirm') {
    return ctx.menu({
      text: box('CONFIRM ORDER', [
        `🎮 Product: *${plan.product}*`,
        `📅 Duration: *${plan.days} days*`,
        `💵 Price: *${money(plan.price)}*`,
        `💰 Wallet after: *${money(ctx.user.balance - plan.price)}*`,
      ]),
      options: [{ label: '✅ Confirm & Buy', id: `${P}buy ${pid} confirm` }, { label: '❌ Cancel', id: `${P}shop` }],
    });
  }

  // 1) Take money from the wallet (atomic, fails if balance is too low)
  const after = await changeBalance(ctx.user.id, -plan.price, 'debit', `Purchase ${plan.product} ${plan.days}d (${pid})`, 'system');
  if (!after) return ctx.menu({ text: '❌ Insufficient balance.', options: [{ label: '💳 Top Up Wallet', id: `${P}topup` }, HOME] });

  // 2) Reserve one key (atomic)
  const key = await Key.findOneAndUpdate(
    { plan: pid, used: false },
    { $set: { used: true, soldTo: ctx.user.id, soldAt: new Date() } },
    { sort: { createdAt: 1 }, new: true }
  );
  if (!key) {
    await changeBalance(ctx.user.id, plan.price, 'refund', `Refund – ${pid} out of stock`, 'system');
    return ctx.menu({ text: '❌ Sorry, this plan just sold out. Your money has been refunded.', options: [{ label: '🛒 Shop', id: `${P}shop` }, HOME] });
  }

  // 3) Create the order
  const oid = await nextId('order', 'O');
  const expiresAt = new Date(Date.now() + plan.days * 86400000);
  await Order.create({ oid, user: ctx.user.id, product: plan.product, plan: pid, days: plan.days, price: plan.price, key: key.key, expiresAt });
  await User.updateOne({ id: ctx.user.id }, { $inc: { totalSpent: plan.price } });

  await ctx.menu({
    image: true,
    text: box('ORDER SUCCESSFUL ✅', [
      `🧾 Order ID: *${oid}*`,
      `🎮 Product: *${plan.product}*`,
      `📅 Duration: *${plan.days} days*`,
      `💸 Paid: *${money(plan.price)}*`,
      `⏳ Expires: *${fmtDate(expiresAt)}*`,
      '',
      '🔑 *Your key:*',
      key.key,
      '',
      `💰 Wallet balance: *${money(after.balance)}*`,
      '⚠️ Do not share your key with anyone.',
    ]),
    extra: [copyButton('📋 Copy Key', key.key)],
    options: [{ label: '🔑 My Keys', id: `${P}mykeys` }, HOME],
  });
  // Key alone as well, easy to copy on any phone
  await ctx.reply(key.key);

  const left = stock - 1;
  await notifyAdmins(ctx.sock, {
    text: `🛒 *New sale*\n\nOrder: ${oid}\nUser: wa.me/${ctx.user.id}\nPlan: ${plan.product} – ${plan.days} days (${pid})\nPrice: ${money(plan.price)}\nStock left: ${left}${left <= LOW_STOCK ? '\n\n⚠️ *LOW STOCK* – add more keys!' : ''}`,
  });
});

add(['mykeys', 'myorders', 'keys'], {}, async (ctx) => {
  const orders = await Order.find({ user: ctx.user.id }).sort({ createdAt: -1 }).limit(10).lean();
  if (!orders.length) return ctx.menu({ text: '🔑 You have no keys yet.', options: [{ label: '🛒 Shop', id: `${P}shop` }, HOME] });
  const lines = [];
  for (const o of orders) {
    const left = daysLeft(o.expiresAt);
    lines.push(`🧾 *${o.oid}* • ${o.product} • ${o.days}d`);
    lines.push(`🔑 ${o.key}`);
    lines.push(`⏳ ${left ? `${left} day(s) left – ${fmtDate(o.expiresAt)}` : '❌ Expired'}`);
    lines.push('');
  }
  await ctx.menu({ text: box('MY KEYS', lines), options: [{ label: '🛒 Shop', id: `${P}shop` }, HOME] });
});

// ---------------- User: wallet ----------------

add(['wallet', 'balance', 'bal', 'history'], {}, async (ctx) => {
  const txs = await Tx.find({ user: ctx.user.id }).sort({ createdAt: -1 }).limit(8).lean();
  const lines = [`💰 Balance: *${money(ctx.user.balance)}*`, `🛍️ Total spent: *${money(ctx.user.totalSpent)}*`, ''];
  if (txs.length) {
    lines.push('📜 *Recent transactions*');
    for (const t of txs) {
      lines.push(`${t.type === 'debit' ? '➖' : '➕'} ${money(t.amount)} • ${t.note || t.type}`);
      lines.push(`    _${fmtDate(t.createdAt)}_`);
    }
  } else lines.push('No transactions yet.');
  await ctx.menu({ text: box('MY WALLET', lines), options: [{ label: '💳 Top Up Wallet', id: `${P}topup` }, { label: '🛒 Shop', id: `${P}shop` }, HOME] });
});

add(['pay', 'payment', 'bank'], {}, async (ctx) => {
  const details = await getSetting('paydetails', '');
  await ctx.menu({
    text: box('PAYMENT DETAILS', [
      ...(details ? details.split('\n') : ['Payment details are not set yet. Please contact the owner.']),
      '',
      '📌 *How to top up*',
      '1. Pay using the details above',
      '2. Tap *Top Up Wallet* and send the amount',
      '3. Send your slip / screenshot',
      '4. Wait for admin verification ✅',
    ]),
    options: [{ label: '💳 Top Up Wallet', id: `${P}topup` }, HOME],
  });
});

add(['topup', 'deposit', 'reload'], {}, async (ctx) => {
  const amount = Math.floor(Number(digits(ctx.args[0])));
  if (!amount) return startWizard(ctx, 'topup');
  if (amount < config.MIN_TOPUP || amount > config.MAX_TOPUP) {
    return ctx.reply(`❌ Top-up amount must be between ${money(config.MIN_TOPUP)} and ${money(config.MAX_TOPUP)}.`);
  }
  if (!findImage(ctx.m, ctx.content)) return startWizard(ctx, 'topup', { amount });
  return createTopup(ctx, amount);
});

add(['mytopups'], {}, async (ctx) => {
  const list = await Topup.find({ user: ctx.user.id }).sort({ createdAt: -1 }).limit(10).lean();
  if (!list.length) return ctx.menu({ text: 'You have no top-up requests.', options: [{ label: '💳 Top Up Wallet', id: `${P}topup` }, HOME] });
  const icon = { pending: '⏳', approved: '✅', rejected: '❌' };
  await ctx.menu({
    text: box('MY TOP-UPS', list.map((t) => `${icon[t.status]} *${t.tid}* • ${money(t.amount)} • ${t.status}${t.note ? ` (${t.note})` : ''}`)),
    options: [{ label: '💳 Top Up Wallet', id: `${P}topup` }, HOME],
  });
});

// ---------------- Admin: panel ----------------

const ADMIN_SECTIONS = {
  products: {
    title: '📦 PRODUCTS & PLANS',
    options: [
      { label: '➕ Add product', id: `${P}addproduct` },
      { label: '➕ Add plan', id: `${P}addplan`, desc: 'Any number of days' },
      { label: '✏️ Edit plan', id: `${P}editplan`, desc: 'Change days or price' },
      { label: '🗑️ Remove plan', id: `${P}delplan` },
      { label: '🗑️ Remove product', id: `${P}delproduct` },
      { label: '🛒 View shop', id: `${P}shop` },
    ],
  },
  keys: {
    title: '🔑 KEY STOCK',
    options: [
      { label: '➕ Add keys', id: `${P}addkey` },
      { label: '📦 View stock', id: `${P}stock` },
      { label: '🗑️ Delete a key', id: `${P}delkey` },
    ],
  },
  payments: {
    title: '💳 PAYMENTS',
    options: [
      { label: '⏳ Pending top-ups', id: `${P}pending`, desc: 'Approve or reject slips' },
      { label: '🏦 Set payment details', id: `${P}setpay` },
    ],
  },
  wallet: {
    title: '💰 WALLETS',
    options: [
      { label: '➕ Add balance', id: `${P}addbal` },
      { label: '➖ Deduct balance', id: `${P}deductbal` },
      { label: '🔍 Check balance', id: `${P}checkbal` },
    ],
  },
  orders: {
    title: '📅 ORDERS',
    options: [
      { label: '🧾 Recent orders', id: `${P}orders` },
      { label: '📅 Add / remove days', id: `${P}extend` },
    ],
  },
  users: {
    title: '👥 USERS',
    options: [
      { label: '👤 User info', id: `${P}userinfo` },
      { label: '👥 Users list', id: `${P}users` },
      { label: '📊 Sales stats', id: `${P}stats` },
      { label: '📢 Broadcast', id: `${P}broadcast` },
      { label: '🚫 Ban user', id: `${P}ban` },
      { label: '✅ Unban user', id: `${P}unban` },
    ],
  },
  settings: {
    title: '⚙️ SETTINGS',
    options: [
      { label: '🖼️ Change logo', id: `${P}setlogo` },
      { label: '♻️ Reset logo', id: `${P}resetlogo` },
      { label: '🔘 Buttons on/off', id: `${P}buttons` },
      { label: '🛡️ Admins list', id: `${P}admins` },
      { label: '➕ Add admin', id: `${P}addadmin`, desc: 'Owner only' },
      { label: '➖ Remove admin', id: `${P}deladmin`, desc: 'Owner only' },
      { label: '📖 All commands', id: `${P}help` },
    ],
  },
};

add(['admin', 'adminmenu', 'panel'], { admin: true }, async (ctx) => {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const [todayOrders, pending, users] = await Promise.all([
    Order.aggregate([{ $match: { createdAt: { $gte: start } } }, { $group: { _id: null, c: { $sum: 1 }, s: { $sum: '$price' } } }]),
    Topup.countDocuments({ status: 'pending' }),
    User.countDocuments(),
  ]);
  const t = todayOrders[0] || { c: 0, s: 0 };
  await ctx.menu({
    image: true,
    text: box('ADMIN PANEL', [
      `📅 Today: *${t.c}* orders • *${money(t.s)}*`,
      `⏳ Pending top-ups: *${pending}*`,
      `👥 Users: *${users}*`,
    ]),
    buttonText: '🛡️ Open panel',
    options: [
      { label: '📦 Products & Plans', id: `${P}adm products` },
      { label: '🔑 Key Stock', id: `${P}adm keys` },
      { label: `💳 Payments${pending ? ` (${pending})` : ''}`, id: `${P}adm payments`, desc: pending ? `${pending} waiting for approval` : '' },
      { label: '💰 Wallets', id: `${P}adm wallet` },
      { label: '📅 Orders', id: `${P}adm orders` },
      { label: '👥 Users & Stats', id: `${P}adm users` },
      { label: '⚙️ Settings', id: `${P}adm settings` },
      HOME,
    ],
  });
});

add(['adm'], { admin: true }, async (ctx) => {
  const sec = ADMIN_SECTIONS[(ctx.args[0] || '').toLowerCase()];
  if (!sec) return runCommand(ctx, 'admin');
  await ctx.menu({ text: `🛡️ *${sec.title}*\n\nChoose an option:`, options: [...sec.options, { label: '⬅️ Back', id: `${P}admin` }] });
});

// ---------------- Admin: products & plans ----------------

add(['addproduct'], { admin: true, wiz: 'addproduct' }, async (ctx) => {
  const [name, desc = ''] = splitPipe(ctx.argText);
  if (!name) return startWizard(ctx, 'addproduct');
  const exists = await Product.findOne({ name: new RegExp(`^${escapeRe(name)}$`, 'i') });
  if (exists) {
    exists.active = true;
    if (desc) exists.desc = desc;
    await exists.save();
    return ctx.menu({ text: `✅ Product *${exists.name}* updated / re-enabled.`, options: [{ label: '➕ Add plan', id: `${P}addplan` }, ADMIN_HOME] });
  }
  await Product.create({ name, desc });
  await ctx.menu({ text: `✅ Product *${name}* added.\n\nNow add a plan for it.`, options: [{ label: '➕ Add plan', id: `${P}addplan` }, ADMIN_HOME] });
});

add(['delproduct'], { admin: true, wiz: 'delproduct' }, async (ctx) => {
  const name = ctx.argText.trim();
  const p = await Product.findOne({ name: new RegExp(`^${escapeRe(name)}$`, 'i') });
  if (!p) return ctx.reply('❌ Product not found.');
  p.active = false;
  await p.save();
  await Plan.updateMany({ product: p.name }, { active: false });
  await ctx.menu({ text: `🗑️ Product *${p.name}* and its plans were removed from the shop.`, options: [ADMIN_HOME] });
});

add(['addplan'], { admin: true, wiz: 'addplan' }, async (ctx) => {
  let parts = splitPipe(ctx.argText);
  if (parts.length < 3) {
    // Also allow: .addplan Drip Client 12 600
    const t = ctx.argText.trim().split(/\s+/);
    if (t.length >= 3) parts = [t.slice(0, -2).join(' '), t[t.length - 2], t[t.length - 1]];
  }
  const [name, d, pr] = parts;
  const days = Number(d);
  const price = Number(digits(pr));
  if (!name || !Number.isInteger(days) || days < 1 || !price) {
    return ctx.reply(`Usage: *${P}addplan <product> | <days> | <price>*\nExample: *${P}addplan Drip Client | 12 | 600*\n\nOr send *${P}addplan* for step-by-step.`);
  }
  const product = await Product.findOne({ name: new RegExp(`^${escapeRe(name)}$`, 'i'), active: true });
  if (!product) return ctx.reply(`❌ Product *${name}* not found. Add it first.`);
  const pid = await nextId('plan', 'P', 0);
  await Plan.create({ pid, product: product.name, days, price });
  await ctx.menu({
    text: `✅ *Plan added*\n\n🆔 ${pid}\n🎮 ${product.name}\n📅 ${days} days\n💵 ${money(price)}\n\nNow add keys for this plan.`,
    options: [{ label: '🔑 Add keys', id: `${P}addkey` }, { label: '➕ Another plan', id: `${P}addplan` }, ADMIN_HOME],
  });
});

add(['editplan'], { admin: true, wiz: 'editplan' }, async (ctx) => {
  let parts = splitPipe(ctx.argText);
  if (parts.length < 2) parts = ctx.argText.trim().split(/\s+/);
  const [id, d, pr] = parts;
  const plan = await Plan.findOne({ pid: (id || '').toUpperCase() });
  if (!plan) return ctx.reply(`Usage: *${P}editplan <planId> | <days> | <price>*`);
  const days = Number(d);
  if (d && (!Number.isInteger(days) || days < 1)) return ctx.reply('❌ Days must be a whole number above 0.');
  if (d) plan.days = days;
  if (pr && Number(digits(pr))) plan.price = Number(digits(pr));
  plan.active = true;
  await plan.save();
  await ctx.menu({ text: `✅ Plan *${plan.pid}* updated\n\n🎮 ${plan.product}\n📅 ${plan.days} days\n💵 ${money(plan.price)}`, options: [ADMIN_HOME] });
});

add(['delplan'], { admin: true, wiz: 'delplan' }, async (ctx) => {
  const pid = (ctx.args[0] || '').toUpperCase();
  const r = await Plan.updateOne({ pid }, { active: false });
  if (!r.matchedCount) return ctx.reply('❌ Plan not found.');
  await ctx.menu({ text: `🗑️ Plan *${pid}* removed from the shop.\n(Unsold keys are kept.)`, options: [ADMIN_HOME] });
});

// ---------------- Admin: keys ----------------

add(['addkey', 'addkeys'], { admin: true, wiz: 'addkey' }, async (ctx) => {
  const first = ctx.argText.trim().split(/\s+/)[0] || '';
  const pid = first.toUpperCase();
  const plan = await Plan.findOne({ pid });
  if (!plan) return ctx.reply(`❌ Plan not found.\n\nUsage:\n*${P}addkey <planId>*\nKEY-1\nKEY-2`);
  const keys = [...new Set(ctx.argText.trim().slice(first.length).split(/[\n,]+/).map((k) => k.trim()).filter(Boolean))];
  if (!keys.length) return startWizard(ctx, 'addkey', { pid });
  let added = 0;
  try {
    const res = await Key.insertMany(keys.map((key) => ({ plan: pid, key })), { ordered: false });
    added = res.length;
  } catch (e) {
    added = e.insertedDocs?.length ?? e.result?.insertedCount ?? 0;
  }
  const stock = await Key.countDocuments({ plan: pid, used: false });
  await ctx.menu({
    text: `✅ Added *${added}* key(s) to *${pid}* (${plan.product} – ${plan.days}d)${keys.length - added ? `\n⚠️ ${keys.length - added} duplicate(s) skipped` : ''}\n📦 Stock now: *${stock}*`,
    options: [{ label: '➕ Add more keys', id: `${P}addkey` }, ADMIN_HOME],
  });
});

add(['stock'], { admin: true }, async (ctx) => {
  const pid = (ctx.args[0] || '').toUpperCase();
  if (pid) {
    const plan = await Plan.findOne({ pid }).lean();
    if (!plan) return ctx.reply('❌ Plan not found.');
    const keys = await Key.find({ plan: pid, used: false }).sort({ createdAt: 1 }).limit(50).lean();
    return ctx.menu({ text: box(`STOCK ${pid}`, [`${plan.product} • ${plan.days}d • ${money(plan.price)}`, `Unsold: ${keys.length}`, '', ...keys.map((k) => k.key)]), options: [{ label: '⬅️ All stock', id: `${P}stock` }, ADMIN_HOME] });
  }
  const plans = await Plan.find({ active: true }).sort({ product: 1, days: 1 }).lean();
  if (!plans.length) return ctx.menu({ text: 'No plans yet.', options: [{ label: '➕ Add plan', id: `${P}addplan` }, ADMIN_HOME] });
  const lines = [];
  const options = [];
  for (const pl of plans) {
    const s = await Key.countDocuments({ plan: pl.pid, used: false });
    const sold = await Key.countDocuments({ plan: pl.pid, used: true });
    lines.push(`${s <= LOW_STOCK ? '⚠️' : '📦'} *${pl.pid}* ${pl.product} ${pl.days}d → ${s} left • ${sold} sold`);
    options.push({ label: `${pl.pid} • ${pl.product} ${pl.days}d`, id: `${P}stock ${pl.pid}`, desc: `${s} left`, section: 'View keys' });
  }
  options.push({ label: '➕ Add keys', id: `${P}addkey`, section: 'Actions' }, { ...ADMIN_HOME, section: 'Actions' });
  await ctx.menu({ text: box('STOCK', lines), options });
});

add(['delkey'], { admin: true, wiz: 'delkey' }, async (ctx) => {
  const pid = (ctx.args[0] || '').toUpperCase();
  const key = ctx.args.slice(1).join(' ');
  if (!pid || !key) return startWizard(ctx, 'delkey');
  const r = await Key.deleteOne({ plan: pid, key, used: false });
  await ctx.menu({ text: r.deletedCount ? '🗑️ Key deleted.' : '❌ Unsold key not found.', options: [ADMIN_HOME] });
});

// ---------------- Admin: payments ----------------

add(['setpay'], { admin: true, wiz: 'setpay' }, async (ctx) => {
  await setSetting('paydetails', ctx.argText.trim());
  await ctx.menu({ text: `✅ Payment details updated:\n\n${ctx.argText.trim()}`, options: [ADMIN_HOME] });
});

add(['pending'], { admin: true }, async (ctx) => {
  const list = await Topup.find({ status: 'pending' }).sort({ createdAt: 1 }).limit(20).select('-slip').lean();
  if (!list.length) return ctx.menu({ text: '✅ No pending top-ups.', options: [ADMIN_HOME] });
  await ctx.menu({
    text: box('PENDING TOP-UPS', list.map((t) => `⏳ *${t.tid}* • ${money(t.amount)} • wa.me/${t.user}`)),
    buttonText: '🔍 Review',
    options: [...list.map((t) => ({ label: `${t.tid} • ${money(t.amount)}`, id: `${P}review ${t.tid}`, desc: `wa.me/${t.user} • ${fmtDate(t.createdAt)}` })), ADMIN_HOME],
  });
});

add(['review'], { admin: true }, async (ctx) => {
  const tid = (ctx.args[0] || '').toUpperCase();
  const t = await Topup.findOne({ tid }).lean();
  if (!t) return ctx.reply('❌ Top-up not found.');
  const u = await User.findOne({ id: t.user }).lean();
  const text = `💳 *Top-up ${t.tid}*\n\n👤 wa.me/${t.user}${u?.name ? ` (${u.name})` : ''}\n💵 Amount: *${money(t.amount)}*\n💰 Balance: ${money(u?.balance || 0)}\n📌 Status: *${t.status}*\n🕒 ${fmtDate(t.createdAt)}`;
  const options = t.status === 'pending'
    ? [{ label: '✅ Approve', id: `${P}approve ${t.tid}` }, { label: '❌ Reject', id: `${P}reject ${t.tid}` }, { label: '⬅️ Back', id: `${P}pending` }]
    : [{ label: '⬅️ Back', id: `${P}pending` }];
  await ctx.menu({ text, image: t.slip ? Buffer.from(t.slip.buffer || t.slip) : false, options });
});

add(['approve', 'verify', 'accept'], { admin: true }, async (ctx) => {
  const tid = (ctx.args[0] || '').toUpperCase();
  if (!tid) return runCommand(ctx, 'pending');
  const override = Number(digits(ctx.args[1]));
  // Atomic: only one admin can approve a request, and only once
  const t = await Topup.findOneAndUpdate(
    { tid, status: 'pending' },
    { $set: { status: 'approved', handledBy: ctx.user.id, handledAt: new Date(), ...(override ? { amount: override } : {}) } },
    { new: true }
  );
  if (!t) {
    const ex = await Topup.findOne({ tid }).select('status').lean();
    return ctx.reply(ex ? `⚠️ ${tid} is already *${ex.status}*.` : '❌ Top-up request not found.');
  }
  await getOrCreateUser(t.user);
  const u = await changeBalance(t.user, t.amount, 'credit', `Top-up ${tid} verified`, ctx.user.id);
  await ctx.menu({
    text: `✅ *${tid}* approved\n👤 wa.me/${t.user}\n💵 +${money(t.amount)}\n💰 New balance: ${money(u.balance)}`,
    options: [{ label: '⏳ Pending top-ups', id: `${P}pending` }, ADMIN_HOME],
  });
  try {
    await sendMenu(ctx.sock, await userJid(t.user), t.user, {
      text: box('PAYMENT VERIFIED ✅', [
        `🆔 Request ID: *${tid}*`,
        `💵 Amount added: *${money(t.amount)}*`,
        `💰 New balance: *${money(u.balance)}*`,
      ]),
      options: [{ label: '🛒 Shop Now', id: `${P}shop` }, HOME],
    });
  } catch (e) {
    console.error('Approve notify failed:', e.message);
  }
});

add(['reject', 'decline'], { admin: true }, async (ctx) => {
  const tid = (ctx.args[0] || '').toUpperCase();
  if (!tid) return runCommand(ctx, 'pending');
  const reason = ctx.args.slice(1).join(' ') || 'Payment could not be verified';
  const t = await Topup.findOneAndUpdate(
    { tid, status: 'pending' },
    { $set: { status: 'rejected', note: reason, handledBy: ctx.user.id, handledAt: new Date() } },
    { new: true }
  );
  if (!t) return ctx.reply('❌ Pending top-up not found.');
  await ctx.menu({
    text: `❌ *${tid}* rejected.\n\nTip: add a reason → ${P}reject ${tid} <reason>`,
    options: [{ label: '⏳ Pending top-ups', id: `${P}pending` }, ADMIN_HOME],
  });
  try {
    await sendMenu(ctx.sock, await userJid(t.user), t.user, {
      text: `❌ *Top-up rejected*\n\n🆔 ${tid}\n💵 ${money(t.amount)}\n📝 Reason: ${reason}\n\nIf you think this is a mistake, contact the owner.`,
      options: [{ label: '📞 Contact Owner', id: `${P}owner` }, { label: '💳 Try Again', id: `${P}topup` }],
    });
  } catch (e) {
    console.error('Reject notify failed:', e.message);
  }
});

// ---------------- Admin: wallet ----------------

add(['addbal', 'addmoney', 'addbalance'], { admin: true, wiz: 'addbal' }, async (ctx) => {
  const num = getTarget(ctx);
  const amount = Number(digits(ctx.args[1]));
  if (!num || !amount) return startWizard(ctx, 'addbal', num ? { num } : {});
  await getOrCreateUser(num, toJid(num));
  const u = await changeBalance(num, amount, 'credit', ctx.args.slice(2).join(' ') || 'Added by admin', ctx.user.id);
  await ctx.menu({ text: `✅ Added ${money(amount)} to wa.me/${num}\n💰 New balance: ${money(u.balance)}`, options: [ADMIN_HOME] });
  await notifyUser(ctx.sock, num, `💰 *${money(amount)}* has been added to your wallet.\nNew balance: *${money(u.balance)}*`);
});

add(['deductbal', 'removebal', 'delbal'], { admin: true, wiz: 'deductbal' }, async (ctx) => {
  const num = getTarget(ctx);
  const amount = Number(digits(ctx.args[1]));
  if (!num || !amount) return startWizard(ctx, 'deductbal', num ? { num } : {});
  const u = await changeBalance(num, -amount, 'debit', ctx.args.slice(2).join(' ') || 'Deducted by admin', ctx.user.id);
  if (!u) {
    const cur = await User.findOne({ id: num }).lean();
    return ctx.reply(`❌ Not enough balance. Current: ${money(cur?.balance || 0)}`);
  }
  await ctx.menu({ text: `✅ Deducted ${money(amount)} from wa.me/${num}\n💰 New balance: ${money(u.balance)}`, options: [ADMIN_HOME] });
  await notifyUser(ctx.sock, num, `➖ *${money(amount)}* was deducted from your wallet.\nNew balance: *${money(u.balance)}*`);
});

add(['checkbal'], { admin: true, wiz: 'checkbal' }, async (ctx) => {
  const num = getTarget(ctx);
  if (!num) return startWizard(ctx, 'checkbal');
  const u = await User.findOne({ id: num }).lean();
  await ctx.menu({ text: u ? `👤 wa.me/${num}\n💰 Balance: *${money(u.balance)}*` : '❌ User not found.', options: [ADMIN_HOME] });
});

// ---------------- Admin: orders / days ----------------

add(['extend', 'adddays', 'setdays'], { admin: true, wiz: 'extend' }, async (ctx) => {
  const oid = (ctx.args[0] || '').toUpperCase();
  const d = Number(ctx.args[1]);
  if (!oid || !Number.isInteger(d) || d === 0) return startWizard(ctx, 'extend', oid ? { oid } : {});
  const o = await Order.findOne({ oid });
  if (!o) return ctx.reply('❌ Order not found.');
  const base = d > 0 && o.expiresAt < new Date() ? new Date() : o.expiresAt;
  o.expiresAt = new Date(base.getTime() + d * 86400000);
  o.days += d;
  o.reminded = false;
  await o.save();
  await ctx.menu({ text: `✅ *${oid}* ${d > 0 ? 'extended by' : 'reduced by'} ${Math.abs(d)} day(s)\n⏳ New expiry: ${fmtDate(o.expiresAt)}`, options: [ADMIN_HOME] });
  await notifyUser(ctx.sock, o.user, `📅 Your order *${oid}* (${o.product}) was ${d > 0 ? 'extended by' : 'reduced by'} *${Math.abs(d)} day(s)*.\n⏳ New expiry: *${fmtDate(o.expiresAt)}*`);
});

add(['orders', 'sales'], { admin: true }, async (ctx) => {
  const num = getTarget(ctx);
  const list = await Order.find(num ? { user: num } : {}).sort({ createdAt: -1 }).limit(15).lean();
  if (!list.length) return ctx.menu({ text: 'No orders found.', options: [ADMIN_HOME] });
  await ctx.menu({
    text: box(num ? `ORDERS ${num}` : 'RECENT ORDERS', list.map((o) => `🧾 *${o.oid}* • ${o.product} ${o.days}d • ${money(o.price)} • wa.me/${o.user} • ${daysLeft(o.expiresAt)}d left`)),
    options: [{ label: '📅 Add / remove days', id: `${P}extend` }, ADMIN_HOME],
  });
});

// ---------------- Admin: users ----------------

add(['userinfo', 'user'], { admin: true, wiz: 'userinfo' }, async (ctx) => {
  const num = getTarget(ctx);
  if (!num) return startWizard(ctx, 'userinfo');
  const u = await User.findOne({ id: num }).lean();
  if (!u) return ctx.reply('❌ User not found.');
  const orders = await Order.countDocuments({ user: num });
  const active = await Order.countDocuments({ user: num, expiresAt: { $gt: new Date() } });
  await ctx.menu({
    text: box('USER INFO', [
      `👤 ${u.name || '-'} (wa.me/${u.id})`,
      `💰 Balance: ${money(u.balance)}`,
      `🛍️ Spent: ${money(u.totalSpent)}`,
      `🧾 Orders: ${orders} (${active} active)`,
      `🚫 Banned: ${u.banned ? 'Yes' : 'No'}`,
      `📅 Joined: ${fmtDate(u.createdAt)}`,
    ]),
    options: [
      { label: '➕ Add balance', id: `${P}addbal ${num}` },
      { label: u.banned ? '✅ Unban' : '🚫 Ban', id: `${P}${u.banned ? 'unban' : 'ban'} ${num}` },
      ADMIN_HOME,
    ],
  });
});

add(['ban'], { admin: true, wiz: 'ban' }, async (ctx) => {
  const num = getTarget(ctx);
  if (!num) return startWizard(ctx, 'ban');
  if ((await getAdmins()).includes(num)) return ctx.reply('❌ You cannot ban an admin.');
  await User.updateOne({ id: num }, { $set: { banned: true }, $setOnInsert: { jid: toJid(num) } }, { upsert: true });
  await ctx.menu({ text: `🚫 wa.me/${num} banned.`, options: [ADMIN_HOME] });
});

add(['unban'], { admin: true, wiz: 'unban' }, async (ctx) => {
  const num = getTarget(ctx);
  if (!num) return startWizard(ctx, 'unban');
  await User.updateOne({ id: num }, { banned: false });
  await ctx.menu({ text: `✅ wa.me/${num} unbanned.`, options: [ADMIN_HOME] });
});

add(['users'], { admin: true }, async (ctx) => {
  const total = await User.countDocuments();
  const banned = await User.countDocuments({ banned: true });
  const top = await User.find({ balance: { $gt: 0 } }).sort({ balance: -1 }).limit(10).lean();
  await ctx.menu({
    text: box('USERS', [
      `👥 Total: ${total}`,
      `🚫 Banned: ${banned}`,
      '',
      '💰 *Top wallet balances*',
      ...(top.length ? top.map((u, i) => `${i + 1}. wa.me/${u.id} – ${money(u.balance)}`) : ['None']),
    ]),
    options: [{ label: '👤 User info', id: `${P}userinfo` }, ADMIN_HOME],
  });
});

add(['stats'], { admin: true }, async (ctx) => {
  const sum = async (match) => {
    const r = await Order.aggregate([{ $match: match }, { $group: { _id: null, c: { $sum: 1 }, s: { $sum: '$price' } } }]);
    return r[0] || { c: 0, s: 0 };
  };
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const monthAgo = new Date(Date.now() - 30 * 86400000);
  const [all, today, month] = await Promise.all([sum({}), sum({ createdAt: { $gte: startOfDay } }), sum({ createdAt: { $gte: monthAgo } })]);
  const pending = await Topup.countDocuments({ status: 'pending' });
  const wallets = await User.aggregate([{ $group: { _id: null, s: { $sum: '$balance' } } }]);
  await ctx.menu({
    text: box('SALES STATS', [
      `📅 Today: ${today.c} orders • ${money(today.s)}`,
      `🗓️ Last 30 days: ${month.c} orders • ${money(month.s)}`,
      `📈 All time: ${all.c} orders • ${money(all.s)}`,
      '',
      `👥 Users: ${await User.countDocuments()}`,
      `💰 Money in wallets: ${money(wallets[0]?.s || 0)}`,
      `⏳ Pending top-ups: ${pending}`,
    ]),
    options: [ADMIN_HOME],
  });
});

add(['broadcast', 'bc'], { admin: true, wiz: 'broadcast' }, async (ctx) => {
  const text = ctx.argText.trim();
  const users = await User.find({ banned: false }).lean();
  await ctx.reply(`📢 Sending to ${users.length} users...`);
  let ok = 0;
  const logo = await getLogo();
  for (const u of users) {
    try {
      await ctx.sock.sendMessage(u.jid || toJid(u.id), { image: logo, caption: `📢 *${config.BOT_NAME}*\n\n${text}\n\n_Send *menu* to open the shop_` });
      ok++;
    } catch {}
    await new Promise((r) => setTimeout(r, 1500)); // avoid WhatsApp spam limits
  }
  await ctx.menu({ text: `✅ Broadcast sent to ${ok}/${users.length} users.`, options: [ADMIN_HOME] });
});

// ---------------- Admin: settings ----------------

add(['setlogo'], { admin: true, wiz: 'setlogo', wizImage: true }, async (ctx) => {
  try {
    const buf = await downloadImage(ctx);
    if (!buf) return startWizard(ctx, 'setlogo');
    await setLogo(buf);
    resetLogoMedia();
    await ctx.menu({ image: true, text: '✅ Logo updated! This is the new logo.', options: [ADMIN_HOME] });
  } catch {
    await ctx.reply('❌ Could not download the image. Please try again.');
  }
});

add(['resetlogo'], { admin: true }, async (ctx) => {
  await resetLogo();
  resetLogoMedia();
  await ctx.menu({ image: true, text: '✅ Logo reset to the default.', options: [ADMIN_HOME] });
});

add(['buttons'], { admin: true }, async (ctx) => {
  const arg = (ctx.args[0] || '').toLowerCase();
  if (arg === 'on' || arg === 'off') {
    await setButtons(arg === 'on');
    return ctx.menu({ text: `🔘 Buttons are now *${arg.toUpperCase()}*.${arg === 'off' ? '\nMenus will use numbers only.' : ''}`, options: [ADMIN_HOME] });
  }
  const on = await buttonsEnabled();
  await ctx.menu({
    text: `🔘 Buttons are *${on ? 'ON' : 'OFF'}*\n\nIf users can't see the buttons, turn them OFF – menus will still work with numbers.`,
    options: [{ label: '🟢 Turn ON', id: `${P}buttons on` }, { label: '🔴 Turn OFF', id: `${P}buttons off` }, ADMIN_HOME],
  });
});

add(['addadmin'], { owner: true, wiz: 'addadmin' }, async (ctx) => {
  const num = getTarget(ctx);
  if (!num) return startWizard(ctx, 'addadmin');
  const list = (await getSetting('admins', [])) || [];
  if (!list.includes(num)) list.push(num);
  await setSetting('admins', list);
  await ctx.menu({ text: `✅ wa.me/${num} is now an admin.`, options: [ADMIN_HOME] });
});

add(['deladmin'], { owner: true, wiz: 'deladmin' }, async (ctx) => {
  const num = getTarget(ctx);
  if (!num) return startWizard(ctx, 'deladmin');
  await setSetting('admins', ((await getSetting('admins', [])) || []).filter((a) => a !== num));
  await ctx.menu({ text: `✅ wa.me/${num} removed from admins.`, options: [ADMIN_HOME] });
});

add(['admins'], { admin: true }, async (ctx) => {
  const extra = (await getSetting('admins', [])) || [];
  await ctx.menu({
    text: box('ADMINS', ['👑 *Owners*', ...config.OWNER_NUMBERS.map((o) => `wa.me/${o}`), '', '🛡️ *Admins*', ...(extra.length ? extra.map((a) => `wa.me/${a}`) : ['None'])]),
    options: [{ label: '➕ Add admin', id: `${P}addadmin` }, { label: '➖ Remove admin', id: `${P}deladmin` }, ADMIN_HOME],
  });
});

// ============================================================
//  Main entry
// ============================================================

const GREETING = /^(hi+|hello|hey|menu|start|help|shop)$/i;

export async function handleMessage(sock, m) {
  const content = normalizeMessageContent(m.message);
  const chat = m.key.remoteJid;
  const isGroup = chat.endsWith('@g.us');
  if (isGroup && !config.ALLOW_GROUPS) return;

  const sender = getSender(m, sock);
  if (!sender.id) return;

  const botNum = bare(sock.user?.id);
  const chatNum = bare(chat);
  const selfChat = !isGroup && (chatNum === botNum || (sock.user?.lid && chatNum === bare(sock.user.lid)));

  let text = (getButtonReply(content) || getText(content)).trim();
  const sess = getSession(sender.id);
  let wizardInput = false;

  if (!text.startsWith(P)) {
    // The owner chatting normally from the bot phone: only react in the "You" chat
    if (m.key.fromMe && !selfChat) return;
    if (sess?.wiz) wizardInput = true;
    else if (/^\d{1,2}$/.test(text) && sess?.options?.[text]) text = sess.options[text];
    else if (!isGroup && GREETING.test(text)) text = `${P}menu`;
    else return;
    if (!wizardInput && !text.startsWith(P)) return;
  }

  const admins = await getAdmins();
  const isOwner = config.OWNER_NUMBERS.includes(sender.id) || sender.id === botNum;
  const isAdmin = isOwner || admins.includes(sender.id);

  const user = await getOrCreateUser(sender.id, isGroup ? sender.jid : chat, m.key.fromMe ? undefined : m.pushName);
  if (user.banned && !isAdmin) return;

  const ctx = {
    sock, m, content, chat, user, isOwner, isAdmin, pushName: m.pushName, args: [], argText: '',
    reply: (t) => sock.sendMessage(chat, { text: t }, { quoted: m }),
    menu: (opts) => sendMenu(sock, chat, user.id, { quoted: m, ...opts }),
  };

  try {
    if (wizardInput) {
      console.log(`[WIZ] ${sess.wiz.name} input from ${sender.id}`);
      return await handleWizardInput(ctx, text);
    }
    const body = text.slice(P.length).trim();
    const rawCmd = body.split(/\s+/)[0] || '';
    const name = rawCmd.toLowerCase();
    if (!commands[name]) return;
    console.log(`[CMD] ${P}${name} from ${sender.id} in ${chat}`);
    // Any new command ends an unfinished wizard
    if (sess?.wiz && name !== 'cancel') updateSession(sender.id, { wiz: null });
    // argText keeps new lines (needed for .addkey and .setpay)
    const argText = body.slice(rawCmd.length).replace(/^[ \t]+/, '').replace(/^\n/, '');
    await runCommand(ctx, name, argText);
  } catch (e) {
    console.error('Handler error:', e);
    await ctx.reply('⚠️ Something went wrong. Please try again.');
  }
}

// ============================================================
//  Expiry reminders (runs every hour)
// ============================================================

export function startExpiryReminder(getSock) {
  const run = async () => {
    const sock = getSock();
    if (!sock?.user) return; // not connected right now
    try {
      const soon = new Date(Date.now() + 24 * 3600000);
      const list = await Order.find({ reminded: false, expiresAt: { $gt: new Date(), $lte: soon } }).lean();
      for (const o of list) {
        try {
          await sendMenu(sock, await userJid(o.user), o.user, {
            text: `⏰ *Expiry reminder*\n\nYour *${o.product}* key (order *${o.oid}*) expires on *${fmtDate(o.expiresAt)}*.`,
            options: [{ label: '🛒 Renew now', id: `${P}shop` }],
          });
        } catch (e) {
          console.error('Reminder send failed:', e.message);
        }
        await Order.updateOne({ _id: o._id }, { reminded: true });
      }
    } catch (e) {
      console.error('Expiry reminder error:', e.message);
    }
  };
  setTimeout(run, 60 * 1000);
  return setInterval(run, 60 * 60 * 1000);
}
