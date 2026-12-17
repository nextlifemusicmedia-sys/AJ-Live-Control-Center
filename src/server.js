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
  if (req.method === 'POST' && req.path !== '/login' && !req.path.endsWith('/thumbnail') && req.body?._csrf !== req.session.csrfToken) {
    return res.status(403).send('Security token expired. Refresh the page and try again.');
  }
  next();
});
app.use((req, res, next) => {
  res.locals.user = req.session?.user || null;
  res.locals.notice = req.session?.notice || null;
  res.locals.bulkResult = req.session?.bulkResult || null;
  delete req.session.notice;
  delete req.session.bulkResult;
  next();
});

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });
const oauthLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: true, legacyHeaders: false });
const requireLogin = async (req, res, next) => {
  if (!req.session.user) return res.redirect('/login');
  try {
    const r = await pool.query('SELECT id,username,role,is_active,max_channels,daily_create_limit,daily_start_limit,daily_end_limit,daily_thumbnail_limit FROM app_users WHERE id=$1', [req.session.user.id]);
    if (!r.rowCount || !r.rows[0].is_active) { req.session.destroy(() => {}); return res.redirect('/login'); }
    req.session.user = r.rows[0];
    next();
  } catch (e) { next(e); }
};
const requireAdmin = (req, res, next) => req.session.user?.role === 'admin' ? next() : res.status(403).send('Admin access required.');
const flash = (req, message) => { req.session.notice = message; };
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
  await pool.query('INSERT INTO activity_logs(user_id,channel_id,action,status,message) VALUES($1,$2,$3,$4,$5)',
    [userId || null, channelId || null, action, status, String(message || '').slice(0, 1000)]);
}
async function checkDailyLimit(user, action) {
  if (user.role === 'admin') return;
  const limits = { 'CREATE / SCHEDULE': 'daily_create_limit', 'START LIVE': 'daily_start_limit', 'END LIVE': 'daily_end_limit', 'THUMBNAIL': 'daily_thumbnail_limit' };
  const column = limits[action];
  if (!column) return;
  const profile = await pool.query(`SELECT ${column} AS lim FROM app_users WHERE id=$1 AND is_active=TRUE`, [user.id]);
  if (!profile.rowCount) throw new Error('User account is inactive.');
  const limit = Number(profile.rows[0].lim);
  const r = await pool.query(`SELECT COUNT(*)::int AS n FROM activity_logs WHERE user_id=$1 AND action=$2 AND status='success' AND created_at >= date_trunc('day', NOW())`, [user.id, action]);
  if (r.rows[0].n >= limit) throw new Error(`आज की ${action} limit पूरी हो गई है (${limit}). Admin से limit बढ़वाएँ।`);
}
async function ownedChannel(userId, channelId) {
  return (await pool.query(`SELECT c.*,g.google_email,g.id AS account_id FROM channels c JOIN google_accounts g ON g.id=c.google_account_id JOIN app_users u ON u.id=g.owner_user_id WHERE c.id=$1 AND g.owner_user_id=$2 AND (u.role='admin' OR (SELECT COUNT(*) FROM channels c2 JOIN google_accounts g2 ON g2.id=c2.google_account_id WHERE g2.owner_user_id=u.id AND c2.id<=c.id)<=u.max_channels)`, [channelId, userId])).rows[0];
}
async function getBroadcast(userId, id) {
  return (await pool.query(`SELECT b.*,c.title AS channel_title,c.google_account_id FROM broadcasts b JOIN channels c ON c.id=b.channel_id JOIN google_accounts g ON g.id=c.google_account_id JOIN app_users u ON u.id=g.owner_user_id WHERE b.id=$1 AND g.owner_user_id=$2 AND (u.role='admin' OR (SELECT COUNT(*) FROM channels c2 JOIN google_accounts g2 ON g2.id=c2.google_account_id WHERE g2.owner_user_id=u.id AND c2.id<=c.id)<=u.max_channels)`, [id, userId])).rows[0];
}

