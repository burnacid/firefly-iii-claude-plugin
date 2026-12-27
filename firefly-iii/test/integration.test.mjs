// Runs the built server over stdio against a DISPOSABLE Firefly III. Creates and deletes data.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const url = process.env.TEST_FIREFLY_URL;
const token = process.env.TEST_FIREFLY_TOKEN;
if (!url || !token) throw new Error('Set TEST_FIREFLY_URL and TEST_FIREFLY_TOKEN');
if (!['localhost', '127.0.0.1'].includes(new URL(url).hostname)) throw new Error('Refusing to run write tests against a non-local server');

async function connect(mode) {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StdioClientTransport({ command: 'node', args: ['dist/server.mjs'], env: { ...process.env, FIREFLY_URL: url, FIREFLY_TOKEN: token, FIREFLY_ACCESS_MODE: mode } }));
  return c;
}
const names = async (c) => (await c.listTools()).tools.map((t) => t.name);
async function raw(c, name, args = {}) { return c.callTool({ name, arguments: args }); }
async function call(c, name, args) {
  const r = await raw(c, name, args);
  assert.ok(!r.isError, `${name}: ${r.content[0].text}`);
  try { return JSON.parse(r.content[0].text); } catch { return r.content[0].text; }
}
const fails = async (c, name, args, re) => { const r = await raw(c, name, args); assert.ok(r.isError, `${name} should fail`); assert.match(r.content[0].text, re); };

let ro, rw, full;
const run = Date.now().toString(36);
const P = { start: '2026-11-01', end: '2026-11-30' };
const s = {};

before(async () => {
  [ro, rw, full] = await Promise.all(['read-only', 'read-write', 'full'].map(connect));
  const mk = (name) => call(full, 'firefly_create', { resource: 'accounts', fields: { name: `${name} ${run}`, type: 'asset', account_role: 'defaultAsset', currency_code: 'EUR', opening_balance: '1000', opening_balance_date: '2026-01-01' } });
  s.bank = await mk('Bank');
  s.savings = await mk('Savings');
  s.budget = await call(full, 'firefly_create', { resource: 'budgets', fields: { name: `Food ${run}` } });
  const tx = (t) => call(full, 'firefly_create_transaction', { transactions: [{ date: '2026-11-10', ...t }] });
  s.shop = await tx({ type: 'withdrawal', amount: '12.50', description: `Groceries ${run}`, source_id: s.bank.id, destination_name: `Shop ${run}`, category_name: `Cat ${run}`, budget_id: s.budget.id, tags: [`tag${run}`] });
  await tx({ type: 'withdrawal', amount: '7.25', description: `Uncategorised ${run}`, source_id: s.bank.id, destination_name: `Shop ${run}` });
  await tx({ type: 'deposit', amount: '2000', description: `Salary ${run}`, source_name: `Boss ${run}`, destination_id: s.bank.id });
  await tx({ type: 'transfer', amount: '100', description: `Saving ${run}`, source_id: s.bank.id, destination_id: s.savings.id });
});
after(() => Promise.all([ro, rw, full].map((c) => c?.close())));

test('tools per access mode', async () => {
  const [a, b, c] = await Promise.all([ro, rw, full].map(names));
  assert.ok(a.every((n) => !/create|update|delete|set_/.test(n)), a.join());
  assert.ok(b.includes('firefly_create_transaction') && !b.includes('firefly_delete'));
  assert.ok(c.includes('firefly_delete'));
  await assert.rejects(async () => { const r = await raw(ro, 'firefly_delete', { resource: 'tags', id: '1' }); if (r.isError) throw new Error(r.content[0].text); });
});

test('status and balances', async () => {
  const st = await call(ro, 'firefly_status');
  assert.equal(st.primary_currency, 'EUR');
  assert.equal(st.access_mode, 'read-only');
  const acc = await call(ro, 'firefly_list_accounts', { limit: 200 });
  assert.equal(Number(acc.items.find((x) => x.id === s.bank.id).current_balance), 1000 - 12.5 - 7.25 + 2000 - 100);
  const old = await call(ro, 'firefly_list_accounts', { limit: 200, date: '2026-10-01' });
  assert.equal(Number(old.items.find((x) => x.id === s.bank.id).current_balance), 1000);
  const found = await call(ro, 'firefly_list_accounts', { search: `Bank ${run}` });
  assert.deepEqual(found.items.map((x) => x.id), [s.bank.id]);
});

