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
const { google } = require('googleapis');
const { pool, migrate } = require('./db');
const { encrypt } = require('./security');
const yt = require('./youtube');

const app = express();
const upload = multer({ dest: '/tmp/aj-live-thumbnails', limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: (req, file, cb) => {
  const ok = ['image/jpeg','image/png'].includes(file.mimetype);
  cb(ok ? null : new Error('Only JPG or PNG thumbnails are supported.'), ok);
}});
const PORT = process.env.PORT || 10000;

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
app.use((req,res,next) => { res.locals.user = req.session?.user || null; res.locals.notice = req.session?.notice || null; delete req.session.notice; next(); });
const loginLimiter = rateLimit({ windowMs: 15*60*1000, limit: 10, standardHeaders: true, legacyHeaders: false });
function requireLogin(req,res,next) { if (!req.session.user) return res.redirect('/login'); next(); }
function flash(req, message) { req.session.notice = message; }
function safeEqual(a,b) {
  const aa=Buffer.from(String(a||'')), bb=Buffer.from(String(b||''));
  return aa.length===bb.length && crypto.timingSafeEqual(aa,bb);
}
async function logAction(channelId, action, status, message) {
  await pool.query('INSERT INTO activity_logs(channel_id,action,status,message) VALUES($1,$2,$3,$4)',[channelId||null,action,status,String(message||'').slice(0,1000)]);
}
app.get('/health', async (req,res) => { try { await pool.query('SELECT 1'); res.json({ok:true,service:'AJ Live Control Center'}); } catch(e) { res.status(503).json({ok:false,error:'database unavailable'}); } });
app.get('/', (req,res) => res.redirect(req.session.user ? '/dashboard' : '/login'));
app.get('/login', (req,res) => res.render('login', {error:null}));
app.post('/login', loginLimiter, (req,res) => {
  if (!safeEqual(req.body.username,process.env.ADMIN_USERNAME) || !safeEqual(req.body.password,process.env.ADMIN_PASSWORD)) return res.status(401).render('login',{error:'Login details are incorrect.'});
  req.session.regenerate(err => { if(err) return res.status(500).send('Session error'); req.session.user={username:process.env.ADMIN_USERNAME}; res.redirect('/dashboard'); });
});
app.post('/logout', requireLogin, (req,res) => req.session.destroy(()=>res.redirect('/login')));

app.get('/auth/google', requireLogin, (req,res) => {
  const state=crypto.randomBytes(24).toString('hex'); req.session.oauthState=state;
  const auth=yt.oauthClient();
  const opts={access_type:'offline',prompt:'consent select_account',scope:yt.SCOPES,state};
  if(process.env.GOOGLE_HOSTED_DOMAIN) opts.hd=process.env.GOOGLE_HOSTED_DOMAIN;
  res.redirect(auth.generateAuthUrl(opts));
});
app.get('/auth/google/callback', requireLogin, async (req,res) => {
  try {
    if(!req.query.state || req.query.state!==req.session.oauthState) throw new Error('OAuth state mismatch. Please reconnect.');
    delete req.session.oauthState;
    const auth=yt.oauthClient(); const {tokens}=await auth.getToken(req.query.code); auth.setCredentials(tokens);
    const oauth2=google.oauth2({version:'v2',auth}); const me=await oauth2.userinfo.get();
    const email=me.data.email || `google-${me.data.id}`;
    const old=await pool.query('SELECT id,refresh_token_enc FROM google_accounts WHERE google_email=$1',[email]);
    const refresh=tokens.refresh_token ? encrypt(tokens.refresh_token) : old.rows[0]?.refresh_token_enc;
    if(!refresh) throw new Error('Google did not return a refresh token. Remove app access from Google Account security and reconnect with consent.');
    const saved=await pool.query(
      `INSERT INTO google_accounts(google_email,google_sub,access_token_enc,refresh_token_enc,token_expiry,scope)
       VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(google_email) DO UPDATE SET google_sub=EXCLUDED.google_sub,
       access_token_enc=EXCLUDED.access_token_enc,refresh_token_enc=EXCLUDED.refresh_token_enc,
       token_expiry=EXCLUDED.token_expiry,scope=EXCLUDED.scope,updated_at=NOW() RETURNING id`,
      [email,me.data.id,tokens.access_token?encrypt(tokens.access_token):null,refresh,tokens.expiry_date?new Date(tokens.expiry_date):null,tokens.scope||yt.SCOPES.join(' ')]
    );
    await yt.discoverChannels(saved.rows[0].id);
    flash(req,`Connected ${email}. Channels refreshed.`); res.redirect('/dashboard');
  } catch(e) { console.error('[oauth]',e); flash(req,`Google connection failed: ${e.message}`); res.redirect('/dashboard'); }
});

