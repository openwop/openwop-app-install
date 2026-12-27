/**
 * Knowledge Base routes (ADR 0011) — host-extension, best-effort. Org-scoped
 * under /v1/host/openwop-app/kb/orgs/:orgId, gated by the shared `authorizeOrgScope`:
 *   read (list/get/search/rag)         → workspace:read
 *   ingest/manage (create/delete)      → workspace:write
 * Tenant+org IDOR-guarded throughout.
 *
 * @see docs/adr/0011-knowledge-base-rag.md
 */

import { OpenwopError } from '../../types.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { requireOrgScope } from '../featureRoute.js';
import { resolveSubjectAccess, levelSatisfies, type SubjectCaller } from '../../host/subjectAccess.js';
import { callerSubject } from '../../host/requestSubject.js';
import {
  createCollection,
  deleteCollection,
  deleteDocument,
  collectionQuality,
  getCollection,
  getDocument,
  documentPassage,
  ingestDocument,
  refreshUrlDocument,
  documentStructure,
  correctDocumentText,
  ingestMediaCollection,
  bulkUpdateDocumentLabels,
  updateDocumentLabels,
  listCollections,
  listDocuments,
  ragQuery, searchDetailed, searchOrgLibrary,
  resolveRetrievalMode,
  setRetrievalConfig,
  startReindex,
  drainReindex,
  cancelReindex,
  getReindexJob,
  accessOptions, setCollectionList, setDocumentList,
} from './kbService.js';
import { parseDocumentFilter, parseFilterQuery, parseNewLabels } from './documentLabels.js';


/**
 * Reject hand-edits on an AUTO-MANAGED collection (ADR 0100). A managed
 * 'Strategy KB' / 'Priority Matrix KB' is kept in sync by its owning feature; a
 * user adding/removing docs or deleting the collection via the KB API would
 * desync it (the next CRUD would silently overwrite the change). The owning
 * feature's indexer bypasses this guard — it calls kbService directly, not the
 * HTTP route.
 */
async function assertNotManaged(tenantId: string, orgId: string, collectionId: string): Promise<void> {
  const col = await getCollection(tenantId, orgId, collectionId);
  if (col?.managed) {
    throw new OpenwopError('validation_error', `This collection is managed (synced from ${col.managed}); edit the source instead.`, 400, { collectionId, managed: col.managed });
  }
}

/**
 * ADR 0608 D4 (`CPC-2`) — a collection bound to a membership-scoped Subject is
 * gated by that Subject too.
 *
 * A KB collection is an org row and these doors gate on org scope, which is
 * correct for an org resource. But `POST /projects/:id/knowledge/collections`
 * creates an ordinary org collection and binds it to the project, so a `private`
 * project's curated corpus — collection titles, document titles, and the
 * VERBATIM chunk text returned by search — was readable by any org reader who is
 * not a project member, while `/projects/:id/knowledge` 404'd that same caller.
 * Two doors, same rows, opposite answers; measured live.
 *
 * The decision (recorded in ADR 0608 D4): CONSTRAIN the KB door rather than widen
 * the project door. `col.boundSubject` is SERVER-SET at create/bind time
 * (`InternalCollectionFields`, unreachable from a network caller), and when it is
 * present the caller must additionally satisfy the ADR 0054 D5 `subjectAccess`
 * seam. Fail-closed as a uniform 404 — the same answer the project door gives, so
 * the two doors cannot disagree about existence either.
 *
 * READ is the level checked here even on write routes, deliberately: the write
 * routes already require `workspace:write` IN THE COLLECTION'S ORG, and the
 * project rule makes org-write in the project's org imply project-write. So a
 * caller who clears the route's own gate necessarily clears the subject's write
 * gate; the only thing this guard must add is the membership READ dimension.
 *
 * It is a MOUNTED GUARD, not a per-handler call, so a route added later inherits
 * it instead of having to remember it — the `CPC-8` lesson applied one level down.
 */
