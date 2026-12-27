/**
 * Azure Blob Storage host surface — `host.blobStorage` over the Blob REST API,
 * selected with `OPENWOP_SURFACE_BLOB=azure` (ADR 1219 D8, plan BLOB-11).
 *
 * No SDK, the rule that produced `s3SigV4.ts`: requests are signed with
 * SharedKey (HMAC-SHA256 over the canonical request), and `presign` mints a
 * read-only service SAS for one blob. Method-for-method parity with
 * `s3Blob.ts` and `gcsBlob.ts`: the same tenant root
 * (`<prefix>tenants/<tenantId>/`), list pinned under it with the root stripped,
 * idempotent delete, the same read cap, and `presign` returning `{found:false}`
 * for an absent object.
 *
 * Config (env):
 *   OPENWOP_BLOB_AZURE_ACCOUNT               (required) storage account name
 *   OPENWOP_BLOB_AZURE_CONTAINER             (required) a PRIVATE container
 *   OPENWOP_BLOB_AZURE_KEY                   (required) account key, base64; through
 *                                            OPENWOP_BOOT_SECRETS, never logged
 *   OPENWOP_BLOB_AZURE_ENDPOINT              (optional) e.g. the Azurite emulator,
 *                                            http://127.0.0.1:10000/devstoreaccount1
 *   OPENWOP_BLOB_AZURE_PREFIX                (optional key prefix, e.g. "openwop/")
 *   OPENWOP_BLOB_AZURE_PRESIGN_TTL_SECONDS   (default 300; at most 7 days)
 *   OPENWOP_BLOB_S3_MAX_GET_BYTES            (shared read cap, default 64 MiB)
 */
import { createHmac } from 'node:crypto';
import { blobListLimit, type BundleScope, type HostBlobSurface } from '../inMemorySurfaces.js';
import { checkRange, rangeHeader, readRangeResponse } from './blobRange.js';
import { registerSurfaceAdapter, resolveBackendId } from '../surfaceBackends.js';
import { BLOB_BOOT_CHECK_TENANT, blobBootRoundTrip } from './blobBootCheck.js';

export const AZURE_BACKEND_ID = 'azure';
/** The REST API version every request and SAS names. */
export const AZURE_API_VERSION = '2021-08-06';
const MAX_PRESIGN_SECONDS = 7 * 24 * 3600;

export interface AzureConfig {
  account: string;
  container: string;
  /** The account key, base64 (as the portal shows it). */
  key: string;
  /** Base URL that holds the containers: `https://<account>.blob.core.windows.net`
   *  by default; path-style for the emulator (`http://host:10000/<account>`). */
  endpoint: string;
  keyPrefix: string;
  presignTtlSeconds: number;
}

export interface AzureBlobDeps {
  fetch?: typeof fetch;
  now?: () => Date;
  config?: AzureConfig;
}

export function loadAzureConfigFromEnv(): { config: AzureConfig | null; missing: string[] } {
  const env = process.env;
  const missing = (['OPENWOP_BLOB_AZURE_ACCOUNT', 'OPENWOP_BLOB_AZURE_CONTAINER', 'OPENWOP_BLOB_AZURE_KEY'] as const).filter((k) => !env[k]);
  if (missing.length > 0) return { config: null, missing };
  const account = env.OPENWOP_BLOB_AZURE_ACCOUNT!;
  const ttl = Number(env.OPENWOP_BLOB_AZURE_PRESIGN_TTL_SECONDS);
  return {
    config: {
      account,
      container: env.OPENWOP_BLOB_AZURE_CONTAINER!,
      key: env.OPENWOP_BLOB_AZURE_KEY!,
      endpoint: (env.OPENWOP_BLOB_AZURE_ENDPOINT || `https://${account}.blob.core.windows.net`).replace(/\/+$/, ''),
      keyPrefix: env.OPENWOP_BLOB_AZURE_PREFIX || '',
      presignTtlSeconds: Number.isInteger(ttl) && ttl > 0 ? Math.min(ttl, MAX_PRESIGN_SECONDS) : 300,
    },
    missing: [],
  };
}

