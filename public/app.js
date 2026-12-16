'use strict';
let db = null;
const $app = document.getElementById('app');

// ---------- helpers ----------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money0 = n => Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 });
const uid = p => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
const localIso = x => x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0');
const today = () => localIso(new Date());
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtDate = d => { if (!d) return ''; const [y, m, dd] = d.split('-'); return `${dd}-${MON[+m - 1]}-${y.slice(2)}`; };
const monthLabel = k => { const [y, m] = k.split('-'); return `${MON[+m - 1]} ${y}`; };
const addDays = (d, n) => { const x = new Date(d + 'T00:00:00'); x.setDate(x.getDate() + n); return localIso(x); };
const daysBetween = (a, b) => Math.round((new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')) / 864e5);

// Tax + discount maths. Old invoices (no per-line GST, no discounts, no tax type) work out exactly as before.
const pct = v => Math.min(100, Math.max(0, +v || 0));
const hasOwnGst = l => l.gst !== undefined && l.gst !== null && l.gst !== '';
const num = v => String(+(+v || 0).toFixed(2)); // 5 -> "5", 2.5 -> "2.5"
function lineCalc(inv, l) {
  const gross = (+l.count || 0) * (+l.cost || 0);
  const lineDisc = gross * pct(l.disc) / 100;
  const amount = gross - lineDisc; // shown in the Amount column
  const invDisc = amount * pct(inv.discount) / 100; // discount on the whole bill, spread over every line
  const taxable = amount - invDisc;
  const rate = hasOwnGst(l) ? Math.max(0, +l.gst || 0) : (+inv.gstRate || 0);
  return { gross, lineDisc, amount, invDisc, taxable, rate, tax: taxable * rate / 100 };
}
function calc(inv) {
  let gross = 0, lineDisc = 0, amount = 0, invDisc = 0, sub = 0, gst = 0; const by = {};
  inv.lines.forEach(l => {
    const c = lineCalc(inv, l);
    gross += c.gross; lineDisc += c.lineDisc; amount += c.amount; invDisc += c.invDisc; sub += c.taxable; gst += c.tax;
    const b = by[c.rate] || (by[c.rate] = { rate: c.rate, taxable: 0, tax: 0 }); b.taxable += c.taxable; b.tax += c.tax;
  });
  const inter = inv.taxType === 'inter', total = sub + gst;
  const all = Object.values(by).sort((a, b) => a.rate - b.rate), taxed = all.filter(b => b.rate > 0);
  return {
    gross, lineDisc, amount, invDisc, sub, gst, inter, igst: inter ? gst : 0, cgst: inter ? 0 : gst / 2, sgst: inter ? 0 : gst / 2,
    rates: taxed.length ? taxed : all.slice(0, 1), mixed: all.length > 1, total, rounded: Math.round(total),
  };
}
const UNITS = ['pcs', 'nos', 'kg', 'g', 'ltr', 'ml', 'box', 'pack', 'dozen', 'set', 'pair', 'mtr', 'sq.ft', 'hrs', 'days', 'month', 'job'];
const TAX_TYPES = [['intra', 'CGST + SGST', 'customer in the same state'], ['inter', 'IGST', 'customer in another state']];
// unit menu: the standard list, plus any unit this business already uses, plus "Other…" to type a new one
function pickUnit(anchor, cur, onPick) {
  const known = UNITS.concat(db.items.map(i => i.unit).filter(Boolean)).filter((u, i, a) => a.indexOf(u) === i);
  openMenu(anchor, [{ v: '', t: 'No unit' }, ...known.map(u => ({ v: u, t: u })), { v: '\u0000', t: 'Other…', s: 'type your own unit' }], cur || '', v => {
    if (v === '\u0000') { v = (prompt('Unit name (for example: roll, bag, sq.m)', '') || '').trim().slice(0, 12); if (!v) return; }
    onPick(v);
  }, { search: true });
}
const showUnit = (btn, v) => { const sp = btn.firstElementChild; sp.textContent = v || 'Select'; sp.className = v ? '' : 'muted'; };
const colOn = k => !db || !db.settings.cols || db.settings.cols[k] !== false; // optional invoice columns: hsn, unit, itemGst, disc
const stateOf = g => /^\d{2}/.test(String(g || '').trim()) ? String(g).trim().slice(0, 2) : ''; // first two digits of a GSTIN = state code
const ONE_PAGE_LINES = 25; // an invoice with up to this many lines always prints on a single A4 page
const dueDays = () => { const v = db.settings.dueDays; return v === '' || v == null || isNaN(+v) ? 10 : Math.max(0, Math.round(+v)); };
const dueOf = inv => inv.dueDate || addDays(inv.date, dueDays());
const isOverdue = inv => inv.status !== 'paid' && dueOf(inv) < today();
const statusOf = inv => inv.status === 'paid' ? 'paid' : isOverdue(inv) ? 'overdue' : 'unpaid';

const lineDates = () => !db || db.settings.lineDates !== false;
// each invoice remembers whether its lines carry a date; older invoices follow the Settings default
const invDates = inv => typeof inv.lineDates === 'boolean' ? inv.lineDates : lineDates();

// ---------- skeleton loaders: placeholder shaped like the page, shown while its data loads ----------
const SK_PAGES = ['dashboard', 'invoices', 'edit', 'view', 'customers', 'items', 'vendors'];
function skeleton(page) {
  const b = (w, h = 14, extra = '') => `<span class="sk" style="width:${w};height:${h}px${extra}"></span>`;
  const lines = (n, w = ['92%', '78%', '85%', '64%']) => Array.from({ length: n }, (_, i) => b(w[i % w.length], 12, ';margin-top:10px')).join('');
  const rows = (n, cols) => `<div class="sk-table">${Array.from({ length: n }, () => `<div class="sk-row">${cols.map(w => b(w, 14)).join('')}</div>`).join('')}</div>`;
  const card = (inner, extra = '') => `<div class="card sk-card"${extra}>${inner}</div>`;
  const title = w => `<div class="sk-h1">${b(w, 26)}</div>`;
  const fields = n => `<div class="sk-fields">${Array.from({ length: n }, () => `<div>${b('40%', 10)}${b('100%', 38, ';margin-top:8px;border-radius:10px')}</div>`).join('')}</div>`;
  const S = {
    dashboard: () => `<div class="sk-head">${b('240px', 28)}${b('150px', 36, ';border-radius:99px')}</div>
      <div class="grid kpis">${[1, 2, 3].map(() => card(b('45%', 12) + b('60%', 30, ';margin-top:12px') + b('70%', 11, ';margin-top:12px'))).join('')}</div>
      <div class="g-chart">${card(b('30%', 16) + b('100%', 220, ';margin-top:16px;border-radius:12px'))}${card(b('50%', 16) + '<span class="sk sk-donut"></span>' + lines(3))}</div>
      <div class="dcols"><div class="dcol">${card(b('35%', 16) + lines(6))}</div><div class="dcol">${card(b('40%', 16) + lines(6))}</div></div>`,
    invoices: () => title('160px') + `<div class="sk-head">${b('100%', 40, ';max-width:420px;border-radius:10px')}${b('320px', 40, ';border-radius:11px')}</div>` + card(rows(10, ['22%', '16%', '30%', '14%', '10%'])),
    view: () => `<div class="sk-head" style="justify-content:flex-start;gap:8px">${['120px', '80px', '70px', '120px', '90px'].map(w => b(w, 38, ';border-radius:99px')).join('')}</div>
      <div class="paper sk-paper"><div class="sk-head">${b('190px', 56, ';border-radius:10px')}<div style="width:40%">${lines(4, ['100%', '80%', '90%', '70%'])}</div></div>
      <div style="text-align:center;margin:18px 0">${b('160px', 20)}</div>${b('100%', 52, ';border-radius:6px')}
      <div class="sk-two">${b('100%', 96, ';border-radius:6px')}${b('100%', 96, ';border-radius:6px')}</div>${rows(5, ['6%', '40%', '12%', '12%', '16%'])}
      <div class="sk-two">${b('100%', 120, ';border-radius:6px')}${b('100%', 150, ';border-radius:6px')}</div></div>`,
    edit: () => title('200px') + card(fields(9)) + `<div class="sk-two">${card(fields(3))}${card(fields(3))}</div>` + card(rows(4, ['12%', '34%', '10%', '10%', '12%', '12%'])),
    customers: () => title('150px') + card(b('25%', 16) + fields(4)) + card(rows(6, ['24%', '24%', '22%', '14%', '8%'])),
    items: () => title('110px') + card(b('20%', 16) + fields(5)) + card(rows(8, ['26%', '18%', '10%', '10%', '12%', '10%'])),
    vendors: () => title('130px') + card(b('20%', 16) + fields(3)) + card(rows(3, ['20%', '10%', '16%', '8%', '10%', '10%', '16%'])),
  };
  return `<div class="sk-page" aria-busy="true" aria-label="Loading">${(S[page] || S.dashboard)()}</div>`;
}

// ---------- router ----------
function route() {
  if (!me || !db) return; // not signed in yet: the login screen is showing
  const h = location.hash.replace(/^#\/?/, '') || 'dashboard';
  const [page, arg] = h.split('/');
  document.querySelectorAll('#nav a').forEach(a => a.classList.toggle('on', a.getAttribute('href') === '#/' + (page === 'menu' ? 'items' : page)));
  const views = { dashboard, invoices, new: () => editor(), edit: () => editor(arg), view: () => viewInvoice(arg), customers, items, menu: itemMenu, settings, vendors };
  const key = views[page] ? page : 'dashboard';
  if (SK_PAGES.includes(key)) $app.innerHTML = skeleton(key);
  Promise.resolve().then(() => (views[page] || dashboard)()).catch(e => { if (e && e.message !== 'auth') loadError(e); });
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', route);

// ---------- dashboard ----------
const dash = { range: null, tab: 'monthly', mode: 'amt' };
const pad2 = n => String(n).padStart(2, '0');
const isoD = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const monthKeyOf = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
function compact(n) {
  n = Math.round(n);
  const f = (v, s) => v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2).replace(/\.?0+$/, '') + s;
  if (n >= 1e7) return f(n / 1e7, ' Cr');
  if (n >= 1e5) return f(n / 1e5, ' L');
  if (n >= 1e3) return f(n / 1e3, 'k');
  return String(n);
}
function niceStep(x) { const p = Math.pow(10, Math.floor(Math.log10(x))), f = x / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p; }
function dashRange(r) {
  const t = new Date(); t.setHours(0, 0, 0, 0);
  const y = t.getFullYear(), m = t.getMonth();
  const first = (yy, mm) => new Date(yy, mm, 1), last = (yy, mm) => new Date(yy, mm + 1, 0);
  const mk = (a, b, label, pa, pb, plabel) => ({ from: isoD(a), to: isoD(b), label, pfrom: pa && isoD(pa), pto: pb && isoD(pb), plabel });
  if (r === 'all') return { from: '0000-00-00', to: '9999-99-99', label: 'All time' };
  if (r === 'month') return mk(first(y, m), last(y, m), 'This month', first(y, m - 1), last(y, m - 1), 'last month');
  if (r === 'last') return mk(first(y, m - 1), last(y, m - 1), 'Last month', first(y, m - 2), last(y, m - 2), 'the month before');
  if (r === 'q3') return mk(first(y, m - 2), last(y, m), 'Last 3 months', first(y, m - 5), last(y, m - 3), 'the 3 months before');
  if (r === 'fy') { const fy = m >= 3 ? y : y - 1; return mk(new Date(fy, 3, 1), new Date(fy + 1, 2, 31), `FY ${fy}-${String(fy + 1).slice(2)}`, new Date(fy - 1, 3, 1), new Date(fy, 2, 31), 'last FY'); }
  const [yy, mm] = r.split('-').map(Number);
  return mk(first(yy, mm - 1), last(yy, mm - 1), monthLabel(r), first(yy, mm - 2), last(yy, mm - 2), monthLabel(monthKeyOf(first(yy, mm - 2))));
}

async function dashboard() {
  const here = location.hash, todayIso = isoD(new Date());
  // totals come from the server (worked out by the database), one request per period
  const ask = async range => {
    const R = dashRange(range);
    const p = new URLSearchParams({ from: R.from, to: R.to, today: todayIso });
    if (R.pfrom) { p.set('pfrom', R.pfrom); p.set('pto', R.pto); }
    if (dash.tab === 'matrix') p.set('matrix', '1');
    const r = await api('GET', '/api/dashboard?' + p);
    if (!r.ok) throw new Error(await r.text());
    return { R, d: await r.json() };
  };
  let res;
  try {
    if (dash.range === null) {
      res = await ask('month');
      dash.range = res.d.months.some(m => m.month === monthKeyOf(new Date())) ? 'month' : 'all';
      if (dash.range !== 'month') res = await ask(dash.range);
    } else res = await ask(dash.range);
  } catch (e) { if (e.message !== 'auth' && location.hash === here) loadError(e); return; }
  if (location.hash !== here) return; // the user moved to another page while this was loading
  const { R, d } = res;
  const months = d.months.map(m => m.month).reverse(); // newest first
  const sum = (a, f) => a.reduce((s, i) => s + f(i), 0);
  const stOf = i => i.status === 'paid' ? 'paid' : i.dueDate < todayIso ? 'overdue' : 'unpaid';

  // ---- KPIs ----
  const billed = d.cur.total, gst = d.cur.gst, curN = d.cur.n;
  const prevBilled = d.prev ? d.prev.total : null;
  const received = d.recv.total, recvN = d.recv.n, prevRecv = d.prevRecv ? d.prevRecv.total : null;
  const outstanding = d.unpaid.total, unpaidN = d.unpaid.n, overdueN = d.unpaid.overdueN, overdueAmt = d.unpaid.overdue;
  const delta = (a, b, invert) => {
    if (b === null || b === undefined) return '<span class="muted">&nbsp;</span>';
    if (b === 0) return a > 0 ? '<span class="delta up">▲ new</span>' : '<span class="muted">no change</span>';
    const p = (a - b) / b * 100, good = invert ? p <= 0 : p >= 0;
    return `<span class="delta ${good ? 'up' : 'down'}">${p >= 0 ? '▲' : '▼'} ${Math.abs(p).toFixed(1)}%</span> <span class="muted">vs ${esc(R.plabel)}</span>`;
  };

  // ---- trend chart (stacked: received vs pending) ----
  const small = window.innerWidth < 640;
  const firstD = d.firstDate || todayIso;
  const spanM = (new Date().getFullYear() - +firstD.slice(0, 4)) * 12 + new Date().getMonth() - (+firstD.slice(5, 7) - 1) + 1;
  const nM = small ? 6 : Math.min(12, Math.max(6, spanM));
  const endD = (dash.range === 'all' || R.to >= todayIso) ? new Date() : new Date(+R.to.slice(0, 4), +R.to.slice(5, 7) - 1, 1);
  const keys = [];
  for (let k = nM - 1; k >= 0; k--) keys.push(monthKeyOf(new Date(endD.getFullYear(), endD.getMonth() - k, 1)));
  const mIdx = Object.fromEntries(d.months.map(m => [m.month, m]));
  const byM = Object.fromEntries(keys.map(k => [k, mIdx[k] ? { paid: mIdx[k].paid, unpaid: mIdx[k].total - mIdx[k].paid, n: mIdx[k].n } : { paid: 0, unpaid: 0, n: 0 }]));
  const W = small ? 360 : 720, L = small ? 40 : 46, B = 28, T = 20, RR = 6;
  const chart = (H = small ? 230 : 250) => {
  const maxV = Math.max(1, ...keys.map(k => byM[k].paid + byM[k].unpaid));
  const step = niceStep(maxV / 4), top = step * Math.ceil(maxV / step);
  const bw = (W - L - RR) / keys.length, yy = v => T + (H - T - B) * (1 - v / top);
  const selected = k => k + '-31' >= R.from && k + '-01' <= R.to;
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Sales per month">`;
  for (let v = 0; v <= top + 1; v += step) svg += `<line x1="${L}" x2="${W - RR}" y1="${yy(v)}" y2="${yy(v)}" class="gl"/><text x="${L - 6}" y="${yy(v) + 4}" text-anchor="end" class="ax">${compact(v)}</text>`;
  keys.forEach((k, i) => {
    const dm = byM[k], x = L + i * bw + bw * 0.16, w = bw * 0.68, op = selected(k) ? 1 : 0.55, t = dm.paid + dm.unpaid;
    svg += `<g opacity="${op}"><title>${monthLabel(k)}: billed ₹${money0(t)} (received ₹${money0(dm.paid)}, pending ₹${money0(dm.unpaid)}) · ${dm.n} invoice(s)</title>`;
    if (dm.paid) svg += `<rect x="${x}" y="${yy(dm.paid)}" width="${w}" height="${yy(0) - yy(dm.paid)}" class="b-paid"/>`;
    if (dm.unpaid) svg += `<rect x="${x}" y="${yy(t)}" width="${w}" height="${yy(dm.paid) - yy(t)}" class="b-unpaid"/>`;
    if (!t) svg += `<rect x="${x}" y="${yy(0) - 2}" width="${w}" height="2" class="b-empty"/>`;
    else svg += `<text x="${x + w / 2}" y="${yy(t) - 5}" text-anchor="middle" class="vl">${compact(t)}</text>`;
    svg += `<text x="${x + w / 2}" y="${H - 9}" text-anchor="middle" class="ax">${MON[+k.slice(5) - 1]}</text></g>`;
  });
  svg += '</svg>';
  return svg; };

  // ---- collection status donut ----
  const sp = { paid: 0, unpaid: 0, overdue: 0 }, sn = { paid: 0, unpaid: 0, overdue: 0 };
  Object.entries(d.donut).forEach(([k, v]) => { if (k in sp) { sp[k] = v.total; sn[k] = v.n; } });
  const spTot = sp.paid + sp.unpaid + sp.overdue;
  let acc = 0;
  const seg = (v, c) => { const a = acc / spTot * 100, b = (acc + v) / spTot * 100; acc += v; return `${c} ${a}% ${b}%`; };
  const donut = spTot ? `conic-gradient(${seg(sp.paid, 'var(--green)')},${seg(sp.unpaid, '#e8b923')},${seg(sp.overdue, 'var(--red)')})` : 'var(--line)';
  const legend = (c, label, k) => `<div class="lg"><i style="background:${c}"></i><span>${label} <span class="muted">(${sn[k]})</span></span><b>₹${money0(sp[k])}</b></div>`;

  // ---- ranked lists ----
  const itemRows = d.items.map(x => [x.item, { qty: x.qty, amt: x.amt }]), itemTotal = sum(itemRows, r => r[1].amt) || 1;
  const custRows = d.customers.map(x => [x.name, x.total]), custTotal = sum(custRows, r => r[1]) || 1;
  const rk = (rows, max, sub, val) => rows.length ? rows.map(([n, v], i) =>
    `<div class="rk"><div class="top"><span class="nm" title="${esc(n)}"><em>${i + 1}</em>${esc(n)}</span><b>₹${money0(val(v))}</b></div><div class="tr"><i style="width:${val(v) / max * 100}%"></i></div><div class="sub">${sub(v)}</div></div>`).join('') : '<p class="muted">No sales in this period</p>';

  // ---- needs attention + recent ----
  const attn = d.attention;
  const attnHtml = attn.length ? attn.map(i => {
    const dd = daysBetween(todayIso, i.dueDate);
    const when = dd < 0 ? `<span class="red">${-dd} day${dd === -1 ? '' : 's'} overdue</span>` : dd === 0 ? '<span class="amber">due today</span>' : `<span class="muted">due in ${dd} day${dd === 1 ? '' : 's'}</span>`;
    return `<div class="li"><a href="#/view/${i.id}" class="who"><b>${esc(i.no)}</b> · ${esc(i.customer)}<small>${when}</small></a><b class="amt">₹${money0(i.total)}</b><button class="btn sm" data-paid="${i.id}">Mark paid</button></div>`;
  }).join('') + (unpaidN > 6 ? `<a class="more" href="#/invoices">View all ${unpaidN} unpaid →</a>` : '') : '<p class="muted" style="margin:6px 0 0">🎉 Nothing pending. All invoices are paid.</p>';
  const recentHtml = d.recent.length ? d.recent.map(i => `<a class="li" href="#/view/${i.id}"><span class="who"><b>${esc(i.no)}</b> · ${esc(i.customer)}<small class="muted">${fmtDate(i.date)}</small></span><b class="amt">₹${money0(i.total)}</b><span class="badge ${stOf(i)}">${stOf(i)}</span></a>`).join('') + '<a class="more" href="#/invoices">All invoices →</a>' : '<p class="muted">No invoices yet</p>';

  // ---- reports (tabs) ----
  let report = '';
  const LIMIT = 10, cut = rows => dash.all ? rows : rows.slice(0, LIMIT);
  const moreBtn = n => n > LIMIT ? `<button class="more link" id="allrows">${dash.all ? 'Show top ' + LIMIT + ' only' : 'Show all ' + n + ' items'}</button>` : '';
  if (dash.tab === 'monthly') {
    const mrows = d.months.map(m => ({ k: m.month, n: m.n, q: m.qty, sub: m.sub, gst: m.gst, total: m.total, paid: m.paid }));
    const T2 = mrows.reduce((x, m) => ({ n: x.n + m.n, q: x.q + m.q, sub: x.sub + m.sub, gst: x.gst + m.gst, total: x.total + m.total, paid: x.paid + m.paid }), { n: 0, q: 0, sub: 0, gst: 0, total: 0, paid: 0 });
    report = mrows.length ? `<div class="scroll"><table class="mon"><thead><tr><th>Month</th><th class="n">Invoices</th><th class="n">Qty</th><th class="n">Sales (before GST)</th><th class="n">GST</th><th class="n">Total billed</th><th class="n">Received</th><th class="n">Pending</th></tr></thead><tbody>
      ${mrows.slice().reverse().map(m => `<tr><td><b>${monthLabel(m.k)}</b></td><td class="n">${m.n}</td><td class="n">${money0(m.q)}</td><td class="n">₹${money(m.sub)}</td><td class="n">₹${money(m.gst)}</td><td class="n"><b>₹${money0(m.total)}</b></td><td class="n" style="color:var(--green)">₹${money0(m.paid)}</td><td class="n">₹${money0(m.total - m.paid)}</td></tr>`).join('')}
      <tr class="tf"><td>Total</td><td class="n">${T2.n}</td><td class="n">${money0(T2.q)}</td><td class="n">₹${money(T2.sub)}</td><td class="n">₹${money(T2.gst)}</td><td class="n">₹${money0(T2.total)}</td><td class="n">₹${money0(T2.paid)}</td><td class="n">₹${money0(T2.total - T2.paid)}</td></tr></tbody></table></div>` : '<p class="muted">No invoices yet</p>';
  } else if (dash.tab === 'items') {
    report = itemRows.length ? `<p class="muted" style="margin:0 0 8px">${esc(R.label)}</p><div class="scroll"><table class="itw"><thead><tr><th>#</th><th>Item</th><th class="n">Qty sold</th><th class="n">Avg rate</th><th class="n">Sales (before GST)</th><th style="width:26%">Share</th></tr></thead><tbody>
      ${cut(itemRows).map(([n, v], i) => `<tr><td class="muted">${i + 1}</td><td>${esc(n)}</td><td class="n">${money0(v.qty)}</td><td class="n">₹${money(v.amt / (v.qty || 1))}</td><td class="n"><b>₹${money0(v.amt)}</b></td><td><div class="hb" style="margin:0"><span class="tr"><i style="width:${v.amt / itemRows[0][1].amt * 100}%"></i></span><span class="am" style="width:46px">${(v.amt / itemTotal * 100).toFixed(1)}%</span></div></td></tr>`).join('')}
      <tr class="tf"><td></td><td>Total</td><td class="n">${money0(sum(itemRows, r => r[1].qty))}</td><td></td><td class="n">₹${money0(itemTotal)}</td><td></td></tr></tbody></table></div>${moreBtn(itemRows.length)}` : '<p class="muted">No sales in this period</p>';
  } else {
    const allM = [...months].reverse(), matrix = {};
    (d.matrix || []).forEach(x => { const r = matrix[x.item] || (matrix[x.item] = {}); r[x.month] = (r[x.month] || 0) + (dash.mode === 'qty' ? x.qty : x.amt); });
    const mr = Object.entries(matrix).map(([n, r]) => [n, r, Object.values(r).reduce((a, b) => a + b, 0)]).sort((a, b) => b[2] - a[2]);
    report = mr.length ? `<div class="seg" style="margin:0 0 10px"><button class="${dash.mode === 'qty' ? '' : 'on'}" data-mode="amt">Sales ₹</button><button class="${dash.mode === 'qty' ? 'on' : ''}" data-mode="qty">Quantity</button></div><div class="scroll"><table><thead><tr><th>Item</th>${allM.map(k => `<th class="n">${monthLabel(k)}</th>`).join('')}<th class="n">Total</th></tr></thead><tbody>
      ${cut(mr).map(([n, r, t]) => `<tr><td>${esc(n)}</td>${allM.map(k => `<td class="n">${r[k] ? money0(r[k]) : '<span class="muted">–</span>'}</td>`).join('')}<td class="n"><b>${money0(t)}</b></td></tr>`).join('')}</tbody></table></div>${moreBtn(mr.length)}` : '<p class="muted">No data</p>';
  }

  // ---- render ----
  const chips = [['month', 'This month'], ['last', 'Last month'], ['q3', '3 months'], ['fy', 'This FY'], ['all', 'All time']];
  const hr = new Date().getHours(), greet = hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening';
  $app.innerHTML = `
  <div class="dash-head"><div><h1 style="margin:0">${greet} 👋</h1><div class="muted">${esc(db.settings.name)} · showing <b>${esc(R.label)}</b></div></div>
    <button class="sel period" id="period" type="button"><span><i class="cal"></i>${esc((chips.find(c => c[0] === dash.range) || [0, monthLabel(dash.range)])[1])}</span></button></div>
  <div class="grid kpis">
    <div class="card kpi"><div class="l">Total sales</div><div class="v">₹${money0(billed)}</div><div class="d">${delta(billed, prevBilled)}</div><div class="s">${curN} invoice${curN === 1 ? '' : 's'} · incl. GST ₹${money0(gst)}</div></div>
    <div class="card kpi"><div class="l">Received</div><div class="v" style="color:var(--green)">₹${money0(received)}</div><div class="d">${delta(received, prevRecv)}</div><div class="s">${recvN} payment${recvN === 1 ? '' : 's'} in this period</div></div>
    <div class="card kpi ${overdueN ? 'warn' : ''}"><div class="l">Outstanding (all time)</div><div class="v" style="color:${overdueN ? 'var(--red)' : 'inherit'}">₹${money0(outstanding)}</div><div class="d">${overdueN ? `<span class="delta down">${overdueN} overdue · ₹${money0(overdueAmt)}</span>` : '<span class="delta up">Nothing overdue</span>'}</div><div class="s">${unpaidN} unpaid invoice${unpaidN === 1 ? '' : 's'}</div></div>
  </div>
  <div class="g-chart">
    <div class="card"><div class="hd2"><h2>Sales trend</h2><div class="key"><span><i class="k-paid"></i>Received</span><span><i class="k-unpaid"></i>Pending</span></div></div><div class="trend" id="trend">${chart()}</div></div>
    <div class="card"><h2>Collection status</h2><p class="muted" style="margin:-6px 0 12px;font-size:12px">Invoices in ${esc(R.label.toLowerCase())}</p>
      <div class="donut" style="background:${donut}"><b>${spTot ? Math.round(sp.paid / spTot * 100) : 0}%<small>collected</small></b></div>
      <div class="legend">${legend('var(--green)', 'Paid', 'paid')}${legend('#e8b923', 'Unpaid', 'unpaid')}${legend('var(--red)', 'Overdue', 'overdue')}</div></div>
  </div>
  <div class="dcols"><div class="dcol">
    <div class="card" id="topitems"><h2>Top items</h2>${rk(itemRows.slice(0, 10), itemRows[0] ? itemRows[0][1].amt : 1, v => `${money0(v.qty)} sold · ${(v.amt / itemTotal * 100).toFixed(1)}% of sales`, v => v.amt)}${itemRows.length > 6 ? '<button class="more link" data-tab="items">See all items →</button>' : ''}</div>
    <div class="card"><h2>⏰ Needs attention</h2>${attnHtml}</div>
  </div><div class="dcol">
    <div class="card"><h2>Recent invoices</h2>${recentHtml}</div>
    <div class="card"><h2>Top customers</h2>${rk(custRows.slice(0, 6), custRows[0] ? custRows[0][1] : 1, v => `${(v / custTotal * 100).toFixed(1)}% of billed`, v => v)}</div>
  </div></div>
  <div class="card"><div class="tabs" role="tablist">${[['monthly', 'Monthly sales'], ['items', 'Item-wise sales'], ['matrix', 'Item × Month']].map(([k, l]) => `<button class="tab ${dash.tab === k ? 'on' : ''}" data-tab="${k}">${l}</button>`).join('')}</div>${report}</div>`;

  // ---- events ----
  document.getElementById('period').onclick = e => openMenu(e.currentTarget, [...chips.map(([v, t]) => ({ v, t })), ...(months.length ? [{ head: 'Pick a month' }, ...months.map(m => ({ v: m, t: monthLabel(m) }))] : [])], dash.range, v => { dash.range = v; dashboard(); }, { right: true });
  document.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => { dash.tab = b.dataset.tab; dash.all = false; dashboard(); });
  const ar = document.getElementById('allrows'); if (ar) ar.onclick = () => { dash.all = !dash.all; dashboard(); };
  // share the four list cards between the two columns so both come out about the same height
  const cols = [...document.querySelectorAll('.dcol')];
  if (cols.length === 2 && getComputedStyle(cols[0].parentElement).gridTemplateColumns.split(' ').length > 1) {
    const cards = [...cols[0].children, ...cols[1].children];
    cards.forEach(c => c.style.flex = 'none');
    const hs = cards.map(c => c.offsetHeight + 16);
    let best = null;
    for (let m = 1; m < (1 << cards.length) - 1; m++) {
      if (!(m & 1)) continue; // Top items always stays on the left
      let a = 0, b = 0; hs.forEach((h, i) => (m >> i & 1) ? a += h : b += h);
      if (!best || Math.abs(a - b) < best.d) best = { m, d: Math.abs(a - b) };
    }
    const order = [cards[0], cards[2], cards[1], cards[3]]; // Top items, Needs attention, Recent invoices, Top customers
    order.forEach(c => cols[(best.m >> cards.indexOf(c) & 1) ? 0 : 1].appendChild(c));
    cards.forEach(c => c.style.flex = '');
  }
  // Top items: rows 7-10 only appear when they fit in the space that would otherwise stay empty
  const ti = document.getElementById('topitems');
  if (ti) {
    const extra = [...ti.querySelectorAll('.rk')].slice(6); extra.forEach(r => r.style.display = 'none');
    const grid = ti.closest('.dcols');
    if (cols.length === 2 && getComputedStyle(grid).gridTemplateColumns.split(' ').length > 1) {
      for (const r of extra) { const h0 = grid.offsetHeight; r.style.display = ''; if (grid.offsetHeight > h0 + 1) { r.style.display = 'none'; break; } }
    }
  }
  // let the chart grow to the height of the Collection card next to it
  const tr = document.getElementById('trend');
  if (tr && !small && getComputedStyle(tr.parentElement.parentElement).gridTemplateColumns.split(' ').length > 1) {
    tr.innerHTML = ''; const h = tr.clientHeight, w = tr.clientWidth;
    tr.innerHTML = chart(h > 150 && w ? Math.round(Math.min(420, Math.max(250, W * h / w))) : 250);
  }
  document.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => { dash.mode = b.dataset.mode; dashboard(); });
  document.querySelectorAll('[data-paid]').forEach(b => b.onclick = async () => {
    b.disabled = true;
    const r = await api('POST', '/api/invoices/' + encodeURIComponent(b.dataset.paid) + '/status', { status: 'paid', paidDate: todayIso });
    if (!r.ok) { b.disabled = false; return alert('Could not mark as paid: ' + await r.text()); }
    dashboard();
  });
  if (!d.months.length) $app.insertAdjacentHTML('afterbegin', `<div class="card" style="border-left:6px solid var(--brand-d)"><h2>Welcome 👋</h2><p style="margin:0 0 10px">Get started in 3 steps:</p><ol style="margin:0 0 12px;padding-left:20px"><li>Fill your company details, logo and bank info in <a href="#/settings"><b>Settings</b></a></li><li>Add what you sell in <a href="#/items"><b>Items</b></a></li><li>Create your first bill with <a href="#/new"><b>+ New invoice</b></a></li></ol></div>`);
}

// ---------- generic dropdown menu ----------
let _menu = null;
function closeMenu() {
  if (!_menu) return; const m = _menu; _menu = null; m.el.remove(); m.anchor.classList.remove('open');
  document.removeEventListener('mousedown', m.out, true); document.removeEventListener('keydown', m.key, true);
  removeEventListener('resize', m.pos); removeEventListener('scroll', m.scr, true);
}
function openMenu(anchor, items, cur, onPick, opts = {}) {
  const again = _menu && _menu.anchor === anchor; closeMenu(); if (again) return;
  const el = document.createElement('div'); el.className = 'ddp menu';
  el.innerHTML = (opts.search ? '<input class="ddq" placeholder="Search" autocomplete="off">' : '') + '<div class="ddl"></div>';
  document.body.appendChild(el); anchor.classList.add('open');
  const list = el.querySelector('.ddl'), q = el.querySelector('.ddq');
  let shown = [], idx = -1;
  const render = () => {
    const t = q ? q.value.trim().toLowerCase() : '';
    shown = items.filter(i => i.head ? !t : !t || (i.t + ' ' + (i.s || '')).toLowerCase().includes(t));
    idx = shown.findIndex(i => i.v === cur && !i.head);
    list.innerHTML = shown.map((i, k) => i.head ? `<div class="ddh">${esc(i.head)}</div>` : `<div class="ddi${i.v === cur ? ' cur' : ''}${k === idx ? ' on' : ''}" data-k="${k}"><div><b>${esc(i.t)}</b>${i.s ? `<small>${esc(i.s)}</small>` : ''}</div>${i.v === cur ? '<span>✓</span>' : ''}</div>`).join('') || '<div class="ddn">Nothing found</div>';
    const on = list.querySelector('.on'); if (on) on.scrollIntoView({ block: 'nearest' });
  };
  const pos = () => {
    const r = anchor.getBoundingClientRect(), w = Math.max(r.width, 240), left = Math.min(Math.max(8, opts.right ? r.right - w : r.left), innerWidth - w - 8);
    const below = innerHeight - r.bottom, up = below < 260 && r.top > below;
    el.style.left = left + 'px'; el.style.width = w + 'px'; el.style.maxHeight = Math.max(160, Math.min(380, (up ? r.top : below) - 14)) + 'px';
    if (up) { el.style.top = 'auto'; el.style.bottom = (innerHeight - r.top + 4) + 'px'; } else { el.style.bottom = 'auto'; el.style.top = (r.bottom + 4) + 'px'; }
  };
  const move = d => {
    const ks = shown.map((i, k) => i.head ? -1 : k).filter(k => k >= 0); if (!ks.length) return;
    const p = ks.indexOf(idx); idx = ks[(p + d + ks.length) % ks.length];
    list.querySelectorAll('.ddi').forEach(n => n.classList.toggle('on', +n.dataset.k === idx));
    const on = list.querySelector('.on'); if (on) on.scrollIntoView({ block: 'nearest' });
  };
  const pick = k => { const it = shown[k]; if (!it || it.head) return; closeMenu(); onPick(it.v); };
  const m = _menu = {
    el, anchor, pos,
    out: e => { if (!el.contains(e.target) && !anchor.contains(e.target)) closeMenu(); },
    key: e => {
      if (e.key === 'Escape') { closeMenu(); anchor.focus(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
      else if (e.key === 'Enter' && idx >= 0) { e.preventDefault(); pick(idx); }
    },
    scr: e => { if (!el.contains(e.target)) pos(); },
  };
  list.onmousedown = e => { e.preventDefault(); const n = e.target.closest('.ddi'); if (n) pick(+n.dataset.k); };
  if (q) q.oninput = render;
  document.addEventListener('mousedown', m.out, true); document.addEventListener('keydown', m.key, true);
  addEventListener('resize', pos); addEventListener('scroll', m.scr, true);
  render(); pos(); if (q && !matchMedia('(pointer:coarse)').matches) q.focus();
}
addEventListener('hashchange', closeMenu);

// ---------- invoice list ----------
async function invoices() {
  const here = location.hash, PAGE = 25;
  let q = '', st = 'all', page = 1, seq = 0, timer = null;
  $app.innerHTML = `<h1>Invoices</h1><div class="toolbar"><input id="q" placeholder="Search invoice no., customer, quote or PO no." autocomplete="off">
    <div class="seg" id="st">${[['all', 'All'], ['unpaid', 'Unpaid'], ['overdue', 'Overdue'], ['paid', 'Paid']].map(([k, l]) => `<button class="${k === 'all' ? 'on' : ''}" data-st="${k}">${l}<em data-cnt="${k}">…</em></button>`).join('')}</div></div>
    <div class="card"><table class="inv"><tr><th>Invoice</th><th>Date</th><th>Customer</th><th class="n">Total</th><th>Status</th></tr><tbody id="rows"><tr><td colspan="5" class="muted">Loading…</td></tr></tbody></table>
    <div class="pager" id="pager"></div></div>`;
  const draw = async () => {
    const mine = ++seq, now = today();
    let d;
    try {
      const r = await api('GET', '/api/invoices?' + new URLSearchParams({ page, size: PAGE, st, q, today: now }));
      if (!r.ok) throw new Error(await r.text());
      d = await r.json();
    } catch (e) {
      if (e.message !== 'auth' && mine === seq && location.hash === here) document.getElementById('rows').innerHTML = `<tr><td colspan="5" class="err">Could not load invoices: ${esc(e.message)}</td></tr>`;
      return;
    }
    if (mine !== seq || location.hash !== here) return; // a newer search / page, or another screen
    const pages = Math.max(1, Math.ceil(d.total / PAGE));
    if (page > pages) { page = pages; return draw(); }
    const stOf = i => i.status === 'paid' ? 'paid' : i.dueDate < now ? 'overdue' : 'unpaid';
    document.getElementById('rows').innerHTML = d.rows.map(i => `<tr class="click" onclick="location.hash='#/view/${encodeURIComponent(i.id)}'"><td>${esc(i.no)}<small class="dt">${fmtDate(i.date)}</small></td><td style="white-space:nowrap">${fmtDate(i.date)}</td><td>${esc(i.customer)}</td><td class="n">₹${money0(i.total)}</td><td><span class="badge ${stOf(i)}">${stOf(i)}</span></td></tr>`).join('') || '<tr><td colspan="5" class="muted">No invoices</td></tr>';
    document.querySelectorAll('[data-cnt]').forEach(e => { e.textContent = d.counts[e.dataset.cnt]; });
    const from = (page - 1) * PAGE + 1, to = Math.min(d.total, page * PAGE);
    document.getElementById('pager').innerHTML = d.total > PAGE ? `<span class="muted">${from}–${to} of ${d.total}</span><span class="pg"><button class="btn sm" data-pg="-1" ${page <= 1 ? 'disabled' : ''}>← Previous</button><span>Page ${page} of ${pages}</span><button class="btn sm" data-pg="1" ${page >= pages ? 'disabled' : ''}>Next →</button></span>`
      : (d.total ? `<span class="muted">${d.total} invoice${d.total === 1 ? '' : 's'}</span>` : '');
    document.querySelectorAll('[data-pg]').forEach(b => b.onclick = () => { page += +b.dataset.pg; draw(); window.scrollTo(0, 0); });
  };
  document.getElementById('q').oninput = e => { q = e.target.value.trim(); page = 1; clearTimeout(timer); timer = setTimeout(draw, 250); };
  document.querySelectorAll('#st [data-st]').forEach(b => b.onclick = () => { st = b.dataset.st; page = 1; document.querySelectorAll('#st button').forEach(x => x.classList.toggle('on', x === b)); draw(); });
  draw();
}

// ---------- invoice editor ----------
async function editor(id) {
  const here = location.hash;
  let existing = null;
  if (id) {
    const r = await api('GET', '/api/invoices/' + encodeURIComponent(id));
    if (r.status === 404) { location.hash = '#/invoices'; return; }
    if (!r.ok) throw new Error(await r.text());
    existing = await r.json();
    if (location.hash !== here) return;
  }
  const s = db.settings;
  const blank = { name: '', address: '', gst: '' };
  const newLine = d => ({ date: d || today(), item: '', hsn: '', count: 1, unit: '', cost: 0, disc: '', gst: '' });
  const inv = existing ? JSON.parse(JSON.stringify(existing)) : {
    id: uid('inv'), no: s.prefix + s.nextNo, date: today(), customerId: '', billTo: { ...blank }, shipTo: { ...blank },
    dueDate: addDays(today(), dueDays()), lines: [newLine()], gstRate: s.gstRate, taxType: 'intra', discount: 0, status: 'unpaid', paidDate: '',
  };
  if (!inv.taxType) inv.taxType = 'intra';
  if (!inv.dueDate) inv.dueDate = dueOf(inv);
  const dueHint = () => { const n = daysBetween(inv.date, inv.dueDate); return n === 0 ? 'same day' : n === 1 ? '1 day' : n > 0 ? n + ' days' : 'before invoice date!'; };
  let sameShip = JSON.stringify(inv.billTo) === JSON.stringify(inv.shipTo);
  // a column shows when it is switched on in Settings, or when this invoice already uses it
  inv.lineDates = invDates(inv);
  const H = colOn('hsn') || inv.lines.some(l => l.hsn), U = colOn('unit') || inv.lines.some(l => l.unit);
  const G = colOn('itemGst') || inv.lines.some(hasOwnGst), D = colOn('disc') || inv.lines.some(l => +l.disc) || +inv.discount > 0;
  // other state than ours -> IGST, same state -> CGST + SGST (only when both GST numbers are known)
  const autoTax = () => { const a = stateOf(s.gst), b = stateOf(inv.billTo.gst); if (a && b) inv.taxType = a === b ? 'intra' : 'inter'; };
  const showTax = () => { const b = document.getElementById('taxType'); if (b) { b.dataset.v = inv.taxType; b.firstElementChild.textContent = (TAX_TYPES.find(t => t[0] === inv.taxType) || TAX_TYPES[0])[1]; } };
  const applyItem = (l, it) => { l.cost = it.rate; l.hsn = it.hsn || ''; l.unit = it.unit || ''; l.gst = hasOwnGst(it) ? it.gst : ''; };
  const fillRow = (tr, l) => { ['cost', 'hsn', 'gst'].forEach(f => { const e = tr.querySelector(`[data-l$=".${f}"]`); if (e) e.value = l[f] ?? ''; }); const ub = tr.querySelector('[data-lu]'); if (ub) showUnit(ub, l.unit); };

  const party = (k, title) => `<div class="card" style="flex:1;min-width:260px"><h2>${title}</h2>
    <div class="field"><label>Name</label><input data-p="${k}.name" value="${esc(inv[k].name)}" placeholder="Enter name"></div>
    <div class="field"><label>Address</label><textarea data-p="${k}.address" placeholder="Enter address">${esc(inv[k].address)}</textarea></div>
    <div class="field"><label>GST No.</label><input data-p="${k}.gst" value="${esc(inv[k].gst)}" placeholder="Enter GST No. (optional)"></div>
    ${k === 'billTo' ? `<div class="row tight" style="gap:12px"><div class="field"><label>Phone <span class="muted" style="font-weight:400">(optional)</span></label><input type="tel" data-p="${k}.phone" value="${esc(inv[k].phone || '')}" placeholder="Enter phone no."></div><div class="field"><label>Email <span class="muted" style="font-weight:400">(optional)</span></label><input type="email" data-p="${k}.email" value="${esc(inv[k].email || '')}" placeholder="Enter email"></div></div>` : ''}</div>`;

  const draw = () => {
    const LD = inv.lineDates;
    $app.innerHTML = `<h1>${existing ? 'Edit invoice ' + esc(inv.no) : 'New invoice'}</h1>
    <div class="card"><div class="row top6">
      <div class="field"><label>Invoice No.</label><input id="no" value="${esc(inv.no)}" placeholder="Enter invoice no."></div>
      <div class="field"><label>Date</label><input id="date" type="date" value="${inv.date}"></div>
      <div class="field"><label>Due date <span class="muted" id="duehint" style="font-weight:400">· ${dueHint()}</span></label><input id="due" type="date" value="${inv.dueDate}"></div>
      <div class="field"><label>Customer (autofill)</label><button class="sel" id="cust" type="button"><span>${esc((db.customers.find(c => c.id === inv.customerId) || {}).name || 'Select customer')}</span></button></div>
      <div class="field"><label>GST % (${G ? 'default for items' : 'total'})</label><input id="gstRate" type="number" step="0.01" min="0" value="${inv.gstRate}" placeholder="0"></div>
      <div class="field"><label>Tax type</label><button type="button" class="sel" id="taxType"><span></span></button></div>
      ${feat('quotepo') ? `<div class="field"><label>Quote No. <span class="muted" style="font-weight:400">(optional)</span></label><input id="quoteNo" value="${esc(inv.quoteNo || '')}" placeholder="Enter quote no."></div>
      <div class="field"><label>PO No. <span class="muted" style="font-weight:400">(optional)</span></label><input id="poNo" value="${esc(inv.poNo || '')}" placeholder="Customer's purchase order no."></div>
      <div class="field"><label>PO date <span class="muted" style="font-weight:400">(optional)</span></label><input id="poDate" type="date" value="${esc(inv.poDate || '')}"></div>` : ''}</div></div>
    <div class="row" style="align-items:stretch">${party('billTo', 'Bill To')}${sameShip ? '' : party('shipTo', 'Ship To')}</div>
    <div class="opts"><label><input type="checkbox" id="same" ${sameShip ? 'checked' : ''}> Ship To same as Bill To</label>
      <label><input type="checkbox" id="lnd" ${LD ? 'checked' : ''}> Show date on each item</label></div>
    <div class="card">
      <table class="stack lines2"><thead><tr><th style="width:34px" aria-label="Move"></th>${LD ? '<th style="width:132px">Date</th>' : ''}<th>Item</th>${H ? '<th style="width:98px">HSN/SAC</th>' : ''}<th class="n" style="width:70px">Qty</th>${U ? '<th style="width:88px">Unit</th>' : ''}<th class="n" style="width:92px">Rate (₹)</th>${D ? '<th class="n" style="width:70px">Disc %</th>' : ''}${G ? '<th class="n" style="width:92px">GST %</th>' : ''}<th class="n" style="width:100px">Amount</th><th style="width:40px"></th></tr></thead><tbody>
      ${inv.lines.map((l, i) => `<tr><td data-k="Move" class="c-drag"><button type="button" class="drag" data-drag="${i}" title="Drag to move this line (or press ↑ ↓)" aria-label="Move line ${i + 1}">⋮⋮</button></td>${LD ? `<td data-k="Date"><input type="date" data-l="${i}.date" value="${l.date || ''}"></td>` : ''}
        <td data-k="Item" class="c-item"><input class="itemin" autocomplete="off" placeholder="Select or enter item" data-l="${i}.item" value="${esc(l.item)}"></td>
        ${H ? `<td data-k="HSN/SAC"><input data-l="${i}.hsn" value="${esc(l.hsn || '')}" placeholder="Optional"></td>` : ''}
        <td data-k="Qty"><input type="number" class="n" step="any" data-l="${i}.count" value="${l.count}" placeholder="0"></td>
        ${U ? `<td data-k="Unit"><button type="button" class="sel" data-lu="${i}"><span${l.unit ? '' : ' class="muted"'}>${esc(l.unit || 'Select')}</span></button></td>` : ''}
        <td data-k="Rate (₹)"><input type="number" class="n" step="0.01" data-l="${i}.cost" value="${l.cost}" placeholder="0"></td>
        ${D ? `<td data-k="Disc %"><input type="number" class="n" step="0.01" min="0" max="100" data-l="${i}.disc" value="${+l.disc || ''}" placeholder="0"></td>` : ''}
        ${G ? `<td data-k="GST %"><input type="number" class="n" step="0.01" min="0" data-l="${i}.gst" value="${hasOwnGst(l) ? l.gst : ''}" placeholder="Optional"></td>` : ''}
        <td data-k="Amount" class="n c-amt" id="lt${i}">${money(lineCalc(inv, l).amount)}</td>
        <td class="c-del"><button class="btn sm danger" data-del="${i}" title="Remove this line">✕</button></td></tr>`).join('')}</tbody></table>
      <div class="row" style="align-items:flex-end;margin:10px 0">
        <div style="flex:1"><button class="btn" id="add">+ Add line</button><span class="muted" id="lncount" style="font-size:12.5px;margin-left:10px"></span></div>
        ${D ? `<div class="field" style="flex:0 0 210px;margin:0"><label>Discount on whole bill (%)</label><input id="disc" type="number" class="n" step="0.01" min="0" max="100" value="${+inv.discount || ''}" placeholder="0"></div>` : ''}</div>
      <div class="totals" id="totals"></div></div>
    <div class="actions"><button class="btn primary" id="save">Save invoice</button><a class="btn" href="#/invoices">Cancel</a></div>`;
    bind(); totals();
  };
  const totals = () => {
    const c = calc(inv), row = (a, b, cls) => `<div${cls ? ` class="${cls}"` : ''}><span>${a}</span><span>${b}</span></div>`;
    const less = c.lineDisc || c.invDisc;
    let h = '';
    if (less) h += row('Gross amount', '₹' + money(c.gross));
    if (c.lineDisc) h += row('Item discounts', '− ₹' + money(c.lineDisc));
    if (c.invDisc) h += row(`Discount @ ${num(inv.discount)}%`, '− ₹' + money(c.invDisc));
    h += row(less ? 'Taxable value' : 'Sub-total', '₹' + money(c.sub));
    c.rates.forEach(b => {
      if (c.inter) h += row(`IGST @ ${num(b.rate)}%`, '₹' + money(b.tax));
      else h += row(`CGST @ ${num(b.rate / 2)}%`, '₹' + money(b.tax / 2)) + row(`SGST @ ${num(b.rate / 2)}%`, '₹' + money(b.tax / 2));
    });
    h += row('Total inc GST', '₹' + money(c.total)) + row('Invoice total', '₹' + money0(c.rounded), 'big');
    document.getElementById('totals').innerHTML = h;
    inv.lines.forEach((l, i) => { const e = document.getElementById('lt' + i); if (e) e.textContent = money(lineCalc(inv, l).amount); });
    const n = inv.lines.length, lc = document.getElementById('lncount');
    if (lc) lc.textContent = n <= ONE_PAGE_LINES ? `${n} of ${ONE_PAGE_LINES} lines · prints on one page` : `${n} lines · more than ${ONE_PAGE_LINES}, so it prints on more than one page`;
  };
  const bind = () => {
    const $ = s => document.getElementById(s);
    $('no').oninput = e => inv.no = e.target.value;
    ['quoteNo', 'poNo', 'poDate'].forEach(k => { const el = $(k); if (el) el.oninput = e => { inv[k] = e.target.value; }; });
    // moving the invoice date keeps the same number of days to the due date
    $('date').oninput = e => { const gap = daysBetween(inv.date, inv.dueDate); inv.date = e.target.value; if (inv.date) { inv.dueDate = addDays(inv.date, isNaN(gap) ? dueDays() : gap); $('due').value = inv.dueDate; } $('duehint').textContent = '· ' + dueHint(); };
    $('due').oninput = e => { inv.dueDate = e.target.value; $('duehint').textContent = inv.dueDate ? '· ' + dueHint() : ''; };
    $('gstRate').oninput = e => { inv.gstRate = +e.target.value; totals(); };
    showTax();
    $('taxType').onclick = e => openMenu(e.currentTarget, TAX_TYPES.map(([v, t, d]) => ({ v, t, s: d })), inv.taxType, v => { inv.taxType = v; showTax(); totals(); });
    document.querySelectorAll('[data-lu]').forEach(b => b.onclick = () => pickUnit(b, inv.lines[+b.dataset.lu].unit, v => { inv.lines[+b.dataset.lu].unit = v; showUnit(b, v); }));
    if ($('disc')) $('disc').oninput = e => { inv.discount = e.target.value; totals(); };
    $('cust').onclick = e => openMenu(e.currentTarget, db.customers.map(c => ({ v: c.id, t: c.name, s: (c.address || '').split('\n')[0] })), inv.customerId, v => {
      const c = db.customers.find(x => x.id === v); inv.customerId = v;
      if (c) { inv.billTo = { name: c.name, address: c.address, gst: c.gst, phone: c.phone || '', email: c.email || '' }; inv.shipTo = { ...inv.billTo, address: c.shipAddress || c.address }; sameShip = !c.shipAddress || c.shipAddress === c.address; autoTax(); draw(); }
    }, { search: db.customers.length > 6 });
    $('lnd').onchange = e => { inv.lineDates = e.target.checked; if (inv.lineDates) inv.lines.forEach(l => { if (!l.date) l.date = inv.date; }); draw(); };
    $('same').onchange = e => { sameShip = e.target.checked; if (sameShip) inv.shipTo = { ...inv.billTo }; draw(); };
    document.querySelectorAll('[data-p]').forEach(el => el.oninput = () => {
      const [k, f] = el.dataset.p.split('.'); inv[k][f] = el.value; if (sameShip && k === 'billTo') inv.shipTo[f] = el.value;
      if (k === 'billTo' && f === 'gst') { autoTax(); showTax(); totals(); }
    });
    document.querySelectorAll('[data-l]').forEach(el => el.oninput = () => {
      const [i, f] = el.dataset.l.split('.'); const l = inv.lines[+i]; l[f] = el.value;
      if (f === 'item') { const it = db.items.find(x => x.name === el.value); if (it) { applyItem(l, it); fillRow(el.closest('tr'), l); } }
      totals();
    });
    // custom item dropdown (searchable, shows details + rate)
    document.querySelectorAll('.ddp').forEach(n => n.remove());
    const dd = document.createElement('div'); dd.className = 'ddp'; dd.hidden = true; document.body.appendChild(dd);
    let ddInp = null, ddIdx = -1, ddList = [];
    const ddClose = () => { dd.hidden = true; ddInp = null; };
    const ddPlace = () => {
      if (!ddInp) return; const r = ddInp.getBoundingClientRect();
      const w = Math.max(r.width, 280), left = Math.min(Math.max(8, r.left), innerWidth - w - 8);
      const below = innerHeight - r.bottom, up = below < 220 && r.top > below;
      dd.style.left = left + 'px'; dd.style.width = w + 'px';
      dd.style.maxHeight = Math.max(140, Math.min(300, (up ? r.top : below) - 14)) + 'px';
      if (up) { dd.style.top = 'auto'; dd.style.bottom = (innerHeight - r.top + 4) + 'px'; } else { dd.style.bottom = 'auto'; dd.style.top = (r.bottom + 4) + 'px'; }
    };
    const ddPick = it => {
      const tr = ddInp.closest('tr'), i = +ddInp.dataset.l.split('.')[0], l = inv.lines[i];
      l.item = it.name; applyItem(l, it); ddInp.value = it.name; fillRow(tr, l);
      totals(); ddClose(); const q = tr.querySelector('[data-l$=".count"]'); if (q) { q.focus(); q.select(); }
    };
    const ddShow = inp => {
      ddInp = inp; const q = inp.value.trim().toLowerCase();
      ddList = db.items.filter(it => !q || (it.name + ' ' + (it.details || '') + ' ' + (it.hsn || '')).toLowerCase().includes(q)).slice(0, 60);
      ddIdx = ddList.findIndex(it => it.name.toLowerCase() === q);
      const exact = db.items.some(it => it.name.toLowerCase() === q);
      dd.innerHTML = (ddList.length ? ddList.map((it, k) => `<div class="ddi${k === ddIdx ? ' on' : ''}" data-k="${k}"><div><b>${esc(it.name)}</b>${it.details ? `<small>${esc(it.details)}</small>` : ''}</div><span>₹${money(it.rate)}${it.unit ? ' / ' + esc(it.unit) : ''}</span></div>`).join('') : '<div class="ddn">No matching item</div>')
        + (q && !exact ? `<div class="ddn add">＋ “${esc(inp.value.trim())}” will be saved as a new item</div>` : '');
      dd.hidden = false; ddPlace();
      const on = dd.querySelector('.on'); if (on) on.scrollIntoView({ block: 'nearest' });
    };
    const ddMove = d => { if (!ddList.length) return; ddIdx = (ddIdx + d + ddList.length) % ddList.length; dd.querySelectorAll('.ddi').forEach((n, k) => n.classList.toggle('on', k === ddIdx)); const on = dd.querySelector('.on'); if (on) on.scrollIntoView({ block: 'nearest' }); };
    dd.onmousedown = e => { e.preventDefault(); const n = e.target.closest('.ddi'); if (n && ddInp) ddPick(ddList[+n.dataset.k]); };
    document.querySelectorAll('.itemin').forEach(inp => {
      inp.addEventListener('focus', () => ddShow(inp));
      inp.addEventListener('click', () => { if (dd.hidden || ddInp !== inp) ddShow(inp); });
      inp.addEventListener('input', () => ddShow(inp));
      inp.addEventListener('blur', () => setTimeout(() => { if (ddInp === inp) ddClose(); }, 120));
      inp.addEventListener('keydown', e => {
        if (e.key === 'ArrowDown') { e.preventDefault(); if (dd.hidden) ddShow(inp); else ddMove(1); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); ddMove(-1); }
        else if (e.key === 'Enter' && !dd.hidden && ddIdx >= 0 && ddList[ddIdx]) { e.preventDefault(); ddPick(ddList[ddIdx]); }
        else if (e.key === 'Escape' || e.key === 'Tab') ddClose();
      });
    });
    addEventListener('scroll', () => ddPlace(), true); addEventListener('resize', () => ddPlace());
    document.querySelectorAll('[data-del]').forEach(b => b.onclick = () => { inv.lines.splice(+b.dataset.del, 1); draw(); });
    // drag a line by its handle to put it anywhere in the list (mouse or touch); ↑ / ↓ on the handle moves it too
    const moveLine = (from, to) => {
      if (to < 0 || to >= inv.lines.length || from === to) return;
      const [l] = inv.lines.splice(from, 1); inv.lines.splice(to, 0, l); draw();
      const h = document.querySelector(`[data-drag="${to}"]`); if (h) h.focus();
    };
    document.querySelectorAll('[data-drag]').forEach(h => {
      h.onkeydown = e => {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
        e.preventDefault(); const i = +h.dataset.drag; moveLine(i, i + (e.key === 'ArrowUp' ? -1 : 1));
      };
      h.onpointerdown = e => {
        if (e.button !== 0 || inv.lines.length < 2) return;
        e.preventDefault();
        const rows = [...h.closest('tbody').rows], from = +h.dataset.drag;
        let to = from;
        h.setPointerCapture(e.pointerId);
        rows[from].classList.add('dragging'); document.body.classList.add('dragging-line');
        const mark = () => rows.forEach((r, k) => { r.classList.toggle('drop-above', to < from && k === to); r.classList.toggle('drop-below', to > from && k === to); });
        h.onpointermove = ev => {
          // new place = how many of the other rows are above the pointer
          to = rows.reduce((n, r, k) => { if (k === from) return n; const b = r.getBoundingClientRect(); return n + (ev.clientY > b.top + b.height / 2 ? 1 : 0); }, 0);
          mark();
          if (ev.clientY < 70) scrollBy(0, -12); else if (ev.clientY > innerHeight - 70) scrollBy(0, 12); // keep scrolling near the edges
        };
        const end = drop => {
          h.onpointermove = h.onpointerup = h.onpointercancel = null;
          rows.forEach(r => r.classList.remove('dragging', 'drop-above', 'drop-below')); document.body.classList.remove('dragging-line');
          if (drop) moveLine(from, to);
        };
        h.onpointerup = () => end(true);
        h.onpointercancel = () => end(false);
      };
    });
    $('add').onclick = () => { const last = inv.lines[inv.lines.length - 1]; inv.lines.push(newLine(last ? last.date : today())); draw(); };
    $('save').onclick = async () => {
      if (!inv.billTo.name.trim()) return alert('Bill To name is required');
      if (!inv.date) return alert('Enter the invoice date');
      if (!inv.dueDate) inv.dueDate = addDays(inv.date, dueDays());
      if (inv.dueDate < inv.date) return alert('Due date cannot be before the invoice date');
      inv.lines = inv.lines.filter(l => l.item.trim());
      if (!inv.lines.length) return alert('Add at least one item');
      if (sameShip) inv.shipTo = { ...inv.billTo };
      // optional Quote / PO details: keep only when filled in
      ['quoteNo', 'poNo', 'poDate'].forEach(k => { inv[k] = String(inv[k] || '').trim(); if (!inv[k]) delete inv[k]; });
      inv.discount = pct(inv.discount);
      inv.lines.forEach(l => {
        l.count = +l.count; l.cost = +l.cost;
        l.disc = pct(l.disc); if (!l.disc) delete l.disc;
        if (hasOwnGst(l)) l.gst = Math.max(0, +l.gst || 0); else delete l.gst;
        l.hsn = String(l.hsn || '').trim(); if (!l.hsn) delete l.hsn;
        l.unit = String(l.unit || '').trim(); if (!l.unit) delete l.unit;
      });
      // remember new customers / items / rates
      let c = db.customers.find(x => x.name.toLowerCase() === inv.billTo.name.trim().toLowerCase());
      ['phone', 'email'].forEach(f => { inv.billTo[f] = String(inv.billTo[f] || '').trim(); if (!inv.billTo[f]) delete inv.billTo[f]; });
      if (inv.billTo.phone && !phoneOk(inv.billTo.phone)) return alert('Please check the phone number in Bill To');
      if (inv.billTo.email && !emailOk(inv.billTo.email)) return alert('Please check the email address in Bill To');
      if (!c) { c = { id: uid('c'), ...inv.billTo, shipAddress: inv.shipTo.address && inv.shipTo.address !== inv.billTo.address ? inv.shipTo.address : '' }; db.customers.push(c); }
      else ['phone', 'email'].forEach(f => { if (inv.billTo[f] && !c[f]) c[f] = inv.billTo[f]; }); // remember a newly typed phone / email for next time
      if (sameShip) inv.shipTo = { ...inv.billTo };
      inv.customerId = c.id;
      inv.lines.forEach(l => { const it = db.items.find(x => x.name === l.item); if (!it) db.items.push({ id: uid('i'), name: l.item, details: '', hsn: l.hsn || '', unit: l.unit || '', rate: l.cost, gst: hasOwnGst(l) ? l.gst : '' }); });
      // the bill, plus any new customer / item typed on it, is saved in one request; the server checks the number is not used yet
      const sb = $('save'); sb.disabled = true; sb.textContent = 'Saving…';
      try {
        const r = await api('PUT', '/api/invoices/' + encodeURIComponent(inv.id), { invoice: inv, customers: db.customers, items: db.items });
        if (!r.ok) { alert(await r.text()); return; }
        db.settings.nextNo = (await r.json()).nextNo;
        location.hash = '#/view/' + encodeURIComponent(inv.id);
      } finally { sb.disabled = false; sb.textContent = 'Save invoice'; }
    };
  };
  draw();
}

// ---------- invoice view / print ----------
function rupeesInWords(n) {
  const o = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const t = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const two = x => x < 20 ? o[x] : t[Math.floor(x / 10)] + (x % 10 ? ' ' + o[x % 10] : '');
  const three = x => (x >= 100 ? o[Math.floor(x / 100)] + ' Hundred' + (x % 100 ? ' ' : '') : '') + (x % 100 ? two(x % 100) : '');
  n = Math.round(n); if (n === 0) return 'Zero Rupees Only';
  const out = [];
  for (const [v, name] of [[10000000, 'Crore'], [100000, 'Lakh'], [1000, 'Thousand']]) { const q = Math.floor(n / v); if (q) { out.push(three(q) + ' ' + name); n %= v; } }
  if (n) out.push(three(n));
  return out.join(' ') + ' Rupees Only';
}

// Shrinks an invoice of up to ONE_PAGE_LINES lines so it always prints on a single A4 page.
// It lays the invoice out at the printed width, measures it, and sets a zoom that the print styles use.
function fitPaper() {
  const p = document.querySelector('.paper'); if (!p) return;
  p.style.removeProperty('--fit'); p.style.removeProperty('--pw');
  if ((+p.dataset.lines || 0) > ONE_PAGE_LINES) return; // long invoices flow onto more pages
  const mm = 96 / 25.4, pageW = 186 * mm, pageH = 265 * mm; // A4 minus 12mm margins (273mm), with a little spare height
  document.body.classList.add('measuring');
  const fitsAt = f => { p.style.width = (pageW / f) + 'px'; return p.scrollHeight * f <= pageH; };
  let fit = 1;
  if (!fitsAt(1)) {
    let lo = Math.max(0.5, pageH / p.scrollHeight), hi = 1; // lo always fits: a wider layout is never taller
    for (let k = 0; k < 6; k++) { const mid = (lo + hi) / 2; if (fitsAt(mid)) lo = mid; else hi = mid; }
    fit = lo;
  }
  p.style.width = '';
  document.body.classList.remove('measuring');
  if (fit < 1) { p.style.setProperty('--fit', fit.toFixed(4)); p.style.setProperty('--pw', (pageW / fit).toFixed(1) + 'px'); }
}
window.addEventListener('beforeprint', fitPaper);

// Downloads the invoice / menu on screen as a PDF file, laid out exactly like the printed page.
let pdfLib;
const loadPdfLib = () => pdfLib || (pdfLib = new Promise((ok, no) => { const sc = document.createElement('script'); sc.src = 'vendor/html2pdf.bundle.min.js'; sc.onload = ok; sc.onerror = () => { pdfLib = null; no(new Error('load')); }; document.head.appendChild(sc); }));
// Builds the PDF of the invoice / menu on screen (laid out like the printed page). Returns { pdf, file }.
async function makePdf(name) {
  const p = document.querySelector('.paper'); if (!p) throw new Error('no paper');
  try {
    await loadPdfLib();
    fitPaper();
    const fit = parseFloat(p.style.getPropertyValue('--fit')) || 1, file = safeFile(name) + '.pdf';
    document.body.classList.add('measuring'); p.style.width = (186 / fit) + 'mm';
    // a shrunk invoice is drawn on a proportionally larger sheet, then placed on a true A4 page
    const w = html2pdf().set({
      margin: 12 / fit, filename: file, image: { type: 'jpeg', quality: 0.95 },
      html2canvas: { scale: Math.min(3, 2 / fit), useCORS: true, backgroundColor: '#ffffff', scrollX: 0, scrollY: 0 },
      jsPDF: { unit: 'mm', format: [210 / fit, 297 / fit], orientation: 'portrait' },
      pagebreak: { mode: ['css'], avoid: ['tr', '.mi', '.lower', '.terms', '.thanks'] }
    }).from(p);
    if (fit === 1) return { pdf: await w.toPdf().get('pdf'), file };
    const cv = await w.toCanvas().get('canvas'), pdf = await w.toPdf().get('pdf');
    const old = pdf.getNumberOfPages();
    pdf.addPage('a4', 'portrait');
    pdf.addImage(cv.toDataURL('image/jpeg', 0.95), 'JPEG', 12, 12, 186, Math.min(273, cv.height * 186 / cv.width));
    for (let k = old; k >= 1; k--) pdf.deletePage(k);
    return { pdf, file };
  } finally { p.style.width = ''; document.body.classList.remove('measuring'); }
}
async function downloadPdf(btn, name) {
  if (!document.querySelector('.paper') || btn.disabled) return;
  const label = btn.textContent; btn.disabled = true; btn.textContent = 'Preparing…';
  try { const { pdf, file } = await makePdf(name); pdf.save(file); }
  catch (e) { console.error('pdf', e); alert('Could not make the PDF. Use Print and choose "Save as PDF" instead.'); }
  finally { btn.disabled = false; btn.textContent = label; }
}

// ---------- simple checks for customer phone / email ----------
const phoneOk = p => { const t = String(p || '').trim(), d = t.replace(/[\s()+-]/g, ''); return /^[\d\s()+-]+$/.test(t) && /^\d{6,15}$/.test(d); };
const emailOk = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || '').trim());