app.get('/health', async (req, res) => {
  try { await pool.query('SELECT 1'); res.json({ ok: true, service: 'AJ Live Control Center' }); }
  catch (_) { res.status(503).json({ ok: false, error: 'database unavailable' }); }
});
app.get('/', (req, res) => res.redirect(req.session.user ? '/dashboard' : '/login'));
app.get('/privacy', (req, res) => res.render('legal', { page: 'privacy' }));
app.get('/terms', (req, res) => res.render('legal', { page: 'terms' }));
app.get('/data-deletion', (req, res) => res.render('legal', { page: 'deletion' }));
app.get('/login', (req, res) => res.render('login', { error: null }));
app.post('/login', loginLimiter, async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const result = await pool.query('SELECT id,username,password_hash,role,is_active,max_channels,daily_create_limit,daily_start_limit,daily_end_limit,daily_thumbnail_limit FROM app_users WHERE username=$1', [username]);
    const account = result.rows[0];
    if (!account || !account.is_active || !(await verifyPassword(req.body.password, account.password_hash))) return res.status(401).render('login', { error: 'Login details are incorrect or this account is suspended.' });
    delete account.password_hash;
    req.session.regenerate(err => {
      if (err) return res.status(500).send('Session error');
      req.session.user = account;
      res.redirect('/dashboard');
    });
  } catch (e) { console.error('[login]', e); res.status(500).render('login', { error: 'Login service error. Please try again.' }); }
});
app.post('/logout', requireLogin, (req, res) => req.session.destroy(() => res.redirect('/login')));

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
    res.redirect('/dashboard');
  } catch (e) { console.error('[oauth]', e); flash(req, `Google connection failed: ${e.message}`); res.redirect('/dashboard'); }
});

app.post('/accounts/:id/disconnect', requireLogin, async (req, res) => {
  try {
    const r = await pool.query('SELECT id,refresh_token_enc FROM google_accounts WHERE id=$1 AND owner_user_id=$2', [req.params.id, req.session.user.id]);
    if (!r.rowCount) throw new Error('Google account not found.');
    try { const auth = yt.oauthClient(); await auth.revokeToken(decrypt(r.rows[0].refresh_token_enc)); } catch (e) { console.warn('[oauth revoke]', e.message); }
    await pool.query('DELETE FROM activity_logs WHERE channel_id IN (SELECT id FROM channels WHERE google_account_id=$1)', [req.params.id]);
    await pool.query('DELETE FROM google_accounts WHERE id=$1', [req.params.id]);
    flash(req, 'Google account disconnected and its AJ Live channel/broadcast records deleted.');
  } catch (e) { flash(req, `Disconnect failed: ${e.message}`); }
  res.redirect('/dashboard');
});
app.post('/account/delete', requireLogin, async (req, res) => {
  if (req.session.user.role === 'admin') { flash(req, 'The primary admin account cannot be self-deleted.'); return res.redirect('/dashboard'); }
  if (String(req.body.confirm || '') !== 'DELETE') { flash(req, 'Type DELETE to confirm account deletion.'); return res.redirect('/dashboard'); }
  const uid = req.session.user.id;
  try {
    const accounts = await pool.query('SELECT refresh_token_enc FROM google_accounts WHERE owner_user_id=$1', [uid]);
    for (const row of accounts.rows) { try { const auth = yt.oauthClient(); await auth.revokeToken(decrypt(row.refresh_token_enc)); } catch (e) { console.warn('[oauth revoke]', e.message); } }
    await pool.query('DELETE FROM activity_logs WHERE user_id=$1', [uid]);
    await pool.query("DELETE FROM app_users WHERE id=$1 AND role<>'admin'", [uid]);
    req.session.destroy(() => res.redirect('/login'));
  } catch (e) { flash(req, `Account deletion failed: ${e.message}`); res.redirect('/dashboard'); }
});

