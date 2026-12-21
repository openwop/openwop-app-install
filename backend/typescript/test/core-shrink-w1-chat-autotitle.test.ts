/**
 * Core-shrink Wave 1 (ADR 1241 P5, SYNTHESIS §5): `chat-autotitle` leaves core for
 * the `chat-extras` grouping, which is `sellable: false` (ADR 1241 U7).
 *
 * What this pins:
 *  - the catalog: the id is out of `core` and in exactly the `chat-extras` grouping;
 *  - build scope (U1): no module outside the feature's own directory and the
 *    registry imports the package, so a distribution that leaves `chat-extras` out
 *    drops it from the generated registry, and one that selects it keeps it. The
 *    default distribution generates nothing, so the stock build is unchanged;
 *  - the default behaviour is identical: a non-sellable grouping is invisible to
 *    billing. `isSellableBundleFeature` stays false, no price can sell it, and a
 *    NARROWED plan that does not list the id (production's free plan on
 *    2026-12-11) still entitles it. Had the grouping been sellable, every free-tier
 *    tenant on app.openwop.dev would have lost auto-titling with no price to buy it
 *    back (the ADR 0820 §6 deploy-order hazard);
 *  - `gen-distribution --check` refuses any `sellable` value other than `false`.
 *
 * Sabotage witness: treat `sellable: false` as sellable in `host/featureBundles.ts`
 * (drop the `groupings` branch) and the entitlement, price and store cases go red.
 */
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { generate, checkBundleCatalog } from '../../../scripts/gen-distribution.mjs';
import { expectStockDefault, firstPartySources, proofManifest } from './helpers/forkAware.js';
import { createApp } from '../src/index.js';
import {
  bundleOfFeature, isSellableBundleFeature, knownBundleIds, readBundleCatalog,
} from '../src/host/featureBundles.js';
import { featureBundleCatalog } from '../src/features/marketplace/bundleCatalog.js';
import { __resetBilling, bundleForPrice, resolveEntitlements } from '../src/features/billing/billingService.js';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';

const REPO = join(import.meta.dirname, '../../..');
const ID = 'chat-autotitle';
const GROUPING = 'chat-extras';

interface RawFile { core: string[]; bundles: Record<string, { features: string[]; sellable?: unknown }> }
const file = (): RawFile => JSON.parse(readFileSync(join(REPO, 'distributions/bundles.json'), 'utf8')) as RawFile;

/** U1 importer scan: the shared first-party walk (skips generated *.distribution.ts(x) and a fork's src/adopter). */
const sources = (dir: string): string[] => firstPartySources(dir);

/** Generate a temporary include-mode manifest (named relative to distributions/,
 *  as gen-distribution.test.ts does) and return the result. */
function generateInclude(manifest: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'w1-autotitle-'));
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

