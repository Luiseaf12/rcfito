import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const linuxTunnelDefaults = Object.freeze({
  siteUrl: 'https://rcfito.paxxa.chatgpt.site',
  upstream: 'http://api-proxy:8080',
  binary: '/usr/local/bin/cloudflared',
  configFile: '/run/secrets/publisher.json',
  stateFile: '/run/rcfito-tunnel/state.json',
});
const leaseMs = 120_000, renewalMs = 30_000, discoveryMs = 90_000, failureMs = 180_000;

export function publisherConfig(value) {
  if (!value || value.siteUrl !== linuxTunnelDefaults.siteUrl
    || !['serviceToken', 'updateSecret'].every(key => typeof value[key] === 'string' && /^[A-Za-z0-9_-]{32,512}$/.test(value[key]))) {
    throw new Error('INVALID_PUBLISHER_CONFIGURATION');
  }
  return { siteUrl: value.siteUrl, serviceToken: value.serviceToken, updateSecret: value.updateSecret };
}

export function loadPublisherConfiguration(path) {
  if (!isAbsolute(path)) throw new Error('ABSOLUTE_SECRET_PATH_REQUIRED');
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 4096
    || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid()))) {
    throw new Error('PRIVATE_SECRET_REQUIRED');
  }
  return publisherConfig(JSON.parse(readFileSync(path, 'utf8')));
}