app.get('/dashboard', requireLogin, async (req, res) => {
  const uid = req.session.user.id;
  const accounts = (await pool.query('SELECT id,google_email,created_at FROM google_accounts WHERE owner_user_id=$1 ORDER BY google_email', [uid])).rows;
  const channels = (await pool.query(`SELECT c.*,g.google_email FROM channels c JOIN google_accounts g ON g.id=c.google_account_id JOIN app_users u ON u.id=g.owner_user_id WHERE g.owner_user_id=$1 AND (u.role='admin' OR (SELECT COUNT(*) FROM channels c2 JOIN google_accounts g2 ON g2.id=c2.google_account_id WHERE g2.owner_user_id=u.id AND c2.id<=c.id)<=u.max_channels) ORDER BY g.google_email,c.title`, [uid])).rows;
  const counts = (await pool.query(`SELECT COUNT(*) FILTER(WHERE b.lifecycle_status='live') AS live, COUNT(*) FILTER(WHERE b.lifecycle_status='upcoming') AS upcoming, COUNT(*) AS total FROM broadcasts b JOIN channels c ON c.id=b.channel_id JOIN google_accounts g ON g.id=c.google_account_id JOIN app_users u ON u.id=g.owner_user_id WHERE g.owner_user_id=$1 AND (u.role='admin' OR (SELECT COUNT(*) FROM channels c2 JOIN google_accounts g2 ON g2.id=c2.google_account_id WHERE g2.owner_user_id=u.id AND c2.id<=c.id)<=u.max_channels)`, [uid])).rows[0];
  const logs = (await pool.query(`SELECT a.*,c.title AS channel_title FROM activity_logs a LEFT JOIN channels c ON c.id=a.channel_id WHERE a.user_id=$1 ORDER BY a.created_at DESC LIMIT 30`, [uid])).rows;
  const broadcasts = (await pool.query(`SELECT b.*,c.title AS channel_title,c.google_account_id FROM broadcasts b JOIN channels c ON c.id=b.channel_id JOIN google_accounts g ON g.id=c.google_account_id JOIN app_users u ON u.id=g.owner_user_id WHERE g.owner_user_id=$1 AND (u.role='admin' OR (SELECT COUNT(*) FROM channels c2 JOIN google_accounts g2 ON g2.id=c2.google_account_id WHERE g2.owner_user_id=u.id AND c2.id<=c.id)<=u.max_channels) ORDER BY b.scheduled_start_time DESC NULLS LAST,b.created_at DESC LIMIT 250`, [uid])).rows;
  res.render('dashboard', { accounts, channels, counts, logs, broadcasts });
});

