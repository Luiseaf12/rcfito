// Backend PostgreSQL HTTP simulado, exclusivo de la red QA. No implementa RLS real.
import { createServer } from 'node:http';
const ids = { admin: '11111111-1111-4111-8111-111111111111', viewer: '22222222-2222-4222-8222-222222222222', inactive: '33333333-3333-4333-8333-333333333333' };
const tokens = { admin: 'a'.repeat(64), viewer: 'b'.repeat(64), inactive: 'c'.repeat(64) };
const profiles = { admin: { role: 'admin', active: true, menu_permissions: ['queries'] }, viewer: { role: 'viewer', active: true, menu_permissions: ['products'] }, inactive: { role: 'admin', active: false, menu_permissions: ['queries'] } };
const revoked = new Set();
const observations = [];
createServer(async (req, res) => {
  const url = new URL(req.url, 'http://fixture.invalid');
  let bytes = ''; for await (const chunk of req) { bytes += chunk; if (bytes.length > 65536) { res.writeHead(413); res.end(); return; } }
  const send = (body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  if (url.pathname === '/__fixture/observations') return send(observations);
  observations.push({ path: url.pathname, cookie: Boolean(req.headers.cookie), siteAuthorization: Boolean(req.headers['oai-sites-authorization']), origin: req.headers.origin ?? null });
  if (observations.length > 100) observations.shift();
  if (url.pathname === '/auth/v1/health') return send({ ok: true, backend: 'postgres' });
  if (url.pathname === '/auth/v1/token') {
    let body; try { body = JSON.parse(bytes); } catch { return send({ code: 'INVALID_BODY' }, 400); }
    const kind = body.email === 'fixture@example.invalid' ? 'admin' : body.email === 'reader@example.invalid' ? 'viewer' : null;
    if (!kind || body.password !== 'fictitious-only') return send({ code: 'INVALID_CREDENTIALS' }, 401);
    revoked.delete(tokens[kind]);
    return send({ access_token: tokens[kind], refresh_token: 'd'.repeat(64), token_type: 'bearer', expires_in: 3600, user: { id: ids[kind], email: body.email } });
  }
  const token = req.headers.authorization?.replace(/^Bearer /, '');
  const kind = Object.keys(tokens).find(key => tokens[key] === token);
  if (!kind || revoked.has(token) || !profiles[kind].active) return send({ error: 'unauthorized' }, 401);
  if (url.pathname === '/auth/v1/user') return send({ id: ids[kind] });
  if (url.pathname === '/auth/v1/logout') { revoked.add(token); return send({ ok: true }); }
  if (url.pathname === '/rest/v1/profiles') return send(url.searchParams.get('id') === 'eq.' + ids[kind] ? [profiles[kind]] : []);
  if (url.pathname === '/rest/v1/query') {
    const body = JSON.parse(bytes);
    if (body.action !== 'select') return send({ error: 'fixture read only' }, 403);
    if (body.table === 'products') return send([{ id: 'fixture-product', name: 'Producto ficticio' }]);
    return send({ error: 'unknown fixture table' }, 400);
  }
  if (url.pathname === '/rest/v1/rpc/application_query_stamp') return send({ revision: 'fixture-v1', as_of: '2026-12-12T12:00:00Z' });
  if (url.pathname === '/rest/v1/rpc/application_query') {
    if (!profiles[kind].menu_permissions.includes('queries')) return send({ error: 'forbidden' }, 403);
    return send({ revision: 'fixture-v1', as_of: '2026-12-12T12:00:00Z', query: JSON.parse(bytes).p_query, summary: { destination_count: 0, order_count: 0 }, rows: [], sources: [], incomplete_count: 0, truncated: false });
  }
  send({ error: 'unknown-fixture-route' }, 404);
}).listen(8081, '0.0.0.0');
