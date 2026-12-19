/**
 * ADR 1237 E3 — the conformance kit over a host manifest, with a sabotage
 * witness for every rule and for the manifest's own shape check.
 *
 * WHY THIS EXISTS. Three whole-app rule tests each boot the app to read one
 * registry (adr1182 ratchet / adr1169 data catalog, adr1170 case 7, adr1191
 * M5). The kit runs the same rules as pure functions over the manifest that
 * `src/proofline/emit.ts` writes after ONE boot. This file proves the kit is
 * green on the real manifest and red on each broken one, so a kit that cannot
 * fail is caught here.
 *
 * The manifest: see ./manifestHarness.ts. Every rule check below is pure and
 * boots nothing.
 *
 * This file ships in the white-label zip, so every case here holds for an
 * adopter's tree too: the kit runs in ADOPTER mode (operatorOwn 'allow', no
 * schemaless ceiling) and nothing pins a count this tree alone has. The
 * upstream-only cases (the exact committed-catalog match, the schemaless
 * ceiling) are in test/steward/proofline-kit-upstream.test.ts (ADR 1217 D3/D4).
 *
 * Red when: the real manifest fails a rule (0); a section can be missing or
 * empty, or the declared section list can drift (S); an undeclared store, a
 * declaration with no store, or a committed-catalog drift passes (1); an
 * eraser with no exporter, an exemption for no eraser, or a mirror of no eraser
 * passes (2); an org-keyed store no delete path covers, or a hook that names
 * no collection, passes (3); a missing ceiling passes upstream, or adopter mode
 * runs the ratchet (4); an undeclared purge hook or cover passes (5).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { assertManifestShape, canonicalJson, diffManifests, MANIFEST_SECTIONS, type HostManifest, type ManifestCatalog } from '../../src/proofline/manifest.js';
import { registeredSubjectEraserIds } from '../../src/host/subjectErasure.js';
import { collectionDeclaration } from '../../src/host/dataCatalog.js';
import { getFeaturePacks } from '../../src/host/featureToggles/registry.js';
import { BACKEND, loadCommittedCatalog, loadRealManifest } from './manifestHarness.js';
import { erasersHaveExporters, orgDeleteCoversOrgKeyed, purgeHooksDeclared, runKit, schemalessCeiling, storesDeclared, type KitOptions } from '../../src/proofline/kit/rules.js';

let real: HostManifest;
let committed: ManifestCatalog;
/** Adopter mode, the mode an adopter's own `npm test` and kit lane run in. */
let adopter: KitOptions;
const clone = (): HostManifest => structuredClone(real);

beforeAll(() => {
  real = loadRealManifest();
  committed = loadCommittedCatalog();
  adopter = { committed, operatorOwn: 'allow' };
}, 300_000);

describe('ADR 1237 E3 — the kit on the real manifest', () => {
  it('0. every rule is green in adopter mode, over a real population', () => {
    const results = runKit(real, adopter);
    for (const r of results) expect(r.violations, r.rule).toEqual([]);
    // Not vacuous: each rule checked a real population; only the upstream-only
    // ratchet is skipped, and it says so (the upstream run is in test/steward/).
    expect(results.map((r) => [r.rule, r.checked > 0 || r.skipped !== undefined, r.skipped ?? null])).toEqual([
      ['stores-declared', true, null], ['erasers-have-exporters', true, null], ['org-delete-covers-org-keyed', true, null],
      ['schemaless-ceiling', true, 'upstream-only ratchet (ADR 1217 D4)'], ['purge-hooks-declared', true, null],
    ]);
    expect(real.stores.registered.length).toBeGreaterThanOrEqual(400);
    expect(real.dsar.erasers.length).toBeGreaterThan(20);
  });
});

