import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPostgresClient } from '../src/data/postgres-client.ts'

const base = 'https://site.example.invalid/supabase'
const storageKey = 'rcfito-native-fixture-session'
const now = 2_000_000_000_000
const user = { id: '11111111-1111-4111-8111-111111111111', email: 'fixture@example.invalid', aud: 'authenticated', role: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' }
function session(overrides: Record<string, unknown> = {}) {
  return { access_token: 'a'.repeat(64), refresh_token: 'b'.repeat(64), token_type: 'bearer', expires_in: 3600, expires_at: now / 1000 + 3600, user, ...overrides }
}
function memoryStorage(value?: unknown) {
  const values = new Map<string, string>(value === undefined ? [] : [[storageKey, JSON.stringify(value)]])
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
type Call = { url: string; init: RequestInit; body: Record<string, unknown> | undefined }
function fixture(value?: unknown, respond: (call: Call) => Response | Promise<Response> = () => Response.json(null)) {
  const calls: Call[] = [], storage = memoryStorage(value)
  const http = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const call = { url: String(input), init, body: init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined }
    calls.push(call)
    return respond(call)
  }) as typeof fetch
  return { calls, storage, client: createPostgresClient({ url: base, key: 'public-route-fixture', managed: true, backend: 'postgres' }, { fetch: http, storage, storageKey, now: () => now }) }
}
const headers = (call: Call) => new Headers(call.init.headers)

test('login nativo conserva sesión y emite estado sin enviar claves de base ni cookies', async () => {
  const expected = session(), f = fixture(undefined, () => Response.json(expected))
  const events: string[] = []
  const subscription = f.client.auth.onAuthStateChange(event => { events.push(event) }).data.subscription
  const result = await f.client.auth.signInWithPassword({ email: user.email, password: 'fictitious-password-123' })
  assert.equal(result.error, null)
  assert.deepEqual(result.data.session, expected)
  assert.deepEqual(JSON.parse(f.storage.getItem(storageKey)!), expected)
  assert.deepEqual(events, ['SIGNED_IN'])
  assert.equal(f.calls[0].url, base + '/auth/v1/token?grant_type=password')
  assert.deepEqual(f.calls[0].body, { email: user.email, password: 'fictitious-password-123' })
  assert.equal(f.calls[0].init.credentials, 'omit')
  assert.equal(f.calls[0].init.redirect, 'error')
  assert.equal(f.calls[0].init.cache, 'no-store')
  assert.equal(headers(f.calls[0]).has('authorization'), false)
  assert.equal(headers(f.calls[0]).has('apikey'), false)
  subscription.unsubscribe()
})

test('una sesión restaurada se valida contra el servidor y conserva su identidad', async () => {
  const expected = session(), f = fixture(expected, () => Response.json(user))
  const result = await f.client.auth.getSession()
  assert.deepEqual(result.data.session, expected)
  assert.equal(result.error, null)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].url, base + '/auth/v1/user')
  assert.equal(headers(f.calls[0]).get('authorization'), `Bearer ${expected.access_token}`)
  assert.equal(f.calls[0].init.method, 'GET')
})

test('sesiones persistidas incompletas no autorizan operaciones ni disparan solicitudes', async () => {
  for (const invalid of [{}, session({ expires_at: 'invalid' }), session({ user: null }), session({ refresh_token: null })]) {
    const f = fixture(invalid)
    assert.equal((await f.client.auth.getSession()).data.session, null)
    assert.ok((await f.client.from('crops').select('*')).error instanceof Error)
    assert.equal(f.calls.length, 0)
  }
})

test('login rechazado produce Error visible y no persiste credenciales', async () => {
  const f = fixture(undefined, () => Response.json({ message: 'Correo o contraseña incorrectos.', code: 'INVALID_CREDENTIALS' }, { status: 401 }))
  const result = await f.client.auth.signInWithPassword({ email: user.email, password: 'fictitious-wrong' })
  assert.ok(result.error instanceof Error)
  assert.equal(result.error.message, 'Correo o contraseña incorrectos.')
  assert.equal(result.data.session, null)
  assert.equal(f.storage.getItem(storageKey), null)
})

test('sin sesión las consultas y RPC devuelven Error para la interfaz sin salir a red', async () => {
  const f = fixture()
  for (const result of [await f.client.from('crops').select('*'), await f.client.rpc('application_query_stamp')]) {
    assert.ok(result.error instanceof Error)
    assert.match(result.error.message, /sesión/i)
    assert.equal(result.data, null)
  }
  assert.equal(f.calls.length, 0)
})

