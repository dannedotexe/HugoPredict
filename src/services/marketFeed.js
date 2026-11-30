'use strict';

const crypto = require('node:crypto');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { truncate, formatAmount, formatPrice, discordTime } = require('../lib/embeds');
const { card, quote, upsert } = require('../lib/ui');
const theme = require('../config/theme');
const { emojis, withEmoji } = require('../lib/emojis');

/*
 * #prognosen: Jede Prognose erhält genau EINE Nachricht. Sie entsteht, wenn
 * die Prognose erstmals auftaucht, und wird bei Statuswechseln (pausiert,
 * Handel beendet, entschieden) oder relevanten Änderungen bearbeitet –
 * es entstehen keine Folgenachrichten und keine Benachrichtigungsflut.
 */

const STATUS_LABELS = {
  open: 'Offen',
  paused: 'Pausiert',
  closed: 'Handel beendet',
  resolved: 'Entschieden',
  rejected: 'Abgelehnt',
};
const STATUS_COLORS = {
  open: theme.colors.primary,
  paused: theme.colors.warning,
  closed: theme.colors.neutral,
  resolved: theme.colors.dark,
  rejected: theme.colors.danger,
};
const ACTIVE_STATUSES = ['open', 'paused', 'closed'];
const SEEN_LIMIT = 1000;

/** Kursbalken für „Ja“, z. B. ▰▰▰▰▰▰▰▱▱▱▱▱ */
function priceBar(yes, segments = 12) {
  if (!Number.isFinite(yes)) return null;
  const filled = Math.max(0, Math.min(segments, Math.round(yes * segments)));
  return `\`${'▰'.repeat(filled)}${'▱'.repeat(segments - filled)}\``;
}

/** Kurse: Ja/Nein mit Balken, sonst jeder Ausgang mit eigenem Balken. */
function pricesBody(market) {
  const outcomes = market.outcomes ?? [];
  const yesNo = Number.isFinite(market.yesPrice) || !outcomes.length;
  if (yesNo) {
    const bar = priceBar(market.yesPrice);
    return `**Ja** ${formatPrice(market.yesPrice)}  ·  **Nein** ${formatPrice(market.noPrice)}${bar ? `\n${bar}` : ''}`;
  }
  return outcomes.map((o) => {
    const bar = priceBar(o.price);
    return `**${truncate(o.label, 80)}** ${formatPrice(o.price)}${bar ? `\n${bar}` : ''}`;
  }).join('\n');
}

