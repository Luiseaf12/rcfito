// Copied to a secret-free /qa harness by native-postgres-test.mjs.
import assert from 'node:assert/strict';
import { createPostgresApplication,createPostgresHttpServer,loadPostgresConfiguration } from '/app/server/postgres-server.mjs';
import { createPostgresAuth } from '/app/server/postgres-auth.mjs';
import { createPostgresData,POSTGRES_TABLES,POSTGRES_RPCS } from '/app/server/postgres-data.mjs';
import { createSiteWorker } from '/app/server/site-worker.mjs';
import { createPostgresClient } from './postgres-client.ts';
import { writeFile,chmod } from 'node:fs/promises';

let passed=0;
function check(value,message){assert.ok(value,message);passed++;}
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
 check(!(await admin.auth.signOut()).error,'native logout');
 check((await admin.auth.getSession()).data.session===null,'logout clears frontend session');
 console.log(JSON.stringify({ok:true,checks:passed,httpChecks:passed,tables:Object.keys(POSTGRES_TABLES).length,rpcs:Object.keys(POSTGRES_RPCS).length,postgres:true,sitesProxy:true}));
}finally{await new Promise(done=>server.close(done));await config.pool.end();}
