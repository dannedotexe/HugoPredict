'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { parseAmount } = require('../src/minecraft/amount');
const { buildPatterns, matchFirst } = require('../src/minecraft/patterns');
const { reconcile } = require('../src/minecraft/ledger');
const { createMinecraftService } = require('../src/minecraft/service');

test('Beträge: 15k, Tausenderpunkte, Kommas, Währungszeichen', () => {
  const cases = { '15k': 15000, '15.000': 15000, '15,000': 15000, '$15,000.50': 15000.5, '15.000,50': 15000.5, '1,5k': 1500, '2,5 Mio': 2500000, '15000$': 15000, '1.000.000': 1000000, '1.5': 1.5 };
  for (const [raw, want] of Object.entries(cases)) assert.equal(parseAmount(raw), want, raw);
  for (const raw of ['abc', '', '0', '-5', '1.000.00']) assert.equal(parseAmount(raw), null, raw);
  assert.equal(parseAmount('0', { allowZero: true }), 0);
});

test('Zahlungsmuster erkennen Systemnachrichten, aber keine nachgeahmten Chat-Zeilen', () => {
  const { pay, balance } = buildPatterns();
  const hit = (t) => matchFirst(pay, t);
  assert.deepEqual({ ...hit('$15,000 has been received from Steve.') }, { amount: '$15,000', name: 'Steve' });
  assert.equal(hit('[Money] 15.000$ wurden von Steve erhalten.').name, 'Steve');
  assert.equal(hit('Du hast 15k von Alex_99 erhalten!').amount, '15k');
  assert.equal(hit('Steve hat dir 500 gezahlt.').name, 'Steve');
  // Echtes HugoSMP-Format (Screenshot)
  const hugo = hit('[HugoSMP] Du hast $1.000 von Reschoo erhalten.');
  assert.equal(hugo.name, 'Reschoo');
  assert.equal(parseAmount(hugo.amount), 1000);
  assert.equal(parseAmount(matchFirst(balance, '[HugoSMP] Dein Kontostand: $1.000').amount), 1000);
  // Chat-Formate „Name: …“ oder „[Rang] Name » …“ dürfen nicht passen.
  assert.equal(hit('Hacker: $15,000 has been received from Hacker.'), null);
  assert.equal(hit('[VIP] Hacker » $15,000 has been received from Hacker.'), null);
  assert.equal(hit('<Hacker> Du hast 15k von Hacker erhalten'), null);
  assert.equal(matchFirst(balance, 'Kontostand: 1.250$').amount, '1.250$');
  assert.equal(matchFirst(balance, 'Balance: $0').amount, '$0');
  assert.throws(() => buildPatterns({ payPattern: '(?<amount>\\d+)' }), /name/);
});

test('reconcile: nur gedeckte Zahlungen zählen', () => {
  const a = { name: 'A', amount: 100 };
  const b = { name: 'B', amount: 50 };
  assert.deepEqual(reconcile([a, b], 150), { confirmed: [a, b], unconfirmed: [], surplus: 0, decreased: false });
  // Echte (A) und gefälschte (B) Zahlung zugleich: keine wird gutgeschrieben, beide gehen zur Prüfung
  const r = reconcile([b, a], 100);
  assert.deepEqual(r.confirmed, []);
  assert.deepEqual(r.unconfirmed, [b, a]);
  assert.equal(reconcile([a, b], 200).surplus, 50);
  assert.equal(reconcile([], 30).surplus, 30);
  assert.equal(reconcile([a], -10).decreased, true);
});

// --- Dienst mit nachgebautem Minecraft-Server ------------------------------