// ---------- Word / Excel download of one invoice ----------
const libs = {};
const loadLib = src => libs[src] || (libs[src] = new Promise((ok, no) => { const sc = document.createElement('script'); sc.src = src; sc.onload = ok; sc.onerror = () => { delete libs[src]; no(new Error('load')); }; document.head.appendChild(sc); }));
const safeFile = name => name.replace(/[^\w .&()-]+/g, '-').trim();
function saveBlob(blob, file) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = file;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
// totals block, shared by the screen / PDF, Word and Excel so they always agree
// kind: '' = ₹ amount, 'neg' = minus amount, 'ro' = round off (+/−), 'grand' = whole rupees
function totalRows(inv, c) {
  const r = [['Sub-total', c.amount, '']];
  if (c.invDisc) r.push([`Discount @ ${num(inv.discount)}%`, c.invDisc, 'neg', 'sm'], ['Taxable value', c.sub, '']);
  c.rates.forEach(b => {
    if (c.inter) r.push([`IGST @ ${num(b.rate)}%`, b.tax, '', 'sm']);
    else r.push([`CGST @ ${num(b.rate / 2)}%`, b.tax / 2, '', 'sm'], [`SGST @ ${num(b.rate / 2)}%`, b.tax / 2, '', 'sm']);
  });
  r.push([c.rates.length === 1 ? `Total GST @ ${num(c.rates[0].rate)}%` : 'Total GST', c.gst, '']);
  r.push(['Total inc. GST', c.total, ''], ['Round off', c.rounded - c.total, 'ro', 'sm'], ['INVOICE TOTAL', c.rounded, 'grand', 'grand']);
  return r.map(([label, value, kind, cls]) => ({ label, value, kind, cls: cls || '' }));
}
// top row of the bill: Invoice No / Date / Due, plus Quote No. and PO No. (with its date) only when filled in
function metaRows(inv) {
  const r = [['Invoice No.', inv.no], ['Invoice Date', fmtDate(inv.date)], ['Payment Due', fmtDate(dueOf(inv))]];
  if (inv.quoteNo) r.push(['Quote No.', inv.quoteNo]);
  if (inv.poNo) r.push(['PO No.', inv.poNo, inv.poDate ? 'dt. ' + fmtDate(inv.poDate) : '']);
  else if (inv.poDate) r.push(['PO Date', fmtDate(inv.poDate)]);
  return r;
}
const fmtTotal = t => t.kind === 'neg' ? '− ₹ ' + money(t.value) : t.kind === 'ro' ? `${t.value >= 0 ? '+' : '−'} ${money(Math.abs(t.value))}` : t.kind === 'grand' ? '₹ ' + money0(t.value) : '₹ ' + money(t.value);
// which optional columns this invoice uses (same rule as the printed invoice)
const invCols = (inv, c) => ({ LD: invDates(inv), H: inv.lines.some(l => l.hsn), U: inv.lines.some(l => l.unit), D: inv.lines.some(l => +l.disc), G: c.mixed || inv.lines.some(hasOwnGst) });
const r2 = n => Math.round((+n || 0) * 100) / 100;