app.get('/dashboard', requireLogin, async (req,res) => {
  const accounts=(await pool.query('SELECT id,google_email,created_at FROM google_accounts ORDER BY google_email')).rows;
  const channels=(await pool.query(`SELECT c.*,g.google_email FROM channels c JOIN google_accounts g ON g.id=c.google_account_id ORDER BY g.google_email,c.title`)).rows;
  const counts=(await pool.query(`SELECT COUNT(*) FILTER(WHERE lifecycle_status='live') AS live,
    COUNT(*) FILTER(WHERE lifecycle_status='upcoming') AS upcoming,
    COUNT(*) AS total FROM broadcasts`)).rows[0];
  const logs=(await pool.query(`SELECT a.*,c.title AS channel_title FROM activity_logs a LEFT JOIN channels c ON c.id=a.channel_id ORDER BY a.created_at DESC LIMIT 20`)).rows;
  const broadcasts=(await pool.query(`SELECT b.*,c.title AS channel_title,c.google_account_id FROM broadcasts b JOIN channels c ON c.id=b.channel_id ORDER BY b.scheduled_start_time DESC NULLS LAST,b.created_at DESC LIMIT 250`)).rows;
  res.render('dashboard',{accounts,channels,counts,logs,broadcasts});
});
app.post('/accounts/:id/refresh', requireLogin, async (req,res) => {
  try { await yt.discoverChannels(req.params.id); flash(req,'Channel list refreshed.'); }
  catch(e){flash(req,`Refresh failed: ${e.message}`);} res.redirect('/dashboard');
});
app.post('/channels/:id/streams', requireLogin, async (req,res) => {
  try {
    const ch=(await pool.query('SELECT * FROM channels WHERE id=$1',[req.params.id])).rows[0];
    if(!ch) throw new Error('Channel not found.');
    const streams=await yt.listStreams(ch.google_account_id);
    req.session.streams={channelId:ch.id,items:streams.map(s=>({id:s.id,title:s.snippet?.title||s.id,status:s.status?.streamStatus||'unknown',reusable:s.contentDetails?.isReusable!==false}))};
    res.redirect(`/channels/${ch.id}/create`);
  } catch(e){flash(req,`Could not load streams: ${e.message}`);res.redirect('/dashboard');}
});
app.get('/channels/:id/create', requireLogin, async (req,res) => {
  const ch=(await pool.query('SELECT c.*,g.google_email FROM channels c JOIN google_accounts g ON g.id=c.google_account_id WHERE c.id=$1',[req.params.id])).rows[0];
  if(!ch) return res.redirect('/dashboard');
  const streams=req.session.streams?.channelId===ch.id?req.session.streams.items:[];
  res.render('create',{ch,streams});
});
app.post('/channels/:id/create', requireLogin, async (req,res) => {
  try {
    const ch=(await pool.query('SELECT * FROM channels WHERE id=$1',[req.params.id])).rows[0]; if(!ch) throw new Error('Channel not found.');
    const payload={...req.body};
    if(payload.scheduledStartTime && payload.timezoneOffsetMinutes!==undefined){
      const localAsUtc=new Date(payload.scheduledStartTime).getTime();
      payload.scheduledStartTime=new Date(localAsUtc + Number(payload.timezoneOffsetMinutes)*60000).toISOString();
    }
    const b=await yt.createBroadcast(ch.google_account_id,ch.id,payload);
    await logAction(ch.id,'CREATE / SCHEDULE','success',`Created broadcast ${b.id}`);
    flash(req,'Broadcast created. Check its status and confirm FMpack is sending to the selected stream.'); res.redirect('/dashboard');
  } catch(e){await logAction(req.params.id,'CREATE / SCHEDULE','error',e.message);flash(req,`Create failed: ${e.message}`);res.redirect(`/channels/${req.params.id}/create`);}
});
app.post('/channels/:id/sync', requireLogin, async (req,res) => {
  try {const ch=(await pool.query('SELECT c.*,g.id AS account_id FROM channels c JOIN google_accounts g ON g.id=c.google_account_id WHERE c.id=$1',[req.params.id])).rows[0]; if(!ch) throw new Error('Channel not found'); await yt.refreshBroadcasts(ch.account_id,ch); flash(req,'Broadcasts synced from YouTube.');}
  catch(e){flash(req,`Sync failed: ${e.message}`);} res.redirect('/dashboard');
});
async function getBroadcast(id) {
  return (await pool.query(`SELECT b.*,c.title AS channel_title,c.google_account_id FROM broadcasts b JOIN channels c ON c.id=b.channel_id WHERE b.id=$1`,[id])).rows[0];
}
app.post('/broadcasts/:id/start', requireLogin, async (req,res) => {
  const b=await getBroadcast(req.params.id);
  try {if(!b) throw new Error('Broadcast not found'); const out=await yt.transitionBroadcast(b.google_account_id,b.youtube_broadcast_id,'live'); await pool.query('UPDATE broadcasts SET lifecycle_status=$2,last_synced_at=NOW() WHERE id=$1',[b.id,out.status?.lifeCycleStatus||'live']); await logAction(b.channel_id,'START LIVE','success',b.youtube_broadcast_id); flash(req,'YouTube broadcast is now Live. FMpack encoder remains separate.');}
  catch(e){if(b) await logAction(b.channel_id,'START LIVE','error',e.message); flash(req,`Start failed: ${e.message}`);} res.redirect('/dashboard');
});
app.post('/broadcasts/:id/end', requireLogin, async (req,res) => {
  const b=await getBroadcast(req.params.id);
  try {if(!b) throw new Error('Broadcast not found'); const out=await yt.transitionBroadcast(b.google_account_id,b.youtube_broadcast_id,'complete'); await pool.query('UPDATE broadcasts SET lifecycle_status=$2,last_synced_at=NOW() WHERE id=$1',[b.id,out.status?.lifeCycleStatus||'complete']); await logAction(b.channel_id,'END LIVE','success',b.youtube_broadcast_id); flash(req,'YouTube broadcast ended. FMpack encoder may still be running.');}
  catch(e){if(b) await logAction(b.channel_id,'END LIVE','error',e.message); flash(req,`End failed: ${e.message}`);} res.redirect('/dashboard');
});
app.get('/broadcasts/:id/edit', requireLogin, async (req,res) => {
  const b=await getBroadcast(req.params.id); if(!b) return res.redirect('/dashboard'); res.render('edit',{b});
});
app.post('/broadcasts/:id/edit', requireLogin, async (req,res) => {
  const b=await getBroadcast(req.params.id);
  try {if(!b) throw new Error('Broadcast not found'); await yt.updateBroadcast(b.google_account_id,b.youtube_broadcast_id,req.body); await logAction(b.channel_id,'UPDATE METADATA','success',b.youtube_broadcast_id); flash(req,'Title / description / tags updated.');}
  catch(e){if(b) await logAction(b.channel_id,'UPDATE METADATA','error',e.message); flash(req,`Update failed: ${e.message}`);} res.redirect('/dashboard');
});
app.post('/broadcasts/:id/thumbnail', requireLogin, upload.single('thumbnail'), async (req,res) => {
  const b=await getBroadcast(req.params.id);
  try {if(!b) throw new Error('Broadcast not found'); if(!req.file) throw new Error('Select a JPG or PNG image.'); await yt.setThumbnail(b.google_account_id,b.youtube_broadcast_id,req.file.path); await logAction(b.channel_id,'CHANGE THUMBNAIL','success',b.youtube_broadcast_id); flash(req,'Thumbnail updated on YouTube.');}
  catch(e){if(b) await logAction(b.channel_id,'CHANGE THUMBNAIL','error',e.message); flash(req,`Thumbnail update failed: ${e.message}`);}
  finally {if(req.file) fs.promises.unlink(req.file.path).catch(()=>{});} res.redirect('/dashboard');
});
app.use((err,req,res,next)=>{console.error('[server]',err); flash(req,err.message||'Unexpected error'); res.redirect(req.get('referer')||'/dashboard');});
(async()=>{
  try {
    if(!process.env.DATABASE_URL) throw new Error('DATABASE_URL is missing.');
    await migrate();
    app.listen(PORT,()=>console.log(`AJ Live Control Center listening on ${PORT}`));
  } catch(e) { console.error('[startup]',e); process.exit(1); }
})();