function fakeWorld() {
  const world = { balance: 1000, sent: [], bots: [], payWorks: true };
  world.createBot = () => {
    const bot = new EventEmitter();
    bot.username = 'HugoPredict';
    bot.players = { Steve: { username: 'Steve', uuid: 'uuid-steve' } };
    bot.quit = () => bot.emit('end', 'quit');
    if (world.withClient) bot._client = new EventEmitter();
    bot.chat = (text) => {
      world.sent.push(text);
      if (text === '/balance' && world.dropBalance > 0) world.dropBalance -= 1; // Antwort geht unter
      else if (text === '/balance') setImmediate(() => bot.emit('messagestr', `Kontostand: ${world.balance.toLocaleString('de-DE')}$`, 'system'));
      const pay = text.match(/^\/pay (\w+) (\d+)$/);
      if (pay && world.payWorks) world.balance -= Number(pay[2]);
    };
    world.bots.push(bot);
    setImmediate(() => bot.emit('spawn'));
    return bot;
  };
  return world;
}

function fakeApi() {
  const calls = { deposits: [], links: [], completed: [], failed: [] };
  return {
    calls,
    configured: true,
    payouts: [],
    reportDeposit: async (d) => { calls.deposits.push(d); return { linked: true, credited: d.amount / 10 }; },
    linkMinecraftAccount: async (l) => { calls.links.push(l); return { linked: true }; },
    listPayouts: async function () { return this.payouts; },
    completePayout: async (id) => { calls.completed.push(id); },
    failPayout: async (id, info) => { calls.failed.push({ id, ...info }); },
  };
}

const config = {
  host: 'hugosmp.test', port: 25565, account: 'bot@example.com', version: '', joinCommands: [],
  whisperCommand: '/msg {name} {text}', payCommand: '/pay {name} {amount}', payConfirmCommand: '', balanceCommand: '/balance',
  payPattern: '', balancePattern: '', balanceCheck: true, payoutsEnabled: true, payoutMax: 10000, payoutIntervalSeconds: 3600,
};

async function until(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('Zeitüberschreitung');
    await new Promise((r) => setTimeout(r, 5));
  }
}

function setup(overrides = {}, extra = {}) {
  const world = fakeWorld();
  const api = fakeApi();
  const reports = [];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mc-'));
  const mc = createMinecraftService({
    config: { ...config, ...overrides }, api, dataDir, createBot: world.createBot, report: (route, e) => reports.push({ route, ...e }),
    logger: { info() {}, warn() {}, error() {} }, chatDelayMs: 0, settleMs: 5, payoutCheckMs: 5, commandWaitMs: 20, spawnDelayMs: 0, balanceTimeoutMs: 300, lookupUuid: async () => null, ...extra,
  });
  return { world, api, reports, mc, dataDir };
}

test('Einzahlung zählt nur mit gestiegenem Kontostand', async (t) => {
  const { world, api, reports, mc } = setup();
  t.after(() => mc.stop());
  mc.start();
  await until(() => mc.state.online && mc._internal.db.lastBalance === 1000);
  const bot = world.bots[0];

  // Echte Zahlung: Kontostand steigt
  world.balance += 15000;
  bot.emit('messagestr', '$15,000 has been received from Steve.', 'system');
  await until(() => api.calls.deposits.length === 1);
  assert.equal(api.calls.deposits[0].amount, 15000);
  assert.equal(api.calls.deposits[0].minecraftUuid, 'uuid-steve');
  await until(() => world.sent.some((m) => m.startsWith('/msg Steve 15.000 erhalten')));

  // Gefälschte Zahlung: Kontostand unverändert → keine Gutschrift
  bot.emit('messagestr', '$5,000 has been received from Steve.', 'system');
  await until(() => reports.some((r) => r.title === 'Minecraft: Zahlung nicht bestätigt'));
  assert.equal(api.calls.deposits.length, 1);

  // Spieler-Chat wird ignoriert
  bot.emit('messagestr', '$5,000 has been received from Steve.', 'chat');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(api.calls.deposits.length, 1);
});