function marketActions(market) {
  if (!market.url) return [];
  return [new ActionRowBuilder().addComponents(withEmoji(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Zur Prognose').setURL(market.url), 'external'))];
}

/** Karte für eine Prognose (#prognosen und /prognosen). */
function marketCard(market, { currency }, { ephemeral = false, pingRoleId = null } = {}) {
  const label = STATUS_LABELS[market.status] ?? market.status;
  const blocks = [];
  if (market.description) blocks.push({ text: quote(truncate(market.description, 600)) });
  if (market.status === 'resolved') {
    blocks.push({ heading: 'Ergebnis', icon: 'resolved', body: `**${truncate(market.outcome ?? '—', 200)}**\nEntschieden ${discordTime(market.resolvedAt ?? market.resolvesAt)}` });
  } else {
    blocks.push({ heading: 'Kurse', icon: 'logo', body: pricesBody(market) });
  }
  blocks.push({
    heading: 'Details',
    icon: 'info',
    body: [
      `Volumen **${formatAmount(market.volume, currency)}**`,
      market.status !== 'resolved' ? `Handelsschluss ${discordTime(market.closesAt)}` : null,
      market.status !== 'resolved' ? `Entscheidung ${discordTime(market.resolvesAt)}` : null,
    ].filter(Boolean).join('\n'),
  });
  if (market.status === 'paused') blocks.push({ heading: 'Hinweis', icon: 'paused', body: 'Der Handel ist vorübergehend ausgesetzt.' });
  const payload = card({
    eyebrow: `${emojis.icon(market.status)}Prognose · ${label}${market.category ? ` · ${market.category}` : ''}`,
    title: truncate(`${market.emoji ? `${market.emoji} ` : ''}${market.title}`, 200),
    intro: pingRoleId ? `-# Neue Prognose für <@&${pingRoleId}>` : null,
    accent: STATUS_COLORS[market.status] ?? theme.colors.neutral,
    logo: false,
    blocks,
    actions: marketActions(market),
    footer: `Aktualisiert ${discordTime(new Date(), 'f')}`,
    ephemeral,
  });
  if (pingRoleId) payload.allowedMentions = { roles: [pingRoleId] };
  return payload;
}

/** DM an eine Person nach der Entscheidung. */
function resultDm(market, data, r) {
  const won = r.pnl > 0;
  return card({
    eyebrow: `${emojis.icon('resolved')}Prognose entschieden`,
    title: truncate(`${market.emoji ? `${market.emoji} ` : ''}${data.title || market.title}`, 200),
    intro: `Ergebnis: **${truncate(data.result ?? market.outcome ?? '—', 100)}**`,
    accent: won ? theme.colors.success : theme.colors.danger,
    logo: false,
    blocks: [{
      heading: won ? 'Glückwunsch!' : r.pnl < 0 ? 'Diesmal nicht' : 'Ausgeglichen',
      icon: won ? 'coin' : 'info',
      body: won
        ? `Du hast **+${formatAmount(r.pnl, '$')}** gewonnen${r.payout ? ` (Auszahlung ${formatAmount(r.payout, '$')})` : ''}. Das Geld ist schon auf deinem Konto.`
        : r.pnl < 0 ? `Du hast **${formatAmount(r.pnl, '$')}** verloren. Beim nächsten Mal!` : 'Gewinn und Einsatz gleichen sich aus.',
    }],
    actions: marketActions(market),
    footer: null,
  });
}

/** Änderungen unter einem Prozentpunkt bzw. einem $ lösen keine Bearbeitung aus. */
function marketHash(m) {
  const r = (v, f) => (Number.isFinite(v) ? Math.round(v * f) : null);
  return crypto.createHash('sha1')
    // Präfix = Darstellungsversion: Änderung erzwingt einmalig die Aktualisierung aller Karten.
    .update(JSON.stringify(['karte-v3', m.title, m.description, r(m.yesPrice, 100), r(m.noPrice, 100), (m.outcomes ?? []).map((o) => [o.label, r(o.price, 100)]), m.category, m.emoji, r(m.volume, 1), m.closesAt, m.resolvesAt, m.status, m.outcome, m.url]))
    .digest('hex');
}

/**
 * Bestimmt die nötigen Aktionen ohne Discord-Zugriff (testbar).
 * - Aktive Prognosen (offen/pausiert/beendet) erhalten eine Nachricht, solange das Limit nicht erreicht ist.
 * - Entschiedene Prognosen: bestehende Nachricht wird aktualisiert; ohne Nachricht nur
 *   gepostet, wenn die Prognose nach der Ersteinrichtung entschieden wurde.
 */
function planFeed({ active, resolved, messages, seenResolved, initialized, maxMarkets }) {
  const actions = [];
  const tracked = new Set(Object.keys(messages));
  let activeCount = active.filter((m) => tracked.has(m.id)).length;

  const ordered = [...active].sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));
  for (const m of ordered) {
    const ref = messages[m.id];
    if (ref) {
      if (ref.hash !== marketHash(m)) actions.push({ type: 'edit', market: m });
    } else if (activeCount < maxMarkets) {
      actions.push({ type: 'post', market: m });
      activeCount++;
    }
  }
  for (const m of resolved) {
    const ref = messages[m.id];
    if (ref) {
      if (ref.hash !== marketHash(m)) actions.push({ type: 'edit', market: m });
    } else if (initialized && !seenResolved.has(m.id)) {
      actions.push({ type: 'post', market: m });
    }
  }
  return actions;
}

function createMarketFeed({ api, store, env, ctx, logger, statusService }) {
  let running = false;
  const errorLog = new Map();

  function reportError(guild, step, err) {
    const key = `${step}:${err.code ?? err.message}`;
    if (Date.now() - (errorLog.get(key) ?? 0) < 10 * 60_000) return;
    errorLog.set(key, Date.now());
    logger.warn(`Prognosen (${step}):`, err.message);
    ctx.audit(guild, 'system', { title: 'Störung bei den Prognosen', description: `**${step}:** ${err.message}`, color: theme.colors.warning });
  }

  /**
   * Nach der Entscheidung: jede Person mit verknüpftem Konto bekommt eine DM mit ihrem Ergebnis.
   * Beim ersten Lauf werden bereits entschiedene Prognosen nur vorgemerkt (keine alten DMs).
   */
  async function notifyResults(guild, feed, resolved) {
    if (!feed.dmDone) {
      feed.dmDone = resolved.map((m) => m.id);
      return;
    }
    const done = new Set(feed.dmDone);
    for (const market of resolved.filter((m) => !done.has(m.id))) {
      let data;
      try {
        data = await api.marketResults(market.id);
      } catch (err) {
        reportError(guild, `Ergebnisse ${market.id}`, err);
        continue; // später erneut versuchen
      }
      for (const r of data.results) {
        const member = await guild.members.fetch(r.discordId).catch(() => null);
        if (!member) continue;
        await member.send(resultDm(market, data, r)).catch(() => {}); // DMs können geschlossen sein
      }
      done.add(market.id);
    }
    feed.dmDone = [...done].slice(-SEEN_LIMIT);
  }

  async function syncGuild(guild) {
    const feed = store.guild(guild.id).marketFeed;
    const channel = await ctx.channel(guild, 'marketOverview');
    if (!channel?.isTextBased()) return;

    let active;
    let resolved;
    try {
      const lists = await Promise.all(ACTIVE_STATUSES.map((status) => api.listMarkets({ status, limit: 100 })));
      active = lists.flat();
      resolved = await api.listMarkets({ status: 'resolved', limit: 25 });
      statusService.recordSync(true);
    } catch (err) {
      statusService.recordSync(false, err);
      return reportError(guild, 'Prognosen laden', err);
    }

    const seenResolved = new Set(feed.seen.resolved ?? []);
    const actions = planFeed({
      active, resolved, messages: feed.messages, seenResolved,
      initialized: Boolean(feed.initialized.overview), maxMarkets: env.marketFeedMaxMarkets,
    });

    // Ping nur für wirklich neue, offene Prognosen – nicht bei der Ersteinrichtung oder bei Bearbeitungen.
    const pingRoleId = feed.initialized.overview ? ctx.roleId(guild.id, 'notifyMarkets') : null;
    for (const { type, market } of actions) {
      const isNew = type === 'post' && market.status === 'open';
      const payload = marketCard(market, env, { pingRoleId: isNew ? pingRoleId : null });
      try {
        const ref = feed.messages[market.id];
        // Bearbeiten, sonst (fehlende oder alte Embed-Nachricht) neu senden.
        const msg = await upsert(channel, type === 'edit' && ref ? { channelId: channel.id, messageId: ref.messageId } : null, payload);
        feed.messages[market.id] = { messageId: msg.id, hash: marketHash(market) };
      } catch (err) {
        reportError(guild, `Prognose ${market.id}`, err);
      }
    }

    await notifyResults(guild, feed, resolved);
    await remindClosing(guild, channel, feed, active);

    for (const m of resolved) seenResolved.add(m.id);
    feed.seen.resolved = [...seenResolved].slice(-SEEN_LIMIT);
    feed.initialized.overview = true;
    store.save();
  }

  /** Eine Stunde vor Schluss: einmal „Letzte Chance“ mit Ping der Rolle „Neue Prognosen“. */
  async function remindClosing(guild, channel, feed, active) {
    feed.reminded ??= [];
    const done = new Set(feed.reminded);
    const nowMs = Date.now();
    const pingRoleId = ctx.roleId(guild.id, 'notifyMarkets');
    for (const m of active) {
      const closes = m.closesAt ? new Date(m.closesAt).getTime() : NaN;
      if (m.status !== 'open' || !Number.isFinite(closes) || done.has(m.id)) continue;
      const left = closes - nowMs;
      if (left <= 0 || left > REMIND_BEFORE_MS) continue;
      done.add(m.id);
      const payload = closingReminder(m, env, { pingRoleId });
      await channel.send(payload).catch((err) => reportError(guild, `Erinnerung ${m.id}`, err));
    }
    feed.reminded = [...done].slice(-SEEN_LIMIT);
  }

  async function tick(client) {
    if (running || !api.configured) return;
    running = true;
    try {
      for (const guild of client.guilds.cache.values()) {
        if (store.guild(guild.id).layoutVersion === 2) await syncGuild(guild);
      }
    } finally {
      running = false;
    }
  }

  return { tick, syncGuild };
}

const REMIND_BEFORE_MS = 60 * 60_000;

/** Karte „⏰ Letzte Chance“ eine Stunde vor Ende einer Prognose. */
function closingReminder(market, env, { pingRoleId = null } = {}) {
  const url = market.url || (env.websiteUrl ? `${env.websiteUrl.replace(/\/+$/, '')}/#/market/${market.id}` : null);
  const payload = card({
    eyebrow: '⏰ Letzte Chance',
    title: truncate(`${market.emoji ? `${market.emoji} ` : ''}${market.title}`, 200),
    intro: `${pingRoleId ? `<@&${pingRoleId}> ` : ''}Diese Prognose schließt ${discordTime(market.closesAt, 'R')} – jetzt noch tippen!`,
    accent: theme.colors.warning,
    logo: false,
    actions: url ? [new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Jetzt tippen').setURL(url))] : [],
  });
  payload.allowedMentions = { roles: pingRoleId ? [pingRoleId] : [] };
  return payload;
}

module.exports = { closingReminder, createMarketFeed, marketCard, marketActions, marketHash, planFeed, priceBar, STATUS_LABELS };
