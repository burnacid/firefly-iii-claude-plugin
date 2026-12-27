import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gatherReview, periodDates } from '../src/review.mjs';
import { prepare, render } from '../skills/firefly-review/scripts/build-review.mjs';

test('periods', () => {
  const nov = periodDates('2026-11', '2026-12-27');
  assert.deepEqual([nov.start, nov.end, nov.before, nov.complete], ['2026-11-01', '2026-11-30', '2026-10-31', true]);
  assert.deepEqual(nov.previous, { start: '2026-10-01', end: '2026-10-31' });
  assert.deepEqual(nov.months.map((m) => m.month), ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11']);
  const jan = periodDates('2026-01', '2026-01-30');
  assert.deepEqual([jan.end, jan.before, jan.previous.start, jan.previous.end], ['2026-01-30', '2025-12-31', '2025-12-01', '2025-12-30']);
  assert.equal(jan.months[0].month, '2025-08');
  assert.equal(periodDates('2026-03', '2026-03-31').previous.end, '2026-02-28');
  assert.equal(periodDates('2026-03', '2026-03-30').previous.end, '2026-02-28');
  const year = periodDates('2026', '2026-12-27');
  assert.deepEqual([year.end, year.complete, year.previous.start, year.previous.end, year.months.length, year.months[11].end], ['2026-12-27', false, '2025-01-01', '2025-12-27', 12, '2026-12-27']);
  assert.equal(periodDates('2025', '2026-12-27').previous.end, '2024-12-31');
  assert.equal(periodDates('2028', '2028-02-29').previous.end, '2027-02-28');
  assert.throws(() => periodDates('2027', '2026-12-27'), /not started/);
  assert.throws(() => periodDates('2026-13', '2026-12-27'), /YYYY/);
});

// A small ledger that answers like Firefly III: 1 = own, 2 = joint.
const LEDGER = [
  { d: '2026-10-05', t: 'deposit', dst: 1, a: 3000, who: 'Employer' },
  { d: '2026-10-06', t: 'transfer', src: 1, dst: 2, a: 500 },
  { d: '2026-10-08', t: 'withdrawal', src: 2, a: 90.1, who: 'Shop', cat: 'Food - Groceries' },
  { d: '2026-11-05', t: 'deposit', dst: 1, a: 3000.35, who: 'Employer' },
  { d: '2026-11-06', t: 'transfer', src: 1, dst: 2, a: 600 },
  { d: '2026-11-07', t: 'withdrawal', src: 2, a: 100.1, who: 'Shop', cat: 'Food - Groceries' },
  { d: '2026-11-08', t: 'withdrawal', src: 2, a: 20.2, who: 'Unknown <b>', cat: null },
  { d: '2026-11-09', t: 'withdrawal', src: 1, a: 1000, who: 'Garage', cat: 'Transport - Purchase', foreign: 1100 },
];
function fakeApi(ledger = LEDGER) {
  const calls = [];
  return {
    calls,
    async get(path, q) {
      calls.push(path);
      const rows = ledger.filter((x) => x.d >= (q.start || '') && x.d <= (q.end || '9'));
      if (path === 'accounts') {
        const bal = (id) => ledger.filter((x) => x.d <= q.date).reduce((s, x) => s + (x.dst === id ? x.a : 0) - (x.src === id ? x.a : 0), 50);
        return { data: [[1, 'Current', 'defaultAsset'], [2, 'Shared', 'sharedAsset']].map(([id, name, r]) => ({ id: String(id), attributes: { name, account_role: r, currency_code: 'EUR', current_balance: bal(id).toFixed(2) } })), meta: { pagination: { total_pages: 1 } } };
      }
      if (path === 'search/transactions') return { data: LEDGER.filter((x) => x.t === 'withdrawal' && x.d >= '2026-11').map((x, i) => ({ id: String(i), attributes: { transactions: [{ source_id: String(x.src), date: `${x.d}T00:00:00+01:00`, description: x.who, destination_name: x.who, category_name: x.cat, amount: String(x.a) }] } })) };
      const [, kind, by] = path.split('/');
      const eur = (id, name, n) => ({ id: String(id), name, difference: n.toFixed(12), currency_code: 'EUR' });
      if (kind === 'transfer') return [1, 2].map((id) => eur(id, 'x', rows.filter((x) => x.t === 'transfer').reduce((s, x) => s + (x.dst === id ? x.a : 0) - (x.src === id ? x.a : 0), 0)));
      const side = kind === 'expense' ? 'src' : 'dst';
      const hits = rows.filter((x) => x.t === (kind === 'expense' ? 'withdrawal' : 'deposit') && q.accounts.includes(String(x[side])));
      const sign = kind === 'expense' ? -1 : 1;
      const by2 = (key, list) => Object.entries(list.reduce((o, x) => { (o[x[key]] ||= []).push(x); return o; }, {})).map(([n, l], i) => eur(i, n, sign * l.reduce((s, x) => s + x.a, 0)));
      if (by === 'total') return hits.length ? [eur(0, '', sign * hits.reduce((s, x) => s + x.a, 0)), ...hits.filter((x) => x.foreign).map((x) => ({ difference: `-${x.foreign}`, currency_code: 'USD' }))] : [];
      if (by === 'category') return by2('cat', hits.filter((x) => x.cat));
      if (by === 'no-category') return hits.some((x) => !x.cat) ? [eur(0, '', sign * hits.filter((x) => !x.cat).reduce((s, x) => s + x.a, 0))] : [];
      return by2('who', hits);
    },
  };
}
const nov = () => gatherReview(fakeApi(), { period: '2026-11' }, '2026-12-27');

test('review data is split per group, reconciles and skips foreign amounts', async () => {
  const { groups: [joint, own], ...d } = await nov();
  assert.deepEqual([d.type, d.start, d.end], ['month', '2026-11-01', '2026-11-30']);
  assert.deepEqual([joint.name, joint.income, joint.expenses, joint.transfers_net, joint.uncategorised, joint.unexplained], ['Joint account', 0, 120.3, 600, 20.2, 0]);
  assert.deepEqual([own.name, own.income, own.expenses, own.transfers_net, own.unexplained], ['Own accounts', 3000.35, 1000, -600, 0]);
  assert.deepEqual(joint.previous.categories, [{ name: 'Food - Groceries', amount: 90.1 }]);
  assert.deepEqual(joint.largest_expenses.map((x) => x.amount), [100.1, 20.2]);
  assert.equal(own.months.length, 6);
});

test('review data uses own groups and rejects bad ones', async () => {
  const all = await gatherReview(fakeApi(), { period: '2026', groups: [{ name: 'All', accounts: ['1', '2'] }] }, '2026-12-27');
  assert.deepEqual([all.groups[0].transfers_net, all.groups[0].unexplained, all.groups[0].months.length], [0, 0, 12]);
  await assert.rejects(gatherReview(fakeApi(), { period: '2026', groups: [{ name: 'a', accounts: ['1'] }, { name: 'b', accounts: ['1'] }] }, '2026-12-27'), /more than one group/);
  await assert.rejects(gatherReview(fakeApi(), { period: '2026', groups: [{ name: 'a', accounts: ['9'] }] }, '2026-12-27'), /not an asset account/);
});

test('page is built only when the figures add up', async () => {
  const data = await nov();
  const html = render({ title: 'Nov </script><b>', data });
  assert.ok(!html.includes('Unknown <b>') && !html.includes('Nov </script>'));
  assert.equal(html.match(/<\/script>/g).length, 1);
  for (const change of [(g) => { g.categories[0].amount += 0.01; }, (g) => { g.months[5].expenses += 1; }, (g) => { g.balances[0].end += 5; }, (g) => { g.previous.categories[0].amount = 1; }]) {
    const bad = structuredClone(data); change(bad.groups[0]);
    assert.throws(() => render({ title: 'x', data: bad }), /is not/);
  }
});

test('exclusions and one-offs', async () => {
  const data = await nov();
  const own = { group: 'Own accounts', month: '2026-11' };
  const R = prepare({ title: 'x', data, rename: { Employer: 'Salary' }, exclude: [{ ...own, category: 'Transport - Purchase', amount: 400, reason: 'r' }, { ...own, source: 'Employer', amount: 0.35, reason: 'r' }], one_offs: [{ ...own, category: 'Transport - Purchase', amount: 600 }] });
  const g = R.groups[1];
  assert.deepEqual([g.expenses, g.income, g.one, g.months[5].out, g.months[5].one], [60000, 300000, 60000, 60000, 60000]);
  assert.deepEqual(g.sources, [{ name: 'Salary', c: 300000 }]);
  const whole = { ...own, category: 'Transport - Purchase', amount: 1000, reason: 'r' };
  assert.deepEqual(prepare({ title: 'x', data, exclude: [whole] }).groups[1].largest, []);
  const twice = { ...own, category: 'Transport - Purchase', amount: 100, reason: 'same' };
  assert.deepEqual(prepare({ title: 'x', data, exclude: [twice, twice] }).groups[1].left, [{ c: 20000, reason: 'same' }]);
  assert.throws(() => prepare({ title: 'x', data, exclude: [{ ...own, category: 'Nope', amount: 1 }] }), /not found/);
  assert.throws(() => prepare({ title: 'x', data, exclude: [{ ...own, group: 'Nope', category: 'Transport - Purchase', amount: 1 }] }), /unknown group/);
  assert.throws(() => prepare({ title: 'x', data, one_offs: [{ ...own, category: 'Transport - Purchase', amount: 2000 }] }), /larger/);
});