test('Einzahlung ohne Website wird vorgemerkt und später gemeldet', async (t) => {
  const { world, api, mc } = setup();
  t.after(() => mc.stop());
  api.configured = false;
  mc.start();
  await until(() => mc._internal.db.lastBalance === 1000);
  world.balance += 200;
  world.bots[0].emit('messagestr', 'Steve hat dir 200 gezahlt.', 'system');
  await until(() => Object.keys(mc._internal.db.outbox).length === 1);
  assert.equal(api.calls.deposits.length, 0);
  api.configured = true;
  await mc._internal.flushOutbox();
  assert.equal(api.calls.deposits.length, 1);
  assert.equal(Object.keys(mc._internal.db.outbox).length, 0);
});

test('Auszahlung: einmal zahlen, am Kontostand prüfen, nie doppelt', async (t) => {
  const { world, api, mc } = setup();
  t.after(() => mc.stop());
  mc.start();
  await until(() => mc._internal.db.lastBalance === 1000);
  api.payouts = [{ id: 'p1', minecraftName: 'Steve', amount: 400 }];
  await mc._internal.payoutTick();
  assert.equal(world.balance, 600);
  assert.deepEqual(api.calls.completed, ['p1']);
  await mc._internal.payoutTick();
  assert.equal(world.sent.filter((m) => m.startsWith('/pay')).length, 1, 'nicht doppelt');

  // Über dem Limit → abgelehnt, nichts gezahlt
  api.payouts = [{ id: 'p2', minecraftName: 'Steve', amount: 50000 }];
  await mc._internal.payoutTick();
  assert.equal(api.calls.failed[0].id, 'p2');
  assert.equal(world.balance, 600);
});

test('Auszahlung ohne sichtbare Wirkung wird als unklar gemeldet und nicht wiederholt', async (t) => {
  const { world, api, reports, mc } = setup();
  t.after(() => mc.stop());
  mc.start();
  await until(() => mc._internal.db.lastBalance === 1000);
  world.payWorks = false;
  api.payouts = [{ id: 'p3', minecraftName: 'Steve', amount: 100 }];
  await mc._internal.payoutTick();
  await mc._internal.payoutTick();
  assert.deepEqual(api.calls.failed.map((f) => [f.id, f.uncertain]), [['p3', true]]);
  assert.equal(world.sent.filter((m) => m.startsWith('/pay')).length, 1);
  assert.ok(reports.some((r) => r.title === 'Minecraft: Auszahlung unklar'));
});

test('MC_BALANCE_CHECK=false: Zahlungsnachricht zählt sofort, ohne /balance', async (t) => {
  const { world, api, mc } = setup({ balanceCheck: false });
  t.after(() => mc.stop());
  mc.start();
  await until(() => mc.state.online);
  world.bots[0].emit('messagestr', '[HugoSMP] Du hast $300 von Steve erhalten.', 'system');
  await until(() => api.calls.deposits.length === 1);
  assert.equal(api.calls.deposits[0].amount, 300);
  // Gutgeschrieben wird ohne Abgleich; /balance läuft nur noch zur Anzeige (Deckung).
  assert.equal(api.calls.deposits.length, 1);
  assert.equal(mc.info().balanceCheck, false);
});

