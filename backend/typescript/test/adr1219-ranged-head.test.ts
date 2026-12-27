/**
 * ADR 1219 P3 (D5, BLOB-7) — an image-header read of a blob-backed asset is ONE
 * ranged read, not a download of the whole file.
 *
 * WHY THIS EXISTS. `mediaStorage.readHead` (the image-dimension probe every
 * library create runs) used to resolve the WHOLE asset and then decode a
 * prefix. With bytes in object storage (ADR 1168) that is a full download of a
 * 4 MB photo to read its first 512 KiB. Adapters now carry a host-internal
 * `getRange`; `readHead` uses it, and falls back to `get` + slice for an
 * adapter without one.
 *
 * Drives the REAL `createS3Blob` / `createGcsBlob` against fake servers that
 * count every body byte they send, registered as blob backends and selected
 * with `OPENWOP_SURFACE_BLOB`, with bytes forced to the blob by
 * `OPENWOP_MEDIA_BYTES=blob`.
 *
 * Red when: `readHead` fetches the whole object (1, 2 — the P3 sabotage is
 * `readHead` calling `get` again); a server that ignores `Range` or answers a
 * short `206` changes the bytes (3, 4); the fallback for an adapter with no
 * `getRange` stops working (5); the inline path changes (6); an object is read
 * before the tenant check (7); a missing object reads as bytes (8); `getRange`
 * leaks into a run's `storage.blob` (9, the D5 "not on `BlobSurface`" rule);
 * the memory surface's range is wrong (10); a bad range is accepted (11).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { registerSurfaceAdapter } from '../src/host/surfaceBackends.js';
import { storeMediaAsset, buildHostSurfaceBundle, initInMemorySurfaces, type BlobSurface } from '../src/host/inMemorySurfaces.js';
import { createS3Blob, type S3Config } from '../src/host/blob/s3Blob.js';
import { createGcsBlob, type GcsConfig } from '../src/host/blob/gcsBlob.js';
import { checkRange } from '../src/host/blob/blobRange.js';
import { readHead } from '../src/features/media/mediaStorage.js';
import { measureVideo } from '../src/features/media/videoFacts.js';
import { box, mp4, track } from './helpers/mp4Fixture.js';
import { IMAGE_HEADER_PREFIX_BYTES } from '../src/host/imageDimensions.js';

const PREFIX = IMAGE_HEADER_PREFIX_BYTES; // 512 KiB
const FOUR_MB = 4 * 1024 * 1024;
/** Deterministic, non-repeating-ish bytes so a wrong offset cannot pass. */
function asset(size: number): Buffer {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + (i >> 8) * 7) & 0xff;
  return b;
}

/** A fake object store keyed by URL path. Counts every body byte it SENDS on a
 *  read. `ignoreRange` makes it answer every GET 200 with the whole object. */
