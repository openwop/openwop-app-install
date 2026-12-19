/**
 * ADR 1254 §3.1 (B5) — every `x-summary` in the repo's packs is valid and names
 * keys the node really has. The drift this guards: a card summary that reads
 * `{{config.maxSends}}` after the node renamed the key renders NOTHING (the
 * builder drops a summary with an unresolved placeholder), so a stale template
 * would disappear silently instead of failing.
 *
 * For every `packs/*\/pack.json` node with `x-summary` (and each localized
 * `x-localizations.<tag>.summary`):
 *  - the template passes the catalog's grammar (`isValidSummaryTemplate`: ≤120
 *    characters, filters from the closed set);
 *  - `{{config.k}}` names a property of the node's config schema;
 *  - `{{inputs.k}}` names a property of the node's input schema when it declares
 *    one, else an input its description documents in `Inputs: { … }` (the
 *    journey nodes read untyped inputs; the description is their contract).
 *
 * Red when (sabotage): a template names a key its node lacks; a filter outside
 * the set; a template over 120 characters.
 *
 * unique-kill: packs/feature.campaign-journeys.nodes/pack.json — a node x-summary naming a config or input key the node does not have, which the builder then renders as nothing
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isValidSummaryTemplate, summaryPlaceholders } from '../src/host/nodeCatalogBuilder.js';

const PACKS = resolve(__dirname, '../../../packs');

interface ManifestNode {
  typeId: string;
  description?: string;
  configSchemaRef?: string;
  inputSchemaRef?: string;
  'x-summary'?: unknown;
  'x-localizations'?: Record<string, { summary?: unknown }>;
}

function schemaKeys(pack: string, ref: string | undefined): Set<string> | null {
  if (!ref) return null;
  const p = join(PACKS, pack, ref);
  if (!existsSync(p)) return null;
  const s = JSON.parse(readFileSync(p, 'utf-8')) as { properties?: Record<string, unknown> };
  return new Set(Object.keys(s.properties ?? {}));
}

/** The keys named in a description's `Inputs: { a, b? (…), c }` list. */
function documentedInputs(description: string | undefined): Set<string> {
  const m = /Inputs:\s*\{([^}]*)\}/.exec(description ?? '');
  if (!m) return new Set();
  const list = m[1]!.replace(/\([^)]*\)/g, ' ');
  return new Set([...list.matchAll(/(?:^|[\s,{])([A-Za-z_][A-Za-z0-9_]*)\??(?=[\s,(+|}]|$)/g)].map((x) => x[1]!));
}

const rows: Array<{ pack: string; node: ManifestNode; template: unknown; where: string }> = [];
for (const pack of readdirSync(PACKS)) {
  const mp = join(PACKS, pack, 'pack.json');
  if (!existsSync(mp)) continue;
  const m = JSON.parse(readFileSync(mp, 'utf-8')) as { nodes?: ManifestNode[] };
  for (const node of m.nodes ?? []) {
    if (node['x-summary'] !== undefined) rows.push({ pack, node, template: node['x-summary'], where: 'x-summary' });
    for (const [tag, loc] of Object.entries(node['x-localizations'] ?? {})) {
      if (loc && loc.summary !== undefined) rows.push({ pack, node, template: loc.summary, where: `x-localizations.${tag}.summary` });
    }
  }
}

describe('pack x-summary templates (ADR 1254 §3.1)', () => {
  it('the journey pack declares one for every node (the population is not empty)', () => {
    const journey = rows.filter((r) => r.pack === 'feature.campaign-journeys.nodes' && r.where === 'x-summary');
    expect(journey.length).toBe(12);
  });

  it.each(rows.map((r) => [`${r.node.typeId} ${r.where}`, r] as const))('%s is valid and names real keys', (_label, r) => {
    expect(isValidSummaryTemplate(r.template), `invalid template: ${JSON.stringify(r.template)}`).toBe(true);
    const config = schemaKeys(r.pack, r.node.configSchemaRef);
    const inputs = schemaKeys(r.pack, r.node.inputSchemaRef) ?? documentedInputs(r.node.description);
    for (const p of summaryPlaceholders(r.template as string)) {
      if (p.scope === 'config') {
        expect(config?.has(p.key), `${r.node.typeId}: {{config.${p.key}}} is not in its config schema`).toBe(true);
      } else {
        expect(inputs.has(p.key), `${r.node.typeId}: {{inputs.${p.key}}} is not an input it declares or documents`).toBe(true);
      }
    }
  });
});
