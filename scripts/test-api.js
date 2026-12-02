// End-to-end test of the NovaBill API on a running server (default http://localhost:3008).
// Uses its own temporary vendor account and removes everything it created at the end.
//   ADMIN_PW=... node scripts/test-api.js
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const envFile = path.join(__dirname, '..', '.env');
if (!process.env.MONGODB_URI && fs.existsSync(envFile)) process.loadEnvFile(envFile);
const store = require('../store');
const BASE = process.env.BASE || 'http://localhost:3008';
let failed = 0;
const ok = (cond, label) => { console.log((cond ? 'PASS ' : 'FAIL ') + label); if (!cond) failed++; };
const login = async (username, password) => {
  const r = await fetch(BASE + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
  const sid = ((r.headers.get('set-cookie') || '').match(/sid=([^;]+)/) || [])[1];
  return { status: r.status, me: r.ok ? await r.json() : null, call: async (method, url, body, ws) => {
    const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(sid ? { Cookie: 'sid=' + sid } : {}), ...(ws ? { 'X-Workspace': ws } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const t = await res.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: res.status, body: j };
  } };
};
const bill = (id, no, date, lines, extra = {}) => ({ id, no, date, dueDate: extra.dueDate || date, customerId: 'c1', billTo: { name: extra.customer || 'Test Customer', address: 'Chennai', gst: '' }, shipTo: { name: extra.customer || 'Test Customer', address: 'Chennai', gst: '' }, lines, gstRate: 5, taxType: 'intra', discount: 0, status: extra.status || 'unpaid', paidDate: extra.paidDate || '', ...extra.more });

(async () => {
  for (let i = 0; i < 20; i++) { try { await fetch(BASE + '/'); break; } catch { await new Promise(r => setTimeout(r, 500)); } }
  const admin = await login('admin', process.env.ADMIN_PW);
  ok(admin.status === 200 && admin.me.role === 'admin', 'admin logs in (password moved correctly)');
  ok((await login('admin', 'wrong-password')).status === 401, 'wrong password is refused');

  // temporary vendor
  const uname = 'zztest' + crypto.randomBytes(3).toString('hex'), pw = crypto.randomBytes(9).toString('base64url');
  let r = await admin.call('POST', '/api/admin/users', { company: 'ZZ Test Co', username: uname, password: pw, profile: { city: 'Chennai' } });
  ok(r.status === 200, 'admin creates a vendor');
  const vid = r.body.id;
  try {
    const v = await login(uname, pw);
    ok(v.status === 200 && v.me.role === 'vendor', 'new vendor logs in');
    r = await v.call('GET', '/api/ws');
    ok(r.status === 200 && r.body.settings.name === 'ZZ Test Co' && r.body.settings.nextNo === 1, 'vendor gets a fresh business (settings, no bills)');
    const ws = r.body; ws.settings.prefix = 'ZZ-'; ws.settings.gstRate = 5;
    ok((await v.call('PUT', '/api/ws', ws)).status === 200, 'vendor saves settings');

    // bills
    const b1 = bill('invA', 'ZZ-1', '2026-11-05', [{ item: 'Samosa', count: 40, cost: 35 }, { item: 'Tea', count: 20, cost: 20 }], { status: 'paid', paidDate: '2026-11-06' });
    r = await v.call('PUT', '/api/invoices/invA', { invoice: b1, customers: [{ id: 'c1', name: 'Test Customer', address: 'Chennai', gst: '' }], items: [{ id: 'i1', name: 'Samosa', rate: 35 }] });
    ok(r.status === 200 && r.body.nextNo === 2, 'save bill ZZ-1 -> next number becomes 2');
    r = await v.call('PUT', '/api/invoices/invB', { invoice: bill('invB', 'ZZ-1', '2026-11-07', [{ item: 'Tea', count: 1, cost: 20 }]) });
    ok(r.status === 400 && /already exists/.test(r.body), 'same bill number twice is refused');
    ok((await v.call('PUT', '/api/invoices/invB', { invoice: bill('invB', 'ZZ-2', '2026-11-07', [{ item: 'Tea', count: 10, cost: 20 }], { dueDate: '2026-11-08' }) })).status === 200, 'save bill ZZ-2 (unpaid, overdue)');
    ok((await v.call('PUT', '/api/invoices/invC', { invoice: bill('invC', 'ZZ-3', '2026-12-01', [{ item: 'Samosa', count: 5, cost: 35, gst: 12 }], { dueDate: '2099-01-01', customer: 'Other Co', more: { quoteNo: 'Q-77', poNo: 'PO-9' } }) })).status === 200, 'save bill ZZ-3 (own GST 12%, quote + PO)');
    r = await v.call('GET', '/api/invoices/invA');
    ok(r.status === 200 && r.body.no === 'ZZ-1' && r.body.lines.length === 2, 'open one bill');
    r = await v.call('GET', '/api/ws');
    ok(r.body.customers.length === 1 && r.body.items.length === 1 && r.body.settings.nextNo === 4, 'customers / items saved with the bill; next number 4');

    // list, pages, filters, search
    r = await v.call('GET', '/api/invoices?page=1&size=5&today=2026-12-02');
    ok(r.body.total === 3 && r.body.rows[0].no === 'ZZ-3' && r.body.counts.all === 3 && r.body.counts.paid === 1 && r.body.counts.overdue === 1 && r.body.counts.unpaid === 1, 'list: newest first, counts paid 1 / overdue 1 / unpaid 1');
    ok((await v.call('GET', '/api/invoices?st=overdue&today=2026-12-02')).body.rows.map(x => x.no).join() === 'ZZ-2', 'filter overdue');
    ok((await v.call('GET', '/api/invoices?q=po-9&today=2026-12-02')).body.rows.map(x => x.no).join() === 'ZZ-3', 'search by PO number');
    ok((await v.call('GET', '/api/invoices?q=other&today=2026-12-02')).body.rows.map(x => x.no).join() === 'ZZ-3', 'search by customer');
    const p2 = (await v.call('GET', '/api/invoices?page=2&size=5&today=2026-12-02')).body;
    ok(p2.rows.length === 0 && p2.total === 3, 'page 2 of 1 is empty');

    // totals: ZZ-1 = (1400+400)*1.05 = 1890 ; ZZ-2 = 200*1.05 = 210 ; ZZ-3 = 175*1.12 = 196
    r = await v.call('GET', '/api/dashboard?from=2026-11-01&to=2026-11-30&pfrom=2026-10-01&pto=2026-10-31&today=2026-12-02&matrix=1');
    const d = r.body;
    ok(d.cur.total === 2100 && d.cur.n === 2, 'dashboard Nov: sales 2,100 from 2 bills');
    ok(d.recv.total === 1890 && d.recv.n === 1, 'dashboard Nov: received 1,890');
    ok(d.unpaid.total === 406 && d.unpaid.overdueN === 1 && d.unpaid.overdue === 210, 'outstanding 406, overdue 210 (1 bill)');
    ok(d.months.length === 2 && d.items[0].item === 'Samosa' && d.items[0].amt === 1400, 'months and top item');
    ok(d.donut.paid.total === 1890 && d.donut.overdue.total === 210, 'collection status: paid / overdue');
    ok(d.matrix && d.matrix.length === 3, 'item x month report');
    ok(JSON.stringify(await (await v.call('GET', '/api/stats/customers')).body) === JSON.stringify({ c1: 2296 }), 'customer billed total 2,296');
    ok((await v.call('GET', '/api/stats/items')).body.Samosa.qty === 45, 'item qty sold');

    // paid / unpaid / delete
    r = await v.call('POST', '/api/invoices/invB/status', { status: 'paid', paidDate: '2026-12-02' });
    ok(r.status === 200 && r.body.status === 'paid', 'mark ZZ-2 paid');
    ok((await v.call('GET', '/api/invoices?st=paid&today=2026-12-02')).body.total === 2, 'now 2 paid');
    ok((await v.call('DELETE', '/api/invoices/invC')).status === 200 && (await v.call('GET', '/api/invoices/invC')).status === 404, 'delete a bill');

    // admin view of this vendor
    r = await admin.call('GET', '/api/admin/users');
    const row = r.body.find(u => u.id === vid);
    ok(row && row.invoices === 2 && row.billed === 2100 && row.pending === 0 && row.lastBill === '2026-11-07', 'admin list: 2 bills, billed 2,100, last bill 07-Nov');
    r = await admin.call('GET', '/api/admin/users/' + vid + '/report');
    ok(r.body.months.length === 1 && r.body.months[0].billed === 2100, 'admin monthly report');
    ok((await admin.call('GET', '/api/invoices?today=2026-12-02', undefined, vid)).body.total === 2, 'admin opens the vendor (X-Workspace)');
    ok((await v.call('GET', '/api/invoices', undefined, admin.me.id)).status === 403, 'vendor cannot open another business');
    ok((await v.call('GET', '/api/admin/users')).status === 403, 'vendor cannot open admin pages');
    ok((await admin.call('PATCH', '/api/admin/users/' + vid, { active: false })).status === 200 && (await v.call('GET', '/api/ws')).status === 401, 'disabling a vendor signs them out');
    ok((await login(uname, pw)).status === 401, 'disabled vendor cannot log in');
  } finally {
    // clean up everything this test created
    await store.invoices.removeAll(vid);
    await (await store.db()).collection('workspaces').deleteOne({ _id: vid });
    await (await store.db()).collection('users').deleteOne({ _id: vid });
    await (await store.db()).collection('sessions').deleteMany({ uid: vid });
    console.log('cleaned up test vendor and its bills');
  }
  console.log(failed ? failed + ' FAILED' : 'ALL PASSED');
  process.exitCode = failed ? 1 : 0;
})().catch(e => { console.error('ERROR', e); process.exitCode = 1; }).finally(() => setTimeout(() => process.exit(), 300));
