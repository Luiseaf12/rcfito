import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMigrations } from '../scripts/backend-local.mjs';
import { sharedBootstrapSql, sharedFinishSql, ownerFunctionsQuery } from '../scripts/lib/postgresql-shared.mjs';

// PostgreSQL real, fixtures ficticios, sin puertos, .env, SSH ni montajes de operación.
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..'),id=randomUUID();
const name=`rcfito-password-qa-${id}`,pythonName=`${name}-python`;
const databaseImage='postgres:17.2-bookworm@sha256:3267c505060a0052e5aa6e5175a7b41ab6b04da2f8c4540fc6e98a37210aa2d3';
const pythonImage='mcr.microsoft.com/playwright:v1.65.0-noble';
const artifact=join(root,'.artifacts/native-password-qa',id),snapshot=join(artifact,'python');
mkdirSync(snapshot,{recursive:true,mode:0o700});
const inputs=['test/native-user-password-sql.mjs','scripts/native-user-password.py','scripts/native-postgres-bootstrap.sql',
  'scripts/backend-local.mjs','scripts/lib/postgresql-shared.mjs','test/fixtures/native-http.sql',
  ...readdirSync(join(root,'supabase/migrations')).filter(file=>file.endsWith('.sql')).sort().map(file=>`supabase/migrations/${file}`)];
const hash=value=>createHash('sha256').update(value).digest('hex');
const manifest=()=>Object.fromEntries(inputs.map(file=>[file,hash(readFileSync(join(root,file)))]));
const sources=manifest(),sourceSha256=hash(JSON.stringify(sources));
copyFileSync(join(root,'scripts/native-user-password.py'),join(snapshot,'helper.py'));
writeFileSync(join(artifact,'sources.json'),JSON.stringify({sourceSha256,files:sources},null,2),{mode:0o600});
const receipt={ok:false,id,sourceSha256,fixtureOnly:true,databaseImage,checks:[],cleanup:false,
  limits:['Solo datos ficticios y PostgreSQL aislado; no modifica usuarios de operación.','No comprueba la TTY SSH del servidor ni el proxy HTTP.']};
