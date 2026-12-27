#!/usr/bin/env node
// Usage: node build-review.mjs review.json output.html
// Builds a self-contained review page from firefly_review_data. Stops without writing when the figures do not add up.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const C = (v) => Math.round(Number(v) * 100);
const sum = (rows, f) => rows.reduce((s, r) => s + f(r), 0);
const NONE = 'Not categorised';
const LABELS = {
  spent: 'spent', money_in: 'Money in', money_out: 'Spending', result: 'Result', balance: 'Balance', transfers_in: 'From your other accounts', transfers_out: 'To your other accounts',
  one_offs: 'One-offs', by_month: 'Month by month', where_to: 'Where the money went', where_from: 'Where the money came from', balances: 'Account balances', biggest: 'Largest expenses',
  compared: 'Compared with the previous period', notes: 'About these figures', table: 'Show as table', detail: 'Show the detail per category', uncategorised: NONE,
  month: 'Month', category: 'Category', account: 'Account', start: 'Start', end: 'End', change: 'Change', now: 'Now', before: 'Before', total: 'Total', date: 'Date', what: 'What', amount: 'Amount', part: 'Part', without: 'without one-offs', was: 'at the start',
};

export function prepare({ title, data, exclude = [], one_offs = [], rename = {}, notes = [], locale = 'en-GB', labels = {} }) {
  const L = { ...LABELS, ...labels };
  const errors = [];
  const check = (what, a, b) => { if (a !== b) errors.push(`${what}: ${a / 100} is not ${b / 100}`); };
  if (!title || !data?.groups?.length) throw new Error('review.json needs "title" and "data" (the result of firefly_review_data).');
  const groupOf = (e, what) => {
    const g = data.groups.find((x) => x.name === e.group) || (data.groups.length === 1 && !e.group ? data.groups[0] : null);
    if (!g) errors.push(`${what}: unknown group "${e.group}"`);
    return g;
  };
  for (const e of [...exclude.map((x) => ({ ...x, what: 'exclude' })), ...one_offs.map((x) => ({ ...x, what: 'one_offs' }))]) {
    if (groupOf(e, e.what) && !(C(e.amount) > 0)) errors.push(`${e.what}: amount must be a positive number`);
    if (!/^\d{4}-\d{2}$/.test(e.month || '')) errors.push(`${e.what}: "${e.reason || e.label || e.category || e.source}" needs a month (YYYY-MM)`);
    if (e.what === 'exclude' ? !e.category === !e.source : !e.category) errors.push(`${e.what}: give ${e.what === 'exclude' ? 'either a category (spending) or a source (income)' : 'a category'}`);
  }
  if (errors.length) throw new Error(errors.join('\n'));

  const inPeriod = (m) => m >= data.start.slice(0, 7) && m <= data.end.slice(0, 7);
  const inPrevious = (m) => m >= data.previous_period.start.slice(0, 7) && m <= data.previous_period.end.slice(0, 7);

  const groups = data.groups.map((g) => {
    const uncat = (list, v) => [...list.map((x) => ({ name: x.name, c: C(x.amount) })), ...(C(v) ? [{ name: NONE, c: C(v) }] : [])];
    const cats = uncat(g.categories, g.uncategorised);
    const prev = uncat(g.previous.categories, g.previous.uncategorised);
    const src = uncat(g.sources, 0);
    const months = g.months.map((m) => ({ month: m.month, in: C(m.income), out: C(m.expenses), tr: C(m.transfers_net), one: 0 }));
    let income = C(g.income);
    let expenses = C(g.expenses);
    let prevIn = C(g.previous.income);
    let prevOut = C(g.previous.expenses);

    // The figures as Firefly III reported them; this also catches copying mistakes.
    check(`${g.name}, categories`, sum(cats, (x) => x.c), expenses);
    check(`${g.name}, sources`, sum(src, (x) => x.c), income);
    check(`${g.name}, previous categories`, sum(prev, (x) => x.c), prevOut);
    const own = months.filter((m) => inPeriod(m.month));
    check(`${g.name}, income per month`, sum(own, (m) => m.in), income);
    check(`${g.name}, spending per month`, sum(own, (m) => m.out), expenses);
    check(`${g.name}, transfers per month`, sum(own, (m) => m.tr), C(g.transfers_net));
    const first = sum(g.balances, (b) => C(b.start));
    const final = sum(g.balances, (b) => C(b.end));
    check(`${g.name}, change in balances`, final - first, income - expenses + C(g.transfers_net) + C(g.unexplained));

    const mine = (e) => groupOf(e) === g;
    const take = (rows, name, c) => {
      const r = rows.find((x) => x.name === name);
      if (!r || r.c < c) errors.push(`${g.name}: cannot take ${c / 100} from "${name}" (${r ? r.c / 100 : 'not found'})`);
      else r.c -= c;
    };
    const left = [];
    for (const e of exclude.filter(mine)) {
      const c = C(e.amount);
      const m = months.find((x) => x.month === e.month);
      if (inPeriod(e.month)) {
        if (e.category) { take(cats, e.category, c); expenses -= c; } else { take(src, e.source, c); income -= c; }
        const reason = e.reason || e.category || e.source;
        const same = left.find((x) => x.reason === reason && x.c > 0 === !!e.category);
        if (same) same.c += e.category ? c : -c; else left.push({ c: e.category ? c : -c, reason });
      } else if (inPrevious(e.month)) {
        if (e.category) { take(prev, e.category, c); prevOut -= c; } else prevIn -= c;
      } else if (!m) errors.push(`${g.name}: month ${e.month} is not in this review`);
      if (m) { const k = e.category ? 'out' : 'in'; m[k] -= c; if (m[k] < 0) errors.push(`${g.name}: more is excluded in ${e.month} than there was`); }
    }
    const ones = {};
    for (const e of one_offs.filter(mine)) {
      const c = C(e.amount);
      const m = months.find((x) => x.month === e.month);
      if (!inPeriod(e.month) || !m) { errors.push(`${g.name}: one-off month ${e.month} is not in this period`); continue; }
      ones[e.category] = (ones[e.category] || 0) + c;
      if (ones[e.category] > (cats.find((x) => x.name === e.category)?.c || 0)) errors.push(`${g.name}: one-off "${e.label || e.category}" is larger than "${e.category}"`);
      m.one += c;
      if (m.one > m.out) errors.push(`${g.name}: one-offs in ${e.month} are larger than the spending`);
    }

    // "Housing - Mortgage" is shown under Housing. rename can give another "Group - Name".
    const tree = {};
    const put = (rows, key) => {
      for (const r of rows) {
        const shown = r.name === NONE ? NONE : rename[r.name] || r.name;
        const [head, ...rest] = shown.split(' - ');
        const t = (tree[head] ||= { name: head, now: 0, before: 0, one: 0, items: {} });
        const label = rest.join(' - ') || head;
        const it = (t.items[label] ||= { name: label, now: 0, before: 0 });
        t[key] += r.c; it[key] += r.c;
        if (key === 'now') t.one += ones[r.name] || 0;
      }
    };
    put(cats, 'now'); put(prev, 'before');
    const byNow = (a, b) => (a.name === NONE) - (b.name === NONE) || b.now - a.now || b.before - a.before;
    const tops = Object.values(tree).map((t) => ({ ...t, items: Object.values(t.items).filter((i) => i.now || i.before).sort(byNow) })).filter((t) => t.now || t.before).sort(byNow);

    const s = {};
    for (const r of src) { const n = rename[r.name] || r.name; s[n] = (s[n] || 0) + r.c; }
    const sources = Object.entries(s).map(([name, c]) => ({ name, c })).filter((x) => x.c).sort((a, b) => b.c - a.c);
    if (sources.length > 8) sources.splice(7, sources.length, { name: 'Other', c: sum(sources.slice(7), (x) => x.c) });

    return {
      name: g.name, currency: g.currency, income, expenses, tr: C(g.transfers_net), one: sum(Object.values(ones), (x) => x), prevIn, prevOut, first, final, months, tops, sources, left, unexplained: C(g.unexplained),
      balances: g.balances.map((b) => ({ name: b.name, start: C(b.start), end: C(b.end) })).filter((b) => b.start || b.end),
      largest: g.largest_expenses.filter((x) => !exclude.some((e) => mine(e) && e.category === (x.category || NONE) && e.month === x.date.slice(0, 7) && C(e.amount) === C(x.amount))).slice(0, 10).map((x) => ({ date: x.date, what: x.to || x.description, cat: rename[x.category] || x.category || NONE, c: C(x.amount) })),
    };
  });
  if (errors.length) throw new Error(errors.join('\n'));
  return { title, L, locale, type: data.type, start: data.start, end: data.end, complete: data.complete, previous: data.previous_period, groups, notes };
}

