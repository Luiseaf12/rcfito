import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, readdir, mkdir, realpath, symlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { createLinuxBucket } from '../server/linux-bucket.mjs';
import { createLinuxApplication, createLinuxHttpServer, loadLinuxConfiguration, validLinuxTarget } from '../server/linux-server.mjs';
import { importLinuxObject } from '../scripts/linux-storage-import.mjs';
import { createPostgresApplication } from '../server/postgres-server.mjs';

const origin = 'https://rc.passa.example.invalid';
const key = 'sb_publishable_fictitious';
const aiSecret = 'fictitious-stable-root-secret-32-characters-or-more';
const userId = '11111111-1111-4111-8111-111111111111';
const aiKey = 'fictitious-provider-api-key-1234';
const config = bucket => ({ origin, backendUrl: 'http://backend.invalid:8000', key, aiSecret, bucket });
const objectKey = 'rcfito/ai-settings.json';
async function directory(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rcfito-linux-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
function fixture(options = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    assert.ok(!url.includes('chatgpt.site') && !url.includes('trycloudflare.com'));
    if (url.endsWith('/auth/v1/user')) return Response.json({ id: userId }, { status: options.authStatus ?? 200 });
    if (url.includes('/rest/v1/profiles?')) return Response.json([{ role: options.role ?? 'admin', active: options.active ?? true, menu_permissions: options.menus ?? ['queries'] }], { status: options.profileStatus ?? 200 });
    if (url === 'https://api.openai.com/v1/responses') return options.provider?.(url, init) ?? Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '{"ok":true}' }] }] });
    if (url === 'https://api.openai.com/v1/audio/transcriptions') return Response.json({ text: 'Consulta ficticia transcrita' });
    if (url.endsWith('/application_query_stamp')) return Response.json({ revision: 'fixture-v1', as_of: '2026-12-12T12:00:00Z' });
    if (url.endsWith('/application_query')) return Response.json({ revision: 'fixture-v1', as_of: '2026-12-12T12:00:00Z', query: JSON.parse(init.body).p_query, summary: { destination_count: 0, order_count: 0 }, rows: [], sources: [], incomplete_count: 0, truncated: false });
    return options.proxyResponse?.() ?? Response.json({ ok: true }, { headers: { 'set-cookie': 'never-forward', 'location': 'https://foreign.invalid/' } });
  };
  return { calls, fetch };
}
function req(path, method = 'GET', body, headers = {}) {
  return new Request(origin + path, { method, headers: { origin, authorization: 'Bearer fictitious-admin', ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
}

test('Linux conserva objetos tras reinicio y solo admite espacios de almacenamiento propios', async t => {
  const root = await directory(t), bucket = await createLinuxBucket(root);
  assert.equal(await bucket.get(objectKey), null);
  const saved = await bucket.put(objectKey, '{"encrypted":"fixture"}', { onlyIf: new Headers({ 'if-none-match': '*' }) });
  assert.ok(saved.etag);
  const reopened = await createLinuxBucket(root), object = await reopened.get(objectKey);
  assert.deepEqual(await object.json(), { encrypted: 'fixture' });
  assert.equal(object.etag, saved.etag);
  assert.equal(await bucket.put(objectKey, '{}', { onlyIf: new Headers({ 'if-match': '"stale"' }) }), null);
  assert.equal(await bucket.put(objectKey, '{}', { onlyIf: new Headers({ 'if-none-match': '*' }) }), null);
  for (const invalid of ['../secrets', '/tmp/data', 'rcfito/quick-tunnel.json', 'rcfito/query-context/v1/../../secret.json']) await assert.rejects(bucket.get(invalid));
  await assert.rejects(bucket.put(objectKey, 'x'.repeat(65_537)));
  await assert.rejects(bucket.put(objectKey, 'not-json'));
  assert.equal((await readdir(root)).length, 1);
});

test('Linux impide dos escrituras condicionales ganadoras y conserva el contenido previo ante lock residual', async t => {
  const root = await directory(t), left = await createLinuxBucket(root), right = await createLinuxBucket(root);
  const options = { onlyIf: new Headers({ 'if-none-match': '*' }) };
  const results = await Promise.all([left.put(objectKey, '{"revision":1}', options), right.put(objectKey, '{"revision":2}', options)]);
  assert.equal(results.filter(Boolean).length, 1);
  const before = await (await left.get(objectKey)).text();
  const filename = createHash('sha256').update(objectKey).digest('hex') + '.json';
  await mkdir(join(root, filename + '.lock'));
  assert.equal(await right.put(objectKey, '{}', options), null);
  await assert.rejects(right.put(objectKey, '{}'), /STORAGE_WRITE_BUSY/);
  assert.equal(await (await left.get(objectKey)).text(), before);
});

test('Linux rechaza directorio enlazado y protege permisos de objetos persistentes', async t => {
  const root = await directory(t), target = join(root, 'target'); await mkdir(target);
  const link = join(root, 'link'); await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(createLinuxBucket(link), /UNSAFE_STORAGE_DIRECTORY/);
  const privateRoot = join(root, 'private'), bucket = await createLinuxBucket(privateRoot);
  await bucket.put(objectKey, '{}');
  const file = join(privateRoot, (await readdir(privateRoot))[0]);
  if (process.platform !== 'win32') {
    assert.equal((await stat(privateRoot)).mode & 0o777, 0o700);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await rm(file); await symlink(join(root, 'outside.json'), file);
    await assert.rejects(bucket.get(objectKey));
  }
});

test('configuración cifrada Linux sobrevive reinicio sin exponer clave y exige permiso administrador', async t => {
  const root = await directory(t), bucket = await createLinuxBucket(root), fake = fixture();
  let app = createLinuxApplication(config(bucket), fake);
  const prove = await app(req('/api/ai-settings/test', 'POST', { apiKey: aiKey, model: 'fixture-model', revision: null }));
  assert.equal(prove.status, 200);
  const proof = await prove.json();
  const saved = await app(req('/api/ai-settings', 'PUT', { apiKey: aiKey, model: 'fixture-model', revision: null, testToken: proof.testToken }));
  assert.equal(saved.status, 200);
  const state = await saved.json();
  assert.equal(state.configured, true);
  const disk = await readFile(join(root, (await readdir(root))[0]), 'utf8');
  assert.ok(!disk.includes(aiKey)); assert.ok(!disk.includes(aiSecret));
  app = createLinuxApplication(config(await createLinuxBucket(root)), fake);
  const current = await app(req('/api/ai-settings'));
  assert.equal((await current.json()).revision, state.revision);
  const wrongRoot = createLinuxApplication({ ...config(bucket), aiSecret: 'another-fictitious-secret-at-least-32-characters' }, fake);
  assert.equal((await wrongRoot(req('/api/ai-settings'))).status, 503);
  for (const options of [{ role: 'viewer' }, { role: 'inactive' }, { role: 'admin', active: false }, { profileStatus: 403 }]) {
    const deniedFetch = fixture(options);
    const denied = createLinuxApplication(config(bucket), deniedFetch);
    assert.equal((await denied(req('/api/ai-settings'))).status, 403);
    assert.ok(deniedFetch.calls.every(call => call.url.startsWith('http://backend.invalid:8000/')));
  }
  assert.equal((await app(new Request(origin + '/api/application-chat', { method: 'POST' }))).status, 401);
  assert.equal((await app(new Request(origin + '/api/application-draft', { method: 'POST' }))).status, 401);
});

test('proxy Linux conserva filtros y sesión pero elimina cookies y rechaza redirecciones, origen y rutas privadas', async t => {
  const bucket = await createLinuxBucket(await directory(t)), fake = fixture();
  const app = createLinuxApplication(config(bucket), fake);
  const response = await app(req('/supabase/rest/v1/products?select=id%2Cname', 'GET', undefined, { apikey: key, cookie: 'secret-cookie', 'x-forged-secret': 'private' }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.has('set-cookie'), false);
  assert.equal(response.headers.has('location'), false);
  const forwarded = fake.calls[0];
  assert.equal(forwarded.url, 'http://backend.invalid:8000/rest/v1/products?select=id%2Cname');
  assert.equal(forwarded.init.headers.get('authorization'), 'Bearer fictitious-admin');
  assert.equal(forwarded.init.headers.has('cookie'), false);
  assert.equal(forwarded.init.headers.has('x-forged-secret'), false);
  for (const path of ['/supabase/auth/v1/admin/users', '/supabase/auth/v1/signup', '/supabase/project/default', '/api/tunnel', '/supabase/', '/api/unknown']) assert.equal((await app(req(path))).status, 404);
  assert.equal((await app(req('/supabase/rest/v1/products', 'GET', undefined, { origin: 'https://foreign.invalid' }))).status, 403);
  assert.equal(fake.calls.length, 1);
  const redirected = createLinuxApplication(config(bucket), fixture({ proxyResponse: () => new Response(null, { status: 307, headers: { location: 'https://foreign.invalid' } }) }));
  assert.equal((await redirected(req('/supabase/rest/v1/products'))).status, 502);
});

test('rutas Linux completan captura texto/imagen, consulta, chat y audio con proveedor simulado', async t => {
  const bucket = await createLinuxBucket(await directory(t));
  const common = { agricultural_unit: null, destinations: [], application_number: null, crop: null, field: null, method: null, indicated_date: null, scheduled_date: null, water_l_ha: null, note: '', products: [] };
  const fake = fixture({ provider(url, init) {
    const body = JSON.parse(init.body), name = body.text.format.name;
    const image = body.input?.[0]?.content?.some(item => item.type === 'input_image');
    const value = name === 'rcfito_ai_configuration_test' ? { ok: true }
      : name === 'application_query_plan' ? { action: 'query', query: { operation: 'pendientes' }, clarification: null }
        : image ? { ...common, products: [{ name: 'Producto ficticio', presentation: '1 L', quantity: 3, unit: 'L' }], source_text: 'Producto ficticio 3 L' }
          : common;
    return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(value) }] }] });
  } });
  const app = createLinuxApplication(config(bucket), fake);
  const proof = await (await app(req('/api/ai-settings/test', 'POST', { apiKey: aiKey, model: 'fixture-model', revision: null }))).json();
  assert.equal((await app(req('/api/ai-settings', 'PUT', { apiKey: aiKey, model: 'fixture-model', revision: null, testToken: proof.testToken }))).status, 200);
  const text = await app(req('/api/application-draft', 'POST', { message: 'Texto ficticio' }));
  assert.equal(text.status, 200); assert.deepEqual((await text.json()).draft.products, []);
  const image = { mime_type: 'image/webp', data: 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA' };
  const captured = await app(req('/api/application-draft', 'POST', { image }));
  assert.equal(captured.status, 200); assert.equal((await captured.json()).imageDraft.products[0].quantity, 3);
  for (const [path, body] of [['/api/application-query', { query: { operation: 'pendientes' } }], ['/api/application-chat', { message: 'Qué está pendiente?' }]]) {
    const response = await app(req(path, 'POST', body));
    assert.equal(response.status, 200); assert.equal((await response.json()).result.revision, 'fixture-v1');
  }
  const audio = new FormData(); audio.append('audio', new Blob(['RIFF0000WAVEfictitious'], { type: 'audio/wav' }), 'fictitious.wav');
  const transcribed = await app(new Request(origin + '/api/application-transcription', { method: 'POST', headers: { origin, authorization: 'Bearer fictitious-admin' }, body: audio }));
  assert.equal(transcribed.status, 200); assert.equal((await transcribed.json()).text, 'Consulta ficticia transcrita');
  const viewer = fixture({ role: 'viewer', menus: [] }), denied = createLinuxApplication(config(bucket), viewer);
  for (const path of ['/api/application-query', '/api/application-chat', '/api/application-transcription', '/api/application-draft']) assert.equal((await denied(req(path, 'POST', { message: 'Texto ficticio' }))).status, 403);
  assert.ok(viewer.calls.every(call => call.url.startsWith('http://backend.invalid:8000/')));
});