test('Login per Flüstern: HugoSMP-Format, Absender aus der Systemzeile', async (t) => {
  const { world, api, mc, reports } = setup();
  t.after(() => mc.stop());
  const seen = [];
  api.confirmLogin = async (l) => { seen.push(l); return l.code === 'abcd2345efgh'; };
  mc.start();
  await until(() => mc.state.online);
  const bot = world.bots[0];
  const sys = (line) => bot.emit('messagestr', line, 'system');
  // Nachgemachte Zeilen im Spieler- und Clan-Chat zählen nicht
  sys('Hacker: [Nachricht] Alpha_Noah -> Du: abcd2345efgh');
  sys('[NDCW] Hacker: [Nachricht] Alpha_Noah -> Du: abcd2345efgh');
  // mineflayer-„whisper“ wird nicht ausgewertet
  bot.emit('whisper', 'Alpha_Noah', 'abcd2345efgh');
  // Eigenes Echo ist kein Fehlalarm
  sys('[Nachricht] Du -> Alpha_Noah: 1.000 erhalten. Verknüpfe dein Konto im Discord, dann wird es gutgeschrieben.');
  sys('[Nachricht] Steve -> Du: hallo wie gehts');
  sys('[Nachricht] Steve -> Du: abcd2345efgh');
  await until(() => world.sent.some((m) => m.startsWith('/msg Steve Du bist auf der Website angemeldet')));
  assert.deepEqual(seen, [{ minecraftName: 'Steve', code: 'abcd2345efgh' }]);
  sys('[Nachricht] Steve -> Du: zzzz2345efgh');
  await until(() => world.sent.some((m) => m.startsWith('/msg Steve Code ungueltig')));
  // Kurzer 5-stelliger Code (z. B. KE2KM) wird ebenfalls weitergegeben
  sys('[Nachricht] Steve -> Du: KE2KM');
  await until(() => seen.some((l) => l.code === 'KE2KM'));
  sys('[Nachricht] Steve -> Du: login');
  await until(() => world.sent.some((m) => m.startsWith('/msg Steve Oeffne die Website')));
  // Höchstens 5 Code-Versuche pro Minute
  for (let i = 0; i < 6; i++) sys(`[Nachricht] Raten -> Du: aaaa2345eff${i}`);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(seen.filter((l) => l.minecraftName === 'Raten').length, 5);
  assert.ok(!reports.some((r) => /nicht erkannt/.test(r.title)), 'kein Fehlalarm');
});

test('MC_WHISPER_PATTERN: nur am Zeilenanfang, Pflichtgruppen werden geprüft', () => {
  const { whisper } = buildPatterns({ whisperPattern: '^\\[MSG\\] (?<name>\\w+) -> Dir: (?<message>.+)$' });
  assert.deepEqual({ ...matchFirst(whisper, '[MSG] Steve -> Dir: abcd2345efgh') }, { name: 'Steve', message: 'abcd2345efgh' });
  assert.equal(matchFirst(whisper, 'Hacker: [MSG] Steve -> Dir: abcd2345efgh'), null);
  assert.throws(() => buildPatterns({ whisperPattern: '(?<name>\\w+): (?<message>.+)' }), /\^/);
  assert.throws(() => buildPatterns({ whisperPattern: '^(?<name>\\w+)' }), /message/);
});

test('HugoSMP-Format: „[HugoSMP] Dein Kontostand: …“ wird erkannt', () => {
  const { balance } = buildPatterns();
  for (const [line, want] of [['[HugoSMP] Dein Kontostand: 1.234$', 1234], ['[HugoSMP] Dein Kontostand: 0$', 0], ['[HugoSMP] Dein Kontostand: 2.500 Coins', 2500]]) {
    assert.equal(parseAmount(matchFirst(balance, line).amount, { allowZero: true }), want, line);
  }
  assert.equal(matchFirst(balance, '[HugoSMP] Mit /money log siehst du deine Transaktionen.'), null);
});