const CSS = `:root{color-scheme:light;--plane:#f9f9f9;--card:#fff;--ink:#191919;--ink2:#666;--grid:#e7e7e7;--axis:#c2c2c2;--bd:rgba(11,11,11,.1);--in:#257de0;--out:#f47230;--to:#00b894;--one:#6a4ce2}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--plane:#0b0b0b;--card:#191919;--ink:#efefef;--ink2:#9c9c9c;--grid:#303030;--axis:#474747;--bd:rgba(255,255,255,.1);--in:#338ced;--out:#e76624;--to:#00a888;--one:#9887ef}}
*{box-sizing:border-box}body{margin:0;background:var(--plane);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1040px;margin:auto;padding:36px 20px 48px}h1{font-size:28px;margin:0}h2{font-size:23px;margin:44px 0 0}h3{font-size:17px;margin:0 0 2px}p{margin:0}.sub{color:var(--ink2);font-size:13.5px}.lead{font-size:40px;font-weight:600;line-height:1.15;margin-top:10px}
.card{background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:20px;min-width:0;margin-top:16px;overflow-x:auto}.k{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));margin-top:16px}.k .card{margin:0}.v{font-size:27px;font-weight:600;line-height:1.3}
.lg{display:flex;flex-wrap:wrap;gap:16px;font-size:13px;color:var(--ink2);margin:12px 0 4px}.lg i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px}
svg{display:block;width:100%;height:auto}svg text{fill:var(--ink2);font-size:12px}svg .n{fill:var(--ink)}[data-t]{outline:none}[data-t]:hover .m,[data-t]:focus .m{opacity:.75}[data-t]:focus-visible{outline:2px solid var(--in);outline-offset:1px}
.r{display:grid;grid-template-columns:minmax(0,190px) minmax(0,1fr);gap:12px;align-items:center;padding:7px 0;font-size:14px}.r>div:first-child{overflow-wrap:anywhere}.b{display:flex;align-items:center;gap:2px;height:18px}.b .m{height:18px;min-width:2px}.b .m:last-of-type{border-radius:0 4px 4px 0}.b span{padding-left:8px;font-variant-numeric:tabular-nums;white-space:nowrap}
table{border-collapse:collapse;width:100%;font-size:14px;margin-top:8px}th{font-weight:400;color:var(--ink2);text-align:left}td,th{padding:7px 0;border-bottom:1px solid var(--grid)}td+td,th+th{padding-left:10px}.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}tr:last-child td{border:0}.tot td{font-weight:600}.in td:first-child{padding-left:18px}
details{margin-top:14px}summary{cursor:pointer;font-size:13.5px;color:var(--ink2)}ul{margin:10px 0 0;padding-left:18px}li{margin:5px 0}
@media(max-width:560px){.r{grid-template-columns:minmax(0,104px) minmax(0,1fr);gap:8px;font-size:13px}main{padding:24px 12px 32px}.card{padding:16px}.k{grid-template-columns:1fr 1fr;gap:10px}.k .card{padding:12px}.v{font-size:21px}}
#tip{position:fixed;pointer-events:none;background:var(--card);border:1px solid var(--axis);border-radius:8px;padding:8px 11px;font-size:13px;display:none;z-index:9;max-width:290px;white-space:pre-line;font-variant-numeric:tabular-nums}`;

