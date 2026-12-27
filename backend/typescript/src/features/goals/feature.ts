/**
 * Standing-goals feature (RFC 0097) — ADR 0039 §Phase 2.
 *
 * Self-contained feature-package (ADR 0001): appended to BACKEND_FEATURES. Serves
 * the `/host/openwop-app/goals` seam; the `agents.goals` capability is advertised
 * through the S6 discovery-facet seam, gated on `OPENWOP_GOALS_ENABLED`.
 *
 * Core-shrink Wave 1 (ADR 1241 U1, ADR 1106 Q5): goals left core for the
 * `agents` bundle. It has a toggle again (`goals`, default ON, never retired, so
 * no stored override is wiped), because a bundle member must be a toggle id
 * (ADR 0820 §1). The stock distribution keeps it ON. Every lane that reaches it
 * resolves that toggle (ADR 1106 D3.5): the routes through `requireGoalsScope`,
 * the chat tool, `ctx.features.goals` (the surface seam), and the continuation
 * job (`featureId`, plus the fire gate for a job armed before the stamp).
 */

import type { BackendFeature } from '../types.js';
import { registerDiscoveryFacet } from '../../host/discoveryFacets.js';
import { goalsFacet } from './capability.js';
import { registerSubjectEraser } from '../../host/subjectErasure.js';
import { registerSubjectExporter } from '../../host/subjectExport.js';
import { registerScheduledJobFireGate } from '../../host/scheduledJobFireGates.js';
import { GOALS_LABEL, GOALS_SURFACE_SCOPES } from './access.js';
import { registerGoalsAgentTools } from './agentTools.js';
import { GOAL_CONTINUATION_JOB_PREFIX, eraseGoalsForSubject, exportGoalsForSubject, goalContinuationFireGate, ownsGoalContinuationJob } from './goalsService.js';
import { registerGoalsRoutes } from './routes.js';
import { buildGoalsSurface } from './surface.js';
import { registerFeatureDataExporter } from '../../host/featureDataExport.js';
import { exportGoalsData } from './goalsService.js';

export const goalsFeature: BackendFeature = {
  id: 'goals',
  registerRoutes: (deps) => {
    registerFeatureDataExporter('goals', exportGoalsData); // ADR 1227 P5 — read-only workspace export
    // Core-shrink S6 (ADR 1241) — discovery advertises `agents.goals` only from this registration.
    registerDiscoveryFacet('agents.goals', 'goals', goalsFacet);
    registerGoalsRoutes(deps);
    registerGoalsAgentTools(); // XCH-HOLE-1 (Wave 4) — openwop:goals.list (ADR 0308 seam)
    // ADR 0908 D7 — a person's goals are erased with them.
    registerSubjectEraser(eraseGoalsForSubject);
    registerSubjectExporter(exportGoalsForSubject, { mirrors: ['eraseGoalsForSubject'] });
    // ADR 0908 D8 — bounds stop the continuation, not only the judge.
    registerScheduledJobFireGate('goals', { owns: ownsGoalContinuationJob, gate: goalContinuationFireGate, refusal: 'dispatch-error', reservedJobIdPrefix: GOAL_CONTINUATION_JOB_PREFIX, pausesWithCauser: true,
      managedBy: { id: 'goal', message: 'This schedule belongs to a standing goal. Pause, resume or re-arm it through the goal.' } });
  },
  // ADR 0412 P1 — the `ctx.features.goals` consumption seam (create/get/
  // bindRun/evaluate); ADR 0414's enrollment saga is the first consumer.
  // ADR 0908 D1 — each method asks the run's person the scope its HTTP door asks.
  surface: { id: 'goals', build: buildGoalsSurface, orgPolicy: { tenantMethodScopes: GOALS_SURFACE_SCOPES } },
  // Core-shrink Wave 1 (ADR 1241) — the toggle that lets goals be sold in the
  // `agents` bundle and switched off live. Default ON (ADR 1106 Q4), so no
  // workspace changes.
  // The id is spelled literally (= GOALS_TOGGLE) so gen-distribution's toggle
  // catalog, which reads string literals only, sees it.
  toggleDefault: {
    id: 'goals',
    label: GOALS_LABEL,
    description:
      'Standing goals an agent works toward: an objective, a judge that decides when it is met, bounds that stop it, and an optional scheduled continuation. Turn OFF to stop every goal\'s continuation from firing and to hide the goals routes, chat tool and workflow surface (goals are kept and resume when turned back ON).',
    category: 'Agents',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'goals',
  },
};
