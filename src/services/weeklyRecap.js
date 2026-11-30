'use strict';

/*
 * Wochenrückblick: jeden Sonntag ab 18 Uhr (deutsche Zeit) einmal in #ankündigungen –
 * beste Tipper der Woche und die entschiedenen Prognosen. Ohne Daten wird nichts gepostet.
 */

const { truncate, formatAmount } = require('../lib/embeds');
const { card } = require('../lib/ui');

const MEDALS = ['🥇', '🥈', '🥉', '4.', '5.'];

/** Wochentag/Stunde in Berlin und ein Schlüssel pro Woche (Datum des Sonntags). */
function berlinNow(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Berlin', weekday: 'short', hour: '2-digit', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date).map((p) => [p.type, p.value]));
  return { weekday: parts.weekday, hour: Number(parts.hour), key: `${parts.year}-${parts.month}-${parts.day}` };
}

function recapCard({ leaders, resolved, currency }) {
  const blocks = [];
  if (leaders.length) {
    blocks.push({ heading: '🏆 Beste Tipper der Woche', body: leaders.slice(0, 5).map((e, i) => `${MEDALS[i]} **${truncate(e.username, 40)}** · ${e.value >= 0 ? '+' : ''}${formatAmount(e.value, currency)}`).join('\n') });
  }
  if (resolved.length) {
    const top = [...resolved].sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0))[0];
    blocks.push({
      heading: `🎯 ${resolved.length} Prognose${resolved.length === 1 ? '' : 'n'} entschieden`,
      body: [`Größte: **${truncate(top.title, 120)}**${top.outcome ? ` → ${truncate(top.outcome, 60)}` : ''}${top.volume ? ` (${formatAmount(top.volume, currency)} gesetzt)` : ''}`,
        ...resolved.filter((m) => m !== top).slice(0, 4).map((m) => `• ${truncate(m.title, 80)}${m.outcome ? ` → ${truncate(m.outcome, 40)}` : ''}`)].join('\n'),
    });
  }
  return card({ eyebrow: '📅 Wochenrückblick', title: 'Das war die Woche auf HugoPredict', blocks, footer: 'Neue Woche, neue Prognosen – viel Glück!' });
}

function createWeeklyRecap({ api, store, ctx, env, logger }) {
  async function tick(client, { force = false, date = new Date() } = {}) {
    if (!api.configured) return;
    const t = berlinNow(date);
    if (!force && (t.weekday !== 'Sun' || t.hour < 18)) return;
    for (const guild of client.guilds.cache.values()) {
      const g = store.guild(guild.id);
      g.weeklyRecap ??= {};
      if (!force && g.weeklyRecap.lastKey === t.key) continue;
      const channel = await ctx.channel(guild, 'announcements').catch(() => null);
      if (!channel?.isTextBased?.()) continue;
      try {
        const [{ entries }, resolvedAll] = await Promise.all([api.getLeaderboard('weekly', { limit: 5 }), api.listMarkets({ status: 'resolved', limit: 25 })]);
        const weekAgo = date.getTime() - 7 * 86400e3;
        const resolved = resolvedAll.filter((m) => m.resolvedAt && new Date(m.resolvedAt).getTime() >= weekAgo);
        g.weeklyRecap.lastKey = t.key;
        store.save();
        if (!entries.length && !resolved.length) continue; // nichts los: lieber nichts posten
        await channel.send({ ...recapCard({ leaders: entries, resolved, currency: env.currency }), allowedMentions: { parse: [] } });
      } catch (err) {
        logger.warn('Wochenrückblick:', err.message);
      }
    }
  }
  return { tick };
}

module.exports = { createWeeklyRecap, recapCard, berlinNow };