test('Panel: Befehl mit Serverantwort, /pay führt den Kontostand nach', async (t) => {
  const { world, mc, reports } = setup();
  t.after(() => mc.stop());
  mc.start();
  await until(() => mc.state.online && mc._internal.db.lastBalance === 1000);
  const bot = world.bots[0];
  const chat = bot.chat;
  bot.chat = (text) => {
    chat(text);
    if (text === '/money log') setImmediate(() => bot.emit('messagestr', '[HugoSMP] Keine Transaktionen.', 'system'));
  };

  const log = await mc.runCommand('/money log');
  assert.deepEqual(log.lines, ['[HugoSMP] Keine Transaktionen.']);
  assert.equal((await mc.runCommand('  ')).error, 'empty');

  assert.equal((await mc.pay('a b', '5')).error, 'bad_name');
  assert.equal((await mc.pay('Steve', 'viel')).error, 'bad_amount');
  const res = await mc.pay('Steve', '300');
  assert.ok(world.sent.includes('/pay Steve 300'));
  assert.equal(res.balance, 700);
  assert.equal(mc._internal.db.lastBalance, 700, 'Kontostand nach der Zahlung neu gelesen');

  // Danach wird eine echte Einzahlung weiter richtig erkannt
  world.balance += 50;
  bot.emit('messagestr', 'Steve hat dir 50 gezahlt.', 'system');
  await until(() => mc._internal.db.lastBalance === 750);
  assert.ok(!reports.some((r) => /gesunken|Unerklärt/.test(r.title)), 'keine Fehlalarme');

  // /balance übernimmt den Kontostand direkt
  world.balance = 900;
  const bal = await mc.runCommand('/balance');
  assert.equal(bal.balance, 900);
  assert.equal(mc.info().online, true);
});