async function downloadExcel(btn, name, inv) {
  if (btn.disabled) return;
  const label = btn.textContent; btn.disabled = true; btn.textContent = 'Preparing…';
  try {
    await loadLib('vendor/xlsx.full.min.js');
    const c = calc(inv), k = invCols(inv, c), X = window.XLSX;
    const head = ['S.No', ...(k.LD ? ['Date'] : []), 'Item', ...(k.H ? ['HSN/SAC'] : []), 'Qty', ...(k.U ? ['Unit'] : []), 'Rate (₹)', ...(k.D ? ['Disc %'] : []), ...(k.G ? ['GST %'] : []), 'Amount (₹)'];
    // the list of items (header row + one row per item), then the totals block under the Amount column
    const rows = [head, ...inv.lines.map((l, i) => {
      const lc = lineCalc(inv, l);
      return [i + 1, ...(k.LD ? [fmtDate(l.date)] : []), l.item, ...(k.H ? [l.hsn || ''] : []), +l.count || 0, ...(k.U ? [l.unit || ''] : []), r2(l.cost), ...(k.D ? [+l.disc || ''] : []), ...(k.G ? [lc.rate] : []), r2(lc.amount)];
    })];
    const nItems = rows.length - 1, last = head.length - 1, rate = head.indexOf('Rate (₹)');
    rows.push([]);
    const tots = totalRows(inv, c).map(t => { const r = Array(head.length).fill(''); r[last - 1] = t.label; r[last] = t.kind === 'grand' ? t.value : r2(t.value); rows.push(r); return [rows.length - 1, t]; });
    const ws = X.utils.aoa_to_sheet(rows), cell = (r, col) => ws[X.utils.encode_cell({ r, c: col })];
    for (let r = 1; r <= nItems; r++) [rate, last].forEach(col => { const x = cell(r, col); if (x && x.t === 'n') x.z = '#,##0.00'; });
    // same look as the bill: ₹ amounts, "+ 0.25" round off, whole-rupee invoice total
    tots.forEach(([r, t]) => { const x = cell(r, last); if (x) x.z = t.kind === 'ro' ? '"+ "0.00;"− "0.00;0.00' : t.kind === 'grand' ? '"₹ "#,##0' : t.kind === 'neg' ? '"− ₹ "#,##0.00' : '"₹ "#,##0.00'; });
    ws['!cols'] = head.map(h => ({ wch: h === 'Item' ? 34 : h === 'Amount (₹)' ? 16 : h === 'Rate (₹)' ? 12 : h === 'S.No' ? 6 : 11 }));
    // the label column may be narrow (e.g. GST %), so widen it to fit "Total GST @ 5%" / "INVOICE TOTAL"
    ws['!cols'][last - 1] = { wch: Math.max(ws['!cols'][last - 1].wch, 16) };
    ws['!autofilter'] = { ref: X.utils.encode_range({ r: 0, c: 0 }, { r: nItems, c: last }) };
    const wb = X.utils.book_new(); X.utils.book_append_sheet(wb, ws, 'Items');
    saveBlob(new Blob([X.write(wb, { bookType: 'xlsx', type: 'array' })], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), safeFile(name) + '.xlsx');
  } catch (e) { console.error('xlsx', e); alert('Could not make the Excel file. Please try again.'); }
  finally { btn.disabled = false; btn.textContent = label; }
}

