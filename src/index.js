'use strict';

// Konfiguration zuerst laden, damit .env-Werte (z. B. BRAND_NAME) überall verfügbar sind.
let env;
try {
  const config = require('./config/env');
  config.assertDiscordEnv();
  env = config.env;
} catch (err) {
  console.error(`Konfigurationsfehler: ${err.message}`);
  process.exit(1);
}

const { Client, Events } = require('discord.js');
const { createLogger } = require('./lib/logger');
const { Store } = require('./lib/store');
const { HugoApi } = require('./lib/hugoApi');
const { RateLimiter, LockSet, LIMITS } = require('./lib/rateLimit');
const { createGuildContext } = require('./lib/guildContext');
const { embeds, formatRetry } = require('./lib/embeds');
const { replyPrivate } = require('./lib/respond');
const { emojis } = require('./lib/emojis');
const { loadCommands, loadInteractionHandlers } = require('./registry');
const { createStatusService } = require('./services/status');
const { createMarketFeed } = require('./services/marketFeed');
const { createStatsService } = require('./services/stats');
const { createWeeklyRecap } = require('./services/weeklyRecap');
const { createWelcomeService } = require('./services/welcome');
const { createSupportVoiceService } = require('./services/supportVoice');
const { createIdeasForumService } = require('./services/ideasForum');
const { createStaffNamesService } = require('./services/staffNames');
const { createBotRoleService } = require('./services/botRole');
const { createOgRoleService } = require('./services/ogRole');
const { createMemberRoleService } = require('./services/memberRole');
const { createMcVerifiedService } = require('./services/mcVerified');
const { resolveIntents, membersIntentAllowed, messageContentAllowed } = require('./lib/intents');
const { createModActions } = require('./services/modActions');
const { createAutomod } = require('./services/automod');
const { createMinecraftService } = require('./minecraft/service');
const { createActivityLog, instrument } = require('./services/activityLog');
const { syncRoleIcons } = require('./setup/setupServer');

const logger = createLogger(env.logLevel);
const store = new Store(env.dataDir);
const api = new HugoApi({ baseUrl: env.apiUrl, apiKey: env.apiKey, timeoutMs: env.apiTimeoutMs, logger });
const limiter = new RateLimiter();
const locks = new LockSet();
const ctx = createGuildContext({ store, logger });
// Letzte Ereignisse für das Admin-Panel mitschreiben (Verhalten bleibt gleich)
const activity = createActivityLog();
instrument({ ctx, logger, activity });
const startedAt = new Date();
const commands = loadCommands();
const handlers = loadInteractionHandlers();

// Der Client wird in main() erstellt, sobald feststeht, welche Intents freigegeben sind.
let client;

// Bot-Sicht im Browser (optional, MC_VIEWER_PORT). Geheimnis für die Links bleibt im Datenordner.
const viewer = env.minecraft.enabled && env.minecraft.viewerPort
  ? require('./minecraft/viewer').createViewer({ port: env.minecraft.viewerPort, secret: viewerSecret(), logger, info: () => minecraft?.info() })
  : null;
function viewerSecret() {
  const fs = require('node:fs');
  const file = require('node:path').join(env.dataDir, 'viewer-secret');
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { /* neu anlegen */ }
  const secret = require('node:crypto').randomBytes(32).toString('hex');
  fs.mkdirSync(env.dataDir, { recursive: true });
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}

// Minecraft-Bot (optional): meldet sich in den internen Channels aller Server.
const minecraft = env.minecraft.enabled
  ? createMinecraftService({
    config: env.minecraft,
    api,
    logger,
    dataDir: env.dataDir,
    createBot: (opts) => require('mineflayer').createBot(opts),
    viewer,
    report: async (route, entry) => {
      for (const guild of client?.guilds.cache.values() ?? []) await ctx.audit(guild, route, entry);
    },
  })
  : null;

const modActions = createModActions({ store, ctx, logger });
const status = createStatusService({ api, store, env, logger, minecraft });
const marketFeed = createMarketFeed({ api, store, env, ctx, logger, statusService: status });

const denyLog = new Map();

// Version (git) für /panel
let version = 'unbekannt';
try {
  version = require('node:child_process').execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
} catch {
  // ohne git
}

