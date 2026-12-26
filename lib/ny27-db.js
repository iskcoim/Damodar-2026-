// Shared database helpers for the Welcome 2027 ticket / check-in features.
const { neon } = require('@neondatabase/serverless');

const TABLE = 'newyear2027_registrations';
const getSql = () => (process.env.NEON_DATABASE_URL ? neon(process.env.NEON_DATABASE_URL) : null);

// Check-in columns: a ticket can be used once. checked_in_at is set atomically by the check-in API.
let ready = null;
async function ensureCheckinColumns(sql) {
  ready = ready || sql.query(`alter table ${TABLE} add column if not exists checked_in_at timestamptz,
    add column if not exists checked_in_by text, add column if not exists checked_in_by_id text`)
    .catch((e) => { ready = null; throw e; });
  await ready;
}

const siteBase = (req) => (process.env.SITE_URL
  || (process.env.VERCEL ? 'https://events.iskconcoimbatore.com' : `http://${req.headers.host || 'localhost:3000'}`)).replace(/\/$/, '');
const kindLabel = (title) => String(title || '').replace(/^Welcome 2027 — /, '');

module.exports = { TABLE, getSql, ensureCheckinColumns, siteBase, kindLabel };
