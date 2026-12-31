/**
 * Media library (ADR 0007) — org-scoped collections + searchable asset metadata.
 * Bytes live in the storage adapter (`mediaStorage`); this owns the metadata
 * only, so `list()`/search never load content. Tenant + org scoped throughout
 * (CTI-1) — every read/write verifies the row's tenantId AND orgId, so a foreign
 * collection/asset reads as not-found (IDOR guard).
 *
 * @see docs/adr/0007-media-library.md
 */

import { createHash, randomUUID } from 'node:crypto';
import { DurableCollection, hostExtStorage } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { fireMediaAssetDeleted } from '../../host/mediaAssetLifecycle.js';
import { OpenwopError } from '../../types.js';
import { resolveHeadlessAi } from '../../host/headlessAi.js';
import { resolveMediaAsset, setMediaAssetOwner, type MediaOwnerSubject } from '../../host/inMemorySurfaces.js';
/** Re-exported so callers can name the owner type from the media feature (13 open PRs import it from here). */
export type { MediaOwnerSubject };
import { resolveSubjectOrg } from '../../host/subjectOrgScope.js';
import { PREAUTHORIZED_CALLER, subjectWriteAllowed, type SubjectCaller } from '../../host/subjectAccess.js';
import { privateProjectIds } from '../../host/runProjectAccess.js';
import { assetProjectReader, HOST_BRAND_TENANT } from '../../host/assetAccess.js';
import { cleanString, cleanTagList, optionalCleanString } from '../../host/boundedStrings.js';
import * as mediaStorage from './mediaStorage.js';
import type { MediaImageFacts } from '../../host/mediaImageFacts.js';
import { bumpSiteContent } from '../../host/siteState.js';
import { IMAGE_HEADER_PREFIX_BYTES, imageDimensions, type ImageDimensions } from '../../host/imageDimensions.js';
import { createLogger } from '../../observability/logger.js';
import { measureVideo, type VideoFacts } from './videoFacts.js';
import {
  __clearSystemIndexType, afterSystemWrite, beforeSystemWrite, ensureSystemIndexBuilt,
  indexedFamilyCount, indexedTenantTotals, indexedTotals, listIndexPage, registerStoreIndex,
} from '../../host/contentKernel/systemIndex.js';

const log = createLogger('features.media');

export interface MediaCollection {
  collectionId: string;
  tenantId: string;
  orgId: string;
  name: string;
  createdBy: string;
  createdAt: string;
}

/** Asset lineage (campaign gap plan §5D D3 / ADR 0229) — OPTIONAL provenance for
 *  generated/derived assets: what it came from, the generation prompt, the model,
 *  and a rights note. Additive + sanitized (bounded strings); `generatedBy` is a
 *  closed vocabulary (only `'ai'` today) so a caller can't stamp arbitrary claims. */
export interface MediaAssetLineage {
  /** The source asset this one was derived from (a media `assetId`). */
  derivedFrom?: string;
  /** Provenance marker — only `'ai'` is recognized. */
  generatedBy?: 'ai';
  /** The generation prompt (bounded 2000 chars). */
  prompt?: string;
  /** The generating model id (bounded 120 chars). */
  model?: string;
  /** ADR 0401 — the dispatching provider (openai/google/replicate/mock). */
  provider?: string;
  /** ADR 0401 — which image op produced this asset. */
  op?: 'generate' | 'edit' | 'inpaint' | 'background-remove' | 'upscale';
  /** Usage-rights note, e.g. license/approval context (bounded 400 chars). */
  rightsNote?: string;
  /** ADR 0945 D4 — the write-once AI provenance facet. NEVER accepted from a
   *  caller's `lineage` (cleanLineage drops it): only a generating path writes
   *  it, through `createAsset({grounding})` or {@link stampGroundingIfAbsent}. */
  grounding?: MediaGrounding;
  /** ADR 0958 D5 — who SUPPLIED the bytes (a vendor's accepted intake). Server
   *  only, like `grounding`: written once by the intake accept
   *  (`createAsset({suppliedBy})`), never from a caller's `lineage`, and a
   *  patch cannot set, change or clear it. Ids only; the rights record stays on
   *  the intake, and `rightsNote` carries its accepted summary. */
  suppliedBy?: MediaSupplier;
  /** ADR 1051 D5 — the likeness/voice attestation an avatar render ran under.
   *  Server only and write-once, like `suppliedBy`. NON-personal fields only:
   *  who attested lives on the video job (`jobId`), where DSAR reaches it. */
  likenessConsent?: MediaLikenessConsent;
}

/** ADR 1051 D5 — the asset's pointer to the attestation behind it. */
export interface MediaLikenessConsent {
  jobId: string;
  textVersion: string;
  attestedAt: string;
  avatarId: string;
  voiceId?: string;
}

/** ADR 1051 D5 — bounded, shape-checked; undefined when unusable. */
function cleanLikenessConsent(raw: MediaLikenessConsent): MediaLikenessConsent | undefined {
  const s = (v: unknown, max: number): string => (typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\u0000') ? v : '');
  const jobId = s(raw.jobId, 200); const textVersion = s(raw.textVersion, 60); const attestedAt = s(raw.attestedAt, 40); const avatarId = s(raw.avatarId, 200);
  const voiceId = raw.voiceId === undefined ? undefined : s(raw.voiceId, 200);
  if (!jobId || !textVersion || !attestedAt || !avatarId || voiceId === '') return undefined;
  return { jobId, textVersion, attestedAt, avatarId, ...(voiceId ? { voiceId } : {}) };
}

/** ADR 0958 D5 — the supplier facet of an asset's lineage. */
export interface MediaSupplier {
  kind: 'vendor';
  collaboratorId: string;
  grantId: string;
  intakeId: string;
}

/** ADR 0945 D2 — how a generated asset depicts the product. */
export const GROUNDING_MODES = ['none', 'composite', 'edit', 'animate'] as const;
export type GroundingMode = (typeof GROUNDING_MODES)[number];

/** ADR 0945 D4 — the provenance stamp. Every field is host-derived. */
export interface MediaGrounding {
  mode: GroundingMode;
  productId?: string;
  variantId?: string;
  /** The source pixels, by id AND hash, so an audit survives source deletion. */
  sources: Array<{ assetId: string; sha256: string }>;
  /** sha256 of the FULL prompt. Absent only on a path with no prompt (the
   *  deterministic ADR 0399 renderer) — an ADR 0945 D4 correction. */
  promptHash?: string;
  provider: string;
  model: string;
  op: string;
  runId?: string;
  nodeId?: string;
  agentId?: string;
  composedFrom?: { renderId: string; templateId: string; briefId?: string };
  /** Written only by the fidelity service (ADR 0945 D3, P1+). */
  fidelity?: { verdictId: string; outcome: 'pass' | 'fail' | 'needs_review'; rulesetVersion: string };
}

/** ADR 0945 D1 — the closed shot-role vocabulary of a product photo. */
export const SHOT_ROLES = ['hero', 'angle', 'detail', 'packaging', 'label', 'lifestyle'] as const;
export type ShotRole = (typeof SHOT_ROLES)[number];

/** ADR 0352 Phase 1 — the typed marketing-metadata facet (CS-002). All fields
 *  optional + bounded; `personaIds` reference campaign-brief personas by id;
 *  `palette` holds dominant-color strings. Feeds the deterministic weighted
 *  selection (Phase 4) — free-form `tags` stay for everything else. */
/** A normalized (0–1) crop box. */
export interface MediaCropBox { x: number; y: number; w: number; h: number }

export interface MediaMarketing {
  /** Free-text product tag (untyped; never a link — ADR 0945 D1). */
  product?: string;
  /** ADR 0945 D1 — the commerce product this asset depicts (the only link). */
  productId?: string;
  /** ADR 0945 D1 — which shot of the product this is. */
  shotRole?: ShotRole;
  sku?: string;
  angle?: string;
  background?: string;
  industry?: string;
  personaIds?: string[];
  useCase?: string;
  palette?: string[];
}

/** ADR 1370 D2 — one smaller copy. Its bytes are read through the asset's own token. */
export interface MediaAssetSize { width: number; height: number; contentType: string; bytes: number }

export interface MediaAsset {
  assetId: string;
  tenantId: string;
  orgId: string;
  collectionId?: string;
  name: string;
  contentType: string;
  sizeBytes: number;
  storageRef: string;
  serveToken: string;
  tags: string[];
  uploadedBy: string;
  usageCount: number;
  lastUsedAt?: string;
  /** Optional provenance (ADR 0229) — absent for plain uploads. */
  lineage?: MediaAssetLineage;
  /** ADR 0352 P1 — typed marketing facet (absent = untagged). */
  marketing?: MediaMarketing;
  /** ADR 0352 P2 — SHA-256 of the stored bytes (hex). Dedup key; absent on
   *  rows uploaded before the facet shipped. */
  contentHash?: string;
  /** #5928 ask 4 — intrinsic pixel size, read from the stored bytes' HEADER at creation
   *  (`host/imageDimensions.ts`; PNG, JPEG, GIF, WebP; a JPEG's EXIF 90° rotation is
   *  applied, so these are the DISPLAYED size). Absent on non-images, SVG, a header the
   *  parser could not read, and rows created before the field (no backfill). */
  width?: number;
  height?: number;
  /** ADR 1370 D2 — the smaller copies this image has, narrowest first. */
  sizes?: MediaAssetSize[];
  /** ADR-1313 D1 — a video's length, displayed size and tracks, read from the file. Server-only. */
  videoFacts?: VideoFacts;
  /** ADR 0352 P5 — platform crop GEOMETRIES (normalized 0–1 boxes derived from
   *  the autotag subject box; the FE crops via CSS/canvas — no raster
   *  derivation, no native image dependency). */
  renditions?: Partial<Record<'16:9' | '1:1' | '9:16', MediaCropBox>>;
  /** ADR 0363 P1 — accessibility alt text for image assets. `altTextSource`
   *  records provenance; `'decorative'` legitimately pairs with an EMPTY
   *  `altText` (a marked-decorative image renders `alt=""`). Absent on rows
   *  predating the field and on non-image assets. */
  altText?: string;
  altTextSource?: MediaAltTextSource;
  /** ADR 1211 D5.1 — the project that owns this asset (`kind: 'project'` only). Its
   *  org is always `orgId`. Absent: owned by the org. Mirrored onto the byte row. */
  ownerSubject?: MediaOwnerSubject;
  /** ADR-1320 — until this time the library does not show the asset and nothing can use it: whoever
   *  made it may still remove it. Cleared by `shareHeldAsset`. When it passes, the asset is shown. */
  heldUntil?: string;
  createdAt: string;
  updatedAt: string;
}

/** ADR-1320 — how long a held asset stays hidden if nobody says that it stays, so that a server
 *  that stopped in between hides nothing for good. */
export const HELD_ASSET_MS = 60 * 60 * 1000;
const isHeld = (a: Pick<MediaAsset, 'heldUntil'>, at = Date.now()): boolean => a.heldUntil !== undefined && at < Date.parse(a.heldUntil);

/** ADR 0363 P1 — provenance of an asset's alt text. `human` = hand-authored;
 *  `ai` = generated via the vision seam then user-applied; `decorative` = the
 *  author marked the image decorative (`altText:''`, `alt=""` at render). */
export type MediaAltTextSource = 'human' | 'ai' | 'decorative';

/** A view adds the (derived) serve URL — the metadata never persists a URL. */
export interface MediaAssetView extends MediaAsset {
  serveUrl: string;
}

/** DEBT-2 / MEDIA-CODE-2 — the media collections predate tenant-prefixed keys
 *  (deployed data; a key migration is off the table), so they opt into the
 *  GOV-1 tenant SECONDARY INDEX (`tenantOf`): hot paths read via
 *  `listForTenantIndexed(tenantId)` — a bounded scan of that tenant's
 *  `hostextidx:` marker slice — instead of full cross-tenant `list()` scans.
 *  Pre-index deployed rows are healed by the one-time `ensureTenantIndex`
 *  backfill on the first indexed read (sentinel-guarded full scan that writes a
 *  marker per existing row); every subsequent `put`/`compareAndSwap`/`delete`
 *  maintains the markers. Rows stay under their original keys — no migration.
 *
 *  `media:asset` additionally carries a VALIDATOR because its prefix is shared
 *  with the LEGACY byte-store (`inMemorySurfaces._legacyMediaBytes`, token-keyed
 *  `{token, tenantId, contentBase64, …}` rows with no `assetId`/`orgId` — see
 *  `listAssetsForTenant`'s note). The guard keeps byte rows out of `list()` and
 *  — crucially — out of the index backfill, so a byte row can never surface as
 *  a library asset or leave a bogus `undefined`-id marker. */
const isLibraryAsset = (parsed: unknown): MediaAsset | null => {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const a = parsed as Partial<MediaAsset>;
  return typeof a.assetId === 'string' && typeof a.tenantId === 'string' && typeof a.orgId === 'string' ? (parsed as MediaAsset) : null;
};
const collections = new DurableCollection<MediaCollection>('media:collection', (c) => c.collectionId, undefined, (c) => c.tenantId);
declareCollection('media:collection', { // ADR 1169 P2
  owner: 'media', description: 'A named folder of an org\'s media library, with the member who created it', tenantKey: 'indexed', pii: ['createdBy'], erasure: 'eraser', eraser: 'eraseMediaSubject', retention: { kind: 'permanent', reason: 'kept until the org deletes it; its assets are rehomed to uncategorized' },
});
const assets = new DurableCollection<MediaAsset>('media:asset', (a) => a.assetId, isLibraryAsset, (a) => a.tenantId);
declareCollection('media:asset', { // ADR 1169 P2
  owner: 'media', description: 'One media library asset: name, type, size, storage ref, serve token, collection, tags, alt text, lineage (with the generation prompt) and the uploader. The namespace also holds legacy token-keyed byte rows, read and drained by the byte store', tenantKey: 'indexed', pii: ['uploadedBy', 'lineage.prompt'], erasure: 'eraser', eraser: 'eraseMediaSubject', retention: { kind: 'permanent', reason: 'library assets are kept until the owner deletes them' }, references: [{ field: 'collectionId', target: 'media:collection', onDelete: 'unlink' }, { field: 'ownerSubject.id', target: 'projects:project', onDelete: 'keep' }], // ADR 1211 D8
});

/** ADR 0945 D1 — the serve-token → asset index, so a product's
 *  `imageAssetTokens` resolve by point lookup, not a scan. Keyed by the SHA-256
 *  of the token (a serve token is a bearer credential to the bytes; an index
 *  must not hold a second plaintext copy of it). Deliberately NOT under the
 *  `media:asset` name: that prefix is shared with the legacy byte store. The
 *  index is a cache — every read re-checks the asset row, and a miss heals from
 *  the bounded tenant slice (rows created before the index existed). */
interface MediaTokenIndexRow { key: string; tenantId: string; assetId: string }
const tokenIndex = new DurableCollection<MediaTokenIndexRow>('media:token-idx', (r) => r.key, undefined, (r) => r.tenantId);
declareCollection('media:token-idx', { // ADR 1169 P2
  owner: 'media', description: 'The lookup from a hash of a media serve token to its library asset', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'a cache row per asset; deleted with the asset and healed on a stale read' }, references: [{ field: 'assetId', target: 'media:asset', onDelete: 'cascade' }],
});
const tokenKey = (tenantId: string, token: string): string => `${tenantId}::${createHash('sha256').update(token).digest('hex')}`;

