/**
 * Knowledge Base API client (ADR 0011). Org-scoped under
 * /host/openwop-app/kb/orgs/:orgId. Sources are pasted text or Media-Library
 * tokens; retrieval returns scored chunks + citations.
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';
import { KbRequestError } from './kbRequestError.js';
import type { DocumentFilter, DocumentLabels, DocumentTags, LabelChange } from './documentLabels.js';

export interface Org { orgId: string; name: string }

export interface KbCollection {
  collectionId: string;
  name: string;
  description?: string;
  documentCount: number;
  chunkCount: number;
  updatedAt: string;
  /** Auto-managed by another feature (ADR 0100): kept in sync with its entities;
   *  read-only here (hand-edits are rejected server-side). */
  managed?: 'strategy' | 'priority-matrix';
  /** ADR 0113 — per-collection retrieval pipeline config (+ ADR 0351 embedder). */
  retrievalConfig?: { mode?: RetrievalMode; embedder?: EmbedderMode; enrichment?: EnrichmentMode; rerank?: { kind: RerankerKind; topN?: number } };
  /** ADR 0398 P3 — the pinned per-collection embedding spec (set via a reindex). */
  embeddingSpec?: EmbeddingSpec;
  /** ADR 1285 — role ids that may read it (empty ⇒ owners and admins only); absent ⇒ everyone. */
  restrictedTo?: string[] | undefined;
  /** ADR 1285 — the brands its untagged documents belong to; absent ⇒ none. */
  brands?: string[] | undefined;
}

/** ADR 0351 — which embedder vectorizes the collection. ADR 0904 D1: `default` (absent
 *  on the wire) follows the deployment — the operator's embedder where one is offered,
 *  else the built-in hash. Sending `default` clears an explicit choice. */
export type EmbedderMode = 'default' | 'local' | 'provider';

/** ADR 0351 P4 — contextual enrichment of the embedded chunk text. ADR 0904 D7 adds
 *  `llm`: a per-chunk situating sentence written with the tenant's OWN AI key. */
export type EnrichmentMode = 'off' | 'heading-path' | 'llm';

/** ADR 0904 — `GET …/quality`, the fields this page reads. */
export interface CollectionQuality {
  collectionId: string;
  enrichment: EnrichmentMode;
  /** `llm` is set but the tenant's AI key does not resolve now (builds run un-enriched). */
  enrichmentUnavailable?: true;
  /** Tokens a full LLM enrichment would cost on the tenant's key. */
  enrichmentEstimateTokens?: number;
  /** ADR 0904 — who embeds this collection (Vertex and BYOK Gemini share a model id, so
   *  the funding is named) and whether the vectors on disk match the configuration. */
  embedder: {
    mode: 'local' | 'provider'; funding: 'none' | 'byok' | 'host'; provider: string; model: string; available: boolean; pinned: boolean;
    /** ADR 1225 D1 — `keyword`: the built-in hash (matches words, not meaning) or a
     *  provider that does not resolve now; `semantic`: a resolved learned model. */
    kind: 'semantic' | 'keyword';
  };
  retrievalMode: RetrievalMode;
  availableRerankers?: RerankerKind[];
  indexState: 'current' | 'unbuilt' | 'stale' | 'reindexing';
}

/** ADR 0113 retrieval pipeline mode. */
export type RetrievalMode = 'dense' | 'hybrid' | 'hybrid+rerank';
export type RerankerKind = 'local' | 'connection' | 'vertex';

/**
 * KB-UX-8 (widened) — the source union MUST match the backend's, which is
 * `{kind:'text'} | {kind:'media'} | {kind:'url'; url}` (`kbService.ts`). While
 * `url` was missing here, `KbViews`' `SOURCE_KEY` lookup evaluated
 * `t(undefined)` for every URL-ingested document — in the card sub-line AND the
 * chip, in both grid and list view — for exactly the content the app's own copy
 * calls untrusted. Adding the arm is what makes that lookup total again, and
 * `Record<KbDocument['source']['kind'], string>` then fails to COMPILE if a
 * later arm is added to the wire without a label here.
 */