async function downloadWord(btn, name, inv) {
  if (btn.disabled) return;
  const label = btn.textContent; btn.disabled = true; btn.textContent = 'Preparing…';
  try {
    await loadLib('vendor/docx.umd.js');
    const { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, AlignmentType, BorderStyle, ShadingType, ImageRun, VerticalAlign } = window.docx;
    const s = db.settings, c = calc(inv), k = invCols(inv, c);
    const accent = mix(themeColor(), '#000000', 0.3).slice(1), tint = mix(themeColor(), '#ffffff', 0.9).slice(1), grey = '777777';
    const none = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' }, noB = { top: none, bottom: none, left: none, right: none, insideHorizontal: none, insideVertical: none };
    const line = { style: BorderStyle.SINGLE, size: 4, color: 'D9D9D9' }, gridB = { top: line, bottom: line, left: line, right: line, insideHorizontal: line, insideVertical: line };
    const T = (text, o = {}) => new TextRun({ text: String(text ?? ''), size: o.size || 19, bold: !!o.bold, color: o.color, font: 'Calibri' });
    const P = (runs, o = {}) => new Paragraph({ children: Array.isArray(runs) ? runs : [runs], alignment: o.align, spacing: { before: o.before || 0, after: o.after ?? 40 } });
    const lines = (txt, o) => String(txt || '').split('\n').filter(Boolean).map(l => P(T(l, o), { align: o && o.align }));
    const cellOf = (children, o = {}) => new TableCell({ children: children.length ? children : [P(T(''))], width: o.w ? { size: o.w, type: WidthType.PERCENTAGE } : undefined, shading: o.fill ? { fill: o.fill, type: ShadingType.CLEAR, color: 'auto' } : undefined, verticalAlign: VerticalAlign.CENTER, margins: { top: 60, bottom: 60, left: 100, right: 100 } });
    const out = [];

    // header: logo (or big name) on the left, company details on the right
    let left = [P(T(s.name, { size: 34, bold: true, color: accent }))];
    if (s.logo) {
      try {
        const buf = await (await fetch(s.logo)).arrayBuffer();
        const img = await new Promise((ok, no) => { const im = new Image(); im.onload = () => ok(im); im.onerror = no; im.src = s.logo; });
        const h = Math.round(logoH() * 0.94), w = Math.min(Math.max(200, Math.round(logoH() * 4.2)), Math.round(img.naturalWidth * h / img.naturalHeight));
        left = [P(new ImageRun({ data: buf, transformation: { width: w, height: Math.round(w * img.naturalHeight / img.naturalWidth) } }))];
      } catch { /* no logo: keep the name */ }
    }
    const co = [...(s.logo ? [P(T(s.name, { bold: true, size: 22 }), { align: AlignmentType.RIGHT })] : []), ...lines(s.address, { align: AlignmentType.RIGHT })];
    if (s.phone) co.push(P(T('Ph: ' + s.phone), { align: AlignmentType.RIGHT }));
    if (s.gst || s.pan) co.push(P(T([s.gst && 'GSTIN: ' + s.gst, s.pan && 'PAN: ' + s.pan].filter(Boolean).join('  |  ')), { align: AlignmentType.RIGHT }));
    out.push(new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, borders: noB, rows: [new TableRow({ children: [cellOf(left, { w: 45 }), cellOf(co, { w: 55 })] })] }));
    out.push(P(T('TAX INVOICE', { size: 30, bold: true, color: accent }), { align: AlignmentType.CENTER, before: 200, after: 160 }));

    // invoice no / date / due, plus Quote No. / PO No. when filled in
    const meta = metaRows(inv), mw = Math.floor(100 / meta.length);
    out.push(new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, borders: gridB, rows: [new TableRow({ children: meta.map(([a, b, sub]) => cellOf([P(T(a, { size: 16, color: grey })), P(T(b, { bold: true })), ...(sub ? [P(T(sub, { size: 16, color: grey }))] : [])], { w: mw, fill: tint })) })] }));
    out.push(P(T(''), { after: 80 }));

    // bill to / ship to
    const party = (title, p, contact) => [P(T(title.toUpperCase(), { size: 16, bold: true, color: grey })), P(T(p.name, { bold: true, size: 21 })), ...lines(p.address), ...(p.gst ? [P([T('GST: '), T(p.gst, { bold: true })])] : []), ...(contact && p.phone ? [P(T('Ph: ' + p.phone))] : []), ...(contact && p.email ? [P(T('Email: ' + p.email))] : [])];
    out.push(new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, borders: gridB, rows: [new TableRow({ children: [cellOf(party('Bill To', inv.billTo, true), { w: 50 }), cellOf(party('Ship To', inv.shipTo), { w: 50 })] })] }));
    out.push(P(T(''), { after: 80 }));

    // items
    const cols = [['S.No', 7, 'c'], ...(k.LD ? [['Date', 11, '']] : []), ['Item', 0, ''], ...(k.H ? [['HSN/SAC', 11, '']] : []), ['Qty', 11, 'r'], ['Rate (₹)', 12, 'r'], ...(k.D ? [['Disc %', 8, 'r']] : []), ...(k.G ? [['GST %', 8, 'r']] : []), ['Amount (₹)', 15, 'r']];
    const fixed = cols.reduce((a, x) => a + x[1], 0); cols.find(x => x[0] === 'Item')[1] = Math.max(20, 100 - fixed);
    const al = a => a === 'r' ? AlignmentType.RIGHT : a === 'c' ? AlignmentType.CENTER : AlignmentType.LEFT;
    const headRow = new TableRow({ tableHeader: true, children: cols.map(([h, w, a]) => cellOf([P(T(h, { bold: true, color: 'FFFFFF', size: 18 }), { align: al(a) })], { w, fill: accent })) });
    const body = inv.lines.map((l, i) => {
      const lc = lineCalc(inv, l);
      const v = [String(i + 1), ...(k.LD ? [fmtDate(l.date)] : []), l.item, ...(k.H ? [l.hsn || ''] : []), num(l.count) + (l.unit ? ' ' + l.unit : ''), money(l.cost), ...(k.D ? [+l.disc ? num(l.disc) + '%' : ''] : []), ...(k.G ? [num(lc.rate) + '%'] : []), money(lc.amount)];
      return new TableRow({ cantSplit: true, children: v.map((x, j) => cellOf([P(T(x), { align: al(cols[j][2]) })], { w: cols[j][1], fill: i % 2 ? tint : undefined })) });
    });
    out.push(new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, borders: gridB, rows: [headRow, ...body] }));
    out.push(P(T(''), { after: 80 }));

    // amount in words + bank on the left, totals on the right
    const lab = t => P(T(t.toUpperCase(), { size: 15, bold: true, color: grey }), { before: 60 });
    const leftLow = [lab('Amount in words'), P(T(rupeesInWords(c.rounded), { bold: true }), { after: 120 }), lab('Bank details'),
      ...[['Account name', s.accountName], ['Account no.', s.bankAccount], ['IFSC', s.ifsc], ['Bank', s.bankName]].map(([a, b]) => P([T(a + ':  ', { color: grey }), T(b, { bold: true })])),
      ...(s.terms ? [P([T('Terms & conditions: ', { bold: true }), T(s.terms)], { before: 120 })] : [])];
    const totTable = new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, borders: noB, rows: totalRows(inv, c).map(t => {
      const g = t.kind === 'grand', o = { bold: g || !t.cls, size: g ? 22 : t.cls ? 17 : 19, color: g ? 'FFFFFF' : t.cls ? '555555' : undefined };
      return new TableRow({ children: [cellOf([P(T(t.label, o))], { w: 55, fill: g ? accent : undefined }), cellOf([P(T(fmtTotal(t), o), { align: AlignmentType.RIGHT })], { w: 45, fill: g ? accent : undefined })] });
    }) });
    out.push(new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, borders: noB, rows: [new TableRow({ cantSplit: true, children: [cellOf(leftLow, { w: 55 }), cellOf([totTable], { w: 45 })] })] }));
    out.push(P(T('Thank you for your business!', { bold: true, color: accent }), { align: AlignmentType.CENTER, before: 300 }));
    out.push(P(T('This is a computer-generated invoice and does not require a signature or seal.', { size: 15, color: grey }), { align: AlignmentType.CENTER }));

    const doc = new Document({ creator: s.name, title: 'Invoice ' + inv.no, sections: [{ properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 680, bottom: 680, left: 680, right: 680 } } }, children: out }] });
    saveBlob(await Packer.toBlob(doc), safeFile(name) + '.docx');
  } catch (e) { console.error('docx', e); alert('Could not make the Word file. Please try again.'); }
  finally { btn.disabled = false; btn.textContent = label; }
}

