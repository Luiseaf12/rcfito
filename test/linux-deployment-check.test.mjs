import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { checkLinuxDeployment, deploymentRequestOptions, validateDeploymentManifest } from '../scripts/linux-deployment-check.mjs';
const key = 'sb_publishable_fictitious_do_not_include_in_receipts';
const origin = 'https://rc.passa.com.mx';
const html = '<html><script type="module" src="/assets/test.js"></script></html>';
const script = '/* local fixture */';
const digest = value => createHash('sha256').update(value).digest('hex');
const manifest = [{ path: '/index.html', sha256: digest(html) }, { path: '/assets/test.js', sha256: digest(script) }];
function fixture() {
  const calls = [];
  function response(status = 200, body = '{}', type = 'application/json') { return { status, body: Buffer.from(body), headers: { 'content-type': type, 'cache-control': 'no-store' }, authorizedTLS: true, tlsProtocol: 'TLSv1.3' }; }
  return { calls, async send(path, options) {
    calls.push({ path, options });
    assert.equal(options.protocol, 'https:'); assert.equal(options.servername, 'rc.passa.com.mx'); assert.equal(options.rejectUnauthorized, true); assert.equal(options.headers.host, 'rc.passa.com.mx'); assert.equal(options.port, 443);
    assert.equal(options.headers.authorization, undefined); assert.equal(options.headers.cookie, undefined);
    if (path === '/' || path === '/index.html') return response(200, html, 'text/html');
    if (path === '/assets/test.js') return response(200, script, 'text/javascript');
    if (options.headers.origin) { assert.equal(options.headers.origin, 'https://foreign.example.invalid'); return response(403); }
    if (path === '/rcfito-config.json') return response(200, JSON.stringify({ mode: 'postgres', managed: true, url: '/supabase', key }));
    if (path === '/supabase/auth/v1/health') return response(200, '{"ok":true,"backend":"postgres"}');
    if (['/api/ai-settings', '/api/application-query', '/api/application-draft', '/api/application-chat', '/api/application-transcription', '/supabase/rest/v1/query', '/supabase/functions/v1/admin-create-user'].includes(path)) return response(401);
    return response(404);
  } };
}

test('26 controles verifican TLS obligatorio, HTTPS/Host/SNI estables y hashes exactos sin credenciales', async () => {
  const f = fixture(); const result = await checkLinuxDeployment({ connectAddress: '192.168.20.13', manifest, send: f.send });
  assert.equal(result.ok, true); assert.equal(result.checks.length, 26); assert.equal(result.assets.length, 2); assert.equal(result.origin, origin); assert.equal(result.transport.authorizedTLS, true);
  for (const call of f.calls) { assert.equal(call.options.hostname, '192.168.20.13'); if (call.path === '/supabase/rest/v1/query') assert.equal(JSON.parse(call.options.body).action, 'select'); }
  assert.ok(result.checks.every(check => check.authorizedTLS)); assert.equal(JSON.stringify(result).includes(key), false);
});
test('DNS normal conserva identidad TLS y solo permite la dirección privada autorizada como override', async () => {
  const direct = deploymentRequestOptions('192.168.20.13'), normal = deploymentRequestOptions();
  assert.equal(direct.hostname, '192.168.20.13'); assert.equal(normal.hostname, 'rc.passa.com.mx'); assert.equal(normal.servername, normal.hostname); assert.equal(direct.rejectUnauthorized, true);
  assert.equal(direct.checkServerIdentity('192.168.20.13', { subjectaltname: 'DNS:rc.passa.com.mx' }), undefined);
  assert.equal(direct.checkServerIdentity('192.168.20.13', { subjectaltname: 'DNS:foreign.invalid' }).code, 'ERR_TLS_CERT_ALTNAME_INVALID');
  for (const address of ['192.168.20.14', '127.0.0.1', '8.8.8.8', '192.168.20.13:443', 'https://192.168.20.13', '::1']) {
    const f = fixture(); const result = await checkLinuxDeployment({ connectAddress: address, send: f.send }); assert.equal(result.ok, false); assert.equal(result.error, 'INVALID_CONNECT_ADDRESS'); assert.equal(f.calls.length, 0);
  }
  const f = fixture(); assert.equal((await checkLinuxDeployment({ send: f.send })).ok, true); assert.ok(f.calls.every(call => call.options.hostname === normal.hostname));
});
test('rechaza manifiestos ambiguos y un recurso con bytes diferentes no obtiene recibo aprobado', async () => {
  for (const entries of [[], [{ path: '//foreign.invalid/file.js', sha256: digest('') }], [{ path: '/.env', sha256: digest('') }], [{ path: '/api/ai-settings', sha256: digest('') }], [{ path: '/assets/../index.html', sha256: digest('') }], [{ path: '/index.html?token=x', sha256: digest('') }], [{ path: '/index.html', sha256: 'invalid' }], [manifest[0], manifest[0]]]) assert.throws(() => validateDeploymentManifest(entries));
  const result = await checkLinuxDeployment({ manifest: [{ ...manifest[0], sha256: digest('different') }], send: fixture().send });
  assert.equal(result.ok, false); assert.equal(result.error, 'RESOURCE_HASH_MISMATCH'); assert.equal(result.failedCheck, 'RESOURCE:/index.html');
});
test('TLS sin autorizar, cuerpo enorme y fallos privados nunca cuentan como éxito ni exponen su contenido', async () => {
  const unauthorized = await checkLinuxDeployment({ send: async () => ({ status: 200, body: html, authorizedTLS: false }) });
  assert.equal(unauthorized.ok, false); assert.equal(unauthorized.error, 'TLS_NOT_AUTHORIZED'); assert.equal(unauthorized.transport.authorizedTLS, false);
  const oversized = await checkLinuxDeployment({ send: async () => ({ status: 200, body: Buffer.alloc(12 * 1024 * 1024 + 1), authorizedTLS: true }) }); assert.equal(oversized.error, 'RESPONSE_TOO_LARGE');
  const privateValue = 'private-query-key-do-not-log';
  const failed = await checkLinuxDeployment({ send: async () => { throw new Error('https://foreign.invalid/?token=' + privateValue); } });
  assert.equal(failed.ok, false); assert.equal(failed.error, 'REQUEST_FAILED'); assert.equal(JSON.stringify(failed).includes(privateValue), false);
});
test('redirecciones, backend equivocado y dependencia de Sites fallan explícitamente', async () => {
  for (const [patch, expected] of [
    [{ status: 302 }, 'UNEXPECTED_HTTP_STATUS'],
    [{ body: Buffer.from('<html><script src="https://rcfito.paxxa.chatgpt.site/x.js"></script></html>') }, 'UNEXPECTED_SITES_DEPENDENCY'],
  ]) {
    const f = fixture(); const result = await checkLinuxDeployment({ send: async (path, options) => ({ ...await f.send(path, options), ...(path === '/' ? patch : {}) }) }); assert.equal(result.error, expected);
  }
  const f = fixture(); const result = await checkLinuxDeployment({ send: async (path, options) => ({ ...await f.send(path, options), ...(path === '/supabase/auth/v1/health' ? { body: Buffer.from('{"ok":true,"backend":"supabase"}') } : {}) }) }); assert.equal(result.error, 'WRONG_BACKEND');
});