// Runs in the page. All text goes in through textContent, so names from the bank cannot inject markup.
function page(R) {
  const L = R.L;
  const el = (p, t, c, x) => { const e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; p.append(e); return e; };
  const sv = (p, t, a, x) => { const e = document.createElementNS('http://www.w3.org/2000/svg', t); for (const k in a) e.setAttribute(k, a[k]); if (x != null) e.textContent = x; p.append(e); return e; };
  const main = document.querySelector('main');
  const hit = (e, t) => { e.dataset.t = t; e.setAttribute('tabindex', 0); e.setAttribute('role', 'img'); e.setAttribute('aria-label', t.replace(/\n/g, ', ')); };
  const day = (d) => new Date(d + 'T12:00:00').toLocaleDateString(R.locale, { day: 'numeric', month: 'short', year: 'numeric' });
  const mon = (m) => new Date(m + '-15T12:00:00').toLocaleDateString(R.locale, { month: 'short' });
  const table = (p, head, rows, text = 1) => { const t = el(p, 'table'); const h = el(t, 'tr'); head.forEach((x, i) => el(h, 'th', i >= text ? 'num' : '', x)); rows.forEach(([cells, c]) => { const r = el(t, 'tr', c); cells.forEach((x, i) => el(r, 'td', i >= text ? 'num' : '', x)); }); };
  const legend = (p, items) => { const l = el(p, 'div', 'lg'); items.forEach(([c, t]) => { const s = el(l, 'span'); el(s, 'i').style.background = `var(--${c})`; s.append(t); }); };
  const card = (h) => { const c = el(main, 'div', 'card'); el(c, 'h3', '', h); return c; };

  el(main, 'h1', '', R.title);
  el(main, 'p', 'sub', `${day(R.start)} – ${day(R.end)}`);
  for (const g of R.groups) {
    const nf = new Intl.NumberFormat(R.locale, { style: 'currency', currency: g.currency, maximumFractionDigits: 0 });
    const f = (c) => { const v = Math.round(Math.abs(c) / 100); return (c < 0 && v ? '−' : '') + nf.format(v); };
    const sg = (c) => (c > 0 ? '+' : '') + f(c);
    if (R.groups.length > 1) el(main, 'h2', '', g.name);
    el(main, 'div', 'lead', `${f(g.expenses)} ${L.spent}`);
    const res = g.income - g.expenses + g.tr;
    const k = el(main, 'div', 'k');
    const tile = (a, b, c) => { const t = el(k, 'div', 'card'); el(t, 'p', 'sub', a); el(t, 'div', 'v', b); el(t, 'p', 'sub', c); };
    tile(L.money_in, f(g.income), g.prevIn ? `${L.before}: ${f(g.prevIn)}` : '');
    if (g.tr) tile(g.tr > 0 ? L.transfers_in : L.transfers_out, f(Math.abs(g.tr)), '');
    tile(L.result, sg(res), g.one ? `${sg(res + g.one)} ${L.without}` : '');
    tile(L.balance, f(g.final), `${f(g.first)} ${L.was}`);

    // Month by month
    const hasTo = g.months.some((m) => m.tr < 0); const hasFrom = g.months.some((m) => m.tr > 0); const hasOne = g.months.some((m) => m.one);
    const c1 = card(L.by_month);
    legend(c1, [['in', L.money_in], ['out', L.money_out], ...(hasTo || hasFrom ? [['to', hasTo && hasFrom ? `${L.transfers_in} / ${L.transfers_out}` : hasTo ? L.transfers_out : L.transfers_in]] : []), ...(hasOne ? [['one', L.one_offs]] : [])]);
    const W = 960, H = 300, X = 64, B = 28, T = 24;
    const top = Math.max(100, ...g.months.map((m) => Math.max(m.in + Math.max(m.tr, 0), m.out + Math.max(-m.tr, 0))));
    const p10 = 10 ** Math.floor(Math.log10(top / 4)); const step = [1, 2, 2.5, 5, 10].map((x) => x * p10).find((x) => x * 4 >= top); const max = Math.ceil(top / step) * step;
    const y = (v) => T + (H - T - B) * (1 - v / max); const gap = (2 * max) / (H - T - B);
    const s = sv(c1, 'svg', { viewBox: `0 0 ${W} ${H}` });
    for (let v = 0; v <= max + 1; v += step) { sv(s, 'line', { x1: X, x2: W, y1: y(v), y2: y(v), stroke: v ? 'var(--grid)' : 'var(--axis)' }); sv(s, 'text', { x: X - 8, y: y(v) + 4, 'text-anchor': 'end' }, f(v)); }
    const bw = (W - X) / g.months.length; const w = 22;
    const stack = (e, x, segs) => {
      let c = 0; const use = segs.filter((q) => q[0] > 0);
      use.forEach(([v, col], j) => { const b = y(c + (j && v > gap ? gap : 0)); const a = Math.min(y(c + v), b); const r = j === use.length - 1 ? Math.min(4, b - a) : 0; sv(e, 'path', { class: 'm', fill: `var(--${col})`, d: `M${x} ${b}V${a + r}q0 ${-r} ${r} ${-r}h${w - 2 * r}q${r} 0 ${r} ${r}V${b}z` }); c += v; });
      return c;
    };
    g.months.forEach((m, i) => {
      const e = sv(s, 'g', {}); const x = X + i * bw + bw / 2;
      sv(e, 'rect', { x: X + i * bw, y: T, width: bw, height: H - T, fill: 'transparent' });
      stack(e, x - w - 1, [[m.in, 'in'], [m.tr, 'to']]);
      const h = stack(e, x + 1, [[m.out - m.one, 'out'], [-m.tr, 'to'], [m.one, 'one']]);
      if (m.one) sv(e, 'text', { x: x + 1 + w / 2, y: y(h) - 6, 'text-anchor': 'middle', class: 'n' }, f(h));
      const now = R.type === 'month' && i === g.months.length - 1;
      sv(e, 'text', { x, y: H - 8, 'text-anchor': 'middle', ...(now ? { class: 'n', 'font-weight': 600 } : {}) }, mon(m.month));
      hit(e, [mon(m.month), `${f(m.in)} ${L.money_in.toLowerCase()}`, `${f(m.out)} ${L.money_out.toLowerCase()}`, ...(m.one ? [`${f(m.one)} ${L.one_offs.toLowerCase()}`] : []), ...(m.tr ? [`${f(Math.abs(m.tr))} ${(m.tr > 0 ? L.transfers_in : L.transfers_out).toLowerCase()}`] : []), `${sg(m.in - m.out + m.tr)} ${L.result.toLowerCase()}`].join('\n'));
    });
    const d1 = el(c1, 'details'); el(d1, 'summary', '', L.table);
    const trs = hasTo || hasFrom;
    table(d1, [L.month, L.money_in, L.money_out, ...(trs ? [`${L.transfers_in} / ${L.transfers_out}`] : []), L.result], g.months.map((m) => [[mon(m.month), f(m.in), f(m.out), ...(trs ? [sg(m.tr)] : []), sg(m.in - m.out + m.tr)]]));

    const bars = (p, rows) => { const mx = Math.max(1, ...rows.map((r) => r[2])); rows.forEach(([n, segs, tot, tip]) => { const r = el(p, 'div', 'r'); el(r, 'div', '', n); const b = el(r, 'div', 'b'); segs.forEach(([v, c]) => { if (v > 0) { const q = el(b, 'div', 'm'); q.style.background = `var(--${c})`; q.style.width = `calc((100% - 84px)*${v / mx})`; } }); el(b, 'span', '', f(tot)); hit(r, tip); }); };
    const nm = (n) => (n === 'Not categorised' ? L.uncategorised : n);
    if (g.tops.some((t) => t.now)) {
      const c2 = card(L.where_to);
      if (hasOne) legend(c2, [['out', L.money_out], ['one', L.one_offs]]);
      bars(c2, g.tops.filter((t) => t.now > 0).map((t) => [nm(t.name), [[t.now - t.one, 'out'], [t.one, 'one']], t.now, [nm(t.name), ...t.items.filter((i) => i.now).map((i) => `${f(i.now)} ${nm(i.name)}`)].join('\n')]));
      const d2 = el(c2, 'details'); el(d2, 'summary', '', L.detail);
      el(d2, 'p', 'sub', `${L.before}: ${day(R.previous.start)} – ${day(R.previous.end)}`);
      table(d2, [L.category, L.now, L.before, L.change], [...g.tops.flatMap((t) => [[[nm(t.name), f(t.now), f(t.before), sg(t.now - t.before)], 'tot'], ...(t.items.length > 1 ? t.items.map((i) => [[nm(i.name), f(i.now), f(i.before), sg(i.now - i.before)], 'in']) : [])]), [[L.total, f(g.expenses), f(g.prevOut), sg(g.expenses - g.prevOut)], 'tot']]);
      const diff = g.tops.map((t) => [t, t.now - t.before]).filter((x) => Math.round(x[1] / 100)).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 6);
      if (g.prevOut && diff.length) { const c3 = card(L.compared); el(c3, 'p', 'sub', `${day(R.previous.start)} – ${day(R.previous.end)}: ${f(g.prevOut)}`); table(c3, [L.category, L.now, L.before, L.change], [...diff.map(([t, d]) => [[nm(t.name), f(t.now), f(t.before), sg(d)]]), [[L.total, f(g.expenses), f(g.prevOut), sg(g.expenses - g.prevOut)], 'tot']]); }
    }
    if (g.sources.length) bars(card(L.where_from), g.sources.map((x) => [x.name, [[x.c, 'in']], x.c, `${x.name}\n${f(x.c)}`]));
    if (g.largest.length) table(card(L.biggest), [L.date, L.what, L.category, L.amount], g.largest.map((x) => [[day(x.date), x.what, nm(x.cat), f(x.c)]]), 3);
    table(card(L.balances), [L.account, L.start, L.end, L.change], [...g.balances.map((b) => [[b.name, f(b.start), f(b.end), sg(b.end - b.start)]]), ...(g.balances.length > 1 ? [[[L.total, f(g.first), f(g.final), sg(g.final - g.first)], 'tot']] : [])]);
  }
  if (R.notes.length) { const u = el(card(L.notes), 'ul', 'sub'); R.notes.forEach((n) => el(u, 'li', '', n)); }

  const tip = el(document.body, 'div'); tip.id = 'tip'; tip.setAttribute('role', 'tooltip');
  const show = (e, x, yy) => { tip.textContent = e.dataset.t; tip.style.display = 'block'; tip.style.left = `${Math.max(8, Math.min(x + 14, innerWidth - tip.offsetWidth - 8))}px`; tip.style.top = `${Math.max(8, Math.min(yy + 14, innerHeight - tip.offsetHeight - 8))}px`; };
  document.querySelectorAll('[data-t]').forEach((e) => { e.addEventListener('pointermove', (v) => show(e, v.clientX, v.clientY)); e.addEventListener('pointerleave', () => { tip.style.display = 'none'; }); e.addEventListener('focus', () => { const b = e.getBoundingClientRect(); show(e, b.left + b.width / 2, b.top + 20); }); e.addEventListener('blur', () => { tip.style.display = 'none'; }); });
}

