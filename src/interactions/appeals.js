'use strict';

const { ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, EmbedBuilder } = require('discord.js');
const { embeds, truncate, discordTime } = require('../lib/embeds');
const { replyPrivate } = require('../lib/respond');
const mod = require('../lib/moderation');

const RETRY_AFTER_MS = 7 * 24 * 60 * 60_000; // nach Ablehnung: neuer Antrag frühestens in 7 Tagen
const appeals = (store, guildId) => (store.guild(guildId).moderation.appeals ??= {});

/** Ob (und warum nicht) diese Person gerade einen Antrag stellen darf. */
function appealBlock(a, now = Date.now()) {
  if (a?.status === 'pending') return 'Dein Antrag wird gerade geprüft. Du bekommst eine Nachricht, sobald entschieden ist.';
  if (a?.status === 'denied' && now - Date.parse(a.at) < RETRY_AFTER_MS) {
    return `Dein letzter Antrag wurde abgelehnt. Einen neuen kannst du ${discordTime(new Date(Date.parse(a.at) + RETRY_AFTER_MS), 'R')} stellen.`;
  }
  return null;
}

async function bannedIn(client, guildId, userId) {
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return { error: 'Den Server gibt es nicht mehr.' };
  const ban = await guild.bans.fetch(userId).catch(() => null);
  if (!ban) return { error: 'Du bist auf diesem Server nicht (mehr) gebannt.' };
  return { guild };
}

async function inviteFor(guild) {
  const ch = guild.rulesChannel ?? guild.systemChannel ?? guild.channels.cache.find((c) => c.isTextBased?.() && !c.isThread?.() && c.permissionsFor(guild.members.me)?.has('CreateInstantInvite'));
  if (!ch) return null;
  const inv = await guild.invites.create(ch, { maxAge: 7 * 24 * 3600, maxUses: 1, unique: true, reason: 'Entbannungsantrag angenommen' }).catch(() => null);
  return inv?.url ?? null;
}

module.exports = {
  prefix: 'appeal',
  dm: true, // der Knopf steckt in der Bann-DM
  appealBlock,
  async handle(interaction, deps, [action, arg]) {
    const { store, ctx } = deps;

    if (action === 'open' || action === 'submit') {
      const check = await bannedIn(interaction.client, arg, interaction.user.id);
      if (check.error) return replyPrivate(interaction, { embeds: [embeds.info('Kein Antrag möglich', check.error)] });
      const { guild } = check;
      const list = appeals(store, guild.id);
      const blocked = appealBlock(list[interaction.user.id]);
      if (blocked) return replyPrivate(interaction, { embeds: [embeds.info('Kein Antrag möglich', blocked)] });

      if (action === 'open') {
        return interaction.showModal(new ModalBuilder().setCustomId(`hm:appeal:submit:${guild.id}`).setTitle('Entbannung beantragen').addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('text').setLabel('Warum sollten wir dich entbannen?')
            .setStyle(TextInputStyle.Paragraph).setMinLength(20).setMaxLength(1000).setRequired(true)
            .setPlaceholder('Was ist passiert und was machst du in Zukunft anders?')),
        ));
      }

      if (!deps.checkRate(interaction, 'appeal')) return;
      const text = interaction.fields.getTextInputValue('text').trim();
      const cases = mod.casesFor(store, guild.id, interaction.user.id).filter((c) => c.action === 'ban');
      const last = cases.at(-1);
      const temp = mod.tempBans(store, guild.id)[interaction.user.id];
      const ch = await ctx.channel(guild, 'moderation');
      if (!ch?.isTextBased()) return replyPrivate(interaction, { embeds: [embeds.error('Gerade nicht möglich', 'Der Antrag konnte nicht zugestellt werden. Bitte versuche es später erneut.')] });
      const e = new EmbedBuilder().setColor(0xf59e0b).setTitle('Entbannungsantrag')
        .addFields(
          { name: 'Person', value: `<@${interaction.user.id}> (${interaction.user.username} · ${interaction.user.id})`, inline: false },
          { name: 'Bann', value: last ? `Fall #${last.number} · ${truncate(last.reason, 300)}` : 'Kein Fall gespeichert', inline: false },
          { name: 'Dauer', value: temp ? `Zeitbann bis ${discordTime(temp.until, 'f')}` : 'Dauerhaft', inline: true },
          { name: 'Antrag', value: truncate(text, 1024), inline: false },
        ).setTimestamp(new Date());
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`hm:appeal:accept:${interaction.user.id}`).setLabel('Annehmen (entbannen)').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`hm:appeal:deny:${interaction.user.id}`).setLabel('Ablehnen').setStyle(ButtonStyle.Danger),
      );
      const msg = await ch.send({ embeds: [e], components: [row], allowedMentions: { parse: [] } });
      list[interaction.user.id] = { status: 'pending', at: new Date().toISOString(), messageId: msg.id };
      store.save();
      return replyPrivate(interaction, { embeds: [embeds.success('Antrag gesendet', 'Das Team schaut sich deinen Antrag an. Du bekommst hier eine Nachricht mit der Entscheidung.')] });
    }

    // Entscheidung im Moderations-Kanal
    if (!interaction.inCachedGuild()) return;
    if (!ctx.can(interaction.member, 'ban')) return deps.deny(interaction, 'Entbannungsantrag entscheiden');
    const { guild } = interaction;
    const userId = arg;
    const list = appeals(store, guild.id);
    const a = list[userId];
    if (a?.status !== 'pending') return replyPrivate(interaction, { embeds: [embeds.info('Schon entschieden', 'Über diesen Antrag wurde bereits entschieden.')] });
    const user = await interaction.client.users.fetch(userId).catch(() => null);
    const accepted = action === 'accept';

    if (accepted) {
      try {
        await guild.members.unban(userId, `Entbannungsantrag angenommen – durch ${interaction.user.username}`);
      } catch (err) {
        if (err.code !== 10026) return replyPrivate(interaction, { embeds: [embeds.error('Entbannen fehlgeschlagen', err.message)] });
      }
      mod.clearTempBan(store, guild.id, userId);
      const entry = mod.recordCase(store, guild.id, { action: 'unban', targetId: userId, moderatorId: interaction.user.id, reason: 'Entbannungsantrag angenommen' });
      await ctx.audit(guild, 'audit', { title: `Fall #${entry.number} · Bann aufgehoben`, fields: mod.caseEmbed(entry).data.fields, color: mod.ACTIONS.unban.color });
      const invite = await inviteFor(guild);
      await user?.send({ embeds: [embeds.success('Entbannungsantrag angenommen', `Du bist auf **${guild.name}** wieder entbannt.${invite ? `\nHier kannst du wieder beitreten: ${invite}` : ''}`)] }).catch(() => {});
    } else {
      await user?.send({ embeds: [embeds.error('Entbannungsantrag abgelehnt', `Dein Antrag auf **${guild.name}** wurde abgelehnt. Einen neuen Antrag kannst du in 7 Tagen über denselben Knopf stellen.`)] }).catch(() => {});
    }
    list[userId] = { ...a, status: accepted ? 'accepted' : 'denied', at: new Date().toISOString(), by: interaction.user.id };
    store.save();

    const e = EmbedBuilder.from(interaction.message.embeds[0]).setColor(accepted ? 0x10b981 : 0xef4444)
      .addFields({ name: 'Entscheidung', value: `${accepted ? 'Angenommen' : 'Abgelehnt'} von <@${interaction.user.id}>`, inline: false });
    return interaction.update({ embeds: [e], components: [] });
  },
};
