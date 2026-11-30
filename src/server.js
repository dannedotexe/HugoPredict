import './env.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { db } from './db.js';
import * as svc from './services.js';
import { RULES } from './rules.js';
import { seen, DEVICE_ID } from './ipBan.js';
import { botState, startBot } from './bot.js';
import { botApi } from './botApi.js';
import { startBackups } from './backup.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.set('trust proxy', 'loopback');
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "img-src 'self' https://mc-heads.net https://cdn.discordapp.com data:",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "connect-src 'self'",
    "frame-ancestors 'none'",
  ].join('; '));
  next();
});
app.use(express.json({ limit: '20kb' }));
app.use('/api/bot', botApi);
app.get('/api/health', (req, res) => res.json({ ok: true, uptime: Math.round(process.uptime()), bot: botState.online }));
// Seite, Skript und Stil immer frisch prüfen lassen (nach Updates sofort die neue Version)
app.use(express.static(path.join(root, '..', 'public'), {
  setHeaders: (res, file) => { if (/\.(html|js|css)$/.test(file)) res.setHeader('Cache-Control', 'no-cache'); },
}));
app.get('/lmsr.js', (req, res) => res.sendFile(path.join(root, 'lmsr.js')));

const COOKIE = 'hp_session';
const cookieFlags = `HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 3600}${process.env.COOKIE_SECURE === 'true' ? '; Secure' : ''}`;

function readToken(req) {
  const match = (req.headers.cookie || '').match(/(?:^|;\s*)hp_session=([a-f0-9]+)/);
  return match?.[1];
}

// Geräte-Kennung (zufällig, vom Browser erzeugt) – nur für Missbrauchs-Sperren
function readDevice(req) {
  const v = req.headers['x-device'] || (req.headers.cookie || '').match(/(?:^|;\s*)hp_d=([a-f0-9]{32})/)?.[1];
  return DEVICE_ID.test(String(v || '')) ? String(v) : null;
}

app.use((req, res, next) => {
  req.user = svc.userBySession(readToken(req));
  req.device = readDevice(req);
  if (req.user) seen(req.user.id, req.ip, req.device);
  next();
});

// Wraps a sync handler: return value is sent as JSON, AppErrors become 4xx responses.
const handle = (fn) => (req, res) => {
  try {
    res.json(fn(req, res) ?? { ok: true });
  } catch (err) {
    if (!(err instanceof svc.AppError)) console.error(err);
    res.status(err.status || 500).json({ error: err instanceof svc.AppError ? err.message : 'Serverfehler' });
  }
};
const auth = (req) => {
  if (!req.user) throw new svc.AppError('Bitte zuerst einloggen', 401);
  return req.user;
};
const admin = (req) => {
  if (!auth(req).isAdmin) throw new svc.AppError('Nur für Admins', 403);
  return req.user;
};

// Simple per-IP limit for login/register attempts.
const attempts = new Map();
function rateLimit(req) {
  const key = req.ip;
  const entry = attempts.get(key) || { n: 0, reset: Date.now() + 10 * 60e3 };
  if (Date.now() > entry.reset) Object.assign(entry, { n: 0, reset: Date.now() + 10 * 60e3 });
  if (++entry.n > 15) throw new svc.AppError('Zu viele Versuche, warte ein paar Minuten', 429);
  attempts.set(key, entry);
}

