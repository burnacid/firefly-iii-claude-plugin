// Collects everything a monthly or yearly review needs in one read-only call. Amounts are summed in cents.
import { FireflyError } from './client.mjs';

const cents = (v) => Math.round(Number(v || 0) * 100);
const euros = (c) => c / 100;
const iso = (y, m, d) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10); // d = 0 is the last day of the month before
const last = (y, m) => Number(iso(y, m + 1, 0).slice(8));

/** "2026-11" or "2026", never past today; an unfinished period is compared with the same part of the previous one. */
export function periodDates(period, today) {
  const [, ys, ms] = /^(\d{4})(?:-(0[1-9]|1[0-2]))?$/.exec(period) || [];
  if (!ys) throw new FireflyError('period must be YYYY or YYYY-MM.');
  const y = Number(ys);
  const month = ms !== undefined;
  const m = month ? Number(ms) - 1 : 0;
  const start = iso(y, m, 1);
  const full = month ? iso(y, m + 1, 0) : iso(y, 12, 0);
  if (start > today) throw new FireflyError(`${period} has not started yet.`);
  const complete = full <= today;
  const end = complete ? full : today;
  const prevStart = month ? iso(y, m - 1, 1) : iso(y - 1, 0, 1);
  let prevEnd = iso(y, m, 0);
  if (!complete) {
    const [py, pm] = month ? [Number(prevStart.slice(0, 4)), Number(prevStart.slice(5, 7)) - 1] : [y - 1, Number(end.slice(5, 7)) - 1];
    prevEnd = iso(py, pm, Math.min(Number(end.slice(8)), last(py, pm)));
  }
  const months = [];
  const [from, to] = month ? [m - 5, m] : [0, Number(end.slice(5, 7)) - 1];
  for (let i = from; i <= to; i++) {
    const s = iso(y, i, 1);
    const e = iso(y, i + 1, 0);
    months.push({ month: s.slice(0, 7), start: s, end: e < end ? e : end });
  }
  return { type: month ? 'month' : 'year', start, end, complete, before: iso(y, m, 0), previous: { start: prevStart, end: prevEnd }, months };
}

async function pool(jobs, size = 4) {
  const out = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, jobs.length) }, async () => {
    while (next < jobs.length) { const i = next++; out[i] = await jobs[i](); }
  }));
  return out;
}

async function assets(api, date) {
  const rows = [];
  for (let page = 1, pages = 1; page <= pages; page++) {
    const r = await api.get('accounts', { type: 'asset', date, page, limit: 100 });
    rows.push(...r.data);
    pages = r.meta?.pagination?.total_pages || 1;
  }
  return rows.map((a) => ({ id: a.id, name: a.attributes.name, role: a.attributes.account_role, currency: a.attributes.currency_code, balance: cents(a.attributes.current_balance) }));
}

