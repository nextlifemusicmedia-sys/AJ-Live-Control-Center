require('dotenv').config();
const express = require('express');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { google } = require('googleapis');
const { pool, migrate } = require('./db');
const { encrypt, decrypt } = require('./security');
const yt = require('./youtube');

const scrypt = promisify(crypto.scrypt);
const app = express();
// Express 4 async handlers ke errors apne aap pakadta nahin; yahan har route handler ko wrap karte hain taaki DB/YouTube error se server crash na ho.
for (const m of ['get', 'post']) {
  const orig = app[m].bind(app);
  app[m] = (p, ...h) => h.length ? orig(p, ...h.map(f => (typeof f === 'function' && f.length < 4)
    ? (req, res, next) => { try { Promise.resolve(f(req, res, next)).catch(next); } catch (e) { next(e); } } : f)) : orig(p);
}
const PORT = process.env.PORT || 10000;
const upload = multer({ dest: '/tmp/aj-live-thumbnails', limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: (req, file, cb) => {
  const ok = ['image/jpeg', 'image/png'].includes(file.mimetype);
  cb(ok ? null : new Error('Only JPG or PNG thumbnails are supported.'), ok);
}});

app.set('trust proxy', 1);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '../views'));
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, '../public')));
app.use(session({
  store: new PgSession({ pool, tableName: 'user_sessions', createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET || 'development-only-change-this',
  resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', maxAge: 12 * 60 * 60 * 1000 }
}));
app.use((req, res, next) => {
  if (!req.session.csrfToken) req.session.csrfToken = crypto.randomBytes(24).toString('hex');
  res.locals.csrfToken = req.session.csrfToken;
  if (req.method === 'POST' && req.path !== '/login' && req.path !== '/golive' && !req.path.endsWith('/thumbnail') && (req.body?._csrf || req.get('x-csrf-token')) !== req.session.csrfToken) {
    return res.status(403).send('Security token expired. Refresh the page and try again.');
  }
  next();
});
app.use((req, res, next) => {
  res.locals.user = req.session?.user || null;
  res.locals.active = '';
  res.locals.baseUrl = (process.env.APP_BASE_URL || '').replace(/\/$/, '');
  res.locals.notice = req.session?.notice || null;
  res.locals.bulkResult = req.session?.bulkResult || null;
  delete req.session.notice;
  delete req.session.bulkResult;
  next();
});


const TZ = /^[A-Za-z0-9_\/+\-]+$/.test(process.env.LIMIT_TZ || '') ? process.env.LIMIT_TZ : 'Asia/Kolkata';
const DAY_START = `(date_trunc('day', NOW() AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}')`;
const START_WINDOW_HOURS = 24;
const HISTORY_MINUTES = 20;
const VISIBLE_LOG = `NOT a.hidden AND a.created_at > NOW() - INTERVAL '${HISTORY_MINUTES} minutes'`;
const ACCESS = `(u.role='admin' OR (SELECT COUNT(*) FROM channels c2 JOIN google_accounts g2 ON g2.id=c2.google_account_id WHERE g2.owner_user_id=u.id AND c2.id<=c.id)<=u.max_channels)`;
const LIVE_STATES = `('live','liveStarting')`;
const UPCOMING_STATES = `('created','ready','testing','testStarting')`;
const STARTABLE = `b.lifecycle_status IN ('created','ready','testing') AND (b.scheduled_start_time IS NULL OR b.scheduled_start_time <= NOW() + INTERVAL '${START_WINDOW_HOURS} hours')`;
const LIMIT_COLUMNS = { 'CREATE / SCHEDULE': 'daily_create_limit', 'START LIVE': 'daily_start_limit', 'END LIVE': 'daily_end_limit', 'THUMBNAIL': 'daily_thumbnail_limit' };
const USER_COLS = 'id,username,role,is_active,expires_at,max_channels,daily_create_limit,daily_start_limit,daily_end_limit,daily_thumbnail_limit';
const isExpired = u => u.role !== 'admin' && u.expires_at && new Date(u.expires_at) < new Date();

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });
const oauthLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: true, legacyHeaders: false });
const requireLogin = async (req, res, next) => {
  if (!req.session.user) return res.redirect('/login');
  try {
    const r = await pool.query(`SELECT ${USER_COLS} FROM app_users WHERE id=$1`, [req.session.user.id]);
    if (!r.rowCount || !r.rows[0].is_active || isExpired(r.rows[0])) { req.session.destroy(() => {}); return res.redirect('/login'); }
    req.session.user = r.rows[0];
    res.locals.user = r.rows[0];
    next();
  } catch (e) { next(e); }
};
const requireAdmin = (req, res, next) => req.session.user?.role === 'admin' ? next() : res.status(403).send('Admin access required.');
const flash = (req, message) => { req.session.notice = message; };
// Only same-site paths are accepted as redirect targets.
const nextUrl = (req, fallback) => {
  const n = String((req.body && req.body._next) || '');
  return n.startsWith('/') && !n.startsWith('//') && !/[\r\n\\]/.test(n) ? n : fallback;
};
const ids = v => [...new Set((Array.isArray(v) ? v : [v]).map(String).filter(x => /^\d+$/.test(x)))].slice(0, 100);
async function mapLimit(items, limit, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } }));
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a || '')), bb = Buffer.from(String(b || ''));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(String(password), salt, 64);
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}
async function verifyPassword(password, encoded) {
  if (!encoded) return false;
  const [kind, saltHex, hashHex] = encoded.split('$');
  if (kind !== 'scrypt' || !saltHex || !hashHex) return false;
  const actual = await scrypt(String(password), Buffer.from(saltHex, 'hex'), 64);
  return safeEqual(actual.toString('hex'), hashHex);
}
async function ensureBootstrapAdmin() {
  const username = String(process.env.ADMIN_USERNAME || 'admin').trim();
  const password = String(process.env.ADMIN_PASSWORD || '');
  if (!password || password === 'CHANGE_THIS_LONG_PASSWORD') throw new Error('Set a strong ADMIN_PASSWORD in Render before starting the service.');
  const existing = await pool.query('SELECT id, password_hash FROM app_users WHERE username=$1', [username]);
  if (!existing.rowCount) {
    await pool.query('INSERT INTO app_users(username,password_hash,role) VALUES($1,$2,\'admin\')', [username, await hashPassword(password)]);
  } else if (!existing.rows[0].password_hash) {
    await pool.query('UPDATE app_users SET password_hash=$2, role=\'admin\' WHERE id=$1', [existing.rows[0].id, await hashPassword(password)]);
  }
  const admin = await pool.query('SELECT id FROM app_users WHERE username=$1', [username]);
  await pool.query('UPDATE app_users SET role=\'admin\' WHERE id=$1', [admin.rows[0].id]);
  await pool.query('UPDATE google_accounts SET owner_user_id=$1 WHERE owner_user_id IS NULL', [admin.rows[0].id]);
  await pool.query(`UPDATE activity_logs a SET user_id=g.owner_user_id FROM channels c JOIN google_accounts g ON g.id=c.google_account_id WHERE a.channel_id=c.id AND a.user_id IS NULL`);
}
async function logAction(userId, channelId, action, status, message) {
  try {
    await pool.query('INSERT INTO activity_logs(user_id,channel_id,action,status,message) VALUES($1,$2,$3,$4,$5)',
      [userId || null, channelId || null, action, status, String(message || '').slice(0, 1000)]);
  } catch (e) { console.error('[log]', e.message); }
}
// How many more successful `action`s the user may do today (Infinity for admin).
async function quotaLeft(user, action) {
  if (user.role === 'admin') return Infinity;
  const column = LIMIT_COLUMNS[action];
  if (!column) return Infinity;
  const profile = await pool.query(`SELECT ${column} AS lim FROM app_users WHERE id=$1 AND is_active=TRUE`, [user.id]);
  if (!profile.rowCount) throw new Error('User account is inactive.');
  const r = await pool.query(`SELECT COUNT(*)::int AS n FROM activity_logs WHERE user_id=$1 AND action=$2 AND status='success' AND created_at >= ${DAY_START}`, [user.id, action]);
  return Math.max(0, Number(profile.rows[0].lim) - r.rows[0].n);
}
async function checkDailyLimit(user, action) {
  if ((await quotaLeft(user, action)) <= 0) throw new Error(`आज की ${action} limit पूरी हो गई है. Admin से limit बढ़वाएँ।`);
}
async function usageToday(userId) {
  const r = await pool.query(`SELECT action, COUNT(*)::int AS n FROM activity_logs WHERE user_id=$1 AND status='success' AND created_at >= ${DAY_START} GROUP BY action`, [userId]);
  return Object.fromEntries(r.rows.map(x => [x.action, x.n]));
}
async function ownedChannel(userId, channelId) {
  if (!/^\d+$/.test(String(channelId))) return undefined;
  return (await pool.query(`SELECT c.*,g.google_email,g.id AS account_id FROM channels c JOIN google_accounts g ON g.id=c.google_account_id JOIN app_users u ON u.id=g.owner_user_id WHERE c.id=$1 AND g.owner_user_id=$2 AND ${ACCESS}`, [channelId, userId])).rows[0];
}
async function userChannels(userId) {
  return (await pool.query(`SELECT c.*,g.google_email FROM channels c JOIN google_accounts g ON g.id=c.google_account_id JOIN app_users u ON u.id=g.owner_user_id WHERE g.owner_user_id=$1 AND ${ACCESS} ORDER BY g.google_email,c.title`, [userId])).rows;
}
async function userBroadcasts(userId, where = '', params = [], limit = 250) {
  return (await pool.query(`SELECT b.*,c.title AS channel_title,c.google_account_id FROM broadcasts b JOIN channels c ON c.id=b.channel_id JOIN google_accounts g ON g.id=c.google_account_id JOIN app_users u ON u.id=g.owner_user_id WHERE g.owner_user_id=$1 AND ${ACCESS} ${where} ORDER BY (b.lifecycle_status IN ${LIVE_STATES}) DESC, CASE WHEN b.lifecycle_status IN ('complete','revoked') THEN b.created_at END DESC, b.scheduled_start_time DESC NULLS LAST, b.created_at DESC LIMIT ${limit}`, [userId, ...params])).rows;
}
async function getBroadcast(userId, id) {
  if (!/^\d+$/.test(String(id))) return undefined;
  return (await userBroadcasts(userId, 'AND b.id=$2', [id], 1))[0];
}
// Start / End a list of broadcast rows (respects daily limits, 3 channels at a time).
async function runTransition(user, rows, isStart) {
  const verb = isStart ? 'START LIVE' : 'END LIVE';
  const left = await quotaLeft(user, verb);
  const todo = left === Infinity ? rows : rows.slice(0, left);
  const successes = [], failures = rows.slice(todo.length).map(b => `${b.channel_title}: ${b.title} — aaj ki ${verb} limit poori ho gayi`);
  await mapLimit(todo, 3, async b => {
    try {
      const out = await yt.transitionBroadcast(b.google_account_id, b.youtube_broadcast_id, isStart ? 'live' : 'complete', { channelRow: { id: b.channel_id } });
      await pool.query('UPDATE broadcasts SET lifecycle_status=$2,last_synced_at=NOW() WHERE id=$1', [b.id, out.status?.lifeCycleStatus || (isStart ? 'live' : 'complete')]);
      await logAction(user.id, b.channel_id, verb, 'success', b.youtube_broadcast_id);
      successes.push(`${b.channel_title}: ${b.title}`);
    } catch (e) {
      // Studio se delete ho chuki live DB se bhi hata do.
      if (e.code === 'BROADCAST_GONE') await pool.query('DELETE FROM broadcasts WHERE id=$1', [b.id]).catch(() => {});
      await logAction(user.id, b.channel_id, verb, 'error', e.message);
      failures.push(`${b.channel_title}: ${b.title} — ${e.message}`);
    }
  });
  return { successes, failures };
}
const cleanDesc = (t) => {
  let v = String(t || '').replace(/[<>]/g, '');
  while (Buffer.byteLength(v, 'utf8') > 5000) v = Array.from(v).slice(0, -1).join('');
  return v;
};
const hex = n => crypto.randomBytes(n).toString('hex');
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => { const b = crypto.randomBytes(12); let s = ''; for (let i = 0; i < 12; i++) s += CODE_ALPHABET[b[i] % 32]; return s; };
const clampInt = (v, min, max, dflt) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : dflt; };
const limitsFrom = (body) => ['max_channels', 'daily_create_limit', 'daily_start_limit', 'daily_end_limit', 'daily_thumbnail_limit'].map(k => clampInt(body[k], 0, 10000, 0));

