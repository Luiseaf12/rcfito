// Exportación privada de verificadores, nunca contraseñas ni sesiones.
import { spawn } from 'node:child_process';
import { readFile,writeFile,copyFile } from 'node:fs/promises';
import { join,resolve,dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { restrictPrivateDirectory } from './lib/backup-archive.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
if(process.argv.length!==3)throw new Error('Uso: node scripts/native-auth-export.mjs RUTA_RECIBO_QA_APROBADO');
const qaPath=resolve(process.argv[2]),qa=JSON.parse(await readFile(qaPath,'utf8'));
const qaSources=JSON.parse(await readFile(join(dirname(qaPath),'sources.json'),'utf8'));
if(qa.ok!==true||qa.sqlChecks<40||qa.httpChecks<10||qa.sourceSha256!==qaSources.sourceSha256)throw new Error('El ensayo nativo completo debe estar aprobado.');
for(const [file,expected] of Object.entries(qaSources.files))if(createHash('sha256').update(await readFile(join(root,file))).digest('hex')!==expected)throw new Error('Cambió una fuente desde el ensayo nativo; repetir verificación.');
const snapshot=join(root,'.artifacts/postgresql-export/2026-12-14T17-35-05.457Z');
const destination=join(root,'.artifacts/native-auth',new Date().toISOString().replaceAll(':','-'));
await restrictPrivateDirectory(destination);
const hash=value=>createHash('sha256').update(value).digest('hex');
let diagnostic=0;
async function command(executable,args,input) {
  const child=spawn(executable,args,{windowsHide:true,stdio:['pipe','pipe','pipe']});
  const out=[],err=[];child.stdout.on('data',v=>out.push(v));child.stderr.on('data',v=>err.push(v));child.stdin.on('error',()=>{});child.stdin.end(input);
  const timeout=setTimeout(()=>child.kill(),30_000);
  try{await new Promise((ok,no)=>{child.on('error',no);child.on('close',code=>code===0?ok():no(new Error('FAILED')));});return Buffer.concat(out).toString('utf8').trim();}
  catch{await writeFile(join(destination,`diagnostic-${++diagnostic}.private.log`),Buffer.concat([...err,...out]),{mode:0o600});throw new Error('No se confirmó la exportación privada. Revisar diagnóstico local.');}
  finally{clearTimeout(timeout);}
}
const ssh=process.platform==='win32'?join(process.env.WINDIR??'C:\\Windows','System32/OpenSSH/ssh.exe'):'ssh';
const labels=JSON.parse(await command('docker',['inspect','--format','{{json .Config.Labels}}','rcfito-db']));
if(labels?.['com.docker.compose.project']!=='rcfito-supabase')throw new Error('Fuente de credenciales inesperada.');
const targets=JSON.parse(await command(ssh,['-o','BatchMode=yes','-o','ConnectTimeout=10','-o','StrictHostKeyChecking=yes','administrator@192.168.20.13',
  'docker exec -i postgres-server psql -XqAt -w -U admin -d rcfito -v ON_ERROR_STOP=1'],
  "BEGIN READ ONLY; SELECT coalesce(jsonb_agg(jsonb_build_object('id',u.id,'email',u.email) ORDER BY u.id),'[]') FROM auth.users u JOIN public.profiles p ON p.id=u.id; COMMIT;"));
if(!targets.length||targets.some(r=>!/^[0-9a-f-]{36}$/i.test(r.id)||typeof r.email!=='string'))throw new Error('Identidades de destino inválidas.');
const source=JSON.parse(await command('docker',['exec','-i','rcfito-db','psql','-XqAt','-U','supabase_admin','-d','postgres','-v','ON_ERROR_STOP=1'],
  `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'email',email,'password_hash',encrypted_password) ORDER BY id),'[]') FROM auth.users WHERE id IN (${targets.map(r=>`'${r.id}'::uuid`).join(',')}); COMMIT;`));
if(source.length!==targets.length||source.some((r,i)=>r.id!==targets[i].id||r.email!==targets[i].email||!/^\$2a\$(0[4-9]|1[0-6])\$[./A-Za-z0-9]{53}$/.test(r.password_hash??'')))throw new Error('Las cuentas o verificadores originales no corresponden a la copia: no se exportan.');
const bytes=Buffer.from(JSON.stringify(source));
await writeFile(join(destination,'credentials.private.json'),bytes,{mode:0o600,flag:'wx'});
for(const name of ['restore.sql','target-checks.private.json','receipt.json'])await copyFile(join(snapshot,name),join(destination,name));
await copyFile(join(root,'scripts/native-postgres-bootstrap.sql'),join(destination,'native-postgres-bootstrap.sql'));
await copyFile(join(root,'scripts/native-postgres-provision.py'),join(destination,'native-postgres-provision.py'));
const receipt={createdAt:new Date().toISOString(),credentialsCount:source.length,credentialsSha256:hash(bytes),bootstrapSha256:hash(await readFile(join(destination,'native-postgres-bootstrap.sql'))),provisionSha256:hash(await readFile(join(destination,'native-postgres-provision.py'))),qaSourceSha256:qa.sourceSha256,source:'rcfito-db/Auth solo verificadores de las cuentas copiadas',target:'192.168.20.13/rcfito',businessDataCopied:false};
await writeFile(join(destination,'credentials-receipt.private.json'),JSON.stringify(receipt,null,2),{mode:0o600,flag:'wx'});
console.log(JSON.stringify({directory:destination,credentialsCount:source.length,bootstrapSha256:receipt.bootstrapSha256}));
