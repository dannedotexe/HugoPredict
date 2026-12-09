'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PermissionsBitField, PermissionFlagsBits: P } = require('discord.js');
const mod = require('../src/lib/moderation');
const { Store } = require('../src/lib/store');
const { statsCard, collectStats } = require('../src/services/stats');
const { welcomePayload } = require('../src/services/welcome');
const { membersIntentAllowed, resolveIntents } = require('../src/lib/intents');

const member = (id, pos, perms = 0n) => ({ id, roles: { highest: { position: pos } }, permissions: new PermissionsBitField(perms) });
const guild = { ownerId: 'OWNER' };
const me = member('BOT', 10, P.ModerateMembers | P.KickMembers | P.BanMembers);
const actor = member('MOD', 5);

test('Moderation: Hierarchie und Schutzregeln', () => {
  assert.equal(mod.checkTarget('warn', { actor, target: member('U', 1), me, guild }), null);
  assert.match(mod.checkTarget('warn', { actor, target: actor, me, guild }), /selbst/);
  assert.match(mod.checkTarget('kick', { actor, target: member('OWNER', 1), me, guild }), /Eigentümer/);
  assert.match(mod.checkTarget('kick', { actor, target: member('X', 5), me, guild }), /gleich hohe oder höhere/);
  assert.match(mod.checkTarget('kick', { actor: member('OWNER', 20), target: member('X', 12), me, guild }), /über dem Bot/);
  assert.match(mod.checkTarget('timeout', { actor, target: member('A', 1, P.Administrator), me, guild }), /Administrator/);
  assert.match(mod.checkTarget('kick', { actor, target: null, me, guild }), /nicht auf dem Server/);
  assert.equal(mod.checkTarget('ban', { actor, target: null, me, guild }), null, 'Bann auch ohne Mitgliedschaft');
  const weakBot = member('BOT', 10);
  assert.match(mod.checkTarget('kick', { actor, target: member('U', 1), me: weakBot, guild }), /KickMembers/);
  assert.equal(mod.checkTarget('warn', { actor, target: member('U', 1), me: weakBot, guild }), null, 'Verwarnen braucht kein Bot-Recht');
});

test('Moderation: Fälle werden fortlaufend nummeriert und je Person abrufbar', () => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mod-')));
  const a = mod.recordCase(store, 'G', { action: 'warn', targetId: 'U1', moderatorId: 'M', reason: 'Spam' });
  const b = mod.recordCase(store, 'G', { action: 'timeout', targetId: 'U1', moderatorId: 'M', reason: 'Wiederholt', durationMs: 3600000, number: 999 });
  mod.recordCase(store, 'G', { action: 'kick', targetId: 'U2', moderatorId: 'M', reason: 'x' });
  assert.deepEqual([a.number, b.number], [1, 2]);
  assert.equal(mod.casesFor(store, 'G', 'U1').length, 2);
  mod.caseEmbed(b).toJSON();
  mod.noticeEmbed(b, 'HugoPredict').toJSON();
  const h = mod.historyEmbed({ username: 'u' }, mod.casesFor(store, 'G', 'U1')).toJSON();
  assert.match(h.fields[0].value, /2 Eintrag.*1 gültige Verwarnung/);
  assert.equal(mod.humanDuration(3600000), '1 Stunde');
});

test('Statistik: Embed mit und ohne Members-Intent', async () => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-stats-')));
  const g = store.guild('G');
  g.tickets = { a: { status: 'open' }, b: { status: 'closed' } };
  g.suggestions = { s: { status: 'open' } };
  mod.recordCase(store, 'G', { action: 'warn', targetId: 'U', moderatorId: 'M', reason: 'x' });
  const fakeGuild = { id: 'G', memberCount: 42 };
  const client = { guilds: { fetch: async () => ({ approximatePresenceCount: 7, approximateMemberCount: 43 }) } };
  const s = await collectStats(fakeGuild, { store, ctx: {}, membersIntent: false, client });
  assert.deepEqual([s.members, s.online, s.openTickets, s.openSuggestions, s.cases7d], [43, 7, 1, 1, 1]);
  const json = JSON.stringify(statsCard(s).components[0].toJSON());
  assert.match(json, /Hinweis/);
  assert.match(json, /\*\*—\*\* DC-Verifiziert/);
});