test('Linux publica solo clave pública y valida origen, backend, secretos y entradas crudas', async t => {
  const root = await directory(t), bucket = await createLinuxBucket(root);
  const app = createLinuxApplication(config(bucket), fixture());
  const publicConfig = await (await app(req('/rcfito-config.json'))).json();
  assert.deepEqual(publicConfig, { mode: 'supabase', managed: true, url: '/supabase', key });
  const native = createLinuxApplication({ ...config(bucket), mode: 'postgres' }, fixture());
  assert.deepEqual(await (await native(req('/rcfito-config.json'))).json(), { mode: 'postgres', managed: true, url: '/supabase', key });
  assert.equal((await app(req('/rcfito-config.json', 'PUT', {}))).status, 405);
  const serviceJwt = 'eyJhbGciOiJIUzI1NiJ9.' + Buffer.from('{"role":"service_role"}').toString('base64url') + '.signature';
  for (const invalid of [{ key: serviceJwt }, { key: 'sb_secret_never_public' }, { origin: 'http://public.invalid' }, { backendUrl: 'http://user:password@backend.invalid' }, { backendUrl: 'http://backend.invalid/path' }, { mode: '' }, { mode: 'demo' }, { mode: 'POSTGRES' }, { mode: null }]) assert.throws(() => createLinuxApplication({ ...config(bucket), ...invalid }));
  const secretFile = join(root, 'secret'); await writeFile(secretFile, aiSecret + '\n');
  const env = { RCFITO_PUBLIC_ORIGIN: origin, RCFITO_PUBLIC_KEY: key, RCFITO_BACKEND_URL: 'http://backend.invalid', RCFITO_AI_CONFIG_SECRET_FILE: secretFile, RCFITO_API_DATA_DIR: join(root, 'objects') };
  assert.equal((await loadLinuxConfiguration(env)).aiSecret, aiSecret);
  assert.equal((await loadLinuxConfiguration({ ...env, RCFITO_BACKEND_MODE: 'postgres' })).mode, 'postgres');
  await assert.rejects(loadLinuxConfiguration({ ...env, RCFITO_BACKEND_MODE: 'demo' }));
  await assert.rejects(loadLinuxConfiguration({ ...env, RCFITO_AI_CONFIG_SECRET: aiSecret }));
  await assert.rejects(loadLinuxConfiguration({ ...env, RCFITO_AI_CONFIG_SECRET_FILE: undefined }));
  for (const path of ['/supabase/auth/v1/%61dmin', '/supabase/rest/v1/../auth', '//foreign.invalid', '/supabase\\auth', '/supabase//rest', 'http://foreign.invalid/', '/api/application-query#fragment']) assert.equal(validLinuxTarget(path), false, path);
  assert.equal(validLinuxTarget('/supabase/rest/v1/products?name=eq.%C3%A1'), true);
});

