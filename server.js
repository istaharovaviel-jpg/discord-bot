'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { Client, GatewayIntentBits, Events, REST, Routes } = require('discord.js');

try { process.loadEnvFile(path.join(__dirname, '.env')); } catch {}

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const BOT_TOKEN_ENV = (process.env.BOT_TOKEN || '').trim();
let PANEL_PASSWORD = process.env.PANEL_PASSWORD || '';

if (!PANEL_PASSWORD && !BOT_TOKEN_ENV) {
  PANEL_PASSWORD = crypto.randomBytes(18).toString('base64url');
  fs.mkdirSync(__dirname, { recursive: true });
  fs.appendFileSync(path.join(__dirname, '.env'), `\nPANEL_PASSWORD=${PANEL_PASSWORD}\n`, { mode: 0o600 });
  console.log('A panel password was created in .env');
}
if (PANEL_PASSWORD && PANEL_PASSWORD.length < 8) {
  console.error('PANEL_PASSWORD must be at least 8 characters');
  process.exit(1);
}

const HEADLESS = !PANEL_PASSWORD && Boolean(BOT_TOKEN_ENV);
let state = { token: BOT_TOKEN_ENV || null, shouldRun: Boolean(BOT_TOKEN_ENV) };
try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch {}
if (BOT_TOKEN_ENV) {
  state.token = BOT_TOKEN_ENV;
  state.shouldRun = true;
}

function saveState() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, STATE_FILE);
}

const commands = [
  { name: 'פינג', description: 'בודק שהבוט מחובר', contexts: [0] },
  { name: 'עזרה', description: 'מציג את פקודות הבוט', contexts: [0] },
  { name: 'שרת', description: 'מציג מידע על השרת', contexts: [0] },
  { name: 'נקה', description: 'מוחק הודעות', default_member_permissions: '8192', contexts: [0],
    options: [{ type: 4, name: 'כמות', description: 'מספר הודעות (1-100)', required: true, min_value: 1, max_value: 100 }] },
];

let client = null;
let bot = { status: 'offline', tag: null, error: null };
let noContent = false;

async function registerCommands(c) {
  await c.application.commands.set(commands);
  return c.guilds.cache.size;
}

function attachBot(c) {
  c.on(Events.ClientReady, () => {
    bot.status = 'online';
    bot.tag = c.user.tag;
    bot.error = noContent ? 'הפעלו Message Content Intent בפורטל של דיסקורד.' : null;
    registerCommands(c).then(n => console.log(`Commands registered in ${n} server(s)`))
      .catch(e => { bot.error = e.message; console.error(e); });
  });
  c.on(Events.InteractionCreate, async i => {
    if (!i.isChatInputCommand()) return;
    try {
      if (i.commandName === 'פינג') {
        await i.reply(`🏓 פונג! ${Math.round(c.ws.ping)}ms`);
      } else if (i.commandName === 'עזרה') {
        await i.reply({ content: commands.map(x => `**/${x.name}** — ${x.description}`).join('\n'), flags: 64 });
      } else if (i.commandName === 'שרת') {
        await i.reply(`👥 חברים: **${i.guild.memberCount}**\n🚀 שרת: **${i.guild.name}**`);
      } else if (i.commandName === 'נקה') {
        if (!i.memberPermissions.has('8192')) return i.reply({ content: 'אין לך הרשאה לנקות הודעות.', flags: 64 });
        const amount = i.options.getInteger('כמות');
        await i.deferReply({ flags: 64 });
        const deleted = await i.channel.bulkDelete(amount, true);
        await i.editReply(`🧹 נמחקו ${deleted.size} הודעות.`);
      }
    } catch (e) {
      console.error('Interaction error:', e);
      if (i.isRepliable()) {
        const reply = { content: 'משהו השתבש. נסו שוב.', flags: 64 };
        await (i.deferred || i.replied ? i.followUp(reply) : i.reply(reply)).catch(() => {});
      }
    }
  });
  c.on(Events.Error, e => console.error('Discord error:', e.message));
}

async function startBot() {
  if (client) return bot;
  if (!state.token) throw new Error('Missing bot token');
  bot = { status: 'connecting', tag: null, error: null };
  const c = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      ...(noContent ? [] : [GatewayIntentBits.MessageContent]),
    ],
  });
  client = c;
  attachBot(c);
  try {
    await c.login(state.token);
  } catch (err) {
    await c.destroy().catch(() => {});
    client = null;
    bot.status = 'offline';
    bot.error = /disallowed intents/i.test(err.message)
      ? 'הפעילו את Server Members Intent ו-Message Content Intent בפורטל של דיסקורד.'
      : 'התחברות נכשלה: ' + err.message;
    throw err;
  }
  return bot;
}

