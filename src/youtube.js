const { google } = require('googleapis');
const { pool } = require('./db');
const { encrypt, decrypt } = require('./security');

const SCOPES = ['https://www.googleapis.com/auth/youtube', 'openid', 'email', 'profile'];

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
  const items = []; let channelPageToken;
  do {
    const res = await yt.channels.list({ part: ['snippet', 'status'], mine: true, maxResults: 50, pageToken: channelPageToken });
    items.push(...(res.data.items || [])); channelPageToken = res.data.nextPageToken;
  } while (channelPageToken && items.length < 200);
  const owner = await pool.query(`SELECT g.owner_user_id,u.role,u.max_channels FROM google_accounts g JOIN app_users u ON u.id=g.owner_user_id WHERE g.id=$1`, [accountId]);
  let allowedIds = new Set(items.map(c => c.id));
  if (owner.rowCount && owner.rows[0].role !== 'admin') {
    const current = await pool.query(`SELECT c.youtube_channel_id FROM channels c JOIN google_accounts g ON g.id=c.google_account_id WHERE g.owner_user_id=$1`, [owner.rows[0].owner_user_id]);
    const known = new Set(current.rows.map(r => r.youtube_channel_id));
    const newOnThisAccount = items.filter(c => !known.has(c.id));
    const remaining = Math.max(0, Number(owner.rows[0].max_channels) - known.size);
    const permittedNew = new Set(newOnThisAccount.slice(0, remaining).map(c => c.id));
    allowedIds = new Set(items.filter(c => known.has(c.id) || permittedNew.has(c.id)).map(c => c.id));
  }
  for (const c of items) {
    if (!allowedIds.has(c.id)) continue;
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
  const items = []; let pageToken;
  do {
    const res = await yt.liveStreams.list({ part: ['id','snippet','cdn','status'], mine: true, maxResults: 50, pageToken });
    items.push(...(res.data.items || [])); pageToken = res.data.nextPageToken;
  } while (pageToken && items.length < 200);
  return items;
}

