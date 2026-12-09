'use strict';

const { PermissionFlagsBits: P } = require('discord.js');
const { paragraphChoices } = require('../config/docs');

const INVITE = /(?:discord(?:app)?\.(?:gg|io|me|li)|discord(?:app)?\.com\/invite|dsc\.gg)\/([\w-]{2,})/i;
const WARN_COOLDOWN_MS = 10 * 60_000; // höchstens eine Auto-Verwarnung pro Person in 10 Minuten
const SPAM_WINDOW_MS = 8_000;
const SPAM_COUNT = 6; // 6 Nachrichten in 8 Sekunden
const REPEAT_WINDOW_MS = 30_000;
const REPEAT_COUNT = 3; // dieselbe Nachricht 3× in 30 Sekunden
const MENTION_LIMIT = 5;

const spamParagraph = () => paragraphChoices().find((c) => /Werbung|Spam/i.test(c.name))?.value ?? null;

/** Anteil Großbuchstaben bei genug Buchstaben (Caps-Spam). */
function isCaps(text) {
  const letters = text.replace(/<a?:\w+:\d+>|<[@#&!]+\d+>|https?:\/\/\S+/g, '').match(/\p{L}/gu) ?? [];
  if (letters.length < 15) return false;
  const upper = letters.filter((l) => l !== l.toLowerCase() && l === l.toUpperCase()).length;
  return upper / letters.length >= 0.8;
}

/**
 * Prüft eine Nachricht. Ergebnis: null oder { rule, label }.
 * `recent`: letzte Nachrichten dieser Person inkl. der aktuellen ({ at, text }).
 */
function classify(message, recent, now = Date.now()) {
  const text = message.content ?? '';
  const mentions = new Set([...message.mentions.users.keys()].filter((id) => id !== message.author.id)).size;
  if (mentions >= MENTION_LIMIT) return { rule: 'mentions', label: 'Massen-Pings' };
  if (/@(everyone|here)/.test(text) && !message.member?.permissions.has(P.MentionEveryone)) return { rule: 'mentions', label: '@everyone/@here' };
  if (INVITE.test(text)) return { rule: 'invite', label: 'Einladungslink zu einem anderen Server' };
  const norm = text.toLowerCase().replace(/\s+/g, ' ').trim();
  if (recent.filter((m) => now - m.at < SPAM_WINDOW_MS).length >= SPAM_COUNT) return { rule: 'spam', label: 'Spam (zu viele Nachrichten)' };
  if (norm && recent.filter((m) => now - m.at < REPEAT_WINDOW_MS && m.text === norm).length >= REPEAT_COUNT) return { rule: 'spam', label: 'Spam (gleiche Nachricht)' };
  if (isCaps(text)) return { rule: 'caps', label: 'Caps-Spam' };
  return null;
}

function createAutomod({ ctx, logger, modActions }) {
  const history = new Map(); // userId → [{ at, text }]
  const lastWarn = new Map();

  async function onMessage(message) {
    if (!message.inGuild() || message.author.bot || message.system || !message.member) return;
    if (ctx.can(message.member, 'moderate') || message.member.permissions.has(P.ManageMessages)) return;
    const now = Date.now();
    const list = (history.get(message.author.id) ?? []).filter((m) => now - m.at < REPEAT_WINDOW_MS);
    list.push({ at: now, text: (message.content ?? '').toLowerCase().replace(/\s+/g, ' ').trim() });
    history.set(message.author.id, list.slice(-20));

    // Die Liste enthält die aktuelle Nachricht schon (zählt beim Spam mit).
    const hit = classify(message, list, now);
    if (!hit) return;
    // Einladung zu diesem Server ist erlaubt
    if (hit.rule === 'invite') {
      const code = message.content.match(INVITE)?.[1];
      const inv = code && await message.client.fetchInvite(code).catch(() => null);
      if (inv?.guild?.id === message.guildId) return;
    }

    await message.delete().catch(() => {});
    const notice = await message.channel.send({
      content: `<@${message.author.id}> ${hit.label} ist hier nicht erlaubt – deine Nachricht wurde entfernt.`,
      allowedMentions: { users: [message.author.id] },
    }).catch(() => null);
    if (notice) setTimeout(() => notice.delete().catch(() => {}), 8_000).unref?.();

    if (now - (lastWarn.get(message.author.id) ?? 0) < WARN_COOLDOWN_MS) return;
    lastWarn.set(message.author.id, now);
    if (hit.rule === 'spam') history.delete(message.author.id);
    try {
      await modActions.warn(message.guild, message.author, {
        moderatorId: message.client.user.id,
        reason: `Auto-Mod: ${hit.label} in #${message.channel.name}`,
        paragraph: spamParagraph(),
      });
    } catch (err) {
      logger.warn('Auto-Mod:', err.message);
    }
  }

  // Speicher klein halten
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, l] of history) if (!l.some((m) => now - m.at < REPEAT_WINDOW_MS)) history.delete(id);
    for (const [id, t] of lastWarn) if (now - t > WARN_COOLDOWN_MS) lastWarn.delete(id);
  }, 5 * 60_000);
  sweep.unref?.();

  return { onMessage };
}

module.exports = { createAutomod, classify, isCaps, INVITE };
