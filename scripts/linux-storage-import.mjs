import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLinuxBucket } from '../server/linux-bucket.mjs';

export async function importLinuxObject(args) {
  if (args.length !== 6 || args[0] !== '--directory' || args[2] !== '--key' || args[4] !== '--input') throw new Error('Usa --directory DIRECTORIO --key CLAVE --input ARCHIVO.');
  const [, directory, , key, , input] = args;
  const body = await readFile(input, 'utf8');
  if (Buffer.byteLength(body) > 65_536) throw new Error('Objeto demasiado grande.');
  const value = JSON.parse(body);
  if (key === 'rcfito/ai-settings.json' && (!value || value.version !== 1 || typeof value.ciphertext !== 'string' || typeof value.iv !== 'string' || Object.hasOwn(value, 'apiKey'))) throw new Error('Se requiere el objeto cifrado original de IA, sin claves en claro.');
  const bucket = await createLinuxBucket(directory);
  const saved = await bucket.put(key, body, { onlyIf: new Headers({ 'if-none-match': '*' }) });
  if (!saved) throw new Error('Ya existe el objeto; no se sobrescribió.');
  console.log('Objeto importado sin sobrescribir datos existentes. La validación de descifrado se hará al consultar la configuración con una sesión autorizada.');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await importLinuxObject(process.argv.slice(2)); }
  catch { console.error('Importación no confirmada. Revisa argumentos, objeto cifrado y permisos; no se muestran valores privados.'); process.exitCode = 1; }
}