async function viewInvoice(id) {
  const here = location.hash;
  const r = await api('GET', '/api/invoices/' + encodeURIComponent(id));
  if (r.status === 404) { location.hash = '#/invoices'; return; }
  if (!r.ok) throw new Error(await r.text());
  const inv = await r.json();
  if (location.hash !== here) return;
  const s = db.settings, c = calc(inv), n = inv.lines.length;
  const meta = metaRows(inv);
  // optional columns are printed only when this invoice actually uses them
  const LD = invDates(inv), H = inv.lines.some(l => l.hsn), D = inv.lines.some(l => +l.disc), G = c.mixed || inv.lines.some(hasOwnGst);
  const dens = n > 18 ? ' c2' : n > 12 ? ' c1' : ''; // tighter spacing as the invoice gets longer
  const party = (t, p, contact) => `<div class="box"><span class="k">${t}</span><b class="nm">${esc(p.name)}</b>${esc(p.address)}${p.gst ? '\nGST: <b>' + esc(p.gst) + '</b>' : ''}${contact && p.phone ? '\nPh: ' + esc(p.phone) : ''}${contact && p.email ? '\nEmail: ' + esc(p.email) : ''}</div>`;
  const lbl = 'font-size:10.5px;text-transform:uppercase;letter-spacing:.06em;color:#777;font-weight:600;display:block';
  const tr = (a, b, cls) => `<tr${cls ? ` class="${cls}"` : ''}><td>${a}</td><td>${b}</td></tr>`;
  const tot = totalRows(inv, c).map(t => tr(t.label, fmtTotal(t), t.cls)).join('');
  $app.innerHTML = `
  <div class="actions no-print">
    <button class="btn primary" id="dl" aria-haspopup="true">Download ▾</button>
    <button class="btn" id="print">Print</button>
    <a class="btn" href="#/edit/${inv.id}">Edit</a>
    <button class="btn" id="pay">${inv.status === 'paid' ? 'Mark unpaid' : 'Mark as paid'}</button>
    <button class="btn danger" id="del">Delete</button>
    <span class="badge ${statusOf(inv)}" style="align-self:center">${statusOf(inv)}${inv.paidDate ? ' · ' + fmtDate(inv.paidDate) : ''}</span>
    <a class="btn" href="#/invoices" style="margin-left:auto">← Back</a></div>
  <div class="paper${dens}" data-lines="${n}" style="${paperVars()};--mc:${meta.length}">
    <div class="hd">${s.logo ? `<img src="${esc(s.logo)}" alt="${esc(s.name)}">` : `<div class="bigname">${esc(s.name)}</div>`}
      <div class="co">${s.logo ? `<b>${esc(s.name)}</b>` : ''}${esc(s.address).split('\n').join('<br>')}${s.phone ? '<br>Ph: ' + esc(s.phone) : ''}${(s.gst || s.pan) ? '<br>' + [s.gst && 'GSTIN: ' + esc(s.gst), s.pan && 'PAN: ' + esc(s.pan)].filter(Boolean).join(' &nbsp;|&nbsp; ') : ''}</div></div>
    <div class="ttl">TAX INVOICE</div>
    <div class="meta">${meta.map(([a, b, sub]) => `<div><span>${a}</span><b>${esc(b)}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</div>`).join('')}</div>
    <div class="parties">${party('Bill To', inv.billTo, true)}${party('Ship To', inv.shipTo)}</div>
    <div class="scroll"><table class="items" style="min-width:520px"><thead><tr><th class="c c-sno" style="width:42px">S.No</th>${LD ? '<th class="c-date" style="width:76px">Date</th>' : ''}<th>Item</th>${H ? '<th style="width:74px">HSN/SAC</th>' : ''}<th class="q" style="width:72px">Qty</th><th class="r" style="width:78px">Rate (₹)</th>${D ? '<th class="r" style="width:54px">Disc %</th>' : ''}${G ? '<th class="r" style="width:54px">GST %</th>' : ''}<th class="r" style="width:96px">Amount (₹)</th></tr></thead><tbody>
    ${inv.lines.map((l, i) => { const lc = lineCalc(inv, l); return `<tr><td class="c c-sno">${i + 1}</td>${LD ? `<td class="c-date">${fmtDate(l.date)}</td>` : ''}<td>${esc(l.item)}${LD ? `<small class="dt">${fmtDate(l.date)}</small>` : ''}</td>${H ? `<td>${esc(l.hsn || '')}</td>` : ''}<td class="q">${num(l.count)}${l.unit ? ' ' + esc(l.unit) : ''}</td><td class="r">${money(l.cost)}</td>${D ? `<td class="r">${+l.disc ? num(l.disc) + '%' : ''}</td>` : ''}${G ? `<td class="r">${num(lc.rate)}%</td>` : ''}<td class="r">${money(lc.amount)}</td></tr>`; }).join('')}
    </tbody></table></div>
    <div class="lower">
      <div>
        <div class="words"><span style="${lbl}">Amount in words</span><b>${rupeesInWords(c.rounded)}</b></div>
        <div class="bank"><span style="${lbl}">Bank details</span>
          <table><tr><td>Account name</td><td><b>${esc(s.accountName)}</b></td></tr><tr><td>Account no.</td><td><b>${esc(s.bankAccount)}</b></td></tr><tr><td>IFSC</td><td><b>${esc(s.ifsc)}</b></td></tr><tr><td>Bank</td><td>${esc(s.bankName)}</td></tr></table></div>
        ${s.terms ? `<div class="terms side"><b>Terms &amp; conditions:</b> ${esc(s.terms)}</div>` : ''}
      </div>
      <div>
        <table class="tot">${tot}</table>
      </div>
    </div>
    <div class="thanks">Thank you for your business!<small class="cg">This is a computer-generated invoice and does not require a signature or seal.</small></div>
  </div>`;
  fitPaper();
  const li = document.querySelector('.paper .hd img'); if (li && !li.complete) li.addEventListener('load', fitPaper, { once: true });
  // file name: "Customer_Name_DDMonYYYY" (billing date), no spaces
  const [fy, fm, fd] = inv.date.split('-');
  const fileName = `${(inv.billTo.name || 'Invoice').trim().replace(/\s+/g, '_')}_${fd}${MON[+fm - 1]}${fy}`;
  document.getElementById('print').onclick = () => {
    // "Save as PDF" in the print dialog takes its file name from the page title
    const t = document.title; document.title = fileName; fitPaper(); window.print(); document.title = t;
  };
  document.getElementById('dl').onclick = e => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    openMenu(btn, [{ v: 'pdf', t: 'PDF', s: 'Same as the printed bill' }, ...(feat('docs') ? [{ v: 'docx', t: 'Word (.docx)', s: 'Editable document' }, { v: 'xlsx', t: 'Excel (.xlsx)', s: 'Items and totals in cells' }] : [])], '', v => {
      if (v === 'pdf') downloadPdf(btn, fileName);
      else if (v === 'docx') downloadWord(btn, fileName, inv);
      else downloadExcel(btn, fileName, inv);
    });
  };
  document.getElementById('pay').onclick = async () => {
    const paid = inv.status !== 'paid', paidDate = paid ? (prompt('Payment date (YYYY-MM-DD)', today()) || today()) : '';
    const r2 = await api('POST', '/api/invoices/' + encodeURIComponent(id) + '/status', { status: paid ? 'paid' : 'unpaid', paidDate });
    if (!r2.ok) return alert(await r2.text());
    viewInvoice(id);
  };
  document.getElementById('del').onclick = async () => {
    if (!confirm('Delete invoice ' + inv.no + '? This cannot be undone.')) return;
    const r2 = await api('DELETE', '/api/invoices/' + encodeURIComponent(id));
    if (!r2.ok) return alert(await r2.text());
    location.hash = '#/invoices';
  };
}

// ---------- customers ----------
async function customers() {
  const here = location.hash;
  const tr = await api('GET', '/api/stats/customers');
  const totals = tr.ok ? await tr.json() : {};
  if (location.hash !== here) return;
  $app.innerHTML = `<h1>Customers</h1>
  <div class="card"><h2>Add new customer</h2>
    <div class="row" style="align-items:flex-start">
      <div class="field" style="flex:2"><label>Customer name *</label><input id="c_name" placeholder="Enter customer name"></div>
      <div class="field" style="flex:1"><label>GST No.</label><input id="c_gst" placeholder="Optional"></div>
      <div class="field" style="flex:1"><label>Phone</label><input id="c_phone" type="tel" placeholder="Optional"></div>
      <div class="field" style="flex:1.3"><label>Email</label><input id="c_email" type="email" placeholder="Optional"></div></div>
    <div class="row" style="align-items:flex-start">
      <div class="field"><label>Billing address</label><textarea id="c_addr" style="min-height:76px" placeholder="Enter billing address"></textarea></div>
      <div class="field"><label>Shipping address</label><textarea id="c_ship" style="min-height:76px" placeholder="Enter shipping address (optional, if different from billing)"></textarea></div></div>
    <button class="btn primary" id="c_add">+ Add customer</button></div>
  <div class="card"><table class="stack custT2"><thead><tr><th style="width:27%">Customer / Phone / Email</th><th>Billing address</th><th>Shipping address</th><th style="width:170px">GST No.</th><th class="n" style="width:90px">Billed</th><th style="width:84px"></th></tr></thead><tbody>
  ${db.customers.map(c => `<tr><td data-k="Customer" class="c-who"><input data-c="${c.id}.name" value="${esc(c.name)}" placeholder="Enter name" class="nm"><input type="tel" data-c="${c.id}.phone" value="${esc(c.phone || '')}" placeholder="Phone (optional)"><input type="email" data-c="${c.id}.email" value="${esc(c.email || '')}" placeholder="Email (optional)"></td>
    <td data-k="Billing address"><textarea data-c="${c.id}.address" placeholder="Enter billing address">${esc(c.address)}</textarea></td>
    <td data-k="Shipping address"><textarea data-c="${c.id}.shipAddress" placeholder="Optional">${esc(c.shipAddress || '')}</textarea></td>
    <td data-k="GST No."><input data-c="${c.id}.gst" value="${esc(c.gst)}" placeholder="Optional"></td>
    <td data-k="Billed" class="n">₹${money0(totals[c.id] || 0)}</td>
    <td class="c-del"><button class="btn sm danger" data-del="${c.id}">Delete</button></td></tr>`).join('') || '<tr><td colspan="6" class="muted">No customers yet. Add your first customer above.</td></tr>'}</tbody></table>
  <p class="muted" style="margin:10px 0 0;font-size:12px">When you pick a customer on an invoice, Bill To and Ship To are filled from here. Changes do not alter old invoices.</p></div>`;
  document.querySelectorAll('[data-c]').forEach(el => el.onchange = async () => {
    const [id, f] = el.dataset.c.split('.'); const c = db.customers.find(x => x.id === id);
    if (f === 'name' && !el.value.trim()) { el.value = c.name; return; }
    if (f === 'phone' && el.value.trim() && !phoneOk(el.value)) { alert('Please check the phone number'); el.value = c.phone || ''; return; }
    if (f === 'email' && el.value.trim() && !emailOk(el.value)) { alert('Please check the email address'); el.value = c.email || ''; return; }
    c[f] = el.value.trim(); await save();
  });
  document.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
    if (!confirm('Delete customer? Existing invoices keep their copy of the details.')) return;
    db.customers = db.customers.filter(c => c.id !== b.dataset.del); await save(); customers();
  });
  document.getElementById('c_add').onclick = async () => {
    const val = id => document.getElementById(id).value.trim();
    const name = val('c_name');
    if (!name) return alert('Customer name is required');
    if (db.customers.some(c => c.name.toLowerCase() === name.toLowerCase())) return alert('This customer already exists');
    const address = val('c_addr'), ship = val('c_ship');
    const email = val('c_email'), phone = val('c_phone');
    if (phone && !phoneOk(phone)) return alert('Please check the phone number');
    if (email && !emailOk(email)) return alert('Please check the email address');
    db.customers.push({ id: uid('c'), name, address, shipAddress: ship === address ? '' : ship, gst: val('c_gst'), phone, email });
    await save(); customers();
  };
}