// ---------- public pages ----------
app.get('/health', async (req, res) => {
  try { await pool.query('SELECT 1'); res.json({ ok: true, service: 'AJ Live Control Center' }); }
  catch (_) { res.status(503).json({ ok: false, error: 'database unavailable' }); }
});
app.get('/privacy', (req, res) => res.render('legal', { page: 'privacy' }));
app.get('/terms', (req, res) => res.render('legal', { page: 'terms' }));
app.get('/data-deletion', (req, res) => res.render('legal', { page: 'deletion' }));
app.get('/login', (req, res) => req.session.user ? res.redirect('/') : res.render('login', { error: null }));
app.post('/login', loginLimiter, async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const result = await pool.query(`SELECT ${USER_COLS},password_hash FROM app_users WHERE username=$1`, [username]);
    const account = result.rows[0];
    if (account && account.is_active && isExpired(account) && (await verifyPassword(req.body.password, account.password_hash)))
      return res.status(401).render('login', { error: 'Aapka access khatam ho gaya hai. Admin se naya code lein.' });
    if (!account || !account.is_active || !(await verifyPassword(req.body.password, account.password_hash))) return res.status(401).render('login', { error: 'Login details galat hain ya account band hai.' });
    delete account.password_hash;
    req.session.regenerate(err => {
      if (err) return res.status(500).send('Session error');
      req.session.user = account;
      res.redirect('/');
    });
  } catch (e) { console.error('[login]', e); res.status(500).render('login', { error: 'Login service error. Please try again.' }); }
});
app.post('/logout', (req, res) => req.session.destroy(() => res.redirect('/login')));

