import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, openSync, closeSync, readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Only labelled UUID fixtures, isolated internal network, no published ports or operation helpers.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const id = 'rcfito-linux-qa-' + randomUUID();
const artifact = resolve(root, '.artifacts/linux-qa', id);
mkdirSync(artifact, { recursive: true });
let sequence = 0;
function docker(args) {
  const result = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 180000 });
  writeFileSync(resolve(artifact, ++sequence + '-docker.log'), (result.stdout ?? '') + (result.stderr ?? ''));
  if (result.error || result.status !== 0) throw new Error('Fallo Docker en control ' + sequence + '; consulta ' + artifact + '.');
  return result.stdout.trim();
}
function build(file, image) {
  console.log('Construyendo imagen QA ' + image + '.');
  const log = openSync(resolve(artifact, ++sequence + '-build.log'), 'w');
  try {
    const result = spawnSync('docker', ['build', '--file', file, '--tag', image, '--label', 'rcfito.qa=' + id, '--build-arg', 'RCFITO_REVISION=qa-candidate', '.'], { cwd: root, stdio: ['ignore', log, log], timeout: 600000 });
    if (result.error || result.status !== 0) throw new Error('Build QA no confirmado; consulta ' + artifact + '.');
  } finally { closeSync(log); }
}
function sourceInputs() {
  const files = ['.dockerignore', 'package.json', 'package-lock.json', 'index.html', 'vite.config.ts', 'compose.linux.yaml', 'scripts/linux-smoke.mjs', 'scripts/linux-storage-import.mjs', 'test/fixtures/linux-backend.mjs', 'test/fixtures/linux-client.mjs', ...readdirSync(root).filter(name => /^tsconfig(?:\.[^.]+)?\.json$/.test(name))];
  function visit(directory) {
    for (const entry of readdirSync(resolve(root, directory), { withFileTypes: true })) {
      if (entry.name === '.env' || entry.name.startsWith('.env.')) continue;
      const path = directory + '/' + entry.name;
      if (entry.isSymbolicLink()) throw new Error('No se permiten enlaces en entradas QA.');
      if (entry.isDirectory()) visit(path); else if (entry.isFile()) files.push(path);
    }
  }
  for (const directory of ['src', 'public', 'server', 'infra/linux']) visit(directory);
  return [...new Set(files)].sort().map(path => ({ path, sha256: createHash('sha256').update(readFileSync(resolve(root, path))).digest('hex') }));
}
function owned(kind, name) {
  const field = kind === 'container' || kind === 'image' ? '.Config.Labels' : '.Labels';
  return docker([kind === 'container' ? 'inspect' : kind, ...(kind === 'container' ? [] : ['inspect']), name, '--format', '{{index ' + field + ' "rcfito.qa"}}']) === id;
}
const before = sourceInputs();
const objects = [];
const resourceOptions = ['--label', 'rcfito.qa=' + id, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];
let result;
try {
  const apiImage = id + '-api', webImage = id + '-web';
  build('infra/linux/Dockerfile.api', apiImage); objects.push(['image', apiImage]);
  build('infra/linux/Dockerfile.frontend', webImage); objects.push(['image', webImage]);
  docker(['network', 'create', '--internal', '--label', 'rcfito.qa=' + id, id]); objects.push(['network', id]);
  const dataVolume = id + '-data', secretVolume = id + '-secret';
  for (const volume of [dataVolume, secretVolume]) { docker(['volume', 'create', '--label', 'rcfito.qa=' + id, volume]); objects.push(['volume', volume]); }
  const initialize = "const fs=require('node:fs');for(const p of ['/fixture-data','/fixture-secret']){fs.chmodSync(p,0o700);fs.chownSync(p,1000,1000)};fs.writeFileSync('/fixture-secret/ai-root','fictitious-qa-root-secret-at-least-32-characters',{mode:0o600});fs.chownSync('/fixture-secret/ai-root',1000,1000)";
  docker(['run', '--rm', '--name', id + '-initialize', '--label', 'rcfito.qa=' + id, '--network', 'none', '--read-only', '--user', '0:0', '--mount', 'type=volume,source=' + dataVolume + ',target=/fixture-data,volume-nocopy', '--mount', 'type=volume,source=' + secretVolume + ',target=/fixture-secret,volume-nocopy', apiImage, 'node', '-e', initialize]);
  docker(['run', '-d', '--name', id + '-backend', ...resourceOptions, '--user', '1000:1000', '--network', id, '--network-alias', 'rcfito-postgres-api', '--mount', 'type=bind,source=' + resolve(root, 'test/fixtures/linux-backend.mjs') + ',target=/app/fixture.mjs,readonly', apiImage, 'node', 'fixture.mjs']); objects.push(['container', id + '-backend']);
  docker(['run', '-d', '--name', id + '-api', ...resourceOptions, '--user', '1000:1000', '--network', id, '--network-alias', 'rcfito-app-api', '--mount', 'type=volume,source=' + dataVolume + ',target=/var/lib/rcfito-api,volume-nocopy', '--mount', 'type=volume,source=' + secretVolume + ',target=/run/secrets,readonly,volume-nocopy', '-e', 'RCFITO_API_DATA_DIR=/var/lib/rcfito-api', '-e', 'RCFITO_AI_CONFIG_SECRET_FILE=/run/secrets/ai-root', '-e', 'RCFITO_PUBLIC_ORIGIN=https://rc.passa.com.mx', '-e', 'RCFITO_PUBLIC_KEY=sb_publishable_fictitious', '-e', 'RCFITO_BACKEND_MODE=postgres', '-e', 'RCFITO_BACKEND_URL=http://rcfito-postgres-api:8081', apiImage]); objects.push(['container', id + '-api']);
  docker(['run', '-d', '--name', id + '-web', ...resourceOptions, '--user', '1000:1000', '--network', id, '--network-alias', 'web', '--tmpfs', '/var/cache/nginx:uid=1000,gid=1000,mode=0700', '--tmpfs', '/var/run:uid=1000,gid=1000,mode=0700', '--tmpfs', '/tmp:uid=1000,gid=1000,mode=0700', '--entrypoint', 'nginx', webImage, '-g', 'daemon off;']); objects.push(['container', id + '-web']);
  const prefix = '/usr/share/nginx/html';
  const assets = docker(['exec', id + '-web', 'find', prefix, '-type', 'f']).split(/\r?\n/).map(path => { if (!path.startsWith(prefix + '/')) throw new Error('Inventario publico invalido.'); return path.slice(prefix.length); }).sort();
  const assetsFile = resolve(artifact, 'public-assets.json'); writeFileSync(assetsFile, JSON.stringify(assets));
  const client = JSON.parse(docker(['run', '--rm', '--name', id + '-client', ...resourceOptions, '--network', id, '--mount', 'type=bind,source=' + resolve(root, 'test/fixtures/linux-client.mjs') + ',target=/app/client.mjs,readonly', '--mount', 'type=bind,source=' + assetsFile + ',target=/app/qa-assets.json,readonly', apiImage, 'node', 'client.mjs']));
  if (client.ok !== true || !Number.isInteger(client.checks) || client.checks < 29) throw new Error('Recibo cliente QA no valido.');
  docker(['exec', id + '-web', 'nginx', '-t']);
  const permissions = JSON.parse(docker(['exec', id + '-api', 'node', '-e', "const fs=require('node:fs');console.log(JSON.stringify(['/var/lib/rcfito-api','/run/secrets/ai-root'].map(p=>{const s=fs.statSync(p);return {uid:s.uid,mode:s.mode&0o777}})))"]));
  if (permissions[0].uid !== 1000 || permissions[0].mode !== 0o700 || permissions[1].uid !== 1000 || permissions[1].mode !== 0o600) throw new Error('Permisos QA no validos.');
  if (JSON.stringify(sourceInputs()) !== JSON.stringify(before)) throw new Error('Entradas del candidato cambiaron durante QA; conservar diagnostico y ejecutar candidato congelado.');
  const images = { api: docker(['image', 'inspect', apiImage, '--format', '{{.Id}}']), web: docker(['image', 'inspect', webImage, '--format', '{{.Id}}']) };
  result = { ok: true, id, checks: client.checks + 2, client, permissions, images, source_tree_sha256: createHash('sha256').update(JSON.stringify(before)).digest('hex'), source_files: before, limits: 'Backend PostgreSQL HTTP simulado, sin RLS real, inferencia ni DNS/TLS exterior. Sin operation ni puertos publicados.' };
} catch (error) {
  for (const [kind, name] of objects) if (kind === 'container') { try { docker(['logs', '--tail', '60', name]); } catch { /* Preserve original failure. */ } }
  writeFileSync(resolve(artifact, 'failure.json'), JSON.stringify({ ok: false, error: error.message, id }, null, 2));
  console.error(error.message); process.exitCode = 1;
} finally {
  const cleanup = [];
  for (const [kind, name] of objects.reverse()) {
    try {
      if (!owned(kind, name)) throw new Error('Objeto QA con identidad inesperada; se conserva.');
      docker(kind === 'container' ? ['rm', '-f', name] : [kind, 'rm', name]);
      cleanup.push({ kind, name, removed: true });
    } catch { cleanup.push({ kind, name, removed: false }); console.error('Limpieza QA pendiente de ' + name + '. No se tocaron objetos sin identidad comprobada.'); process.exitCode = 1; }
  }
  writeFileSync(resolve(artifact, 'cleanup.json'), JSON.stringify(cleanup, null, 2));
  if (result && cleanup.every(item => item.removed)) { writeFileSync(resolve(artifact, 'result.json'), JSON.stringify({ ...result, cleanup }, null, 2)); console.log(result.checks + ' controles QA Linux aprobados. Recibos: ' + artifact); }
}