test('401 de validación o de operación retira la sesión; red caída conserva su persistencia', async () => {
  for (const operation of ['user', 'query']) {
    const f = fixture(session(), () => Response.json({ message: 'Sesión vencida.' }, { status: 401 }))
    const result = operation === 'user' ? await f.client.auth.getSession() : await f.client.from('crops').select('*')
    assert.ok(result.error instanceof Error)
    assert.equal(f.storage.getItem(storageKey), null)
    assert.equal((await f.client.auth.getSession()).data.session, null)
    assert.equal(f.calls.length, 1)
  }
  const expected = session(), offline = fixture(expected, () => { throw new TypeError('fictitious transport failure') })
  const result = await offline.client.auth.getSession()
  assert.ok(result.error instanceof Error)
  assert.match(result.error.message, /conectar/)
  assert.deepEqual(JSON.parse(offline.storage.getItem(storageKey)!), expected)
})

test('el cierre confirma revocación antes de borrar y conserva sesión si falla la red', async () => {
  const expected = session(), f = fixture(expected, () => new Response(null, { status: 204 }))
  assert.equal((await f.client.auth.signOut()).error, null)
  assert.equal(f.calls[0].url, base + '/auth/v1/logout')
  assert.equal(headers(f.calls[0]).get('authorization'), `Bearer ${expected.access_token}`)
  assert.equal(f.storage.getItem(storageKey), null)
  assert.equal((await f.client.auth.getSession()).data.session, null)
  const offline = fixture(expected, () => { throw new TypeError('offline fixture') })
  assert.ok((await offline.client.auth.signOut()).error instanceof Error)
  assert.deepEqual(JSON.parse(offline.storage.getItem(storageKey)!), expected)
})

test('el cierre de una sesión ya rechazada por servidor igualmente retira el estado local', async () => {
  const f = fixture(session(), () => Response.json({ message: 'Sesión revocada.' }, { status: 401 }))
  assert.equal((await f.client.auth.signOut()).error, null)
  assert.equal(f.storage.getItem(storageKey), null)
})

test('getSession y RPC concurrentes comparten una sola renovación y usan su token nuevo', async () => {
  const started = deferred<void>(), renewed = deferred<Response>()
  const updated = session({ access_token: 'c'.repeat(64), refresh_token: 'd'.repeat(64) })
  const f = fixture(session({ expires_at: now / 1000 - 1 }), call => {
    if (call.url.includes('grant_type=refresh_token')) { started.resolve(); return renewed.promise }
    return Response.json(call.url.endsWith('/user') ? user : { revision: 'fixture' })
  })
  const current = f.client.auth.getSession(), rpc = f.client.rpc('application_query_stamp')
  await started.promise
  assert.equal(f.calls.length, 1)
  renewed.resolve(Response.json(updated))
  const results = await Promise.all([current, rpc])
  assert.equal(results[0].data.session?.access_token, updated.access_token)
  assert.deepEqual(results[1].data, { revision: 'fixture' })
  assert.equal(f.calls.filter(call => call.url.includes('refresh_token')).length, 1)
  assert.deepEqual(f.calls[0].body, { refresh_token: 'b'.repeat(64) })
  for (const call of f.calls.slice(1)) assert.equal(headers(call).get('authorization'), `Bearer ${updated.access_token}`)
})

test('fallos transitorios de refresh conservan recuperación, mientras un rechazo definitivo retira sesión', async () => {
  const expired = session({ expires_at: now / 1000 - 1 })
  for (const failure of ['network', '503']) {
    let recovering = false
    const f = fixture(expired, call => {
      if (call.url.includes('grant_type=refresh_token') && !recovering) {
        if (failure === 'network') throw new TypeError('offline fixture')
        return Response.json({ message: 'Servicio temporalmente indisponible.' }, { status: 503 })
      }
      return Response.json(call.url.endsWith('/user') ? user : session())
    })
    assert.equal((await f.client.auth.getSession()).data.session, null)
    assert.deepEqual(JSON.parse(f.storage.getItem(storageKey)!), expired)
    recovering = true
    assert.deepEqual((await f.client.auth.getSession()).data.session, session())
    assert.equal(f.calls.filter(call => call.url.includes('grant_type=refresh_token')).length, 2)
  }
  const denied = fixture(expired, () => Response.json({ message: 'Refresh revocado.' }, { status: 401 }))
  assert.equal((await denied.client.auth.getSession()).data.session, null)
  assert.equal(denied.storage.getItem(storageKey), null)
  assert.equal((await denied.client.auth.getSession()).data.session, null)
  assert.equal(denied.calls.length, 1)
})

