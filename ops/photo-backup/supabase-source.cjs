'use strict';

// Read-only HTTP adapter; importing it performs no I/O and it is disabled by
// default. Deployment MUST first provision and independently review the fixed
// rr_photo_backup_reader role, a dedicated subject, SELECT-only access to every
// current object in listing-photos (including hidden/archived listings), bucket
// metadata SELECT, and an automatic short-lived credential issuer. These things
// are NOT installed by this file. A successful RLS-filtered list alone cannot
// prove that the principal can see the entire bucket. Provider acceptance must
// compare its inventory with an independently authorized complete inventory.
//
// Native wire contracts, checked 2026-12-11 against Supabase upstream:
// https://github.com/supabase/storage/blob/master/src/http/routes/object/listObjectsV2.ts
// https://github.com/supabase/storage/blob/master/src/http/routes/object/getObject.ts
// https://github.com/supabase/storage/blob/master/src/http/routes/object/getObjectInfo.ts
// https://github.com/supabase/storage/blob/master/src/storage/renderer/info.ts
// https://supabase.com/docs/guides/storage/buckets/object-versioning
// Version reads are public alpha. There is deliberately no fallback to an
// unversioned GET, fabricated version header, public URL or S3 versionId query.

const { createPublicKey, verify, randomBytes } = require('node:crypto');
const { TEST_ENVIRONMENTS } = require('../../server/test_environment_registry.cjs');

