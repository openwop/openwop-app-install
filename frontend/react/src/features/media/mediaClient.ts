/**
 * Media library API client (ADR 0007). Org-scoped — every call targets a path
 * `:orgId`. Mirrors /host/openwop-app/media/orgs/:orgId/* and reuses the
 * accessControl org list to populate the org picker.
 */

import { authedHeaders, config, fetchOpts } from '../../client/config.js';
import { blobToBase64 } from '../../client/blobToBase64.js';

export interface Org {
  orgId: string;
  name: string;
}
export interface MediaCollection {
  collectionId: string;
  orgId: string;
  name: string;
  createdAt: string;
}
/** ADR 0352 — typed marketing facet + crop geometry (see the backend owner). */
/** `productId` and `shotRole` (ADR 0945 D1) are set by the product-photo flow; the
 *  details editor never edits them and must carry them through a save. */
export interface MediaMarketing { product?: string; productId?: string; shotRole?: string; sku?: string; angle?: string; background?: string; industry?: string; personaIds?: string[]; useCase?: string; palette?: string[] }
export interface MediaCropBox { x: number; y: number; w: number; h: number }
/** ADR 0363 P1 — alt-text provenance (see the backend owner `mediaService`). */
export type MediaAltTextSource = 'human' | 'ai' | 'decorative';

/** ADR 0945 D4 — the write-once generation stamp (ids and hashes only). */
export type FidelityOutcome = 'pass' | 'fail' | 'needs_review';
export interface MediaGrounding {
  mode: 'none' | 'composite' | 'edit' | 'animate';
  productId?: string;
  sources: Array<{ assetId: string; sha256: string }>;
  promptHash?: string;
  provider: string;
  model: string;
  op: string;
  runId?: string;
  composedFrom?: { renderId: string; templateId: string; briefId?: string };
  fidelity?: { verdictId: string; outcome: FidelityOutcome; rulesetVersion: string };
}
export interface MediaLineage {
  generatedBy?: 'ai'; grounding?: MediaGrounding;
  /** ADR 0229 — the caller-stated record; a lineage PATCH replaces these as a set. */
  derivedFrom?: string; prompt?: string; model?: string; provider?: string; op?: string; rightsNote?: string;
}

/** ADR 1211 D5.1 — the project that owns an asset (`kind: 'project'` only). */
export interface MediaAssetOwnerSubject { kind: 'project'; id: string }

export interface MediaAsset {
  assetId: string;
  orgId: string;
  /** ADR 1211 D5.1 — the owning project; absent = owned by the org. */
  ownerSubject?: MediaAssetOwnerSubject;
  collectionId?: string;
  name: string;
  contentType: string;
  /** Current bytes, used to confirm an immutable creative review. */
  contentHash?: string;
  sizeBytes: number;
  /** Issue 5928 ask 4 — intrinsic (displayed) pixel size of a raster image, from its header.
   *  Absent on non-images, SVG and assets uploaded before the field. */
  width?: number;
  height?: number;
  /** ADR 1370 D2 — the smaller copies this image has, narrowest first. */
  sizes?: Array<{ width: number; height: number; contentType: string; bytes: number }>;
  tags: string[];
  marketing?: MediaMarketing;
  /** ADR 0229 / ADR 0945 — provenance (absent on plain uploads). */
  lineage?: MediaLineage;
  renditions?: Partial<Record<'16:9' | '1:1' | '9:16', MediaCropBox>>;
  /** ADR 0363 P1 — accessibility alt text; `decorative` pairs with empty text. */
  altText?: string;
  altTextSource?: MediaAltTextSource;
  deduplicated?: boolean;
  usageCount: number;
  lastUsedAt?: string;
  serveUrl: string;
  /** The opaque serve token consumers store as a reference (CMS sections). */
  serveToken?: string;
  createdAt: string;
  updatedAt: string;
}

/** A document referencing an asset (ADR 0206 B4 — the "used by" graph). */
export interface MediaUsageRef {
  assetId: string;
  refKind: 'cms-page' | 'campaign' | 'creative-brief' | 'creative-render' | 'project';
  refId: string;
  refLabel: string;
  lastSeenAt: string;
}

