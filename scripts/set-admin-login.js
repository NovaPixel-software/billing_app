// Changes the admin's login name and password in MongoDB.
//   NEW_LOGIN=... NEW_PW=... node scripts/set-admin-login.js
// The values come from environment variables so they are not stored in this file; nothing secret is printed.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const envFile = path.join(__dirname, '..', '.env');
if (!process.env.MONGODB_URI && fs.existsSync(envFile)) process.loadEnvFile(envFile);
const store = require('../store');
(async () => {
  const login = String(process.env.NEW_LOGIN || '').trim(), pw = String(process.env.NEW_PW || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(login) && !/^[A-Za-z0-9._-]{3,30}$/.test(login)) throw new Error('login must be an email or 3-30 letters / numbers / . _ -');
  if (pw.length < 6) throw new Error('password must be at least 6 characters');
  const all = await store.users.list(), admin = all.find(u => u.role === 'admin');
  if (!admin) throw new Error('no admin account found');
  const clash = await store.users.byName(login);
  if (clash && clash.id !== admin.id) throw new Error('that login is already used by another account');
  // keep a copy of the old admin record (name + hash) in deleted_users-style backup collection
  await (await store.db()).collection('account_backups').insertOne({ ...admin, _id: admin.id + '|' + Date.now(), userId: admin.id, reason: 'admin login changed', at: new Date() });
  const salt = crypto.randomBytes(16).toString('hex'), hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  await store.users.update(admin.id, { username: login, salt, hash, mustChange: false });
  await store.sessions.removeFor(admin.id); // sign the admin out everywhere
  const now = await store.users.get(admin.id);
  const okPw = crypto.scryptSync(pw, now.salt, 64).toString('hex') === now.hash;
  console.log('admin login name changed from "' + admin.username + '" to "' + now.username + '" | password updated and verified:', okPw);
})().catch(e => { console.error('STOPPED:', e.message); process.exitCode = 1; }).finally(() => setTimeout(() => process.exit(), 300));
