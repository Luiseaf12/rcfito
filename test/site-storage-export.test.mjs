import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStorageExportHandler } from '../server/site-storage-export.mjs';

const origin = 'https://rcfito.paxxa.chatgpt.site';
const path = '/api/migration/ai-settings';
const stamp = Date.UTC(2026, 11, 14, 20);
const secret = 'fictitious-existing-publisher-secret-32-characters';
const envelope = () => ({ version: 1, revision: '11111111-1111-4111-8111-111111111111',
  updatedBy: '22222222-2222-4222-8222-222222222222', updatedAt: '2026-12-01T12:00:00.000Z',
  testedAt: '2026-12-01T11:59:00.000Z', iv: Buffer.alloc(12, 7).toString('base64url'), ciphertext: Buffer.alloc(32, 9).toString('base64url') });
const request = (options = {}) => new Request(origin + (options.path ?? path), {
  method: options.method ?? 'POST', headers: { authorization: `Bearer ${secret}`, ...options.headers },
  ...(options.body !== undefined ? { body: options.body } : {}),
});
function fixture(options = {}) {
  const calls = [];
  const raw = options.raw ?? JSON.stringify(envelope(), null, 2).replaceAll('\n', '\r\n') + '\r\n';
  const bytes = typeof raw === 'string' ? new TextEncoder().encode(raw) : raw;
  const env = { RCFITO_TUNNEL_UPDATE_SECRET: secret, RCFITO_AI_CONFIG_SECRET: 'never-export-root-secret', OPENAI_API_KEY: 'never-export-provider-key',
    BUCKET: { async get(key) {
      calls.push(key);
      if (options.throw) throw new Error('never-export-private-diagnostic');
      if (options.absent) return null;
      return { size: options.size ?? bytes.length, httpMetadata: { contentType: options.type ?? 'application/json' },
        body: new ReadableStream({ start(controller) {
          if (options.split) { controller.enqueue(bytes.slice(0, 19)); controller.enqueue(bytes.slice(19)); }
          else controller.enqueue(bytes);
          controller.close();
        } }) };
    } } };
  return { env, calls, raw, bytes };
}
function secure(response) {
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
}
const handler = () => createStorageExportHandler({ now: () => stamp, until: stamp + 60_000 });

test('exporta solo el envelope cifrado con bytes originales, incluso CRLF y chunks', async () => {
  const f = fixture({ split: true });
  const response = await handler()(request(), f.env);
  assert.equal(response.status, 200); secure(response);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.equal(Number(response.headers.get('content-length')), f.bytes.length);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), f.bytes);
  assert.deepEqual(f.calls, ['rcfito/ai-settings.json']);
});

test('rechaza métodos, origen y autenticación antes de leer R2', async () => {
  const cases = [
    [request({ method: 'GET' }), 405], [request({ method: 'HEAD' }), 405], [request({ method: 'OPTIONS' }), 405],
    [request({ headers: { origin } }), 403], [request({ headers: { origin: '' } }), 403],
    [request({ headers: { origin: 'https://foreign.invalid' } }), 403],
    [request({ headers: { authorization: '' } }), 401], [request({ headers: { authorization: 'Bearer ' + 'x'.repeat(secret.length) } }), 401],
    [request({ headers: { authorization: 'Bearer short' } }), 401], [request({ headers: { authorization: 'Basic ' + secret } }), 401],
    [request({ headers: { authorization: 'Bearer ' + 'x'.repeat(513) } }), 401],
  ];
  for (const [req, status] of cases) {
    const f = fixture(), response = await handler()(req, f.env);
    assert.equal(response.status, status); secure(response); assert.deepEqual(f.calls, []);
    assert.ok(!(await response.text()).includes(secret));
  }
});

test('solo atiende la ruta exacta sin selectores de objeto ni cuerpos', async () => {
  for (const other of ['/api/migration/ai-settings/', '/api/migration/ai-settings?key=other', '/api/migration/ai-settings#secret', '/api/migration/other', '/api/ai-settings']) {
    const f = fixture(), response = await handler()(request({ path: other }), f.env);
    assert.equal(response.status, 404); secure(response); assert.deepEqual(f.calls, []);
  }
  const f = fixture(), response = await handler()(request({ body: '{"key":"other"}' }), f.env);
  assert.equal(response.status, 400); secure(response); assert.deepEqual(f.calls, []);
  const empty = await handler()(request({ headers: { 'content-length': '0' } }), fixture().env);
  assert.equal(empty.status, 200);
  const emptyStream = new Request(origin + path, { method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-length': '0' },
    body: new ReadableStream({ start(controller) { controller.close(); } }), duplex: 'half' });
  assert.equal((await handler()(emptyStream, fixture().env)).status, 200);
});