test('Linux conserva fallback privado de IA y prioriza el objeto cifrado guardado', async t => {
  const root = await directory(t), secret = join(root, 'root-secret'), provider = join(root, 'provider-key');
  await writeFile(secret, aiSecret + '\n'); await writeFile(provider, aiKey + '\n');
  const loaded = await loadLinuxConfiguration({ RCFITO_PUBLIC_ORIGIN: origin, RCFITO_PUBLIC_KEY: key, RCFITO_BACKEND_URL: 'http://backend.invalid', RCFITO_AI_CONFIG_SECRET_FILE: secret, RCFITO_API_DATA_DIR: join(root, 'objects'), OPENAI_API_KEY_FILE: provider, OPENAI_MODEL: 'fixture-model' });
  const app = createLinuxApplication(loaded, fixture());
  const status = await (await app(req('/api/ai-settings'))).json();
  assert.equal(status.source, 'environment'); assert.equal(status.configured, true); assert.equal(status.model, 'fixture-model');
  assert.ok(!JSON.stringify(status).includes(aiKey));
  const proof = await (await app(req('/api/ai-settings/test', 'POST', { model: 'fixture-model', revision: null }))).json();
  assert.equal((await app(req('/api/ai-settings', 'PUT', { model: 'fixture-model', revision: null, testToken: proof.testToken }))).status, 200);
  const changed = createLinuxApplication({ ...loaded, providerKey: 'different-fictitious-provider-key', providerModel: 'different-model' }, fixture());
  const saved = await (await changed(req('/api/ai-settings'))).json();
  assert.equal(saved.source, 'saved'); assert.equal(saved.model, 'fixture-model');
});