export function tunnelUrlFromLine(line) {
  // Read complete, bounded lines only: a split suffix must not become a valid host.
  if (typeof line !== 'string' || line.length > 16_384) return null;
  return line.match(/https:\/\/[a-z0-9]+(?:-[a-z0-9]+)*\.trycloudflare\.com(?=[\s"'|<>()]|$)/)?.[0] ?? null;
}

function validTunnelUrl(value) {
  return typeof value === 'string' && /^https:\/\/[a-z0-9]+(?:-[a-z0-9]+)*\.trycloudflare\.com$/.test(value);
}

export function healthyTunnelState(state, now = Date.now(), alive = pid => {
  try { process.kill(pid, 0); return true; } catch { return false; }
}) {
  return Boolean(state && state.format === 1 && state.status === 'published' && validTunnelUrl(state.url)
    && typeof state.id === 'string' && typeof state.bootId === 'string' && state.id.startsWith(`${state.bootId}:`)
    && Number.isFinite(Date.parse(state.startedAt)) && Date.parse(state.startedAt) <= now + 5000
    && Number.isFinite(state.lastSuccessAt) && state.lastSuccessAt <= now + 5000 && state.lastSuccessAt > now - 75_000
    && Number.isFinite(state.publishedAt) && state.publishedAt >= Date.parse(state.startedAt) - 5000
    && Number.isFinite(state.expiresAt) && state.expiresAt > now && state.expiresAt <= now + leaseMs + 5000
    && state.expiresAt - state.publishedAt === leaseMs
    && Number.isInteger(state.runtimePid) && state.runtimePid > 0 && Number.isInteger(state.childPid) && state.childPid > 0
    && alive(state.runtimePid) && alive(state.childPid));
}

export function writeTunnelState(path, state) {
  if (!isAbsolute(path)) throw new Error('ABSOLUTE_STATE_PATH_REQUIRED');
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (lstatSync(directory).isSymbolicLink()) throw new Error('STATE_DIRECTORY_LINK');
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600, flag: 'w' });
  renameSync(temporary, path);
}

export function createLinuxTunnelRuntime(configuration, dependencies = {}) {
  const config = publisherConfig(configuration);
  const binary = dependencies.binary ?? linuxTunnelDefaults.binary;
  if (!isAbsolute(binary)) throw new Error('ABSOLUTE_BINARY_PATH_REQUIRED');
  const now = dependencies.now ?? Date.now;
  const send = dependencies.fetch ?? fetch;
  const startChild = dependencies.spawn ?? spawn;
  const save = dependencies.saveState ?? (() => {});
  const log = dependencies.log ?? (() => {});
  const onFatal = dependencies.onFatal ?? (() => {});
  const interval = dependencies.setInterval ?? setInterval;
  const clear = dependencies.clearInterval ?? clearInterval;
  const bootId = dependencies.bootId ?? randomUUID();
  let child = null, controller = null, timer = null, stopped = false, started = false, inFlight = false;
  let nextAttemptAt = 0, startupAt = 0, lastSuccessAt = null;
  let state = { format: 1, bootId, id: `${bootId}:1`, runtimePid: process.pid, childPid: null,
    startedAt: null, checkedAt: now(), status: 'starting', url: null, publishedAt: null, expiresAt: null, lastSuccessAt: null };

  function record(changes) {
    state = { ...state, ...changes, checkedAt: now() };
    save({ ...state });
  }
  function terminate() {
    if (!child || child.exitCode !== null || child.signalCode) return;
    child.kill('SIGTERM');
    const force = setTimeout(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); }, 5000);
    force.unref?.();
    child.once('close', () => clearTimeout(force));
  }
  function finish(reason, fatal) {
    if (stopped) return;
    stopped = true;
    if (timer !== null) clear(timer);
    controller?.abort();
    record({ status: fatal ? 'failed' : 'stopped', url: null, publishedAt: null, expiresAt: null });
    terminate();
    log(fatal ? 'Túnel detenido; el supervisor reiniciará el servicio.' : 'Túnel detenido.');
    if (fatal) onFatal(reason);
  }

  async function tick() {
    if (stopped || !started) return;
    const time = now();
    if (!state.url && time - startupAt >= discoveryMs) return finish('DISCOVERY_TIMEOUT', true);
    if (time - (lastSuccessAt ?? startupAt) >= failureMs) return finish('PUBLISH_TIMEOUT', true);
    if (!state.url || inFlight || time < nextAttemptAt) return;
    const current = { id: state.id, url: state.url };
    const activeChild = child;
    inFlight = true;
    nextAttemptAt = time + renewalMs;
    const activeController = new AbortController();
    controller = activeController;
    try {
      const response = await send(`${config.siteUrl}/api/tunnel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.updateSecret}`, 'OAI-Sites-Authorization': `Bearer ${config.serviceToken}` },
        body: JSON.stringify({ url: current.url }), redirect: 'error',
        signal: AbortSignal.any([activeController.signal, AbortSignal.timeout(20_000)]),
      });
      if (response.status !== 200) { await response.body?.cancel(); throw new Error('REGISTRY_REJECTED'); }
      const result = await response.json();
      const completedAt = now();
      if (result?.ok !== true || !Number.isFinite(result.expiresAt) || result.expiresAt <= completedAt
        || result.expiresAt > completedAt + leaseMs + 5000 || result.expiresAt - leaseMs < completedAt - 25_000) throw new Error('INVALID_LEASE');
      if (stopped || activeChild !== child || child.exitCode !== null || child.signalCode
        || state.id !== current.id || state.url !== current.url || activeController.signal.aborted) return;
      lastSuccessAt = completedAt;
      nextAttemptAt = completedAt + renewalMs;
      const wasPublished = state.status === 'published';
      record({ status: 'published', publishedAt: result.expiresAt - leaseMs, expiresAt: result.expiresAt, lastSuccessAt });
      if (!wasPublished) log('Conexión de Sites registrada desde Linux.');
    } catch {
      if (!stopped && activeChild === child && state.url === current.url) {
        if (state.status !== 'waiting') log('Esperando conectividad con el registro de Sites.');
        record({ status: 'waiting' });
      }
    } finally {
      if (controller === activeController) controller = null;
      inFlight = false;
    }
  }

  function consume(stream, activeChild) {
    let pending = '', dropping = false;
    stream.setEncoding('utf8');
    stream.on('data', chunk => {
      if (stopped || child !== activeChild) return;
      for (const character of String(chunk)) {
        if (character === '\n') {
          const url = dropping ? null : tunnelUrlFromLine(pending);
          pending = ''; dropping = false;
          if (!url || url === state.url) continue;
          controller?.abort();
          record({ status: 'waiting', url, publishedAt: null, expiresAt: null });
          nextAttemptAt = 0;
          void tick();
        } else if (!dropping) {
          if (pending.length >= 16_384) { dropping = true; pending = ''; }
          else pending += character;
        }
      }
    });
  }

  function start() {
    if (started) throw new Error('ALREADY_STARTED');
    started = true;
    startupAt = now();
    record({ startedAt: new Date(startupAt).toISOString(), status: 'starting', url: null, publishedAt: null, expiresAt: null });
    try {
      child = startChild(binary, ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', linuxTunnelDefaults.upstream], {
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        // The connector never receives the publisher configuration or ambient credentials.
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/nonexistent', NO_COLOR: '1' },
      });
      record({ childPid: child.pid ?? null });
      consume(child.stdout, child); consume(child.stderr, child);
      child.once('error', () => finish('CONNECTOR_ERROR', true));
      child.once('exit', () => finish('CONNECTOR_EXIT', true));
      child.once('close', () => finish('CONNECTOR_CLOSED', true));
      timer = interval(() => { void tick(); }, 1000);
      log('Conector Linux iniciado; esperando dirección HTTPS.');
    } catch { finish('CONNECTOR_START_FAILED', true); }
  }
  return { start, tick, stop: () => finish('STOP_REQUESTED', false), state: () => ({ ...state }) };
}

async function main(action, env = process.env) {
  const stateFile = env.RCFITO_TUNNEL_STATE_FILE ?? linuxTunnelDefaults.stateFile;
  if (action === 'health') {
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (!healthyTunnelState(state)) throw new Error('UNHEALTHY_TUNNEL');
    console.log('Túnel Linux y registro vigentes.');
    return;
  }
  if (action !== 'start') throw new Error('USE_START_OR_HEALTH');
  const config = loadPublisherConfiguration(env.RCFITO_TUNNEL_CONFIG_FILE ?? linuxTunnelDefaults.configFile);
  const runtime = createLinuxTunnelRuntime(config, {
    binary: env.RCFITO_TUNNEL_BIN ?? linuxTunnelDefaults.binary,
    saveState: state => writeTunnelState(stateFile, state),
    log: message => console.log(message),
    onFatal: () => { process.exitCode = 1; },
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => runtime.stop());
  runtime.start();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv[2] ?? 'start').catch(() => {
    console.error('No se confirmó el túnel Linux; revisar configuración privada y estado del servicio.');
    process.exitCode = 1;
  });
}
