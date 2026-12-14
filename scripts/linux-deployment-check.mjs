import { request as httpsRequest } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const deploymentOrigin = 'https://rc.passa.com.mx';
const domain = 'rc.passa.com.mx', maximumBody = 12 * 1024 * 1024;
class DeploymentCheckError extends Error { constructor(code) { super(code); this.code = code; } }
function demand(value, code) { if (!value) throw new DeploymentCheckError(code); }
function connectionAddress(value) { demand(value == null || value === '192.168.20.13', 'INVALID_CONNECT_ADDRESS'); return value ?? null; }
function publicPath(path) { return typeof path === 'string' && /^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(path) && !path.split('/').some(segment => segment.startsWith('.')) && !/^\/(?:api|supabase)(?:\/|$)/.test(path); }
export function validateDeploymentManifest(value) {
  if (value == null) return [];
  demand(Array.isArray(value) && value.length > 0 && value.length <= 500, 'INVALID_MANIFEST');
  const seen = new Set();
  return value.map(item => {
    demand(item && publicPath(item.path) && /^[a-f0-9]{64}$/i.test(item.sha256) && !seen.has(item.path), 'INVALID_MANIFEST');
    seen.add(item.path); return { path: item.path, sha256: item.sha256.toLowerCase() };
  });
}
export function deploymentRequestOptions(connectAddress = null) {
  return { protocol: 'https:', hostname: connectionAddress(connectAddress) ?? domain, port: 443, servername: domain, rejectUnauthorized: true,
    checkServerIdentity: (_host, certificate) => checkServerIdentity(domain, certificate) };
}
export function sendDeploymentRequest(path, options = {}) {
  const transport = deploymentRequestOptions(options.connectAddress);
  return new Promise((done, reject) => {
    let completed = false;
    const finish = (error, value) => { if (completed) return; completed = true; clearTimeout(timer); error ? reject(error) : done(value); };
    const call = httpsRequest({ ...transport, path, method: options.method ?? 'GET', headers: { ...options.headers, host: domain } }, response => {
      if (response.socket.authorized !== true) { call.destroy(new DeploymentCheckError('TLS_NOT_AUTHORIZED')); return; }
      const tlsProtocol = response.socket.getProtocol();
      const declared = response.headers['content-length'];
      if (declared && /^\d+$/.test(declared) && Number(declared) > maximumBody) { call.destroy(new DeploymentCheckError('RESPONSE_TOO_LARGE')); return; }
      let size = 0; const chunks = [];
      response.on('data', chunk => { size += chunk.length; if (size > maximumBody) call.destroy(new DeploymentCheckError('RESPONSE_TOO_LARGE')); else chunks.push(chunk); });
      response.on('error', error => finish(error));
      response.on('end', () => finish(null, { status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks), authorizedTLS: true, tlsProtocol }));
    });
    const timer = setTimeout(() => call.destroy(new DeploymentCheckError('REQUEST_TIMEOUT')), 15000);
    call.on('error', error => finish(error)); call.end(options.body);
  });
}

