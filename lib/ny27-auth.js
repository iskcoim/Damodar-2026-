// Welcome 2027 console: staff accounts, password hashing, signed session cookies.
// Super admin = SUPERADMIN_EMAIL + ADMIN_KEY (env). Anyone can register as staff, but has no access until the super admin approves.
const crypto = require('crypto');
const { promisify } = require('util');
const { neon } = require('@neondatabase/serverless');

const scrypt = promisify(crypto.scrypt);
const STAFF_TABLE = 'newyear2027_staff';
const PERMS = ['conversions', 'free_passes', 'leads', 'collected', 'manual_bookings', 'voucher_bookings', 'scan_tickets', 'late_booking'];
const COOKIE = 'ny27_session';
const SESSION_DAYS = 30;

const superEmail = () => String(process.env.SUPERADMIN_EMAIL || 'iskcoim@gmail.com').trim().toLowerCase();
const superPassword = () => process.env.ADMIN_KEY || (process.env.VERCEL ? '' : 'local-test');

const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${h.toString('hex')}`;
}
async function verifyPassword(pw, stored) {
  const [alg, saltHex, hashHex] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !saltHex || !hashHex) return false;
  const h = await scrypt(pw, Buffer.from(saltHex, 'hex'), 64);
  const want = Buffer.from(hashHex, 'hex');
  return h.length === want.length && crypto.timingSafeEqual(h, want);
}

// Bookings saved by the super admin follow the name now set, also the ones saved before it was set.
const superName = () => process.env.SUPERADMIN_NAME || 'Praveen';
const staffName = (id, saved) => (String(id) === 'super' ? superName() : saved);

// ---- Signed session cookie (stateless; staff status is re-checked on every request) ----
const sessionKey = () => crypto.createHmac('sha256', 'ny27-session-v1').update(process.env.SESSION_SECRET || superPassword() || 'unset').digest();
const sign = (body) => crypto.createHmac('sha256', sessionKey()).update(body).digest('base64url');
function makeToken(sub) {
  const body = Buffer.from(JSON.stringify({ sub: String(sub), exp: Date.now() + SESSION_DAYS * 86400000 })).toString('base64url');
  return `${body}.${sign(body)}`;
}
function readToken(token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig || !safeEqual(sig, sign(body))) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch { return null; }
}
function readCookie(req, name) {
  const m = String(req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : '';
}
const isHttps = (req) => String(req.headers['x-forwarded-proto'] || '').split(',')[0] === 'https';
function setSession(req, res, sub) {
  res.setHeader('Set-Cookie', `${COOKIE}=${makeToken(sub)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${isHttps(req) ? '; Secure' : ''}`);
}
function clearSession(req, res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttps(req) ? '; Secure' : ''}`);
}

// ---- Light per-instance throttle for sign-in / sign-up attempts ----
const hits = new Map();
function throttled(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now); hits.set(key, arr);
  return arr.length > max;
}
const clientIp = (req) => String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').split(',')[0].trim();

// ---- Staff store (Neon; in-memory when no database, for local tests) ----
const memory = [];
let ready = null;
const getSql = () => (process.env.NEON_DATABASE_URL ? neon(process.env.NEON_DATABASE_URL) : null);
async function ensure(sql) {
  ready = ready || sql.query(`create table if not exists ${STAFF_TABLE} (
    id bigint generated always as identity primary key, name text not null, email text not null unique,
    password_hash text not null, status text not null default 'pending', perms text not null default '',
    created_at timestamptz not null default now(), reviewed_at timestamptz)`).catch((e) => { ready = null; throw e; });
  await ready;
}
const parsePerms = (s) => String(s || '').split(',').filter((p) => PERMS.includes(p));
const norm = (r) => r && { ...r, id: String(r.id), perms: parsePerms(r.perms) };

const store = {
  async findByEmail(email) {
    const sql = getSql();
    if (!sql) return norm(memory.find((s) => s.email === email) || null);
    await ensure(sql);
    return norm((await sql.query(`select * from ${STAFF_TABLE} where email = $1 limit 1`, [email]))[0] || null);
  },
  async findById(id) {
    const sql = getSql();
    if (!sql) return norm(memory.find((s) => String(s.id) === String(id)) || null);
    if (!/^\d+$/.test(String(id))) return null;
    await ensure(sql);
    return norm((await sql.query(`select * from ${STAFF_TABLE} where id = $1 limit 1`, [id]))[0] || null);
  },
  async create({ name, email, password_hash }) {
    const sql = getSql();
    if (!sql) { memory.push({ id: memory.length + 1, name, email, password_hash, status: 'pending', perms: '', created_at: new Date().toISOString() }); return; }
    await ensure(sql);
    await sql.query(`insert into ${STAFF_TABLE} (name, email, password_hash) values ($1, $2, $3)`, [name, email, password_hash]);
  },
  async list() {
    const sql = getSql();
    if (!sql) return memory.map(norm).map(({ password_hash, ...s }) => s).reverse();
    await ensure(sql);
    return (await sql.query(`select id, name, email, status, perms, created_at, reviewed_at from ${STAFF_TABLE} order by (status = 'pending') desc, id desc`)).map(norm);
  },
  async review(id, status, perms) {
    const sql = getSql();
    if (!sql) { const s = memory.find((m) => String(m.id) === String(id)); if (!s) return false; Object.assign(s, { status, perms: perms.join(','), reviewed_at: new Date().toISOString() }); return true; }
    await ensure(sql);
    const r = await sql.query(`update ${STAFF_TABLE} set status = $1, perms = $2, reviewed_at = now() where id = $3 returning id`, [status, perms.join(','), id]);
    return r.length > 0;
  },
};

async function currentUser(req) {
  const p = readToken(readCookie(req, COOKIE));
  if (!p) return null;
  if (p.sub === 'super') return { id: 'super', name: superName(), email: superEmail(), role: 'super', perms: [...PERMS] };
  const s = await store.findById(p.sub);
  if (!s || s.status !== 'approved') return null;
  // "Book after closing" is enough on its own to open the manual booking screen
  const perms = s.perms.includes('late_booking') && !s.perms.includes('manual_bookings') ? [...s.perms, 'manual_bookings'] : s.perms;
  return { id: s.id, name: s.name, email: s.email, role: 'staff', perms };
}

module.exports = { staffName, PERMS, superEmail, superPassword, safeEqual, hashPassword, verifyPassword, setSession, clearSession, throttled, clientIp, store, currentUser, makeToken, readToken };