// ---- Default stream key (channel ki "Default stream key" reusable stream) ----
const isDefaultTitle = t => /default|डिफ़ॉल्ट|डिफॉल्ट|डिफ़ाल्ट/i.test(t || '');
function pickDefaultStream(streams, savedId) {
  const usable = streams.filter(x => x.contentDetails?.isReusable !== false);
  return usable.find(x => x.snippet?.isDefaultStream === true)
    || usable.find(x => isDefaultTitle(x.snippet?.title))
    || (savedId && usable.find(x => x.id === savedId))
    || null;
}
// Channel ki default stream dhoondho aur DB mein save kar do (channels.default_stream_id).
async function resolveDefaultStream(accountId, channelRow, streams) {
  const list = streams || await listStreams(accountId);
  const saved = channelRow.default_stream_id || (await pool.query('SELECT default_stream_id FROM channels WHERE id=$1', [channelRow.id])).rows[0]?.default_stream_id;
  const found = pickDefaultStream(list, saved);
  if (found && found.id !== saved) await pool.query('UPDATE channels SET default_stream_id=$2 WHERE id=$1', [channelRow.id, found.id]);
  return found;
}
async function createBroadcast(accountId, channelId, data) {
  const auth = await authForAccount(accountId);
  const yt = google.youtube({ version: 'v3', auth });
  const body = {
    snippet: {
      title: data.title,
      description: data.description || '',
      scheduledStartTime: new Date(data.scheduledStartTime).toISOString(),
      ...(data.categoryId ? { categoryId: String(data.categoryId) } : {})
    },
    status: { privacyStatus: data.privacyStatus || 'public', selfDeclaredMadeForKids: data.madeForKids === true },
    contentDetails: { enableAutoStart: false, enableAutoStop: false, recordFromStart: true, enableDvr: true }
  };
  const created = await yt.liveBroadcasts.insert({ part: ['snippet','status','contentDetails'], requestBody: body });
  const broadcast = created.data;
  if (data.tags && String(data.tags).trim()) {
    const video = await yt.videos.list({ part: ['snippet'], id: [broadcast.id] });
    const v = video.data.items?.[0];
    if (v) {
      const snippet = { ...v.snippet, tags: String(data.tags).split(',').map(x => x.trim()).filter(Boolean).slice(0, 500) };
      await yt.videos.update({ part: ['snippet'], requestBody: { id: broadcast.id, snippet } });
    }
  }
  if (data.thumbnailPath) await setThumbnail(accountId, broadcast.id, data.thumbnailPath);
  await pool.query(
    `INSERT INTO broadcasts (channel_id,youtube_broadcast_id,youtube_stream_id,title,description,scheduled_start_time,privacy_status,lifecycle_status,youtube_url,last_synced_at)
     VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,$8,NOW())
     ON CONFLICT (channel_id,youtube_broadcast_id) DO UPDATE SET title=EXCLUDED.title,description=EXCLUDED.description`,
    [channelId, broadcast.id, data.title, data.description || '', body.snippet.scheduledStartTime,
     body.status.privacyStatus, broadcast.status?.lifeCycleStatus || 'created', `https://www.youtube.com/watch?v=${broadcast.id}`]
  );
  // Stream nahin di gayi to channel ki Default key apne aap bind aur save ho jaati hai.
  try {
    let streamId = data.streamId;
    if (!streamId) {
      const def = await resolveDefaultStream(accountId, { id: channelId });
      streamId = def?.id;
    }
    if (streamId) {
      await bindBroadcast(accountId, broadcast.id, streamId);
      await pool.query('UPDATE broadcasts SET youtube_stream_id=$2,last_synced_at=NOW() WHERE channel_id=$1 AND youtube_broadcast_id=$3', [channelId, streamId, broadcast.id]);
      broadcast.ajBind = { ok: true, streamId, auto: !data.streamId };
    } else broadcast.ajBind = { ok: false, error: 'Channel par Default stream key nahin mili.' };
  } catch (e) {
    broadcast.ajBind = { ok: false, error: e.message };
    if (data.streamId) throw e;
  }
  return broadcast;
}
async function refreshBroadcasts(accountId, channelRow) {
  const auth = await authForAccount(accountId);
  const yt = google.youtube({ version: 'v3', auth });
  const all = []; let pageToken;
  do {
    const res = await yt.liveBroadcasts.list({ part: ['id','snippet','status','contentDetails'], mine: true, broadcastType: 'all', maxResults: 50, pageToken });
    all.push(...(res.data.items || [])); pageToken = res.data.nextPageToken;
  } while (pageToken && all.length < 1000);
  const truncated = Boolean(pageToken);
  // Ek Google token ki list mein us token ke channel ki hi broadcasts aati hain; unhe sirf usi channel ki row mein rakho.
  const items = all.filter(b => !b.snippet?.channelId || !channelRow.youtube_channel_id || b.snippet.channelId === channelRow.youtube_channel_id);
  for (const b of items) {
    const state = b.status?.lifeCycleStatus;
    if (state === 'complete' || state === 'revoked') {
      // Completed live ki nayi row nahin banti; pehle se saved row ka status hi badalta hai.
      await pool.query('UPDATE broadcasts SET lifecycle_status=$3,last_synced_at=NOW() WHERE channel_id=$1 AND youtube_broadcast_id=$2 AND lifecycle_status IS DISTINCT FROM $3', [channelRow.id, b.id, state]);
      continue;
    }
    await pool.query(
      `INSERT INTO broadcasts (channel_id,youtube_broadcast_id,youtube_stream_id,title,description,scheduled_start_time,privacy_status,lifecycle_status,youtube_url,last_synced_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
       ON CONFLICT (channel_id,youtube_broadcast_id) DO UPDATE SET
       title=EXCLUDED.title,description=EXCLUDED.description,scheduled_start_time=EXCLUDED.scheduled_start_time,
       privacy_status=EXCLUDED.privacy_status,lifecycle_status=EXCLUDED.lifecycle_status,
       youtube_stream_id=EXCLUDED.youtube_stream_id,last_synced_at=NOW()
       WHERE (broadcasts.title,broadcasts.description,broadcasts.scheduled_start_time,broadcasts.privacy_status,broadcasts.lifecycle_status,broadcasts.youtube_stream_id)
       IS DISTINCT FROM (EXCLUDED.title,EXCLUDED.description,EXCLUDED.scheduled_start_time,EXCLUDED.privacy_status,EXCLUDED.lifecycle_status,EXCLUDED.youtube_stream_id)`,
      [channelRow.id,b.id,b.contentDetails?.boundStreamId || null,b.snippet?.title || '',
       b.snippet?.description || '',b.snippet?.scheduledStartTime || null,b.status?.privacyStatus || null,
       b.status?.lifeCycleStatus || 'unknown',`https://www.youtube.com/watch?v=${b.id}`]
    );
  }
  // YouTube Studio se delete ki gayi live ab YouTube ki list mein nahin hoti -> yahan se bhi hata do.
  // (Poori list mili ho tabhi; abhi-abhi bani row ko 2 minute ka samay diya jaata hai.)
  if (!truncated) {
    await pool.query(
      `DELETE FROM broadcasts WHERE channel_id=$1 AND NOT (youtube_broadcast_id = ANY($2::text[])) AND created_at < NOW() - INTERVAL '2 minutes'`,
      [channelRow.id, items.map(b => b.id)]
    );
  }
  return items;
}
async function bindBroadcast(accountId, broadcastId, streamId) {
  const auth = await authForAccount(accountId);
  const yt = google.youtube({ version: 'v3', auth });
  const stream = await yt.liveStreams.list({ part: ['id', 'contentDetails'], id: [streamId] });
  const selected = stream.data.items?.[0];
  if (!selected) throw new Error('Selected Live Stream does not belong to this Google account.');
  if (selected.contentDetails?.isReusable === false) throw new Error('Selected Live Stream is not reusable.');
  const result = await yt.liveBroadcasts.bind({ id: broadcastId, streamId, part: ['id', 'snippet', 'contentDetails', 'status'] });
  return result.data;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function goneError() {
  const e = new Error('YouTube par ye live ab nahin hai (Studio se delete ho chuki hai). List se hata di gayi, Sync karein.');
  e.code = 'BROADCAST_GONE'; return e;
}
const isNotFound = e => e?.code === 404 || e?.status === 404 || /not ?found/i.test(e?.message || '');
async function waitForState(yt, broadcastId, wanted, tries = 15) {
  for (let i = 0; i < tries; i++) {
    const r = await yt.liveBroadcasts.list({ part: ['id','status'], id: [broadcastId] });
    const st = r.data.items?.[0]?.status?.lifeCycleStatus;
    if (wanted.includes(st)) return st;
    await sleep(2000);
  }
  return null;
}
async function transitionBroadcast(accountId, broadcastId, status, opts = {}) {
  const auth = await authForAccount(accountId);
  const yt = google.youtube({ version: 'v3', auth });
  const cur = await yt.liveBroadcasts.list({ part: ['id','snippet','status','contentDetails'], id: [broadcastId] });
  const b = cur.data.items?.[0];
  if (!b) throw goneError();
  const state = b.status?.lifeCycleStatus;
  // Pehle se wahi state hai (jaise Studio se manual Go Live kar diya) -> error nahin, bas sync kar do.
  if (status === 'complete' && (state === 'complete' || state === 'revoked')) return b;
  if (status === 'live' && (state === 'live' || state === 'liveStarting')) return b;
  if (status === 'live' || status === 'testing') {
    let streamId = b.contentDetails?.boundStreamId;
    if (!streamId && opts.channelRow) {
      // Bind nahin hai -> channel ki Default key apne aap bind karo.
      const def = await resolveDefaultStream(accountId, opts.channelRow);
      if (def) { await yt.liveBroadcasts.bind({ id: broadcastId, streamId: def.id, part: ['id','contentDetails'] }); streamId = def.id; }
    }
    if (!streamId) throw new Error('इस Broadcast के साथ कोई Stream bind नहीं है और Default key भी नहीं मिली। Edit में जाकर stream bind करें।');
    const s = await yt.liveStreams.list({ part: ['id','status'], id: [streamId] });
    const streamStatus = s.data.items?.[0]?.status?.streamStatus;
    if (streamStatus !== 'active') throw new Error(`YouTube Live Stream अभी active नहीं है (status: ${streamStatus || 'unknown'}). पहले अपने external encoder से वीडियो भेजें।`);
    // Monitor stream chalu ho to YouTube seedha live nahin karne deta: pehle testing, phir live.
    if (status === 'live' && (state === 'created' || state === 'ready') && b.contentDetails?.monitorStream?.enableMonitorStream !== false) {
      await yt.liveBroadcasts.transition({ id: broadcastId, broadcastStatus: 'testing', part: ['id','status'] });
      if (!(await waitForState(yt, broadcastId, ['testing', 'live', 'liveStarting']))) throw new Error('Broadcast testing state mein nahin pahunchi. Thodi der baad dobara Start karein.');
    } else if (status === 'live' && state === 'testStarting') {
      if (!(await waitForState(yt, broadcastId, ['testing', 'live', 'liveStarting']))) throw new Error('Broadcast testing state mein nahin pahunchi. Thodi der baad dobara Start karein.');
    }
  }
  try {
    const result = await yt.liveBroadcasts.transition({ id: broadcastId, broadcastStatus: status, part: ['id','snippet','status'] });
    return result.data;
  } catch (e) {
    if (isNotFound(e)) throw goneError();
    // Beech mein hi live ho chuki ho (redundantTransition) to ise success maano.
    if (/redundantTransition/i.test(e?.message || '') || e?.errors?.some?.(x => x.reason === 'redundantTransition')) return { ...b, status: { ...b.status, lifeCycleStatus: status } };
    throw e;
  }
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
    if (!v) throw new Error('Video metadata is not available yet; tags could not be changed.');
    const vs = { ...v.snippet, tags: String(data.tags).split(',').map(x => x.trim()).filter(Boolean).slice(0, 500) };
    await yt.videos.update({ part: ['snippet'], requestBody: { id: broadcastId, snippet: vs } });
  }
  if (data.privacyStatus || data.madeForKids !== undefined) {
    const status = { ...b.status };
    if (data.privacyStatus) status.privacyStatus = data.privacyStatus;
    if (data.madeForKids !== undefined) status.selfDeclaredMadeForKids = data.madeForKids === true;
    await yt.liveBroadcasts.update({ part: ['status'], requestBody: { id: broadcastId, status } });
  }
  return updated.data;
}

