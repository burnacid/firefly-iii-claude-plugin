import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { FireflyClient, FireflyError, checkReadPath, loadConfig } from './client.mjs';
import { compact, strip, toText } from './format.mjs';
import { gatherReview } from './review.mjs';

const config = loadConfig(process.env);
const api = new FireflyClient(config);
const canWrite = config.mode !== 'read-only';
const canDelete = config.mode === 'full';

const server = new McpServer({ name: 'firefly-iii', version: '0.3.0' });

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const id = z.string().regex(/^\d+$/, 'Numeric id').describe('Numeric id');
const page = z.number().int().min(1).default(1);
const limit = z.number().int().min(1).max(200).default(50);
const amount = z.string().regex(/^\d+(\.\d+)?$/, 'Positive decimal as a string, e.g. "12.50"');

function tool(name, description, inputSchema, annotations, run) {
  server.registerTool(name, { description, inputSchema, annotations: { openWorldHint: true, ...annotations } }, async (args) => {
    try {
      return { content: [{ type: 'text', text: toText(await run(args)) }] };
    } catch (e) {
      if (!(e instanceof FireflyError)) console.error(e);
      return { isError: true, content: [{ type: 'text', text: e.message }] };
    }
  });
}
const READ = { readOnlyHint: true };
const CREATE = { readOnlyHint: false, destructiveHint: false };
const UPDATE = { readOnlyHint: false, destructiveHint: true };

// ---------- Read tools ----------

tool('firefly_status', 'Check the connection: Firefly III version, primary currency and the access mode of this plugin.', {}, READ, async () => {
  const [about, currency] = await Promise.all([api.get('about'), api.get('currencies/primary')]);
  return { version: about.data.version, api_version: about.data.api_version, primary_currency: currency.data.attributes.code, access_mode: config.mode };
});

tool('firefly_list_accounts', 'List accounts with current balances. Use type "asset" for bank/savings accounts and "liabilities" for debts; "expense" and "revenue" are counterparties (shops, employers).', {
  type: z.enum(['all', 'asset', 'cash', 'expense', 'revenue', 'liabilities', 'special']).default('asset'),
  date: date.optional().describe('Show balances as of this date'),
  search: z.string().optional().describe('Only accounts whose name, IBAN or number matches this text'),
  page, limit,
}, READ, async ({ search, date: on, ...q }) => {
  if (search && on) throw new FireflyError('search and date cannot be combined: search always returns current balances.');
  return compact(search ? await api.get('search/accounts', { ...q, query: search, field: 'all' }) : await api.get('accounts', { ...q, date: on }));
});

const TYPE_SEARCH = { withdrawal: 'withdrawal', deposit: 'deposit', transfer: 'transfer', opening_balance: '"opening balance"', reconciliation: 'reconciliation' };
const SCOPES = { account: 'accounts', category: 'categories', budget: 'budgets', bill: 'bills', tag: 'tags' };
tool('firefly_list_transactions', 'List transactions in a date range, optionally only those of one account, category, budget, bill or tag. For free-text or amount conditions use firefly_search_transactions; for totals use firefly_insight.', {
  start: date, end: date,
  type: z.enum(['all', 'withdrawal', 'deposit', 'transfer', 'opening_balance', 'reconciliation']).default('all'),
  scope: z.enum(Object.keys(SCOPES)).optional().describe('Restrict to one object; requires scope_id'),
  scope_id: id.optional(),
  page, limit,
}, READ, async ({ scope, scope_id, ...q }) => {
  if (!scope !== !scope_id) throw new FireflyError('scope and scope_id must be given together.');
  if (scope === 'account' && q.type !== 'all') {
    // accounts/{id}/transactions ignores "type" (seen in 6.7.24), so use search, whose date bounds are inclusive.
    const query = `account_id:${scope_id} type:${TYPE_SEARCH[q.type]} date_after:${q.start} date_before:${q.end}`;
    return compact(await api.get('search/transactions', { query, page: q.page, limit: q.limit }));
  }
  return compact(await api.get(scope ? `${SCOPES[scope]}/${scope_id}/transactions` : 'transactions', q));
});

tool('firefly_search_transactions', 'Search transactions with Firefly III query syntax. Plain words match the description. Operators include: description_contains:"x", amount_more:100, amount_less:5, date_after:2026-01-01, date_before:2026-12-31, category_is:"Groceries", budget_is:"x", tag_is:"x", source_account_is:"x", destination_account_contains:"x", type:withdrawal, has_no_category:true, has_no_budget:true. Prefix with - to negate. Date and amount bounds are inclusive.', {
  query: z.string().min(1), page, limit,
}, READ, async (q) => compact(await api.get('search/transactions', q)));

tool('firefly_get_transaction', 'Get one transaction group with all its splits.', { id }, READ, async (a) => compact(await api.get(`transactions/${a.id}`)));

tool('firefly_summary', 'Totals for a period: balance, income, spending, bills paid/unpaid, left to spend and net worth.', { start: date, end: date }, READ, async (q) => {
  const res = await api.get('summary/basic', q);
  return Object.values(res).map((x) => ({ key: x.key, title: x.title, value: x.monetary_value, currency: x.currency_code }));
});