const root = `${config.baseUrl}/host/openwop-app`;
const jsonHeaders = (): Record<string, string> => authedHeaders({ 'content-type': 'application/json' });

async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) {
    let detail = '';
    try {
      detail = ((await res.json()) as { message?: string })?.message ?? '';
    } catch {
      /* non-JSON */
    }
    throw new Error(detail || `${ctx} returned ${res.status}`);
  }
  return (await res.json()) as T;
}

/** The asset serve URL is relative; absolutize it for `<img src>`. */
export function absoluteServeUrl(serveUrl: string): string {
  return serveUrl.startsWith('http') ? serveUrl : `${config.baseUrl}${serveUrl}`;
}

export async function listOrgs(): Promise<Org[]> {
  const res = await fetch(`${root}/orgs`, fetchOpts({ headers: authedHeaders() }));
  const body = await asJson<{ orgs: Org[] }>(res, 'listOrgs');
  return body.orgs;
}

const orgBase = (orgId: string): string => `${root}/media/orgs/${encodeURIComponent(orgId)}`;

export async function listCollections(orgId: string): Promise<MediaCollection[]> {
  const res = await fetch(`${orgBase(orgId)}/collections`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ collections: MediaCollection[] }>(res, 'listCollections')).collections;
}

export async function createCollection(orgId: string, name: string): Promise<MediaCollection> {
  const res = await fetch(`${orgBase(orgId)}/collections`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ name }) }));
  return asJson<MediaCollection>(res, 'createCollection');
}

