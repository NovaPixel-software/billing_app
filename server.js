// NovaBill server: multi-vendor GST billing, data in MongoDB (see store.js).
// Local:  node server.js   (reads MONGODB_URI from app/.env)
// Vercel: api/index.js loads this file; MONGODB_URI comes from the project's environment variables.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ENV_FILE = path.join(__dirname, '.env');
if (!process.env.MONGODB_URI && fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
const store = require('./store');

const PORT = process.env.PORT || 3008;
const PUB = path.join(__dirname, 'public');
const ON_VERCEL = !!process.env.VERCEL;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
const SESSION_DAYS = 30;

const newId = () => crypto.randomBytes(6).toString('hex');
const okId = s => typeof s === 'string' && /^[a-f0-9]{6,32}$/.test(s);
const okInvId = s => typeof s === 'string' && /^[\w-]{1,40}$/.test(s);
const okDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

// ---------- passwords & sessions ----------
function hashPw(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(String(pw), salt, 64).toString('hex') };
}
function checkPw(pw, u) {
  const h = crypto.scryptSync(String(pw), u.salt, 64);
  const a = Buffer.from(u.hash, 'hex');
  return a.length === h.length && crypto.timingSafeEqual(a, h);
}
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

function seedSettings(companyName) {
  return {
    name: companyName, address: '', phone: '', gst: '', pan: '', logo: '', themeColor: '#4a25d0',
    prefix: 'INV-', nextNo: 1, gstRate: 18, dueDays: 10, lineDates: false,
    bankAccount: '', ifsc: '', bankName: '', accountName: companyName,
    terms: 'Payment should be made within 10 days from the date of invoice only to the account below.',
  };
}

// First run on an empty database: create the admin (must choose a new password at first login).
let firstRun = null;
function ensureAdmin() {
  if (!firstRun) firstRun = (async () => {
    await store.ready();
    if (await store.users.count()) return;
    const id = newId();
    await store.users.insert({ id, username: 'admin', name: 'Administrator', role: 'admin', ...hashPw('admin123'), active: true, mustChange: true, createdAt: new Date().toISOString() });
    await store.workspaces.put(id, { settings: seedSettings('My Company'), customers: [], items: [] });
    console.log('First run: admin account created -> username: admin  password: admin123 (must be changed at first login)');
  })().catch(e => { firstRun = null; throw e; });
  return firstRun;
}

