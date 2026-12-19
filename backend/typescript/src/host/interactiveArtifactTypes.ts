/**
 * ADR 0128 Phase 1 — register the interactive artifact TYPES (html/react/mermaid/
 * chart) in the ADR 0055 registry. THIS PHASE REGISTERS TYPES ONLY — there is no
 * renderer yet (the CSP-sandboxed canvas is Phase 2, the load-bearing security
 * piece requiring /architect + /browser). So an artifact tagged with these types
 * VALIDATES + persists, but the workbench falls back to raw until Phase 2 — honest:
 * the live-render capability is NOT advertised until the renderer is wired.
 *
 * Core-shrink S10 (ADR 1241 P5 Wave 2): moved here from
 * `features/interactive-artifacts/artifactTypes.ts`, unchanged, and registered at
 * boot by `createApp` beside `seedHostArtifactTypes`. The type registration is
 * substrate, not the Visualizer's: `feature.bi.nodes` `run-metric` emits
 * `interactive.chart`, slides and the document editor read the chart spec, the
 * typed-persist path gates on `isRegisteredArtifactType`, and the renderers are
 * core chat (`chat/artifacts/`). Without the registration a BI chart would persist
 * untyped and render as raw JSON in a build without the Visualizer. The producer
 * half (the render/get tools, the node and agent packs) stays in the feature.
 *
 * @see docs/adr/0128-interactive-artifacts-canvas.md
 */
import { registerArtifactType, type ArtifactType } from './artifactTypes.js';

const obj = (props: Record<string, unknown>, required: string[]): Record<string, unknown> => ({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object', properties: props, required, additionalProperties: false,
});

// IART-3: the schemas now MATCH the real content contract (the node pack + the workbench
// renderers). html/mermaid/react carry RAW TEXT (the HTML body / mermaid source / JSX), so
// their payload is a STRING; chart carries the `{chartType,data,options}` spec, so it stays
// an object. (The prior object schemas for html/mermaid/react never matched the emitted
// payloads — validation was dead; this makes validateArtifact meaningful in detectTypedArtifact
// AND in documents/surface.ts.)
const rawText = { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'string' as const };

/** ADR 0708 D2 — MUST equal `ChartRenderer.tsx`'s `SUPPORTED_CHART_TYPES`; the parity
 *  test `test/interactive-artifact-schema-renderer-parity.test.ts` fails if they drift. */
const CHART_TYPES = ['bar', 'line'] as const;

export const INTERACTIVE_ARTIFACT_TYPES: ArtifactType[] = [
  { artifactTypeId: 'interactive.html', title: 'Interactive HTML', registrationSource: 'host', export: ['html', 'raw'],
    schema: rawText },
  { artifactTypeId: 'interactive.react', title: 'Interactive React component', registrationSource: 'host', export: ['raw'],
    schema: rawText },
  { artifactTypeId: 'interactive.mermaid', title: 'Mermaid diagram', registrationSource: 'host', export: ['raw', 'svg'],
    schema: rawText },
  { artifactTypeId: 'interactive.chart', title: 'Chart', registrationSource: 'host', export: ['raw', 'json'],
    // ADR 0708 D2 — the CLOSED WORLD belongs in the schema, so EVERY emitter is gated,
    // not just the Visualizer prompt lane. This was `{ type: 'string' }`: any emitter
    // could persist `chartType:"pie"` as a valid typed chart, and the user would get raw
    // JSON where a chart was promised with nothing telling the model why.
    //
    // Kept in lockstep with `ChartRenderer.tsx`'s `SUPPORTED_CHART_TYPES` by
    // `test/interactive-artifact-schema-renderer-parity.test.ts`. The frontend constant
    // cannot be imported across workspaces, so the repo's parity-test convention is what
    // stops the two from drifting. (The prompt ↔ renderer half stays with the Visualizer,
    // in `features/interactive-artifacts/__tests__/promptCatalogParity.test.ts`.)
    //
    // ADR 1017 D5 — and `data` must hold something to draw: at least one dataset, each
    // with a `data` array. `{ chartType:'bar', data:{} }` used to validate and persist as
    // a typed chart that the renderer can only show as raw JSON. Item values stay unconstrained
    // because the renderer coerces a non-number to 0, and BI's `run-metric` can emit a
    // `null` for a NaN metric value.
    schema: obj({
      chartType: { type: 'string', enum: CHART_TYPES },
      data: {
        type: 'object',
        properties: {
          labels: { type: 'array' },
          datasets: {
            type: 'array', minItems: 1,
            items: { type: 'object', properties: { label: { type: 'string' }, data: { type: 'array' } }, required: ['data'] },
          },
        },
        required: ['datasets'],
      },
      options: { type: 'object' },
    }, ['chartType', 'data']) },
];

export function registerInteractiveArtifactTypes(): void {
  for (const t of INTERACTIVE_ARTIFACT_TYPES) registerArtifactType(t);
}
