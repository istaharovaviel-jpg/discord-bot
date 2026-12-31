'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { Client, GatewayIntentBits, Events, PermissionFlagsBits: P } = require('discord.js');
const {
  attach: attachLegacyBot,
  registerCommands: registerLegacyCommands,
  redeem,
  setAiKey,
  hasAiKey,
  draftCustomCommand,
  setCustomCommands,
  commands,
} = require('./bot');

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
let state = { token: BOT_TOKEN_ENV || null, shouldRun: Boolean(BOT_TOKEN_ENV), customCommands: [] };
try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch {}
if (!Array.isArray(state.customCommands)) state.customCommands = [];
// A token saved through the panel wins over the environment token, so
// restarting never swaps the running bot back to an old env token.
if (!state.token && BOT_TOKEN_ENV) {
  state.token = BOT_TOKEN_ENV;
  state.shouldRun = true;
}

function saveState() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, STATE_FILE);
}

let client = null;
let lastRetry = 0;
let bot = { status: 'offline', tag: null, error: null };
let noContent = false;
let customCommands = new Map();
const builtInCommandNames = new Set(commands.map(command => command.name));

async function registerCommands(c) {
  const count = await registerLegacyCommands(c);
  const existing = await c.application.commands.fetch();
  const preserved = [...existing.values()]
    .filter(command => !builtInCommandNames.has(command.name))
    .map(command => command.toJSON());
  const registered = await c.application.commands.set(preserved);
  updateCustomCommands(registered);
  return count;
}

function updateCustomCommands(registered) {
  customCommands = new Map();
  for (const command of registered.values()) {
    const saved = state.customCommands.find(savedCommand => savedCommand.name === command.name);
    const option = command.options[0];
    if (saved) {
      customCommands.set(command.name, {
        name: command.name,
        description: saved.instruction || saved.description || command.description,
        action: saved.action || (option?.type === 8 ? 'verify' : 'reply'),
        response: saved.response || null,
        image: saved.image || null,
        title: saved.title || null,
        buttons: Array.isArray(saved.buttons) ? saved.buttons : [],
      });
      continue;
    }
    if (option?.type === 8 && option.name === 'תפקיד') {
      customCommands.set(command.name, {
        name: command.name,
        description: command.description,
        action: 'verify',
      });
    } else if (option?.type === 3 && option.name === 'הודעה') {
      customCommands.set(command.name, {
        name: command.name,
        description: command.description,
        action: 'reply',
        response: null,
      });
    }
  }
  setCustomCommands([...customCommands.values()]);
}

