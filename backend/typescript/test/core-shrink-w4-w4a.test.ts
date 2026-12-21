/**
 * Core-shrink W4 (ADR 1241 P5 Wave 4, builder w4a; user decisions U8 and U9,
 * 2026-12-19): core 28 -> 24.
 *  - `operations` and `data-health` join the non-sellable `operator-console` grouping (U8);
 *  - `developer-tools` becomes standalone (U9);
 *  - `multi-tab-chat` joins the non-sellable `chat-extras` grouping (U9).
 *
 * This file is the catalog and build-scope half. It never imports the feature
 * registry or boots the app (the HTTP half is `core-shrink-w4-w4a-http.test.ts`).
 *
 * Pinned here:
 *  1. THE CATALOG: each id is out of core and in exactly its new home; both groupings
 *     are `sellable: false`, and developer-tools is in no bundle (standalone).
 *  2. THE SEAM: operations and data-health each own their pages through a
 *     `FrontendFeature` (`features/<id>/routes.tsx`); the core manifest
 *     (`chrome/features.tsx`) no longer declares `/operations`, `/operations/webhooks`,
 *     `/data-health` or `/data-catalog`, and nothing outside the two registries and the
 *     feature's own directories imports any of the four packages.
 *  3. BUILD SCOPE: an include manifest without the two groupings drops all four from
 *     the generated registries; one that selects them (and developer-tools) keeps them;
 *     `no-sales` drops them (a proof distribution, as it drops the W1b consoles); the
 *     default distribution generates nothing (the stock build is unchanged).
 *  4. BILLING never sees them: not sellable, no bundle entitlement, so no
 *     `OPENWOP_BILLING_PLAN_FEATURES` line is needed.
 *  5. THE LEDGER records each as a reviewed `moves` candidate citing U8 or U9.
 *
 * Sabotage-witnessed: put an id back in core (case 1 reds, and gen-distribution
 * refuses the duplicate); re-add the `/operations` or `/data-health` route to
 * `chrome/features.tsx` with its static page import (case 2 reds); drop
 * `dataHealthFeature` from the frontend registry (cases 2 and 3 red).
 *
 * unique-kill: frontend/react/src/features/data-health/routes.tsx — the data-health pages mounted by the core manifest again, so a build without operator-console still ships them
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generate, checkBundleCatalog } from '../../../scripts/gen-distribution.mjs';
import { expectStockDefault, firstPartySources, proofManifest } from './helpers/forkAware.js';
import { bundleOfFeature, isSellableBundleFeature, knownBundleIds, readBundleCatalog } from '../src/host/featureBundles.js';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';

const REPO = join(import.meta.dirname, '..', '..', '..');
const HOMES = {
  operations: 'operator-console',
  'data-health': 'operator-console',
  'multi-tab-chat': 'chat-extras',
  'developer-tools': null,
} as const;
const IDS = Object.keys(HOMES) as Array<keyof typeof HOMES>;
const ROUTED = ['operations', 'data-health'] as const;
const MOVED_PATHS = ['/operations', '/operations/webhooks', '/data-health', '/data-catalog'];

interface RawFile { core: string[]; bundles: Record<string, { features: string[]; sellable?: unknown }> }
const file = (): RawFile => JSON.parse(readFileSync(join(REPO, 'distributions/bundles.json'), 'utf8')) as RawFile;

/** U1 importer scan: the shared first-party walk (skips generated *.distribution.ts(x) and a fork's src/adopter). */
const sources = (dir: string): string[] => firstPartySources(dir);