app.get('/admin/users', requireLogin, requireAdmin, async (req, res) => {
  const users = (await pool.query(`SELECT u.*,(SELECT COUNT(*)::int FROM channels c JOIN google_accounts g ON g.id=c.google_account_id WHERE g.owner_user_id=u.id) AS channel_count,(SELECT COUNT(*)::int FROM activity_logs WHERE user_id=u.id AND action='CREATE / SCHEDULE' AND status='success' AND created_at>=date_trunc('day',NOW())) AS creates_today,(SELECT COUNT(*)::int FROM activity_logs WHERE user_id=u.id AND action='START LIVE' AND status='success' AND created_at>=date_trunc('day',NOW())) AS starts_today,(SELECT COUNT(*)::int FROM activity_logs WHERE user_id=u.id AND action='END LIVE' AND status='success' AND created_at>=date_trunc('day',NOW())) AS ends_today,(SELECT COUNT(*)::int FROM activity_logs WHERE user_id=u.id AND action='THUMBNAIL' AND status='success' AND created_at>=date_trunc('day',NOW())) AS thumbnails_today FROM app_users u ORDER BY u.created_at DESC`)).rows;
  res.render('users', { users });
});
app.post('/admin/users', requireLogin, requireAdmin, async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (!/^[a-zA-Z0-9_.-]{3,40}$/.test(username)) throw new Error('Username must be 3–40 letters/numbers or . _ -');
    if (password.length < 10) throw new Error('Password must contain at least 10 characters.');
    const limits = ['max_channels','daily_create_limit','daily_start_limit','daily_end_limit','daily_thumbnail_limit'].map(k => Math.max(0, Math.min(10000, Number(req.body[k] || 0))));
    await pool.query(`INSERT INTO app_users(username,password_hash,role,max_channels,daily_create_limit,daily_start_limit,daily_end_limit,daily_thumbnail_limit)
      VALUES($1,$2,'user',$3,$4,$5,$6,$7)`, [username, await hashPassword(password), ...limits]);
    flash(req, `User ${username} created.`);
  } catch (e) { flash(req, `Could not create user: ${e.message}`); }
  res.redirect('/admin/users');
});
app.post('/admin/users/:id/status', requireLogin, requireAdmin, async (req, res) => {
  if (Number(req.params.id) === Number(req.session.user.id)) { flash(req, 'You cannot suspend your own admin account.'); return res.redirect('/admin/users'); }
  await pool.query('UPDATE app_users SET is_active=$2 WHERE id=$1 AND role<>\'admin\'', [req.params.id, req.body.active === 'true']);
  flash(req, 'User status updated.'); res.redirect('/admin/users');
});
app.post('/admin/users/:id/limits', requireLogin, requireAdmin, async (req, res) => {
  const vals = ['max_channels','daily_create_limit','daily_start_limit','daily_end_limit','daily_thumbnail_limit'].map(k => Math.max(0, Math.min(10000, Number(req.body[k] || 0))));
  await pool.query('UPDATE app_users SET max_channels=$2,daily_create_limit=$3,daily_start_limit=$4,daily_end_limit=$5,daily_thumbnail_limit=$6 WHERE id=$1 AND role<>\'admin\'', [req.params.id, ...vals]);
  flash(req, 'User limits updated.'); res.redirect('/admin/users');
});

app.post('/accounts/:id/refresh', requireLogin, async (req, res) => {
  try {
    const account = await pool.query('SELECT id FROM google_accounts WHERE id=$1 AND owner_user_id=$2', [req.params.id, req.session.user.id]);
    if (!account.rowCount) throw new Error('Google account not found.');
    await yt.discoverChannels(req.params.id); flash(req, 'Channel list refreshed.');
  } catch (e) { flash(req, `Refresh failed: ${e.message}`); }
  res.redirect('/dashboard');
});
app.post('/channels/:id/streams', requireLogin, async (req, res) => {
  try {
    const ch = await ownedChannel(req.session.user.id, req.params.id);
    if (!ch) throw new Error('Channel not found.');
    const streams = await yt.listStreams(ch.google_account_id);
    req.session.streams = { channelId: ch.id, items: streams.filter(s => s.contentDetails?.isReusable !== false).map(s => ({ id: s.id, title: s.snippet?.title || s.id, status: s.status?.streamStatus || 'unknown', reusable: true })) };
    res.redirect(`/channels/${ch.id}/create`);
  } catch (e) { flash(req, `Could not load YouTube streams: ${e.message}`); res.redirect('/dashboard'); }
});
app.get('/channels/:id/create', requireLogin, async (req, res) => {
  const ch = await ownedChannel(req.session.user.id, req.params.id);
  if (!ch) return res.redirect('/dashboard');
  const streams = req.session.streams?.channelId === ch.id ? req.session.streams.items : [];
  res.render('create', { ch, streams });
});
app.post('/channels/:id/create', requireLogin, async (req, res) => {
  let ch;
  try {
    ch = await ownedChannel(req.session.user.id, req.params.id);
    if (!ch) throw new Error('Channel not found.');
    await checkDailyLimit(req.session.user, 'CREATE / SCHEDULE');
    const payload = { ...req.body };
    if (!payload.title?.trim()) throw new Error('Live title is required.');
    if (payload.scheduledStartTime && payload.timezoneOffsetMinutes !== undefined) {
      const localAsUtc = new Date(payload.scheduledStartTime).getTime();
      payload.scheduledStartTime = new Date(localAsUtc + Number(payload.timezoneOffsetMinutes) * 60000).toISOString();
    }
    const b = await yt.createBroadcast(ch.google_account_id, ch.id, payload);
    await logAction(req.session.user.id, ch.id, 'CREATE / SCHEDULE', 'success', `Created broadcast ${b.id}`);
    flash(req, 'Broadcast created. Start it when the linked YouTube stream is active.');
    res.redirect('/dashboard');
  } catch (e) {
    if (ch) await logAction(req.session.user.id, ch.id, 'CREATE / SCHEDULE', 'error', e.message);
    flash(req, `Create failed: ${e.message}`); res.redirect(`/channels/${req.params.id}/create`);
  }
});
app.post('/channels/:id/sync', requireLogin, async (req, res) => {
  try {
    const ch = await ownedChannel(req.session.user.id, req.params.id);
    if (!ch) throw new Error('Channel not found.');
    await yt.refreshBroadcasts(ch.google_account_id, ch); flash(req, 'Broadcasts synced from YouTube.');
  } catch (e) { flash(req, `Sync failed: ${e.message}`); }
  res.redirect('/dashboard');
});