function maxGetBytes(): number {
  const n = Number(process.env.OPENWOP_BLOB_S3_MAX_GET_BYTES);
  return Number.isFinite(n) && n > 0 ? n : 64 * 1024 * 1024;
}

async function drainBody(res: { body?: { cancel?: () => Promise<void> } | null }): Promise<void> {
  try { await res.body?.cancel?.(); } catch { /* already consumed / no body */ }
}

/** Percent-encode each path segment (encodeURIComponent leaves !'()* alone; Azure accepts either). */
const encodePath = (name: string): string => name.split('/').map(encodeURIComponent).join('/');

/**
 * The SharedKey string to sign for one request (Blob service, version 2009-09-19
 * and later). Pure; exported for tests. `path` is the request URL's path as sent
 * (already encoded); `query` its parameters with DECODED values, as Azure canonicalizes them.
 */
export function azureSharedKeyStringToSign(args: {
  method: string;
  account: string;
  path: string;
  query: ReadonlyArray<readonly [string, string]>;
  headers: Readonly<Record<string, string>>;
}): string {
  const h = Object.fromEntries(Object.entries(args.headers).map(([k, v]) => [k.toLowerCase(), v]));
  // Since 2015-02-21 a zero Content-Length is signed as the empty string.
  const contentLength = h['content-length'] === undefined || h['content-length'] === '0' ? '' : h['content-length'];
  const canonicalHeaders = Object.keys(h)
    .filter((k) => k.startsWith('x-ms-'))
    .sort()
    .map((k) => `${k}:${String(h[k]).replace(/\s+/g, ' ').trim()}\n`)
    .join('');
  const grouped = new Map<string, string[]>();
  for (const [k, v] of args.query) {
    const name = k.toLowerCase();
    grouped.set(name, [...(grouped.get(name) ?? []), v]);
  }
  const canonicalQuery = [...grouped.keys()].sort().map((k) => `\n${k}:${grouped.get(k)!.sort().join(',')}`).join('');
  return [
    args.method.toUpperCase(),
    h['content-encoding'] ?? '',
    h['content-language'] ?? '',
    contentLength,
    h['content-md5'] ?? '',
    h['content-type'] ?? '',
    '', // Date: x-ms-date is used instead
    h['if-modified-since'] ?? '',
    h['if-match'] ?? '',
    h['if-none-match'] ?? '',
    h['if-unmodified-since'] ?? '',
    h['range'] ?? '',
    `${canonicalHeaders}/${args.account}${args.path}${canonicalQuery}`,
  ].join('\n');
}

/** HMAC-SHA256 of `stringToSign` under the base64 account key, base64. */
export function azureSign(key: string, stringToSign: string): string {
  return createHmac('sha256', Buffer.from(key, 'base64')).update(stringToSign, 'utf8').digest('base64');
}

/**
 * The service-SAS string to sign for a read-only SAS on one blob (version
 * 2020-12-06 and later layout). Pure; exported for tests.
 */
export function azureBlobSasStringToSign(args: {
  account: string; container: string; blobName: string; expiry: string; protocol: string; version?: string;
}): string {
  return [
    'r', // signedPermissions
    '', // signedStart
    args.expiry,
    `/blob/${args.account}/${args.container}/${args.blobName}`,
    '', // signedIdentifier
    '', // signedIP
    args.protocol,
    args.version ?? AZURE_API_VERSION,
    'b', // signedResource
    '', // signedSnapshotTime
    '', // signedEncryptionScope
    '', '', '', '', '', // rscc, rscd, rsce, rscl, rsct
  ].join('\n');
}

/** `<Tag>…</Tag>` contents in `xml`, entity-decoded. */
function xmlAll(xml: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g');
  for (let m = re.exec(xml); m; m = re.exec(xml)) out.push(m[1]!);
  return out;
}
const xmlDecode = (s: string): string =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

