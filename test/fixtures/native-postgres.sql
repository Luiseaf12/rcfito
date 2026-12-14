-- Exclusivo del contenedor efímero de native-postgres-test.mjs. Nunca operación.
-- El runner debe fijar rcfito.qa=native-isolated en esta misma conexión.
BEGIN;
DO $$ BEGIN
  IF current_database()<>'rcfito' OR session_user<>'admin'
     OR current_setting('rcfito.qa',true) IS DISTINCT FROM 'native-isolated' THEN
    RAISE EXCEPTION 'Fixtures limitados al ensayo nativo aislado';
  END IF;
END $$;
CREATE FUNCTION pg_temp.assert_true(value boolean,description text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF value IS DISTINCT FROM true THEN RAISE EXCEPTION 'FAIL: %',description; END IF;
  RAISE NOTICE 'PASS: %',description;
END $$;
CREATE FUNCTION pg_temp.expect_error(statement text,expected_state text,description text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE statement;
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE<>expected_state THEN RAISE EXCEPTION 'FAIL: %; estado inesperado %',description,SQLSTATE; END IF;
    RAISE NOTICE 'PASS: %',description;
    RETURN;
  END;
  RAISE EXCEPTION 'FAIL: %; la operación debía rechazarse',description;
END $$;
DO $$ BEGIN EXECUTE format('GRANT USAGE ON SCHEMA %I TO rcfito_runtime',(SELECT nspname FROM pg_namespace WHERE oid=pg_my_temp_schema())); END $$;
CREATE ROLE rcfito_qa_native_legacy LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
GRANT rcfito_authenticated TO rcfito_qa_native_legacy;
DO $$ BEGIN EXECUTE format('GRANT USAGE ON SCHEMA %I TO rcfito_qa_native_legacy',(SELECT nspname FROM pg_namespace WHERE oid=pg_my_temp_schema())); END $$;

INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES
 ('ffffffff-ffff-4000-8000-000000000901','native-admin@example.invalid','{"display_name":"Administrador nativo ficticio"}'),
 ('ffffffff-ffff-4000-8000-000000000902','native-viewer@example.invalid','{"display_name":"Lector nativo ficticio"}'),
 ('ffffffff-ffff-4000-8000-000000000903','native-inactive@example.invalid','{"display_name":"Cuenta ficticia desactivada"}');
UPDATE public.profiles SET role='admin' WHERE id='ffffffff-ffff-4000-8000-000000000901';
UPDATE public.profiles SET menu_permissions=ARRAY['summary','catalog:agricultural_units']
  WHERE id IN ('ffffffff-ffff-4000-8000-000000000902','ffffffff-ffff-4000-8000-000000000903');
INSERT INTO rcfito_auth.credentials(user_id,password_hash,algorithm)
 SELECT id,rcfito_crypto.crypt('Native-fixture-password-2026!',rcfito_crypto.gen_salt('bf',4)),'bcrypt_legacy'
 FROM auth.users WHERE id IN ('ffffffff-ffff-4000-8000-000000000901','ffffffff-ffff-4000-8000-000000000902','ffffffff-ffff-4000-8000-000000000903');
INSERT INTO public.agricultural_units(id,code,name) VALUES
 ('ffffffff-ffff-4000-8000-000000000911','RCF_NATIVE_QA_A','Agrícola nativa ficticia A'),
 ('ffffffff-ffff-4000-8000-000000000912','RCF_NATIVE_QA_B','Agrícola nativa ficticia B');
INSERT INTO public.fields(id,agricultural_unit_id,code,name) VALUES
 ('ffffffff-ffff-4000-8000-000000000913','ffffffff-ffff-4000-8000-000000000911','RCF_NATIVE_QA_FIELD','Campo nativo ficticio');
INSERT INTO public.infrastructure_types(id,code,name) VALUES
 ('ffffffff-ffff-4000-8000-000000000914','RCF_NATIVE_QA_INFRA','Infraestructura ficticia');
INSERT INTO public.user_agricultural_units(user_id,agricultural_unit_id) VALUES
 ('ffffffff-ffff-4000-8000-000000000902','ffffffff-ffff-4000-8000-000000000911'),
 ('ffffffff-ffff-4000-8000-000000000903','ffffffff-ffff-4000-8000-000000000911');
INSERT INTO rcfito_identity.login_users(login_name,user_id) VALUES
 ('rcfito_qa_native_legacy','ffffffff-ffff-4000-8000-000000000902');

SET SESSION AUTHORIZATION rcfito_runtime;
DO $$ DECLARE admin_session jsonb; viewer_session jsonb; inactive_session jsonb; BEGIN
  PERFORM pg_temp.assert_true(auth.uid() IS NULL,'runtime sin token no tiene identidad');
  PERFORM pg_temp.assert_true((SELECT count(*)=0 FROM public.agricultural_units),'runtime sin token no consulta negocio');
  PERFORM pg_temp.expect_error('SELECT * FROM rcfito_auth.credentials','42501','runtime no consulta hashes');
  PERFORM pg_temp.expect_error('SELECT * FROM rcfito_auth.sessions','42501','runtime no consulta sesiones privadas');
  PERFORM pg_temp.expect_error('SELECT * FROM rcfito_auth.session_families','42501','runtime no consulta familias privadas');
  PERFORM pg_temp.expect_error('SELECT * FROM rcfito_identity.login_users','42501','runtime no consulta mapa SQL privado');
  PERFORM pg_temp.expect_error('SELECT * FROM auth.users','42501','runtime no consulta identidades privadas');
  PERFORM pg_temp.expect_error($q$SELECT rcfito_auth.issue_session('ffffffff-ffff-4000-8000-000000000901')$q$,'42501','runtime no emite sesiones arbitrarias');
  admin_session:=rcfito_auth.login(' NATIVE-ADMIN@example.invalid ','Native-fixture-password-2026!');
  viewer_session:=rcfito_auth.login('native-viewer@example.invalid','Native-fixture-password-2026!');
  inactive_session:=rcfito_auth.login('native-inactive@example.invalid','Native-fixture-password-2026!');
  PERFORM pg_temp.assert_true(admin_session->'user'->>'id'='ffffffff-ffff-4000-8000-000000000901','login bcrypt heredado conserva UUID');
  PERFORM pg_temp.assert_true(admin_session->>'access_token' ~ '^[0-9a-f]{64}$'
    AND admin_session->>'refresh_token' ~ '^[0-9a-f]{64}$'
    AND admin_session->>'access_token'<>admin_session->>'refresh_token','tokens opacos independientes de 256 bits');
  PERFORM pg_temp.assert_true((admin_session->>'expires_in')::integer BETWEEN 1 AND 3600
    AND (admin_session->>'expires_at')::bigint>extract(epoch FROM clock_timestamp()),'sesión tiene vencimiento acotado');
  PERFORM pg_temp.assert_true(rcfito_auth.login('native-admin@example.invalid','incorrecta') IS NULL,'contraseña equivocada rechazada');
  PERFORM pg_temp.assert_true(rcfito_auth.login('native-missing@example.invalid','incorrecta') IS NULL,'correo desconocido da el mismo resultado genérico');
  PERFORM set_config('qa.native.admin',admin_session::text,true);
  PERFORM set_config('qa.native.viewer',viewer_session::text,true);
  PERFORM set_config('qa.native.inactive',inactive_session::text,true);
END $$;
RESET SESSION AUTHORIZATION;
UPDATE public.profiles SET active=false WHERE id='ffffffff-ffff-4000-8000-000000000903';
DO $$ BEGIN
  PERFORM pg_temp.assert_true((SELECT bool_and(octet_length(access_hash)=32 AND octet_length(refresh_hash)=32
    AND refresh_expires_at-created_at<=interval '7 days 1 second') FROM rcfito_auth.sessions
    WHERE user_id IN ('ffffffff-ffff-4000-8000-000000000901','ffffffff-ffff-4000-8000-000000000902','ffffffff-ffff-4000-8000-000000000903')),
    'solo hashes de sesión se almacenan y renovación vence en siete días');
END $$;

SET SESSION AUTHORIZATION rcfito_runtime;
DO $$ DECLARE admin_session jsonb:=current_setting('qa.native.admin')::jsonb;
  viewer_session jsonb:=current_setting('qa.native.viewer')::jsonb;
  inactive_session jsonb:=current_setting('qa.native.inactive')::jsonb;
BEGIN
  PERFORM set_config('rcfito.session_token',inactive_session->>'access_token',true);
  PERFORM pg_temp.assert_true(auth.uid() IS NULL AND rcfito_auth.user_info(inactive_session->>'access_token') IS NULL,'desactivar perfil invalida acceso ya emitido');
  PERFORM pg_temp.assert_true(rcfito_auth.login('native-inactive@example.invalid','Native-fixture-password-2026!') IS NULL
    AND rcfito_auth.refresh(inactive_session->>'refresh_token') IS NULL,'cuenta desactivada no inicia ni renueva sesión');
  PERFORM set_config('rcfito.session_token','ffffffff-ffff-4000-8000-000000000901',true);
  PERFORM set_config('rcfito.user_id','ffffffff-ffff-4000-8000-000000000901',true);
  PERFORM set_config('request.jwt.claim.sub','ffffffff-ffff-4000-8000-000000000901',true);
  PERFORM pg_temp.assert_true(auth.uid() IS NULL,'UUID y claims falsificados no conceden identidad');
  PERFORM set_config('rcfito.session_token',repeat('f',64),true);
  PERFORM pg_temp.assert_true(auth.uid() IS NULL,'token inexistente no concede identidad');
  PERFORM set_config('rcfito.session_token',admin_session->>'refresh_token',true);
  PERFORM pg_temp.assert_true(auth.uid() IS NULL,'token de renovación no sirve como acceso');
  PERFORM set_config('rcfito.session_token',viewer_session->>'access_token',true);
  PERFORM pg_temp.assert_true(auth.uid()='ffffffff-ffff-4000-8000-000000000902'::uuid AND NOT rcfito_private.is_admin(),'lector conserva identidad y rol pese a claim falso');
  PERFORM pg_temp.assert_true((SELECT count(*)=1 AND min(id::text)='ffffffff-ffff-4000-8000-000000000911' FROM public.agricultural_units),'RLS lector conserva agrícola asignada');
  PERFORM pg_temp.assert_true(NOT rcfito_private.has_menu('users'),'lector no recibe menú administrativo');
  PERFORM pg_temp.expect_error($q$INSERT INTO public.agricultural_units(code,name) VALUES('RCF_NATIVE_QA_BAD','Escritura no autorizada')$q$,'42501','lector no escribe catálogos');
  PERFORM pg_temp.expect_error($q$SELECT rcfito_auth.create_user(current_setting('qa.native.viewer')::jsonb->>'access_token','{}')$q$,'42501','lector no crea cuentas');
  PERFORM set_config('rcfito.session_token',admin_session->>'access_token',true);
  PERFORM pg_temp.assert_true(rcfito_private.is_admin() AND (SELECT count(*)>=2 FROM public.agricultural_units),'administrador conserva consulta global');
  INSERT INTO public.agricultural_units(code,name) VALUES('RCF_NATIVE_QA_C','Alta ficticia autorizada');
  PERFORM pg_temp.assert_true(EXISTS(SELECT 1 FROM public.agricultural_units WHERE code='RCF_NATIVE_QA_C'),'administrador conserva escritura');
END $$;

-- El login SQL previo conserva su mapa; un token válido ajeno no lo suplanta.
RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION rcfito_qa_native_legacy;
DO $$ BEGIN
  PERFORM set_config('rcfito.session_token',current_setting('qa.native.admin')::jsonb->>'access_token',true);
  PERFORM pg_temp.assert_true(auth.uid()='ffffffff-ffff-4000-8000-000000000902'::uuid AND NOT rcfito_private.is_admin(),'login SQL heredado conserva mapa aunque reciba token administrativo');
  PERFORM pg_temp.assert_true((SELECT count(*)=1 FROM public.agricultural_units),'RLS de login SQL heredado conserva asignación');
END $$;

RESET SESSION AUTHORIZATION;
DO $$ BEGIN
  PERFORM set_config('qa.native.counts',jsonb_build_object('users',(SELECT count(*) FROM auth.users),
    'credentials',(SELECT count(*) FROM rcfito_auth.credentials),'profiles',(SELECT count(*) FROM public.profiles))::text,true);
END $$;
SET SESSION AUTHORIZATION rcfito_runtime;
DO $$ BEGIN
  PERFORM set_config('rcfito.session_token',current_setting('qa.native.admin')::jsonb->>'access_token',true);
  PERFORM pg_temp.expect_error($q$SELECT rcfito_auth.create_user(current_setting('qa.native.admin')::jsonb->>'access_token',
    '{"email":"native-atomic-reject@example.invalid","password":"Fictitious-password-2026!","display_name":"Alta inválida ficticia","role":"viewer","agricultural_unit_ids":[],"menu_permissions":["not-a-menu"]}')$q$,
    'P0001','alta con asignación inválida se rechaza atómicamente');
END $$;
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
  PERFORM pg_temp.assert_true(jsonb_build_object('users',(SELECT count(*) FROM auth.users),
    'credentials',(SELECT count(*) FROM rcfito_auth.credentials),'profiles',(SELECT count(*) FROM public.profiles))=current_setting('qa.native.counts')::jsonb,
    'alta fallida no deja usuario, credencial ni perfil parcial');
END $$;
SET SESSION AUTHORIZATION rcfito_runtime;
DO $$ DECLARE account jsonb; admin_account jsonb; long_password text:=repeat('A',190)||'Suffix-one-2026!'; new_session jsonb;
BEGIN
  PERFORM set_config('rcfito.session_token',current_setting('qa.native.admin')::jsonb->>'access_token',true);
  account:=rcfito_auth.create_user(current_setting('qa.native.admin')::jsonb->>'access_token',jsonb_build_object(
    'email','native-created@example.invalid','password',long_password,'display_name','Cuenta nativa ficticia','role','viewer',
    'agricultural_unit_ids',jsonb_build_array('ffffffff-ffff-4000-8000-000000000911'),
    'menu_permissions',jsonb_build_array('summary','catalog:agricultural_units')));
  PERFORM pg_temp.assert_true(account->>'role'='viewer' AND account->>'email'='native-created@example.invalid','administrador crea cuenta con rol lector');
  PERFORM set_config('qa.native.created',account::text,true);
  new_session:=rcfito_auth.login('native-created@example.invalid',long_password);
  PERFORM pg_temp.assert_true(new_session->'user'->>'id'=account->>'id','contraseña nueva de más de 200 caracteres inicia sesión');
  PERFORM pg_temp.assert_true(rcfito_auth.login('native-created@example.invalid',repeat('A',190)||'Suffix-two-2026!') IS NULL,'cambiar sufijo posterior a 72 bytes invalida contraseña larga');
  PERFORM set_config('rcfito.session_token',new_session->>'access_token',true);
  PERFORM pg_temp.assert_true((SELECT count(*)=1 FROM public.agricultural_units) AND NOT rcfito_private.has_menu('users'),
    'cuenta nueva conserva RLS y menús asignados');
  PERFORM set_config('rcfito.session_token',current_setting('qa.native.admin')::jsonb->>'access_token',true);
  admin_account:=rcfito_auth.create_user(current_setting('qa.native.admin')::jsonb->>'access_token',jsonb_build_object(
    'email','native-created-admin@example.invalid','password','New-native-admin-password-2026!','display_name','Admin nuevo ficticio',
    'role','admin','agricultural_unit_ids','[]'::jsonb,'menu_permissions','[]'::jsonb));
  new_session:=rcfito_auth.login('native-created-admin@example.invalid','New-native-admin-password-2026!');
  PERFORM set_config('rcfito.session_token',new_session->>'access_token',true);
  PERFORM pg_temp.assert_true(admin_account->>'role'='admin' AND rcfito_private.is_admin() AND rcfito_private.has_menu('users'),
    'alta administrativa conserva reglas y menú completo de administración');
END $$;
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
  PERFORM pg_temp.assert_true((SELECT algorithm='bcrypt_sha256' FROM rcfito_auth.credentials
    WHERE user_id=(current_setting('qa.native.created')::jsonb->>'id')::uuid),'alta nueva usa algoritmo sin truncamiento');
END $$;

-- Corrección por RPC ejecutada bajo runtime conserva ambas guardas del propietario.
SET SESSION AUTHORIZATION rcfito_runtime;
DO $$ DECLARE project_id uuid; lot_id uuid; cid uuid:='ffffffff-ffff-4000-8000-000000000915'; BEGIN
  PERFORM set_config('rcfito.session_token',current_setting('qa.native.admin')::jsonb->>'access_token',true);
  project_id:=public.create_sowing_project('{"agricultural_unit_id":"ffffffff-ffff-4000-8000-000000000911","name":"Proyecto nativo ficticio","season":"QA"}');
  lot_id:=public.create_project_lot(jsonb_build_object('project_id',project_id,'field_id','ffffffff-ffff-4000-8000-000000000913',
    'code','NATIVE-QA','name','Malla nativa ficticia','area_ha',5,'infrastructure_type_id','ffffffff-ffff-4000-8000-000000000914'));
  PERFORM public.correct_project_lot(jsonb_build_object('id',cid,'lot_id',lot_id,'expected_version',0,'name','Malla nativa corregida','reason','Corrección nativa ficticia'));
  PERFORM pg_temp.assert_true(EXISTS(SELECT 1 FROM public.project_lots WHERE id=lot_id AND name='Malla nativa corregida' AND correction_version=1)
    AND EXISTS(SELECT 1 FROM public.lot_corrections WHERE id=cid),'runtime conserva corrección RPC y auditoría');
  PERFORM set_config('rcfito.lot_correction',cid::text,true);
  PERFORM pg_temp.assert_true(NOT rcfito_private.lot_correction_allows('project_lots','{}','{}'),'GUC de corrección falsificado no eleva runtime');
  PERFORM pg_temp.expect_error(format('UPDATE public.project_lots SET correction_version=2 WHERE id=%L::uuid',lot_id),
    'P0001','versión de corrección solo cambia por RPC');
END $$;

-- Renovar rota ambos tokens e invalida el par anterior, sin extender la vida máxima.
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
  PERFORM set_config('qa.native.refresh_until',(SELECT refresh_expires_at::text FROM rcfito_auth.sessions
    WHERE access_hash=rcfito_crypto.digest(current_setting('qa.native.viewer')::jsonb->>'access_token','sha256')),true);
END $$;
SET SESSION AUTHORIZATION rcfito_runtime;
DO $$ DECLARE previous jsonb:=current_setting('qa.native.viewer')::jsonb; next_session jsonb; BEGIN
  PERFORM set_config('qa.native.independent',rcfito_auth.login('native-viewer@example.invalid','Native-fixture-password-2026!')::text,true);
  next_session:=rcfito_auth.refresh(previous->>'refresh_token');
  PERFORM pg_temp.assert_true(next_session->'user'->>'id'='ffffffff-ffff-4000-8000-000000000902'
    AND next_session->>'access_token'<>previous->>'access_token' AND next_session->>'refresh_token'<>previous->>'refresh_token',
    'refresh rota el par y conserva identidad');
  PERFORM pg_temp.assert_true(rcfito_auth.user_info(previous->>'access_token') IS NULL AND rcfito_auth.refresh(previous->>'refresh_token') IS NULL,
    'par previo queda revocado y refresh no se reutiliza');
  PERFORM set_config('rcfito.session_token',previous->>'access_token',true);
  PERFORM pg_temp.assert_true(auth.uid() IS NULL AND (SELECT count(*)=0 FROM public.agricultural_units),'RLS rechaza token revocado aunque identidad previa era válida');
  PERFORM set_config('rcfito.session_token',next_session->>'access_token',true);
  PERFORM pg_temp.assert_true(auth.uid()='ffffffff-ffff-4000-8000-000000000902'::uuid,'token renovado resuelve identidad');
  PERFORM set_config('qa.native.renewed',next_session::text,true);
END $$;
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
  PERFORM pg_temp.assert_true((SELECT refresh_expires_at=current_setting('qa.native.refresh_until')::timestamptz FROM rcfito_auth.sessions
    WHERE access_hash=rcfito_crypto.digest(current_setting('qa.native.renewed')::jsonb->>'access_token','sha256')),
    'rotación no prolonga el vencimiento máximo de siete días');
END $$;
SET SESSION AUTHORIZATION rcfito_runtime;
DO $$ DECLARE renewed jsonb:=current_setting('qa.native.renewed')::jsonb; BEGIN
  PERFORM pg_temp.assert_true(rcfito_auth.logout(current_setting('qa.native.viewer')::jsonb->>'access_token'),'logout con token previo confirma revocación de familia');
  PERFORM pg_temp.assert_true(rcfito_auth.user_info(renewed->>'access_token') IS NULL
    AND rcfito_auth.refresh(renewed->>'refresh_token') IS NULL,'logout con token previo invalida acceso y renovación hijos');
  PERFORM pg_temp.assert_true(auth.uid() IS NULL,'logout invalida identidad RLS dentro de la misma conexión');
  PERFORM pg_temp.assert_true(rcfito_auth.user_info(current_setting('qa.native.independent')::jsonb->>'access_token') IS NOT NULL,
    'logout de familia no revoca otra sesión independiente del mismo usuario');
  PERFORM set_config('qa.native.expired',rcfito_auth.login('native-viewer@example.invalid','Native-fixture-password-2026!')::text,true);
END $$;
RESET SESSION AUTHORIZATION;
UPDATE rcfito_auth.sessions SET access_expires_at=clock_timestamp()-interval '2 hours',refresh_expires_at=clock_timestamp()-interval '1 hour'
 WHERE access_hash=rcfito_crypto.digest(current_setting('qa.native.expired')::jsonb->>'access_token','sha256');
SET SESSION AUTHORIZATION rcfito_runtime;
DO $$ DECLARE expired jsonb:=current_setting('qa.native.expired')::jsonb; BEGIN
  PERFORM set_config('rcfito.session_token',expired->>'access_token',true);
  PERFORM pg_temp.assert_true(auth.uid() IS NULL AND rcfito_auth.user_info(expired->>'access_token') IS NULL
    AND rcfito_auth.refresh(expired->>'refresh_token') IS NULL,'vencimiento invalida acceso, identidad y renovación');
END $$;
RESET SESSION AUTHORIZATION;
ROLLBACK;