app.get('/join', (req, res) => res.render('join', { error: null }));
app.post('/join', loginLimiter, async (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase();
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const fail = (msg) => res.status(400).render('join', { error: msg });
  if (!/^[a-zA-Z0-9_.-]{3,40}$/.test(username)) return fail('Username 3-40 akshar: a-z 0-9 . _ -');
  if (password.length < 10) return fail('Password kam se kam 10 akshar ka ho.');
  const cl = await pool.connect();
  try {
    await cl.query('BEGIN');
    const c = await cl.query('SELECT * FROM access_codes WHERE code=$1 AND used_by IS NULL FOR UPDATE', [code]);
    if (!c.rowCount) { await cl.query('ROLLBACK'); return fail('Code galat hai ya pehle use ho chuka hai.'); }
    if ((await cl.query('SELECT 1 FROM app_users WHERE username=$1', [username])).rowCount) { await cl.query('ROLLBACK'); return fail('Ye username pehle se hai, doosra chunein.'); }
    const k = c.rows[0];
    const u = await cl.query(`INSERT INTO app_users(username,password_hash,role,max_channels,daily_create_limit,daily_start_limit,daily_end_limit,daily_thumbnail_limit,expires_at)
      VALUES($1,$2,'user',$3,$4,$5,$6,$7, CASE WHEN $8::int=0 THEN NULL ELSE NOW() + ($8::int || ' days')::interval END) RETURNING id`,
      [username, await hashPassword(password), k.max_channels, k.daily_create_limit, k.daily_start_limit, k.daily_end_limit, k.daily_thumbnail_limit, k.days]);
    await cl.query('UPDATE access_codes SET used_by=$1, used_at=NOW() WHERE id=$2', [u.rows[0].id, k.id]);
    await cl.query('COMMIT');
    req.session.notice = 'Account ban gaya. Ab apne username aur password se login karein.';
    res.redirect('/login');
  } catch (e) {
    try { await cl.query('ROLLBACK'); } catch (_) {}
    console.error('[join]', e); fail('Kuch gadbad hui, dobara koshish karein.');
  } finally { cl.release(); }
});

app.get('/auth/google', requireLogin, oauthLimiter, (req, res) => {
  const state = crypto.randomBytes(24).toString('hex');
  req.session.oauthState = state;
  const auth = yt.oauthClient();
  const opts = { access_type: 'offline', prompt: 'consent select_account', scope: yt.SCOPES, state };
  if (process.env.GOOGLE_HOSTED_DOMAIN) opts.hd = process.env.GOOGLE_HOSTED_DOMAIN;
  res.redirect(auth.generateAuthUrl(opts));
});
app.get('/auth/google/callback', requireLogin, async (req, res) => {
  try {
    if (!req.query.state || req.query.state !== req.session.oauthState) throw new Error('OAuth state mismatch. Please reconnect.');
    delete req.session.oauthState;
    if (req.query.error) throw new Error(`Google authorization failed: ${req.query.error}`);
    const auth = yt.oauthClient();
    const { tokens } = await auth.getToken(req.query.code);
    auth.setCredentials(tokens);
    const oauth2 = google.oauth2({ version: 'v2', auth });
    const me = await oauth2.userinfo.get();
    const email = me.data.email || `google-${me.data.id}`;
    const old = await pool.query('SELECT id,refresh_token_enc,owner_user_id FROM google_accounts WHERE google_email=$1', [email]);
    if (old.rows[0]?.owner_user_id && Number(old.rows[0].owner_user_id) !== Number(req.session.user.id)) {
      throw new Error('This Google account is already connected to another AJ Live user. Disconnect it there first.');
    }
    const refresh = tokens.refresh_token ? encrypt(tokens.refresh_token) : old.rows[0]?.refresh_token_enc;
    if (!refresh) throw new Error('Google did not return a refresh token. Remove this app from Google Account security and reconnect with consent.');
    const saved = await pool.query(
      `INSERT INTO google_accounts(owner_user_id,google_email,google_sub,access_token_enc,refresh_token_enc,token_expiry,scope)
       VALUES($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT(google_email) DO UPDATE SET google_sub=EXCLUDED.google_sub,
       access_token_enc=EXCLUDED.access_token_enc,refresh_token_enc=EXCLUDED.refresh_token_enc,
       token_expiry=EXCLUDED.token_expiry,scope=EXCLUDED.scope,updated_at=NOW()
       RETURNING id`,
      [req.session.user.id, email, me.data.id, tokens.access_token ? encrypt(tokens.access_token) : null, refresh,
        tokens.expiry_date ? new Date(tokens.expiry_date) : null, tokens.scope || yt.SCOPES.join(' ')]
    );
    await yt.discoverChannels(saved.rows[0].id);
    const channelCount = await pool.query('SELECT COUNT(*)::int AS n FROM channels c JOIN google_accounts g ON g.id=c.google_account_id WHERE g.owner_user_id=$1', [req.session.user.id]);
    const profileNow = await pool.query('SELECT max_channels,role FROM app_users WHERE id=$1', [req.session.user.id]);
    const cap = Number(profileNow.rows[0]?.max_channels || 0);
    const over = profileNow.rows[0]?.role !== 'admin' && channelCount.rows[0].n >= cap;
    flash(req, `Connected ${email}. ${channelCount.rows[0].n} channel(s) available.${over ? ` Admin channel limit is ${cap}; ask admin to increase access if more channels are needed.` : ''}`);
    res.redirect('/channels');
  } catch (e) { console.error('[oauth]', e); flash(req, `Google connection failed: ${e.message}`); res.redirect('/channels'); }
});


