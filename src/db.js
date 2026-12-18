const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: false },
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});
pool.on('error', err => console.error('[db] idle client error:', err.message));

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_users (
      id BIGSERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT,
      role TEXT NOT NULL DEFAULT 'user',
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      max_channels INTEGER NOT NULL DEFAULT 10,
      daily_create_limit INTEGER NOT NULL DEFAULT 20,
      daily_start_limit INTEGER NOT NULL DEFAULT 50,
      daily_end_limit INTEGER NOT NULL DEFAULT 50,
      daily_thumbnail_limit INTEGER NOT NULL DEFAULT 20,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE app_users ADD COLUMN IF NOT EXISTS password_hash TEXT;
    ALTER TABLE app_users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'user';
    ALTER TABLE app_users ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE app_users ADD COLUMN IF NOT EXISTS max_channels INTEGER NOT NULL DEFAULT 10;
    ALTER TABLE app_users ADD COLUMN IF NOT EXISTS daily_create_limit INTEGER NOT NULL DEFAULT 20;
    ALTER TABLE app_users ADD COLUMN IF NOT EXISTS daily_start_limit INTEGER NOT NULL DEFAULT 50;
    ALTER TABLE app_users ADD COLUMN IF NOT EXISTS daily_end_limit INTEGER NOT NULL DEFAULT 50;
    ALTER TABLE app_users ADD COLUMN IF NOT EXISTS daily_thumbnail_limit INTEGER NOT NULL DEFAULT 20;
    ALTER TABLE app_users ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

    CREATE TABLE IF NOT EXISTS access_codes (
      id BIGSERIAL PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      days INTEGER NOT NULL DEFAULT 30,
      note TEXT,
      max_channels INTEGER NOT NULL DEFAULT 10,
      daily_create_limit INTEGER NOT NULL DEFAULT 20,
      daily_start_limit INTEGER NOT NULL DEFAULT 50,
      daily_end_limit INTEGER NOT NULL DEFAULT 50,
      daily_thumbnail_limit INTEGER NOT NULL DEFAULT 20,
      used_by BIGINT REFERENCES app_users(id) ON DELETE SET NULL,
      used_at TIMESTAMPTZ,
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
    ALTER TABLE google_accounts ADD COLUMN IF NOT EXISTS owner_user_id BIGINT REFERENCES app_users(id) ON DELETE CASCADE;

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
    ALTER TABLE channels ADD COLUMN IF NOT EXISTS default_stream_id TEXT;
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
    ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS user_id BIGINT REFERENCES app_users(id) ON DELETE SET NULL;
    ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT FALSE;
    CREATE INDEX IF NOT EXISTS idx_broadcasts_channel ON broadcasts(channel_id);
    CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_logs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_activity_user_action ON activity_logs(user_id, action, created_at DESC);
  `);
}
module.exports = { pool, migrate };
