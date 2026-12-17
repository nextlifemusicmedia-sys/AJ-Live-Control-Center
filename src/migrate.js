require('dotenv').config();
const { pool, migrate } = require('./db');
(async () => {
  try {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is missing.');
    await migrate();
    console.log('AJ Live database migrations completed.');
  } catch (e) {
    console.error('[migration]', e);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();