function fakeStore(opts: { ignoreRange?: boolean } = {}) {
  const objects = new Map<string, Buffer>();
  const stats = { bytesSent: 0, gets: 0, rangeHeaders: [] as string[] };
  const fetchFn: typeof fetch = async (input, init = {}) => {
    const u = new URL(input instanceof Request ? input.url : String(input));
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = new Headers(init.headers);
    // GCS uploads name the object in a query param; S3 and GCS reads in the path.
    const uploadName = u.searchParams.get('name');
    const path = uploadName ?? decodeURIComponent(u.pathname.replace(/^\/storage\/v1\/b\/[^/]+\/o\//, ''));
    if (method === 'PUT' || method === 'POST') {
      if (!(init.body instanceof Uint8Array)) throw new Error('fake store: body must be bytes');
      objects.set(uploadName ?? path, Buffer.from(init.body));
      return new Response('{}', { status: 200 });
    }
    if (method === 'DELETE') { objects.delete(path); return new Response(null, { status: 204 }); }
    stats.gets++;
    const obj = objects.get(path);
    if (!obj) return new Response('missing', { status: 404 });
    const range = headers.get('range');
    if (range) stats.rangeHeaders.push(range);
    const m = range && !opts.ignoreRange ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
    if (m) {
      const start = Number(m[1]);
      if (start >= obj.byteLength) return new Response(null, { status: 416 });
      const body = obj.subarray(start, Math.min(Number(m[2]) + 1, obj.byteLength));
      stats.bytesSent += body.byteLength;
      return new Response(body, { status: 206, headers: { 'content-length': String(body.byteLength) } });
    }
    stats.bytesSent += obj.byteLength;
    return new Response(obj, { status: 200, headers: { 'content-length': String(obj.byteLength) } });
  };
  return { objects, stats, fetchFn };
}

const S3_CFG: S3Config = {
  bucket: 'bkt', region: 'us-east-1', accessKeyId: 'AK', secretAccessKey: 'SK',
  endpoint: 'http://fake-s3.local', forcePathStyle: true, keyPrefix: '', presignTtlSeconds: 300,
};
const GCS_CFG: GcsConfig = { bucket: 'bkt', keyPrefix: '', presignTtlSeconds: 300, signerEmail: 'svc@x.iam.gserviceaccount.com' };

/** Select a fresh fake as THE blob backend under a unique id. */
let seq = 0;
function useS3(opts: { ignoreRange?: boolean; withoutGetRange?: boolean } = {}) {
  const store = fakeStore(opts);
  const id = `ranged-s3-${++seq}`;
  registerSurfaceAdapter('blob', id, (scope) => {
    const s = createS3Blob(scope, { fetch: store.fetchFn, config: S3_CFG });
    if (!opts.withoutGetRange) return s;
    // An adapter that never had `getRange` (a third-party or older one).
    const plain: BlobSurface = { put: s.put, get: s.get, delete: s.delete, list: s.list, presign: s.presign };
    return plain;
  });
  process.env.OPENWOP_SURFACE_BLOB = id;
  return store;
}
function useGcs() {
  const store = fakeStore();
  const id = `ranged-gcs-${++seq}`;
  registerSurfaceAdapter('blob', id, (scope) => createGcsBlob(scope, { fetch: store.fetchFn, config: GCS_CFG, token: async () => 'tok' }));
  process.env.OPENWOP_SURFACE_BLOB = id;
  return store;
}

const TENANT = 'tenant-ranged';
async function store4mb(size = FOUR_MB): Promise<{ token: string; bytes: Buffer }> {
  const bytes = asset(size);
  const r = await storeMediaAsset(TENANT, { owner: { orgId: TENANT }, contentBase64: bytes.toString('base64'), contentType: 'image/jpeg' });
  return { token: r.token, bytes };
}

beforeAll(() => {
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'adr1219-ranged-')) });
});
beforeEach(async () => {
  initHostExtPersistence(await openStorage('memory://'));
  process.env.OPENWOP_MEDIA_BYTES = 'blob';
});
afterEach(() => {
  delete process.env.OPENWOP_MEDIA_BYTES;
  delete process.env.OPENWOP_SURFACE_BLOB;
});

describe('ADR-1313 D1 — a stored video is measured with ranged reads', () => {
  it('a 4 MB file with its index last costs a few windows, not 4 MB; a missing object is not recorded as a fact', async () => {
    for (const opts of [{}, { withoutGetRange: true }]) {
      const s3 = useS3(opts);
      const file = mp4([track({ width: 640, height: 360, duration: 3000 })], { mdat: box('mdat', asset(FOUR_MB)) });
      const r = await storeMediaAsset(TENANT, { owner: { orgId: TENANT }, contentBase64: file.toString('base64'), contentType: 'video/mp4' });
      s3.stats.bytesSent = 0; s3.stats.gets = 0;
      const input = { tenantId: TENANT, contentType: 'video/mp4', storageRef: r.token, sizeBytes: file.length };
      expect(await measureVideo(input)).toMatchObject({ durationSec: 3, width: 640, height: 360 });
      if (opts.withoutGetRange) expect(s3.stats.gets, 'fetched whole, once').toBe(1);
      else expect(s3.stats.bytesSent).toBeLessThan(256 * 1024);
      expect(await measureVideo({ ...input, tenantId: 'tenant-other' })).toBeUndefined();
      s3.objects.clear();
      expect(await measureVideo(input)).toBeUndefined();
    }
  });
});

