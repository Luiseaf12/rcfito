import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMigrations } from './backend-local.mjs';
import { sharedBootstrapSql, sharedFinishSql, ownerFunctionsQuery } from './lib/postgresql-shared.mjs';

// Solo fuentes y fixtures sintéticos. No lee .env, paquetes privados ni contenedores de operación.
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const id=randomUUID(),name=`rcfito-native-qa-${id}`,clientName=`${name}-http`,image=`rcfito-native-api-qa:${id}`;
const databaseImage='postgres:17.2-bookworm@sha256:3267c505060a0052e5aa6e5175a7b41ab6b04da2f8c4540fc6e98a37210aa2d3';
const artifact=join(root,'.artifacts/native-qa',id),context=join(artifact,'build-context'),harness=join(artifact,'harness');
mkdirSync(artifact,{recursive:true,mode:0o700});
let sequence=0,dbAttempted=false,imageAttempted=false,clientAttempted=false;
const hash=value=>createHash('sha256').update(value).digest('hex');
const publicServerFiles=readdirSync(join(root,'server')).filter(file=>file.endsWith('.mjs')).map(file=>`server/${file}`).sort();
const inputs=[
  'scripts/native-postgres-test.mjs','scripts/backend-local.mjs','scripts/lib/postgresql-shared.mjs',
  'scripts/native-postgres-bootstrap.sql','test/fixtures/native-postgres.sql','infra/postgres/Dockerfile.api',
  'package.json','package-lock.json','src/data/postgres-client.ts',...publicServerFiles,
  ...(existsSync(join(root,'test/fixtures/native-http.sql'))?['test/fixtures/native-http.sql']:[]),
  ...(existsSync(join(root,'test/native-postgres-http.mjs'))?['test/native-postgres-http.mjs']:[]),
  ...readdirSync(join(root,'supabase/migrations')).filter(file=>file.endsWith('.sql')).sort().map(file=>`supabase/migrations/${file}`),
];
const manifest=()=>Object.fromEntries([...new Set(inputs)].sort().map(file=>[file,hash(readFileSync(join(root,file)))]));
const initialManifest=manifest(),sourceSha256=hash(JSON.stringify(initialManifest));
writeFileSync(join(artifact,'sources.json'),JSON.stringify({sourceSha256,files:initialManifest},null,2),{mode:0o600});

function docker(args,input,{timeout=180_000,allowFailure=false,log=true}={}){
  const result=spawnSync('docker',args,{cwd:root,input,encoding:'utf8',maxBuffer:16*1024*1024,timeout,windowsHide:true});
  if(log)writeFileSync(join(artifact,`${String(++sequence).padStart(3,'0')}-docker.log`),(result.stdout??'')+(result.stderr??'')+(result.error?`\n${result.error.code??'PROCESS_ERROR'}`:''),{mode:0o600});
  if((result.error||result.status!==0)&&!allowFailure)throw new Error(`Falló el control Docker ${sequence}; diagnóstico en ${artifact}.`);
  return {out:(result.stdout??'').trim(),err:result.stderr??'',code:result.error?-1:result.status};
}
function sql(statement){return docker(['exec','-i',name,'psql','-h','127.0.0.1','-XqAt','-w','-U','admin','-d','rcfito','-v','ON_ERROR_STOP=1'],`SET search_path=pg_catalog;\n${statement}`);}
function labels(args){
  const probe=docker(args,undefined,{allowFailure:true});
  if(probe.code!==0){
    if(/No such (?:object|container|image)/i.test(probe.err))return null;
    throw new Error('No se pudo verificar la identidad de limpieza; se conserva el recurso.');
  }
  return JSON.parse(probe.out);
}
function removeContainer(target){
  const own=labels(['inspect',target,'--format','{{json .Config.Labels}}']);
  if(own===null)return;
  if(own.app!=='rcfito'||own.purpose!=='native-postgres-qa'||own['rcfito.qa']!==id)throw new Error('Contenedor sin identidad propia: se conserva.');
  docker(['rm','--force',target]);
}
function removeImage(){
  const own=labels(['image','inspect',image,'--format','{{json .Config.Labels}}']);
  if(own===null)return;
  if(own.app!=='rcfito'||own.purpose!=='native-postgres-qa'||own['rcfito.qa']!==id)throw new Error('Imagen sin identidad propia: se conserva.');
  docker(['image','rm',image]);
}
const businessSql=String.raw`SELECT format('SELECT jsonb_build_object(''table'',%L,''rows'',count(*),''hash'',md5(coalesce(string_agg(h,'''' ORDER BY h),''''))) FROM (SELECT md5(to_jsonb(t)::text) h FROM %I.%I t) q;',n.nspname||'.'||c.relname,n.nspname,c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname IN ('public','rcfito_private') ORDER BY n.nspname,c.relname
\gexec`;
const business=()=>sql(`BEGIN READ ONLY;\n${businessSql}\nCOMMIT;`).out;
const adaptOwner=`DO $qa_owner$
DECLARE definitions jsonb; item jsonb; definition text; expected text:='current_user<>''postgres''';
BEGIN
  definitions:=(${ownerFunctionsQuery.trim().replace(/;$/,'')});
  IF jsonb_array_length(definitions)<>2 OR definitions->0->>'name'<>'guard_lot_correction'
    OR definitions->1->>'name'<>'lot_correction_allows' THEN RAISE EXCEPTION 'Cambió el contrato de guardas de propietario'; END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(definitions) LOOP
    definition:=item->>'definition';
    IF length(definition)-length(replace(definition,expected,''))<>length(expected) THEN
      RAISE EXCEPTION 'Guarda de propietario inesperada'; END IF;
    EXECUTE replace(definition,expected,'current_user<>''rcfito_owner''');
  END LOOP;
END $qa_owner$;`;

