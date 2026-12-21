/**
 * gen-distribution (ADR 0366 Phase 1) — the composition gates, pinned:
 *  - default = no generation (the byte-identical guarantee);
 *  - a dependsOn-closure violation FAILS (never a silent partial build);
 *  - an unresolvable excluded id FAILS (typo/convention drift is loud);
 *  - a valid slim manifest excludes the vars from BOTH generated registries.
 *
 * TST-DED-1 — red when any composition gate (default no-op, closure, unresolved
 * exclusion, core never excluded, sub-toggle parent) or catalog invariant
 * (registered, one place, core closed, always-on in core — backend AND
 * frontend-only branches — groups, sub-toggle parents) is removed. The
 * unresolved-id manifest lives in this test's OWN temp dir, reached through the
 * generator's distribution-name path; nothing is added under distributions/.
 */
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { generate, checkBundleCatalog, subToggleParents, toggleCatalog, featureDefinitionSource } from '../../../scripts/gen-distribution.mjs';
import { expectStockDefault } from './helpers/forkAware.js';

// These cases walk the whole source tree: seconds alone, past 15 s on a loaded machine.
vi.setConfig({ testTimeout: 60_000 });

describe('gen-distribution (ADR 0366 P1)', () => {
  it('default generates nothing — the checked-in registries are the build', () => {
    expectStockDefault(generate('default', { write: false }));
  });

  it('the slim-proof manifest validates and excludes from both registries', () => {
    const r = generate('slim-proof', { write: false });
    expect(r.generated).toBe(true);
    expect(r.excludedBackend).toContain('sales-maps');
    expect(r.excludedFrontend).toContain('commerce-ucp'); // FE-only entry resolves too
  });

  it('core-shrink S8 — the dashboard tile registry is filtered by the same manifest', () => {
    const src = generate('slim-proof', { write: false }).frontendTilesSource ?? '';
    // excluded owners: import line AND list entry gone
    for (const v of ['commerceDashboardTiles', 'promotionsDashboardTiles', 'dealersDashboardTiles', 'territoriesDashboardTiles', 'salesCommissionsDashboardTiles']) {
      expect(src, v).not.toMatch(new RegExp(`\\b${v}\\b`));
    }
    // included owners stay (positive control)
    expect(src).toMatch(/^import \{ crmDashboardTiles \} from '\.\/crm\/dashboardTiles\.js';$/m);
    expect(src).toMatch(/^ {2}crmDashboardTiles,$/m);
  });

  it('a closure violation fails loudly with the dependent named', () => {
    // The committed fixture excludes 'commerce' but not 'discovery', which
    // hard-depends on it (the exact violation the real slim-proof manifest
    // hit during development).
    expect(() => generate('__test-closure-violation', { write: false })).toThrowError(/'discovery' \(included\) hard-depends on 'commerce'/);
  });

  it('include-mode (Phase 4): excludable universe = registered − core; standalone features default OUT', () => {
    const r = generate('no-sales', { write: false });
    expect(r.generated).toBe(true);
    // the named bundles (commerce + its crm hard-dep) and core stay IN…
    expect(r.excludedBackend).not.toContain('commerce');
    expect(r.excludedBackend).not.toContain('crm');
    expect(r.excludedBackend).not.toContain('users'); // core, never excludable
    expect(r.excludedBackend).not.toContain('kb'); // always-on core, stays in
    // …every OTHER grouping is excluded (the sales bundle)…
    for (const f of ['dealers', 'sales-commissions', 'sales-maps', 'territories']) {
      expect(r.excludedBackend).toContain(f);
    }
    // …AND standalone (non-core, non-bundled) features are excluded — the
    // Phase-4 flip; under Phase-2 these unbundled ids silently stayed in.
    expect(r.excludedBackend).toContain('voice');
    expect(r.excludedBackend).toContain('forms');
    // Core-shrink Wave 1 (ADR 1241 U1): org invitations left core as a standalone
    // feature, so an include-mode manifest that does not name it leaves it out.
    expect(r.excludedBackend).toContain('orgs');
  });

  it('an unknown distribution fails', () => {
    expect(() => generate('nope', { write: false })).toThrowError(/no such distribution/);
  });

  it('an unresolvable excluded id fails loudly (typo / convention drift)', () => {
    // A Phase-1 exclude manifest written to a temp dir and named RELATIVE to
    // distributions/ — the generator joins the name under that directory.
    const dir = mkdtempSync(join(tmpdir(), 'gen-dist-'));
    try {
      writeFileSync(join(dir, 'unresolved.json'), JSON.stringify({ proofOnly: true, exclude: ['sales-mapz', 'manual-tests'] }) /* manual-tests: steward-only, every non-default manifest excludes it (ADR 1241 G4) */, 'utf8');
      const name = relative(join(REPO, 'distributions'), join(dir, 'unresolved'));
      expect(() => generate(name, { write: false })).toThrowError(/excluded id\(s\) resolve in NEITHER registry \(typo or convention drift\): sales-mapz$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('gen-distribution catalog invariants (ADR 0366 P4)', () => {
  it('the shipped bundles.json passes every catalog invariant', () => {
    expect(checkBundleCatalog()).toEqual([]);
  });

  it('flags a bundle naming an unregistered feature', () => {
    const errs = checkBundleCatalog({ core: [], bundles: { x: { label: 'X', features: ['not-a-real-feature'] } } });
    expect(errs.some((e) => /unregistered feature 'not-a-real-feature'/.test(e))).toBe(true);
  });

  it('flags a feature placed in both core and a bundle', () => {
    const errs = checkBundleCatalog({ core: ['crm'], bundles: { crmb: { label: 'C', features: ['crm'] } } });
    expect(errs.some((e) => /'crm' is in both core and bundle 'crmb'/.test(e))).toBe(true);
  });

  it('flags a feature placed in two bundles', () => {
    const errs = checkBundleCatalog({ core: [], bundles: { a: { label: 'A', features: ['crm'] }, b: { label: 'B', features: ['crm'] } } });
    expect(errs.some((e) => /'crm' is in both bundle 'a' and bundle 'b'/.test(e))).toBe(true);
  });

  it('flags a core set that is NOT dependsOn-closed (core → non-core hard dep)', () => {
    // commerce hard-depends on crm; core containing commerce but not crm is open.
    const errs = checkBundleCatalog({ core: ['commerce'], bundles: {} });
    expect(errs.some((e) => /core 'commerce' hard-depends on non-core 'crm'/.test(e))).toBe(true);
  });

  it('flags an always-on feature (no toggleDefault) left out of core', () => {
    // users is always-on (no toggleDefault) — excluding it from core must fail.
    // (This case used `goals` until core-shrink Wave 1 gave goals a toggle and
    // moved it to the `agents` bundle; `users` is session substrate and stays.)
    const errs = checkBundleCatalog({ core: [], bundles: {} });
    expect(errs.some((e) => /always-on feature 'users'.*MUST be in core/.test(e))).toBe(true);
  });

  it('flags a frontend-only always-on feature left out of core (core-audit M10)', () => {
    // `collab` is registered ONLY in the frontend registry and no toggle names
    // it — the old backend-directory scan could not see it, so dropping it from
    // core passed. (This case used `access-hub` until wave 70, which has since
    // grown a backend half: it was caught by the BACKEND branch, so the
    // frontend-only branch went unwitnessed — a sabotage there stayed green.)
    //
    // core-shrink Wave 1: collab left core as a REVIEWED frontend-only standalone,
    // so no real feature reaches this branch any more. It is witnessed with the
    // reviewed table emptied and collab put in a sellable bundle: the reachability
    // ledger (ADR 1241 U1) lets it leave core, but never be sold without a toggle.
    const feRegistry = readFileSync(join(REPO, 'frontend/react/src/features/registry.ts'), 'utf8');
    const beRegistry = readFileSync(join(REPO, 'backend/typescript/src/features/index.ts'), 'utf8');
    expect(feRegistry).toMatch(/import \{ collabFeature \}/);
    expect(beRegistry).not.toMatch(/import \{ collabFeature \}/);
    const real = JSON.parse(JSON.stringify(catalogOf())) as { core: string[]; bundles: Record<string, { label: string; features: string[] }> };
    expect(real.core).not.toContain('collab');
    const sold = { ...real, bundles: { ...real.bundles, teams: { label: 'Teams', features: ['collab'] } } };
    const errs = checkBundleCatalog(sold, { frontendStandalone: {} });
    expect(errs.filter((e) => /always-on feature 'collab'/.test(e))).toEqual([
      "always-on feature 'collab' (no toggleDefault) is in sellable bundle 'teams' — selling needs a toggle (ADR 0820 §1). Give it a toggle, or make it standalone or part of a `sellable: false` grouping (ADR 1241 U7)",
    ]);
    // Positive control: the reviewed entry is what lets it out, and nothing else.
    expect(checkBundleCatalog(real).filter((e) => /'collab'/.test(e))).toEqual([]);
  });

  it('a frontend-only feature gated by a registered toggle is NOT always-on (positive control)', () => {
    // design-system-gallery is frontend-only, standalone, and gated on `developer-tools`.
    expect(checkBundleCatalog().some((e) => /'design-system-gallery'/.test(e))).toBe(false);
  });

  it('a registry module that only re-exports its feature is judged by the definition, one hop (bookai#421)', () => {
    // An adopter's registry may import a feature from a file that only re-exports it (Book AI's
    // bookai/writing/entry.ts). Reading that file alone saw no toggle and called a gated page always-on.
    const dir = mkdtempSync(join(tmpdir(), 'gen-dist-reexport-'));
    try {
      writeFileSync(join(dir, 'entry.tsx'), [
        "export const suiteFeature = { id: 'suite-toggle', routes: [] };",
        "export const writingFeature = { id: 'writing', routes: [{ path: '/w', nav: { featureId: 'documents' } }] };",
        "export const loneFeature = { id: 'lone', routes: [] };",
      ].join('\n'), 'utf8');
      writeFileSync(join(dir, 'writing.ts'), "export { writingFeature } from './entry.js';\n", 'utf8');
      writeFileSync(join(dir, 'lone.ts'), "export { loneFeature } from './entry.js';\n", 'utf8');
      // The re-export is followed to the target's own declaration...
      const writing = featureDefinitionSource(join(dir, 'writing.ts'), 'writingFeature');
      expect(writing).toMatch(/featureId: 'documents'/);
      // ...and only that declaration: a sibling's toggle id in the same file does not leak in.
      expect(writing).not.toMatch(/suite-toggle/);
      expect(featureDefinitionSource(join(dir, 'lone.ts'), 'loneFeature')).not.toMatch(/suite-toggle|documents/);
      // A module that defines its feature is read whole, as before.
      expect(featureDefinitionSource(join(dir, 'entry.tsx'), 'loneFeature')).toMatch(/suite-toggle/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * core-shrink Wave 1 (ADR 1241 P5, ADR 0958): `collab`, the collaborator's pages,
 * leaves core as a reviewed frontend-only standalone. Red when it slides back into
 * core, when a build can drop it while campaign-ops still mails invite links to it,
 * or when anything makes it hideable or lockable in the collaborator's OWN workspace.
 */
describe('collab leaves core (core-shrink Wave 1, ADR 0958)', () => {
  const tempManifest = (exclude: string[]): { name: string; cleanup: () => void } => {
    const dir = mkdtempSync(join(tmpdir(), 'gen-dist-collab-'));
    // manual-tests is steward-only: every non-default manifest must exclude it (ADR 1241 G4).
    // proofOnly: an upstream proof, so a fork's own features stay out of both closures (ADR 1241 G4 fork overlay).
    writeFileSync(join(dir, 'm.json'), JSON.stringify({ proofOnly: true, exclude: [...exclude, 'manual-tests'] }), 'utf8');
    return { name: relative(join(REPO, 'distributions'), join(dir, 'm')), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  };

  it('is standalone: in neither core nor a bundle, and an include-mode build leaves it out', () => {
    const cat = catalogOf() as { core: string[]; bundles: Record<string, { features: string[] }> };
    expect(cat.core).not.toContain('collab');
    expect(Object.values(cat.bundles).flatMap((b) => b.features)).not.toContain('collab');
    // The stock build is unchanged: it generates nothing and keeps every registry entry.
    expectStockDefault(generate('default', { write: false }));
    // An include-mode manifest that does not select it drops the frontend entry.
    expect(generate('no-sales', { write: false }).excludedFrontend).toContain('collab');
  });

  it('a build that keeps campaign-ops cannot drop collab (its portal mails /collab/accept links)', () => {
    const bad = tempManifest(['collab']);
    try {
      expect(() => generate(bad.name, { write: false })).toThrowError(/'campaign-ops' \(included\) needs frontend-only 'collab' \(excluded\)/);
    } finally {
      bad.cleanup();
    }
    const ok = tempManifest(['collab', 'campaign-ops', 'campaign-playbooks']);
    try {
      const r = generate(ok.name, { write: false });
      expect(r.generated).toBe(true);
      expect(r.excludedFrontend).toContain('collab');
    } finally {
      ok.cleanup();
    }
  });

  it('stays ungated: no toggle can hide or lock it in the collaborator\'s own workspace (ADR 0958 row 10)', () => {
    // Every answer on these pages comes from the GRANT's tenant, server-side
    // (`routes/externalCollaborators.ts`). A route `featureId` would be read in the
    // collaborator's workspace, where the agency's switch (e.g. the default-off
    // `projects.client-portal`) is not theirs. A `collab` toggle, once sold, would let
    // EntitlementGuard (keyed on the route owner) lock invitees out of accepting.
    const routes = readFileSync(join(REPO, 'frontend/react/src/features/collab/routes.tsx'), 'utf8');
    expect(routes).toMatch(/export const collabFeature: FrontendFeature = \{ id: 'collab', routes \}/);
    expect(routes).not.toMatch(/\bfeatureId\s*:/);
    expect(toggleCatalog().has('collab')).toBe(false);
  });
});

describe('gen-distribution store groups (ADR 0820 §7 UI — grouping is data)', () => {
  type Cat = { core: string[]; groups?: unknown; bundles: Record<string, { label: string; group?: unknown; features: string[] }> };
  const real = (): Cat => JSON.parse(JSON.stringify(catalogOf())) as Cat;

  it('the shipped catalog declares groups and every bundle names a declared one (positive control)', () => {
    const cat = real();
    expect(Array.isArray(cat.groups)).toBe(true);
    for (const def of Object.values(cat.bundles)) expect((cat.groups as string[]).includes(def.group as string)).toBe(true);
    expect(checkBundleCatalog(cat).filter((e) => /group/.test(e))).toEqual([]);
  });

  it('flags a bundle whose group is not declared in `groups`', () => {
    const cat = real();
    cat.bundles.crm!.group = 'not-a-group';
    expect(checkBundleCatalog(cat).some((e) => /bundle 'crm' names group 'not-a-group'/.test(e))).toBe(true);
  });

  it('flags a non-string group and a malformed or duplicated `groups` list', () => {
    const cat = real();
    cat.bundles.crm!.group = 7;
    expect(checkBundleCatalog(cat).some((e) => /bundle 'crm' names group '7'/.test(e))).toBe(true);
    expect(checkBundleCatalog({ ...real(), groups: ['Sell Grow'] }).some((e) => /kebab-case group ids/.test(e))).toBe(true);
    expect(checkBundleCatalog({ ...real(), groups: ['a', 'a'] }).some((e) => /lists a group id twice/.test(e))).toBe(true);
  });

  it('a bundle with no group is allowed (the field is optional)', () => {
    const cat = real();
    delete cat.bundles.crm!.group;
    expect(checkBundleCatalog(cat).filter((e) => /group/.test(e))).toEqual([]);
  });
});

describe('gen-distribution sub-toggle bundle members (ADR 0820 §1 alt (b) / §4)', () => {
  it('reads sub-toggles from all three declaration shapes, each mapped to its parent', () => {
    const subs = subToggleParents();
    expect(subs.get('code-export')).toBe('app-builder'); // imperative registerToggleDefault
    expect(subs.get('service-desk.widget')).toBe('service-desk'); // extraToggleDefaults
    expect(subs.get('settings-shell')).toBe('settings'); // primary toggleDefault id ≠ package id
    expect(subs.has('app-builder')).toBe(false); // a FEATURE id is never a sub-toggle
  });

  it('accepts a sub-toggle whose parent is in the same bundle', () => {
    const errs = checkBundleCatalog({ core: [], bundles: { ab: { label: 'AB', features: ['app-builder', 'code-export'] } } });
    expect(errs.filter((e) => /code-export/.test(e))).toEqual([]);
  });

  it('accepts a sub-toggle whose parent is core', () => {
    const errs = checkBundleCatalog({ core: ['cms'], bundles: { c: { label: 'C', features: ['cms-localization'] } } });
    expect(errs.filter((e) => /cms-localization/.test(e))).toEqual([]);
  });

  it('flags a sub-toggle whose parent ships in neither the bundle nor core', () => {
    const errs = checkBundleCatalog({ core: [], bundles: { x: { label: 'X', features: ['code-export'] } } });
    expect(errs.some((e) => /sub-toggle 'code-export' but not its parent feature 'app-builder'/.test(e))).toBe(true);
  });

  it('still flags an id that is neither a feature nor a toggle', () => {
    const errs = checkBundleCatalog({ core: [], bundles: { x: { label: 'X', features: ['code-exportt'] } } });
    expect(errs.some((e) => /unregistered feature 'code-exportt'/.test(e))).toBe(true);
  });

  it('a sub-toggle strips nothing: it never joins the excludable universe', () => {
    const r = generate('no-sales', { write: false });
    expect(r.excludedBackend).not.toContain('code-export');
    expect(r.excludedBackend).toContain('app-builder'); // its parent is excluded as a FEATURE
  });

  it('an include manifest naming a sub-toggle without its parent fails loudly', () => {
    expect(() => generate('__test-orphan-subtoggle', { write: false })).toThrowError(/'code-export' \(parent 'app-builder'\)/);
  });
});

const REPO = join(import.meta.dirname, '../../..');

function catalogOf(): unknown {
  return JSON.parse(readFileSync(join(REPO, 'distributions/bundles.json'), 'utf8'));
}

