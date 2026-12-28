'use strict';
/*
 * IL CITY - Official bot
 * פקודות: /אימות /ברוכים-הבאים /טיקטים /הגרלה /צאט-ai /עזרה
 * מודול לשרת הפאנל (server.js) — לא מריץ Client בעצמו
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, ChannelType, EmbedBuilder,
  Events, MessageFlags, ModalBuilder, PermissionFlagsBits: P,
  StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');

const BOT_NAME = 'IL CITY - Official bot';
const BOT_CREATOR = 'אביאל (aviel0362)';

/* ---------- נתונים ---------- */

const DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DIR, 'bot-data.json');
let data = { welcome: {}, aiChannels: {}, giveaways: {}, ticketCount: 0, geminiKey: null, redeemCode: null, codeChannel: null };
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
      'בלחיצה על הכפתור אתם מאשרים שקראתם את החוקים ומסכימים להם. 🎉',
    ].join('\n'));
  await i.channel.send({ embeds: [panel], components: [row(button('verify', 'אימות', ButtonStyle.Success, '✅'))] });
  await secret(i, 'פאנל האימות נשלח ✅');
}

async function onVerifyButton(i) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const me = i.guild.members.me;
  if (!me.permissions.has(P.ManageRoles)) {
    return i.editReply('אין לי הרשאת Manage Roles, אז אני לא יכול לתת רול. בקשו מהנהלה לתת לי את ההרשאה.');
  }
  let role = i.guild.roles.cache.find((r) => r.name === VERIFY_ROLE);
  if (!role) {
    try {
      role = await i.guild.roles.create({ name: VERIFY_ROLE, color: 0x3ba55d, reason: 'רול אימות' });
    } catch (e) {
      console.error('Create verify role failed:', e.message);
      return i.editReply('לא הצלחתי ליצור את רול המאומת. בדקו את ההרשאות שלי.');
    }
  }
  if (role.position >= me.roles.highest.position) {
    return i.editReply('הרול "מאומת" נמצא מעל הרול שלי, אז אני לא יכול לתת אותו. הזיזו את הרול שלי מעליו בהגדרות השרת.');
  }
  if (i.member.roles.cache.has(role.id)) {
    return i.editReply('כבר אומתת ✅ אתה כבר בפנים!');
  }
  try {
    await i.member.roles.add(role);
    await i.editReply(`אומתת בהצלחה ✅ ברוך הבא ל-${i.guild.name}!`);
  } catch (e) {
    console.error('Add verify role failed:', e.message);
    await i.editReply('משהו השתבש במתן הרול. נסו שוב או פנו לצוות.');
  }
}

/* ---------- ברוך הבא ---------- */

async function onMemberJoin(member) {
  try {
    let channel = null;
    const id = data.welcome[member.guild.id];
    if (id) channel = await member.guild.channels.fetch(id).catch(() => null);
    if (!channel) {
      channel = member.guild.channels.cache.find(
        (c) => c.type === ChannelType.GuildText && /welcome|ברוכים/i.test(c.name));
    }
    if (!channel) return;
    const e = embed(0x57f287, `ברוך הבא ל-${member.guild.name}! 👋`,
      `היי <@${member.id}>, שמחים שהצטרפת אלינו! 🎉\nאל תשכח לעבור אימות כדי לקבל גישה מלאה לשרת.`)
      .setThumbnail(member.displayAvatarURL({ size: 256 }))
      .addFields(
        { name: '👥 אתה חבר מספר', value: String(member.guild.memberCount), inline: true },
        { name: '📅 החשבון נוצר', value: `<t:${Math.floor(member.user.createdTimestamp / 1000)}:R>`, inline: true },
      );
    await channel.send({ content: `<@${member.id}>`, embeds: [e] });
  } catch (e) {
    console.error('Welcome failed:', e.message);
  }
}

/* ---------- טיקטים ---------- */