export async function checkLinuxDeployment({ connectAddress = null, manifest = null, send = sendDeploymentRequest, now = Date.now } = {}) {
  const startedAt = now(), checks = [], assets = [];
  let failedCheck = 'INPUTS', currentMeta = null;
  async function request(path, options = {}) {
    const response = await send(path, { ...options, connectAddress, ...deploymentRequestOptions(connectAddress), headers: { ...options.headers, host: domain } });
    demand(response?.authorizedTLS === true, 'TLS_NOT_AUTHORIZED');
    demand(Number.isInteger(response.status) && response.status >= 100 && response.status <= 599, 'INVALID_HTTP_RESPONSE');
    const bytes = Buffer.isBuffer(response.body) ? response.body : Buffer.from(response.body ?? '');
    demand(bytes.length <= maximumBody, 'RESPONSE_TOO_LARGE');
    const headers = new Headers();
    for (const [name, value] of Object.entries(response.headers ?? {})) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : String(value));
    currentMeta = { status: response.status, authorizedTLS: true, bytes: bytes.length, tlsProtocol: response.tlsProtocol ?? null };
    return { ...response, headers, bytes };
  }
  function status(response, expected) { demand(response.status === expected, 'UNEXPECTED_HTTP_STATUS'); }
  function json(response) { try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.bytes)); } catch { throw new DeploymentCheckError('INVALID_JSON_RESPONSE'); } }
  function withoutSites(response) { demand(!/(?:rcfito\.paxxa\.chatgpt\.site|[a-z0-9-]+\.trycloudflare\.com)/i.test(response.bytes.toString('utf8')), 'UNEXPECTED_SITES_DEPENDENCY'); }
  async function check(id, action) { failedCheck = id; currentMeta = null; await action(); checks.push({ id, ok: true, ...currentMeta }); }
  try {
    connectAddress = connectionAddress(connectAddress);
    const entries = validateDeploymentManifest(manifest);
    let entry;
    await check('FRONTEND_HTML', async () => {
      const response = await request('/'); status(response, 200); demand(response.headers.get('content-type')?.includes('text/html'), 'INVALID_HTML_TYPE');
      demand(response.headers.get('cache-control')?.includes('no-store'), 'HTML_CACHE_NOT_PRIVATE');
      const html = response.bytes.toString('utf8'); demand(/<html(?:\s|>)/i.test(html), 'INVALID_FRONTEND'); withoutSites(response);
      entry = html.match(/src="(\/assets\/[A-Za-z0-9_.-]+\.js)"/)?.[1]; demand(entry, 'MISSING_FRONTEND_ENTRY');
    });
    await check('PUBLIC_POSTGRES_CONFIG', async () => {
      const response = await request('/rcfito-config.json'); status(response, 200); const config = json(response);
      demand(config.mode === 'postgres' && config.managed === true && config.url === '/supabase', 'INVALID_PUBLIC_CONFIG');
      let role; try { role = JSON.parse(Buffer.from(config.key.split('.')[1], 'base64url').toString()).role; } catch { /* Public publishable key. */ }
      demand(typeof config.key === 'string' && !config.key.startsWith('sb_secret_') && role !== 'service_role' && (config.key.startsWith('sb_publishable_') || role === 'anon'), 'INVALID_PUBLIC_KEY');
      demand(response.headers.get('cache-control')?.includes('no-store'), 'CONFIG_CACHE_NOT_PRIVATE');
    });
    await check('NATIVE_POSTGRES_HEALTH', async () => { const response = await request('/supabase/auth/v1/health'); status(response, 200); const body = json(response); demand(body.ok === true && body.backend === 'postgres', 'WRONG_BACKEND'); });
    await check('FRONTEND_JAVASCRIPT', async () => { const response = await request(entry); status(response, 200); demand(/(?:javascript|ecmascript)/i.test(response.headers.get('content-type') ?? ''), 'INVALID_SCRIPT_TYPE'); withoutSites(response); });
    await check('ANONYMOUS_QUERY_DENIED', async () => { const response = await request('/supabase/rest/v1/query', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ table: 'agricultural_units', action: 'select', columns: ['id'] }) }); status(response, 401); });
    for (const [id, path] of [['SIGNUP_BLOCKED', '/supabase/auth/v1/signup'], ['ADMIN_BLOCKED', '/supabase/auth/v1/admin/users'], ['PROJECT_BLOCKED', '/supabase/project/default'], ['TUNNEL_REGISTRY_ABSENT', '/api/tunnel'], ['ENCODED_ADMIN_BLOCKED', '/supabase/auth/v1/%61dmin/users'], ['ENCODED_TRAVERSAL_BLOCKED', '/supabase/rest/v1/%252e%252e/%252e%252e/project/default']]) {
      await check(id, async () => { status(await request(path), 404); });
    }
    for (const [index, path] of ['/.env', '/.env.private', '/.git/config', '/.artifacts/private', '/.sites-runtime/config'].entries()) await check('PRIVATE_PATH_' + (index + 1), async () => { status(await request(path), 404); });
    await check('FOREIGN_ORIGIN_SETTINGS_DENIED', async () => { status(await request('/api/ai-settings', { headers: { origin: 'https://foreign.example.invalid' } }), 403); });
    await check('AI_SETTINGS_REQUIRES_SESSION', async () => { status(await request('/api/ai-settings'), 401); });
    for (const [id, path, body] of [['APPLICATION_QUERY_REQUIRES_SESSION', '/api/application-query', { query: { operation: 'historial' } }], ['DRAFT_REQUIRES_SESSION', '/api/application-draft', {}], ['CHAT_REQUIRES_SESSION', '/api/application-chat', { message: 'Consulta ficticia de verificacion' }], ['TRANSCRIPTION_REQUIRES_SESSION', '/api/application-transcription', {}], ['CREATE_USER_REQUIRES_SESSION', '/supabase/functions/v1/admin-create-user', {}]]) {
      await check(id, async () => { status(await request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), 401); });
    }
    await check('FOREIGN_ORIGIN_HEALTH_DENIED', async () => { status(await request('/supabase/auth/v1/health', { headers: { origin: 'https://foreign.example.invalid' } }), 403); });
    for (const item of entries) await check('RESOURCE:' + item.path, async () => {
      const response = await request(item.path); status(response, 200);
      const digest = createHash('sha256').update(response.bytes).digest('hex'); demand(digest === item.sha256, 'RESOURCE_HASH_MISMATCH'); assets.push({ path: item.path, sha256: digest, bytes: response.bytes.length });
    });
    demand(checks.length >= 24, 'INCOMPLETE_CHECKS');
    return { format: 1, ok: true, origin: deploymentOrigin, connectAddress, startedAt, completedAt: now(), transport: { host: domain, servername: domain, port: 443, tlsVerificationRequired: true, authorizedTLS: true }, checks, assets };
  } catch (error) {
    const known = new Set(['CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT']);
    return { format: 1, ok: false, origin: deploymentOrigin, connectAddress: connectAddress === '192.168.20.13' ? connectAddress : null, startedAt, completedAt: now(), failedCheck,
      error: error instanceof DeploymentCheckError ? error.code : known.has(error?.code) ? error.code : 'REQUEST_FAILED', ...(currentMeta ? { failedResponse: currentMeta } : {}), transport: { host: domain, servername: domain, port: 443, tlsVerificationRequired: true, authorizedTLS: error?.code === 'TLS_NOT_AUTHORIZED' ? false : null }, checks, assets };
  }
}
function cliArguments(args) {
  const value = {}; const names = new Map([['--connect-address', 'connectAddress'], ['--manifest', 'manifest'], ['--output', 'output']]);
  for (let index = 0; index < args.length; index++) { const key = names.get(args[index]); demand(key && value[key] === undefined && args[index + 1] && !args[index + 1].startsWith('--'), 'INVALID_ARGUMENTS'); value[key] = args[++index]; }
  connectionAddress(value.connectAddress);
  for (const key of ['manifest', 'output']) if (value[key]) demand(basename(value[key]) !== '.env' && !basename(value[key]).startsWith('.env.'), 'INVALID_FILE_PATH');
  demand(!value.manifest || !value.output || resolve(value.manifest) !== resolve(value.output), 'OUTPUT_WOULD_OVERWRITE_INPUT');
  return value;
}
async function main() {
  if (process.argv.length === 3 && process.argv[2] === '--help') { console.log('node scripts/linux-deployment-check.mjs [--connect-address 192.168.20.13] [--manifest public-assets.json] [--output receipt.json]'); return; }
  let result, output;
  try { const args = cliArguments(process.argv.slice(2)); output = args.output; result = await checkLinuxDeployment({ connectAddress: args.connectAddress, manifest: args.manifest ? JSON.parse(readFileSync(args.manifest, 'utf8')) : null }); if (output) writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 }); }
  catch (error) { result = { format: 1, ok: false, origin: deploymentOrigin, error: error instanceof DeploymentCheckError ? error.code : 'INPUT_OR_OUTPUT_FAILED', checks: [] }; }
  console.log(JSON.stringify(result)); if (!result.ok) process.exitCode = 1;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
