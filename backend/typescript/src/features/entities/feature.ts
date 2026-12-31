/**
 * Entities feature-package (ADR 0386) — headless content-modeling: user-defined
 * content types, taxonomies (Phase 2), generic entity CRUD/query, and (later
 * phases) the entityApi + `ctx.entities` workflow surface + node pack.
 *
 * Phase 1: types + entity CRUD behind the `entities` toggle (default OFF).
 *
 * Core-shrink W2c (ADR 1241 P5, user decision U4): this package is the PRODUCT half
 * and lives in the `content` bundle. The kernel it reads and writes (the entities
 * and taxonomy services, the kernel adapter, the system index and its upkeep sweep,
 * and the attribution eraser) is in `host/contentKernel/`, which every build ships
 * and the host boots (`routes/registerAllRoutes.ts`), because cms pages, crm rows,
 * products, tickets and tutorials are kernel rows too.
 *
 * @see docs/adr/0386-entities-headless-content-modeling.md
 */
import type { BackendFeature } from '../types.js';
import { registerMintableScopePattern } from '../developer-keys/keyPolicy.js';
import { registerToggleDefault } from '../../host/featureToggles/registry.js';
import { registerSubjectDependent } from '../../host/subjectDependents.js';
import { countEntityNamespace, purgeEntityNamespace } from '../../host/contentKernel/entitiesService.js';
import { registerEntitiesRoutes } from './routes.js';
import { registerFeatureDataPagedExporter } from '../../host/featureDataExport.js';
import { exportEntitiesDataPage } from './exportData.js';
import { registerEntitiesAgentTools } from './agentTools.js';
import { registerEntityAssetGrantProvider, registerEntityContentResolvers } from './publicRead.js';
import { buildEntitiesSurface } from './surface.js';

export const entitiesFeature: BackendFeature = {
  id: 'entities',
  registerRoutes: (deps) => {
    // ADR 0795 D3 — this feature's own key-scope grammar (`requireEntitiesScope`).
    registerMintableScopePattern(/^entities:(admin|[A-Za-z0-9_./-]+:(read|write))$/);
    registerEntitiesRoutes(deps);
    registerFeatureDataPagedExporter('entities', exportEntitiesDataPage); // ADR 1227 P5
    registerEntitiesAgentTools(); // chat-time read tools (ADR 0308 seam)
    // ADR 0407 D3 — register the entityList/entityDetail server-side resolvers
    // into the core content-section registry so the publishing prerenderer can
    // emit crawler HTML + JSON-LD for referenced entity content (features never
    // import each other; the registry mediates).
    registerEntityContentResolvers();
    registerEntityAssetGrantProvider(); // ADR 1122 — a public record's pictures
    // ADR 0847 D2 — a project's entities namespace goes with the project (the ADR 0839
    // D2 seam: purged BEFORE the project row, a throw keeps the project). Counted in
    // the project's delete preview.
    registerSubjectDependent('project', 'entities', {
      count: (tenantId, subject) => countEntityNamespace(tenantId, subject.id),
      purge: (tenantId, subject) => purgeEntityNamespace(tenantId, subject.id),
    });
    // ADR 0406 D7 — entity localization is its OWN opt-in (never riding the
    // cms-named toggle; the two features gate independently and compose the
    // same core helpers). OFF ⇒ overlay writes reject, delivery serves base
    // values only — byte-identical to the pre-localization engine.
    registerToggleDefault({
      id: 'entities-localization',
      label: 'Entity localization',
      description: 'Per-locale value overlays on localizable entity fields + locale-negotiated public delivery.',
      category: 'Platform',
      status: 'off',
      bucketUnit: 'tenant',
      salt: 'entities-localization-v1',
    });
  },
  surface: { id: 'entities', build: buildEntitiesSurface },
  requiredPacks: ['feature.entities.nodes'],
  toggleDefault: {
    id: 'entities',
    label: 'Entities',
    description: 'Headless content-modeling — user-defined content types, fields, and queryable records.',
    category: 'Platform',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'entities',
  },
};