app.post('/accounts/:id/disconnect', requireLogin, async (req, res) => {
  try {
    const r = await pool.query('SELECT id,refresh_token_enc FROM google_accounts WHERE id=$1 AND owner_user_id=$2', [req.params.id, req.session.user.id]);
    if (!r.rowCount) throw new Error('Google account not found.');
    try { const auth = yt.oauthClient(); await auth.revokeToken(decrypt(r.rows[0].refresh_token_enc)); } catch (e) { console.warn('[oauth revoke]', e.message); }
    await pool.query('DELETE FROM activity_logs WHERE channel_id IN (SELECT id FROM channels WHERE google_account_id=$1)', [req.params.id]);
    await pool.query('DELETE FROM google_accounts WHERE id=$1', [req.params.id]);
    flash(req, 'Google account disconnect ho gaya aur uske AJ Live channel/broadcast records delete ho gaye.');
  } catch (e) { flash(req, `Disconnect failed: ${e.message}`); }
  res.redirect(nextUrl(req, '/channels'));
});
app.post('/accounts/:id/refresh', requireLogin, async (req, res) => {
  try {
    const account = await pool.query('SELECT id FROM google_accounts WHERE id=$1 AND owner_user_id=$2', [req.params.id, req.session.user.id]);
    if (!account.rowCount) throw new Error('Google account not found.');
    await yt.discoverChannels(req.params.id); flash(req, 'Channel list refresh ho gayi.');
  } catch (e) { flash(req, `Refresh failed: ${e.message}`); }
  res.redirect(nextUrl(req, '/channels'));
});

// ---------- account ----------
app.get('/account', requireLogin, (req, res) => res.render('account', { active: 'account' }));
app.post('/account/password', requireLogin, async (req, res) => {
  try {
    if (String(req.body.newPassword || '').length < 10) throw new Error('New password must be at least 10 characters.');
    const current = await pool.query('SELECT password_hash FROM app_users WHERE id=$1', [req.session.user.id]);
    if (!(await verifyPassword(req.body.currentPassword, current.rows[0]?.password_hash))) throw new Error('Current password is incorrect.');
    await pool.query('UPDATE app_users SET password_hash=$2 WHERE id=$1', [req.session.user.id, await hashPassword(req.body.newPassword)]);
    flash(req, 'Password update ho gaya.');
  } catch (e) { flash(req, `Password update failed: ${e.message}`); }
  res.redirect('/account');
});
app.post('/account/delete', requireLogin, async (req, res) => {
  if (req.session.user.role === 'admin') { flash(req, 'The primary admin account cannot be self-deleted.'); return res.redirect('/account'); }
  if (String(req.body.confirm || '') !== 'DELETE') { flash(req, 'Type DELETE to confirm account deletion.'); return res.redirect('/account'); }
  const uid = req.session.user.id;
  try {
    const accounts = await pool.query('SELECT refresh_token_enc FROM google_accounts WHERE owner_user_id=$1', [uid]);
    for (const row of accounts.rows) { try { const auth = yt.oauthClient(); await auth.revokeToken(decrypt(row.refresh_token_enc)); } catch (e) { console.warn('[oauth revoke]', e.message); } }
    await pool.query('DELETE FROM activity_logs WHERE user_id=$1', [uid]);
    await pool.query("DELETE FROM app_users WHERE id=$1 AND role<>'admin'", [uid]);
    req.session.destroy(() => res.redirect('/login'));
  } catch (e) { flash(req, `Account deletion failed: ${e.message}`); res.redirect('/account'); }
});

// ---------- home ----------
app.get('/dashboard', (req, res) => res.redirect('/'));
app.get('/', requireLogin, async (req, res, next) => {
  try {
    const uid = req.session.user.id;
    await autoSync(uid);
    const accounts = (await pool.query('SELECT id,google_email FROM google_accounts WHERE owner_user_id=$1', [uid])).rows;
    const channels = await userChannels(uid);
    const c = (await pool.query(`SELECT COUNT(*) FILTER(WHERE b.lifecycle_status IN ${LIVE_STATES})::int AS live,
      COUNT(*) FILTER(WHERE b.lifecycle_status IN ${UPCOMING_STATES})::int AS upcoming,
      COUNT(*) FILTER(WHERE ${STARTABLE} AND b.created_at >= NOW() - INTERVAL '1 hour')::int AS startable
      FROM broadcasts b JOIN channels c ON c.id=b.channel_id JOIN google_accounts g ON g.id=c.google_account_id JOIN app_users u ON u.id=g.owner_user_id WHERE g.owner_user_id=$1 AND ${ACCESS}`, [uid])).rows[0];
    const logs = (await pool.query(`SELECT a.*,c.title AS channel_title FROM activity_logs a LEFT JOIN channels c ON c.id=a.channel_id WHERE a.user_id=$1 AND ${VISIBLE_LOG} ORDER BY a.created_at DESC LIMIT 5`, [uid])).rows;
    res.render('home', { active: 'home', accounts, channels, counts: { live: c.live }, upcomingCount: c.upcoming, startable: c.startable, logs, usage: await usageToday(uid) });
  } catch (e) { next(e); }
});

// ---------- Go Live (create / schedule on one or many channels) ----------
app.get('/golive', requireLogin, async (req, res, next) => {
  try {
    const uid = req.session.user.id;
    const channels = await userChannels(uid);
    const preselect = [].concat(req.query.ch || []).map(String);
    const used = (await usageToday(uid))['CREATE / SCHEDULE'] || 0;
    res.render('golive', { active: 'golive', channels, preselect, used });
  } catch (e) { next(e); }
});
app.get('/channels/:id/create', (req, res) => res.redirect(`/golive?ch=${encodeURIComponent(req.params.id)}`));
app.post('/golive', requireLogin, upload.single('thumbnail'), async (req, res) => {
  if (req.body?._csrf !== req.session.csrfToken) { if (req.file) fs.promises.unlink(req.file.path).catch(() => {}); return res.status(403).send('Security token expired. Refresh the page and try again.'); }
  const picked = ids(req.body.channelIds).slice(0, 50);
  if (!picked.length) { if (req.file) fs.promises.unlink(req.file.path).catch(() => {}); flash(req, 'Kam se kam ek channel chuniye.'); return res.redirect('/golive'); }
  const successes = [], failures = [];
  try {
    for (const id of picked) {
      const ch = await ownedChannel(req.session.user.id, id);
      try {
        if (!ch) throw new Error('Channel not found or access denied.');
        const title = String(req.body.title || '').trim().slice(0, 100);
        if (!title) throw new Error('Title chahiye.');
        const description = cleanDesc(req.body.description || '');
        await checkDailyLimit(req.session.user, 'CREATE / SCHEDULE');
        const startAt = new Date(Date.now() + 2 * 60 * 1000).toISOString();
        const b = await yt.createBroadcast(ch.google_account_id, ch.id, {
          title, description, tags: req.body.tags || '', scheduledStartTime: startAt,
          privacyStatus: ['public','unlisted','private'].includes(req.body.privacyStatus) ? req.body.privacyStatus : 'unlisted',
          madeForKids: req.body.madeForKids === 'true', thumbnailPath: req.file?.path
        });
        await logAction(req.session.user.id, ch.id, 'CREATE / SCHEDULE', 'success', `Created broadcast ${b.id}`);
        successes.push(`${ch.title}: ${title}${b.ajBind?.ok ? (b.ajBind.auto ? ' — Default key bind ho gayi' : ' — stream bind ho gayi') : ` — stream bind nahin hui (${b.ajBind?.error || 'unknown'}); Edit se bind karein`}`);
      } catch (e) {
        failures.push(`${ch?.title || id}: ${e.message}`);
        if (ch) await logAction(req.session.user.id, ch.id, 'CREATE / SCHEDULE', 'error', e.message);
      }
    }
    req.session.bulkResult = { summary: `Create complete — ${successes.length} success, ${failures.length} failed.`, successes, failures };
  } finally { if (req.file) fs.promises.unlink(req.file.path).catch(() => {}); }
  res.redirect('/broadcasts');
});

