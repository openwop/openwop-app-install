/**
 * ADR 1241 S4 — per-feature example-data seeders (user decision Q17).
 *
 * Every seeder that touched a non-core feature moved out of
 * `host/exampleDataSeeders.ts` into the feature that owns it
 * (`BackendFeature.demo.seeders`). The host keeps the seed ORDER as ids only.
 * This file pins what must not change and what the move buys:
 *
 *  1. The default build composes the same 32 seeders in the same order as the
 *     single host array did before the move (the literal below is that array's
 *     order, read off `origin/main` @ 1de9b912fb), plus core-shrink W2d1's
 *     `demo-consent`, last.
 *  2. Each seeder has the owner this PR gave it (a moved seeder that lost its
 *     feature declaration, or gained a second one, is red here).
 *  3. The host seeder registry and every host module it imports reach only CORE
 *     feature packages, so excluding a feature cannot leave a host import behind.
 *  4. A slim distribution (`no-sales`: core + the crm and commerce bundles) composes
 *     only its own features' seeders, still in the pinned relative order, and a
 *     dry run walks exactly those steps.
 *  5. The cross-feature imports the slim build's seed modules still make are
 *     pinned (shrink-only), so they stay visible until each is split.
 *
 * Sabotage: swapping two ids in `EXAMPLE_DATA_SEED_ORDER` reds (1) and (4);
 * dropping a feature's `demo:` line reds (1) and (2); re-adding a non-core import
 * to `host/exampleDataSeeders.ts` reds (3).
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BACKEND_FEATURES } from '../src/features/index.js';
import {
  EXAMPLE_DATA_SEED_ORDER,
  EXAMPLE_DATA_SEEDERS,
  exampleDataSeeders,
  runExampleDataSeed,
} from '../src/host/exampleDataSeeders.js';
import {
  clearFeatureDemoContributions,
  featureDemoSeederOwners,
  recordFeatureDemoContributions,
  registerFeatureDemo,
} from '../src/host/featureDemoContributions.js';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { stripComments } from './helpers/stripComments.js';
import { adopterFeatureIds } from '../../../scripts/gen-distribution.mjs';

const BE = join(import.meta.dirname, '..');
const SRC = join(BE, 'src');
const REPO = join(BE, '..', '..');

/** The pre-S4 `EXAMPLE_DATA_SEEDERS` order, verbatim, plus `demo-assistant` (core-shrink
 *  Wave 2: the assistant graph split out of `demo-ops-planning`, seeded right after it). */
const DEFAULT_ORDER = [
  'demo-people', 'demo-media', 'agents', 'advisors', 'workforces', 'demo-crm', 'demo-territories', 'demo-dealers',
  'demo-sales-commissions', 'demo-sales-maps', 'demo-production', 'cms-homepage', 'features-page', 'comparison-page',
  'marketing-content-pages', 'marketing-legal-pages', 'workflow-author-examples', 'demo-walkthroughs', 'tutorials',
  'strategy-showcase', 'campaign-showcase', 'commerce-showcase', 'demo-commerce-depth', 'demo-merchandising', 'demo-cdp',
  'demo-entities', 'demo-content-marketing', 'demo-ops-planning', 'demo-assistant', 'demo-app-builder', 'ucp-reference-merchant',
  'demo-job-search', 'demo-agency-ops',
  // Core-shrink W2d1 (ADR 1241 P5): the CDP showcase's consent rows became the consent
  // feature's own step, listed last (after demo-cdp, its dependsOn), so a clear-all
  // runs it first.
  'demo-consent',
];

/** seeder id → owning feature (`host` = stays in host/exampleDataSeeders.ts). */
const OWNERS: Record<string, string> = {
  'demo-people': 'host', 'demo-media': 'host', agents: 'host', workforces: 'host', 'cms-homepage': 'host',
  'features-page': 'host', 'comparison-page': 'host', 'marketing-content-pages': 'host', 'marketing-legal-pages': 'host',
  'workflow-author-examples': 'host', 'demo-entities': 'host',
  // Core-shrink Wave 4 (U14): the walkthroughs feature owns its seeder now.
  'demo-walkthroughs': 'walkthroughs',
  advisors: 'advisory-board', 'demo-crm': 'crm', 'demo-territories': 'territories', 'demo-dealers': 'dealers',
  'demo-sales-commissions': 'sales-commissions', 'demo-sales-maps': 'sales-maps', 'demo-production': 'production',
  tutorials: 'tutorials', 'strategy-showcase': 'strategy', 'demo-ops-planning': 'strategy', 'demo-assistant': 'assistant',
  'campaign-showcase': 'campaign-orchestration', 'commerce-showcase': 'commerce', 'demo-commerce-depth': 'commerce',
  'demo-merchandising': 'commerce', 'ucp-reference-merchant': 'commerce', 'demo-cdp': 'cdp',
  'demo-content-marketing': 'email', 'demo-app-builder': 'app-builder', 'demo-job-search': 'job-search',
  'demo-agency-ops': 'campaign-ops', 'demo-consent': 'consent',
};

