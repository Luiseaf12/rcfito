#!/usr/bin/env python3
"""Consulta una cuenta nativa; --apply cambia su contraseña desde una TTY privada.

Solo postgres-server/rcfito, como admin. No admite contraseñas por argumentos,
entorno o archivos. La contraseña nunca se envía a PostgreSQL: solo su verificador.
"""
import argparse
import base64
import getpass
import hashlib
import importlib
import json
import os
import re
import subprocess
import sys
import uuid
import warnings


class PasswordOperationError(Exception):
    pass


class PrivateArgumentParser(argparse.ArgumentParser):
    def error(self, _message):
        self.exit(2, 'Argumentos no válidos. Usa --email CORREO y opcionalmente --apply.\n')


GUARD = """DO $guard$
BEGIN
 IF current_database()<>'rcfito' OR session_user<>'admin'
    OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=session_user AND rolsuper)
    OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname='rcfito_auth') THEN
  RAISE EXCEPTION 'Destino u operador no autorizado';
 END IF;
END $guard$;
"""

PRIVACY = """SET LOCAL log_statement='none';
SET LOCAL log_duration=off;
SET LOCAL log_min_duration_statement=-1;
SET LOCAL log_min_duration_sample=-1;
SET LOCAL log_min_error_statement='panic';
SET LOCAL log_parameter_max_length=0;
SET LOCAL log_parameter_max_length_on_error=0;
SET LOCAL pgaudit.log='none';
SET LOCAL pgaudit.role='';
SET LOCAL pgaudit.log_parameter=off;
DO $privacy$
BEGIN
 IF current_setting('log_statement')<>'none'
    OR current_setting('log_duration')<>'off'
    OR current_setting('log_min_duration_statement')<>'-1'
    OR current_setting('log_min_duration_sample')<>'-1'
    OR current_setting('log_min_error_statement')<>'panic'
    OR current_setting('log_parameter_max_length')<>'0'
    OR current_setting('log_parameter_max_length_on_error')<>'0'
    OR coalesce(current_setting('pgaudit.log',true),'none') NOT IN ('none','')
    OR coalesce(current_setting('pgaudit.role',true),'')<>''
    OR coalesce(current_setting('pgaudit.log_parameter',true),'off')<>'off' THEN
  RAISE EXCEPTION 'No se confirmó la privacidad de esta sesión';
 END IF;
END $privacy$;
"""


def normalized_email(value):
    if not isinstance(value, str):
        raise PasswordOperationError('Correo no válido.')
    value = value.strip().lower()
    if (len(value) > 320 or re.fullmatch(r'[^\s@]+@[^\s@]+\.[^\s@]+', value) is None
            or any(ord(character) < 32 or ord(character) == 127 for character in value)):
        raise PasswordOperationError('Correo no válido.')
    return value