// Gesperrte IPs: kein Bieten, Verkaufen oder Auszahlen (auch nicht mit Zweitaccount)
app.post(['/api/markets/:id/buy', '/api/markets/:id/sell', '/api/withdrawals'], (req, res, next) => {
  try { svc.checkIpBan(req.ip, req.user, req.device); next(); } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// ---------- Public ----------

app.get('/api/status', handle(() => ({
  botOnline: botState.online,
  botEnabled: botState.enabled,
  botName: botState.username,
  payoutsNeedApproval: !!process.env.HUGO_API_KEY && process.env.WITHDRAW_AUTO_APPROVE === 'false',
  fee: svc.FEE,
  minWithdraw: svc.MIN_WITHDRAW,
  payCommand: (process.env.PAY_COMMAND || '/pay {player} {amount}').replace('{player}', botState.username).replace('{amount}', '<Betrag>'),
})));

app.post('/api/login/start', handle((req) => {
  rateLimit(req);
  svc.checkIpBan(req.ip, null, req.device);
  return svc.startLogin();
}));

app.post('/api/login/poll', handle((req, res) => {
  svc.checkIpBan(req.ip, null, req.device);
  const token = svc.pollLogin(req.body.secret);
  if (!token) return { loggedIn: false };
  seen(svc.userBySession(token)?.id, req.ip, req.device);
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; ${cookieFlags}`);
  return { loggedIn: true };
}));

app.post('/api/logout', handle((req, res) => {
  svc.logout(readToken(req));
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
}));

app.get('/api/me', handle((req) => ({ user: req.user ? svc.publicUser(req.user) : null })));

app.get('/api/markets', handle((req) => ({ markets: svc.listMarkets(req.query, { admin: !!req.user?.isAdmin }) })));
app.get('/api/markets/:id', handle((req) => ({ market: svc.getMarket(Number(req.params.id), req.user?.id, { admin: !!req.user?.isAdmin }) })));
app.get('/api/leaderboard', handle((req) => ({ leaders: svc.leaderboard({ period: String(req.query.period || 'all') }) })));
app.get('/api/players', handle((req) => ({ players: svc.searchPlayers(String(req.query.q || '').slice(0, 30)) })));
app.get('/api/players/:name', handle((req) => ({ player: svc.playerProfile(req.params.name) })));

// Teilen: /m/<id> liefert eine Vorschau (Discord, WhatsApp …) und leitet zur Prognose weiter.
const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
app.get('/m/:id', (req, res) => {
  let m;
  try {
    m = svc.getMarket(Number(req.params.id));
  } catch {
    return res.redirect('/');
  }
  const pctOf = (p) => (p < 0.005 ? '<1 %' : p > 0.995 ? '>99 %' : `${Math.round(p * 100)} %`);
  const odds = [...m.outcomes].sort((a, b) => b.price - a.price).slice(0, 4).map((o) => `${o.label} ${pctOf(o.price)}`).join(' · ');
  const site = (process.env.WEBSITE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
  const target = `/#/market/${m.id}`;
  res.type('html').send(`<!doctype html><html lang="de"><head><meta charset="utf-8">
<title>${escHtml(m.title)} – HugoPredict</title>
<meta property="og:site_name" content="HugoPredict">
<meta property="og:title" content="${escHtml(`${m.emoji} ${m.title}`)}">
<meta property="og:description" content="${escHtml(`${odds} – Biete mit auf HugoPredict.`)}">
<meta property="og:image" content="${escHtml(`${site}/logo.png`)}">
<meta property="og:url" content="${escHtml(`${site}/m/${m.id}`)}">
<meta name="theme-color" content="#33c26d">
<meta http-equiv="refresh" content="0;url=${escHtml(target)}">
</head><body><a href="${escHtml(target)}">Zur Prognose</a></body></html>`);
});

// ---------- Logged in ----------

app.post('/api/markets/:id/buy', handle((req) =>
  svc.buy(auth(req).id, Number(req.params.id), Number(req.body.outcomeId), req.body.amount)));
app.post('/api/markets/:id/sell', handle((req) =>
  svc.sell(auth(req).id, Number(req.params.id), Number(req.body.outcomeId), req.body.shares)));

app.get('/api/me/profile', handle((req) => ({ profile: svc.myProfile(auth(req).id) })));
app.get('/api/portfolio', handle((req) => svc.portfolio(auth(req).id)));
app.get('/api/withdrawals', handle((req) => ({ withdrawals: svc.userWithdrawals(auth(req).id) })));
app.post('/api/withdrawals', handle((req) => {
  const user = auth(req);
  // Das Bot-Konto (Testzugang über /panel) kann sich nicht selbst auszahlen
  if ((user.mc_name || '').toLowerCase() === String(botState.username || '').toLowerCase()) throw new svc.AppError('Das Bot-Konto kann nicht auszahlen – es ist nur zum Testen.', 403);
  return svc.requestWithdrawal(user.id, req.body.amount);
}));
app.post('/api/withdrawals/:id/cancel', handle((req) => svc.cancelWithdrawal(auth(req).id, Number(req.params.id))));

// ---------- Admin ----------

app.get('/api/admin/overview', handle((req) => {
  admin(req);
  return { ...svc.adminOverview(), bot: botState };
}));
app.post('/api/admin/markets', handle((req) => (admin(req), svc.createMarket(req.body))));
app.get('/api/admin/known-outcomes', handle((req) => (admin(req), { labels: svc.knownOutcomes(String(req.query.category || '')) })));
app.get('/api/admin/stats', handle((req) => (admin(req), svc.adminStats(botState))));
app.post('/api/admin/markets/:id/edit', handle((req) => (admin(req), svc.editMarket(Number(req.params.id), req.body))));
app.get('/api/admin/markets/:id/resolve-preview', handle((req) => (admin(req), svc.resolvePreview(Number(req.params.id), Number(req.query.o)))));
app.post('/api/admin/markets/:id/hide', handle((req) => (admin(req), svc.setMarketHidden(Number(req.params.id), req.body.hidden !== false))));
app.post('/api/admin/markets/:id/feature', handle((req) => (admin(req), svc.featureMarket(Number(req.params.id), req.body.on !== false))));
app.get('/api/admin/users', handle((req) => (admin(req), { users: svc.adminUsers({ q: req.query.q }) })));
app.get('/api/admin/users/:id', handle((req) => (admin(req), { user: svc.adminUser(Number(req.params.id)) })));
app.post('/api/admin/users/:id/ban', handle((req) => (admin(req), svc.setBanned(Number(req.params.id), req.body.banned === true, req.body.rule))));
app.get('/api/rules', handle(() => ({ rules: RULES })));
app.post('/api/admin/markets/:id/close', handle((req) => (admin(req), svc.closeMarket(Number(req.params.id)))));
app.post('/api/admin/markets/:id/resolve', handle((req) =>
  (admin(req), svc.resolveMarket(Number(req.params.id), Number(req.body.outcomeId)))));
app.post('/api/admin/markets/:id/cancel', handle((req) => (admin(req), svc.cancelMarket(Number(req.params.id)))));
app.post('/api/admin/withdrawals/:id/approve', handle((req) => (admin(req), svc.approveWithdrawal(Number(req.params.id)))));
app.post('/api/admin/credit', handle((req) => (admin(req), svc.adminCredit(req.body.username, req.body.amount, req.body.note))));

app.use('/api', (req, res) => res.status(404).json({ error: 'Nicht gefunden' }));

const port = Number(process.env.PORT || 3000);
const server = app.listen(port, () => console.log(`HugoPredict läuft auf http://localhost:${port}`));
const bot = startBot();
startBackups();

function shutdown(signal) {
  console.log(`${signal} erhalten, fahre herunter…`);
  bot?.stop();
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