export function createAzureBlob(scope: BundleScope, deps: AzureBlobDeps = {}): HostBlobSurface {
  const fetchFn = deps.fetch ?? fetch;
  const clock = deps.now ?? (() => new Date());
  const cfg = deps.config ?? loadAzureConfigFromEnv().config;
  if (!cfg) throw new Error('host.blob backend "azure" selected but OPENWOP_BLOB_AZURE_ACCOUNT / _CONTAINER / _KEY are not all set.');

  // Tenant isolation: every blob lives under a per-tenant key prefix.
  const tenantRoot = `${cfg.keyPrefix}tenants/${encodeURIComponent(scope.tenantId)}/`;
  const blobName = (key: unknown) => `${tenantRoot}${String(key)}`;
  const base = new URL(cfg.endpoint);
  const containerPath = `${base.pathname.replace(/\/+$/, '')}/${encodeURIComponent(cfg.container)}`;

  /** One signed request. `path` is under the endpoint; `query` is signed too. */
  async function call(method: string, path: string, query: Array<[string, string]>, headers: Record<string, string>, init: { body?: Buffer; signal?: AbortSignal } = {}): Promise<Response> {
    const all: Record<string, string> = { ...headers, 'x-ms-date': clock().toUTCString(), 'x-ms-version': AZURE_API_VERSION };
    if (init.body) all['content-length'] = String(init.body.byteLength);
    const stringToSign = azureSharedKeyStringToSign({ method, account: cfg!.account, path, query, headers: all });
    const qs = query.length ? `?${query.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}` : '';
    return fetchFn(`${base.origin}${path}${qs}`, {
      method,
      headers: { ...all, authorization: `SharedKey ${cfg!.account}:${azureSign(cfg!.key, stringToSign)}` },
      ...(init.body ? { body: init.body } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    });
  }
  const blobPath = (key: unknown) => `${containerPath}/${encodePath(blobName(key))}`;

  return {
    async put({ key, contentBase64, contentType, signal }) {
      const body = Buffer.from(String(contentBase64), 'base64');
      const res = await call('PUT', blobPath(key), [], {
        'x-ms-blob-type': 'BlockBlob',
        'content-type': contentType ? String(contentType) : 'application/octet-stream',
      }, { body, ...(signal instanceof AbortSignal ? { signal } : {}) });
      await drainBody(res);
      if (!res.ok) throw new Error(`azure blob put failed: HTTP ${res.status}`);
      return { ok: true, key, sizeBytes: body.byteLength };
    },

    async get({ key }) {
      const res = await call('GET', blobPath(key), [], {});
      if (res.status === 404) { await drainBody(res); return { found: false }; }
      if (!res.ok) { await drainBody(res); throw new Error(`azure blob get failed: HTTP ${res.status}`); }
      const cap = maxGetBytes();
      const declared = Number(res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > cap) {
        await drainBody(res);
        throw new Error(`azure blob get refused: object ${declared} bytes exceeds cap ${cap}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > cap) throw new Error(`azure blob get refused: object ${buf.byteLength} bytes exceeds cap ${cap}`);
      return { found: true, contentBase64: buf.toString('base64'), contentType: res.headers.get('content-type') ?? undefined };
    },

    // ADR 1219 D5 — host-internal ranged read; x-ms-range is signed as an x-ms header.
    async getRange(args) {
      const { start, length } = checkRange(args);
      if (length === 0) return { found: true, bytes: Buffer.alloc(0) };
      const res = await call('GET', blobPath(args.key), [], { 'x-ms-range': rangeHeader(start, length) });
      return readRangeResponse(res, start, length, { notFound: [404], what: 'azure blob' });
    },

    // Idempotent like S3: a 404 means "absent now". Azure answers 202 Accepted.
    async delete({ key }) {
      const res = await call('DELETE', blobPath(key), [], {});
      await drainBody(res);
      if (!res.ok && res.status !== 404) throw new Error(`azure blob delete failed: HTTP ${res.status}`);
      return { ok: true, deleted: true };
    },

    // Listing is pinned under the tenant root; the root is stripped from every key.
    async list({ prefix, cursor, limit }) {
      const query: Array<[string, string]> = [
        ['restype', 'container'],
        ['comp', 'list'],
        ['prefix', `${tenantRoot}${typeof prefix === 'string' ? prefix : ''}`],
        ['maxresults', String(blobListLimit(limit))],
      ];
      if (typeof cursor === 'string' && cursor) query.push(['marker', cursor]);
      const res = await call('GET', containerPath, query, {});
      if (!res.ok) { await drainBody(res); throw new Error(`azure blob list failed: HTTP ${res.status}`); }
      const xml = await res.text();
      const entries = xmlAll(xml, 'Blob').map((b) => {
        const name = xmlAll(b, 'Name')[0];
        const size = Number(xmlAll(b, 'Content-Length')[0]);
        if (typeof name !== 'string' || !Number.isSafeInteger(size)) throw new Error('azure blob list refused: invalid blob metadata');
        return { name: xmlDecode(name), size };
      });
      const next = xmlDecode(xmlAll(xml, 'NextMarker')[0] ?? '').trim();
      return {
        entries: entries
          .filter((o) => o.name.startsWith(tenantRoot))
          .map((o) => ({ key: o.name.slice(tenantRoot.length), sizeBytes: o.size })),
        ...(next ? { nextCursor: next } : {}),
      };
    },

    async presign({ key, expiresInSeconds }) {
      const head = await call('HEAD', blobPath(key), [], {});
      await drainBody(head);
      if (head.status === 404) return { found: false };
      if (!head.ok) throw new Error(`azure blob presign: metadata read failed: HTTP ${head.status}`);
      const requested = Number(expiresInSeconds);
      const ttl = Math.min(requested > 0 ? requested : cfg.presignTtlSeconds, MAX_PRESIGN_SECONDS);
      const now = clock();
      const expiry = new Date(now.getTime() + ttl * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      // An https endpoint pins the SAS to https; the plain-http emulator leaves it open.
      const protocol = base.protocol === 'https:' ? 'https' : '';
      const sig = azureSign(cfg.key, azureBlobSasStringToSign({ account: cfg.account, container: cfg.container, blobName: blobName(key), expiry, protocol }));
      const q = new URLSearchParams({ sv: AZURE_API_VERSION, sr: 'b', sp: 'r', se: expiry, ...(protocol ? { spr: protocol } : {}), sig });
      return { url: `${base.origin}${blobPath(key)}?${q.toString()}`, expiresAtMs: now.getTime() + ttl * 1000, expiresInSeconds: ttl };
    },
  };
}

/** Register the Azure adapter; fail fast at boot when `blob=azure` is selected without its config. */
export function registerAzureBlobAdapter(): void {
  registerSurfaceAdapter('blob', AZURE_BACKEND_ID, (scope: BundleScope) => createAzureBlob(scope));
  if (resolveBackendId('blob') === AZURE_BACKEND_ID) {
    const { config, missing } = loadAzureConfigFromEnv();
    if (!config) {
      throw new Error(
        `OPENWOP_SURFACE_BLOB=azure but missing required config: ${missing.join(', ')}. ` +
          'Set it, or unset OPENWOP_SURFACE_BLOB to use the in-memory demo blob store.',
      );
    }
  }
}

/** ADR 1219 D8 — prove the selected Azure backend works (incl. the SAS) before taking traffic. */
export async function verifyAzureBlobBackend(deps: AzureBlobDeps = {}): Promise<void> {
  if (resolveBackendId('blob') !== AZURE_BACKEND_ID) return;
  await blobBootRoundTrip(createAzureBlob({ tenantId: BLOB_BOOT_CHECK_TENANT }, deps), deps.fetch ?? fetch);
}
