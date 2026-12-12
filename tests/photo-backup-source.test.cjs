'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign } = require('node:crypto');
const { createSupabasePhotoSource } = require('../ops/photo-backup/supabase-source.cjs');
const { createPhotoBackupRecovery } = require('../server/backup_recovery_photos.cjs');

const REF = 'tzymapahsfiyhgilsmxl';
const ORIGIN = 'https://' + REF + '.supabase.co';
const SUBJECT = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const SELLER = '11111111-1111-4111-8111-111111111111';
const LISTING = '22222222-2222-4222-8222-222222222222';
const A = SELLER + '/' + LISTING + '/a.jpg';
const B = SELLER + '/' + LISTING + '/b.jpg';
const NOW = Date.UTC(2026, 11, 12, 5, 0, 0);
const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'source-test-key', alg: 'ES256', use: 'sig' };
const jpeg = value => Buffer.from([255, 216, 255, value]);
function jwt(claims = {}, header = {}, key = pair.privateKey) {
  const h = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256', kid: jwk.kid, ...header })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ iss: ORIGIN + '/auth/v1', aud: 'authenticated', sub: SUBJECT,
    role: 'rr_photo_backup_reader', iat: NOW / 1000 - 10, exp: NOW / 1000 + 1800, ...claims })).toString('base64url');
  return h + '.' + p + '.' + sign('sha256', Buffer.from(h + '.' + p), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
}
function row(path, n = 1) {
  return { id: '33333333-3333-4333-8333-' + String(n).padStart(12, '0'), name: path,
    bucket_id: 'listing-photos', version: 'version-' + n, archived_at: null,
    is_delete_marker: false, is_versioned: true, metadata: { size: 4, mimetype: 'image/jpeg' } };
}
function info(r, suffix = '') {
  return { id: r.id, name: r.name, bucket_id: r.bucket_id, version: r.version,
    archived_at: r.archived_at, is_delete_marker: r.is_delete_marker, is_versioned: r.is_versioned,
    size: r.metadata.size, content_type: r.metadata.mimetype, etag: '"etag-' + r.version + suffix + '"' };
}
function json(value, headers = {}) {
  const data = Buffer.from(JSON.stringify(value));
  return new Response(data, { headers: { 'content-type': 'application/json', 'content-length': String(data.length), ...headers } });
}
function fixture(options = {}) {
  let now = NOW;
  const records = new Map([[A, row(A)], [B, row(B, 2)]]);
  const calls = [], hooks = {};
  const credentials = { accessToken: jwt() };
  const fetchImpl = async (url, request) => {
    const u = new URL(url), call = { url: u, request }; calls.push(call);
    if (hooks.before) await hooks.before(call);
    if (hooks.response) { const response = await hooks.response(call); if (response) return response; }
    if (u.pathname === '/storage/v1/bucket/listing-photos') return json({ id: 'listing-photos', name: 'listing-photos', public: false });
    if (u.pathname === '/storage/v1/object/list-v2/listing-photos') {
      const body = JSON.parse(request.body);
      if (hooks.list) return hooks.list(body);
      const all = [...records.values()].sort((a, b) => a.name < b.name ? -1 : 1);
      const offset = body.cursor === undefined ? 0 : Number(body.cursor.split(':').at(-1));
      const objects = all.slice(offset, offset + body.limit), hasNext = offset + body.limit < all.length;
      return json({ folders: [], objects, hasNext, ...(hasNext ? { nextCursor: 'opaque+/=:' + (offset + body.limit), nextCursorKey: objects.at(-1).name } : {}) });
    }
    const infoPrefix = '/storage/v1/object/info/authenticated/listing-photos/';
    if (u.pathname.startsWith(infoPrefix)) {
      const r = records.get(decodeURIComponent(u.pathname.slice(infoPrefix.length)));
      if (hooks.info) return hooks.info(r, u);
      return r ? json(info(r)) : new Response('gone', { status: 404 });
    }
    const objectPrefix = '/storage/v1/object/authenticated/listing-photos/';
    if (u.pathname.startsWith(objectPrefix)) {
      const r = records.get(decodeURIComponent(u.pathname.slice(objectPrefix.length)));
      if (hooks.download) return hooks.download(r, u, request);
      return r ? new Response(jpeg(r.name === A ? 1 : 2), { headers: {
        'content-type': r.metadata.mimetype, 'content-length': String(r.metadata.size), etag: info(r).etag,
      } }) : new Response('gone', { status: 404 });
    }
    throw new Error('unexpected request');
  };
  const adapter = createSupabasePhotoSource({ enabled: true, projectRef: REF, expectedSubject: SUBJECT,
    apiKey: 'sb_publishable_synthetic_only_123', jwtPublicKey: jwk, credentialProvider: async () => credentials,
    fetchImpl, clock: () => now, ...options });
  return { adapter, calls, hooks, records, credentials, setNow: value => { now = value; }, fetchImpl };
}
async function inventory(f, limit = 50) {
  let cursor = null; const items = [];
  do { const page = await f.adapter.listPage({ cursor, limit }); items.push(...page.items); cursor = page.nextCursor; } while (cursor !== null);
  return items;
}