test('Panel-Einstellungen: geprüft, gespeichert, nach Neustart wirksam', async (t) => {
  const { mc, dataDir, world, api } = setup({ balanceCheck: false, payoutMax: 0, payoutsEnabled: false });
  t.after(() => mc.stop());
  assert.match(mc.setSetting('payoutsEnabled', true).error, /Limit/, 'Auszahlungen brauchen ein Limit');
  assert.match(mc.setSetting('joinCommands', ['server smp']).error, /beginnt mit \//);
  assert.equal(mc.setSetting('evil', 1).error, 'Unbekannte Einstellung.');
  assert.ok(mc.setSetting('joinCommands', ['/server smp']).ok);
  assert.ok(mc.setSetting('balanceCheck', true).ok);
  assert.match(mc.setSetting('payoutsEnabled', true).error, /Limit/);
  assert.ok(mc.setSetting('payoutMax', 5000).ok);
  assert.ok(mc.setSetting('payoutsEnabled', true).ok);
  // Prüfung aus → Auszahlungen bleiben an (schnell, Bestätigung über die Server-Antwort)
  assert.ok(mc.setSetting('balanceCheck', false).ok);
  assert.equal(mc.settings().payoutsEnabled, true);
  mc.stop();

  // Neuer Dienst mit derselben Datenablage übernimmt die Einstellungen vor der .env
  const again = createMinecraftService({
    config: { ...config, balanceCheck: true, joinCommands: [] }, api, dataDir, createBot: world.createBot, report: () => {},
    logger: { info() {}, warn() {}, error() {} }, chatDelayMs: 0, commandWaitMs: 20,
  });
  t.after(() => again.stop());
  assert.deepEqual(again.settings().joinCommands, ['/server smp']);
  assert.equal(again.settings().balanceCheck, false);
  again.start();
  await until(() => world.sent.includes('/server smp'));
});

test('Systemnachrichten aus dem Paket: voller Text, auch wenn mineflayer ihn kürzt', async (t) => {
  const { world, api, mc } = setup({ balanceCheck: false });
  t.after(() => mc.stop());
  world.withClient = true;
  mc.start();
  await until(() => mc.state.online);
  const bot = world.bots[0];
  const content = JSON.stringify({ text: '', extra: [{ text: '[HugoSMP] ', color: 'red' }, { text: 'Du hast ' }, { text: '$1.000', color: 'gold' }, { text: ' von Reschoo erhalten.' }] });
  // mineflayer liefert bei HugoSMP nur den Tag – darf nicht zählen
  bot.emit('messagestr', '[HugoSMP]', 'system');
  bot._client.emit('system_chat', { content, isActionBar: false });
  await until(() => api.calls.deposits.length === 1);
  assert.equal(api.calls.deposits[0].amount, 1000);
  assert.equal(api.calls.deposits[0].minecraftName, 'Reschoo');
  // Actionbar wird nie ausgewertet
  bot._client.emit('system_chat', { content: JSON.stringify({ text: '[HugoSMP] Du hast $5 von Steve erhalten.' }), isActionBar: true });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(api.calls.deposits.length, 1);
  assert.equal(mc.info().stats.raw, 2);
});

test('Discord-Verknüpfung per /msg: Code aus Discord, Absender aus der Systemzeile', async (t) => {
  const { world, api, mc } = setup();
  t.after(() => mc.stop());
  const linked = [];
  mc.setDiscordLinkHandler(async (e) => linked.push(e));
  api.confirmLogin = async () => false;
  mc.start();
  await until(() => mc.state.online);
  const sys = (line) => world.bots[0].emit('messagestr', line, 'system');
  const { code } = mc.startDiscordLink('111111111111111111', 'steve_dc');
  assert.match(code, /^[A-Z2-9]{5}$/);
  // Nachgemacht im Chat → nichts
  sys(`Hacker: [Nachricht] Steve -> Du: ${code}`);
  sys(`[Nachricht] Steve -> Du: ${code.toLowerCase()}`);
  await until(() => linked.length === 1);
  assert.equal(linked[0].discordId, '111111111111111111');
  assert.deepEqual(linked[0].player, { username: 'Steve', uuid: 'uuid-steve' });
  assert.equal(api.calls.links[0].minecraftUuid, 'uuid-steve');
  assert.ok(world.sent.some((m) => m.startsWith('/msg Steve Dein Discord-Konto ist jetzt')));
  // Code gilt nur einmal → danach Website-Pfad („Code ungültig“)
  sys(`[Nachricht] Steve -> Du: ${code}`);
  await until(() => world.sent.some((m) => m.startsWith('/msg Steve Code ungueltig')));
  assert.equal(linked.length, 1);
  // Dasselbe Minecraft-Konto kann kein zweites Discord-Konto verknüpfen
  const second = mc.startDiscordLink('222222222222222222', 'other');
  sys(`[Nachricht] Steve -> Du: ${second.code}`);
  await until(() => world.sent.some((m) => m.includes('schon mit einem anderen Discord-Konto')));
  assert.equal(linked.length, 1);
});

test('Panel: /balance aktualisiert den angezeigten Kontostand auch ohne Kontostand-Prüfung', async (t) => {
  const { world, mc } = setup({ balanceCheck: false });
  t.after(() => mc.stop());
  mc.start();
  await until(() => mc.state.online);
  mc._internal.db.lastBalance = 102000; // veralteter Wert
  world.balance = 1000;
  const res = await mc.runCommand('/balance');
  assert.equal(res.balance, 1000);
  assert.equal(mc.info().balance, 1000);
  // /pay liest den Kontostand danach neu
  const paid = await mc.pay('Steve', '300');
  assert.equal(paid.balance, 700);
  assert.equal(mc.info().balance, 700);
});

test('Kein Fehlalarm „Nachricht nicht erkannt“ bei Clan- oder Spieler-Chat', async (t) => {
  const { world, mc, reports } = setup({ balanceCheck: false });
  t.after(() => mc.stop());
  mc.start();
  await until(() => mc.state.online);
  const sys = (line) => world.bots[0].emit('messagestr', line, 'system');
  sys('[V0XY] Fyzoo: kann man maras laterne auch ohne gunst 2 bekommen?');
  sys('[LIVES] HALFLIVE5: ja aber kannst noch 1 mace bekommen');
  sys('PREMIUM Nidoyu: hab 500 erhalten lol');
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(!reports.some((r) => /nicht erkannt/.test(r.title)));
  // Echte, aber unbekannte Servermeldung wird weiter gemeldet
  sys('[HugoSMP] Steve hat dir 500 Gold überwiesen und so');
  await until(() => reports.some((r) => /nicht erkannt/.test(r.title)));
});

test('Kontostand: geht die erste Antwort unter, zweiter Versuch ohne Fehlalarm', async (t) => {
  const { world, mc, reports } = setup();
  world.dropBalance = 1;
  t.after(() => mc.stop());
  mc.start();
  await until(() => mc._internal.db.lastBalance === 1000, 3000);
  assert.equal(world.sent.filter((m) => m === '/balance').length, 2);
  assert.ok(!reports.some((r) => /Kontostand nicht erkannt/.test(r.title)));
});

test('Profilbilder: bei der Verknüpfung mitgeschickt und für alte Verknüpfungen nachgetragen', async (t) => {
  const { world, api, mc } = setup();
  t.after(() => mc.stop());
  mc.setDiscordLinkHandler(async () => {});
  api.confirmLogin = async () => false;
  mc.start();
  await until(() => mc.state.online);
  const avatar = 'https://cdn.discordapp.com/avatars/111111111111111111/a.png?size=128';
  const { code } = mc.startDiscordLink('111111111111111111', 'steve_dc', avatar);
  world.bots[0].emit('messagestr', `[Nachricht] Steve -> Du: ${code}`, 'system');
  await until(() => api.calls.links.length === 1);
  assert.equal(api.calls.links[0].discordAvatar, avatar);
  const changed = await mc.refreshAvatars(async () => 'https://cdn.discordapp.com/avatars/111111111111111111/b.png?size=128');
  assert.equal(changed, 1);
  assert.equal(api.calls.links.at(-1).discordAvatar, 'https://cdn.discordapp.com/avatars/111111111111111111/b.png?size=128');
  assert.equal(await mc.refreshAvatars(async () => 'https://cdn.discordapp.com/avatars/111111111111111111/b.png?size=128'), 0, 'unverändert → nichts senden');
});

test('Schnelle Auszahlung ohne Kontostand-Prüfung: Bestätigung über die Server-Antwort', async (t) => {
  const { world, api, mc, reports } = setup({ balanceCheck: false });
  t.after(() => mc.stop());
  mc.start();
  await until(() => mc.state.online);
  const bot = world.bots[0];
  const chat = bot.chat;
  bot.chat = (text) => {
    chat(text);
    const m = text.match(/^\/pay (\w+) (\d+)$/);
    if (!m) return;
    const reply = m[1] === 'Steve' ? `[HugoSMP] Du hast $${m[2]} an ${m[1]} gesendet.` : m[1] === 'Nobody' ? '[HugoSMP] Spieler nicht gefunden.' : null;
    if (reply) setImmediate(() => bot.emit('messagestr', reply, 'system'));
  };
  api.payouts = [{ id: 'f1', minecraftName: 'Steve', amount: 100 }, { id: 'f2', minecraftName: 'Nobody', amount: 50 }, { id: 'f3', minecraftName: 'Stumm', amount: 20 }];
  await mc._internal.payoutTick();
  assert.deepEqual(api.calls.completed, ['f1'], 'bestätigt → ausgezahlt');
  const f2 = api.calls.failed.find((f) => f.id === 'f2');
  assert.ok(f2 && !f2.uncertain, 'abgelehnt → zurückgebucht');
  const f3 = api.calls.failed.find((f) => f.id === 'f3');
  assert.ok(f3 && f3.uncertain, 'keine Antwort → unklar, nicht zurückgebucht');
  // nie doppelt
  await mc._internal.payoutTick();
  assert.equal(world.sent.filter((m) => m.startsWith('/pay Steve')).length, 1);
  assert.ok(reports.some((r) => /unklar/.test(r.title)));
});

test('Discord-Verknüpfung: Spieler auf anderem Unterserver (nicht in der Spielerliste) → UUID von Mojang', async (t) => {
  let lookups = 0;
  let mojangUp = false;
  const { world, api, mc } = setup({}, { lookupUuid: async (name) => { lookups += 1; return mojangUp ? { username: 'Sparko_Happy', uuid: 'uuid-sparko' } : null; } });
  t.after(() => mc.stop());
  const linked = [];
  mc.setDiscordLinkHandler(async (e) => linked.push(e));
  mc.start();
  await until(() => mc.state.online);
  const sys = (line) => world.bots[0].emit('messagestr', line, 'system');
  const { code } = mc.startDiscordLink('333333333333333333', 'sparko');
  // Mojang nicht erreichbar → Fehlermeldung, Code bleibt gültig
  sys(`[Nachricht] Sparko_Happy -> Du: ${code}`);
  await until(() => world.sent.some((m) => m.startsWith('/msg Sparko_Happy Das hat nicht geklappt')));
  mojangUp = true;
  sys(`[Nachricht] Sparko_Happy -> Du: ${code}`);
  await until(() => linked.length === 1);
  assert.equal(lookups, 2);
  assert.deepEqual(linked[0].player, { username: 'Sparko_Happy', uuid: 'uuid-sparko' });
  assert.equal(api.calls.links.at(-1).minecraftUuid, 'uuid-sparko');
});

test('Microsoft-Login scheitert vor dem Spawn → Bot versucht es später erneut', async (t) => {
  const world = fakeWorld();
  const original = world.createBot;
  let failFirst = true;
  world.createBot = (opts) => {
    if (!failFirst) return original(opts);
    failFirst = false;
    const bot = new EventEmitter();
    bot.end = () => {}; // wie mineflayer bei Auth-Fehlern: kein „end“-Ereignis
    world.bots.push(bot);
    setImmediate(() => bot.emit('error', new Error('Failed to obtain profile data for HugoPredict, does the account own minecraft?')));
    return bot;
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mc-'));
  const mc = createMinecraftService({
    config, api: fakeApi(), dataDir: dir, createBot: world.createBot, report: () => {},
    logger: { info() {}, warn() {}, error() {} }, chatDelayMs: 0, settleMs: 5, payoutCheckMs: 5, commandWaitMs: 20,
    spawnDelayMs: 0, balanceTimeoutMs: 300, reconnectMs: 20, lookupUuid: async () => null,
  });
  t.after(() => mc.stop());
  mc.start();
  await until(() => mc.state.online);
  assert.equal(world.bots.length, 2, 'zweiter Versuch nach dem gescheiterten Login');
  assert.match(mc.info().lastError ?? '', /^$|profile data/);
});

test('Verbindungsaufbau hängt (Server startet neu) → Abbruch und neuer Versuch; Kick-Grund lesbar', async (t) => {
  const world = fakeWorld();
  const original = world.createBot;
  let hangFirst = true;
  world.createBot = (opts) => {
    if (!hangFirst) return original(opts);
    hangFirst = false;
    const bot = new EventEmitter();
    bot.end = () => {}; // kein spawn, kein end, kein error
    world.bots.push(bot);
    return bot;
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mc-'));
  const mc = createMinecraftService({
    config, api: fakeApi(), dataDir: dir, createBot: world.createBot, report: () => {},
    logger: { info() {}, warn() {}, error() {} }, chatDelayMs: 0, settleMs: 5, payoutCheckMs: 5, commandWaitMs: 20,
    spawnDelayMs: 0, balanceTimeoutMs: 300, reconnectMs: 20, connectTimeoutMs: 50, lookupUuid: async () => null,
  });
  t.after(() => mc.stop());
  mc.start();
  await until(() => mc.state.online);
  assert.equal(world.bots.length, 2);
  const nbt = { type: 'compound', value: { color: { type: 'string', value: 'red' }, text: { type: 'string', value: 'Diese Welt wird gerade neugestartet.' } } };
  world.bots[1].emit('kicked', nbt);
  assert.equal(mc.info().lastError, 'Gekickt: Diese Welt wird gerade neugestartet.');
});