async function assertCollectionSubjectReadable(req: Parameters<typeof requireOrgScope>[0], collectionId: string): Promise<void> {
  const { orgId, tenantId } = await requireOrgScope(req, 'workspace:read');
  const col = await getCollection(tenantId, orgId, collectionId);
  if (!col?.boundSubject) return; // not membership-scoped ⇒ org scope is the whole rule
  const level = await resolveSubjectAccess(tenantId, col.boundSubject, callerSubject(req));
  if (level !== null && !levelSatisfies(level, 'read')) {
    throw new OpenwopError('not_found', 'Collection not found.', 404, { collectionId });
  }
}

/**
 * KBC-1 (ADR 0643 D2 precondition) — the request's caller, in the shape
 * `kbService` now gates on.
 *
 * The mounted `assertCollectionSubjectReadable` guard below STAYS: two gates that
 * agree cost one memoized resolve and a route added later cannot forget either.
 * But the routes pass the real caller through anyway rather than
 * `PREAUTHORIZED_CALLER`, so the SERVICE gate is genuinely exercised on the HTTP
 * lane too — a bypass that only ever runs on the lanes nobody tests is how the
 * gate ended up HTTP-only in the first place.
 */
const kbCaller = (req: Parameters<typeof requireOrgScope>[0]): SubjectCaller => {
  const subject = callerSubject(req);
  return { ...(subject ? { subject } : {}) };
};

/** ADR 1285 D3 — an optional brand id for retrieval; anything but a short string is refused. */
function brandIdOf(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || raw.length > 128) throw new OpenwopError('validation_error', 'brandId must be a brand id.', 400, { field: 'brandId' });
  return raw;
}

