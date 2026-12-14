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
function fixture(value?: unknown, respond: (call: Call) => Response | Promise<Response> = () => Response.json(null), clock = () => now) {
  const calls: Call[] = [], storage = memoryStorage(value)
  const http = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const call = { url: String(input), init, body: init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined }
    calls.push(call)
    return respond(call)
  }) as typeof fetch
  return { calls, storage, client: createPostgresClient({ url: base, key: 'public-route-fixture', managed: true, backend: 'postgres' }, { fetch: http, storage, storageKey, now: clock }) }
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
  for (const failure of ['network', '503', '502-empty', '503-empty', '504-empty']) {
    let recovering = false
    const f = fixture(expired, call => {
      if (call.url.includes('grant_type=refresh_token') && !recovering) {
        if (failure === 'network') throw new TypeError('offline fixture')
        if (failure.endsWith('-empty')) return new Response(null, { status: Number(failure.slice(0, 3)) })
        return Response.json({ message: 'Servicio temporalmente indisponible.' }, { status: 503 })
      }
      return Response.json(call.url.endsWith('/user') ? user : session())
    })
    assert.equal((await f.client.auth.getSession()).data.session, null)
    assert.deepEqual(JSON.parse(f.storage.getItem(storageKey)!), expired)
    assert.equal(f.calls.length, 1)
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

test('treinta tablas y apariencia conservan todos los resultados sin saturar la capacidad de dieciséis', { timeout: 5000 }, async () => {
  let active = 0, maximum = 0, rejected = 0
  const tables = Array.from({ length: 30 }, (_, index) => `fixture_table_${index}`)
  const f = fixture(session(), async call => {
    if (active >= 16) { rejected++; return new Response(null, { status: 503 }) }
    active++; maximum = Math.max(maximum, active)
    try {
      // Release on a microtask, after the initial burst has had a chance to enter.
      await new Promise<void>(resolve => queueMicrotask(resolve))
      return Response.json(call.body?.table === 'user_preferences' ? { theme: 'dark' } : [{ id: call.body?.table }])
    } finally { active-- }
  })
  const results = await Promise.all([
    ...tables.map(table => f.client.from(table).select('*')),
    f.client.from('user_preferences').select('theme').eq('user_id', user.id).maybeSingle(),
  ])
  assert.equal(rejected, 0)
  assert.ok(maximum <= 4, `Se observaron ${maximum} solicitudes simultáneas`)
  assert.equal(f.calls.length, 31)
  for (let index = 0; index < tables.length; index++) {
    assert.equal(results[index].error, null)
    assert.deepEqual(results[index].data, [{ id: tables[index] }])
    assert.equal(f.calls.filter(call => call.body?.table === tables[index]).length, 1)
  }
  assert.deepEqual(results[30].data, { theme: 'dark' })
  assert.equal(results[30].error, null)
  assert.deepEqual(JSON.parse(f.storage.getItem(storageKey)!), session())
})

test('la cola libera lugares tras fallos de transporte, HTTP y JSON sin repetir solicitudes', { timeout: 5000 }, async () => {
  let active = 0, maximum = 0
  const f = fixture(session(), async call => {
    active++; maximum = Math.max(maximum, active)
    try {
      await new Promise<void>(resolve => queueMicrotask(resolve))
      if (call.body?.table === 'failure_0') throw new TypeError('private fixture transport details')
      if (call.body?.table === 'failure_1') return new Response('private fixture HTML', { status: 503 })
      if (call.body?.table === 'failure_2') return new Response('private fixture invalid JSON', { status: 200 })
      return Response.json([{ id: call.body?.table }])
    } finally { active-- }
  })
  const results = await Promise.all(Array.from({ length: 12 }, (_, index) => f.client.from(`failure_${index}`).select('*')))
  assert.ok(maximum <= 4)
  assert.equal(f.calls.length, 12)
  for (const result of results.slice(0, 3)) { assert.ok(result.error instanceof Error); assert.doesNotMatch(result.error.message, /private fixture/) }
  for (let index = 3; index < results.length; index++) { assert.equal(results[index].error, null); assert.deepEqual(results[index].data, [{ id: `failure_${index}` }]) }
  assert.equal((await f.client.rpc('application_query_stamp')).error, null)
  assert.equal(f.calls.length, 13)
})

test('HTTP 503 sin JSON conserva el estado y HTTP 401 vacío retira la sesión sin revelar el cuerpo', async () => {
  for (const body of [null, '<html>private fixture diagnostic</html>']) {
    const expected = session(), unavailable = fixture(expected, () => new Response(body, { status: 503 }))
    const result = await unavailable.client.from('crops').select('*')
    assert.equal(result.error?.code, '503')
    assert.doesNotMatch(result.error!.message, /private fixture|<html>|conectar/)
    assert.deepEqual(JSON.parse(unavailable.storage.getItem(storageKey)!), expected)
    assert.equal(unavailable.calls.length, 1)
  }
  for (const operation of ['user', 'query']) {
    const denied = fixture(session(), () => new Response(null, { status: 401 }))
    const result = operation === 'user' ? await denied.client.auth.getSession() : await denied.client.from('crops').select('*')
    assert.equal(result.error?.code, '401')
    assert.equal(denied.storage.getItem(storageKey), null)
    assert.equal(denied.calls.length, 1)
  }
})

test('logout durante renovación cancela toda la ráfaga sin enviarla ni bloquear su revocación', { timeout: 5000 }, async () => {
  const refreshing = deferred<void>(), renewed = deferred<Response>(), updated = session({ access_token: 'c'.repeat(64), refresh_token: 'd'.repeat(64) })
  let active = 0, maximum = 0
  const f = fixture(session({ expires_at: now / 1000 - 1 }), async call => {
    active++; maximum = Math.max(maximum, active)
    try {
      if (call.url.includes('grant_type=refresh_token')) { refreshing.resolve(); return await renewed.promise }
      await new Promise<void>(resolve => queueMicrotask(resolve))
      return call.url.endsWith('/logout') ? new Response(null, { status: 204 }) : Response.json(call.url.endsWith('/user') ? user : [])
    } finally { active-- }
  })
  const work = Promise.all(Array.from({ length: 30 }, (_, index) => f.client.from(`refresh_fixture_${index}`).select('*')))
  await refreshing.promise
  const logout = f.client.auth.signOut()
  renewed.resolve(Response.json(updated))
  const [results, closed] = await Promise.all([work, logout])
  assert.equal(closed.error, null)
  assert.ok(maximum <= 4)
  assert.equal(f.calls.filter(call => call.url.includes('grant_type=refresh_token')).length, 1)
  assert.equal(f.calls.filter(call => call.url.endsWith('/logout')).length, 1)
  assert.equal(f.calls.filter(call => call.url.endsWith('/rest/v1/query')).length, 0)
  assert.ok(results.every(result => result.error?.code === '401' && result.data === null))
  for (const call of f.calls.filter(call => !call.url.includes('grant_type=refresh_token'))) assert.equal(headers(call).get('authorization'), `Bearer ${updated.access_token}`)
  assert.equal(f.storage.getItem(storageKey), null)
  assert.equal((await f.client.auth.getSession()).data.session, null)
})

test('consulta y validación de sesión que vencen esperando cupo renuevan antes de enviarse una sola vez', { timeout: 5000 }, async () => {
  for (const operation of ['query', 'user']) {
  let clock = now, active = 0, maximum = 0
  const ready = deferred<void>(), release = deferred<void>(), updated = session({ access_token: 'c'.repeat(64), refresh_token: 'd'.repeat(64) })
  const f = fixture(session({ expires_at: now / 1000 + 60 }), async call => {
    active++; maximum = Math.max(maximum, active)
    try {
      if (String(call.body?.table).startsWith('held_')) { if (active === 4) ready.resolve(); await release.promise; return Response.json([]) }
      if (call.url.includes('grant_type=refresh_token')) return Response.json(updated)
      return headers(call).get('authorization') === `Bearer ${updated.access_token}` ? Response.json(call.url.endsWith('/user') ? user : [{ id: 'queued-result' }]) : new Response(null, { status: 401 })
    } finally { active-- }
  }, () => clock)
  const held = Promise.all(Array.from({ length: 4 }, (_, index) => f.client.from(`held_${index}`).select('*')))
  await ready.promise
  const queued = operation === 'user' ? f.client.auth.getSession() : Promise.resolve(f.client.from('queued').select('*'))
  await new Promise<void>(resolve => queueMicrotask(resolve))
  assert.equal(f.calls.length, 4)
  clock += 61_000
  release.resolve()
  const [result] = await Promise.all([queued, held])
  assert.equal(result.error, null)
  assert.deepEqual(result.data, operation === 'user' ? { session: updated } : [{ id: 'queued-result' }])
  assert.equal(f.calls.filter(call => call.body?.table === 'queued' || call.url.endsWith('/user')).length, 1)
  assert.equal(f.calls.filter(call => call.url.includes('grant_type=refresh_token')).length, 1)
  assert.deepEqual(JSON.parse(f.storage.getItem(storageKey)!), updated)
  assert.ok(maximum <= 4)
  }
})

test('logout cancela una mutación aún en cola sin enviarla al servidor', { timeout: 5000 }, async () => {
  const ready = deferred<void>(), release = deferred<void>()
  let entered = 0
  const f = fixture(session(), async call => {
    if (String(call.body?.table).startsWith('held_')) { if (++entered === 4) ready.resolve(); await release.promise; return Response.json([]) }
    return call.url.endsWith('/logout') ? new Response(null, { status: 204 }) : Response.json({ id: 'unexpected-mutation' })
  })
  const held = Promise.all(Array.from({ length: 4 }, (_, index) => f.client.from(`held_${index}`).select('*')))
  await ready.promise
  const queued = Promise.resolve(f.client.from('crops').update({ name: 'Cancelado' }).eq('id', user.id))
  await new Promise<void>(resolve => queueMicrotask(resolve))
  const logout = f.client.auth.signOut()
  release.resolve()
  const [result, closed] = await Promise.all([queued, logout, held])
  assert.equal(result.error?.code, '401')
  assert.equal(result.data, null)
  assert.equal(closed.error, null)
  assert.equal(f.calls.filter(call => call.body?.action === 'update').length, 0)
  assert.equal(f.calls.filter(call => call.url.endsWith('/logout')).length, 1)
  assert.equal(f.storage.getItem(storageKey), null)
})

test('un cambio de identidad cancela operaciones en cola y no las ejecuta con la cuenta nueva', { timeout: 5000 }, async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window'), handlers = new Set<(event: { key: string }) => void>()
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    addEventListener(_name: string, callback: (event: { key: string }) => void) { handlers.add(callback) },
    removeEventListener(_name: string, callback: (event: { key: string }) => void) { handlers.delete(callback) },
  } })
  const ready = deferred<void>(), release = deferred<void>(), updated = session({ access_token: 'c'.repeat(64), refresh_token: 'd'.repeat(64), user: { ...user, id: '22222222-2222-4222-8222-222222222222' } })
  let entered = 0
  const f = fixture(session(), async call => {
    if (String(call.body?.table).startsWith('held_')) { if (++entered === 4) ready.resolve(); await release.promise }
    return Response.json([])
  })
  const subscription = f.client.auth.onAuthStateChange(() => {}).data.subscription
  try {
    const held = Promise.all(Array.from({ length: 4 }, (_, index) => f.client.from(`held_${index}`).select('*')))
    await ready.promise
    const queued = Promise.resolve(f.client.from('crops').update({ name: 'Cuenta anterior' }).eq('id', user.id))
    await new Promise<void>(resolve => queueMicrotask(resolve))
    f.storage.setItem(storageKey, JSON.stringify(updated))
    for (const notify of handlers) notify({ key: storageKey })
    release.resolve()
    const [result] = await Promise.all([queued, held])
    assert.equal(result.error?.code, '401')
    assert.equal(f.calls.filter(call => call.body?.action === 'update').length, 0)
    assert.deepEqual(JSON.parse(f.storage.getItem(storageKey)!), updated)
    assert.equal((await f.client.from('crops').select('*')).error, null)
    assert.equal(headers(f.calls.at(-1)!).get('authorization'), `Bearer ${updated.access_token}`)
  } finally {
    release.resolve(); subscription.unsubscribe()
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('varias tandas que esperan hasta el margen de vencimiento comparten una renovación sin retener cupos', { timeout: 5000 }, async () => {
  let clock = now, active = 0, maximum = 0, queries = 0
  const firstReady = deferred<void>(), secondReady = deferred<void>(), firstRelease = deferred<void>(), secondRelease = deferred<void>()
  const updated = session({ access_token: 'c'.repeat(64), refresh_token: 'd'.repeat(64) })
  const f = fixture(session({ expires_at: now / 1000 + 40 }), async call => {
    active++; maximum = Math.max(maximum, active)
    try {
      if (call.url.includes('grant_type=refresh_token')) return Response.json(updated)
      const expired = headers(call).get('authorization') === `Bearer ${'a'.repeat(64)}` && clock >= now + 40_000
      const index = ++queries
      if (index === 4) firstReady.resolve()
      if (index === 8) secondReady.resolve()
      if (index <= 4) await firstRelease.promise
      else if (index <= 8) await secondRelease.promise
      return expired ? new Response(null, { status: 401 }) : Response.json([{ id: call.body?.table }])
    } finally { active-- }
  }, () => clock)
  const tables = Array.from({ length: 9 }, (_, index) => `batch_${index}`)
  const work = Promise.all(tables.map(table => f.client.from(table).select('*')))
  await firstReady.promise
  clock += 20_000; firstRelease.resolve()
  await secondReady.promise
  clock += 20_000; secondRelease.resolve()
  const results = await work
  assert.ok(results.every(result => result.error === null))
  for (let index = 0; index < tables.length; index++) assert.deepEqual(results[index].data, [{ id: tables[index] }])
  const sent = f.calls.filter(call => call.url.endsWith('/rest/v1/query'))
  assert.equal(sent.length, 9)
  assert.equal(new Set(sent.map(call => call.body?.table)).size, 9)
  assert.ok(sent.slice(4).every(call => headers(call).get('authorization') === `Bearer ${updated.access_token}`))
  assert.equal(f.calls.filter(call => call.url.includes('grant_type=refresh_token')).length, 1)
  assert.equal(maximum, 4)
  assert.deepEqual(JSON.parse(f.storage.getItem(storageKey)!), updated)
})

test('una mutación ya enviada no se repite y su respuesta tardía no borra otra identidad', { timeout: 5000 }, async () => {
  for (const status of [200, 401]) {
    const started = deferred<void>(), completed = deferred<Response>()
    const updated = session({ access_token: 'c'.repeat(64), refresh_token: 'd'.repeat(64), user: { ...user, id: '22222222-2222-4222-8222-222222222222' } })
    const f = fixture(session(), call => {
      if (call.body?.action === 'update') { started.resolve(); return completed.promise }
      if (call.url.includes('grant_type=password')) return Response.json(updated)
      return Response.json([])
    })
    const mutation = Promise.resolve(f.client.from('crops').update({ name: 'Enviada previamente' }).eq('id', user.id))
    await started.promise
    assert.equal((await f.client.auth.signInWithPassword({ email: 'another@example.invalid', password: 'fictitious-password-123' })).error, null)
    completed.resolve(status === 401 ? new Response(null, { status }) : Response.json({ id: user.id }))
    const result = await mutation
    assert.equal(result.error?.code ?? null, status === 401 ? '401' : null)
    assert.deepEqual(JSON.parse(f.storage.getItem(storageKey)!), updated)
    const sent = f.calls.filter(call => call.body?.action === 'update')
    assert.equal(sent.length, 1)
    assert.equal(headers(sent[0]).get('authorization'), `Bearer ${'a'.repeat(64)}`)
    assert.equal((await f.client.from('crops').select('*')).error, null)
    assert.equal(headers(f.calls.at(-1)!).get('authorization'), `Bearer ${updated.access_token}`)
  }
})

test('logout conserva su familia prevista si un login cambia la identidad durante refresh', { timeout: 5000 }, async () => {
  const refreshing = deferred<void>(), renewed = deferred<Response>()
  const initial = session({ expires_at: now / 1000 - 1 })
  const replacement = session({ access_token: 'e'.repeat(64), refresh_token: 'f'.repeat(64), user: { ...user, id: '22222222-2222-4222-8222-222222222222' } })
  const f = fixture(initial, call => {
    if (call.url.includes('grant_type=refresh_token')) { refreshing.resolve(); return renewed.promise }
    if (call.url.includes('grant_type=password')) return Response.json(replacement)
    return call.url.endsWith('/logout') ? new Response(null, { status: 204 }) : Response.json(replacement.user)
  })
  const checking = f.client.auth.getSession()
  await refreshing.promise
  const logout = f.client.auth.signOut()
  assert.equal((await f.client.auth.signInWithPassword({ email: 'another@example.invalid', password: 'fictitious-password-123' })).error, null)
  renewed.resolve(Response.json(session({ access_token: 'c'.repeat(64), refresh_token: 'd'.repeat(64) })))
  await Promise.all([checking, logout])
  const revocation = f.calls.find(call => call.url.endsWith('/logout'))!
  assert.equal(headers(revocation).get('authorization'), `Bearer ${initial.access_token}`)
  assert.deepEqual(JSON.parse(f.storage.getItem(storageKey)!), replacement)
})

test('login iniciado antes de logout no sobrevive cuando responde mientras la revocación sigue pendiente', { timeout: 5000 }, async () => {
  const loginStarted = deferred<void>(), logoutStarted = deferred<void>(), logged = deferred<Response>(), revoked = deferred<Response>()
  const initial = session(), replacement = session({ access_token: 'e'.repeat(64), refresh_token: 'f'.repeat(64), user: { ...user, id: '22222222-2222-4222-8222-222222222222' } })
  const f = fixture(initial, call => {
    if (call.url.includes('grant_type=password')) { loginStarted.resolve(); return logged.promise }
    if (call.url.endsWith('/logout')) { logoutStarted.resolve(); return revoked.promise }
    return Response.json(user)
  })
  const login = f.client.auth.signInWithPassword({ email: 'another@example.invalid', password: 'fictitious-password-123' })
  await loginStarted.promise
  const logout = f.client.auth.signOut()
  await logoutStarted.promise
  logged.resolve(Response.json(replacement))
  await login
  assert.deepEqual(JSON.parse(f.storage.getItem(storageKey)!), initial)
  revoked.resolve(new Response(null, { status: 204 }))
  assert.equal((await logout).error, null)
  assert.equal(f.storage.getItem(storageKey), null)
  assert.equal(f.calls.filter(call => call.url.includes('grant_type=password')).length, 1)
  assert.equal(f.calls.filter(call => call.url.endsWith('/logout')).length, 1)
  assert.equal(headers(f.calls.find(call => call.url.endsWith('/logout'))!).get('authorization'), `Bearer ${initial.access_token}`)
})
