// Adaptador de autenticación propia. Los hashes y las tablas de sesiones nunca salen de SQL.
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const opaque=/^[0-9a-f]{64}$/;
const sessionError=()=>new PostgresAuthError(401,'INVALID_SESSION','Tu sesión no está disponible. Inicia sesión nuevamente.');

export class PostgresAuthError extends Error {
  constructor(status,code,message){super(message);this.name='PostgresAuthError';this.status=status;this.code=code;}
}
const identity=value=>value&&typeof value==='object'&&uuid.test(value.id??'')&&typeof value.email==='string'&&value.email.length<=320;

export function createPostgresAuth({pool,now=Date.now}={}) {
  if(!pool||typeof pool.query!=='function'||typeof now!=='function')throw new Error('POSTGRES_AUTH_CONFIGURATION_REQUIRED');
  async function execute(name,values){
    // name solo proviene de los métodos estáticos de este módulo, nunca de una petición.
    const statements={login:'SELECT rcfito_auth.login($1::text,$2::text) AS value',refresh:'SELECT rcfito_auth.refresh($1::text) AS value',
      user:'SELECT rcfito_auth.user_info($1::text) AS value',logout:'SELECT rcfito_auth.logout($1::text) AS value',
      createUser:'SELECT rcfito_auth.create_user($1::text,$2::jsonb) AS value'};
    try {const result=await pool.query({text:statements[name],values});return result.rows?.[0]?.value??null;}
    catch(error){
      if(error?.code==='42501')throw new PostgresAuthError(403,'FORBIDDEN','Esta operación requiere una cuenta administradora activa.');
      if(error?.code==='23505')throw new PostgresAuthError(409,'ACCOUNT_CONFLICT','No se pudo crear la cuenta. Comprueba si el correo ya está registrado.');
      if(['22023','22P02','23503','23514','P0001'].includes(error?.code))throw new PostgresAuthError(400,'INVALID_ACCOUNT','Revisa los datos y permisos de la cuenta.');
      throw new PostgresAuthError(503,'AUTH_UNAVAILABLE','El servicio de acceso no está disponible. Intenta nuevamente.');
    }
  }
  function session(value){
    if(!value||!opaque.test(value.access_token??'')||!opaque.test(value.refresh_token??'')||value.token_type!=='bearer'
       ||!Number.isSafeInteger(value.expires_at)||value.expires_at<=Math.floor(now()/1000)
       ||!Number.isSafeInteger(value.expires_in)||value.expires_in<1||value.expires_in>3600||!identity(value.user))throw sessionError();
    return {access_token:value.access_token,refresh_token:value.refresh_token,token_type:'bearer',expires_in:value.expires_in,
      expires_at:value.expires_at,user:{id:value.user.id,email:value.user.email}};
  }
  function token(value){if(typeof value!=='string'||!opaque.test(value))throw sessionError();return value;}
  return {
    async login(input){
      if(!input||typeof input.email!=='string'||!input.email.trim()||input.email.length>320
         ||typeof input.password!=='string'||input.password.length<1||input.password.length>256){
        throw new PostgresAuthError(401,'INVALID_CREDENTIALS','Correo o contraseña incorrectos.');
      }
      const value=await execute('login',[input.email.trim(),input.password]);
      if(!value)throw new PostgresAuthError(401,'INVALID_CREDENTIALS','Correo o contraseña incorrectos.');
      return session(value);
    },
    async refresh(input){return session(await execute('refresh',[token(input?.refresh_token)]));},
    async user(value){const result=await execute('user',[token(value)]);if(!identity(result))throw sessionError();return {id:result.id,email:result.email};},
    async logout(value){if(await execute('logout',[token(value)])!==true)throw sessionError();return {ok:true};},
    async createUser(value,input){
      token(value);
      if(!input||typeof input!=='object'||Array.isArray(input)||typeof input.email!=='string'||input.email.length>320
        ||typeof input.display_name!=='string'||!input.display_name.trim()||input.display_name.length>200
        ||typeof input.password!=='string'||input.password.length<12||input.password.length>256
        ||!['admin','viewer'].includes(input.role)||!Array.isArray(input.agricultural_unit_ids)||input.agricultural_unit_ids.length>500
        ||input.agricultural_unit_ids.some(id=>typeof id!=='string'||!uuid.test(id))
        ||(input.menu_permissions!==undefined&&(!Array.isArray(input.menu_permissions)||input.menu_permissions.length>50||input.menu_permissions.some(key=>typeof key!=='string')))
        ||Object.keys(input).some(key=>!['email','password','display_name','role','agricultural_unit_ids','menu_permissions'].includes(key))){
        throw new PostgresAuthError(400,'INVALID_ACCOUNT','Revisa nombre, correo, contraseña de 12 a 256 caracteres, rol y permisos.');
      }
      const result=await execute('createUser',[value,JSON.stringify(input)]);
      if(!identity(result)||typeof result.display_name!=='string'||!['admin','viewer'].includes(result.role)){
        throw new PostgresAuthError(503,'AUTH_UNAVAILABLE','No se pudo confirmar el alta de la cuenta. Revisa la lista antes de repetir.');
      }
      return {id:result.id,email:result.email,display_name:result.display_name,role:result.role};
    },
  };
}
