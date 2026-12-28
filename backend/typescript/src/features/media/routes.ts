/**
 * Media library feature routes (host-extension, best-effort — ADR 0007).
 *
 * Surface under /v1/host/openwop-app/media/orgs/:orgId:
 *   POST   /collections                 create a collection            [workspace:write]
 *   GET    /collections                 list collections               [workspace:read]
 *   DELETE /collections/:collectionId   delete (re-homes its assets)   [workspace:write]
 *   POST   /assets                      upload an asset                [workspace:write]
 *   GET    /assets[?collectionId|q|tag] list / search                  [workspace:read]
 *   GET    /assets/:assetId             one asset (+ serve url)        [workspace:read]
 *   PATCH  /assets/:assetId             rename / tag / move / alt-text / ownerSubject  [workspace:write]
 *
 * ADR 1211 D5.1 — `POST /assets` and `/assets/bulk` take an optional
 * `ownerSubject: {kind:'project', id}` (a project of THIS org the caller can
 * write), stamped on the library row and the bytes. An asset owned by a private
 * project the caller cannot read is absent from every route here (dropped from
 * lists, 404 by id), by the serve route's own rule (`assetProjectReader`).
 *   PUT    /assets/:assetId/sizes       smaller copies of an image (ADR 1370 D2) [workspace:write]
 *   DELETE /assets/:assetId             delete (frees bytes)           [workspace:write]
 *   POST   /assets/:assetId/use         mark used (usage tracking)     [workspace:write]
 *   POST   /assets/:assetId/alt-text    AI alt-text proposal (ADR 0363; +`accessibility` toggle) [workspace:write]
 *
 * ALWAYS-ON (ADR 0027) — there is NO toggle gate (MEDIA-CODE-7: this header
 * previously claimed toggle-gating; `authorize` below is org-scoped RBAC only).
 * AUTHORITY (ADR 0006): every route resolves the
 * caller's RFC 0049 scope IN THE PATH org (`resolveEffectiveAccess`) — read on
 * `workspace:read` (viewer+), write on `workspace:write` (editor+); a non-member
 * gets zero scopes ⇒ 403. The org must exist in the caller's tenant ⇒ 404 (IDOR
 * guard). Bytes ride the RFC 0055 capability-token surface.
 *
 * @see docs/adr/0007-media-library.md
 */

import type { Request } from 'express';
import { OpenwopError } from '../../types.js';
import { createHash } from 'node:crypto';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { requireCmsScope, type CmsScopeCtx } from '../cms/cmsScope.js';
import { requireFeatureEnabled, requireString, optionalString as optString } from '../featureRoute.js';
import type { Scope } from '../../host/accessControlService.js';
import { storeUpload, validateUpload } from './uploadIntake.js';
import * as mediaStorage from './mediaStorage.js';
import { getVerdict } from '../../host/creativeFidelity/verdictStore.js';
import {
  withOrgCapacity,
  createAsset,
  createCollection,
  deleteAsset,
  deleteCollection,
  readAssetAs,
  listAssets,
  listCollections,
  listCollectionsPage,
  findAssetByContentHash,
  mergeAssetMetadataOnDedup,
  parseFilenameTags,
  listReadablePage,
  selectAssets,
  autotagAsset,
  generateAltText,
  listUsageForAsset,
  markUsed,
  updateAsset,
  viewAsset,
  resolveAssetOwnerSubject,
  setAssetOwnerSubject,
  setAssetSizes,
  IMAGE_COPY_WIDTHS,
  assetReadFilter,
  filterReadableAssets,
  type MediaAsset,
} from './mediaService.js';
import { callerSubject } from '../../host/requestSubject.js';

/** Org-scoped RBAC gate. ADR 0027: Media is always-on, so there is no toggle
 *  gate — only the org-scoped RBAC. ADR 0817: the CMS guard, so the reserved
 *  system-site org (the public site's pages) has a Media library a super admin
 *  can use; every other org goes through the shared `requireOrgScope`. */
const authorize = (req: Request, scope: Scope): Promise<CmsScopeCtx> =>
  requireCmsScope(req, scope);

/** ADR 1211 D5.1 — the request's project filter for library reads (the serve
 *  route's rule), so a list or get never hands out a URL the serve route refuses. */
const readFilterOf = (req: Request, tenantId: string): ((a: MediaAsset) => Promise<boolean>) => assetReadFilter(tenantId, callerSubject(req));