// ---------- items ----------
async function items() {
  const here = location.hash;
  let q = '';
  const sr = await api('GET', '/api/stats/items');
  const stats = sr.ok ? await sr.json() : {};
  if (location.hash !== here) return;
  const Dt = colOn('details'), H = colOn('hsn'), U = colOn('unit'), G = colOn('itemGst');
  const cols = 5 + Dt + H + U + G;
  $app.innerHTML = `<h1>Items</h1>
  <div class="card"><h2>Add new item</h2>
    <div class="row tight" style="align-items:flex-end">
      <div class="field" style="flex:3"><label>Item / service name *</label><input id="n_name" placeholder="Enter item or service name"></div>
      ${Dt ? '<div class="field" style="flex:3"><label>Details</label><input id="n_det" placeholder="Enter details (optional)"></div>' : ''}
      ${H ? '<div class="field" style="flex:1.2"><label>HSN / SAC</label><input id="n_hsn" placeholder="Optional"></div>' : ''}
      ${U ? '<div class="field" style="flex:1.1"><label>Unit</label><button type="button" class="sel" id="n_unit" data-v=""><span class="muted">Select</span></button></div>' : ''}
      <div class="field" style="flex:1.2"><label>Rate (₹) *</label><input id="n_rate" type="number" step="0.01" placeholder="0"></div>
      ${G ? `<div class="field" style="flex:1"><label>GST %</label><input id="n_gst" type="number" step="0.01" min="0" placeholder="Optional"></div>` : ''}
      <div class="field" style="flex:0 0 auto;min-width:0"><button class="btn primary" id="n_add">+ Add item</button></div>
    </div></div>
  <div class="toolbar"><input id="q" placeholder="Search items"><span class="muted" id="cnt"></span><a class="btn" href="#/menu" id="menuBtn" style="margin-left:auto">Menu / Price list PDF</a></div>
  <div class="card"><table class="stack itemsT2"><thead><tr><th${Dt ? ' style="width:23%"' : ''}>Item</th>${Dt ? '<th>Details</th>' : ''}${H ? '<th style="width:96px">HSN / SAC</th>' : ''}${U ? '<th style="width:94px">Unit</th>' : ''}<th class="n" style="width:96px">Rate (₹)</th>${G ? '<th class="n" style="width:92px">GST %</th>' : ''}<th class="n" style="width:78px">Qty sold</th><th class="n" style="width:100px">Sales (₹)</th><th style="width:80px"></th></tr></thead><tbody id="rows"></tbody></table>
  <p class="muted" style="margin:10px 0 0;font-size:12px">Changes here only affect new invoices. Old invoices keep the rate, unit and GST they were billed with.${G ? ' If GST % is left empty, the default GST rate of the invoice is used.' : ''}</p></div>`;
  const draw = () => {
    const list = db.items.filter(i => (i.name + ' ' + (i.details || '') + ' ' + (i.hsn || '')).toLowerCase().includes(q.toLowerCase()));
    document.getElementById('cnt').textContent = `${list.length} of ${db.items.length} items`;
    document.getElementById('rows').innerHTML = list.map(it => {
      const s = stats[it.name] || { qty: 0, amt: 0 };
      return `<tr><td data-k="Item" class="c-item"><input data-i="${it.id}.name" value="${esc(it.name)}" placeholder="Enter item name"></td>
      ${Dt ? `<td data-k="Details" class="c-det"><input data-i="${it.id}.details" value="${esc(it.details || '')}" placeholder="Optional"></td>` : ''}
      ${H ? `<td data-k="HSN / SAC"><input data-i="${it.id}.hsn" value="${esc(it.hsn || '')}" placeholder="Optional"></td>` : ''}
      ${U ? `<td data-k="Unit"><button type="button" class="sel" data-iu="${it.id}"><span${it.unit ? '' : ' class="muted"'}>${esc(it.unit || 'Select')}</span></button></td>` : ''}
      <td data-k="Rate (₹)"><input type="number" step="0.01" class="n" data-i="${it.id}.rate" value="${it.rate}" placeholder="0"></td>
      ${G ? `<td data-k="GST %"><input type="number" step="0.01" min="0" class="n" data-i="${it.id}.gst" value="${hasOwnGst(it) ? it.gst : ''}" placeholder="Optional"></td>` : ''}
      <td data-k="Qty sold" class="n c-stat">${money0(s.qty)}</td><td data-k="Sales" class="n c-stat">₹${money0(s.amt)}</td>
      <td class="c-del"><button class="btn sm danger" data-del="${it.id}">Delete</button></td></tr>`;
    }).join('') || `<tr><td colspan="${cols}" class="muted">No items</td></tr>`;
    document.querySelectorAll('[data-i]').forEach(el => el.onchange = async () => {
      const [id, f] = el.dataset.i.split('.'); const it = db.items.find(c => c.id === id);
      if (f === 'name' && !el.value.trim()) { el.value = it.name; return; }
      it[f] = f === 'rate' ? +el.value : f === 'gst' ? (el.value === '' ? '' : Math.max(0, +el.value || 0)) : el.value.trim(); await save();
    });
    document.querySelectorAll('[data-iu]').forEach(b => b.onclick = () => { const it = db.items.find(c => c.id === b.dataset.iu); pickUnit(b, it.unit, async v => { it.unit = v; showUnit(b, v); await save(); }); });
    document.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
      const it = db.items.find(c => c.id === b.dataset.del);
      if (!confirm(`Delete "${it.name}"? Old invoices are not affected.`)) return;
      db.items = db.items.filter(c => c.id !== it.id); await save(); items();
    });
  };
  document.getElementById('q').oninput = e => { q = e.target.value; draw(); };
  const nu = document.getElementById('n_unit');
  if (nu) nu.onclick = () => pickUnit(nu, nu.dataset.v, v => { nu.dataset.v = v; showUnit(nu, v); });
  document.getElementById('n_add').onclick = async () => {
    const val = id => { const e = document.getElementById(id); return e ? e.value.trim() : ''; };
    const name = val('n_name'), rate = val('n_rate'), gst = val('n_gst');
    if (!name) return alert('Item name is required');
    if (rate === '' || isNaN(+rate)) return alert('Enter the rate for this item');
    if (db.items.some(i => i.name.toLowerCase() === name.toLowerCase())) return alert('This item already exists');
    db.items.push({ id: uid('i'), name, details: val('n_det'), hsn: val('n_hsn'), unit: nu ? nu.dataset.v : '', rate: +rate, gst: gst === '' ? '' : Math.max(0, +gst || 0) });
    await save(); items();
  };
  draw();
}

// ---------- items as a printable menu / price list ----------
function itemMenu() {
  const s = db.settings, all = db.items.filter(i => i.name);
  // items NOT on the menu are remembered (so items added later appear on the menu by default)
  const hidden = new Set(Array.isArray(s.menuHide) ? s.menuHide : []);
  let q = '', saveTimer = null;
  const picked = () => all.filter(it => !hidden.has(it.id));
  $app.innerHTML = `
  <div class="actions no-print">
    <button class="btn primary" id="dl">Download PDF</button>
    <button class="btn" id="print">Print</button>
    <input id="m_title" value="${esc(s.menuTitle || 'Menu')}" placeholder="Enter title" maxlength="40" style="max-width:220px">
    <a class="btn" href="#/items" style="margin-left:auto">← Back</a></div>
  <div class="card no-print mpick">
    <div class="mpick-hd"><h2 style="margin:0">Choose items for the menu</h2><span class="muted" id="mp_cnt"></span>
      <span class="mpick-btns"><button class="btn sm" type="button" id="mp_all">Select all</button><button class="btn sm" type="button" id="mp_none">Clear all</button></span></div>
    ${all.length > 8 ? '<input id="mp_q" type="search" placeholder="Search items" autocomplete="off">' : ''}
    <div class="mpick-list" id="mp_list"></div>
    <p class="muted" style="margin:8px 0 0;font-size:12px">Only the ticked items are printed and downloaded. Your choice is remembered; new items are added ticked.</p>
  </div>
  <div class="paper menu" id="m_paper" style="${paperVars()}"></div>`;
  const paper = document.getElementById('m_paper');
  const drawPaper = () => {
    const list = picked(), two = list.length > 12;
    paper.dataset.lines = list.length > 80 ? 99 : 0;
    paper.innerHTML = `<div class="hd">${s.logo ? `<img src="${esc(s.logo)}" alt="${esc(s.name)}">` : `<div class="bigname">${esc(s.name)}</div>`}
      <div class="co">${s.logo ? `<b>${esc(s.name)}</b>` : ''}${esc(s.address).split('\n').join('<br>')}${s.phone ? '<br>Ph: ' + esc(s.phone) : ''}</div></div>
    <div class="ttl" id="m_ttl">${esc(s.menuTitle || 'Menu')}</div>
    ${list.length ? `<div class="mlist${two ? ' two' : ''}">${list.map(it => `<div class="mi"><div class="nm">${esc(it.name)}${it.details && colOn('details') ? `<small>${esc(it.details)}</small>` : ''}</div><div class="pr">₹ ${num(it.rate)}${it.unit ? `<small> / ${esc(it.unit)}</small>` : ''}</div></div>`).join('')}</div>`
      : `<p style="text-align:center;color:#777">${all.length ? 'No items selected. Tick the items you want on the menu above.' : 'No items yet. Add items first.'}</p>`}
    <div class="thanks">${list.length} items · Rates in ₹, GST extra as applicable · ${fmtDate(today())}</div>`;
    document.getElementById('mp_cnt').textContent = `${list.length} of ${all.length} selected`;
    ['dl', 'print'].forEach(id => { document.getElementById(id).disabled = !list.length; });
    fitPaper();
    const li = paper.querySelector('.hd img'); if (li && !li.complete) li.addEventListener('load', fitPaper, { once: true });
  };
  const drawList = () => {
    const t = q.toLowerCase(), shown = all.filter(it => !t || (it.name + ' ' + (it.details || '')).toLowerCase().includes(t));
    document.getElementById('mp_list').innerHTML = shown.map(it => `<label class="mpick-it"><input type="checkbox" data-mp="${esc(it.id)}" ${hidden.has(it.id) ? '' : 'checked'}><span>${esc(it.name)}</span><b>₹${num(it.rate)}</b></label>`).join('') || '<p class="muted" style="margin:6px 0">No matching item</p>';
    document.querySelectorAll('[data-mp]').forEach(cb => cb.onchange = () => { if (cb.checked) hidden.delete(cb.dataset.mp); else hidden.add(cb.dataset.mp); changed(); });
  };
  // remember the choice (saved shortly after the last tick, so quick clicking sends one save)
  const changed = () => {
    drawPaper();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => { s.menuHide = [...hidden].filter(id => all.some(it => it.id === id)); await save(); }, 600);
  };
  const setAll = on => { all.filter(it => !q || (it.name + ' ' + (it.details || '')).toLowerCase().includes(q.toLowerCase())).forEach(it => on ? hidden.delete(it.id) : hidden.add(it.id)); drawList(); changed(); };
  document.getElementById('mp_all').onclick = () => setAll(true);
  document.getElementById('mp_none').onclick = () => setAll(false);
  const mq = document.getElementById('mp_q'); if (mq) mq.oninput = () => { q = mq.value.trim(); drawList(); };
  drawList(); drawPaper();
  document.getElementById('print').onclick = () => { fitPaper(); window.print(); };
  document.getElementById('dl').onclick = e => downloadPdf(e.currentTarget, (s.menuTitle || 'Menu') + ' - ' + s.name);
  document.getElementById('m_title').oninput = e => { document.getElementById('m_ttl').textContent = e.target.value.trim() || 'Menu'; };
  document.getElementById('m_title').onchange = async e => { s.menuTitle = e.target.value.trim() || 'Menu'; await save(); };
}

// ---------- settings ----------
function settings() {
  const s = db.settings;
  const ph = (label, type) => type === 'number' ? '0' : 'Enter ' + (/^[A-Z][a-z]/.test(label) ? label[0].toLowerCase() + label.slice(1) : label);
  const f = (k, label, type = 'text') => `<div class="field"><label>${label}</label>${type === 'area' ? `<textarea data-s="${k}" placeholder="${ph(label, type)}">${esc(s[k])}</textarea>` : `<input type="${type}" data-s="${k}" value="${esc(s[k])}" placeholder="${ph(label, type)}">`}</div>`;
  $app.innerHTML = `<h1>Settings</h1>
  <div class="grid g2"><div class="card"><h2>Business (invoice header)</h2>${f('name', 'Business name')}${f('address', 'Address', 'area')}${f('phone', 'Phone')}${f('gst', 'GST No.')}${f('pan', 'PAN')}</div>
  <div class="card"><h2>Invoice numbering & tax</h2>${f('prefix', 'Invoice prefix')}${f('nextNo', 'Next invoice number', 'number')}${f('gstRate', 'Default GST %', 'number')}${f('dueDays', 'Payment due (days) for new invoices', 'number')}${f('terms', 'Payment term (line 1)', 'area')}
  <label style="display:flex;gap:8px;align-items:flex-start;font-weight:400;margin:4px 0 10px"><input type="checkbox" id="ld" ${lineDates() ? 'checked' : ''} style="width:auto;min-height:0;margin-top:3px"> <span>New invoices show a date on each item<br><small class="muted">Default only. Each invoice can switch it on or off with “Show date on each item”, next to “Ship To same as Bill To”.</small></span></label>
  <div style="margin:2px 0 12px"><div class="muted" style="font-weight:600;font-size:13px;margin-bottom:6px">Extra invoice columns</div>${[['hsn', 'HSN / SAC code'], ['unit', 'Unit (pcs, kg, box, hrs…)'], ['itemGst', 'GST % for each item'], ['disc', 'Discount'], ['details', 'Item details note']].map(([k, t]) => `<label style="display:inline-flex;gap:6px;align-items:center;font-weight:400;margin:0 16px 6px 0"><input type="checkbox" data-col="${k}" ${colOn(k) ? 'checked' : ''} style="width:auto;min-height:0"> ${t}</label>`).join('')}
  <br><small class="muted">A column is printed on an invoice only when that invoice uses it.</small></div>
  <h2 style="margin-top:14px">Bank details</h2>${f('bankAccount', 'Account number')}${f('ifsc', 'IFSC')}${f('bankName', 'Bank name')}${f('accountName', 'Account name')}</div></div>
  ${settingsExtras()}`;
  document.querySelectorAll('[data-s]').forEach(el => el.onchange = async () => {
    const k = el.dataset.s; db.settings[k] = k === 'dueDays' ? (el.value === '' ? '' : Math.max(0, Math.round(+el.value) || 0)) : ['nextNo', 'gstRate'].includes(k) ? +el.value : el.value; await save();
    if (k === 'name') renderChrome();
  });
  document.querySelectorAll('[data-col]').forEach(el => el.onchange = async () => { db.settings.cols = { ...(db.settings.cols || {}), [el.dataset.col]: el.checked }; await save(); });
  document.getElementById('ld').onchange = async e => { db.settings.lineDates = e.target.checked; await save(); };
  settingsExtrasBind();
}

// =====================================================================
//  Auth, vendor management, branding
// =====================================================================
let me = null;
let brand = { appName: 'NovaBill', logo: '' };
let wsId = sessionStorage.getItem('ws') || '';
const setWs = id => { wsId = id || ''; if (wsId) sessionStorage.setItem('ws', wsId); else sessionStorage.removeItem('ws'); };

async function api(method, url, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (wsId && /^\/api\/(ws|invoices|stats|dashboard)\b/.test(url)) headers['X-Workspace'] = wsId; // admin viewing a vendor
  const r = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401 && url !== '/api/login') { me = null; showLogin(); throw new Error('auth'); }
  return r;
}
// the business's settings, customers and items (bills are loaded one page / one bill at a time)
async function load() {
  const r = await api('GET', '/api/ws');
  if (r.status === 403 && wsId) { setWs(''); return load(); }
  if (!r.ok) throw new Error(await r.text());
  db = await r.json();
}
async function save() {
  const r = await api('PUT', '/api/ws', { settings: db.settings, customers: db.customers, items: db.items });
  if (!r.ok) alert('Save failed: ' + await r.text());
}
function loadError(e) {
  $app.innerHTML = `<div class="card"><h2>Could not load this page</h2><p class="err">${esc(e && e.message || 'Please check your internet connection.')}</p><button class="btn" id="retry">Try again</button></div>`;
  document.getElementById('retry').onclick = route;
}

