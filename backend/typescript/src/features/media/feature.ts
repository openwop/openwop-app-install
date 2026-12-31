/**
 * Media library (ADR 0007). Org-scoped collections + assets, RBAC-gated
 * (workspace:read/write via accessControl). Owns metadata only — bytes ride the
 * RFC 0055 media-asset surface behind a one-file storage adapter.
 *
 * ALWAYS-ON (ADR 0027): no `toggleDefault` — Media is core content tooling (CMS
 * sections + the front page reference its assets), retired from the toggle
 * catalog like Notifications (ADR 0010 § Correction). Routes keep their
 * org-scoped RBAC gate (`requireOrgScope`); only the toggle gate is gone.
 */

import { registerAssetOrgResolver } from '../../host/assetAccess.js';
import { registerMediaImageFacts } from '../../host/mediaImageFacts.js';
import { registerGrantAssetLookup } from '../../host/grantViewSections.js';
import { registerSocialImageResolver } from '../../host/socialAdapter.js';
import { backfillServeTokenIndexStep, clearUsageForRef, getAsset, imageFactsOfServeToken, orgOfServeTokenIndexed, ownerOfServeTokenIndexed, readAssetForGrant } from './mediaService.js';
import type { BackendFeature } from '../types.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportMediaData } from './mediaService.js';
import { registerMediaRoutes } from './routes.js';
import { registerImageGenRoutes } from './imageGenRoutes.js';
import { registerMediaAgentTools } from './agentTools.js';
import { registerSubjectDependent } from '../../host/subjectDependents.js';
import { registerAttachmentKeeper } from '../../host/currentUserTurn.js';
import { keepChatAttachment } from './uploadIntake.js';
import { registerMediaErasure } from './erasure.js';
import { buildMediaSurface } from './surface.js';

export const mediaFeature: BackendFeature = {
  id: 'media',
  // ADR 0229 — `ctx.features.media`: the narrow write surface a workflow node
  // uses to register a host-stored byte asset (serve URL) as a durable library
  // asset with lineage. Always-on ⇒ ungated at the surface seam (ADR 0027).
  surface: { id: 'media', build: buildMediaSurface },
  registerRoutes: (deps) => {
    registerFeatureDataExporter('media', exportMediaData); // ADR 1227 P5
    // ADR 1122 P1c — the asset serve route's org floor reads the library's own token index.
    // ADR 1211 D6 — `ownerOf`: the same point read, for the owner backfill's `library` source.
    registerAssetOrgResolver({ orgOf: orgOfServeTokenIndexed, ownerOf: ownerOfServeTokenIndexed, backfillStep: (cursor) => backfillServeTokenIndexStep(cursor) });
    // ADR 0953 P1b — a social image post reads its image from the post's own client org's library.
    registerSocialImageResolver(async (tenantId, orgId, assetId) => {
      const a = await getAsset(tenantId, orgId, assetId);
      return a ? { serveToken: a.serveToken, contentType: a.contentType, sizeBytes: a.sizeBytes } : null;
    });
    registerMediaImageFacts(imageFactsOfServeToken); // ADR 1370 D2
    // Issue 7217 — "used by this project" rows go with the project. They are bookkeeping,
    // not files, so the delete confirm counts none.
    registerSubjectDependent('project', 'media-usage', {
      count: async () => 0,
      purge: async (tenantId, subject) => {
        // Also runs after the project's row is gone, when its org can no longer be read.
        await clearUsageForRef(tenantId, null, 'project', subject.id);
        return 0;
      },
    });
    registerAttachmentKeeper(keepChatAttachment); // issue 7221 — a chat message's file into the library
    // ADR 1099 D11 — a portal section's file: the org's, and either the granted
    // project's own or one that needs no person to read (never another private project's).
    registerGrantAssetLookup((scope, assetId) => readAssetForGrant(scope.tenantId, scope.orgId, assetId, { kind: scope.resourceKind, id: scope.resourceId }));
    // MED2-M3 (R3) — DSAR erasure + PII declaration; registered with the routes
    // (the documents feature.ts precedent) so a tenant that used media is erasable.
    registerMediaErasure();
    registerMediaRoutes(deps);
    registerImageGenRoutes(deps); // ADR 0401 — editor-facing image-gen reach
    registerMediaAgentTools(); // XCH-HOLE-7 (round 3) — openwop:media.list (ADR 0308 seam)
  },
  requiredPacks: [
    'feature.media.nodes',
  ],
};
