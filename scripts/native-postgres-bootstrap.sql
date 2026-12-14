-- Migración aditiva de autenticación propia. Aplicar como admin solo en rcfito.
-- La clave del rol runtime se provisiona privadamente después; no existe en este archivo.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL standard_conforming_strings=on;
DO $preflight$
BEGIN
  IF current_database()<>'rcfito' OR session_user<>'admin'
     OR NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=session_user AND rolsuper) THEN
    RAISE EXCEPTION 'Instalación limitada a admin en rcfito';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='rcfito_owner' AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls)
     OR NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='rcfito_authenticated' AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls) THEN
    RAISE EXCEPTION 'Propietario o rol de negocio inesperado';
  END IF;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='rcfito_runtime')
     OR EXISTS(SELECT 1 FROM pg_namespace WHERE nspname IN ('rcfito_auth','rcfito_crypto')) THEN
    RAISE EXCEPTION 'Autenticación nativa preexistente: revisar antes de instalar';
  END IF;
  IF EXISTS(SELECT 1 FROM pg_extension WHERE extname='pgcrypto') THEN
    RAISE EXCEPTION 'pgcrypto preexistente: revisar esquema antes de instalar';
  END IF;
END
$preflight$;
CREATE ROLE rcfito_runtime NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT rcfito_authenticated TO rcfito_runtime;
CREATE SCHEMA rcfito_crypto AUTHORIZATION rcfito_owner;
CREATE EXTENSION pgcrypto WITH SCHEMA rcfito_crypto;
REVOKE ALL ON SCHEMA rcfito_crypto FROM PUBLIC,rcfito_anon,rcfito_authenticated,rcfito_runtime;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA rcfito_crypto FROM PUBLIC,rcfito_anon,rcfito_authenticated,rcfito_runtime;
GRANT USAGE ON SCHEMA rcfito_crypto TO rcfito_owner;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA rcfito_crypto TO rcfito_owner;
SET LOCAL ROLE rcfito_owner;
CREATE SCHEMA rcfito_auth AUTHORIZATION rcfito_owner;
REVOKE ALL ON SCHEMA rcfito_auth FROM PUBLIC,rcfito_anon,rcfito_authenticated,rcfito_runtime;
CREATE TABLE rcfito_auth.credentials(
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  password_hash text NOT NULL CHECK(password_hash ~ '^\$2a\$[0-9]{2}\$[./A-Za-z0-9]{53}$'
    AND substring(password_hash,5,2)::integer BETWEEN 4 AND 16),
  algorithm text NOT NULL CHECK(algorithm IN ('bcrypt_legacy','bcrypt_sha256')),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE rcfito_auth.session_families(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  refresh_expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE TABLE rcfito_auth.sessions(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id uuid NOT NULL REFERENCES rcfito_auth.session_families(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  access_hash bytea NOT NULL UNIQUE CHECK(octet_length(access_hash)=32),
  refresh_hash bytea NOT NULL UNIQUE CHECK(octet_length(refresh_hash)=32),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  access_expires_at timestamptz NOT NULL,
  refresh_expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK(refresh_expires_at>=access_expires_at)
);
CREATE INDEX rcfito_sessions_user ON rcfito_auth.sessions(user_id);
CREATE INDEX rcfito_sessions_expiry ON rcfito_auth.sessions(refresh_expires_at);
REVOKE ALL ON ALL TABLES IN SCHEMA rcfito_auth FROM PUBLIC,rcfito_anon,rcfito_authenticated,rcfito_runtime;
CREATE UNIQUE INDEX rcfito_auth_email_unique ON auth.users(lower(btrim(email))) WHERE email IS NOT NULL;

-- Un GUC de UUID o un claim editable no basta: solo un token opaco vivo resuelve identidad.
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=''
AS $uid$
DECLARE token text;
BEGIN
  IF session_user='rcfito_runtime' THEN
    token:=current_setting('rcfito.session_token',true);
    IF token IS NULL OR token !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
    RETURN (SELECT s.user_id FROM rcfito_auth.sessions s JOIN public.profiles p ON p.id=s.user_id
      JOIN rcfito_auth.session_families f ON f.id=s.family_id AND f.user_id=s.user_id
      WHERE s.access_hash=rcfito_crypto.digest(token,'sha256') AND s.revoked_at IS NULL
        AND f.revoked_at IS NULL AND f.refresh_expires_at>statement_timestamp()
        AND s.access_expires_at>statement_timestamp() AND p.active);
  END IF;
  RETURN (SELECT m.user_id FROM rcfito_identity.login_users m WHERE m.login_name=session_user);
END
$uid$;

CREATE FUNCTION rcfito_auth.issue_session(p_user_id uuid,p_refresh_until timestamptz DEFAULT NULL,p_family_id uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $issue$
DECLARE access_token text:=encode(rcfito_crypto.gen_random_bytes(32),'hex');
  refresh_token text:=encode(rcfito_crypto.gen_random_bytes(32),'hex');
  until_access timestamptz:=clock_timestamp()+interval '1 hour';
  until_refresh timestamptz:=coalesce(p_refresh_until,clock_timestamp()+interval '7 days');
  account_email text; family uuid:=p_family_id;
BEGIN
  SELECT u.email INTO account_email FROM auth.users u JOIN public.profiles p ON p.id=u.id WHERE u.id=p_user_id AND p.active;
  IF NOT FOUND OR until_refresh<=clock_timestamp() THEN RETURN NULL; END IF;
  IF family IS NULL THEN
    INSERT INTO rcfito_auth.session_families(user_id,refresh_expires_at) VALUES(p_user_id,until_refresh) RETURNING id INTO family;
  ELSE
    PERFORM 1 FROM rcfito_auth.session_families WHERE id=family AND user_id=p_user_id
      AND revoked_at IS NULL AND refresh_expires_at>clock_timestamp() FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  until_access:=least(until_access,until_refresh);
  INSERT INTO rcfito_auth.sessions(user_id,family_id,access_hash,refresh_hash,access_expires_at,refresh_expires_at)
    VALUES(p_user_id,family,rcfito_crypto.digest(access_token,'sha256'),rcfito_crypto.digest(refresh_token,'sha256'),until_access,until_refresh);
  RETURN jsonb_build_object('access_token',access_token,'refresh_token',refresh_token,'token_type','bearer',
    'expires_in',greatest(1,floor(extract(epoch FROM until_access-clock_timestamp()))::integer),
    'expires_at',floor(extract(epoch FROM until_access))::bigint,'user',jsonb_build_object('id',p_user_id,'email',account_email));
END
$issue$;

CREATE FUNCTION rcfito_auth.login(p_email text,p_password text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $login$
DECLARE credential rcfito_auth.credentials; hashed_input text;
BEGIN
  IF session_user<>'rcfito_runtime' OR p_email IS NULL OR length(p_email)>320
     OR p_password IS NULL OR length(p_password) NOT BETWEEN 1 AND 256 THEN RETURN NULL; END IF;
  SELECT c.* INTO credential FROM rcfito_auth.credentials c JOIN auth.users u ON u.id=c.user_id
    JOIN public.profiles p ON p.id=u.id WHERE lower(btrim(u.email))=lower(btrim(p_email)) AND p.active;
  IF NOT FOUND THEN
    -- Trabajo bcrypt también para correos desconocidos; la API agrega límites de intento.
    PERFORM rcfito_crypto.crypt(encode(rcfito_crypto.digest(p_password,'sha256'),'hex'),rcfito_crypto.gen_salt('bf',10));
    RETURN NULL;
  END IF;
  hashed_input:=CASE credential.algorithm WHEN 'bcrypt_sha256' THEN encode(rcfito_crypto.digest(p_password,'sha256'),'hex') ELSE p_password END;
  IF rcfito_crypto.crypt(hashed_input,credential.password_hash) IS DISTINCT FROM credential.password_hash THEN RETURN NULL; END IF;
  RETURN rcfito_auth.issue_session(credential.user_id);
END
$login$;

CREATE FUNCTION rcfito_auth.refresh(p_refresh_token text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $refresh$
DECLARE previous rcfito_auth.sessions;
BEGIN
  IF session_user<>'rcfito_runtime' OR p_refresh_token IS NULL OR p_refresh_token !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
  SELECT s.* INTO previous FROM rcfito_auth.sessions s JOIN public.profiles p ON p.id=s.user_id
    JOIN rcfito_auth.session_families f ON f.id=s.family_id AND f.user_id=s.user_id
    WHERE s.refresh_hash=rcfito_crypto.digest(p_refresh_token,'sha256') AND s.revoked_at IS NULL
      AND s.refresh_expires_at>clock_timestamp() AND f.revoked_at IS NULL AND f.refresh_expires_at>clock_timestamp()
      AND p.active FOR UPDATE OF s,f;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE rcfito_auth.sessions SET revoked_at=clock_timestamp() WHERE id=previous.id;
  RETURN rcfito_auth.issue_session(previous.user_id,previous.refresh_expires_at,previous.family_id);
END
$refresh$;

CREATE FUNCTION rcfito_auth.user_info(p_access_token text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=''
AS $user$
BEGIN
  IF session_user<>'rcfito_runtime' OR p_access_token IS NULL OR p_access_token !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
  RETURN (SELECT jsonb_build_object('id',u.id,'email',u.email) FROM rcfito_auth.sessions s JOIN auth.users u ON u.id=s.user_id
    JOIN rcfito_auth.session_families f ON f.id=s.family_id AND f.user_id=s.user_id
    JOIN public.profiles p ON p.id=u.id WHERE s.access_hash=rcfito_crypto.digest(p_access_token,'sha256')
      AND s.revoked_at IS NULL AND f.revoked_at IS NULL AND f.refresh_expires_at>statement_timestamp()
      AND s.access_expires_at>statement_timestamp() AND p.active);
END
$user$;

CREATE FUNCTION rcfito_auth.logout(p_access_token text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $logout$
BEGIN
  IF session_user<>'rcfito_runtime' OR p_access_token IS NULL OR p_access_token !~ '^[0-9a-f]{64}$' THEN RETURN false; END IF;
  UPDATE rcfito_auth.session_families SET revoked_at=coalesce(revoked_at,clock_timestamp())
    WHERE id=(SELECT family_id FROM rcfito_auth.sessions WHERE access_hash=rcfito_crypto.digest(p_access_token,'sha256'));
  RETURN true;
END
$logout$;

CREATE FUNCTION rcfito_auth.create_user(p_access_token text,p_input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $create_user$
DECLARE new_id uuid:=gen_random_uuid(); account_email text; account_name text; account_password text;
  account_role text; unit_ids uuid[]; menus text[]; previous_token text:=current_setting('rcfito.session_token',true);
BEGIN
  IF session_user<>'rcfito_runtime' THEN RAISE EXCEPTION 'Operación no autorizada' USING ERRCODE='42501'; END IF;
  PERFORM set_config('rcfito.session_token',coalesce(p_access_token,''),true);
  PERFORM rcfito_private.require_admin();
  IF jsonb_typeof(p_input) IS DISTINCT FROM 'object' OR EXISTS(SELECT 1 FROM jsonb_object_keys(p_input) k
      WHERE k NOT IN ('email','password','display_name','role','agricultural_unit_ids','menu_permissions')) THEN
    RAISE EXCEPTION 'Solicitud de cuenta inválida' USING ERRCODE='22023';
  END IF;
  account_email:=lower(btrim(p_input->>'email')); account_name:=btrim(p_input->>'display_name');
  account_password:=p_input->>'password'; account_role:=p_input->>'role';
  IF jsonb_typeof(p_input->'email') IS DISTINCT FROM 'string' OR length(account_email) NOT BETWEEN 3 AND 320
     OR account_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
     OR jsonb_typeof(p_input->'display_name') IS DISTINCT FROM 'string' OR length(account_name) NOT BETWEEN 1 AND 200
     OR jsonb_typeof(p_input->'password') IS DISTINCT FROM 'string' OR length(account_password) NOT BETWEEN 12 AND 256
     OR account_role NOT IN ('admin','viewer') OR account_role IS NULL
     OR jsonb_typeof(p_input->'agricultural_unit_ids') IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_input->'agricultural_unit_ids')>500 THEN
    RAISE EXCEPTION 'Revisa nombre, correo, contraseña, rol y agrícolas' USING ERRCODE='22023';
  END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_input->'agricultural_unit_ids') x WHERE jsonb_typeof(x)<>'string') THEN
    RAISE EXCEPTION 'Agrícolas inválidas' USING ERRCODE='22023';
  END IF;
  SELECT coalesce(array_agg(DISTINCT v::uuid),'{}'::uuid[]) INTO unit_ids FROM jsonb_array_elements_text(p_input->'agricultural_unit_ids') v;
  IF p_input ? 'menu_permissions' THEN
    IF jsonb_typeof(p_input->'menu_permissions') IS DISTINCT FROM 'array'
       OR jsonb_array_length(p_input->'menu_permissions')>50
       OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_input->'menu_permissions') x WHERE jsonb_typeof(x)<>'string') THEN
      RAISE EXCEPTION 'Permisos de menú inválidos' USING ERRCODE='22023';
    END IF;
    SELECT coalesce(array_agg(DISTINCT v),'{}'::text[]) INTO menus FROM jsonb_array_elements_text(p_input->'menu_permissions') v;
  ELSE
    menus:=ARRAY['summary','projects','applications','queries','groups','catalog:agricultural_units','catalog:fields','catalog:crops','catalog:varieties','catalog:products','catalog:active_ingredients','catalog:ingredient_classifications','catalog:brands','catalog:product_families','catalog:infrastructure_types','catalog:application_methods'];
  END IF;
  INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES(new_id,account_email,jsonb_build_object('display_name',account_name));
  INSERT INTO rcfito_auth.credentials(user_id,password_hash,algorithm) VALUES(new_id,
    rcfito_crypto.crypt(encode(rcfito_crypto.digest(account_password,'sha256'),'hex'),rcfito_crypto.gen_salt('bf',10)),'bcrypt_sha256');
  PERFORM public.set_user_menu_access(new_id,account_role,true,unit_ids,menus,0);
  PERFORM set_config('rcfito.session_token',coalesce(previous_token,''),true);
  RETURN jsonb_build_object('id',new_id,'email',account_email,'display_name',account_name,'role',account_role);
END
$create_user$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA rcfito_auth FROM PUBLIC,rcfito_anon,rcfito_authenticated,rcfito_runtime;
GRANT USAGE ON SCHEMA rcfito_auth TO rcfito_runtime;
GRANT EXECUTE ON FUNCTION rcfito_auth.login(text,text),rcfito_auth.refresh(text),rcfito_auth.user_info(text),
  rcfito_auth.logout(text),rcfito_auth.create_user(text,jsonb) TO rcfito_runtime;
REVOKE ALL ON FUNCTION auth.uid() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.uid() TO rcfito_anon,rcfito_authenticated;
COMMIT;