describe('ADR 1237 P5 — the shell cannot vary the manifest', () => {
  it('E2. an inherited OPENWOP_* toggle is dropped before boot: same manifest as a clean shell', () => {
    // OPENWOP_TEST_SEAM_ENABLED=true mounts 65 more routes when it reaches the app
    // (measured 2026-12-08). The emit must drop it, so the manifest is the tree's.
    const path = join(mkdtempSync(join(tmpdir(), 'proofline-')), 'manifest.json');
    const r = spawnSync(process.execPath, [join(BACKEND, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(BACKEND, 'src', 'proofline', 'emit.ts'), '--out', path], {
      cwd: BACKEND, encoding: 'utf8', timeout: 240_000,
      env: { ...process.env, OPENWOP_TEST_SEAM_ENABLED: 'true', OPENWOP_PACK_DIR: '' },
    });
    expect(r.status, r.stderr.slice(-2000)).toBe(0);
    expect(r.stderr).toMatch(/inherited_dropped=[1-9]/);
    const shelled = JSON.parse(readFileSync(path, 'utf8')) as HostManifest;
    expect(shelled.routes.length).toBe(real.routes.length);
    expect(canonicalJson(shelled)).toBe(canonicalJson(real));
  }, 300_000);
});

describe('ADR 1237 E3 — sabotage witnesses', () => {
  it('S. a missing section, an empty section, or a drifted section list is refused', () => {
    for (const s of MANIFEST_SECTIONS) {
      const m: Record<string, unknown> = { ...clone() };
      delete m[s];
      expect(() => assertManifestShape(m), `missing ${s}`).toThrow(new RegExp(`section '${s}' is missing`));
    }
    const empty = clone(); empty.routes = [];
    expect(() => assertManifestShape(empty)).toThrow(/section 'routes' is empty/);
    const noErasers = clone(); noErasers.dsar.erasers = [];
    expect(() => assertManifestShape(noErasers)).toThrow(/section 'dsar' is empty/);
    const drift = clone(); drift.sections = drift.sections.filter((s) => s !== 'settings');
    expect(() => assertManifestShape(drift)).toThrow(/declared sections/);
    expect(() => runKit({ ...clone(), hostSlots: [] }, adopter)).toThrow(/section 'hostSlots' is empty/);
  });

  it('1a. an undeclared registered store is red', () => {
    const m = clone();
    m.stores.registered.push('sabotage:undeclared');
    m.stores.catalog.entries.push({ namespace: 'sabotage:undeclared', declared: false, owner: 'sabotage', indexed: false });
    expect(storesDeclared(m).violations).toContain('registered store sabotage:undeclared has no declaration');
    // ...and against the committed catalog it is also an unlisted store.
    expect(storesDeclared(m, { committed }).violations).toContain('store sabotage:undeclared is not in the committed data catalog');
  });

  it('1b. a declaration naming no registered store is red', () => {
    const m = clone();
    const victim = m.stores.registered.find((ns) => ns === 'workflow:ownership')!;
    m.stores.registered = m.stores.registered.filter((ns) => ns !== victim);
    expect(storesDeclared(m).violations).toContain('declaration workflow:ownership names no registered store');
  });

  it('1c. an upstream entry that drifted from the committed catalog is red even in adopter mode; an operator store passes there', () => {
    const drifted: ManifestCatalog = { ...committed, entries: committed.entries.map((e) => (e.namespace === 'workflow:ownership' ? { ...e, indexed: !e.indexed } : e)) };
    expect(storesDeclared(real, { committed: drifted, operatorOwn: 'allow' }).violations).toEqual(['store workflow:ownership differs from its committed catalog entry']);
    const m = clone();
    m.stores.registered.push('adopter-fixture:widget');
    m.stores.catalog.entries.push({ namespace: 'adopter-fixture:widget', declared: false, owner: 'adopter-fixture', indexed: false });
    m.stores.catalog.entries.sort((a, b) => a.namespace.localeCompare(b.namespace));
    expect(storesDeclared(m, { committed, operatorOwn: 'allow' }).violations).toEqual([]);
    expect(storesDeclared(m, { committed, operatorOwn: 'refuse' }).ok).toBe(false);
  });

  it('2a. an eraser whose only exporter stops mirroring it is red', () => {
    const m = clone();
    const owner = m.dsar.exporters.find((e) => e.mirrors.includes('eraseSubjectFeedback'));
    expect(owner, 'some exporter mirrors eraseSubjectFeedback').toBeDefined();
    for (const e of m.dsar.exporters) e.mirrors = e.mirrors.filter((id) => id !== 'eraseSubjectFeedback');
    expect(erasersHaveExporters(m).violations).toEqual(['eraser eraseSubjectFeedback has no exporter that mirrors it and no exemption']);
  });

  it('2b. an exemption or a mirror naming no registered eraser is red', () => {
    const m = clone();
    m.dsar.exemptions.push({ eraser: 'eraseNoSuchThing', reason: 'a reason long enough to read as a real one' });
    m.dsar.exporters[0]!.mirrors.push('eraseAlsoNotReal');
    expect(erasersHaveExporters(m).violations.sort()).toEqual([
      'exemption names eraseNoSuchThing, which is not a registered eraser',
      `exporter ${m.dsar.exporters[0]!.id} mirrors eraseAlsoNotReal, which is not a registered eraser`,
    ]);
  });

  it('3a. an org-keyed store no delete path covers is red', () => {
    const m = clone();
    expect(m.orgDelete.ownCascade).toContain('access-teams');
    m.orgDelete.ownCascade = m.orgDelete.ownCascade.filter((c) => c !== 'access-teams');
    expect(orgDeleteCoversOrgKeyed(m).violations).toEqual(['org-keyed store access-teams (orgId, cascade) is covered by no org-delete path']);
    // A new store that declares an org cascade, with no hook, is red too.
    const n = clone();
    n.stores.catalog.entries.push({
      namespace: 'sabotage:org-row', declared: true, owner: 'sabotage', indexed: false,
      declaration: { owner: 'sabotage', description: 'a sabotage row', tenantKey: 'field', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'operational', days: 1 }, references: [{ field: 'orgId', target: 'access-orgs', onDelete: 'cascade' }] },
    });
    expect(orgDeleteCoversOrgKeyed(n).violations).toEqual(['org-keyed store sabotage:org-row (orgId, cascade) is covered by no org-delete path']);
  });

  it('3b. a hook that names no collection, or deletes an undeclared org link, is red', () => {
    const m = clone();
    m.orgDelete.hooks.push({ id: 'sabotage.blind' });
    m.orgDelete.hooks.push({ id: 'sabotage.stray', collections: ['workflow:ownership'] });
    expect(orgDeleteCoversOrgKeyed(m).violations.sort()).toEqual([
      'org-delete hook sabotage.blind names no collection',
      'org-delete hook sabotage.stray deletes workflow:ownership, which declares no org reference',
    ]);
  });
});

