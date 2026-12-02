// Load test: a temporary vendor with N bills (default 40,000 = a year at ~100/day), then times the real API calls.
// Everything it creates is deleted at the end.   ADMIN_PW=... node scripts/load-test.js [count]
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const envFile = path.join(__dirname, '..', '.env');
if (!process.env.MONGODB_URI && fs.existsSync(envFile)) process.loadEnvFile(envFile);
const store = require('../store');
const BASE = process.env.BASE || 'http://localhost:3008', N = +process.argv[2] || 40000;
const login = async (username, password) => {
  const r = await fetch(BASE + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
  if (!r.ok) throw new Error(username + ' login ' + r.status);
  const sid = r.headers.get('set-cookie').match(/sid=([^;]+)/)[1];
  return async (method, url, body) => {
    const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', Cookie: 'sid=' + sid }, body: body === undefined ? undefined : JSON.stringify(body) });
    const t = await res.text(); if (!res.ok) throw new Error(url + ' -> ' + res.status + ' ' + t);
    let json; try { json = JSON.parse(t); } catch { json = t; }
    return { json, bytes: t.length };
  };
};
const time = async (label, fn, runs = 3) => {
  const ms = []; let out;
  for (let i = 0; i < runs; i++) { const t = Date.now(); out = await fn(); ms.push(Date.now() - t); }
  ms.sort((a, b) => a - b);
  console.log(`  ${label.padEnd(44)} ${String(ms[Math.floor(ms.length / 2)]).padStart(5)} ms   (fastest ${ms[0]}, slowest ${ms[ms.length - 1]})${out && out.bytes ? '   reply ' + (out.bytes / 1024).toFixed(1) + ' KB' : ''}`);
  return out;
};
const ITEMS = ['Channa samosa', 'Pani puri', 'Breakfast combo', 'Veg burger', 'Fruit salad', 'Veg masala sandwich', 'Medu vada', 'Filter coffee', 'Tea', 'Gobi pakora', 'Paneer puff', 'Sambar vada'];
const CUST = ['MK Enterprise', 'Global Tech Park Canteen', 'Sri Lakshmi Spinners', 'Murugan Textiles', 'Anna Nagar Office', 'Tidel Park Cafe', 'Guindy Works', 'OMR Tech Hub'];

(async () => {
  const admin = await login('admin', process.env.ADMIN_PW);
  const uname = 'zzload' + crypto.randomBytes(3).toString('hex'), pw = crypto.randomBytes(9).toString('base64url');
  const vid = (await admin('POST', '/api/admin/users', { company: 'ZZ Load Test', username: uname, password: pw })).json.id;
  try {
    const v = await login(uname, pw);
    const ws = (await v('GET', '/api/ws')).json; ws.settings.prefix = 'LT-'; ws.settings.gstRate = 5; await v('PUT', '/api/ws', ws);

    // N bills over the last ~13 months, 1-6 lines each, about 80% paid
    console.log(`Inserting ${N.toLocaleString('en-IN')} test bills...`);
    const t0 = Date.now(), start = Date.UTC(2025, 10, 1), BATCH = 2000;
    for (let b = 0; b < N; b += BATCH) {
      const docs = [];
      for (let k = b; k < Math.min(N, b + BATCH); k++) {
        const date = new Date(start + Math.floor(k / N * 396) * 864e5).toISOString().slice(0, 10), due = store.addDays(date, 10);
        const lines = Array.from({ length: 1 + (k % 6) }, (_, j) => ({ item: ITEMS[(k + j * 5) % ITEMS.length], count: 1 + ((k * 7 + j) % 50), cost: 20 + ((k + j * 3) % 12) * 10 }));
        const paid = k % 5 !== 0;
        const inv = { id: 'lt' + k, no: 'LT-' + (k + 1), date, dueDate: due, customerId: 'c' + (k % CUST.length), billTo: { name: CUST[k % CUST.length], address: 'Chennai', gst: '' }, shipTo: { name: CUST[k % CUST.length], address: 'Chennai', gst: '' }, lines, gstRate: 5, taxType: 'intra', discount: 0, status: paid ? 'paid' : 'unpaid', paidDate: paid ? due : '', ...(k % 9 === 0 ? { poNo: 'PO-' + (k * 13) } : {}) };
        docs.push(store.invoiceDoc(vid, inv, 10));
      }
      await store.invoices.insertMany(docs);
      process.stdout.write(`\r  ${Math.min(N, b + BATCH).toLocaleString('en-IN')} inserted`);
    }
    console.log(`\r  ${N.toLocaleString('en-IN')} bills inserted in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    await store.workspaces.bumpNextNo(vid, N + 1);
    const stats = await (await store.db()).command({ collStats: 'invoices' }).catch(() => null);
    if (stats) console.log(`  invoices collection now ${(stats.size / 1048576).toFixed(1)} MB data + ${(stats.totalIndexSize / 1048576).toFixed(1)} MB indexes (includes this test)`);

    const today = '2026-12-02';
    console.log(`\nTimings with ${N.toLocaleString('en-IN')} bills (through the app server, median of 3):`);
    await time('Log in', () => login(uname, pw));
    await time('Open business (settings, customers, items)', () => v('GET', '/api/ws'));
    let n = N + 1;
    await time('SAVE A NEW BILL', () => { n++; return v('PUT', '/api/invoices/new' + n, { invoice: { id: 'new' + n, no: 'LT-' + n, date: today, dueDate: store.addDays(today, 10), customerId: 'c1', billTo: { name: 'MK Enterprise', address: 'Chennai', gst: '' }, shipTo: { name: 'MK Enterprise', address: 'Chennai', gst: '' }, lines: [{ item: 'Tea', count: 10, cost: 20 }, { item: 'Channa samosa', count: 40, cost: 35 }], gstRate: 5, taxType: 'intra', discount: 0, status: 'unpaid', paidDate: '' } }); }, 5);
    await time('Edit an old bill (re-save)', () => v('PUT', '/api/invoices/lt123', { invoice: { id: 'lt123', no: 'LT-124', date: '2025-11-02', dueDate: '2025-11-12', customerId: 'c3', billTo: { name: 'Murugan Textiles', address: 'Chennai', gst: '' }, shipTo: { name: 'Murugan Textiles', address: 'Chennai', gst: '' }, lines: [{ item: 'Tea', count: 5, cost: 20 }], gstRate: 5, taxType: 'intra', discount: 0, status: 'paid', paidDate: '2025-11-12' } }));
    await time('Open one bill', () => v('GET', '/api/invoices/lt20000'));
    await time('Invoices list, page 1', () => v('GET', `/api/invoices?page=1&size=25&today=${today}`));
    await time('Invoices list, page 800 (far back)', () => v('GET', `/api/invoices?page=800&size=25&today=${today}`));
    await time('Invoices list, Overdue tab', () => v('GET', `/api/invoices?st=overdue&today=${today}`));
    await time('Search "tidel" (customer)', () => v('GET', `/api/invoices?q=tidel&today=${today}`));
    await time('Search a PO number', () => v('GET', `/api/invoices?q=PO-117&today=${today}`));
    await time('Mark a bill paid', () => v('POST', '/api/invoices/lt5/status', { status: 'paid', paidDate: today }));
    await time('Dashboard: This month', () => v('GET', `/api/dashboard?from=2026-12-01&to=2026-12-31&pfrom=2026-11-01&pto=2026-11-30&today=${today}`));
    await time('Dashboard: This FY', () => v('GET', `/api/dashboard?from=2026-04-01&to=2027-03-31&pfrom=2025-04-01&pto=2026-03-31&today=${today}`));
    await time('Dashboard: All time + Item x Month', () => v('GET', `/api/dashboard?from=0000-00-00&to=9999-99-99&today=${today}&matrix=1`));
    await time('Customers page totals', () => v('GET', '/api/stats/customers'));
    await time('Items page totals', () => v('GET', '/api/stats/items'));
    await time('Admin: Vendors page', () => admin('GET', '/api/admin/users'));
    const all = (await v('GET', `/api/dashboard?from=0000-00-00&to=9999-99-99&today=${today}`)).json;
    console.log(`\n  check: dashboard counts ${all.months.reduce((s, m) => s + m.n, 0).toLocaleString('en-IN')} bills in ${all.months.length} months, billed ₹${all.months.reduce((s, m) => s + m.total, 0).toLocaleString('en-IN')}`);
  } finally {
    const removed = await store.invoices.removeAll(vid);
    const d = await store.db();
    await d.collection('workspaces').deleteOne({ _id: vid }); await d.collection('users').deleteOne({ _id: vid }); await d.collection('sessions').deleteMany({ uid: vid });
    console.log(`  cleaned up: test vendor and ${removed.toLocaleString('en-IN')} test bills removed`);
  }
})().catch(e => { console.error('ERROR', e.message); process.exitCode = 1; }).finally(() => setTimeout(() => process.exit(), 300));
