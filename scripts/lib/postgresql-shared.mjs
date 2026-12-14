// Perfil acotado: base nueva rcfito en un clúster compartido, administrado por admin.
// Los roles originales del dump se renombran por OID dentro de la misma transacción.
// No se reescribe el dump, las políticas, los ACL ni los datos de negocio.
export const sharedBootstrapSql = String.raw`
DO $rcfito_preflight$
BEGIN
  IF current_database()<>'rcfito' OR session_user<>'admin'
     OR NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=session_user AND rolsuper) THEN
    RAISE EXCEPTION 'Este perfil requiere admin superusuario y la base nueva rcfito';
  END IF;
  IF current_setting('server_version_num')::integer<170000 OR current_setting('server_encoding')<>'UTF8' THEN
    RAISE EXCEPTION 'Se requiere PostgreSQL 17+ y UTF8';
  END IF;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname IN ('anon','authenticated','rcfito_owner','rcfito_anon','rcfito_authenticated')) THEN
    RAISE EXCEPTION 'Roles preexistentes: no se adopta ni modifica ninguno';
  END IF;
  IF EXISTS(SELECT 1 FROM pg_namespace WHERE nspname IN ('auth','rcfito_private','rcfito_identity'))
     OR EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f','S')) THEN
    RAISE EXCEPTION 'La base rcfito debe estar vacía';
  END IF;
END
$rcfito_preflight$;
CREATE ROLE rcfito_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE anon NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE authenticated NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
ALTER DATABASE rcfito OWNER TO rcfito_owner;
REVOKE ALL ON DATABASE rcfito FROM PUBLIC;
SET LOCAL ROLE rcfito_owner;
DROP SCHEMA public RESTRICT;
CREATE SCHEMA auth AUTHORIZATION rcfito_owner;
REVOKE ALL ON SCHEMA auth FROM PUBLIC,anon,authenticated;
CREATE TABLE auth.users(id uuid PRIMARY KEY,email text,raw_user_meta_data jsonb NOT NULL DEFAULT '{}'::jsonb);
REVOKE ALL ON auth.users FROM PUBLIC,anon,authenticated;
CREATE SCHEMA rcfito_identity AUTHORIZATION rcfito_owner;
REVOKE ALL ON SCHEMA rcfito_identity FROM PUBLIC,anon,authenticated;
CREATE TABLE rcfito_identity.login_users(login_name name PRIMARY KEY,user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE RESTRICT);
REVOKE ALL ON rcfito_identity.login_users FROM PUBLIC,anon,authenticated;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path=''
AS $rcfito_uid$
  SELECT m.user_id FROM rcfito_identity.login_users m WHERE m.login_name=session_user
$rcfito_uid$;
REVOKE ALL ON FUNCTION auth.uid() FROM PUBLIC,anon,authenticated;
GRANT USAGE ON SCHEMA auth TO anon,authenticated;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon,authenticated;
`;

export const sharedFinishSql = String.raw`
RESET ROLE;
ALTER ROLE anon RENAME TO rcfito_anon;
ALTER ROLE authenticated RENAME TO rcfito_authenticated;
GRANT CONNECT ON DATABASE rcfito TO rcfito_authenticated;
ALTER DATABASE rcfito CONNECTION LIMIT -1;
`;

// Solo definiciones de código, obtenidas del catálogo del mismo snapshot.
export const ownerFunctionsQuery = String.raw`SELECT coalesce(jsonb_agg(jsonb_build_object(
  'name',p.proname,'definition',pg_get_functiondef(p.oid)) ORDER BY p.proname),'[]')
FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
WHERE n.nspname IN ('public','rcfito_private') AND p.prosrc ~ '\m(anon|authenticated|postgres|supabase_admin)\M';`;

export function sharedOwnerFunctions(definitions) {
  const expected = ['guard_lot_correction','lot_correction_allows'];
  if (definitions.length!==2 || definitions.some((row,i)=>row.name!==expected[i])) {
    throw new Error('Cambió el conjunto de funciones dependientes de roles: revisar portabilidad.');
  }
  return definitions.map(({name,definition})=>{
    if (!definition.startsWith(`CREATE OR REPLACE FUNCTION rcfito_private.${name}(`)
        || definition.split("current_user<>'postgres'").length!==2) {
      throw new Error('Definición de guarda inesperada: no se adapta automáticamente.');
    }
    return definition.replace("current_user<>'postgres'","current_user<>'rcfito_owner'").trimEnd().replace(/;?$/, ';');
  }).join('\n');
}

// Consulta exclusivamente metadatos; normaliza nombres para comparar origen/destino.
export const policiesQuery = String.raw`SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY schemaname,tablename,policyname),'[]') FROM (
  SELECT schemaname,tablename,policyname,permissive,cmd,qual,with_check,
    ARRAY(SELECT CASE x WHEN 'rcfito_authenticated' THEN 'authenticated' WHEN 'rcfito_anon' THEN 'anon' ELSE x END
      FROM unnest(roles::text[]) x ORDER BY 1) AS roles
  FROM pg_policies WHERE schemaname IN ('public','rcfito_private')
) p;`;

export function normalizeSharedAcl(acl) {
  return acl.trim().split(/\r?\n/).map(line=>line
    .replace(/ TO rcfito_authenticated(?=;| WITH GRANT OPTION;)/,' TO authenticated')
    .replace(/ TO rcfito_anon(?=;| WITH GRANT OPTION;)/,' TO anon')).sort().join('\n');
}

// Archivo de QA estático del repositorio; nunca ejecutar fixtures sobre el destino real.
export function sharedCheckSql(sql) {
  return sql.replaceAll("rolname='postgres' AND rolsuper", "rolname='admin' AND rolsuper")
    .replaceAll('GRANT authenticated TO','GRANT rcfito_authenticated TO')
    .replaceAll('SET ROLE authenticated;', 'SET ROLE rcfito_authenticated;')
    .replaceAll('SET SESSION AUTHORIZATION anon;', 'SET SESSION AUTHORIZATION rcfito_anon;');
}