export async function deleteCollection(orgId: string, collectionId: string): Promise<void> {
  const res = await fetch(`${orgBase(orgId)}/collections/${encodeURIComponent(collectionId)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  await asJson<unknown>(res, 'deleteCollection');
}

export async function listAssets(orgId: string, filter: { collectionId?: string; q?: string; tag?: string } = {}): Promise<MediaAsset[]> {
  const params = new URLSearchParams();
  if (filter.collectionId) params.set('collectionId', filter.collectionId);
  if (filter.q) params.set('q', filter.q);
  if (filter.tag) params.set('tag', filter.tag);
  const qs = params.toString();
  const res = await fetch(`${orgBase(orgId)}/assets${qs ? `?${qs}` : ''}`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ assets: MediaAsset[] }>(res, 'listAssets')).assets;
}

/** Existing authenticated, org-scoped point read for an asset review. */
export async function getMediaAsset(orgId: string, assetId: string): Promise<MediaAsset> {
  const res = await fetch(`${orgBase(orgId)}/assets/${encodeURIComponent(assetId)}`, fetchOpts({ headers: authedHeaders() }));
  return asJson<MediaAsset>(res, 'getMediaAsset');
}

export async function uploadAsset(orgId: string, file: File, collectionId?: string, ownerSubject?: MediaAssetOwnerSubject): Promise<MediaAsset> {
  const contentBase64 = await blobToBase64(file);
  const res = await fetch(
    `${orgBase(orgId)}/assets`,
    fetchOpts({
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ contentBase64, contentType: file.type || 'application/octet-stream', name: file.name, ...(collectionId ? { collectionId } : {}), ...(ownerSubject ? { ownerSubject } : {}) }),
    }),
  );
  return asJson<MediaAsset>(res, 'uploadAsset');
}

/** ADR 1370 D2 — store smaller copies of an image. The server keeps the ones that fit it. */
export async function putAssetSizes(orgId: string, assetId: string, sizes: Array<{ contentBase64: string; contentType: string }>): Promise<MediaAsset> {
  const res = await fetch(`${orgBase(orgId)}/assets/${encodeURIComponent(assetId)}/sizes`, fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ sizes }) }));
  return asJson<MediaAsset>(res, 'putAssetSizes');
}

/** One file's outcome from the bulk route (ADR 0352 P2). `deduplicated` means the
 *  same bytes were already in the library and no second copy was stored. */
export type BulkUploadOutcome =
  | { status: 'created' | 'deduplicated'; asset: MediaAsset }
  | { status: 'error'; message: string };

/**
 * MED-02 — upload ONE file through the bulk route, so the caller learns whether it
 * was stored, already there, or refused (with the server's reason). The bulk route
 * also reads tags from the file name (`product_angle_persona.ext`). One file per
 * call keeps each request small; the route itself allows up to 20.
 */
export async function uploadAssetItem(orgId: string, file: File, collectionId?: string): Promise<BulkUploadOutcome> {
  const contentBase64 = await blobToBase64(file);
  const res = await fetch(
    `${orgBase(orgId)}/assets/bulk`,
    fetchOpts({
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ items: [{ contentBase64, contentType: file.type || 'application/octet-stream', name: file.name }], ...(collectionId ? { collectionId } : {}) }),
    }),
  );
  const first = (await asJson<{ results: Array<{ status: string; asset?: MediaAsset; message?: string }> }>(res, 'uploadAssetItem')).results[0];
  if (first && (first.status === 'created' || first.status === 'deduplicated') && first.asset) return { status: first.status, asset: first.asset };
  return { status: 'error', message: first?.message ?? '' };
}

export async function updateAsset(orgId: string, assetId: string, patch: { name?: string; tags?: string[]; collectionId?: string | null; marketing?: MediaMarketing | null; renditions?: MediaAsset['renditions'] | null; altText?: string | null; altTextSource?: MediaAltTextSource; ownerSubject?: MediaAssetOwnerSubject | null }): Promise<MediaAsset> {
  const res = await fetch(`${orgBase(orgId)}/assets/${encodeURIComponent(assetId)}`, fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify(patch) }));
  return asJson<MediaAsset>(res, 'updateAsset');
}

/**
 * MED-07 — record that a person says this asset is AI-made. The server keeps the
 * marker for good (a later patch cannot remove it). A lineage PATCH replaces the
 * caller-stated fields as a set, so the ones the asset already has are sent back
 * with it; the host-written parts (grounding, supplier, consent) are kept by the
 * server whatever is sent.
 */
export async function markAssetAiMade(orgId: string, asset: MediaAsset): Promise<MediaAsset> {
  const l = asset.lineage ?? {};
  const lineage: Record<string, string> = { generatedBy: 'ai' };
  for (const k of ['derivedFrom', 'prompt', 'model', 'provider', 'op', 'rightsNote'] as const) {
    const v = l[k];
    if (typeof v === 'string' && v) lineage[k] = v;
  }
  const res = await fetch(`${orgBase(orgId)}/assets/${encodeURIComponent(asset.assetId)}`, fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify({ lineage }) }));
  return asJson<MediaAsset>(res, 'markAssetAiMade');
}

/** The documents referencing an asset (asset "used by" — ADR 0206 B4). */
export async function listAssetUsage(orgId: string, assetId: string): Promise<MediaUsageRef[]> {
  const res = await fetch(`${orgBase(orgId)}/assets/${encodeURIComponent(assetId)}/usage`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ usage: MediaUsageRef[] }>(res, 'listAssetUsage')).usage;
}

export async function deleteAsset(orgId: string, assetId: string): Promise<void> {
  const res = await fetch(`${orgBase(orgId)}/assets/${encodeURIComponent(assetId)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok && res.status !== 204) await asJson<unknown>(res, 'deleteAsset');
}

/** ADR 0352 P3 — request an AI tagging PROPOSAL (apply it via updateAsset). */
export async function autotagAsset(orgId: string, assetId: string): Promise<{ proposal: { tags: string[]; marketing: MediaMarketing; renditions: MediaAsset['renditions'] } }> {
  const res = await fetch(`${orgBase(orgId)}/assets/${encodeURIComponent(assetId)}/autotag`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: '{}' }));
  return asJson(res, 'autotagAsset');
}

/** ADR 0363 P1 — request an AI alt-text PROPOSAL (apply it via updateAsset).
 *  Returns `altText:''` when the model judged the image decorative. */
