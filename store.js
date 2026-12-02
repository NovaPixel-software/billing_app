// MongoDB storage for NovaBill.
// Collections (database name comes from MONGODB_URI, e.g. ".../novabill"):
//   users          one document per login (admin / vendor), password hash, profile, feature switches
//   sessions       one document per signed-in browser (hashed token), removed automatically when expired
//   settings       app-wide settings, e.g. { _id: 'brand' } for the login page
//   workspaces     one document per business: settings, customers, items (small, edited as a whole)
//   invoices       one document per bill: the full bill plus totals / month / search text for fast lists and reports
//   deleted_users  copies of removed logins (their workspace and bills are kept)
const { MongoClient } = require('mongodb');

let clientPromise = null, readyPromise = null;
function db() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set (put it in app/.env, or in the Vercel environment variables)');
  if (!clientPromise) {
    // one shared connection per server process (and per warm Vercel function)
    const client = new MongoClient(process.env.MONGODB_URI, { maxPoolSize: 10, serverSelectionTimeoutMS: 10000 });
    clientPromise = client.connect().catch(e => { clientPromise = null; throw e; });
  }
  return clientPromise.then(c => c.db());
}
const col = async name => (await db()).collection(name);

// indexes are created once per process; createIndex is a no-op when the index already exists
function ready() {
  if (!readyPromise) readyPromise = (async () => {
    const d = await db();
    await Promise.all([
      d.collection('users').createIndex({ uname: 1 }, { unique: true }),
      d.collection('sessions').createIndex({ exp: 1 }, { expireAfterSeconds: 0 }),
      d.collection('sessions').createIndex({ uid: 1 }),
      d.collection('invoices').createIndex({ uid: 1, no: 1 }, { unique: true }),
      d.collection('invoices').createIndex({ uid: 1, date: -1, no: -1 }),
      d.collection('invoices').createIndex({ uid: 1, status: 1, dueDate: 1 }),
      d.collection('invoices').createIndex({ uid: 1, customerId: 1 }),
    ]);
  })().catch(e => { readyPromise = null; throw e; });
  return readyPromise;
}

// ---------- bill maths: exactly the same as the browser (line discount, whole-bill discount, GST per line or bill rate) ----------
const pct = v => Math.min(100, Math.max(0, +v || 0));
const hasOwnGst = l => l.gst !== undefined && l.gst !== null && l.gst !== '';
function billTotals(inv) {
  let sub = 0, gst = 0, qty = 0; const lines = [];
  (inv.lines || []).forEach(l => {
    const gross = (+l.count || 0) * (+l.cost || 0), amount = gross - gross * pct(l.disc) / 100;
    const taxable = amount - amount * pct(inv.discount) / 100;
    const rate = hasOwnGst(l) ? Math.max(0, +l.gst || 0) : (+inv.gstRate || 0);
    sub += taxable; gst += taxable * rate / 100; qty += +l.count || 0;
    lines.push({ item: String(l.item || ''), qty: +l.count || 0, amt: gross }); // item reports use qty x rate, as before
  });
  return { sub, gst, total: Math.round(sub + gst), qty, lines };
}
const addDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

// the stored invoice document: the full bill (data) + fields used for lists, filters and reports
function invoiceDoc(uid, inv, dueDays) {
  const t = billTotals(inv);
  const dueDate = inv.dueDate || addDays(inv.date, dueDays);
  return {
    _id: uid + '|' + inv.id, uid, id: inv.id, no: inv.no, date: inv.date, dueDate,
    status: inv.status === 'paid' ? 'paid' : 'unpaid', paidDate: inv.status === 'paid' ? (inv.paidDate || inv.date) : '',
    customerId: inv.customerId || '', customer: (inv.billTo && inv.billTo.name) || '', month: String(inv.date).slice(0, 7),
    total: t.total, sub: t.sub, gst: t.gst, qty: t.qty, lines: t.lines,
    search: [inv.no, inv.billTo && inv.billTo.name, inv.quoteNo, inv.poNo].filter(Boolean).join(' ').toLowerCase(),
    data: { ...inv, dueDate }, updatedAt: new Date(),
  };
}

