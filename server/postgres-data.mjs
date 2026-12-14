// HTTP transports supply data, never SQL. PostgreSQL RLS remains authoritative.
const baseCatalog = ['id', 'code', 'name', 'active', 'created_at'];
const columns = value => value.split(',');
const descriptor = (read, write = null, key = ['id']) => Object.freeze({
  read: Object.freeze(read), write: write && Object.freeze(write), key: Object.freeze(key),
});
const simpleCatalog = ['code', 'name', 'active'];
const catalog = (extra = [], editable = []) => descriptor([...baseCatalog, ...extra], [...simpleCatalog, ...editable]);

export const POSTGRES_TABLES = Object.freeze({
  agricultural_units: catalog(), fields: catalog(['agricultural_unit_id'], ['agricultural_unit_id']),
  crops: catalog(), varieties: catalog(['crop_id'], ['crop_id']), brands: catalog(),
  product_families: catalog(), infrastructure_types: catalog(), ingredient_classifications: catalog(),
  application_methods: catalog(['application_route'], ['application_route']),
  active_ingredients: catalog(['classification_id', 'classification_ids', 'synonyms'], ['classification_id', 'classification_ids', 'synonyms']),
  products: descriptor([...baseCatalog, ...columns('unit,default_dose,brand_id,product_family_id')]),
  product_ingredients: descriptor(columns('product_id,active_ingredient_id,concentration'), null, ['product_id', 'active_ingredient_id']),
  product_synonyms: descriptor(columns('id,product_id,name,normalized_name,created_by,created_at')),
  profiles: descriptor(columns('id,display_name,role,active,created_at,menu_permissions,access_version')),
  user_agricultural_units: descriptor(columns('user_id,agricultural_unit_id'), null, ['user_id', 'agricultural_unit_id']),
  sowing_projects: descriptor(columns('id,agricultural_unit_id,name,season,status,start_date,observations,agricultural_unit_name,created_at,closed_at'), columns('name,season,start_date,status')),
  project_lots: descriptor(columns('id,project_id,field_id,code,name,area_ha,infrastructure_type_id,active,field_name,agricultural_unit_name,infrastructure_type_name,created_at,correction_version'), columns('project_id,field_id,name,code,area_ha,infrastructure_type_id')),
  lot_subdivisions: descriptor(columns('id,lot_id,code,name,area_ha,active,created_at,retired_at')),
  sowing_stages: descriptor(columns('id,subdivision_id,stage_number,crop_id,variety_id,area_ha,planned_sowing_date,actual_sowing_date,end_date,status,observations,crop_name,variety_name,created_at')),
  application_orders: descriptor(columns('id,folio,project_id,field_id,crop_id,method_id,indicated_date,scheduled_date,water_l_ha,observations,project_name,field_name,crop_name,method_name,agricultural_unit_name,season,request_signature,created_by,created_at,source_text,revision,selection_origin,source_group_id,source_group_name,recipe_source_order_id,recipe_source_revision,recipe_source_stage_id,source_capture,application_route')),
  application_order_products: descriptor(columns('order_id,product_id,dose,product_name,unit,ingredients_snapshot,classification_snapshot'), null, ['order_id', 'product_id']),
  application_targets: descriptor(columns('id,order_id,stage_id,status,lot_name,subdivision_name,stage_number,crop_name,variety_name,area_ha,actual_date,actual_water_l_ha,equipment,applicator,actual_observations,cancellation_reason,has_changes,execution_signature,cancelled_at,created_at,application_number,indication_change_id,correction_version,group_memberships_snapshot,area_correction_id,application_route')),
  application_actual_products: descriptor(columns('target_id,product_id,dose,product_name,unit,ingredients_snapshot,classification_snapshot'), null, ['target_id', 'product_id']),
  application_changes: descriptor(columns('id,order_id,target_id,kind,version,target_ids,reason,changed_by,changed_by_name,changed_at,before,after')),
  application_change_products: descriptor(columns('change_id,phase,product_id,snapshot,classification_snapshot'), null, ['change_id', 'phase', 'product_id']),
  lot_corrections: descriptor(columns('id,lot_id,version,reason,changed_by,changed_by_name,changed_at,before,after')),
  sowing_groups: descriptor(columns('id,project_id,field_id,crop_id,name,active,project_name,field_name,crop_name,request_signature,created_at')),
  sowing_group_members: descriptor(columns('group_id,stage_id,active,retired_at,created_at'), null, ['group_id', 'stage_id']),
  user_access_changes: descriptor(columns('id,user_id,changed_by,changed_by_name,changed_at,before,after')),
  catalog_metadata_changes: descriptor(columns('id,kind,record_id,transaction_id,before,after,changed_by,changed_by_name,changed_at')),
  user_preferences: descriptor(['user_id', 'theme'], ['user_id', 'theme'], ['user_id']),
});