test('la ventana expirada o inválida no permite consultar el bucket', async () => {
  for (const now of [stamp, stamp + 1, NaN]) {
    const f = fixture(), response = await createStorageExportHandler({ now: () => now, until: stamp })(request(), f.env);
    assert.equal(response.status, 404); secure(response); assert.deepEqual(f.calls, []);
  }
  assert.throws(() => createStorageExportHandler({ until: NaN }));
  assert.throws(() => createStorageExportHandler({ now: null }));
  const f = fixture(), expiredDefault = await createStorageExportHandler({ now: () => Date.UTC(2026, 11, 14, 23, 30) })(request(), f.env);
  assert.equal(expiredDefault.status, 404); assert.deepEqual(f.calls, []);
  let time = stamp;
  const late = fixture(), get = late.env.BUCKET.get;
  late.env.BUCKET.get = async key => { time += 60_000; return get(key); };
  const crossedDeadline = await createStorageExportHandler({ now: () => time, until: stamp + 60_000 })(request(), late.env);
  assert.equal(crossedDeadline.status, 404); secure(crossedDeadline);
});

test('la ausencia de configuración es explícita y no exporta secretos ambientales', async () => {
  const f = fixture({ absent: true }), response = await handler()(request(), f.env);
  assert.equal(response.status, 404); secure(response); assert.deepEqual(f.calls, ['rcfito/ai-settings.json']);
  const text = await response.text();
  for (const value of [secret, f.env.RCFITO_AI_CONFIG_SECRET, f.env.OPENAI_API_KEY]) assert.ok(!text.includes(value));
});

test('exige JSON acotado y metadata de tamaño fiel antes de entregar bytes', async () => {
  for (const options of [{ size: 16_385 }, { size: -1 }, { size: 0 }, { size: NaN }, { size: 1 },
    { type: 'text/plain' }, { type: 'text/html' }, { type: 'application/json; charset=iso-8859-1' },
    { size: 100, raw: 'x'.repeat(16_385) }, { raw: 'not-json' }, { raw: new Uint8Array([0xff, 0xfe]) }]) {
    const f = fixture(options), response = await handler()(request(), f.env);
    assert.equal(response.status, 503); secure(response);
  }
  assert.equal((await handler()(request(), fixture({ type: 'application/json; charset=UTF-8' }).env)).status, 200);
});

test('rechaza envelopes desconocidos o con datos en claro sin devolver el objeto', async () => {
  for (const changes of [{ version: 2 }, { revision: 'invalid' }, { updatedBy: 'invalid' }, { updatedAt: 'invalid' }, { testedAt: 'invalid' },
    { iv: Buffer.alloc(11).toString('base64url') }, { ciphertext: Buffer.alloc(15).toString('base64url') }, { ciphertext: 'invalid!encoding' },
    { apiKey: 'never-export-provider-key' }, { secret: 'never-export-root-secret' }, { access_token: 'never-export-session' }]) {
    const raw = JSON.stringify({ ...envelope(), ...changes }), f = fixture({ raw }), response = await handler()(request(), f.env);
    assert.equal(response.status, 503); secure(response);
    const text = await response.text();
    for (const value of ['never-export-provider-key', 'never-export-root-secret', 'never-export-session']) assert.ok(!text.includes(value));
  }
});

test('errores de R2 o secretos ausentes quedan sanitizados y no filtran causas', async () => {
  const f = fixture({ throw: true }), response = await handler()(request(), f.env);
  assert.equal(response.status, 503); secure(response);
  const text = await response.text();
  for (const value of [secret, f.env.RCFITO_AI_CONFIG_SECRET, f.env.OPENAI_API_KEY, 'never-export-private-diagnostic']) assert.ok(!text.includes(value));
  for (const expected of [undefined, '', 'short', 'x'.repeat(513)]) {
    const f = fixture(); f.env.RCFITO_TUNNEL_UPDATE_SECRET = expected;
    const denied = await handler()(request(), f.env); assert.equal(denied.status, 401); secure(denied); assert.deepEqual(f.calls, []);
  }
  const unavailable = await handler()(request(), { RCFITO_TUNNEL_UPDATE_SECRET: secret });
  assert.equal(unavailable.status, 503); secure(unavailable);
});
