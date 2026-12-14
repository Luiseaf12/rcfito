import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAiSettingsService } from './ai-settings.mjs';
import { createApplicationAiHandler } from './application-ai.mjs';
import { createApplicationChatService } from './application-chat.mjs';
import { apiPath } from './site-worker.mjs';
import { createLinuxBucket } from './linux-bucket.mjs';

const routes = new Set(['/api/ai-settings', '/api/ai-settings/test', '/api/application-draft', '/api/application-chat', '/api/application-query', '/api/application-transcription']);
const requestHeaders = ['authorization', 'apikey', 'content-type', 'accept', 'x-client-info', 'x-supabase-api-version', 'prefer', 'range', 'range-unit', 'accept-profile', 'content-profile'];
const responseHeaders = ['content-type', 'content-range', 'range', 'preference-applied', 'www-authenticate', 'retry-after'];
const json = (value, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });

function publicKey(key) {
  if (typeof key !== 'string' || key.length > 8192) return false;
  if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(key)) return true;
  try {
    return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(key)
      && JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString('utf8')).role === 'anon';
  } catch { return false; }
}
function backendMode(mode = 'supabase') {
  if (!['postgres', 'supabase'].includes(mode)) throw new Error('INVALID_BACKEND_MODE');
  return mode;
}
function validateConfig({ origin, backendUrl, key, mode }) {
  const external = new URL(origin), backend = new URL(backendUrl);
  if (!['https:', 'http:'].includes(external.protocol) || external.origin !== origin || external.username || external.password) throw new Error('INVALID_PUBLIC_ORIGIN');
  if (external.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(external.hostname)) throw new Error('HTTPS_REQUIRED');
  if (!['http:', 'https:'].includes(backend.protocol) || backend.username || backend.password || backend.search || backend.hash || backend.pathname !== '/') throw new Error('INVALID_BACKEND_URL');
  if (!publicKey(key)) throw new Error('PUBLIC_KEY_REQUIRED');
  backendMode(mode);
}
export function validLinuxTarget(target) {
  if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//') || /[\\\x00-\x20\x7f]/.test(target)) return false;
  const path = target.split('?')[0];
  return !path.includes('%') && !path.includes('#') && !path.includes('//') && !path.split('/').some(segment => segment === '.' || segment === '..');
}

export function createLinuxApplication(config, services = {}) {
  validateConfig(config);
  const mode = backendMode(config.mode);
  const remoteFetch = services.fetch ?? fetch;
  const backendUrl = config.backendUrl.replace(/\/$/, '');
  const options = { key: config.key, backendUrl: async () => backendUrl, fetch: remoteFetch, now: services.now ?? Date.now };
  const settings = createAiSettingsService(options);
  const draft = createApplicationAiHandler({ ...options, configuration: settings.readConfiguration });
  const chat = createApplicationChatService({ ...options, configuration: settings.readConfiguration });
  const env = { BUCKET: config.bucket, RCFITO_AI_CONFIG_SECRET: config.aiSecret,
    OPENAI_API_KEY: config.providerKey, OPENAI_MODEL: config.providerModel };
  return async request => {
    const url = new URL(request.url), path = url.pathname;
    if (url.origin !== config.origin || !validLinuxTarget(path + url.search)) return json({ error: 'Ruta no disponible.' }, 404);
    if (request.headers.has('origin') && request.headers.get('origin') !== config.origin) return json({ error: 'Origen no permitido.' }, 403);
    if (path === '/healthz') return ['GET', 'HEAD'].includes(request.method) ? json({ ok: true }) : json({ error: 'Método no permitido.' }, 405);
    if (path === '/rcfito-config.json') return ['GET', 'HEAD'].includes(request.method) ? json({ mode, managed: true, url: '/supabase', key: config.key }) : json({ error: 'Método no permitido.' }, 405);
    try {
      if (path === '/api/ai-settings' || path === '/api/ai-settings/test') return await settings.handle(request, env);
      if (path === '/api/application-draft') return await draft(request, env);
      if (routes.has(path)) return await chat.handle(request, env);
      if (apiPath(path)) {
        if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(request.method)) return json({ error: 'Método no permitido.' }, 405);
        const headers = new Headers();
        for (const name of requestHeaders) if (request.headers.has(name)) headers.set(name, request.headers.get(name));
        const response = await remoteFetch(backendUrl + path.slice('/supabase'.length) + url.search, {
          method: request.method, headers,
          ...(!['GET', 'HEAD'].includes(request.method) && request.body ? { body: request.body, duplex: 'half' } : {}),
          redirect: 'manual', signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
        });
        if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); return json({ error: 'Respuesta inesperada del servidor.' }, 502); }
        const outgoing = new Headers({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        for (const name of responseHeaders) if (response.headers.has(name)) outgoing.set(name, response.headers.get(name));
        return new Response(response.body, { status: response.status, headers: outgoing });
      }
      return json({ error: 'Ruta no disponible.' }, 404);
    } catch { return json({ error: 'El servicio no está disponible. Intenta nuevamente.' }, 503); }
  };
}