// ── #5928 — the declared media indexes (ADR 1110 P5's store index, over media's own rows) ──
// The capacity gate and the lists used to read EVERY asset of the tenant and filter in
// memory: O(tenant) per upload and per list, at caps a deployment can now raise to 10,000+
// per org. The rows stay where they are (no re-key, no migration: the legacy byte store
// shares the `media:asset` prefix, see `isLibraryAsset`); the index lives in the shared
// `entity:sysidx*` collections, keyed `<tenant>:<type>:<family>:<org>:…`, so it never
// sits under `hostext:media:asset:` and the byte-row validator is untouched.
//  asset  at  `<org>:<newestFirst>`                  every asset, newest first; the COUNTED
//                                                    family, weighted by `sizeBytes`, so the
//                                                    org counter holds count AND bytes
//         col `<org>:<collectionId|~>:<newestFirst>` one collection (`~` = uncategorized)
//         h   `<org>:<contentHash>`                  the dedup lookup (hashed rows only)
//  coll   n   `<org>:<createdAt>`                    every collection, oldest first; counted
// No projection: readers hydrate by id and decide on the full row, so a stale marker can
// never list a row under the wrong org, collection or hash. Every write of either store
// goes through `assetStore` / `collectionStore`, which wrap it with the index's hooks
// (intent before, sync after; an index failure never fails the write). Counter drift is
// healed by an exact recount at each cap boundary and by the hourly drift check
// (the entities upkeep sweep, ADR 1155 P3a); a tenant too large to build inline reads the old tenant slice
// until the background build lands.
/** Everything an asset keeps in storage: the file and its smaller copies. */
function storedBytesOf(a: MediaAsset): number { return a.sizeBytes + (a.sizes ?? []).reduce((n, s) => n + s.bytes, 0); }
export const MEDIA_ASSET_TYPE = 'media.asset';
export const MEDIA_COLLECTION_TYPE = 'media.collection';
const NO_COLLECTION_SEG = '~';
/** Newest first in byte order: 13 digits of (max − createdAt ms), as the order index. */
const newestFirst = (iso: string): string => String(9_999_999_999_999 - (Date.parse(iso) || 0)).padStart(13, '0');
registerStoreIndex<MediaAsset>(MEDIA_ASSET_TYPE, {
  isRow: (v): v is MediaAsset => isLibraryAsset(v) !== null,
  idOf: (a) => a.assetId,
  tenantOf: (a) => a.tenantId,
  orgOf: (a) => a.orgId,
  countedFamily: 'at',
  weightOf: storedBytesOf,
  markers: (a) => [
    { family: 'at', segments: [newestFirst(a.createdAt)], p: {} },
    { family: 'col', segments: [a.collectionId ?? NO_COLLECTION_SEG, newestFirst(a.createdAt)], p: {} },
    ...(a.contentHash ? [{ family: 'h', segments: [a.contentHash], p: {} }] : []),
  ],
  read: async (tenantId, id) => { const a = await assets.get(id); return a && a.tenantId === tenantId ? a : null; },
  scan: async function* (tenantId) { for (const a of await assets.listForTenantIndexed(tenantId)) if (a.tenantId === tenantId) yield a; },
  count: (tenantId) => assets.countForTenantIndexed(tenantId),
});
registerStoreIndex<MediaCollection>(MEDIA_COLLECTION_TYPE, {
  isRow: (v): v is MediaCollection => !!v && typeof v === 'object' && typeof (v as MediaCollection).collectionId === 'string'
    && typeof (v as MediaCollection).tenantId === 'string' && typeof (v as MediaCollection).orgId === 'string',
  idOf: (c) => c.collectionId,
  tenantOf: (c) => c.tenantId,
  orgOf: (c) => c.orgId,
  countedFamily: 'n',
  markers: (c) => [{ family: 'n', segments: [c.createdAt], p: {} }],
  read: async (tenantId, id) => { const c = await collections.get(id); return c && c.tenantId === tenantId ? c : null; },
  scan: async function* (tenantId) { for (const c of await collections.listForTenantIndexed(tenantId)) if (c.tenantId === tenantId) yield c; },
  count: (tenantId) => collections.countForTenantIndexed(tenantId),
});
/** The asset store with the index's hooks around every write (#5928). */
const assetStore = {
  async put(a: MediaAsset): Promise<void> {
    await beforeSystemWrite(MEDIA_ASSET_TYPE, a.tenantId, a.assetId, a);
    await assets.put(a);
    await afterSystemWrite(MEDIA_ASSET_TYPE, a.tenantId, a.assetId, a);
  },
  async compareAndSwap(expected: MediaAsset, next: MediaAsset): Promise<boolean> {
    await beforeSystemWrite(MEDIA_ASSET_TYPE, next.tenantId, next.assetId, next);
    const ok = await assets.compareAndSwap(expected, next);
    await afterSystemWrite(MEDIA_ASSET_TYPE, next.tenantId, next.assetId, ok ? next : await assets.get(next.assetId));
    return ok;
  },
  async delete(a: MediaAsset): Promise<boolean> {
    await beforeSystemWrite(MEDIA_ASSET_TYPE, a.tenantId, a.assetId, null);
    const gone = await assets.delete(a.assetId);
    await afterSystemWrite(MEDIA_ASSET_TYPE, a.tenantId, a.assetId, null);
    return gone;
  },
};
const collectionStore = {
  async put(c: MediaCollection): Promise<void> {
    await beforeSystemWrite(MEDIA_COLLECTION_TYPE, c.tenantId, c.collectionId, c);
    await collections.put(c);
    await afterSystemWrite(MEDIA_COLLECTION_TYPE, c.tenantId, c.collectionId, c);
  },
  async delete(c: MediaCollection): Promise<boolean> {
    await beforeSystemWrite(MEDIA_COLLECTION_TYPE, c.tenantId, c.collectionId, null);
    const gone = await collections.delete(c.collectionId);
    await afterSystemWrite(MEDIA_COLLECTION_TYPE, c.tenantId, c.collectionId, null);
    return gone;
  },
};

/** Tenants (per type) this process has seen built, per storage (a re-init must re-check). */
const mediaIndexReady = new WeakMap<object, Set<string>>();
/** Is the tenant's media index usable? False while a large pre-index tenant is built in
 *  the background (ADR 1110 round fix): the caller reads the old tenant slice meanwhile. */
async function ensureMediaIndex(tenantId: string, typeName: string = MEDIA_ASSET_TYPE): Promise<boolean> {
  const storage = hostExtStorage();
  let ready = mediaIndexReady.get(storage);
  if (!ready) { ready = new Set(); mediaIndexReady.set(storage, ready); }
  const k = `${typeName}|${tenantId}`;
  if (ready.has(k)) return true;
  if ((await ensureSystemIndexBuilt(tenantId, typeName)) !== 'built') return false;
  ready.add(k);
  return true;
}
/** Test-only: forget which tenants were seen built. */
export function __forgetMediaIndexReady(): void { mediaIndexReady.delete(hostExtStorage()); }

/** Several assets by id, org-guarded, in the order asked (16 point reads at a time). */
async function getAssetsById(tenantId: string, orgId: string, ids: readonly string[]): Promise<MediaAsset[]> {
  const out: (MediaAsset | null)[] = new Array(ids.length).fill(null);
  for (let i = 0; i < ids.length; i += 16) {
    const got = await Promise.all(ids.slice(i, i + 16).map((id) => assets.get(id)));
    got.forEach((a, j) => { if (a && a.tenantId === tenantId && a.orgId === orgId) out[i + j] = a; });
  }
  return out.filter((a): a is MediaAsset => a !== null);
}

/** One asset family slice of the org, hydrated, one index page at a time (#5928). */
async function* iterateAssetSlice(tenantId: string, orgId: string, family: string, segments: string[] = []): AsyncGenerator<MediaAsset> {
  let cursor: string | undefined;
  for (;;) {
    const page = await listIndexPage(tenantId, MEDIA_ASSET_TYPE, family, orgId, { segments, ...(cursor ? { cursor } : {}), limit: MAX_PAGE });
    for (const a of await getAssetsById(tenantId, orgId, page.rows.map((r) => r.id))) yield a;
    if (!page.cursor) return;
    cursor = page.cursor;
  }
}

/** The (tenant, org) asset set, newest first. #5928: the org's own index slice, not the
 *  tenant's; until a large pre-index tenant is built, the bounded tenant slice (DEBT-2,
 *  whose `tenantId` re-check is belt-and-braces: marker keys are `:`-joined). */
async function assetsForOrg(tenantId: string, orgId: string): Promise<MediaAsset[]> {
  if (!(await ensureMediaIndex(tenantId))) {
    return (await assets.listForTenantIndexed(tenantId)).filter((a) => a.tenantId === tenantId && a.orgId === orgId);
  }
  const out: MediaAsset[] = [];
  for await (const a of iterateAssetSlice(tenantId, orgId, 'at')) out.push(a);
  return out;
}

/** The org's assets with these exact bytes (#5928: the `h` slice, a point-sized read). */
async function orgAssetsByHash(tenantId: string, orgId: string, contentHash: string): Promise<MediaAsset[]> {
  if (!(await ensureMediaIndex(tenantId))) return (await assetsForOrg(tenantId, orgId)).filter((a) => a.contentHash === contentHash);
  const out: MediaAsset[] = [];
  for await (const a of iterateAssetSlice(tenantId, orgId, 'h', [contentHash])) if (a.contentHash === contentHash) out.push(a);
  return out;
}

/** Largest page a list returns. */
const MAX_PAGE = 200;

const MAX = { name: 120, tag: 48, tags: 24, lineagePrompt: 2000, lineageRightsNote: 400, lineageModel: 120, lineageRef: 128 } as const;

/** #5928 — the per-org caps, operator-tunable like the workspace byte cap (ADR 0818 §3)
 *  and read per call, so tests and ops can move them. A missing, non-numeric or
 *  non-positive value keeps the default. */
function envCap(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}
const orgMaxAssets = (): number => envCap('OPENWOP_MEDIA_ORG_MAX_ASSETS', 1000);
const orgMaxCollections = (): number => envCap('OPENWOP_MEDIA_ORG_MAX_COLLECTIONS', 200);
const orgMaxBytes = (): number => envCap('OPENWOP_MEDIA_ORG_MAX_BYTES', 256 * 1024 * 1024);

/** Sentinel `?collectionId=` value selecting UNCATEGORIZED assets (those with no
 *  collection) — so the filter happens server-side, not over the wire. */
export const UNCATEGORIZED = 'none';

/**
 * Capacity gate (ADR 0007 code-review #2): reject a new asset that would push the
 * org past its count OR total-bytes limit. Called BEFORE bytes are stored, so an
 * over-cap upload never orphans bytes. 409 (the same status the count cap used).
 */
export async function assertOrgCapacity(tenantId: string, orgId: string, addBytes: number): Promise<void> {
  const maxAssets = orgMaxAssets();
  const maxBytes = orgMaxBytes();
  const tenantMax = tenantMaxBytes();
  let orgCount: number;
  let orgBytes: number;
  let tenantBytes: () => Promise<number>;
  if (await ensureMediaIndex(tenantId)) {
    // #5928 — the maintained counter rows (count + bytes per org; the workspace total is
    // the sum of the tenant's org rows), never the asset rows. A counter is trusted below
    // the cap and recounted EXACTLY at it, so an over-count never refuses an upload that
    // fits, and the hourly drift check heals an under-count (ADR 1110's `indexedCount`).
    let org = await indexedTotals(tenantId, MEDIA_ASSET_TYPE, orgId);
    if (org.count >= maxAssets || org.sum + addBytes > maxBytes) org = await indexedTotals(tenantId, MEDIA_ASSET_TYPE, orgId, { exact: true });
    orgCount = org.count;
    orgBytes = org.sum;
    tenantBytes = async () => {
      const t = (await indexedTenantTotals(tenantId, MEDIA_ASSET_TYPE)).sum;
      return t + addBytes > tenantMax ? (await indexedTenantTotals(tenantId, MEDIA_ASSET_TYPE, { exact: true })).sum : t;
    };
  } else {
    // A large pre-index tenant whose index is still building: the old tenant slice.
    const tenantAssets = await listAssetsForTenant(tenantId); // DEBT-2 — bounded tenant read, not a cross-tenant scan
    const orgAssets = tenantAssets.filter((a) => a.orgId === orgId);
    orgCount = orgAssets.length;
    orgBytes = orgAssets.reduce((sum, a) => sum + storedBytesOf(a), 0);
    tenantBytes = async () => tenantAssets.reduce((sum, a) => sum + storedBytesOf(a), 0);
  }
  if (orgCount >= maxAssets) {
    throw new OpenwopError('validation_error', `This org has the maximum ${maxAssets} assets.`, 409, { max: maxAssets });
  }
  if (orgBytes + addBytes > maxBytes) {
    throw new OpenwopError('validation_error', `This org has reached its media storage limit (${Math.round(maxBytes / (1024 * 1024))} MiB).`, 409, { maxBytes });
  }
  // ADR 0818 §3 — the per-org cap alone is not a quota: creating another org
  // reset it, so a workspace's storage was unbounded. The workspace total is
  // capped too (operator-tunable; read per call so tests and ops can move it).
  if ((await tenantBytes()) + addBytes > tenantMax) {
    throw new OpenwopError('validation_error', `This workspace has reached its media storage limit (${Math.round(tenantMax / (1024 * 1024))} MiB).`, 409, { maxBytes: tenantMax, scope: 'workspace' });
  }
}

/** ADR 0818 §3 — the workspace-wide media byte cap. Default 2 GiB. */
function tenantMaxBytes(): number {
  const raw = Number(process.env.OPENWOP_MEDIA_TENANT_MAX_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : 2 * 1024 * 1024 * 1024;
}

/** Longest a capacity-gated write waits for the one ahead of it, counted from
 *  when that one STARTED its write. A write that HANGS must not wedge the
 *  workspace's uploads on this instance; after this the next one proceeds. */
let capacityWaitMs = 30_000;
/** Test seam: shorten the bound. */
export function __setCapacityWaitMs(ms: number): void { capacityWaitMs = ms; }

interface CapacitySlot { started: Promise<void>; done: Promise<void> }
const capacitySlots = new Map<string, CapacitySlot>();

/**
 * ADR 0818 §3 — check capacity and write as ONE step per workspace. The check
 * reads committed rows, so two uploads that both checked before either wrote
 * each saw room for itself and both landed (measured: six concurrent 1 KiB
 * uploads against a 4 KiB cap, six 201s). Serializing check → write per tenant
 * closes that within an instance; across Cloud Run instances the overshoot is
 * bounded by instance count × one upload, not by request concurrency.
 *
 * Each writer waits for the one ahead to START, then for it to finish or for
 * {@link capacityWaitMs} — the clock runs from the start of the write ahead,
 * not from joining the queue, so ordinary slow writes still run one at a time
 * (a queue-join clock let three of four 20 s writes overlap). A hung write
 * delays only the writer behind it, by one bound.
 */
export async function withOrgCapacity<T>(tenantId: string, orgId: string, addBytes: number, write: () => Promise<T>): Promise<T> {
  const ahead = capacitySlots.get(tenantId);
  let markStarted!: () => void;
  let markDone!: () => void;
  const slot: CapacitySlot = {
    started: new Promise<void>((resolve) => { markStarted = resolve; }),
    done: new Promise<void>((resolve) => { markDone = resolve; }),
  };
  capacitySlots.set(tenantId, slot);
  let timer: NodeJS.Timeout | undefined;
  try {
    if (ahead) {
      await ahead.started;
      const timedOut = await Promise.race([
        ahead.done.then(() => false),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), capacityWaitMs); }),
      ]);
      if (timedOut) log.warn('media_capacity_wait_timeout', { tenantId, waitMs: capacityWaitMs });
    }
    markStarted();
    // #5928 — the counters the check reads are bumped by the write's own index sync
    // (`assetStore`), which completes before `write()` returns, so the writer behind
    // this one reads them already moved: the serialization still holds.
    await assertOrgCapacity(tenantId, orgId, addBytes);
    return await write();
  } finally {
    if (timer) clearTimeout(timer);
    markStarted();
    markDone();
    if (capacitySlots.get(tenantId) === slot) capacitySlots.delete(tenantId);
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

const cleanName = (raw: string, fallback: string): string => cleanString(raw, MAX.name, fallback);
const cleanTags = (raw: unknown): string[] => cleanTagList(raw, { maxTags: MAX.tags, maxLen: MAX.tag });

/** ADR 0363 P1 — alt-text length cap (WCAG-friendly concise descriptions). */
const MAX_ALT_TEXT = 250;

/** Normalize a raw alt-text value: trim, collapse internal whitespace, cap at
 *  {@link MAX_ALT_TEXT}. Unlike {@link cleanName} the EMPTY STRING is a valid
 *  result (a decorative image) — no fallback is substituted. */
function cleanAltText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, MAX_ALT_TEXT);
}

