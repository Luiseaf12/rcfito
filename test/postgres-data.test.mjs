import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresData, POSTGRES_TABLES, POSTGRES_RPCS } from '../server/postgres-data.mjs';

const token = 'a'.repeat(64);
const identity = '11111111-1111-4111-8111-111111111111';
function fixture(options = {}) {
  const calls = [], released = [];
  let connections = 0;
  const client = {
    async query(text, values) {
      calls.push({ text, values });
      if (text === 'SELECT auth.uid() AS user_id') return { rows: [{ user_id: options.userId === undefined ? identity : options.userId }] };
      if (text === 'ROLLBACK' && options.rollbackFailure) throw new Error('transport failure');
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text) || text.startsWith('SELECT set_config')) return { rows: [] };
      if (options.failure) throw options.failure;
      return { rows: options.rows ?? [] };
    },
    release(discard) { released.push(discard); },
  };
  const pool = { async connect() { connections++; return client; } };
  return { data: createPostgresData({ pool }), calls, released, get connections() { return connections; } };
}
const denied = (status, code) => error => error.status === status && error.code === code;

test('consulta acotada parametriza filtros y pagina bajo identidad local a la transacción', async () => {
  const f = fixture({ rows: [{ id: identity, name: 'Nombre ficticio' }] });
  const hostile = "texto'; DROP TABLE public.profiles; --";
  const result = await f.data.query(token, { table: 'agricultural_units', action: 'select', columns: ['id', 'name'],
    equals: [{ column: 'name', value: hostile }], order: [{ column: 'id', ascending: false }], offset: 500, limit: 500 });
  assert.deepEqual(result, [{ id: identity, name: 'Nombre ficticio' }]);
  assert.equal(f.calls[0].text, 'BEGIN');
  assert.deepEqual(f.calls[1], { text: "SELECT set_config('rcfito.session_token',$1,true)", values: [token] });
  const query = f.calls[3];
  assert.ok(!query.text.includes(hostile));
  assert.match(query.text, /FROM public\."agricultural_units" WHERE "name"=\$1 ORDER BY "id" DESC LIMIT \$2 OFFSET \$3$/);
  assert.deepEqual(query.values, [hostile, 500, 500]);
  assert.equal(f.calls.at(-1).text, 'COMMIT');
  assert.deepEqual(f.released, [false]);
});

test('asterisco del historial expande columnas concedidas sin firmas ni write_set', async () => {
  for (const table of ['application_changes', 'lot_corrections']) {
    const f = fixture();
    await f.data.query(token, { table, columns: ['*'] });
    const sql = f.calls[3].text;
    assert.ok(!sql.includes('*') && !sql.includes('request_signature') && !sql.includes('write_set'));
    assert.match(sql, /"before","after"/);
    await assert.rejects(f.data.query(token, { table, columns: ['request_signature'] }), denied(400, '22023'));
    assert.equal(f.connections, 1);
  }
});

test('rechaza identificadores, operaciones y rangos ajenos antes de abrir conexión', async () => {
  const invalid = [
    { table: 'auth.users' }, { table: 'rcfito_auth.sessions' }, { table: '__proto__' },
    { table: 'profiles', columns: ['id);select 1;--'] },
    { table: 'profiles', equals: [{ column: 'id', value: { sql: 'true' } }] },
    { table: 'profiles', order: [{ column: 'id', ascending: 'true' }] },
    { table: 'profiles', limit: 501 }, { table: 'profiles', offset: 20_000 },
    { table: 'profiles', offset: 19_999, limit: 2 },
    { table: 'profiles', offset: -1 }, { table: 'profiles', sql: 'SELECT * FROM auth.users' },
    { table: 'profiles', action: 'truncate' },
  ];
  const f = fixture();
  for (const input of invalid) await assert.rejects(f.data.query(token, input), denied(400, '22023'));
  assert.equal(f.connections, 0);
});

test('mutaciones requieren tabla, campos y clave única autorizados', async () => {
  const f = fixture({ rows: [{ id: identity }] });
  await f.data.query(token, { table: 'fields', action: 'update', columns: ['id'],
    equals: [{ column: 'id', value: identity }], values: { name: 'Campo ficticio' }, cardinality: 'one' });
  const update = f.calls[3];
  assert.deepEqual(update.values, [identity, 'Campo ficticio']);
  assert.match(update.text, /^UPDATE public\."fields" SET "name"=\$2 WHERE "id"=\$1 RETURNING "id"$/);
  const invalid = [
    { table: 'fields', action: 'update', values: { name: 'Sin ámbito' } },
    { table: 'fields', action: 'update', equals: [{ column: 'active', value: true }], values: { name: 'Varias filas' } },
    { table: 'fields', action: 'update', equals: [{ column: 'id', value: identity }], values: { created_at: '2026-01-01' } },
    { table: 'sowing_projects', action: 'update', equals: [{ column: 'id', value: identity }], values: { status: 'closed' } },
    { table: 'project_lots', action: 'insert', values: { name: 'Debe usar RPC' } },
  ];
  for (const input of invalid) await assert.rejects(f.data.query(token, input), denied(400, '22023'));
  await assert.rejects(f.data.query(token, { table: 'profiles', action: 'update', values: { role: 'admin' } }), denied(403, '42501'));
  assert.equal(f.connections, 1);
});

