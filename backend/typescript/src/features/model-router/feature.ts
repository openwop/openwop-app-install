/**
 * Rule-based per-turn model router (ADR 0130, ADR 1016). Chooses a {provider,model}
 * for each chat exchange from the WORKSPACE's rule set in front of dispatch (ADR
 * 0067), among the models of the provider the conversation's key belongs to.
 * Decided per exchange and never stamped (ADR 1016 D3).
 *
 * Toggle: `model-router`, default ON, per tenant (ADR 0820 §8.2 — restored so it
 * can be sold in the Governance bundle). Its config routes require it. The chat
 * hot path DEGRADES rather than refuses: with the feature refused, no new route is
 * resolved and the turn keeps the run's own model (`resolveRoute.ts`). A legacy
 * route stamped on a run before ADR 1016 is still read when the conversation can
 * call it.
 *
 * @see docs/adr/0130-rule-based-model-router.md
 */
import type { BackendFeature } from '../types.js';
import { registerModelRouterRoutes } from './routes.js';
import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { registerSubjectExporter } from '../../host/subjectExport.js';
import { eraseRouterConfigSubject, exportRouterConfigSubject } from './configService.js';
import { registerConversationModelRouteResolver } from '../../host/conversationModelRouteSeam.js';
import { resolveTurnModelRoute } from './resolveRoute.js';

/**
 * Core-shrink S3 (ADR 1241 Wave 0) — the chat exchange reaches this feature's
 * per-turn router only through the host seam (`host/conversationModelRouteSeam.ts`),
 * never by import. Idempotent; called from `registerRoutes` (boot) and by tests
 * that drive the exchange without `createApp`.
 */
export function wireModelRouterSeam(): void {
  registerConversationModelRouteResolver(resolveTurnModelRoute);
}

export const modelRouterFeature: BackendFeature = {
  id: 'model-router',
  registerRoutes: (deps) => {
    wireModelRouterSeam();
    registerModelRouterRoutes(deps);
    // MR66CD-8 — `updatedBy` is tombstoned on a subject erasure (ADR 0464).
    registerSubjectEraser(eraseRouterConfigSubject);
    registerSubjectExporter(exportRouterConfigSubject, { mirrors: ['eraseRouterConfigSubject'] });
  },
  toggleDefault: {
    id: 'model-router',
    label: 'Model router',
    description:
      'Rule-based model choice for each chat message in a workspace (by size, attachments, difficulty or conversation kind), among the models of the provider a conversation’s key belongs to. Turn OFF and every message uses its conversation’s own model; rules you saved are kept.',
    category: 'Governance',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'model-router',
  },
};