app.post('/broadcasts/:id/start', requireLogin, async (req, res) => {
  const b = await getBroadcast(req.session.user.id, req.params.id);
  try {
    if (!b) throw new Error('Broadcast not found.');
    await checkDailyLimit(req.session.user, 'START LIVE');
    const out = await yt.transitionBroadcast(b.google_account_id, b.youtube_broadcast_id, 'live');
    await pool.query('UPDATE broadcasts SET lifecycle_status=$2,last_synced_at=NOW() WHERE id=$1', [b.id, out.status?.lifeCycleStatus || 'live']);
    await logAction(req.session.user.id, b.channel_id, 'START LIVE', 'success', b.youtube_broadcast_id);
    flash(req, 'YouTube broadcast is now Live. External encoder remains separate.');
  } catch (e) { if (b) await logAction(req.session.user.id, b.channel_id, 'START LIVE', 'error', e.message); flash(req, `Start failed: ${e.message}`); }
  res.redirect('/dashboard');
});
app.post('/broadcasts/:id/end', requireLogin, async (req, res) => {
  const b = await getBroadcast(req.session.user.id, req.params.id);
  try {
    if (!b) throw new Error('Broadcast not found.');
    await checkDailyLimit(req.session.user, 'END LIVE');
    const out = await yt.transitionBroadcast(b.google_account_id, b.youtube_broadcast_id, 'complete');
    await pool.query('UPDATE broadcasts SET lifecycle_status=$2,last_synced_at=NOW() WHERE id=$1', [b.id, out.status?.lifeCycleStatus || 'complete']);
    await logAction(req.session.user.id, b.channel_id, 'END LIVE', 'success', b.youtube_broadcast_id);
    flash(req, 'YouTube broadcast ended. The external encoder is not stopped by this action.');
  } catch (e) { if (b) await logAction(req.session.user.id, b.channel_id, 'END LIVE', 'error', e.message); flash(req, `End failed: ${e.message}`); }
  res.redirect('/dashboard');
});
app.post('/bulk/create', requireLogin, async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body.channelIds) ? req.body.channelIds : [req.body.channelIds]).filter(Boolean))].slice(0, 50);
  if (!ids.length) { flash(req, 'Bulk Create के लिए कम से कम एक channel select करें।'); return res.redirect('/dashboard'); }
  const successes = [], failures = [];
  let scheduledStartTime;
  try {
    if (!String(req.body.title || '').trim()) throw new Error('Live title is required.');
    scheduledStartTime = new Date(req.body.scheduledStartTime).getTime();
    if (!Number.isFinite(scheduledStartTime)) throw new Error('Valid scheduled start time is required.');
    if (req.body.timezoneOffsetMinutes !== undefined) scheduledStartTime += Number(req.body.timezoneOffsetMinutes) * 60000;
  } catch (e) { flash(req, `Bulk Create failed: ${e.message}`); return res.redirect('/dashboard'); }
  for (const id of ids) {
    const ch = await ownedChannel(req.session.user.id, id);
    try {
      if (!ch) throw new Error('Channel not found or access denied.');
      await checkDailyLimit(req.session.user, 'CREATE / SCHEDULE');
      const b = await yt.createBroadcast(ch.google_account_id, ch.id, {
        title: String(req.body.title).trim(), description: req.body.description || '',
        scheduledStartTime: new Date(scheduledStartTime).toISOString(), privacyStatus: req.body.privacyStatus || 'public', categoryId: req.body.categoryId || '10'
      });
      await logAction(req.session.user.id, ch.id, 'CREATE / SCHEDULE', 'success', `Bulk created ${b.id}`);
      successes.push(`${ch.title}: ${b.id}`);
    } catch (e) {
      failures.push(`${ch?.title || id}: ${e.message}`);
      if (ch) await logAction(req.session.user.id, ch.id, 'CREATE / SCHEDULE', 'error', e.message);
    }
  }
  req.session.bulkResult = { summary: `Bulk CREATE / SCHEDULE finished — ${successes.length} success, ${failures.length} failed. Broadcasts are created unbound; edit each one to bind its reusable YouTube Live Stream.`, successes, failures };
  flash(req, req.session.bulkResult.summary);
  res.redirect('/dashboard');
});

