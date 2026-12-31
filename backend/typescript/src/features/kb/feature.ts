/**
 * Knowledge Base / RAG (ADR 0011). Org-scoped collections + documents, an
 * ingest→chunk→embed→index pipeline, and semantic retrieval with citations.
 * COMPOSES existing host surfaces (the `db.vector` store + the deterministic
 * `embedText` embedder) rather than reinventing a vector store; sources are
 * pasted text or Media-Library asset tokens (ADR 0007). RBAC-gated
 * (workspace:read for search, workspace:write to ingest/manage). A `kb` toggle,
 * off by default (a new product surface).
 */

import type { BackendFeature } from '../types.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportKbData } from './kbService.js';
import { setKnowledgeBackend } from '../../host/knowledgeSurface.js';
import { registerKbRoutes } from './routes.js';
import { KB_FILE_TEXT, KB_REINDEX_JOB_PREFIX, readableDocumentTitles, tenantRetrieve, TENANT_SCOPED_KB_ORGS } from './kbService.js';
import { registerScheduledJobFireGate } from '../../host/scheduledJobFireGates.js';
import { registerKnowledgeTitleLister } from '../../host/knowledgePassages.js';
import { registerFileTextDefaults } from '../../host/fileTextExtraction.js';
import { buildKbSurface } from './surface.js';
import { assertHostEmbedderBootConfig, registerKbEmbeddingBudget } from './embedBudget.js';
import { assertVertexRerankBootConfig } from './vertexReranker.js';
import { assertDocAiBootConfig } from './parsers/documentAi.js';
import { registerKbShareResolvers } from './shareResolver.js';

export const kbFeature: BackendFeature = {
  id: 'kb',
  registerRoutes: (deps) => {
    registerFeatureDataExporter('kb', exportKbData); // ADR 1227 P5
    registerKbShareResolvers(); // core-shrink S2 — this feature owns its share-link resolver(s)
    // ADR 0904 D1 — refuse to boot with operator-funded embeddings and no daily cap.
    assertHostEmbedderBootConfig();
    registerKbEmbeddingBudget();
    assertVertexRerankBootConfig(); // ADR 0904 D8 — no operator-funded reranking uncapped
    assertDocAiBootConfig(); // ADR 0904 D6 — no operator-funded parsing uncapped, no malformed processor
    registerKbRoutes(deps);
    // Reserve the reindex driver's id prefix. The job carries no `featureId` on purpose
    // (kb has no toggle to resolve), so this gate must let every fire through: a skip
    // here would stop the rebuild with nothing but an info log.
    registerScheduledJobFireGate('kb-reindex', {
      owns: (job) => job.jobId.startsWith(KB_REINDEX_JOB_PREFIX),
      gate: async () => null,
      refusal: 'dispatch-error',
      reservedJobIdPrefix: KB_REINDEX_JOB_PREFIX,
      managedBy: { id: 'kb-reindex', message: 'This schedule rebuilds a knowledge collection. Cancel the rebuild from the collection.' },
    });
    // Back the `ctx.knowledge` host surface with the REAL tenant KB store (ADR
    // 0014 Phase 0 — the feature owns its infra, like notifications' emit
    // backend). Closes the ADR-0011 open question; falls back to the seeded demo
    // corpus for tenants with no KB / KB disabled.
    setKnowledgeBackend({ retrieve: tenantRetrieve });
    // ADR 1195 D3 (folded with ADR 1197 D3) — the bounded file-text seam parses with
    // the host parser; the KB supplies its defaults: Document AI and the AI that OCRs.
    registerFileTextDefaults(KB_FILE_TEXT);
    // KNO-06 (ADR 1286) — a feature citing passages names only the documents the viewer may read.
    registerKnowledgeTitleLister(readableDocumentTitles);
  },
  // Face 2 (ADR 0014 Phase 1): the typed `ctx.features.kb` workflow surface.
  // ADR 0832 D2 — `_team` and feature-declared namespaces are tenant-level, not orgs: the
  // seam's org floor passes them by name on this surface and nowhere else.
  surface: { id: 'kb', build: buildKbSurface, orgPolicy: { tenantScopedOrgs: TENANT_SCOPED_KB_ORGS } },
  // No toggleDefault → always-on (ADR 0010/0024 graduation; toggle removed, gates open).
  // Face 3 (ADR 0014 Phase 2/3): the node pack over ctx.features.kb + the agent
  // pack tool-allowlisted to those nodes. Declared here, so featurePackRefs()
  // installs them at boot (Phase 0); the eager agent loader registers the agent.
  requiredPacks: [
    'feature.kb.nodes',
    'vendor.openwop-app.kb.agents',
  ],
};