test('source is disabled by default and rejects unreviewed targets and broad credentials before I/O', async () => {
  const variants = [{ enabled: false }, { projectRef: 'evil' }, { expectedSubject: 'not-a-subject' },
    { apiKey: 'sb_secret_never-accepted' }, { jwtPublicKey: { ...jwk, d: 'private-key-not-accepted' } },
    { jwtPublicKey: { ...jwk, alg: 'HS256' } }];
  for (const option of variants) {
    const f = fixture(option);
    await assert.rejects(f.adapter.listPage(), /SOURCE_NOT_CONFIGURED/);
    assert.equal(f.calls.length, 0);
  }
  await assert.rejects(createSupabasePhotoSource().listPage(), /SOURCE_NOT_CONFIGURED/);
});

test('native flat pagination covers hidden listing objects and yields ordered complete inventory', async () => {
  const f = fixture();
  // Listing visibility is never consulted: every storage object is copied.
  f.records.get(A).user_metadata = { listing_status: 'archived' };
  const first = await f.adapter.listPage({ limit: 1 });
  assert.equal(first.items[0].path, A); assert.match(first.nextCursor, /^[A-Za-z0-9_-]{24}$/);
  await assert.rejects(f.adapter.readVersion({ path: A, version: 'version-1' }), /SOURCE_COMPLETE_INVENTORY_REQUIRED/);
  const last = await f.adapter.listPage({ limit: 1, cursor: first.nextCursor });
  assert.equal(last.items[0].path, B); assert.equal(last.nextCursor, null);
  assert.equal(last.sourceIdentity, 'supabase:' + REF + ':listing-photos'); assert.equal(last.checkedAt, NOW);
  const lists = f.calls.filter(c => c.request.method === 'POST');
  assert.deepEqual(JSON.parse(lists[0].request.body), { prefix: '', with_delimiter: false, limit: 1,
    sortBy: { column: 'name', order: 'asc' }, noncurrentVersions: 'exclude', deleteMarkers: 'exclude' });
  assert.equal(JSON.parse(lists[1].request.body).cursor, 'opaque+/=:1');
  for (const { url, request } of f.calls) {
    assert.equal(url.origin, ORIGIN); assert.equal(request.redirect, 'error'); assert.equal(request.cache, 'no-store');
    assert.match(request.headers['cache-control'], /no-store/);
  }
});

test('exact read proves native version and strong ETag then rechecks the current version', async () => {
  const f = fixture(); await inventory(f);
  const read = await f.adapter.readVersion({ path: A, version: 'version-1' });
  assert.equal(read.version, 'version-1'); assert.deepEqual(Buffer.from(await read.response.arrayBuffer()), jpeg(1));
  const relevant = f.calls.filter(c => c.url.pathname.endsWith(A));
  assert.equal(relevant.length, 3);
  assert.equal(relevant[0].url.searchParams.get('versionId'), 'version-1');
  assert.equal(relevant[1].url.searchParams.get('versionId'), 'version-1');
  assert.equal(relevant[1].request.headers['if-match'], '"etag-version-1"');
  assert.equal(relevant[2].url.searchParams.has('versionId'), false);
  assert.equal(new Set(relevant.map(c => c.url.searchParams.get('cacheNonce'))).size, 3);
});

test('untrusted path or version never enters an HTTP URL', async () => {
  for (const path of ['https://attacker.invalid/photo.jpg', '//attacker.invalid/a.jpg', A + '?x=1',
    SELLER + '/' + LISTING + '/../a.jpg', SELLER + '/' + LISTING + '/%2e%2e.jpg', A + '\\escape']) {
    const f = fixture(); await inventory(f); const count = f.calls.length;
    await assert.rejects(f.adapter.readVersion({ path, version: 'version-1' }), /SOURCE_INVALID_PATH/);
    assert.equal(f.calls.length, count);
  }
  const f = fixture(); await inventory(f); const count = f.calls.length;
  await assert.rejects(f.adapter.readVersion({ path: A, version: 'wrong-version' }), /SOURCE_COMPLETE_INVENTORY_REQUIRED/);
  assert.equal(f.calls.length, count);
});