test('importación conserva objeto cifrado sin sobrescribirlo ni aceptar clave en claro', async t => {
  const root = await directory(t), input = join(root, 'input.json'), storage = join(root, 'storage');
  await writeFile(input, JSON.stringify({ version: 1, iv: 'fixture-iv', ciphertext: 'fixture-ciphertext' }));
  const args = ['--directory', storage, '--key', objectKey, '--input', input];
  await importLinuxObject(args);
  await assert.rejects(importLinuxObject(args), /Ya existe/);
  await writeFile(input, JSON.stringify({ apiKey: aiKey }));
  await assert.rejects(importLinuxObject(args), /cifrado/);
});

test('servidor HTTP Linux atiende config y rechaza rutas ambiguas y cuerpos excesivos por socket real', async t => {
  const bucket = await createLinuxBucket(await directory(t));
  const server = createLinuxHttpServer(config(bucket), fixture());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const port = server.address().port;
  async function call(path, { method = 'GET', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port, path, method, headers: { host: new URL(origin).host, ...headers } }, response => {
        let text = ''; response.setEncoding('utf8'); response.on('data', chunk => text += chunk);
        response.on('end', () => resolve({ status: response.statusCode, text }));
      });
      request.on('error', reject); request.end(body);
    });
  }
  assert.equal((await call('/healthz')).status, 200);
  assert.equal((await call('/rcfito-config.json')).status, 200);
  assert.equal((await call('/rcfito-config.json', { method: 'HEAD' })).text, '');
  assert.equal((await call('/rcfito-config.json', { headers: { host: 'foreign.invalid' } })).status, 404);
  assert.equal((await call('/rcfito-config.json', { headers: { host: '127.0.0.1:' + port } })).status, 404);
  assert.equal((await call('/healthz', { headers: { host: '127.0.0.1:' + port } })).status, 200);
  assert.equal((await call('/healthz', { headers: { host: 'localhost:' + port } })).status, 200);
  assert.equal((await call('/healthz', { headers: { host: 'foreign.invalid' } })).status, 404);
  for (const path of ['/supabase/rest/v1/../auth/v1/admin/users', '/supabase/auth/v1/%61dmin/users', '//foreign.invalid/supabase/rest/v1/products', '/api/tunnel', '/.env']) assert.equal((await call(path)).status, 404, path);
  assert.equal((await call('/api/ai-settings', { method: 'PUT', headers: { 'content-length': '20000' } })).status, 413);
  assert.equal((await call('/api/ai-settings', { method: 'PUT', body: 'x'.repeat(17 * 1024) })).status, 413);
  assert.equal((await call('/api/application-query', { method: 'POST', headers: { origin: 'https://foreign.invalid' }, body: '{}' })).status, 403);
});

