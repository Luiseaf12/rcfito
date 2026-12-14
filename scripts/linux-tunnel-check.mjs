import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const siteOrigin = 'https://rcfito.paxxa.chatgpt.site';
const leaseMs = 120_000;
const tunnelPattern = /^https:\/\/[a-z0-9]+(?:-[a-z0-9]+)*\.trycloudflare\.com$/;

class CheckFailure extends Error {
  constructor(code) { super(code); this.code = code; }
}
function requireCheck(condition, code) {
  if (!condition) throw new CheckFailure(code);
}
function timestamp(value) {
  return Number.isFinite(value) ? value : typeof value === 'string' ? Date.parse(value) : NaN;
}

export function validateInputs(state, publisher, publicConfig, now = Date.now()) {
  requireCheck(publisher?.siteUrl === siteOrigin && /^[A-Za-z0-9_-]{32,512}$/.test(publisher.serviceToken)
    && /^[A-Za-z0-9_-]{32,512}$/.test(publisher.updateSecret), 'INVALID_PUBLISHER_CONFIG');
  let role;
  try { role = JSON.parse(Buffer.from(publicConfig?.key.split('.')[1], 'base64url').toString()).role; } catch { /* Publishable public key. */ }
  requireCheck(publicConfig?.mode === 'postgres' && publicConfig.managed === true && publicConfig.url === '/supabase'
    && typeof publicConfig.key === 'string' && !publicConfig.key.startsWith('sb_secret_') && role !== 'service_role'
    && (publicConfig.key.startsWith('sb_publishable_') || role === 'anon'), 'INVALID_PUBLIC_CONFIG');
  requireCheck(state?.format === 1 && state.status === 'published' && typeof state.id === 'string' && state.id.length > 0
    && typeof state.url === 'string' && tunnelPattern.test(state.url), 'INVALID_CURRENT_TUNNEL');
  const startedAt = timestamp(state.startedAt);
  requireCheck(Number.isFinite(startedAt) && startedAt <= now + 5000
    && Number.isFinite(state.checkedAt) && state.checkedAt <= now + 5000 && state.checkedAt >= now - 90_000,
  'STALE_TUNNEL_STATE');
  requireCheck(Number.isFinite(state.publishedAt) && Number.isFinite(state.expiresAt)
    && state.expiresAt - state.publishedAt === leaseMs && state.expiresAt > now
    && state.publishedAt <= now + 5000 && state.publishedAt >= startedAt - 5000,
  'INVALID_TUNNEL_LEASE');
  return { url: state.url, id: state.id, startedAt };
}