const TYPES = {
  help: { label: 'פתיחת טיקט לעזרה', emoji: '🛠️', color: 0x5865f2, text: 'צריכים עזרה? אנחנו כאן' },
  code: { label: 'מגיע לי קוד', emoji: '🎁', color: 0xf5b942, text: 'מגיע לכם קוד ולא קיבלתם' },
  question: { label: 'שאלה כללית', emoji: '❓', color: 0x57f287, text: 'כל שאלה שיש לכם' },
  report: { label: 'דיווח על צוות / ממבר', emoji: '🚨', color: 0xed4245, text: 'דיווח על איש צוות או חבר שרת' },
  staff: { label: 'להיבחן לצוות', emoji: '📝', color: 0xeb459e, text: 'רוצים להצטרף לצוות השרת' },
};

const ticketButtons = (claimed = false) => row(
  button('ticket_claim', claimed ? 'בטיפול' : 'לקחת את הטיקט', ButtonStyle.Success, '🙋', claimed),
  button('ticket_transfer', 'להעביר', ButtonStyle.Primary, '🔁'),
  button('ticket_add', 'הוסף משתמש', ButtonStyle.Secondary, '➕'),
  button('ticket_close', 'סגור', ButtonStyle.Danger, '🔒'),
);

const ticketMenu = () => row(new StringSelectMenuBuilder()
  .setCustomId('ticket_type')
  .setPlaceholder('בחרו נושא לפתיחת טיקט…')
  .addOptions(Object.entries(TYPES).map(([value, t]) =>
    ({ value, label: t.label, emoji: t.emoji, description: t.text }))));

async function sendTicketPanel(i) {
  const panel = embed(0x5865f2, '🎫 מערכת טיקטים',
    [
      'צריכים עזרה מהצוות? בחרו נושא מהרשימה למטה וייפתח לכם טיקט פרטי.',
      '',
      ...Object.values(TYPES).map((t) => `${t.emoji} **${t.label}** — ${t.text}`),
      '',
      'טיקט אחד פתוח לכל נושא. בבקשה לא לפתוח טיקטים סתם 🙏',
    ].join('\n'));
  await i.channel.send({ embeds: [panel], components: [ticketMenu()] });
  await secret(i, 'פאנל הטיקטים נשלח ✅');
}

const ownerOf = (channel) => /^ticket:(\d+):(\w+)$/.exec(channel.topic || '')?.[1];
const opening = new Set();

async function openTicket(i, type) {
  const { guild, user } = i;
  const t = TYPES[type];
  const key = guild.id + user.id + type;
  if (opening.has(key)) return secret(i, 'הטיקט שלך כבר נפתח, רק רגע.');
  opening.add(key);
  try {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const channels = await guild.channels.fetch();
    const existing = channels.find((c) => c && c.topic === `ticket:${user.id}:${type}`);
    if (existing) return await i.editReply(`כבר יש לך טיקט פתוח בנושא הזה: <#${existing.id}>`);

    let category = channels.find((c) => c && c.type === ChannelType.GuildCategory && c.name === 'טיקטים');
    if (!category) {
      category = await guild.channels.create({ name: 'טיקטים', type: ChannelType.GuildCategory })
        .catch(() => null);
    }

    const allow = [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks];
    const roles = await guild.roles.fetch();
    const staff = [...roles.values()].filter((r) =>
      r.id !== guild.id && !r.managed &&
      (r.permissions.has(P.ManageChannels) || r.permissions.has(P.Administrator)));
    const number = String(++data.ticketCount).padStart(4, '0');
    save();

    const channel = await guild.channels.create({
      name: `ticket-${number}-${user.username}`.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 90),
      type: ChannelType.GuildText,
      parent: category?.id,
      topic: `ticket:${user.id}:${type}`,
      permissionOverwrites: [
        { id: guild.id, deny: [P.ViewChannel] },
        { id: user.id, allow },
        { id: i.client.user.id, allow: [...allow, P.ManageChannels] },
        ...staff.map((r) => ({ id: r.id, allow })),
      ],
    });

    const details = i.fields.getTextInputValue('text');
    await channel.send({
      content: `<@${user.id}>`,
      embeds: [embed(t.color, `${t.emoji} טיקט #${number} · ${t.label}`,
        'תודה שפנית אלינו! איש צוות יענה בקרוב.')
        .addFields(
          { name: '👤 פתח את הטיקט', value: `<@${user.id}>`, inline: true },
          { name: '🕒 נפתח', value: `<t:${Math.floor(Date.now() / 1000)}:R>`, inline: true },
          { name: '📝 הפנייה', value: details.slice(0, 1024) },
        )
        .setThumbnail(user.displayAvatarURL({ size: 128 }))],
      components: [ticketButtons(false)],
    });
    await i.editReply(`הטיקט נפתח: <#${channel.id}>`);
  } catch (e) {
    console.error('Open ticket failed:', e.message);
    const msg = 'לא הצלחתי לפתוח טיקט. ודאו שיש לי הרשאת Manage Channels.';
    if (i.deferred || i.replied) await i.editReply(msg).catch(() => {});
    else await secret(i, msg).catch(() => {});
  } finally {
    opening.delete(key);
  }
}

