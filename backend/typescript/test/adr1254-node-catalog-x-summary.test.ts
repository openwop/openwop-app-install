/**
 * ADR 1254 §3.1 (B4) — the catalog serves a node entry's `x-summary` template
 * and its per-locale `x-localizations.<tag>.summary`; an invalid template
 * (over 120 characters, an unknown filter, a placeholder outside
 * `config.`/`inputs.`, a stray brace pair) is DROPPED, never thrown.
 *
 * Red when: the summary is never served; an invalid template is served; a bad
 * template throws out of `buildNodeCatalog`; the localized summary is not
 * resolved for the request locale.
 *
 * unique-kill: backend/typescript/src/host/nodeCatalogBuilder.ts — buildNodeCatalog serving an invalid x-summary template, throwing on one, or not resolving the localized summary
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildNodeCatalog, isValidSummaryTemplate, localizeCatalogNode } from '../src/host/nodeCatalogBuilder.js';
import { resolveDefaultPackDir } from '../src/packs/registryInstaller.js';

const PACK = 'vendor.test.x-summary';
let dir = '';

beforeAll(() => {
  dir = join(resolveDefaultPackDir(), PACK);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'pack.json'), JSON.stringify({
    name: PACK, version: '1.0.0', kind: 'node',
    nodes: [
      {
        typeId: 'vendor.test.xs.ok', version: '1.0.0', label: 'OK',
        'x-summary': 'Wait {{config.seconds|duration}} for {{inputs.who}}',
        'x-localizations': { 'pt-BR': { label: 'OK pt', summary: 'Esperar {{config.seconds|duration}}' }, fr: { summary: 'bad {{config.x|nope}}' } },
      },
      { typeId: 'vendor.test.xs.long', version: '1.0.0', label: 'L', 'x-summary': 'x'.repeat(121) },
      { typeId: 'vendor.test.xs.filter', version: '1.0.0', label: 'F', 'x-summary': 'Hold {{config.p|upper}}' },
      { typeId: 'vendor.test.xs.scope', version: '1.0.0', label: 'S', 'x-summary': 'Run {{params.p}}' },
      { typeId: 'vendor.test.xs.stray', version: '1.0.0', label: 'B', 'x-summary': 'Run {{config.p}} }}' },
      { typeId: 'vendor.test.xs.notstring', version: '1.0.0', label: 'N', 'x-summary': 42 },
    ],
  }));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('buildNodeCatalog — x-summary (ADR 1254 §3.1)', () => {
  const node = (t: string) => buildNodeCatalog().find((n) => n.typeId === t);

  it('serves a valid template verbatim', () => {
    expect(node('vendor.test.xs.ok')?.summary).toBe('Wait {{config.seconds|duration}} for {{inputs.who}}');
  });

  it('drops every invalid template without throwing (the node itself is still served)', () => {
    for (const t of ['vendor.test.xs.long', 'vendor.test.xs.filter', 'vendor.test.xs.scope', 'vendor.test.xs.stray', 'vendor.test.xs.notstring']) {
      const n = node(t);
      expect(n?.packName, `${t} not served`).toBe(PACK);
      expect(n, t).not.toHaveProperty('summary');
    }
  });

  it('localizes the summary for the request locale; an invalid localized summary falls back to the base', () => {
    const base = node('vendor.test.xs.ok')!;
    expect(base.localizations?.['pt-BR']?.summary).toBe('Esperar {{config.seconds|duration}}');
    expect(base.localizations?.fr).toBeUndefined();
    const pt = localizeCatalogNode(base, 'pt-BR', 'en');
    expect(pt.node.summary).toBe('Esperar {{config.seconds|duration}}');
    expect(pt.node.label).toBe('OK pt');
    const fr = localizeCatalogNode(base, 'fr', 'en');
    expect(fr.node.summary).toBe(base.summary);
  });

  it('the grammar accepts a placeholder-free template and the three filters', () => {
    expect(isValidSummaryTemplate('Static text')).toBe(true);
    expect(isValidSummaryTemplate('{{config.a|duration}} {{config.b|list}} {{inputs.c|percent}}')).toBe(true);
    expect(isValidSummaryTemplate('{{config.a.b}}')).toBe(false);
    expect(isValidSummaryTemplate('')).toBe(false);
  });
});