const sleep=ms=>new Promise(done=>setTimeout(done,ms));
const quote=value=>`'${String(value).replaceAll("'","''")}'`;
function execute(command,args,input,allowFailure=false){
  const result=spawnSync(command,args,{cwd:root,input,encoding:'utf8',timeout:90_000,maxBuffer:8*1024*1024,windowsHide:true});
  if((result.error||result.status!==0)&&!allowFailure)throw new Error(`Falló ${command}: código ${result.error?.code??result.status}; salida privada omitida.`);
  return {code:result.error?-1:result.status,out:(result.stdout??'').trim(),err:result.stderr??''};
}
const docker=(args,input,allowFailure)=>execute('docker',args,input,allowFailure);
const psqlArgs=(user='admin',database='rcfito')=>['exec','-i',name,'psql','-h','127.0.0.1','-XqAt','-w','-U',user,'-d',database,'-v','ON_ERROR_STOP=1','-v','VERBOSITY=terse'];
const sql=(statement,{user='admin',database='rcfito',allowFailure=false}={})=>docker(psqlArgs(user,database),statement,allowFailure);
const json=(statement,options)=>{const output=sql(statement,options).out;return output===''?null:JSON.parse(output);};
const check=(description,condition)=>{assert.equal(Boolean(condition),true,description);receipt.checks.push(description);};
function openSql(user='admin'){
  const process=spawn('docker',psqlArgs(user),{cwd:root,windowsHide:true,stdio:['pipe','pipe','pipe']});
  let out='',err='';process.stdout.setEncoding('utf8').on('data',data=>out+=data);process.stderr.setEncoding('utf8').on('data',data=>err+=data);
  const done=new Promise((resolve,reject)=>{process.on('error',reject);process.on('close',code=>resolve({code,out:out.trim(),err}));});
  return {write:statement=>process.stdin.write(statement+'\n'),end:statement=>process.stdin.end(statement+'\n'),output:()=>out,done};
}
function asynchronousSql(statement,user='admin'){const session=openSql(user);session.end(statement);return session.done;}
async function until(description,predicate){
  const until=Date.now()+4000;while(Date.now()<until){if(predicate())return;await sleep(50);}
  throw new Error(`No se observó el estado esperado: ${description}`);
}
const adaptOwner=`DO $qa_owner$
DECLARE definitions jsonb; item jsonb; definition text; expected text:='current_user<>''postgres''';
BEGIN
 definitions:=(${ownerFunctionsQuery.trim().replace(/;$/,'')});
 IF jsonb_array_length(definitions)<>2 OR definitions->0->>'name'<>'guard_lot_correction'
  OR definitions->1->>'name'<>'lot_correction_allows' THEN RAISE EXCEPTION 'Guardas inesperadas'; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(definitions) LOOP
  definition:=item->>'definition';
  IF length(definition)-length(replace(definition,expected,''))<>length(expected) THEN RAISE EXCEPTION 'Guarda inesperada'; END IF;
  EXECUTE replace(definition,expected,'current_user<>''rcfito_owner''');
 END LOOP;
END $qa_owner$;`;
const business=()=>sql(String.raw`BEGIN READ ONLY;
SELECT format('SELECT jsonb_build_object(''table'',%L,''rows'',count(*),''hash'',md5(coalesce(string_agg(h,'''' ORDER BY h),''''))) FROM (SELECT md5(to_jsonb(t)::text) h FROM %I.%I t) q;',n.nspname||'.'||c.relname,n.nspname,c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname IN ('public','rcfito_private','auth') ORDER BY n.nspname,c.relname
\gexec
COMMIT;`).out;
const authSnapshot=()=>sql("SELECT jsonb_build_object('credentials',(SELECT jsonb_agg(to_jsonb(t) ORDER BY user_id) FROM rcfito_auth.credentials t),'families',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM rcfito_auth.session_families t),'sessions',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM rcfito_auth.sessions t));").out;
const pythonCode=String.raw`import importlib.util,json,sys
sys.dont_write_bytecode=True
assert sys.version_info[:2]==(3,12), 'Se requiere Python 3.12 real para crypt'
spec=importlib.util.spec_from_file_location('helper',sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
target={'id':'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02','email':'http-viewer@example.invalid'}
password='  Clave ficticia de QA 2026!  '
long_password='a'*120+'🌲Long-fixture-2026!'
v=m.make_verifier(password);lv=m.make_verifier(long_password)
print(json.dumps({'python':sys.version.split()[0],'target':target,'password':password,'longPassword':long_password,
 'lookup':m.build_lookup_sql(target['email']),'missing':m.build_lookup_sql('no-existe@example.invalid'),
 'injection':m.build_lookup_sql("x';drop-table@example.invalid"),
 'apply':m.build_apply_sql(target,v),'longApply':m.build_apply_sql(target,lv),
 'staleEmailApply':m.build_apply_sql(dict(target,email='otro@example.invalid'),v),
 'staleApply':m.build_apply_sql(dict(target,id='eeeeeeee-eeee-4eee-8eee-eeeeeeeeee99'),v)}))`;