describe('ADR 1237 — rules 4 and 5, and adopter mode', () => {
  it('4. upstream mode with no ceiling is red; adopter mode skips the ratchet and says so', () => {
    // The ceiling's own red cases need this tree's exact count: test/steward/proofline-kit-upstream.test.ts.
    const m = clone();
    expect(schemalessCeiling(m, { committed }).violations).toEqual(['no schemalessCeiling given: the upstream kit needs its config']);
    expect(schemalessCeiling(m, { committed, operatorOwn: 'allow' })).toMatchObject({ ok: true, skipped: expect.stringMatching(/upstream-only/) });
  });

  it('5. a purge hook with no declaration, or covering an undeclared store, is red', () => {
    const m = clone();
    expect(m.stores.tenantPurgeHooks).toContain('priority-matrix');
    m.stores.tenantPurgeHooks.push('sabotage-hook');
    const hook = m.stores.catalog.purgeHooks![0]!;
    hook.covers = [...hook.covers, 'sabotage:not-a-store', 'external:not-on-the-list'];
    expect(purgeHooksDeclared(m).violations).toEqual([
      'tenant purge hook sabotage-hook has no declarePurgeHook',
      `purge hook ${hook.id} covers sabotage:not-a-store, which is not a declared store`,
      `purge hook ${hook.id} covers external:not-on-the-list, which is not a declared store`,
    ]);
  });
});

describe('ADR 1237 P1/E3 — entry reads and the manifest diff', () => {
  it('E. the registry accessors report entry reads to the Tracegate hook, and only when one is installed', () => {
    const seen: string[] = [];
    Reflect.set(globalThis, '__tracegateEntry', (source: string, key: string) => { seen.push(`${source} ${key}`); });
    try {
      registeredSubjectEraserIds();
      collectionDeclaration('workflow:ownership');
      getFeaturePacks('crm');
    } finally { Reflect.deleteProperty(globalThis, '__tracegateEntry'); }
    expect(seen).toEqual(['manifest:dsar *', 'manifest:stores workflow:ownership', 'manifest:packPins crm/*']);
    expect(() => registeredSubjectEraserIds()).not.toThrow();
  });

  it('D. diffManifests names what changed, by the agreed keys, and nothing for an identical manifest', () => {
    for (const d of Object.values(diffManifests(real, clone()))) expect(d).toEqual({ added: [], removed: [], changed: [] });
    const b = clone();
    b.stores.registered.push('sabotage:new');
    b.stores.facts.push({ namespace: 'sabotage:new', valueCapBytes: 1, capExempt: false, tenantScoped: false, orgKeyed: false });
    const route = b.routes[0]!;
    route.guards = [...route.guards, 'sabotageGuard'];
    const pin = b.packPins.pop()!;
    b.orgDelete.ownCascade = b.orgDelete.ownCascade.slice(1);
    const d = diffManifests(real, b);
    expect(d.stores).toEqual({ added: ['sabotage:new'], removed: [], changed: [] });
    expect(d.routes.changed).toEqual([`${route.method} ${route.path}`]);
    expect(d.packPins.removed).toEqual([`${pin.feature}/${pin.name}`]);
    expect(d.orgDelete.changed).toEqual(['#ownCascade']);
  });
});