// ---------- channels ----------
app.get('/channels', requireLogin, async (req, res, next) => {
  try {
    const uid = req.session.user.id;
    const accounts = (await pool.query('SELECT id,google_email,created_at FROM google_accounts WHERE owner_user_id=$1 ORDER BY google_email', [uid])).rows;
    res.render('channels', { active: 'channels', accounts, channels: await userChannels(uid) });
  } catch (e) { next(e); }
});
app.post('/channels/:id/sync', requireLogin, async (req, res) => {
  try {
    const ch = await ownedChannel(req.session.user.id, req.params.id);
    if (!ch) throw new Error('Channel not found.');
    await yt.refreshBroadcasts(ch.google_account_id, ch); flash(req, 'Broadcasts YouTube se sync ho gaye.');
  } catch (e) { flash(req, `Sync failed: ${e.message}`); }
  res.redirect(nextUrl(req, '/broadcasts'));
});

// ---------- broadcasts ----------
// Page open karne par har channel zyada se zyada 5 minute mein ek baar auto-sync hota hai.
const SYNC_GAP_MS = 15 * 1000;
const lastAutoSync = new Map();
const lastSyncError = new Map();
async function autoSync(uid) {
  const channelsToRefresh = await userChannels(uid);
  await mapLimit(channelsToRefresh.filter(ch => Date.now() - (lastAutoSync.get(ch.id) || 0) >= SYNC_GAP_MS), 3, async ch => {
    try { await yt.refreshBroadcasts(ch.google_account_id, ch); lastAutoSync.set(ch.id, Date.now()); lastSyncError.delete(ch.id); }
    catch (e) { console.warn('[auto broadcast refresh]', ch.title, e.message); lastSyncError.set(ch.id, e.message); }
  });
  // Jin channels ka sync fail hua unka karan page par dikhane ke liye.
  return channelsToRefresh.filter(ch => lastSyncError.has(ch.id)).map(ch => `${ch.title}: ${lastSyncError.get(ch.id)}`);
}
app.get('/broadcasts', requireLogin, async (req, res, next) => {
  try {
    const uid = req.session.user.id;
    // Page khulte hi YouTube se state refresh hoti hai (Studio se delete / manual Go Live yahin dikh jaate hain).
    const syncErrors = await autoSync(uid);
    const filter = ['all', 'live', 'upcoming'].includes(req.query.f) ? req.query.f : 'all';
    // Completed/revoked broadcasts are never listed here. Public, unlisted and private all stay.
    const where = `AND COALESCE(b.lifecycle_status,'') NOT IN ('complete','revoked') ` + { all: `AND (b.created_at >= NOW() - INTERVAL '1 hour' OR b.lifecycle_status IN ${LIVE_STATES})`, live: `AND b.lifecycle_status IN ${LIVE_STATES}`, upcoming: `AND b.lifecycle_status IN ${UPCOMING_STATES}` }[filter];
    const broadcasts = await userBroadcasts(uid, where);
    const c = (await pool.query(`SELECT COUNT(*) FILTER(WHERE b.lifecycle_status IN ${LIVE_STATES})::int AS live, COUNT(*) FILTER(WHERE ${STARTABLE} AND b.created_at >= NOW() - INTERVAL '1 hour')::int AS startable
      FROM broadcasts b JOIN channels c ON c.id=b.channel_id JOIN google_accounts g ON g.id=c.google_account_id JOIN app_users u ON u.id=g.owner_user_id WHERE g.owner_user_id=$1 AND ${ACCESS}`, [uid])).rows[0];
    res.render('broadcasts', { active: 'broadcasts', broadcasts, filter, liveCount: c.live, startable: c.startable, syncErrors });
  } catch (e) { next(e); }
});
app.post('/broadcasts/sync', requireLogin, async (req, res) => {
  const channels = await userChannels(req.session.user.id);
  channels.forEach(ch => lastAutoSync.set(ch.id, Date.now()));
  const failures = []; let okCount = 0;
  await mapLimit(channels, 3, async ch => {
    try { await yt.refreshBroadcasts(ch.google_account_id, ch); okCount++; } catch (e) { failures.push(`${ch.title}: ${e.message}`); }
  });
  req.session.bulkResult = { summary: `Sync complete — ${okCount} channel(s) synced, ${failures.length} failed.`, successes: [], failures };
  res.redirect(nextUrl(req, '/broadcasts'));
});
async function singleTransition(req, res, isStart) {
  const b = await getBroadcast(req.session.user.id, req.params.id);
  if (!b) flash(req, 'Broadcast not found.');
  else {
    const r = await runTransition(req.session.user, [b], isStart);
    flash(req, r.successes.length ? (isStart ? 'YouTube broadcast ab Live hai. External encoder alag se chalta rahega.' : 'YouTube broadcast End ho gaya. External encoder is action se band nahin hota.') : `${isStart ? 'Start' : 'End'} failed: ${r.failures[0] || 'unknown error'}`);
  }
  res.redirect(nextUrl(req, '/broadcasts'));
}
app.post('/broadcasts/:id/remove', requireLogin, async (req, res) => {
  const b = await getBroadcast(req.session.user.id, req.params.id);
  if (!b) flash(req, 'Broadcast not found.');
  else { await pool.query('DELETE FROM broadcasts WHERE id=$1', [b.id]); flash(req, `"${b.title}" AJ Live ki list se hata di gayi (YouTube par kuch delete nahin hua).`); }
  res.redirect(nextUrl(req, '/broadcasts'));
});
app.post('/broadcasts/:id/start', requireLogin, (req, res) => singleTransition(req, res, true));
app.post('/broadcasts/:id/end', requireLogin, (req, res) => singleTransition(req, res, false));

