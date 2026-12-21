/**
 * ADR 1241 Q5 (D7) — once a distribution has DEPLOYED a feature, that feature's
 * subject eraser and exporter keep shipping after the distribution drops it.
 *
 * The hazard: a DSAR reports an eraser `excluded` (success, ADR 0586 D6) when no
 * module of its feature is bundled. True for a distribution that never shipped
 * the feature; false for one that shipped it, wrote rows, and later dropped it.
 * The record is `distributions/deployed/<name>.json` (append-only); the check is
 * `scripts/gen-distribution.mjs` (`generate({ backend })`, `--check`,
 * `--deploy-check`).
 *
 * The rules bind only what the BACKEND IMAGE builds (review of #6787): today's
 * Dockerfile sets no OPENWOP_DISTRIBUTION, so every image builds 'default' and
 * ships every eraser; a frontend-only slim has no erasers to retain. A slimmed
 * backend is simulated here with `backend: true` / `backendDistribution`.
 *
 * Cases:
 *  - a 'default' backend image: the deploy check passes with no ledger;
 *  - slimmed backend, shipped then excluded → the generated registry imports the
 *    feature's `subjectData.ts`; the bundle carries the eraser module but not the
 *    routes or feature.ts; the eraser is not excludable; at runtime it registers,
 *    RUNS (the row goes) and the DSAR does not report it `excluded`;
 *  - slimmed backend, never shipped → no retention; the deploy step refuses
 *    until a ledger is recorded, and names the adopter steps;
 *  - shipped, excluded, and no eraser-only entry (dealers) → generation FAILS;
 *  - an eraser-only closure that reaches feature.ts or a routes module → FAILS;
 *  - unreadable / malformed / proofOnly / unrecorded / deleted-feature ledger → FAILS;
 *  - `--record` records what the image builds; `--add` bootstraps earlier
 *    deploys and keeps features == union(log.added); append-only vs the base.
 *
 * Sabotage witnesses: drop the eraser-only block from the generated registry, or
 * let the deploy check pass a slimmed backend with no ledger → red.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  backendBuildDistribution, backendDistributionFromDockerfile, deployCheck, generate, recordShipped,
} from '../../../scripts/gen-distribution.mjs';
import { ledgerRemovals, parseLedger, retentionPlan } from '../../../scripts/lib/shipped-ledger.mjs';
import {
  backendBundleOptions, bundledFiles, excludableErasers, featureEraserRegistrations,
} from '../scripts/lib/subject-eraser-exclusions.mjs';
import { forkSafeExclude } from './helpers/forkAware.js';

const PKG = join(__dirname, '..');
const REPO = join(PKG, '..', '..');
// slim-proof's exclusion list, as a deployable (non-proofOnly) fork manifest. It cannot be
// proofOnly (a proof never carries a shipped ledger), so in a fork that runs this file the
// adopter's own features keep both closures: forkSafeExclude keeps whatever the fork's code
// needs (KickTodo: commerce). Upstream has no adopter code, so the list is unchanged.
const EXCLUDE = forkSafeExclude(['manual-tests', 'territories', 'sales-commissions', 'dealers', 'sales-maps', 'commerce', 'commerce-ucp', 'commerce-ucp-buyer', 'recommendations', 'promotions', 'discovery']);

let dir: string;
let name: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'q5-ledger-'));
  writeFileSync(join(dir, 'fork.json'), JSON.stringify({ name: 'fork', exclude: EXCLUDE }));
  name = relative(join(REPO, 'distributions'), join(dir, 'fork'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function writeLedger(features: string[], extra: Record<string, unknown> = {}): void {
  mkdirSync(join(dir, 'deployed'), { recursive: true });
  const sorted = [...new Set(features)].sort();
  writeFileSync(join(dir, 'deployed', 'fork.json'), JSON.stringify({ distribution: 'fork', features: sorted, log: [{ recorded: '2026-01-01', commit: null, added: sorted }], ...extra }));
}
const composed = (): string[] => generate(name, { write: false }).composedBackend;
const slim = { backendDistribution: '' as string | null };
beforeEach(() => { slim.backendDistribution = name; }); // the image builds this fork slimmed

async function bundle(registrySource: string): Promise<Set<string>> {
  const out = await build({ ...backendBundleOptions(PKG, { registrySource }), write: false, metafile: true, logLevel: 'silent' });
  return bundledFiles(out.metafile!, PKG, PKG);
}

describe('ADR 1241 Q5 — which backend the deploy really builds', () => {
  it('the Dockerfile sets no OPENWOP_DISTRIBUTION, so the image builds \'default\'', () => {
    expect(backendBuildDistribution()).toBe('default');
    expect(backendDistributionFromDockerfile('FROM node:22\nRUN npm run build\n')).toBe('default');
    expect(backendDistributionFromDockerfile('ENV OPENWOP_DISTRIBUTION=casavoga\nRUN npm run build')).toBe('casavoga');
    expect(backendDistributionFromDockerfile('RUN OPENWOP_DISTRIBUTION="kicktodo" npm run build')).toBe('kicktodo');
    // Unreadable → null = treated as slimmed (fail-closed).
    expect(backendDistributionFromDockerfile('ARG OPENWOP_DISTRIBUTION\nRUN npm run build')).toBeNull();
    expect(backendDistributionFromDockerfile('ENV OPENWOP_DISTRIBUTION=a\nRUN OPENWOP_DISTRIBUTION=b npm run build')).toBeNull();
    expect(backendDistributionFromDockerfile(null)).toBeNull();
  });

  it('a \'default\' backend image: the deploy check passes with no ledger (a frontend-only slim has no erasers to retain)', () => {
    expect(deployCheck(name, { backendDistribution: 'default' })).toEqual({ problems: [], backend: 'default' });
    expect(deployCheck(name)).toEqual({ problems: [], backend: 'default' }); // derived from the real Dockerfile
    // Even a ledger that lists a dropped feature with no eraser-only entry does
    // not block a frontend build or a 'default' image: every eraser ships there.
    writeLedger([...composed(), 'dealers']);
    expect(generate(name, { write: false }).retained).toEqual([]);
    expect(deployCheck(name, { backendDistribution: 'default' }).problems).toEqual([]);
  });

  it('an unknown backend (Dockerfile unreadable) is treated as the deployed distribution, slimmed', () => {
    const r = deployCheck(name, { backendDistribution: null });
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toMatch(/assumed, fail-closed/);
  });
});

describe('ADR 1241 Q5 — a slimmed backend retains a shipped feature\'s eraser', () => {
  it('never shipped: no ledger, nothing retained, and the deploy step refuses with the adopter steps', () => {
    const r = generate(name, { write: false, backend: true });
    expect(r.generated).toBe(true);
    expect(r.ledger).toBe(false);
    expect(r.retained).toEqual([]);
    expect(r.backendSource).not.toContain('subjectData.js');
    const { problems } = deployCheck(name, slim);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/SLIMMED backend image but has no shipped-feature ledger/);
    expect(problems[0]).toMatch(/--record fork --add <id>,<id>/);
    expect(problems[0]).toMatch(/subjectData\.ts exporting registerSubjectData\(\)/);
    // The full default build excludes nothing, so it has nothing to retain.
    expect(deployCheck('default', { backendDistribution: 'default' }).problems).toEqual([]);
  });

  it('shipped, then excluded: the eraser-only module ships (not the routes) and the eraser is never excludable', async () => {
    const without = generate(name, { write: false, backend: true });
    writeLedger([...composed(), 'territories']);
    const r = generate(name, { write: false, backend: true });
    expect(r.retained.map((x) => x.id)).toEqual(['territories']);
    expect(r.retained[0]).toMatchObject({ dir: 'territories', entry: 'src/features/territories/subjectData.ts' });
    expect(r.retained[0].registering).toContain('src/features/territories/erasure.ts');
    expect(r.backendSource).toContain("from './territories/subjectData.js'");
    expect(r.backendSource).toMatch(/__q5Retain_territories\(\);/);
    expect(r.excludedBackend).toContain('territories'); // still excluded as a feature
    expect(r.backendSource).not.toMatch(/\bterritoriesFeature\b/);
    expect(deployCheck(name, slim).problems).toEqual([]);

    const registrations = featureEraserRegistrations(PKG);
    const kept = await bundle(r.backendSource!);
    expect(kept.has('src/features/territories/subjectData.ts')).toBe(true);
    expect(kept.has('src/features/territories/erasure.ts')).toBe(true);
    expect(kept.has('src/features/territories/feature.ts')).toBe(false);
    expect(kept.has('src/features/territories/routes.ts')).toBe(false);
    expect(excludableErasers(kept, registrations)).not.toContain('eraseSubjectTerritories');

    // Non-vacuity: without the ledger the eraser module is NOT in the bundle.
    const dropped = await bundle(without.backendSource!);
    expect(dropped.has('src/features/territories/erasure.ts')).toBe(false);
  }, 240_000);

  it('shipped, excluded, and no eraser-only entry: generation FAILS and names the eraser\'s module', () => {
    // dealers registers its eraser inside feature.ts registerRoutes, and has no subjectData.ts.
    writeLedger([...composed(), 'dealers']);
    expect(() => generate(name, { write: false, backend: true })).toThrowError(/'dealers' shipped in a deployed build and is now excluded[\s\S]*features\/dealers\/subjectData\.ts is missing/);
    expect(() => deployCheck(name, slim)).toThrowError(/ADR 1241 Q5/);
  });

  it('an eraser-only entry that reaches feature.ts or a routes module FAILS (eraser-only means no routes)', () => {
    const pkg = mkdtempSync(join(tmpdir(), 'q5-pkg-'));
    try {
      const f = join(pkg, 'src', 'features', 'fake');
      mkdirSync(join(f, 'api'), { recursive: true });
      mkdirSync(join(pkg, 'src', 'routes'), { recursive: true });
      writeFileSync(join(pkg, 'src', 'routes', 'registerAllRoutes.ts'), 'export type RouteDeps = object;\nexport const x = 1;\n');
      writeFileSync(join(f, 'erasure.ts'), "export async function eraseFake() {}\nexport function registerFakeErasure() { registerSubjectEraser(eraseFake); }\n");
      writeFileSync(join(f, 'feature.ts'), "import { registerFakeErasure } from './erasure.js';\nexport const fakeFeature = { registerRoutes: () => registerFakeErasure() };\n");
      writeFileSync(join(f, 'routes.ts'), 'export function registerFakeRoutes() {}\n');
      writeFileSync(join(f, 'api', 'handlers.ts'), "import { x } from '../../../routes/registerAllRoutes.js';\nexport const h = x;\n");
      writeFileSync(join(f, 'helpers.ts'), "import type { RouteDeps } from '../../routes/registerAllRoutes.js';\nexport type D = RouteDeps;\n");
      // Clean: reaches only the eraser module (and a TYPE-only import of the route registry, which ships nothing).
      writeFileSync(join(f, 'subjectData.ts'), "import './helpers.js';\nexport { registerFakeErasure as registerSubjectData } from './erasure.js';\n");
      expect(retentionPlan(pkg, 'fake').problems).toEqual([]);
      // Reaches feature.ts.
      writeFileSync(join(f, 'subjectData.ts'), "import './feature.js';\nexport { registerFakeErasure as registerSubjectData } from './erasure.js';\n");
      expect(retentionPlan(pkg, 'fake').problems.join('\n')).toMatch(/reaches src\/features\/fake\/feature\.ts, which would ship the feature/);
      // Reaches a routes module by name.
      writeFileSync(join(f, 'subjectData.ts'), "import './routes.js';\nexport { registerFakeErasure as registerSubjectData } from './erasure.js';\n");
      expect(retentionPlan(pkg, 'fake').problems.join('\n')).toMatch(/reaches routes module src\/features\/fake\/routes\.ts/);
      // Reaches a module that imports the route registry as a VALUE (and the registry itself).
      writeFileSync(join(f, 'subjectData.ts'), "import './api/handlers.js';\nexport { registerFakeErasure as registerSubjectData } from './erasure.js';\n");
      const p = retentionPlan(pkg, 'fake').problems.join('\n');
      expect(p).toMatch(/reaches routes module src\/features\/fake\/api\/handlers\.ts/);
      expect(p).toMatch(/reaches routes module src\/routes\/registerAllRoutes\.ts/);
    } finally {
      rmSync(pkg, { recursive: true, force: true });
    }
    // The real territories entry is clean under the same rule.
    expect(retentionPlan(PKG, 'territories').problems).toEqual([]);
  });

  it('an unreadable ledger fails closed (backend or not)', () => {
    mkdirSync(join(dir, 'deployed'), { recursive: true });
    writeFileSync(join(dir, 'deployed', 'fork.json'), '{"distribution": "fork", "features": [');
    expect(() => generate(name, { write: false })).toThrowError(/unreadable[\s\S]*fail-closed/);
    expect(() => deployCheck(name, slim)).toThrowError(/unreadable/);
    expect(() => deployCheck(name, { backendDistribution: 'default' })).toThrowError(/unreadable/);
  });

  it('a malformed ledger fails closed (an id dropped from "features" but still in the log)', () => {
    const all = [...composed(), 'territories'].sort();
    mkdirSync(join(dir, 'deployed'), { recursive: true });
    writeFileSync(join(dir, 'deployed', 'fork.json'), JSON.stringify({ distribution: 'fork', features: all.filter((f) => f !== 'territories'), log: [{ recorded: '2026-01-01', added: all }] }));
    expect(() => generate(name, { write: false })).toThrowError(/logged but not listed \[territories\]/);
  });

  it('a slimmed backend that composes a feature the ledger does not record is refused (record before deploy)', () => {
    writeLedger(composed().filter((f) => f !== 'crm'));
    expect(() => generate(name, { write: false, backend: true })).toThrowError(/does not record: crm/);
  });

  it('a ledger naming a feature no registry registers fails a slimmed backend (its eraser was deleted with it)', () => {
    writeLedger([...composed(), 'a-feature-that-was-deleted']);
    expect(() => generate(name, { write: false, backend: true })).toThrowError(/no backend registry registers any more: a-feature-that-was-deleted/);
  });

  it('a proofOnly manifest may not carry a ledger', () => {
    writeFileSync(join(dir, 'fork.json'), JSON.stringify({ name: 'fork', proofOnly: true, exclude: EXCLUDE }));
    writeLedger(composed());
    expect(() => generate(name, { write: false })).toThrowError(/proofOnly \(never deployed\)/);
  });
});

describe('ADR 1241 Q5 — recording', () => {
  it('--record records what the backend IMAGE builds: every feature while it builds \'default\'', () => {
    const all = generate('default', { write: false }).composedBackend;
    const r = recordShipped(name, { now: new Date('2026-12-11T00:00:00Z'), commit: 'abc', backendDistribution: 'default' });
    expect(r.backend).toBe('default');
    expect(r.added).toEqual(all);
    expect(r.added).toContain('territories'); // the manifest excludes it; the image built it
    expect(r.added.length).toBeGreaterThan(composed().length);
  });

  it('--record on a slimmed backend unions its composed set, append-only; a removal is detected against the base', () => {
    const first = recordShipped(name, { now: new Date('2026-12-11T00:00:00Z'), commit: 'abc', backendDistribution: name });
    expect(first.added).toEqual(composed());
    expect(recordShipped(name, { backendDistribution: name }).added).toEqual([]); // idempotent
    const text = readFileSync(join(dir, 'deployed', 'fork.json'), 'utf8');
    const head = parseLedger(text, 'fork');
    expect([...head.features].sort()).toEqual(composed());
    writeLedger([...composed(), 'territories']);
    const base = readFileSync(join(dir, 'deployed', 'fork.json'), 'utf8');
    expect(ledgerRemovals(base, head, 'fork')).toEqual(['territories']);
    expect(ledgerRemovals(null, head, 'fork')).toEqual([]);
  });

  it('--add bootstraps features an earlier deploy shipped, as its own log entry, keeping features == union(log.added)', () => {
    recordShipped(name, { backendDistribution: name });
    const r = recordShipped(name, { backendDistribution: name, add: ['territories', 'crm'] });
    expect(r.added).toEqual(['territories']); // crm is already recorded
    const ledger = parseLedger(readFileSync(join(dir, 'deployed', 'fork.json'), 'utf8'), 'fork');
    expect(ledger.features.has('territories')).toBe(true);
    const last = ledger.log[ledger.log.length - 1] as { added: string[]; bootstrap?: string };
    expect(last).toMatchObject({ added: ['territories'], bootstrap: expect.stringMatching(/earlier deploy/) });
    // The slimmed backend now retains territories' eraser.
    expect(generate(name, { write: false, backend: true }).retained.map((x) => x.id)).toEqual(['territories']);
    // A deleted or misspelt id is refused, not recorded.
    expect(() => recordShipped(name, { backendDistribution: name, add: ['no-such-feature'] })).toThrowError(/no backend registry registers: no-such-feature/);
  });
});

describe('ADR 1241 Q5 — at runtime a retained eraser runs and is never reported excluded', () => {
  it('dropped without retention reads as success over live rows; retained, the eraser runs', async () => {
    const { openStorage } = await import('../src/storage/index.js');
    const { initHostExtPersistence } = await import('../src/host/hostExtPersistence.js');
    initHostExtPersistence(await openStorage('memory://'));
    const { expectedSubjectErasers } = await import('../src/host/subjectEraserManifest.js');
    const { eraseSubject, registeredSubjectEraserIds, __setBuildExcludedSubjectErasersForTest } = await import('../src/host/subjectErasure.js');
    const { registeredSubjectExporterIds } = await import('../src/host/subjectExport.js');
    const { createModel, createTerritory, listTerritories } = await import('../src/features/territories/entities/territories.js');
    const T = 't-q5-retain';
    const O = 'o-q5';
    const SUBJECT = 'user-q5-erased';
    const m = await createModel(T, O, { name: 'FY27' }, 'user-q5-admin');
    await createTerritory(T, O, m.modelId, { name: 'West', memberSubjectIds: [SUBJECT, 'user-q5-kept'] }, 'user-q5-admin');
    const members = async (): Promise<string[]> => (await listTerritories(T, O, m.modelId)).flatMap((t) => t.memberSubjectIds);

    // A slim build in which every manifest eraser this process did not register
    // is measured excludable (the shape #6784 produces for a dropped feature).
    __setBuildExcludedSubjectErasersForTest(expectedSubjectErasers());
    try {
      expect(registeredSubjectEraserIds()).not.toContain('eraseSubjectTerritories');
      const before = await eraseSubject(T, SUBJECT);
      expect(before.excluded).toContain('eraseSubjectTerritories');
      expect(before.failed).toBe(0);
      expect(await members()).toContain(SUBJECT); // the hazard: "success", row intact

      const { registerSubjectData } = await import('../src/features/territories/subjectData.js');
      registerSubjectData();
      expect(registeredSubjectEraserIds()).toContain('eraseSubjectTerritories');
      expect(registeredSubjectExporterIds()).toContain('exportSubjectTerritories');
      const after = await eraseSubject(T, SUBJECT);
      expect(after.excluded).not.toContain('eraseSubjectTerritories');
      expect(after.missing).toEqual([]);
      expect(after.failed).toBe(0);
      expect(await members()).not.toContain(SUBJECT);
      expect(await members()).toContain('user-q5-kept');
    } finally {
      __setBuildExcludedSubjectErasersForTest(undefined);
    }
  });
});
