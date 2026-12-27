/**
 * ADR 0867 / S3 blob backend (Phase 2) — `host/blob/s3Blob.ts` over a fake S3
 * addressed by the presigned URL's path (path-style).
 *
 * Pins: put/get round-trip with content-type; a missing object reads
 * `found:false`; presign signs only an existing object and honours the
 * requested TTL; every object lives under the tenant root `tenants/<id>/`, so
 * another tenant's read is `found:false` (owner positive control); the DATA-5
 * get cap; and the boot guard that refuses `OPENWOP_SURFACE_BLOB=s3` without
 * its config.
 *
 * DATA-5 is a DOUBLE guard and each half has its own leg: the declared
 * `Content-Length` refuses BEFORE buffering (driven by a response whose header
 * declares more than the body holds, so only the declared check can refuse it),
 * and the post-buffer `byteLength` check catches a response with NO
 * Content-Length (the fake's default). Round 1's `8fw2g3-s3b-cap-declared` was
 * vacuous because no fake response carried the header.
 *
 * Sabotage witnessed red (8f grade-tests wave 2): the tenant segment dropped
 * from the root (`8fw2g3-s3b-tenantroot`), 404 not mapped to found:false
 * (`-s3b-get404`, `-s3b-presign-head`), the requested TTL ignored
 * (`-s3b-presign-ttl`), the declared-length check removed
 * (`-s3b-cap-declared-r2`), the buffer check removed (`-s3b-cap-buffer`), the
 * content-type dropped (`-s3b-content-type`), the boot guard removed
 * (`-s3b-boot-guard`), and the adapter left unregistered (`-s3b-register-r2`).
 * Re-graded in wave 114: also red when `put` drops the caller's AbortSignal
 * (ADR 0951 P2.5) or the presigned URL is signed for a TTL other than the one
 * requested (`X-Amz-Expires`).
 *
 * ADR 1219 D8 (BLOB-11) — the Azure adapter's legs at the end run against a fake
 * Blob service that recomputes every SharedKey and SAS signature from a string
 * to sign built HERE from Microsoft's documented layout, not by the module.
 * Red when: the tenant root is dropped; a header or query value leaves the
 * signed string; 404 is not found:false; the SAS is not read-only or names
 * another blob; the boot guard is removed.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { BlobSurface } from '../src/host/inMemorySurfaces.js';
import { createS3Blob, registerS3BlobAdapter, type S3Config } from '../src/host/blob/s3Blob.js';
import { _resetSurfaceAdaptersForTesting, hasAdapter } from '../src/host/surfaceBackends.js';
import { createHmac } from 'node:crypto';
import { createAzureBlob, registerAzureBlobAdapter, verifyAzureBlobBackend, type AzureConfig } from '../src/host/blob/azureBlob.js';

interface FakeS3Options {
  /** Answer GET with a `content-length` header that declares this many bytes
   *  (more than the stored body), so only the pre-buffer check can refuse it. */
  declareLength?: number;
}

// A fake S3 over a Map, addressed by the presigned URL's path (path-style).
function makeFakeS3(opts: FakeS3Options = {}) {
  const store = new Map<string, { body: Uint8Array; contentType?: string }>();
  const fetchFn: typeof fetch = async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    const path = new URL(url).pathname; // /bucket/tenants/<t>/<key>
    const method = (init.method ?? 'GET').toUpperCase();
    if (method === 'PUT') {
      const body = new Uint8Array(await new Response(init.body ?? null).arrayBuffer());
      store.set(path, { body, contentType: new Headers(init.headers).get('content-type') ?? undefined });
      return new Response(null, { status: 200 });
    }
    const entry = store.get(path);
    if (method === 'HEAD') return new Response(null, { status: entry ? 200 : 404 });
    if (method === 'GET') {
      if (!entry) return new Response(null, { status: 404 });
      const headers = new Headers(entry.contentType ? { 'content-type': entry.contentType } : {});
      if (opts.declareLength !== undefined) headers.set('content-length', String(opts.declareLength));
      return new Response(entry.body, { status: 200, headers });
    }
    return new Response(null, { status: 400 });
  };
  return { store, fetchFn };
}