// ---------- helpers ----------
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
  return out;
}
function send(res, code, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(code, { 'Content-Type': isObj ? 'application/json' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(isObj ? JSON.stringify(body) : body);
}
function readBody(req, limit = 3e6) {
  return new Promise((resolve, reject) => {
    // Vercel has already read and parsed the JSON body before calling us.
    if (ON_VERCEL && req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      if (JSON.stringify(req.body).length > limit) return reject(new Error('too large'));
      return resolve(req.body);
    }
    let b = ''; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { reject(new Error('too large')); req.destroy(); } else b += c; });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { reject(new Error('bad json')); } });
  });
}
async function sessionUser(req) {
  const t = parseCookies(req).sid; if (!t) return null;
  const s = await store.sessions.get(sha(t)); if (!s) return null;
  const u = await store.users.get(s.uid);
  return u && u.active ? u : null;
}
// features the admin can switch on / off per vendor (missing = on); stock and jobwork are not built yet
const FEATURES = ['docs', 'quotepo'];
const featuresOf = u => Object.fromEntries(FEATURES.map(k => [k, !(u.features && u.features[k] === false)]));
const PROFILE = { contact: 80, phone: 20, email: 120, gst: 15, city: 60 }; // field -> max length
function cleanProfile(p) {
  const out = {};
  Object.entries(PROFILE).forEach(([k, max]) => { const v = String((p && p[k]) || '').trim().slice(0, max); if (v) out[k] = k === 'gst' ? v.toUpperCase() : v; });
  return out;
}
const publicUser = u => ({ id: u.id, username: u.username, name: u.name, role: u.role, active: u.active, mustChange: !!u.mustChange, features: featuresOf(u) });
function validLogo(s) {
  return s === '' || s === undefined || (typeof s === 'string' && s.length < 2.5e6 &&
    (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(s) || /^[\w.-]+\.(png|jpg|jpeg)$/.test(s)));
}
function checkSettings(s) {
  if (!s || typeof s !== 'object') return 'bad shape';
  if (!validLogo(s.logo)) return 'Invalid logo';
  if (!/^#[0-9a-fA-F]{6}$/.test(s.themeColor || '#3b82f6')) return 'Invalid colour';
  return '';
}
// the invoice number part after the prefix, e.g. "SPFC.882" -> 882 (0 when it does not follow the pattern)
const numberOf = (no, prefix) => String(no).startsWith(prefix || '') && /^\d+$/.test(String(no).slice((prefix || '').length)) ? +String(no).slice((prefix || '').length) : 0;
function checkInvoice(inv, id) {
  if (!inv || typeof inv !== 'object') return 'bad shape';
  if (inv.id !== id) return 'Invoice id mismatch';
  if (!String(inv.no || '').trim()) return 'Invoice number is required';
  if (!okDate(inv.date)) return 'Enter the invoice date';
  if (inv.dueDate && !okDate(inv.dueDate)) return 'Bad due date';
  if (!inv.billTo || !String(inv.billTo.name || '').trim()) return 'Bill To name is required';
  if (!Array.isArray(inv.lines) || !inv.lines.length) return 'Add at least one item';
  if (inv.lines.length > 500) return 'Too many lines';
  return '';
}

// login throttle: 5 wrong attempts -> 60s lock (per ip + username)
const fails = {};
const throttled = key => fails[key] && fails[key].n >= 5 && Date.now() < fails[key].until;
function noteFail(key) { const f = fails[key] || (fails[key] = { n: 0, until: 0 }); f.n++; if (f.n >= 5) f.until = Date.now() + 60000; }
const sessionCookie = token => `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${ON_VERCEL ? '; Secure' : ''}`;

// ---------- API ----------
async function api(req, res, url, query) {
  const m = req.method;
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(m) && !(req.headers['content-type'] || '').includes('application/json'))
    return send(res, 415, 'JSON required');
  await ensureAdmin();

  if (url === '/api/brand' && m === 'GET') return send(res, 200, await store.settings.brand());

  if (url === '/api/login' && m === 'POST') {
    const b = await readBody(req, 1e4);
    const uname = String(b.username || '').trim().toLowerCase();
    const ip = String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').split(',')[0].trim();
    const key = ip + '|' + uname;
    if (throttled(key)) return send(res, 429, 'Too many attempts. Try again in a minute.');
    const u = uname ? await store.users.byName(uname) : null;
    if (!u || !u.active || !checkPw(b.password || '', u)) { noteFail(key); return send(res, 401, 'Wrong username or password'); }
    delete fails[key];
    const token = crypto.randomBytes(32).toString('hex');
    await store.sessions.put(sha(token), u.id, SESSION_DAYS);
    await store.users.update(u.id, { lastLoginAt: new Date().toISOString() });
    return send(res, 200, publicUser(u), { 'Set-Cookie': sessionCookie(token) });
  }
  if (url === '/api/logout' && m === 'POST') {
    const t = parseCookies(req).sid; if (t) await store.sessions.remove(sha(t));
    return send(res, 200, 'ok', { 'Set-Cookie': 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
  }

  const user = await sessionUser(req);
  if (!user) return send(res, 401, 'Not signed in');

  if (url === '/api/me' && m === 'GET') return send(res, 200, publicUser(user));

  if (url === '/api/password' && m === 'POST') {
    const b = await readBody(req, 1e4);
    if (!checkPw(b.oldPassword || '', user)) return send(res, 400, 'Current password is wrong');
    if (String(b.newPassword || '').length < 6) return send(res, 400, 'New password must be at least 6 characters');
    if (b.newPassword === b.oldPassword) return send(res, 400, 'New password must be different from the current one');
    const pw = hashPw(b.newPassword);
    await store.users.update(user.id, { ...pw, mustChange: false });
    await store.sessions.removeFor(user.id, sha(parseCookies(req).sid)); // sign out other devices
    return send(res, 200, publicUser({ ...user, ...pw, mustChange: false }));
  }

  if (user.mustChange) return send(res, 403, 'Change your password first');

  // ----- business data: own workspace; the admin may open a vendor's via the X-Workspace header -----
  let wid = user.id;
  const asked = req.headers['x-workspace'];
  if (asked && asked !== user.id && (url === '/api/ws' || url.startsWith('/api/invoices') || url.startsWith('/api/stats') || url === '/api/dashboard')) {
    if (user.role !== 'admin' || !okId(asked) || !(await store.users.get(asked))) return send(res, 403, 'Forbidden');
    wid = asked;
  }

  if (url === '/api/ws') {
    if (m === 'GET') {
      let ws = await store.workspaces.get(wid);
      if (!ws) { const owner = await store.users.get(wid); ws = { settings: seedSettings(owner ? owner.name : 'My Company'), customers: [], items: [] }; await store.workspaces.put(wid, ws); }
      return send(res, 200, ws);
    }
    if (m === 'PUT') {
      const d = await readBody(req);
      const parts = {};
      if (d.settings !== undefined) { const bad = checkSettings(d.settings); if (bad) return send(res, 400, bad); parts.settings = d.settings; }
      if (d.customers !== undefined) { if (!Array.isArray(d.customers)) return send(res, 400, 'bad shape'); parts.customers = d.customers; }
      if (d.items !== undefined) { if (!Array.isArray(d.items)) return send(res, 400, 'bad shape'); parts.items = d.items; }
      await store.workspaces.put(wid, parts);
      return send(res, 200, 'ok');
    }
  }

  // ----- invoices: one bill at a time, lists one page at a time -----
  if (url === '/api/invoices' && m === 'GET') {
    const today = okDate(query.get('today')) ? query.get('today') : new Date().toISOString().slice(0, 10);
    const page = Math.max(1, Math.min(100000, parseInt(query.get('page'), 10) || 1));
    const size = Math.max(5, Math.min(100, parseInt(query.get('size'), 10) || 25));
    const st = ['all', 'paid', 'unpaid', 'overdue'].includes(query.get('st')) ? query.get('st') : 'all';
    return send(res, 200, await store.invoices.page(wid, { page, size, q: String(query.get('q') || '').trim().slice(0, 80), st, today }));
  }
  const mi = url.match(/^\/api\/invoices\/([\w-]{1,40})(\/status)?$/);
  if (mi) {
    const id = mi[1];
    if (mi[2] && m === 'POST') {
      const b = await readBody(req, 1e4);
      const paid = b.status === 'paid', paidDate = paid ? (okDate(b.paidDate) ? b.paidDate : new Date().toISOString().slice(0, 10)) : '';
      const inv = await store.invoices.setStatus(wid, id, paid, paidDate);
      return inv ? send(res, 200, inv) : send(res, 404, 'Not found');
    }
    if (!mi[2] && m === 'GET') { const inv = await store.invoices.get(wid, id); return inv ? send(res, 200, inv) : send(res, 404, 'Not found'); }
    if (!mi[2] && m === 'DELETE') { return (await store.invoices.remove(wid, id)) ? send(res, 200, 'ok') : send(res, 404, 'Not found'); }
    if (!mi[2] && m === 'PUT') {
      // body: { invoice, customers?, items? } - new customers / items typed on the bill are saved together with it
      const b = await readBody(req);
      const inv = b.invoice, bad = checkInvoice(inv, id); if (bad) return send(res, 400, bad);
      if (!okInvId(id)) return send(res, 400, 'Bad invoice id');
      const ws = await store.workspaces.get(wid) || { settings: seedSettings('My Company') };
      await store.invoices.save(wid, inv, Math.max(0, parseInt(ws.settings.dueDays, 10) || 10));
      const parts = {};
      if (Array.isArray(b.customers)) parts.customers = b.customers;
      if (Array.isArray(b.items)) parts.items = b.items;
      if (Object.keys(parts).length) await store.workspaces.put(wid, parts);
      const n = numberOf(inv.no, ws.settings.prefix);
      if (n) await store.workspaces.bumpNextNo(wid, n + 1);
      const now = await store.workspaces.get(wid);
      return send(res, 200, { ok: true, nextNo: now.settings.nextNo });
    }
  }

  // ----- reports worked out by the database -----
  if (url === '/api/dashboard' && m === 'GET') {
    const g = k => (okDate(query.get(k)) || query.get(k) === '0000-00-00' || query.get(k) === '9999-99-99') ? query.get(k) : '';
    const from = g('from') || '0000-00-00', to = g('to') || '9999-99-99', today = okDate(query.get('today')) ? query.get('today') : new Date().toISOString().slice(0, 10);
    return send(res, 200, await store.reports.dashboard(wid, { from, to, pfrom: g('pfrom'), pto: g('pto'), today, matrix: query.get('matrix') === '1' }));
  }
  if (url === '/api/stats/customers' && m === 'GET') return send(res, 200, await store.reports.customerTotals(wid));
  if (url === '/api/stats/items' && m === 'GET') return send(res, 200, await store.reports.itemTotals(wid));

  // ----- admin only -----
  if (url.startsWith('/api/admin/')) {
    if (user.role !== 'admin') return send(res, 403, 'Admins only');

    if (url === '/api/admin/users' && m === 'GET') {
      const [list, stats] = await Promise.all([store.users.list(), store.reports.vendorStats()]);
      const names = {};
      await Promise.all(list.map(async u => { const ws = await store.workspaces.get(u.id); names[u.id] = ws ? ws.settings.name : ''; }));
      return send(res, 200, list.map(u => ({ ...publicUser(u), createdAt: u.createdAt, lastLoginAt: u.lastLoginAt || '', profile: u.profile || {}, company: names[u.id], invoices: 0, billed: 0, pending: 0, lastBill: '', ...(stats[u.id] || {}) })));
    }

    if (url === '/api/admin/users' && m === 'POST') {
      const b = await readBody(req, 1e4);
      const username = String(b.username || '').trim();
      const company = String(b.company || '').trim();
      if (!/^[A-Za-z0-9._-]{3,30}$/.test(username)) return send(res, 400, 'Username: 3-30 letters / numbers / . _ -');
      if (!company) return send(res, 400, 'Company name is required');
      if (String(b.password || '').length < 6) return send(res, 400, 'Password must be at least 6 characters');
      if (await store.users.byName(username)) return send(res, 400, 'Username already taken');
      const u = { id: newId(), username, name: company, role: 'vendor', ...hashPw(b.password), active: true, mustChange: false, createdAt: new Date().toISOString(), profile: cleanProfile(b.profile) };
      await store.users.insert(u);
      await store.workspaces.put(u.id, { settings: seedSettings(company), customers: [], items: [] });
      return send(res, 200, publicUser(u));
    }

    const mr = url.match(/^\/api\/admin\/users\/([a-f0-9]+)\/report$/);
    if (mr && m === 'GET') {
      const u = await store.users.get(mr[1]);
      if (!u) return send(res, 404, 'Not found');
      return send(res, 200, { company: u.name, username: u.username, months: await store.reports.monthly(u.id) });
    }

    const mm = url.match(/^\/api\/admin\/users\/([a-f0-9]+)$/);
    if (mm) {
      const u = await store.users.get(mm[1]);
      if (!u) return send(res, 404, 'Not found');
      if (m === 'PATCH') {
        const b = await readBody(req, 1e4), patch = {};
        // edit vendor: company name, username, profile, features
        if (b.company !== undefined) {
          const company = String(b.company || '').trim().slice(0, 80);
          if (!company) return send(res, 400, 'Company name is required');
          patch.name = company;
        }
        if (b.username !== undefined && b.username !== u.username) {
          const username = String(b.username || '').trim();
          if (!/^[A-Za-z0-9._-]{3,30}$/.test(username)) return send(res, 400, 'Username: 3-30 letters / numbers / . _ -');
          const other = await store.users.byName(username);
          if (other && other.id !== u.id) return send(res, 400, 'Username already taken');
          patch.username = username;
        }
        if (b.profile !== undefined) patch.profile = cleanProfile(b.profile);
        if (b.features !== undefined && b.features && typeof b.features === 'object') {
          const f = {}; FEATURES.forEach(k => { if (b.features[k] === false) f[k] = false; });
          patch.features = f;
        }
        if (typeof b.active === 'boolean') {
          if (u.id === user.id) return send(res, 400, 'You cannot disable yourself');
          patch.active = b.active;
        }
        if (b.password !== undefined) {
          if (String(b.password).length < 6) return send(res, 400, 'Password must be at least 6 characters');
          Object.assign(patch, hashPw(b.password)); patch.mustChange = u.role === 'admin' && u.id !== user.id;
        }
        await store.users.update(u.id, patch);
        if (patch.active === false || patch.hash) await store.sessions.removeFor(u.id); // sign them out everywhere
        return send(res, 200, publicUser({ ...u, ...patch }));
      }
      if (m === 'DELETE') {
        if (u.id === user.id) return send(res, 400, 'You cannot delete yourself');
        await store.users.remove(u.id); // the login is archived; their workspace and bills are kept
        await store.sessions.removeFor(u.id);
        return send(res, 200, 'ok');
      }
    }

    if (url === '/api/admin/brand' && m === 'PUT') {
      const b = await readBody(req);
      if (!validLogo(b.logo)) return send(res, 400, 'Invalid logo');
      const brand = { appName: String(b.appName || 'NovaBill').slice(0, 60), logo: b.logo || '' };
      await store.settings.setBrand(brand);
      return send(res, 200, brand);
    }
  }
  return send(res, 404, 'Not found');
}

// ---------- server ----------
async function handler(req, res) {
  let [url, qs] = req.url.split('?');
  let query = new URLSearchParams(qs || '');
  // On Vercel every /api/* call is rewritten to /api/index?__p=<rest>; put the real path back.
  if (url === '/api/index' || url === '/api/index.js') {
    const p = query.get('__p');
    if (p) { url = '/api/' + p.replace(/^\/+/, ''); query.delete('__p'); }
  }
  if (url.startsWith('/api/')) {
    try { return await api(req, res, url, query); }
    catch (e) {
      if (e.message === 'too large') return send(res, 413, 'Too large');
      if (e.message === 'bad json') return send(res, 400, 'bad json');
      if (e.status) return send(res, e.status, e.message);
      console.error('api error', url, e);
      return send(res, 500, /MONGODB_URI/.test(e.message) ? e.message : 'Server error. Please try again.');
    }
  }
  const f = path.join(PUB, url === '/' ? 'index.html' : decodeURIComponent(url));
  if (!f.startsWith(PUB)) return send(res, 403, 'Forbidden');
  fs.readFile(f, (err, buf) => {
    if (err) return send(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    res.end(buf);
  });
}

// Run directly (node server.js / start.bat) -> normal server. Loaded by api/index.js on Vercel -> just the handler.
if (require.main === module) http.createServer(handler).listen(PORT, () => console.log(`Billing app running: http://localhost:${PORT}`));
module.exports = handler;
