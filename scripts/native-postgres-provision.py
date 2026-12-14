#!/usr/bin/env python3
"""Provisiona autenticación nativa únicamente en rcfito. Sin --apply solo consulta.

Ejecutar como el propietario Linux UID 1000 de una carpeta privada con:
native-postgres-bootstrap.sql, credentials.private.json, target-checks.private.json,
receipt.json y restore.sql. Nunca elimina datos ni reintenta una instalación.
"""
import argparse
import base64
from datetime import datetime, timezone
import hashlib
import hmac
import json
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import stat
import subprocess
import sys
import time

CONTAINER = 'postgres-server'
DATABASE = 'rcfito'
TARGET_IMAGE = 'sha256:f95b70ff5ab0e8117b61767cfa7857573574da450a4119248840a8e829ad92da'
VERIFY_REFERENCE = 'postgres:17.2-bookworm@sha256:3267c505060a0052e5aa6e5175a7b41ab6b04da2f8c4540fc6e98a37210aa2d3'
MARKER = b'# BEGIN RCFITO NATIVE AUTH\n'
HBA_BLOCK = (MARKER + b'local all rcfito_runtime reject\n'
             b'host rcfito rcfito_runtime 0.0.0.0/0 scram-sha-256\n'
             b'host rcfito rcfito_runtime ::0/0 scram-sha-256\n'
             b'host all rcfito_runtime 0.0.0.0/0 reject\n'
             b'host all rcfito_runtime ::0/0 reject\n'
             b'# END RCFITO NATIVE AUTH\n')
METADATA_SQL = """SELECT jsonb_build_object(
'databases',(SELECT jsonb_agg(to_jsonb(x) ORDER BY datname) FROM (
 SELECT datname,pg_get_userbyid(datdba) AS owner,datacl,datconnlimit,datallowconn,
 pg_encoding_to_char(encoding) AS encoding,datcollate,datctype FROM pg_database) x),
'roles',(SELECT jsonb_agg(to_jsonb(x) ORDER BY rolname) FROM (
 SELECT rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolconnlimit,rolvaliduntil,rolbypassrls,rolconfig FROM pg_roles) x),
'memberships',(SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY role_name,member_name),'[]') FROM (
 SELECT pg_get_userbyid(roleid) AS role_name,pg_get_userbyid(member) AS member_name,
 pg_get_userbyid(grantor) AS grantor_name,admin_option,inherit_option,set_option FROM pg_auth_members) x),
'settings',(SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY setdatabase,setrole),'[]') FROM pg_db_role_setting x));"""
PREFLIGHT_SQL = """SELECT jsonb_build_object(
'database',current_database(),'user',session_user,
'owner',(SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname=current_database()),
'safe_roles',(SELECT count(*) FROM pg_roles WHERE rolname IN ('rcfito_owner','rcfito_authenticated')
 AND NOT rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication AND NOT rolbypassrls),
'native_role',(SELECT count(*) FROM pg_roles WHERE rolname='rcfito_runtime'),
'native_schemas',(SELECT count(*) FROM pg_namespace WHERE nspname IN ('rcfito_auth','rcfito_crypto')),
'pgcrypto',(SELECT count(*) FROM pg_extension WHERE extname='pgcrypto'),
'hba_errors',(SELECT count(*) FROM pg_hba_file_rules WHERE error IS NOT NULL));"""
HBA_RULES_SQL = """SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY line_number),'[]') FROM (
 SELECT line_number,type,database,user_name,address,netmask,auth_method,error FROM pg_hba_file_rules
 WHERE 'rcfito_runtime'=ANY(user_name) OR error IS NOT NULL) x;"""


def sha256(value):
    return hashlib.sha256(value).hexdigest()


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf8')


def private_file(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or path.resolve(strict=True) != path.absolute():
        raise RuntimeError('Los insumos deben ser archivos propios privados sin enlaces.')
    return path.read_bytes()


def private_write(path, data):
    encoded = data if isinstance(data, bytes) else (data.encode('utf8') if isinstance(data, str) else json.dumps(data, indent=2, ensure_ascii=False).encode('utf8'))
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, 'wb') as stream:
        stream.write(encoded)
        stream.flush()
        os.fsync(stream.fileno())