const rpc = entries => Object.freeze(entries.map(([name, type, optional = false]) => Object.freeze({ name, type, optional })));
export const POSTGRES_RPCS = Object.freeze({
  menu_reference_catalogs: rpc([]), catalog_product_classifications: rpc([]), application_query_stamp: rpc([]),
  application_query: rpc([['p_query', 'jsonb']]),
  application_query_resolve: rpc([['p_query', 'jsonb'], ['p_last_unit_id', 'uuid', true]]),
  correct_project_lot: rpc([['p_data', 'jsonb']]),
  revise_application_order: rpc([['p_data', 'jsonb'], ['p_products', 'jsonb']]),
  correct_application_target: rpc([['p_data', 'jsonb'], ['p_products', 'jsonb']]),
  create_application_order: rpc([['p_data', 'jsonb'], ['p_stage_ids', 'uuid[]'], ['p_products', 'jsonb']]),
  perform_application_targets: rpc([['p_order_id', 'uuid'], ['p_target_ids', 'uuid[]'], ['p_data', 'jsonb']]),
  cancel_application_targets: rpc([['p_order_id', 'uuid'], ['p_target_ids', 'uuid[]'], ['p_reason', 'text']]),
  save_sowing_group: rpc([['p_data', 'jsonb'], ['p_stage_ids', 'uuid[]']]),
  save_product: rpc([['p_data', 'jsonb'], ['p_ingredients', 'jsonb', true]]),
  create_sowing_project: rpc([['p_data', 'jsonb']]), close_sowing_project: rpc([['p_project_id', 'uuid']]),
  copy_sowing_project: rpc([['p_source_project_id', 'uuid'], ['p_data', 'jsonb']]),
  create_project_lot: rpc([['p_data', 'jsonb']]), delete_project_lot: rpc([['p_lot_id', 'uuid']]),
  replace_lot_subdivisions: rpc([['p_lot_id', 'uuid'], ['p_subdivisions', 'jsonb']]),
  save_sowing_stage: rpc([['p_data', 'jsonb']]),
  transition_sowing_stage: rpc([['p_stage_id', 'uuid'], ['p_status', 'text'], ['p_date', 'date']]),
  discard_planned_stage: rpc([['p_stage_id', 'uuid']]),
  set_user_menu_access: rpc([['p_user_id', 'uuid'], ['p_role', 'text'], ['p_active', 'boolean'], ['p_agricultural_unit_ids', 'uuid[]'], ['p_menu_permissions', 'text[]'], ['p_expected_version', 'integer']]),
});

export class PostgresDataError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const invalid = () => new PostgresDataError(400, '22023', 'La operación de datos no es válida.');
const plain = value => value && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const exact = (value, keys) => plain(value) && Object.keys(value).every(key => keys.includes(key));
const identifier = value => '"' + value + '"'; // Call only after allowlist validation.
const dateColumns = new Set(['start_date', 'planned_sowing_date', 'actual_sowing_date', 'end_date', 'indicated_date', 'scheduled_date', 'actual_date']);
function normalized(value, column = '') {
  if (value instanceof Date) {
    if (dateColumns.has(column)) return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
    return value.toISOString();
  }
  if (Array.isArray(value)) return value.map(item => normalized(item));
  if (plain(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalized(item, key)]));
  return value;
}
function safeError(error) {
  if (error instanceof PostgresDataError) return error;
  const code = typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : 'DATABASE_UNAVAILABLE';
  if (code === '42501') return new PostgresDataError(403, code, 'Tu cuenta no tiene permiso para esta operación.');
  if (['23505', '40001', '40P01'].includes(code)) return new PostgresDataError(409, code, 'El registro ya existe o cambió. Actualiza los datos antes de continuar.');
  if (code === 'P0001' && typeof error.message === 'string' && error.message.length <= 1024 && !/[\x00-\x08\x0b-\x1f\x7f]/.test(error.message)) return new PostgresDataError(400, code, error.message);
  if (code.startsWith('22') || ['23502', '23503', '23514'].includes(code)) return new PostgresDataError(400, code, 'Revisa los valores y referencias de la operación.');
  return new PostgresDataError(503, 'DATABASE_UNAVAILABLE', 'No se pudo consultar el servidor de datos. Intenta nuevamente.');
}

