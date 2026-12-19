/**
 * Core-shrink Wave 4 (ADR 1241 P5, U13): the intent ledger's PRODUCT half leaves core
 * for the non-sellable `chat-extras` grouping (its store and enforcement went to host
 * first, `core-shrink-w4-intent-ledger-seam.test.ts`). Catalog and build scope only;
 * no app boot and no feature index import (the lanes are in
 * `core-shrink-w4-intent-ledger-lanes.test.ts`).
 *
 * What this pins:
 *  1. THE CATALOG MOVE and the ADR 0820 §8.2 un-retirement: `intent-ledger` is in
 *     exactly `chat-extras`, not core, not sellable; it is off `RETIRED_TOGGLE_IDS`
 *     (a listed id has every stored override deleted at boot) and declares a
 *     default-ON tenant toggle.
 *  2. BUILD SCOPE (U1): nothing outside the feature's own backend and frontend
 *     directories and the two registries imports the package. The chat header and
 *     the deck reach its button and dialog only through the `chatHeaderActions`
 *     slot; the frontend's old `src/intentLedger/` area is gone.
 *  3. An include manifest without `chat-extras` drops it from both generated
 *     registries, one that selects it keeps it, and the default distribution
 *     generates nothing (the stock build is unchanged).
 *
 * Sabotage-witnessed: put `intent-ledger` back on `RETIRED_TOGGLE_IDS` → the toggle
 * case reds; import `IntentLedgerButton` from `chat/ChatHeader.tsx` again → the
 * build-scope case reds.
 *
 * unique-kill: distributions/bundles.json — intent-ledger lands back in core or in a sellable bundle
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generate, checkBundleCatalog } from '../../../scripts/gen-distribution.mjs';
import { intentLedgerFeature } from '../src/features/intent-ledger/feature.js';
import { isSellableBundleFeature } from '../src/host/featureBundles.js';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';

const REPO = join(import.meta.dirname, '../../..');
const ID = 'intent-ledger';
const GROUPING = 'chat-extras';

interface RawFile { core: string[]; bundles: Record<string, { features: string[]; sellable?: unknown }> }
const file = (): RawFile => JSON.parse(readFileSync(join(REPO, 'distributions/bundles.json'), 'utf8')) as RawFile;

function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    if (e === '__tests__' || e === 'node_modules') continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx|mts|mjs)$/.test(e) && !/\.test\.(ts|tsx)$/.test(e)) out.push(p);
  }
  return out;
}

/** The relative import specifiers of `src`, resolved against `file` (static and dynamic). */
function resolvedImports(file: string, src: string): string[] {
  return [...src.matchAll(/(?:from\s+|import\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)].map((m) => resolve(dirname(file), m[1]!));
}

function generateInclude(manifest: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'w4-intent-ledger-'));
  try {
    writeFileSync(join(dir, 'm.json'), JSON.stringify(manifest), 'utf8');
    return generate(relative(join(REPO, 'distributions'), join(dir, 'm')), { write: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('core-shrink W4 — intent-ledger: catalog and build scope', () => {
  it('is out of core and in exactly the non-sellable chat-extras grouping', () => {
    const f = file();
    expect(f.core).not.toContain(ID);
    expect(f.bundles[GROUPING]?.sellable).toBe(false);
    expect(f.bundles[GROUPING]?.features).toContain(ID);
    const homes = Object.entries(f.bundles).filter(([, d]) => d.features.includes(ID)).map(([b]) => b);
    expect(homes).toEqual([GROUPING]);
    expect(isSellableBundleFeature(ID), 'a non-sellable grouping is invisible to billing').toBe(false);
    expect(checkBundleCatalog()).toEqual([]);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('is off RETIRED_TOGGLE_IDS and declares a default-ON tenant toggle', () => {
    const src = readFileSync(join(REPO, 'backend/typescript/src/features/index.ts'), 'utf8');
    const list = /const RETIRED_TOGGLE_IDS = \[([\s\S]*?)\n\];/.exec(src)?.[1];
    expect(list, 'RETIRED_TOGGLE_IDS literal found').toBeDefined();
    const ids = [...list!.replace(/\/\/.*$/gm, '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThan(10);
    expect(ids).not.toContain(ID);
    expect(intentLedgerFeature.toggleDefault).toMatchObject({ id: ID, status: 'on', bucketUnit: 'tenant' });
  });

  it('nothing but the registries and the feature itself imports the package (U1)', () => {
    const owned = [join(REPO, 'backend/typescript/src/features/intent-ledger'), join(REPO, 'frontend/react/src/features/intent-ledger')];
    const registries = [join(REPO, 'backend/typescript/src/features/index.ts'), join(REPO, 'frontend/react/src/features/registry.ts')];
    const files = [join(REPO, 'backend/typescript/src'), join(REPO, 'frontend/react/src')].flatMap((r) => sources(r));
    expect(files.length, 'non-vacuity: the scan read both source trees').toBeGreaterThan(1000);
    const importers = files
      .filter((p) => !owned.some((o) => p.startsWith(o + '/')) && !registries.includes(p))
      .filter((p) => resolvedImports(p, readFileSync(p, 'utf8')).some((t) => owned.some((o) => t.startsWith(o + '/'))))
      .map((p) => relative(REPO, p));
    expect(importers, 'a static import pins the intent-ledger product into every build').toEqual([]);
    for (const reg of registries) expect(readFileSync(reg, 'utf8'), relative(REPO, reg)).toContain("from './intent-ledger/");
    // The button and dialog lived in a frontend AREA the chat imported statically.
    expect(existsSync(join(REPO, 'frontend/react/src/intentLedger'))).toBe(false);
    const header = readFileSync(join(REPO, 'frontend/react/src/chat/ChatHeader.tsx'), 'utf8');
    expect(header).not.toMatch(/IntentLedger/);
    const deck = readFileSync(join(REPO, 'frontend/react/src/chat/tabDeck/TabSession.tsx'), 'utf8');
    expect(deck).not.toMatch(/IntentLedger/);
    expect(deck, 'the deck lists feature menu entries through the slot').toContain('useChatHeaderMenuActions');
  });

  it('the default distribution generates nothing: the stock build keeps it', () => {
    expect(generate('default', { write: false }).generated).toBe(false);
  });

  it('an include manifest without chat-extras drops it from both registries; one with it keeps it', () => {
    const without = generateInclude({ bundles: ['crm'], features: ['consent'] });
    expect(without.generated).toBe(true);
    expect(without.excludedBackend).toContain(ID);
    expect(without.excludedFrontend).toContain(ID);
    expect(without.backendSource).not.toContain("from './intent-ledger/");
    expect(without.frontendSource).not.toContain("from './intent-ledger/");
    const withIt = generateInclude({ bundles: ['crm', GROUPING], features: ['consent'] });
    expect(withIt.excludedBackend).not.toContain(ID);
    expect(withIt.excludedFrontend).not.toContain(ID);
    expect(withIt.backendSource).toContain("from './intent-ledger/feature.js'");
    expect(withIt.frontendSource).toContain("from './intent-ledger/routes.js'");
  });
});