const INSIGHT = {
  expense: { total: 'total', category: 'category', no_category: 'no-category', budget: 'budget', no_budget: 'no-budget', tag: 'tag', no_tag: 'no-tag', bill: 'bill', no_bill: 'no-bill', counterparty: 'expense', asset_account: 'asset' },
  income: { total: 'total', category: 'category', no_category: 'no-category', tag: 'tag', no_tag: 'no-tag', counterparty: 'revenue', asset_account: 'asset' },
  transfer: { total: 'total', category: 'category', no_category: 'no-category', tag: 'tag', no_tag: 'no-tag', asset_account: 'asset' },
};
tool('firefly_insight', 'Server-side totals of expenses, income or transfers over a period, grouped by a dimension. Prefer this over adding up transactions. A grouping leaves out transactions that lack that dimension: query the matching no_* grouping for the remainder. Expenses are negative.', {
  kind: z.enum(['expense', 'income', 'transfer']),
  group_by: z.enum(Object.keys(INSIGHT.expense)).default('total'),
  start: date, end: date,
  accounts: z.array(id).optional().describe('Only these asset account ids'),
}, READ, async ({ kind, group_by, ...q }) => {
  const seg = INSIGHT[kind][group_by];
  if (!seg) throw new FireflyError(`${kind} cannot be grouped by ${group_by}. Options: ${Object.keys(INSIGHT[kind]).join(', ')}`);
  return strip(await api.get(`insight/${kind}/${seg}`, q));
});

tool('firefly_review_data', 'Everything needed for a monthly or yearly review in one call: income by source, spending by category, net transfers, month-by-month totals, balances, the previous period and the largest expenses, per group of accounts. Without groups, shared accounts and the other accounts are reported separately. Use it with the firefly-review skill.', {
  period: z.string().regex(/^\d{4}(-(0[1-9]|1[0-2]))?$/, 'Use YYYY-MM or YYYY').describe('"2026-11" for a month or "2026" for a year'),
  groups: z.array(z.object({ name: z.string().min(1), accounts: z.array(id).min(1) })).optional().describe('Asset account ids per part of the review'),
}, READ, async (a) => {
  const n = new Date();
  return gatherReview(api, a, [n.getFullYear(), n.getMonth() + 1, n.getDate()].map((x) => String(x).padStart(2, '0')).join('-'));
});

const LISTABLE = ['budgets', 'budget-limits', 'available-budgets', 'categories', 'tags', 'bills', 'piggy-banks', 'recurrences', 'rules', 'rule-groups', 'currencies', 'object-groups', 'link-types', 'attachments'];
tool('firefly_list', 'List budgets, budget limits, categories, tags, bills (subscriptions), piggy banks, recurring transactions, rules and other objects. With start and end, budgets include the amount spent and bills include paid/expected dates. budget-limits requires start and end.', {
  resource: z.enum(LISTABLE), start: date.optional(), end: date.optional(), page, limit,
}, READ, async ({ resource, ...q }) => {
  if (resource === 'budget-limits' && !(q.start && q.end)) throw new FireflyError('budget-limits requires start and end.');
  return compact(await api.get(resource, q));
});

tool('firefly_api_get', 'GET any other Firefly III API v1 endpoint not covered by the other tools, e.g. "accounts/1/piggy-banks", "chart/account/overview" or "rules/3/test". Read-only.', {
  path: z.string().describe('Path below /api/v1/, without a query string'),
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))])).optional().describe('Query parameters; arrays are sent as key[]'),
}, READ, async ({ path, params }) => {
  if (/^attachments\/[^/]+\/download$/.test(checkReadPath(path))) throw new FireflyError('Attachment downloads are binary and not supported.');
  return compact(await api.get(path, params));
});

// ---------- Write tools (not registered in read-only mode) ----------

