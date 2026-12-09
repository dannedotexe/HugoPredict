'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mod = require('../src/lib/moderation');
const { Store } = require('../src/lib/store');
const { createModActions } = require('../src/services/modActions');
const { classify, isCaps } = require('../src/services/automod');
const { appealBlock } = require('../src/interactions/appeals');
const { messageContentAllowed, resolveIntents } = require('../src/lib/intents');

const tmpStore = () => new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-modf-')));

function fakeGuild() {
  const bans = new Map();
  const audits = [];
  const guild = {
    id: 'G', name: 'HugoPredict', members: {
      me: { id: 'BOT' },
      ban: async (id, opts) => { bans.set(id, opts); },
      unban: async (id) => { if (!bans.delete(id)) { const e = new Error('Unknown Ban'); e.code = 10026; throw e; } },
    },
  };
  const ctx = { audit: async (g, route, entry) => audits.push({ route, ...entry }) };
  return { guild, bans, audits, ctx };
}
const fakeUser = (id = 'U') => { const dms = []; return { id, username: 'u', dms, send: async (p) => { dms.push(p); } }; };
const logger = { warn() {}, info() {}, error() {} };

test('3 gültige Verwarnungen → automatisch 30 Tage Bann mit Antrags-Knopf; Verwarnungen zählen danach nicht mehr', async () => {
  const store = tmpStore();
  const { guild, bans, ctx } = fakeGuild();
  const actions = createModActions({ store, ctx, logger });
  const user = fakeUser();
  assert.equal((await actions.warn(guild, user, { moderatorId: 'M', reason: 'a' })).banned, null);
  assert.equal((await actions.warn(guild, user, { moderatorId: 'M', reason: 'b' })).banned, null);
  const res = await actions.warn(guild, user, { moderatorId: 'M', reason: 'c' });
  assert.ok(res.banned);
  assert.equal(res.banned.action, 'ban');
  assert.equal(res.banned.durationMs, mod.ESCALATE_BAN_MS);
  assert.ok(bans.has('U'));
  assert.equal(mod.activeWarnings(store, 'G', 'U').length, 0);
  const banDm = user.dms.at(-1);
  assert.equal(banDm.components[0].toJSON().components[0].custom_id, 'hm:appeal:open:G');
  const t = mod.tempBans(store, 'G').U;
  assert.ok(Math.abs(Date.parse(t.until) - Date.now() - mod.ESCALATE_BAN_MS) < 5000);
});

test('Verwarnungen laufen nach 30 Tagen ab', () => {
  const store = tmpStore();
  const old = mod.recordCase(store, 'G', { action: 'warn', targetId: 'U', moderatorId: 'M', reason: 'alt' });
  old.at = new Date(Date.now() - 31 * 24 * 3600_000).toISOString();
  mod.recordCase(store, 'G', { action: 'warn', targetId: 'U', moderatorId: 'M', reason: 'neu' });
  assert.equal(mod.activeWarnings(store, 'G', 'U').length, 1);
  const h = mod.historyEmbed({ username: 'u' }, mod.casesFor(store, 'G', 'U')).toJSON();
  assert.match(h.description, /\(abgelaufen\)/);
  assert.match(mod.revokeWarning(store, 'G', 'U', old.number, { by: 'A', reason: 'x' }).error, /zählt schon nicht mehr/);
});

test('Zeitbann wird nach Ablauf automatisch aufgehoben und protokolliert', async () => {
  const store = tmpStore();
  const { guild, bans, ctx, audits } = fakeGuild();
  const actions = createModActions({ store, ctx, logger });
  await actions.ban(guild, fakeUser(), { moderatorId: 'M', reason: 'x', durationMs: 24 * 3600_000 });
  const invited = fakeUser();
  guild.rulesChannel = { isTextBased: () => true, isThread: () => false, permissionsFor: () => ({ has: () => true }) };
  guild.channels = { cache: new Map() };
  guild.invites = { create: async () => ({ url: 'https://discord.gg/neu123' }) };
  const client = { user: { id: 'BOT' }, guilds: { cache: new Map([['G', guild]]) }, users: { fetch: async () => invited } };
  await actions.sweepTempBans(client);
  assert.ok(bans.has('U'), 'noch nicht fällig');
  mod.tempBans(store, 'G').U.until = new Date(Date.now() - 1000).toISOString();
  await actions.sweepTempBans(client);
  assert.ok(!bans.has('U'));
  assert.equal(mod.tempBans(store, 'G').U, undefined);
  assert.equal(mod.casesFor(store, 'G', 'U').at(-1).action, 'unban');
  assert.ok(audits.some((a) => /Bann aufgehoben/.test(a.title)));
  assert.match(invited.dms.at(-1).embeds[0].toJSON().description, /discord\.gg\/neu123/);
  // Dauerhafter Bann legt keinen Zeitbann an
  await actions.ban(guild, fakeUser('V'), { moderatorId: 'M', reason: 'x' });
  assert.equal(mod.tempBans(store, 'G').V, undefined);
});

test('Auto-Mod erkennt Einladungen, Massen-Pings, Spam und Caps', () => {
  const msg = (content, mentions = []) => ({ content, author: { id: 'A' }, member: { permissions: { has: () => false } }, mentions: { users: new Map(mentions.map((m) => [m, {}])) } });
  const now = Date.now();
  assert.equal(classify(msg('komm auf discord.gg/abcdef'), [], now).rule, 'invite');
  assert.equal(classify(msg('hi', ['1', '2', '3', '4', '5']), [], now).rule, 'mentions');
  assert.equal(classify(msg('hi @everyone'), [], now).rule, 'mentions');
  assert.equal(classify(msg('x'), Array.from({ length: 6 }, (_, i) => ({ at: now - i * 500, text: String(i) })), now).rule, 'spam');
  assert.equal(classify(msg('kauf'), Array.from({ length: 3 }, () => ({ at: now - 1000, text: 'kauf' })), now).rule, 'spam');
  assert.equal(classify(msg('DAS IST VOLL UNFAIR HIER ECHT'), [], now).rule, 'caps');
  assert.equal(classify(msg('Hallo, wie geht es euch heute?'), [{ at: now, text: 'hallo, wie geht es euch heute?' }], now), null);
  assert.equal(isCaps('OK LOL'), false, 'kurz ist kein Caps-Spam');
});

test('Entbannungsantrag: nur einer gleichzeitig, nach Ablehnung 7 Tage warten', () => {
  assert.equal(appealBlock(undefined), null);
  assert.match(appealBlock({ status: 'pending', at: new Date().toISOString() }), /geprüft/);
  assert.match(appealBlock({ status: 'denied', at: new Date().toISOString() }), /neuen/);
  assert.equal(appealBlock({ status: 'denied', at: new Date(Date.now() - 8 * 24 * 3600_000).toISOString() }), null);
});

test('Message Content Intent schaltet Auto-Mod-Intents frei', async () => {
  assert.equal(await messageContentAllowed('t', { get: async () => ({ flags: 1 << 18 }) }), true);
  assert.equal(await messageContentAllowed('t', { get: async () => ({ flags: 1 << 19 }) }), true);
  assert.equal(await messageContentAllowed('t', { get: async () => ({ flags: 0 }) }), false);
  const r = await resolveIntents('t', { get: async () => ({ flags: 1 << 18 }) });
  assert.equal(r.messageContent, true);
  assert.equal(r.members, false);
});
