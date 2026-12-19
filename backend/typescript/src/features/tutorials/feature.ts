/**
 * Tutorials backend feature-package (ADR 0488 P1) — the tutorials surface's FIRST
 * backend. Until now `/tutorials` was frontend-only: a hard-coded in-tree
 * `registry.ts` of ordered steps that drive the app, which is the deprecated
 * ADR 0072 `builtinWorkflows` anti-pattern wearing a content hat — invisible to
 * the builder, not tenant-editable, not localizable, not AI-authorable.
 *
 * ADR 0490 put `/tutorials` under the access-hub posture (always-on, because
 * tutorials teach features a workspace may not have enabled yet), so it shipped
 * with no toggle.
 *
 * > CORRECTED 2026-12-16 (core-shrink Wave 1, ADR 1241 P5, W1d): tutorials left
 * > core as a STANDALONE feature and has a toggle again (`tutorials`, default
 * > ON, not retired). The stock distribution keeps it ON, so no workspace
 * > changes; a workspace can switch it off live, and a distribution can leave
 * > the package out. Every lane resolves the toggle (ADR 1106 D3.5): the routes,
 * > the Tutor's tools and `ctx.features.tutorials`. Standalone, never in a
 * > sellable bundle, so it is never plan-gated. The phase chains stay
 * > registered: they are walkthroughs, run by the core walkthrough player. The
 * > progress eraser and exporter stay unconditional (they register on import of
 * > `progressStore.ts`), so turning the toggle off never strands a learner's
 * > rows. The example-data seeder moved here (`exampleData.ts`, `demo.seeders`)
 * > so no host module imports this package.
 *
 * The one dependency worth naming: this reads the ENTITIES content kernel, which
 * defaults OFF. That edge is deliberately NOT declared in `dependsOn` — per
 * `feature-dependency-parity.test.ts`, `dependsOn` is a DISABLE-LOCK, not
 * documentation, and entities does not gate its service layer, so a lock would
 * be fiction. ADR 0488 D3's seed floor is what actually handles the off case.
 *
 * @see docs/adr/0488-interactive-tutorials-narrative-kernel-and-chain-binding.md
 */
import type { BackendFeature } from '../types.js';
import { registerTutorialsRoutes } from './routes.js';
import { registerTutorialsAgentTools } from './agentTools.js';
import { buildTutorialsSurface } from './surface.js';
import { registerChainBackedWorkflow } from '../../host/chainBackedWorkflows.js';
import { listChains } from '../../host/workflowChainPackLoader.js';
import { registerIntegrityGauge } from '../../host/integrityGauges.js';
import { tutorialIntegrityGauge } from './tutorialsService.js';
import { tutorialsSeeder } from './exampleData.js';

/** The id prefix every tutorial phase/parent chain ships under. */
const TUTORIAL_CHAIN_PREFIX = 'tutorial.';

/**
 * ADR 0488 D2 §Correction (grade-code `TUT-1`) — REGISTER THE TUTORIAL CHAINS
 * CHAIN-BACKED, or every "Show me this phase" button launches nothing.
 *
 * The phase chains shipped as a pack and were LOADED at boot, which made them
 * gallery-reachable — and that is all it made them. Run resolution
 * (`host/index.ts` catalog source A) asks `getChainBackedWorkflow(workflowId)`,
 * which reads the REGISTERED set, and nothing registered these ids. So
 * `createRun({ workflowId: 'tutorial.connect-your-ai.phase-2' })` 404'd and the
 * player parked forever in a content-free overlay. Being loaded is not being
 * runnable; only `registerChainBackedWorkflow` closes that gap.
 *
 * Derived from the LOADED chains by prefix rather than a hand-listed array, so
 * shipping a new tutorial chain pack cannot silently miss registration — the
 * failure mode this correction exists to remove.
 */
export function registerTutorialChainWorkflows(): void {
  for (const { chain } of listChains()) {
    if (!chain.chainId.startsWith(TUTORIAL_CHAIN_PREFIX)) continue;
    const name = chain.label || chain.chainId;
    registerChainBackedWorkflow(chain.chainId, {
      // Mark it like the system walkthroughs so the player + walkthroughs
      // surface treat it as one (workflow-level metadata can't ride the fragment).
      postProcess: (def) => { def.metadata = { ...(def.metadata ?? {}), name, walkthrough: true }; },
    });
  }
}

export const tutorialsFeature: BackendFeature = {
  id: 'tutorials',
  // Core-shrink Wave 1 (ADR 1241 P5, W1d) — standalone, default ON, so the stock
  // distribution is unchanged. The id is spelled literally (= TUTORIALS_TOGGLE in
  // `access.ts`) so gen-distribution's toggle catalog sees it.
  toggleDefault: {
    id: 'tutorials',
    label: 'Tutorials',
    description:
      'Step-by-step product tutorials at /tutorials, the "Teach me this" hint on the screens they cover, and the AI Tutor\'s tutorial tools. Turn OFF to hide the tutorials page and hint and to stop the Tutor reading tutorials; saved progress is kept and returns when turned back ON.',
    category: 'Platform',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'tutorials',
  },
  // ADR 1031 — the seeder rides the feature, not the host registry, so a build
  // without tutorials has no host edge into this package.
  demo: { seeders: [tutorialsSeeder], enableToggles: ['tutorials'] },
  registerRoutes: ({ app }) => {
    registerTutorialsRoutes(app);
    registerTutorialChainWorkflows();
    // ADR 0488 P6 — the chat-drivability seam (ADR 0308). READ-only tools,
    // allowlisted to the Tutor pack rather than added to the ADR 0315
    // default-on baseline (that is its own ADR-level decision).
    registerTutorialsAgentTools();
    // ADR 1104 — PROBE-1038-4 as a daily read-only gauge.
    registerIntegrityGauge('tutorials', tutorialIntegrityGauge);
  },
  // ADR 0014 — the honest `ctx.features.tutorials` READ surface. No launch op:
  // a backend run has no live walkthrough player (the walkthroughs-surface
  // precedent), so advertising one would be a capability the host cannot honour.
  surface: { id: 'tutorials', build: buildTutorialsSurface },
};