// start / end (selected) and start-all / end-all
app.post('/bulk/:action', requireLogin, async (req, res, next) => {
  try {
    const { action } = req.params;
    if (action === 'thumbnail') return next('route'); // /bulk/thumbnail ka apna handler neeche hai
    if (action === 'remove') {
      const picked = ids(req.body.broadcastIds);
      if (!picked.length) { flash(req, 'Pehle kam se kam ek broadcast chuniye.'); return res.redirect(nextUrl(req, '/broadcasts')); }
      const found = await userBroadcasts(req.session.user.id, 'AND b.id = ANY($2::bigint[])', [picked], 500);
      if (found.length) await pool.query('DELETE FROM broadcasts WHERE id = ANY($1::bigint[])', [found.map(r => r.id)]);
      flash(req, `${found.length} broadcast sirf AJ Live ki list se hata di gayi (YouTube par kuch delete nahin hua).`);
      return res.redirect(nextUrl(req, '/broadcasts'));
    }
    if (!['start', 'end', 'start-all', 'end-all'].includes(action)) return res.status(404).send('Not found');
    const isStart = action.startsWith('start'), all = action.endsWith('-all'), uid = req.session.user.id;
    let rows, skipped = [];
    if (all) {
      rows = await userBroadcasts(uid, isStart ? `AND ${STARTABLE} AND b.created_at >= NOW() - INTERVAL '1 hour'` : `AND b.lifecycle_status IN ${LIVE_STATES}`, [], 500);
      // Bind na ho to Start ke samay channel ki Default key apne aap bind ho jaati hai.
      if (!rows.length && !skipped.length) { flash(req, isStart ? `Start karne layak koi broadcast nahin (pichhle 1 ghante mein bani ready broadcasts). YouTube par koi eligible broadcast nahin mili.` : 'Abhi koi broadcast live nahin hai.'); return res.redirect(nextUrl(req, '/broadcasts')); }
    } else {
      const picked = ids(req.body.broadcastIds);
      if (!picked.length) { flash(req, 'Pehle kam se kam ek broadcast chuniye.'); return res.redirect(nextUrl(req, '/broadcasts')); }
      rows = await userBroadcasts(uid, 'AND b.id = ANY($2::bigint[])', [picked], 500);
    }
    const { successes, failures } = await runTransition(req.session.user, rows, isStart);
    const label = `${isStart ? 'START' : 'END'}${all ? ' ALL' : ''}`;
    req.session.bulkResult = { summary: `${label} complete — ${successes.length} success, ${failures.length} failed${skipped.length ? `, ${skipped.length} skipped` : ''}.`, successes, failures, skipped };
    res.redirect(nextUrl(req, '/broadcasts'));
  } catch (e) { next(e); }
});

app.post('/broadcasts/:id/reuse', requireLogin, async (req, res) => {
  const old = await getBroadcast(req.session.user.id, req.params.id);
  try {
    if (!old) throw new Error('Broadcast not found.');
    const meta = await yt.getBroadcastDetails(old.google_account_id, old.youtube_broadcast_id);
    await checkDailyLimit(req.session.user, 'CREATE / SCHEDULE');
    let thumbPath;
    if (meta.thumbnailUrl) {
      const response = await fetch(meta.thumbnailUrl);
      if (response.ok) {
        thumbPath = path.join('/tmp', `aj-reuse-${crypto.randomBytes(8).toString('hex')}.jpg`);
        await fs.promises.writeFile(thumbPath, Buffer.from(await response.arrayBuffer()));
      }
    }
    try {
      const created = await yt.createBroadcast(old.google_account_id, old.channel_id, {
        ...meta, scheduledStartTime: new Date(Date.now() + 2 * 60 * 1000).toISOString(), thumbnailPath: thumbPath
      });
      let streamNote = '';
      if (old.youtube_stream_id) {
        try {
          await yt.bindBroadcast(old.google_account_id, created.id, old.youtube_stream_id);
          await pool.query('UPDATE broadcasts SET youtube_stream_id=$2,last_synced_at=NOW() WHERE channel_id=$1 AND youtube_broadcast_id=$3', [old.channel_id, old.youtube_stream_id, created.id]);
        } catch (bindError) { streamNote = ` Stream auto-bind nahi ho saka (${bindError.message}); Edit se reusable stream bind karein.`; }
      }
      await logAction(req.session.user.id, old.channel_id, 'CREATE / SCHEDULE', 'success', `Reused metadata from ${old.youtube_broadcast_id}; created ${created.id}`);
      flash(req, `Purani Live ki settings copy karke nayi Broadcast create ho gayi.${streamNote}`);
    } finally { if (thumbPath) await fs.promises.unlink(thumbPath).catch(() => {}); }
  } catch (e) { flash(req, `Reuse failed: ${e.message}`); }
  res.redirect('/broadcasts');
});

