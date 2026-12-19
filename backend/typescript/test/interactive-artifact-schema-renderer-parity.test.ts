/**
 * ADR 0708 D2 / ADR 1017 D5 — the `interactive.chart` artifact SCHEMA ↔ the core chat
 * `ChartRenderer` closed world, plus "the gate is real" validation cases.
 *
 * Core-shrink S10 (ADR 1241 P5 Wave 2) moved this half out of
 * `features/interactive-artifacts/__tests__/promptCatalogParity.test.ts`. Both sides it
 * pins are core: the host registers the `interactive.*` types at boot
 * (`host/interactiveArtifactTypes.ts`) and the renderer lives in core chat
 * (`frontend/react/src/chat/artifacts/ChartRenderer.tsx`). So the pin must run in every
 * build, including one without the Visualizer. The prompt ↔ renderer, node ↔ renderer
 * and TurnReceipt pins stay with the feature.
 *
 * Red if: the schema enum opens or widens, `SUPPORTED_CHART_TYPES` gains a type, or the
 * `datasets` requirement is dropped from the schema.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { INTERACTIVE_ARTIFACT_TYPES, registerInteractiveArtifactTypes } from '../src/host/interactiveArtifactTypes.js';
import { validateArtifact } from '../src/host/artifactTypes.js';

const here = dirname(fileURLToPath(import.meta.url));
const rendererPath = join(here, '../../../frontend/react/src/chat/artifacts/ChartRenderer.tsx');

function rendererSupportedTypes(): string[] {
  const src = readFileSync(rendererPath, 'utf8');
  const m = src.match(/SUPPORTED_CHART_TYPES[^=]*=\s*\[([^\]]+)\]/);
  if (!m) throw new Error('ChartRenderer no longer declares SUPPORTED_CHART_TYPES — update this parity test');
  return [...m[1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!);
}

describe('ADR 0708 D2 — artifact SCHEMA ↔ ChartRenderer chartType parity', () => {
  const supported = rendererSupportedTypes();
  const chart = INTERACTIVE_ARTIFACT_TYPES.find((t) => t.artifactTypeId === 'interactive.chart');

  it('the schema enum EQUALS the renderer closed world, both ways', () => {
    const props = (chart?.schema as { properties?: Record<string, { enum?: unknown[] }> } | undefined)?.properties;
    // the schema declares a CLOSED world (not an open string) — folded in from its own case
    expect(props?.chartType?.enum, 'an open `type: string` lets any emitter persist an unrenderable chart').toBeDefined();
    expect([...(props!.chartType!.enum as string[])].sort()).toEqual([...supported].sort());
  });

  it('a chartType the renderer cannot draw FAILS validation (the gate is real, not decorative)', () => {
    registerInteractiveArtifactTypes();
    // The payload is drawable in every other respect: since ADR 1017 D5 an empty
    // `data` is refused by the `datasets` requirement too, which would hide an
    // open chartType enum behind a second guard (grade-tests w122).
    const bad = validateArtifact('interactive.chart', { chartType: 'pie', data: { labels: ['a'], datasets: [{ label: 's', data: [1] }] } });
    expect(bad.valid, 'an unsupported chartType must not persist as a valid typed chart').toBe(false);
    const good = validateArtifact('interactive.chart', { chartType: 'bar', data: { labels: ['a'], datasets: [{ label: 's', data: [1] }] } });
    expect(good.valid, 'a supported one still validates — the enum must not be a blanket refusal').toBe(true);
  });

  it('ADR 1017 D5: a chart with nothing to draw FAILS validation (it used to persist as a typed chart that renders as raw JSON)', () => {
    registerInteractiveArtifactTypes();
    for (const data of [{}, { datasets: [] }, { datasets: [{}] }, { datasets: [{ data: 'x' }] }]) {
      expect(validateArtifact('interactive.chart', { chartType: 'bar', data }).valid, JSON.stringify(data)).toBe(false);
    }
    // BI's run-metric shape (a NaN metric serializes as null) still validates.
    expect(validateArtifact('interactive.chart', { chartType: 'line', data: { labels: ['x'], datasets: [{ label: 'm', data: [null, 2] }] } }).valid).toBe(true);
  });
});