describe('core-shrink W1 — chat-autotitle: catalog and build scope', () => {
  it('is out of core and in exactly the non-sellable chat-extras grouping', () => {
    const f = file();
    expect(f.core).not.toContain(ID);
    // Membership, not the whole list: Wave 2 added chat-export, conversation-search, prompts,
    // profile-memory and memory-auto-extract.
    expect(f.bundles[GROUPING]?.features).toContain(ID);
    expect(f.bundles[GROUPING]?.sellable).toBe(false);
    const homes = Object.entries(f.bundles).filter(([, d]) => d.features.includes(ID)).map(([b]) => b);
    expect(homes).toEqual([GROUPING]);
    expect(checkBundleCatalog()).toEqual([]);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('no boot or entry module imports the package: only the registry and the feature itself (U1)', () => {
    const roots = [join(REPO, 'backend/typescript/src'), join(REPO, 'frontend/react/src')];
    const own = join(REPO, 'backend/typescript/src/features/chat-autotitle') + '/';
    const registry = join(REPO, 'backend/typescript/src/features/index.ts');
    const importers: string[] = [];
    let scanned = 0;
    for (const root of roots) {
      for (const p of sources(root)) {
        scanned += 1;
        if (p.startsWith(own) || p === registry) continue;
        if (/(?:from\s+|import\s*\(\s*)['"][^'"]*\/chat-autotitle\//.test(readFileSync(p, 'utf8'))) importers.push(relative(REPO, p));
      }
    }
    expect(scanned, 'non-vacuity: the scan read both source trees').toBeGreaterThan(1000);
    expect(importers, 'a static import pins chat-autotitle into every build').toEqual([]);
    // The registry import is the one edge, and gen-distribution strips it (below).
    expect(readFileSync(registry, 'utf8')).toContain("from './chat-autotitle/feature.js'");
  });

  it('the default distribution generates nothing: the stock build keeps it, byte-identical', () => {
    expectStockDefault(generate('default', { write: false }));
  });

  it('an include manifest without chat-extras drops it from the generated registry', () => {
    const r = generateInclude({ bundles: ['crm'], features: ['consent'] });
    expect(r.generated).toBe(true);
    expect(r.excludedBackend).toContain(ID);
    expect(r.backendSource).not.toMatch(/chat-autotitle/);
    // A committed include manifest that names neither picks it up the same way.
    const noSales = generate('no-sales', { write: false });
    expect(noSales.generated).toBe(true);
    expect(noSales.excludedBackend).toContain(ID);
  });

  it('an include manifest that selects chat-extras keeps it', () => {
    const r = generateInclude({ bundles: ['crm', GROUPING], features: ['consent'] });
    expect(r.generated).toBe(true);
    expect(r.excludedBackend).not.toContain(ID);
    expect(r.backendSource).toContain("from './chat-autotitle/feature.js'");
  });

  it('gen-distribution --check refuses a `sellable` value other than false', () => {
    const f = file();
    for (const bad of [true, 'false', 0, null]) {
      const errs = checkBundleCatalog({ ...f, bundles: { ...f.bundles, [GROUPING]: { ...f.bundles[GROUPING]!, sellable: bad } } });
      expect(errs.some((e) => e.includes(`bundle '${GROUPING}' sets \`sellable\``)), JSON.stringify(bad)).toBe(true);
    }
  });
});

describe('core-shrink W1 — chat-autotitle: billing never sees a non-sellable grouping', () => {
  it('the host catalog keeps the grouping out of the sellable bundles', () => {
    const cat = readBundleCatalog();
    expect(cat).not.toBeNull();
    // Core-shrink W1b added a second grouping (`operator-console`), so this pins membership, not the whole set.
    expect(Object.keys(cat!.groupings)).toContain(GROUPING);
    expect(cat!.bundles[GROUPING]).toBeUndefined();
    expect(knownBundleIds()).not.toContain(GROUPING);
    expect(knownBundleIds().length, 'non-vacuity: the sellable bundles are still read').toBeGreaterThan(10);
    expect(isSellableBundleFeature(ID)).toBe(false);
    expect(isSellableBundleFeature('crm'), 'positive control: a sellable bundle feature').toBe(true);
    expect(bundleOfFeature(ID)).toBeUndefined();
  });

  it('no price can sell it', () => {
    const saved = process.env.OPENWOP_BILLING_BUNDLE_PRICES;
    try {
      process.env.OPENWOP_BILLING_BUNDLE_PRICES = JSON.stringify({ price_extras: GROUPING, price_crm: 'crm' });
      expect(bundleForPrice('price_extras')).toBeUndefined();
      expect(bundleForPrice('price_crm'), 'positive control').toBe('crm');
    } finally {
      if (saved === undefined) delete process.env.OPENWOP_BILLING_BUNDLE_PRICES;
      else process.env.OPENWOP_BILLING_BUNDLE_PRICES = saved;
    }
  });

  it('the store shows no chat-extras card', () => {
    expect(featureBundleCatalog().bundles.map((b) => b.id)).not.toContain(GROUPING);
  });
});

describe('core-shrink W1 — chat-autotitle stays entitled on a narrowed plan (behaviour identical)', () => {
  const KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_BILLING_PLAN_FEATURES'] as const;
  const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
  let server: http.Server | undefined;

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
  });
  afterAll(async () => {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise<void>((res) => (server ? server.close(() => res()) : res()));
  });

  it('a free plan narrowed to a list without it (production, 2026-12-11) still allows it', async () => {
    // The shape of app.openwop.dev's OPENWOP_BILLING_PLAN_FEATURES.free, measured
    // read-only with `gcloud run services describe` on 2026-12-11: an explicit list
    // of sellable feature ids that does not name chat-autotitle.
    process.env.OPENWOP_BILLING_PLAN_FEATURES = JSON.stringify({ free: ['comments', 'docs', 'documents', 'evals', 'model-router'] });
    await __resetBilling();
    const allowed = (await resolveEntitlements('t-w1-autotitle', true)).allowedFeatures;
    expect(Array.isArray(allowed), 'the plan is narrowed, not "*"').toBe(true);
    expect(allowed).toContain(ID);
    expect(allowed, 'positive control: an unlisted SELLABLE feature is still excluded').not.toContain('crm');
  });
});