function nativeFixture(options = {}) {
  const admin = 'a'.repeat(64), viewer = 'b'.repeat(64), noMenu = 'c'.repeat(64), inactive = 'd'.repeat(64), expired = 'e'.repeat(64);
  const profiles = new Map([[admin, { role: 'admin', active: true, menu_permissions: ['queries'] }],
    [viewer, { role: 'viewer', active: true, menu_permissions: ['queries'] }],
    [noMenu, { role: 'viewer', active: true, menu_permissions: [] }],
    [inactive, { role: 'admin', active: false, menu_permissions: ['queries'] }]]);
  const calls = [], revoked = new Set(), providerCalls = [];
  const reject = (status, message) => { throw Object.assign(new Error(message), { status, code: String(status) }); };
  function profile(token) {
    if (!profiles.has(token) || revoked.has(token)) reject(401, 'Sesión ficticia vencida.');
    return profiles.get(token);
  }
  const identity = token => ({ id: userId, email: profile(token).role + '@example.invalid' });
  const session = token => ({ access_token: token, refresh_token: 'f'.repeat(64), expires_at: 2_000_000_000, user: identity(token) });
  const native = createPostgresApplication({ origin: 'https://rcfito.paxxa.chatgpt.site' }, {
    auth: {
      login: async body => body.email === 'admin@example.invalid' && body.password === 'FictitiousPassword123!' ? session(admin) : reject(401, 'Credenciales ficticias inválidas.'),
      refresh: async () => session(admin), user: async token => identity(token),
      logout: async token => { profile(token); revoked.add(token); },
      createUser: async token => profile(token).role === 'admin' ? { id: userId } : reject(403, 'Se requiere administración.'),
    },
    data: {
      query: async (token, body) => {
        const current = profile(token);
        if (body.table === 'profiles') return [{ id: userId, ...current }];
        if (!current.active || body.action !== 'select' && current.role !== 'admin') reject(403, 'Operación no permitida.');
        return [{ id: 'agricultural-unit-fixture', name: current.role === 'viewer' ? 'Única agrícola asignada' : 'Agrícola administrada' }];
      },
      rpc: async (token, name, body) => {
        const current = profile(token);
        if (!current.active || current.role !== 'admin' && !current.menu_permissions.includes('queries')) reject(403, 'Consulta no permitida.');
        const stamp = { revision: 'native-fixture-v1', as_of: '2026-12-14T12:00:00Z' };
        return name === 'application_query_stamp' ? stamp : { ...stamp, query: body.p_query,
          summary: { destination_count: 0, order_count: 0 }, rows: [], sources: [], incomplete_count: 0, truncated: false };
      },
    },
  });
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.startsWith('http://backend.invalid:8000/')) {
      const request = new Request(url, init);
      for (const header of ['origin', 'cookie', 'oai-sites-authorization', 'x-forged-secret']) assert.equal(request.headers.has(header), false, header);
      assert.equal(init.redirect, 'manual');
      return native(request);
    }
    providerCalls.push({ url, init });
    assert.equal(url, 'https://api.openai.com/v1/responses');
    if (options.providerFailure) throw new Error('fictitious-private-provider-diagnostic');
    const format = JSON.parse(init.body).text.format.name;
    return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(format === 'rcfito_ai_configuration_test' ? { ok: true }
      : { agricultural_unit: null, destinations: [], application_number: null, crop: null, field: null, method: null, indicated_date: null, scheduled_date: null, water_l_ha: null, note: '', products: [] }) }] }] });
  };
  return { fetch, calls, providerCalls, admin, viewer, noMenu, inactive, expired };
}