const catalog = JSON.parse(readFileSync(join(REPO, 'distributions', 'bundles.json'), 'utf8')) as {
  core: string[];
  bundles: Record<string, { features: string[] }>;
};
const CORE = new Set(catalog.core);

/** Relative module specifiers a file imports (static, re-export and dynamic), comments stripped. */
function specifiers(file: string): string[] {
  const text = stripComments(readFileSync(file, 'utf8'));
  return [...text.matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)].map((m) => m[1]!);
}
const featureOf = (abs: string): string | undefined => /\/src\/features\/([^/]+)\//.exec(abs)?.[1];
const toTs = (abs: string): string => abs.replace(/\.js$/, '.ts');

/**
 * ADR 1241 G4 fork overlay (2026-12-20): this file ships in the white-label bundle,
 * and a fork's adopter features add their own seeders (KickTodo: `demo-kicktodo`).
 * So the default composition is split three ways: upstream's ids in order, the
 * extras an ADOPTER feature (`src/adopter/features/`) owns, and strays (an extra
 * with any other owner). Upstream has no adopter features, so every extra is a
 * stray and "upstream equals DEFAULT_ORDER, no strays" is exactly the old equality.
 */
function splitSeeders(ids: string[], ownerOf: ReadonlyMap<string, string>, adopter: ReadonlySet<string>): { upstream: string[]; adopterExtras: string[]; strays: string[] } {
  const known = new Set(DEFAULT_ORDER);
  const upstream: string[] = [];
  const adopterExtras: string[] = [];
  const strays: string[] = [];
  for (const id of ids) {
    if (known.has(id)) upstream.push(id);
    else if (adopter.has(ownerOf.get(id) ?? '')) adopterExtras.push(id);
    else strays.push(id);
  }
  return { upstream, adopterExtras, strays };
}

const ADOPTER = adopterFeatureIds();

/** Restore the default composition after a case rewires it. */
function restoreDefault(): void {
  clearFeatureDemoContributions();
  recordFeatureDemoContributions(BACKEND_FEATURES);
}
afterAll(restoreDefault);

