import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
const base = 'http://web:8080', origin = 'https://rc.passa.com.mx';
const checks = [];
const pass = id => checks.push({ id, ok: true });
async function request(path, options = {}) {
  const headers = new Headers(options.headers); if (!headers.has('host')) headers.set('host', 'rc.passa.com.mx');
  // Node fetch derives Host from its URL; use the HTTP client to verify exact Host guards.
  return new Promise((done, reject) => {
    const call = httpRequest(base + path, { method: options.method ?? 'GET', headers: Object.fromEntries(headers) }, response => {
      const chunks = []; let size = 0;
      response.on('data', chunk => { size += chunk.length; if (size > 12 * 1024 * 1024) call.destroy(new Error('QA response too large')); else chunks.push(chunk); });
      response.on('error', reject);
      response.on('end', () => {
        const outgoing = new Headers();
        for (const [name, value] of Object.entries(response.headers)) if (value !== undefined) outgoing.set(name, Array.isArray(value) ? value.join(', ') : value);
        done(new Response([204, 205, 304].includes(response.statusCode) || options.method === 'HEAD' ? null : Buffer.concat(chunks), { status: response.statusCode, headers: outgoing }));
      });
    });
    call.setTimeout(10000, () => call.destroy(new Error('QA request timed out')));
    call.on('error', reject); call.end(options.body);
  });
}
const deadline = Date.now() + 30000;
while (true) {
  try { const response = await request('/rcfito-config.json'); if (response.ok) { await response.body?.cancel(); break; } }
  catch { /* Wait for readiness of the new isolated containers only. */ }
  if (Date.now() >= deadline) throw new Error('El stack QA no quedo listo.');
  await new Promise(resolve => setTimeout(resolve, 200));
}
const configResponse = await request('/rcfito-config.json');
assert.equal(configResponse.headers.get('cache-control'), 'no-store');
assert.deepEqual(await configResponse.json(), { mode: 'postgres', managed: true, url: '/supabase', key: 'sb_publishable_fictitious' }); pass('config-postgres-no-store');
const page = await request('/'); assert.equal(page.status, 200); assert.equal(page.headers.get('cache-control'), 'no-store');
const html = await page.text(); assert.match(html, /<html/); assert.ok(!html.includes('trycloudflare.com') && !html.includes('rcfito.paxxa.chatgpt.site')); pass('frontend-local');
const assets = JSON.parse(readFileSync('/app/qa-assets.json', 'utf8'));
assert.ok(assets.length > 10);
for (const asset of assets) {
  assert.ok(asset.startsWith('/') && !asset.includes('..'));
  const response = await request(asset); assert.equal(response.status, 200, asset);
  if (/\.(?:js|css|html|json)$/.test(asset)) { const text = await response.text(); assert.ok(!text.includes('rcfito.paxxa.chatgpt.site') && !text.includes('trycloudflare.com'), asset); }
  else await response.body?.cancel();
}
pass('all-assets-without-sites');
const health = await request('/supabase/auth/v1/health'); assert.equal(health.status, 200); assert.equal((await health.json()).backend, 'postgres'); pass('native-health');
const login = await request('/supabase/auth/v1/token?grant_type=password', { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: '{"email":"fixture@example.invalid","password":"fictitious-only"}' });
assert.equal(login.status, 200); const session = await login.json(); assert.match(session.access_token, /^[a-f0-9]{64}$/); pass('native-login');
const headers = { authorization: 'Bearer ' + session.access_token, origin, 'content-type': 'application/json', cookie: 'fixture-cookie-only', 'OAI-Sites-Authorization': 'Bearer fixture-sites-only' };
const queryBody = JSON.stringify({ table: 'products', action: 'select', columns: ['id', 'name'] });
assert.equal((await request('/supabase/rest/v1/query', { method: 'POST', headers: { 'content-type': 'application/json' }, body: queryBody })).status, 401); pass('anonymous-query-denied');
const catalog = await request('/supabase/rest/v1/query', { method: 'POST', headers, body: queryBody });
assert.equal(catalog.status, 200); assert.equal((await catalog.json())[0].id, 'fixture-product'); pass('catalog-query');
const query = await request('/api/application-query', { method: 'POST', headers, body: '{"query":{"operation":"pendientes"}}' });
assert.equal(query.status, 200); assert.equal((await query.json()).result.revision, 'fixture-v1'); pass('application-rpc');
const settings = await request('/api/ai-settings', { headers }); assert.equal(settings.status, 200); const configuration = await settings.json(); assert.equal(configuration.configured, false); assert.equal(configuration.storageReady, true); pass('ai-settings-storage');
for (const path of ['/api/application-draft', '/api/application-chat', '/api/application-query', '/api/application-transcription']) { assert.equal((await request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401); pass('anonymous-' + path.split('/').at(-1)); }
for (const path of ['/supabase/auth/v1/admin/users', '/supabase/auth/v1/signup', '/supabase/project/default', '/api/tunnel', '/supabase/auth/v1/%61dmin/users']) { assert.equal((await request(path)).status, 404, path); pass('restricted-' + path); }
assert.equal((await request('/api/application-query', { method: 'POST', headers: { ...headers, origin: 'https://foreign.invalid' }, body: '{}' })).status, 403); pass('foreign-origin-denied');
assert.equal((await request('/', { headers: { host: 'foreign.invalid' } })).status, 421); pass('foreign-host-denied');
for (const path of ['/.env', '/.env.private', '/.git/config', '/.artifacts/private', '/.sites-runtime/config']) { assert.equal((await request(path)).status, 404, path); pass('private-' + path); }
const readerHeaders = { ...headers, authorization: 'Bearer ' + 'b'.repeat(64) };
assert.equal((await request('/api/ai-settings', { headers: readerHeaders })).status, 403); pass('reader-settings-denied');
assert.equal((await request('/api/application-query', { method: 'POST', headers: readerHeaders, body: '{"query":{"operation":"pendientes"}}' })).status, 403); pass('reader-menu-denied');
const inactiveHeaders = { ...headers, authorization: 'Bearer ' + 'c'.repeat(64) };
assert.equal((await request('/api/ai-settings', { headers: inactiveHeaders })).status, 401); pass('inactive-session-denied');
const observed = await (await fetch('http://rcfito-postgres-api:8081/__fixture/observations')).json();
assert.ok(observed.some(item => item.path === '/rest/v1/query')); assert.ok(observed.every(item => !item.cookie && !item.siteAuthorization && item.origin === null)); pass('private-headers-never-forwarded');
assert.equal((await request('/supabase/auth/v1/logout', { method: 'POST', headers, body: '{}' })).status, 200);
assert.equal((await request('/supabase/auth/v1/user', { headers })).status, 401); pass('logout-revokes-fixture-session');
console.log(JSON.stringify({ ok: true, checks: checks.length, cases: checks, assets: assets.length, backend: 'postgres-fixture', limits: 'Frontera HTTP simulada; no acredita RLS real ni inferencia externa.' }));
