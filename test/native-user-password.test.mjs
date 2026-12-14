import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/native-user-password.py', import.meta.url));
const python = process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
const setup = String.raw`
import contextlib, hashlib, importlib.util, io, json, os, subprocess, sys, warnings
from types import SimpleNamespace
from unittest.mock import patch
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('native_password', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
target = {'id': 'f77dbf90-c6ab-4e48-abd3-63f70ba983cc', 'email': 'operador@example.test', 'role': 'viewer', 'active': False}
password = '  Nueva clave fixture 123!  '
verifier = '$2a$10$' + 'A' * 53
class FakeCrypt:
    METHOD_BLOWFISH = object()
    def __init__(self): self.calls = []
    def mksalt(self, method, *, rounds):
        assert method is self.METHOD_BLOWFISH and rounds == 1024
        return '$2b$10$' + 'B' * 22
    def crypt(self, digest, salt):
        self.calls.append((digest, salt))
        return '$2b$10$' + 'A' * 53 if len(self.calls) == 1 else verifier
def response(value, code=0, stderr=''):
    return SimpleNamespace(returncode=code, stdout=json.dumps(value) + '\n', stderr=stderr)
def must_fail(call, absent=()):
    try: call()
    except m.PasswordOperationError as error:
        for value in absent: assert value not in str(error)
    else: raise AssertionError('An unsafe operation was accepted')
`;

function check(code) {
  const result = spawnSync(python, ['-c', setup + '\n' + code, script], { encoding: 'utf8', shell: false });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout || 'Python verification failed');
}

test('la consulta por defecto no pide una contraseña ni escribe credenciales', () => check(String.raw`
calls = []
def runner(command, **options):
    calls.append((command, options))
    return response(target)
def forbidden(*args): raise AssertionError('Password input was requested')
with patch.object(m, 'crypt_backend', forbidden):
    result = m.perform(' OPERADOR@example.test ', runner=runner, password_reader=forbidden)
assert result == {'ok': True, 'mode': 'inspect', 'email': target['email'], 'role': 'viewer', 'active': False, 'changed': False}
assert len(calls) == 1
statement = calls[0][1]['input']
assert statement.startswith('BEGIN READ ONLY;')
assert 'UPDATE ' not in statement and 'DELETE ' not in statement
assert 'CREATE ' not in statement and 'COPY ' not in statement
assert target['email'] not in statement
`));

test('apply exige TTY y confirmación; las entradas inválidas no llegan a una escritura', () => check(String.raw`
for values, tty in [([password, password], False), ([password, 'distinta'], True), (['corta'], True), (['a' * 257], True), (['x' * 12 + '\x00'], True)]:
    calls = []
    answers = iter(values)
    def runner(command, **options):
        calls.append(options['input'])
        return response(target)
    must_fail(lambda: m.perform(target['email'], True, runner, lambda _: next(answers), tty, FakeCrypt()))
    assert len(calls) == 1
def bad_getpass(_):
    warnings.warn('no terminal', m.getpass.GetPassWarning)
    raise AssertionError('Echo fallback reached')
try: m.perform(target['email'], True, lambda *a, **k: response(target), bad_getpass, True, FakeCrypt())
except m.getpass.GetPassWarning: pass
else: raise AssertionError('Echo warning was ignored')
`));

test('la política conserva espacios y valida Unicode sin aceptar nulos', () => check(String.raw`
assert m.valid_password(password) == password
assert m.valid_password('a' * 256) == 'a' * 256
assert m.valid_password('\U0001f332' * 128) == '\U0001f332' * 128
for invalid in ['x' * 11, 'x' * 257, '\U0001f332' * 129, 'x' * 12 + '\x00', '\ud800' * 12, None]:
    must_fail(lambda: m.valid_password(invalid))
`));

test('bcrypt recibe SHA256 ASCII y comprueba el formato compatible antes de usarlo', () => check(String.raw`
backend = FakeCrypt()
assert m.make_verifier(password, backend) == verifier
assert len(backend.calls) == 2
assert {digest for digest, _ in backend.calls} == {hashlib.sha256(password.encode('utf8')).hexdigest()}
assert all(password not in digest and digest.isascii() and len(digest) == 64 for digest, _ in backend.calls)
assert backend.calls[1][1].startswith('$2a$10$')
for raw in [None, '*0', '$2y$10$' + 'A'*53, '$2b$04$' + 'A'*53]:
    broken = FakeCrypt()
    broken.crypt = lambda digest, salt: raw
    must_fail(lambda: m.make_verifier(password, broken), [password])
broken = FakeCrypt()
original = broken.crypt
broken.crypt = lambda digest, salt: original(digest, salt) if not salt.startswith('$2a$') else '*0'
must_fail(lambda: m.make_verifier(password, broken), [password, verifier])
`));

