'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const {
  Client, GatewayIntentBits, Events, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  EmbedBuilder, MessageFlags, PermissionFlagsBits: P,
} = require('discord.js');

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
  { name: 'נקה', description: 'מוחק הודעות', default_member_permissions: String(P.ManageMessages), contexts: [0],
    options: [{ type: 4, name: 'כמות', description: 'מספר הודעות (1-100)', required: true, min_value: 1, max_value: 100 }] },
  { name: 'אימות', description: 'שולח כפתור אימות שמעניק תפקיד', default_member_permissions: String(P.Administrator), contexts: [0],
    options: [{ type: 8, name: 'תפקיד', description: 'התפקיד שיינתן אחרי אימות', required: true }] },
];

let client = null;
let bot = { status: 'offline', tag: null, error: null };
let noContent = false;
let customCommands = new Map();
const builtInCommandNames = new Set(commands.map(command => command.name));

async function registerCommands(c) {
  const existing = await c.application.commands.fetch();
  const preserved = [...existing.values()]
    .filter(command => !builtInCommandNames.has(command.name))
    .map(command => command.toJSON());
  const registered = await c.application.commands.set([...commands, ...preserved]);
  customCommands = new Map();
  for (const command of registered.values()) {
    if (builtInCommandNames.has(command.name)) continue;
    const option = command.options[0];
    if (option?.type === 8 && option.name === 'תפקיד') {
      customCommands.set(command.name, { name: command.name, description: command.description, action: 'verify' });
    } else if (option?.type === 3 && option.name === 'הודעה') {
      customCommands.set(command.name, { name: command.name, description: command.description, action: 'reply' });
    }
  }
  return c.guilds.cache.size;
}

function validateRole(guild, botMember, role) {
  const riskyPermissions = [
    P.Administrator, P.ManageGuild, P.ManageChannels, P.ManageRoles,
    P.ManageMessages, P.BanMembers, P.KickMembers, P.ModerateMembers,
  ];
  if (role.managed || role.id === guild.id || role.permissions.any(riskyPermissions)) {
    return 'בחר תפקיד רגיל ללא הרשאות ניהול.';
  }
  if (!botMember.permissions.has(P.ManageRoles) || botMember.roles.highest.comparePositionTo(role) <= 0) {
    return 'לבוט חסרה הרשאת Manage Roles או שהתפקיד שלו נמוך מדי.';
  }
  return null;
}

async function publishVerification(i, role) {
  const botMember = await i.guild.members.fetchMe();
  const problem = validateRole(i.guild, botMember, role);
  if (problem) return i.reply({ content: problem, flags: MessageFlags.Ephemeral });
  const button = new ButtonBuilder()
    .setCustomId(`verify:${role.id}`)
    .setLabel('אימות')
    .setStyle(ButtonStyle.Success);
  const card = new EmbedBuilder()
    .setColor(0x3ba55d)
    .setTitle('✅ אימות וחוקי השרת')
    .setDescription(`לחצו על הכפתור כדי לאשר את החוקים ולקבל את ${role}.`);
  await i.channel.send({
    embeds: [card],
    components: [new ActionRowBuilder().addComponents(button)],
    allowedMentions: { parse: [] },
  });
  return i.reply({ content: 'הודעת האימות נשלחה.', flags: MessageFlags.Ephemeral });
}

