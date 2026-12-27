// Trim JSON:API responses so they cost few tokens but keep every meaningful value.

const NOISE = new Set(['links', 'created_at', 'updated_at', 'order', 'zoom_level', 'latitude', 'longitude', 'currency_symbol', 'currency_name', 'currency_decimal_places', 'import_hash_v2', 'bunq_payment_id', 'user', 'original_source', 'recurrence_total', 'recurrence_count']);
const isNoise = (k) => NOISE.has(k) || /^(native|pc|primary)_currency_(symbol|name|decimal_places|id)$/.test(k) || /^foreign_currency_(symbol|decimal_places|id)$/.test(k) || /^sepa_/.test(k);
const SECRET = new Set(['secret', 'access_token']);

export function strip(v) {
  if (Array.isArray(v)) return v.map(strip);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (SECRET.has(k)) { out[k] = '[redacted]'; continue; }
      if (isNoise(k) || x === null || x === '') continue;
      if (Array.isArray(x) && x.length === 0) continue;
      out[k] = strip(x);
    }
    return out;
  }
  return v;
}

export function flatten(item) {
  if (!item || typeof item !== 'object' || !item.attributes) return strip(item);
  return { id: item.id, ...strip(item.attributes) };
}

export function compact(res) {
  if (!res || typeof res !== 'object' || !('data' in res)) return strip(res);
  if (!Array.isArray(res.data)) return flatten(res.data);
  const out = { items: res.data.map(flatten) };
  const p = res.meta?.pagination;
  if (p) {
    out.page = p.current_page;
    out.total_pages = p.total_pages;
    out.total_items = p.total;
    if (p.current_page < p.total_pages) out.note = `More results: request page ${p.current_page + 1}.`;
  }
  return out;
}

const MAX_CHARS = 60_000;
export function toText(v) {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  if (s.length <= MAX_CHARS) return s;
  return `${s.slice(0, MAX_CHARS)}\n[TRUNCATED: ${s.length} characters in total. Use a smaller limit, a narrower date range or a filter.]`;
}