/** Validate an alt-text source against the closed enum; reject anything else
 *  (a client typo must not silently persist an unknown provenance). */
function coerceAltTextSource(raw: unknown): MediaAltTextSource {
  if (raw === 'human' || raw === 'ai' || raw === 'decorative') return raw;
  throw new OpenwopError('validation_error', 'Field `altTextSource` MUST be one of "human", "ai", "decorative".', 400, { altTextSource: raw });
}

/** Sanitize node/route-supplied lineage (ADR 0229): every field bounded, unknown
 *  keys dropped, `generatedBy` accepted only as the literal `'ai'`. Returns
 *  undefined when nothing valid survives — an empty lineage is never persisted. */
const MKT_STR = 160;
const MKT_LIST_MAX = 8;
/** Sanitize the marketing facet — bounded strings, capped lists; an empty or
 *  invalid object clears the facet (additive + reversible, mirrors lineage). */
export function cleanMarketing(raw: unknown): MediaMarketing | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? cleanString(v, MKT_STR, '') || undefined : undefined);
  const list = (v: unknown): string[] | undefined => Array.isArray(v)
    ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => cleanString(x, MKT_STR, '')).filter(Boolean).slice(0, MKT_LIST_MAX)
    : undefined;
  const m: MediaMarketing = {
    ...(str(o.product) ? { product: str(o.product)! } : {}),
    ...(cleanProductId(o.productId) ? { productId: cleanProductId(o.productId)! } : {}),
    ...((SHOT_ROLES as readonly unknown[]).includes(o.shotRole) ? { shotRole: o.shotRole as ShotRole } : {}),
    ...(str(o.sku) ? { sku: str(o.sku)! } : {}),
    ...(str(o.angle) ? { angle: str(o.angle)! } : {}),
    ...(str(o.background) ? { background: str(o.background)! } : {}),
    ...(str(o.industry) ? { industry: str(o.industry)! } : {}),
    ...(list(o.personaIds)?.length ? { personaIds: list(o.personaIds)! } : {}),
    ...(str(o.useCase) ? { useCase: str(o.useCase)! } : {}),
    ...(list(o.palette)?.length ? { palette: list(o.palette)! } : {}),
  };
  return Object.keys(m).length > 0 ? m : undefined;
}

/** ADR 0945 D1 — a product id is an opaque id, never prose: a closed charset
 *  and length, else dropped (an invalid id must not become a link). */
const PRODUCT_ID_RE = /^[A-Za-z0-9:_.-]{1,128}$/;
function cleanProductId(v: unknown): string | undefined {
  return typeof v === 'string' && PRODUCT_ID_RE.test(v) ? v : undefined;
}

/** Sanitize renditions — each box normalized + clamped; junk dropped. */
export function cleanRenditions(raw: unknown): MediaAsset['renditions'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: NonNullable<MediaAsset['renditions']> = {};
  for (const key of ['16:9', '1:1', '9:16'] as const) {
    const b = (raw as Record<string, unknown>)[key];
    if (!b || typeof b !== 'object') continue;
    const o = b as Record<string, unknown>;
    const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : null);
    const x = n(o.x); const y = n(o.y); const w = n(o.w); const h = n(o.h);
    if (x === null || y === null || w === null || h === null || w === 0 || h === 0) continue;
    out[key] = { x, y, w, h };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** ADR 0352 P5 — derive the three platform crops from a subject box: the
 *  largest crop of each aspect inside the unit square, centered on the subject
 *  (clamped). Pure geometry — deterministic, no image processing. */
export function deriveRenditions(subject: MediaCropBox): NonNullable<MediaAsset['renditions']> {
  const cx = subject.x + subject.w / 2;
  const cy = subject.y + subject.h / 2;
  const mk = (ratio: number): MediaCropBox => {
    const h = Math.min(1, 1 / ratio);
    const w = h * ratio;
    const x = Math.max(0, Math.min(1 - w, cx - w / 2));
    const y = Math.max(0, Math.min(1 - h, cy - h / 2));
    const r = (v: number): number => Math.round(v * 1000) / 1000;
    return { x: r(x), y: r(y), w: r(w), h: r(h) };
  };
  return { '16:9': mk(16 / 9), '1:1': mk(1), '9:16': mk(9 / 16) };
}

export function cleanLineage(raw: unknown): MediaAssetLineage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out: MediaAssetLineage = {};
  const derivedFrom = optionalCleanString(r.derivedFrom, MAX.lineageRef);
  if (derivedFrom) out.derivedFrom = derivedFrom;
  if (r.generatedBy === 'ai') out.generatedBy = 'ai';
  const prompt = optionalCleanString(r.prompt, MAX.lineagePrompt);
  if (prompt) out.prompt = prompt;
  const model = optionalCleanString(r.model, MAX.lineageModel);
  if (model) out.model = model;
  const provider = optionalCleanString(r.provider, 60);
  if (provider) out.provider = provider;
  if (r.op === 'generate' || r.op === 'edit' || r.op === 'inpaint' || r.op === 'background-remove' || r.op === 'upscale') out.op = r.op;
  const rightsNote = optionalCleanString(r.rightsNote, MAX.lineageRightsNote);
  if (rightsNote) out.rightsNote = rightsNote;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** ADR 0958 D5 — the supplier facet, ids only (bounded). Undefined when unusable. */
function cleanSupplier(raw: MediaSupplier): MediaSupplier | undefined {
  const id = (v: unknown): string => (typeof v === 'string' && /^[A-Za-z0-9_:.-]{1,128}$/.test(v) ? v : '');
  const collaboratorId = id(raw.collaboratorId);
  const grantId = id(raw.grantId);
  const intakeId = id(raw.intakeId);
  return raw.kind === 'vendor' && collaboratorId && grantId && intakeId ? { kind: 'vendor', collaboratorId, grantId, intakeId } : undefined;
}

const SHA256_RE = /^[a-f0-9]{64}$/;
const GROUNDING_MAX_SOURCES = 16;

/** ADR 0945 D4 — sanitize a SERVER-built grounding facet (closed vocabulary,
 *  bounded strings, hex hashes). Only generating paths call this; a caller's
 *  `lineage` never reaches it. Returns undefined when the facet is unusable —
 *  a generating path then records no grounding rather than a malformed one. */
export function cleanGrounding(raw: unknown): MediaGrounding | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (!(GROUNDING_MODES as readonly unknown[]).includes(r.mode)) return undefined;
  const provider = optionalCleanString(r.provider, 60);
  const model = optionalCleanString(r.model, MAX.lineageModel);
  const op = optionalCleanString(r.op, 40);
  if (!provider || !model || !op) return undefined;
  const sources = Array.isArray(r.sources)
    ? r.sources
      .filter((x): x is { assetId: string; sha256: string } => !!x && typeof x === 'object' && typeof (x as { assetId?: unknown }).assetId === 'string' && typeof (x as { sha256?: unknown }).sha256 === 'string' && SHA256_RE.test((x as { sha256: string }).sha256))
      .map((x) => ({ assetId: x.assetId.slice(0, MAX.lineageRef), sha256: x.sha256 }))
      .slice(0, GROUNDING_MAX_SOURCES)
    : [];
  const ref = (v: unknown): string | undefined => optionalCleanString(v, MAX.lineageRef);
  const productId = cleanProductId(r.productId);
  const promptHash = typeof r.promptHash === 'string' && SHA256_RE.test(r.promptHash) ? r.promptHash : undefined;
  const cf = r.composedFrom && typeof r.composedFrom === 'object' ? r.composedFrom as Record<string, unknown> : undefined;
  const composedFrom = cf && ref(cf.renderId) && ref(cf.templateId)
    ? { renderId: ref(cf.renderId)!, templateId: ref(cf.templateId)!, ...(ref(cf.briefId) ? { briefId: ref(cf.briefId)! } : {}) }
    : undefined;
  const fd = r.fidelity && typeof r.fidelity === 'object' ? r.fidelity as Record<string, unknown> : undefined;
  const fidelity = fd && ref(fd.verdictId) && ref(fd.rulesetVersion) && (fd.outcome === 'pass' || fd.outcome === 'fail' || fd.outcome === 'needs_review')
    ? { verdictId: ref(fd.verdictId)!, outcome: fd.outcome as 'pass' | 'fail' | 'needs_review', rulesetVersion: ref(fd.rulesetVersion)! }
    : undefined;
  return {
    mode: r.mode as GroundingMode,
    ...(productId ? { productId } : {}),
    ...(ref(r.variantId) ? { variantId: ref(r.variantId)! } : {}),
    sources,
    ...(promptHash ? { promptHash } : {}),
    provider, model, op,
    ...(ref(r.runId) ? { runId: ref(r.runId)! } : {}),
    ...(ref(r.nodeId) ? { nodeId: ref(r.nodeId)! } : {}),
    ...(ref(r.agentId) ? { agentId: ref(r.agentId)! } : {}),
    ...(composedFrom ? { composedFrom } : {}),
    ...(fidelity ? { fidelity } : {}),
  };
}

/** ADR 0945 D4 — the prompt hash: SHA-256 of the FULL prompt (the text itself
 *  stays in the run log / the bounded `lineage.prompt`). */
export function promptHashOf(prompt: string): string {
  return createHash('sha256').update(prompt).digest('hex');
}

/** ADR 0945 D1 — a serve URL (`…/assets/<token>`) or a bare token → the token. */
export function parseServeToken(raw: string): string | null {
  const m = raw.match(/\/assets\/([A-Za-z0-9_-]{1,512})\/?$/);
  if (m) return m[1];
  return /^[A-Za-z0-9_-]{1,512}$/.test(raw) ? raw : null;
}

export function viewAsset(a: MediaAsset): MediaAssetView {
  const { heldUntil: _internal, ...shown } = a;
  return { ...shown, serveUrl: mediaStorage.serveUrl(a.serveToken) };
}

// ── Collections ─────────────────────────────────────────────────────────────

export async function createCollection(tenantId: string, orgId: string, name: string, createdBy: string): Promise<MediaCollection> {
  const maxCollections = orgMaxCollections();
  // #5928 — the org's collection counter, recounted exactly at the cap (one indexed count).
  let existing: number;
  if (await ensureMediaIndex(tenantId, MEDIA_COLLECTION_TYPE)) {
    existing = (await indexedTotals(tenantId, MEDIA_COLLECTION_TYPE, orgId)).count;
    if (existing >= maxCollections) existing = (await indexedTotals(tenantId, MEDIA_COLLECTION_TYPE, orgId, { exact: true })).count;
  } else {
    existing = (await collections.listForTenantIndexed(tenantId)).filter((c) => c.tenantId === tenantId && c.orgId === orgId).length;
  }
  if (existing >= maxCollections) {
    throw new OpenwopError('validation_error', `This org has the maximum ${maxCollections} collections.`, 409, { max: maxCollections });
  }
  const c: MediaCollection = {
    collectionId: `mcol:${randomUUID()}`,
    tenantId,
    orgId,
    name: cleanName(name, 'Untitled collection'),
    createdBy,
    createdAt: nowIso(),
  };
  await collectionStore.put(c);
  return c;
}