app.post('/bulk/:action', requireLogin, async (req, res) => {
  const action = req.params.action;
  if (!['start', 'end'].includes(action)) return res.status(404).send('Not found');
  const ids = [...new Set((Array.isArray(req.body.broadcastIds) ? req.body.broadcastIds : [req.body.broadcastIds]).filter(Boolean))].slice(0, 50);
  if (!ids.length) { flash(req, 'पहले कम से कम एक broadcast select करें।'); return res.redirect('/dashboard'); }
  const successes = [], failures = [];
  for (const id of ids) {
    const b = await getBroadcast(req.session.user.id, id);
    try {
      if (!b) throw new Error('Broadcast not found or access denied.');
      const verb = action === 'start' ? 'START LIVE' : 'END LIVE';
      await checkDailyLimit(req.session.user, verb);
      const out = await yt.transitionBroadcast(b.google_account_id, b.youtube_broadcast_id, action === 'start' ? 'live' : 'complete');
      const status = out.status?.lifeCycleStatus || (action === 'start' ? 'live' : 'complete');
      await pool.query('UPDATE broadcasts SET lifecycle_status=$2,last_synced_at=NOW() WHERE id=$1', [b.id, status]);
      await logAction(req.session.user.id, b.channel_id, verb, 'success', b.youtube_broadcast_id);
      successes.push(`${b.channel_title}: ${b.title}`);
    } catch (e) {
      failures.push(`${b?.channel_title || id}: ${e.message}`);
      if (b) await logAction(req.session.user.id, b.channel_id, action === 'start' ? 'START LIVE' : 'END LIVE', 'error', e.message);
    }
  }
  const summary = `Bulk ${action.toUpperCase()} finished — ${successes.length} success, ${failures.length} failed.`;
  req.session.bulkResult = { summary, successes, failures };
  flash(req, summary);
  res.redirect('/dashboard');
});
app.get('/broadcasts/:id/edit', requireLogin, async (req, res) => {
  const b = await getBroadcast(req.session.user.id, req.params.id);
  if (!b) return res.redirect('/dashboard');
  let streams = [];
  try { streams = (await yt.listStreams(b.google_account_id)).filter(x => x.contentDetails?.isReusable !== false).map(x => ({ id: x.id, title: x.snippet?.title || x.id, status: x.status?.streamStatus || 'unknown' })); } catch (e) { console.warn('[stream list for edit]', e.message); }
  res.render('edit', { b, streams });
});
app.post('/broadcasts/:id/bind', requireLogin, async (req, res) => {
  const b = await getBroadcast(req.session.user.id, req.params.id);
  try {
    if (!b) throw new Error('Broadcast not found.');
    if (!req.body.streamId) throw new Error('Select an existing reusable YouTube Live Stream.');
    await yt.bindBroadcast(b.google_account_id, b.youtube_broadcast_id, req.body.streamId);
    await pool.query('UPDATE broadcasts SET youtube_stream_id=$2,last_synced_at=NOW() WHERE id=$1', [b.id, req.body.streamId]);
    await logAction(req.session.user.id, b.channel_id, 'BIND STREAM', 'success', `Bound stream ${req.body.streamId}`);
    flash(req, 'Existing reusable YouTube Live Stream bound successfully.');
  } catch (e) { if (b) await logAction(req.session.user.id, b.channel_id, 'BIND STREAM', 'error', e.message); flash(req, `Stream bind failed: ${e.message}`); }
  res.redirect(`/broadcasts/${req.params.id}/edit`);
});

