// Recuperación temporal y acotada del único objeto cifrado de configuración IA.
// No exporta raíces, claves en claro, sesiones ni otros objetos del bucket.
export const createStorageExportHandler = (() => {
  const path = '/api/migration/ai-settings';
  const objectKey = 'rcfito/ai-settings.json';
  const maximumBytes = 16_384;
  const defaultUntil = Date.UTC(2026, 11, 14, 23, 30);
  const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  const fields = ['version', 'revision', 'updatedBy', 'updatedAt', 'testedAt', 'iv', 'ciphertext'];
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  function json(error, status, extra = {}) {
    return Response.json({ error }, { status, headers: { ...headers, ...extra } });
  }

  async function authorized(request, env) {
    const expected = env?.RCFITO_TUNNEL_UPDATE_SECRET;
    const match = /^Bearer ([A-Za-z0-9_-]{32,512})$/.exec(request.headers.get('authorization') ?? '');
    if (typeof expected !== 'string' || !/^[A-Za-z0-9_-]{32,512}$/.test(expected) || !match) return false;
    const encoder = new TextEncoder();
    const digests = await Promise.all([expected, match[1]].map(secret => crypto.subtle.digest('SHA-256', encoder.encode(secret))));
    const [left, right] = digests.map(digest => new Uint8Array(digest));
    let difference = 0;
    for (let index = 0; index < left.length; index++) difference |= left[index] ^ right[index];
    return difference === 0;
  }

  function base64Bytes(value, minimum, maximum) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length > maximum * 2) return false;
    try {
      const normalized = value.replaceAll('-', '+').replaceAll('_', '/');
      const bytes = atob(normalized + '='.repeat((4 - normalized.length % 4) % 4));
      return bytes.length >= minimum && bytes.length <= maximum;
    } catch { return false; }
  }

  function validEnvelope(value) {
    return value && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field))
      && value.version === 1 && typeof value.revision === 'string' && uuid.test(value.revision)
      && typeof value.updatedBy === 'string' && uuid.test(value.updatedBy)
      && typeof value.updatedAt === 'string' && Number.isFinite(Date.parse(value.updatedAt))
      && typeof value.testedAt === 'string' && Number.isFinite(Date.parse(value.testedAt))
      && base64Bytes(value.iv, 12, 12) && base64Bytes(value.ciphertext, 16, 12_000);
  }

  async function bytesOf(object) {
    if (!Number.isInteger(object.size) || object.size < 1 || object.size > maximumBytes
      || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(object.httpMetadata?.contentType ?? '')) throw new Error('INVALID_OBJECT');
    const reader = object.body?.getReader();
    if (!reader) throw new Error('INVALID_OBJECT');
    const chunks = []; let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maximumBytes) { await reader.cancel(); throw new Error('INVALID_OBJECT'); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    if (total !== object.size) throw new Error('INVALID_OBJECT');
    const bytes = new Uint8Array(total); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    if (!validEnvelope(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))) throw new Error('INVALID_OBJECT');
    return bytes;
  }

  async function emptyBody(request) {
    if (request.headers.has('content-length') && request.headers.get('content-length') !== '0') return false;
    if (!request.body) return true;
    const reader = request.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return true;
        if (value.byteLength) { await reader.cancel(); return false; }
      }
    } finally { reader.releaseLock(); }
  }

  return function createStorageExportHandler({ now = Date.now, until = defaultUntil } = {}) {
    if (typeof now !== 'function' || !Number.isFinite(until)) throw new Error('INVALID_EXPORT_DEADLINE');
    return async function storageExport(request, env) {
      const url = new URL(request.url);
      const enteredAt = now();
      if (url.pathname !== path || url.search || url.hash || !Number.isFinite(enteredAt) || enteredAt >= until) return json('Ruta no disponible.', 404);
      if (request.method !== 'POST') return json('Método no permitido.', 405, { allow: 'POST' });
      if (request.headers.has('origin')) return json('Origen no permitido.', 403);
      if (!await authorized(request, env)) return json('Recuperación no autorizada.', 401);
      // No recibe claves de objetos ni selectores; solamente admite un POST vacío.
      if (!env?.BUCKET || typeof env.BUCKET.get !== 'function') return json('Recuperación no disponible.', 503);
      try {
        if (!await emptyBody(request)) return json('Solicitud no válida.', 400);
        const object = await env.BUCKET.get(objectKey);
        if (!object) return json('No hay configuración cifrada guardada.', 404);
        const bytes = await bytesOf(object);
        const completedAt = now();
        if (!Number.isFinite(completedAt) || completedAt >= until) return json('Ruta no disponible.', 404);
        return new Response(bytes, { status: 200, headers: { ...headers, 'content-type': 'application/json', 'content-length': String(bytes.length) } });
      } catch { return json('No se confirmó la recuperación del objeto cifrado.', 503); }
    };
  };
})();
