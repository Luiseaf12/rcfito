import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createLinuxTunnelRuntime, healthyTunnelState, linuxTunnelDefaults, loadPublisherConfiguration,
  publisherConfig, tunnelUrlFromLine, writeTunnelState } from '../scripts/linux-tunnel-runtime.mjs';

const origin = 'https://rcfito.paxxa.chatgpt.site';
const config = { siteUrl: origin, serviceToken: 'fictitious_service_credential_123456789', updateSecret: 'fictitious_update_credential_123456789' };
const url = 'https://fictitious-linux-tunnel.trycloudflare.com';
const nextUrl = 'https://replacement-linux-tunnel.trycloudflare.com';
const initialTime = 1_800_000_000_000;
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(overrides = {}) {
  const state = { now: initialTime }, calls = [], snapshots = [], logs = [], fatal = [], scheduled = [];
  const child = Object.assign(new EventEmitter(), { pid: 5678, exitCode: null, signalCode: null,
    stdout: new PassThrough(), stderr: new PassThrough(), kill(signal) { calls.push({ kill: signal }); return true; } });
  const runtime = createLinuxTunnelRuntime(config, {
    now: () => state.now, bootId: 'fictitious-boot',
    spawn(binary, args, options) { calls.push({ binary, args, options }); return child; },
    async fetch(target, options) { calls.push({ target, options }); return Response.json({ ok: true, expiresAt: state.now + 120_000 }); },
    saveState: value => snapshots.push(value), log: message => logs.push(message), onFatal: reason => fatal.push(reason),
    setInterval: callback => { scheduled.push(callback); return scheduled.length; }, clearInterval: timer => calls.push({ cleared: timer }),
    ...overrides,
  });
  return { runtime, state, child, calls, snapshots, logs, fatal, scheduled,
    async discover(value = url, stream = child.stderr) { stream.write(`| ${value} |\n`); await flush(); },
    close() { child.exitCode = 1; child.emit('exit', 1); child.emit('close', 1); },
  };
}

function temporary(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rcfito-linux-tunnel-test-'));
  t.after(() => {
    const target = resolve(directory), root = resolve(tmpdir());
    assert.ok(target.startsWith(root + sep) && target !== root);
    rmSync(target, { recursive: true, force: true });
  });
  return directory;
}

test('credenciales solo pueden dirigirse al Site exacto y requieren el contrato privado', () => {
  assert.deepEqual(publisherConfig({ ...config, extra: 'ignored' }), config);
  for (const value of [null, {}, { ...config, siteUrl: 'https://foreign.example.invalid' },
    { ...config, siteUrl: origin + '/' }, { ...config, serviceToken: 'short' }, { ...config, updateSecret: 123 }]) {
    assert.throws(() => publisherConfig(value), /INVALID_PUBLISHER_CONFIGURATION/);
  }
});

test('solo descubre hosts HTTPS completos, nunca destinos ambiguos o líneas ilimitadas', () => {
  assert.equal(tunnelUrlFromLine(`INFO | ${url} |`), url);
  for (const value of ['http://fictitious.trycloudflare.com', url + '.evil.invalid', url + '/path',
    url + '?secret=fixture', url + ':443', 'https://user@fictitious.trycloudflare.com', 'x'.repeat(16_385) + url]) {
    assert.equal(tunnelUrlFromLine(value), null);
  }
});