async function getBroadcastDetails(accountId, broadcastId) {
  const auth = await authForAccount(accountId);
  const yt = google.youtube({ version: 'v3', auth });
  const br = await yt.liveBroadcasts.list({ part: ['id','snippet','status','contentDetails'], id: [broadcastId] });
  const b = br.data.items?.[0];
  if (!b) throw new Error('Broadcast not found on YouTube.');
  const vr = await yt.videos.list({ part: ['snippet'], id: [broadcastId] });
  const v = vr.data.items?.[0];
  return { title: b.snippet?.title || '', description: b.snippet?.description || '', categoryId: b.snippet?.categoryId || undefined,
    tags: (v?.snippet?.tags || []).join(', '), privacyStatus: b.status?.privacyStatus || 'unlisted',
    madeForKids: Boolean(b.status?.selfDeclaredMadeForKids), thumbnailUrl: v?.snippet?.thumbnails?.maxres?.url || v?.snippet?.thumbnails?.high?.url || v?.snippet?.thumbnails?.default?.url || null };
}

async function setThumbnail(accountId, broadcastId, filePath) {
  const auth = await authForAccount(accountId);
  const yt = google.youtube({ version: 'v3', auth });
  const result = await yt.thumbnails.set({ videoId: broadcastId, media: { body: require('fs').createReadStream(filePath) } });
  return result.data;
}
module.exports = { resolveDefaultStream, pickDefaultStream, oauthClient, SCOPES, saveTokens, authForAccount, discoverChannels, listStreams, createBroadcast, refreshBroadcasts, bindBroadcast, transitionBroadcast, updateBroadcast, setThumbnail, getBroadcastDetails };