export async function listCollections(tenantId: string, orgId: string): Promise<MediaCollection[]> {
  const out: MediaCollection[] = [];
  let cursor: string | undefined;
  do {
    const page = await listCollectionsPage(tenantId, orgId, { limit: MAX_PAGE, ...(cursor ? { cursor } : {}) });
    out.push(...page.collections);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

export interface CollectionPage { collections: MediaCollection[]; nextCursor?: string }

/** #5928 — one page of the org's collections, oldest first, keyset-paged on the `n`
 *  slice (the cursor is the last key read, so an insert or delete between pages never
 *  repeats or skips a row that stayed). */
export async function listCollectionsPage(tenantId: string, orgId: string, query: { limit?: number; cursor?: string | undefined } = {}): Promise<CollectionPage> {
  const limit = pageLimit(query.limit);
  if (!(await ensureMediaIndex(tenantId, MEDIA_COLLECTION_TYPE))) {
    const all = (await collections.listForTenantIndexed(tenantId)).filter((c) => c.tenantId === tenantId && c.orgId === orgId).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.collectionId.localeCompare(b.collectionId));
    return offsetPage(all, query.cursor, limit, (page, nextCursor) => ({ collections: page, ...(nextCursor ? { nextCursor } : {}) }));
  }
  const page = await listIndexPage(tenantId, MEDIA_COLLECTION_TYPE, 'n', orgId, { ...(keysetCursor(query.cursor) ? { cursor: keysetCursor(query.cursor)! } : {}), limit });
  const got = await Promise.all(page.rows.map((r) => collections.get(r.id)));
  return {
    collections: got.filter((c): c is MediaCollection => !!c && c.tenantId === tenantId && c.orgId === orgId),
    ...(page.cursor ? { nextCursor: CURSOR_KEYSET + page.cursor } : {}),
  };
}

/** A page size: a whole number from 1 to {@link MAX_PAGE}, default 50. */
const pageLimit = (raw: number | undefined): number => Math.min(Math.max(Math.trunc(Number.isFinite(raw) ? (raw as number) : 50), 1), MAX_PAGE);
/** Cursors are tagged: `k.` a keyset cursor (the index), `f.` an offset (the fallback
 *  read of a tenant whose index is still building). A cursor of the other kind starts
 *  the walk over rather than being misread. */
const CURSOR_KEYSET = 'k.';
const CURSOR_FALLBACK = 'f.';
const keysetCursor = (raw: string | undefined): string | undefined => (raw?.startsWith(CURSOR_KEYSET) ? raw.slice(CURSOR_KEYSET.length) : undefined);
function offsetPage<R, P>(all: R[], cursor: string | undefined, limit: number, shape: (page: R[], nextCursor?: string) => P): P {
  const from = cursor?.startsWith(CURSOR_FALLBACK) ? Math.max(0, Number(cursor.slice(CURSOR_FALLBACK.length)) || 0) : 0;
  return shape(all.slice(from, from + limit), from + limit < all.length ? `${CURSOR_FALLBACK}${from + limit}` : undefined);
}

export async function getCollection(tenantId: string, orgId: string, collectionId: string): Promise<MediaCollection | null> {
  const c = await collections.get(collectionId);
  return c && c.tenantId === tenantId && c.orgId === orgId ? c : null;
}

/** Delete a collection, RE-HOMING its assets to uncategorized (never orphan the
 *  bytes). Returns the counts touched. */
export async function deleteCollection(tenantId: string, orgId: string, collectionId: string): Promise<{ rehomed: number } | null> {
  const c = await getCollection(tenantId, orgId, collectionId);
  if (!c) return null;
  // DELIBERATELY the authoritative full scan, not the tenant index (DEBT-2):
  // this read DRIVES WRITES (re-homing), and an index miss ("delayed, not
  // lost") would strand an asset pointing at a deleted collection forever.
  // Collection deletion is rare; completeness wins over speed here.
  const orphans = (await assets.list()).filter((a) => a.tenantId === tenantId && a.orgId === orgId && a.collectionId === collectionId);
  let rehomed = 0;
  for (const listed of orphans) {
    const result = await mutateAsset(tenantId, orgId, listed.assetId, (current) => {
      if (current.collectionId !== collectionId) return null;
      const next = { ...current, updatedAt: nowIso() };
      delete next.collectionId;
      return next;
    });
    if (result?.updated) rehomed += 1;
  }
  await collectionStore.delete(c);
  return { rehomed };
}

// ── Assets ──────────────────────────────────────────────────────────────────

/** #5928 ask 4 — a raster image's displayed pixel size, from `bytes` or the stored head.
 *  Best-effort: a failed read records no dimensions and never fails the create. The
 *  parser picks the format from the bytes' own signature; the type check only skips a
 *  storage read for what can never have dimensions (SVG is excluded by name). */
async function dimensionsOf(tenantId: string, contentType: string, storageRef: string, bytes?: Buffer): Promise<ImageDimensions | undefined> {
  if (!contentType.startsWith('image/') || contentType === 'image/svg+xml') return undefined;
  try {
    return imageDimensions(bytes ?? await mediaStorage.readHead(tenantId, storageRef, IMAGE_HEADER_PREFIX_BYTES));
  } catch (err) {
    log.warn('media_dimensions_read_failed', { error: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

export async function createAsset(input: {
  tenantId: string;
  orgId: string;
  collectionId?: string;
  name: string;
  contentType: string;
  sizeBytes: number;
  storageRef: string;
  serveToken: string;
  tags?: unknown;
  uploadedBy: string;
  /** Optional provenance (ADR 0229) — sanitized via `cleanLineage`. */
  lineage?: unknown;
  /** ADR 0352 P1 — sanitized via `cleanMarketing`. */
  marketing?: unknown;
  /** ADR 0352 P2 — sha256 hex of the stored bytes (computed in the route). */
  contentHash?: string;
  /** ADR 0945 D4 — SERVER-ONLY provenance from a generating path (sanitized by
   *  `cleanGrounding`). Never wire a request body or node arg to this. */
  grounding?: unknown;
  /** ADR 0958 D5 — SERVER-ONLY: the vendor intake accept. Never from a request body. */
  suppliedBy?: MediaSupplier;
  /** ADR 1051 D5 — SERVER-ONLY: the avatar render's attestation pointer. */
  likenessConsent?: MediaLikenessConsent;
  /** ADR 1211 D5.1 — the owning project, ALREADY validated by
   *  `resolveAssetOwnerSubject` at the door. The bytes must carry the same owner. */
  ownerSubject?: MediaOwnerSubject;
  /** #5928 ask 4 — the bytes (or a leading slice) when the caller already holds them, so
   *  the dimensions are read without a storage round trip. Absent: read from the stored
   *  bytes' head (`mediaStorage.readHead`), so EVERY create lane gets them. */
  bytes?: Buffer;
  /** ADR-1320 — SERVER-ONLY: hide it for `HELD_ASSET_MS`, or until `shareHeldAsset`. */
  held?: boolean;
}): Promise<MediaAsset> {
  // Capacity (count + bytes) is asserted in the route BEFORE bytes are stored —
  // see assertOrgCapacity — so no over-cap upload reaches here with orphaned bytes.
  // A supplied collectionId MUST belong to this org (else uncategorized).
  let collectionId: string | undefined;
  if (input.collectionId) {
    const c = await getCollection(input.tenantId, input.orgId, input.collectionId);
    if (!c) throw new OpenwopError('not_found', 'Collection not found in this org.', 404, { collectionId: input.collectionId });
    collectionId = c.collectionId;
  }
  const ts = nowIso();
  const dims = await dimensionsOf(input.tenantId, input.contentType, input.storageRef, input.bytes);
  const videoFacts = await measureVideo(input);
  const grounding = cleanGrounding(input.grounding);
  const cleaned = cleanLineage(input.lineage);
  // Grounding is provenance, not an AI claim: a deterministic composite of real
  // photos carries it too. `generatedBy` stays whatever the path stated.
  const supplied = input.suppliedBy ? cleanSupplier(input.suppliedBy) : undefined;
  const base = grounding ? { ...(cleaned ?? {}), grounding } : cleaned;
  const withSupplier = supplied ? { ...(base ?? {}), suppliedBy: supplied } : base;
  const consent = input.likenessConsent ? cleanLikenessConsent(input.likenessConsent) : undefined;
  const lineage = consent ? { ...(withSupplier ?? {}), likenessConsent: consent } : withSupplier;
  const marketing = cleanMarketing(input.marketing);
  const a: MediaAsset = {
    assetId: `masset:${randomUUID()}`,
    tenantId: input.tenantId,
    orgId: input.orgId,
    ...(collectionId ? { collectionId } : {}),
    name: cleanName(input.name, 'untitled'),
    contentType: input.contentType,
    sizeBytes: input.sizeBytes,
    storageRef: input.storageRef,
    serveToken: input.serveToken,
    tags: cleanTags(input.tags),
    uploadedBy: input.uploadedBy,
    usageCount: 0,
    ...(lineage ? { lineage } : {}),
    ...(marketing ? { marketing } : {}),
    ...(input.contentHash ? { contentHash: input.contentHash } : {}),
    ...(dims ? { width: dims.width, height: dims.height } : {}),
    ...(videoFacts ? { videoFacts } : {}),
    ...(input.ownerSubject ? { ownerSubject: { kind: 'project' as const, id: input.ownerSubject.id } } : {}),
    ...(input.held ? { heldUntil: new Date(Date.parse(ts) + HELD_ASSET_MS).toISOString() } : {}),
    createdAt: ts,
    updatedAt: ts,
  };
  await assetStore.put(a);
  // The index is a cache: a failed write must not fail a create whose row
  // already landed (getAssetByServeToken heals the miss).
  await tokenIndex.put({ key: tokenKey(a.tenantId, a.serveToken), tenantId: a.tenantId, assetId: a.assetId })
    .catch((err: unknown) => log.warn('media_token_index_write_failed', { assetId: a.assetId, error: err instanceof Error ? err.message : String(err) }));
  return a;
}

/** ADR 0945 D4 — the write-once rule for a dedup hit. A generating path whose
 *  bytes matched an existing row must not lose its provenance: the FIRST
 *  grounding write lands; an existing grounding is never replaced (only the
 *  fidelity service may later set `grounding.fidelity`). Returns the row as
 *  stored. */
export async function stampGroundingIfAbsent(existing: MediaAsset, grounding: unknown, opts: { ai: boolean } = { ai: true }): Promise<MediaAsset> {
  const g = cleanGrounding(grounding);
  const result = await mutateAsset(existing.tenantId, existing.orgId, existing.assetId, (current) => {
    const kept = current.lineage?.grounding ?? g;
    if (!kept || (current.lineage?.grounding && (!opts.ai || current.lineage.generatedBy === 'ai'))) return null;
    return { ...current, lineage: { ...(current.lineage ?? {}), ...(opts.ai ? { generatedBy: 'ai' as const } : {}), grounding: kept }, updatedAt: nowIso() };
  });
  if (!result) throw new OpenwopError('not_found', 'Asset not found in this org.', 404, { assetId: existing.assetId });
  return result.asset;
}

/** ADR 1051 D5 — stamp the attestation pointer on an asset that has none (the
 *  content-hash dedup branch reuses an existing asset). Write-once: an existing
 *  pointer is kept. */
export async function stampLikenessConsentIfAbsent(existing: MediaAsset, consent: MediaLikenessConsent): Promise<MediaAsset> {
  const c = cleanLikenessConsent(consent);
  const result = await mutateAsset(existing.tenantId, existing.orgId, existing.assetId, (current) => {
    if (!c || current.lineage?.likenessConsent) return null;
    return { ...current, lineage: { ...(current.lineage ?? {}), likenessConsent: c }, updatedAt: nowIso() };
  });
  if (!result) throw new OpenwopError('not_found', 'Asset not found in this org.', 404, { assetId: existing.assetId });
  return result.asset;
}

/** ADR 0958 P5 — the supplier of an accepted vendor file was erased. The asset
 *  stays in the library (the agency accepted it, with its rights); what goes is
 *  the person in it: the accepted `rightsNote` (it can carry their credit line)
 *  is replaced, and the asset's name is replaced while it is still the vendor's
 *  own file name. `suppliedBy` keeps its opaque ids, which resolve to nothing
 *  once the collaborator row is gone. Only an asset whose `suppliedBy.intakeId`
 *  is `intakeId` is touched. Returns whether the row changed. */
export async function eraseSupplierDetails(
  tenantId: string, orgId: string, assetId: string,
  input: { intakeId: string; rightsNote: string; vendorFileName: string; replacementName: string },
): Promise<boolean> {
  const result = await mutateAsset(tenantId, orgId, assetId, (current) => {
    if (current.lineage?.suppliedBy?.intakeId !== input.intakeId) return null;
    const rename = current.name === input.vendorFileName;
    if (!rename && current.lineage.rightsNote === input.rightsNote) return null;
    return {
      ...current,
      ...(rename ? { name: input.replacementName } : {}),
      lineage: { ...current.lineage, rightsNote: input.rightsNote },
      updatedAt: nowIso(),
    };
  });
  return result?.updated ?? false;
}

/** ADR 0945 D3/D4 — the ONLY writer of `grounding.fidelity`: the fidelity
 *  service stamps the latest verdict summary on the asset by CAS. Refuses an
 *  asset with no grounding (a verdict on it is still stored; nothing is
 *  stamped). Returns the updated row, or null when the asset is absent or
 *  ungrounded. */
export async function setGroundingFidelity(
  tenantId: string,
  orgId: string,
  assetId: string,
  fidelity: { verdictId: string; outcome: 'pass' | 'fail' | 'needs_review'; rulesetVersion: string },
): Promise<MediaAsset | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const a = await getAsset(tenantId, orgId, assetId);
    const g = a?.lineage?.grounding;
    if (!a || !g) return null;
    const next: MediaAsset = { ...a, lineage: { ...a.lineage, grounding: { ...g, fidelity } }, updatedAt: nowIso() };
    if (await assetStore.compareAndSwap(a, next)) return next;
  }
  throw new OpenwopError('internal_error', 'The asset changed while its fidelity verdict was being recorded — retry.', 409, { assetId });
}

/** The edit-family ops: the output's pixels derive from an input image. */
const EDIT_OPS = new Set(['edit', 'inpaint', 'background-remove', 'upscale']);
/** Recorded when a provider ran its own default model (the request named none). */
export const PROVIDER_DEFAULT_MODEL = 'provider-default';

/**
 * ADR 0945 D4 — build the grounding facet for bytes being promoted into the
 * library. The HOST record (`aiOrigin`, stamped by the AI providers adapter when
 * it minted the bytes) wins; a caller's `lineage.generatedBy:'ai'` claim with no
 * host record still gets a `none` facet, with whatever it named. Bytes that are
 * neither yield undefined (a plain upload has no provenance to stamp).
 *
 * `source` pins the input asset when the caller KNOWS it (the derive routes);
 * otherwise an edit op's input hash is matched against this org's library.
 * `runId`/`nodeId` are stamped only when the origin's run IS the caller's run
 * (a route's synthetic adapter run id is not a run anyone can open).
 */
/** ADR 0945 P2 — "are these bytes one of this product's photos?", answered by
 *  the catalog's owner (commerce registers it; media cannot import commerce,
 *  which imports media). Absent ⇒ a product hint is never honoured. */
export type ProductSourceVerifier = (tenantId: string, orgId: string, productId: string, sourceSha256: string) => Promise<boolean>;
let productSourceVerifier: ProductSourceVerifier | null = null;
export function registerProductSourceVerifier(fn: ProductSourceVerifier): void { productSourceVerifier = fn; }
/** The registered catalog check (false when none is registered or it fails). */
export async function isVerifiedProductSource(tenantId: string, orgId: string, productId: string, sourceSha256: string): Promise<boolean> {
  return productSourceVerifier ? productSourceVerifier(tenantId, orgId, productId, sourceSha256).catch(() => false) : false;
}

export async function groundingForGenerated(
  tenantId: string,
  orgId: string,
  origin: { provider: string; model?: string; op: string; runId?: string; nodeId?: string; promptHash?: string; inputSha256?: string } | undefined,
  opts: { claimedLineage?: unknown; runId?: string; source?: { asset: MediaAsset; sha256: string }; productHint?: string } = {},
): Promise<MediaGrounding | undefined> {
  const claimed = cleanLineage(opts.claimedLineage);
  if (!origin && claimed?.generatedBy !== 'ai') return undefined;
  const op = origin?.op ?? claimed?.op ?? 'generate';
  let source = opts.source;
  if (!source && origin?.inputSha256) {
    const [hit] = await orgAssetsByHash(tenantId, orgId, origin.inputSha256);
    if (hit) source = { asset: hit, sha256: origin.inputSha256 };
  }
  // A caller's product hint binds only when the catalog confirms the source
  // bytes are that product's photo (a write-once stamp must not carry a claim).
  const hint = cleanProductId(opts.productHint);
  const hinted = hint && source && productSourceVerifier
    ? await productSourceVerifier(tenantId, orgId, hint, source.sha256).catch(() => false)
    : false;
  const productId = hinted ? hint : source?.asset.marketing?.productId;
  const runStamp = origin
    ? (origin.runId && origin.runId === opts.runId ? { runId: origin.runId, ...(origin.nodeId ? { nodeId: origin.nodeId } : {}) } : {})
    : (opts.runId ? { runId: opts.runId } : {});
  return cleanGrounding({
    mode: EDIT_OPS.has(op) ? 'edit' : 'none',
    ...(productId ? { productId } : {}),
    sources: source ? [{ assetId: source.asset.assetId, sha256: source.sha256 }] : [],
    ...(origin?.promptHash ? { promptHash: origin.promptHash } : claimed?.prompt && !origin ? { promptHash: promptHashOf(claimed.prompt) } : {}),
    provider: origin?.provider ?? claimed?.provider ?? 'unknown',
    model: origin?.model ?? claimed?.model ?? PROVIDER_DEFAULT_MODEL,
    op,
    ...runStamp,
  });
}

/** ADR 0945 D1 — resolve a serve token to its library asset IN this org.
 *  Point lookup through the token index; a miss heals from the bounded tenant
 *  slice. A token of another org or tenant, an unknown token and a stale index
 *  row all read as null (no existence leak). */
export async function getAssetByServeToken(tenantId: string, orgId: string, token: string): Promise<MediaAsset | null> {
  const a = await getAssetByServeTokenForTenant(tenantId, token);
  return a && a.orgId === orgId ? a : null;
}

/** ADR 0945 P3 — the tenant-scoped form (no org argument), for the publish
 *  edge: an ad's media reference may be a bare serve token, and the gate must
 *  find the asset (and then read the verdict in the asset's OWN org) or it can
 *  be bypassed. Tenant-isolated; never returns another tenant's asset. */
export async function getAssetByServeTokenForTenant(tenantId: string, token: string): Promise<MediaAsset | null> {
  if (!token) return null;
  const key = tokenKey(tenantId, token);
  const idx = await tokenIndex.get(key);
  if (idx && idx.tenantId === tenantId) {
    const a = await assets.get(idx.assetId);
    if (a && a.tenantId === tenantId && a.serveToken === token) return isHeld(a) ? null : a;
    await tokenIndex.delete(key).catch(() => undefined); // stale row — heal below
  }
  const hit = (await assets.listForTenantIndexed(tenantId)).find((a) => a.tenantId === tenantId && a.serveToken === token);
  if (!hit) return null;
  await tokenIndex.put({ key, tenantId, assetId: hit.assetId }).catch(() => undefined);
  return isHeld(hit) ? null : hit;
}

/** Does `token` serve a held asset? Index only, like the two reads below. */
async function isHeldToken(tenantId: string, token: string): Promise<boolean> {
  const idx = await tokenIndex.get(tokenKey(tenantId, token));
  if (!idx || idx.tenantId !== tenantId) return false;
  const a = await assets.get(idx.assetId);
  return !!a && a.tenantId === tenantId && a.serveToken === token && isHeld(a);
}

/** ADR-1320 — refuse a NEW use of a held asset's serve token; the answer is the one for a file that
 *  does not exist. `kept`: what the record already shows, and what the caller itself holds. */
export async function assertNotHeld(tenantId: string, tokens: Iterable<string>, kept: Iterable<string>): Promise<void> {
  const before = new Set(kept);
  for (const token of new Set(tokens)) {
    if (!before.has(token) && (await isHeldToken(tenantId, token))) throw new OpenwopError('not_found', 'Media asset not found.', 404, {});
  }
}

/** ADR 1122 P1c — the org that owns a library asset served by `token`: the index
 *  ONLY, never the tenant-slice heal above. On the asset serve path most tokens are
 *  not library assets, and the heal would scan the tenant's library on every read of
 *  one. Rows that predate the index are filled by `backfillServeTokenIndexStep`. */
export async function orgOfServeTokenIndexed(tenantId: string, token: string): Promise<string | undefined> {
  if (!token) return undefined;
  const idx = await tokenIndex.get(tokenKey(tenantId, token));
  if (!idx || idx.tenantId !== tenantId) return undefined;
  const a = await assets.get(idx.assetId);
  return a && a.tenantId === tenantId && a.serveToken === token ? a.orgId : undefined;
}

/** ADR 1211 D6 — the owner (org and project) of the library asset served by `token`:
 *  the same index-only point read as `orgOfServeTokenIndexed`. */
export async function ownerOfServeTokenIndexed(tenantId: string, token: string): Promise<{ orgId: string; ownerSubject?: MediaOwnerSubject } | undefined> {
  if (!token) return undefined;
  const idx = await tokenIndex.get(tokenKey(tenantId, token));
  if (!idx || idx.tenantId !== tenantId) return undefined;
  const a = await assets.get(idx.assetId);
  if (!a || a.tenantId !== tenantId || a.serveToken !== token) return undefined;
  return { orgId: a.orgId, ...(a.ownerSubject ? { ownerSubject: { kind: 'project' as const, id: a.ownerSubject.id } } : {}) };
}

/** ADR 1122 P1c — one bounded step of filling the serve-token index for library rows
 *  written before it existed. Pages the `media:asset` rows by key; the shape guard
 *  skips the legacy byte rows that share the prefix. `next` absent = complete. */
export async function backfillServeTokenIndexStep(cursor: string | undefined, limit = 200): Promise<{ next?: string }> {
  const storage = hostExtStorage();
  const prefix = 'hostext:media:asset:';
  const rows = storage.kvListPage
    ? await storage.kvListPage(prefix, { ...(cursor ? { after: cursor } : {}), limit })
    : (await storage.kvList(prefix)).filter((r) => !cursor || r.key > cursor).slice(0, limit);
  for (const { value } of rows) {
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { continue; }
    const a = isLibraryAsset(parsed);
    if (!a || !a.serveToken) continue;
    const key = tokenKey(a.tenantId, a.serveToken);
    if (!(await tokenIndex.get(key))) await tokenIndex.put({ key, tenantId: a.tenantId, assetId: a.assetId });
  }
  const last = rows[rows.length - 1]?.key;
  return rows.length >= limit && last ? { next: last } : {};
}

/** ADR 0352 P2 — deterministic filename→tags: strip the extension, split on
 *  `_`/`-`/space, keep 2–24-char alphanumeric-ish tokens (≤6). The spec's
 *  `product_angle_persona.ext` convention seeds searchable tags on bulk upload. */
export function parseFilenameTags(filename: string): string[] {
  const stem = filename.replace(/\.[a-z0-9]{1,8}$/i, '');
  return stem.split(/[_\-\s]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length >= 2 && t.length <= 24 && /^[a-z0-9][a-z0-9.]*$/.test(t))
    .slice(0, 6);
}

/** ADR 0352 P2 — dedup lookup: an asset with these exact bytes IN THE SAME
 *  collection context (same collection, or both uncategorized). Same bytes
 *  aimed at a DIFFERENT collection are a deliberate organizational copy, not a
 *  duplicate — swallowing them would silently discard the caller's intent
 *  (review finding). Bounded (tenant, org) slice via the tenant index (DEBT-2). */
export async function findAssetByContentHash(tenantId: string, orgId: string, contentHash: string, collectionId?: string, ownerSubject?: MediaOwnerSubject): Promise<MediaAsset | null> {
  const orgAssets = await orgAssetsByHash(tenantId, orgId, contentHash); // #5928 — the `h` slice
  // ADR 1211 D5.1 — a hit owned by a different project (or by none, when one is
  // asked for) never merges: that would widen or narrow someone else's asset, and
  // the dedup answer would hand back a row the caller may not read.
  return orgAssets.find((a) => a.contentHash === contentHash && (a.collectionId ?? '') === (collectionId ?? '') && a.ownerSubject?.id === ownerSubject?.id) ?? null;
}

/**
 * ADR 1211 D5.1 — validate an asset owner from a request or a node: the same
 * checks as Documents' `resolveOwnerSubject`, narrowed to `project`.
 *  - not `{kind:'project', id: non-empty string}`: 400 `validation_error`;
 *  - the project is not in `orgId` (or does not exist): 404 "Owning project not
 *    found in this organization." (no existence leak);
 *  - `caller` cannot write the project (`subjectWriteAllowed`): the same 404.
 * `null`/`undefined` is "no project". A caller with `preAuthorized` (an actorless
 * run, ADR 0832) skips the write check; the project must still be in the org.
 */
export async function resolveAssetOwnerSubject(tenantId: string, orgId: string, value: unknown, caller: SubjectCaller): Promise<MediaOwnerSubject | undefined> {
  if (value == null) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof value !== 'object' || Array.isArray(value) || raw.kind !== 'project' || typeof raw.id !== 'string' || raw.id.trim().length === 0) {
    throw new OpenwopError('validation_error', '`ownerSubject` MUST be `{kind: "project", id}`.', 400, { field: 'ownerSubject' });
  }
  const subject: MediaOwnerSubject = { kind: 'project', id: raw.id };
  const notFound = (): OpenwopError => new OpenwopError('not_found', 'Owning project not found in this organization.', 404, {});
  if ((await resolveSubjectOrg(tenantId, subject)) !== orgId) throw notFound();
  if (!(await subjectWriteAllowed(tenantId, subject, caller))) throw notFound();
  return subject;
}

/**
 * ADR 1211 D5.1 — a per-request filter for library reads: may `subject` read this
 * asset's project? Rows with no `ownerSubject` pass (the org gate at the door
 * decided). The rule is `assetProjectReader`, the serve route's own, so a URL never
 * leaks through a list the serve route would refuse.
 */
export function assetReadFilter(tenantId: string, subject: string | undefined): (a: Pick<MediaAsset, 'ownerSubject'>) => Promise<boolean> {
  const reads = assetProjectReader(tenantId, subject);
  return (a) => (a.ownerSubject ? reads(a.ownerSubject.id) : Promise.resolve(true));
}

/**
 * ADR 1211 D5.1 — one asset by id, for a READER. The ONE lookup a feature uses when
 * the id came from a person, a brief, a campaign or a run: `null` when the asset is not
 * in this org OR `subject` may not read its project, so the two look the same.
 * `subject` is the request's caller or the run's acting user; `undefined` (a public
 * page, a run with no person) reads everything except a private project's files.
 * `getAsset` is the org check alone: it is for the media service and for bookkeeping
 * that shows nobody the row (`adr1211-p0-writer-owners.test.ts` pins who may call it).
 */
export async function readAssetAs(tenantId: string, orgId: string, assetId: string, subject: string | undefined): Promise<MediaAsset | null> {
  const a = await getAsset(tenantId, orgId, assetId);
  return a && (await assetReadFilter(tenantId, subject)(a)) ? a : null;
}

/**
 * ADR 1099 D11 — `readAssetAs` for an outside collaborator, who has no account here: a
 * file of the org that belongs to the granted resource itself, or one that needs no
 * person to read. Another private project's file is `null`, like a missing one.
 */
export async function readAssetForGrant(tenantId: string, orgId: string, assetId: string, granted: { kind: string; id: string }): Promise<MediaAsset | null> {
  const a = await getAsset(tenantId, orgId, assetId);
  if (a?.ownerSubject?.kind === granted.kind && a.ownerSubject.id === granted.id) return a;
  return readAssetAs(tenantId, orgId, assetId, undefined);
}

/** What to say when `readAssetAs` answered `null`. A run with no person is told so. That
 *  is decided from the missing person alone, so it never says a private file exists. */
export function unreadableMessage(message: string, subject: string | undefined): string {
  return subject === undefined ? `${message} This run has no person, so it cannot open images from private projects.` : message;
}

/**
 * ADR 1211 D5.1 — `readAssetAs` for a feature that holds a file's serve token, not its id:
 * the bytes row, or `null` when it is missing, another tenant's, another organization's, or
 * in a project `subject` may not read. A file the workspace itself owns reads in every
 * organization, as the serve route has it, and so does the app's own published logo. A row
 * written before ADR 1211 names no owner, so the library's own record of the token decides,
 * and the answer carries that owner: what is made from the file must keep its project.
 */
export async function readTokenAs(tenantId: string, orgId: string, token: string, subject: string | undefined): Promise<Awaited<ReturnType<typeof resolveMediaAsset>>> {
  const e = await resolveMediaAsset(token);
  if (e?.tenantId === HOST_BRAND_TENANT) return e;
  if (!e || e.tenantId !== tenantId || (await isHeldToken(tenantId, token))) return null;
  const owner = e.orgId ? { orgId: e.orgId, ...(e.ownerSubject ? { ownerSubject: e.ownerSubject } : {}) } : await ownerOfServeTokenIndexed(tenantId, token);
  if (!owner) return e; // no owner is recorded anywhere: the tenant decided
  if (owner.orgId !== tenantId && owner.orgId !== orgId) return null;
  return (await assetReadFilter(tenantId, subject)(owner)) ? { ...e, ...owner } : null;
}

/**
 * ADR 1211 D5.1 — refuse a NEW pick of a file `subject` may not open. Showing a file on a
 * page, a product or an episode hands it to that thing's readers (a published one, to
 * everyone), so the person choosing it must be able to read it. `kept` is what the record
 * already holds: that choice was made before, and saving something else must not undo it.
 * A token that names no stored file is left to the caller's own rules.
 */
export async function assertReadablePicks(tenantId: string, orgId: string, picks: Iterable<string>, kept: Iterable<string>, subject: string | undefined): Promise<void> {
  const before = new Set(kept);
  for (const token of new Set(picks)) {
    if (before.has(token) || (await readTokenAs(tenantId, orgId, token, subject)) || !(await resolveMediaAsset(token))) continue;
    throw new OpenwopError('not_found', 'Media asset not found.', 404, {});
  }
}

/**
 * ADR 1211 D5.1 — the project a file MADE FROM `sources` belongs to, so a copy, an edit
 * or a composite never widens who can open what it was made from. `sources` were read
 * through `readAssetAs` for the same `subject`.
 *  - no source has a project: none;
 *  - one project: that project, with the write check a new file in it always takes (a run
 *    with nobody behind it skips it, as in `createAssetFromServeUrl`, and so does one a
 *    person only approved: pass `undefined` for both; `runFileMaker` tells which);
 *  - several projects: the one private one, or none when all are open
 *    (the file then stays open, even if one of them becomes private later). Two private
 *    projects are refused, because no single owner keeps both promises.
 * A deleted project owns nothing new.
 */
export async function ownerOfDerived(tenantId: string, orgId: string, sources: ReadonlyArray<Pick<MediaAsset, 'ownerSubject'>>, subject: string | undefined): Promise<MediaOwnerSubject | undefined> {
  const live = new Map<string, MediaOwnerSubject>();
  for (const { ownerSubject: o } of sources) {
    if (o && !live.has(o.id) && (await resolveSubjectOrg(tenantId, o)) !== null) live.set(o.id, o);
  }
  let owners = [...live.values()];
  if (owners.length > 1) {
    const privates = await privateProjectIds(tenantId);
    owners = owners.filter((o) => privates === null || privates.has(o.id)); // unknown counts as private
    if (owners.length > 1) {
      throw new OpenwopError('validation_error', 'These images belong to different private projects, so they cannot be combined. Use images from one project.', 422, { reason: 'mixed_private_projects' });
    }
  }
  return resolveAssetOwnerSubject(tenantId, orgId, owners[0], subject === undefined ? PREAUTHORIZED_CALLER : { subject });
}

/** Keep the rows `keep` admits, in order. */
export async function filterReadableAssets<T extends Pick<MediaAsset, 'ownerSubject'>>(rows: T[], keep: (a: T) => Promise<boolean>): Promise<T[]> {
  const verdicts = await Promise.all(rows.map((a) => keep(a)));
  return rows.filter((_, i) => verdicts[i]);
}

/**
 * ADR 1211 D5.1 — change (or clear, `null`) an asset's owning project. The route
 * has checked `workspace:write` in the org; this checks `subjectWriteAllowed` on
 * the new project and on the old one (an old project that no longer exists does
 * not block: that is how a deleted project's assets are recovered, as
 * `canWriteDocument` does), commits the library row, THEN re-stamps the byte row.
 * A failed byte re-stamp is logged and left to the P2 backfill's library repair.
 * Returns null when the asset is not in this org.
 */
export async function setAssetOwnerSubject(tenantId: string, orgId: string, assetId: string, value: unknown, caller: SubjectCaller): Promise<MediaAsset | null> {
  const current = await getAsset(tenantId, orgId, assetId);
  if (!current) return null;
  const next = value === null ? undefined : await resolveAssetOwnerSubject(tenantId, orgId, value, caller);
  if (current.ownerSubject && current.ownerSubject.id !== next?.id) {
    const old = current.ownerSubject;
    const oldExists = (await resolveSubjectOrg(tenantId, old)) !== null;
    if (oldExists && !(await subjectWriteAllowed(tenantId, old, caller))) {
      throw new OpenwopError('not_found', 'Asset not found.', 404, { assetId });
    }
  }
  const result = await mutateAsset(tenantId, orgId, assetId, (a) => {
    if (a.ownerSubject?.id === next?.id) return null;
    const { ownerSubject: _old, ...rest } = a;
    void _old;
    return { ...rest, ...(next ? { ownerSubject: next } : {}), updatedAt: nowIso() };
  });
  if (!result) return null;
  try {
    await setMediaAssetOwner(tenantId, result.asset.serveToken, { orgId, ...(next ? { ownerSubject: next } : {}) }, 'any');
  } catch (err) {
    log.error('media_owner_restamp_failed', { tenantId, assetId, error: err instanceof Error ? err.message : String(err), note: 'the library row is right; the backfill repairs the byte row (ADR 1211 D5.1)' });
  }
  return result.asset;
}

/** MEDIA-CODE-5 / CS-DATA-8 — a dedup hit must not silently discard the
 *  caller's metadata: union the NEW tags in and fill the marketing-facet fields
 *  the existing row lacks (existing values always win; the existing name
 *  stays). No-op put avoided when nothing new arrived. Returns the (possibly
 *  updated) row. */
export async function mergeAssetMetadataOnDedup(
  existing: MediaAsset,
  incoming: { tags?: unknown; marketing?: unknown },
): Promise<MediaAsset> {
  const result = await mutateAsset(existing.tenantId, existing.orgId, existing.assetId, (current) => {
    const mergedTags = [...current.tags];
    for (const t of cleanTags(incoming.tags)) {
      if (!mergedTags.includes(t) && mergedTags.length < MAX.tags) mergedTags.push(t);
    }
    const incomingMkt = cleanMarketing(incoming.marketing);
    const mergedMkt: MediaMarketing = { ...(incomingMkt ?? {}), ...(current.marketing ?? {}) };
    const tagsChanged = mergedTags.length !== current.tags.length;
    // Existing facet values always win, so a change is exactly "a key was added".
    const mktChanged = Object.keys(mergedMkt).length !== Object.keys(current.marketing ?? {}).length;
    if (!tagsChanged && !mktChanged) return null;
    const next: MediaAsset = {
      ...current,
      tags: mergedTags,
      ...(Object.keys(mergedMkt).length > 0 ? { marketing: mergedMkt } : {}),
      updatedAt: nowIso(),
    };
    return next;
  });
  if (!result) throw new OpenwopError('not_found', 'Asset not found in this org.', 404, { assetId: existing.assetId });
  return result.asset;
}

/** All assets in a tenant, ACROSS orgs — for the cross-source artifact Library (ADR 0083).
 *  Access is enforced PER-ORG by the caller (artifactProjection.listArtifacts).
 *  NOTE: the `media:asset` collection name is ALSO used by the host byte-store
 *  (`inMemorySurfaces._mediaAssets`, token-keyed raw bytes) — a pre-existing namespace
 *  overlap. `listAssets(tenant,org)` is shielded by its org filter; this tenant-wide scan is
 *  not, so we filter to real library assets (those carrying an `assetId` + `orgId`); the
 *  byte-store rows have neither (the collection's validator now also enforces
 *  this at the persistence boundary; the filter stays as belt-and-braces). */
export async function listAssetsForTenant(tenantId: string): Promise<MediaAsset[]> {
  return (await assets.listForTenantIndexed(tenantId)).filter((a) => a.tenantId === tenantId && typeof a.assetId === 'string' && typeof a.orgId === 'string' && !isHeld(a));
}

export interface AssetFilter { collectionId?: string; q?: string; tag?: string }

function assetFilter(filter: AssetFilter): (a: MediaAsset) => boolean {
  const q = filter.q?.trim().toLowerCase();
  const tag = filter.tag?.trim().toLowerCase();
  const collectionMatch = (a: MediaAsset): boolean => {
    if (filter.collectionId === undefined) return true;
    if (filter.collectionId === UNCATEGORIZED) return a.collectionId === undefined; // server-side uncategorized
    return a.collectionId === filter.collectionId;
  };
  return (a) => !isHeld(a) && collectionMatch(a) && (!q || a.name.toLowerCase().includes(q)) && (!tag || a.tags.includes(tag));
}

/** The org slice a filter reads: one collection's (`col`), else every asset's (`at`). */
const sliceOf = (filter: AssetFilter): [string, string[]] => (filter.collectionId === undefined
  ? ['at', []]
  : ['col', [filter.collectionId === UNCATEGORIZED ? NO_COLLECTION_SEG : filter.collectionId]]);

/** Every matching asset of the org, newest first — the unpaged read existing callers
 *  rely on. #5928: walks the org's (or collection's) index slice, not the tenant's. */
export async function listAssets(tenantId: string, orgId: string, filter: AssetFilter = {}): Promise<MediaAsset[]> {
  const keep = assetFilter(filter);
  if (!(await ensureMediaIndex(tenantId))) return (await assetsForOrg(tenantId, orgId)).filter(keep);
  const [family, segments] = sliceOf(filter);
  const out: MediaAsset[] = [];
  for await (const a of iterateAssetSlice(tenantId, orgId, family, segments)) if (keep(a)) out.push(a);
  return out;
}

export interface AssetPage {
  assets: MediaAsset[];
  /** Absent when the slice is exhausted. Opaque. */
  nextCursor?: string;
  /** The slice's size (the org, or the collection), on a read without `q`/`tag`. Left out
   *  by `listReadablePage` for a reader the slice hides something from. */
  total?: number;
}

export type AssetPageQuery = AssetFilter & { limit?: number; cursor?: string | undefined };

/** A filtered page reads at most this many rows per requested row before it returns
 *  what it has (with a cursor), so a rare `q` never walks a 10,000-asset org at once. */
const SCAN_BUDGET_FACTOR = 8;

/**
 * #5928 — one page of the org's assets (or one collection's), newest first, KEYSET-paged
 * on the index: the cursor is the key of the last row CONSUMED, so a page that stops
 * part-way through a read skips nothing, and an insert or delete between pages never
 * repeats or skips a row that stayed (a new upload sorts before every cursor). `q`/`tag`
 * are decided on the full row within a scan budget; a page may then come back short,
 * or empty, with a cursor to continue.
 *
 * `reads` (ADR 1211 D5.1) is the reader's filter. A row it refuses is passed over before
 * anything is decided from it: it is not matched, not counted against the budget, and never
 * named by the cursor. So `q`, `tag` and the page breaks answer the same whatever a hidden
 * file is called. A page that ended full always has a cursor, and the one after the last
 * visible file is empty, hidden rows or not. A walk over hidden rows ends with the slice (`OPENWOP_MEDIA_ORG_MAX_ASSETS`).
 */
export async function listAssetsPage(tenantId: string, orgId: string, query: AssetPageQuery = {}, reads?: (a: MediaAsset) => Promise<boolean>): Promise<AssetPage> {
  const limit = pageLimit(query.limit);
  const keep = assetFilter(query);
  const filtered = !!(query.q?.trim() || query.tag?.trim());
  if (!(await ensureMediaIndex(tenantId))) {
    const rows = await assetsForOrg(tenantId, orgId);
    const all = (reads ? await filterReadableAssets(rows, reads) : rows).filter(keep).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.assetId.localeCompare(b.assetId));
    return offsetPage(all, query.cursor, limit, (page, nextCursor) => ({ assets: page, ...(nextCursor ? { nextCursor } : {}), ...(!filtered ? { total: all.length } : {}) }));
  }
  const [family, segments] = sliceOf(query);
  const budget = filtered ? limit * SCAN_BUDGET_FACTOR : Number.POSITIVE_INFINITY;
  const out: MediaAsset[] = [];
  let cursor = keysetCursor(query.cursor);
  let seen = 0;
  let next: string | undefined;
  for (;;) {
    // With a reader the rows to pass over are unknown, so read ahead rather than one by one.
    const want = filtered || reads ? Math.min(MAX_PAGE, Math.max(limit - out.length, 50)) : limit - out.length;
    const page = await listIndexPage(tenantId, MEDIA_ASSET_TYPE, family, orgId, { segments, ...(cursor ? { cursor } : {}), limit: want });
    const byId = new Map((await getAssetsById(tenantId, orgId, page.rows.map((r) => r.id))).map((a) => [a.assetId, a]));
    let stopped = false;
    for (const [i, row] of page.rows.entries()) {
      const a = byId.get(row.id); // a stale marker (row gone) is skipped, like a corrupt row
      if (reads && !(a && (await reads(a)))) continue; // hidden, or gone and so unknown
      if (a && isHeld(a)) continue; // ADR-1320 — passed over too; `total` counts it for the moment it is held
      seen += 1;
      cursor = row.cursor;
      if (a && keep(a)) out.push(a);
      if (out.length >= limit || seen >= budget) {
        // The slice's very last row ends it: no cursor, so a caller never pages into nothing.
        // With a reader it keeps one: a missing cursor would say no hidden row follows.
        next = !reads && i === page.rows.length - 1 && !page.cursor ? undefined : cursor;
        stopped = true;
        break;
      }
    }
    if (stopped) break;
    if (!page.cursor) { next = undefined; break; } // slice exhausted
    cursor = page.cursor;
  }
  let total: number | undefined;
  if (!filtered) {
    total = query.collectionId === undefined
      ? (await indexedTotals(tenantId, MEDIA_ASSET_TYPE, orgId)).count
      : await indexedFamilyCount(tenantId, MEDIA_ASSET_TYPE, 'col', orgId, segments);
  }
  return { assets: out, ...(next ? { nextCursor: CURSOR_KEYSET + next } : {}), ...(total !== undefined ? { total } : {}) };
}

/**
 * ADR 1211 D5.1 — a page as `subject` may see it: the one paged read a route or tool uses.
 * The filter runs while the page is filled, never on a page already cut: that would leave
 * holes and cursors that count and name the hidden files. `total` counts every row of the
 * slice, so someone who cannot open one of the organization's private projects gets none.
 */
export async function listReadablePage(tenantId: string, orgId: string, query: AssetPageQuery, subject: string | undefined): Promise<AssetPage> {
  const { total, ...page } = await listAssetsPage(tenantId, orgId, query, assetReadFilter(tenantId, subject));
  if (total === undefined || !(await opensEveryProject(tenantId, orgId, subject))) return page;
  return { ...page, total };
}

async function opensEveryProject(tenantId: string, orgId: string, subject: string | undefined): Promise<boolean> {
  const privates = await privateProjectIds(tenantId);
  if (privates === null) return false; // unknown: every project may be private
  const reads = assetProjectReader(tenantId, subject);
  const open = await Promise.all([...privates].map(async (id) => (await resolveSubjectOrg(tenantId, { kind: 'project', id })) !== orgId || reads(id)));
  return open.every(Boolean);
}

export async function getAsset(tenantId: string, orgId: string, assetId: string): Promise<MediaAsset | null> {
  const a = await storedAsset(tenantId, orgId, assetId);
  return a && !isHeld(a) ? a : null;
}

/** `getAsset`, held assets included: for the media service's own bookkeeping. */
async function storedAsset(tenantId: string, orgId: string, assetId: string): Promise<MediaAsset | null> {
  const a = await assets.get(assetId);
  return a && a.tenantId === tenantId && a.orgId === orgId ? a : null;
}

/** Existing-row mutations share one cross-instance CAS boundary (ADR 0945).
 * Recompute from each fresh row, preserving concurrent provenance and edits.
 * A disappeared row stays absent; exhaustion is never reported as success. */
async function mutateAsset(
  tenantId: string, orgId: string, assetId: string,
  change: (current: MediaAsset) => MediaAsset | null | Promise<MediaAsset | null>,
  read = getAsset,
): Promise<{ asset: MediaAsset; updated: boolean } | null> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const current = await read(tenantId, orgId, assetId);
    if (!current) return null;
    const next = await change(current);
    if (!next) return { asset: current, updated: false };
    if (await assetStore.compareAndSwap(current, next)) return { asset: next, updated: true };
  }
  throw new OpenwopError('conflict', 'The asset changed concurrently; retry the operation.', 409, { assetId });
}