test('transaction listing, scoping and paging', async () => {
  const l = await call(ro, 'firefly_list_transactions', { ...P, scope: 'account', scope_id: s.bank.id });
  assert.equal(l.total_items, 4);
  const w = await call(ro, 'firefly_list_transactions', { ...P, scope: 'account', scope_id: s.bank.id, type: 'withdrawal' });
  assert.equal(w.total_items, 2);
  // Both bounds are inclusive, and every type maps to a search the server understands.
  const day = async (start, end, type) => (await call(ro, 'firefly_list_transactions', { start, end, type, scope: 'account', scope_id: s.bank.id })).total_items;
  assert.equal(await day('2026-11-10', '2026-11-10', 'withdrawal'), 2);
  assert.equal(await day('2026-11-11', '2026-11-30', 'withdrawal'), 0);
  assert.equal(await day('2026-11-01', '2026-11-09', 'withdrawal'), 0);
  assert.equal(await day('2026-11-10', '2026-11-10', 'deposit'), 1);
  assert.equal(await day('2026-11-10', '2026-11-10', 'transfer'), 1);
  assert.equal(await day('2026-01-01', '2026-01-01', 'opening_balance'), 1);
  assert.equal(await day('2026-01-01', '2026-12-31', 'reconciliation'), 0);
  const none = await call(ro, 'firefly_list_transactions', { start: '2026-10-01', end: '2026-10-31', scope: 'account', scope_id: s.bank.id });
  assert.equal(none.total_items, 0);
  const b = await call(ro, 'firefly_list_transactions', { ...P, scope: 'budget', scope_id: s.budget.id });
  assert.equal(b.total_items, 1);
  for (const [scope, res] of [['budget', 'budgets'], ['category', 'categories'], ['tag', 'tags']]) {
    const o = (await call(ro, 'firefly_list', { resource: res, limit: 200 })).items.find((x) => [`Food ${run}`, `Cat ${run}`, `tag${run}`].includes(x.name ?? x.tag));
    for (const [type, n] of [['withdrawal', 1], ['deposit', 0]])
      assert.equal((await call(ro, 'firefly_list_transactions', { ...P, scope, scope_id: o.id, type })).total_items, n, `${scope} ${type}`);
  }
  const p = await call(ro, 'firefly_list_transactions', { ...P, limit: 1 });
  assert.equal(p.items.length, 1);
  assert.match(p.note, /page 2/);
  await fails(ro, 'firefly_list_transactions', { ...P, scope: 'budget' }, /together/);
});

test('search operators', async () => {
  const ids = async (query) => (await call(ro, 'firefly_search_transactions', { query })).items.map((x) => x.transactions[0].description).sort();
  assert.deepEqual(await ids(`${run} -description_starts:"Initial balance"`), [`Groceries ${run}`, `Salary ${run}`, `Saving ${run}`, `Uncategorised ${run}`]);
  assert.deepEqual(await ids(`${run} amount_more:2000`), [`Salary ${run}`]);
  assert.deepEqual(await ids(`${run} type:withdrawal has_no_category:true`), [`Uncategorised ${run}`]);
  assert.deepEqual(await ids(`category_is:"Cat ${run}"`), [`Groceries ${run}`]);
  assert.deepEqual(await ids(`${run} type:withdrawal -category_is:"Cat ${run}"`), [`Uncategorised ${run}`]);
  assert.deepEqual(await ids(`${run} date_after:2026-12-01`), []);
  assert.deepEqual(await ids(`description_contains:"Groceries ${run}" source_account_is:"Bank ${run}" destination_account_contains:"Shop" tag_is:"tag${run}" budget_is:"Food ${run}" amount_less:20 date_before:2026-12-31`), [`Groceries ${run}`]);
});

test('insight and summary', async () => {
  const args = { ...P, accounts: [s.bank.id] };
  const val = async (kind, group_by) => (await call(ro, 'firefly_insight', { kind, group_by, ...args })).reduce((n, x) => n + x.difference_float, 0);
  assert.equal(await val('expense', 'total'), -19.75);
  assert.equal(await val('expense', 'category'), -12.5);
  assert.equal(await val('expense', 'no_category'), -7.25);
  assert.equal(await val('expense', 'counterparty'), -19.75);
  assert.equal(await val('income', 'total'), 2000);
  for (const [kind, groups] of Object.entries({ expense: ['budget', 'no_budget', 'tag', 'no_tag', 'bill', 'no_bill', 'asset_account'], income: ['category', 'no_category', 'tag', 'no_tag', 'counterparty', 'asset_account'], transfer: ['total', 'category', 'no_category', 'tag', 'no_tag', 'asset_account'] }))
    for (const g of groups) await call(ro, 'firefly_insight', { kind, group_by: g, ...args });
  await fails(ro, 'firefly_insight', { kind: 'income', group_by: 'budget', ...P }, /cannot be grouped/);
  const sum = await call(ro, 'firefly_summary', P);
  assert.ok(sum.some((x) => x.key.startsWith('net-worth')) && sum.some((x) => x.key.startsWith('spent')));
});