const deps = {
  env, api, store, ctx, logger, limiter, locks, minecraft, viewer, activity, version,
  services: {
    modActions,
    status,
    marketFeed,
    // Neustart über /panel: sauber beenden, pm2 startet den Prozess neu.
    restartBot: () => shutdown('Neustart über /panel', 1),
    runFeedsNow: () => {
      marketFeed.tick(client).catch((err) => logger.error('Prognosen:', err));
      status.tick(client, { force: true }).catch((err) => logger.error('Status:', err));
    },
  },

  /** Rate-Limit prüfen. Antwortet selbst und gibt false zurück, wenn überschritten. */
  checkRate(interaction, key) {
    const res = limiter.hit(`${key}:${interaction.user.id}`, LIMITS[key] ?? LIMITS.default);
    if (res.ok) return true;
    replyPrivate(interaction, { embeds: [embeds.warning('Zu viele Anfragen', `Bitte warte ${formatRetry(res.retryAfterMs)}.`)] }).catch(() => {});
    return false;
  },

  /** Verweigert eine Aktion und protokolliert den Versuch (gedrosselt). */
  async deny(interaction, action) {
    const key = `${interaction.user.id}:${action}`;
    if (interaction.guild && Date.now() - (denyLog.get(key) ?? 0) > 5 * 60_000) {
      denyLog.set(key, Date.now());
      await ctx.audit(interaction.guild, 'audit', {
        title: 'Zugriff verweigert',
        fields: [
          { name: 'Nutzer', value: `<@${interaction.user.id}> (${interaction.user.id})` },
          { name: 'Aktion', value: action },
          { name: 'Channel', value: interaction.channelId ? `<#${interaction.channelId}>` : '—' },
        ],
      });
    }
    return replyPrivate(interaction, { embeds: [embeds.error('Keine Berechtigung', 'Du darfst diese Aktion nicht ausführen.')] });
  },
};

// Kontoverknüpfung per /msg: Der Minecraft-Bot meldet, wer welchen Discord-Code geflüstert hat.
// MC-Verifiziert: Anmeldung auf der Website per /msg (und Discord verknüpft)
const mcVerified = createMcVerifiedService({ ctx, api, minecraft, logger });
deps.services.mcVerified = mcVerified;
minecraft?.setDiscordLinkHandler?.(async (event) => {
  await require('./interactions/verification').completeFromGame(event, deps, client);
  await mcVerified.onDiscordLinked(client, event.discordId).catch((err) => logger.warn('MC-Verifiziert:', err.message));
});
minecraft?.setWebsiteLoginHandler?.(({ minecraftName }) => mcVerified.onWebsiteLogin(client, minecraftName));

async function handleCommand(interaction) {
  const cmd = commands.get(interaction.commandName);
  if (!cmd) return;
  if (!interaction.inCachedGuild()) {
    return replyPrivate(interaction, { embeds: [embeds.error('Nur auf dem Server', 'Dieser Befehl ist nur auf dem HugoPredict-Server verfügbar.')] });
  }
  if (cmd.privilege && !ctx.can(interaction.member, cmd.privilege)) return deps.deny(interaction, `/${interaction.commandName}`);
  if (!deps.checkRate(interaction, cmd.rateLimit ?? 'default')) return;
  await cmd.execute(interaction, deps);
}

async function handleComponent(interaction) {
  const parts = interaction.customId.split(':');
  if (parts[0] !== 'hm') return; // z. B. Bestätigungs-Buttons mit eigenem Collector
  const handler = handlers.get(parts[1]);
  if (!handler) return;
  // Nur Handler mit `dm: true` (z. B. Entbannungsantrag aus der Bann-DM) laufen außerhalb des Servers.
  if (!interaction.inCachedGuild() && !handler.dm) return;
  await handler.handle(interaction, deps, parts.slice(2));
}