/** Tenant-scoped point lookup (ADR 0069) — resolves an asset by id without the
 *  caller knowing its org; the artifact workbench derives org FROM the record
 *  then authorizes against it. Tenant-isolated; never returns a foreign tenant's
 *  asset. */
export async function getAssetByIdForTenant(tenantId: string, assetId: string): Promise<MediaAsset | null> {
  const a = await assets.get(assetId);
  return a && a.tenantId === tenantId && !isHeld(a) ? a : null;
}

/** ADR-1320 — a held asset stays: show it, and let it be found by its bytes (`findAssetByContentHash`).
 *  Its maker creates it without a hash, so nothing relies on it before this. */
export async function shareHeldAsset(tenantId: string, orgId: string, assetId: string, contentHash: string): Promise<void> {
  await mutateAsset(tenantId, orgId, assetId, ({ heldUntil: _over, ...a }) => ({ ...a, contentHash: a.contentHash ?? contentHash }), storedAsset);
}

/** ADR-1320 — remove an asset its maker does not need. Only while it is still held, with a minute to
 *  spare: until then nothing can have used it. Later somebody may have, so it stays. */
export async function dropHeldAsset(tenantId: string, orgId: string, assetId: string): Promise<boolean> {
  const a = await storedAsset(tenantId, orgId, assetId);
  return !!a && isHeld(a, Date.now() + 60_000) && removeAsset(a);
}