async function secretValue(env, name) {
  if (env[name] && env[name + '_FILE']) throw new Error('AMBIGUOUS_SECRET');
  // Remove the optional terminal newline of a mounted secret, preserving its exact spaces.
  return env[name + '_FILE'] ? (await readFile(env[name + '_FILE'], 'utf8')).replace(/\r?\n$/, '') : env[name];
}
export async function loadLinuxConfiguration(env = process.env) {
  const config = { origin: env.RCFITO_PUBLIC_ORIGIN, backendUrl: env.RCFITO_BACKEND_URL, key: env.RCFITO_PUBLIC_KEY, mode: backendMode(env.RCFITO_BACKEND_MODE) };
  validateConfig(config);
  const aiSecret = await secretValue(env, 'RCFITO_AI_CONFIG_SECRET') ?? await secretValue(env, 'RCFITO_TUNNEL_UPDATE_SECRET');
  if (!aiSecret || aiSecret.length < 32 || aiSecret.length > 4096) throw new Error('AI_ROOT_SECRET_REQUIRED');
  // Compatibility with Sites when no saved encrypted object exists. No new key is provisioned.
  const providerKey = await secretValue(env, 'OPENAI_API_KEY');
  const providerModel = env.OPENAI_MODEL;
  if ((providerKey || providerModel) && (!/^[\x21-\x7e]{20,2048}$/.test(providerKey ?? '') || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(providerModel ?? ''))) throw new Error('INVALID_PROVIDER_CONFIGURATION');
  if (!env.RCFITO_API_DATA_DIR) throw new Error('STORAGE_DIRECTORY_REQUIRED');
  return { ...config, aiSecret, providerKey, providerModel, bucket: await createLinuxBucket(env.RCFITO_API_DATA_DIR) };
}
function bodyLimit(path) {
  if (path.startsWith('/supabase/')) return 11 * 1024 * 1024;
  if (path === '/api/application-transcription') return 11 * 1024 * 1024;
  if (path === '/api/application-draft') return 7 * 1024 * 1024;
  if (path.startsWith('/api/ai-settings')) return 16 * 1024;
  return 128 * 1024;
}
class HttpError extends Error { constructor(status) { super('HTTP_REQUEST_REJECTED'); this.status = status; } }
export function createLinuxHttpServer(config, services = {}) {
  const app = createLinuxApplication(config, services);
  const publicHost = new URL(config.origin).host.toLowerCase();
  let active = 0;
  const server = createServer({ maxHeaderSize: 16 * 1024, requestTimeout: 75_000, headersTimeout: 15_000 }, async (incoming, outgoing) => {
    if (active >= 16) { incoming.resume(); outgoing.writeHead(503, { connection: 'close' }); outgoing.end(); return; }
    active++;
    const abort = new AbortController();
    const timer = setTimeout(() => { abort.abort(); incoming.destroy(); }, 75_000);
    outgoing.on('close', () => { if (!outgoing.writableFinished) abort.abort(); });
    try {
      if (!validLinuxTarget(incoming.url)) throw new HttpError(404);
      const path = incoming.url.split('?')[0];
      const host = typeof incoming.headers.host === 'string' ? incoming.headers.host.toLowerCase() : '';
      const localHealth = path === '/healthz' && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/.test(host);
      if (host !== publicHost && !localHealth) throw new HttpError(404);
      if (!routes.has(path) && !apiPath(path) && !['/healthz', '/rcfito-config.json'].includes(path)) throw new HttpError(404);
      if (incoming.headers.origin && incoming.headers.origin !== config.origin) throw new HttpError(403);
      const maximum = bodyLimit(path), length = incoming.headers['content-length'];
      if (length && (!/^\d+$/.test(length) || Number(length) > maximum)) throw new HttpError(413);
      const chunks = []; let size = 0;
      for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > maximum) throw new HttpError(413);
        chunks.push(chunk);
      }
      const method = incoming.method ?? 'GET';
      if (size && ['GET', 'HEAD'].includes(method)) throw new HttpError(400);
      const request = new Request(config.origin + incoming.url, { method, headers: incoming.headers, signal: abort.signal,
        ...(size ? { body: Buffer.concat(chunks), duplex: 'half' } : {}) });
      const response = await app(request);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (method === 'HEAD') { await response.body?.cancel(); outgoing.end(); }
      else if (response.body) await pipeline(Readable.fromWeb(response.body), outgoing);
      else outgoing.end();
    } catch (error) {
      if (!outgoing.headersSent && !outgoing.destroyed) {
        incoming.resume();
        outgoing.writeHead(error instanceof HttpError ? error.status : 503, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
        outgoing.end(JSON.stringify({ error: 'No se pudo completar la solicitud.' }));
      } else outgoing.destroy();
    } finally { clearTimeout(timer); active--; }
  });
  server.maxConnections = 64;
  return server;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const config = await loadLinuxConfiguration();
    const port = Number(process.env.PORT ?? 8081);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('INVALID_PORT');
    const server = createLinuxHttpServer(config);
    server.on('error', () => { console.error('No se pudo iniciar la API Linux. Revisa configuración y permisos.'); process.exitCode = 1; });
    server.listen(port, '0.0.0.0', () => console.log('API Linux de RCFito iniciada.'));
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
      server.close(() => process.exit(0));
      setTimeout(() => { server.closeAllConnections(); process.exit(1); }, 15_000).unref();
    });
  } catch { console.error('Configuración Linux inválida o almacenamiento no disponible. No se muestran valores privados.'); process.exitCode = 1; }
}
