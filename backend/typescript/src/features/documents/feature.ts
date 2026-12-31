/**
 * Documents & Templates feature (ADR 0053) — a versioned business-document store
 * (SOW/PRD/RFP/Epic-Brief/board-agenda) + a template library that BINDS the prompt
 * machinery to named kinds. Composes Media (bytes), KB (ingest), Sharing (links),
 * Subject-Memory + the Subject model (`ownerSubject`). Also extends the core app:
 * a `ctx.features.documents` workflow surface (ADR 0014) + `feature.documents.
 * {nodes,agents}` packs, all gated by the SAME `documents` toggle. Off by default.
 *
 * Artifact-types (RFC 0071/0075) are implemented host-side (ADR 0055): a bound
 * `artifactTypeId` is validated and the generate node emits a typed `artifact.created`.
 */

import type { BackendFeature } from '../types.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportDocumentsData } from './documentsService.js';
import { registerDocumentsRoutes } from './routes.js';
import { registerArtifactRoutes } from './artifactRoutes.js';
import { buildDocumentsSurface, DOCUMENTS_SURFACE_POLICY } from './surface.js';
import { setLaunchStudioDocumentResolver } from '../../host/launchStudioSurface.js';
import { onCanvasDeleted } from '../../host/canvasLifecycle.js';
import { getDocumentByIdForTenant, clearPromotedCanvasRefs, listDocumentsOwnedBy, deleteDocument, assetOwnerRefsOfDocuments, listDocumentsForTenant, canReadDocument, listVersions, getVersion, createTemplate } from './documentsService.js';
import { registerDocumentArtifactSource } from '../../host/documentArtifactSource.js';

/**
 * Core-shrink S5 (ADR 1241 Wave 0) — the `document:` source of the artifact
 * projection, the run-artifact store's document link, and the RFC 0142 emission
 * witness reach this feature only through `host/documentArtifactSource.ts`.
 * Idempotent; called from `registerRoutes` (boot) and by tests that drive those
 * host modules without `createApp`.
 */
export function wireDocumentArtifactSource(): void {
  registerDocumentArtifactSource({
    getById: getDocumentByIdForTenant,
    listForTenant: listDocumentsForTenant,
    canRead: canReadDocument,
    listVersions,
    getVersion,
    createEmissionTemplate: async ({ tenantId, orgId, name, artifactTypeId, createdBy }) => createTemplate({
      tenantId, orgId, name, kind: 'doc',
      outputFormat: 'markdown', promptBody: 'Produce a short conformance document.',
      artifactTypeId, createdBy,
    }),
  });
}
import { registerAssetOwnerRefSource } from '../../host/assetOwnerRefSources.js';
import { registerSubjectDependent } from '../../host/subjectDependents.js';
import { registerDocumentsAgentTools } from './agentTools.js';
import { registerDocumentsErasure } from './erasure.js';
import { registerDocumentsShareResolvers } from './shareResolver.js';

export const documentsFeature: BackendFeature = {
  id: 'documents',
  registerRoutes: (deps) => {
    registerFeatureDataExporter('documents', exportDocumentsData); // ADR 1227 P5
    wireDocumentArtifactSource();
    registerDocumentsShareResolvers(); // core-shrink S2 — this feature owns its share-link resolver(s)
    // ADR 1211 D6 — the owner backfill's `refs` source: the asset tokens each
    // document version shows, with the document's org and project.
    registerAssetOwnerRefSource('documents', assetOwnerRefsOfDocuments);
    registerDocumentsRoutes(deps);
    // ADR 0308 P1 — the `openwop:documents.draft` agent deliverable tool
    // (feature-registered builtin; allowlist default-deny + firewall unchanged;
    // the tool re-checks the `documents` toggle per tenant at run time).
    registerDocumentsAgentTools();
    // DOC2-B1 — subject erasure + PII classification. Registered HERE (not as a
    // module side effect) so it is greppable from the feature definition and a
    // test can assert it was wired, not merely that the handler exists.
    registerDocumentsErasure();
    // ADR 0839 D2 — a document OWNED by a project goes with the project, through the
    // one full delete (versions, rendered bytes, share links, retention hold). Its read
    // gate asks the project, so once the project is gone the document is unreachable to
    // everyone. Matched inside the tenant on the exact owner Subject, deleted with the
    // row's own org.
    registerSubjectDependent('project', 'documents', {
      count: async (tenantId, subject) => (await listDocumentsOwnedBy(tenantId, subject)).length,
      purge: async (tenantId, subject) => {
        let n = 0;
        for (const d of await listDocumentsOwnedBy(tenantId, subject)) {
          if (await deleteDocument(tenantId, d.orgId, d.documentId)) n += 1;
        }
        return n;
      },
    });
    // ADR 0069 — the chat artifact workbench: a type-neutral read/diff projection
    // over the SAME documents data (no second store), gated on this toggle.
    registerArtifactRoutes(deps);
    // ADR 0056: let launch-studio resolve a sharedArtifactRef.documentId to the
    // owned document's projection (fill-a-seam; core never imports the feature).
    setLaunchStudioDocumentResolver(async (tenantId, documentId) => {
      const d = await getDocumentByIdForTenant(tenantId, documentId);
      return d ? { documentId: d.documentId, title: d.title, status: d.status } : null;
    });
    // ADR 0350 Phase 3 follow-up (DOCS-1) — a deleted rich canvas.document must
    // not leave `promotedCanvasId` dangling on its source markdown doc. The
    // keyed canvas-lifecycle seam (comments/collab precedent): fired after the
    // canvas row is gone, best-effort, gated on the type.
    onCanvasDeleted('documents-promote', async ({ tenantId, canvasId, canvasTypeId }) => {
      if (canvasTypeId !== 'canvas.document') return;
      await clearPromotedCanvasRefs(tenantId, canvasId);
    });
  },
  // ADR 0838 D3 — writers at the HTTP doors' write tier (`DOCWF2-3`).
  surface: { id: 'documents', build: buildDocumentsSurface, orgPolicy: DOCUMENTS_SURFACE_POLICY },
  toggleDefault: {
    id: 'documents',
    label: 'Documents & Templates',
    description: 'Versioned business-document store + template library (SOW/PRD/RFP/Epic-Brief/board-agenda) with agentic generate-from-template — product feature.',
    category: 'Studio',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'documents',
  },
  requiredPacks: [
    'feature.documents.nodes', // 1.5.0 = CC-SEO-2: save-document (an upstream brief saved as a draft Document); 1.4.0 = ADR 0903: no hard-coded AI vendor (the host fills a missing provider/model); 1.3.3 = ADR 0838 DOCWF2-6: generate-from-template prose no longer claims a :fork converges; 1.3.1 = review F3: prose corrected — resume/replay converges, a :fork deliberately mints its own document (1.3.0 = WF-DOC-1/-4: deterministic generate ids; generate-from-template + render declared role:"side-effect"; 1.2.0 = ADR 0400 export formats)
    'vendor.openwop-app.documents.agents', // 1.1.0 = ADR 0838 D5: document-author allowlists openwop:documents.revise
  ],
};
