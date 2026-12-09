'use strict';

const { ContextMenuCommandBuilder, ApplicationCommandType, ActionRowBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { embeds } = require('../lib/embeds');
const { replyPrivate } = require('../lib/respond');

/** Rechtsklick auf eine Nachricht → Apps → „Nachricht melden“. */
module.exports = {
  data: new ContextMenuCommandBuilder().setName('Nachricht melden').setType(ApplicationCommandType.Message),
  rateLimit: 'report',
  async execute(interaction) {
    const msg = interaction.targetMessage;
    if (msg.author.id === interaction.user.id) return replyPrivate(interaction, { embeds: [embeds.info('Nicht möglich', 'Eigene Nachrichten kannst du nicht melden.')] });
    if (msg.author.bot) return replyPrivate(interaction, { embeds: [embeds.info('Nicht möglich', 'Nachrichten von Bots kannst du nicht melden.')] });
    return interaction.showModal(new ModalBuilder().setCustomId(`hm:report:submit:${msg.channelId}:${msg.id}`).setTitle('Nachricht melden').addComponents(
      new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('grund').setLabel('Was ist das Problem?')
        .setStyle(TextInputStyle.Short).setMinLength(3).setMaxLength(300).setRequired(true).setPlaceholder('z. B. Beleidigung, Spam, Betrug')),
    ));
  },
};
