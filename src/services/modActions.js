'use strict';

const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const mod = require('../lib/moderation');
const { embeds } = require('../lib/embeds');

/** Knopf „Entbannung beantragen“ für die Bann-Nachricht (funktioniert in der DM). */
const appealRow = (guildId) => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId(`hm:appeal:open:${guildId}`).setLabel('Entbannung beantragen').setStyle(ButtonStyle.Primary),
);

/** Einmal-Einladung (7 Tage gültig) für Entbannte. */
async function inviteFor(guild) {
  const me = guild.members.me;
  const ok = (c) => c && c.isTextBased?.() && !c.isThread?.() && c.permissionsFor?.(me)?.has('CreateInstantInvite');
  const ch = [guild.rulesChannel, guild.systemChannel].find(ok) ?? guild.channels.cache.find(ok);
  if (!ch) return null;
  const inv = await guild.invites.create(ch, { maxAge: 7 * 24 * 3600, maxUses: 1, unique: true, reason: 'Entbannt' }).catch(() => null);
  return inv?.url ?? null;
}

/**
 * Gemeinsame Moderationsschritte für /mod, Meldungen und Auto-Mod:
 * Verwarnen (mit automatischem 30-Tage-Bann ab 3 gültigen Verwarnungen),
 * Bannen (dauerhaft oder auf Zeit) und das Aufheben abgelaufener Zeitbanne.
 */
function createModActions({ store, ctx, logger }) {
  const logCase = async (guild, entry, title) => {
    const log = { title: title ?? `Fall #${entry.number} · ${mod.ACTIONS[entry.action].label}`, fields: mod.caseEmbed(entry).data.fields, color: mod.ACTIONS[entry.action].color };
    await ctx.audit(guild, 'moderation', log);
    if (['kick', 'ban', 'unban'].includes(entry.action)) await ctx.audit(guild, 'audit', log);
  };

  /** Bannt (Nachricht mit Antrags-Knopf vorher, weil danach keine DM mehr geht). */
  async function ban(guild, user, { moderatorId, reason, paragraph = null, durationMs = null, deleteSeconds = 0, auditReason }) {
    const draft = { action: 'ban', targetId: user.id, moderatorId, reason, paragraph, durationMs };
    const dm = await user.send({ embeds: [mod.noticeEmbed(draft, guild.name)], components: [appealRow(guild.id)] }).then(() => true).catch(() => false);
    await guild.members.ban(user.id, { reason: (auditReason ?? reason).slice(0, 512), deleteMessageSeconds: deleteSeconds });
    const entry = mod.recordCase(store, guild.id, { ...draft, dm });
    if (durationMs) mod.addTempBan(store, guild.id, user.id, durationMs, entry.number);
    else mod.clearTempBan(store, guild.id, user.id);
    await logCase(guild, entry);
    return { entry, dm };
  }

  /** Ab 3 gültigen Verwarnungen: 30 Tage Bann. Gibt den Bann-Fall zurück oder null. */
  async function escalate(guild, user) {
    const active = mod.activeWarnings(store, guild.id, user.id);
    if (active.length < mod.ESCALATE_AT) return null;
    const me = guild.members.me;
    const reason = `${active.length} Verwarnungen innerhalb von 30 Tagen (Fälle ${active.map((c) => `#${c.number}`).join(', ')}) – automatischer Bann`;
    try {
      const { entry } = await ban(guild, user, { moderatorId: me.id, reason, durationMs: mod.ESCALATE_BAN_MS });
      for (const c of active) c.escalated = entry.number;
      store.save();
      return entry;
    } catch (err) {
      logger.warn('Automatischer Bann fehlgeschlagen:', err.message);
      await ctx.audit(guild, 'moderation', { title: 'Automatischer Bann fehlgeschlagen', description: `<@${user.id}> hat ${active.length} gültige Verwarnungen, Discord hat den Bann abgelehnt: ${err.message}` });
      return null;
    }
  }

  /** Verwarnung anlegen, Person informieren, protokollieren und ggf. automatisch bannen. */
  async function warn(guild, user, { moderatorId, reason, paragraph = null }) {
    const draft = { action: 'warn', targetId: user.id, moderatorId, reason, paragraph };
    const dm = await user.send({ embeds: [mod.noticeEmbed(draft, guild.name)] }).then(() => true).catch(() => false);
    const entry = mod.recordCase(store, guild.id, { ...draft, dm });
    await logCase(guild, entry);
    const banned = await escalate(guild, user);
    return { entry, dm, banned };
  }

  /** Abgelaufene Zeitbanne aufheben (läuft jede Minute). */
  async function sweepTempBans(client) {
    for (const guild of client.guilds.cache.values()) {
      for (const t of mod.dueTempBans(store, guild.id)) {
        try {
          await guild.members.unban(t.userId, 'Zeitbann abgelaufen');
        } catch (err) {
          if (err.code !== 10026) { // 10026 = Bann existiert nicht (mehr)
            logger.warn('Zeitbann aufheben:', err.message);
            continue;
          }
        }
        mod.clearTempBan(store, guild.id, t.userId);
        // Person informieren und direkt wieder einladen
        const invite = await inviteFor(guild);
        const user = await client.users.fetch(t.userId).catch(() => null);
        const dm = await user?.send({ embeds: [embeds.success('Dein Bann ist abgelaufen', `Du bist auf **${guild.name}** wieder entbannt.${invite ? `\nHier kannst du wieder beitreten: ${invite}` : ''}\nBitte halte dich an die Regeln.`)] }).then(() => true).catch(() => false) ?? false;
        const entry = mod.recordCase(store, guild.id, { action: 'unban', targetId: t.userId, moderatorId: guild.members.me?.id ?? client.user.id, reason: `Zeitbann aus Fall #${t.case} abgelaufen${invite ? ' – Einladung geschickt' : ''}`, dm });
        await logCase(guild, entry);
      }
    }
  }

  return { warn, ban, escalate, sweepTempBans };
}

module.exports = { createModActions, appealRow, inviteFor };