export interface KbDocument {
  documentId: string;
  title: string;
  /** KNO-02 — for a web page: `fetchedAt` is when the stored text was read, `checkedAt`
   *  the last time the page was read again and found the same. Absent on older rows. */
  source: { kind: 'text' } | { kind: 'media' } | { kind: 'url'; url?: string; fetchedAt?: string; checkedAt?: string };
  chunkCount: number;
  createdAt: string;
  /** ADR 1250 — absent on a document nobody has labelled. */
  folder?: string;
  tags?: DocumentTags;
  /** KNO-10 — calendar days (`YYYY-MM-DD`), each the last good day. Past `expiresAt`
   *  the document is left out of search and answers. Absent ⇒ not set. */
  reviewBy?: string;
  expiresAt?: string;
  /** ADR 1285 — role ids that may read it (empty ⇒ owners and admins only), and its brands. */
  restrictedTo?: string[] | undefined;
  brands?: string[] | undefined;
}

export interface SearchHit {
  chunkId: string;
  documentId: string;
  title: string;
  chunkIndex: number;
  text: string;
  /** The mode's raw score (cosine / RRF / rerank) — not comparable across modes. */
  score: number;
  /** ADR 0904 D4 — calibrated 0–1 relevance (what thresholds apply to). */
  relevance?: number;
  /** ADR 0398 P1 — the headings above the passage, outermost first. */
  headingPath?: string[];
  /** ADR 0904 P2 — the 1-based PDF page the passage starts on. */
  pageNumber?: number;
}

export interface RagResult {
  query: string;
  contexts: SearchHit[];
  citations: Array<{ documentId: string; title: string }>;
  augmentedPrompt: string;
  /** How well the collection covered the query: 0 passages, 1, or 2 and more. */
  coverage?: RagCoverage;
}
export type RagCoverage = 'ok' | 'thin' | 'none';
/** The relevance floor a strict campaign draft retrieves with (`STRICT_MIN_SCORE`
 *  in `packs/feature.campaign-channels.nodes/index.mjs`). */
export const STRICT_COVERAGE_FLOOR = 0.25;

const root = `${config.baseUrl}/host/openwop-app`;
const jsonHeaders = (): Record<string, string> => authedHeaders({ 'content-type': 'application/json' });

/**
 * KBX-4 — every failure leaves this module as a `KbRequestError` CARRYING THE
 * STATUS, so `kbUiHelpers.kbActionError` can say what happened in the user's
 * language. Without the status a caller can only render `err.message`, i.e. the
 * server's untranslated English (or, on the two DELETE paths that skipped this
 * helper entirely, the literal string `deleteDocument returned 409`).
 */
async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) throw await requestError(res, ctx);
  return (await res.json()) as T;
}

interface ErrorBody { message?: string; details?: Record<string, unknown> }

/** Build the typed failure for a non-ok response, parsing the JSON body for the
 *  developer-facing detail. Shared by `asJson` and the two no-content DELETEs —
 *  which is the point: a route that returns 204 on success still returns a JSON
 *  problem body on failure, and skipping the parse is how `KBX-4` happened. */
async function requestError(res: Response, ctx: string): Promise<KbRequestError> {
  let body: ErrorBody | null = null;
  try { body = (await res.json()) as ErrorBody | null; } catch { /* non-JSON */ }
  return new KbRequestError(body?.message || `${ctx} returned ${res.status}`, res.status, body?.details);
}

export async function listOrgs(): Promise<Org[]> {
  const res = await fetch(`${root}/orgs`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ orgs: Org[] }>(res, 'listOrgs')).orgs;
}

const base = (orgId: string): string => `${root}/kb/orgs/${encodeURIComponent(orgId)}`;
const col = (orgId: string, collectionId: string): string => `${base(orgId)}/collections/${encodeURIComponent(collectionId)}`;

/** ADR 0904 — per-collection retrieval state (stored state only; never embeds). */
export async function getQuality(orgId: string): Promise<CollectionQuality[]> {
  const res = await fetch(`${base(orgId)}/quality`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ collections: CollectionQuality[] }>(res, 'getQuality')).collections;
}