const PRODUCTION_REF = 'zrfztnbyynrdzfeblkeq';
const BUCKET = 'listing-photos';
const READER_ROLE = 'rr_photo_backup_reader';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VERSION = /^[A-Za-z0-9_-]{1,128}$/;
const PATH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[A-Za-z0-9][A-Za-z0-9._-]{0,220}\.(jpg|jpeg|png|webp)$/;
const TYPES = Object.freeze({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' });
const ETAG = /^"[\x21\x23-\x7e]{1,200}"$/;
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

class PhotoBackupSourceError extends Error {
  constructor(code) { super(code); this.name = 'PhotoBackupSourceError'; this.code = code; }
}
function fail(code) { throw new PhotoBackupSourceError(code); }

function publicJwtKey(jwk) {
  if (!object(jwk) || typeof jwk.kid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(jwk.kid) ||
      ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'].some(name => Object.hasOwn(jwk, name)) ||
      (jwk.use !== undefined && jwk.use !== 'sig') ||
      (jwk.key_ops !== undefined && (!Array.isArray(jwk.key_ops) || jwk.key_ops.some(op => op !== 'verify')))) return null;
  const validEc = jwk.kty === 'EC' && jwk.crv === 'P-256' && jwk.alg === 'ES256';
  const validRsa = jwk.kty === 'RSA' && jwk.alg === 'RS256';
  if (!validEc && !validRsa) return null;
  try {
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    if (validEc && (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1')) return null;
    if (validRsa && (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails?.modulusLength < 2048)) return null;
    return { key, kid: jwk.kid, alg: jwk.alg };
  } catch { return null; }
}

function decodeJwtPart(part) {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) fail('SOURCE_CREDENTIAL_REJECTED');
  const bytes = Buffer.from(part, 'base64url');
  if (bytes.toString('base64url') !== part) fail('SOURCE_CREDENTIAL_REJECTED');
  try { const value = JSON.parse(bytes.toString('utf8')); if (object(value)) return value; } catch { /* sanitized below */ }
  fail('SOURCE_CREDENTIAL_REJECTED');
}

function fresh(response, expectedUrl) {
  if (!(response instanceof Response) || response.status !== 200 || !response.body ||
      response.redirected || response.headers.has('location') ||
      (response.url && response.url !== expectedUrl)) fail('SOURCE_RESPONSE_REJECTED');
  const age = response.headers.get('age');
  if ((age !== null && (!/^\d+$/.test(age) || Number(age) !== 0)) ||
      ['cf-cache-status', 'x-vercel-cache', 'x-cache'].some(name => /HIT|STALE|UPDATING|REVALIDATED/i.test(response.headers.get(name) || '')) ||
      (response.headers.has('content-encoding') && response.headers.get('content-encoding').toLowerCase() !== 'identity')) {
    fail('SOURCE_FRESH_RESPONSE_REQUIRED');
  }
}

function createSupabasePhotoSource({
  enabled = false,
  projectRef = PRODUCTION_REF,
  expectedSubject,
  apiKey,
  jwtPublicKey,
  credentialProvider,
  fetchImpl = globalThis.fetch,
  clock = Date.now,
  maxObjects = 500,
  maxPages = 100,
  maxTotalBytes = 268435456,
  maxObjectBytes = 2097152,
  requestTimeoutMs = 20000,
  maxTokenLifetimeSeconds = 3600,
} = {}) {
  const allowedRefs = [PRODUCTION_REF, ...Object.values(TEST_ENVIRONMENTS).map(row => row.projectRef)];
  const jwtKey = publicJwtKey(jwtPublicKey);
  const configured = enabled === true && allowedRefs.includes(projectRef) && UUID.test(expectedSubject || '') &&
    typeof apiKey === 'string' && /^sb_publishable_[A-Za-z0-9_-]{10,200}$/.test(apiKey) && jwtKey &&
    typeof credentialProvider === 'function' && typeof fetchImpl === 'function' && typeof clock === 'function' &&
    integer(maxObjects, 1, 5000) && integer(maxPages, 1, 100) && integer(maxTotalBytes, 1, 5368709120) &&
    integer(maxObjectBytes, 1, 2097152) && integer(requestTimeoutMs, 1, 60000) &&
    integer(maxTokenLifetimeSeconds, 60, 3600);
  const origin = 'https://' + projectRef + '.supabase.co';
  const sourceIdentity = 'supabase:' + projectRef + ':' + BUCKET;
  let scan = null;
  let listing = false;

  function requireConfigured() { if (!configured) fail('SOURCE_NOT_CONFIGURED'); }
  function validateJwt(token) {
    if (typeof token !== 'string' || token.length > 16384) fail('SOURCE_CREDENTIAL_REJECTED');
    const parts = token.split('.');
    if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[2])) fail('SOURCE_CREDENTIAL_REJECTED');
    const header = decodeJwtPart(parts[0]), claims = decodeJwtPart(parts[1]);
    if (header.alg !== jwtKey.alg || header.kid !== jwtKey.kid || header.typ !== 'JWT' ||
        ['crit', 'jku', 'x5u', 'jwk'].some(name => Object.hasOwn(header, name))) fail('SOURCE_CREDENTIAL_REJECTED');
    const signature = Buffer.from(parts[2], 'base64url');
    if (signature.toString('base64url') !== parts[2]) fail('SOURCE_CREDENTIAL_REJECTED');
    const options = jwtKey.alg === 'ES256' ? { key: jwtKey.key, dsaEncoding: 'ieee-p1363' } : jwtKey.key;
    if (!verify('sha256', Buffer.from(parts[0] + '.' + parts[1]), options, signature)) fail('SOURCE_CREDENTIAL_REJECTED');
    const now = Math.floor(clock() / 1000);
    if (!integer(now, 0, Number.MAX_SAFE_INTEGER) || claims.iss !== origin + '/auth/v1' ||
        claims.aud !== 'authenticated' || claims.role !== READER_ROLE || claims.sub !== expectedSubject ||
        !integer(claims.iat, 0, now) || !integer(claims.exp, now + 1, Number.MAX_SAFE_INTEGER) ||
        claims.exp - claims.iat > maxTokenLifetimeSeconds || claims.exp <= claims.iat ||
        (claims.nbf !== undefined && !integer(claims.nbf, 0, now))) fail('SOURCE_CREDENTIAL_REJECTED');
    return claims;
  }

  // Only this function constructs URLs, methods and auth headers. No caller URL,
  // caller header, public route, transform, signed URL or write endpoint exists.
  async function request(route, { method = 'GET', body, ifMatch, signal, maxBytes = 1048576 } = {}) {
    requireConfigured();
    if (signal !== undefined && !(signal instanceof AbortSignal)) fail('SOURCE_REQUEST_REJECTED');
    if (signal?.aborted) fail('SOURCE_REQUEST_ABORTED');
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    let timer;
    const startedAt = clock();
    let token;
    function guard() {
      if (controller.signal.aborted || clock() > startedAt + requestTimeoutMs) fail('SOURCE_REQUEST_ABORTED');
      if (token !== undefined) validateJwt(token);
    }
    const work = async () => {
      const credentials = await credentialProvider({ projectRef, bucket: BUCKET, role: READER_ROLE, subject: expectedSubject, signal: controller.signal });
      guard(); token = credentials?.accessToken; validateJwt(token);
      const url = new URL('/storage/v1/' + route, origin);
      if (url.origin !== origin || !url.pathname.startsWith('/storage/v1/')) fail('SOURCE_REQUEST_REJECTED');
      if (method === 'GET') url.searchParams.set('cacheNonce', randomBytes(18).toString('base64url'));
      const headers = {
        authorization: 'Bearer ' + token, apikey: apiKey,
        'cache-control': 'no-cache, no-store, max-age=0', pragma: 'no-cache', 'accept-encoding': 'identity',
        accept: route.startsWith('object/authenticated/') ? 'image/jpeg,image/png,image/webp' : 'application/json',
      };
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (ifMatch !== undefined) headers['if-match'] = ifMatch;
      guard();
      const response = await fetchImpl(url.toString(), {
        method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error', cache: 'no-store', signal: controller.signal,
      });
      guard(); fresh(response, url.toString());
      const advertised = response.headers.get('content-length');
      if (advertised !== null && (!/^\d+$/.test(advertised) || Number(advertised) > maxBytes)) fail('SOURCE_SIZE_LIMIT');
      const reader = response.body.getReader(), chunks = [];
      let size = 0;
      try {
        for (;;) {
          guard(); const chunk = await reader.read(); guard();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > maxBytes) { await reader.cancel(); fail('SOURCE_SIZE_LIMIT'); }
          chunks.push(Buffer.from(chunk.value));
        }
      } finally { reader.releaseLock(); }
      guard();
      if (advertised !== null && Number(advertised) !== size) fail('SOURCE_RESPONSE_REJECTED');
      return { bytes: Buffer.concat(chunks, size), headers: new Headers(response.headers) };
    };
    try {
      return await Promise.race([work(), new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new PhotoBackupSourceError('SOURCE_REQUEST_ABORTED')); }, requestTimeoutMs);
      })]);
    } catch (error) {
      controller.abort();
      if (error instanceof PhotoBackupSourceError) throw error;
      fail('SOURCE_REQUEST_FAILED');
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }

  async function json(route, options) {
    const result = await request(route, options);
    if (!/^application\/json(?:;|$)/i.test(result.headers.get('content-type') || '')) fail('SOURCE_RESPONSE_REJECTED');
    try { return JSON.parse(result.bytes.toString('utf8')); } catch { fail('SOURCE_RESPONSE_REJECTED'); }
  }
  async function privateBucket(signal) {
    const bucket = await json('bucket/' + BUCKET, { signal, maxBytes: 65536 });
    if (!object(bucket) || bucket.id !== BUCKET || bucket.name !== BUCKET || bucket.public !== false) fail('SOURCE_PRIVATE_BUCKET_REQUIRED');
  }
  function inventoryItem(row) {
    if (!object(row) || !UUID.test(row.id || '') || row.bucket_id !== BUCKET || !PATH.test(row.name || '') ||
        !VERSION.test(row.version || '') || row.archived_at !== null || row.is_delete_marker !== false ||
        typeof row.is_versioned !== 'boolean' || !object(row.metadata) ||
        !integer(row.metadata.size, 1, maxObjectBytes) || row.metadata.mimetype !== TYPES[row.name.split('.').at(-1)]) fail('SOURCE_INVALID_INVENTORY');
    return Object.freeze({ path: row.name, version: row.version, size: row.metadata.size, contentType: row.metadata.mimetype });
  }
  function checkInfo(info, expected, responseEtag) {
    if (!object(info) || !UUID.test(info.id || '') || info.bucket_id !== BUCKET || info.name !== expected.path ||
        info.version !== expected.version || info.archived_at !== null || info.is_delete_marker !== false ||
        typeof info.is_versioned !== 'boolean' || info.size !== expected.size || info.content_type !== expected.contentType ||
        typeof info.etag !== 'string' || !ETAG.test(info.etag) || (responseEtag !== undefined && info.etag !== responseEtag)) {
      fail('SOURCE_VERSION_CHANGED');
    }
    return info.etag;
  }

  return Object.freeze({
    projectRef,
    bucket: BUCKET,
    async listPage({ cursor = null, limit = 50, signal } = {}) {
      requireConfigured();
      if (!integer(limit, 1, 100) || (cursor !== null && !/^[A-Za-z0-9_-]{24}$/.test(cursor))) fail('SOURCE_INVALID_CURSOR');
      if (listing) fail('SOURCE_INVENTORY_BUSY');
      listing = true;
      try {
        if (cursor === null) {
          scan = { nextCursor: null, providerCursor: undefined, seenCursors: new Set(), ids: new Set(), items: new Map(), last: '', pages: 0, total: 0, complete: false, limit };
        } else if (!scan || scan.complete || scan.nextCursor !== cursor || scan.limit !== limit) fail('SOURCE_INVALID_CURSOR');
        const current = scan;
        current.nextCursor = null; // A consumed cursor cannot be reused after an ambiguous request.
        if (++current.pages > maxPages) fail('SOURCE_INVENTORY_LIMIT');
        await privateBucket(signal);
        const result = await json('object/list-v2/' + BUCKET, { method: 'POST', signal, body: {
          prefix: '', with_delimiter: false, limit, sortBy: { column: 'name', order: 'asc' },
          noncurrentVersions: 'exclude', deleteMarkers: 'exclude',
          ...(current.providerCursor === undefined ? {} : { cursor: current.providerCursor }),
        } });
        if (scan !== current || !object(result) || !Array.isArray(result.folders) || result.folders.length !== 0 ||
            !Array.isArray(result.objects) || result.objects.length > limit || typeof result.hasNext !== 'boolean') fail('SOURCE_INCOMPLETE_INVENTORY');
        const items = [];
        for (const row of result.objects) {
          const item = inventoryItem(row);
          if (item.path <= current.last || current.ids.has(row.id)) fail('SOURCE_INVALID_INVENTORY');
          current.total += item.size;
          if (current.items.size >= maxObjects || current.total > maxTotalBytes) fail('SOURCE_INVENTORY_LIMIT');
          current.items.set(item.path, item); current.ids.add(row.id); current.last = item.path; items.push(item);
        }
        if (result.hasNext) {
          if (items.length !== limit || typeof result.nextCursor !== 'string' || result.nextCursor.length < 1 ||
              result.nextCursor.length > 4096 || current.seenCursors.has(result.nextCursor) ||
              result.nextCursorKey !== current.last || current.items.size >= maxObjects || current.pages >= maxPages || current.total >= maxTotalBytes) fail('SOURCE_INCOMPLETE_INVENTORY');
          current.seenCursors.add(result.nextCursor); current.providerCursor = result.nextCursor;
          current.nextCursor = randomBytes(18).toString('base64url');
        } else {
          if (result.nextCursor !== undefined && result.nextCursor !== null) fail('SOURCE_INCOMPLETE_INVENTORY');
          current.complete = true;
        }
        return { sourceIdentity, checkedAt: clock(), items, nextCursor: current.nextCursor };
      } catch (error) {
        if (scan) { scan.complete = false; scan.nextCursor = null; }
        throw error;
      } finally { listing = false; }
    },
    async readVersion({ path, version, signal } = {}) {
      requireConfigured();
      if (!PATH.test(path || '') || !VERSION.test(version || '')) fail('SOURCE_INVALID_PATH');
      const current = scan, expected = current?.items.get(path);
      if (!current?.complete || !expected || expected.version !== version) fail('SOURCE_COMPLETE_INVENTORY_REQUIRED');
      await privateBucket(signal);
      const encoded = path.split('/').map(encodeURIComponent).join('/');
      const infoRoute = 'object/info/authenticated/' + BUCKET + '/' + encoded;
      const info = await json(infoRoute + '?versionId=' + encodeURIComponent(version), { signal, maxBytes: 65536 });
      const etag = checkInfo(info, expected);
      const result = await request('object/authenticated/' + BUCKET + '/' + encoded + '?versionId=' + encodeURIComponent(version), {
        signal, ifMatch: etag, maxBytes: expected.size,
      });
      if (result.bytes.length !== expected.size || result.headers.get('content-length') !== String(expected.size) ||
          (result.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() !== expected.contentType ||
          result.headers.get('etag') !== etag) fail('SOURCE_VERSION_CHANGED');
      // A versioned read can legitimately return an old version. The backup
      // contract is stricter: any source replacement/deletion during the run
      // makes it incomplete, so re-read CURRENT metadata after consuming bytes.
      const after = await json(infoRoute, { signal, maxBytes: 65536 });
      checkInfo(after, expected, etag);
      if (scan !== current || !current.complete) fail('SOURCE_INVENTORY_CHANGED');
      return { version: info.version, response: new Response(result.bytes, { status: 200, headers: result.headers }) };
    },
  });
}

module.exports = Object.freeze({ createSupabasePhotoSource, PhotoBackupSourceError });