/** Get one asset the caller may read, else the uniform 404. */
async function getReadableAsset(req: Request, tenantId: string, orgId: string, assetId: string): Promise<MediaAsset> {
  const asset = await readAssetAs(tenantId, orgId, assetId, callerSubject(req));
  if (!asset) throw new OpenwopError('not_found', 'Asset not found.', 404, { assetId });
  return asset;
}

/** #5928 — the opt-in page of a list route: present only when `limit` or `cursor` is. */
function pagingOf(req: Request): { limit?: number; cursor?: string } | null {
  const rawLimit = optString(req.query.limit);
  const cursor = optString(req.query.cursor);
  if (rawLimit === undefined && cursor === undefined) return null;
  const limit = rawLimit === undefined ? undefined : Number(rawLimit);
  if (limit !== undefined && !Number.isFinite(limit)) {
    throw new OpenwopError('validation_error', 'Query `limit` MUST be a number (1–200).', 400, { limit: rawLimit });
  }
  return { ...(limit !== undefined ? { limit } : {}), ...(cursor ? { cursor } : {}) };
}

export function registerMediaRoutes(deps: RouteDeps): void {
  const { app } = deps;
  const BASE = '/host/openwop-app/media/orgs/:orgId';

  // ── Collections ──
  app.post(`${BASE}/collections`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authorize(req, 'workspace:write');
      const name = requireString((req.body as { name?: unknown })?.name, 'name');
      res.status(201).json(await createCollection(tenantId, orgId, name, user.userId));
    } catch (err) {
      next(err);
    }
  });

  app.get(`${BASE}/collections`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorize(req, 'workspace:read');
      // #5928 — `?limit=`/`?cursor=` opt into a keyset page (`nextCursor` when more);
      // without them the response is the whole org list, as every client expects.
      const paging = pagingOf(req);
      res.json(paging ? await listCollectionsPage(tenantId, orgId, paging) : { collections: await listCollections(tenantId, orgId) });
    } catch (err) {
      next(err);
    }
  });

  app.delete(`${BASE}/collections/:collectionId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorize(req, 'workspace:write');
      const result = await deleteCollection(tenantId, orgId, req.params.collectionId);
      if (!result) throw new OpenwopError('not_found', 'Collection not found.', 404, { collectionId: req.params.collectionId });
      res.json({ deleted: result });
    } catch (err) {
      next(err);
    }
  });

  // ── Assets ──
  app.post(`${BASE}/assets`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authorize(req, 'workspace:write');
      const body = (req.body ?? {}) as { contentBase64?: unknown; contentType?: unknown; name?: unknown; collectionId?: unknown; tags?: unknown; lineage?: unknown; marketing?: unknown; ownerSubject?: unknown };
      const contentBase64 = requireString(body.contentBase64, 'contentBase64');
      const name = requireString(body.name, 'name');
      // ADR 1211 D5.1 — an optional owning project, validated before anything is stored.
      const ownerSubject = await resolveAssetOwnerSubject(tenantId, orgId, body.ownerSubject, { subject: user.userId });
      const { asset, deduplicated } = await storeUpload({
        tenantId, orgId, userId: user.userId, contentBase64, name,
        contentType: requireString(body.contentType, 'contentType'),
        ...(optString(body.collectionId) ? { collectionId: optString(body.collectionId) } : {}),
        ...(ownerSubject ? { ownerSubject } : {}),
        tags: body.tags,
        // ADR 0229 — optional provenance (derivedFrom / generatedBy:'ai' /
        // prompt / model / rightsNote); sanitized + bounded in the service.
        ...(body.lineage !== undefined ? { lineage: body.lineage } : {}),
        // ADR 0352 P1 — optional typed marketing facet.
        ...(body.marketing !== undefined ? { marketing: body.marketing } : {}),
      });
      if (deduplicated) res.status(200).json({ ...viewAsset(asset), deduplicated: true });
      else res.status(201).json(viewAsset(asset));
    } catch (err) {
      next(err);
    }
  });

  // ADR 0352 P2 — bulk upload: ≤20 items per call, each through the SAME
  // validate→dedup→capacity→store→create pipeline (no second write path).
  // Deterministic filename parsing seeds tags (`product_angle_persona.ext`).
  app.post(`${BASE}/assets/bulk`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authorize(req, 'workspace:write');
      const body = (req.body ?? {}) as { items?: unknown; collectionId?: unknown; ownerSubject?: unknown };
      const items = Array.isArray(body.items) ? body.items : [];
      // ADR 1211 D5.1 — one owning project for every item, validated once, up front.
      const ownerSubject = await resolveAssetOwnerSubject(tenantId, orgId, body.ownerSubject, { subject: user.userId });
      if (items.length === 0 || items.length > 20) {
        throw new OpenwopError('validation_error', '`items` MUST hold 1–20 uploads.', 400, { field: 'items' });
      }
      const results: Array<Record<string, unknown>> = [];
      for (const raw of items) {
        const it = (raw ?? {}) as { contentBase64?: unknown; contentType?: unknown; name?: unknown; tags?: unknown };
        try {
          const contentBase64 = requireString(it.contentBase64, 'contentBase64');
          const name = requireString(it.name, 'name');
          const { decodedBytes, contentType } = validateUpload(contentBase64, requireString(it.contentType, 'contentType'));
          const contentHash = createHash('sha256').update(Buffer.from(contentBase64, 'base64')).digest('hex');
          const existing = await findAssetByContentHash(tenantId, orgId, contentHash, optString(body.collectionId), ownerSubject);
          if (existing) {
            // MEDIA-CODE-5 — merge the item's EXPLICIT tags into the existing row.
            const merged = await mergeAssetMetadataOnDedup(existing, { tags: it.tags });
            results.push({ name, status: 'deduplicated', asset: viewAsset(merged) });
            continue;
          }
          const fileTags = parseFilenameTags(name);
          const givenTags = Array.isArray(it.tags) ? it.tags.filter((t): t is string => typeof t === 'string') : [];
          const asset = await withOrgCapacity(tenantId, orgId, decodedBytes, async () => {
            const stored = await mediaStorage.put(tenantId, { contentBase64, contentType, owner: { orgId, ...(ownerSubject ? { ownerSubject } : {}) } }); // ADR 1211 D4/D5.1
            return createAsset({
              tenantId, orgId,
              ...(optString(body.collectionId) ? { collectionId: optString(body.collectionId) } : {}),
              ...(ownerSubject ? { ownerSubject } : {}),
              name, contentType,
              sizeBytes: stored.sizeBytes, storageRef: stored.storageRef, serveToken: stored.serveToken,
              tags: [...givenTags, ...fileTags],
              uploadedBy: user.userId,
              contentHash,
              bytes: Buffer.from(contentBase64, 'base64'), // #5928 ask 4 — width/height from the header
            });
          });
          results.push({ name, status: 'created', asset: viewAsset(asset) });
        } catch (err) {
          results.push({ name: typeof it.name === 'string' ? it.name : '', status: 'error', message: err instanceof Error ? err.message : 'upload failed' });
        }
      }
      res.status(207).json({ results });
    } catch (err) {
      next(err);
    }
  });

  // ADR 0352 P4 — weighted selection (read-only ranking; body carries criteria).
  app.post(`${BASE}/assets/select`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorize(req, 'workspace:read');
      const body = (req.body ?? {}) as { product?: unknown; industry?: unknown; useCase?: unknown; personaIds?: unknown; collectionId?: unknown; limit?: unknown };
      const result = await selectAssets(tenantId, orgId, {
        ...(optString(body.product) ? { product: optString(body.product) } : {}),
        ...(optString(body.industry) ? { industry: optString(body.industry) } : {}),
        ...(optString(body.useCase) ? { useCase: optString(body.useCase) } : {}),
        ...(Array.isArray(body.personaIds) ? { personaIds: body.personaIds.filter((x): x is string => typeof x === 'string') } : {}),
        ...(optString(body.collectionId) ? { collectionId: optString(body.collectionId) } : {}),
        ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
      }, readFilterOf(req, tenantId)); // ADR 1211 D5.1
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get(`${BASE}/assets`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorize(req, 'workspace:read');
      const filter = {
        ...(optString(req.query.collectionId) ? { collectionId: String(req.query.collectionId) } : {}),
        ...(optString(req.query.q) ? { q: String(req.query.q) } : {}),
        ...(optString(req.query.tag) ? { tag: String(req.query.tag) } : {}),
      };
      // #5928 — `?limit=`/`?cursor=` opt into a keyset page of the org's (or the
      // collection's) index slice: `{ assets, nextCursor?, total? }`. Without them the
      // response is unchanged (`{ assets }`, the whole filtered list; every frontend
      // caller relies on that), now read from the org's slice instead of the tenant's.
      const paging = pagingOf(req);
      if (paging) {
        const page = await listReadablePage(tenantId, orgId, { ...filter, ...paging }, callerSubject(req)); // ADR 1211 D5.1
        res.json({ ...page, assets: page.assets.map(viewAsset) });
        return;
      }
      res.json({ assets: (await filterReadableAssets(await listAssets(tenantId, orgId, filter), readFilterOf(req, tenantId))).map(viewAsset) }); // ADR 1211 D5.1
    } catch (err) {
      next(err);
    }
  });

  app.get(`${BASE}/assets/:assetId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorize(req, 'workspace:read');
      res.json(viewAsset(await getReadableAsset(req, tenantId, orgId, req.params.assetId))); // ADR 1211 D5.1
    } catch (err) {
      next(err);
    }
  });

  app.patch(`${BASE}/assets/:assetId`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authorize(req, 'workspace:write');
      const body = (req.body ?? {}) as { name?: unknown; tags?: unknown; collectionId?: unknown; lineage?: unknown; marketing?: unknown; renditions?: unknown; altText?: unknown; altTextSource?: unknown; ownerSubject?: unknown };
      // ADR 1211 D5.1 — a project asset the caller cannot read is absent to every verb.
      await getReadableAsset(req, tenantId, orgId, req.params.assetId);
      // ADR 1211 D5.1 — `ownerSubject` (an object, or null to clear) re-points the
      // asset and re-stamps its bytes; write on both the old and the new project.
      if ('ownerSubject' in body) {
        const moved = await setAssetOwnerSubject(tenantId, orgId, req.params.assetId, body.ownerSubject, { subject: user.userId });
        if (!moved) throw new OpenwopError('not_found', 'Asset not found.', 404, { assetId: req.params.assetId });
      }
      const patch: { name?: string; tags?: unknown; collectionId?: string | null; lineage?: unknown; marketing?: unknown; renditions?: unknown; altText?: string | null; altTextSource?: unknown } = {};
      if (typeof body.name === 'string') patch.name = body.name;
      if (body.tags !== undefined) patch.tags = body.tags;
      if ('lineage' in body) patch.lineage = body.lineage; // ADR 0229 — null clears
      if ('marketing' in body) patch.marketing = body.marketing; // ADR 0352 P1 — null clears
      if ('renditions' in body) patch.renditions = body.renditions; // ADR 0352 P5 — null clears
      if ('altText' in body) patch.altText = body.altText === null ? null : typeof body.altText === 'string' ? body.altText : ''; // ADR 0363 P1 — null clears
      if ('altTextSource' in body) patch.altTextSource = body.altTextSource; // ADR 0363 P1 — validated in updateAsset
      if ('collectionId' in body) patch.collectionId = body.collectionId === null ? null : optString(body.collectionId) ?? null;
      const updated = await updateAsset(tenantId, orgId, req.params.assetId, patch);
      if (!updated) throw new OpenwopError('not_found', 'Asset not found.', 404, { assetId: req.params.assetId });
      res.json(viewAsset(updated));
    } catch (err) {
      next(err);
    }
  });

  // ADR 1370 D2 — the browser that uploads an image also makes its smaller copies. Each
  // is checked from its own bytes; one that does not fit the image is left out, so the
  // answer's `sizes` says what was kept.
  app.put(`${BASE}/assets/:assetId/sizes`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorize(req, 'workspace:write');
      await getReadableAsset(req, tenantId, orgId, req.params.assetId); // ADR 1211 D5.1
      const raw = (req.body as { sizes?: unknown } | undefined)?.sizes;
      if (!Array.isArray(raw) || raw.length === 0 || raw.length > IMAGE_COPY_WIDTHS.length) {
        throw new OpenwopError('validation_error', `\`sizes\` must hold 1 to ${IMAGE_COPY_WIDTHS.length} images.`, 400, { field: 'sizes' });
      }
      const offered = raw.map((r) => {
        const contentBase64 = requireString((r as { contentBase64?: unknown } | null)?.contentBase64, 'contentBase64');
        return { contentBase64, contentType: validateUpload(contentBase64, requireString((r as { contentType?: unknown }).contentType, 'contentType')).contentType };
      });
      const updated = await setAssetSizes(tenantId, orgId, req.params.assetId, offered);
      if (!updated) throw new OpenwopError('not_found', 'Asset not found.', 404, { assetId: req.params.assetId });
      res.json(viewAsset(updated));
    } catch (err) {
      next(err);
    }
  });

  app.delete(`${BASE}/assets/:assetId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorize(req, 'workspace:write');
      await getReadableAsset(req, tenantId, orgId, req.params.assetId); // ADR 1211 D5.1
      const ok = await deleteAsset(tenantId, orgId, req.params.assetId);
      if (!ok) throw new OpenwopError('not_found', 'Asset not found.', 404, { assetId: req.params.assetId });
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // ADR 0352 P3 — AI auto-tag proposal (suggest-confirm; apply via PATCH).
  app.post(`${BASE}/assets/:assetId/autotag`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorize(req, 'workspace:write');
      await getReadableAsset(req, tenantId, orgId, req.params.assetId); // ADR 1211 D5.1
      const proposal = await autotagAsset(tenantId, orgId, req.params.assetId);
      res.json({ proposal });
    } catch (err) {
      next(err);
    }
  });

  // ADR 0363 P1 — AI alt-text proposal (suggest-confirm; apply via PATCH). Media
  // is always-on, but this route is gated on the `accessibility` toggle (the
  // accessibility feature owns the switch; the generation logic lives here beside
  // autotag, where the byte + vision seams already are).
  app.post(`${BASE}/assets/:assetId/alt-text`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, 'accessibility', 'Accessibility');
      const { user, orgId, tenantId } = await authorize(req, 'workspace:write');
      await getReadableAsset(req, tenantId, orgId, req.params.assetId); // ADR 1211 D5.1
      const proposal = await generateAltText(tenantId, orgId, req.params.assetId, { subject: callerSubject(req), actingSubject: user.userId });
      res.json({ proposal });
    } catch (err) {
      next(err);
    }
  });

  app.post(`${BASE}/assets/:assetId/use`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorize(req, 'workspace:write');
      await getReadableAsset(req, tenantId, orgId, req.params.assetId); // ADR 1211 D5.1
      const updated = await markUsed(tenantId, orgId, req.params.assetId);
      if (!updated) throw new OpenwopError('not_found', 'Asset not found.', 404, { assetId: req.params.assetId });
      res.json(viewAsset(updated));
    } catch (err) {
      next(err);
    }
  });

  // "Used by" — the documents referencing this asset (ADR 0206 usage refs; the
  // reference graph supersedes the bare usageCount as the asset-detail source).
  // ADR 0945 P5 — the provenance drawer's read: the asset's generation stamp,
  // its fidelity verdict (from the verdict STORE, this org only), and each
  // source resolved IN THIS ORG (a source elsewhere or deleted reads
  // `present:false`, never its existence). Hashes and ids only; no prompt text.
  app.get(`${BASE}/assets/:assetId/provenance`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorize(req, 'workspace:read');
      const asset = await getReadableAsset(req, tenantId, orgId, req.params.assetId); // ADR 1211 D5.1
      const g = asset.lineage?.grounding;
      const verdict = g?.fidelity ? await getVerdict(tenantId, orgId, g.fidelity.verdictId).catch(() => null) : null;
      const sources = await Promise.all((g?.sources ?? []).map(async (src) => {
        const a = await readAssetAs(tenantId, orgId, src.assetId, callerSubject(req)); // ADR 1211 D5.1 — an unreadable source reads `present:false`
        return a && (!a.contentHash || a.contentHash === src.sha256) // rows predating the hash facet carry none
          ? { assetId: src.assetId, sha256: src.sha256, present: true, name: a.name, contentType: a.contentType, serveUrl: viewAsset(a).serveUrl }
          : { assetId: src.assetId, sha256: src.sha256, present: false };
      }));
      res.json({
        assetId: asset.assetId,
        generatedBy: asset.lineage?.generatedBy ?? null,
        grounding: g ?? null,
        sources,
        verdict: verdict
          ? { verdictId: verdict.verdictId, assetSha256: verdict.assetSha256, outcome: verdict.outcome, mode: verdict.mode, checks: verdict.checks, ...(verdict.judge ? { judge: verdict.judge } : {}), rulesetVersion: verdict.rulesetVersion, checkedAt: verdict.checkedAt }
          : null,
      });
    } catch (err) {
      next(err);
    }
  });

  app.get(`${BASE}/assets/:assetId/usage`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authorize(req, 'workspace:read');
      await getReadableAsset(req, tenantId, orgId, req.params.assetId); // ADR 1211 D5.1
      const usage = await listUsageForAsset(tenantId, orgId, req.params.assetId);
      if (!usage) throw new OpenwopError('not_found', 'Asset not found.', 404, { assetId: req.params.assetId });
      res.json({ usage });
    } catch (err) {
      next(err);
    }
  });
}
