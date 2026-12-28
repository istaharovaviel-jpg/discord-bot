'use strict';
/*
 * IL CITY - Official bot
 * פקודות: /אימות /ברוכים-הבאים /טיקטים /הגרלה /צאט-ai /עזרה
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, Client, EmbedBuilder,
  Events, GatewayIntentBits, MessageFlags, ModalBuilder, PermissionFlagsBits: P,
  StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');

const BOT_NAME = 'IL CITY - Official bot';
const BOT_CREATOR = 'אביאל (aviel0362)';

/* ---------- נתונים ---------- */

const DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DIR, 'bot-data.json');
let data = { welcome: {}, aiChannels: {}, giveaways: {}, ticketCount: 0 };
try {
  data = { ...data, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) };
} catch (e) {
  if (e.code !== 'ENOENT') console.error('Could not read bot-data.json:', e.message);
}
function save() {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error('Could not save bot-data.json:', e.message);
  }
}

/* ---------- פקודות ---------- */

const cmd = (name, description, perm = P.ManageGuild, options = []) =>
  ({ name, description, default_member_permissions: perm === null ? null : String(perm), contexts: [0], options });

const commands = [
  cmd('אימות', 'שולח פאנל אימות עם חוקי השרת וכפתור שנותן רול מאומת'),
  cmd('ברוכים-הבאים', 'הודעות ברוך הבא יישלחו בצ׳אט הזה'),
  cmd('טיקטים', 'שולח את פאנל הטיקטים עם רשימה נפתחת'),
  cmd('הגרלה', 'פותח הגרלה חדשה', P.ManageGuild, [
    { type: 3, name: 'שם', description: 'שם ההגרלה', required: true, max_length: 100 },
    { type: 3, name: 'פרס', description: 'במה זוכים', required: true, max_length: 200 },
    { type: 4, name: 'זוכים', description: 'כמה אנשים יכולים לזכות', required: true, min_value: 1, max_value: 50 },
    { type: 4, name: 'דקות', description: 'בעוד כמה דקות ההגרלה נגמרת', required: true, min_value: 1, max_value: 10080 },
    { type: 7, name: 'ערוץ', description: 'באיזה צ׳אט לשלוח את ההגרלה', required: true, channel_types: [ChannelType.GuildText] },
  ]),
  cmd('צאט-ai', 'מפעיל או מכבה צ׳אט AI בצ׳אט הזה — הבוט עונה על כל הודעה'),
  cmd('עזרה', 'רשימת הפקודות', null),
];

/* ---------- עזרים ---------- */

const row = (...items) => new ActionRowBuilder().addComponents(...items);
const button = (id, label, style, emoji, disabled = false) =>
  new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style).setEmoji(emoji).setDisabled(disabled);
const embed = (color, title, text) =>
  new EmbedBuilder().setColor(color).setTitle(title).setDescription(text).setTimestamp()
    .setFooter({ text: BOT_NAME });
const secret = (i, content) => i.reply({ content, flags: MessageFlags.Ephemeral });
const isAdmin = (i) => i.memberPermissions?.has(P.ManageGuild) || i.guild?.ownerId === i.user.id;
const isStaff = (i) => i.memberPermissions?.has(P.ManageChannels) || i.memberPermissions?.has(P.Administrator) || i.guild?.ownerId === i.user.id;

/* ---------- אימות ---------- */

const VERIFY_ROLE = 'מאומת';

async function sendVerifyPanel(i) {
  const panel = embed(0x3ba55d, '✅ אימות לשרת',
    [
      `ברוכים הבאים ל-**${i.guild.name}**! כדי לקבל גישה מלאה לשרת, קראו את החוקים ולחצו על כפתור האימות.`,
      '',
      '**📜 חוקי השרת**',
      '1️⃣ כבוד הדדי — בלי קללות, הטרדות או גזענות.',
      '2️⃣ בלי ספאם, פרסום או קישורים בלי אישור צוות.',
      '3️⃣ בלי תוכן לא הולם, אלים או פוגעני.',
      '4️⃣ שמרו על פרטיות — לא מפרסמים פרטים אישיים של אחרים.',
      '5️⃣ הקשיבו לצוות; החלטת צוות היא סופית.',
      '',
      'בלחיצה על הכפתור אתם מאשרים שקראת