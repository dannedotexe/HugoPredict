'use strict';

const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } = require('discord.js');
const { embeds, truncate } = require('../lib/embeds');
const { replyPrivate } = require('../lib/respond');
const mod = require('../lib/moderation');

const reports = (store, guildId) => (store.guild(guildId).moderation.reports ??= {});

module.exports = {
  prefix: 'report',
  async handle(interaction, deps, [action, channelId, messageId]) {
    const { store, ctx } = deps;
    const { guild } = interaction;
    const list = reports(store, guild.id);

    if (action === 'submit') {
      const reason = interaction.fields.getTextInputValue('grund').trim();
      if (list[messageId]) return replyPrivate(interaction, { embeds: [embeds.success('Danke für deine Meldung', 'Diese Nachricht wurde schon gemeldet – das Team kümmert sich darum.')] });
      const channel = guild.channels.cache.get(channelId);
      const msg = await channel?.messages?.fetch(messageId).catch(() => null);
      if (!msg) return replyPrivate(interaction, { embeds: [embeds.info('Nicht gefunden', 'Die Nachricht gibt es nicht mehr.')] });
      const staff = await ctx.channel(guild, 'moderation');
      if (!staff?.isTextBased()) return replyPrivate(interaction, { embeds: [embeds.error('Gerade nicht möglich', 'Die Meldung konnte nicht zugestellt werden. Bitte nutze #support.')] });
      const e = new EmbedBuilder().setColor(0xf59e0b).setTitle('Gemeldete Nachricht').setURL(msg.url)
        .addFields(
          { name: 'Verfasser', value: `<@${msg.author.id}> (${msg.author.username})`, inline: true },
          { name: 'Gemeldet von', value: `<@${interaction.user.id}>`, inline: true },
          { name: 'Kanal', value: `<#${channelId}> · [zur Nachricht](${msg.url})`, inline: true },
          { name: 'Grund', value: truncate(reason, 1024), inline: false },
          { name: 'Nachricht', value: truncate(msg.content || (msg.attachments.size ? '*(nur Anhang)*' : '*(kein Text)*'), 1024), inline: false },
        ).setTimestamp(new Date());
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`hm:report:delete:${channelId}:${messageId}`).setLabel('Löschen').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`hm:report:warn:${channelId}:${messageId}`).setLabel('Löschen + Verwarnen').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`hm:report:done:${channelId}:${messageId}`).setLabel('Kein Verstoß').setStyle(ButtonStyle.Success),
      );
      await staff.send({ embeds: [e], components: [row], allowedMentions: { parse: [] } });
      list[messageId] = { authorId: msg.author.id, reporterId: interaction.user.id, reason, at: new Date().toISOString() };
      // Alte Meldungen nicht ewig aufheben
      const ids = Object.keys(list);
      if (ids.length > 500) for (const id of ids.slice(0, ids.length - 500)) delete list[id];
      store.save();
      return replyPrivate(interaction, { embeds: [embeds.success('Danke für deine Meldung', 'Das Team schaut sich die Nachricht an.')] });
    }

    if (!ctx.can(interaction.member, 'moderate')) return deps.deny(interaction, 'Meldung bearbeiten');
    const r = list[messageId];
    let result;
    if (action === 'done') result = 'Kein Verstoß';
    else {
      const msg = await guild.channels.cache.get(channelId)?.messages?.fetch(messageId).catch(() => null);
      await msg?.delete().catch(() => {});
      result = msg ? 'Nachricht gelöscht' : 'Nachricht war schon weg';
      if (action === 'warn') {
        const authorId = r?.authorId ?? msg?.author.id;
        const user = authorId && await interaction.client.users.fetch(authorId).catch(() => null);
        const target = user && await guild.members.fetch(user.id).catch(() => null);
        const problem = user ? mod.checkTarget('warn', { actor: interaction.member, target, me: guild.members.me, guild }) : 'Verfasser unbekannt.';
        if (problem) return replyPrivate(interaction, { embeds: [embeds.error('Verwarnen nicht möglich', problem)] });
        const res = await deps.services.modActions.warn(guild, user, { moderatorId: interaction.user.id, reason: `Gemeldete Nachricht: ${r?.reason ?? 'Regelverstoß'}` });
        result += ` + verwarnt (Fall #${res.entry.number})${res.banned ? ` → automatisch 30 Tage gebannt (Fall #${res.banned.number})` : ''}`;
      }
    }
    const e = EmbedBuilder.from(interaction.message.embeds[0]).setColor(action === 'done' ? 0x10b981 : 0x64748b)
      .addFields({ name: 'Erledigt', value: `${result} · <@${interaction.user.id}>`, inline: false });
    return interaction.update({ embeds: [e], components: [] });
  },
};
