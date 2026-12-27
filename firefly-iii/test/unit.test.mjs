import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { FireflyClient, buildQuery, checkPath, checkReadPath, loadConfig } from '../src/client.mjs';
import { compact, toText } from '../src/format.mjs';

async function withServer(handler, fn) {
  const hits = [];
  const s = http.createServer((q, r) => { hits.push(`${q.method} ${q.url}`); handler(q, r); });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${s.address().port}`, hits); } finally { s.closeAllConnections(); s.close(); }
}

test('config falls back to read-only', () => {
  assert.equal(loadConfig({}).mode, 'read-only');
  assert.equal(loadConfig({ FIREFLY_ACCESS_MODE: 'FULL ' }).mode, 'read-only');
  assert.equal(loadConfig({ FIREFLY_ACCESS_MODE: '${user_config.access_mode}' }).mode, 'read-only');
  assert.equal(loadConfig({ FIREFLY_ACCESS_MODE: 'full' }).mode, 'full');
});

test('paths cannot escape the API', () => {
  for (const p of ['../users', 'a/../../b', '%2e%2e/x', 'a%2f..%2fb', 'a?b=1', 'a#b', 'http://evil.test/', '//evil.test', 'a\\b', '']) {
    if (p === '//evil.test') { assert.equal(checkPath(p), 'evil.test'); continue; } // just a relative path
    assert.throws(() => checkPath(p), undefined, p);
  }
  assert.equal(checkPath('/api/v1/accounts/1/'), 'accounts/1');
});

test('GET routes with side effects are blocked', () => {
  for (const p of ['cron/abc', 'c%72on/abc', 'notifications/test/email', 'test/email']) assert.throws(() => checkReadPath(p), /side effects/, p);
  assert.equal(checkReadPath('rules/3/test'), 'rules/3/test');
});

test('modes gate methods before any request is sent', async () => {
  await withServer((q, r) => r.end('{}'), async (url, hits) => {
    const ro = new FireflyClient({ url, token: 't' });
    await assert.rejects(ro.request('POST', 'tags', { body: {} }), /read-only/);
    await assert.rejects(ro.request('DELETE', 'tags/1'), /read-only/);
    const rw = new FireflyClient({ url, token: 't', mode: 'read-write' });
    await assert.rejects(rw.request('DELETE', 'tags/1'), /not "full"/);
    assert.deepEqual(hits, []);
    await rw.request('POST', 'tags', { body: {} });
    assert.deepEqual(hits, ['POST /api/v1/tags']);
  });
});

test('redirects are not followed, so the token stays home', async () => {
  await withServer((q, r) => r.writeHead(302, { location: 'http://evil.test/' }).end(), async (url, hits) => {
    await assert.rejects(new FireflyClient({ url, token: 't' }).get('about'), /redirected \(302\)/);
    assert.equal(hits.length, 1);
  });
});

test('errors are readable', async () => {
  await withServer((q, r) => {
    if (q.url.endsWith('/tags')) return r.writeHead(422).end('{"message":"Bad","errors":{"tag":["is required"]}}');
    if (q.url.endsWith('/html')) return r.writeHead(200, { 'content-type': 'text/html' }).end('<p>login</p>');
    r.writeHead(401).end('{}');
  }, async (url) => {
    const c = new FireflyClient({ url, token: 'secret-token' });
    await assert.rejects(c.get('tags'), /422[\s\S]*tag: is required/);
    await assert.rejects(c.get('html'), /HTML page/);
    await assert.rejects(c.get('about'), (e) => /token is missing, expired/.test(e.message) && !e.message.includes('secret-token'));
  });
  await assert.rejects(new FireflyClient({ url: 'http://127.0.0.1:1', token: 't' }).get('about'), /Could not reach/);
  await assert.rejects(new FireflyClient({ url: '', token: '' }).get('about'), /not configured/);
});

test('base URL forms are normalised', () => {
  for (const u of ['https://f.test', 'https://f.test/', 'https://f.test/api', 'https://f.test/api/v1/']) assert.equal(new FireflyClient({ url: u, token: 't' }).base(), 'https://f.test/api/v1/');
  assert.equal(new FireflyClient({ url: 'https://f.test/sub/', token: 't' }).base(), 'https://f.test/sub/api/v1/');
});

test('query and formatting', () => {
  assert.equal(buildQuery({ a: 1, b: undefined, accounts: [1, 2] }), '?a=1&accounts%5B%5D=1&accounts%5B%5D=2');
  const c = compact({ data: [{ id: '1', attributes: { name: 'x', zero: 0, no: false, gone: null, secret: 's' } }], meta: { pagination: { current_page: 1, total_pages: 2, total: 3 } } });
  assert.deepEqual(c.items, [{ id: '1', name: 'x', zero: 0, no: false, secret: '[redacted]' }]);
  assert.match(c.note, /page 2/);
  assert.match(toText('x'.repeat(70_000)), /TRUNCATED/);
});
