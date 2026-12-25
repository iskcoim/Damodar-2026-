// Welcome 2027 console — sign up, sign in, sign out, session check, and staff review (super admin only).
const A = require('../lib/ny27-auth');

const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && v.length <= 200;
const DUMMY_HASH = 'scrypt$00000000000000000000000000000000$' + '0'.repeat(128);

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') {
      const user = await A.currentUser(req);
      const action = String((req.query || {}).action || 'me');
      if (action === 'me') return user ? res.status(200).json({ user }) : res.status(401).json({ user: null });
      if (action === 'staff') {
        if (!user || user.role !== 'super') return res.status(403).json({ error: 'Super admin only.' });
        return res.status(200).json({ staff: await A.store.list() });
      }
      return res.status(400).json({ error: 'Unknown action.' });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const action = clean(body.action, 20);
    const ip = A.clientIp(req);

    if (action === 'register') {
      if (A.throttled(`reg:${ip}`, 8, 3600000)) return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
      const name = clean(body.name, 80), email = clean(body.email, 200).toLowerCase();
      const password = String(body.password ?? ''), confirm = String(body.confirm ?? '');
      if (name.length < 2) return res.status(400).json({ error: 'Please enter your name.' });
      if (!isEmail(email)) return res.status(400).json({ error: 'Please enter a valid email ID.' });
      if (password.length < 8 || password.length > 100) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
      if (password !== confirm) return res.status(400).json({ error: 'The two passwords do not match.' });
      if (email === A.superEmail() || (await A.store.findByEmail(email))) return res.status(409).json({ error: 'This email is already registered.' });
      await A.store.create({ name, email, password_hash: await A.hashPassword(password) });
      return res.status(200).json({ ok: true });
    }

    if (action === 'login') {
      const email = clean(body.email, 200).toLowerCase(), password = String(body.password ?? '');
      if (A.throttled(`login:${ip}:${email}`, 10, 900000)) return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
      const bad = () => res.status(401).json({ error: 'Incorrect email or password.' });
      if (!email || !password) return bad();

      if (email === A.superEmail()) {
        const secret = A.superPassword();
        if (!secret || !A.safeEqual(password, secret)) return bad();
        A.setSession(req, res, 'super');
        return res.status(200).json({ ok: true });
      }
      const staff = await A.store.findByEmail(email);
      const ok = await A.verifyPassword(password, staff ? staff.password_hash : DUMMY_HASH);
      if (!staff || !ok) return bad();
      if (staff.status === 'pending') return res.status(403).json({ error: 'Your registration is waiting for approval.', status: 'pending' });
      if (staff.status !== 'approved') return res.status(403).json({ error: 'Your access is not active. Please contact the super admin.', status: staff.status });
      A.setSession(req, res, staff.id);
      return res.status(200).json({ ok: true });
    }

    if (action === 'logout') {
      A.clearSession(req, res);
      return res.status(200).json({ ok: true });
    }

    if (action === 'review') {
      const user = await A.currentUser(req);
      if (!user || user.role !== 'super') return res.status(403).json({ error: 'Super admin only.' });
      const id = clean(body.id, 20), status = clean(body.status, 20);
      if (!/^\d+$/.test(id)) return res.status(400).json({ error: 'Bad request.' });
      if (!['approved', 'rejected', 'disabled'].includes(status)) return res.status(400).json({ error: 'Bad status.' });
      const perms = (Array.isArray(body.perms) ? body.perms : []).filter((p) => A.PERMS.includes(p));
      const unique = [...new Set(perms)];
      if (status === 'approved' && !unique.length) return res.status(400).json({ error: 'Choose at least one section to give access to.' });
      const done = await A.store.review(id, status, status === 'approved' ? unique : []);
      return done ? res.status(200).json({ ok: true }) : res.status(404).json({ error: 'Staff member not found.' });
    }

    return res.status(400).json({ error: 'Unknown action.' });
  } catch (err) {
    console.error('ny27-auth error:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};