async function stopBot() {
  noContent = false;
  const c = client;
  client = null;
  bot = { status: 'offline', tag: null, error: null };
  if (c) await c.destroy().catch(() => {});
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  next();
});

const sessions = new Map();
const attempts = new Map();
const getCookie = (req, name) => {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return decodeURIComponent(value.join('='));
  }
  return null;
};
const isAuthed = req => {
  const sid = getCookie(req, 'sid');
  const exp = sid && sessions.get(sid);
  if (!exp) return false;
  if (exp < Date.now()) { sessions.delete(sid); return false; }
  return true;
};
function requireAuth(req, res, next) {
  if (isAuthed(req)) return next();
  res.status(401).json({ error: 'יש להתחבר' });
}

function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(a).digest();
  const y = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(x, y);
}

app.get('/api/status', requireAuth, (req, res) => res.json({
  ...bot,
  guilds: client?.guilds?.cache.size || 0,
  hasToken: Boolean(state.token),
  tokenHint: state.token ? '••••' + state.token.slice(-4) : null,
}));
app.post('/api/login', (req, res) => {
  if (!PANEL_PASSWORD) return res.status(403).json({ error: 'חיבור דרך ENV בלבד' });
  const ip = req.ip;
  const attempt = attempts.get(ip) || { count: 0, until: 0 };
  if (attempt.count >= 8 && attempt.until > Date.now()) {
    return res.status(429).json({ error: 'נסו שוב בעוד 15 דקות' });
  }
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (!safeEqual(password, PANEL_PASSWORD)) {
    if (attempt.until < Date.now()) attempts.set(ip, { count: 1, until: Date.now() + 15 * 60 * 1000 });
    else attempts.set(ip, { count: attempt.count + 1, until: attempt.until });
    return res.status(401).json({ error: 'סיסמה שגויה' });
  }
  attempts.delete(ip);
  const sid = crypto.randomBytes(32).toString('hex');
  sessions.set(sid, Date.now() + 7 * 24 * 60 * 60 * 1000);
  res.setHeader('Set-Cookie', `sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${req.secure ? '; Secure' : ''}`);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => {
  const sid = getCookie(req, 'sid');
  if (sid) sessions.delete(sid);
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  res.json({ ok: true });
});

let busy = false;
function action(fn) {
  return async (req, res) => {
    if (busy) return res.status(409).json({ error: 'פעולה אחרת מתבצעת' });
    busy = true;
    try { await fn(req, res); }
    catch (e) { console.error(e); res.status(400).json({ error: e.message }); }
    finally { busy = false; }
  };
}

app.post('/api/start', requireAuth, action(async (req, res) => {
  const incoming = typeof req.body.token === 'string' ? req.body.token.trim() : '';
  if (incoming) {
    if (incoming.length < 30 || /\s/.test(incoming)) throw new Error('טוקן לא תקין');
    if (client) throw new Error('כבה את הבוט לפני החלפת טוקן');
    state.token = incoming;
  }
  await startBot();
  state.shouldRun = true;
  saveState();
  res.json({ ok: true, status: bot.status });
}));
app.post('/api/stop', requireAuth, action(async (req, res) => {
  state.shouldRun = false;
  saveState();
  await stopBot();
  res.json({ ok: true, status: bot.status });
}));
app.post('/api/forget-token', requireAuth, action(async (req, res) => {
  await stopBot();
  state.token = null;
  state.shouldRun = false;
  saveState();
  res.json({ ok: true });
}));
app.post('/api/commands', requireAuth, action(async (req, res) => {
  if (!client?.isReady()) throw new Error('הבוט צריך להיות מחובר');
  const count = await registerCommands(client);
  res.json({ ok: true, count });
}));

app.get('/health', (req, res) => res.json({ ok: true }));
app.use(express.static(path.join(__dirname, 'public')));

async function autoStart() {
  if (state.shouldRun && state.token) {
    try { await startBot(); } catch (e) { console.error('Auto-start failed:', e.message); }
  }
}

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Panel is running on port ${PORT}`);
  autoStart();
});

setInterval(() => {
  if (state.shouldRun && state.token && !client && !busy) {
    startBot().catch(e => console.error('Retry failed:', e.message));
  }
}, 60 * 1000);

async function shutdown() {
  await stopBot();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
