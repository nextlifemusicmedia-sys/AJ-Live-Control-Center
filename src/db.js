const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: false },
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

pool.on('error', (err) => console.error('[db] idle client error:', err.message));

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_users (
      id BIGSERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS google_accounts (
      id BIGSERIAL PRIMARY KEY,
      google_email TEXT NOT NULL,
      google_sub TEXT,
      access_token_enc TEXT,
      refresh_token_enc TEXT NOT NULL,
      token_expiry TIMESTAMPTZ,
      scope TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(google_email)
    );
    CREATE TABLE IF NOT EXISTS channels (
      id BIGSERIAL PRIMARY KEY,
      google_account_id BIGINT NOT NULL REFERENCES google_accounts(id) ON DELETE CASCADE,
      youtube_channel_id TEXT NOT NULL,
      title TEXT NOT NULL,
      custom_url TEXT,
      thumbnail_url TEXT,
      is_live_eligible BOOLEAN,
      last_synced_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(google_account_id, youtube_channel_id)
    );
    CREATE TABLE IF NOT EXISTS broadcasts (
      id BIGSERIAL PRIMARY KEY,
      channel_id BIGINT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      youtube_broadcast_id TEXT NOT NULL,
      youtube_stream_id TEXT,
      title TEXT NOT NULL,
      description TEXT,
      scheduled_start_time TIMESTAMPTZ,
      privacy_status TEXT,
      lifecycle_status TEXT,
      youtube_url TEXT,
      last_synced_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(channel_id, youtube_broadcast_id)
    );
    CREATE TABLE IF NOT EXISTS activity_logs (
      id BIGSERIAL PRIMARY KEY,
      channel_id BIGINT REFERENCES channels(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      status TEXT NOT NULL,
      message TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_broadcasts_channel ON broadcasts(channel_id);
    CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_logs(created_at DESC);
  `);
}

module.exports = { pool, migrate };