export async function checkLinuxTunnel({ state, publisher, publicConfig, expectUpdatedAfter = null, send = fetch, now = Date.now }) {
  const checkedAt = now();
  const checks = [];
  const times = {};
  let url;
  let current;
  let activeCheck = 'INPUTS';
  async function request(scope, path, options = {}) {
    const headers = new Headers(options.headers);
    if (scope === 'site') headers.set('OAI-Sites-Authorization', `Bearer ${publisher.serviceToken}`);
    return send(`${scope === 'site' ? siteOrigin : url}${path}`, {
      ...options, headers, redirect: 'error', signal: AbortSignal.timeout(15000),
    });
  }
  async function check(id, scope, operation) {
    activeCheck = id;
    await operation();
    checks.push({ id, scope, ok: true });
  }
  function status(response, expected) { requireCheck(response.status === expected, 'UNEXPECTED_HTTP_STATUS'); }
  function cors(response) { requireCheck(response.headers.get('access-control-allow-origin') === siteOrigin, 'INVALID_CORS'); }
  async function discard(response) { await response.body?.cancel(); }
  try {
    current = validateInputs(state, publisher, publicConfig, checkedAt);
    url = current.url;
    requireCheck(expectUpdatedAfter === null || (Number.isFinite(expectUpdatedAfter) && expectUpdatedAfter >= 0), 'INVALID_EXPECTED_TIME');
    const key = publicConfig.key;

    await check('SITE_CONFIG', 'site', async () => {
      const response = await request('site', '/rcfito-config.json'); status(response, 200);
      const config = await response.json();
      requireCheck(config.mode === 'postgres' && config.managed === true && config.url === '/supabase' && config.key === key, 'PUBLIC_CONFIG_MISMATCH');
    });
    await check('SITE_CURRENT_REGISTRY', 'site', async () => {
      const response = await request('site', '/api/tunnel'); status(response, 200);
      const record = await response.json(); const currentTime = now();
      requireCheck(record.available === true && Number.isFinite(record.updatedAt) && Number.isFinite(record.expiresAt)
        && record.expiresAt - record.updatedAt === leaseMs && record.expiresAt > currentTime
        && record.updatedAt <= currentTime + 5000 && record.updatedAt >= state.publishedAt
        && record.updatedAt >= current.startedAt - 5000
        && (expectUpdatedAfter === null || record.updatedAt > expectUpdatedAfter), 'SITE_REGISTRY_NOT_CURRENT');
      times.updatedAt = record.updatedAt; times.expiresAt = record.expiresAt;
      const health = await request('site', '/supabase/auth/v1/health', { headers: { apikey: key } }); status(health, 200);
      requireCheck((await health.json()).backend === 'postgres', 'WRONG_BACKEND');
    });
    await check('SITE_FRONTEND', 'site', async () => {
      const page = await request('site', '/'); status(page, 200);
      const entry = (await page.text()).match(/src="(\/assets\/[^" ]+\.js)"/)?.[1];
      requireCheck(Boolean(entry), 'MISSING_FRONTEND_ENTRY');
      const asset = await request('site', entry); status(asset, 200);
      requireCheck(asset.headers.get('content-type')?.includes('javascript'), 'INVALID_FRONTEND_TYPE'); await discard(asset);
    });
    const siteRestricted = ['/supabase/auth/v1/admin/users', '/supabase/rest/v1/%252e%252e/%252e%252e/project/default', '/supabase/project/default'];
    for (const [index, path] of siteRestricted.entries()) {
      await check(`SITE_RESTRICTED_${index + 1}`, 'site', async () => { const response = await request('site', path); status(response, 404); await discard(response); });
    }
    await check('SITE_ANONYMOUS_QUERY', 'site', async () => {
      const response = await request('site', '/supabase/rest/v1/query', { method: 'POST', headers: { 'content-type': 'application/json', apikey: key }, body: JSON.stringify({ table: 'agricultural_units', action: 'select', columns: ['id'] }) });
      status(response, 401); await discard(response);
    });
    await check('SITE_PRIVATE_FUNCTION', 'site', async () => {
      const response = await request('site', '/supabase/functions/v1/admin-create-user', { method: 'POST', headers: { 'content-type': 'application/json', apikey: key }, body: '{}' }); status(response, 401); await discard(response);
    });
    await check('SITE_REGISTRY_REQUIRES_SECRET', 'site', async () => {
      const response = await request('site', '/api/tunnel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }) }); status(response, 401); await discard(response);
    });

    await check('TUNNEL_HEALTH', 'tunnel', async () => {
      const response = await request('tunnel', '/auth/v1/health', { headers: { origin: siteOrigin, apikey: key } }); status(response, 200); cors(response);
      requireCheck((await response.json()).backend === 'postgres', 'WRONG_BACKEND');
    });
    await check('TUNNEL_SIGNUP_DISABLED', 'tunnel', async () => {
      const response = await request('tunnel', '/auth/v1/settings', { headers: { origin: siteOrigin, apikey: key } }); status(response, 404); cors(response); await discard(response);
      const signup = await request('tunnel', '/auth/v1/signup', { method: 'POST', headers: { origin: siteOrigin, 'content-type': 'application/json' }, body: '{}' }); status(signup, 404); await discard(signup);
    });
    for (const [index, path] of ['/rest/v1/agricultural_units', '/functions/v1/admin-create-user'].entries()) {
      await check(`TUNNEL_PREFLIGHT_${index + 1}`, 'tunnel', async () => {
        const response = await request('tunnel', path, { method: 'OPTIONS', headers: { origin: siteOrigin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'apikey,authorization,content-type,x-client-info' } }); status(response, 204); cors(response);
        const allowed = response.headers.get('access-control-allow-headers')?.split(/,\s*/);
        for (const header of ['apikey', 'authorization', 'content-type', 'x-client-info', 'range', 'prefer']) requireCheck(allowed?.includes(header), 'INVALID_PREFLIGHT_HEADERS');
        await discard(response);
      });
    }
    const restricted = ['/', '/healthz', '/project/default', '/pg', '/supabase/', '/auth/v1/admin/users', '/auth/v1/signup', '/rest/v1/%252e%252e/%252e%252e/project/default', '/auth/v1/%2561dmin/users', '/rest/v1/%255c..%255c..%255cproject/default', '/auth/v1/%61dmin/users'];
    for (const [index, path] of restricted.entries()) {
      await check(`TUNNEL_RESTRICTED_${index + 1}`, 'tunnel', async () => { const response = await request('tunnel', path); status(response, 404); await discard(response); });
    }
    await check('TUNNEL_FOREIGN_ORIGIN', 'tunnel', async () => {
      const response = await request('tunnel', '/auth/v1/health', { headers: { origin: 'https://untrusted.example.invalid' } }); status(response, 403);
      requireCheck(response.headers.get('access-control-allow-origin') === null, 'FOREIGN_CORS_ALLOWED'); await discard(response);
    });
    for (const [index, headers] of [{ origin: siteOrigin }, { origin: siteOrigin, apikey: key }].entries()) {
      await check(`TUNNEL_ANONYMOUS_QUERY_${index + 1}`, 'tunnel', async () => {
        const response = await request('tunnel', '/rest/v1/query', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ table: 'agricultural_units', action: 'select', columns: ['id'] }) }); status(response, 401); cors(response); await discard(response);
      });
    }
    await check('TUNNEL_PRIVATE_FUNCTION', 'tunnel', async () => {
      const response = await request('tunnel', '/functions/v1/admin-create-user', { method: 'POST', headers: { origin: siteOrigin, apikey: key, 'content-type': 'application/json' }, body: '{}' }); status(response, 401); cors(response); await discard(response);
    });
    await check('TUNNEL_INVALID_LOGIN', 'tunnel', async () => {
      const response = await request('tunnel', '/auth/v1/token?grant_type=password', { method: 'POST', headers: { origin: siteOrigin, apikey: key, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'tunnel-check@example.invalid', password: 'Ficticia-exclusiva-de-verificacion-2026' }) }); status(response, 401); cors(response);
      requireCheck((await response.json()).code === 'INVALID_CREDENTIALS', 'INVALID_LOGIN_RESPONSE');
    });
    requireCheck(checks.filter(value => value.scope === 'site').length === 9 && checks.filter(value => value.scope === 'tunnel').length === 20, 'INCOMPLETE_CHECKS');
    return { format: 1, ok: true, checkedAt, completedAt: now(), url, tunnelId: current.id, startedAt: state.startedAt, site: times, checks };
  } catch (error) {
    // Fetch causes and upstream bodies can contain private headers or diagnostics.
    return { format: 1, ok: false, checkedAt, completedAt: now(), ...(url ? { url } : {}), failedCheck: activeCheck,
      error: error instanceof CheckFailure ? error.code : 'CHECK_REQUEST_FAILED', checks };
  }
}