// ---------- users ----------
const userOut = u => u && (({ _id, uname, ...rest }) => ({ ...rest, id: _id }))(u);
const userIn = u => { const { id, ...rest } = u; return { ...rest, _id: id, uname: u.username.toLowerCase() }; };
const users = {
  async list() { return (await (await col('users')).find({}).sort({ createdAt: 1 }).toArray()).map(userOut); },
  async get(id) { return userOut(await (await col('users')).findOne({ _id: id })); },
  async byName(name) { return userOut(await (await col('users')).findOne({ uname: String(name).toLowerCase() })); },
  async count() { return (await col('users')).countDocuments(); },
  async insert(u) { await (await col('users')).insertOne(userIn(u)); },
  async update(id, patch) {
    const set = { ...patch }; if (set.username) set.uname = set.username.toLowerCase(); delete set.id;
    await (await col('users')).updateOne({ _id: id }, { $set: set });
  },
  async remove(id) {
    const c = await col('users'), u = await c.findOne({ _id: id }); if (!u) return;
    await (await col('deleted_users')).insertOne({ ...u, _id: id + '|' + Date.now(), userId: id, deletedAt: new Date() });
    await c.deleteOne({ _id: id });
  },
};

// ---------- sessions (token is stored hashed; MongoDB deletes expired ones by itself) ----------
const sessions = {
  async get(hash) { const s = await (await col('sessions')).findOne({ _id: hash }); return s && s.exp > new Date() ? s : null; },
  async put(hash, uid, days) { await (await col('sessions')).insertOne({ _id: hash, uid, exp: new Date(Date.now() + days * 864e5) }); },
  async remove(hash) { await (await col('sessions')).deleteOne({ _id: hash }); },
  async removeFor(uid, exceptHash) { await (await col('sessions')).deleteMany(exceptHash ? { uid, _id: { $ne: exceptHash } } : { uid }); },
};

// ---------- app settings (login page branding) ----------
const settings = {
  async brand() { const b = await (await col('settings')).findOne({ _id: 'brand' }); return { appName: (b && b.appName) || 'NovaBill', logo: (b && b.logo) || '' }; },
  async setBrand(b) { await (await col('settings')).updateOne({ _id: 'brand' }, { $set: b }, { upsert: true }); },
};

// ---------- workspaces: settings, customers, items of one business ----------
const workspaces = {
  async get(uid) { const w = await (await col('workspaces')).findOne({ _id: uid }); return w && { settings: w.settings, customers: w.customers || [], items: w.items || [] }; },
  async put(uid, parts) {
    const set = { updatedAt: new Date() };
    ['settings', 'customers', 'items'].forEach(k => { if (parts[k] !== undefined) set[k] = parts[k]; });
    await (await col('workspaces')).updateOne({ _id: uid }, { $set: set }, { upsert: true });
  },
  // the next invoice number only ever moves forward when a bill is saved
  async bumpNextNo(uid, n) { await (await col('workspaces')).updateOne({ _id: uid }, { $max: { 'settings.nextNo': n } }); },
};

