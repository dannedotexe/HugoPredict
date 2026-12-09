'use strict';

const { SlashCommandBuilder } = require('discord.js');
const { replyPrivate } = require('../lib/respond');
const { card } = require('../lib/ui');

module.exports = {
  data: new SlashCommandBuilder().setName('help').setDescription('Zeigt alle verfügbaren Befehle'),
  async execute(interaction, { ctx }) {
    const can = (p) => interaction.member && ctx.can(interaction.member, p);
    const blocks = [
      { heading: 'Konto', icon: 'balance', body: 'Konto verknüpfen: in #verifizieren\n`/balance` Guthaben\n`/portfolio` Offene Positionen\n`/history` Transaktionen\n`/daily` Täglicher Bonus' },
      { heading: 'Prognosen', icon: 'open', body: '`/prognosen` Prognosen anzeigen\n`/leaderboard` Ranglisten\n`/vorschlag` Prognose vorschlagen' },
      { heading: 'Hilfe', icon: 'support', body: 'Anfragen an den Support stellst du in #support.\n`/ping` Systemstatus\nRegelverstoß gesehen? Rechtsklick auf die Nachricht → Apps → **Nachricht melden**' },
    ];
    if (can('moderate')) {
      blocks.push({ heading: 'Moderation', icon: 'moderator', body: '`/mod verwarnen` · `/mod verwarnung-aufheben` · `/mod timeout` · `/mod timeout-aufheben`\n`/mod kicken` · `/mod verlauf`\n`/mod bannen` (auch auf Zeit) · `/mod entbannen` · `/blacklist` (Discord + Website, Inhaber/Administrator)\n-# Verwarnungen zählen 30 Tage · 3 gültige → automatisch 30 Tage Bann' });
    }
    if (can('setup')) {
      blocks.push({ heading: 'Verwaltung', icon: 'admin', body: '`/aktualisieren` Panels veröffentlichen\n`/ankündigung` Ankündigung veröffentlichen\n`/aufräumen` Archiv und alte Kategorien löschen' });
    }
    return replyPrivate(interaction, card({
      icon: 'logo',
      title: 'Befehlsübersicht',
      intro: 'Antworten zu deinem Konto sind privat und nur für dich sichtbar.',
      blocks,
      ephemeral: true,
    }));
  },
};
