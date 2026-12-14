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
  assert.equal(result.ok, false); assert.equal(result.error, 'RESOURCE_HASH_MISMATCH'); assert.equal(result.failedCheck, 'FRONTEND_HTML');
  const other = await checkLinuxDeployment({ manifest: [{ ...manifest[1], sha256: digest('different') }], send: fixture().send });
  assert.equal(other.ok, false); assert.equal(other.error, 'RESOURCE_HASH_MISMATCH'); assert.equal(other.failedCheck, 'RESOURCE:/assets/test.js');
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

const edgeSource = html.replace('</html>', '<body><div id="root"></div></body></html>');
const edgeManifest = [{ path: '/index.html', sha256: digest(edgeSource) }, manifest[1]];
const ray = 'a6a096daff1480c6', edgeStamp = 1797286757000;
const beacon = `<script type="module" src="https://static.cloudflareinsights.com/beacon.min.js/vce701823e78c4301a35b7e07294d87301792088814092" integrity="sha512-UKNk8GbxkABxKcXYuLkO16EleLGUkcvJWtpSNmExE0Too3ZaFAxTscNWEc1OdAv5/BikHawapSCaiD2XCmp+Bw==" data-cf-beacon='{"version":"2024.11.0","token":"1905da6a08b74ac09dd36bddb51f718e","r":1,"spa":2}' crossorigin="anonymous"></script>`;
// Exact public JSD addition captured at the edge. Never executed by these tests.
const jsd = `<script>(function(){function c(){var b=a.contentDocument||(a.contentWindow&&a.contentWindow.document);if(b){var d=b.createElement('script');d.innerHTML="window.__CF$cv$params={r:'a6a096daff1480c6',t:'MTc5NzI4Njc1Nw=='};var l=window.parent.location,o;try{o=new URL(l.origin).origin}catch(e){try{o=new URL(new URL(l.href).origin).origin}catch(e){o=''}}var u='/cdn-cgi/challenge-platform/scripts/jsd/main.js?ray=a6a096daff1480c6',a=document.createElement('script');a.src=o?new URL(u,o).href:u;document.getElementsByTagName('head')[0].appendChild(a);";b.getElementsByTagName('head')[0].appendChild(d)}}if(document.body){var a=document.createElement('iframe');a.height=1;a.width=1;a.style.position='absolute';a.style.top=0;a.style.left=0;a.style.border='none';a.style.visibility='hidden';document.body.appendChild(a);if('loading'!==document.readyState)c();else if(window.addEventListener)document.addEventListener('DOMContentLoaded',c);else{var e=document.onreadystatechange||function(){};document.onreadystatechange=function(b){e(b);'loading'!==document.readyState&&(document.onreadystatechange=e,c())}}}})();</script>`;
function edgeFixture({ source = edgeSource, addition = beacon + '\n' + jsd, headerRay = ray + '-DFW', patch = value => value } = {}) {
  const f = fixture();
  return { calls: f.calls, async send(path, options) {
    const response = await f.send(path, options);
    return path === '/' || path === '/index.html' ? patch({ ...response,
      body: Buffer.from(source.replace('</body>', (typeof addition === 'function' ? addition(path) : addition) + '</body>')),
      headers: { ...response.headers, 'cf-ray': headerRay },
    }) : response;
  } };
}
async function edgeResult(options = {}) {
  const { now = () => edgeStamp, ...fixtureOptions } = options;
  return checkLinuxDeployment({ manifest: edgeManifest, send: edgeFixture(fixtureOptions).send, now });
}

test('valida el par Cloudflare exacto y conserva SHA del proyecto, distinguiendo bytes del edge', async () => {
  const result = await edgeResult({ addition: path => path === '/' ? jsd + beacon + '\n' : beacon + '\n' + jsd });
  assert.equal(result.ok, true); assert.equal(result.checks.length, 26);
  const checks = result.checks.filter(check => ['FRONTEND_HTML', 'RESOURCE:/index.html'].includes(check.id));
  assert.equal(checks.length, 2);
  for (const check of checks) {
    assert.equal(check.projectHashVerified, true); assert.equal(check.edgeAdditionsValidated, true);
    assert.equal(check.projectSha256, digest(edgeSource)); assert.notEqual(check.rawSha256, check.projectSha256);
    assert.equal(check.projectBytes, Buffer.byteLength(edgeSource));
    assert.equal(check.edgeAdditions.canonicalPairSha256, check.id === 'FRONTEND_HTML'
      ? '7dd4eae3eea9cc6f142f293ef0d703499df1e66dc85d376ba351cea64185895c'
      : '7544a852def6ffdfb83d1351157bc15ee4f2aa44910e96e85edfb07a0dd732f7');
  }
  const asset = result.assets.find(value => value.path === '/index.html');
  assert.equal(asset.sha256, digest(edgeSource)); assert.equal(asset.projectSha256, asset.sha256);
  assert.equal(asset.rawBytes, Buffer.byteLength(edgeSource + beacon + '\n' + jsd));
  assert.equal(asset.bytes, Buffer.byteLength(edgeSource));
  assert.ok(!JSON.stringify(result).includes(beacon));
});

test('HTML sin transformación en LAN conserva comparación exacta y no afirma adiciones validadas', async () => {
  const result = await checkLinuxDeployment({ connectAddress: '192.168.20.13', manifest, send: fixture().send });
  assert.equal(result.ok, true);
  for (const check of result.checks.filter(value => ['FRONTEND_HTML', 'RESOURCE:/index.html'].includes(value.id))) {
    assert.equal(check.rawSha256, digest(html)); assert.equal(check.projectSha256, digest(html));
    assert.equal(check.projectHashVerified, true); assert.equal(check.edgeAdditionsValidated, false);
  }
});