function compileQuery(input) {
  if (!exact(input, ['table', 'action', 'columns', 'equals', 'order', 'offset', 'limit', 'cardinality', 'values', 'onConflict'])
      || typeof input.table !== 'string' || !Object.hasOwn(POSTGRES_TABLES, input.table)) throw invalid();
  const table = POSTGRES_TABLES[input.table], action = input.action ?? 'select';
  if (!['select', 'insert', 'update', 'delete', 'upsert'].includes(action)) throw invalid();
  const cardinality = input.cardinality ?? 'many';
  if (!['many', 'one', 'maybeOne'].includes(cardinality)) throw invalid();
  const returning = action === 'select' || input.columns != null;
  let selected = input.columns;
  if (selected == null || selected === '*' || Array.isArray(selected) && selected.length === 1 && selected[0] === '*') selected = table.read;
  if (!Array.isArray(selected) || !selected.length || selected.length > table.read.length || new Set(selected).size !== selected.length
      || selected.some(column => !table.read.includes(column))) throw invalid();
  const selectSql = selected.map(identifier).join(',');
  const offset = input.offset ?? 0, limit = input.limit ?? 500;
  if (!Number.isInteger(offset) || offset < 0 || offset >= 20_000 || !Number.isInteger(limit) || limit < 1 || limit > 500 || offset + limit > 20_000) throw invalid();
  const equals = input.equals ?? [], order = input.order ?? [];
  if (!Array.isArray(equals) || equals.length > 8 || !Array.isArray(order) || order.length > 8
      || new Set(equals.map(item => item?.column)).size !== equals.length
      || new Set(order.map(item => item?.column)).size !== order.length) throw invalid();
  for (const item of equals) {
    if (!exact(item, ['column', 'value']) || !table.read.includes(item.column) || !Object.hasOwn(item, 'value')
        || ![null, 'string', 'number', 'boolean'].includes(item.value === null ? null : typeof item.value)
        || typeof item.value === 'number' && !Number.isFinite(item.value)
        || typeof item.value === 'string' && item.value.length > 4096) throw invalid();
  }
  for (const item of order) if (!exact(item, ['column', 'ascending']) || !table.read.includes(item.column) || typeof item.ascending !== 'boolean') throw invalid();
  const values = [], parameter = value => { values.push(value); return '$' + values.length; };
  const where = equals.length ? ' WHERE ' + equals.map(item => item.value === null ? `${identifier(item.column)} IS NULL` : `${identifier(item.column)}=${parameter(item.value)}`).join(' AND ') : '';
  const relation = 'public.' + identifier(input.table);
  let text;
  if (action === 'select') {
    if (Object.hasOwn(input, 'values') || Object.hasOwn(input, 'onConflict')) throw invalid();
    const ordering = order.length ? order : table.key.map(column => ({ column, ascending: true }));
    text = `SELECT ${selectSql} FROM ${relation}${where} ORDER BY ${ordering.map(item => `${identifier(item.column)} ${item.ascending ? 'ASC' : 'DESC'}`).join(',')} LIMIT ${parameter(limit)} OFFSET ${parameter(offset)}`;
  } else {
    const catalogMutation = table.write && baseCatalog.every(column => table.read.includes(column));
    const deletable = catalogMutation || input.table === 'products';
    if (action === 'delete' ? !deletable : !table.write) throw new PostgresDataError(403, '42501', 'Esta operación requiere una rutina autorizada.');
    if (order.length || offset !== 0 || input.limit != null) throw invalid();
    if (['update', 'delete'].includes(action)) {
      const key = input.table === 'user_preferences' ? 'user_id' : 'id';
      if (equals.length !== 1 || equals[0].column !== key || typeof equals[0].value !== 'string' || !equals[0].value) throw invalid();
    } else if (equals.length) throw invalid();
    if (action !== 'delete') {
      if (!plain(input.values) || !Object.keys(input.values).length || Object.keys(input.values).some(key => !table.write.includes(key))) throw invalid();
      if (Object.values(input.values).some(value => value === undefined)) throw invalid();
    } else if (Object.hasOwn(input, 'values')) throw invalid();
    if (input.table === 'sowing_projects' && Object.hasOwn(input.values ?? {}, 'status') && input.values.status !== 'active') throw invalid();
    if (action === 'update' && input.table === 'user_preferences' && Object.hasOwn(input.values, 'user_id')) throw invalid();
    const fields = action === 'delete' ? [] : Object.keys(input.values);
    if (action === 'insert') {
      if (input.table === 'sowing_projects' || input.table === 'project_lots' || input.table === 'user_preferences' || Object.hasOwn(input, 'onConflict')) throw invalid();
      text = `INSERT INTO ${relation} (${fields.map(identifier).join(',')}) VALUES (${fields.map(field => parameter(input.values[field])).join(',')})`;
    } else if (action === 'update') {
      if (Object.hasOwn(input, 'onConflict')) throw invalid();
      text = `UPDATE ${relation} SET ${fields.map(field => `${identifier(field)}=${parameter(input.values[field])}`).join(',')}${where}`;
    } else if (action === 'delete') {
      if (Object.hasOwn(input, 'onConflict')) throw invalid();
      text = `DELETE FROM ${relation}${where}`;
    } else {
      if (input.table !== 'user_preferences' || input.onConflict !== 'user_id' || !Object.hasOwn(input.values, 'user_id') || !Object.hasOwn(input.values, 'theme')) throw invalid();
      text = `INSERT INTO ${relation} ("user_id","theme") VALUES (${parameter(input.values.user_id)},${parameter(input.values.theme)}) ON CONFLICT ("user_id") DO UPDATE SET "theme"=EXCLUDED."theme"`;
    }
    if (returning) text += ' RETURNING ' + selectSql;
  }
  return { text, values, returning, cardinality };
}