const receipt={ok:false,id,sourceSha256,databaseImage,fixtureOnly:true,sqlChecks:0,httpChecks:0,linuxProxy:false,linuxHttpChecks:0,
  limits:['Sin datos reales, operación, inferencia real ni DNS/TLS exterior.','Ensayo nativo independiente de Supabase; entorno sintético PostgreSQL 17.2.']};
let failure;
try{
  const migrations=loadMigrations();
  if(migrations.length!==17)throw new Error('Cambió el conjunto de 17 migraciones: revisar el ensayo antes de continuar.');
  receipt.migrations=migrations.map(({version,sha256})=>({version,sha256}));
  dbAttempted=true;
  docker(['run','-d','--name',name,'--label','app=rcfito','--label','purpose=native-postgres-qa','--label',`rcfito.qa=${id}`,
    '--network','none','--env','POSTGRES_USER=admin','--env','POSTGRES_DB=rcfito','--env','POSTGRES_HOST_AUTH_METHOD=trust',
    '--tmpfs','/var/lib/postgresql/data:rw,noexec,nosuid,size=1g',databaseImage]);
  let ready=false;
  for(let attempt=0;attempt<80;attempt++){
    const probe=docker(['exec',name,'pg_isready','-h','127.0.0.1','-U','admin','-d','rcfito'],undefined,{timeout:5000,allowFailure:true,log:false});
    if(probe.code===0){ready=true;break;}
    await new Promise(done=>setTimeout(done,250));
  }
  if(!ready)throw new Error('El PostgreSQL aislado no quedó disponible dentro del límite.');
  receipt.databaseImageId=docker(['inspect',name,'--format','{{.Image}}']).out;
  sql(`BEGIN;\n${sharedBootstrapSql}\nCREATE SCHEMA public AUTHORIZATION rcfito_owner;\nGRANT USAGE ON SCHEMA public TO anon,authenticated;\n${migrations.map(({body})=>body).join('\n')}\n${adaptOwner}\n${sharedFinishSql}\nCOMMIT;`);
  const before=business();
  sql(readFileSync(join(root,'scripts/native-postgres-bootstrap.sql'),'utf8'));
  if(business()!==before)throw new Error('La instalación nativa alteró datos de negocio sintéticos preexistentes.');
  receipt.businessPreserved=true;
  const fixture=sql(`SET rcfito.qa='native-isolated';\n${readFileSync(join(root,'test/fixtures/native-postgres.sql'),'utf8')}`);
  receipt.sqlChecks=(fixture.err.match(/PASS:/g)??[]).length;
  if(receipt.sqlChecks<40)throw new Error('No se confirmó la batería SQL completa.');
  if(business()!==before)throw new Error('El fixture SQL no revirtió sus datos.');
  receipt.fixtureRolledBack=true;
  const hasHttp=existsSync(join(root,'test/fixtures/native-http.sql')),hasHarness=existsSync(join(root,'test/native-postgres-http.mjs'));
  if(hasHttp!==hasHarness)throw new Error('Falta una parte del ensayo HTTP; no se omite una preparación parcial.');
  if(hasHttp){
    sql(`SET rcfito.qa='native-isolated';\n${readFileSync(join(root,'test/fixtures/native-http.sql'),'utf8')}`);
    mkdirSync(context,{recursive:true,mode:0o700});mkdirSync(join(context,'server'),{recursive:true,mode:0o700});
    for(const file of ['package.json','package-lock.json'])copyFileSync(join(root,file),join(context,file));
    for(const file of publicServerFiles)copyFileSync(join(root,file),join(context,file));
    copyFileSync(join(root,'infra/postgres/Dockerfile.api'),join(context,'Dockerfile'));
    imageAttempted=true;
    docker(['build','--file',join(context,'Dockerfile'),'--tag',image,'--label','app=rcfito','--label','purpose=native-postgres-qa',
      '--label',`rcfito.qa=${id}`,'--build-arg',`RCFITO_REVISION=qa-${sourceSha256}`,context],undefined,{timeout:600_000});
    receipt.apiImageId=docker(['image','inspect',image,'--format','{{.Id}}']).out;
    mkdirSync(harness,{recursive:true,mode:0o755});
    copyFileSync(join(root,'test/native-postgres-http.mjs'),join(harness,'http.mjs'));
    copyFileSync(join(root,'src/data/postgres-client.ts'),join(harness,'postgres-client.ts'));
    clientAttempted=true;
    const client=docker(['run','--rm','--name',clientName,'--label','app=rcfito','--label','purpose=native-postgres-qa','--label',`rcfito.qa=${id}`,
      '--network',`container:${name}`,'--read-only','--tmpfs','/tmp:rw,noexec,nosuid,size=64m','--cap-drop','ALL',
      '--security-opt','no-new-privileges','--mount',`type=bind,source=${harness},target=/qa,readonly`,
      '--entrypoint','node',image,'/qa/http.mjs']);
    let http;
    try{http=JSON.parse(client.out.split(/\r?\n/).filter(Boolean).at(-1));}catch{throw new Error('El harness HTTP no produjo un recibo válido.');}
    if(http?.ok!==true||!Number.isInteger(http.checks)||http.checks<71||http.postgres!==true||http.sitesProxy!==true
      ||http.linuxProxy!==true||!Number.isInteger(http.linuxHttpChecks)||http.linuxHttpChecks<30)throw new Error('El ensayo HTTP no aprobó todos sus controles nativos, Sites y Linux.');
    receipt.httpChecks=http.checks;receipt.http=http;receipt.linuxProxy=true;receipt.linuxHttpChecks=http.linuxHttpChecks;
  }else receipt.httpSkipped='El fixture/harness HTTP aún no existen; solo se acredita SQL.';
  if(JSON.stringify(manifest())!==JSON.stringify(initialManifest))throw new Error('Cambió una fuente durante el ensayo: controles invalidados.');
}catch(error){
  failure=error;
  if(dbAttempted){try{docker(['logs','--tail','100',name],undefined,{allowFailure:true});}catch{/* Mantener el primer diagnóstico. */}}
}finally{
  const cleanup=[];
  if(clientAttempted)try{removeContainer(clientName);}catch(error){cleanup.push(error.message);}
  if(dbAttempted)try{removeContainer(name);}catch(error){cleanup.push(error.message);}
  if(imageAttempted)try{removeImage();}catch(error){cleanup.push(error.message);}
  receipt.cleanup=cleanup.length===0;
  if(cleanup.length){receipt.cleanupErrors=cleanup;failure??=new Error('Limpieza de recursos QA pendiente; se conservaron recursos sin identidad confirmada.');}
}
receipt.ok=!failure;receipt.finishedAt=new Date().toISOString();
if(failure)receipt.error=failure.message;
writeFileSync(join(artifact,'receipt.json'),JSON.stringify(receipt,null,2),{mode:0o600});
if(failure){console.error(failure.message);process.exitCode=1;}
else console.log(JSON.stringify({ok:true,sqlChecks:receipt.sqlChecks,httpChecks:receipt.httpChecks,linuxHttpChecks:receipt.linuxHttpChecks,linuxProxy:receipt.linuxProxy,sourceSha256,receipt:relative(root,join(artifact,'receipt.json'))}));