test('Linux nativo conserva login, token opaco, permisos REST/RPC y logout a través del contrato HTTP real', async t => {
  const native = nativeFixture(), bucket = await createLinuxBucket(await directory(t));
  const app = createLinuxApplication({ ...config(bucket), mode: 'postgres' }, native);
  const login = await app(req('/supabase/auth/v1/token?grant_type=password', 'POST', { email: 'admin@example.invalid', password: 'FictitiousPassword123!' }, { authorization: '', cookie: 'never-forward', 'oai-sites-authorization': 'never-forward' }));
  assert.equal(login.status, 200); assert.equal((await login.json()).access_token, native.admin);
  const auth = token => ({ authorization: 'Bearer ' + token });
  assert.equal((await app(req('/supabase/auth/v1/user', 'GET', undefined, auth(native.admin)))).status, 200);
  const query = { table: 'agricultural_units', action: 'select', columns: ['id', 'name'] };
  const rows = await (await app(req('/supabase/rest/v1/query', 'POST', query, auth(native.viewer)))).json();
  assert.equal(rows.length, 1); assert.equal(rows[0].name, 'Única agrícola asignada');
  assert.equal((await app(req('/supabase/rest/v1/query', 'POST', { ...query, action: 'update', values: { name: 'Forbidden' } }, auth(native.viewer)))).status, 403);
  assert.equal((await app(req('/supabase/functions/v1/admin-create-user', 'POST', {}, auth(native.viewer)))).status, 403);
  const result = await app(req('/supabase/rest/v1/rpc/application_query', 'POST', { p_query: { operation: 'pendientes' } }, auth(native.viewer)));
  assert.equal(result.status, 200); assert.equal((await result.json()).revision, 'native-fixture-v1');
  assert.equal((await app(req('/supabase/auth/v1/logout', 'POST', {}, auth(native.admin)))).status, 200);
  assert.equal((await app(req('/supabase/auth/v1/user', 'GET', undefined, auth(native.admin)))).status, 401);
  assert.equal(native.providerCalls.length, 0);
});