app.get('/broadcasts/:id/edit', requireLogin, async (req, res) => {
  const b = await getBroadcast(req.session.user.id, req.params.id);
  if (!b) return res.redirect('/broadcasts');
  let streams = [], defaultStreamId = null, autoBound = null, streamError = null;
  try {
    const raw = await yt.listStreams(b.google_account_id);
    const def = await yt.resolveDefaultStream(b.google_account_id, { id: b.channel_id }, raw);
    defaultStreamId = def?.id || null;
    streams = raw.filter(x => x.contentDetails?.isReusable !== false).map(x => ({ id: x.id, title: x.snippet?.title || x.id, status: x.status?.streamStatus || 'unknown', isDefault: x.id === defaultStreamId }));
    // Bind maanga ja raha hai aur koi stream bound nahin -> Default key apne aap bind + save.
    if (def && !b.youtube_stream_id && ['created', 'ready', 'testing'].includes(b.lifecycle_status)) {
      try {
        await yt.bindBroadcast(b.google_account_id, b.youtube_broadcast_id, def.id);
        await pool.query('UPDATE broadcasts SET youtube_stream_id=$2,last_synced_at=NOW() WHERE id=$1', [b.id, def.id]);
        await logAction(req.session.user.id, b.channel_id, 'BIND STREAM', 'success', `Default key auto-bound ${def.id}`);
        b.youtube_stream_id = def.id; autoBound = def.snippet?.title || 'Default key';
      } catch (e) { streamError = `Default key auto-bind nahin ho saki: ${e.message}`; }
    }
  } catch (e) { console.warn('[stream list for edit]', e.message); streamError = `Streams load nahin hui: ${e.message}`; }
  streams.sort((a, c) => Number(c.isDefault) - Number(a.isDefault)); // Default key sabse upar
  let details = {}; try { details = await yt.getBroadcastDetails(b.google_account_id, b.youtube_broadcast_id); } catch (e) {}
  res.render('edit', { active: 'broadcasts', b, streams, details, defaultStreamId, autoBound, streamError });
});
app.post('/broadcasts/:id/bind', requireLogin, async (req, res) => {
  const b = await getBroadcast(req.session.user.id, req.params.id);
  try {
    if (!b) throw new Error('Broadcast not found.');
    let streamId = String(req.body.streamId || '');
    if (!streamId) throw new Error('Default key ya koi reusable YouTube Live Stream chuniye.');
    if (streamId === 'default') {
      const def = await yt.resolveDefaultStream(b.google_account_id, { id: b.channel_id });
      if (!def) throw new Error('Is channel par Default stream key nahin mili.');
      streamId = def.id;
    }
    await yt.bindBroadcast(b.google_account_id, b.youtube_broadcast_id, streamId);
    await pool.query('UPDATE broadcasts SET youtube_stream_id=$2,last_synced_at=NOW() WHERE id=$1', [b.id, streamId]);
    await logAction(req.session.user.id, b.channel_id, 'BIND STREAM', 'success', `Bound stream ${streamId}`);
    flash(req, 'Stream bind ho gayi.');
  } catch (e) { if (b) await logAction(req.session.user.id, b.channel_id, 'BIND STREAM', 'error', e.message); flash(req, `Stream bind failed: ${e.message}`); }
  res.redirect(`/broadcasts/${encodeURIComponent(req.params.id)}/edit`);
});
app.post('/broadcasts/:id/edit', requireLogin, async (req, res) => {
  const b = await getBroadcast(req.session.user.id, req.params.id);
  try {
    if (!b) throw new Error('Broadcast not found.');
    const title = String(req.body.title || '').trim().slice(0, 100);
    if (!title) throw new Error('Title chahiye.');
    const description = cleanDesc(req.body.description);
    await yt.updateBroadcast(b.google_account_id, b.youtube_broadcast_id, { title, description, tags: req.body.tags, privacyStatus: ['public','unlisted','private'].includes(req.body.privacyStatus) ? req.body.privacyStatus : undefined, madeForKids: req.body.madeForKids === 'true' });
    await pool.query('UPDATE broadcasts SET title=$2,description=$3,last_synced_at=NOW() WHERE id=$1', [b.id, title, description]);
    await logAction(req.session.user.id, b.channel_id, 'EDIT DETAILS', 'success', b.youtube_broadcast_id);
    flash(req, 'Broadcast details update ho gaye.');
  } catch (e) { if (b) await logAction(req.session.user.id, b.channel_id, 'EDIT DETAILS', 'error', e.message); flash(req, `Update failed: ${e.message}`); }
  res.redirect(nextUrl(req, '/broadcasts'));
});
app.post('/broadcasts/:id/thumbnail', requireLogin, upload.single('thumbnail'), (req, res, next) => { if (req.body?._csrf !== req.session.csrfToken) return res.status(403).send('Security token expired. Refresh the page and try again.'); next(); }, async (req, res) => {
  const b = await getBroadcast(req.session.user.id, req.params.id);
  try {
    if (!b) throw new Error('Broadcast not found.');
    if (!req.file) throw new Error('JPG ya PNG thumbnail chuniye.');
    await checkDailyLimit(req.session.user, 'THUMBNAIL');
    await yt.setThumbnail(b.google_account_id, b.youtube_broadcast_id, req.file.path);
    await logAction(req.session.user.id, b.channel_id, 'THUMBNAIL', 'success', b.youtube_broadcast_id);
    flash(req, 'Thumbnail YouTube par upload ho gaya.');
  } catch (e) { if (b) await logAction(req.session.user.id, b.channel_id, 'THUMBNAIL', 'error', e.message); flash(req, `Thumbnail failed: ${e.message}`); }
  finally { if (req.file) fs.promises.unlink(req.file.path).catch(() => {}); }
  res.redirect(nextUrl(req, '/broadcasts'));
});

app.post('/bulk/thumbnail', requireLogin, upload.single('thumbnail'), async (req, res) => {
  if (req.body?._csrf !== req.session.csrfToken) { if (req.file) fs.promises.unlink(req.file.path).catch(() => {}); return res.status(403).send('Security token expired. Refresh the page and try again.'); }
  const selected = ids(req.body.broadcastIds);
  const failures = [], successes = [];
  try {
    if (!req.file) throw new Error('Thumbnail JPG/PNG file chuniye.');
    // No selected IDs means apply to every currently-live broadcast.
    const rows = selected.length ? await userBroadcasts(req.session.user.id, 'AND b.id = ANY($2::bigint[])', [selected], 500) : await userBroadcasts(req.session.user.id, `AND b.lifecycle_status IN ${LIVE_STATES}`, [], 500);
    if (!rows.length) throw new Error(selected.length ? 'Chuni hui broadcasts nahin mili.' : 'Abhi koi Live broadcast nahin hai.');
    await mapLimit(rows, 2, async b => {
      try { await checkDailyLimit(req.session.user, 'THUMBNAIL'); await yt.setThumbnail(b.google_account_id, b.youtube_broadcast_id, req.file.path); successes.push(`${b.channel_title}: updated`); await logAction(req.session.user.id,b.channel_id,'THUMBNAIL','success',b.youtube_broadcast_id); }
      catch(e) { failures.push(`${b.channel_title}: ${e.message}`); await logAction(req.session.user.id,b.channel_id,'THUMBNAIL','error',e.message); }
    });
    req.session.bulkResult = { summary: `Bulk thumbnail — ${successes.length} updated, ${failures.length} failed.`, successes, failures };
  } catch(e) { flash(req, `Bulk thumbnail failed: ${e.message}`); }
  finally { if (req.file) fs.promises.unlink(req.file.path).catch(() => {}); }
  res.redirect('/broadcasts');
});

// ---------- history ----------
// Aaj ke success records daily limit ginne ke liye din bhar rakhe jaate hain (screen par nahin dikhte), baaki delete.
async function purgeHistory(userId, minutes = HISTORY_MINUTES) {
  await pool.query(`DELETE FROM activity_logs WHERE user_id=$1 AND created_at <= NOW() - make_interval(mins => $2) AND (status<>'success' OR created_at < ${DAY_START})`, [userId, minutes]);
}
app.post('/history/clear', requireLogin, async (req, res, next) => {
  try {
    const uid = req.session.user.id;
    await purgeHistory(uid, 0);
    await pool.query('UPDATE activity_logs SET hidden=TRUE WHERE user_id=$1', [uid]);
    flash(req, 'History saaf ho gayi.');
    res.redirect('/history');
  } catch (e) { next(e); }
});
app.get('/history', requireLogin, async (req, res, next) => {
  try {
    await purgeHistory(req.session.user.id);
    const logs = (await pool.query(`SELECT a.*,c.title AS channel_title FROM activity_logs a LEFT JOIN channels c ON c.id=a.channel_id WHERE a.user_id=$1 AND ${VISIBLE_LOG} ORDER BY a.created_at DESC LIMIT 100`, [req.session.user.id])).rows;
    res.render('history', { active: 'history', logs });
  } catch (e) { next(e); }
});