export async function updateAsset(
  tenantId: string,
  orgId: string,
  assetId: string,
  patch: { name?: string; tags?: unknown; collectionId?: string | null; lineage?: unknown; marketing?: unknown; renditions?: unknown; altText?: string | null; altTextSource?: unknown },
): Promise<MediaAsset | null> {
  const result = await mutateAsset(tenantId, orgId, assetId, async (a) => {
    const next: MediaAsset = { ...a, updatedAt: nowIso() };
    if (patch.name !== undefined) next.name = cleanName(patch.name, a.name);
    if (patch.tags !== undefined) next.tags = cleanTags(patch.tags);
    if (patch.lineage !== undefined) {
      // ADR 0229: same sanitizer as create; `lineage: null` (or an all-invalid
      // object) clears the record — additive + reversible, never partial-merged.
      // ADR 0945 D4 — WRITE-ONCE: a patch (even `lineage: null`) can neither
      // set, change nor clear `grounding`, and cannot strip `generatedBy:'ai'`
      // from a grounded AI asset (that would launder it past the publish gate).
      // ADR 0958 D5 — `suppliedBy` is write-once the same way: the supplier of
      // accepted vendor bytes survives every patch.
      const lineage = cleanLineage(patch.lineage);
      const kept = a.lineage?.grounding;
      const supplier = a.lineage?.suppliedBy;
      // ADR 1051 D5 — the likeness attestation pointer survives every patch too.
      const consent = a.lineage?.likenessConsent;
      const wasAi = a.lineage?.generatedBy === 'ai';
      if (kept || wasAi || supplier || consent || lineage) {
        next.lineage = { ...(lineage ?? {}), ...(wasAi ? { generatedBy: 'ai' as const } : {}), ...(kept ? { grounding: kept } : {}), ...(supplier ? { suppliedBy: supplier } : {}), ...(consent ? { likenessConsent: consent } : {}) };
      } else delete next.lineage;
    }
    if (patch.marketing !== undefined) {
      // ADR 0352 P1 — same replace-or-clear semantics as lineage.
      const marketing = cleanMarketing(patch.marketing);
      if (marketing) next.marketing = marketing;
      else delete next.marketing;
    }
    if (patch.renditions !== undefined) {
      // ADR 0352 P5 — replace-or-clear.
      const renditions = cleanRenditions(patch.renditions);
      if (renditions) next.renditions = renditions;
      else delete next.renditions;
    }
    if (patch.altText !== undefined || patch.altTextSource !== undefined) {
      // ADR 0363 P1 — alt text + provenance. `altText: null` clears both fields.
      // Otherwise the source drives validation: `decorative` ⇒ empty alt is valid
      // (renders alt=""); `human`/`ai` ⇒ a non-empty ≤250-char description.
      if (patch.altText === null) {
        delete next.altText;
        delete next.altTextSource;
      } else {
        if (!a.contentType.startsWith('image/')) {
          throw new OpenwopError('validation_error', 'Alt text applies only to image assets.', 422, { contentType: a.contentType });
        }
        // Provenance: an explicit source wins; otherwise supplying `altText` marks a
        // human edit (never inherit a stale `ai` provenance), and a bare source-only
        // change keeps the current source.
        const source: MediaAltTextSource =
          patch.altTextSource !== undefined
            ? coerceAltTextSource(patch.altTextSource)
            : patch.altText !== undefined
              ? 'human'
              : (next.altTextSource ?? 'human');
        if (source === 'decorative') {
          next.altText = '';
          next.altTextSource = 'decorative';
        } else {
          const text = cleanAltText(patch.altText ?? next.altText ?? '');
          if (!text) {
            throw new OpenwopError('validation_error', 'Alt text is required for a non-decorative image. Use `altTextSource: "decorative"` to mark the image decorative instead.', 400, { assetId });
          }
          next.altText = text;
          next.altTextSource = source;
        }
      }
    }
    if (patch.collectionId !== undefined) {
      if (patch.collectionId === null) {
        delete next.collectionId;
      } else {
        const c = await getCollection(tenantId, orgId, patch.collectionId);
        if (!c) throw new OpenwopError('not_found', 'Collection not found in this org.', 404, { collectionId: patch.collectionId });
        next.collectionId = c.collectionId;
      }
    }
    return next;
  });
  return result?.asset ?? null;
}

