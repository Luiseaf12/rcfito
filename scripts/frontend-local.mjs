import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runtime = resolve(root, '.artifacts/native-frontend');
const config = JSON.parse(readFileSync(resolve(root, 'public/rcfito-config.json'), 'utf8'));
if(config.mode!=='postgres')throw new Error('Se requiere configuración pública PostgreSQL.');
const key = config.key;
let anonymous = key?.startsWith('sb_publishable_');
try { anonymous ||= JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString()).role === 'anon'; } catch { /* Publishable keys are not JWTs. */ }
if (!anonymous) throw new Error('Falta una clave pública válida en la instalación local.');
mkdirSync(runtime,{recursive:true});
writeFileSync(resolve(runtime, 'frontend-config.json'), JSON.stringify({ mode: 'postgres', managed:true, url: '/supabase', key }) + '\n', { mode: 0o644 });
console.log('Conexión pública local preparada para el proxy /supabase. Ninguna clave privada se copia al frontend.');
