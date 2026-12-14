// Copied to a secret-free /qa harness by native-postgres-test.mjs.
import assert from 'node:assert/strict';
import { createPostgresApplication,createPostgresHttpServer,loadPostgresConfiguration } from '/app/server/postgres-server.mjs';
import { createPostgresAuth } from '/app/server/postgres-auth.mjs';
import { createPostgresData,POSTGRES_TABLES,POSTGRES_RPCS } from '/app/server/postgres-data.mjs';
import { createSiteWorker } from '/app/server/site-worker.mjs';
import { createLinuxHttpServer,loadLinuxConfiguration } from '/app/server/linux-server.mjs';
import { createPostgresClient } from './postgres-client.ts';
import { writeFile,chmod,readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';

let passed=0,linuxHttpChecks=0,workspaceStartupChecks=0,linuxServer;
const workspaceStartups=[];
function check(value,message){assert.ok(value,message);passed++;}
function linuxCheck(value,message){check(value,message);linuxHttpChecks++;}
function startupCheck(value,message){linuxCheck(value,message);workspaceStartupChecks++;}
const adminId='eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01',viewerId='eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02',unit='eeeeeeee-eeee-4eee-8eee-eeeeeeeeee11';
await writeFile('/tmp/native-fixture-password','Native-runtime-fixture-only-2026!',{mode:0o600});
await chmod('/tmp/native-fixture-password',0o600);
const config=await loadPostgresConfiguration({RCFITO_PUBLIC_ORIGIN:'http://localhost',RCFITO_DATABASE_HOST:'127.0.0.1',RCFITO_DATABASE_PORT:'5432',RCFITO_DATABASE_NAME:'rcfito',RCFITO_DATABASE_USER:'rcfito_runtime',RCFITO_DATABASE_PASSWORD_FILE:'/tmp/native-fixture-password'});
const services={auth:createPostgresAuth({pool:config.pool}),data:createPostgresData({pool:config.pool}),health:()=>config.pool.query('SELECT 1')};
const app=createPostgresApplication(config,services),server=createPostgresHttpServer(config,services);
await new Promise(done=>server.listen(0,'127.0.0.1',done));
const base=`http://127.0.0.1:${server.address().port}`;
const native=(email)=>{
 const map=new Map();const storage={getItem:key=>map.get(key)??null,setItem:(key,value)=>map.set(key,value),removeItem:key=>map.delete(key)};
 return createPostgresClient({url:base,key:'public-routing-marker',backend:'postgres'},{storage,storageKey:email});
};
async function raw(path,method='GET',body,token,extra={}){
 const response=await fetch(base+path,{method,headers:{'content-type':'application/json',...(token?{authorization:`Bearer ${token}`} : {}),...extra},...(body===undefined?{}:{body:JSON.stringify(body)})});
 return {status:response.status,body:await response.json()};
}
try {
 const admin=native('admin'),viewer=native('viewer');
 check((await raw('/auth/v1/health')).status===200,'health');
 check((await admin.auth.signInWithPassword({email:'http-admin@example.invalid',password:'Native-http-fixture-2026!'})).error===null,'legacy admin login');
 check((await viewer.auth.signInWithPassword({email:'http-viewer@example.invalid',password:'Native-http-fixture-2026!'})).error===null,'legacy viewer login');
 const a=(await admin.auth.getSession()).data.session,v=(await viewer.auth.getSession()).data.session;
 check(a.user.id===adminId&&v.user.id===viewerId,'identity');
 const [all,assigned]=await Promise.all([admin.from('agricultural_units').select('*'),viewer.from('agricultural_units').select('*')]);
 check(all.data.length===2&&assigned.data.length===1&&assigned.data[0].id===unit,'RLS isolates units');
 check((await viewer.from('agricultural_units').insert({code:'BAD',name:'No autorizado'})).error?.code==='42501','viewer cannot insert');
 const malicious="Nombre ficticio '; DROP TABLE public.profiles; --";
 check(!(await admin.from('brands').insert({code:'HTTP_B',name:malicious})).error,'native insert no paging');
 const brands=await admin.from('brands').select('id,name').eq('code','HTTP_B').single();
 check(brands.data.name===malicious,'query parameterization');
 check((await admin.from('brands').update({name:'Marca HTTP corregida'}).eq('id',brands.data.id).select('id').single()).data.id===brands.data.id,'native update returning');
 check((await admin.from('brands').delete().eq('id',brands.data.id).select('id').single()).data.id===brands.data.id,'native delete returning');
 check((await viewer.from('user_preferences').upsert({user_id:viewerId,theme:'dark'},{onConflict:'user_id'}).select('theme').single()).data.theme==='dark','preferences upsert');
 check((await viewer.from('user_preferences').upsert({user_id:adminId,theme:'dark'},{onConflict:'user_id'}).select('theme').single()).error?.code==='42501','cannot overwrite other preferences');
 for(const table of Object.keys(POSTGRES_TABLES)) {
   const result=await admin.from(table).select('*').range(0,499);
   check(!result.error,`workspace table ${table}: ${result.error?.message}`);
 }
 const refs=await viewer.rpc('menu_reference_catalogs');check(!refs.error,'menu references');
 check(!(await admin.rpc('catalog_product_classifications')).error,'inherited classifications');
 const project=await admin.rpc('create_sowing_project',{p_data:{agricultural_unit_id:unit,name:'Proyecto HTTP ficticio',season:'2026',start_date:'2026-12-14'}});
 check(!project.error&&typeof project.data==='string','create project RPC');
 check((await admin.from('sowing_projects').select('start_date').eq('id',project.data).single()).data.start_date==='2026-12-14','DATE stays civil string');
 const lot=await admin.rpc('create_project_lot',{p_data:{project_id:project.data,field_id:'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee13',code:'HTTP_L',name:'Malla HTTP ficticia',area_ha:5,infrastructure_type_id:'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee14'}});
 check(!lot.error,'create lot RPC');
 check(!(await admin.rpc('correct_project_lot',{p_data:{id:'eeeeeeee-eeee-4eee-8eee-eeeeeeeeee15',lot_id:lot.data,expected_version:0,name:'Malla HTTP corregida',reason:'Prueba HTTP ficticia'}})).error,'correct lot owner guard');
 check((await viewer.rpc('create_sowing_project',{p_data:{agricultural_unit_id:unit,name:'No autorizado',season:'2027'}})).error?.code==='42501','viewer RPC denied');
 const long='L'.repeat(200)+'-Tail!';
 const created=await admin.functions.invoke('admin-create-user',{body:{email:'http-created@example.invalid',display_name:'Persona HTTP ficticia',password:long,role:'viewer',agricultural_unit_ids:[unit],menu_permissions:['summary','catalog:agricultural_units']}});
 check(!created.error&&created.data.id,'admin native user creation');
 const newcomer=native('new');check(!(await newcomer.auth.signInWithPassword({email:'http-created@example.invalid',password:long})).error,'long password login');
 check((await native('bad').auth.signInWithPassword({email:'http-created@example.invalid',password:'L'.repeat(200)+'-Wrong!'})).error,'long suffix matters');
 check((await raw('/rest/v1/query','POST',{table:'auth.users'},a.access_token)).status===400,'private schema not exposed');
 check((await raw('/rest/v1/rpc/issue_session','POST',{},a.access_token)).status===400,'cannot issue sessions via RPC');
 check((await raw('/rest/v1/query','POST',{table:'profiles'},'0'.repeat(64))).status===401,'fake opaque denied');
 check((await raw('/auth/v1/user','GET',undefined,a.access_token,{origin:'https://attacker.invalid'})).status===403,'origin denied');
 check((await raw('/auth/v1/admin')).status===404,'admin path blocked');
 const idle=await config.pool.query('SELECT auth.uid() AS id');check(idle.rows[0].id===null,'pool identity does not persist');
 const stamp=await viewer.rpc('application_query_stamp');check(!stamp.error,'query stamp RPC');
 const history=await viewer.rpc('application_query',{p_query:{operation:'historial'}});
 check(!history.error,`structured query RPC: ${history.error?.message}`);
 const now=Date.now();
 const worker=createSiteWorker({}, {key:'public-routing-marker',mode:'postgres'}, {now:()=>now,fetch:async(url,options)=>fetch(base+new URL(url).pathname+new URL(url).search,options)});
 const env={BUCKET:{get:async()=>({json:async()=>({url:'https://native-qa.trycloudflare.com',updatedAt:now,expiresAt:now+120000})})}};
 const publicConfig=await worker.fetch(new Request('https://site.invalid/rcfito-config.json'),env);check((await publicConfig.json()).mode==='postgres','Sites native configuration');
 const bridge=await worker.fetch(new Request('https://site.invalid/supabase/rest/v1/profiles?id=eq.'+viewerId+'&select=role,active,menu_permissions',{headers:{authorization:'Bearer '+v.access_token}}),env);
 check(bridge.status===200&&(await bridge.json())[0].role==='viewer','Sites to native profile bridge');
 const renewed=await raw('/auth/v1/token?grant_type=refresh_token','POST',{refresh_token:v.refresh_token});check(renewed.status===200,'HTTP refresh');
 check((await raw('/auth/v1/user','GET',undefined,v.access_token)).status===401,'old access revoked after rotation');
 check((await raw('/auth/v1/logout','POST',{},v.access_token)).status===200,'logout old token family');
 check((await raw('/auth/v1/user','GET',undefined,renewed.body.access_token)).status===401,'rotated child revoked');
 check((await raw('/auth/v1/token?grant_type=refresh_token','POST',{refresh_token:renewed.body.refresh_token})).status===401,'rotated refresh revoked');
 check((await raw('/auth/v1/user','GET',undefined,a.access_token)).status===200,'other session retained');

 // Real Linux HTTP gateway -> existing native HTTP API -> PostgreSQL/RLS.
 // Only the external inference service is simulated; identities, SQL and sessions are real.
 const linuxOrigin='https://rc.passa.com.mx',linuxKey='sb_publishable_native_fixture';
 const aiSecret='Linux-native-fixture-root-secret-at-least-32-characters';
 const providerKey='Linux-fictitious-provider-key-only-2026';
 await writeFile('/tmp/linux-fixture-root',aiSecret,{mode:0o600});
 const linuxEnv={RCFITO_BACKEND_MODE:'postgres',RCFITO_PUBLIC_ORIGIN:linuxOrigin,RCFITO_BACKEND_URL:base,
   RCFITO_PUBLIC_KEY:linuxKey,RCFITO_AI_CONFIG_SECRET_FILE:'/tmp/linux-fixture-root',RCFITO_API_DATA_DIR:'/tmp/linux-native-storage'};
 let startupProbe;
 const linuxFetch=async(url,options={})=>{
   if(url.startsWith(base+'/')) {
     const headers=new Headers(options.headers);
     for(const name of ['origin','cookie','oai-sites-authorization'])assert.equal(headers.has(name),false,`No private/browser header forwarded: ${name}`);
     const probe=startupProbe;
     if(probe&&new URL(url).pathname==='/rest/v1/query'){
       probe.entered++;probe.active++;probe.maximum=Math.max(probe.maximum,probe.active);
       if(probe.entered===4)probe.ready.resolve();
       try{await probe.gate.promise;return await fetch(url,options);}finally{probe.active--;}
     }
     return fetch(url,options);
   }
   assert.equal(url,'https://api.openai.com/v1/responses','Only synthetic inference is allowed outside the native API');
   assert.equal(new Headers(options.headers).get('authorization'),'Bearer '+providerKey);
   const body=JSON.parse(options.body);
   assert.equal(body.text.format.name,'rcfito_ai_configuration_test');
   return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:'{"ok":true}'}]}]});
 };
 async function startLinux() {
   linuxServer=createLinuxHttpServer(await loadLinuxConfiguration(linuxEnv),{fetch:linuxFetch});
   await new Promise(done=>linuxServer.listen(0,'127.0.0.1',done));
 }
 async function closeLinux() {
   const current=linuxServer;linuxServer=undefined;
   await new Promise(done=>{current.close(done);current.closeAllConnections();});
 }
 async function gateway(path,method='GET',body,token,extra={}) {
   // Fetch deliberately ignores Host overrides; use a real raw HTTP client to
   // exercise the domain Nginx will forward while dialing the isolated loopback.
   return new Promise((resolve,reject)=>{
     const request=httpRequest({hostname:'127.0.0.1',port:linuxServer.address().port,path,method,
       headers:{host:new URL(linuxOrigin).host,origin:linuxOrigin,'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{}),...extra}},response=>{
       let text='';response.setEncoding('utf8');response.on('data',chunk=>text+=chunk);
       response.on('end',()=>{try{resolve({status:response.statusCode,body:JSON.parse(text)});}catch(error){reject(error);}});
     });
     request.on('error',reject);request.setTimeout(20000,()=>request.destroy(new Error('Linux fixture request timed out')));
     request.end(body===undefined?undefined:JSON.stringify(body));
   });
 }
 await startLinux();
 const linuxPublic=await gateway('/rcfito-config.json');
 linuxCheck(linuxPublic.status===200&&JSON.stringify(linuxPublic.body)===JSON.stringify({mode:'postgres',managed:true,url:'/supabase',key:linuxKey}),'Linux native public configuration');
 linuxCheck((await gateway('/rcfito-config.json','GET',undefined,undefined,{host:'foreign.invalid'})).status===404,'Linux foreign Host denied');
 linuxCheck((await gateway('/supabase/auth/v1/health')).status===200,'Linux native health bridge');
 const linuxAdmin=await gateway('/supabase/auth/v1/token?grant_type=password','POST',{email:'http-admin@example.invalid',password:'Native-http-fixture-2026!'});
 const linuxViewer=await gateway('/supabase/auth/v1/token?grant_type=password','POST',{email:'http-viewer@example.invalid',password:'Native-http-fixture-2026!'});
 linuxCheck(linuxAdmin.status===200&&/^[a-f0-9]{64}$/.test(linuxAdmin.body.access_token)&&linuxAdmin.body.user.id===adminId,'Linux admin opaque login');
 linuxCheck(linuxViewer.status===200&&/^[a-f0-9]{64}$/.test(linuxViewer.body.access_token)&&linuxViewer.body.user.id===viewerId,'Linux viewer opaque login');
 const la=linuxAdmin.body,lv=linuxViewer.body;
 // Reproduce the workspace/appearance burst through the actual Linux HTTP
 // wrapper, native HTTP wrapper, SQL and RLS. Only dialing is adapted so the
 // production Host/Origin reach the isolated loopback gateway.
 async function workspaceStartup(label,session){
   const tables=Object.keys(POSTGRES_TABLES).filter(table=>table!=='user_preferences');
   assert.equal(tables.length,30,'The workspace burst must retain all 30 tables');
   const queries=tables.map(table=>({table,action:'select',columns:'*',equals:[],
     order:POSTGRES_TABLES[table].key.map(column=>({column,ascending:true})),offset:0,limit:500,cardinality:'many'}));
   const expected=await Promise.all(queries.map(query=>services.data.query(session.access_token,query)));
   const appearanceQuery={table:'user_preferences',action:'select',columns:['theme'],equals:[{column:'user_id',value:session.user.id}],order:[],offset:0,limit:500,cardinality:'maybeOne'};
   const expectedAppearance=await services.data.query(session.access_token,appearanceQuery);
   const storageKey=`startup-${label}`,saved=new Map([[storageKey,JSON.stringify(session)]]);
   const storage={getItem:key=>saved.get(key)??null,setItem:(key,value)=>saved.set(key,value),removeItem:key=>saved.delete(key)};
   const counts=new Map();let active=0,maximum=0;
   const transport=async(url,options)=>{
     const target=new URL(url);assert.equal(target.origin,linuxOrigin);
     assert.equal(target.pathname,'/supabase/rest/v1/query');
     const table=JSON.parse(options.body).table;counts.set(table,(counts.get(table)??0)+1);
     active++;maximum=Math.max(maximum,active);
     try{return await new Promise((resolve,reject)=>{
       const request=httpRequest({hostname:'127.0.0.1',port:linuxServer.address().port,path:target.pathname+target.search,method:options.method,
         headers:{...Object.fromEntries(new Headers(options.headers)),host:new URL(linuxOrigin).host,origin:linuxOrigin}},response=>{
         const chunks=[];response.on('data',chunk=>chunks.push(chunk));response.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:response.statusCode,headers:response.headers})));
       });
       request.on('error',reject);request.setTimeout(20000,()=>request.destroy(new Error('Workspace fixture request timed out')));request.end(options.body);
     });}finally{active--;}
   };
   const client=createPostgresClient({url:linuxOrigin+'/supabase',key:linuxKey,backend:'postgres'},{storage,storageKey,fetch:transport});
   const probe={ready:Promise.withResolvers(),gate:Promise.withResolvers(),entered:0,active:0,maximum:0};startupProbe=probe;
   const reads=queries.map(query=>{
     let builder=client.from(query.table).select('*');for(const {column} of query.order)builder=builder.order(column);
     return builder.range(0,499);
   });
   const burst=Promise.all([...reads,client.from('user_preferences').select('theme').eq('user_id',session.user.id).maybeSingle()]);
   let deadline;
   try{
     await Promise.race([probe.ready.promise,new Promise((_,reject)=>{deadline=setTimeout(()=>reject(new Error('Workspace barrier did not reach four real backend requests')),20000);})]);
     // All 31 PromiseLike reads are scheduled before the server can signal this
     // I/O barrier. Holding those responses makes a missing queue fail without
     // relying on database speed or on a fixed pause between requests.
     startupCheck([...counts.values()].reduce((sum,value)=>sum+value,0)===4,`Linux ${label} startup holds exactly four transport requests while 27 wait`);
     startupCheck(probe.entered===4&&probe.maximum===4,`Linux ${label} startup holds four actual native backend requests`);
   }finally{clearTimeout(deadline);probe.gate.resolve();}
   let results;try{results=await burst;}finally{startupProbe=undefined;}
   startupCheck(results.every(result=>result.error===null),`Linux ${label} startup completes all workspace and appearance requests`);
   startupCheck(results.length===31&&results.slice(0,30).every(result=>Array.isArray(result.data)),`Linux ${label} startup returns all 30 table arrays and appearance`);
   startupCheck(maximum===4&&probe.maximum===4,`Linux ${label} startup never exceeds four requests in flight`);
   startupCheck(counts.size===31&&[...counts.values()].every(value=>value===1),`Linux ${label} startup executes each table exactly once without retries`);
   assert.deepEqual(results.slice(0,30).map(result=>result.data),expected,`Linux ${label} startup preserves complete SQL/RLS rows`);
   startupCheck(true,`Linux ${label} startup preserves every expected SQL/RLS row`);
   assert.deepEqual(results[30].data,expectedAppearance,`Linux ${label} startup preserves own appearance`);
   startupCheck(true,`Linux ${label} startup preserves own saved appearance`);
   const loaded=Object.fromEntries(tables.map((table,index)=>[table,results[index].data]));
   const profile=loaded.profiles.find(row=>row.id===session.user.id);
   startupCheck(profile?.active===true&&profile.role===label&&(label==='admin'||profile.menu_permissions.includes('queries')),`Linux ${label} startup retains active identity, role and menu permissions`);
   startupCheck(loaded.agricultural_units.length===(label==='admin'?2:1)&&loaded.agricultural_units.some(row=>row.id===unit),`Linux ${label} startup retains assigned agricultural scope`);
   startupCheck(loaded.user_agricultural_units.some(row=>row.user_id===viewerId&&row.agricultural_unit_id===unit),`Linux ${label} startup retains the viewer assignment`);
   workspaceStartups.push({role:label,requests:[...counts.values()].reduce((sum,value)=>sum+value,0),maxTransportInFlight:maximum,maxBackendInFlight:probe.maximum,tables:tables.length,appearance:true,retries:0});
 }
 await workspaceStartup('admin',la);
 await workspaceStartup('viewer',lv);
 const units={table:'agricultural_units',action:'select',columns:['id','name']};
 const [linuxAll,linuxAssigned]=await Promise.all([gateway('/supabase/rest/v1/query','POST',units,la.access_token),gateway('/supabase/rest/v1/query','POST',units,lv.access_token)]);
 linuxCheck(linuxAll.status===200&&linuxAll.body.length===2,'Linux administrator sees both units through real RLS');
 linuxCheck(linuxAssigned.status===200&&linuxAssigned.body.length===1&&linuxAssigned.body[0].id===unit,'Linux reader sees only assigned unit through real RLS');
 const writeDenied=await gateway('/supabase/rest/v1/query','POST',{table:'agricultural_units',action:'insert',values:{code:'LINUX_DENIED',name:'No autorizado'}},lv.access_token);
 linuxCheck(writeDenied.status===403&&writeDenied.body.code==='42501','Linux viewer insert rejected by PostgreSQL');
 const adminSettings=await gateway('/api/ai-settings','GET',undefined,la.access_token);
 linuxCheck(adminSettings.status===200&&adminSettings.body.storageReady===true&&adminSettings.body.configured===false,'Linux admin opens unconfigured private IA storage');
 linuxCheck(!JSON.stringify(adminSettings.body).includes(aiSecret),'Linux settings never expose root secret');
 linuxCheck((await gateway('/api/ai-settings','GET',undefined,lv.access_token)).status===403,'Linux viewer cannot configure IA with native profile');
 linuxCheck((await gateway('/api/application-draft','POST',{message:'Texto ficticio'},lv.access_token)).status===403,'Linux viewer cannot generate capture');
 const linuxHistory=await gateway('/api/application-query','POST',{query:{operation:'historial'}},lv.access_token);
 linuxCheck(linuxHistory.status===200&&typeof linuxHistory.body.result.revision==='string','Linux application query uses real RPC/RLS with query permission');
 linuxCheck((await gateway('/api/application-query','POST',{query:{operation:'historial'}},undefined)).status===401,'Linux anonymous application query denied');
 const noQuery=await gateway('/api/application-query','POST',{query:{operation:'historial'}},'0'.repeat(64));
 linuxCheck(noQuery.status===401,'Linux forged native identity denied before SQL query');
 const profile=(await admin.from('profiles').select('access_version,menu_permissions').eq('id',viewerId).single()).data;
 async function updateViewer(active,menus,version) {
   return gateway('/supabase/rest/v1/rpc/set_user_menu_access','POST',{p_user_id:viewerId,p_role:'viewer',p_active:active,
     p_agricultural_unit_ids:[unit],p_menu_permissions:menus,p_expected_version:version},la.access_token);
 }
 linuxCheck((await updateViewer(true,profile.menu_permissions.filter(menu=>menu!=='queries'),profile.access_version)).status===200,'Linux admin updates real menu permissions');
 linuxCheck((await gateway('/api/application-query','POST',{query:{operation:'historial'}},lv.access_token)).status===403,'Linux removed query menu takes effect immediately');
 linuxCheck((await updateViewer(false,profile.menu_permissions,profile.access_version+1)).status===200,'Linux admin deactivates fixture profile through guarded RPC');
 linuxCheck((await gateway('/supabase/auth/v1/user','GET',undefined,lv.access_token)).status===401,'Linux inactive profile loses native identity immediately');
 linuxCheck((await gateway('/api/application-query','POST',{query:{operation:'historial'}},lv.access_token)).status===401,'Linux inactive profile loses IA query access');
 linuxCheck((await gateway('/supabase/auth/v1/token?grant_type=refresh_token','POST',{refresh_token:lv.refresh_token})).status===401,'Linux inactive profile cannot renew session');
 linuxCheck((await updateViewer(true,profile.menu_permissions,profile.access_version+2)).status===200,'Linux administrator restores isolated fixture profile');
 const activeViewer=await gateway('/supabase/auth/v1/token?grant_type=password','POST',{email:'http-viewer@example.invalid',password:'Native-http-fixture-2026!'});
 linuxCheck(activeViewer.status===200,'Linux viewer can sign in after explicit reactivation');
 const proof=await gateway('/api/ai-settings/test','POST',{apiKey:providerKey,model:'fixture-model',revision:null},la.access_token);
 linuxCheck(proof.status===200&&typeof proof.body.testToken==='string','Linux IA verifies synthetic provider with native administrator');
 const saved=await gateway('/api/ai-settings','PUT',{apiKey:providerKey,model:'fixture-model',revision:null,testToken:proof.body.testToken},la.access_token);
 linuxCheck(saved.status===200&&saved.body.source==='saved'&&saved.body.configured===true,'Linux encrypts IA configuration into persistent storage');
 const aiObjectName=createHash('sha256').update('rcfito/ai-settings.json').digest('hex')+'.json';
 const disk=await readFile('/tmp/linux-native-storage/'+aiObjectName,'utf8');
 linuxCheck(!disk.includes(providerKey)&&!disk.includes(aiSecret),'Linux persistent IA object contains neither plaintext secret');
 await closeLinux();await startLinux();
 const reopened=await gateway('/api/ai-settings','GET',undefined,la.access_token);
 linuxCheck(reopened.status===200&&reopened.body.revision===saved.body.revision&&reopened.body.model==='fixture-model','Linux IA configuration survives gateway restart and decrypts with original root');
 linuxCheck(!JSON.stringify(reopened.body).includes(providerKey)&&!JSON.stringify(reopened.body).includes(aiSecret),'Linux recovered settings expose only sanitized metadata');
 const rotation=await gateway('/supabase/auth/v1/token?grant_type=refresh_token','POST',{refresh_token:activeViewer.body.refresh_token});
 linuxCheck(rotation.status===200,'Linux native refresh rotates tokens');
 linuxCheck((await gateway('/supabase/auth/v1/user','GET',undefined,activeViewer.body.access_token)).status===401,'Linux old access revoked after refresh');
 linuxCheck((await gateway('/supabase/auth/v1/logout','POST',{},activeViewer.body.access_token)).status===200,'Linux logout with old token revokes entire session family');
 linuxCheck((await gateway('/supabase/auth/v1/user','GET',undefined,rotation.body.access_token)).status===401,'Linux refreshed access rejected after family logout');
 linuxCheck((await gateway('/supabase/auth/v1/token?grant_type=refresh_token','POST',{refresh_token:rotation.body.refresh_token})).status===401,'Linux refreshed renewal rejected after family logout');
 linuxCheck((await raw('/auth/v1/user','GET',undefined,a.access_token)).status===200,'Linux session operations preserve existing Sites-compatible session');
 linuxCheck((await gateway('/supabase/auth/v1/logout','POST',{},la.access_token)).status===200,'Linux admin logs out');
 linuxCheck((await gateway('/supabase/auth/v1/user','GET',undefined,la.access_token)).status===401,'Linux admin access revoked');
 linuxCheck((await raw('/auth/v1/user','GET',undefined,a.access_token)).status===200,'Other administrator family retained across Linux logout');
 await closeLinux();

 check(!(await admin.auth.signOut()).error,'native logout');
 check((await admin.auth.getSession()).data.session===null,'logout clears frontend session');
 assert.equal(passed-linuxHttpChecks,71,'All original 71 native HTTP controls remain required');
 assert.equal(linuxHttpChecks-workspaceStartupChecks,37,'All original 37 Linux HTTP controls remain required');
 console.log(JSON.stringify({ok:true,checks:passed,httpChecks:passed,linuxHttpChecks,workspaceStartupChecks,workspaceStartups,tables:Object.keys(POSTGRES_TABLES).length,rpcs:Object.keys(POSTGRES_RPCS).length,postgres:true,sitesProxy:true,linuxProxy:true,syntheticInference:true}));
}finally{if(linuxServer)await new Promise(done=>{linuxServer.close(done);linuxServer.closeAllConnections();});await new Promise(done=>server.close(done));await config.pool.end();}
