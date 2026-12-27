// Minimal Firefly III API client. The token is only ever sent to the configured origin.

export const MODES = ['read-only', 'read-write', 'full'];
const TIMEOUT_MS = 30_000;

export class FireflyError extends Error {}

export function loadConfig(env) {
  const clean = (v) => (v && !v.startsWith('${') ? v.trim() : '');
  const mode = clean(env.FIREFLY_ACCESS_MODE) || 'read-only';
  return {
    url: clean(env.FIREFLY_URL),
    token: clean(env.FIREFLY_TOKEN),
    // Anything unrecognised falls back to the safest mode.
    mode: MODES.includes(mode) ? mode : 'read-only',
  };
}

/** Reject anything that could leave /api/v1 or hide a query string in the path. */
export function checkPath(path) {
  const p = String(path).replace(/^\/+/, '').replace(/^(api\/)?v1\//, '').replace(/\/+$/, '');
  if (!/^[A-Za-z0-9_\-./%]+$/.test(p) || p.split('/').some((s) => /^(\.|%2e){1,2}$/i.test(s) || s === '') || /%(2f|5c|3f|23|00)/i.test(p)) {
    throw new FireflyError(`Invalid API path: ${path}`);
  }
  return p;
}

// These GET routes have side effects, so they are not "reads".
const GET_WITH_SIDE_EFFECTS = /^(cron|preferences\/test|notifications\/test|test)(\/|$)|(^|\/)test\/[^/]+$/i;
export function checkReadPath(path) {
  const p = checkPath(path);
  if (GET_WITH_SIDE_EFFECTS.test(decodeURIComponent(p))) {
    throw new FireflyError(`GET /${p} has side effects and is blocked.`);
  }
  return p;
}

export function buildQuery(params = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      const key = k.endsWith('[]') ? k : `${k}[]`;
      for (const x of v) q.append(key, String(x));
    } else q.append(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

export class FireflyClient {
  constructor({ url, token, mode = 'read-only' }) {
    this.url = url;
    this.token = token;
    this.mode = mode;
  }

  base() {
    if (!this.url || !this.token) {
      throw new FireflyError('Firefly III is not configured. Set the URL and personal access token in the plugin options; see the plugin README.');
    }
    let u;
    try {
      u = new URL(this.url);
    } catch {
      throw new FireflyError(`Firefly III URL is not a valid URL: ${this.url}`);
    }
    if (!/^https?:$/.test(u.protocol)) throw new FireflyError('Firefly III URL must start with http:// or https://');
    return u.origin + u.pathname.replace(/\/+$/, '').replace(/\/api(\/v1)?$/, '') + '/api/v1/';
  }

  /** Second line of defence: write tools are not registered in read-only mode either. */
  assertAllowed(method) {
    if (method === 'GET') return;
    if (this.mode === 'read-only') throw new FireflyError(`${method} refused: plugin is in read-only mode.`);
    if (method === 'DELETE' && this.mode !== 'full') throw new FireflyError('DELETE refused: access mode is not "full".');
  }

  async request(method, path, { query, body } = {}) {
    this.assertAllowed(method);
    const p = method === 'GET' ? checkReadPath(path) : checkPath(path);
    const target = this.base() + p + buildQuery(query);
    let res;
    let text;
    try {
      res = await fetch(target, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      text = await res.text();
    } catch (e) {
      const why = e.name === 'TimeoutError' ? `timed out after ${TIMEOUT_MS / 1000}s` : e.cause?.code || e.message;
      const hint = method === 'GET' ? '' : ' The change may or may not have been applied; check before retrying.';
      throw new FireflyError(`Could not reach Firefly III: ${why}.${hint}`);
    }
    if (res.status >= 300 && res.status < 400) {
      throw new FireflyError(`Firefly III redirected (${res.status}) to ${res.headers.get('location')}. Check the configured URL (http vs https, or a login proxy in front).`);
    }
    let json;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = undefined;
    }
    if (!res.ok) throw new FireflyError(describeError(res.status, json, text));
    if (json === undefined) {
      if (/text\/html/.test(res.headers.get('content-type') || '')) {
        throw new FireflyError('Got an HTML page instead of JSON. Check the configured URL.');
      }
      return text; // CSV exports and similar
    }
    return json;
  }

  get(path, query) {
    return this.request('GET', path, { query });
  }
}

function describeError(status, json, text) {
  const parts = [`Firefly III returned HTTP ${status}`];
  if (status === 401) parts.push('the access token is missing, expired or revoked');
  else if (json?.message) parts.push(json.message);
  else if (text && !json) parts.push(text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200));
  if (json?.errors) {
    for (const [field, msgs] of Object.entries(json.errors)) parts.push(`${field}: ${[].concat(msgs).join(' ')}`);
  }
  return parts.join('\n- ');
}