/**
 * Delete an asset AND free its bytes (no orphaned storage).
 *
 * MED2-B1 — the byte delete is now CHECKED. It used to be fire-and-forget, so a
 * byte row that was missing or tenant-mismatched produced a 204 while the bytes
 * survived — fetchable through a ~100-year capability token on a globally
 * auth-exempt route — and the metadata row, the app's ONLY handle to them, was
 * destroyed in the same breath. Failing here and LEAVING THE ROW is strictly
 * better: the asset stays listed, stays deletable, and the user is told the
 * truth instead of watching it disappear from a library that no longer knows it
 * exists.
 */
export async function deleteAsset(tenantId: string, orgId: string, assetId: string): Promise<boolean> {
  const a = await getAsset(tenantId, orgId, assetId);
  return a !== null && removeAsset(a);
}

async function removeAsset(a: MediaAsset): Promise<boolean> {
  const { tenantId, orgId, assetId } = a;
  // MED2-R3 — refuse ONLY when the bytes are someone else's and therefore stay
  // reachable. `absent` means there is nothing left to leak, so the row must
  // stay deletable: treating it as a failure (the first cut did) left an asset
  // whose bytes had already gone permanently stuck in the library, with every
  // retry throwing and no other path to remove it.
  const removal = await mediaStorage.remove(tenantId, a.storageRef);
  if (removal === 'forbidden') {
    throw new OpenwopError(
      'internal_error',
      'The stored file could not be removed, so the asset was kept — deleting its record would leave the file reachable with nothing able to delete it. Contact an operator.',
      500,
      { assetId, reason: 'bytes_not_removed' },
    );
  }
  await assetStore.delete(a);
  await tokenIndex.delete(tokenKey(tenantId, a.serveToken)).catch(() => undefined); // ADR 0945 — a stale row reads null anyway
  // MEDIA-CODE-1 / CS-DATA-3 — the asset's usage rows die with it (no orphaned
  // "used by" edges pointing at a deleted asset).
  await sweepUsageRefsForAsset(tenantId, orgId, assetId);
  // DATB-1 — foreign soft refs (rows media cannot know about) prune through
  // the keyed lifecycle seam, fired AFTER everything owned is gone.
  await fireMediaAssetDeleted({ tenantId, orgId, assetId });
  return true;
}

/** ADR 1370 D2 — the widths a page may ask for. */
export const IMAGE_COPY_WIDTHS = [480, 960, 1600] as const;

/** The copies of `a` worth keeping: one per width, narrower than the image, the same
 *  shape within 1% (or one pixel), and fewer bytes. Anything else is left out. */
export function usableCopies(a: Pick<MediaAsset, 'width' | 'height' | 'sizeBytes'>, offered: ReadonlyArray<{ contentBase64: string; contentType: string }>): Array<MediaAssetSize & { contentBase64: string }> {
  const { width: W, height: H } = a;
  if (!W || !H) return [];
  const kept = new Map<number, MediaAssetSize & { contentBase64: string }>();
  for (const { contentBase64, contentType } of offered) {
    if (!['image/webp', 'image/jpeg', 'image/png'].includes(contentType)) continue;
    const buf = Buffer.from(contentBase64, 'base64');
    const dims = imageDimensions(buf);
    if (!dims || !(IMAGE_COPY_WIDTHS as readonly number[]).includes(dims.width) || dims.width >= W || buf.length >= a.sizeBytes) continue;
    const want = (dims.width * H) / W;
    if (Math.abs(dims.height - want) > Math.max(1, want * 0.01)) continue;
    kept.set(dims.width, { ...dims, contentType, bytes: buf.length, contentBase64 });
  }
  return [...kept.values()].sort((x, y) => x.width - y.width);
}

/** ADR 1370 D2 — keep the usable copies in place of any the asset had. Null: no such asset. */
export async function setAssetSizes(tenantId: string, orgId: string, assetId: string, offered: ReadonlyArray<{ contentBase64: string; contentType: string }>): Promise<MediaAsset | null> {
  const a = await getAsset(tenantId, orgId, assetId);
  if (!a) return null;
  const copies = usableCopies(a, offered);
  if (copies.length === 0) return a;
  return withOrgCapacity(tenantId, orgId, copies.reduce((n, c) => n + c.bytes, 0), async () => {
    if (!(await mediaStorage.setCopies(tenantId, a.storageRef, copies))) return null;
    const sizes = copies.map(({ width, height, contentType, bytes }) => ({ width, height, contentType, bytes }));
    const out = await mutateAsset(tenantId, orgId, assetId, (cur) => ({ ...cur, sizes, updatedAt: nowIso() }));
    await bumpSiteContent(tenantId, orgId, 'image-sizes'); // a page that shows it is drawn again
    return out?.asset ?? null;
  });
}

/** ADR 1370 D2 — what a public page needs of the image served by `token` (index only). */
export async function imageFactsOfServeToken(tenantId: string, token: string): Promise<MediaImageFacts | null> {
  const idx = await tokenIndex.get(tokenKey(tenantId, token));
  const a = idx && idx.tenantId === tenantId ? await assets.get(idx.assetId) : null;
  if (!a || a.tenantId !== tenantId || a.serveToken !== token || !a.width || !a.height) return null;
  return { width: a.width, height: a.height, copies: (a.sizes ?? []).map((s) => s.width) };
}

/** Usage tracking (Phase 2): a consumer marks an asset used. */
export async function markUsed(tenantId: string, orgId: string, assetId: string): Promise<MediaAsset | null> {
  const result = await mutateAsset(tenantId, orgId, assetId, (current) => ({
    ...current, usageCount: current.usageCount + 1, lastUsedAt: nowIso(),
  }));
  return result?.asset ?? null;
}

// ── Usage references (ADR 0206 / gap-analysis B4) ────────────────────────────
// A real "used by" graph superseding the bare `usageCount` counter as the
// source of truth for asset-detail usage. MEDIA owns the rows + token→asset
// resolution (consumers keep treating serve tokens as opaque — the ADR 0007
// boundary); consumers (the CMS page save/delete path) call `syncUsageRefs`
// with the tokens their document now references. Deterministic row keys make
// the reconcile idempotent: repeated saves neither duplicate nor double-count.

/** ADR 0352 P6 — the "used in N campaigns" graph kinds.
 *  NOTE (CS-DATA-5): `'campaign'` is now LIVE. The durable campaign→asset edge
 *  is `campaign.assetIds` (campaign-orchestration/types.ts): `attachCampaignAssets`
 *  stamps these rows via `syncUsageRefs({ kind: 'campaign', … })` whenever a
 *  campaign renders or attaches assets (the `renderConcepts` node feeds it the
 *  generated concepts through the surface `attachAssets` op), and `deleteCampaign`
 *  cascades them via `clearUsageForRef('campaign', …)`. */
export type MediaUsageRefKind = 'cms-page' | 'campaign' | 'creative-brief' | 'creative-render' | 'project';

export interface MediaUsageRef {
  /** Deterministic: `musage:${assetId}:${refKind}:${refId}`. */
  usageId: string;
  tenantId: string;
  orgId: string;
  assetId: string;
  /** The referencing document kind (ADR 0352 P6 added campaign + creative-brief). */
  refKind: MediaUsageRefKind;
  refId: string;
  refLabel: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

// DEBT-2 — tenant-indexed like `assets` (see the note there): reads are bounded
// per-tenant marker scans; pre-index deployed rows heal via the one-time backfill.
const usageRefs = new DurableCollection<MediaUsageRef>('media:usage', (u) => u.usageId, undefined, (u) => u.tenantId);
declareCollection('media:usage', { // ADR 1169 P2
  owner: 'media', description: 'One "used by" edge from a media asset to the page, campaign, brief or render that references it, with that document\'s label', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'reconciled on each save of the referencing document; deleted with the asset or the document' }, references: [{ field: 'assetId', target: 'media:asset', onDelete: 'cascade' }],
});

const usageKey = (assetId: string, refKind: string, refId: string): string => `musage:${assetId}:${refKind}:${refId}`;

/**
 * Reconcile the usage rows for ONE referencing document against the serve
 * tokens it now contains: upsert a row per referenced asset, delete rows for
 * assets no longer referenced. Unknown/foreign tokens are ignored (an asset
 * deleted or cross-org token resolves to nothing — fail-quiet by design; the
 * editor already preserves unknown tokens verbatim). Best-effort: callers
 * treat failures as non-fatal (a save must not fail because usage bookkeeping
 * did).
 */
export async function syncUsageRefs(
  tenantId: string,
  orgId: string,
  ref: { kind: MediaUsageRefKind; id: string; label: string },
  serveTokens: readonly string[],
): Promise<void> {
  const tokenSet = new Set(serveTokens.filter((t) => t.length > 0));
  // DEBT-2 — both scans ride the tenant index (this runs on every CMS page
  // save). Safe for the delete side too: usage keys are DETERMINISTIC
  // (`musage:${assetId}:${refKind}:${refId}`), so a still-referenced row whose
  // marker went missing is simply re-put below — the put rewrites row AND
  // marker (self-heal); a de-referenced one becomes an inert orphan invisible
  // to the (also indexed) reads until tenant teardown's authoritative sweep.
  const orgAssets = await assetsForOrg(tenantId, orgId);
  const referencedAssetIds = new Set(orgAssets.filter((a) => tokenSet.has(a.serveToken)).map((a) => a.assetId));
  const now = nowIso();
  const existing = (await usageRefs.listForTenantIndexed(tenantId)).filter(
    (u) => u.tenantId === tenantId && u.orgId === orgId && u.refKind === ref.kind && u.refId === ref.id,
  );
  for (const row of existing) {
    if (referencedAssetIds.has(row.assetId)) {
      referencedAssetIds.delete(row.assetId); // already tracked — refresh lastSeen + label
      await usageRefs.put({ ...row, refLabel: ref.label, lastSeenAt: now });
    } else {
      // FU-DATA-3 — the INDEXED asset read above can MISS an asset whose tenant
      // marker is lost ("delayed, not lost"), which would read here as
      // "de-referenced" and empty a valid "where used" edge. Confirm via the
      // authoritative point `get` before deleting: a live asset whose token is
      // still referenced is refreshed instead.
      const live = await storedAsset(tenantId, orgId, row.assetId);
      if (live && tokenSet.has(live.serveToken)) {
        await usageRefs.put({ ...row, refLabel: ref.label, lastSeenAt: now });
      } else {
        await usageRefs.delete(row.usageId); // de-referenced (or the asset is truly gone)
      }
    }
  }
  for (const assetId of referencedAssetIds) {
    await usageRefs.put({
      usageId: usageKey(assetId, ref.kind, ref.id),
      tenantId,
      orgId,
      assetId,
      refKind: ref.kind,
      refId: ref.id,
      refLabel: ref.label,
      firstSeenAt: now,
      lastSeenAt: now,
    });
  }
}

/** Drop every usage row for a deleted referencing document.
 *  DELIBERATELY the authoritative full scan, not the tenant index (DEBT-2):
 *  this sweep DELETES rows, and an index miss would leave a permanent orphan
 *  pointing at a deleted document. Deletes are rare; completeness wins.
 *  `orgId` null: the document's row is already gone, so its org is not known. */
export async function clearUsageForRef(tenantId: string, orgId: string | null, refKind: MediaUsageRefKind, refId: string): Promise<void> {
  const mine = (await usageRefs.list()).filter(
    (u) => u.tenantId === tenantId && (orgId === null || u.orgId === orgId) && u.refKind === refKind && u.refId === refId,
  );
  for (const row of mine) await usageRefs.delete(row.usageId);
}

/** MEDIA-CODE-1 — drop every usage row for a DELETED asset (the other side of
 *  the graph: `clearUsageForRef` cascades from the referencing document,
 *  this cascades from the asset). Hoisted declaration so `deleteAsset` (defined
 *  above the usage section) can call it. Stays on the authoritative full scan
 *  (DEBT-2): a delete-driving sweep must not miss on a lost index marker. */
async function sweepUsageRefsForAsset(tenantId: string, orgId: string, assetId: string): Promise<void> {
  const mine = (await usageRefs.list()).filter(
    (u) => u.tenantId === tenantId && u.orgId === orgId && u.assetId === assetId,
  );
  for (const row of mine) await usageRefs.delete(row.usageId);
}

/** The documents referencing an asset (asset-detail "used by"). IDOR-guarded:
 *  returns null when the asset isn't visible to this tenant/org. */
export async function listUsageForAsset(tenantId: string, orgId: string, assetId: string): Promise<MediaUsageRef[] | null> {
  const a = await getAsset(tenantId, orgId, assetId);
  if (!a) return null;
  return (await usageRefs.listForTenantIndexed(tenantId)) // DEBT-2 — bounded tenant read
    .filter((u) => u.tenantId === tenantId && u.orgId === orgId && u.assetId === assetId)
    .sort((x, y) => (x.lastSeenAt < y.lastSeenAt ? 1 : -1));
}

// The media indexes' upkeep (intent repair, queued builds, the hourly counter drift
// check) is the entities sweep's: `host/contentKernel/systemIndexSweep.ts` (ADR 1155 P3a).

// ── Test-only reset ─────────────────────────────────────────────────────────
export async function __resetMedia(): Promise<void> {
  await collections.__clear();
  await assets.__clear();
  // #5928 — the index rows of what was just cleared, so no counter outlives its rows.
  await __clearSystemIndexType(MEDIA_ASSET_TYPE);
  await __clearSystemIndexType(MEDIA_COLLECTION_TYPE);
  __forgetMediaIndexReady();
  await tokenIndex.__clear();
  await usageRefs.__clear();
}