export async function listCollections(orgId: string): Promise<KbCollection[]> {
  const res = await fetch(`${base(orgId)}/collections`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ collections: KbCollection[] }>(res, 'listCollections')).collections;
}

export async function createCollection(orgId: string, name: string, description?: string): Promise<KbCollection> {
  const res = await fetch(`${base(orgId)}/collections`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ name, ...(description ? { description } : {}) }) }));
  return asJson<KbCollection>(res, 'createCollection');
}

/** ADR 0113 — set a collection's retrieval mode (hybrid lift / local rerank). */
export async function setRetrievalMode(orgId: string, collectionId: string, mode: RetrievalMode): Promise<KbCollection> {
  const res = await fetch(`${col(orgId, collectionId)}/retrieval`, fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify({ mode }) }));
  return (await asJson<{ collection: KbCollection }>(res, 'setRetrievalMode')).collection;
}

/** Same retrieval-config owner; provider availability remains server-authoritative. */
export async function setReranker(orgId: string, collectionId: string, kind: RerankerKind): Promise<KbCollection> {
  const res = await fetch(`${col(orgId, collectionId)}/retrieval`, fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify({ rerank: { kind } }) }));
  return (await asJson<{ collection: KbCollection }>(res, 'setReranker')).collection;
}

/** ADR 0351 — set a collection's embedder (local hash vs the tenant's BYOK
 *  provider embeddings). The backend merges, so mode/rerank are untouched. */
export async function setEmbedderMode(orgId: string, collectionId: string, embedder: EmbedderMode): Promise<KbCollection> {
  const res = await fetch(`${col(orgId, collectionId)}/retrieval`, fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify({ embedder }) }));
  return (await asJson<{ collection: KbCollection }>(res, 'setEmbedderMode')).collection;
}

export async function deleteCollection(orgId: string, collectionId: string): Promise<void> {
  // 204 No Content is `res.ok`, so the success path needs no body parse — but
  // the FAILURE path does (KBX-4): this used to throw the bare literal
  // `deleteCollection returned 409`, which the page rendered to the operator.
  const res = await fetch(col(orgId, collectionId), fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok) throw await requestError(res, 'deleteCollection');
}

export async function listDocuments(orgId: string, collectionId: string): Promise<KbDocument[]> {
  const res = await fetch(`${col(orgId, collectionId)}/documents`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ documents: KbDocument[] }>(res, 'listDocuments')).documents;
}

/** A single document WITH its full extracted text — the list carries metadata
 *  only, so the reader (ADR 0336) fetches this on demand. */
export interface KbDocumentDetail extends KbDocument {
  text: string;
}
export async function getDocument(orgId: string, collectionId: string, documentId: string): Promise<KbDocumentDetail> {
  const res = await fetch(`${col(orgId, collectionId)}/documents/${encodeURIComponent(documentId)}`, fetchOpts({ headers: authedHeaders() }));
  return asJson<KbDocumentDetail>(res, 'getDocument');
}

/** KNO-06 (ADR 1286) — one passage of a document, as the chunker cuts it, with where it
 *  sits in the document's text (absent when it could not be placed). */
export interface KbPassage {
  documentId: string; title: string; chunkIndex: number; text: string; headingPath: string[];
  pageNumber?: number; fingerprint: string; start?: number; end?: number;
}
/** A passage that is no longer in the document (404), apart from a failed read. */
export class KbPassageMissing extends Error {}
export async function getPassage(orgId: string, collectionId: string, documentId: string, chunkIndex: number): Promise<KbPassage> {
  const res = await fetch(`${col(orgId, collectionId)}/documents/${encodeURIComponent(documentId)}/passages/${chunkIndex}`, fetchOpts({ headers: authedHeaders() }));
  if (res.status === 404) throw new KbPassageMissing('passage not found');
  return asJson<KbPassage>(res, 'getPassage');
}

export async function ingestText(orgId: string, collectionId: string, title: string, text: string, labels?: DocumentLabels): Promise<KbDocument> {
  const res = await fetch(`${col(orgId, collectionId)}/documents`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ title, text, ...labels }) }));
  return asJson<KbDocument>(res, 'ingestText');
}