function userModal(id, title, label) {
  return new ModalBuilder().setCustomId(id).setTitle(title)
    .addComponents(row(new TextInputBuilder().setCustomId('user').setLabel(label)
      .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(60)
      .setPlaceholder('למשל: 123456789012345678 או @שם')));
}

async function addUserToTicket(i, announce) {
  const raw = i.fields.getTextInputValue('user');
  const id = raw.match(/\d{15,25}/)?.[0];
  if (!id) return secret(i, 'לא מצאתי ID תקין. הדביקו את ה-ID של המשתמש או תיוג.');
  const member = await i.guild.members.fetch(id).catch(() => null);
  if (!member) return secret(i, 'לא מצאתי את המשתמש הזה בשרת.');
  await i.channel.permissionOverwrites.edit(member.id, {
    ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true,
  });
  await i.reply({ embeds: [embed(0x5865f2, announce.title, announce.text(member))] });
}

async function onTicketButton(i) {
  const owner = ownerOf(i.channel);
  if (!owner) return secret(i, 'זה לא חדר טיקט.');
  const staff = isStaff(i);

  if (i.customId === 'ticket_claim') {
    if (!staff) return secret(i, 'רק הצוות יכול לקחת טיקט.');
    await i.deferUpdate();
    await i.editReply({ components: [ticketButtons(true)] });
    await i.followUp({ embeds: [embed(0x3ba55d, '🙋 הטיקט בטיפול', `<@${i.user.id}> לקח את הטיקט.`)] });
  } else if (i.customId === 'ticket_transfer') {
    if (!staff) return secret(i, 'רק הצוות יכול להעביר טיקט.');
    await i.showModal(userModal('ticket_transfer_modal', 'העברת טיקט', 'למי להעביר? (ID או תיוג)'));
  } else if (i.customId === 'ticket_add') {
    if (!staff) return secret(i, 'רק הצוות יכול להוסיף משתמש לטיקט.');
    await i.showModal(userModal('ticket_add_modal', 'הוספת משתמש', 'את מי להוסיף? (ID או תיוג)'));
  } else if (i.customId === 'ticket_close') {
    if (!staff && i.user.id !== owner) return secret(i, 'רק הצוות או פותח הטיקט יכולים לסגור אותו.');
    await i.reply({
      content: 'בטוח שרוצים לסגור את הטיקט? החדר יימחק.',
      flags: MessageFlags.Ephemeral,
      components: [row(button('ticket_close_confirm', 'כן, לסגור', ButtonStyle.Danger, '🔒'))],
    });
  } else if (i.customId === 'ticket_close_confirm') {
    if (!staff && i.user.id !== owner) return secret(i