import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, chmod, link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, unlink } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

const magic = Buffer.from('RCFITO-BACKUP\0\x01', 'binary');
const headerBytes = magic.length + 12;
const fail = () => new Error('No se confirmó el archivo privado de respaldo. Revisa rutas, permisos e integridad; no se muestran datos privados.');
const inside = (root, path) => { const part = relative(root, path); return part === '' || !part.startsWith('..' + sep) && part !== '..' && !isAbsolute(part); };
async function exists(path) { try { await lstat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
function command(program, args, options = {}) {
  const result = spawnSync(program, args, { encoding: 'utf8', maxBuffer: 1024 * 1024, ...options });
  if (result.status !== 0) throw fail();
}
async function regular(path, kind) {
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || (kind === 'directory' ? !stat.isDirectory() : !stat.isFile())) throw fail();
  const expected = resolve(path), canonical = resolve(await realpath(path));
  if (process.platform === 'win32' ? expected.toLowerCase() !== canonical.toLowerCase() : expected !== canonical) throw fail();
  return stat;
}

export async function restrictPrivateDirectory(path) {
  const directory = resolve(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await regular(directory, 'directory');
  // Parent links/junctions are rejected too, before any private content is written.
  const canonical = resolve(await realpath(directory));
  if ((process.platform === 'win32' ? canonical.toLowerCase() !== directory.toLowerCase() : canonical !== directory)) throw fail();
  if (process.platform === 'win32') {
    const script = "$ErrorActionPreference='Stop'; $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User; $acl=New-Object System.Security.AccessControl.DirectorySecurity; $acl.SetAccessRuleProtection($true,$false); $acl.SetOwner($sid); foreach($identity in @($sid,(New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')))){ $rule=New-Object System.Security.AccessControl.FileSystemAccessRule($identity,'FullControl','ContainerInherit,ObjectInherit','None','Allow'); $acl.AddAccessRule($rule) }; [System.IO.Directory]::SetAccessControl($env:RCFITO_PRIVATE_DIRECTORY,$acl)";
    command('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { env: { ...process.env, RCFITO_PRIVATE_DIRECTORY: directory } });
  } else {
    await chmod(directory, 0o700);
    if (((await lstat(directory)).mode & 0o777) !== 0o700) throw fail();
  }
  return directory;
}

async function inspectSource(directory) {
  await regular(directory, 'directory');
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = entry.name;
    if (/[\\\x00-\x1f\x7f:]/.test(name) || name === '.' || name === '..') throw fail();
    const path = join(directory, name), stat = await lstat(path);
    if (stat.isSymbolicLink()) throw fail();
    if (stat.isDirectory()) await inspectSource(path);
    else if (!stat.isFile()) throw fail();
  }
}
function octal(bytes) {
  const text = bytes.toString('ascii').replace(/\0.*$/, '').trim();
  if (!/^[0-7]*$/.test(text)) throw fail();
  const value = text ? Number.parseInt(text, 8) : 0;
  if (!Number.isSafeInteger(value) || value < 0) throw fail();
  return value;
}
function field(bytes) {
  const end = bytes.indexOf(0);
  const text = bytes.subarray(0, end < 0 ? bytes.length : end).toString('utf8');
  if (text.includes('\ufffd') || /[\\\x00-\x1f\x7f:]/.test(text)) throw fail();
  return text;
}
async function validateTar(path) {
  const file = await open(path, 'r');
  try {
    const { size: total } = await file.stat();
    if (total < 1024 || total % 512) throw fail();
    const names = new Set(); let offset = 0, files = 0;
    while (offset < total) {
      const block = Buffer.alloc(512);
      if ((await file.read(block, 0, 512, offset)).bytesRead !== 512) throw fail();
      if (block.every(byte => byte === 0)) {
        if (offset + 1024 > total) throw fail();
        const tail = Buffer.alloc(64 * 1024); let position = offset;
        while (position < total) {
          const read = await file.read(tail, 0, Math.min(tail.length, total - position), position);
          if (!read.bytesRead || !tail.subarray(0, read.bytesRead).every(byte => byte === 0)) throw fail();
          position += read.bytesRead;
        }
        return { files };
      }
      const checksum = octal(block.subarray(148, 156));
      let sum = 0; for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : block[i];
      if (sum !== checksum || block.subarray(257, 262).toString('ascii') !== 'ustar') throw fail();
      const type = block[156];
      if (![0, 48, 53].includes(type)) throw fail();
      const base = field(block.subarray(0, 100)), prefix = field(block.subarray(345, 500));
      let name = (prefix ? prefix + '/' : '') + base;
      while (name.startsWith('./')) name = name.slice(2);
      if (name.endsWith('/')) name = name.slice(0, -1);
      if (!name || name === '.') { if (type !== 53) throw fail(); }
      else {
        if (name.startsWith('/') || posix.normalize(name) !== name || name.split('/').some(part => !part || part === '..' || part === '.')) throw fail();
        const identity = process.platform === 'win32' ? name.toLowerCase() : name;
        if (names.has(identity)) throw fail();
        names.add(identity);
      }
      const size = octal(block.subarray(124, 136));
      if (type === 53 && size !== 0) throw fail();
      offset += 512 + Math.ceil(size / 512) * 512;
      if (offset > total) throw fail();
      if (type !== 53) files++;
    }
    throw fail();
  } finally { await file.close(); }
}
async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
async function temporaryDirectory(parent) {
  const path = await mkdtemp(join(parent, '.rcfito-private-'));
  await restrictPrivateDirectory(path);
  return path;
}
async function cleanup(path, parent) {
  if (!inside(parent, path) || !path.startsWith(join(parent, '.rcfito-private-'))) throw fail();
  await rm(path, { recursive: true, force: true });
}

export async function sealArchive({ sourceDirectory, archivePath, keyPath }) {
  const source = resolve(sourceDirectory), archive = resolve(archivePath), keyFile = resolve(keyPath);
  let temporary, key, keyCreated = false, archiveCreated = false;
  try {
    if (source === archive || archive === keyFile || inside(source, archive) || inside(source, keyFile) || await exists(archive) || await exists(keyFile)) throw fail();
    await inspectSource(source);
    const archiveParent = await restrictPrivateDirectory(dirname(archive));
    await restrictPrivateDirectory(dirname(keyFile));
    temporary = await temporaryDirectory(archiveParent);
    const tar = join(temporary, 'payload.tar');
    command('tar', ['--format=ustar', '-cf', tar, '-C', source, '.']);
    await chmod(tar, 0o600);
    const { files } = await validateTar(tar);
    key = randomBytes(32); const iv = randomBytes(12);
    const handle = await open(keyFile, 'wx', 0o600); keyCreated = true;
    try { await handle.writeFile(key); await handle.sync(); } finally { await handle.close(); }
    const encrypted = join(temporary, 'archive.enc');
    const target = await open(encrypted, 'wx', 0o600);
    try { await target.writeFile(Buffer.concat([magic, iv])); } finally { await target.close(); }
    const cipher = createCipheriv('aes-256-gcm', key, iv); cipher.setAAD(magic);
    await pipeline(createReadStream(tar), cipher, createWriteStream(encrypted, { flags: 'a', mode: 0o600 }));
    await appendFile(encrypted, cipher.getAuthTag());
    const flush = await open(encrypted, 'r+'); try { await flush.sync(); } finally { await flush.close(); }
    // Hard link publishes a complete file atomically and refuses an existing destination.
    await link(encrypted, archive); archiveCreated = true;
    return { version: 1, archivePath: archive, keyPath: keyFile, sizeBytes: (await lstat(archive)).size, sha256: await hashFile(archive), files };
  } catch {
    if (archiveCreated) await unlink(archive).catch(() => {});
    if (keyCreated) await unlink(keyFile).catch(() => {});
    throw fail();
  } finally {
    key?.fill(0);
    if (temporary) await cleanup(temporary, dirname(archive));
  }
}

export async function openArchive({ archivePath, keyPath, destinationDirectory }) {
  const archive = resolve(archivePath), keyFile = resolve(keyPath), destination = resolve(destinationDirectory);
  let temporary, key, created = false;
  try {
    if (await exists(destination) || inside(destination, archive) || inside(destination, keyFile)) throw fail();
    const archiveStat = await regular(archive, 'file'); await regular(keyFile, 'file');
    if (archiveStat.size < headerBytes + 16) throw fail();
    key = await readFile(keyFile); if (key.length !== 32) throw fail();
    const parent = await restrictPrivateDirectory(dirname(destination));
    temporary = await temporaryDirectory(parent);
    const input = await open(archive, 'r');
    const header = Buffer.alloc(headerBytes), tag = Buffer.alloc(16);
    try { await input.read(header, 0, header.length, 0); await input.read(tag, 0, 16, archiveStat.size - 16); } finally { await input.close(); }
    if (!header.subarray(0, magic.length).equals(magic)) throw fail();
    const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(magic.length));
    decipher.setAAD(magic); decipher.setAuthTag(tag);
    const tar = join(temporary, 'payload.tar');
    // The untrusted plaintext remains private and is never extracted before final GCM authentication.
    await pipeline(createReadStream(archive, { start: headerBytes, end: archiveStat.size - 17 }), decipher, createWriteStream(tar, { flags: 'wx', mode: 0o600 }));
    const { files } = await validateTar(tar);
    await mkdir(destination, { mode: 0o700 }); created = true;
    await restrictPrivateDirectory(destination);
    command('tar', ['-xf', tar, '-C', destination, '--no-same-owner', '--no-same-permissions']);
    await inspectSource(destination);
    if (process.platform !== 'win32') {
      async function modes(path) {
        await chmod(path, 0o700);
        for (const entry of await readdir(path, { withFileTypes: true })) {
          const target = join(path, entry.name);
          if (entry.isDirectory()) await modes(target); else await chmod(target, 0o600);
        }
      }
      await modes(destination);
    }
    return { version: 1, destinationDirectory: destination, files, archiveSha256: await hashFile(archive) };
  } catch {
    if (created) await rm(destination, { recursive: true, force: true }).catch(() => {});
    throw fail();
  } finally {
    key?.fill(0);
    if (temporary) await cleanup(temporary, dirname(destination));
  }
}