// ---------- invoices ----------
const STATUS = {
  all: () => ({}),
  paid: () => ({ status: 'paid' }),
  unpaid: today => ({ status: 'unpaid', dueDate: { $gte: today } }),
  overdue: today => ({ status: 'unpaid', dueDate: { $lt: today } }),
};
const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const invoices = {
  // one page of the invoice list, newest first, plus the counts for the status tabs
  async page(uid, { page = 1, size = 25, q = '', st = 'all', today }) {
    const c = await col('invoices'), base = { uid };
    if (q) base.search = { $regex: escRe(q.toLowerCase()) };
    const filter = { ...base, ...(STATUS[st] || STATUS.all)(today) };
    const [rows, total, counts] = await Promise.all([
      c.find(filter, { projection: { _id: 0, id: 1, no: 1, date: 1, customer: 1, total: 1, status: 1, dueDate: 1, paidDate: 1 } })
        .sort({ date: -1, no: -1 }).skip((page - 1) * size).limit(size).toArray(),
      c.countDocuments(filter),
      Promise.all(Object.keys(STATUS).map(k => c.countDocuments({ ...base, ...STATUS[k](today) }))).then(n => Object.fromEntries(Object.keys(STATUS).map((k, i) => [k, n[i]]))),
    ]);
    return { rows, total, page, size, counts };
  },
  async get(uid, id) { const d = await (await col('invoices')).findOne({ _id: uid + '|' + id }); return d && d.data; },
  async exists(uid, id) { return !!(await (await col('invoices')).countDocuments({ _id: uid + '|' + id }, { limit: 1 })); },
  async save(uid, inv, dueDays) {
    const doc = invoiceDoc(uid, inv, dueDays);
    try { await (await col('invoices')).replaceOne({ _id: doc._id }, doc, { upsert: true }); }
    catch (e) { if (e && e.code === 11000) { const err = new Error('Invoice number already exists'); err.status = 400; throw err; } throw e; }
    return doc;
  },
  async remove(uid, id) { return (await (await col('invoices')).deleteOne({ _id: uid + '|' + id })).deletedCount; },
  async setStatus(uid, id, paid, paidDate) {
    const c = await col('invoices'), d = await c.findOne({ _id: uid + '|' + id }); if (!d) return null;
    const data = { ...d.data, status: paid ? 'paid' : 'unpaid', paidDate: paid ? paidDate : '' };
    await c.updateOne({ _id: d._id }, { $set: { status: data.status, paidDate: data.paidDate || '', data, updatedAt: new Date() } });
    return data;
  },
  async insertMany(docs) { if (docs.length) await (await col('invoices')).insertMany(docs, { ordered: false }); },
  async removeAll(uid) { return (await (await col('invoices')).deleteMany({ uid })).deletedCount; },
  async count(uid) { return (await col('invoices')).countDocuments({ uid }); },
};