// ---------- admin (access codes, users, expiry, limits) ----------
const todayCount = (action) => `(SELECT COUNT(*)::int FROM activity_logs WHERE user_id=u.id AND action='${action}' AND status='success' AND created_at>=${DAY_START})`;
app.get('/admin/users', requireLogin, requireAdmin, (req, res) => res.redirect('/admin'));
app.get('/admin', requireLogin, requireAdmin, async (req, res, next) => {
  try {
    const users = (await pool.query(`SELECT u.*,(SELECT COUNT(*)::int FROM channels c JOIN google_accounts g ON g.id=c.google_account_id WHERE g.owner_user_id=u.id) AS channel_count,
      ${todayCount('CREATE / SCHEDULE')} AS creates_today,${todayCount('START LIVE')} AS starts_today,${todayCount('END LIVE')} AS ends_today,${todayCount('THUMBNAIL')} AS thumbnails_today
      FROM app_users u ORDER BY (u.role='admin') DESC, u.created_at DESC`)).rows;
    const codes = (await pool.query('SELECT a.*,u.username FROM access_codes a LEFT JOIN app_users u ON u.id=a.used_by ORDER BY a.id DESC LIMIT 100')).rows;
    const newCode = /^[A-Z0-9]{12}$/.test(String(req.session.newCode || '')) ? req.session.newCode : null;
    delete req.session.newCode;
    res.render('admin', { active: 'admin', users, codes, newCode });
  } catch (e) { next(e); }
});
app.post('/admin/codes', requireLogin, requireAdmin, async (req, res) => {
  try {
    const days = clampInt(req.body.custom, 1, 3650, null) ?? clampInt(req.body.days, 0, 3650, 30);
    const [maxCh, c, s, e2, t] = limitsFrom(req.body);
    const code = newCode();
    await pool.query('INSERT INTO access_codes(code,days,note,max_channels,daily_create_limit,daily_start_limit,daily_end_limit,daily_thumbnail_limit) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [code, days, String(req.body.note || '').slice(0, 100), maxCh, c, s, e2, t]);
    req.session.newCode = code;
  } catch (e) { flash(req, `Code nahin bana: ${e.message}`); }
  res.redirect('/admin');
});
app.post('/admin/codes/:id/delete', requireLogin, requireAdmin, async (req, res) => {
  if (/^\d+$/.test(req.params.id)) await pool.query('DELETE FROM access_codes WHERE id=$1', [req.params.id]);
  res.redirect('/admin');
});
app.post('/admin/users', requireLogin, requireAdmin, async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (!/^[a-zA-Z0-9_.-]{3,40}$/.test(username)) throw new Error('Username must be 3–40 letters/numbers or . _ -');
    if (password.length < 10) throw new Error('Password must contain at least 10 characters.');
    const days = clampInt(req.body.days, 0, 3650, 30);
    const limits = limitsFrom(req.body);
    await pool.query(`INSERT INTO app_users(username,password_hash,role,max_channels,daily_create_limit,daily_start_limit,daily_end_limit,daily_thumbnail_limit,expires_at)
      VALUES($1,$2,'user',$3,$4,$5,$6,$7, CASE WHEN $8::int=0 THEN NULL ELSE NOW() + ($8::int || ' days')::interval END)`, [username, await hashPassword(password), ...limits, days]);
    flash(req, `User ${username} ban gaya.`);
  } catch (e) { flash(req, `User nahin bana: ${e.message}`); }
  res.redirect('/admin');
});
const userAction = (path, fn) => app.post(`/admin/users/:id/${path}`, requireLogin, requireAdmin, async (req, res) => {
  try {
    if (!/^\d+$/.test(req.params.id) || Number(req.params.id) === Number(req.session.user.id)) throw new Error('Is account par ye action allowed nahin.');
    await fn(req);
  } catch (e) { flash(req, `Failed: ${e.message}`); }
  res.redirect('/admin');
});
userAction('extend', req => pool.query("UPDATE app_users SET expires_at = GREATEST(COALESCE(expires_at, NOW()), NOW()) + ($2::int || ' days')::interval WHERE id=$1 AND role<>'admin'", [req.params.id, clampInt(req.body.days, 1, 3650, 30)]));
userAction('shift', req => {
  const n = clampInt(req.body.days, 1, 3650, 0);
  if (!n) return;
  return req.body.op === 'sub'
    ? pool.query("UPDATE app_users SET expires_at = COALESCE(expires_at, NOW()) - ($2::int || ' days')::interval WHERE id=$1 AND role<>'admin'", [req.params.id, n])
    : pool.query("UPDATE app_users SET expires_at = GREATEST(COALESCE(expires_at, NOW()), NOW()) + ($2::int || ' days')::interval WHERE id=$1 AND role<>'admin'", [req.params.id, n]);
});
userAction('limits', req => pool.query("UPDATE app_users SET max_channels=$2,daily_create_limit=$3,daily_start_limit=$4,daily_end_limit=$5,daily_thumbnail_limit=$6 WHERE id=$1 AND role<>'admin'", [req.params.id, ...limitsFrom(req.body)]));
userAction('status', req => pool.query("UPDATE app_users SET is_active=$2 WHERE id=$1 AND role<>'admin'", [req.params.id, req.body.active === 'true']));
userAction('delete', async req => {
  const uid = req.params.id;
  const u = await pool.query("SELECT id FROM app_users WHERE id=$1 AND role<>'admin'", [uid]);
  if (!u.rowCount) throw new Error('User not found.');
  const accounts = await pool.query('SELECT refresh_token_enc FROM google_accounts WHERE owner_user_id=$1', [uid]);
  for (const row of accounts.rows) { try { await yt.oauthClient().revokeToken(decrypt(row.refresh_token_enc)); } catch (e) { console.warn('[oauth revoke]', e.message); } }
  await pool.query('DELETE FROM activity_logs WHERE user_id=$1 OR channel_id IN (SELECT c.id FROM channels c JOIN google_accounts g ON g.id=c.google_account_id WHERE g.owner_user_id=$1)', [uid]);
  await pool.query("DELETE FROM app_users WHERE id=$1 AND role<>'admin'", [uid]);
  flash(req, 'User aur uska saara AJ Live data hat gaya.');
});

app.use((err, req, res, next) => {
  console.error('[server]', err);
  if (req.file?.path) fs.promises.unlink(req.file.path).catch(() => {});
  flash(req, err.message || 'Unexpected error');
  res.redirect(req.session?.user ? '/' : '/login');
});
(async () => {
  try {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is missing.');
    if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters.');
    if (!/^[0-9a-fA-F]{64}$/.test(process.env.TOKEN_ENCRYPTION_KEY || '')) throw new Error('TOKEN_ENCRYPTION_KEY must be exactly 64 hexadecimal characters.');
    await migrate();
    await ensureBootstrapAdmin();
    app.listen(PORT, () => console.log(`AJ Live Control Center listening on ${PORT}`));
  } catch (e) { console.error('[startup]', e); process.exit(1); }
})();