/** Ingest an uploaded file (text/PDF/DOCX) — the bytes are extracted to text
 *  server-side (kbService). */
/** ADR 0351 P4 — ingest a web page by URL (server-side SSRF-guarded fetch +
 *  readable extraction; the document is fenced untrusted). */
export async function ingestUrl(orgId: string, collectionId: string, url: string, title?: string, labels?: DocumentLabels): Promise<KbDocument> {
  const res = await fetch(`${col(orgId, collectionId)}/documents`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ url, ...(title ? { title } : {}), ...labels }) }));
  return asJson<KbDocument>(res, 'ingestUrl');
}

/** ADR 0351 P4 — set the collection's enrichment mode (backend merges). */
export async function setEnrichmentMode(orgId: string, collectionId: string, enrichment: EnrichmentMode): Promise<KbCollection> {
  const res = await fetch(`${col(orgId, collectionId)}/retrieval`, fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify({ enrichment }) }));
  return (await asJson<{ collection: KbCollection }>(res, 'setEnrichmentMode')).collection;
}

export async function ingestFile(orgId: string, collectionId: string, input: { title: string; contentBase64: string; contentType: string } & DocumentLabels): Promise<KbDocument> {
  const res = await fetch(`${col(orgId, collectionId)}/documents`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) }));
  return asJson<KbDocument>(res, 'ingestFile');
}


/** ADR 0398 P2 — the result of ingesting a whole media collection (itemized skips). */
export interface IngestMediaCollectionResult {
  ingested: number;
  skipped: Array<{ assetId: string; name: string; reason: string }>;
}

/** ADR 0398 P2 — ingest every extractable asset of a media collection as untrusted-fenced,
 *  stable-id KB documents (idempotent). One-shot snapshot; non-extractable assets are
 *  reported in `skipped` with a per-asset reason. */
export async function ingestMediaCollection(orgId: string, collectionId: string, mediaCollectionId: string, labels?: DocumentLabels): Promise<IngestMediaCollectionResult> {
  const res = await fetch(`${col(orgId, collectionId)}/ingest-media-collection`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ mediaCollectionId, ...labels }) }));
  return asJson<IngestMediaCollectionResult>(res, 'ingestMediaCollection');
}

// ── ADR 0398 P3 — per-collection embedding spec + reindex ──
export type EmbeddingProvider = 'local' | 'openai' | 'google' | 'cohere';
export interface EmbeddingSpec { provider: EmbeddingProvider; model?: string; dims?: number; credentialRef?: string }
/** `cutting-over` (ADR 0643 R4) — a live, millisecond-scale state between the last
 *  batch and the namespace flip; treated as active, never as terminal. */
export type ReindexStatus = 'running' | 'paused' | 'cutting-over' | 'done' | 'failed' | 'cancelled';
export interface ReindexJob {
  collectionId: string; targetSpec: EmbeddingSpec; fromSig: string; toSig: string;
  totalChunks: number; embeddedChunks: number; status: ReindexStatus;
  costEstimateTokens: number; costSpentTokens: number; error?: string; startedAt: string; updatedAt: string;
}

const reindexBase = (orgId: string, collectionId: string): string => `${col(orgId, collectionId)}/reindex`;

/** Start a reindex to a new embedding spec (admin). Returns the running job. */
export async function startReindex(orgId: string, collectionId: string, embeddingSpec: EmbeddingSpec): Promise<ReindexJob> {
  const res = await fetch(reindexBase(orgId, collectionId), fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ embeddingSpec }) }));
  return asJson<ReindexJob>(res, 'startReindex');
}

/** Drive the reindex forward by a bounded batch (admin). The FE calls this in a loop. */
export async function drainReindex(orgId: string, collectionId: string): Promise<ReindexJob> {
  const res = await fetch(`${reindexBase(orgId, collectionId)}/drain`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({}) }));
  return asJson<ReindexJob>(res, 'drainReindex');
}