export function render(input) {
  const R = prepare(input);
  const auto = [];
  for (const g of R.groups) {
    const nf = new Intl.NumberFormat(R.locale, { style: 'currency', currency: g.currency });
    const pre = R.groups.length > 1 ? `${g.name}: ` : '';
    for (const x of g.left) auto.push(`${pre}${nf.format(Math.abs(x.c) / 100)} ${x.c > 0 ? 'of spending' : 'of income'} is left out: ${x.reason}.`);
    if (g.unexplained) auto.push(`${pre}${nf.format(g.unexplained / 100)} of the change in balances does not come from income, spending or transfers, for example an opening balance or a correction.`);
  }
  if (!R.complete) auto.unshift('The period is not finished yet. It is compared with the same part of the previous period.');
  R.notes = [...R.notes, ...auto];
  const json = JSON.stringify(R).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const esc = R.title.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!DOCTYPE html>\n<html lang="${/^[A-Za-z0-9-]+$/.test(R.locale) ? R.locale : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc}</title><style>${CSS}</style></head><body><main></main><script>(${page})(${json})</script></body></html>\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) { console.error('Usage: node build-review.mjs review.json output.html'); process.exit(2); }
  try {
    fs.writeFileSync(output, render(JSON.parse(fs.readFileSync(input, 'utf8'))));
    console.log(`All figures add up. Wrote ${output}`);
  } catch (e) {
    console.error(`Nothing written.\n${e.message}`);
    process.exit(1);
  }
}