test('renovación pendiente seguida de logout no deja sesión resucitada', async () => {
  const started = deferred<void>(), renewed = deferred<Response>()
  const updated = session({ access_token: 'c'.repeat(64), refresh_token: 'd'.repeat(64) })
  const f = fixture(session({ expires_at: now / 1000 - 1 }), call => {
    if (call.url.includes('grant_type=refresh_token')) { started.resolve(); return renewed.promise }
    return call.url.endsWith('/logout') ? new Response(null, { status: 204 }) : Response.json(user)
  })
  const current = f.client.auth.getSession()
  await started.promise
  const logout = f.client.auth.signOut()
  renewed.resolve(Response.json(updated))
  await Promise.all([current, logout])
  assert.equal(f.storage.getItem(storageKey), null)
  assert.equal((await f.client.auth.getSession()).data.session, null)
  const revoke = f.calls.find(call => call.url.endsWith('/logout'))!
  assert.equal(headers(revoke).get('authorization'), `Bearer ${updated.access_token}`)
})

test('validación de identidad tardía no devuelve una sesión después de completar logout', async () => {
  const started = deferred<void>(), validated = deferred<Response>()
  const f = fixture(session(), call => {
    if (call.url.endsWith('/user')) { started.resolve(); return validated.promise }
    return new Response(null, { status: 204 })
  })
  const checking = f.client.auth.getSession()
  await started.promise
  await f.client.auth.signOut()
  validated.resolve(Response.json(user))
  assert.equal((await checking).data.session, null)
  assert.equal(f.storage.getItem(storageKey), null)
})

test('una respuesta de login tardía no recupera la sesión retirada por logout', async () => {
  const started = deferred<void>(), logged = deferred<Response>()
  const f = fixture(undefined, () => { started.resolve(); return logged.promise })
  const login = f.client.auth.signInWithPassword({ email: user.email, password: 'fixture-password-123' })
  await started.promise
  await f.client.auth.signOut()
  logged.resolve(Response.json(session()))
  assert.equal((await login).data.session, null)
  assert.equal(f.storage.getItem(storageKey), null)
})

test('transporte fluent conserva selección/filtros/rango/cardinalidad y memoiza el thenable', async () => {
  const record = { id: user.id, name: 'Registro ficticio' }, f = fixture(session(), () => Response.json(record))
  const query = f.client.from('crops').select('id,name').eq('active', true).order('name', { ascending: false }).range(20, 29).single()
  const [left, right] = await Promise.all([query, query])
  assert.deepEqual(left, right)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].url, base + '/rest/v1/query')
  assert.deepEqual(f.calls[0].body, { table: 'crops', action: 'select', columns: ['id', 'name'], equals: [{ column: 'active', value: true }], order: [{ column: 'name', ascending: false }], offset: 20, limit: 10, cardinality: 'one' })
})

test('mutaciones fluent no mandan paginación de lectura y conservan formas insert/update/delete/upsert', async () => {
  const f = fixture(session(), () => Response.json(null))
  await f.client.from('crops').insert({ code: 'FIX', name: 'Ficticio' }).select('id').single()
  await f.client.from('crops').update({ name: 'Cambio ficticio' }).eq('id', user.id)
  await f.client.from('products').delete().eq('id', user.id)
  await f.client.from('user_preferences').upsert({ user_id: user.id, theme: 'dark' }, { onConflict: 'user_id' }).select('theme').maybeSingle()
  assert.equal(f.calls.length, 4)
  for (const call of f.calls) {
    assert.equal(Object.hasOwn(call.body!, 'limit'), false)
    assert.equal(call.init.method, 'POST')
  }
  assert.deepEqual(f.calls[0].body, { table: 'crops', action: 'insert', columns: ['id'], equals: [], order: [], offset: 0, cardinality: 'one', values: { code: 'FIX', name: 'Ficticio' } })
  assert.deepEqual(f.calls[1].body, { table: 'crops', action: 'update', columns: null, equals: [{ column: 'id', value: user.id }], order: [], offset: 0, cardinality: 'many', values: { name: 'Cambio ficticio' } })
  assert.deepEqual(f.calls[2].body, { table: 'products', action: 'delete', columns: null, equals: [{ column: 'id', value: user.id }], order: [], offset: 0, cardinality: 'many' })
  assert.deepEqual(f.calls[3].body, { table: 'user_preferences', action: 'upsert', columns: ['theme'], equals: [], order: [], offset: 0, cardinality: 'maybeOne', values: { user_id: user.id, theme: 'dark' }, onConflict: 'user_id' })
})

test('RPC y alta privada usan el bearer nativo y conservan argumentos', async () => {
  const f = fixture(session(), () => Response.json({ id: user.id }))
  await f.client.rpc('application_query', { p_query: { status: 'performed' } })
  await f.client.functions.invoke('admin-create-user', { body: { email: 'new@example.invalid', password: 'fictitious-password-123' } })
  assert.equal(f.calls[0].url, base + '/rest/v1/rpc/application_query')
  assert.deepEqual(f.calls[0].body, { p_query: { status: 'performed' } })
  assert.equal(f.calls[1].url, base + '/functions/v1/admin-create-user')
  assert.equal(headers(f.calls[1]).get('authorization'), `Bearer ${'a'.repeat(64)}`)
})