test('every listable resource and generic GET', async () => {
  for (const resource of ['budgets', 'budget-limits', 'available-budgets', 'categories', 'tags', 'bills', 'piggy-banks', 'recurrences', 'rules', 'rule-groups', 'currencies', 'object-groups', 'link-types', 'attachments'])
    assert.ok(Array.isArray((await call(ro, 'firefly_list', { resource, ...P })).items), resource);
  await call(ro, 'firefly_api_get', { path: `accounts/${s.bank.id}/piggy-banks` });
  await fails(ro, 'firefly_api_get', { path: 'cron/x' }, /side effects/);
  await fails(ro, 'firefly_api_get', { path: 'attachments/1/download' }, /binary/);
  await fails(ro, 'firefly_get_transaction', { id: '99999999' }, /404/);
});

test('duplicates are refused', async () => {
  const t = { transactions: [{ type: 'withdrawal', date: '2026-11-12', amount: '3', description: `Dup ${run}`, source_id: s.savings.id, destination_name: `Shop ${run}` }] };
  await call(rw, 'firefly_create_transaction', t);
  await fails(rw, 'firefly_create_transaction', t, /[Dd]uplicate/);
});

test('updating one split keeps the others', async () => {
  const mk = (amount, d) => ({ type: 'withdrawal', date: '2026-09-05', amount, description: `${d} ${run}`, source_id: s.savings.id, destination_name: `Shop ${run}`, category_name: `Cat ${run}` });
  await fails(rw, 'firefly_create_transaction', { transactions: [mk('1', 'a'), mk('2', 'b')] }, /group_title/);
  const g = await call(rw, 'firefly_create_transaction', { group_title: `Split ${run}`, transactions: [mk('10', 'A'), mk('20', 'B')] });
  await fails(rw, 'firefly_update_transaction', { id: g.id, changes: { amount: '11' } }, /2 splits/);
  const j = String(g.transactions.find((t) => t.description.startsWith('A')).transaction_journal_id);
  await call(rw, 'firefly_update_transaction', { id: g.id, transaction_journal_id: j, changes: { amount: '11' } });
  const after = await call(ro, 'firefly_get_transaction', { id: g.id });
  assert.deepEqual(after.transactions.map((t) => [t.description, Number(t.amount), t.category_name]).sort(), [[`A ${run}`, 11, `Cat ${run}`], [`B ${run}`, 20, `Cat ${run}`]]);
});

test('single update leaves other fields alone', async () => {
  await call(rw, 'firefly_update_transaction', { id: s.shop.id, changes: { notes: 'checked' } });
  const [t] = (await call(ro, 'firefly_get_transaction', { id: s.shop.id })).transactions;
  assert.equal(t.notes, 'checked');
  assert.equal(Number(t.amount), 12.5);
  assert.equal(t.budget_id, s.budget.id);
  assert.deepEqual(t.tags, [`tag${run}`]);
});

test('budget limit is created once, then updated', async () => {
  for (const amount of ['300', '350']) await call(rw, 'firefly_set_budget_limit', { budget_id: s.budget.id, ...P, amount });
  const l = (await call(ro, 'firefly_list', { resource: 'budget-limits', ...P })).items.filter((x) => String(x.budget_id) === s.budget.id);
  assert.deepEqual(l.map((x) => Number(x.amount)), [350]);
});

test('create, update and delete each documented resource', async () => {
  const mk = (resource, fields) => call(full, 'firefly_create', { resource, fields });
  const group = await mk('rule-groups', { title: `RG ${run}` });
  const made = {
    categories: [await mk('categories', { name: `C2 ${run}` }), { name: `C3 ${run}` }],
    tags: [await mk('tags', { tag: `T2 ${run}` }), { tag: `T3 ${run}` }],
    bills: [await mk('bills', { name: `Bill ${run}`, amount_min: '9', amount_max: '11', date: '2026-11-01', repeat_freq: 'monthly' }), { name: `Bill2 ${run}` }],
    'piggy-banks': [await mk('piggy-banks', { name: `Pig ${run}`, accounts: [{ account_id: s.savings.id }], target_amount: '500', transaction_currency_code: 'EUR', start_date: '2026-11-01' }), { name: `Pig2 ${run}` }],
    rules: [await mk('rules', { title: `Rule ${run}`, rule_group_id: group.id, trigger: 'store-journal', triggers: [{ type: 'description_contains', value: `Groceries ${run}` }], actions: [{ type: 'set_category', value: `Cat ${run}` }] }), { title: `Rule2 ${run}` }],
  };
  const t = await call(ro, 'firefly_api_get', { path: `rules/${made.rules[0].id}/test`, params: P });
  assert.equal(t.items.length, 1);
  for (const [resource, [obj, fields]] of Object.entries(made)) {
    const u = await call(full, 'firefly_update', { resource, id: obj.id, fields });
    const [k, v] = Object.entries(fields)[0];
    assert.equal(u[k], v, resource);
    await call(full, 'firefly_delete', { resource, id: obj.id });
    await fails(full, 'firefly_delete', { resource, id: obj.id }, /404/);
  }
  await call(full, 'firefly_delete', { resource: 'rule-groups', id: group.id });
});