function attachBot(c) {
  c.on(Events.ClientReady, () => {
    bot.status = 'connecting';
    bot.tag = c.user.tag;
    bot.error = noContent ? 'הפעלו Message Content Intent בפורטל של דיסקורד.' : null;
    registerCommands(c)
      .then(n => console.log(`Commands registered in ${n} server(s)`))
      .catch(e => { bot.error = 'עדכון הפקודות נכשל: ' + e.message; console.error(e); })
      .finally(() => { bot.status = 'online'; });
  });
  c.on(Events.InteractionCreate, async i => {
    try {
      if (i.isButton() && i.customId.startsWith('verify:')) {
        if (!i.inGuild()) {
          return i.reply({ content: 'אפשר לבצע אימות רק בשרת.', flags: MessageFlags.Ephemeral });
        }
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const roleId = i.customId.slice('verify:'.length);
        const role = await i.guild.roles.fetch(roleId);
        if (!role) {
          return i.editReply('תפקיד האימות אינו זמין. בקשו ממנהל להגדיר אותו מחדש.');
        }
        const botMember = await i.guild.members.fetchMe();
        const problem = validateRole(i.guild, botMember, role);
        if (problem) {
          return i.editReply(problem);
        }
        const member = await i.guild.members.fetch(i.user.id);
        if (member.roles.cache.has(role.id)) return i.editReply('כבר אומתת ✅');
        await member.roles.add(role, 'Member completed server verification');
        return i.editReply(`אומתת בהצלחה! קיבלת את ${role}. ✅`);
      }

      if (!i.isChatInputCommand()) return;
      if (i.commandName === 'פינג') {
        await i.reply(`🏓 פונג! ${Math.round(c.ws.ping)}ms`);
      } else if (i.commandName === 'עזרה') {
        const allCommands = [
          ...commands.map(({ name, description }) => ({ name, description })),
          ...customCommands.values(),
        ];
        await i.reply({ content: allCommands.map(x => `**/${x.name}** — ${x.description}`).join('\n'), flags: 64 });
      } else if (i.commandName === 'שרת') {
        await i.reply(`👥 חברים: **${i.guild.memberCount}**\n🚀 שרת: **${i.guild.name}**`);
      } else if (i.commandName === 'נקה') {
        if (!i.memberPermissions.has('8192')) return i.reply({ content: 'אין לך הרשאה לנקות הודעות.', flags: 64 });
        const amount = i.options.getInteger('כמות');
        await i.deferReply({ flags: 64 });
        const deleted = await i.channel.bulkDelete(amount, true);
        await i.editReply(`🧹 נמחקו ${deleted.size} הודעות.`);
      } else if (i.commandName === 'אימות') {
        if (!i.memberPermissions?.has(P.Administrator)) {
          return i.reply({ content: 'רק מנהל יכול להגדיר הודעת אימות.', flags: MessageFlags.Ephemeral });
        }
        const role = i.options.getRole('תפקיד');
        await publishVerification(i, role);
      } else {
        const custom = customCommands.get(i.commandName);
        if (custom?.action === 'verify') {
          if (!i.memberPermissions?.has(P.Administrator)) {
            return i.reply({ content: 'רק מנהל יכול להגדיר הודעת אימות.', flags: MessageFlags.Ephemeral });
          }
          await publishVerification(i, i.options.getRole('תפקיד'));
        } else if (custom?.action === 'reply') {
          await i.reply({
            content: i.options.getString('הודעה'),
            allowedMentions: { parse: [] },
          });
        }
      }
    } catch (e) {
      console.error('Interaction error:', e);
      if (i.isRepliable()) {
        const reply = { content: 'משהו השתבש. בדקו את הרשאות הבוט ונסו שוב.', flags: MessageFlags.Ephemeral };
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

app.get('/api/custom-commands', requireAuth, (req, res) => {
  res.json({ commands: [...customCommands.values()] });
});
app.post('/api/custom-commands', requireAuth, action(async (req, res) => {
  if (!client?.isReady()) throw new Error('הבוט צריך להיות מחובר');
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  const instruction = typeof req.body.instruction === 'string' ? req.body.instruction.trim() : '';
  if (!/^[\p{Ll}\p{N}_-]{1,32}$/u.test(name)) {
    throw new Error('שם הפקודה חייב להכיל עד 32 אותיות קטנות, מספרים, מקף או קו תחתון.');
  }
  if (!instruction || instruction.length > 100) {
    throw new Error('תיאור הפעולה חייב להכיל בין תו אחד ל-100 תווים.');
  }
  const isVerification = /אימות|verify/i.test(instruction) && /תפקיד|רול|role/i.test(instruction);
  const isMessage = /הודעה|טקסט|message|reply/i.test(instruction);
  if (!isVerification && !isMessage) {
    throw new Error('כרגע אפשר ליצור פעולת אימות תפקיד או שליחת הודעה. תאר אחת מהן במילים שלך.');
  }
  const actionType = isVerification ? 'verify' : 'reply';
  const description = instruction;
  if (builtInCommandNames.has(name)) throw new Error('השם כבר שמור לפקודה מובנית.');

  const existing = await client.application.commands.fetch();
  if (existing.has(name)) throw new Error('כבר קיימת פקודה בשם הזה.');
  const preserved = [...existing.values()]
    .filter(command => !builtInCommandNames.has(command.name))
    .map(command => command.toJSON());
  if (commands.length + preserved.length >= 100) throw new Error('הגעת למגבלת 100 פקודות של Discord.');
  const custom = actionType === 'verify'
    ? {
      name, description, contexts: [0], default_member_permissions: String(P.Administrator),
      options: [{ type: 8, name: 'תפקיד', description: 'התפקיד שיינתן אחרי אימות', required: true }],
    }
    : {
      name, description, contexts: [0],
      options: [{ type: 3, name: 'הודעה', description: 'הטקסט שיישלח', required: true, max_length: 1900 }],
    };
  const registered = await client.application.commands.set([...commands, ...preserved, custom]);
  customCommands = new Map();
  for (const command of registered.values()) {
    if (builtInCommandNames.has(command.name)) continue;
    const option = command.options[0];
    if (option?.type === 8 && option.name === 'תפקיד') {
      customCommands.set(command.name, { name: command.name, description: command.description, action: 'verify' });
    } else if (option?.type === 3 && option.name === 'הודעה') {
      customCommands.set(command.name, { name: command.name, description: command.description, action: 'reply' });
    }
  }
  res.json({ ok: true, command: customCommands.get(name) });
}));
app.delete('/api/custom-commands/:name', requireAuth, action(async (req, res) => {
  if (!client?.isReady()) throw new Error('הבוט צריך להיות מחובר');
  const name = req.params.name;
  if (!customCommands.has(name)) throw new Error('הפקודה לא נמצאה או שהיא פקודה מובנית.');
  const existing = await client.application.commands.fetch();
  const preserved = [...existing.values()]
    .filter(command => !builtInCommandNames.has(command.name) && command.name !== name)
    .map(command => command.toJSON());
  const registered = await client.application.commands.set([...commands, ...preserved]);
  customCommands = new Map();
  for (const command of registered.values()) {
    if (builtInCommandNames.has(command.name)) continue;
    const option = command.options[0];
    if (option?.type === 8 && option.name === 'תפקיד') {
      customCommands.set(command.name, { name: command.name, description: command.description, action: 'verify' });
    } else if (option?.type === 3 && option.name === 'הודעה') {
      customCommands.set(command.name, { name: command.name, description: command.description, action: 'reply' });
    }
  }
  res.json({ ok: true });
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
