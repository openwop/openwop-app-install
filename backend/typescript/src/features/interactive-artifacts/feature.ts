/**
 * Interactive artifacts canvas (ADR 0128, backlog B). Live HTML/React/Mermaid/chart
 * artifacts in the EXISTING chat artifact workbench (ADR 0069) — NOT a new surface.
 *
 * Core-shrink W2 (ADR 1241 P5 Wave 2, builder w2b1) SPLIT the feature. The artifact
 * TYPES are host substrate (`host/interactiveArtifactTypes.ts`, registered at boot),
 * and so are the renderers (core chat `chat/artifacts/`). What stays here is the
 * PRODUCER: the `openwop:interactive-artifacts.render` / `.get` chat tools and the
 * node + agent packs (the Visualizer). It left core for the sellable `canvases`
 * bundle, so it has a toggle again (ADR 0820 §8.2: off `RETIRED_TOGGLE_IDS`),
 * default ON so no workspace changes (ADR 1106 D3.4). OFF ⇒ both tools return a
 * typed `feature_disabled` (or `not_entitled` when the plan excludes it). A BI chart
 * or any other `interactive.*` artifact still validates, persists and renders.
 *
 * Before the split it was ALWAYS-ON (ADR 0820 §8.6 / core-audit M8): its toggle was
 * removed when the AI-chat feature set graduated (ADR 0134, 2026-06-24).
 *
 * @see docs/adr/0128-interactive-artifacts-canvas.md
 */
import type { BackendFeature } from '../types.js';
import { INTERACTIVE_ARTIFACTS_LABEL, INTERACTIVE_ARTIFACTS_TOGGLE, registerInteractiveArtifactAgentTools } from './agentTools.js';

export const interactiveArtifactsFeature: BackendFeature = {
  id: 'interactive-artifacts',
  // The artifact TYPES are registered by the host at boot (core-shrink S10,
  // `host/interactiveArtifactTypes.ts`), so they validate + persist in every build;
  // the renderer ships in the core chat workbench. This feature is the PRODUCER.
  registerRoutes: () => { registerInteractiveArtifactAgentTools(); },
  // Phase 6 PRODUCER — the node + agent packs: the `render` node emits a typed
  // `interactive.*` artifact (carried to the workbench by the ADR 0083 run-output
  // producer, which now surfaces `artifactTypeId`), driven through the existing
  // chat by the Visualizer agent (ADR 0058) — no new chat surface.
  requiredPacks: [
    'feature.interactive-artifacts.nodes',
    'vendor.openwop-app.interactive-artifacts.agents',
  ],
  toggleDefault: {
    id: INTERACTIVE_ARTIFACTS_TOGGLE,
    label: INTERACTIVE_ARTIFACTS_LABEL,
    description:
      'The Visualizer agent and its chat tools, which draw charts, diagrams and live HTML or React previews as artifacts in the chat workbench. Turn OFF to refuse those tools; charts and diagrams that other features produce still render.',
    category: 'Canvases',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'interactive-artifacts',
  },
};