test('el proceso Docker recibe solo el verificador por stdin y no propaga el entorno privado', () => check(String.raw`
calls = []
answers = iter([password, password])
result = {'ok': True, 'mode': 'changed', 'email': target['email'], 'role': 'viewer', 'active': False, 'families_revoked': 2, 'sessions_revoked': 4, 'access_preserved': True}
def runner(command, **options):
    calls.append((command, options))
    return response(target if len(calls) == 1 else result)
with patch.dict(os.environ, {'PGPASSWORD': password, 'DOCKER_HOST': 'tcp://unexpected.invalid', 'DATABASE_URL': password}):
    assert m.perform(target['email'], True, runner, lambda _: next(answers), True, FakeCrypt()) == result
assert len(calls) == 2
for command, options in calls:
    assert command[:3] == ['docker', '--host', 'unix:///var/run/docker.sock']
    assert command[3:6] == ['exec', '-i', 'postgres-server']
    assert command[6:] == ['psql', '-XqAt', '-w', '-U', 'admin', '-d', 'rcfito', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=terse']
    assert password not in str(command) and verifier not in str(command)
    assert password not in str(options['env']) and verifier not in str(options['env'])
    assert not {'PGPASSWORD', 'DOCKER_HOST', 'DATABASE_URL'} & options['env'].keys()
    assert options['shell'] is False and options['timeout'] == 45
    assert password not in options['input']
assert verifier in calls[1][1]['input']
`));

test('los errores y argumentos desconocidos no imprimen contraseñas, SQL ni verificadores', () => check(String.raw`
private = password + verifier
for bad in [SimpleNamespace(returncode=1, stdout=json.dumps(target), stderr=private), SimpleNamespace(returncode=0, stdout=private, stderr=private), SimpleNamespace(returncode=0, stdout=json.dumps(target)+'\n'+json.dumps(target), stderr=private)]:
    must_fail(lambda: m.run_sql('COPY private; '+private, lambda *a, **k: bad), [password, verifier, 'COPY private'])
def failed(*args, **kwargs): raise subprocess.TimeoutExpired(password, 1, output=verifier, stderr=private)
must_fail(lambda: m.run_sql(private, failed), [password, verifier])
for args in [['--email', target['email'], '--password', password], ['--email', target['email'], password]]:
    output = io.StringIO()
    with contextlib.redirect_stderr(output):
        try: m.main(args)
        except SystemExit as error: assert error.code == 2
        else: raise AssertionError('Private argument accepted')
    assert password not in output.getvalue() and verifier not in output.getvalue()
`));

test('el SQL revalida UUID/correo, protege el COPY y revoca sesiones en la misma transacción', () => check(String.raw`
statement = m.build_apply_sql(target, verifier)
assert statement.startswith('BEGIN;') and statement.endswith('COMMIT;\n')
assert statement.index("SET LOCAL log_statement='none'") < statement.index('COPY pg_temp.rcfito_password_input')
for privacy in ['log_min_duration_statement=-1', 'log_min_duration_sample=-1', "log_min_error_statement='panic'", 'log_parameter_max_length=0', 'log_parameter_max_length_on_error=0', "pgaudit.log='none'", "pgaudit.role=''", 'pgaudit.log_parameter=off']:
    assert 'SET LOCAL ' + privacy in statement
assert "SET LOCAL lock_timeout='5s'" in statement and "SET LOCAL statement_timeout='20s'" in statement
assert statement.index('LOCK TABLE rcfito_auth.credentials IN ACCESS EXCLUSIVE MODE') < statement.index('UPDATE rcfito_auth.credentials')
assert 'u.id=input.expected_id' in statement and "decode(input.email_b64,'base64')" in statement
assert 'FOR UPDATE OF s,f' in statement
assert 'changed<>1' in statement and 'old_account' in statement and 'old_profile' in statement and 'old_assignments' in statement
for table in ['session_families', 'sessions']:
    assert 'UPDATE rcfito_auth.' + table + ' SET revoked_at=clock_timestamp()' in statement
assert 'UPDATE auth.users' not in statement and 'UPDATE public.profiles' not in statement and 'UPDATE public.user_agricultural_units' not in statement
assert target['email'] not in statement
for bad in [{'id': "'; DROP TABLE auth.users;--", 'email': target['email']}, {'id': target['id'], 'email': 'a\nb@example.test'}]:
    must_fail(lambda: m.build_apply_sql(bad, verifier))
must_fail(lambda: m.build_apply_sql(target, verifier + '\nUPDATE auth.users SET email=null;'))
email = "x';drop-table@example.test"
assert email not in m.build_lookup_sql(email)
`));