/** Test-only: the raw usage rows (so a cascade test can assert rows are GONE —
 *  `listUsageForAsset` IDOR-guards on the asset, which a delete test just removed). */
export async function __listUsageRefs(): Promise<MediaUsageRef[]> {
  return usageRefs.list();
}

// ── ADR 0352 Phase 4 — deterministic weighted selection ─────────────────────
// The CS-002 auto-selection: score an org's image assets against campaign
// criteria with NAMED weights, walk a 5-level fallback chain, and when nothing
// matches return a `needsAsset` signal (the creative-briefs "go shoot this"
// hook, ADR 0353). PURE ranking over the rows — no clock, no randomness —
// so a workflow node calling it is replay-safe.

export const SELECT_WEIGHTS = { product: 40, industry: 25, useCase: 20, persona: 10, recency: 5 } as const;

export interface SelectCriteria {
  product?: string;
  industry?: string;
  useCase?: string;
  personaIds?: string[];
  collectionId?: string;
  limit?: number;
}

export interface SelectedAsset { asset: MediaAssetView; score: number; matched: string[] }
export interface SelectResult {
  assets: SelectedAsset[];
  /** Which fallback level produced the result (0 = full criteria). */
  fallbackLevel: number;
  /** Set when NOTHING matched at any level — the "go shoot this" signal. */
  needsAsset?: { criteria: SelectCriteria };
}

const norm = (v: string | undefined): string => (v ?? '').trim().toLowerCase();

/** Facet match = full weight; tag match = half weight (facet-untagged libraries
 *  still rank, but curated metadata wins). */
function fieldScore(weight: number, want: string | undefined, facet: string | undefined, tags: string[]): { score: number; hit: boolean } {
  const w = norm(want);
  if (!w) return { score: 0, hit: false };
  if (norm(facet) === w) return { score: weight, hit: true };
  if (tags.some((t) => norm(t) === w)) return { score: weight / 2, hit: true };
  return { score: 0, hit: false };
}

function scoreAsset(a: MediaAsset, c: SelectCriteria, newestAt: string, oldestAt: string): { score: number; matched: string[] } {
  const tags = a.tags ?? [];
  const m = a.marketing ?? {};
  const matched: string[] = [];
  let score = 0;
  const prod = fieldScore(SELECT_WEIGHTS.product, c.product, m.product, tags);
  if (prod.hit) { score += prod.score; matched.push('product'); }
  const ind = fieldScore(SELECT_WEIGHTS.industry, c.industry, m.industry, tags);
  if (ind.hit) { score += ind.score; matched.push('industry'); }
  const use = fieldScore(SELECT_WEIGHTS.useCase, c.useCase, m.useCase, tags);
  if (use.hit) { score += use.score; matched.push('useCase'); }
  if (c.personaIds && c.personaIds.length > 0 && m.personaIds?.some((id) => c.personaIds!.includes(id))) {
    score += SELECT_WEIGHTS.persona; matched.push('persona');
  }
  // Recency: relative position between the pool's oldest and newest updatedAt —
  // deterministic from the rows (no wall clock ⇒ replay-safe).
  if (newestAt !== oldestAt) {
    const span = Date.parse(newestAt) - Date.parse(oldestAt);
    const rel = span > 0 ? (Date.parse(a.updatedAt) - Date.parse(oldestAt)) / span : 0;
    score += SELECT_WEIGHTS.recency * Math.max(0, Math.min(1, rel));
  }
  return { score, matched };
}

/** The 5-level fallback chain: full → drop persona → drop useCase → drop
 *  industry (product-only) → ANY org image (criteria-free, recency-ranked).
 *  Levels 0–3 "produce" when ≥1 asset scores on a non-recency dimension; the
 *  TERMINAL level is criteria-free (MEDIA-CODE-6 review: levels 3 and 4 were
 *  identical), so `needsAsset` now means "the library has no images at all",
 *  not "nothing matched" — there is always something to start from. */
export async function selectAssets(tenantId: string, orgId: string, criteria: SelectCriteria, readable?: (a: MediaAsset) => Promise<boolean>): Promise<SelectResult> {
  const limit = Math.max(1, Math.min(criteria.limit ?? 5, 20));
  // DEBT-2 — bounded (tenant, org) pool. Determinism is unaffected by marker
  // enumeration order: every ranking below sorts with full tiebreakers
  // (score → updatedAt → assetId), and the recency normalization depends only
  // on the pool's CONTENTS, which are identical.
  const pool = (await assetsForOrg(tenantId, orgId)).filter((a) =>
    a.contentType.startsWith('image/') && !isHeld(a)
    && (!criteria.collectionId || a.collectionId === criteria.collectionId));
  // ADR 1211 D5.1 — a project's private assets never enter the ranking for a
  // caller who cannot read the project.
  const all = readable ? await filterReadableAssets(pool, readable) : pool;
  if (all.length === 0) return { assets: [], fallbackLevel: 4, needsAsset: { criteria } };

  const times = all.map((a) => a.updatedAt).sort();
  const oldestAt = times[0]!;
  const newestAt = times[times.length - 1]!;

  const levels: SelectCriteria[] = [
    criteria,
    { ...criteria, personaIds: undefined },
    { ...criteria, personaIds: undefined, useCase: undefined },
    { ...criteria, personaIds: undefined, useCase: undefined, industry: undefined },
  ];
  for (let level = 0; level < levels.length; level++) {
    const c = levels[level]!;
    const scored = all
      .map((a) => ({ a, ...scoreAsset(a, c, newestAt, oldestAt) }))
      .filter((x) => x.matched.length > 0)
      .sort((x, y) => y.score - x.score || y.a.updatedAt.localeCompare(x.a.updatedAt) || x.a.assetId.localeCompare(y.a.assetId));
    if (scored.length > 0) {
      return { assets: scored.slice(0, limit).map((x) => ({ asset: viewAsset(x.a), score: Math.round(x.score * 100) / 100, matched: x.matched })), fallbackLevel: level };
    }
  }
  // Terminal level (4): any org image — deterministic recency ranking (the
  // scoreAsset recency component; no wall clock), `matched` honestly empty.
  const terminal = all
    .map((a) => ({ a, ...scoreAsset(a, {}, newestAt, oldestAt) }))
    .sort((x, y) => y.score - x.score || y.a.updatedAt.localeCompare(x.a.updatedAt) || x.a.assetId.localeCompare(y.a.assetId));
  return {
    assets: terminal.slice(0, limit).map((x) => ({ asset: viewAsset(x.a), score: Math.round(x.score * 100) / 100, matched: x.matched })),
    fallbackLevel: levels.length,
  };
}

// ── ADR 0352 Phase 3 — AI auto-tagging (suggest-confirm, honest-off) ─────────
// One vision pass proposes tags + the marketing facet + a dominant palette + a
// subject box; the subject box derives the P5 crop geometries. PROPOSALS only —
// the caller applies them via the existing PATCH (user-confirmed), so the
// library never silently self-mutates. No vision-capable provider ⇒ 422.

export interface AutotagProposal {
  tags: string[];
  marketing: MediaMarketing;
  renditions: NonNullable<MediaAsset['renditions']>;
}

export async function autotagAsset(tenantId: string, orgId: string, assetId: string): Promise<AutotagProposal> {
  const a = await getAsset(tenantId, orgId, assetId);
  if (!a) throw new OpenwopError('not_found', 'Asset not found.', 404, { assetId });
  if (!a.contentType.startsWith('image/')) {
    throw new OpenwopError('validation_error', 'Only image assets can be auto-tagged.', 422, { contentType: a.contentType });
  }
  const entry = await resolveMediaAsset(a.serveToken);
  if (!entry) throw new OpenwopError('not_found', 'Asset bytes not found.', 404, { assetId });
  const dispatch = await resolveHeadlessAi(tenantId, 'image', { featureId: 'media' });
  if (!dispatch) {
    throw new OpenwopError('validation_error', 'No vision-capable AI provider is available. Configure a default AI provider (with a vision-capable model) in BYOK settings.', 422, {});
  }
  const system = 'You are a marketing media librarian. Analyze the image and reply with STRICT JSON only: {"tags": string[] (max 6, lowercase), "marketing": {"product"?: string, "angle"?: string, "background"?: string, "industry"?: string, "useCase"?: string}, "palette": string[] (max 5 hex colors), "subjectBox": {"x": number, "y": number, "w": number, "h": number} (the main subject, normalized 0-1)}. No commentary.';
  const raw = await dispatch([
    { role: 'system', content: system },
    { role: 'user', content: [{ type: 'text', text: 'Tag this marketing image.' }, { type: 'image', mimeType: entry.contentType, dataBase64: entry.contentBase64 }] },
  ], { maxTokens: 1024 });
  // MEDIA-CODE-4 — an unparseable/contentless model payload is an UPSTREAM
  // failure (502), never a fabricated empty "success" proposal.
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, ''));
  } catch {
    throw new OpenwopError('internal_error', 'The vision model returned an unparseable autotag payload.', 502, { assetId });
  }
  if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
    throw new OpenwopError('internal_error', 'The vision model returned a non-object autotag payload.', 502, { assetId });
  }
  const parsed = parsedRaw as Record<string, unknown>;
  const tags = Array.isArray(parsed.tags) ? parsed.tags.filter((t): t is string => typeof t === 'string').slice(0, 6) : [];
  const marketing = cleanMarketing({ ...(typeof parsed.marketing === 'object' && parsed.marketing ? parsed.marketing : {}), ...(Array.isArray(parsed.palette) ? { palette: parsed.palette } : {}) }) ?? {};
  const boxRaw = parsed.subjectBox as Record<string, unknown> | undefined;
  const hasBox = Boolean(boxRaw && typeof boxRaw === 'object' && !Array.isArray(boxRaw));
  if (tags.length === 0 && Object.keys(marketing).length === 0 && !hasBox) {
    throw new OpenwopError('internal_error', 'The vision model returned no usable tags/marketing/subject-box signal.', 502, { assetId });
  }
  const nn = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);
  const subject: MediaCropBox = hasBox
    ? { x: nn(boxRaw!.x), y: nn(boxRaw!.y), w: nn(boxRaw!.w) || 1, h: nn(boxRaw!.h) || 1 }
    : { x: 0, y: 0, w: 1, h: 1 };
  return { tags, marketing, renditions: deriveRenditions(subject) };
}

// ── ADR 0363 Phase 1 — AI alt-text (suggest-confirm; apply via PATCH) ─────────
// A vision pass proposes a concise screen-reader description for an image asset.
// PROPOSAL only — the caller applies it via the existing PATCH (user-confirmed),
// so the library never self-mutates. Mirrors `autotagAsset` exactly: same byte
// seam (`resolveMediaAsset`), same vision seam (`resolveHeadlessAi(_, 'image')`),
// same honest failure modes (no vision provider ⇒ 422; empty payload ⇒ 502).
// `model`/`confidence` are deliberately absent — the headless dispatch closure
// returns only text, so a synthetic confidence would be dishonest. Governance is
// autotag-parity (provider-absence 422 + workspace:write + tenant/org IDOR +
// per-org asset caps); vision has no ADR 0106 media-budget kind (neither does
// autotag), so none is claimed.

export interface AltTextProposal {
  assetId: string;
  altText: string;
}

/** ADR 1100 D7 — `actingSubject` is the person this proposal is FOR (the route's
 *  caller, the chat turn's user, the run's actor), so a managed draw meters to
 *  their bucket (ADR 0721). Absent ⇒ system work (a schedule). `subject` is who opens
 *  the image (`readAssetAs`), which can be a person who started the run without acting in it. */
export async function generateAltText(tenantId: string, orgId: string, assetId: string, opts: { subject: string | undefined; actingSubject?: string }): Promise<AltTextProposal> {
  const a = await readAssetAs(tenantId, orgId, assetId, opts.subject); // ADR 1211 D5.1
  if (!a) throw new OpenwopError('not_found', unreadableMessage('Asset not found.', opts.subject), 404, { assetId });
  if (!a.contentType.startsWith('image/')) {
    throw new OpenwopError('validation_error', 'Only image assets can have alt text generated.', 422, { contentType: a.contentType });
  }
  const entry = await resolveMediaAsset(a.serveToken);
  if (!entry) throw new OpenwopError('not_found', 'Asset bytes not found.', 404, { assetId });
  // ADR 1100 D7 — the spend is the accessibility feature's (ADR 0821 D4), not media's.
  const dispatch = await resolveHeadlessAi(tenantId, 'image', { featureId: 'accessibility', ...(opts.actingSubject ? { actingSubject: opts.actingSubject } : {}) });
  if (!dispatch) {
    throw new OpenwopError('validation_error', 'No vision-capable AI provider is available. Configure a default AI provider (with a vision-capable model) in BYOK settings.', 422, {});
  }
  const system =
    'You write alt text for images so screen-reader users understand them. Reply with a SINGLE concise sentence (max 250 characters) describing the image\'s content and purpose. Do NOT begin with "image of"/"picture of". Do NOT add commentary, quotes, or markdown — output the description text only. If the image is purely decorative, reply with the exact token DECORATIVE.';
  const raw = await dispatch([
    { role: 'system', content: system },
    { role: 'user', content: [{ type: 'text', text: 'Write alt text for this image.' }, { type: 'image', mimeType: entry.contentType, dataBase64: entry.contentBase64 }] },
  ], { maxTokens: 256 });
  const text = cleanAltText(raw.replace(/^["'`\s]+|["'`\s]+$/g, ''));
  // MEDIA-CODE-4 parity — a contentless model payload is an UPSTREAM failure
  // (502), never a fabricated empty "success" proposal. A DECORATIVE verdict is
  // returned as an empty description (the client applies `altTextSource:'decorative'`).
  // Tolerate trailing punctuation ("DECORATIVE.", "Decorative!").
  if (/^decorative[.!\s]*$/i.test(text)) return { assetId, altText: '' };
  if (!text) throw new OpenwopError('internal_error', 'The vision model returned no usable alt-text.', 502, { assetId });
  return { assetId, altText: text };
}

/** ADR 1227 P5 (PRV-7) — the media business export: folders, library assets and
 *  their "used by" edges, through each store's tenant index with the tenant
 *  re-checked on every row. An asset's bytes stay in object storage and the row
 *  carries its storage ref; its `serveToken` is a credential and is removed. The
 *  token-hash lookup is derived from the assets, and the daily upload budget is
 *  operational; both stay out. The bytes themselves (`media:bytes`, keyed by the
 *  serve token) are not in this export: handing them back needs a byte manifest
 *  the door can stream, recorded as open in ADR 1227 P5. Read only. */
export async function exportMediaData(tenantId: string): Promise<{ folders: MediaCollection[]; assets: Array<Omit<MediaAsset, 'serveToken'>>; usage: MediaUsageRef[] }> {
  if (!tenantId) return { folders: [], assets: [], usage: [] };
  return {
    folders: (await collections.listForTenantIndexed(tenantId)).filter((c) => c.tenantId === tenantId),
    assets: (await assets.listForTenantIndexed(tenantId)).filter((a) => a.tenantId === tenantId).map((a) => { const out: Partial<MediaAsset> = { ...a }; delete out.serveToken; return out as Omit<MediaAsset, 'serveToken'>; }),
    usage: (await usageRefs.listForTenantIndexed(tenantId)).filter((u) => u.tenantId === tenantId),
  };
}