function argumentsFrom(args) {
  const options = {};
  const names = new Map([['--state', 'state'], ['--publisher-config', 'publisher'], ['--public-config', 'publicConfig'], ['--expect-updated-after', 'expectUpdatedAfter'], ['--output', 'output']]);
  for (let index = 0; index < args.length; index++) {
    const name = names.get(args[index]);
    requireCheck(name && options[name] === undefined && args[index + 1] && !args[index + 1].startsWith('--'), 'INVALID_ARGUMENTS');
    options[name] = args[++index];
  }
  for (const name of ['state', 'publisher', 'publicConfig']) requireCheck(typeof options[name] === 'string' && basename(options[name]) !== '.env', 'MISSING_INPUT');
  if (options.expectUpdatedAfter !== undefined) { options.expectUpdatedAfter = Number(options.expectUpdatedAfter); requireCheck(Number.isFinite(options.expectUpdatedAfter) && options.expectUpdatedAfter >= 0, 'INVALID_EXPECTED_TIME'); }
  if (options.output) requireCheck(basename(options.output) !== '.env' && !['state', 'publisher', 'publicConfig'].some(name => resolve(options[name]) === resolve(options.output)), 'INVALID_OUTPUT');
  return options;
}
async function run() {
  if (process.argv.slice(2).length === 1 && process.argv[2] === '--help') {
    console.log('node scripts/linux-tunnel-check.mjs --state <state.json> --publisher-config <private.json> --public-config <rcfito-config.json> [--expect-updated-after <epoch-ms>] [--output <receipt.json>]'); return;
  }
  let result;
  let output;
  try {
    const options = argumentsFrom(process.argv.slice(2)); output = options.output;
    const input = Object.fromEntries(['state', 'publisher', 'publicConfig'].map(name => [name, JSON.parse(readFileSync(options[name], 'utf8'))]));
    result = await checkLinuxTunnel({ ...input, expectUpdatedAfter: options.expectUpdatedAfter ?? null });
    if (output) writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  } catch (error) {
    result = { format: 1, ok: false, checkedAt: Date.now(), error: error instanceof CheckFailure ? error.code : 'INPUT_OR_OUTPUT_FAILED', checks: [] };
  }
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await run();
