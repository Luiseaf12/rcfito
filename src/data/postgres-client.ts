import type { Session, SupabaseClient } from '@supabase/supabase-js'
import type { Connection } from './connection-config'

type Failure = { message: string; code?: string }
type Result = { data: unknown; error: Failure | null }
type Query = { table: string; action: string; columns: string[] | '*' | null; equals: { column: string; value: unknown }[]; order: { column: string; ascending: boolean }[]; offset: number; limit?: number; cardinality: 'many' | 'one' | 'maybeOne'; values?: unknown; onConflict?: string }
type Options = { fetch?: typeof fetch; storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>; now?: () => number; storageKey: string }

/** Transport for the subset used by workspace/appearance. No Supabase service or JWT decoding. */
export function createPostgresClient(connection: Connection, options: Options): SupabaseClient {
  const http = options.fetch ?? fetch, storage = options.storage ?? localStorage, now = options.now ?? Date.now
  const listeners = new Set<(event: string, session: Session | null) => void>()
  let current: Session | null = null, revision = 0, authorizationVersion = 0, pending: Promise<Session | null> | null = null, signingOut = false
  let activeRequests = 0
  const waitingRequests: (() => void)[] = []
  function enterRequest(): Promise<void> {
    return new Promise(resolve => {
      if (activeRequests < 4) { activeRequests++; resolve() }
      else waitingRequests.push(resolve)
    })
  }
  function leaveRequest() {
    const next = waitingRequests.shift()
    if (next) next()
    else activeRequests--
  }
  const read = (): Session | null => {
    try { const s = JSON.parse(storage.getItem(options.storageKey) ?? 'null'); return s && typeof s.access_token === 'string' && typeof s.refresh_token === 'string' && typeof s.user?.id === 'string' && Number.isFinite(s.expires_at) ? s : null } catch { return null }
  }
  current = read()
  function updateCurrent(next: Session | null, invalidate = false) {
    if (invalidate || current?.user.id !== next?.user.id) authorizationVersion++
    current = next
  }
  function save(session: Session | null, event: string) {
    revision++; updateCurrent(session, event !== 'TOKEN_REFRESHED')
    try { if (session) storage.setItem(options.storageKey, JSON.stringify(session)); else storage.removeItem(options.storageKey) } catch { /* A session can remain in memory when persistence is unavailable. */ }
    for (const notify of listeners) queueMicrotask(() => notify(event, session))
  }
  async function sendRequest(path: string, method: string, body?: unknown, token?: string): Promise<Result> {
    try {
      const response = await http(connection.url + path, { method, cache: 'no-store', credentials: 'omit', redirect: 'error',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000) })
      let data = null
      try { data = response.status === 204 ? null : await response.json() }
      catch (error) { if (response.ok) throw error }
      if (!response.ok) {
        const fallback = response.status === 401 ? 'Inicia sesión nuevamente.' : 'No se pudo completar la solicitud.'
        const message = typeof data?.message === 'string' ? data.message : typeof data?.error === 'string' ? data.error : fallback
        return { data: null, error: Object.assign(new Error(message), { code: response.status === 401 ? '401' : typeof data?.code === 'string' ? data.code : String(response.status) }) }
      }
      return { data, error: null }
    } catch { return { data: null, error: Object.assign(new Error('No se pudo conectar con el servidor. Intenta nuevamente.'), { code: 'NETWORK_ERROR' }) } }
  }
  async function request(path: string, method: string, body?: unknown, token?: string): Promise<Result> {
    await enterRequest()
    try { return await sendRequest(path, method, body, token) }
    finally { leaveRequest() }
  }
  async function session(): Promise<Session | null> {
    if (signingOut) return null
    if (!current) return null
    if ((current.expires_at ?? 0) > now() / 1000 + 30) return current
    if (pending) return pending
    const work = async () => {
      const stored = read()
      if (stored && stored.refresh_token !== current?.refresh_token) updateCurrent(stored)
      if (!current || (current.expires_at ?? 0) > now() / 1000 + 30) return current
      const started = revision, refresh = current.refresh_token
      const result = await request('/auth/v1/token?grant_type=refresh_token', 'POST', { refresh_token: refresh })
      if (started !== revision) return current
      if (result.error) {
        const newer = read()
        if (newer && newer.refresh_token !== refresh) { updateCurrent(newer); return newer }
        if (result.error.code !== 'NETWORK_ERROR' && !/^5\d\d$/.test(result.error.code ?? '')) save(null, 'SIGNED_OUT')
        return null
      }
      save(result.data as Session, 'TOKEN_REFRESHED'); return current
    }
    pending = (typeof navigator !== 'undefined' && navigator.locks
      ? navigator.locks.request(options.storageKey, work) : work()).finally(() => { pending = null })
    return pending
  }
  async function authorizedRequest(path: string, method: string, body?: unknown): Promise<{ result: Result; session: Session | null; rejected?: boolean }> {
    const identity = current?.user.id, version = authorizationVersion
    const changed = () => signingOut || !current || current.user.id !== identity || authorizationVersion !== version
    const cancelled = () => ({ result: { data: null, error: Object.assign(new Error('Inicia sesión nuevamente.'), { code: '401' }) }, session: null })
    while (true) {
      if (changed()) return cancelled()
      const s = await session()
      if (!s || changed()) return cancelled()
      await enterRequest()
      if (changed()) { leaveRequest(); return cancelled() }
      // Waiting for a slot may outlive the bearer. Release before renewing, so
      // a refresh never waits on slots held by requests waiting for that refresh.
      if (current?.access_token !== s.access_token || (current.expires_at ?? 0) <= now() / 1000 + 30) { leaveRequest(); continue }
      try {
        const result = await sendRequest(path, method, body, s.access_token)
        const rejected = result.error?.code === '401' && !changed() && current?.access_token === s.access_token
        if (rejected) save(null, 'SIGNED_OUT')
        return { result, session: s, rejected }
      } finally { leaveRequest() }
    }
  }
  async function authorized(path: string, method: string, body?: unknown): Promise<Result> {
    return (await authorizedRequest(path, method, body)).result
  }
  class Builder implements PromiseLike<Result> {
    private value: Query
    private execution: Promise<Result> | null = null
    constructor(table: string) { this.value = { table, action: 'select', columns: '*', equals: [], order: [], offset: 0, limit: 500, cardinality: 'many' } }
    select(columns = '*') { this.value.columns = columns === '*' ? '*' : columns.split(','); return this }
    returns<T>() { return this as unknown as Builder & { __type?: T } }
    eq(column: string, value: unknown) { this.value.equals.push({ column, value }); return this }
    order(column: string, options: { ascending?: boolean } = {}) { this.value.order.push({ column, ascending: options.ascending !== false }); return this }
    range(from: number, to: number) { this.value.offset = from; this.value.limit = to - from + 1; return this }
    single() { this.value.cardinality = 'one'; return this }
    maybeSingle() { this.value.cardinality = 'maybeOne'; return this }
    private mutation(action: string, values?: unknown) { this.value.action = action; this.value.columns = null; delete this.value.limit; if (values !== undefined) this.value.values = values; return this }
    insert(values: unknown) { return this.mutation('insert', values) }
    update(values: unknown) { return this.mutation('update', values) }
    delete() { return this.mutation('delete') }
    upsert(values: unknown, options: { onConflict?: string } = {}) { this.mutation('upsert', values); this.value.onConflict = options.onConflict; return this }
    then<T1 = Result, T2 = never>(yes?: ((value: Result) => T1 | PromiseLike<T1>) | null, no?: ((reason: unknown) => T2 | PromiseLike<T2>) | null): PromiseLike<T1 | T2> {
      this.execution ??= authorized('/rest/v1/query', 'POST', this.value)
      return this.execution.then(yes, no)
    }
  }
  const auth = {
    async getSession() {
      const s = await session()
      if (!s) return { data: { session: null }, error: null }
      const validating = revision
      const { result, session: validated, rejected } = await authorizedRequest('/auth/v1/user', 'GET')
      if (validating !== revision && !rejected) return { data: { session: current }, error: null }
      if (result.error) {
        return { data: { session: null }, error: result.error }
      }
      return { data: { session: validated }, error: null }
    },
    async signInWithPassword(input: { email: string; password: string }) {
      const started = revision, version = authorizationVersion, result = await request('/auth/v1/token?grant_type=password', 'POST', input)
      if (!result.error && started === revision && version === authorizationVersion) save(result.data as Session, 'SIGNED_IN')
      return { data: { session: result.error ? null : current }, error: result.error }
    },
    async signOut() {
      const initial = current
      signingOut = true; authorizationVersion++
      const version = authorizationVersion
      const renewed = pending ? await pending : null
      const s = renewed && authorizationVersion === version && renewed.user.id === initial?.user.id ? renewed : initial
      if (s) {
        const result = await request('/auth/v1/logout', 'POST', {}, s.access_token)
        if (result.error && result.error.code !== '401') { signingOut = false; return result }
      }
      if (authorizationVersion === version) save(null, 'SIGNED_OUT')
      signingOut = false; return { error: null }
    },
    onAuthStateChange(callback: (event: string, s: Session | null) => void) {
      listeners.add(callback)
      const sync = (event: StorageEvent) => { if (event.key === options.storageKey) { updateCurrent(read()); revision++; callback(current ? 'TOKEN_REFRESHED' : 'SIGNED_OUT', current) } }
      if (typeof window !== 'undefined') window.addEventListener('storage', sync)
      return { data: { subscription: { unsubscribe() { listeners.delete(callback); if (typeof window !== 'undefined') window.removeEventListener('storage', sync) } } } }
    },
  }
  // A single compatibility boundary lets the existing mapping and command coordinator
  // keep their tested fluent interface; all network operations use this native transport.
  return { auth, from: (table: string) => new Builder(table), rpc: (name: string, args: unknown = {}) => authorized(`/rest/v1/rpc/${encodeURIComponent(name)}`, 'POST', args),
    functions: { invoke: (name: string, options: { body: unknown }) => authorized(`/functions/v1/${encodeURIComponent(name)}`, 'POST', options.body) } } as unknown as SupabaseClient
}
