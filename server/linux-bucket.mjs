import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, realpath, lstat, open, rename, unlink, rmdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';

const maximumBytes = 64 * 1024;
function acceptedKey(key) {
  return key === 'rcfito/ai-settings.json'
    || /^rcfito\/query-context\/v1\/[a-f0-9]{64}\.json$/.test(key)
    || /^rcfito\/query-cache\/v1\/[a-f0-9]{64}\/(?:[0-9]|[12][0-9]|3[01])\.json$/.test(key);
}
const digest = value => createHash('sha256').update(value).digest('hex');

// Local disk adapter for the subset of the R2 contract used by the existing handlers.
// A residual writer lock deliberately fails closed; never expire it while a writer may live.
export async function createLinuxBucket(directory) {
  const root = resolve(directory);
  await mkdir(root, { recursive: true, mode: 0o700 });
  if ((await lstat(root)).isSymbolicLink() || resolve(await realpath(root)) !== root) throw new Error('UNSAFE_STORAGE_DIRECTORY');
  function filename(key) {
    if (!acceptedKey(key)) throw new Error('UNSUPPORTED_STORAGE_KEY');
    return join(root, digest(key) + '.json');
  }
  async function get(key) {
    let file;
    try {
      file = await open(filename(key), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maximumBytes) throw new Error('INVALID_STORAGE_OBJECT');
      const bytes = await file.readFile();
      if (bytes.length > maximumBytes) throw new Error('INVALID_STORAGE_OBJECT');
      const body = bytes.toString('utf8');
      return { etag: digest(bytes), size: bytes.length, async json() { return JSON.parse(body); }, async text() { return body; } };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    } finally { await file?.close(); }
  }
  async function put(key, body, options = {}) {
    const target = filename(key);
    if (typeof body !== 'string' || Buffer.byteLength(body) > maximumBytes) throw new Error('INVALID_STORAGE_OBJECT');
    JSON.parse(body);
    const condition = options.onlyIf;
    if (condition && (!(condition instanceof Headers) || !condition.has('if-match') && condition.get('if-none-match') !== '*')) throw new Error('UNSUPPORTED_STORAGE_CONDITION');
    const lock = target + '.lock';
    try { await mkdir(lock, { mode: 0o700 }); }
    catch (error) {
      if (error.code === 'EEXIST' && condition) return null;
      if (error.code === 'EEXIST') throw new Error('STORAGE_WRITE_BUSY');
      throw error;
    }
    const temporary = join(root, '.' + randomUUID() + '.tmp');
    try {
      const current = await get(key);
      if (condition?.get('if-none-match') === '*' && current) return null;
      if (condition?.has('if-match') && condition.get('if-match') !== `"${current?.etag}"`) return null;
      const file = await open(temporary, 'wx', 0o600);
      try { await file.writeFile(body, 'utf8'); await file.sync(); }
      finally { await file.close(); }
      await rename(temporary, target);
      // Persist the directory entry on Linux before reporting a successful save.
      if (process.platform !== 'win32') {
        const directoryHandle = await open(root, 'r');
        try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
      }
      return { etag: digest(Buffer.from(body)) };
    } finally {
      await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
      await rmdir(lock);
    }
  }
  return { get, put };
}