function generateInclude(manifest: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'w4a-'));
  try {
    // proofOnly (ADR 1241 G4 fork overlay, 2026-12-20): a test's temp manifest is an
    // upstream proof, so a fork's own features stay out of both closures (else every
    // fork whose adopter code depends on a feature this manifest drops goes red).
    writeFileSync(join(dir, 'm.json'), JSON.stringify(proofManifest(manifest)), 'utf8');
    return generate(relative(join(REPO, 'distributions'), join(dir, 'm')), { write: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const varOf = (id: string): string => `${id.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())}Feature`;

describe('core-shrink W4a — the catalog', () => {
  it.each(IDS)('%s is out of core and in exactly its new home', (id) => {
    const f = file();
    expect(f.core, id).not.toContain(id);
    const homes = Object.entries(f.bundles).filter(([, d]) => d.features.includes(id)).map(([b]) => b);
    const want = HOMES[id];
    expect(homes, id).toEqual(want === null ? [] : [want]);
    if (want !== null) expect(f.bundles[want]?.sellable, `${want} is non-sellable`).toBe(false);
  });

  it('core is 21 and the catalog validates', () => {
    // 24 after W4a alone; the same batch also took intent-ledger (U13), walkthroughs
    // (U14) and conversation-tools (U12, folded into host) out: 21, measured 2026-12-19.
    expect(file().core).toHaveLength(21);
    expect(checkBundleCatalog()).toEqual([]);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('the reachability ledger records each as a reviewed move citing the user decision', () => {
    const ledger = JSON.parse(readFileSync(join(REPO, 'scripts/core-reachability.ledger.json'), 'utf8')) as {
      unreachableCore: { features: Record<string, { disposition: string; why: string }> };
    };
    for (const id of IDS) {
      const e = ledger.unreachableCore.features[id];
      expect(e?.disposition, id).toBe('moves');
      expect(e?.why, id).toMatch(id === 'operations' || id === 'data-health' ? /\bU8\b/ : /\bU9\b/);
    }
  });
});

describe('core-shrink W4a — the frontend seam: each routed feature owns its pages', () => {
  const FE = join(REPO, 'frontend/react/src');
  const registry = readFileSync(join(FE, 'features/registry.ts'), 'utf8');
  const coreManifest = readFileSync(join(FE, 'chrome/features.tsx'), 'utf8');

  it.each(ROUTED)('%s has a FrontendFeature in the registry', (id) => {
    const src = readFileSync(join(FE, 'features', id, 'routes.tsx'), 'utf8');
    expect(src).toContain(`export const ${varOf(id)}: FrontendFeature = { id: '${id}', routes }`);
    expect(src, 'every page stays superadmin-only').toMatch(/superadminOnly: true/);
    expect(registry).toContain(`import { ${varOf(id)} } from './${id}/routes.js';`);
    expect(registry).toMatch(new RegExp(`composeFrontendFeatures\\(\\[[^\\]]*\\b${varOf(id)}\\b`));
  });

  it('the core manifest declares none of the moved paths and loads none of their pages', () => {
    for (const path of MOVED_PATHS) expect(coreManifest, path).not.toContain(`path: '${path}'`);
    for (const page of ['OperationsHubPage', 'OperationsWebhooksPage', 'DataHealthPage', 'DataCatalogPage']) {
      expect(coreManifest, page).not.toContain(`${page}.js`);
    }
    // Positive control: the manifest is still the one that declares core admin pages.
    expect(coreManifest).toContain("path: '/runs'");
  });

  it('nothing but the registries and the feature itself imports any of the four (U1 / G2)', () => {
    const roots = [join(REPO, 'backend/typescript/src'), FE];
    const registries = [join(REPO, 'backend/typescript/src/features/index.ts'), join(FE, 'features/registry.ts')];
    const files = roots.flatMap((r) => sources(r));
    expect(files.length, 'non-vacuity: the scan read both source trees').toBeGreaterThan(1000);
    for (const id of IDS) {
      const own = [join(REPO, 'backend/typescript/src/features', id) + '/', join(FE, 'features', id) + '/'];
      const edge = new RegExp(`(?:from\\s+|import\\s*\\(\\s*)['"][^'"]*/${id}/`);
      const importers = files
        .filter((p) => !own.some((o) => p.startsWith(o)) && !registries.includes(p))
        .filter((p) => edge.test(readFileSync(p, 'utf8')))
        .map((p) => relative(REPO, p));
      expect(importers, `a static import pins ${id} into every build`).toEqual([]);
    }
  });
});

describe('core-shrink W4a — build scope', () => {
  it('the default distribution generates nothing: the stock build keeps all four', () => {
    expectStockDefault(generate('default', { write: false }));
  });

  it('an include manifest without the groupings drops all four from both registries', () => {
    const r = generateInclude({ bundles: ['crm'], features: ['consent'] });
    expect(r.generated).toBe(true);
    for (const id of IDS) {
      expect(r.excludedBackend, id).toContain(id);
      expect(r.backendSource, id).not.toMatch(new RegExp(`\\b${varOf(id)}\\b`));
    }
    for (const id of ROUTED) {
      expect(r.excludedFrontend, id).toContain(id);
      expect(r.frontendSource, id).not.toMatch(new RegExp(`\\b${varOf(id)}\\b`));
    }
  });

  it('no-sales (a proof distribution) drops them, as it drops the W1b consoles', () => {
    const r = generate('no-sales', { write: false });
    for (const id of IDS) expect(r.excludedBackend, id).toContain(id);
    expect(r.excludedBackend, 'the same rule as W1b').toContain('heartbeat-admin');
  });

  it('an include manifest that selects both groupings and developer-tools keeps all four', () => {
    const r = generateInclude({ bundles: ['crm', 'operator-console', 'chat-extras'], features: ['consent', 'developer-tools'] });
    expect(r.generated).toBe(true);
    for (const id of IDS) {
      expect(r.excludedBackend, id).not.toContain(id);
      expect(r.backendSource, id).toContain(`from './${id}/feature.js'`);
    }
    for (const id of ROUTED) {
      expect(r.excludedFrontend, id).not.toContain(id);
      expect(r.frontendSource, id).toContain(`from './${id}/routes.js'`);
    }
  });
});

describe('core-shrink W4a — billing never sees them', () => {
  it('no id is sellable or bundle-entitled, and neither grouping is a sellable bundle', () => {
    const cat = readBundleCatalog();
    expect(cat).not.toBeNull();
    for (const g of ['operator-console', 'chat-extras']) {
      expect(Object.keys(cat!.groupings), g).toContain(g);
      expect(knownBundleIds(), g).not.toContain(g);
    }
    for (const id of IDS) {
      expect(isSellableBundleFeature(id), id).toBe(false);
      expect(bundleOfFeature(id), id).toBeUndefined();
    }
    expect(isSellableBundleFeature('crm'), 'positive control').toBe(true);
  });
});