app.post('/broadcasts/:id/edit', requireLogin, async (req, res) => {
  const b = await getBroadcast(req.session.user.id, req.params.id);
  try {
    if (!b) throw new Error('Broadcast not found.');
    await yt.updateBroadcast(b.google_account_id, b.youtube_broadcast_id, { title: req.body.title, description: req.body.description, tags: req.body.tags });
    await pool.query('UPDATE broadcasts SET title=$2,description=$3,last_synced_at=NOW() WHERE id=$1', [b.id, req.body.title, req.body.description]);
    await logAction(req.session.user.id, b.channel_id, 'EDIT DETAILS', 'success', b.youtube_broadcast_id);
    flash(req, 'Broadcast details updated.');
  } catch (e) { if (b) await logAction(req.session.user.id, b.channel_id, 'EDIT DETAILS', 'error', e.message); flash(req, `Update failed: ${e.message}`); }
  res.redirect('/dashboard');
});
app.post('/broadcasts/:id/thumbnail', requireLogin, upload.single('thumbnail'), (req, res, next) => { if (req.body?._csrf !== req.session.csrfToken) return res.status(403).send('Security token expired. Refresh the page and try again.'); next(); }, async (req, res) => {
  const b = await getBroadcast(req.session.user.id, req.params.id);
  try {
    if (!b) throw new Error('Broadcast not found.');
    if (!req.file) throw new Error('Choose a JPG or PNG thumbnail.');
    await checkDailyLimit(req.session.user, 'THUMBNAIL');
    await yt.setThumbnail(b.google_account_id, b.youtube_broadcast_id, req.file.path);
    await logAction(req.session.user.id, b.channel_id, 'THUMBNAIL', 'success', b.youtube_broadcast_id);
    flash(req, 'Thumbnail uploaded to YouTube.');
  } catch (e) { if (b) await logAction(req.session.user.id, b.channel_id, 'THUMBNAIL', 'error', e.message); flash(req, `Thumbnail failed: ${e.message}`); }
  finally { if (req.file) fs.promises.unlink(req.file.path).catch(() => {}); }
  res.redirect('/dashboard');
});

app.post('/account/password', requireLogin, async (req, res) => {
  try {
    if (String(req.body.newPassword || '').length < 10) throw new Error('New password must be at least 10 characters.');
    const current = await pool.query('SELECT password_hash FROM app_users WHERE id=$1', [req.session.user.id]);
    if (!(await verifyPassword(req.body.currentPassword, current.rows[0]?.password_hash))) throw new Error('Current password is incorrect.');
    await pool.query('UPDATE app_users SET password_hash=$2 WHERE id=$1', [req.session.user.id, await hashPassword(req.body.newPassword)]);
    flash(req, 'Password updated successfully.');
  } catch (e) { flash(req, `Password update failed: ${e.message}`); }
  res.redirect('/dashboard');
});

app.use((err, req, res, next) => {
  console.error('[server]', err);
  if (req.file?.path) fs.promises.unlink(req.file.path).catch(() => {});
  flash(req, err.message || 'Unexpected error');
  res.redirect(req.get('referer') || '/dashboard');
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