export async function generateAltText(orgId: string, assetId: string): Promise<{ proposal: { assetId: string; altText: string } }> {
  const res = await fetch(`${orgBase(orgId)}/assets/${encodeURIComponent(assetId)}/alt-text`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: '{}' }));
  return asJson(res, 'generateAltText');
}

/** ADR 0352 P4 — deterministic weighted selection over the org's image library. */
export async function selectAssets(orgId: string, criteria: { product?: string; industry?: string; useCase?: string; personaIds?: string[]; collectionId?: string; limit?: number }): Promise<{ assets: Array<{ asset: MediaAsset & { serveUrl: string }; score: number; matched: string[] }>; fallbackLevel: number; needsAsset?: { criteria: Record<string, unknown> } }> {
  const res = await fetch(`${orgBase(orgId)}/assets/select`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(criteria) }));
  return asJson(res, 'selectAssets');
}

// ── ADR 0401 — AI image generation (media owns the routes + the bytes) ───────

export interface ImageProviderOption { provider: string; credentialRefs: string[]; ops: string[] }

export async function listImageProviders(orgId: string): Promise<ImageProviderOption[]> {
  const res = await fetch(`${orgBase(orgId)}/image-providers`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ providers: ImageProviderOption[] }>(res, 'listImageProviders')).providers;
}

export async function generateImageAssets(orgId: string, req: { prompt: string; provider: string; model?: string; size?: string; n?: number; credentialRef?: string; collectionId?: string }): Promise<MediaAsset[]> {
  const res = await fetch(`${orgBase(orgId)}/assets/generate`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(req) }));
  return (await asJson<{ assets: MediaAsset[] }>(res, 'generateImageAssets')).assets;
}

export type ImageEditOp = 'edit' | 'inpaint' | 'background-remove';

export async function aiEditAsset(orgId: string, assetId: string, req: { op: ImageEditOp; prompt?: string; maskBase64?: string; provider?: string; model?: string }): Promise<MediaAsset[]> {
  const res = await fetch(`${orgBase(orgId)}/assets/${encodeURIComponent(assetId)}/ai-edit`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(req) }));
  return (await asJson<{ assets: MediaAsset[] }>(res, 'aiEditAsset')).assets;
}

export async function aiUpscaleAsset(orgId: string, assetId: string, req: { scale: 2 | 4; provider?: string; model?: string }): Promise<MediaAsset[]> {
  const res = await fetch(`${orgBase(orgId)}/assets/${encodeURIComponent(assetId)}/ai-upscale`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(req) }));
  return (await asJson<{ assets: MediaAsset[] }>(res, 'aiUpscaleAsset')).assets;
}

/** ADR 0945 P5 — one fidelity check row (stage A, the judge, or a mode note). */
export interface FidelityCheckView { id: string; status: 'pass' | 'fail' | 'not_applicable'; value?: number; threshold?: number; detail: string }
export interface AssetProvenance {
  assetId: string;
  generatedBy: 'ai' | null;
  grounding: MediaGrounding | null;
  sources: Array<{ assetId: string; sha256: string; present: boolean; name?: string; contentType?: string; serveUrl?: string }>;
  verdict: null | {
    verdictId: string;
    assetSha256: string;
    outcome: FidelityOutcome;
    mode: string;
    checks: FidelityCheckView[];
    judge?: { provider: string; model?: string; repaired: boolean; results: Array<{ attribute: string; answer: 'match' | 'mismatch' | 'not_visible'; evidence: string }> };
    rulesetVersion: string;
    checkedAt: string;
  };
}

/** ADR 0945 P5 — the asset's generation stamp, verdict and resolved sources. */
export async function getAssetProvenance(orgId: string, assetId: string): Promise<AssetProvenance> {
  const res = await fetch(`${orgBase(orgId)}/assets/${encodeURIComponent(assetId)}/provenance`, fetchOpts({ headers: authedHeaders() }));
  return asJson<AssetProvenance>(res, 'getAssetProvenance');
}