test('preferencias usan conflicto fijo y el retorno se comprueba antes del commit', async () => {
  const f = fixture({ rows: [{ theme: 'dark' }] });
  assert.deepEqual(await f.data.query(token, { table: 'user_preferences', action: 'upsert', values: { user_id: identity, theme: 'dark' },
    onConflict: 'user_id', columns: ['theme'], cardinality: 'one' }), { theme: 'dark' });
  assert.match(f.calls[3].text, /ON CONFLICT \("user_id"\) DO UPDATE SET "theme"=EXCLUDED\."theme" RETURNING "theme"$/);
  const noRows = fixture();
  await assert.rejects(noRows.data.query(token, { table: 'fields', action: 'delete', equals: [{ column: 'id', value: identity }],
    columns: ['id'], cardinality: 'one' }), denied(406, 'PGRST116'));
  assert.equal(noRows.calls.at(-1).text, 'ROLLBACK');
  assert.ok(noRows.calls.every(call => call.text !== 'COMMIT'));
});

test('sesión ausente, expirada o revocada nunca ejecuta consultas de negocio', async () => {
  const f = fixture({ userId: null });
  await assert.rejects(f.data.query('arbitrary-uuid-or-claim', { table: 'profiles' }), denied(401, 'AUTH_REQUIRED'));
  assert.equal(f.connections, 0);
  await assert.rejects(f.data.query(token, { table: 'profiles' }), denied(401, 'AUTH_REQUIRED'));
  assert.equal(f.calls.at(-1).text, 'ROLLBACK');
  assert.ok(f.calls.every(call => !call.text.includes('FROM public.')));
});

test('errores RLS revierten y no exponen SQL ni detalles; fallo de rollback descarta conexión', async () => {
  const f = fixture({ failure: Object.assign(new Error('SQL y datos privados que no deben salir'), { code: '42501' }), rollbackFailure: true });
  await assert.rejects(f.data.query(token, { table: 'profiles' }), error => error.status === 403 && error.code === '42501' && !error.message.includes('privados'));
  assert.equal(f.calls.at(-1).text, 'ROLLBACK');
  assert.deepEqual(f.released, [true]);
  const unavailable = fixture({ failure: Object.assign(new Error('password=hidden'), { code: '08006' }) });
  await assert.rejects(unavailable.data.query(token, { table: 'profiles' }), error => error.status === 503 && !error.message.includes('hidden'));
});

test('RPC conserva JSONB, arrays PostgreSQL y argumentos nominales sin SQL libre', async () => {
  const f = fixture({ rows: [{ data: identity }] });
  const record = { name: "Producto'); DROP ROLE admin; --" };
  const mixture = [{ active_ingredient_id: identity, concentration: null }];
  assert.equal(await f.data.rpc(token, 'save_product', { p_data: record, p_ingredients: mixture }), identity);
  const compiled = f.calls[3];
  assert.equal(compiled.text, 'SELECT public."save_product"("p_data" => $1::jsonb,"p_ingredients" => $2::jsonb) AS data');
  assert.deepEqual(compiled.values, [JSON.stringify(record), JSON.stringify(mixture)]);
  const g = fixture();
  await g.data.rpc(token, 'create_application_order', { p_data: {}, p_stage_ids: [identity], p_products: [] });
  assert.deepEqual(g.calls[3].values, ['{}', [identity], '[]']);
  for (const [name, args] of [['rcfito_auth.login', {}], ['save_product', {}], ['save_product', { p_data: {}, sql: 'true' }], ['create_application_order', { p_data: {}, p_stage_ids: identity, p_products: [] }]]) {
    await assert.rejects(g.data.rpc(token, name, args), denied(400, '22023'));
  }
  assert.equal(g.connections, 1);
});

test('defaults RPC se dejan a PostgreSQL y las fechas civiles no cambian por serialización', async () => {
  const f = fixture({ rows: [{ data: { start_date: new Date(2026, 0, 2), changed_at: new Date('2026-01-02T17:30:00Z') } }] });
  assert.deepEqual(await f.data.rpc(token, 'application_query_resolve', { p_query: {} }), { start_date: '2026-01-02', changed_at: '2026-01-02T17:30:00.000Z' });
  assert.ok(!f.calls[3].text.includes('p_last_unit_id'));
  assert.equal(Object.keys(POSTGRES_RPCS).length, 23);
  assert.ok(POSTGRES_TABLES.profiles.read.includes('menu_permissions'));
  assert.ok(!POSTGRES_TABLES.lot_corrections.read.includes('write_set'));
});