/** The S3 blob `get` result when the object exists (`s3Blob.ts` get). */
interface FoundBlob { found: true; contentBase64: string; contentType?: string }
function asFound(x: Record<string, unknown>): FoundBlob {
  if (x.found !== true || typeof x.contentBase64 !== 'string') throw new Error(`expected a found blob, got ${JSON.stringify(x)}`);
  return { found: true, contentBase64: x.contentBase64, ...(typeof x.contentType === 'string' ? { contentType: x.contentType } : {}) };
}
const text = (b: FoundBlob): string => Buffer.from(b.contentBase64, 'base64').toString();

const CONFIG: S3Config = {
  bucket: 'test-bucket', region: 'us-east-1', accessKeyId: 'AKID', secretAccessKey: 'secret',
  endpoint: 'http://localhost:9000', forcePathStyle: true, keyPrefix: '', presignTtlSeconds: 300,
};

const blobFor = (tenantId: string, fetchFn: typeof fetch): BlobSurface =>
  createS3Blob({ tenantId }, { fetch: fetchFn, config: CONFIG, now: () => new Date('2024-01-01T00:00:00Z') });

const S3_ENV = ['OPENWOP_SURFACE_BLOB', 'OPENWOP_BLOB_S3_BUCKET', 'OPENWOP_BLOB_S3_ACCESS_KEY_ID', 'OPENWOP_BLOB_S3_SECRET_ACCESS_KEY'] as const;