export async function cancelReindex(orgId: string, collectionId: string): Promise<ReindexJob> {
  const res = await fetch(`${reindexBase(orgId, collectionId)}/cancel`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({}) }));
  return asJson<ReindexJob>(res, 'cancelReindex');
}

export async function getReindexJob(orgId: string, collectionId: string): Promise<ReindexJob | null> {
  const res = await fetch(reindexBase(orgId, collectionId), fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ job: ReindexJob | null }>(res, 'getReindexJob')).job;
}

/** KNO-02 — read a web-page document's address again. `changed` is false when the
 *  page reads the same (only its checked date moves). */
export async function refreshDocument(orgId: string, collectionId: string, documentId: string): Promise<{ changed: boolean; document: KbDocument }> {
  const res = await fetch(`${col(orgId, collectionId)}/documents/${encodeURIComponent(documentId)}/refresh`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: '{}' }));
  if (!res.ok) throw await requestError(res, 'refreshDocument');
  return (await res.json()) as { changed: boolean; document: KbDocument };
}

export async function deleteDocument(orgId: string, collectionId: string, documentId: string): Promise<void> {
  const res = await fetch(`${col(orgId, collectionId)}/documents/${encodeURIComponent(documentId)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok) throw await requestError(res, 'deleteDocument');
}

/** ADR 1250 — change one document's folder and tags. A group that is sent replaces that
 *  group; everything left out stays as it is. Nothing is indexed again. */
export async function updateDocumentLabels(orgId: string, collectionId: string, documentId: string, change: LabelChange): Promise<KbDocument> {
  const res = await fetch(`${col(orgId, collectionId)}/documents/${encodeURIComponent(documentId)}`, fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify(change) }));
  return asJson<KbDocument>(res, 'updateDocumentLabels');
}

export interface BulkLabelChange { folder?: string | null; addTags?: DocumentTags; removeTags?: DocumentTags }
export type BulkLabelFailure = { documentId: string; reason: 'not_found' | 'conflict' | 'tag_limit' | 'write_failed' };
export interface BulkLabelResult { updated: KbDocument[]; failed: BulkLabelFailure[] }

/** ADR 1250 — the same change to many documents. Each is written on its own, so some can
 *  succeed while others fail, and the result names both. */
export async function bulkUpdateDocumentLabels(orgId: string, collectionId: string, documentIds: string[], change: BulkLabelChange): Promise<BulkLabelResult> {
  const res = await fetch(`${col(orgId, collectionId)}/documents/labels`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ documentIds, ...change }) }));
  return asJson<BulkLabelResult>(res, 'bulkUpdateDocumentLabels');
}

export async function search(orgId: string, collectionId: string, query: string, topK = 8, filter?: DocumentFilter): Promise<SearchHit[]> {
  const res = await fetch(`${col(orgId, collectionId)}/search`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ query, topK, ...filter }) }));
  return (await asJson<{ results: SearchHit[] }>(res, 'search')).results;
}

/** ADR 1309 D2 — one passage from a search of the whole library of an org. */
export interface LibraryHit {
  collectionId: string;
  collectionName: string;
  documentId: string;
  title: string;
  /** The passage's index in its document, for `?passage=`; null when unknown. */
  chunkIndex: number | null;
  text: string;
  headingPath: string[];
  pageNumber: number | null;
  relevance: number;
}

/** ADR 1309 D2 — search every collection of the org the caller may read, ranked together. */
export async function searchLibrary(orgId: string, query: string, topK = 12): Promise<LibraryHit[]> {
  const res = await fetch(`${base(orgId)}/search`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ query, topK }) }));
  return (await asJson<{ results: LibraryHit[] }>(res, 'searchLibrary')).results;
}

export async function ragQuery(orgId: string, collectionId: string, query: string, topK = 8, filter?: DocumentFilter, opts?: { minScore?: number }): Promise<RagResult> {
  const res = await fetch(`${col(orgId, collectionId)}/rag`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ query, topK, ...filter, ...(opts?.minScore !== undefined ? { minScore: opts.minScore } : {}) }) }));
  return asJson<RagResult>(res, 'ragQuery');
}

// ── ADR 1283 (KNO-03) — a document's structure, and corrections to its text ──
export type FactKind = 'percent' | 'money' | 'date' | 'number';
export interface DocumentStructure {
  revision: number;
  title: string;
  pages: number;
  headings: Array<{ level: number; text: string; offset: number; page?: number }>;
  tables: Array<{ offset: number; page?: number; heading?: string; rows: string[][]; truncated: boolean }>;
  facts: Array<{ text: string; kinds: FactKind[]; offset: number; page?: number; heading?: string }>;
  truncated: { headings: number; tables: number; facts: number } | null;
  corrected?: { count: number; lastAt: string };
}
export interface CorrectionEdit { find: string; replace: string }

/** A refused correction, with the server's reason (`revision_conflict`,
 *  `edit_not_found`, `edit_ambiguous`, `edit_invalid`, `edit_empties`, …). */
export class KbCorrectionError extends KbRequestError {
  constructor(message: string, status: number, readonly reason?: string) { super(message, status); this.name = 'KbCorrectionError'; }
}

export async function getDocumentStructure(orgId: string, collectionId: string, documentId: string): Promise<DocumentStructure> {
  const res = await fetch(`${col(orgId, collectionId)}/documents/${encodeURIComponent(documentId)}/structure`, fetchOpts({ headers: authedHeaders() }));
  return asJson<DocumentStructure>(res, 'getDocumentStructure');
}

/** Replace exact passages of the document's text, against the revision that was read. */
export async function correctDocument(orgId: string, collectionId: string, documentId: string, edits: CorrectionEdit[], expectedRevision: number): Promise<{ applied: number; document: KbDocument & { revision?: number } }> {
  const res = await fetch(`${col(orgId, collectionId)}/documents/${encodeURIComponent(documentId)}/corrections`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ edits, expectedRevision }) }));
  if (!res.ok) {
    let body: { message?: string; details?: { reason?: string } } = {};
    try { body = (await res.json()) as typeof body; } catch { /* non-JSON */ }
    throw new KbCorrectionError(body.message || `correctDocument returned ${res.status}`, res.status, body.details?.reason);
  }
  return (await res.json()) as { applied: number; document: KbDocument & { revision?: number } };
}

// ── ADR 1285 (KNO-13) — who may read, and which brands ──
export interface AccessOptions {
  roles: Array<{ roleId: string; name: string; builtIn: boolean }>;
  brands: Array<{ brandId: string; name: string; archived: boolean }>;
}
export async function getAccessOptions(orgId: string): Promise<AccessOptions> {
  const res = await fetch(`${base(orgId)}/access-options`, fetchOpts({ headers: authedHeaders() }));
  return asJson<AccessOptions>(res, 'getAccessOptions');
}
/** `null` clears the restriction; `[]` keeps it to owners and admins. */
export async function setCollectionAccess(orgId: string, collectionId: string, restrictedTo: string[] | null): Promise<KbCollection> {
  const res = await fetch(`${col(orgId, collectionId)}/access`, fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ restrictedTo }) }));
  return (await asJson<{ collection: KbCollection }>(res, 'setCollectionAccess')).collection;
}
export async function setCollectionBrands(orgId: string, collectionId: string, brands: string[] | null): Promise<KbCollection> {
  const res = await fetch(`${col(orgId, collectionId)}/brands`, fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ brands }) }));
  return (await asJson<{ collection: KbCollection }>(res, 'setCollectionBrands')).collection;
}
export async function setDocumentAccess(orgId: string, collectionId: string, documentId: string, restrictedTo: string[] | null): Promise<KbDocument> {
  const res = await fetch(`${col(orgId, collectionId)}/documents/${encodeURIComponent(documentId)}/access`, fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ restrictedTo }) }));
  return asJson<KbDocument>(res, 'setDocumentAccess');
}
export async function setDocumentBrands(orgId: string, collectionId: string, documentId: string, brands: string[] | null): Promise<KbDocument> {
  const res = await fetch(`${col(orgId, collectionId)}/documents/${encodeURIComponent(documentId)}/brands`, fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ brands }) }));
  return asJson<KbDocument>(res, 'setDocumentBrands');
}
