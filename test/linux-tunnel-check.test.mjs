import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkLinuxTunnel, validateInputs } from '../scripts/linux-tunnel-check.mjs';

const site = 'https://rcfito.paxxa.chatgpt.site';
const now = 1_800_000_000_000;
const publisher = { siteUrl: site, serviceToken: 'fictitious_service_token_123456789012345', updateSecret: 'fictitious_update_secret_123456789012345' };
const publicConfig = { mode: 'postgres', managed: true, url: '/supabase', key: 'sb_publishable_fictitious' };
const state = { format: 1, id: 'fictitious-boot:1', status: 'published', url: 'https://fictitious-linux.trycloudflare.com', startedAt: new Date(now - 30_000).toISOString(), checkedAt: now, publishedAt: now - 15_000, expiresAt: now + 105_000 };

function fixture(updatedAt = now - 5000) {
  const calls = [];
  return { calls, async send(value, options) {
    const url = new URL(value); const path = url.pathname; calls.push({ url: value, options });
    assert.equal(options.redirect, 'error');
    if (url.origin === site) {
      assert.equal(options.headers.get('OAI-Sites-Authorization'), `Bearer ${publisher.serviceToken}`);
      assert.equal(options.headers.get('authorization'), null);
      if (path === '/rcfito-config.json') return Response.json(publicConfig);
      if (path === '/api/tunnel') return options.method === 'POST' ? Response.json({}, { status: 401 }) : Response.json({ available: true, updatedAt, expiresAt: updatedAt + 120_000 });
      if (path === '/supabase/auth/v1/health') return Response.json({ backend: 'postgres' });
      if (path === '/') return new Response('<script type="module" src="/assets/fictitious.js"></script>');
      if (path === '/assets/fictitious.js') return new Response('/* fixture */', { headers: { 'content-type': 'application/javascript' } });
      if (path === '/supabase/rest/v1/query' || path === '/supabase/functions/v1/admin-create-user') return Response.json({}, { status: 401 });
      return Response.json({}, { status: 404 });
    }
    assert.equal(url.origin, state.url);
    assert.equal(options.headers.get('OAI-Sites-Authorization'), null);
    assert.equal(options.headers.get('authorization'), null);
    if (options.headers.get('origin') === 'https://untrusted.example.invalid') return Response.json({}, { status: 403 });
    const headers = { 'access-control-allow-origin': site };
    if (options.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...headers, 'access-control-allow-headers': 'apikey, authorization, content-type, x-client-info, range, prefer' } });
    if (path === '/auth/v1/health') return Response.json({ backend: 'postgres' }, { headers });
    if (path === '/auth/v1/token') return Response.json({ code: 'INVALID_CREDENTIALS' }, { status: 401, headers });
    if (path === '/rest/v1/query' || path === '/functions/v1/admin-create-user') return Response.json({}, { status: 401, headers });
    return Response.json({}, { status: 404, headers });
  } };
}

test('valida arranque actual, lease y configuración nativa pública', () => {
  assert.equal(validateInputs(state, publisher, publicConfig, now).url, state.url);
  for (const change of [{ status: 'waiting' }, { checkedAt: now - 90_001 }, { startedAt: new Date(now + 10_000).toISOString() }, { expiresAt: now - 1 }, { publishedAt: now - 1 }, { url: state.url + '?redirect=1' }]) assert.throws(() => validateInputs({ ...state, ...change }, publisher, publicConfig, now));
  assert.throws(() => validateInputs(state, { ...publisher, siteUrl: 'https://foreign.example.invalid' }, publicConfig, now));
  assert.throws(() => validateInputs(state, publisher, { ...publicConfig, key: 'sb_secret_fictitious' }, now));
  assert.throws(() => validateInputs(state, publisher, { ...publicConfig, mode: 'supabase' }, now));
});

test('29 controles no envían credenciales de Sites al túnel ni modifican negocio', async () => {
  const mock = fixture();
  const result = await checkLinuxTunnel({ state, publisher, publicConfig, expectUpdatedAfter: now - 6000, send: mock.send, now: () => now });
  assert.equal(result.ok, true);
  assert.equal(result.checks.filter(check => check.scope === 'site').length, 9);
  assert.equal(result.checks.filter(check => check.scope === 'tunnel').length, 20);
  assert.equal(result.site.updatedAt, now - 5000);
  for (const call of mock.calls) {
    assert.equal([...call.options.headers.values()].some(value => value.includes(publisher.updateSecret)), false);
    const body = call.options.body ?? '';
    assert.equal(body.includes(publisher.serviceToken), false);
    assert.equal(body.includes(publisher.updateSecret), false);
    if (call.options.body?.includes('agricultural_units')) assert.equal(JSON.parse(call.options.body).action, 'select');
  }
  assert.equal(JSON.stringify(result).includes(publisher.serviceToken), false);
  assert.equal(JSON.stringify(result).includes(publisher.updateSecret), false);
});

test('el registro Sites anterior al publicador actual o al umbral no aprueba', async () => {
  const stale = await checkLinuxTunnel({ state, publisher, publicConfig, send: fixture(state.publishedAt - 1).send, now: () => now });
  assert.equal(stale.ok, false); assert.equal(stale.error, 'SITE_REGISTRY_NOT_CURRENT');
  const threshold = await checkLinuxTunnel({ state, publisher, publicConfig, expectUpdatedAfter: now, send: fixture().send, now: () => now });
  assert.equal(threshold.ok, false); assert.equal(threshold.failedCheck, 'SITE_CURRENT_REGISTRY');
});

test('un fallo de red o respuesta no expone su causa privada en recibos', async () => {
  const result = await checkLinuxTunnel({ state, publisher, publicConfig, send: async () => { throw new Error(publisher.serviceToken, { cause: publisher.updateSecret }); }, now: () => now });
  assert.equal(result.ok, false); assert.equal(result.error, 'CHECK_REQUEST_FAILED');
  assert.equal(JSON.stringify(result).includes(publisher.serviceToken), false);
  assert.equal(JSON.stringify(result).includes(publisher.updateSecret), false);
});