describe('S3 blob surface', () => {
  it('ADR 0951 P2.5: put forwards a caller deadline to the upload request', async () => {
    const { fetchFn } = makeFakeS3();
    const signals: unknown[] = [];
    const blob = blobFor('t1', async (input, init = {}) => { if (init.method === 'PUT') signals.push(init.signal); return fetchFn(input, init); });
    const deadline = new AbortController().signal;
    await blob.put({ key: 'f.txt', contentBase64: Buffer.from('x').toString('base64'), signal: deadline });
    await blob.put({ key: 'g.txt', contentBase64: Buffer.from('y').toString('base64') });
    expect(signals).toEqual([deadline, undefined]);
  });

  it('put then get round-trips bytes + content-type', async () => {
    const { fetchFn } = makeFakeS3();
    const blob = blobFor('t1', fetchFn);
    const b64 = Buffer.from('hello world').toString('base64');
    expect(await blob.put({ key: 'f.txt', contentBase64: b64, contentType: 'text/plain' })).toEqual({ ok: true, key: 'f.txt', sizeBytes: 11 });
    const got = asFound(await blob.get({ key: 'f.txt' }));
    expect(text(got)).toBe('hello world');
    expect(got.contentType).toBe('text/plain');
  });

  it('get of a missing object reports found:false', async () => {
    const { fetchFn } = makeFakeS3();
    expect(await blobFor('t1', fetchFn).get({ key: 'nope' })).toEqual({ found: false });
  });

  it('presign returns a signed URL for an existing object; found:false when absent', async () => {
    const { fetchFn } = makeFakeS3();
    const blob = blobFor('t1', fetchFn);
    expect(await blob.presign({ key: 'ghost' })).toEqual({ found: false });
    await blob.put({ key: 'real', contentBase64: Buffer.from('x').toString('base64') });
    const pre = await blob.presign({ key: 'real', expiresInSeconds: 120 });
    expect(pre.url).toMatch(/X-Amz-Signature=[0-9a-f]{64}/);
    const signed = new URL(String(pre.url));
    expect(signed.origin + signed.pathname).toBe('http://localhost:9000/test-bucket/tenants/t1/real');
    // The TTL the URL is SIGNED for, not only the one the result reports.
    expect(signed.searchParams.get('X-Amz-Expires')).toBe('120');
    expect(pre.expiresInSeconds).toBe(120);
    expect(pre.expiresAtMs).toBe(new Date('2024-01-01T00:00:00Z').getTime() + 120_000);
  });

  it('isolates tenants by key prefix', async () => {
    const { fetchFn } = makeFakeS3();
    await blobFor('tenant-a', fetchFn).put({ key: 'shared', contentBase64: Buffer.from('A').toString('base64') });
    // tenant-b cannot read tenant-a's object
    expect(await blobFor('tenant-b', fetchFn).get({ key: 'shared' })).toEqual({ found: false });
    expect(text(asFound(await blobFor('tenant-a', fetchFn).get({ key: 'shared' })))).toBe('A');
  });

  it('throws a clear error if constructed without config', () => {
    const saved = S3_ENV.map((k) => [k, process.env[k]] as const);
    for (const k of S3_ENV) delete process.env[k];
    try {
      // No `deps.config` and no env: the env loader returns null.
      expect(() => createS3Blob({ tenantId: 't' }, {})).toThrow(/not configured — set OPENWOP_BLOB_S3_BUCKET/);
    } finally {
      for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  it('refuses to buffer an object larger than the get cap (DATA-5)', async () => {
    process.env.OPENWOP_BLOB_S3_MAX_GET_BYTES = '16';
    try {
      // (1) Declared length: the header says 32 bytes while the body holds 2.
      // Only the pre-buffer Content-Length check can refuse this one.
      const declared = makeFakeS3({ declareLength: 32 });
      const lying = blobFor('t1', declared.fetchFn);
      await lying.put({ key: 'declared', contentBase64: Buffer.from('hi').toString('base64') });
      await expect(lying.get({ key: 'declared' })).rejects.toThrow('s3 blob get refused: object 32 bytes exceeds cap 16');

      // (2) No Content-Length: 32 real bytes > 16-byte cap → the post-buffer check refuses.
      const { fetchFn } = makeFakeS3();
      const blob = blobFor('t1', fetchFn);
      await blob.put({ key: 'big', contentBase64: Buffer.from('x'.repeat(32)).toString('base64') });
      await expect(blob.get({ key: 'big' })).rejects.toThrow('s3 blob get refused: object 32 bytes exceeds cap 16');
      // A small object under the cap still round-trips.
      await blob.put({ key: 'small', contentBase64: Buffer.from('hi').toString('base64') });
      expect(text(asFound(await blob.get({ key: 'small' })))).toBe('hi');
    } finally {
      delete process.env.OPENWOP_BLOB_S3_MAX_GET_BYTES;
    }
  });
});

describe('registerS3BlobAdapter boot guard', () => {
  afterEach(() => {
    _resetSurfaceAdaptersForTesting();
    for (const k of S3_ENV) delete process.env[k];
  });

  it('registers without throwing when blob is not selected as s3', () => {
    expect(() => registerS3BlobAdapter()).not.toThrow();
    expect(hasAdapter('blob', 's3')).toBe(true);
  });

  it('fails fast when blob=s3 but config is missing', () => {
    process.env.OPENWOP_SURFACE_BLOB = 's3';
    expect(() => registerS3BlobAdapter()).toThrow(/missing required config: OPENWOP_BLOB_S3_BUCKET, OPENWOP_BLOB_S3_ACCESS_KEY_ID, OPENWOP_BLOB_S3_SECRET_ACCESS_KEY/);
  });

  it('registers cleanly when blob=s3 and config is present', () => {
    process.env.OPENWOP_SURFACE_BLOB = 's3';
    process.env.OPENWOP_BLOB_S3_BUCKET = 'b';
    process.env.OPENWOP_BLOB_S3_ACCESS_KEY_ID = 'akid';
    process.env.OPENWOP_BLOB_S3_SECRET_ACCESS_KEY = 'secret';
    expect(() => registerS3BlobAdapter()).not.toThrow();
    expect(hasAdapter('blob', 's3')).toBe(true);
  });
});

// ── ADR 1219 D8 — Azure Blob (SharedKey + service SAS) ─────────────────────────
const AZ_KEY = Buffer.from('test-account-key-0123456789').toString('base64');
const AZ: AzureConfig = { account: 'acct', container: 'media', key: AZ_KEY, endpoint: 'https://acct.blob.core.windows.net', keyPrefix: '', presignTtlSeconds: 300 };
const hmac = (str: string): string => createHmac('sha256', Buffer.from(AZ_KEY, 'base64')).update(str, 'utf8').digest('base64');

/** Microsoft's SharedKey layout, written out here independently of the module. */
function expectedSharedKey(method: string, url: URL, h: Headers): string {
  const xms = [...h.keys()].filter((k) => k.startsWith('x-ms-')).sort().map((k) => `${k}:${h.get(k)}\n`).join('');
  const q = [...new Set([...url.searchParams.keys()].map((k) => k.toLowerCase()))].sort()
    .map((k) => `\n${k}:${url.searchParams.getAll(k).sort().join(',')}`).join('');
  const len = h.get('content-length');
  const lines = [method, '', '', len && len !== '0' ? len : '', '', h.get('content-type') ?? '', '', '', '', '', '', ''];
  return `${lines.join('\n')}\n${xms}/acct${url.pathname}${q}`;
}

function makeFakeAzure() {
  const store = new Map<string, { body: Buffer; type: string }>();
  const seen: string[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const h = new Headers(init?.headers);
    const method = init?.method ?? 'GET';
    const name = decodeURIComponent(url.pathname.replace(/^\/media\//, ''));
    if (url.searchParams.has('sig')) {
      // A SAS read: recompute the signature over the documented 2020-12-06+ layout.
      const p = url.searchParams;
      const sts = ['r', '', p.get('se'), `/blob/acct/media/${name}`, '', '', p.get('spr') ?? '', p.get('sv'), 'b', '', '', '', '', '', '', ''].join('\n');
      if (p.get('sp') !== 'r' || p.get('sr') !== 'b' || p.get('sig') !== hmac(sts)) return new Response('bad sas', { status: 403 });
      const o = store.get(name);
      return o ? new Response(o.body, { status: 200 }) : new Response(null, { status: 404 });
    }
    seen.push(`${method} ${url.pathname}${url.search}`);
    const auth = h.get('authorization');
    if (auth !== `SharedKey acct:${hmac(expectedSharedKey(method, url, h))}`) return new Response('bad signature', { status: 403 });
    if (h.get('x-ms-version') !== '2021-08-06' || !h.get('x-ms-date')) return new Response('no version/date', { status: 400 });
    if (url.searchParams.get('comp') === 'list') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const names = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const max = Number(url.searchParams.get('maxresults'));
      const from = Number(url.searchParams.get('marker') || 0);
      const page = names.slice(from, from + max);
      const next = from + max < names.length ? String(from + max) : '';
      const xml = `<?xml version="1.0"?><EnumerationResults><Blobs>${page.map((n) => `<Blob><Name>${n.replace(/&/g, '&amp;')}</Name><Properties><Content-Length>${store.get(n)!.body.byteLength}</Content-Length></Properties></Blob>`).join('')}</Blobs><NextMarker>${next}</NextMarker></EnumerationResults>`;
      return new Response(xml, { status: 200 });
    }
    if (method === 'PUT') {
      if (h.get('x-ms-blob-type') !== 'BlockBlob') return new Response(null, { status: 400 });
      store.set(name, { body: Buffer.from(init!.body as Uint8Array), type: h.get('content-type') ?? '' });
      return new Response(null, { status: 201 });
    }
    const o = store.get(name);
    if (method === 'DELETE') { if (!o) return new Response(null, { status: 404 }); store.delete(name); return new Response(null, { status: 202 }); }
    if (!o) return new Response(null, { status: 404 });
    if (method === 'HEAD') return new Response(null, { status: 200 });
    const r = h.get('x-ms-range')?.match(/^bytes=(\d+)-(\d+)$/);
    if (r) return new Response(o.body.subarray(Number(r[1]), Number(r[2]) + 1), { status: 206 });
    return new Response(o.body, { status: 200, headers: { 'content-type': o.type } });
  }) as typeof fetch;
  return { fetchFn, store, seen };
}

const azFor = (tenantId: string, fetchFn: typeof fetch): BlobSurface =>
  createAzureBlob({ tenantId }, { fetch: fetchFn, config: AZ, now: () => new Date('2026-12-23T10:00:00Z') });

describe('ADR 1219 D8 — Azure blob surface', () => {
  it('put/get round-trip under the tenant root, signed; another tenant reads found:false', async () => {
    const az = makeFakeAzure();
    const a = azFor('user:a', az.fetchFn);
    await a.put({ key: 'img/1.png', contentBase64: Buffer.from('hello & bye').toString('base64'), contentType: 'image/png' });
    expect([...az.store.keys()]).toEqual(['tenants/user%3Aa/img/1.png']);
    const got = asFound(await a.get({ key: 'img/1.png' }));
    expect(text(got)).toBe('hello & bye');
    expect(got.contentType).toBe('image/png');
    expect(await azFor('user:b', az.fetchFn).get({ key: 'img/1.png' })).toEqual({ found: false });
  });

  it('ranged read sends a signed x-ms-range and returns only that slice', async () => {
    const az = makeFakeAzure();
    const a = azFor('t1', az.fetchFn);
    await a.put({ key: 'k', contentBase64: Buffer.from('0123456789').toString('base64') });
    const r = await (a as unknown as { getRange(x: { key: string; start: number; length: number }): Promise<{ found: boolean; bytes?: Buffer }> })
      .getRange({ key: 'k', start: 2, length: 3 });
    expect(r.bytes?.toString()).toBe('234');
  });

  it('lists only under the tenant root, strips it, pages by the marker; delete is idempotent', async () => {
    const az = makeFakeAzure();
    const a = azFor('t1', az.fetchFn);
    for (const k of ['x/1', 'x/2', 'x/3']) await a.put({ key: k, contentBase64: 'AA==' });
    await azFor('t2', az.fetchFn).put({ key: 'x/9', contentBase64: 'AA==' });
    const p1 = await a.list({ prefix: 'x/', limit: 2 }) as { entries: Array<{ key: string }>; nextCursor?: string };
    expect(p1.entries.map((e) => e.key)).toEqual(['x/1', 'x/2']);
    const p2 = await a.list({ prefix: 'x/', limit: 2, cursor: p1.nextCursor }) as { entries: Array<{ key: string }>; nextCursor?: string };
    expect(p2.entries.map((e) => e.key)).toEqual(['x/3']);
    expect(p2.nextCursor).toBeUndefined();
    expect(await a.delete({ key: 'x/1' })).toEqual({ ok: true, deleted: true });
    expect(await a.delete({ key: 'x/1' })).toEqual({ ok: true, deleted: true });
  });

  it('presign mints a read-only SAS for that one blob that the service accepts; absent → found:false', async () => {
    const az = makeFakeAzure();
    const a = azFor('t1', az.fetchFn);
    await a.put({ key: 'doc.pdf', contentBase64: Buffer.from('pdf').toString('base64') });
    const signed = await a.presign({ key: 'doc.pdf', expiresInSeconds: 120 }) as { url: string; expiresInSeconds: number };
    expect(signed.expiresInSeconds).toBe(120);
    const u = new URL(signed.url);
    expect(u.searchParams.get('sp')).toBe('r');
    expect(u.searchParams.get('se')).toBe('2026-12-23T10:02:00Z');
    expect(u.searchParams.get('spr')).toBe('https');
    expect(await (await az.fetchFn(signed.url)).text()).toBe('pdf');
    // The same SAS does not open another blob.
    await a.put({ key: 'other', contentBase64: 'AA==' });
    expect((await az.fetchFn(signed.url.replace('doc.pdf', 'other'))).status).toBe(403);
    expect(await a.presign({ key: 'missing' })).toEqual({ found: false });
  });

  it('the boot round trip passes and cleans up', async () => {
    const az = makeFakeAzure();
    process.env.OPENWOP_SURFACE_BLOB = 'azure';
    try {
      await verifyAzureBlobBackend({ fetch: az.fetchFn, config: AZ });
    } finally { delete process.env.OPENWOP_SURFACE_BLOB; }
    expect(az.store.size).toBe(0);
    expect(az.seen.some((l) => l.startsWith('PUT '))).toBe(true);
  });
});

describe('ADR 1219 D8 — registerAzureBlobAdapter boot guard', () => {
  const AZ_ENV = ['OPENWOP_SURFACE_BLOB', 'OPENWOP_BLOB_AZURE_ACCOUNT', 'OPENWOP_BLOB_AZURE_CONTAINER', 'OPENWOP_BLOB_AZURE_KEY'] as const;
  afterEach(() => {
    _resetSurfaceAdaptersForTesting();
    for (const k of AZ_ENV) delete process.env[k];
  });

  it('fails fast when blob=azure but config is missing, naming what is missing; registers when complete', () => {
    process.env.OPENWOP_SURFACE_BLOB = 'azure';
    process.env.OPENWOP_BLOB_AZURE_ACCOUNT = 'acct';
    expect(() => registerAzureBlobAdapter()).toThrow(/OPENWOP_BLOB_AZURE_CONTAINER, OPENWOP_BLOB_AZURE_KEY/);
    process.env.OPENWOP_BLOB_AZURE_CONTAINER = 'media';
    process.env.OPENWOP_BLOB_AZURE_KEY = AZ_KEY;
    expect(() => registerAzureBlobAdapter()).not.toThrow();
    expect(hasAdapter('blob', 'azure')).toBe(true);
  });
});