def valid_password(value):
    try:
        valid = (isinstance(value, str) and 12 <= len(value) <= 256
                 and len(value.encode('utf-16-le')) // 2 <= 256 and '\x00' not in value)
    except UnicodeError:
        valid = False
    if not valid:
        raise PasswordOperationError('Usa de 12 a 256 caracteres; no se admiten caracteres nulos.')
    return value


def crypt_backend():
    try:
        with warnings.catch_warnings():
            warnings.simplefilter('ignore', DeprecationWarning)
            module = importlib.import_module('crypt')
        if module.METHOD_BLOWFISH not in module.methods:
            raise ValueError()
        return module
    except Exception:
        raise PasswordOperationError('Este servidor requiere Python 3.12 con crypt/BLOWFISH.') from None


def make_verifier(password, crypt_module=None):
    valid_password(password)
    module = crypt_module if crypt_module is not None else crypt_backend()
    try:
        digest = hashlib.sha256(password.encode('utf8')).hexdigest()
        salt = module.mksalt(module.METHOD_BLOWFISH, rounds=1024)
        raw = module.crypt(digest, salt)
        if not isinstance(raw, str) or re.fullmatch(r'\$2[ab]\$10\$[./A-Za-z0-9]{53}', raw) is None:
            raise ValueError()
        # La entrada bcrypt es siempre hexadecimal ASCII; $2a y $2b coinciden.
        verifier = '$2a$' + raw[4:]
        if module.crypt(digest, verifier) != verifier:
            raise ValueError()
        return verifier
    except Exception:
        raise PasswordOperationError('No se pudo confirmar el verificador; no se cambió la cuenta.') from None


def build_lookup_sql(email):
    encoded = base64.b64encode(normalized_email(email).encode('utf8')).decode('ascii')
    return ("BEGIN READ ONLY;\nSET LOCAL search_path=pg_catalog;\n"
            "SET LOCAL lock_timeout='5s';\nSET LOCAL statement_timeout='20s';\n" + GUARD +
            "SELECT jsonb_build_object('id',u.id,'email',u.email,'role',p.role,'active',p.active)\n"
            "FROM auth.users u JOIN public.profiles p ON p.id=u.id\n"
            "JOIN rcfito_auth.credentials c ON c.user_id=u.id\n"
            # base64 ASCII solo contiene A-Z/a-z/0-9/+/=: no puede cerrar el literal SQL.
            "WHERE lower(btrim(u.email))=convert_from(decode('" + encoded +
            "','base64'),'UTF8');\nCOMMIT;\n")


def build_apply_sql(target, verifier):
    try:
        expected_id = str(uuid.UUID(target['id']))
        email = normalized_email(target['email'])
        if re.fullmatch(r'\$2a\$10\$[./A-Za-z0-9]{53}', verifier) is None:
            raise ValueError()
    except Exception:
        raise PasswordOperationError('Identidad o verificador no válidos; operación cancelada.') from None
    encoded = base64.b64encode(email.encode('utf8')).decode('ascii')
    return ("BEGIN;\nSET LOCAL search_path=pg_catalog;\n"
            "SET LOCAL lock_timeout='5s';\nSET LOCAL statement_timeout='20s';\n" + GUARD + PRIVACY +
            "CREATE TEMP TABLE rcfito_password_input(email_b64 text,expected_id uuid,verifier text) ON COMMIT DROP;\n"
            "CREATE TEMP TABLE rcfito_password_result(value jsonb) ON COMMIT DROP;\n"
            "COPY pg_temp.rcfito_password_input FROM STDIN;\n" +
            encoded + '\t' + expected_id + '\t' + verifier + "\n\\.\n" +
            "LOCK TABLE rcfito_auth.credentials IN ACCESS EXCLUSIVE MODE;\n" +
            """DO $change$
DECLARE input pg_temp.rcfito_password_input; account auth.users; profile public.profiles;
 old_account jsonb; old_profile jsonb; old_assignments jsonb;
 changed integer; family_count integer; session_count integer;
BEGIN
 SELECT * INTO STRICT input FROM pg_temp.rcfito_password_input;
 SELECT * INTO STRICT account FROM auth.users u WHERE u.id=input.expected_id
  AND lower(btrim(u.email))=convert_from(decode(input.email_b64,'base64'),'UTF8') FOR UPDATE;
 SELECT * INTO STRICT profile FROM public.profiles p WHERE p.id=account.id FOR UPDATE;
 PERFORM 1 FROM rcfito_auth.credentials c WHERE c.user_id=account.id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'La cuenta cambió; operación cancelada'; END IF;
 PERFORM 1 FROM public.user_agricultural_units a WHERE a.user_id=account.id
  ORDER BY a.agricultural_unit_id FOR UPDATE;
 old_account:=to_jsonb(account); old_profile:=to_jsonb(profile);
 SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.agricultural_unit_id),'[]'::jsonb)
  INTO old_assignments FROM public.user_agricultural_units a WHERE a.user_id=account.id;
 -- Mismo orden de rowmarks que refresh: sesiones y familias juntas.
 PERFORM s.id FROM rcfito_auth.sessions s JOIN rcfito_auth.session_families f
  ON f.id=s.family_id AND f.user_id=s.user_id WHERE s.user_id=account.id
  ORDER BY s.id FOR UPDATE OF s,f;
 PERFORM 1 FROM rcfito_auth.session_families f WHERE f.user_id=account.id ORDER BY f.id FOR UPDATE;
 UPDATE rcfito_auth.credentials SET password_hash=input.verifier,algorithm='bcrypt_sha256',
  updated_at=clock_timestamp() WHERE user_id=account.id;
 GET DIAGNOSTICS changed=ROW_COUNT;
 IF changed<>1 THEN RAISE EXCEPTION 'No se confirmó una sola credencial'; END IF;
 UPDATE rcfito_auth.session_families SET revoked_at=clock_timestamp()
  WHERE user_id=account.id AND revoked_at IS NULL;
 GET DIAGNOSTICS family_count=ROW_COUNT;
 UPDATE rcfito_auth.sessions SET revoked_at=clock_timestamp()
  WHERE user_id=account.id AND revoked_at IS NULL;
 GET DIAGNOSTICS session_count=ROW_COUNT;
 IF (SELECT to_jsonb(u) FROM auth.users u WHERE id=account.id) IS DISTINCT FROM old_account
  OR (SELECT to_jsonb(p) FROM public.profiles p WHERE id=account.id) IS DISTINCT FROM old_profile
  OR (SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.agricultural_unit_id),'[]'::jsonb)
      FROM public.user_agricultural_units a WHERE user_id=account.id) IS DISTINCT FROM old_assignments
  OR EXISTS(SELECT 1 FROM rcfito_auth.session_families WHERE user_id=account.id AND revoked_at IS NULL)
  OR EXISTS(SELECT 1 FROM rcfito_auth.sessions WHERE user_id=account.id AND revoked_at IS NULL) THEN
  RAISE EXCEPTION 'No se conservaron los contratos de la cuenta';
 END IF;
 INSERT INTO pg_temp.rcfito_password_result VALUES(jsonb_build_object('ok',true,'mode','changed',
  'email',account.email,'role',profile.role,'active',profile.active,
  'families_revoked',family_count,'sessions_revoked',session_count,'access_preserved',true));
END $change$;
SELECT value FROM pg_temp.rcfito_password_result;
COMMIT;
""")


def run_sql(statement, runner=None):
    command = ['docker', '--host', 'unix:///var/run/docker.sock', 'exec', '-i', 'postgres-server',
               'psql', '-XqAt', '-w', '-U', 'admin', '-d', 'rcfito',
               '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=terse']
    environment = {'PATH': os.defpath, 'LANG': 'C.UTF-8'}
    if os.environ.get('HOME'):
        environment['HOME'] = os.environ['HOME']
    try:
        result = (runner or subprocess.run)(command, input=statement, capture_output=True,
                                           text=True, encoding='utf8', timeout=45,
                                           env=environment, shell=False)
        if result.returncode != 0:
            raise ValueError()
        lines = [line for line in result.stdout.splitlines() if line.strip()]
        if len(lines) != 1:
            raise ValueError()
        return json.loads(lines[0])
    except Exception:
        # No mostrar stderr, SQL, verificador ni salidas parciales del proceso.
        raise PasswordOperationError('No se confirmó la operación en rcfito; no se muestran datos privados.') from None


def perform(email, apply=False, runner=None, password_reader=None, is_tty=None, crypt_module=None):
    email = normalized_email(email)
    target = run_sql(build_lookup_sql(email), runner)
    try:
        uuid.UUID(target['id'])
        if normalized_email(target['email']) != email or target['role'] not in ('admin', 'viewer') or not isinstance(target['active'], bool):
            raise ValueError()
    except Exception:
        raise PasswordOperationError('No existe exactamente una cuenta nativa con ese correo.') from None
    if not apply:
        return {'ok': True, 'mode': 'inspect', 'email': target['email'], 'role': target['role'],
                'active': target['active'], 'changed': False}
    interactive = is_tty if is_tty is not None else sys.stdin.isatty() and sys.stderr.isatty()
    if not interactive:
        raise PasswordOperationError('--apply requiere una terminal interactiva; no acepta entrada por tubería.')
    module = crypt_module if crypt_module is not None else crypt_backend()
    reader = password_reader if password_reader is not None else getpass.getpass
    with warnings.catch_warnings():
        warnings.simplefilter('error', getpass.GetPassWarning)
        password = valid_password(reader('Contraseña nueva de RCFito (entrada oculta): '))
        confirmation = reader('Repite la contraseña nueva (entrada oculta): ')
    if password != confirmation:
        raise PasswordOperationError('Las contraseñas no coinciden; no se cambió la cuenta.')
    verifier = make_verifier(password, module)
    del password, confirmation
    result = run_sql(build_apply_sql(target, verifier), runner)
    if (result.get('ok') is not True or result.get('mode') != 'changed'
            or normalized_email(result.get('email')) != email or result.get('access_preserved') is not True):
        raise PasswordOperationError('No se pudo confirmar el resultado; revisa la cuenta antes de repetir.')
    return result


def main(argv=None):
    parser = PrivateArgumentParser(description=__doc__)
    parser.add_argument('--email', required=True, metavar='CORREO')
    parser.add_argument('--apply', action='store_true', help='Cambiar contraseña mediante entrada oculta y revocar sesiones.')
    args = parser.parse_args(argv)
    try:
        print(json.dumps(perform(args.email, args.apply), ensure_ascii=False))
        return 0
    except (KeyboardInterrupt, EOFError):
        print('Operación cancelada; el cambio no quedó confirmado.', file=sys.stderr)
        return 130
    except Exception as error:
        print(str(error) if isinstance(error, PasswordOperationError) else 'No se confirmó la operación; no se muestran datos privados.', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