function attachBot(c) {
  attachLegacyBot(c);
  c.on(Events.ClientReady, () => {
    // A login that finished after a timeout/destroy can leave the gateway
    // online with no REST token, so interactions never get a reply.
    if (!c.token && state.token) {
      c.token = state.token;
      c.rest.setToken(state.token);
    }
    bot.status = 'connecting';
    bot.tag = c.user.tag;
    bot.error = noContent ? 'הפעלו Message Content Intent בפורטל של דיסקורד.' : null;
    registerCommands(c)
      .then(n => console.log(`Commands registered in ${n} server(s)`))
      .catch(e => { bot.error = 'עדכון הפקודות נכשל: ' + e.message; console.error(e); })
      .finally(() => { bot.status = 'online'; });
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
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildMessages,
      ...(noContent ? [] : [GatewayIntentBits.MessageContent]),
    ],
  });
  client = c;
  attachBot(c);
  lastRetry = Date.now();
  try {
    console.log('Connecting to Discord...');
    // Patient login with no abort race: timing out and destroying the
    // client while login later succeeds leaves a gateway-online bot with
    // no REST token ("application did not respond"), and fast retries
    // keep a Discord 429 IP block alive. discord.js retries internally.
    await c.login(state.token);
    console.log('Discord login completed, waiting for ready...');
  } catch (err) {
    console.error('Discord login failed:', err.message);
    await c.destroy().catch(() => {});
    client = null;
    bot.status = 'offline';
    bot.error = /disallowed intents/i.test(err.message)
      ? 'הפעילו את Server Members Intent ו-Message Content Intent בפורטל של דיסקורד.'
      : 'התחברות נכשלה: ' + err.message;
    if (/disallowed intents/i.test(err.message) && !noContent) {
      noContent = true;
      return startBot();
    }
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
if (process.env.TRUST_PROXY) app.set('trust proxy', 1);
app.use(express.json({ limit: '7mb' }));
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
  hasAiKey: hasAiKey(),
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
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', `sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${secure ? '; Secure' : ''}`);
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
function requireAiKey() {
  if (!hasAiKey()) {
    throw new Error('קודם שמרו את מפתח Groq באזור „הגדרת AI” בפאנל, ורק אז אפשר לשמור פקודות.');
  }
}
app.post('/api/commands', requireAuth, action(async (req, res) => {
  requireAiKey();
  if (!client?.isReady()) throw new Error('הבוט צריך להיות מחובר');
  const count = await registerCommands(client);
  res.json({ ok: true, count });
}));

const redeemTries = new Map();
app.post('/api/redeem', async (req, res) => {
  const now = Date.now();
  let attempt = redeemTries.get(req.ip);
  if (!attempt || attempt.until < now) {
    redeemTries.set(req.ip, attempt = { count: 0, until: now + 15 * 60 * 1000 });
  }
  if (++attempt.count > 5) return res.status(429).send('limit');
  const { code, pc } = req.body || {};
  const who = String(pc || '?').replace(/[^\p{L}\p{N} _.-]/gu, '').slice(0, 40);
  try {
    const result = await redeem(client, String(code || '').trim(), who);
    return res.status({ ok: 200, wrong: 401, unavailable: 503 }[result]).send(result);
  } catch (e) {
    console.error('Redeem failed:', e.message);
    return res.status(503).send('unavailable');
  }
});

app.get('/api/custom-commands', requireAuth, (req, res) => {
  res.json({ commands: [...customCommands.values()].map(({ name, description, action, image, buttons }) => ({
    name, description, action, image: Boolean(image), buttons: buttons?.length || 0,
  })) });
});
const CUSTOM_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_CUSTOM_IMAGE_SIZE = 5 * 1024 * 1024;
function readCustomImage(image) {
  if (!image) return null;
  if (typeof image !== 'object' || typeof image.name !== 'string' ||
      typeof image.mimeType !== 'string' || typeof image.data !== 'string' ||
      !CUSTOM_IMAGE_TYPES.has(image.mimeType)) {
    throw new Error('אפשר להעלות תמונת PNG, JPG, GIF או WebP בלבד.');
  }
  const buffer = Buffer.from(image.data, 'base64');
  if (!buffer.length || buffer.length > MAX_CUSTOM_IMAGE_SIZE || buffer.toString('base64') !== image.data) {
    throw new Error('התמונה חייבת להיות עד 5MB.');
  }
  const name = path.basename(image.name).replace(/[^\p{L}\p{N}._-]/gu, '_').slice(0, 100) || 'image';
  return { name, mimeType: image.mimeType, data: buffer.toString('base64') };
}
app.post('/api/custom-commands', requireAuth, action(async (req, res) => {
  requireAiKey();
  if (!client?.isReady()) throw new Error('הבוט צריך להיות מחובר');
  const name = typeof req.body.name === 'string' ? req.body.name.trim().toLowerCase() : '';
  const instruction = typeof req.body.description === 'string'
    ? req.body.description.trim()
    : typeof req.body.instruction === 'string' ? req.body.instruction.trim() : '';
  const response = typeof req.body.response === 'string' ? req.body.response.trim() : '';
  const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
  const requestedAction = req.body.action;
  const image = readCustomImage(req.body.image);
  if (!/^[a-z0-9_\u05D0-\u05EA-]{1,32}$/.test(name)) {
    throw new Error('שם הפקודה צריך להכיל עד 32 תווים: אותיות באנגלית קטנות או בעברית, מספרים, מקף או קו תחתון.');
  }
  if (!instruction || instruction.length > 1000) {
    throw new Error('תיאור הפעולה חייב להכיל בין תו אחד ל-1,000 תווים.');
  }
  if (title.length > 256) throw new Error('כותרת ההודעה יכולה להכיל עד 256 תווים.');
  const inferredAction = /אימות|verify/i.test(instruction) && /תפקיד|רול|role/i.test(instruction) ? 'verify' : 'reply';
  const actionType = requestedAction || inferredAction;
  if (!['verify', 'reply', 'buttons'].includes(actionType)) throw new Error('בחרו פעולה מוכרת לפקודה.');
  const maxResponseLength = actionType === 'buttons' ? 4000 : 1900;
  if (response.length > maxResponseLength) {
    throw new Error(`ההודעה יכולה להכיל עד ${maxResponseLength.toLocaleString('he-IL')} תווים.`);
  }
  let buttons = [];
  if (actionType === 'buttons') {
    if (!Array.isArray(req.body.buttons) || req.body.buttons.length < 1 || req.body.buttons.length > 5) {
      throw new Error('הוסיפו בין כפתור אחד לחמישה.');
    }
    buttons = req.body.buttons.map(button => {
      const label = typeof button?.label === 'string' ? button.label.trim() : '';
      const buttonAction = button?.action;
      const buttonResponse = typeof button?.response === 'string' ? button.response.trim() : '';
      if (!label || label.length > 80) throw new Error('שם הכפתור חייב להכיל בין תו אחד ל-80 תווים.');
      if (!['reply', 'public', 'verify'].includes(buttonAction)) throw new Error('בחרו פעולה מוכרת לכפתור.');
      if (['reply', 'public'].includes(buttonAction) && (!buttonResponse || buttonResponse.length > 1900)) {
        throw new Error('תשובת כל כפתור חייבת להכיל בין תו אחד ל-1,900 תווים.');
      }
      const roleId = typeof button?.roleId === 'string' ? button.roleId.trim() : '';
      if (buttonAction === 'verify' && !/^\d{17,20}$/.test(roleId)) {
        throw new Error('כפתור אימות דורש מזהה תפקיד תקין מהשרת.');
      }
      return {
        label,
        action: buttonAction,
        response: ['reply', 'public'].includes(buttonAction) ? buttonResponse : null,
        roleId: buttonAction === 'verify' ? roleId : null,
      };
    });
    if (!title && !response && !image) {
      throw new Error('הוסיפו כותרת, טקסט או תמונה להודעה עם הכפתורים.');
    }
  }
  if (actionType === 'reply' && !response && !image) {
    throw new Error('כדי שהפקודה תגיב מיד, הוסיפו הודעה או תמונה לשליחה.');
  }
  const description = instruction.slice(0, 100);
  if (builtInCommandNames.has(name)) throw new Error('השם כבר שמור לפקודה מובנית.');

  const existing = await client.application.commands.fetch();
  if (existing.has(name)) throw new Error('כבר קיימת פקודה בשם הזה.');
  const preserved = [...existing.values()]
    .filter(command => !builtInCommandNames.has(command.name))
    .map(command => command.toJSON());
  if (preserved.length >= 100) throw new Error('הגעת למגבלת 100 פקודות של Discord.');
  const custom = actionType === 'verify'
    ? {
      name, description, contexts: [0], default_member_permissions: String(P.Administrator),
      options: [{ type: 8, name: 'תפקיד', description: 'התפקיד שיינתן אחרי אימות', required: true }],
    }
    : {
      name, description, contexts: [0],
      options: [],
    };
  const registered = await client.application.commands.set([...preserved, custom]);
  state.customCommands = [
    ...state.customCommands.filter(saved => saved.name !== name),
    {
      name, description, instruction, action: actionType,
      response: ['reply', 'buttons'].includes(actionType) ? response : null,
      image, title: actionType === 'buttons' ? title : null, buttons,
    },
  ];
  saveState();
  updateCustomCommands(registered);
  const command = customCommands.get(name);
  res.json({ ok: true, command: {
    name: command.name,
    description: command.description,
    action: command.action,
    image: Boolean(command.image),
    buttons: command.buttons?.length || 0,
  } });
}));
app.delete('/api/custom-commands/:name', requireAuth, action(async (req, res) => {
  if (!client?.isReady()) throw new Error('הבוט צריך להיות מחובר');
  const name = req.params.name;
  if (!customCommands.has(name)) throw new Error('הפקודה לא נמצאה או שהיא פקודה מובנית.');
  const existing = await client.application.commands.fetch();
  const preserved = [...existing.values()]
    .filter(command => !builtInCommandNames.has(command.name) && command.name !== name)
    .map(command => command.toJSON());
  const registered = await client.application.commands.set(preserved);
  state.customCommands = state.customCommands.filter(saved => saved.name !== name);
  saveState();
  updateCustomCommands(registered);
  res.json({ ok: true });
}));

app.post('/api/ai-key', requireAuth, (req, res) => {
  const key = String(req.body.key || '').trim();
  if (!key.startsWith('gsk_') || key.length < 20 || /\s/.test(key)) return res.status(400).json({ error: 'זה לא נראה כמו מפתח Groq. מפתח Groq מתחיל ב-gsk_.' });
  setAiKey(key);
  res.json({ ok: true, hasAiKey: hasAiKey() });
});

function normalizeAIDraft(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const allowedActions = ['reply', 'buttons', 'verify'];
  const name = typeof value.name === 'string' ? value.name.trim().toLowerCase() : '';
  const action = allowedActions.includes(value.action) ? value.action : null;
  if (!action) return null;
  if (Array.isArray(value.buttons) && value.buttons.some(button => !['reply', 'public', 'verify'].includes(button?.action))) return null;
  if (Array.isArray(value.buttons) && value.buttons.length > 5) return null;
  const buttons = Array.isArray(value.buttons) ? value.buttons.slice(0, 5).map(button => {
    const buttonAction = button.action;
    const roleId = typeof button?.roleId === 'string' && /^\d{17,20}$/.test(button.roleId) ? button.roleId : '';
    return {
      label: typeof button?.label === 'string' ? button.label.slice(0, 80) : '',
      action: buttonAction,
      response: typeof button?.response === 'string' ? button.response.slice(0, 1900) : '',
      roleId,
    };
  }) : [];
  return {
    name: /^[a-z0-9_\u05D0-\u05EA-]{1,32}$/.test(name) ? name : '',
    description: typeof value.description === 'string' ? value.description.slice(0, 1000) : '',
    action,
    response: typeof value.response === 'string' ? value.response.slice(0, action === 'buttons' ? 4000 : 1900) : '',
    title: typeof value.title === 'string' ? value.title.slice(0, 256) : '',
    buttons,
  };
}
const commandAssistLastRequest = new Map();
const sensitiveCommandPattern = /(?:\b(?:otp|2fa|one[- ]time(?: password| code)?|verification code|pass(?:word|code))\b|קוד(?:י)?(?:\s+(?:אימות|חד[- ]?פעמי|שנשלח(?:ו)?\s+בפרטי))|(?:הזן|תזין|הקלד|שלח|מסור|enter|type|send|submit).{0,35}(?:קוד|code|otp|סיסמה|password)|(?:קוד|code|otp|סיסמה|password).{0,35}(?:הזן|תזין|הקלד|שלח|מסור|enter|type|send|submit)|\b(?:mass|bulk)\b.{0,20}\b(?:spam|sms|messages?)\b|\bspam(?:mer|ming)\s+(?:panel|button|tool)|(?:ספאם|ספאמר).{0,30}(?:שלח|הודעות|מספר)|מספרי טלפון)/iu;
app.post('/api/custom-command-assist', requireAuth, async (req, res) => {
  const prompt = typeof req.body.prompt === 'string' ? req.body.prompt.trim() : '';
  if (!prompt || prompt.length > 2000) return res.status(400).json({ error: 'תיאור הבקשה חייב להכיל 1–2,000 תווים.' });
  const now = Date.now();
  const usage = commandAssistLastRequest.get(req.ip) || { last: 0, start: now, count: 0 };
  if (now - usage.last < 2000) return res.status(429).json({ error: 'חכו שתי שניות לפני בקשה נוספת ל-IL CITY AI.' });
  if (now - usage.start > 60 * 60 * 1000) Object.assign(usage, { start: now, count: 0 });
  if (usage.count >= 30) return res.status(429).json({ error: 'הגעתם למכסת IL CITY AI לשעה. נסו שוב מאוחר יותר.' });
  usage.last = now;
  usage.count++;
  commandAssistLastRequest.set(req.ip, usage);
  if (commandAssistLastRequest.size > 500) {
    for (const [ip, entry] of commandAssistLastRequest) {
      if (now - entry.last > 60 * 60 * 1000) commandAssistLastRequest.delete(ip);
    }
  }
  if (sensitiveCommandPattern.test(prompt)) {
    return res.status(400).json({ error: 'IL CITY AI לא יוצר איסוף של קודי אבטחה או פעולות ספאם. אפשר ליצור אימות תפקיד בטוח.' });
  }
  const currentDraft = req.body.draft && typeof req.body.draft === 'object' ? req.body.draft : null;
  if (JSON.stringify(currentDraft).length > 12000) return res.status(400).json({ error: 'הטיוטה שנשלחה גדולה מדי.' });
  try {
    const result = await draftCustomCommand(prompt, currentDraft);
    if (!result || typeof result.reply !== 'string') throw new Error('תגובת IL CITY AI לא תקינה.');
    if (result.draft && sensitiveCommandPattern.test(JSON.stringify(result.draft))) {
      return res.status(400).json({ error: 'IL CITY AI לא יוצר איסוף של קודי אבטחה או פעולות ספאם. אפשר ליצור אימות תפקיד בטוח.' });
    }
    res.json({
      reply: result.reply.slice(0, 1500),
      draft: normalizeAIDraft(result.draft),
    });
  } catch (e) {
    console.error('IL CITY AI command builder failed:', e.message);
    res.status(502).json({ error: 'IL CITY AI לא הצליח להכין טיוטה. בדקו שמפתח Groq תקין ונסו שוב.' });
  }
});

app.get('/health', (req, res) => res.json({ ok: true, bot: bot.status, tag: bot.tag, guilds: client?.guilds?.cache.size || 0, shouldRun: Boolean(state.shouldRun), hasToken: Boolean(state.token) }));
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
  // Retry at most every 30 minutes so a Discord rate-limit block can lift.
  if (state.shouldRun && state.token && !client && !busy && Date.now() - lastRetry > 30 * 60 * 1000) {
    lastRetry = Date.now();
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