test('solo varían los dos Ray coincidentes y el timestamp actual del script fijado', async () => {
  const newerRay = '1111222233334444', newerTime = edgeStamp + 1000;
  const addition = beacon + '\n' + jsd.replaceAll(ray, newerRay).replace('MTc5NzI4Njc1Nw==', Buffer.from(String(newerTime / 1000)).toString('base64'));
  const result = await edgeResult({ addition, headerRay: newerRay + '-QRO', now: () => newerTime });
  assert.equal(result.ok, true); assert.equal(result.assets[0].projectSha256, digest(edgeSource));
});

test('scripts desconocidos, código, beacon, atributos y whitespace adicionales no se eliminan', async () => {
  const valid = beacon + '\n' + jsd;
  const additions = [
    '<script>unknown()</script>', beacon, jsd, valid + '<script>unknown()</script>',
    '<script>unknown()</script>' + valid, valid + valid,
    valid.replace('1905da6a08b74ac09dd36bddb51f718e', '00000000000000000000000000000000'),
    valid.replace('"spa":2', '"spa":3'), valid.replace('integrity="sha512-', 'integrity="sha384-'),
    valid.replace('crossorigin="anonymous"', 'crossorigin="anonymous" data-extra="1"'),
    valid.replace('function c(){', 'function c(){evil();'), valid.replace('<script>', '<script nonce="extra">'),
    valid.replace('\n<script>', '\n\n<script>'),
  ];
  for (const addition of additions) {
    const result = await edgeResult({ addition });
    assert.equal(result.ok, false); assert.equal(result.failedCheck, 'FRONTEND_HTML');
    assert.equal(result.checks.length, 0);
  }
});

test('los bytes del HTML fuente deben mantener su hash después de validar las adiciones', async () => {
  for (const source of [edgeSource.replace('id="root"', 'id="changed"'), '\uFEFF' + edgeSource, edgeSource + '\n']) {
    const result = await edgeResult({ source });
    assert.equal(result.ok, false); assert.equal(result.error, 'RESOURCE_HASH_MISMATCH');
    assert.equal(result.failedCheck, 'FRONTEND_HTML');
  }
});

test('la segunda disposición exacta rechaza código, separadores o scripts agregados', async () => {
  const valid = jsd + beacon + '\n';
  for (const addition of [jsd + '\n' + beacon, jsd + '\n' + beacon + '\n', valid + '\n',
    valid.replace('function c(){', 'function c(){evil();'), valid.replace('"r":1', '"r":2'),
    '<script>unknown()</script>' + valid, valid + '<script>unknown()</script>', valid + valid]) {
    const result = await edgeResult({ addition });
    assert.equal(result.ok, false); assert.equal(result.failedCheck, 'FRONTEND_HTML');
    assert.equal(result.checks.length, 0);
  }
});

test('Ray ausente, discordante, duplicado o con query distinta no acredita Cloudflare', async () => {
  const additions = [
    { patch: response => ({ ...response, headers: Object.fromEntries(Object.entries(response.headers).filter(([name]) => name !== 'cf-ray')) }) },
    { headerRay: '' }, { headerRay: 'ffffffffffffffff-DFW' },
    { addition: beacon + '\n' + jsd.replace('?ray=' + ray, '?ray=ffffffffffffffff') },
    { addition: beacon + '\n' + jsd.replace("r:'" + ray + "'", "r:'" + ray + "',r:'" + ray + "'") },
    { addition: beacon + '\n' + jsd.replace('?ray=' + ray, '?ray=' + ray + '&extra=1') },
    { addition: beacon + '\n' + jsd.replace("r:'" + ray + "'", "r:'abcd'") },
  ];
  for (const options of additions) {
    const result = await edgeResult(options);
    assert.equal(result.ok, false); assert.equal(result.failedCheck, 'FRONTEND_HTML');
  }
});

test('timestamp no numérico, base64 no canónico, vencido o futuro falla sin flexibilizar ventana', async () => {
  const invalid = ['not-a-time', Buffer.from('abcdefghij').toString('base64'), 'MTc5NzI4Njc1Nw', 'MTc5NzI4Njc1Nx=='];
  for (const value of invalid) assert.equal((await edgeResult({ addition: beacon + '\n' + jsd.replace('MTc5NzI4Njc1Nw==', value) })).ok, false);
  for (const now of [() => edgeStamp + 300001, () => edgeStamp - 5001]) {
    const result = await edgeResult({ now }); assert.equal(result.ok, false); assert.equal(result.error, 'CLOUDFLARE_TIMESTAMP_INVALID');
  }
  const duplicated = beacon + '\n' + jsd.replace("t:'MTc5NzI4Njc1Nw=='", "t:'MTc5NzI4Njc1Nw==',t:'MTc5NzI4Njc1Nw=='");
  assert.equal((await edgeResult({ addition: duplicated })).ok, false);
});

test('sin TLS autorizado o sin referencia no se atribuye verificación de bytes del proyecto', async () => {
  const badTls = await edgeResult({ patch: response => ({ ...response, authorizedTLS: false }) });
  assert.equal(badTls.ok, false); assert.equal(badTls.error, 'TLS_NOT_AUTHORIZED');
  const noReference = await checkLinuxDeployment({ send: edgeFixture().send, now: () => edgeStamp });
  assert.equal(noReference.ok, true); assert.equal(noReference.checks[0].projectHashVerified, false);
  assert.equal(noReference.checks[0].projectSha256, null); assert.equal(noReference.checks[0].edgeAdditionsValidated, false);
});