describe('ADR 1219 D5 — readHead of a blob-backed asset is a ranged read', () => {
  it('1. S3: a 4 MB asset costs at most the 512 KiB prefix, in one ranged GET', async () => {
    const s3 = useS3();
    const { token, bytes } = await store4mb();
    expect(s3.objects.size).toBe(1); // the bytes really went to the bucket
    s3.stats.bytesSent = 0; s3.stats.gets = 0;

    const head = await readHead(TENANT, token, PREFIX);

    expect(head?.equals(bytes.subarray(0, PREFIX))).toBe(true);
    expect(s3.stats.gets).toBe(1);
    expect(s3.stats.rangeHeaders).toEqual([`bytes=0-${PREFIX - 1}`]);
    expect(s3.stats.bytesSent).toBeLessThanOrEqual(PREFIX);
    expect(s3.stats.bytesSent).toBeLessThan(FOUR_MB / 4);
  });

  it('2. GCS: the same 4 MB asset costs at most the prefix', async () => {
    const gcs = useGcs();
    const { token, bytes } = await store4mb();
    expect(gcs.objects.size).toBe(1);
    gcs.stats.bytesSent = 0; gcs.stats.gets = 0;

    const head = await readHead(TENANT, token, PREFIX);

    expect(head?.equals(bytes.subarray(0, PREFIX))).toBe(true);
    expect(gcs.stats.gets).toBe(1);
    expect(gcs.stats.rangeHeaders).toEqual([`bytes=0-${PREFIX - 1}`]);
    expect(gcs.stats.bytesSent).toBeLessThanOrEqual(PREFIX);
  });

  it('3. a server that ignores Range (200, whole body) gives the same bytes', async () => {
    useS3({ ignoreRange: true });
    const { token, bytes } = await store4mb();
    const head = await readHead(TENANT, token, PREFIX);
    expect(head?.equals(bytes.subarray(0, PREFIX))).toBe(true);
  });

  it('4. an asset smaller than the prefix (a short 206) reads whole', async () => {
    const s3 = useS3();
    const { token, bytes } = await store4mb(1000);
    s3.stats.bytesSent = 0;
    const head = await readHead(TENANT, token, PREFIX);
    expect(head?.equals(bytes)).toBe(true);
    expect(s3.stats.bytesSent).toBe(1000);
  });

  it('5. an adapter WITHOUT getRange falls back to get + slice (the old path)', async () => {
    const s3 = useS3({ withoutGetRange: true });
    const { token, bytes } = await store4mb();
    s3.stats.bytesSent = 0;
    const head = await readHead(TENANT, token, PREFIX);
    // The old path decodes whole base64 quanta: up to two bytes past the prefix.
    expect(head?.subarray(0, PREFIX).equals(bytes.subarray(0, PREFIX))).toBe(true);
    expect(s3.stats.rangeHeaders).toEqual([]);
    expect(s3.stats.bytesSent).toBe(FOUR_MB); // what every read cost before P3
  });

  it('6. an inline row is unchanged: the base64 prefix, no object read', async () => {
    const s3 = useS3();
    process.env.OPENWOP_MEDIA_BYTES = 'inline';
    const { token, bytes } = await store4mb(10_000);
    const head = await readHead(TENANT, token, 3000);
    expect(head?.equals(bytes.subarray(0, 3000))).toBe(true);
    expect(s3.stats.gets).toBe(0);
    expect(s3.objects.size).toBe(0);
  });

  it('7. another tenant gets null, and no object is read for it', async () => {
    const s3 = useS3();
    const { token } = await store4mb();
    s3.stats.gets = 0;
    expect(await readHead('tenant-other', token, PREFIX)).toBeNull();
    expect(s3.stats.gets).toBe(0);
  });

  it('8. a row whose object is gone reads null, not bytes', async () => {
    const s3 = useS3();
    const { token } = await store4mb(2048);
    s3.objects.clear();
    expect(await readHead(TENANT, token, PREFIX)).toBeNull();
  });

  it('9. getRange is host-internal: a run bundle\'s storage.blob has no such verb', async () => {
    useS3();
    const runBlob = buildHostSurfaceBundle({ tenantId: TENANT }).storage.blob;
    expect(Object.keys(runBlob).sort()).toEqual(['delete', 'get', 'list', 'presign', 'put']);
    delete process.env.OPENWOP_SURFACE_BLOB; // and on the memory backend
    expect('getRange' in buildHostSurfaceBundle({ tenantId: TENANT }).storage.blob).toBe(false);
  });

  it('10. the memory surface serves the same prefix', async () => {
    // No OPENWOP_SURFACE_BLOB: the in-process memory blob, forced on by `blob`.
    const { token, bytes } = await store4mb(PREFIX * 2 + 5);
    const head = await readHead(TENANT, token, PREFIX);
    expect(head?.equals(bytes.subarray(0, PREFIX))).toBe(true);
  });

  it('11. a negative or fractional range is refused', () => {
    expect(() => checkRange({ key: 'k', start: -1, length: 4 })).toThrow(/start/);
    expect(() => checkRange({ key: 'k', start: 0, length: 1.5 })).toThrow(/length/);
    expect(checkRange({ key: 'k', start: 3, length: 0 })).toEqual({ start: 3, length: 0 });
  });
});