export function registerKbRoutes(deps: RouteDeps): void {
  const { app } = deps;
  const BASE = '/host/openwop-app/kb/orgs/:orgId';

  // ADR 0608 D4 (`CPC-2`) — ONE guard in front of every `/collections/:collectionId`
  // route (all methods, all sub-paths), so search / documents / rag / reindex
  // cannot each forget it.
  app.use(`${BASE}/collections/:collectionId`, (req, _res, next) => {
    void assertCollectionSubjectReadable(req, req.params.collectionId).then(() => next(), next);
  });

  // ADR 0904 P0 — the retrieval actually in force per collection (embedder, mode, index
  // freshness). `collectionQuality` reads through the gated `listCollections`, so a
  // private project's collection is absent here exactly as it is from the listing.
  app.get(`${BASE}/quality`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'workspace:read');
      res.json({ collections: await collectionQuality(tenantId, orgId, kbCaller(req)) });
    } catch (err) { next(err); }
  });

  // ── collections ──
  app.get(`${BASE}/collections`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'workspace:read');
      // ADR 0608 D4 (`CPC-2`) — the listing is a read door too: a `private`
      // project's collection NAME was published to every org reader.
      const all = await listCollections(tenantId, orgId, kbCaller(req));
      const caller = callerSubject(req);
      const memo = new Map<string, Promise<'none' | 'read' | 'write' | null>>();
      const out: typeof all = [];
      for (const col of all) {
        if (!col.boundSubject) { out.push(col); continue; }
        const key = JSON.stringify([col.boundSubject.kind, col.boundSubject.id]);
        let pending = memo.get(key);
        if (pending === undefined) { pending = resolveSubjectAccess(tenantId, col.boundSubject, caller); memo.set(key, pending); }
        const level = await pending;
        if (level === null || levelSatisfies(level, 'read')) out.push(col);
      }
      res.json({ collections: out });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/collections`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireOrgScope(req, 'workspace:write');
      // KB-1 — PICK the caller-settable fields at RUNTIME. This used to be
      // `(req.body ?? {}) as { name?: unknown; description?: unknown }`, and a TypeScript
      // cast is erased at runtime: the WHOLE body reached `createCollection`, which honors
      // `input.collectionId` and `input.managed`. Choosing your own collection id is the
      // whole attack — the managed convention is deterministic and in-tree
      // (`mgd-strategy-${orgId}`), so an org-A member with `workspace:write` could mint
      // another org's id and (before the namespace also carried the org) read its chunk
      // text.
      //
      // CORRECTION (KB-1 R2). The first version of this comment claimed the pick "closes
      // it by construction — an unknown field cannot pass, ever". FALSE, and the review
      // that found it was right: a pick at ONE route closes ONE route. `createCollection`
      // still honoured both fields, and THREE sibling routes — agent-knowledge,
      // profile-memory and projects — forward a raw `req.body` behind the same erased
      // cast. The class is now closed where it belongs, at the SERVICE: the privileged
      // fields ride `InternalCollectionFields` / `InternalDocumentFields`, a second
      // parameter no forwarded body can populate, and the service REFUSES an `input` that
      // carries one. This pick is kept as the cheap first line, not as the guarantee.
      const raw = (req.body ?? {}) as Record<string, unknown>;
      const col = await createCollection(tenantId, orgId, user.userId, { name: raw.name, description: raw.description });
      res.status(201).json(col);
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/collections/:collectionId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'workspace:read');
      const col = await getCollection(tenantId, orgId, req.params.collectionId, kbCaller(req));
      if (!col) throw new OpenwopError('not_found', 'Collection not found.', 404, { collectionId: req.params.collectionId });
      res.json(col);
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/collections/:collectionId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'workspace:write');
      await assertNotManaged(tenantId, orgId, req.params.collectionId);
      await deleteCollection(tenantId, orgId, req.params.collectionId, kbCaller(req));
      res.status(204).end();
    } catch (err) { next(err); }
  });

  // ── documents (ingest) ──
  app.get(`${BASE}/collections/:collectionId/documents`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'workspace:read');
      // ADR 1250 — `?folder=…&product=a&product=b`; nothing sent ⇒ every document.
      const filter = parseFilterQuery(req.query);
      res.json({ documents: await listDocuments(tenantId, orgId, req.params.collectionId, kbCaller(req), filter) });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/collections/:collectionId/documents`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireOrgScope(req, 'workspace:write');
      await assertNotManaged(tenantId, orgId, req.params.collectionId);
      // KB-1 — PICK, don't rest-strip. KB-CODE-11 removed `revision` here because a
      // caller-forged value corrupts the revision log the staleness seam keys off; but a
      // rest-strip closes ONE named field and lets every other one through, so
      // `documentId` (a stable id — the clobber + orphan-chunk-tail vector) and
      // `contentTrust` both still reached the service.
      //
      // CORRECTION (KB-1 R2): "the only shape that closes the class" was overstated for
      // the same reason as the create route above — `agent-knowledge/routes.ts` still
      // forwards a raw body to `ingestDocument`. The class is closed at the service via
      // `InternalDocumentFields`; this pick is the local first line.
      const raw = (req.body ?? {}) as Record<string, unknown>;
      const doc = await ingestDocument(tenantId, orgId, user.userId, req.params.collectionId, {
        title: raw.title, text: raw.text, mediaToken: raw.mediaToken, contentBase64: raw.contentBase64, contentType: raw.contentType, url: raw.url,
        folder: raw.folder, tags: raw.tags,
      }, {}, kbCaller(req));
      res.status(201).json(doc);
    } catch (err) { next(err); }
  });

  // ADR 0398 P2 — media-collection → KB bridge. Ingests a media collection's extractable
  // assets as untrusted-fenced, stable-id documents (idempotent). Itemized skip report.
  app.post(`${BASE}/collections/:collectionId/ingest-media-collection`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireOrgScope(req, 'workspace:write');
      await assertNotManaged(tenantId, orgId, req.params.collectionId);
      const raw = (req.body ?? {}) as Record<string, unknown>;
      const mediaCollectionId = raw.mediaCollectionId;
      if (typeof mediaCollectionId !== 'string' || mediaCollectionId.length === 0) {
        throw new OpenwopError('validation_error', '`mediaCollectionId` (non-empty string) is required.', 400, { field: 'mediaCollectionId' });
      }
      const result = await ingestMediaCollection(tenantId, orgId, user.userId, req.params.collectionId, mediaCollectionId, kbCaller(req), parseNewLabels({ folder: raw.folder, tags: raw.tags }));
      res.json(result);
    } catch (err) { next(err); }
  });

  // ADR 0398 P3 — versioned reindex (per-collection embedding-spec migration). ADMIN-gated
  // (it spends provider budget + rewrites a namespace). Start builds a staging namespace,
  // drain drives it in bounded batches (loop-off-host mechanism), GET reports progress.
  app.post(`${BASE}/collections/:collectionId/reindex`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'host:org:manage');
      const job = await startReindex(tenantId, orgId, req.params.collectionId, (req.body as { embeddingSpec?: unknown })?.embeddingSpec, kbCaller(req));
      res.status(202).json(job);
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/collections/:collectionId/reindex/drain`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'host:org:manage');
      const maxRaw = Number((req.body as { maxChunks?: unknown })?.maxChunks);
      const job = await drainReindex(tenantId, orgId, req.params.collectionId, Number.isFinite(maxRaw) && maxRaw > 0 ? Math.min(4096, Math.floor(maxRaw)) : undefined, kbCaller(req));
      if (!job) throw new OpenwopError('not_found', 'No reindex job for this collection.', 404, {});
      res.json(job);
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/collections/:collectionId/reindex/cancel`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'host:org:manage');
      const job = await cancelReindex(tenantId, orgId, req.params.collectionId, kbCaller(req));
      if (!job) throw new OpenwopError('not_found', 'No reindex job for this collection.', 404, {});
      res.json(job);
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/collections/:collectionId/reindex`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'workspace:read');
      res.json({ job: await getReindexJob(tenantId, orgId, req.params.collectionId, kbCaller(req)) });
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/collections/:collectionId/documents/:documentId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'workspace:read');
      const doc = await getDocument(tenantId, orgId, req.params.collectionId, req.params.documentId, kbCaller(req));
      if (!doc) throw new OpenwopError('not_found', 'Document not found.', 404, { documentId: req.params.documentId });
      res.json(doc);
    } catch (err) { next(err); }
  });

  // KNO-06 (ADR 1286) — one passage of a document, where it sits in the text, for a
  // citation that opens at the passage. The same read as the document itself.
  app.get(`${BASE}/collections/:collectionId/documents/:documentId/passages/:chunkIndex`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'workspace:read');
      const raw = String(req.params.chunkIndex);
      const chunkIndex = /^\d{1,6}$/.test(raw) ? Number(raw) : -1;
      if (chunkIndex < 0) throw new OpenwopError('validation_error', 'chunkIndex must be a whole number.', 400, { field: 'chunkIndex' });
      const passage = await documentPassage(tenantId, orgId, req.params.collectionId, req.params.documentId, chunkIndex, kbCaller(req));
      if (!passage) throw new OpenwopError('not_found', 'Passage not found.', 404, { documentId: req.params.documentId, chunkIndex });
      res.json(passage);
    } catch (err) { next(err); }
  });

  // ADR 1250 D2 — folder and tags. The same gates as the other document writes: the mounted
  // subject guard, `workspace:write` in the org, and the managed refusal (in the service).
  // ADR 1285 (KNO-13) — who may read, and which brands. Access needs the scope that
  // manages roles; brands are grounding labels and need `workspace:write`, like folders.
  app.get(`${BASE}/access-options`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'workspace:read');
      res.json(await accessOptions(tenantId, orgId));
    } catch (err) { next(err); }
  });
  app.put(`${BASE}/collections/:collectionId/access`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireOrgScope(req, 'host:members:manage');
      const raw = (req.body ?? {}) as Record<string, unknown>;
      res.json({ collection: await setCollectionList(tenantId, orgId, req.params.collectionId, 'restrictedTo', raw.restrictedTo, user.userId, kbCaller(req)) });
    } catch (err) { next(err); }
  });
  app.put(`${BASE}/collections/:collectionId/brands`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireOrgScope(req, 'workspace:write');
      const raw = (req.body ?? {}) as Record<string, unknown>;
      res.json({ collection: await setCollectionList(tenantId, orgId, req.params.collectionId, 'brands', raw.brands, user.userId, kbCaller(req)) });
    } catch (err) { next(err); }
  });
  app.put(`${BASE}/collections/:collectionId/documents/:documentId/access`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireOrgScope(req, 'host:members:manage');
      const raw = (req.body ?? {}) as Record<string, unknown>;
      res.json(await setDocumentList(tenantId, orgId, req.params.collectionId, req.params.documentId, 'restrictedTo', raw.restrictedTo, user.userId, kbCaller(req)));
    } catch (err) { next(err); }
  });
  app.put(`${BASE}/collections/:collectionId/documents/:documentId/brands`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireOrgScope(req, 'workspace:write');
      const raw = (req.body ?? {}) as Record<string, unknown>;
      res.json(await setDocumentList(tenantId, orgId, req.params.collectionId, req.params.documentId, 'brands', raw.brands, user.userId, kbCaller(req)));
    } catch (err) { next(err); }
  });

  app.patch(`${BASE}/collections/:collectionId/documents/:documentId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'workspace:write');
      const raw = (req.body ?? {}) as Record<string, unknown>;
      // KNO-10 — `reviewBy` and `expiresAt` (YYYY-MM-DD; null clears) ride the same edit.
      res.json(await updateDocumentLabels(tenantId, orgId, req.params.collectionId, req.params.documentId, { folder: raw.folder, tags: raw.tags, reviewBy: raw.reviewBy, expiresAt: raw.expiresAt }, kbCaller(req)));
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/collections/:collectionId/documents/labels`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'workspace:write');
      const raw = (req.body ?? {}) as Record<string, unknown>;
      res.json(await bulkUpdateDocumentLabels(tenantId, orgId, req.params.collectionId, {
        documentIds: raw.documentIds, folder: raw.folder, addTags: raw.addTags, removeTags: raw.removeTags,
      }, kbCaller(req)));
    } catch (err) { next(err); }
  });

  // ADR 1283 (KNO-03) — the document's headings, tables and figure-bearing statements,
  // by page; and a person's corrections to its text (exact passages, against the
  // revision they read). Read: `workspace:read`; correct: `workspace:write`, like the
  // other document writes, behind the same mounted subject guard.
  app.get(`${BASE}/collections/:collectionId/documents/:documentId/structure`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'workspace:read');
      const structure = await documentStructure(tenantId, orgId, req.params.collectionId, req.params.documentId, kbCaller(req));
      if (!structure) throw new OpenwopError('not_found', 'Document not found.', 404, { documentId: req.params.documentId });
      res.json(structure);
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/collections/:collectionId/documents/:documentId/corrections`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireOrgScope(req, 'workspace:write');
      await assertNotManaged(tenantId, orgId, req.params.collectionId);
      const raw = (req.body ?? {}) as Record<string, unknown>;
      res.json(await correctDocumentText(tenantId, orgId, req.params.collectionId, req.params.documentId, { edits: raw.edits, expectedRevision: raw.expectedRevision }, user.userId, kbCaller(req)));
    } catch (err) { next(err); }
  });

  // KNO-02 — read a web-page document's address again; replace the text only if it changed.
  app.post(`${BASE}/collections/:collectionId/documents/:documentId/refresh`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireOrgScope(req, 'workspace:write');
      await assertNotManaged(tenantId, orgId, req.params.collectionId);
      res.json(await refreshUrlDocument(tenantId, orgId, req.params.collectionId, req.params.documentId, user.userId, kbCaller(req)));
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/collections/:collectionId/documents/:documentId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'workspace:write');
      await assertNotManaged(tenantId, orgId, req.params.collectionId);
      await deleteDocument(tenantId, orgId, req.params.collectionId, req.params.documentId, kbCaller(req));
      res.status(204).end();
    } catch (err) { next(err); }
  });

  // ── retrieval ──
  // ADR 1309 D2 — search the whole library of one org: every collection the caller may
  // read, ranked together. The caller is passed through, so every gate the collection
  // search applies applies here too.
  app.post(`${BASE}/search`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'workspace:read');
      const body = (req.body ?? {}) as { query?: unknown; topK?: unknown; folder?: unknown; tags?: unknown; brandId?: unknown };
      const filter = parseDocumentFilter({ folder: body.folder, tags: body.tags });
      const results = await searchOrgLibrary(tenantId, orgId, body.query, body.topK, kbCaller(req), filter, brandIdOf(body.brandId));
      res.json({ results });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/collections/:collectionId/search`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'workspace:read');
      const body = (req.body ?? {}) as { query?: unknown; topK?: unknown; mode?: unknown; folder?: unknown; tags?: unknown; brandId?: unknown };
      const filter = parseDocumentFilter({ folder: body.folder, tags: body.tags }); // ADR 1250
      const brandId = brandIdOf(body.brandId); // ADR 1285 D3
      // Honor the collection's configured retrieval mode (ADR 0113); a request MAY
      // override per-call (e.g. the KB UI previewing a mode before saving).
      const override = body.mode === 'dense' || body.mode === 'hybrid' || body.mode === 'hybrid+rerank' ? body.mode : undefined;
      const col = await getCollection(tenantId, orgId, req.params.collectionId, kbCaller(req));
      const mode = override ?? (col ? resolveRetrievalMode(col) : 'dense');
      const { hits, embedding, rerank, skippedExpired, skippedRestricted, skippedOtherBrand } = await searchDetailed(tenantId, orgId, req.params.collectionId, body.query, body.topK, mode, kbCaller(req), filter, brandId ? { brandId } : undefined);
      res.json({
        results: hits, embedding, ...(rerank ? { rerank } : {}), ...(skippedExpired ? { skippedExpired } : {}), // KNO-10
        ...(skippedRestricted ? { skippedRestricted } : {}), ...(skippedOtherBrand ? { skippedOtherBrand } : {}), // ADR 1285
      });
    } catch (err) { next(err); }
  });

  // ADR 0113 Phase 3 — per-collection retrieval config (mode + local rerank).
  app.patch(`${BASE}/collections/:collectionId/retrieval`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireOrgScope(req, 'workspace:write');
      // KB-1 — same pick-don't-cast rule as the two routes above. `setRetrievalConfig`
      // happens to read only these four today; the cast is what would let a fifth field
      // ride in silently the moment one is added.
      const raw = (req.body ?? {}) as Record<string, unknown>;
      const col = await setRetrievalConfig(tenantId, orgId, req.params.collectionId, user.userId, {
        mode: raw.mode, rerank: raw.rerank, embedder: raw.embedder, enrichment: raw.enrichment,
      }, kbCaller(req));
      res.json({ collection: col });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/collections/:collectionId/rag`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireOrgScope(req, 'workspace:read');
      const body = (req.body ?? {}) as { query?: unknown; topK?: unknown; folder?: unknown; tags?: unknown; minScore?: unknown; brandId?: unknown };
      const brandId = brandIdOf(body.brandId); // ADR 1285 D3
      // KNO-08 — an optional relevance floor (0 to 1, on the calibrated relevance),
      // so a caller can ask "would a strict draft find this?" and read the
      // `coverage` this service decides. Absent keeps the route as it was. A value
      // that is not such a number is refused: read as "no floor", it would report
      // coverage for a question the caller did not ask.
      let floor: { minScore: number } | undefined;
      if (body.minScore !== undefined) {
        if (typeof body.minScore !== 'number' || !Number.isFinite(body.minScore) || body.minScore < 0 || body.minScore > 1) {
          throw new OpenwopError('validation_error', 'minScore must be a number from 0 to 1.', 400, { field: 'minScore' });
        }
        floor = { minScore: body.minScore };
      }
      const ragOpts = floor || brandId ? { ...floor, ...(brandId ? { brandId } : {}) } : undefined;
      res.json(await ragQuery(tenantId, orgId, req.params.collectionId, body.query, body.topK, ragOpts, kbCaller(req), parseDocumentFilter({ folder: body.folder, tags: body.tags })));
    } catch (err) { next(err); }
  });
}