export async function gatherReview(api, { period, groups }, today) {
  const p = periodDates(period, today);
  const [before, after] = await Promise.all([assets(api, p.before), assets(api, p.end)]);
  const byId = new Map(after.map((a) => [a.id, a]));
  const opening = new Map(before.map((a) => [a.id, a.balance]));

  let sets = groups;
  if (!sets?.length) {
    const shared = after.filter((a) => a.role === 'sharedAsset').map((a) => a.id);
    const own = after.filter((a) => a.role !== 'sharedAsset').map((a) => a.id);
    sets = shared.length && own.length ? [{ name: 'Joint account', accounts: shared }, { name: 'Own accounts', accounts: own }] : [{ name: 'All accounts', accounts: after.map((a) => a.id) }];
  }
  const seen = new Set();
  for (const g of sets) {
    for (const id of g.accounts) {
      if (!byId.has(id)) throw new FireflyError(`Account ${id} is not an asset account.`);
      if (seen.has(id)) throw new FireflyError(`Account ${id} is in more than one group.`);
      seen.add(id);
    }
    if (new Set(g.accounts.map((id) => byId.get(id).currency)).size !== 1) throw new FireflyError(`Group "${g.name}" is empty or mixes currencies. Use one group per currency.`);
  }

  const transfers = await pool(p.months.concat(p).map((x) => () => api.get('insight/transfer/asset', { start: x.start, end: x.end })));

  const result = [];
  for (const g of sets) {
    const accounts = g.accounts;
    const currency = byId.get(accounts[0]).currency;
    // Rows in another currency are the foreign amounts of payments that are already counted in the account currency.
    const mine = (rows) => (rows || []).filter((r) => r.currency_code === currency);
    const total = (rows) => Math.abs(mine(rows).reduce((s, r) => s + cents(r.difference), 0));
    const named = (rows, sign) => mine(rows).map((r) => ({ name: r.name, amount: sign * cents(r.difference) })).sort((a, b) => b.amount - a.amount);
    const net = (rows) => mine(rows).filter((r) => accounts.includes(String(r.id))).reduce((s, r) => s + cents(r.difference), 0);
    const get = (path, x) => () => api.get(`insight/${path}`, { start: x.start, end: x.end, accounts });

    const [cat, noCat, outTotal, src, inTotal, pCat, pNoCat, pOut, pIn, ...monthly] = await pool([
      get('expense/category', p), get('expense/no-category', p), get('expense/total', p), get('income/revenue', p), get('income/total', p),
      get('expense/category', p.previous), get('expense/no-category', p.previous), get('expense/total', p.previous), get('income/total', p.previous),
      ...p.months.flatMap((x) => [get('income/total', x), get('expense/total', x)]),
    ]);
    const expenses = total(outTotal);
    const income = total(inTotal);
    const net0 = net(transfers.at(-1));

    const least = Math.max(1, Math.round((expenses / 100) * (p.type === 'year' ? 0.01 : 0.03)));
    const big = await api.get('search/transactions', { query: `type:withdrawal amount_more:${least} date_after:${p.start} date_before:${p.end}`, limit: 200 });
    const largest = big.data.flatMap((t) => t.attributes.transactions.map((s) => ({ id: t.id, ...s })))
      .filter((s) => accounts.includes(String(s.source_id)))
      .sort((a, b) => b.amount - a.amount).slice(0, 15)
      .map((s) => ({ id: s.id, date: s.date.slice(0, 10), description: s.description, to: s.destination_name, category: s.category_name || null, amount: euros(cents(s.amount)) }));

    const money = (rows) => rows.map((r) => ({ name: r.name, amount: euros(r.amount) }));
    const sources = named(src, 1);
    const tail = sources.slice(25).reduce((s, r) => s + r.amount, 0);
    const start = accounts.reduce((s, id) => s + (opening.get(id) || 0), 0);
    const end = accounts.reduce((s, id) => s + byId.get(id).balance, 0);
    result.push({
      name: g.name, currency,
      income: euros(income), expenses: euros(expenses), transfers_net: euros(net0),
      unexplained: euros(end - start - (income - expenses + net0)),
      categories: money(named(cat, -1)), uncategorised: euros(total(noCat)),
      sources: money(sources.slice(0, 25)).concat(tail ? [{ name: 'Other sources', amount: euros(tail) }] : []),
      months: p.months.map((x, i) => ({ month: x.month, income: euros(total(monthly[2 * i])), expenses: euros(total(monthly[2 * i + 1])), transfers_net: euros(net(transfers[i])) })),
      previous: { income: euros(total(pIn)), expenses: euros(total(pOut)), categories: money(named(pCat, -1)), uncategorised: euros(total(pNoCat)) },
      balances: accounts.map((id) => ({ name: byId.get(id).name, start: euros(opening.get(id) || 0), end: euros(byId.get(id).balance) })),
      largest_expenses: largest,
    });
  }
  return { period, type: p.type, start: p.start, end: p.end, complete: p.complete, previous_period: p.previous, groups: result };
}