/** Registriert alle Event-Handler am Client. */
function wire({ stats, welcome, membersIntent, messageContent }) {
  // Auto-Mod (Spam, fremde Einladungen, Massen-Pings, Caps) – braucht den „Message Content Intent“
  if (messageContent) {
    const automod = createAutomod({ ctx, logger, modActions });
    client.on(Events.MessageCreate, (message) => automod.onMessage(message).catch((err) => logger.warn('Auto-Mod:', err.message)));
  }

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (interaction.isChatInputCommand() || interaction.isMessageContextMenuCommand()) await handleCommand(interaction);
      else if (interaction.isButton() || interaction.isModalSubmit() || interaction.isStringSelectMenu()) await handleComponent(interaction);
    } catch (err) {
      logger.error(`Interaktion ${interaction.isChatInputCommand() ? `/${interaction.commandName}` : interaction.customId} fehlgeschlagen:`, err);
      if (interaction.guild) {
        ctx.audit(interaction.guild, 'system', {
          title: 'Unerwarteter Fehler',
          description: `\`${String(err?.message ?? err).slice(0, 1000)}\``,
          fields: [{ name: 'Nutzer', value: `<@${interaction.user.id}>` }],
        });
      }
      if (interaction.isRepliable()) {
        replyPrivate(interaction, { embeds: [embeds.error('Unerwarteter Fehler', 'Bei der Verarbeitung ist ein Fehler aufgetreten. Das Team wurde informiert.')] }).catch(() => {});
      }
    }
  });

  // Manuell gelöschte Ticket-Channels freigeben, damit das Ticket-Limit nicht blockiert.
  client.on(Events.ChannelDelete, (channel) => {
    if (!channel.guild) return;
    const g = store.guild(channel.guild.id);
    const ticket = g.tickets[channel.id];
    if (!ticket) return;
    delete g.tickets[channel.id];
    store.save();
    if (ticket.status === 'open') {
      ctx.audit(channel.guild, 'tickets', { title: `Anfrage #${ticket.number} manuell entfernt`, description: 'Der Channel wurde ohne Abschluss über den Bot gelöscht. Es liegt kein Transkript vor.' });
    }
  });

  // Support-Warteraum: Warteschlange im Warteraum-Chat, Team in #moderation informieren
  const supportVoice = createSupportVoiceService({ store, ctx, logger });
  deps.services.supportVoice = supportVoice;
  client.on(Events.VoiceStateUpdate, (oldState, newState) => supportVoice.onVoiceStateUpdate(oldState, newState).catch((err) => logger.warn('Warteraum:', err.message)));

  // Rollenfarbe geändert → Rollen-Icon in der neuen Farbe
  client.on(Events.GuildRoleUpdate, (oldRole, newRole) => {
    const changed = oldRole.color !== newRole.color || oldRole.colors?.primaryColor !== newRole.colors?.primaryColor
      || oldRole.colors?.secondaryColor !== newRole.colors?.secondaryColor;
    if (changed) syncRoleIcons(newRole.guild, store).catch((err) => logger.warn('Rollen-Icons:', err.message));
  });

  // Forum #vorschläge: Status-Tags automatisch pflegen
  const ideasForum = createIdeasForumService({ store, logger });
  client.on(Events.ThreadCreate, (thread, newlyCreated) => ideasForum.onThreadCreate(thread, newlyCreated).catch((err) => logger.warn('Vorschläge:', err.message)));
  client.on(Events.ThreadUpdate, (oldThread, newThread) => ideasForum.onThreadUpdate(oldThread, newThread).catch((err) => logger.warn('Vorschläge:', err.message)));

  // Teamrolle im Server-Namen („Supporter | Steve“), nur mit „Server Members Intent“
  const staffNames = createStaffNamesService({ ctx, logger });
  deps.services.staffNames = staffNames;
  if (membersIntent) client.on(Events.GuildMemberUpdate, (oldMember, newMember) => staffNames.onMemberUpdate(oldMember, newMember).catch((err) => logger.warn('Teamnamen:', err.message)));

  // Andere Bots bekommen die Rolle „| Bots“
  const botRole = createBotRoleService({ ctx, logger });
  deps.services.botRole = botRole;
  if (membersIntent) client.on(Events.GuildMemberAdd, (member) => { if (member.user.bot) botRole.assign(member).catch(() => {}); });

  // Mitglied (+ Pings) direkt beim Beitritt; Verifiziert gibt es über die Verknüpfung
  const memberRole = createMemberRoleService({ ctx, logger });
  deps.services.memberRole = memberRole;

  // OG-Rolle für alle, die bis Ende 2026 beitreten
  const ogRole = createOgRoleService({ ctx, logger });
  deps.services.ogRole = ogRole;
  // Nacheinander, nicht gleichzeitig: Discord würde sonst die Rollenliste der einen
  // Vergabe mit der anderen überschreiben (die OG-Rolle ging so verloren).
  if (membersIntent) {
    client.on(Events.GuildMemberAdd, async (member) => {
      await memberRole.onMemberAdd(member).catch((err) => logger.warn('Mitglied-Rolle:', err.message));
      await ogRole.onMemberAdd(member).catch((err) => logger.warn('OG-Rolle:', err.message));
    });
  }

  // Begrüßung neuer Mitglieder per Direktnachricht (nur mit „Server Members Intent“)
  if (membersIntent) client.on(Events.GuildMemberAdd, (member) => welcome.onMemberAdd(member).catch((err) => logger.warn('Begrüßung:', err.message)));

  client.once(Events.ClientReady, async (c) => {
    if (!membersIntent) logger.warn('„Server Members Intent“ nicht freigegeben – Begrüßung und Teile der Statistik sind deaktiviert.');
    if (!messageContent) logger.warn('„Message Content Intent“ nicht freigegeben – Auto-Mod ist aus.');
    logger.info(`Eingeloggt als ${c.user.tag} auf ${c.guilds.cache.size} Server(n).`);
    if (!api.configured) logger.warn('Website-API nicht konfiguriert (HUGO_API_URL/HUGO_API_KEY) – Konto- und Prognosefunktionen sind deaktiviert.');
    if (env.guildId && !c.guilds.cache.has(env.guildId)) logger.warn(`Bot ist nicht auf dem Server DISCORD_GUILD_ID=${env.guildId}.`);

    // Custom-Emojis zuerst bereitstellen, damit Panels und Embeds sie nutzen können.
    await emojis.sync(c, logger);
    minecraft?.start();
    // Discord-Profilbilder der Verknüpften an die Website (für „Mein Profil“)
    minecraft?.refreshAvatars?.(async (id) => (await c.users.fetch(id)).displayAvatarURL({ extension: 'png', size: 128 }))
      .catch((err) => logger.warn('Profilbilder:', err.message));
    deps.services.supportVoice?.init(c);

    const every = (ms, fn, name) => {
      const run = () => fn(c).catch((err) => logger.error(`${name}:`, err));
      run();
      intervals.push(setInterval(run, ms));
    };
    // Status alle 15 Sekunden prüfen; bearbeitet wird nur bei Änderungen.
    every(15_000, status.tick, 'Status');
    every(env.marketFeedIntervalSeconds * 1000, marketFeed.tick, 'Prognosen');
    every(60 * 60_000, stats.tick, 'Statistik');
    // Zeitbanne (auch der automatische 30-Tage-Bann) automatisch aufheben
    every(60_000, (c) => modActions.sweepTempBans(c), 'Zeitbanne');
    // Sonntags ab 18 Uhr: Wochenrückblick in #ankündigungen (prüft alle 15 Minuten)
    const recap = createWeeklyRecap({ api, store, ctx, env, logger });
    every(15 * 60_000, (c) => recap.tick(c), 'Wochenrückblick');
    // Wird der „Server Members Intent“ später freigeschaltet, startet der Bot neu, um ihn zu nutzen.
    // pm2 bzw. systemd starten den Prozess automatisch wieder.
    if (!membersIntent || !messageContent) {
      intervals.push(setInterval(async () => {
        if ((!membersIntent && await membersIntentAllowed(env.discordToken)) || (!messageContent && await messageContentAllowed(env.discordToken))) {
          logger.info('Ein Intent wurde freigeschaltet – Neustart, um ihn zu aktivieren.');
          shutdown('Intent-Freigabe', 1);
        }
      }, 10 * 60_000));
    }
    intervals.push(setInterval(() => limiter.sweep(), 10 * 60_000));
  });

  client.on(Events.Error, (err) => logger.error('Discord-Client:', err));
}

const intervals = [];
process.on('unhandledRejection', (err) => logger.error('Unbehandelte Promise-Ablehnung:', err));

function shutdown(signal, code = 0) {
  logger.info(`${signal} empfangen – fahre herunter.`);
  intervals.forEach(clearInterval);
  minecraft?.stop();
  try {
    store.flush();
  } catch (err) {
    logger.error('Store konnte nicht gespeichert werden:', err);
  }
  (client ? client.destroy() : Promise.resolve()).finally(() => process.exit(code));
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

async function main() {
  const { intents, members: membersIntent, messageContent } = await resolveIntents(env.discordToken);
  client = new Client({ intents });
  deps.membersIntent = membersIntent;
  const stats = createStatsService({ store, ctx, logger, membersIntent });
  const welcome = createWelcomeService({ store, env, logger, ctx });
  deps.services.stats = stats;
  deps.messageContent = messageContent;
  wire({ stats, welcome, membersIntent, messageContent });
  await client.login(env.discordToken);
}

main().catch((err) => {
  logger.error('Login fehlgeschlagen – prüfe DISCORD_TOKEN:', err.message);
  process.exit(1);
});