def scram_verifier(password):
    salt = secrets.token_bytes(16)
    salted = hashlib.pbkdf2_hmac('sha256', password.encode('ascii'), salt, 4096)
    client_key = hmac.digest(salted, b'Client Key', 'sha256')
    stored_key = hashlib.sha256(client_key).digest()
    server_key = hmac.digest(salted, b'Server Key', 'sha256')
    encoded = lambda value: base64.b64encode(value).decode('ascii')
    return f'SCRAM-SHA-256$4096:{encoded(salt)}${encoded(stored_key)}:{encoded(server_key)}'


def copy_text(value):
    return value.replace('\\', '\\\\').replace('\t', '\\t').replace('\n', '\\n').replace('\r', '\\r')


def valid_hba_path(value):
    path = PurePosixPath(value)
    return (path.is_absolute() and str(path) == value and value.startswith('/var/lib/postgresql/data/')
            and not any(part in ('.', '..') for part in value.split('/')) and bool(re.fullmatch(r'/[A-Za-z0-9_./-]+', value)))


def validate_credentials(value):
    if not isinstance(value, list) or not value or len(value) > 100_000:
        raise RuntimeError('El archivo privado de credenciales no tiene el formato esperado.')
    identifiers, emails = set(), set()
    for row in value:
        if (not isinstance(row, dict) or set(row) != {'id', 'email', 'password_hash'}
                or not isinstance(row['id'], str) or not re.fullmatch(r'[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}', row['id'], re.I)
                or not isinstance(row['email'], str) or not 3 <= len(row['email']) <= 320
                or not re.fullmatch(r'[^\s@]+@[^\s@]+\.[^\s@]+', row['email'])
                or not isinstance(row['password_hash'], str)
                or not re.fullmatch(r'\$2a\$[0-9]{2}\$[./A-Za-z0-9]{53}', row['password_hash'])
                or not 4 <= int(row['password_hash'][4:6]) <= 16
                or row['id'].lower() in identifiers or row['email'].strip().lower() in emails):
            raise RuntimeError('Credenciales incompatibles, duplicadas o incompletas; no se importan.')
        identifiers.add(row['id'].lower())
        emails.add(row['email'].strip().lower())
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('package', type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--apply', action='store_true')
    mode.add_argument('--check', action='store_true')
    args = parser.parse_args()
    package = args.package.absolute()
    info = package.lstat()
    if (os.getuid() != 1000 or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid()
            or info.st_mode & 0o077 or package.resolve(strict=True) != package):
        raise RuntimeError('Se requiere el directorio privado propio UID 1000, sin enlaces.')
    inputs = {name: private_file(package / name) for name in ('native-postgres-bootstrap.sql', 'credentials.private.json', 'credentials-receipt.private.json', 'target-checks.private.json', 'receipt.json', 'restore.sql')}
    identity = json.loads(inputs['credentials-receipt.private.json'])
    if (identity.get('credentialsSha256') != sha256(inputs['credentials.private.json'])
            or identity.get('bootstrapSha256') != sha256(inputs['native-postgres-bootstrap.sql'])
            or identity.get('provisionSha256') != sha256(private_file(Path(__file__).absolute()))
            or not re.fullmatch(r'[0-9a-f]{64}', identity.get('qaSourceSha256', ''))):
        raise RuntimeError('No coincide la identidad de los insumos de autenticación verificados.')
    source_receipt = json.loads(inputs['receipt.json'])
    if (source_receipt.get('verified') is not True or source_receipt.get('profile') != 'shared-rcfito-admin'
            or source_receipt.get('verifyImageReference') != VERIFY_REFERENCE
            or source_receipt.get('sha256') != sha256(inputs['restore.sql'])
            or source_receipt.get('targetChecksSha256') != sha256(inputs['target-checks.private.json'])):
        raise RuntimeError('Identidad o verificación del snapshot incompatible.')
    credentials = validate_credentials(json.loads(inputs['credentials.private.json']))
    checks = json.loads(inputs['target-checks.private.json'])
    if not isinstance(checks, list) or {item.get('name') for item in checks} != {'business', 'inventory', 'identities', 'sequences', 'policies', 'acl'}:
        raise RuntimeError('Comprobaciones de origen incompletas.')
    run = package / ('provision-' + datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ'))
    run.mkdir(mode=0o700)
    command_number = 0

    def command(argv, data=None):
        nonlocal command_number
        command_number += 1
        result = subprocess.run(argv, input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=180, check=False)
        if result.returncode:
            private_write(run / f'diagnostic-{command_number}.private.log', result.stderr + result.stdout)
            raise RuntimeError('Falló una operación; diagnóstico privado conservado. No se reintenta.')
        return result.stdout

    def psql(statement):
        return command(['docker', 'exec', '-i', CONTAINER, 'psql', '-XqAt', '-w', '-U', 'admin', '-d', DATABASE, '-v', 'ON_ERROR_STOP=1'],
                       statement if isinstance(statement, bytes) else statement.encode('utf8')).decode('utf8').strip()

    def readonly(statement):
        return psql('BEGIN READ ONLY; SET LOCAL search_path=pg_catalog;\n' + statement + '\nCOMMIT;')

    def verify_business(label):
        actual_checks = {}
        for check in checks:
            raw = readonly(check['query'])
            if check['format'] == 'jsonlines':
                actual = [json.loads(line) for line in raw.splitlines() if line]
            elif check['format'] == 'json':
                actual = json.loads(raw)
            elif check['format'] == 'sha256':
                actual = sha256(raw.encode('utf8'))
            elif check['format'] == 'acl':
                actual = '\n'.join(sorted(re.sub(r' TO rcfito_(authenticated|anon)(?=;| WITH GRANT OPTION;)', r' TO \1', line) for line in raw.splitlines()))
            else:
                raise RuntimeError('Formato de comprobación desconocido.')
            actual_checks[check['name']] = actual
            if actual != check['expected']:
                private_write(run / f'{label}-{check["name"]}-mismatch.private.json', {'expected': check['expected'], 'actual': actual})
                raise RuntimeError('La base cambió respecto del snapshot; revisar antes de continuar.')
        private_write(run / (label + '.business.private.json'), actual_checks)
        return actual_checks

    image = command(['docker', 'inspect', CONTAINER, '--format', '{{.Image}}']).decode('utf8').strip()
    if image != TARGET_IMAGE:
        raise RuntimeError('Cambió la imagen del contenedor; repetir revisión antes de instalar.')
    preflight = json.loads(readonly(PREFLIGHT_SQL))
    if preflight != {'database': 'rcfito', 'user': 'admin', 'owner': 'rcfito_owner', 'safe_roles': 2, 'native_role': 0, 'native_schemas': 0, 'pgcrypto': 0, 'hba_errors': 0}:
        raise RuntimeError('Preflight de base, roles o HBA incompatible; no se instala.')
    before = json.loads(readonly(METADATA_SQL))
    private_write(run / 'before.metadata.private.json', before)
    before_business = verify_business('before')
    expected_users = json.loads(readonly("SELECT coalesce(jsonb_agg(jsonb_build_object('id',u.id,'email',u.email) ORDER BY u.id),'[]') FROM auth.users u JOIN public.profiles p ON p.id=u.id;"))
    expected_credentials = {row['id']: row['email'] for row in expected_users}
    if expected_credentials != {row['id'].lower(): row['email'] for row in credentials}:
        raise RuntimeError('Las credenciales no coinciden exactamente con todas las cuentas copiadas.')
    hba_path = readonly('SHOW hba_file;')
    if not valid_hba_path(hba_path):
        raise RuntimeError('La ruta HBA no pertenece al directorio de datos autorizado.')
    resolved_hba = command(['docker', 'exec', CONTAINER, 'readlink', '-f', hba_path]).decode('utf8').strip()
    if resolved_hba != hba_path or not valid_hba_path(resolved_hba):
        raise RuntimeError('La ruta HBA contiene enlaces o escapa del directorio autorizado.')
    hba_before = command(['docker', 'exec', CONTAINER, 'cat', hba_path])
    if b'rcfito_runtime' in hba_before or MARKER in hba_before:
        raise RuntimeError('HBA ya menciona el rol nativo; requiere revisión manual.')
    result = {'createdAt': datetime.now(timezone.utc).isoformat(), 'applied': False, 'database': DATABASE,
              'container': CONTAINER, 'sourceSnapshotAt': source_receipt.get('createdAt'),
              'bootstrapSha256': sha256(inputs['native-postgres-bootstrap.sql']),
              'credentialsFileSha256': sha256(inputs['credentials.private.json']), 'credentialsCount': len(credentials),
              'exportSha256': source_receipt['sha256'], 'shaDBbefore': sha256(canonical(before_business)),
              'hbaBeforeSha256': sha256(hba_before), 'checksBefore': sorted(before_business)}
    if not args.apply:
        private_write(run / 'receipt.json', result)
        print(json.dumps({'preflight': True, 'applied': False, 'credentialsCount': len(credentials), 'receipt': str(run / 'receipt.json')}))
        return
    # Full SQL/data backup, followed by a readable archive inventory; nothing is printed.
    archive = command(['docker', 'exec', CONTAINER, 'pg_dump', '-U', 'admin', '-d', DATABASE, '-Fc'])
    private_write(run / 'rcfito-before.dump', archive)
    inventory = command(['docker', 'exec', '-i', CONTAINER, 'pg_restore', '--list'], archive)
    if not inventory.strip():
        raise RuntimeError('El respaldo no contiene un inventario válido.')
    private_write(run / 'rcfito-before.toc.private.txt', inventory)
    private_write(run / 'pg_hba.before.private.conf', hba_before)
    result.update(backupSha256=sha256(archive), backupInventorySha256=sha256(inventory))
    private_write(run / 'prepared.private.json', result)
    psql(inputs['native-postgres-bootstrap.sql'])
    # COPY sends verifier material as data rather than SQL literals or command arguments.
    staging = """BEGIN;
CREATE TEMP TABLE rcfito_credentials_import(id uuid PRIMARY KEY,email text NOT NULL,password_hash text NOT NULL) ON COMMIT DROP;
COPY rcfito_credentials_import(id,email,password_hash) FROM STDIN;
"""
    staging += ''.join('\t'.join(copy_text(row[field]) for field in ('id', 'email', 'password_hash')) + '\n' for row in credentials)
    staging += """\\.
DO $validate$
BEGIN
 IF EXISTS(SELECT 1 FROM rcfito_auth.credentials)
    OR (SELECT count(*) FROM rcfito_credentials_import)<>(SELECT count(*) FROM auth.users u JOIN public.profiles p ON p.id=u.id)
    OR EXISTS(SELECT 1 FROM rcfito_credentials_import c LEFT JOIN auth.users u ON u.id=c.id LEFT JOIN public.profiles p ON p.id=u.id
      WHERE u.id IS NULL OR p.id IS NULL OR u.email IS DISTINCT FROM c.email)
    OR EXISTS(SELECT 1 FROM auth.users u JOIN public.profiles p ON p.id=u.id LEFT JOIN rcfito_credentials_import c ON c.id=u.id WHERE c.id IS NULL) THEN
   RAISE EXCEPTION 'Las credenciales no coinciden con las cuentas copiadas';
 END IF;
END
$validate$;
INSERT INTO rcfito_auth.credentials(user_id,password_hash,algorithm) SELECT id,password_hash,'bcrypt_legacy' FROM rcfito_credentials_import;
DO $confirm$
BEGIN
 IF EXISTS(SELECT 1 FROM rcfito_credentials_import s LEFT JOIN rcfito_auth.credentials c ON c.user_id=s.id
   WHERE c.user_id IS NULL OR c.password_hash IS DISTINCT FROM s.password_hash OR c.algorithm<>'bcrypt_legacy')
   OR (SELECT count(*) FROM rcfito_auth.credentials)<>(SELECT count(*) FROM rcfito_credentials_import) THEN
   RAISE EXCEPTION 'No se confirmó la igualdad exacta de los verificadores importados';
 END IF;
END
$confirm$;
COMMIT;
"""
    psql(staging)
    password = secrets.token_hex(32)
    private_write(package / 'runtime-password', password + '\n')
    verifier = scram_verifier(password)
    password = None  # The only persistent plaintext copy is the private secret file.
    if not re.fullmatch(r'SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+', verifier):
        raise RuntimeError('No se pudo preparar la credencial SCRAM.')
    hba_after = HBA_BLOCK + hba_before
    expected_hash = sha256(hba_before)
    temporary_hba = hba_path + '.rcfito-' + secrets.token_hex(8) + '.tmp'
    # Atomic same-directory replacement. A concurrent configuration change causes refusal.
    write_hba = """set -eu
target=$1
temporary=$2
expected=$3
test ! -e "$temporary"
current=$(sha256sum "$target")
test "${current%% *}" = "$expected"
umask 077
cat > "$temporary"
chmod --reference="$target" "$temporary"
chown --reference="$target" "$temporary"
current=$(sha256sum "$target")
test "${current%% *}" = "$expected"
mv -T "$temporary" "$target"
"""
    command(['docker', 'exec', '-i', CONTAINER, 'sh', '-c', write_hba, 'rcfito-hba', hba_path, temporary_hba, expected_hash], hba_after)
    observed_hba = command(['docker', 'exec', CONTAINER, 'cat', hba_path])
    if observed_hba != hba_after or observed_hba[len(HBA_BLOCK):] != hba_before:
        raise RuntimeError('No coincide HBA tras la escritura; conservar respaldo y revisar.')
    loaded_before = readonly('SELECT pg_conf_load_time()::text;')
    if psql('SELECT pg_reload_conf();') != 't':
        raise RuntimeError('No se pudo solicitar la recarga de configuración.')
    deadline = time.monotonic() + 5
    while readonly('SELECT pg_conf_load_time()::text;') == loaded_before:
        if time.monotonic() >= deadline:
            raise RuntimeError('No se confirmó la recarga; el rol conserva NOLOGIN.')
        time.sleep(0.05)
    hba_rules = json.loads(readonly(HBA_RULES_SQL))
    rules = [(row['line_number'], row['type'], row['database'], row['user_name'], row['auth_method'], row['error']) for row in hba_rules]
    expected_rules = [(2, 'local', ['all'], ['rcfito_runtime'], 'reject', None),
                      (3, 'host', ['rcfito'], ['rcfito_runtime'], 'scram-sha-256', None),
                      (4, 'host', ['rcfito'], ['rcfito_runtime'], 'scram-sha-256', None),
                      (5, 'host', ['all'], ['rcfito_runtime'], 'reject', None),
                      (6, 'host', ['all'], ['rcfito_runtime'], 'reject', None)]
    if rules != expected_rules:
        raise RuntimeError('Las reglas HBA cargadas no coinciden; el rol conserva NOLOGIN.')
    private_write(run / 'hba-rules.private.json', hba_rules)
    # The SQL contains the SCRAM verifier, never the plaintext password.
    psql("ALTER ROLE rcfito_runtime LOGIN PASSWORD '" + verifier + "';")
    verifier = None
    after_business = verify_business('after')
    after = json.loads(readonly(METADATA_SQL))
    private_write(run / 'after.metadata.private.json', after)
    unchanged = dict(after)
    unchanged['roles'] = [row for row in after['roles'] if row['rolname'] != 'rcfito_runtime']
    new_memberships = [row for row in after['memberships'] if row['member_name'] == 'rcfito_runtime' or row['role_name'] == 'rcfito_runtime']
    unchanged['memberships'] = [row for row in after['memberships'] if row not in new_memberships]
    if unchanged != before or len(new_memberships) != 1 or new_memberships[0] != {
            'role_name': 'rcfito_authenticated', 'member_name': 'rcfito_runtime', 'grantor_name': 'admin',
            'admin_option': False, 'inherit_option': True, 'set_option': True}:
        raise RuntimeError('Cambió metadata preexistente o la membresía no coincide; revisar antes de arrancar.')
    runtime = next((row for row in after['roles'] if row['rolname'] == 'rcfito_runtime'), None)
    if (not runtime or not runtime['rolcanlogin'] or not runtime['rolinherit']
            or any(runtime[key] for key in ('rolsuper', 'rolcreatedb', 'rolcreaterole', 'rolreplication', 'rolbypassrls'))):
        raise RuntimeError('Atributos del rol runtime incorrectos; revisar antes de arrancar.')
    count = int(readonly('SELECT count(*) FROM rcfito_auth.credentials;'))
    if count != len(credentials):
        raise RuntimeError('No coincide el número de credenciales importadas.')
    result.update(applied=True, shaDBafter=sha256(canonical(after_business)), checksAfter=sorted(after_business),
                  existingMetadataUnchanged=True, hbaRestPreserved=True, hbaAfterSha256=sha256(hba_after),
                  hbaReloaded=True, runtimeSecretFile=str(package / 'runtime-password'), credentialCount=count,
                  runtimeRole='rcfito_runtime', credentialsImported=True)
    private_write(run / 'receipt.json', result)
    print(json.dumps({'applied': True, 'database': DATABASE, 'credentialsCount': count,
                      'existingMetadataUnchanged': True, 'businessUnchanged': result['shaDBbefore'] == result['shaDBafter'],
                      'hbaRestPreserved': True, 'receipt': str(run / 'receipt.json')}))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(str(error) if isinstance(error, RuntimeError) else 'Preparación interrumpida; revisar evidencia privada antes de continuar.', file=sys.stderr)
        sys.exit(1)