describe('ADR 1241 S4 — example-data seeders composed from the features', () => {
  it('1. the default build seeds the same 33 steps in the same order as before the move (plus demo-consent, last)', () => {
    const ownerOf = new Map(featureDemoSeederOwners().map((o) => [o.seederId, o.featureId]));
    const split = splitSeeders(exampleDataSeeders().map((s) => s.id), ownerOf, ADOPTER);
    expect(split.upstream).toEqual(DEFAULT_ORDER);
    expect(split.strays, 'an extra seeder not owned by an adopter feature').toEqual([]);
    expect(EXAMPLE_DATA_SEED_ORDER).toEqual(DEFAULT_ORDER);
  });

  it('1b. the split is upstream ⊆ actual: only an ADOPTER-owned extra passes (pure)', () => {
    const owners = new Map([['demo-fork', 'fork-core'], ['demo-sneak', 'crm']]);
    const ids = [...DEFAULT_ORDER.slice(0, 3), 'demo-fork', ...DEFAULT_ORDER.slice(3)];
    expect(splitSeeders(ids, owners, new Set(['fork-core']))).toEqual({ upstream: DEFAULT_ORDER, adopterExtras: ['demo-fork'], strays: [] });
    // Upstream (no adopter features) — the same extra is a stray, as the old equality had it.
    expect(splitSeeders(ids, owners, new Set()).strays).toEqual(['demo-fork']);
    // A first-party feature cannot add one past the pin, fork or not.
    expect(splitSeeders([...DEFAULT_ORDER, 'demo-sneak'], owners, new Set(['fork-core'])).strays).toEqual(['demo-sneak']);
    // A reordered upstream list still fails.
    expect(splitSeeders([...DEFAULT_ORDER].reverse(), owners, new Set()).upstream).not.toEqual(DEFAULT_ORDER);
  });

  it('2. every seeder has the owner it was given, and only one', () => {
    const owners: Record<string, string> = Object.fromEntries(EXAMPLE_DATA_SEEDERS.map((s) => [s.id, 'host']));
    for (const { seederId, featureId } of featureDemoSeederOwners()) {
      expect(owners[seederId], `seeder '${seederId}' declared twice`).toBeUndefined();
      owners[seederId] = featureId;
    }
    // A fork's adopter-owned seeders are the fork's (ADR 1241 G4 fork overlay); none upstream.
    for (const [seederId, featureId] of Object.entries(owners)) if (ADOPTER.has(featureId)) delete owners[seederId];
    expect(owners).toEqual(OWNERS);
  });

  it('3. the host seeder registry and the host modules it imports reach only core features', () => {
    const entry = join(SRC, 'host', 'exampleDataSeeders.ts');
    const offenders: string[] = [];
    const hostModules = [entry, ...specifiers(entry).map((s) => toTs(resolve(dirname(entry), s))).filter((p) => p.includes('/src/host/'))];
    for (const mod of hostModules) {
      for (const spec of specifiers(mod)) {
        const id = featureOf(resolve(dirname(mod), spec));
        if (id && !CORE.has(id)) offenders.push(`${mod.slice(SRC.length + 1)} → features/${id}`);
      }
    }
    expect(hostModules.length).toBeGreaterThan(5); // the scan saw the seed modules, not nothing
    expect(offenders).toEqual([]);
  });

  describe('4–5. a slim distribution (no-sales)', () => {
    // core + the two named bundles + their dependsOn closure, as gen-distribution composes it.
    const ids = new Set<string>([...CORE, ...catalog.bundles.crm!.features, ...catalog.bundles.commerce!.features]);
    const byId = new Map(BACKEND_FEATURES.map((f) => [f.id, f]));
    for (let grew = true; grew;) {
      grew = false;
      for (const id of [...ids]) for (const dep of byId.get(id)?.dependsOn ?? []) if (!ids.has(dep)) { ids.add(dep); grew = true; }
    }
    const included = BACKEND_FEATURES.filter((f) => ids.has(f.id));

    function composeSlim(): void {
      clearFeatureDemoContributions();
      for (const f of included) if (f.demo) registerFeatureDemo(f.id, f.demo);
    }

    it('4a. composes only the included features’ seeders, in the pinned relative order', () => {
      composeSlim();
      try {
        const expected = DEFAULT_ORDER.filter((id) => OWNERS[id] === 'host' || ids.has(OWNERS[id]!));
        expect(exampleDataSeeders().map((s) => s.id)).toEqual(expected);
        // the excluded owners' seeders are gone, not merely skipped
        expect(expected).not.toContain('demo-territories');
        expect(expected).not.toContain('demo-agency-ops');
        expect(expected).toContain('demo-crm');
        expect(expected).toContain('commerce-showcase');
      } finally {
        restoreDefault();
      }
    });

    it('4b. a dry run walks exactly the slim set, with no error', async () => {
      composeSlim();
      try {
        const storage = await openStorage('memory://');
        initHostExtPersistence(storage);
        const r = await runExampleDataSeed('s4-slim', storage, { dryRun: true });
        expect(r.results.map((x) => x.step)).toEqual(exampleDataSeeders().map((s) => s.id));
        expect(r.summary.errors, JSON.stringify(r.results.filter((x) => x.action === 'error'))).toBe(0);
      } finally {
        restoreDefault();
      }
    }, 120_000);

    it('5. the slim seed modules’ imports of EXCLUDED features are pinned (shrink-only)', () => {
      composeSlim();
      const owners = featureDemoSeederOwners();
      restoreDefault();
      const edges = new Set<string>();
      const seen = new Set<string>();
      for (const featureId of new Set(owners.map((o) => o.featureId))) {
        const decl = join(SRC, 'features', featureId, 'demoSeeders.ts');
        // the seeder declaration plus each seed module it loads
        const mods = [decl, ...specifiers(decl).map((s) => toTs(resolve(dirname(decl), s))).filter((p) => featureOf(p) === featureId)];
        for (const mod of mods) {
          if (seen.has(mod)) continue;
          seen.add(mod);
          for (const spec of specifiers(mod)) {
            const id = featureOf(resolve(dirname(mod), spec));
            if (id && !ids.has(id) && byId.has(id)) edges.add(`${featureId}/${mod.split('/').pop()} → ${id}`);
          }
        }
      }
      // ADR 1241 S4 residue: the content-marketing seeder is one module across five
      // toggles (each sub-step skips when its toggle is off). It lives with `email`;
      // splitting it per feature changes the dashboard's steps, so it is a later wave.
      expect([...edges].sort()).toEqual([
        'email/demoContentMarketingSeed.ts → campaign-brief',
        'email/demoContentMarketingSeed.ts → campaign-orchestration',
        'email/demoContentMarketingSeed.ts → documents',
        'email/demoContentMarketingSeed.ts → forms',
      ]);
    });
  });
});