// ---------- reports (worked out by the database) ----------
const reports = {
  // everything the dashboard needs for one period; amounts are rounded bill totals, like the screen
  async dashboard(uid, { from, to, pfrom, pto, today, matrix }) {
    const c = await col('invoices');
    const inRange = (a, b) => ({ date: { $gte: a, $lte: b } });
    const sumT = { $group: { _id: null, total: { $sum: '$total' }, gst: { $sum: '$gst' }, n: { $sum: 1 } } };
    const paidIn = (a, b) => [{ $match: { status: 'paid' } }, { $match: { $expr: { $and: [{ $gte: [{ $ifNull: [{ $cond: [{ $eq: ['$paidDate', ''] }, null, '$paidDate'] }, '$date'] }, a] }, { $lte: [{ $ifNull: [{ $cond: [{ $eq: ['$paidDate', ''] }, null, '$paidDate'] }, '$date'] }, b] }] } } }, sumT];
    const statusKey = { $cond: [{ $eq: ['$status', 'paid'] }, 'paid', { $cond: [{ $lt: ['$dueDate', today] }, 'overdue', 'unpaid'] }] };
    const slim = { _id: 0, id: 1, no: 1, date: 1, customer: 1, total: 1, status: 1, dueDate: 1, paidDate: 1 };
    const facet = {
      months: [{ $group: { _id: '$month', n: { $sum: 1 }, qty: { $sum: '$qty' }, sub: { $sum: '$sub' }, gst: { $sum: '$gst' }, total: { $sum: '$total' }, paid: { $sum: { $cond: [{ $eq: ['$status', 'paid'] }, '$total', 0] } } } }, { $sort: { _id: 1 } }],
      first: [{ $group: { _id: null, d: { $min: '$date' } } }],
      cur: [{ $match: inRange(from, to) }, sumT],
      recv: paidIn(from, to),
      unpaid: [{ $match: { status: 'unpaid' } }, { $group: { _id: null, total: { $sum: '$total' }, n: { $sum: 1 }, overdue: { $sum: { $cond: [{ $lt: ['$dueDate', today] }, '$total', 0] } }, overdueN: { $sum: { $cond: [{ $lt: ['$dueDate', today] }, 1, 0] } } } }],
      attention: [{ $match: { status: 'unpaid' } }, { $sort: { dueDate: 1, no: 1 } }, { $limit: 6 }, { $project: slim }],
      donut: [{ $match: inRange(from, to) }, { $group: { _id: statusKey, total: { $sum: '$total' }, n: { $sum: 1 } } }],
      items: [{ $match: inRange(from, to) }, { $unwind: '$lines' }, { $group: { _id: '$lines.item', qty: { $sum: '$lines.qty' }, amt: { $sum: '$lines.amt' } } }, { $sort: { amt: -1 } }],
      customers: [{ $match: inRange(from, to) }, { $group: { _id: '$customer', total: { $sum: '$total' } } }, { $sort: { total: -1 } }],
      recent: [{ $sort: { date: -1, no: -1 } }, { $limit: 6 }, { $project: slim }],
    };
    if (pfrom && pto) { facet.prev = [{ $match: inRange(pfrom, pto) }, sumT]; facet.prevRecv = paidIn(pfrom, pto); }
    if (matrix) facet.matrix = [{ $unwind: '$lines' }, { $group: { _id: { item: '$lines.item', month: '$month' }, qty: { $sum: '$lines.qty' }, amt: { $sum: '$lines.amt' } } }];
    const [r] = await c.aggregate([{ $match: { uid } }, { $facet: facet }], { allowDiskUse: true }).toArray();
    const one = a => (a && a[0]) || { total: 0, gst: 0, n: 0 };
    return {
      months: r.months.map(m => ({ month: m._id, n: m.n, qty: m.qty, sub: m.sub, gst: m.gst, total: m.total, paid: m.paid })),
      firstDate: (r.first[0] && r.first[0].d) || '',
      cur: one(r.cur), recv: one(r.recv), prev: r.prev ? one(r.prev) : null, prevRecv: r.prevRecv ? one(r.prevRecv) : null,
      unpaid: r.unpaid[0] || { total: 0, n: 0, overdue: 0, overdueN: 0 },
      attention: r.attention, recent: r.recent,
      donut: Object.fromEntries(r.donut.map(x => [x._id, { total: x.total, n: x.n }])),
      items: r.items.map(x => ({ item: x._id, qty: x.qty, amt: x.amt })),
      customers: r.customers.map(x => ({ name: x._id, total: x.total })),
      matrix: r.matrix ? r.matrix.map(x => ({ item: x._id.item, month: x._id.month, qty: x.qty, amt: x.amt })) : null,
    };
  },
  // billed total per customer (Customers page)
  async customerTotals(uid) {
    const r = await (await col('invoices')).aggregate([{ $match: { uid } }, { $group: { _id: '$customerId', total: { $sum: '$total' } } }]).toArray();
    return Object.fromEntries(r.map(x => [x._id, x.total]));
  },
  // qty sold and sales per item, all time (Items page)
  async itemTotals(uid) {
    const r = await (await col('invoices')).aggregate([{ $match: { uid } }, { $unwind: '$lines' }, { $group: { _id: '$lines.item', qty: { $sum: '$lines.qty' }, amt: { $sum: '$lines.amt' } } }]).toArray();
    return Object.fromEntries(r.map(x => [x._id, { qty: x.qty, amt: x.amt }]));
  },
  // per business: bills, billed, pending, last bill date (admin Vendors page)
  async vendorStats() {
    const r = await (await col('invoices')).aggregate([{ $group: { _id: '$uid', invoices: { $sum: 1 }, billed: { $sum: '$total' }, pending: { $sum: { $cond: [{ $eq: ['$status', 'paid'] }, 0, '$total'] } }, lastBill: { $max: '$date' } } }]).toArray();
    return Object.fromEntries(r.map(x => [x._id, { invoices: x.invoices, billed: x.billed, pending: x.pending, lastBill: x.lastBill || '' }]));
  },
  // bills, billed, received, pending per month for one business (newest first)
  async monthly(uid) {
    const r = await (await col('invoices')).aggregate([{ $match: { uid } }, { $group: { _id: '$month', bills: { $sum: 1 }, billed: { $sum: '$total' }, received: { $sum: { $cond: [{ $eq: ['$status', 'paid'] }, '$total', 0] } } } }, { $sort: { _id: -1 } }]).toArray();
    return r.filter(m => /^\d{4}-\d{2}$/.test(m._id)).map(m => ({ month: m._id, bills: m.bills, billed: m.billed, received: m.received, pending: m.billed - m.received }));
  },
};

module.exports = { db, ready, users, sessions, settings, workspaces, invoices, reports, billTotals, invoiceDoc, addDays };