test('lanza un único hijo sin shell, socket Docker ni credenciales ambientales', () => {
  const f = fixture(); f.runtime.start();
  const call = f.calls[0];
  assert.equal(call.binary, '/usr/local/bin/cloudflared');
  assert.deepEqual(call.args, ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', 'http://api-proxy:8080']);
  assert.deepEqual(call.options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.deepEqual(Object.keys(call.options.env).sort(), ['HOME', 'NO_COLOR', 'PATH']);
  assert.equal(call.options.shell, undefined);
  assert.equal(JSON.stringify(call).includes(config.updateSecret), false);
  assert.equal(f.runtime.state().url, null);
  assert.throws(() => f.runtime.start(), /ALREADY_STARTED/);
  f.close();
});

test('un URL fragmentado espera la línea completa; sufijos ajenos jamás se registran', async () => {
  const f = fixture(); f.runtime.start();
  f.child.stderr.write(`INFO ${url}`); await flush();
  assert.equal(f.calls.filter(call => call.target).length, 0);
  f.child.stderr.write('.evil.invalid\n'); await flush();
  assert.equal(f.calls.filter(call => call.target).length, 0);
  f.child.stdout.write(`| ${url.slice(0, 20)}`); f.child.stdout.write(`${url.slice(20)} |\n`); await flush();
  assert.equal(f.runtime.state().url, url);
  assert.equal(f.runtime.state().status, 'published');
  f.close();
});

test('publica solamente el URL actual y envía secretos exclusivamente en cabeceras del Site', async () => {
  const f = fixture(); f.runtime.start(); await f.discover();
  const call = f.calls.find(call => call.target);
  assert.equal(call.target, `${origin}/api/tunnel`);
  assert.deepEqual(JSON.parse(call.options.body), { url });
  assert.equal(call.options.headers.authorization, `Bearer ${config.updateSecret}`);
  assert.equal(call.options.headers['OAI-Sites-Authorization'], `Bearer ${config.serviceToken}`);
  assert.equal(call.options.redirect, 'error');
  assert.ok(call.options.signal instanceof AbortSignal);
  assert.equal(f.runtime.state().publishedAt, initialTime);
  assert.equal(f.runtime.state().expiresAt, initialTime + 120_000);
  assert.equal(f.runtime.state().childPid, f.child.pid);
  assert.ok(healthyTunnelState(f.runtime.state(), f.state.now, () => true));
  f.close();
});

test('renueva cada treinta segundos y evita publicaciones concurrentes o por líneas repetidas', async () => {
  const f = fixture(); f.runtime.start(); await f.discover(); await f.discover();
  assert.equal(f.calls.filter(call => call.target).length, 1);
  f.state.now += 29_999; await f.runtime.tick();
  assert.equal(f.calls.filter(call => call.target).length, 1);
  f.state.now++; await f.runtime.tick();
  assert.equal(f.calls.filter(call => call.target).length, 2);
  assert.equal(f.runtime.state().publishedAt, f.state.now);
  f.close();
});

test('salida del hijo invalida URL y lease inmediatamente y el supervisor debe reiniciar', async () => {
  const f = fixture(); f.runtime.start(); await f.discover(); f.close();
  assert.equal(f.runtime.state().status, 'failed');
  assert.equal(f.runtime.state().url, null);
  assert.equal(f.runtime.state().expiresAt, null);
  assert.deepEqual(f.fatal, ['CONNECTOR_EXIT']);
  f.state.now += 30_000; await f.runtime.tick(); await f.discover(nextUrl);
  assert.equal(f.calls.filter(call => call.target).length, 1);
  assert.equal(healthyTunnelState(f.runtime.state(), f.state.now, () => true), false);
});

test('una respuesta pendiente del hijo cerrado nunca convierte estado inválido en sano', async () => {
  let complete;
  const f = fixture({ fetch: () => new Promise(resolve => { complete = resolve; }) });
  f.runtime.start(); await f.discover(); f.close();
  complete(Response.json({ ok: true, expiresAt: f.state.now + 120_000 })); await flush();
  assert.equal(f.runtime.state().status, 'failed');
  assert.equal(f.runtime.state().publishedAt, null);
  assert.equal(f.runtime.state().url, null);
});

test('reemplazar URL aborta la publicación antigua y publica la nueva sin reutilizar el lease', async () => {
  const pending = [];
  const f = fixture({ fetch: (target, options) => new Promise(resolve => pending.push({ target, options, resolve })) });
  f.runtime.start(); await f.discover();
  await f.discover(nextUrl);
  assert.equal(pending[0].options.signal.aborted, true);
  pending[0].resolve(Response.json({ ok: true, expiresAt: f.state.now + 120_000 })); await flush();
  assert.equal(f.runtime.state().publishedAt, null);
  const publish = f.runtime.tick();
  assert.deepEqual(JSON.parse(pending[1].options.body), { url: nextUrl });
  pending[1].resolve(Response.json({ ok: true, expiresAt: f.state.now + 120_000 })); await publish;
  assert.equal(f.runtime.state().url, nextUrl);
  assert.equal(f.runtime.state().status, 'published');
  f.close();
});

test('no descubrir URL en noventa segundos termina el hijo para recuperar el contenedor', async () => {
  const f = fixture(); f.runtime.start(); f.state.now += 90_000; await f.runtime.tick();
  assert.deepEqual(f.fatal, ['DISCOVERY_TIMEOUT']);
  assert.ok(f.calls.some(call => call.kill === 'SIGTERM'));
  assert.equal(f.runtime.state().url, null);
  f.close();
});

test('errores persistentes de registro terminan en ciento ochenta segundos sin exponer respuestas', async () => {
  const f = fixture({ fetch: async () => { throw new Error(`${config.updateSecret}: fixture private failure`); } });
  f.runtime.start(); await f.discover();
  assert.equal(f.runtime.state().status, 'waiting');
  f.state.now += 180_000; await f.runtime.tick();
  assert.deepEqual(f.fatal, ['PUBLISH_TIMEOUT']);
  assert.ok(f.calls.some(call => call.kill === 'SIGTERM'));
  const publicOutput = JSON.stringify({ logs: f.logs, snapshots: f.snapshots, fatal: f.fatal });
  assert.equal(publicOutput.includes(config.updateSecret), false);
  assert.equal(publicOutput.includes(config.serviceToken), false);
  assert.equal(publicOutput.includes('fixture private failure'), false);
  f.close();
});

test('un fallo transitorio permite nueva renovación pero nunca omite validación del lease', async () => {
  let count = 0;
  const f = fixture({ fetch: async () => ++count === 1 ? Response.json({ ok: false }, { status: 401 }) : Response.json({ ok: true, expiresAt: initialTime + 150_000 }) });
  f.runtime.start(); await f.discover();
  assert.equal(f.runtime.state().publishedAt, null);
  f.state.now += 30_000; await f.runtime.tick();
  assert.equal(f.runtime.state().status, 'published');
  assert.equal(f.runtime.state().publishedAt, f.state.now);
  f.close();
});

test('leases vencidos, lejanos, respuestas falsas y redirecciones no acreditan salud', async () => {
  for (const response of [Response.json({ ok: false, expiresAt: initialTime + 120_000 }),
    Response.json({ ok: true, expiresAt: initialTime }), Response.json({ ok: true, expiresAt: initialTime + 240_000 }),
    Response.json({ ok: true, expiresAt: initialTime + 90_000 }), new Response(null, { status: 302 })]) {
    const f = fixture({ fetch: async () => response }); f.runtime.start(); await f.discover();
    assert.equal(f.runtime.state().publishedAt, null);
    assert.equal(f.runtime.state().status, 'waiting'); f.close();
  }
});

test('logs crudos del conector y líneas enormes no aparecen en salida ni afectan el descubrimiento', async () => {
  const f = fixture(); f.runtime.start();
  f.child.stderr.write(`${config.updateSecret}\n${'x'.repeat(17_000)}${url}\n`); await flush();
  assert.equal(f.runtime.state().url, null);
  await f.discover();
  assert.equal(f.runtime.state().status, 'published');
  assert.equal(f.logs.join(' ').includes(config.updateSecret), false);
  assert.equal(f.logs.join(' ').includes('x'.repeat(100)), false);
  f.close();
});

test('health rechaza estado anterior, vencido, PID muerto y fecha de publicación incompatible', async () => {
  const f = fixture(); f.runtime.start(); await f.discover(); const current = f.runtime.state();
  assert.ok(healthyTunnelState(current, f.state.now, () => true));
  for (const changes of [{ status: 'starting' }, { id: 'another-boot:1' }, { lastSuccessAt: initialTime - 75_000 },
    { expiresAt: initialTime }, { publishedAt: initialTime - 10_000 }, { childPid: null }, { url: 'https://foreign.invalid' }]) {
    assert.equal(healthyTunnelState({ ...current, ...changes }, f.state.now, () => true), false);
  }
  assert.equal(healthyTunnelState(current, f.state.now, () => false), false);
  f.close();
});

test('SIGTERM limpia el estado y aborta petición sin marcar fallo de supervisión', async () => {
  let signal;
  const f = fixture({ fetch: async (target, options) => { signal = options.signal; await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true })); throw new Error('aborted'); } });
  f.runtime.start(); await f.discover(); f.runtime.stop(); await flush();
  assert.equal(signal.aborted, true);
  assert.equal(f.runtime.state().status, 'stopped');
  assert.equal(f.runtime.state().url, null);
  assert.deepEqual(f.fatal, []);
  f.close();
});