// ---------- colour helpers / theme ----------
const hex2rgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
const rgb2hex = a => '#' + a.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
const mix = (a, b, t) => { const x = hex2rgb(a), y = hex2rgb(b); return rgb2hex(x.map((v, i) => v * (1 - t) + y[i] * t)); };
const lum = h => { const [r, g, b] = hex2rgb(h).map(v => v / 255); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const DEFAULT_THEME = '#4a25d0'; // NovaBill indigo, same family as the login page
// '#3b82f6' was the old built-in default, so it counts as "not chosen yet"
const themeColor = () => { const t = db && db.settings && db.settings.themeColor; return /^#[0-9a-f]{6}$/i.test(t || '') && t.toLowerCase() !== '#3b82f6' ? t : DEFAULT_THEME; };
function applyTheme() {
  const c = themeColor();
  const st = document.documentElement.style;
  const light = lum(c) > 0.45;
  st.setProperty('--brand', c);
  st.setProperty('--brand-d', mix(c, '#000000', 0.12));
  st.setProperty('--bar', mix(c, '#000000', 0.1));
  st.setProperty('--bg', mix(c, '#ffffff', 0.95));
  st.setProperty('--line', mix(c, '#ffffff', 0.78));
  st.setProperty('--tint', mix(c, '#ffffff', 0.9));
  st.setProperty('--tint2', mix(c, '#ffffff', 0.94));
  st.setProperty('--on-brand', light ? '#1b1b1b' : '#ffffff');
  st.setProperty('--btn-fg', light ? c : '#ffffff');
  const m = document.querySelector('meta[name="theme-color"]'); if (m) m.content = c;
}
function paperVars() {
  const c = themeColor();
  return `--pa:${mix(c, '#000000', 0.3)};--pt:${mix(c, '#ffffff', 0.55)};${logoVars()}`;
}
// logo height on the bill, chosen in the crop & resize window (64px = the original size)
const LOGO_MIN = 36, LOGO_MAX = 120, LOGO_DEF = 64;
const logoH = (s = db && db.settings) => { const v = Math.round(+(s && s.logoH) || LOGO_DEF); return Math.min(LOGO_MAX, Math.max(LOGO_MIN, v)); };
const logoVars = (h = logoH()) => `--logo-h:${h}px;--logo-w:${Math.max(200, Math.round(h * 4.2))}px`;

// ---------- logo picker (resizes in the browser, stores as data URL) ----------
function pickLogo(cb) {
  const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/png,image/jpeg,image/webp';
  inp.onchange = () => {
    const f = inp.files[0]; if (!f) return;
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, 600 / Math.max(img.width, img.height));
      const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      const url = c.toDataURL('image/png');
      if (url.length > 2e6) return alert('Image is too large, please choose a smaller one');
      cb(url);
    };
    img.onerror = () => alert('Could not read that image');
    img.src = URL.createObjectURL(f);
  };
  inp.click();
}

// ---------- business logo: choose a file, then crop & resize it before saving ----------
function uploadLogo() {
  const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/png,image/jpeg,image/webp';
  inp.onchange = () => {
    const f = inp.files[0]; if (!f) return;
    const r = new FileReader(); r.onload = () => cropLogo(r.result); r.onerror = () => alert('Could not read that image'); r.readAsDataURL(f);
  };
  inp.click();
}
const clampN = (v, a, b) => Math.min(b, Math.max(a, v));
// bounding box of the visible part of a picture (ignores transparent and near-white pixels)
function contentBox(img) {
  const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
  const g = c.getContext('2d'); g.drawImage(img, 0, 0);
  const { data, width: w, height: h } = g.getImageData(0, 0, c.width, c.height); let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const k = (y * w + x) * 4;
    if (data[k + 3] > 16 && !(data[k] > 245 && data[k + 1] > 245 && data[k + 2] > 245)) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}
// The window: drag a crop box over the logo, pick its size on the bill, see the bill header live, then save.
function cropLogo(src) {
  const s = db.settings, ASP = [['free', 'Free'], ['1', 'Square'], ['3', 'Wide 3:1'], ['4', 'Wide 4:1']];
  const d = { asp: 'free', crop: null, out: '', h: logoH() };
  const bg = document.createElement('div'); bg.className = 'dlg-bg';
  bg.innerHTML = `<div class="card dlg" role="dialog" aria-modal="true" aria-label="Crop and resize logo">
    <h2>Crop &amp; resize logo</h2>
    <p class="muted" style="margin:0 0 10px;font-size:13px">Drag the white corners or edges to crop. Drag inside the box to move it.</p>
    <div class="crop-tools"><div class="seg">${ASP.map(([v, t]) => `<button type="button" data-asp="${v}" class="${v === 'free' ? 'on' : ''}">${t}</button>`).join('')}</div>
      <button class="btn sm" type="button" data-act="trim">Auto-trim empty border</button><button class="btn sm" type="button" data-act="reset">Reset crop</button></div>
    <div class="cstage-wrap"><div class="cstage"><img alt="" draggable="false"><div class="cbox">${['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map(h => `<i data-h="${h}" class="ch ${h}"></i>`).join('')}</div></div></div>
    <p class="muted cinfo" style="font-size:12px;margin:6px 0 0;text-align:center"></p>
    <div class="field" style="margin-top:12px"><label>Size on the bill: <b class="hv">${d.h} px</b> tall <span class="muted" style="font-weight:400">(standard is ${LOGO_DEF} px)</span></label>
      <div style="display:flex;gap:10px;align-items:center"><span class="muted" style="font-size:12px">Small</span><input class="hs" type="range" min="${LOGO_MIN}" max="${LOGO_MAX}" step="2" value="${d.h}" style="flex:1;padding:0;border:0;background:none;min-height:0"><span class="muted" style="font-size:12px">Large</span></div></div>
    <label style="margin-top:4px">How it will look on the bill</label>
    <div class="dlg-paper"><div class="paper"><div class="hd"><img class="dimg" alt=""><div class="co"><b>${esc(s.name)}</b>${esc(s.address).split('\n').join('<br>')}${s.gst ? '<br>GSTIN: ' + esc(s.gst) : ''}</div></div><div class="ttl">TAX INVOICE</div></div></div>
    <div class="actions" style="margin-top:14px"><button class="btn primary" type="button" data-act="save">Save logo</button><button class="btn" type="button" data-act="cancel">Cancel</button></div></div>`;
  document.body.appendChild(bg);
  const q = sel => bg.querySelector(sel), img = q('.cstage img'), box = q('.cbox'), paperBox = q('.dlg-paper');
  const setPaper = () => paperBox.setAttribute('style', paperVars().replace(/--logo-h[^;]*;--logo-w[^;]*/, logoVars(d.h)));
  const k = () => img.clientWidth / d.nw; // screen px per picture px
  const place = () => {
    const sc = k(), c = d.crop;
    Object.assign(box.style, { left: c.x * sc + 'px', top: c.y * sc + 'px', width: c.w * sc + 'px', height: c.h * sc + 'px' });
    q('.cinfo').textContent = `Cropped area: ${Math.round(c.w)} × ${Math.round(c.h)} px (picture is ${d.nw} × ${d.nh})`;
  };
  // the cropped logo as a PNG, at most 1000px wide and small enough to save
  const makeOut = () => {
    const c = d.crop; let maxW = 1000, url = '';
    do {
      const sc = Math.min(1, maxW / c.w), cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(c.w * sc)); cv.height = Math.max(1, Math.round(c.h * sc));
      cv.getContext('2d').drawImage(img, c.x, c.y, c.w, c.h, 0, 0, cv.width, cv.height);
      url = cv.toDataURL('image/png'); maxW = Math.round(maxW * 0.75);
    } while (url.length > 1.9e6 && maxW > 120);
    d.out = url; q('.dimg').src = url;
  };
  const setAsp = v => { d.asp = v; bg.querySelectorAll('[data-asp]').forEach(b => b.classList.toggle('on', b.dataset.asp === v)); };
  const close = () => { bg.remove(); removeEventListener('resize', onResize); document.removeEventListener('keydown', onKey, true); };
  const onResize = () => { if (d.crop) place(); };
  const onKey = e => { if (e.key === 'Escape') close(); };
  addEventListener('resize', onResize); document.addEventListener('keydown', onKey, true);
  setPaper();
  img.onload = () => { d.nw = img.naturalWidth; d.nh = img.naturalHeight; d.crop = { x: 0, y: 0, w: d.nw, h: d.nh }; place(); makeOut(); };
  img.onerror = () => { close(); alert('Could not read that image'); };
  img.src = src;

  let drag = null;
  box.onpointerdown = e => { e.preventDefault(); box.setPointerCapture(e.pointerId); drag = { h: e.target.dataset.h || 'move', x: e.clientX, y: e.clientY, c: { ...d.crop } }; };
  box.onpointermove = e => {
    if (!drag) return;
    const sc = k(), dx = (e.clientX - drag.x) / sc, dy = (e.clientY - drag.y) / sc, o = drag.c, MIN = 20, hd = drag.h;
    let { x, y, w, h } = o;
    if (hd === 'move') { x = clampN(o.x + dx, 0, d.nw - o.w); y = clampN(o.y + dy, 0, d.nh - o.h); }
    else {
      if (hd.includes('w')) { x = clampN(o.x + dx, 0, o.x + o.w - MIN); w = o.x + o.w - x; }
      if (hd.includes('e')) w = clampN(o.w + dx, MIN, d.nw - o.x);
      if (hd.includes('n')) { y = clampN(o.y + dy, 0, o.y + o.h - MIN); h = o.y + o.h - y; }
      if (hd.includes('s')) h = clampN(o.h + dy, MIN, d.nh - o.y);
      if (d.asp !== 'free') { // keep the chosen shape, inside the picture
        const r = +d.asp;
        if (hd === 'n' || hd === 's') w = h * r; else h = w / r;
        const roomW = hd.includes('w') ? o.x + o.w : d.nw - x, roomH = hd.includes('n') ? o.y + o.h : d.nh - y;
        if (w > roomW) { w = roomW; h = w / r; } if (h > roomH) { h = roomH; w = h * r; }
        if (hd.includes('w')) x = o.x + o.w - w; if (hd.includes('n')) y = o.y + o.h - h;
      }
    }
    d.crop = { x, y, w, h }; place();
  };
  box.onpointerup = box.onpointercancel = () => { if (drag) { drag = null; makeOut(); } };
  bg.querySelectorAll('[data-asp]').forEach(b => b.onclick = () => {
    setAsp(b.dataset.asp); if (!d.nw) return;
    if (d.asp !== 'free') { const r = +d.asp, w = Math.min(d.nw, d.nh * r), h = w / r; d.crop = { x: (d.nw - w) / 2, y: (d.nh - h) / 2, w, h }; }
    place(); makeOut();
  });
  q('[data-act="trim"]').onclick = () => { if (!d.nw) return; const bb = contentBox(img); if (bb) { setAsp('free'); d.crop = bb; place(); makeOut(); } };
  q('[data-act="reset"]').onclick = () => { if (!d.nw) return; setAsp('free'); d.crop = { x: 0, y: 0, w: d.nw, h: d.nh }; place(); makeOut(); };
  q('.hs').oninput = e => { d.h = +e.target.value; q('.hv').textContent = d.h + ' px'; setPaper(); };
  q('[data-act="cancel"]').onclick = close;
  q('[data-act="save"]').onclick = async () => {
    if (!d.out) return;
    db.settings.logo = d.out; db.settings.logoH = d.h; close();
    await save(); renderChrome(); settings();
  };
}

// ---------- page chrome ----------
function renderChrome() {
  document.body.classList.remove('authless');
  const s = db ? db.settings : {};
  document.title = (brand.appName || 'NovaBill') + (s.name ? ' · ' + s.name : ''); // app name first, e.g. "NovaBill · Salt and Pepper Food Chain"
  const logo = s.logo ? `<img src="${esc(s.logo)}" alt="${esc(s.name)}">` : `<img class="deflogo" src="${esc(brand.logo || 'novabill-logo.png')}" alt="${esc(brand.appName)}">`;
  document.getElementById('top').innerHTML = `
    <a class="brand" href="#/dashboard">${logo}</a>
    <nav id="nav"><a href="#/dashboard">Dashboard</a><a href="#/invoices">Invoices</a><a href="#/customers">Customers</a><a href="#/items">Items</a><a href="#/settings">Settings</a>${me.role === 'admin' ? '<a href="#/vendors">Vendors</a>' : ''}</nav>
    <a class="btn primary" href="#/new"><span class="long">+ New invoice</span><span class="short">+ New</span></a>
    <button class="btn sm" id="logout" title="Sign out">Logout</button>`;
  document.getElementById('logout').onclick = logout;
  const b = document.getElementById('banner');
  b.innerHTML = wsId ? `<div class="banner">Viewing <b>${esc(s.name)}</b> as admin <button class="btn sm" id="exitws">Exit to my account</button></div>` : '';
  if (wsId) document.getElementById('exitws').onclick = async () => { setWs(''); await load(); applyTheme(); renderChrome(); location.hash = '#/vendors'; route(); };
}
async function logout() {
  try { await fetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch { }
  me = null; db = null; setWs(''); applyTheme(); showLogin();
}

// ---------- login / forced password change ----------
function brandMark() {
  return brand.logo ? `<img src="${esc(brand.logo)}" alt="" style="max-height:80px;max-width:100%">` : brand.appName === 'NovaBill' ? '<img class="applogo" src="novabill-logo.png" alt="NovaBill">' : '<img class="appicon" src="icon.png" alt="">';
}
function showLogin(msg) {
  document.body.classList.add('authless');
  document.getElementById('top').innerHTML = '';
  document.getElementById('banner').innerHTML = '';
  document.title = brand.appName + ' · Sign in';
  const own = !brand.logo && brand.appName === 'NovaBill';
  $app.innerHTML = `<div class="auth">
    <aside class="auth-side" aria-hidden="true">
      <div class="auth-bars"><i></i><i></i><i></i><i></i><i></i></div>
      <div class="auth-copy">
        <p class="auth-tag">Invoice. Analyze. Grow.</p>
        <h2>Billing made simple for every business.</h2>
        <ul>
          <li><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.500 4.500L19 7.500"/></svg>GST invoices ready in under a minute</li>
          <li><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.500 4.500L19 7.500"/></svg>See who has paid and who has not</li>
          <li><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.500 4.500L19 7.500"/></svg>Sales by month, customer and item</li>
          <li><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.500 4.500L19 7.500"/></svg>Works on your phone and your computer</li>
        </ul>
      </div>
    </aside>
    <section class="auth-main">
      <form class="login2" id="lf" autocomplete="on">
        <div class="lg">${brandMark()}</div>${own ? '' : `<h1 class="wm">${esc(brand.appName)}</h1>`}
        <h2 class="auth-h">Welcome back</h2>
        <p class="muted auth-sub">Sign in to your account to continue</p>
        <div class="field"><label for="u">Username</label><input id="u" name="username" autocomplete="username" autocapitalize="none" required autofocus placeholder="Enter username"></div>
        <div class="field"><label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required placeholder="Enter password"></div>
        <label class="auth-show"><input type="checkbox" id="show"> Show password</label>
        <div id="err" class="err">${esc(msg || '')}</div>
        <button class="btn primary" id="go">Sign in</button>
        <p class="auth-foot">Forgot your password? Ask your administrator to reset it.</p>
      </form>
    </section></div>`;
  document.getElementById('show').onchange = e => document.getElementById('p').type = e.target.checked ? 'text' : 'password';
  document.getElementById('lf').onsubmit = async e => {
    e.preventDefault();
    const go = document.getElementById('go'), err = document.getElementById('err'); go.disabled = true; err.textContent = '';
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: document.getElementById('u').value, password: document.getElementById('p').value }) });
    go.disabled = false;
    if (!r.ok) { err.textContent = await r.text(); return; }
    me = await r.json(); setWs('');
    me.mustChange ? showChangePassword(true) : startApp();
  };
}
function showChangePassword(force) {
  document.body.classList.add('authless');
  document.getElementById('top').innerHTML = '';
  $app.innerHTML = `<form class="card login" id="cf">
    <h1 style="text-align:center;margin:0 0 4px">Set your password</h1>
    <p class="muted" style="text-align:center;margin:0 0 16px">${force ? 'For security, choose your own password before you continue.' : ''}</p>
    <div class="field"><label>Current / temporary password</label><input id="o" type="password" autocomplete="current-password" required placeholder="Enter current password"></div>
    <div class="field"><label>New password (min 6 characters)</label><input id="n1" type="password" autocomplete="new-password" required minlength="6" placeholder="Enter new password"></div>
    <div class="field"><label>Confirm new password</label><input id="n2" type="password" autocomplete="new-password" required minlength="6" placeholder="Enter new password again"></div>
    <div id="err" class="err"></div>
    <button class="btn primary" style="width:100%">Save password & continue</button>
    <button type="button" class="btn" style="width:100%;margin-top:8px" id="lo">Sign out</button></form>`;
  document.getElementById('lo').onclick = logout;
  document.getElementById('cf').onsubmit = async e => {
    e.preventDefault(); const err = document.getElementById('err');
    if (document.getElementById('n1').value !== document.getElementById('n2').value) { err.textContent = 'New passwords do not match'; return; }
    const r = await api('POST', '/api/password', { oldPassword: document.getElementById('o').value, newPassword: document.getElementById('n1').value });
    if (!r.ok) { err.textContent = await r.text(); return; }
    me = await r.json(); startApp();
  };
}

