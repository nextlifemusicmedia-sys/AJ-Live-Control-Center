const { google } = require('googleapis');
const { pool } = require('./db');
const { encrypt, decrypt } = require('./security');

const SCOPES = [
  'https://www.googleapis.com/auth/youtube',
  'openid',
  'email',
  'profile'
];

function oauthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );
}
async function saveTokens(accountId, tokens) {
  const current = await pool.query('SELECT refresh_token_enc, access_token_enc FROM google_accounts WHERE id=$1', [accountId]);
  const old = current.rows[0] || {};
  await pool.query(
    `UPDATE google_accounts SET access_token_enc=$2, refresh_token_enc=$3,
     token_expiry=$4, updated_at=NOW() WHERE id=$1`,
    [accountId, tokens.access_token ? encrypt(tokens.access_token) : old.access_token_enc,
     tokens.refresh_token ? encrypt(tokens.refresh_token) : old.refresh_token_enc,
     tokens.expiry_date ? new Date(tokens.expiry_date) : null]
  );
}
async function authForAccount(accountId) {
  const r = await pool.query('SELECT * FROM google_accounts WHERE id=$1', [accountId]);
  if (!r.rowCount) throw new Error('Google account not found.');
  const row = r.rows[0];
  const auth = oauthClient();
  auth.setCredentials({
    access_token: decrypt(row.access_token_enc),
    refresh_token: decrypt(row.refresh_token_enc),
    expiry_date: row.token_expiry ? new Date(row.token_expiry).getTime() : undefined
  });
  auth.on('tokens', tokens => saveTokens(accountId, tokens).catch(e => console.error('[token refresh]', e.message)));
  return auth;
}
async function discoverChannels(accountId) {
  const auth = await authForAccount(accountId);
  const yt = google.youtube({ version: 'v3', auth });
  const res = await yt.channels.list({ part: ['snippet', 'status'], mine: true, maxResults: 50 });
  const items = res.data.items || [];
  for (const c of items) {
    await pool.query(
      `INSERT INTO channels (google_account_id,youtube_channel_id,title,custom_url,thumbnail_url,is_live_eligible,last_synced_at)
       VALUES ($1,$2,$3,$4,$5,$6,NOW())
       ON CONFLICT (google_account_id,youtube_channel_id) DO UPDATE SET
       title=EXCLUDED.title, custom_url=EXCLUDED.custom_url, thumbnail_url=EXCLUDED.thumbnail_url,
       is_live_eligible=EXCLUDED.is_live_eligible,last_synced_at=NOW()`,
      [accountId, c.id, c.snippet?.title || 'Untitled channel', c.snippet?.customUrl || null,
       c.snippet?.thumbnails?.default?.url || null, null]
    );
  }
  return items;
}
async function listStreams(accountId) {
  const auth = await authForAccount(accountId);
  const yt = google.youtube({ version: 'v3', auth });
  const res = await yt.liveStreams.list({ part: ['id','snippet','cdn','status'], mine: true, maxResults: 50 });
  return res.data.items || [];
}
async function createBroadcast(accountId, channelId, data) {
  const auth = await authForAccount(accountId);
  const yt = google.youtube({ version: 'v3', auth });
  const body = {
    snippet: {
      title: data.title,
      description: data.description || '',
      scheduledStartTime: new Date(data.scheduledStartTime).toISOString(),
      categoryId: data.categoryId || '10'
    },
    status: { privacyStatus: data.privacyStatus || 'public', selfDeclaredMadeForKids: false },
    contentDetails: { enableAutoStart: false, enableAutoStop: false, recordFromStart: true, enableDvr: true }
  };
  const created = await yt.liveBroadcasts.insert({ part: ['snippet','status','contentDetails'], requestBody: body });
  const broadcast = created.data;
  if (data.streamId) {
    await yt.liveBroadcasts.bind({ id: broadcast.id, streamId: data.streamId, part: ['id','snippet','contentDetails','status'] });
  }
  await pool.query(
    `INSERT INTO broadcasts (channel_id,youtube_broadcast_id,youtube_stream_id,title,description,scheduled_start_time,privacy_status,lifecycle_status,youtube_url,last_synced_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
     ON CONFLICT (channel_id,youtube_broadcast_id) DO UPDATE SET youtube_stream_id=EXCLUDED.youtube_stream_id`,
    [channelId, broadcast.id, data.streamId || null, data.title, data.description || '',
     body.snippet.scheduledStartTime, body.status.privacyStatus, broadcast.status?.lifeCycleStatus || 'created',
     `https://www.youtube.com/watch?v=${broadcast.id}`]
  );
  return broadcast;
}
async function refreshBroadcasts(accountId, channelRow) {
  const auth = await authForAccount(accountId);
  const yt = google.youtube({ version: 'v3', auth });
  const res = await yt.liveBroadcasts.list({ part: ['id','snippet','status','contentDetails'], mine: true, broadcastType: 'all', maxResults: 50 });
  const items = (res.data.items || []);
  for (const b of items) {
    await pool.query(
      `INSERT INTO broadcasts (channel_id,youtube_broadcast_id,youtube_stream_id,title,description,scheduled_start_time,privacy_status,lifecycle_status,youtube_url,last_synced_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
       ON CONFLICT (channel_id,youtube_broadcast_id) DO UPDATE SET
       title=EXCLUDED.title,description=EXCLUDED.description,scheduled_start_time=EXCLUDED.scheduled_start_time,
       privacy_status=EXCLUDED.privacy_status,lifecycle_status=EXCLUDED.lifecycle_status,
       youtube_stream_id=EXCLUDED.youtube_stream_id,last_synced_at=NOW()`,
      [channelRow.id,b.id,b.contentDetails?.boundStreamId || null,b.snippet?.title || '',
       b.snippet?.description || '',b.snippet?.scheduledStartTime || null,b.status?.privacyStatus || null,
       b.status?.lifeCycleStatus || 'unknown',`https://www.youtube.com/watch?v=${b.id}`]
    );
  }
  return items;
}
async function transitionBroadcast(accountId, broadcastId, status) {
  const auth = await authForAccount(accountId);
  const yt = google.youtube({ version: 'v3', auth });
  if (status === 'live' || status === 'testing') {
    const b = await yt.liveBroadcasts.list({ part: ['id','contentDetails'], id: [broadcastId] });
    const streamId = b.data.items?.[0]?.contentDetails?.boundStreamId;
    if (!streamId) throw new Error('इस Broadcast के साथ कोई Stream bind नहीं है।');
    const s = await yt.liveStreams.list({ part: ['id','status'], id: [streamId] });
    const streamStatus = s.data.items?.[0]?.status?.streamStatus;
    if (streamStatus !== 'active') throw new Error(`FMpack की Stream अभी active नहीं है (status: ${streamStatus || 'unknown'}). पहले FMpack से वीडियो भेजें।`);
  }
  const result = await yt.liveBroadcasts.transition({ id: broadcastId, broadcastStatus: status, part: ['id','snippet','status'] });
  return result.data;
}
async function updateBroadcast(accountId, broadcastId, data) {
  const auth = await authForAccount(accountId);
  const yt = google.youtube({ version: 'v3', auth });
  const current = await yt.liveBroadcasts.list({ part: ['id','snippet','status'], id: [broadcastId] });
  const b = current.data.items?.[0];
  if (!b) throw new Error('Broadcast not found.');
  const snippet = { ...b.snippet };
  if (data.title !== undefined) snippet.title = data.title;
  if (data.description !== undefined) snippet.description = data.description;
  if (data.scheduledStartTime) snippet.scheduledStartTime = new Date(data.scheduledStartTime).toISOString();
  const updated = await yt.liveBroadcasts.update({
    part: ['snippet'],
    requestBody: { id: broadcastId, snippet }
  });
  if (data.tags !== undefined) {
    const video = await yt.videos.list({ part: ['snippet'], id: [broadcastId] });
    const v = video.data.items?.[0];
    if (!v) throw new Error('Video metadata is not available yet; title/description updated, tags could not be changed.');
    const vs = { ...v.snippet, tags: data.tags.split(',').map(x => x.trim()).filter(Boolean) };
    await yt.videos.update({ part: ['snippet'], requestBody: { id: broadcastId, snippet: vs } });
  }
  return updated.data;
}
async function setThumbnail(accountId, broadcastId, filePath) {
  const auth = await authForAccount(accountId);
  const yt = google.youtube({ version: 'v3', auth });
  const result = await yt.thumbnails.set({ videoId: broadcastId, media: { body: require('fs').createReadStream(filePath) } });
  return result.data;
}
module.exports = { oauthClient, SCOPES, saveTokens, authForAccount, discoverChannels, listStreams, createBroadcast, refreshBroadcasts, transitionBroadcast, updateBroadcast, setThumbnail };