if (canWrite) {
  const optionalFields = {
    category_name: z.string().optional().describe('Created if it does not exist'),
    budget_id: id.optional(),
    bill_id: id.optional(),
    tags: z.array(z.string()).optional().describe('Replaces all existing tags on update'),
    notes: z.string().optional(),
    currency_code: z.string().length(3).optional(),
    foreign_amount: amount.optional(),
    foreign_currency_code: z.string().length(3).optional(),
    source_id: id.optional(), source_name: z.string().optional(),
    destination_id: id.optional(), destination_name: z.string().optional(),
    external_id: z.string().optional(), internal_reference: z.string().optional(),
  };
  const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}(T.+)?$/, 'Use YYYY-MM-DD or an ISO 8601 date-time');

  tool('firefly_create_transaction', 'Record a transaction in Firefly III (bookkeeping only; moves no real money). withdrawal: source is an asset account, destination a shop. deposit: source is a payer, destination an asset account. transfer: both are asset accounts. Unknown shops/payers given by name are created. Use several splits to divide one payment. Duplicates are refused.', {
    group_title: z.string().optional().describe('Required when there is more than one split'),
    apply_rules: z.boolean().default(true),
    transactions: z.array(z.object({ type: z.enum(['withdrawal', 'deposit', 'transfer']), date: isoDate, amount, description: z.string().min(1), ...optionalFields })).min(1),
  }, CREATE, async (body) => {
    if (body.transactions.length > 1 && !body.group_title) throw new FireflyError('group_title is required for split transactions.');
    return compact(await api.request('POST', 'transactions', { body: { error_if_duplicate_hash: true, fire_webhooks: true, ...body } }));
  });

  tool('firefly_update_transaction', 'Change fields of an existing transaction. Only the given fields change and other splits are kept. For a split transaction pass transaction_journal_id of the split to change.', {
    id,
    transaction_journal_id: id.optional(),
    group_title: z.string().optional(),
    apply_rules: z.boolean().default(false),
    changes: z.object({ type: z.enum(['withdrawal', 'deposit', 'transfer']).optional(), date: isoDate.optional(), amount: amount.optional(), description: z.string().min(1).optional(), reconciled: z.boolean().optional(), ...optionalFields }).default({}),
  }, UPDATE, async ({ id: gid, transaction_journal_id, group_title, apply_rules, changes }) => {
    if (!Object.keys(changes).length && group_title === undefined) throw new FireflyError('Nothing to change.');
    const body = { apply_rules, fire_webhooks: true, ...(group_title !== undefined ? { group_title } : {}) };
    if (Object.keys(changes).length) {
      // Firefly III deletes every split that is missing from the request, so always name them all.
      const group = (await api.get(`transactions/${gid}`)).data.attributes;
      const splits = group.transactions.map((t) => String(t.transaction_journal_id));
      if (splits.length > 1 && !transaction_journal_id) throw new FireflyError(`This transaction has ${splits.length} splits. Pass transaction_journal_id (one of ${splits.join(', ')}).`);
      const target = transaction_journal_id ?? splits[0];
      if (!splits.includes(target)) throw new FireflyError(`Split ${target} is not part of transaction ${gid}.`);
      if (splits.length > 1) body.group_title ??= group.group_title; // mandatory for split transactions
      body.transactions = splits.map((s) => ({ transaction_journal_id: s, ...(s === target ? changes : {}) }));
    }
    return compact(await api.request('PUT', `transactions/${gid}`, { body }));
  });

  const WRITABLE = ['accounts', 'budgets', 'categories', 'tags', 'bills', 'piggy-banks', 'recurrences', 'rules', 'rule-groups', 'object-groups'];
  const fields = z.record(z.string(), z.any()).describe('Fields as in the Firefly III API');
  tool('firefly_create', 'Create an account, budget, category, tag, bill, piggy bank, recurrence, rule or group. Required fields: accounts {name, type, account_role for assets e.g. "defaultAsset"}; budgets/categories {name}; tags {tag}; bills {name, amount_min, amount_max, date, repeat_freq}; piggy-banks {name, accounts:[{account_id}], target_amount, start_date, transaction_currency_code}; rule-groups {title}; rules {title, rule_group_id, trigger:"store-journal", triggers:[{type,value}], actions:[{type,value}]}.', {
    resource: z.enum(WRITABLE), fields,
  }, CREATE, async ({ resource, fields: body }) => compact(await api.request('POST', resource, { body })));

  tool('firefly_update', 'Update fields of an existing object. For transactions use firefly_update_transaction.', {
    resource: z.enum(WRITABLE), id, fields,
  }, UPDATE, async ({ resource, id: oid, fields: body }) => compact(await api.request('PUT', `${resource}/${oid}`, { body })));

  tool('firefly_set_budget_limit', 'Set the amount available in a budget for a period. Updates the limit for exactly that period and currency if there is one, otherwise creates it.', {
    budget_id: id, start: date, end: date, amount, currency_code: z.string().length(3).optional(),
  }, UPDATE, async ({ budget_id, ...body }) => {
    const code = body.currency_code ?? (await api.get('currencies/primary')).data.attributes.code;
    const found = (await api.get(`budgets/${budget_id}/limits`, { start: body.start, end: body.end })).data.find(({ attributes: l }) => l.start.slice(0, 10) === body.start && l.end.slice(0, 10) === body.end && l.currency_code === code);
    const payload = { ...body, currency_code: code };
    return compact(found
      ? await api.request('PUT', `budgets/${budget_id}/limits/${found.id}`, { body: payload })
      : await api.request('POST', `budgets/${budget_id}/limits`, { body: { ...payload, budget_id } }));
  });

  if (canDelete) {
    tool('firefly_delete', 'Permanently delete one object. Cannot be undone through the API. Deleting an account also deletes its transactions. Always confirm the exact object with the user first.', {
      resource: z.enum(['transactions', ...WRITABLE]), id,
    }, UPDATE, async ({ resource, id: oid }) => {
      await api.request('DELETE', `${resource}/${oid}`);
      return `Deleted ${resource}/${oid}.`;
    });
  }
}

await server.connect(new StdioServerTransport());