// ---------- vendors (admin) ----------
const genPw = () => { const c = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; return Array.from(crypto.getRandomValues(new Uint8Array(10)), v => c[v % c.length]).join(''); };
// ---------- admin: vendor profile, activity, feature switches, edit + monthly report ----------
const VPROF = [['contact', 'Contact person', 'text'], ['phone', 'Phone', 'tel'], ['email', 'Email', 'email'], ['gst', 'GSTIN', 'text'], ['city', 'City', 'text']];
const VFEAT = [
  { k: 'docs', short: 'Word / Excel', t: 'Download as Word / Excel', s: 'PDF download always stays on' },
  { k: 'quotepo', short: 'Quote / PO', t: 'Quote No. / PO No. on bills', s: 'Optional fields on the invoice' },
  { k: 'stock', short: 'Stock', t: 'Stock (material in / out)', s: 'Coming soon', soon: true },
  { k: 'jobwork', short: 'Job work', t: 'Job work (orders, delivery challans)', s: 'Coming soon', soon: true },
];
const INACTIVE_DAYS = 14;
// is a feature on for the signed-in user? (admin always has everything)
const feat = k => !me || me.role === 'admin' || !me.features || me.features[k] !== false;
const agoText = d => d <= 0 ? 'today' : d === 1 ? '1 day ago' : d + ' days ago';
function vendorRow(u) {
  const p = u.profile || {}, lb = u.lastBill ? daysBetween(u.lastBill, today()) : null, ll = u.lastLoginAt ? daysBetween(localIso(new Date(u.lastLoginAt)), today()) : null;
  const sub = [p.contact, p.phone && 'Ph: ' + p.phone, p.email, p.city, p.gst && 'GST: ' + p.gst].filter(Boolean).join(' · ');
  const q = [u.name, u.company, u.username, p.contact, p.phone, p.email, p.city, p.gst].filter(Boolean).join(' ').toLowerCase();
  return `<tr data-q="${esc(q)}">
    <td data-k="Company"><b>${esc(u.name)}</b>${u.company && u.company !== u.name ? `<span class="vsub">Bills as: ${esc(u.company)}</span>` : ''}<span class="vsub">${sub ? esc(sub) : '<i>No profile details</i>'}</span></td>
    <td data-k="Username">${esc(u.username)}</td>
    <td data-k="Activity" class="when"><small>Last login</small>${u.lastLoginAt ? `${fmtDate(localIso(new Date(u.lastLoginAt)))} <span class="muted">(${agoText(ll)})</span>` : '<span class="muted">Not since this update</span>'}
      <small>Last bill</small>${u.lastBill ? `${fmtDate(u.lastBill)} <span class="muted">(${agoText(lb)})</span>` : '<span class="muted">No bills</span>'}${lb !== null && lb > INACTIVE_DAYS ? `<span class="tagi">Inactive ${lb} days</span>` : ''}</td>
    <td data-k="Invoices" class="n">${u.invoices}</td><td data-k="Billed" class="n">₹${money0(u.billed)}</td><td data-k="Pending" class="n">₹${money0(u.pending)}</td>
    <td data-k="Status"><span class="badge ${u.active ? 'paid' : 'overdue'}">${u.active ? 'active' : 'disabled'}</span></td>
    <td data-k="Features"><div class="chips">${VFEAT.map(f => `<span class="chip${f.soon ? ' soon' : u.features && u.features[f.k] === false ? ' off' : ''}" title="${esc(f.t)}${f.soon ? ' (coming soon)' : ''}">${f.short}</span>`).join('')}</div></td>
    <td class="acts"><button class="btn sm" data-open="${u.id}">Open</button><button class="btn sm" data-edit="${u.id}">Edit / Features</button><button class="btn sm" data-rep="${u.id}">Monthly report</button><button class="btn sm" data-tog="${u.id}">${u.active ? 'Disable' : 'Enable'}</button><button class="btn sm" data-pw="${u.id}">Reset password</button><button class="btn sm danger" data-del="${u.id}">Delete</button></td></tr>`;
}
// small window (Escape or Close button closes it)
function vdialog(html) {
  const bg = document.createElement('div'); bg.className = 'dlg-bg';
  bg.innerHTML = `<div class="card dlg" role="dialog" aria-modal="true">${html}</div>`;
  document.body.appendChild(bg);
  const close = () => { bg.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey = e => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey, true);
  bg.querySelectorAll('[data-act="close"]').forEach(b => b.onclick = close);
  return { bg, close };
}
function editVendor(u, reload) {
  const p = u.profile || {}, on = k => !(u.features && u.features[k] === false);
  const f = (k, l, v, t = 'text', ph = 'Optional') => `<div class="field"><label>${l}</label><input data-f="${k}" type="${t}" value="${esc(v || '')}" placeholder="${ph}"></div>`;
  const { bg, close } = vdialog(`<h2>Edit vendor: ${esc(u.name)}</h2>
    <div class="row">${f('company', 'Company name *', u.name, 'text', 'Enter company name')}${f('username', 'Username *', u.username, 'text', 'Enter username')}</div>
    <div class="row">${VPROF.slice(0, 3).map(([k, l, t]) => f(k, l, p[k], t)).join('')}</div>
    <div class="row">${VPROF.slice(3).map(([k, l, t]) => f(k, l, p[k], t)).join('')}</div>
    <h2 style="margin-top:8px">Features for this vendor</h2>
    ${VFEAT.map(x => `<div class="feat"><div><b>${x.t}</b><small>${x.s}</small></div><label class="tgl${x.soon ? ' dis' : ''}"><input type="checkbox" data-ft="${x.k}" ${x.soon ? 'disabled' : on(x.k) ? 'checked' : ''}><i></i><span>${x.soon ? 'Soon' : on(x.k) ? 'On' : 'Off'}</span></label></div>`).join('')}
    <p class="muted" style="font-size:12px;margin:8px 0 0">Off = the button / field is hidden for this vendor. Their bills and data are never deleted.</p>
    <p class="err" data-msg style="margin:8px 0 0"></p>
    <div class="actions" style="margin-top:12px"><button class="btn primary" type="button" data-act="save">Save</button><button class="btn" type="button" data-act="close">Cancel</button></div>`);
  bg.querySelectorAll('[data-ft]').forEach(cb => cb.onchange = () => { cb.parentElement.querySelector('span').textContent = cb.checked ? 'On' : 'Off'; });
  bg.querySelector('[data-act="save"]').onclick = async () => {
    const v = k => bg.querySelector(`[data-f="${k}"]`).value.trim(), msg = bg.querySelector('[data-msg]');
    if (!v('company') || !v('username')) { msg.textContent = 'Company name and username are required'; return; }
    if (v('email') && !emailOk(v('email'))) { msg.textContent = 'Please check the email address'; return; }
    if (v('phone') && !phoneOk(v('phone'))) { msg.textContent = 'Please check the phone number'; return; }
    const features = {}; VFEAT.filter(x => !x.soon).forEach(x => { features[x.k] = bg.querySelector(`[data-ft="${x.k}"]`).checked; });
    const r = await api('PATCH', '/api/admin/users/' + u.id, { company: v('company'), username: v('username'), profile: Object.fromEntries(VPROF.map(([k]) => [k, v(k)])), features });
    if (!r.ok) { msg.textContent = await r.text(); return; }
    close(); reload(`✅ Saved <b>${esc(v('company'))}</b>.`);
  };
}
async function vendorReport(u) {
  const r = await api('GET', '/api/admin/users/' + u.id + '/report');
  if (!r.ok) return alert(await r.text());
  const d = await r.json(), T = d.months.reduce((a, m) => ({ bills: a.bills + m.bills, billed: a.billed + m.billed, received: a.received + m.received }), { bills: 0, billed: 0, received: 0 });
  const { bg } = vdialog(`<h2>Monthly report: ${esc(d.company)}</h2>
    ${d.months.length ? `<div class="scroll"><table class="mtable"><thead><tr><th>Month</th><th class="n">Bills</th><th class="n">Billed</th><th class="n">Received</th><th class="n">Pending</th></tr></thead><tbody>
    ${d.months.map(m => `<tr><td><b>${monthLabel(m.month)}</b></td><td class="n">${m.bills}</td><td class="n">₹${money0(m.billed)}</td><td class="n" style="color:var(--green)">₹${money0(m.received)}</td><td class="n">₹${money0(m.pending)}</td></tr>`).join('')}
    <tr class="tf"><td>Total</td><td class="n">${T.bills}</td><td class="n">₹${money0(T.billed)}</td><td class="n">₹${money0(T.received)}</td><td class="n">₹${money0(T.billed - T.received)}</td></tr></tbody></table></div>
    <p class="muted" style="font-size:12px;margin:8px 0 0">Bill totals include GST (rounded), the same as the vendor's own dashboard.</p>` : '<p class="muted">No bills yet.</p>'}
    <div class="actions" style="margin-top:12px">${d.months.length ? '<button class="btn primary" type="button" data-act="xl">Download as Excel</button>' : ''}<button class="btn" type="button" data-act="close">Close</button></div>`);
  const xl = bg.querySelector('[data-act="xl"]');
  if (xl) xl.onclick = async () => {
    xl.disabled = true; const label = xl.textContent; xl.textContent = 'Preparing…';
    try {
      await loadLib('vendor/xlsx.full.min.js'); const X = window.XLSX;
      const rows = [['Month', 'Bills', 'Billed (₹)', 'Received (₹)', 'Pending (₹)'], ...d.months.slice().reverse().map(m => [monthLabel(m.month), m.bills, m.billed, m.received, m.pending]), [], ['Total', T.bills, T.billed, T.received, T.billed - T.received]];
      const ws = X.utils.aoa_to_sheet(rows); ws['!cols'] = [{ wch: 12 }, { wch: 8 }, { wch: 14 }, { wch: 14 }, { wch: 14 }];
      for (let i = 1; i < rows.length; i++) for (let c = 2; c <= 4; c++) { const x = ws[X.utils.encode_cell({ r: i, c })]; if (x && x.t === 'n') x.z = '#,##0'; }
      const wb = X.utils.book_new(); X.utils.book_append_sheet(wb, ws, 'Monthly report');
      saveBlob(new Blob([X.write(wb, { bookType: 'xlsx', type: 'array' })], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), safeFile(d.company.replace(/\s+/g, '_') + '_monthly_report') + '.xlsx');
    } catch (e) { console.error('xlsx', e); alert('Could not make the Excel file. Please try again.'); }
    finally { xl.disabled = false; xl.textContent = label; }
  };
}

async function vendors(notice) {
  if (me.role !== 'admin') { location.hash = '#/dashboard'; return; }
  if (wsId) { setWs(''); await load(); applyTheme(); renderChrome(); }
  const list = (await (await api('GET', '/api/admin/users')).json()).filter(u => u.role === 'vendor');
  const bl = brand.logo;
  $app.innerHTML = `<h1>Vendors</h1>
  <div class="card"><h2>Add a vendor</h2>
    <form id="nv"><div class="row" style="align-items:flex-end">
      <div class="field" style="flex:2"><label>Company name *</label><input id="v_co" required placeholder="Enter company name"></div>
      <div class="field"><label>Username *</label><input id="v_us" required autocapitalize="none" placeholder="Enter username"></div>
      <div class="field"><label>Password *</label><input id="v_pw" required minlength="6" value="${genPw()}" placeholder="Enter password"></div>
      <div class="field" style="flex:0 0 auto;min-width:0"><button class="btn primary">+ Create vendor</button></div></div>
    <div class="row" style="align-items:flex-end">${VPROF.map(([k, l, t]) => `<div class="field"><label>${l}</label><input id="vp_${k}" type="${t}" placeholder="Optional"></div>`).join('')}</div></form>
    <p class="muted" style="font-size:12px;margin:0">Share the username and password with the vendor yourself. They can change it later from Settings if they want.</p>
    <div id="msg" class="${notice ? 'ok' : ''}">${notice || ''}</div></div>
  <div class="card"><div class="vhead"><h2 style="margin:0">Vendor accounts (${list.length})</h2>${list.length > 1 ? '<input id="vq" type="search" placeholder="Search name, username, phone, GSTIN, city">' : ''}</div>
  ${list.length ? `<table class="stack vendT2"><thead><tr><th>Company</th><th>Username</th><th>Activity</th><th class="n">Invoices</th><th class="n">Billed</th><th class="n">Pending</th><th>Status</th><th>Features</th><th></th></tr></thead><tbody>
  ${list.map(u => vendorRow(u)).join('')}</tbody></table>
  <p class="muted" style="margin:10px 0 0;font-size:12px">“Inactive” shows when a vendor has made no bill for more than ${INACTIVE_DAYS} days.</p>` : '<p class="muted">No vendors yet. Add your first vendor above.</p>'}</div>
  <div class="card"><h2>Login page branding</h2>
    <div class="row" style="align-items:center">
      <div class="field"><label>App name</label><input id="b_name" value="${esc(brand.appName)}" placeholder="Enter app name"></div>
      <div style="flex:0 0 200px;min-width:0"><div class="logoprev">${bl ? `<img src="${esc(bl)}" alt="">` : '<img src="icon.png" alt="" style="height:56px"><span class="muted" style="margin-left:10px;font-size:12px">Default icon</span>'}</div></div>
      <div><button class="btn" id="b_up">Upload logo</button> <button class="btn" id="b_rm">Remove</button></div></div>
    <div style="margin-top:12px"><button class="btn primary" id="b_save">Save branding</button></div></div>`;
  const reload = n => vendors(n);
  document.getElementById('nv').onsubmit = async e => {
    e.preventDefault();
    const body = { company: v_co.value, username: v_us.value, password: v_pw.value, profile: Object.fromEntries(VPROF.map(([k]) => [k, document.getElementById('vp_' + k).value])) };
    const bad = body.profile.email.trim() && !emailOk(body.profile.email) ? 'Please check the email address' : body.profile.phone.trim() && !phoneOk(body.profile.phone) ? 'Please check the phone number' : '';
    if (bad) { const m = document.getElementById('msg'); m.className = 'err'; m.textContent = bad; return; }
    const r = await api('POST', '/api/admin/users', body);
    if (!r.ok) { const m = document.getElementById('msg'); m.className = 'err'; m.textContent = await r.text(); return; }
    reload(`✅ Vendor created. Share these login details — Username: <b>${esc(body.username)}</b> &nbsp; Password: <b>${esc(body.password)}</b>`);
  };
  const vq = document.getElementById('vq');
  if (vq) vq.oninput = () => { const t = vq.value.trim().toLowerCase(); document.querySelectorAll('.vendT2 tbody tr').forEach(tr => { tr.style.display = !t || tr.dataset.q.includes(t) ? '' : 'none'; }); };
  document.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => editVendor(list.find(x => x.id === b.dataset.edit), reload));
  document.querySelectorAll('[data-rep]').forEach(b => b.onclick = () => vendorReport(list.find(x => x.id === b.dataset.rep)));
  document.querySelectorAll('[data-open]').forEach(b => b.onclick = async () => { setWs(b.dataset.open); await load(); applyTheme(); renderChrome(); location.hash = '#/dashboard'; route(); });
  document.querySelectorAll('[data-tog]').forEach(b => b.onclick = async () => {
    const u = list.find(x => x.id === b.dataset.tog);
    if (u.active && !confirm(`Disable ${u.company || u.name}? They will be signed out and cannot log in.`)) return;
    const r = await api('PATCH', '/api/admin/users/' + u.id, { active: !u.active }); if (!r.ok) alert(await r.text()); reload();
  });
  document.querySelectorAll('[data-pw]').forEach(b => b.onclick = async () => {
    const u = list.find(x => x.id === b.dataset.pw);
    const pw = prompt(`New password for ${u.username} (min 6 characters):`, genPw()); if (!pw) return;
    const r = await api('PATCH', '/api/admin/users/' + u.id, { password: pw });
    if (!r.ok) return alert(await r.text());
    reload(`✅ Password reset for <b>${esc(u.username)}</b>. New password: <b>${esc(pw)}</b>`);
  });
  document.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
    const u = list.find(x => x.id === b.dataset.del);
    if (prompt(`This removes login for "${u.company || u.name}". Their data file is kept on the server as an archive.\nType DELETE to confirm:`) !== 'DELETE') return;
    const r = await api('DELETE', '/api/admin/users/' + u.id); if (!r.ok) alert(await r.text()); reload();
  });
  let newLogo = bl;
  document.getElementById('b_up').onclick = () => pickLogo(url => { newLogo = url; document.querySelector('.logoprev').innerHTML = `<img src="${url}" alt="">`; });
  document.getElementById('b_rm').onclick = () => { newLogo = ''; document.querySelector('.logoprev').innerHTML = '<span class="muted">No logo</span>'; };
  document.getElementById('b_save').onclick = async () => {
    const r = await api('PUT', '/api/admin/brand', { appName: document.getElementById('b_name').value, logo: newLogo });
    if (!r.ok) return alert(await r.text());
    brand = await r.json(); reload('✅ Login page branding saved');
  };
}

// ---------- settings: logo/colour + account cards ----------
function settingsExtras() {
  const s = db.settings;
  return `<div class="card"><h2>Logo & colour</h2>
    <div class="row" style="align-items:center">
      <div style="flex:0 0 220px;min-width:0"><div class="logoprev" id="lp">${s.logo ? `<img src="${esc(s.logo)}" alt="">` : '<span class="muted">No logo yet. The app shows the default logo, and invoices print your company name</span>'}</div></div>
      <div><button class="btn" id="upl">Upload logo</button> ${s.logo ? '<button class="btn" id="crl">Crop / resize logo</button> <button class="btn danger" id="rml">Remove</button>' : ''}
        <p class="muted" style="font-size:12px;margin:8px 0 0">PNG or JPG. A transparent PNG looks best on invoices.<br>After choosing the file you can crop it and set its size on the bill${s.logo ? ` (now ${logoH()} px tall)` : ''}.</p></div>
      <div class="field" style="max-width:200px"><label>Brand colour (menu, buttons, invoice accents)</label><input type="color" id="clr" value="${esc(themeColor())}" style="height:42px;padding:3px"></div>
    </div></div>
  <div class="card"><h2>Account</h2>
    <p style="margin:0 0 10px">Signed in as <b>${esc(me.username)}</b> (${me.role})</p>
    <form id="pwf"><div class="row" style="align-items:flex-end">
      <div class="field"><label>Current password</label><input id="pw0" type="password" autocomplete="current-password" required placeholder="Enter current password"></div>
      <div class="field"><label>New password (min 6)</label><input id="pw1" type="password" autocomplete="new-password" minlength="6" required placeholder="Enter new password"></div>
      <div class="field" style="flex:0 0 auto;min-width:0"><button class="btn">Change password</button></div></div></form>
    <div id="pwmsg"></div>
    <div style="margin-top:8px"><button class="btn" id="dl">Download my data (backup)</button> <button class="btn danger" id="lo2">Sign out</button></div></div>`;
}
function settingsExtrasBind() {
  document.getElementById('upl').onclick = uploadLogo;
  const cr = document.getElementById('crl'); if (cr) cr.onclick = () => cropLogo(db.settings.logo);
  const rm = document.getElementById('rml'); if (rm) rm.onclick = async () => { db.settings.logo = ''; delete db.settings.logoH; await save(); renderChrome(); settings(); };
  document.getElementById('clr').onchange = async e => { db.settings.themeColor = e.target.value; await save(); applyTheme(); };
  document.getElementById('lo2').onclick = logout;
  document.getElementById('dl').onclick = () => {
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(db, null, 2)], { type: 'application/json' }));
    a.download = (db.settings.name || 'billing').replace(/\W+/g, '_') + '-backup.json'; a.click();
  };
  document.getElementById('pwf').onsubmit = async e => {
    e.preventDefault(); const m = document.getElementById('pwmsg');
    const r = await api('POST', '/api/password', { oldPassword: pw0.value, newPassword: pw1.value });
    m.className = r.ok ? 'ok' : 'err'; m.textContent = r.ok ? '✅ Password changed' : await r.text(); if (r.ok) e.target.reset();
  };
}

// ---------- boot ----------
async function startApp() {
  if (wsId && me.role !== 'admin') setWs('');
  document.body.classList.remove('authless');
  if (!document.getElementById('top').innerHTML) document.getElementById('top').innerHTML = '<span class="sk" style="width:150px;height:34px;margin:4px 0"></span>';
  $app.innerHTML = skeleton(((location.hash.replace(/^#\/?/, '') || 'dashboard').split('/')[0]));
  await load(); applyTheme(); renderChrome(); route();
}
async function boot() {
  try { brand = await (await fetch('/api/brand')).json(); } catch { }
  const r = await fetch('/api/me');
  if (r.status !== 200) return showLogin();
  me = await r.json();
  if (me.mustChange) return showChangePassword(true);
  startApp();
}
boot();