function compileRpc(name, args) {
  if (typeof name !== 'string' || !Object.hasOwn(POSTGRES_RPCS, name) || !plain(args)) throw invalid();
  const signature = POSTGRES_RPCS[name];
  if (Object.keys(args).some(key => !signature.some(arg => arg.name === key))
      || signature.some(arg => !arg.optional && !Object.hasOwn(args, arg.name))) throw invalid();
  const values = [], parameters = [];
  for (const arg of signature) if (Object.hasOwn(args, arg.name)) {
    const value = args[arg.name];
    if (value === undefined) throw invalid();
    if (arg.type === 'jsonb') {
      let serialized;
      try { serialized = JSON.stringify(value); } catch { throw invalid(); }
      if (!serialized || Buffer.byteLength(serialized) > 11 * 1024 * 1024) throw invalid();
      values.push(serialized);
    } else {
      if (arg.type.endsWith('[]') && value !== null && (!Array.isArray(value) || value.length > 20_000 || value.some(item => typeof item !== 'string'))) throw invalid();
      if (!arg.type.endsWith('[]') && value !== null && (arg.type === 'integer' ? !Number.isSafeInteger(value)
        : arg.type === 'boolean' ? typeof value !== 'boolean' : typeof value !== 'string' || value.length > 4096)) throw invalid();
      values.push(value);
    }
    parameters.push(`${identifier(arg.name)} => $${values.length}::${arg.type}`);
  }
  return { text: `SELECT public.${identifier(name)}(${parameters.join(',')}) AS data`, values };
}

export function createPostgresData({ pool }) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('POSTGRES_POOL_REQUIRED');
  async function transaction(token, operation) {
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw new PostgresDataError(401, 'AUTH_REQUIRED', 'Inicia sesión para continuar.');
    let client, begun = false, discard = false;
    try {
      client = await pool.connect();
      await client.query('BEGIN'); begun = true;
      await client.query("SELECT set_config('rcfito.session_token',$1,true)", [token]);
      const identity = await client.query('SELECT auth.uid() AS user_id');
      if (!identity.rows[0]?.user_id) throw new PostgresDataError(401, 'AUTH_REQUIRED', 'Tu sesión no es válida o venció. Inicia sesión nuevamente.');
      const data = await operation(client);
      await client.query('COMMIT'); begun = false;
      return normalized(data);
    } catch (error) {
      if (client && begun) try { await client.query('ROLLBACK'); } catch { discard = true; }
      throw safeError(error);
    } finally { if (client) client.release(discard); }
  }
  return {
    async query(token, input) {
      const compiled = compileQuery(input);
      return transaction(token, async client => {
        const result = await client.query(compiled.text, compiled.values);
        if (!compiled.returning) return null;
        if (compiled.cardinality === 'many') return result.rows;
        if (result.rows.length === 1) return result.rows[0];
        if (compiled.cardinality === 'maybeOne' && !result.rows.length) return null;
        throw new PostgresDataError(406, 'PGRST116', 'La operación no produjo un único registro autorizado.');
      });
    },
    async rpc(token, name, args = {}) {
      const compiled = compileRpc(name, args);
      return transaction(token, async client => (await client.query(compiled.text, compiled.values)).rows[0]?.data ?? null);
    },
  };
}