test('JWT signatures, project, subject, role, lifetime and timing are enforced before HTTP', async () => {
  const claims = [{ role: 'service_role' }, { role: 'authenticated' }, { role: 'anon' },
    { sub: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb' }, { iss: 'https://attacker.invalid/auth/v1' },
    { aud: 'other' }, { exp: NOW / 1000 }, { exp: NOW / 1000 + 7200 },
    { iat: NOW / 1000 + 1 }, { nbf: NOW / 1000 + 1 }];
  const tokens = claims.map(value => jwt(value));
  tokens.push(jwt({}, { alg: 'none' }), jwt({}, { kid: 'wrong-key' }), jwt({}, { jku: 'https://attacker.invalid/key' }));
  const foreign = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  tokens.push(jwt({}, {}, foreign.privateKey));
  for (const accessToken of tokens) {
    const f = fixture(); f.credentials.accessToken = accessToken;
    await assert.rejects(f.adapter.listPage(), /SOURCE_CREDENTIAL_REJECTED/); assert.equal(f.calls.length, 0);
  }
});

test('expiry during response consumption invalidates the read and exposes no bytes', async () => {
  const f = fixture(); f.credentials.accessToken = jwt({ exp: NOW / 1000 + 5 }); await inventory(f);
  f.hooks.download = () => {
    f.setNow(NOW + 5000);
    return new Response(jpeg(1), { headers: { 'content-type': 'image/jpeg', 'content-length': '4', etag: '"etag-version-1"' } });
  };
  await assert.rejects(f.adapter.readVersion({ path: A, version: 'version-1' }), /SOURCE_CREDENTIAL_REJECTED/);
});

test('source metadata replacement, deletion and weak or substituted ETags fail closed', async () => {
  for (const mode of ['wrong-version', 'weak-etag', 'wrong-path', 'wrong-bucket', 'wrong-size', 'wrong-mime', 'deleted']) {
    const f = fixture(); await inventory(f);
    f.hooks.info = r => {
      if (mode === 'deleted') return new Response('gone', { status: 404 });
      const x = info(r);
      if (mode === 'wrong-version') x.version = 'replacement';
      if (mode === 'weak-etag') x.etag = 'W/"etag-version-1"';
      if (mode === 'wrong-path') x.name = B;
      if (mode === 'wrong-bucket') x.bucket_id = 'another-bucket';
      if (mode === 'wrong-size') x.size++;
      if (mode === 'wrong-mime') x.content_type = 'image/png';
      return json(x);
    };
    await assert.rejects(f.adapter.readVersion({ path: A, version: 'version-1' }), /SOURCE_VERSION_CHANGED|SOURCE_RESPONSE_REJECTED/);
    assert.equal(f.calls.some(c => c.url.pathname.startsWith('/storage/v1/object/authenticated/')), false);
  }
});

test('a retained old version cannot mask replacement or deletion during download', async () => {
  for (const mode of ['replacement', 'deletion']) {
    const f = fixture(); await inventory(f);
    f.hooks.download = r => {
      const etag = info(r).etag;
      if (mode === 'replacement') f.records.set(A, { ...r, version: 'new-version' }); else f.records.delete(A);
      return new Response(jpeg(1), { headers: { 'content-type': 'image/jpeg', 'content-length': '4', etag } });
    };
    await assert.rejects(f.adapter.readVersion({ path: A, version: 'version-1' }), /SOURCE_VERSION_CHANGED|SOURCE_RESPONSE_REJECTED/);
  }
});

test('server ignoring If-Match or returning substituted bytes cannot pass the response checks', async () => {
  for (const mode of ['etag', 'length', 'mime', 'oversize', 'no-length', 'precondition']) {
    const f = fixture(); await inventory(f);
    f.hooks.download = () => {
      if (mode === 'precondition') return new Response('changed', { status: 412 });
      const headers = { 'content-type': mode === 'mime' ? 'image/png' : 'image/jpeg',
        'content-length': mode === 'length' ? '3' : '4', etag: mode === 'etag' ? '"substitute"' : '"etag-version-1"' };
      if (mode === 'no-length') delete headers['content-length'];
      return new Response(mode === 'oversize' ? Buffer.alloc(5) : jpeg(1), { headers });
    };
    await assert.rejects(f.adapter.readVersion({ path: A, version: 'version-1' }), /SOURCE_VERSION_CHANGED|SOURCE_SIZE_LIMIT|SOURCE_RESPONSE_REJECTED/);
  }
});

test('stale cache, redirects, partial responses and public source buckets are rejected', async () => {
  const responses = [() => json({}, { age: '1' }), () => json({}, { 'cf-cache-status': 'HIT' }),
    () => json({}, { 'x-cache': 'Hit from cloudfront' }), () => new Response('redirect', { status: 302, headers: { location: 'https://attacker.invalid' } }),
    () => new Response('partial', { status: 206 }), () => json({ id: 'listing-photos', name: 'listing-photos', public: true })];
  for (const response of responses) {
    const f = fixture(); f.hooks.response = response;
    await assert.rejects(f.adapter.listPage(), /SOURCE_FRESH_RESPONSE_REQUIRED|SOURCE_RESPONSE_REJECTED|SOURCE_PRIVATE_BUCKET_REQUIRED/);
    assert.equal(f.calls.length, 1);
  }
});

test('folder collapsing, invalid rows, omissions and inconsistent continuation cannot report completion', async () => {
  const responses = [
    { folders: [{ name: SELLER }], objects: [], hasNext: false },
    { folders: [], objects: [], hasNext: true, nextCursor: 'next' },
    { folders: [], objects: [row(A), row(A)], hasNext: false },
    { folders: [], objects: [row(B, 2), row(A)], hasNext: false },
    { folders: [], objects: [{ ...row(A), archived_at: '2026-12-10T00:00:00Z' }], hasNext: false },
    { folders: [], objects: [{ ...row(A), version: undefined }], hasNext: false },
    { folders: [], objects: [{ ...row(A), is_delete_marker: true }], hasNext: false },
    { folders: [], objects: [row(A)], hasNext: false, nextCursor: 'unexpected' },
  ];
  for (const value of responses) {
    const f = fixture(); f.hooks.list = () => json(value);
    await assert.rejects(inventory(f), /SOURCE_INCOMPLETE_INVENTORY|SOURCE_INVALID_INVENTORY/);
    await assert.rejects(f.adapter.readVersion({ path: A, version: 'version-1' }), /SOURCE_COMPLETE_INVENTORY_REQUIRED/);
  }
});

test('cursor replay and limits cannot silently omit the remaining inventory', async () => {
  const f = fixture(); const page = await f.adapter.listPage({ limit: 1 });
  await f.adapter.listPage({ cursor: page.nextCursor, limit: 1 });
  await assert.rejects(f.adapter.listPage({ cursor: page.nextCursor, limit: 1 }), /SOURCE_INVALID_CURSOR/);
  for (const options of [{ maxObjects: 1 }, { maxPages: 1 }, { maxTotalBytes: 4 }]) {
    const limited = fixture(options);
    await assert.rejects(inventory(limited, 1), /SOURCE_INCOMPLETE_INVENTORY|SOURCE_INVENTORY_LIMIT/);
  }
  const loop = fixture();
  loop.hooks.list = body => json({ folders: [], objects: [body.cursor ? row(B, 2) : row(A)], hasNext: true,
    nextCursor: 'constant-cursor', nextCursorKey: body.cursor ? B : A });
  await assert.rejects(inventory(loop, 1), /SOURCE_INCOMPLETE_INVENTORY/);
});

test('aborted and timed out requests fail without proceeding to source reads', async () => {
  const f = fixture(); const controller = new AbortController(); controller.abort();
  await assert.rejects(f.adapter.listPage({ signal: controller.signal }), /SOURCE_REQUEST_ABORTED/);
  assert.equal(f.calls.length, 0);
  const stalled = fixture({ requestTimeoutMs: 5, credentialProvider: async () => new Promise(() => {}) });
  await assert.rejects(stalled.adapter.listPage(), /SOURCE_REQUEST_ABORTED/); assert.equal(stalled.calls.length, 0);
});

test('the adapter completes the existing backup core and final inventory catches added source objects', async () => {
  for (const changed of [false, true]) {
    const f = fixture(); const archiveFiles = new Map(); let inserts = 0;
    const archive = {
      inspect: async () => ({ identity: 'test:archive', private: true, immutable: true, deletePropagation: false,
        independentCredentialScope: true, retentionDays: 8, checkedAt: NOW }),
      read: async ({ key }) => { const item = archiveFiles.get(key); return item ? new Response(item.bytes, { headers: { 'content-type': item.contentType } }) : null; },
      putIfAbsent: async ({ key, bytes, contentType }) => {
        if (!archiveFiles.has(key)) archiveFiles.set(key, { bytes, contentType });
        if (changed && ++inserts === 1) f.records.set(SELLER + '/' + LISTING + '/c.jpg', row(SELLER + '/' + LISTING + '/c.jpg', 3));
      },
    };
    const service = createPhotoBackupRecovery({ enabled: true, source: f.adapter, archive,
      archiveIdentity: 'test:archive', manifestKey: Buffer.alloc(32, 7), clock: () => NOW });
    const work = service.createSnapshot({ snapshotId: '44444444-4444-4444-8444-444444444444' });
    if (changed) {
      await assert.rejects(work, /SOURCE_INVENTORY_CHANGED/);
      assert.equal([...archiveFiles.keys()].some(key => key.endsWith('/manifest.json')), false);
    } else {
      const receipt = await work; assert.equal(receipt.verified, true); assert.equal(receipt.objectCount, 2);
      assert.equal(receipt.cloudReady, false); assert.equal(receipt.releaseEnabled, false);
    }
  }
});