test('servicios IA Linux verifican perfiles nativos, rechazan inactivos/vencidos y conservan el menú de consultas', async t => {
  const native = nativeFixture(), bucket = await createLinuxBucket(await directory(t));
  const app = createLinuxApplication({ ...config(bucket), mode: 'postgres', providerKey: aiKey, providerModel: 'fixture-model' }, native);
  const auth = token => ({ authorization: 'Bearer ' + token });
  const adminStatus = await app(req('/api/ai-settings', 'GET', undefined, auth(native.admin)));
  assert.equal(adminStatus.status, 200); assert.equal((await adminStatus.json()).configured, true);
  for (const token of [native.viewer, native.noMenu, native.inactive]) {
    assert.equal((await app(req('/api/ai-settings', 'GET', undefined, auth(token)))).status, 403);
    assert.equal((await app(req('/api/application-draft', 'POST', { message: 'Texto ficticio' }, auth(token)))).status, 403);
  }
  for (const token of [native.noMenu, native.inactive]) assert.equal((await app(req('/api/application-query', 'POST', { query: { operation: 'pendientes' } }, auth(token)))).status, 403);
  for (const [path, body] of [['/api/ai-settings', undefined], ['/api/application-draft', { message: 'Texto ficticio' }], ['/api/application-query', { query: { operation: 'pendientes' } }]]) {
    assert.equal((await app(req(path, path === '/api/ai-settings' ? 'GET' : 'POST', body, auth(native.expired)))).status, 401);
  }
  const viewerResult = await app(req('/api/application-query', 'POST', { query: { operation: 'pendientes' } }, auth(native.viewer)));
  assert.equal(viewerResult.status, 200); assert.equal((await viewerResult.json()).result.revision, 'native-fixture-v1');
  assert.equal(native.providerCalls.length, 0);
});

test('fallo del proveedor Linux nativo conserva autenticación y no filtra diagnósticos ni secretos', async t => {
  const native = nativeFixture({ providerFailure: true }), bucket = await createLinuxBucket(await directory(t));
  const app = createLinuxApplication({ ...config(bucket), mode: 'postgres', providerKey: aiKey, providerModel: 'fixture-model' }, native);
  const response = await app(req('/api/application-draft', 'POST', { message: 'Texto ficticio' }, { authorization: 'Bearer ' + native.admin }));
  assert.equal(response.status, 503);
  const text = await response.text();
  for (const privateValue of [aiKey, aiSecret, native.admin, 'fictitious-private-provider-diagnostic']) assert.ok(!text.includes(privateValue));
  assert.equal(native.providerCalls.length, 1);
  assert.equal(native.providerCalls[0].init.headers.authorization, 'Bearer ' + aiKey);
});
