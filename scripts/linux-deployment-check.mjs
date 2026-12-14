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
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
// Pins from the public rc.passa.com.mx edge response. Only the two documented
// Ray/timestamp fields below may vary; project bytes always retain their hash.
const cloudflareHtmlPins = Object.freeze({
  beacon: '1228f494adfa03524b5ad8e524054f7f11710f108d426e23999030635f167d1f',
  jsd: '88b060bc9d7881d667941e07e4a34ca20c2f2d7562a392f336e7037d8650c440',
  beaconThenJsd: '7544a852def6ffdfb83d1351157bc15ee4f2aa44910e96e85edfb07a0dd732f7',
  jsdThenBeacon: '7dd4eae3eea9cc6f142f293ef0d703499df1e66dc85d376ba351cea64185895c',
});
function verifiedHtml(response, expected, stamp) {
  const rawSha256 = sha256(response.bytes);
  if (!expected || rawSha256 === expected) return { bytes: response.bytes,
    proof: { rawSha256, projectSha256: expected ? rawSha256 : null, projectHashVerified: Boolean(expected), projectBytes: expected ? response.bytes.length : null, edgeAdditionsValidated: false } };
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(response.bytes); }
  catch { throw new DeploymentCheckError('INVALID_HTML_ENCODING'); }
  demand(text.includes('https://static.cloudflareinsights.com/beacon.min.js/'), 'RESOURCE_HASH_MISMATCH');
  const closing = text.lastIndexOf('</body>'), jsdStart = text.lastIndexOf('<script>', closing);
  const beaconStart = text.lastIndexOf('<script type="module"', closing);
  demand(closing >= 0 && text.indexOf('</body>') === closing && jsdStart >= 0 && beaconStart >= 0, 'HTML_INJECTION_NOT_RECOGNIZED');
  // The two observed edge layouts have separate full-block pins. Their order,
  // separator and trailing newline are exact, rather than whitespace-normalized.
  const beaconFirst = beaconStart < jsdStart, first = Math.min(beaconStart, jsdStart);
  demand(text[beaconFirst ? jsdStart - 1 : closing - 1] === '\n', 'HTML_INJECTION_NOT_RECOGNIZED');
  const beacon = text.slice(beaconStart, beaconFirst ? jsdStart - 1 : closing - 1);
  const jsd = text.slice(jsdStart, beaconFirst ? closing : beaconStart);
  const pairHash = beaconFirst ? cloudflareHtmlPins.beaconThenJsd : cloudflareHtmlPins.jsdThenBeacon;
  demand(sha256(beacon) === cloudflareHtmlPins.beacon, 'CLOUDFLARE_ADDITION_CHANGED');
  const parameters = [...jsd.matchAll(/\br:'([^']*)'/g)], query = [...jsd.matchAll(/\?ray=([^'"]*)/g)], times = [...jsd.matchAll(/\bt:'([^']*)'/g)];
  demand(parameters.length === 1 && query.length === 1 && times.length === 1, 'HTML_INJECTION_NOT_RECOGNIZED');
  const ray = parameters[0][1], queryRay = query[0][1], encodedTime = times[0][1];
  const headerRay = /^([a-f0-9]{16})-[A-Z]{3}$/.exec(response.headers.get('cf-ray') ?? '')?.[1];
  demand(/^[a-f0-9]{16}$/.test(ray) && ray === queryRay && ray === headerRay, 'CLOUDFLARE_RAY_MISMATCH');
  demand(/^[A-Za-z0-9+/]{14}==$/.test(encodedTime), 'CLOUDFLARE_TIMESTAMP_INVALID');
  const decodedTime = Buffer.from(encodedTime, 'base64').toString('ascii');
  const timestamp = Number(decodedTime) * 1000;
  demand(/^\d{10}$/.test(decodedTime) && Buffer.from(decodedTime).toString('base64') === encodedTime
    && Number.isFinite(stamp) && timestamp <= stamp + 5000 && timestamp >= stamp - 300_000, 'CLOUDFLARE_TIMESTAMP_INVALID');
  const canonical = jsd.replace(`r:'${ray}'`, "r:'<ray>'").replace(`?ray=${queryRay}`, '?ray=<ray>').replace(`t:'${encodedTime}'`, "t:'<timestamp>'");
  const canonicalPair = beaconFirst ? beacon + '\n' + canonical : canonical + beacon + '\n';
  demand(sha256(canonical) === cloudflareHtmlPins.jsd && sha256(canonicalPair) === pairHash, 'CLOUDFLARE_ADDITION_CHANGED');
  // Remove exactly the byte range whose full scripts and placement were pinned.
  const bytes = Buffer.from(text.slice(0, first) + text.slice(closing));
  const projectSha256 = sha256(bytes);
  demand(projectSha256 === expected, 'RESOURCE_HASH_MISMATCH');
  return { bytes, proof: { rawSha256, projectSha256, projectHashVerified: true, projectBytes: bytes.length, edgeAdditionsValidated: true,
    edgeAdditions: { beaconSha256: cloudflareHtmlPins.beacon, canonicalJsdSha256: cloudflareHtmlPins.jsd, canonicalPairSha256: pairHash } } };
}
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
    const indexHash = entries.find(item => item.path === '/index.html')?.sha256;
    let entry;
    await check('FRONTEND_HTML', async () => {
      const response = await request('/'); status(response, 200); demand(response.headers.get('content-type')?.includes('text/html'), 'INVALID_HTML_TYPE');
      demand(response.headers.get('cache-control')?.includes('no-store'), 'HTML_CACHE_NOT_PRIVATE');
      const checked = verifiedHtml(response, indexHash, now()); Object.assign(currentMeta, checked.proof);
      const html = checked.bytes.toString('utf8'); demand(/<html(?:\s|>)/i.test(html), 'INVALID_FRONTEND'); withoutSites(response);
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
      if (item.path === '/index.html') {
        const checked = verifiedHtml(response, item.sha256, now()); Object.assign(currentMeta, checked.proof);
        assets.push({ path: item.path, sha256: checked.proof.projectSha256, bytes: checked.bytes.length, rawBytes: response.bytes.length, ...checked.proof });
      } else {
        const digest = sha256(response.bytes); demand(digest === item.sha256, 'RESOURCE_HASH_MISMATCH'); assets.push({ path: item.path, sha256: digest, bytes: response.bytes.length });
      }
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