let attempted=false,failure;
try{
  attempted=true;
  docker(['run','-d','--name',name,'--label','app=rcfito','--label','purpose=native-password-qa','--label',`rcfito.qa=${id}`,
    '--network','none','--env','POSTGRES_USER=admin','--env','POSTGRES_DB=rcfito','--env','POSTGRES_HOST_AUTH_METHOD=trust',
    '--tmpfs','/var/lib/postgresql/data:rw,noexec,nosuid,size=1g',databaseImage]);
  let ready=false;for(let attempt=0;attempt<80;attempt++){
    if(docker(['exec',name,'pg_isready','-h','127.0.0.1','-U','admin','-d','rcfito'],undefined,true).code===0){ready=true;break;}await sleep(100);
  }
  check('PostgreSQL aislado disponible',ready);
  receipt.databaseImageId=docker(['inspect',name,'--format','{{.Image}}']).out;
  const migrations=loadMigrations();check('17 migraciones originales',migrations.length===17);
  sql(`BEGIN;\n${sharedBootstrapSql}\nCREATE SCHEMA public AUTHORIZATION rcfito_owner;\nGRANT USAGE ON SCHEMA public TO anon,authenticated;\n${migrations.map(({body})=>body).join('\n')}\n${adaptOwner}\n${sharedFinishSql}\nCOMMIT;`);
  sql(readFileSync(join(root,'scripts/native-postgres-bootstrap.sql'),'utf8'));
  sql(`SET rcfito.qa='native-isolated';\n${readFileSync(join(root,'test/fixtures/native-http.sql'),'utf8')}`);
  const pythonResult=process.platform==='win32'
    ?docker(['run','--rm','--name',pythonName,'--label','app=rcfito','--label','purpose=native-password-qa','--label',`rcfito.qa=${id}`,
      '--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--mount',`type=bind,source=${snapshot},target=/qa,readonly`,
      '--entrypoint','python3',pythonImage,'-c',pythonCode,'/qa/helper.py'])
    :execute(process.env.PYTHON??'python3',['-c',pythonCode,join(snapshot,'helper.py')]);
  const fixture=JSON.parse(pythonResult.out);receipt.pythonVersion=fixture.python;
  check('crypt BLOWFISH real de Python 3.12',fixture.python.startsWith('3.12.'));
  const initialBusiness=business();
  const target=json(fixture.lookup);check('lookup real READ ONLY identifica cuenta',target.id===fixture.target.id&&target.role==='viewer'&&target.active===true);
  check('lookup ausente no produce filas',sql(fixture.missing).out==='');
  check('correo hostil no inyecta SQL',sql(fixture.injection).out===''&&business()===initialBusiness);
  const login=(password='Native-http-fixture-2026!')=>json(`SELECT rcfito_auth.login(${quote(fixture.target.email)},${quote(password)});`,{user:'rcfito_runtime'});
  const otherLogin=json("SELECT rcfito_auth.login('http-admin@example.invalid','Native-http-fixture-2026!');",{user:'rcfito_runtime'});
  const sessionA=login(),sessionB=login();
  check('dos familias previas activas',Boolean(sessionA?.access_token&&sessionB?.access_token));
  const otherBefore=sql(`SELECT jsonb_build_object('credential',(SELECT to_jsonb(t) FROM rcfito_auth.credentials t WHERE user_id='eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01'),'sessions',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM rcfito_auth.sessions t WHERE user_id='eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01'),'families',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM rcfito_auth.session_families t WHERE user_id='eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01'));`).out;
  const changed=json(fixture.apply);
  check('apply real cambia una credencial y revoca dos familias/sesiones',changed.ok===true&&changed.families_revoked===2&&changed.sessions_revoked===2&&changed.access_preserved===true);
  check('cuentas, perfiles, asignaciones y negocio conservados',business()===initialBusiness);
  check('contraseña anterior rechazada',login()===null);
  check('bcrypt_sha256 Python/PG acepta contraseña nueva con espacios',Boolean(login(fixture.password)?.access_token));
  check('bcrypt_sha256 rechaza normalizar espacios',login(fixture.password.trim())===null);
  for(const session of [sessionA,sessionB]){
    check('acceso anterior revocado',json(`SELECT rcfito_auth.user_info(${quote(session.access_token)});`,{user:'rcfito_runtime'})===null);
    check('refresh anterior revocado',json(`SELECT rcfito_auth.refresh(${quote(session.refresh_token)});`,{user:'rcfito_runtime'})===null);
  }
  const otherAfter=sql(`SELECT jsonb_build_object('credential',(SELECT to_jsonb(t) FROM rcfito_auth.credentials t WHERE user_id='eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01'),'sessions',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM rcfito_auth.sessions t WHERE user_id='eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01'),'families',(SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM rcfito_auth.session_families t WHERE user_id='eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01'));`).out;
  check('otras cuentas y sesiones no alteradas',otherBefore===otherAfter&&Boolean(otherLogin?.access_token));
  const staleBefore=authSnapshot();check('identidad obsoleta rechazada',sql(fixture.staleApply,{allowFailure:true}).code!==0);
  check('rechazo identidad atómico',authSnapshot()===staleBefore);
  check('correo de identidad modificado rechazado',sql(fixture.staleEmailApply,{allowFailure:true}).code!==0&&authSnapshot()===staleBefore);
  check('operador runtime rechazado sin cambios',sql(fixture.apply,{user:'rcfito_runtime',allowFailure:true}).code!==0&&authSnapshot()===staleBefore);
  sql('CREATE DATABASE rcfito_password_other;');
  sql("CREATE TABLE public.qa_marker(value text); INSERT INTO public.qa_marker VALUES('ficticio');",{database:'rcfito_password_other'});
  check('otra base rechazada por guarda antes de escribir',sql(fixture.apply,{database:'rcfito_password_other',allowFailure:true}).code!==0);
  check('otra base y credenciales originales intactas',sql('SELECT value FROM public.qa_marker;',{database:'rcfito_password_other'}).out==='ficticio'&&authSnapshot()===staleBefore);
  sql("CREATE FUNCTION rcfito_auth.qa_reject_revocation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Rechazo ficticio QA'; END $$; CREATE TRIGGER qa_reject BEFORE UPDATE ON rcfito_auth.session_families FOR EACH ROW EXECUTE FUNCTION rcfito_auth.qa_reject_revocation();");
  const rollbackBefore=authSnapshot();check('fallo posterior a credencial cancela apply',sql(fixture.longApply,{allowFailure:true}).code!==0);
  check('rollback conserva credencial y sesiones completas',authSnapshot()===rollbackBefore);
  sql('DROP TRIGGER qa_reject ON rcfito_auth.session_families; DROP FUNCTION rcfito_auth.qa_reject_revocation();');
  check('contraseña previa al rollback aún funciona',Boolean(login(fixture.password)?.access_token));
  json(fixture.longApply);
  check('Unicode y contraseña mayor de 72 bytes aceptados',Boolean(login(fixture.longPassword)?.access_token));
  check('sufijo después de 72 bytes distingue contraseñas',login(fixture.longPassword+'diferente')===null);
  check('configuración de cuenta y negocio siguen intactos',business()===initialBusiness);
  // El SELECT de login conserva AccessShare hasta COMMIT: el reset debe esperar y
  // después revocar también la sesión recién emitida, sin depender de una pausa fija.
  const heldLogin=openSql('rcfito_runtime');
  heldLogin.write(`BEGIN; SELECT rcfito_auth.login(${quote(fixture.target.email)},${quote(fixture.longPassword)}); SELECT 'LOGIN_LOCKED';`);
  await until('login abierto',()=>heldLogin.output().includes('LOGIN_LOCKED'));
  const concurrentSession=JSON.parse(heldLogin.output().trim().split(/\r?\n/)[0]);
  const resetPromise=asynchronousSql("SET application_name='rcfito-password-qa-login-reset';\n"+fixture.apply);
  await until('reset esperando a login',()=>json("SELECT to_jsonb(EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name='rcfito-password-qa-login-reset' AND wait_event_type='Lock'));"));
  check('reset concurrente espera el COMMIT de login',true);
  heldLogin.end('COMMIT;');check('login concurrente confirma sin errores',(await heldLogin.done).code===0);
  const resetResult=await resetPromise;check('reset concurrente confirma sin errores',resetResult.code===0&&JSON.parse(resetResult.out).ok===true);
  check('sesión emitida durante concurrencia queda revocada',json(`SELECT rcfito_auth.user_info(${quote(concurrentSession.access_token)});`,{user:'rcfito_runtime'})===null);
  check('refresh emitido durante concurrencia queda revocado',json(`SELECT rcfito_auth.refresh(${quote(concurrentSession.refresh_token)});`,{user:'rcfito_runtime'})===null);
  check('login con clave nueva funciona tras concurrencia',Boolean(login(fixture.password)?.access_token));
  check('login con clave anterior falla tras concurrencia',login(fixture.longPassword)===null);
  // Orden de rowmarks de refresh antes de que el reset adquiera la cuenta.
  // Acortar deadlock_timeout solo en la conexión ficticia de refresh elige esa
  // víctima de forma determinista y verifica que su rollback es completo.
  const refreshSource=login(fixture.password),heldRefresh=openSql();
  heldRefresh.write(`SET deadlock_timeout='50ms'; BEGIN;
    SELECT s.id FROM rcfito_auth.sessions s JOIN rcfito_auth.session_families f
    ON f.id=s.family_id AND f.user_id=s.user_id
    WHERE s.refresh_hash=rcfito_crypto.digest(${quote(refreshSource.refresh_token)},'sha256') FOR UPDATE OF s,f;
    SELECT 'REFRESH_LOCKED';`);
  await until('rowmarks de refresh abiertos',()=>heldRefresh.output().includes('REFRESH_LOCKED'));
  const resetRefresh=asynchronousSql("SET application_name='rcfito-password-qa-refresh-reset';\n"+fixture.longApply);
  await until('reset esperando a refresh',()=>json("SELECT to_jsonb(EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name='rcfito-password-qa-refresh-reset' AND wait_event_type='Lock'));"));
  heldRefresh.end(`SET SESSION AUTHORIZATION rcfito_runtime; SELECT rcfito_auth.refresh(${quote(refreshSource.refresh_token)}); COMMIT;`);
  const refreshResult=await heldRefresh.done,refreshResetResult=await resetRefresh;
  check('refresh concurrente cancela completamente ante deadlock',refreshResult.code!==0&&/deadlock detected/.test(refreshResult.err));
  check('reset concurrente a refresh confirma completo',refreshResetResult.code===0&&JSON.parse(refreshResetResult.out).ok===true);
  check('refresh bloqueado no conserva acceso ni renovación',json(`SELECT rcfito_auth.user_info(${quote(refreshSource.access_token)});`,{user:'rcfito_runtime'})===null
    &&json(`SELECT rcfito_auth.refresh(${quote(refreshSource.refresh_token)});`,{user:'rcfito_runtime'})===null);
  check('nueva clave tras refresh concurrente funciona',Boolean(login(fixture.longPassword)?.access_token)&&login(fixture.password)===null);
  check('concurrencia refresh conserva cuenta y negocio',business()===initialBusiness);
  // El operador puede cambiar credenciales de cuentas inactivas, conservando su
  // estado; el cambio nunca las reactiva ni modifica sus permisos.
  sql(`UPDATE public.profiles SET active=false WHERE id=${quote(fixture.target.id)};`);
  const inactiveBefore=business();const inactiveResult=json(fixture.longApply);
  check('reset no reactiva una cuenta deshabilitada',inactiveResult.active===false&&business()===inactiveBefore);
  check('cuenta deshabilitada sigue sin iniciar sesión',login(fixture.longPassword)===null);
  // No se conserva ningún password, verificador, token ni SQL privado en el recibo.
  check('identidad de fuentes estable',JSON.stringify(manifest())===JSON.stringify(sources));
}catch(error){failure=error;receipt.error=error.message;}
finally{
  const cleanup=[];
  for(const target of [pythonName,name])if(attempted){
    const probe=docker(['inspect',target,'--format','{{json .Config.Labels}}'],undefined,true);
    if(probe.code!==0){if(!/No such (?:object|container)/i.test(probe.err))cleanup.push('No se confirmó la ausencia de un recurso QA');continue;}
    const labels=JSON.parse(probe.out);
    if(labels.app!=='rcfito'||labels.purpose!=='native-password-qa'||labels['rcfito.qa']!==id){cleanup.push('Identidad ajena: se conserva recurso');continue;}
    if(docker(['rm','--force',target],undefined,true).code!==0)cleanup.push('No se retiró un recurso QA propio');
  }
  receipt.cleanup=cleanup.length===0;if(cleanup.length){receipt.cleanupErrors=cleanup;failure??=new Error('Limpieza QA pendiente');}
}
receipt.ok=!failure;receipt.finishedAt=new Date().toISOString();
writeFileSync(join(artifact,'receipt.json'),JSON.stringify(receipt,null,2),{mode:0o600});
if(failure){console.error(`${failure.message} Recibo: ${relative(root,join(artifact,'receipt.json'))}`);process.exitCode=1;}
else console.log(JSON.stringify({ok:true,checks:receipt.checks.length,python:receipt.pythonVersion,sourceSha256,receipt:relative(root,join(artifact,'receipt.json'))}));