test('carga configuración privada y escribe estado público sin secretos, con reemplazo atómico', t => {
  const directory = temporary(t), secretPath = join(directory, 'publisher.json'), statePath = join(directory, 'runtime', 'state.json');
  writeFileSync(secretPath, JSON.stringify(config), { mode: 0o600 });
  assert.deepEqual(loadPublisherConfiguration(secretPath), config);
  writeTunnelState(statePath, { format: 1, url, status: 'waiting' });
  writeTunnelState(statePath, { format: 1, url: nextUrl, status: 'published' });
  assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')), { format: 1, url: nextUrl, status: 'published' });
  assert.throws(() => loadPublisherConfiguration('relative.json'), /ABSOLUTE_SECRET_PATH_REQUIRED/);
  assert.throws(() => writeTunnelState('relative.json', {}), /ABSOLUTE_STATE_PATH_REQUIRED/);
});

test('Linux rechaza credenciales legibles por otros y symlinks antes de cargarlas', { skip: process.platform === 'win32' }, t => {
  const directory = temporary(t), secretPath = join(directory, 'publisher.json'), link = join(directory, 'linked.json');
  writeFileSync(secretPath, JSON.stringify(config), { mode: 0o644 });
  assert.throws(() => loadPublisherConfiguration(secretPath), /PRIVATE_SECRET_REQUIRED/);
  chmodSync(secretPath, 0o600); symlinkSync(secretPath, link);
  assert.throws(() => loadPublisherConfiguration(link), /PRIVATE_SECRET_REQUIRED/);
  assert.equal(linuxTunnelDefaults.upstream, 'http://api-proxy:8080');
});
