import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresApplication } from '../server/postgres-server.mjs';

const origin = 'https://site.example.invalid';
const token = 'a'.repeat(64);
const userId = '11111111-1111-4111-8111-111111111111';
const identity = { id: userId, email: 'fixture@example.invalid' };
const session = { access_token: token, refresh_token: 'b'.repeat(64), expires_at: 2_000_000_000, user: identity };
const denied = (status, code, message) => Object.assign(new Error(message), { status, code });
function fixture(overrides = {}) {
  const calls = [], state = { now: 2_000_000_000_000 };
  const auth = Object.fromEntries(['login', 'refresh', 'user', 'logout', 'createUser'].map(name => [name, async (...args) => {
    calls.push({ service: 'auth', name, args });
    if (overrides[name]) return overrides[name](...args);
    return name === 'user' || name === 'createUser' ? identity : name === 'logout' ? undefined : session;
  }]));
  const data = Object.fromEntries(['query', 'rpc'].map(name => [name, async (...args) => {
    calls.push({ service: 'data', name, args });
    return overrides[name] ? overrides[name](...args) : name === 'query' ? [{ id: userId, role: 'admin', active: true }] : { revision: 'fixture' };
  }]));
  const app = createPostgresApplication({ origin }, { auth, data, now: () => state.now, health: async () => { calls.push({ service: 'health' }); if (overrides.health) await overrides.health(); } });
  return { app, calls, state };
}
function request(path, { method = 'GET', body, headers = {}, authenticated = true, includeOrigin = true, rawBody } = {}) {
  return new Request(origin + path, {
    method,
    headers: { ...(includeOrigin ? { origin } : {}), ...(authenticated ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined || rawBody !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : rawBody !== undefined ? { body: rawBody } : {}),
  });
}
async function status(app, path, options, expected) {
  const response = await app(request(path, options));
  assert.equal(response.status, expected);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  return response;
}

test('salud nativa permite GET/HEAD sin sesión y no filtra fallos internos', async () => {
  const f = fixture();
  for (const method of ['GET', 'HEAD']) {
    const response = await status(f.app, '/auth/v1/health', { method, authenticated: false }, 200);
    if (method === 'GET') assert.deepEqual(await response.json(), { ok: true, backend: 'postgres' });
  }
  assert.equal(f.calls.length, 2);
  await status(f.app, '/auth/v1/health', { method: 'POST', authenticated: false }, 405);
  const failing = fixture({ health() { throw new Error('fictitious private connection text'); } });
  const response = await status(failing.app, '/auth/v1/health', { authenticated: false }, 503);
  assert.doesNotMatch(await response.text(), /private connection/);
});

test('login y refresh delegan JSON al servicio nativo sin requerir bearer previo', async () => {
  const f = fixture();
  const login = { email: identity.email, password: 'fictitious-password-123' };
  assert.deepEqual(await (await status(f.app, '/auth/v1/token?grant_type=password', { method: 'POST', body: login, authenticated: false }, 200)).json(), session);
  const refresh = { refresh_token: 'b'.repeat(64) };
  await status(f.app, '/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: refresh, authenticated: false }, 200);
  assert.deepEqual(f.calls, [{ service: 'auth', name: 'login', args: [login] }, { service: 'auth', name: 'refresh', args: [refresh] }]);
  await status(f.app, '/auth/v1/token?grant_type=unsupported', { method: 'POST', body: {}, authenticated: false }, 400);
});

test('identidad y cierre usan el token estricto; CLI sin Origin conserva el control por bearer', async () => {
  const f = fixture();
  assert.deepEqual(await (await status(f.app, '/auth/v1/user', { includeOrigin: false }, 200)).json(), identity);
  assert.deepEqual(await (await status(f.app, '/auth/v1/logout', { method: 'POST', body: {} }, 200)).json(), { ok: true });
  assert.deepEqual(f.calls, [{ service: 'auth', name: 'user', args: [token] }, { service: 'auth', name: 'logout', args: [token] }]);
});

test('alta de usuario y operaciones delegan autorización y conservan errores de permisos', async () => {
  const f = fixture({ createUser: async () => { throw denied(403, '42501', 'Se requiere administración.'); } });
  const input = { email: 'new@example.invalid', password: 'fictitious-password-123', role: 'viewer', agricultural_unit_ids: [] };
  const deniedResponse = await status(f.app, '/functions/v1/admin-create-user', { method: 'POST', body: input }, 403);
  assert.deepEqual(await deniedResponse.json(), { message: 'Se requiere administración.', code: '42501' });
  assert.deepEqual(f.calls[0], { service: 'auth', name: 'createUser', args: [token, input] });
  const permitted = fixture();
  assert.deepEqual(await (await status(permitted.app, '/functions/v1/admin-create-user', { method: 'POST', body: input }, 201)).json(), identity);
});

test('query y RPC conservan el token y cuerpos, incluidas listas completas de destinos', async () => {
  const f = fixture();
  const query = { table: 'agricultural_units', action: 'select', columns: '*', equals: [], order: [], offset: 0, limit: 500, cardinality: 'many' };
  await status(f.app, '/rest/v1/query', { method: 'POST', body: query }, 200);
  const args = { p_target_ids: Array.from({ length: 20_000 }, () => userId), p_reason: 'Cancelación ficticia' };
  await status(f.app, '/rest/v1/rpc/cancel_application_targets', { method: 'POST', body: args }, 200);
  assert.deepEqual(f.calls[0], { service: 'data', name: 'query', args: [token, query] });
  assert.deepEqual(f.calls[1], { service: 'data', name: 'rpc', args: [token, 'cancel_application_targets', args] });
});

test('puente de perfil de IA solo admite filtros explícitos y sigue pasando por datos autorizados', async () => {
  const f = fixture();
  await status(f.app, `/rest/v1/profiles?id=eq.${userId}&active=eq.true&select=role,active,menu_permissions`, {}, 200);
  assert.deepEqual(f.calls[0], { service: 'data', name: 'query', args: [token, { table: 'profiles', action: 'select', columns: ['role', 'active', 'menu_permissions'], equals: [{ column: 'id', value: userId }, { column: 'active', value: true }], order: [], offset: 0, limit: 500, cardinality: 'many' }] });
  for (const filter of ['or=(active.eq.true)', 'id=other.value', 'active=eq.false', 'limit=20000']) await status(f.app, '/rest/v1/profiles?' + filter, {}, 400);
  assert.equal(f.calls.length, 1);
});

test('anónimo y bearers ambiguos no alcanzan datos, identidad ni altas', async () => {
  const f = fixture();
  for (const authorization of ['', 'bearer ' + token, 'Bearer  ' + token, 'Basic ' + token, 'Bearer ' + 'a'.repeat(63), 'Bearer ' + 'a'.repeat(65), 'Bearer ' + 'A'.repeat(64), 'Bearer ' + token + ' extra']) {
    await status(f.app, '/rest/v1/query', { method: 'POST', body: {}, authenticated: false, headers: { authorization } }, 401);
  }
  await status(f.app, '/auth/v1/user', { authenticated: false }, 401);
  await status(f.app, '/functions/v1/admin-create-user', { method: 'POST', body: {}, authenticated: false }, 401);
  assert.equal(f.calls.length, 0);
});

test('origen ajeno, rutas codificadas y administración pública se rechazan antes de los servicios', async () => {
  const f = fixture();
  for (const path of ['/auth/v1/token?grant_type=password', '/rest/v1/query', '/auth/v1/health']) {
    await status(f.app, path, { method: path.endsWith('health') ? 'GET' : 'POST', body: path.endsWith('health') ? undefined : {}, headers: { origin: 'https://foreign.example.invalid' } }, 403);
  }
  for (const path of ['/rest/v1/%71uery', '/rest/v1/rpc/name%2fother', '/auth/v1/admin/users', '/auth/v1/signup', '/rest/v1/auth.users', '/functions/v1/other', '/supabase/rest/v1/query']) {
    await status(f.app, path, { method: 'POST', body: {} }, 404);
  }
  assert.equal(f.calls.length, 0);
});

test('métodos y tipos JSON inválidos no ejecutan operaciones', async () => {
  const f = fixture();
  for (const [path, method] of [['/auth/v1/user', 'POST'], ['/auth/v1/logout', 'GET'], ['/rest/v1/query', 'GET'], ['/rest/v1/rpc/application_query', 'PUT'], ['/functions/v1/admin-create-user', 'PATCH']]) {
    await status(f.app, path, { method }, 405);
  }
  for (const rawBody of ['{', '[]', 'null', 'true', '"text"']) await status(f.app, '/rest/v1/query', { method: 'POST', rawBody }, 400);
  await status(f.app, '/auth/v1/token?grant_type=password', { method: 'POST', body: {}, authenticated: false, headers: { 'content-type': 'text/plain' } }, 415);
  await status(f.app, '/auth/v1/token?grant_type=password', { method: 'POST', body: {}, authenticated: false, headers: { 'content-type': 'application/json-not-json' } }, 415);
  assert.equal(f.calls.length, 0);
});

test('JSON admite parámetros MIME normales y comparación insensible a mayúsculas', async () => {
  const f = fixture();
  for (const contentType of ['application/json; charset=utf-8', 'Application/JSON; charset=UTF-8']) {
    await status(f.app, '/auth/v1/token?grant_type=password', { method: 'POST', body: { email: identity.email, password: 'fixture-password-123' }, authenticated: false, headers: { 'content-type': contentType } }, 200);
  }
  assert.equal(f.calls.length, 2);
});

test('los límites de tamaño distinguen autenticación y RPC sin truncar los cuerpos', async () => {
  const f = fixture();
  await status(f.app, '/auth/v1/token?grant_type=password', { method: 'POST', body: { email: identity.email, password: 'x'.repeat(64 * 1024) }, authenticated: false }, 413);
  await status(f.app, '/rest/v1/rpc/application_query', { method: 'POST', body: { p_query: { value: 'x'.repeat(11 * 1024 * 1024) } } }, 413);
  assert.equal(f.calls.length, 0);
});

test('rate limit de login normaliza identidad, limita fallos y se libera al vencer la ventana', async () => {
  const f = fixture({ login: async () => { throw denied(401, 'INVALID_CREDENTIALS', 'Credenciales inválidas.'); } });
  for (let attempt = 0; attempt < 10; attempt++) await status(f.app, '/auth/v1/token?grant_type=password', { method: 'POST', body: { email: attempt % 2 ? ' FIXTURE@example.invalid ' : 'fixture@example.invalid', password: 'wrong' }, authenticated: false }, 401);
  await status(f.app, '/auth/v1/token?grant_type=password', { method: 'POST', body: { email: 'fixture@example.invalid', password: 'wrong' }, authenticated: false }, 429);
  assert.equal(f.calls.length, 10);
  f.state.now += 15 * 60_000;
  await status(f.app, '/auth/v1/token?grant_type=password', { method: 'POST', body: { email: identity.email, password: 'wrong' }, authenticated: false }, 401);
  assert.equal(f.calls.length, 11);
});

test('refresh también tiene límite por token y el presupuesto global evita rotar identidades', async () => {
  const f = fixture();
  for (let attempt = 0; attempt < 10; attempt++) await status(f.app, '/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: 'b'.repeat(64) }, authenticated: false }, 200);
  await status(f.app, '/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: 'b'.repeat(64) }, authenticated: false }, 429);
  assert.equal(f.calls.length, 10);
  const global = fixture();
  for (let attempt = 0; attempt < 60; attempt++) await status(global.app, '/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: attempt.toString(16).padStart(64, '0') }, authenticated: false }, 200);
  await status(global.app, '/auth/v1/token?grant_type=password', { method: 'POST', body: { email: identity.email, password: 'fixture-password-123' }, authenticated: false }, 429);
  assert.equal(global.calls.length, 60);
});

test('fallos SQL no divulgan datos internos y los rechazos RLS conservan código seguro', async () => {
  const f = fixture({ query: async () => { throw new Error('fictitious sql connection with private diagnostic'); } });
  const response = await status(f.app, '/rest/v1/query', { method: 'POST', body: {} }, 503);
  assert.deepEqual(await response.json(), { message: 'El servidor no está disponible. Intenta nuevamente.', code: '503' });
  const restricted = fixture({ rpc: async () => { throw denied(403, '42501', 'Operación no autorizada.'); } });
  assert.deepEqual(await (await status(restricted.app, '/rest/v1/rpc/application_query', { method: 'POST', body: {} }, 403)).json(), { message: 'Operación no autorizada.', code: '42501' });
});