test('Begrüßung: gültige Direktnachricht mit Verweisen', () => {
  const p = welcomePayload({ guildId: '1', guildName: 'HugoPredict', ids: { docs: '2', support: '3' }, websiteUrl: 'https://x.de' });
  const json = p.components[0].toJSON();
  const text = JSON.stringify(json);
  assert.match(text, /<#2>/);
  assert.match(text, /<#3>/);
  const row = json.components.find((c) => c.type === 1);
  assert.equal(row.components[0].url, 'https://discord.com/channels/1/2');
  assert.ok(!JSON.stringify(welcomePayload({ guildId: '1', guildName: 'X' }).components[0].toJSON()).includes('"type":1,'), 'ohne IDs keine Buttons');
});

test('Intents: Members-Intent nur bei Freigabe, Fehler führen zum sicheren Verzicht', async () => {
  assert.equal(await membersIntentAllowed('t', { get: async () => ({ flags: 1 << 14 }) }), true);
  assert.equal(await membersIntentAllowed('t', { get: async () => ({ flags: 1 << 15 }) }), true);
  assert.equal(await membersIntentAllowed('t', { get: async () => ({ flags: 0 }) }), false);
  assert.equal(await membersIntentAllowed('t', { get: async () => { throw new Error('401'); } }), false);
  const r = await resolveIntents('t', { get: async () => ({ flags: 0 }) });
  assert.deepEqual([r.intents.length, r.members], [2, false], 'Guilds + GuildVoiceStates');
});

test('Regeln mit Paragrafen; gebannte Person sieht den Paragrafen', () => {
  const docs = require('../src/config/docs');
  const mod = require('../src/lib/moderation');
  const secs = docs.sections({ currency: '$', websiteUrl: '' });
  assert.match(secs[2].title, /^§3 Prognoseregeln$/);
  assert.match(secs[2].body, /\*\*§3\.4\*\* Manipulation/);
  assert.match(secs[2].body, /\*\*§3\.5\*\* .*Insider/);
  const choices = docs.paragraphChoices();
  assert.ok(choices.length <= 25 && choices.every((c) => c.name.length <= 100 && /^\d+\.\d+$/.test(c.value)));
  const notice = JSON.stringify(mod.noticeEmbed({ action: 'ban', reason: 'Zweitaccount', paragraph: '3.4' }, 'HugoPredict').toJSON());
  assert.match(notice, /Verstoß gegen §3\.4 Manipulation & Zweitaccounts/);
  assert.match(JSON.stringify(mod.caseEmbed({ action: 'ban', number: 1, targetId: '1', moderatorId: '2', reason: 'x', paragraph: '3.5' }).toJSON()), /§3\.5 Insider-Handel/);
});

test('/blacklist sperrt Discord und Website-Konto mit Paragraf', async () => {
  const cmd = require('../src/commands/blacklist');
  const calls = [];
  const highest = { position: 1 };
  const me = { id: 'BOT', permissions: { has: () => true }, roles: { highest: { position: 10 } } };
  const user = { id: '111111111111111111', username: 'alt', send: async (m) => calls.push(['dm', JSON.stringify(m)]) };
  const guild = {
    id: 'G', name: 'HugoPredict', ownerId: 'OWNER',
    members: { me, fetch: async () => ({ id: user.id, roles: { highest } }), ban: async (id, o) => calls.push(['ban', id, o.reason]) },
  };
  let reply;
  const interaction = {
    guild, user: { id: 'OWNER' }, member: { id: 'OWNER', user: { username: 'chef' }, roles: { highest: { position: 99 } } },
    options: {
      getSubcommand: () => 'hinzufügen', getUser: () => user,
      getString: (n) => ({ grund: 'Zweitaccount von xy', paragraf: '3.4' })[n], getInteger: () => null,
    },
    deferReply: async () => { interaction.deferred = true; }, editReply: async (p) => { reply = p; }, followUp: async (p) => { reply = p; }, reply: async (p) => { reply = p; },
  };
  const store = { guild: () => ({ moderation: { counter: 0, cases: [] } }), save() {} };
  const g = store.guild();
  store.guild = () => g;
  const deps = {
    store, logger: console,
    api: { configured: true, setWebsiteBan: async (id, b) => { calls.push(['web', id, b]); return { linked: true, banned: true, mcName: 'AltMC' }; } },
    ctx: { audit: async () => {} },
  };
  await cmd.execute(interaction, deps);
  assert.deepEqual(calls.find((c) => c[0] === 'web'), ['web', user.id, { banned: true, rule: '3.4' }]);
  assert.match(calls.find((c) => c[0] === 'ban')[2], /Blacklist · §3\.4/);
  assert.match(calls.find((c) => c[0] === 'dm')[1], /Verstoß gegen §3\.4.*Konto auf der Website ist ebenfalls gesperrt/);
  assert.equal(g.moderation.cases[0].paragraph, '3.4');
  assert.match(JSON.stringify(reply), /Gebannt.*Gesperrt: \*\*AltMC\*\*/);
});

test('Verwarnung aufheben: neueste oder per Fallnummer, bleibt im Verlauf, zählt nicht mehr', () => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-unwarn-')));
  const w1 = mod.recordCase(store, 'G', { action: 'warn', targetId: 'U', moderatorId: 'M', reason: 'Spam' });
  const t = mod.recordCase(store, 'G', { action: 'timeout', targetId: 'U', moderatorId: 'M', reason: 'x', durationMs: 600000 });
  const w2 = mod.recordCase(store, 'G', { action: 'warn', targetId: 'U', moderatorId: 'M', reason: 'Beleidigung' });
  assert.equal(mod.revokeWarning(store, 'G', 'U', null, { by: 'A', reason: 'Fehler' }).case.number, w2.number);
  assert.match(mod.revokeWarning(store, 'G', 'U', t.number, { by: 'A', reason: 'x' }).error, /keine Verwarnung/);
  assert.match(mod.revokeWarning(store, 'G', 'U', w2.number, { by: 'A', reason: 'x' }).error, /bereits/);
  assert.equal(mod.revokeWarning(store, 'G', 'U', w1.number, { by: 'A', reason: 'x' }).case.number, w1.number);
  assert.match(mod.revokeWarning(store, 'G', 'U', null, { by: 'A', reason: 'x' }).error, /keine gültige/);
  assert.equal(mod.activeWarnings(store, 'G', 'U').length, 0);
  const h = mod.historyEmbed({ username: 'u' }, mod.casesFor(store, 'G', 'U')).toJSON();
  assert.match(h.description, /~~#\d+ Verwarnung~~ \*\(aufgehoben\)\*/);
  assert.match(h.fields[0].value, /0 gültige Verwarnung/);
});
