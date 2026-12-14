import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, types } from 'pg';
import { createPostgresAuth } from './postgres-auth.mjs';
import { createPostgresData } from './postgres-data.mjs';

// A civil date is a string throughout the application; never shift it through a timezone.
types.setTypeParser(1082, value => value);
const json = (body, status=200) => Response.json(body,{status,headers:{'cache-control':'no-store','x-content-type-options':'nosniff'}});
const validPath = value => typeof value==='string' && /^\/(?:auth\/v1\/(?:health|token|user|logout)|rest\/v1\/(?:query|profiles|rpc\/[a-z_]+)|functions\/v1\/admin-create-user)(?:\?[^\x00-\x20#\\]*)?$/.test(value);
const bodyLimit = path => path.startsWith('/rest/v1/') ? 11*1024*1024 : 64*1024;
const bearer = request => {
  const value=request.headers.get('authorization')??'';
  return /^Bearer [a-f0-9]{64}$/.test(value)?value.slice(7):'';
};
class ApiError extends Error { constructor(status,message,code=String(status)){super(message);this.status=status;this.code=code;} }

export function createPostgresApplication(config,services) {
  const {auth,data}=services, clock=services.now??Date.now;
  const attempts=new Map(); let globalAttempts=[];
  function throttle(email) {
    const now=clock(), key=typeof email==='string'?email.trim().toLowerCase().slice(0,320):'';
    for(const [name,record] of attempts)if(record.until<=now)attempts.delete(name);
    globalAttempts=globalAttempts.filter(time=>time>now-60_000);
    const record=attempts.get(key)??{count:0,until:now+15*60_000};
    if(record.count>=10||globalAttempts.length>=60||(!attempts.has(key)&&attempts.size>=4096))throw new ApiError(429,'Demasiados intentos. Espera antes de volver a entrar.');
    record.count++;attempts.set(key,record);globalAttempts.push(now);
  }
  async function body(request) {
    if(request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')throw new ApiError(415,'Utiliza una solicitud JSON.');
    const text=await request.text();if(Buffer.byteLength(text)>bodyLimit(new URL(request.url).pathname))throw new ApiError(413,'La solicitud supera el tamaño permitido.');
    try{const parsed=JSON.parse(text);if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error();return parsed;}catch{throw new ApiError(400,'Solicitud inválida.');}
  }
  return async request => {
    try {
      const url=new URL(request.url);
      if(!validPath(url.pathname+url.search))return json({message:'Ruta no disponible.',code:'404'},404);
      const origin=request.headers.get('origin');if(origin&&origin!==config.origin)throw new ApiError(403,'Origen no permitido.');
      const path=url.pathname,method=request.method;
      if(path==='/auth/v1/health') {
        if(!['GET','HEAD'].includes(method))throw new ApiError(405,'Método no permitido.');
        await services.health?.();return json({ok:true,backend:'postgres'});
      }
      if(path==='/auth/v1/token'&&method==='POST') {
        const input=await body(request),grant=url.searchParams.get('grant_type');
        if(grant==='password') {throttle(input.email);return json(await auth.login(input));}
        if(grant==='refresh_token'){throttle('refresh:'+String(input.refresh_token??'').slice(0,64));return json(await auth.refresh(input));}
        throw new ApiError(400,'Tipo de sesión no permitido.');
      }
      const token=bearer(request);if(!token)throw new ApiError(401,'Inicia sesión nuevamente.');
      if(path==='/auth/v1/user'&&method==='GET')return json(await auth.user(token));
      if(path==='/auth/v1/logout'&&method==='POST'){await auth.logout(token);return json({ok:true});}
      if(path==='/functions/v1/admin-create-user'&&method==='POST')return json(await auth.createUser(token,await body(request)),201);
      if(path==='/rest/v1/query'&&method==='POST')return json(await data.query(token,await body(request)));
      if(path.startsWith('/rest/v1/rpc/')&&method==='POST')return json(await data.rpc(token,path.slice('/rest/v1/rpc/'.length),await body(request)));
      // Small HTTP bridge consumed by the existing Sites AI services. It is still
      // evaluated by native auth/RLS; no request is sent to the old installation.
      if(path==='/rest/v1/profiles'&&method==='GET') {
        const allowed=new Set(['select','id','active']);
        if([...url.searchParams.keys()].some(key=>!allowed.has(key)))throw new ApiError(400,'Filtro no permitido.');
        const equals=[];
        if(url.searchParams.has('id')){const id=url.searchParams.get('id');if(!/^eq\.[a-f0-9-]{36}$/i.test(id))throw new ApiError(400,'Identidad inválida.');equals.push({column:'id',value:id.slice(3)});}
        if(url.searchParams.has('active')){if(url.searchParams.get('active')!=='eq.true')throw new ApiError(400,'Filtro inválido.');equals.push({column:'active',value:true});}
        return json(await data.query(token,{table:'profiles',action:'select',columns:(url.searchParams.get('select')??'id,role,active').split(','),equals,order:[],offset:0,limit:500,cardinality:'many'}));
      }
      throw new ApiError(405,'Método no permitido.');
    } catch(error) {
      const status=Number.isInteger(error.status)&&error.status>=400&&error.status<=599?error.status:503;
      return json({message:status>=500?'El servidor no está disponible. Intenta nuevamente.':error.message,code:status>=500?'503':error.code??String(status)},status);
    }
  };
}

export function createPostgresHttpServer(config,services) {
  const application=createPostgresApplication(config,services);let active=0;
  const server=createServer({maxHeaderSize:16*1024,requestTimeout:45_000,headersTimeout:15_000},async(incoming,outgoing)=>{
    if(active>=16){incoming.resume();outgoing.writeHead(503,{connection:'close'});outgoing.end();return;}
    active++;const timer=setTimeout(()=>incoming.destroy(),45_000);
    try {
      if(!validPath(incoming.url))throw new ApiError(404,'Ruta no disponible.');
      if(incoming.headers.origin&&incoming.headers.origin!==config.origin)throw new ApiError(403,'Origen no permitido.');
      const maximum=bodyLimit(incoming.url.split('?')[0]);
      const length=incoming.headers['content-length'];if(length&&(!/^\d+$/.test(length)||Number(length)>maximum))throw new ApiError(413,'Solicitud demasiado grande.');
      const chunks=[];let size=0;for await(const chunk of incoming.iterator({destroyOnReturn:false})){size+=chunk.length;if(size>maximum)throw new ApiError(413,'Solicitud demasiado grande.');chunks.push(chunk);}
      const method=incoming.method??'GET';if(size&&['GET','HEAD'].includes(method))throw new ApiError(400,'Solicitud inválida.');
      const response=await application(new Request(config.origin+incoming.url,{method,headers:incoming.headers,...(size?{body:Buffer.concat(chunks)}:{})}));
      outgoing.writeHead(response.status,Object.fromEntries(response.headers));
      outgoing.end(method==='HEAD'?undefined:Buffer.from(await response.arrayBuffer()));
    }catch(error){incoming.resume();outgoing.writeHead(error.status??503,{'content-type':'application/json','cache-control':'no-store',connection:'close'});outgoing.end(JSON.stringify({message:'No se pudo completar la solicitud.',code:String(error.status??503)}));}
    finally{clearTimeout(timer);active--;}
  });server.maxConnections=64;return server;
}

export async function loadPostgresConfiguration(env=process.env) {
  const origin=new URL(env.RCFITO_PUBLIC_ORIGIN);
  if(origin.origin!==env.RCFITO_PUBLIC_ORIGIN||origin.username||origin.password||!['http:','https:'].includes(origin.protocol)
    ||(origin.protocol==='http:'&&!['127.0.0.1','localhost','[::1]'].includes(origin.hostname)))throw new Error('INVALID_ORIGIN');
  if(env.RCFITO_DATABASE_NAME!=='rcfito'||env.RCFITO_DATABASE_USER!=='rcfito_runtime'||!env.RCFITO_DATABASE_HOST||!env.RCFITO_DATABASE_PASSWORD_FILE)throw new Error('DEDICATED_DATABASE_REQUIRED');
  const path=env.RCFITO_DATABASE_PASSWORD_FILE,info=await stat(path);
  if(!info.isFile()||(process.platform!=='win32'&&(info.mode&0o077)!==0))throw new Error('PRIVATE_SECRET_REQUIRED');
  const password=(await readFile(path,'utf8')).replace(/\r?\n$/,'');
  const port=Number(env.RCFITO_DATABASE_PORT??5432);if(!Number.isInteger(port)||port<1||port>65535||password.length<32)throw new Error('INVALID_DATABASE_CONFIGURATION');
  const pool=new Pool({host:env.RCFITO_DATABASE_HOST,port,database:'rcfito',user:'rcfito_runtime',password,max:8,idleTimeoutMillis:30_000,connectionTimeoutMillis:5000,statement_timeout:20_000,application_name:'rcfito-native-api'});
  pool.on('error',()=>{});
  try {
    const check=await pool.query("SELECT current_database()='rcfito' AND current_user='rcfito_runtime' AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb AS ok FROM pg_roles WHERE rolname=current_user");
    if(check.rows[0]?.ok!==true)throw new Error('UNSAFE_RUNTIME_ROLE');
  }catch(error){await pool.end();throw error;}
  return {origin:origin.origin,pool};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const config=await loadPostgresConfiguration();
    const services={auth:createPostgresAuth({pool:config.pool}),data:createPostgresData({pool:config.pool}),health:()=>config.pool.query('SELECT 1')};
    const server=createPostgresHttpServer(config,services),port=Number(process.env.PORT??8081);
    if(!Number.isInteger(port)||port<1||port>65535)throw new Error('INVALID_PORT');
    server.on('error',()=>{console.error('No se pudo iniciar la API PostgreSQL.');process.exitCode=1;});
    server.listen(port,'0.0.0.0',()=>console.log('API PostgreSQL de RCFito iniciada.'));
    for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{server.close(()=>{void config.pool.end().finally(()=>process.exit(0));});setTimeout(()=>process.exit(1),15_000).unref();});
  }catch{console.error('Configuración PostgreSQL inválida o base no disponible. No se muestran valores privados.');process.exitCode=1;}
}
