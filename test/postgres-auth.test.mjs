import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresAuth,PostgresAuthError } from '../server/postgres-auth.mjs';

const id='11111111-1111-4111-8111-111111111111';
const now=1_800_000_000_000;
const access='a'.repeat(64),refresh='b'.repeat(64);
const account={id,email:'person@example.invalid'};
const session=()=>({access_token:access,refresh_token:refresh,token_type:'bearer',expires_in:3599,
  expires_at:now/1000+3599,user:account});
function setup(values=[]){
  const calls=[];
  const pool={async query(statement){calls.push(statement);const next=values.shift();if(next instanceof Error)throw next;return {rows:[{value:next}]};}};
  return {auth:createPostgresAuth({pool,now:()=>now}),calls};
}

test('login preserva la contraseña exacta y parametriza el correo sin interpolarlo en SQL',async()=>{
  const {auth,calls}=setup([session()]);
  const password=" contraseña ficticia ' con espacios ";
  const result=await auth.login({email:" person'+test@example.invalid ",password});
  assert.deepEqual(result,session());
  assert.equal(calls[0].text,'SELECT rcfito_auth.login($1::text,$2::text) AS value');
  assert.deepEqual(calls[0].values,["person'+test@example.invalid",password]);
  assert.equal(calls[0].text.includes(password),false);
});

test('login fallido no distingue cuenta ausente/desactivada y rechaza cuerpos inválidos antes del pool',async()=>{
  const {auth,calls}=setup([null,null]);
  for(const email of ['missing@example.invalid','inactive@example.invalid']){
    await assert.rejects(()=>auth.login({email,password:'fictitious-password'}),error=>error.status===401&&error.code==='INVALID_CREDENTIALS');
  }
  for(const input of [null,{}, {email:'',password:'x'},{email:'a@example.invalid',password:'x'.repeat(257)}]){
    await assert.rejects(()=>auth.login(input),error=>error.status===401);
  }
  assert.equal(calls.length,2);
});

test('rechaza sesiones malformadas, caducadas o con identificadores inesperados',async()=>{
  const variants=[null,{...session(),expires_at:now/1000},{...session(),access_token:'jwt.invalid'},
    {...session(),refresh_token:''},{...session(),expires_in:4000},{...session(),user:{id:'admin',email:'x@example.invalid'}}];
  const {auth}=setup(variants);
  for(const variant of variants.slice()){
    await assert.rejects(()=>auth.login({email:account.email,password:'fictitious'}),error=>error.status===401);
  }
});

test('refresh solicita rotación por token opaco y devuelve exclusivamente la sesión pública',async()=>{
  const next={...session(),access_token:'c'.repeat(64),refresh_token:'d'.repeat(64),private_hash:'never-return'};
  const {auth,calls}=setup([next]);
  const result=await auth.refresh({refresh_token:refresh});
  assert.equal(result.access_token,'c'.repeat(64));
  assert.equal('private_hash' in result,false);
  assert.deepEqual(calls[0],{text:'SELECT rcfito_auth.refresh($1::text) AS value',values:[refresh]});
  await assert.rejects(()=>auth.refresh({refresh_token:'bad'}),error=>error.status===401);
  assert.equal(calls.length,1);
});

test('user/logout no aceptan claims ni devuelven campos privados',async()=>{
  const {auth,calls}=setup([{...account,password_hash:'private'},true,null]);
  assert.deepEqual(await auth.user(access),account);
  assert.deepEqual(await auth.logout(access),{ok:true});
  await assert.rejects(()=>auth.user(access),error=>error.status===401);
  await assert.rejects(()=>auth.user({id,role:'admin'}),error=>error.status===401);
  assert.equal(calls.length,3);
});

test('errores del driver se traducen sin filtrar SQL, credenciales ni el mensaje original',async()=>{
  for(const [code,status] of [['42501',403],['23505',409],['22023',400],['22P02',400],['23514',400],['ECONNREFUSED',503]]){
    const error=Object.assign(new Error('private-password-or-db-url'),{code});
    const {auth}=setup([error]);
    await assert.rejects(()=>auth.login({email:account.email,password:'fictitious'}),failure=>{
      assert.ok(failure instanceof PostgresAuthError);
      assert.equal(failure.status,status);
      assert.equal(failure.message.includes('private-password'),false);
      assert.equal(failure.stack.includes('private-password'),false);
      return true;
    });
  }
});

test('alta administra validación antes del pool y admite contraseñas largas sin recortarlas',async()=>{
  const input={email:'new@example.invalid',password:'x'.repeat(200)+'fictitious-end',display_name:'Persona ficticia',role:'viewer',agricultural_unit_ids:[],menu_permissions:['summary']};
  const {auth,calls}=setup([{id,email:input.email,display_name:input.display_name,role:'viewer'}]);
  assert.equal((await auth.createUser(access,input)).email,input.email);
  assert.equal(JSON.parse(calls[0].values[1]).password,input.password);
  assert.equal(calls[0].text,'SELECT rcfito_auth.create_user($1::text,$2::jsonb) AS value');
  const invalid=[{...input,password:'short'},{...input,password:'x'.repeat(257)},
    {...input,agricultural_unit_ids:['not-uuid']},{...input,menu_permissions:[{}]},
    {...input,role:'superuser'},{...input,extra:'untrusted'}];
  for(const record of invalid)await assert.rejects(()=>auth.createUser(access,record),error=>error.status===400);
  assert.equal(calls.length,1);
});

test('alta con respuesta inesperada informa revisión antes de repetir el guardado',async()=>{
  const {auth}=setup([null]);
  await assert.rejects(()=>auth.createUser(access,{email:account.email,password:'fictitious-password',display_name:'Persona',role:'admin',agricultural_unit_ids:[]}),
    error=>error.status===503&&error.message.includes('antes de repetir'));
});
