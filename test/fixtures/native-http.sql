-- Solo QA aislado. El runner destruye el contenedor completo al terminar.
BEGIN;
DO $$ BEGIN IF current_database()<>'rcfito' OR session_user<>'admin' OR current_setting('rcfito.qa',true) IS DISTINCT FROM 'native-isolated'
 THEN RAISE EXCEPTION 'Fixtures HTTP limitados a QA'; END IF; END $$;
ALTER ROLE rcfito_runtime LOGIN PASSWORD 'Native-runtime-fixture-only-2026!';
INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES
 ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01','http-admin@example.invalid','{"display_name":"Admin HTTP ficticio"}'),
 ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02','http-viewer@example.invalid','{"display_name":"Lector HTTP ficticio"}');
UPDATE public.profiles SET role='admin' WHERE id='eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01';
UPDATE public.profiles SET menu_permissions=ARRAY['summary','catalog:agricultural_units','projects','applications','queries','groups','catalog:products'] WHERE id='eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02';
INSERT INTO rcfito_auth.credentials(user_id,password_hash,algorithm)
 SELECT id,rcfito_crypto.crypt('Native-http-fixture-2026!',rcfito_crypto.gen_salt('bf',4)),'bcrypt_legacy'
 FROM auth.users WHERE id IN ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01','eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02');
INSERT INTO public.agricultural_units(id,code,name) VALUES
 ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeee11','NATIVE_HTTP_A','Agrícola A ficticia'),
 ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeee12','NATIVE_HTTP_B','Agrícola B ficticia');
INSERT INTO public.fields(id,agricultural_unit_id,code,name) VALUES
 ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeee13','eeeeeeee-eeee-4eee-8eee-eeeeeeeeee11','NATIVE_HTTP_FIELD','Campo HTTP ficticio');
INSERT INTO public.infrastructure_types(id,code,name) VALUES
 ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeee14','NATIVE_HTTP_INFRA','Infraestructura HTTP ficticia');
INSERT INTO public.user_agricultural_units VALUES ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02','eeeeeeee-eeee-4eee-8eee-eeeeeeeeee11');
COMMIT;
