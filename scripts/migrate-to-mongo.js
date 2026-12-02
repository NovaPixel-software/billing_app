// One-time move of the old JSON data (app/data) into MongoDB.
//
//   node scripts/migrate-to-mongo.js --keep admin,saltnpepper --empty admin            (shows the plan only)
//   node scripts/migrate-to-mongo.js --keep admin,saltnpepper --empty admin --apply    (writes)
//
//   --keep   usernames to move (others, e.g. test accounts, are left out)
//   --empty  of those, usernames that start with a clean billing area (their old bills / customers / items are not moved)
//   --apply  actually write; without it nothing is changed
// Refuses to run if the database already has users or bills, so it can never overwrite live data.
const fs = require('fs'), path = require('path');
const APP = path.join(__dirname, '..');
if (!process.env.MONGODB_URI && fs.existsSync(path.join(APP, '.env'))) process.loadEnvFile(path.join(APP, '.env'));
const store = require('../store');

const arg = k => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : ''; };
const keep = arg('--keep').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
const empty = arg('--empty').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
const apply = process.argv.includes('--apply');
const DATA = path.join(APP, 'data');
const read = f => JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8'));
const seedSettings = name => ({ name, address: '', phone: '', gst: '', pan: '', logo: '', themeColor: '#4a25d0', prefix: 'INV-', nextNo: 1, gstRate: 18, dueDays: 10, lineDates: false, bankAccount: '', ifsc: '', bankName: '', accountName: name, terms: 'Payment should be made within 10 days from the date of invoice only to the account below.' });

(async () => {
  if (!keep.length) throw new Error('say which accounts to move, e.g. --keep admin,saltnpepper');
  const all = read('users.json');
  const picked = keep.map(n => { const u = all.find(x => x.username.toLowerCase() === n); if (!u) throw new Error('no account named ' + n); return u; });
  if (!picked.some(u => u.role === 'admin')) throw new Error('the admin account must be moved too');

  const plan = picked.map(u => {
    const file = 'ws_' + u.id + '.json', has = fs.existsSync(path.join(DATA, file));
    const ws = has ? read(file) : { settings: seedSettings(u.name), customers: [], items: [], invoices: [] };
    const clean = empty.includes(u.username.toLowerCase());
    return { u, clean, ws: clean ? { settings: seedSettings(u.role === 'admin' ? 'Administrator' : u.name), customers: [], items: [], invoices: [] } : ws };
  });
  let brand = null; try { brand = read('brand.json'); } catch { }

  console.log(apply ? 'MOVING DATA TO MONGODB' : 'PLAN ONLY (add --apply to write)');
  plan.forEach(p => console.log(`  ${p.u.username.padEnd(12)} ${p.u.role.padEnd(6)} | ${p.clean ? 'clean billing area' : `${p.ws.invoices.length} bills, ${p.ws.customers.length} customers, ${p.ws.items.length} items`} | business: ${p.ws.settings.name}`));
  console.log('  left out:', all.filter(u => !picked.includes(u)).map(u => u.username).join(', ') || 'none');
  console.log('  login page branding:', brand ? 'yes' : 'default');
  console.log('  sessions: not moved (everyone signs in again once)');
  if (!apply) return;

  await store.ready();
  if (await store.users.count()) throw new Error('the database already has accounts - not touching it');
  if ((await (await store.db()).collection('invoices').countDocuments())) throw new Error('the database already has bills - not touching it');

  let bills = 0;
  for (const p of plan) {
    const { id, username, name, role, salt, hash, active, mustChange, createdAt, lastLoginAt, profile, features } = p.u;
    await store.users.insert({ id, username, name, role, salt, hash, active, mustChange: !!mustChange, createdAt, ...(lastLoginAt ? { lastLoginAt } : {}), ...(profile ? { profile } : {}), ...(features ? { features } : {}) });
    await store.workspaces.put(id, { settings: p.ws.settings, customers: p.ws.customers, items: p.ws.items });
    const dueDays = Math.max(0, parseInt(p.ws.settings.dueDays, 10) || 10);
    await store.invoices.insertMany(p.ws.invoices.map(inv => store.invoiceDoc(id, inv, dueDays)));
    bills += p.ws.invoices.length;
  }
  if (brand) await store.settings.setBrand({ appName: brand.appName || 'NovaBill', logo: brand.logo || '' });

  // check: counts and totals in MongoDB match the files
  console.log('CHECK');
  for (const p of plan) {
    const n = await store.invoices.count(p.u.id), st = (await store.reports.vendorStats())[p.u.id] || { billed: 0 };
    const want = p.ws.invoices.reduce((s, i) => s + store.billTotals(i).total, 0), ws = await store.workspaces.get(p.u.id), u = await store.users.get(p.u.id);
    const ok = n === p.ws.invoices.length && st.billed === want && ws.customers.length === p.ws.customers.length && ws.items.length === p.ws.items.length && u.hash === p.u.hash;
    console.log(`  ${ok ? 'OK  ' : 'DIFF'} ${p.u.username}: bills ${n}/${p.ws.invoices.length}, billed ₹${st.billed}/₹${want}, customers ${ws.customers.length}, items ${ws.items.length}, password kept: ${u.hash === p.u.hash}`);
    if (!ok) process.exitCode = 1;
  }
  console.log(`moved ${plan.length} accounts and ${bills} bills`);
})().catch(e => { console.error('STOPPED:', e.message); process.exitCode = 1; }).finally(() => setTimeout(() => process.exit(), 300));
