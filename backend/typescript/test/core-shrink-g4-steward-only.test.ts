/**
 * ADR 0630 P3 / ADR 1241 G4 — the steward-only mark (core-shrink Wave 0).
 *
 * `distributions/bundles.json` `stewardOnly` names features that are the
 * steward's own (`manual-tests` first). The invariant (ADR 0630): nothing
 * steward-only is reachable from an adopter's build. So:
 *  - TIER GATE: a steward-only id may not be core, unless it carries an `inCore`
 *    reason (the exact backlog: manual-tests is core today, and Wave 1 moves it);
 *  - no sellable bundle may hold one;
 *  - every manifest must exclude each non-core steward-only id, including a
 *    manifest that excludes nothing. Only upstream's own `default` is exempt; in
 *    a FORK (`scripts/lib/fork-signal.mjs`) `default` is an adopter's fallback
 *    build and the white-label zip ships it, so it is covered (#6779 review);
 *  - the ids allowed to stay in core (`inCore`) are EXACTLY
 *    `scripts/steward-only-incore.ledger.json` (shrink-only), so a new
 *    steward-only id cannot be added already excepted.
 *
 * Sabotage (witnessed in the PR):
 *  1. delete the "is in core, which every adopter build ships" push in
 *     `checkStewardOnly` → the tier-gate cases go red;
 *  2. drop the fork condition from the `default` exemption in
 *     `stewardOnlyShipped` → "a fork's default ships it" goes red;
 *  3. drop the no-raise loop in `loadStewardInCoreLedger` → "is truly
 *     shrink-only" goes red.
 *
 * ADR 1241 G4 FORK OVERLAY (2026-12-20) — the "a fake fork" blocks at the end.
 *
 * ADR 1241 G4 fork overlay (2026-12-20) — core-shrink's distribution checks on a
 * FORK, proven on a fake adopter.
 *
 * Every white-label fork went red on sync (KickTodo: 27 tests in 9 files, five
 * shapes, `.git/probes/core-review/FORK-BREAKAGE.md`): a fork's `default` could not
 * drop the steward-only `manual-tests` without editing upstream's `default.json`,
 * and upstream's proof manifests (slim-proof, no-sales, a test's temp manifest)
 * checked the fork's adopter code in both closures. This file copies the parts of
 * this tree the checks read into a scratch root, adds a minimal adopter that does
 * what KickTodo's does, and runs the real scripts there in a child process:
 *
 *  - `fork-fixture`, a backend + frontend adopter feature that hard-depends on
 *    `territories` and imports it, imports `voice` without declaring it, and
 *    declares an example-data seeder;
 *  - `distributions/adopter/default-exclude.json`, the overlay dropping
 *    `manual-tests` from the fork's default;
 *  - `distributions/upstream-core.json`, the release stamp a fork carries.
 *
 * Green here: the fork signal, `default` (exactly the overlay dropped), every
 * upstream proof manifest, a proofOnly temp manifest, the import-boundary gate and
 * `gen-distribution --check`. Still RED here, so the change weakens nothing: the
 * adopter's OWN manifest that drops `territories` (dependsOn) or `voice` (import
 * closure), a fork default with no overlay, and an overlay naming a
 * non-steward-only id.
 *
 * Sabotage (witnessed in the PR): drop the proofOnly adopter-edge filter in
 * `generate()` (gen-distribution.mjs, the import closure) → slim-proof and no-sales
 * go red on the fixture's `territories` import.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, constants, cpSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkStewardOnly, stewardOnlyShipped, checkBundleCatalog, generate, loadStewardInCoreLedger, loadForkDefaultExcludes, refuseForkProofBuild } from '../../../scripts/gen-distribution.mjs';
import { forkSignal, ADOPTER_SIGNAL_PATHS, upstreamPins } from '../../../scripts/lib/fork-signal.mjs';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';
import { expectReadsAsUpstreamOrNamedFork, firstPartySources } from './helpers/forkAware.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
type Catalog = { core: string[]; stewardOnly?: Record<string, { why: string; inCore?: string }>; bundles: Record<string, { label?: string; features: string[]; sellable?: boolean }> };
const real = (): Catalog => JSON.parse(readFileSync(join(REPO, 'distributions', 'bundles.json'), 'utf8')) as Catalog;
const registered = new Set(['manual-tests', 'users', 'kb', 'crm']);

describe('checkStewardOnly (pure)', () => {
  it('the tier gate: a steward-only id in core needs an inCore reason', () => {
    const errors = checkStewardOnly({ stewardOnly: { 'manual-tests': { why: 'QA' } }, core: ['manual-tests'], registered });
    expect(errors.some((e) => e.includes("steward-only 'manual-tests' is in core"))).toBe(true);
    expect(checkStewardOnly({ stewardOnly: { 'manual-tests': { why: 'QA', inCore: 'Wave 1' } }, core: ['manual-tests'], registered })).toEqual([]);
  });

  it('an inCore reason on an id that left core is stale (the backlog is exact)', () => {
    const errors = checkStewardOnly({ stewardOnly: { 'manual-tests': { why: 'QA', inCore: 'Wave 1' } }, core: [], registered });
    expect(errors.some((e) => e.includes("stewardOnly['manual-tests'].inCore is stale"))).toBe(true);
  });

  it('refuses a sellable bundle holding one; a `sellable: false` grouping is fine', () => {
    const mark = { 'manual-tests': { why: 'QA' } };
    const sold = checkStewardOnly({ stewardOnly: mark, core: [], bundles: { qa: { features: ['manual-tests'] } }, registered });
    expect(sold.some((e) => e.includes("is in sellable bundle 'qa'"))).toBe(true);
    expect(checkStewardOnly({ stewardOnly: mark, core: [], bundles: { qa: { features: ['manual-tests'], sellable: false } }, registered })).toEqual([]);
  });

  it('the inCore set is exact: a new id may not arrive already excepted, and a stale backlog id fails', () => {
    const marks = { 'manual-tests': { why: 'QA', inCore: 'Wave 1' }, kb: { why: 'QA too', inCore: 'later' } };
    const errors = checkStewardOnly({ stewardOnly: marks, core: ['manual-tests', 'kb'], registered, inCoreBacklog: ['manual-tests'] });
    expect(errors.some((e) => e.includes("stewardOnly['kb'].inCore is not in scripts/steward-only-incore.ledger.json"))).toBe(true);
    const stale = checkStewardOnly({ stewardOnly: { 'manual-tests': { why: 'QA', inCore: 'Wave 1' } }, core: ['manual-tests'], registered, inCoreBacklog: ['manual-tests', 'users'] });
    expect(stale.some((e) => e.includes("lists 'users', which carries no stewardOnly inCore"))).toBe(true);
  });

  it('refuses an unregistered id and a mark with no reason', () => {
    const errors = checkStewardOnly({ stewardOnly: { ghost: { why: 'x' }, kb: { why: '' } }, core: [], registered });
    expect(errors.some((e) => e.includes("unregistered feature 'ghost'"))).toBe(true);
    expect(errors.some((e) => e.includes("'kb' has no why"))).toBe(true);
  });
});

describe('stewardOnlyShipped (pure)', () => {
  const stewardOnly = { 'manual-tests': { why: 'QA' } };
  it('an adopter manifest that does not exclude a non-core steward-only id ships it', () => {
    expect(stewardOnlyShipped({ name: 'kicktodo', excluded: new Set(), stewardOnly, core: [] })).toEqual(['manual-tests']);
    expect(stewardOnlyShipped({ name: 'kicktodo', excluded: new Set(['manual-tests']), stewardOnly, core: [] })).toEqual([]);
  });
  it('upstream\'s own default (the steward\'s full build) may ship it; a core id is the tier gate\'s backlog, not this check\'s', () => {
    expect(stewardOnlyShipped({ name: 'default', excluded: new Set(), stewardOnly, core: [] })).toEqual([]);
    expect(stewardOnlyShipped({ name: 'default', excluded: new Set(), stewardOnly, core: [], fork: false })).toEqual([]);
    expect(stewardOnlyShipped({ name: 'kicktodo', excluded: new Set(), stewardOnly, core: ['manual-tests'] })).toEqual([]);
  });
});

describe('a fork\'s default is not exempt', () => {
  const stewardOnly = { 'manual-tests': { why: 'QA' } };
  it('a fork\'s default ships a non-core steward-only id, so it fails; excluding it passes', () => {
    expect(stewardOnlyShipped({ name: 'default', excluded: new Set(), stewardOnly, core: [], fork: true })).toEqual(['manual-tests']);
    expect(stewardOnlyShipped({ name: 'default', excluded: new Set(['manual-tests']), stewardOnly, core: [], fork: true })).toEqual([]);
  });

  it('the fork signal is the shared helper: openwop-app reads as upstream, an adopter path makes a fork', () => {
    // ADR 1241 G4 fork overlay (2026-12-20): `toEqual([])` on upstream; in a fork that
    // runs this file, exactly its adopter paths (it reddened every fork on sync).
    expectReadsAsUpstreamOrNamedFork(REPO);
    const root = mkdtempSync(join(tmpdir(), 'owp-g4-fork-'));
    try {
      mkdirSync(join(root, 'frontend/react/src/adopter'), { recursive: true });
      expect(forkSignal(root)).toEqual(['frontend/react/src/adopter']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the inCore ledger', () => {
  it('the committed ledger is empty at its ceiling of 0 (manual-tests left core, ADR 1241 P5 Wave 1)', () => {
    expect(loadStewardInCoreLedger()).toEqual({ ids: [], errors: [] });
  });

  it('a ledger whose size is off its ceiling, or whose record has no reason, fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'owp-g4-ledger-'));
    try {
      const p = join(dir, 'l.json');
      writeFileSync(p, JSON.stringify({ ceilingHistory: [{ date: '2026-12-11', count: 1, why: '' }], ids: ['manual-tests', 'kb'] }));
      const r = loadStewardInCoreLedger(p);
      expect(r.errors.some((e) => e.includes('needs a date, an integer count and a why'))).toBe(true);
      expect(r.errors.some((e) => e.includes('lists 2 id(s) but its last ceiling record says 1'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is truly shrink-only: an appended record that raises the ceiling (with a new inCore id to match) fails; a lowering passes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'owp-g4-ledger-'));
    try {
      const raised = join(dir, 'raised.json');
      writeFileSync(raised, JSON.stringify({
        ceilingHistory: [{ date: '2026-12-11', count: 1, why: 'first' }, { date: '2026-12-12', count: 2, why: 'sneak kb in' }],
        ids: ['manual-tests', 'kb'],
      }));
      const r = loadStewardInCoreLedger(raised);
      expect(r.errors.some((e) => e.includes('record 1 raises the ceiling from 1 to 2'))).toBe(true);
      // The size matches the last record, so only the no-raise rule catches it.
      expect(r.errors.some((e) => e.includes('lists 2 id(s)'))).toBe(false);
      const lowered = join(dir, 'lowered.json');
      writeFileSync(lowered, JSON.stringify({
        ceilingHistory: [{ date: '2026-12-11', count: 1, why: 'first' }, { date: '2026-12-12', count: 0, why: 'manual-tests left core' }],
        ids: [],
      }));
      expect(loadStewardInCoreLedger(lowered).errors).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the committed catalog', () => {
  it('marks manual-tests steward-only, out of core with no inCore reason, in no bundle, and is valid (ADR 1241 P5 Wave 1)', () => {
    const c = real();
    expect(c.stewardOnly?.['manual-tests']?.why).toBeTruthy();
    expect(c.stewardOnly?.['manual-tests']?.inCore).toBeUndefined();
    expect(c.core).not.toContain('manual-tests');
    expect(Object.values(c.bundles).some((b) => b.features.includes('manual-tests'))).toBe(false);
    expect(checkBundleCatalog().filter((e) => /steward/i.test(e))).toEqual([]);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('putting manual-tests back in core reds the real catalog (the tier gate runs inside checkBundleCatalog)', () => {
    const c = real();
    const errors = checkBundleCatalog({ ...c, core: [...c.core, 'manual-tests'] });
    expect(errors.some((e) => e.includes("steward-only 'manual-tests' is in core"))).toBe(true);
  });

  it('every committed manifest still generates, and none but default ships manual-tests', () => {
    for (const name of ['default', 'no-sales', 'slim-proof']) expect(() => generate(name, { write: false })).not.toThrow();
    expect(generate('no-sales', { write: false }).excludedBackend).toContain('manual-tests');
    expect(generate('slim-proof', { write: false }).excludedBackend).toContain('manual-tests');
  });
});

// ---------------------------------------------------------------------------
// ADR 1241 G4 fork overlay (2026-12-20): a fake fork (see the header).
// ---------------------------------------------------------------------------

/** What the checks read. Copy-on-write where the filesystem allows (APFS, btrfs). */
const COPY = ['scripts', 'distributions', 'backend/typescript/src', 'backend/typescript/scripts', 'backend/typescript/package.json', 'frontend/react/src', 'frontend/react/package.json', 'frontend/react/e2e'];
/**
 * UPSTREAM-ONLY content (2026-12-20, KickTodo fcee35934): this file runs in forks
 * too, and a scratch copy of a FORK inherited its adopter files (KickTodo's own
 * scripts/adopter-check.sh made the signal four paths; its distributions/kicktodo.json
 * was walked as a manifest and failed on the fixture's dependency). So before the
 * fixture is added, the copy drops every fork signal path, any `<dir>/upstream.json`
 * pin, the release stamp and core delta, `distributions/deployed/`, and every
 * distributions/*.json that is not upstream's own. The precondition case below
 * asserts the result reads as upstream, so the fixture means the same in any tree.
 */
const UPSTREAM_DISTRIBUTIONS = new Set(['bundles.json', 'default.json', 'no-sales.json', 'slim-proof.json']);
const FORK_DATA_FILES = ['distributions/core-delta.json', 'distributions/upstream-core.json', 'distributions/deployed'];

let fxRoot: string;
let upstreamOnlySignal: string[] = ['(not computed)'];
let upstreamLockBefore = '';

function put(rel: string, body: string): void {
  mkdirSync(dirname(join(fxRoot, rel)), { recursive: true });
  writeFileSync(join(fxRoot, rel), body, 'utf8');
}

/** Run `code` (an ES module body) against the fixture's own scripts; returns parsed JSON stdout. */
function inFixture(code: string): Record<string, { ok: boolean; value?: unknown; error?: string }> {
  const file = join(fxRoot, `probe-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(file, `
const out = {};
const run = async (k, f) => { try { out[k] = { ok: true, value: await f() }; } catch (e) { out[k] = { ok: false, error: String(e?.message ?? e) }; } };
${code}
process.stdout.write(JSON.stringify(out));
`, 'utf8');
  const r = spawnSync('node', [file], { cwd: fxRoot, encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024 });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Record<string, { ok: boolean; value?: unknown; error?: string }>;
}

function cli(args: string[]): { status: number | null; out: string } {
  const r = spawnSync('node', args, { cwd: fxRoot, encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe('ADR 1241 G4 fork overlay — a fake fork (scratch copy, real scripts)', () => {
  beforeAll(() => {
    fxRoot = mkdtempSync(join(tmpdir(), 'owp-fork-fixture-'));
    for (const rel of COPY) {
      cpSync(join(REPO, rel), join(fxRoot, rel), {
        recursive: true,
        mode: constants.COPYFILE_FICLONE,
        filter: (src) => basename(src) !== 'node_modules' && !/\.distribution\.tsx?$/.test(src),
      });
    }
    for (const rel of [...ADOPTER_SIGNAL_PATHS, ...FORK_DATA_FILES]) rmSync(join(fxRoot, rel), { recursive: true, force: true });
    for (const pin of upstreamPins(fxRoot)) rmSync(join(fxRoot, pin.file), { force: true });
    for (const f of readdirSync(join(fxRoot, 'distributions'))) {
      if (f.endsWith('.json') && !f.startsWith('__test') && !UPSTREAM_DISTRIBUTIONS.has(f)) rmSync(join(fxRoot, 'distributions', f), { force: true });
    }
    upstreamOnlySignal = forkSignal(fxRoot);
    upstreamLockBefore = readFileSync(join(fxRoot, 'frontend/react/e2e/pinned-baselines.lock.json'), 'utf8');
    // The import-closure allowlist requires each guarded site's named test to exist.
    const allowlist = JSON.parse(readFileSync(join(REPO, 'scripts/distribution-import-closure.allowlist.json'), 'utf8')) as { features?: Record<string, { sites?: Array<string | { test?: string }> }> };
    for (const group of Object.values(allowlist.features ?? {})) {
      for (const site of group.sites ?? []) {
        if (typeof site === 'string' || !site.test) continue;
        mkdirSync(dirname(join(fxRoot, site.test)), { recursive: true });
        cpSync(join(REPO, site.test), join(fxRoot, site.test));
      }
    }
    // The import scan parses with the backend's TypeScript (distribution-import-closure.mjs).
    symlinkSync(join(REPO, 'backend/typescript/node_modules'), join(fxRoot, 'backend/typescript/node_modules'), 'dir');

    put('backend/typescript/src/adopter/features/fork-fixture/feature.ts', [
      "import type { BackendFeature } from '../../../features/types.js';",
      "import { territoriesFeature } from '../../../features/territories/feature.js';",
      "import { registerVoiceRoutes } from '../../../features/voice/routes.js';",
      'void territoriesFeature; void registerVoiceRoutes;',
      'export const forkFixtureFeature: BackendFeature = {',
      "  id: 'fork-fixture',",
      "  dependsOn: ['territories'],",
      "  demo: { seeders: [{ id: 'demo-fork-fixture', label: 'Fork fixture', run: async () => ({ action: 'skipped' }) }] },",
      '};',
      '',
    ].join('\n'));
    put('frontend/react/src/adopter/features/fork-fixture/routes.tsx', [
      "import { TerritoriesPage } from '../../../features/territories/TerritoriesPage.js';",
      'void TerritoriesPage;',
      "export const forkFixtureFeature = { id: 'fork-fixture', routes: [] };",
      '',
    ].join('\n'));
    // ADR 1031 P3: an adopter's own raw <button> never lands on upstream's button ratchet.
    put('frontend/react/src/adopter/features/fork-fixture/Page.tsx', 'export const P = () => <button className="fork-chip">fork</button>;\n');
    put('distributions/adopter/default-exclude.json', JSON.stringify({ exclude: { 'manual-tests': 'the steward\'s QA console: never in this fork\'s default (fixture)' } }, null, 2));
  }, 180_000);

  afterAll(() => { if (fxRoot) rmSync(fxRoot, { recursive: true, force: true }); });

  it('the scratch copy is UPSTREAM-ONLY before the fixture is added, in any tree', () => {
    expect(upstreamOnlySignal).toEqual([]);
  });

  describe('a fake fork: adopter brand baselines and adopter buttons stay off upstream\'s gates', () => {
    const VISUAL = (): string[] => cli(['scripts/check-pinned-baselines.mjs', '--root', fxRoot, '--list-visual-specs']).out.trim().split('\n').filter(Boolean);
    let brand: { before: ReturnType<typeof cli>; write: ReturnType<typeof cli>; after: ReturnType<typeof cli>; brandLock: string; upstreamLockAfter: string };
    beforeAll(() => {
      const specs = VISUAL();
      for (const spec of specs) {
        put(`frontend/react/e2e/brand-snapshots/${spec}-snapshots/brand-chromium-darwin.png`, `brand-d-${spec}`);
        put(`frontend/react/e2e/brand-snapshots/${spec}-snapshots/brand-chromium-pinned.png`, `brand-p-${spec}`);
      }
      const before = cli(['scripts/check-pinned-baselines.mjs', '--root', fxRoot]);
      const write = cli(['scripts/check-pinned-baselines.mjs', '--root', fxRoot, '--write']);
      const after = cli(['scripts/check-pinned-baselines.mjs', '--root', fxRoot]);
      brand = {
        before, write, after,
        brandLock: readFileSync(join(fxRoot, 'frontend/react/e2e/brand-snapshots/pinned-baselines.lock.json'), 'utf8'),
        upstreamLockAfter: readFileSync(join(fxRoot, 'frontend/react/e2e/pinned-baselines.lock.json'), 'utf8'),
      };
    }, 120_000);

    it('a brand root with no adopter lock fails, naming the adopter-owned lock (not upstream\'s)', () => {
      expect(VISUAL().length, 'non-vacuity: upstream has visual specs').toBeGreaterThan(0);
      expect(brand.before.status, brand.before.out).toBe(1);
      expect(brand.before.out).toContain('not in e2e/brand-snapshots/pinned-baselines.lock.json');
    });

    it('--write records the brand hashes in e2e/brand-snapshots/pinned-baselines.lock.json and leaves upstream\'s lock byte-identical', () => {
      expect(brand.write.status, brand.write.out).toBe(0);
      expect(brand.after.status, brand.after.out).toBe(0);
      const lock = JSON.parse(brand.brandLock) as { version: number; darwin: Record<string, string> };
      expect(lock.version).toBe(1);
      expect(Object.keys(lock.darwin).sort()).toEqual(VISUAL().map((s) => `${s}-snapshots/brand-chromium`).sort());
      expect(brand.upstreamLockAfter).toBe(upstreamLockBefore);
    });

    it('a brand -darwin re-recorded without its -pinned twin still fails against the adopter lock', () => {
      const spec = VISUAL()[0]!;
      const img = join(fxRoot, `frontend/react/e2e/brand-snapshots/${spec}-snapshots/brand-chromium-darwin.png`);
      const saved = readFileSync(img);
      writeFileSync(img, 'brand-d-rerecorded');
      try {
        const r = cli(['scripts/check-pinned-baselines.mjs', '--root', fxRoot]);
        expect(r.status).toBe(1);
        expect(r.out).toContain('the -darwin image changed after its -pinned twin was rendered');
      } finally {
        writeFileSync(img, saved);
      }
    });

    it('the button ratchet counts upstream\'s sites only: the fork\'s adopter <button> is not one (ADR 1031 P3)', () => {
      const gate = join(REPO, 'frontend/react/scripts/check-unwrapped-buttons.mjs');
      const count = (src: string): { status: number | null; n: number } => {
        const r = spawnSync('node', [gate], { encoding: 'utf8', env: { ...process.env, OPENWOP_GATE_SRC: src } });
        return { status: r.status, n: Number(/(\d+) raw <button> sites/.exec(`${r.stdout}${r.stderr}`)?.[1] ?? NaN) };
      };
      const fork = count(join(fxRoot, 'frontend/react/src'));
      const host = count(join(REPO, 'frontend/react/src'));
      expect(Number.isFinite(fork.n) && fork.n > 100, 'non-vacuity: the scan counted upstream\'s sites').toBe(true);
      expect(fork.n).toBe(host.n);
      expect(fork.status).toBe(host.status);
    });
  });

  describe('a fake fork: the checks are green where upstream code is the subject', () => {
    let r: ReturnType<typeof inFixture>;
    beforeAll(() => {
      r = inFixture(`
  const g = await import('./scripts/gen-distribution.mjs');
  const { forkSignal } = await import('./scripts/lib/fork-signal.mjs');
  const { coreDigest } = await import('./scripts/lib/stamp-upstream-core.mjs');
  const fs = await import('node:fs');
  const core = JSON.parse(fs.readFileSync('distributions/bundles.json', 'utf8')).core;
  fs.writeFileSync('distributions/upstream-core.json', JSON.stringify({ version: null, commit: 'fixture', core, coreSha256: coreDigest(core) }));
  const pick = (x) => ({ generated: x.generated, excludedBackend: x.excludedBackend ?? [], excludedFrontend: x.excludedFrontend ?? [] });
  await run('signal', () => forkSignal('.'));
  await run('adopterIds', () => [...g.adopterFeatureIds()].sort());
  await run('manifests', () => g.committedManifestNames());
  await run('default', () => pick(g.generate('default', { write: false })));
  await run('noSales', () => pick(g.generate('no-sales', { write: false })));
  await run('slimProof', () => pick(g.generate('slim-proof', { write: false })));
  fs.mkdirSync('tmp-m', { recursive: true });
  fs.writeFileSync('tmp-m/proof.json', JSON.stringify({ proofOnly: true, bundles: ['crm'], features: ['consent'] }));
  await run('tempProof', () => pick(g.generate('../tmp-m/proof', { write: false })));
  fs.writeFileSync('tmp-m/own-territories.json', JSON.stringify({ exclude: ['territories', 'manual-tests'] }));
  await run('ownDropsDep', () => pick(g.generate('../tmp-m/own-territories', { write: false })));
  fs.writeFileSync('tmp-m/own-voice.json', JSON.stringify({ exclude: ['voice', 'manual-tests'] }));
  await run('ownDropsImport', () => pick(g.generate('../tmp-m/own-voice', { write: false })));
  await run('coreSync', () => g.checkCoreSyncList());
  const b = await import('./scripts/check-feature-import-boundary.mjs');
  for (const n of ['slim-proof', 'no-sales', 'default']) await run('build:' + n, () => { g.refuseForkProofBuild(n); return 'buildable'; });
  await run('boundary', () => { const x = b.checkFeatureImportBoundary(); return { violations: x.violations.length, stale: x.stale.length, allowlisted: x.allowlisted.length }; });
  `);
    }, 300_000);

    it('reads as a fork, through the adopter paths and the overlay', () => {
      // brand-snapshots/ joins once the brand-baseline block above has run (vitest runs describes in order).
      expect(r.signal).toEqual({ ok: true, value: ['backend/typescript/src/adopter', 'frontend/react/src/adopter', 'distributions/adopter', 'frontend/react/e2e/brand-snapshots'] });
      expect(r.adopterIds).toEqual({ ok: true, value: ['fork-fixture'] });
      // The stamp and a delta are fork data files, never walked as manifests.
      expect((r.manifests!.value as string[])).not.toContain('upstream-core');
    });

    it('default drops exactly the overlay (manual-tests), from both registries', () => {
      expect(r.default).toEqual({ ok: true, value: { generated: true, excludedBackend: ['manual-tests'], excludedFrontend: ['manual-tests'] } });
    });

    it('every upstream proof manifest generates: adopter code is out of both closures', () => {
      expect(r.noSales?.ok, r.noSales?.error).toBe(true);
      expect(r.slimProof?.ok, r.slimProof?.error).toBe(true);
      expect(r.tempProof?.ok, r.tempProof?.error).toBe(true);
      // Non-vacuity: each really drops the feature the adopter depends on and imports.
      for (const k of ['noSales', 'slimProof', 'tempProof']) expect((r[k]!.value as { excludedBackend: string[] }).excludedBackend, k).toContain('territories');
    });

    it('a fork never BUILDS a proofOnly manifest (its closures skip adopter code); default builds', () => {
      for (const n of ['slim-proof', 'no-sales']) {
        expect(r['build:' + n]?.ok, n).toBe(false);
        expect(r['build:' + n]?.error, n).toContain(`distribution '${n}' is proofOnly, and this tree is a fork`);
      }
      expect(r['build:default']).toEqual({ ok: true, value: 'buildable' });
    });

    it('the adopter\'s OWN manifests keep both closures', () => {
      expect(r.ownDropsDep?.ok).toBe(false);
      expect(r.ownDropsDep?.error).toContain("adopter feature 'fork-fixture' (always included) hard-depends on 'territories' (excluded)");
      expect(r.ownDropsImport?.ok).toBe(false);
      expect(r.ownDropsImport?.error).toMatch(/violates the import closure[\s\S]*backend\/typescript\/src\/adopter\/features\/fork-fixture\/feature\.ts:\d+ imports 'voice'/);
    });

    it('core sync (G5) and the import-boundary gate are green on the fork', () => {
      expect(r.coreSync?.ok, r.coreSync?.error).toBe(true);
      expect((r.coreSync!.value as { errors: string[] }).errors).toEqual([]);
      expect(r.boundary).toMatchObject({ ok: true, value: { violations: 0, stale: 0 } });
    });

    it('the gates\' real entry points exit 0 on the fork', () => {
      const boundary = cli(['scripts/check-feature-import-boundary.mjs']);
      expect(boundary.status, boundary.out).toBe(0);
      const check = cli(['scripts/gen-distribution.mjs', '--check']);
      expect(check.status, check.out).toBe(0);
      expect(check.out).toMatch(/✓ default: excludes BE 1 \/ FE 1/);
    }, 300_000);
  });

  describe('a fake fork: a build first, then the U1 importer scans (run order, 2026-12-20)', () => {
    it('the generator writes the three default *.distribution.ts registries (overlay), and the shared scan treats them as registries', () => {
      const gen = cli(['scripts/gen-distribution.mjs']);
      expect(gen.status, gen.out).toBe(0);
      const generated = [
        'backend/typescript/src/features/index.distribution.ts',
        'frontend/react/src/features/registry.distribution.ts',
        'frontend/react/src/features/dashboardTiles.registry.distribution.ts',
      ];
      for (const g of generated) expect(readFileSync(join(fxRoot, g), 'utf8'), g).toMatch(/GENERATED by scripts\/gen-distribution\.mjs for distribution 'default'/);
      // A U1 scan as the core-shrink tests write it: who imports chat-autotitle outside its package and the registry?
      const importers = ['backend/typescript/src', 'frontend/react/src'].flatMap((root) => firstPartySources(join(fxRoot, root)))
        .filter((p) => !p.includes('/features/chat-autotitle/') && !p.endsWith('/features/index.ts'))
        .filter((p) => /(?:from\s+|import\s*\(\s*)['"][^'"]*\/chat-autotitle\//.test(readFileSync(p, 'utf8')));
      expect(importers, 'generated registries and adopter code are not importers').toEqual([]);
      // Non-vacuity: the generated registry DOES import it, and the walk would see it without the helper's rule.
      expect(readFileSync(join(fxRoot, generated[0]!), 'utf8')).toContain("from './chat-autotitle/feature.js'");
    }, 120_000);
  });

  describe('a fake fork: what must stay red', () => {
    it('a fork default with no overlay still fails G4, and the error names the overlay', () => {
      const r = inFixture(`
  const fs = await import('node:fs');
  fs.renameSync('distributions/adopter/default-exclude.json', 'distributions/adopter/off.json');
  try {
    const g = await import('./scripts/gen-distribution.mjs');
    await run('default', () => g.generate('default', { write: false }).generated);
  } finally { fs.renameSync('distributions/adopter/off.json', 'distributions/adopter/default-exclude.json'); }
  `);
      expect(r.default?.ok).toBe(false);
      expect(r.default?.error).toContain("distribution 'default' ships steward-only feature(s) 'manual-tests'");
      expect(r.default?.error).toContain('distributions/adopter/default-exclude.json');
    }, 120_000);
  });
});

describe('the overlay file (pure, on this tree)', () => {
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'owp-overlay-')); });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
  const file = (name: string, body: unknown): string => { const p = join(dir, name); writeFileSync(p, JSON.stringify(body)); return p; };

  it('an absent file reads as null (upstream: default.json alone decides default)', () => {
    expect(loadForkDefaultExcludes(join(dir, 'absent.json'))).toBeNull();
  });

  it('accepts a steward-only id with a reason', () => {
    expect(loadForkDefaultExcludes(file('ok.json', { $doc: 'x', exclude: { 'manual-tests': 'QA console' } }))).toEqual({ exclude: { 'manual-tests': 'QA console' } });
  });

  it('refuses a steward-only id that is still in core (core is never excludable)', () => {
    const p = file('incore.json', { exclude: { 'manual-tests': 'QA console' } });
    expect(() => loadForkDefaultExcludes(p, { core: ['manual-tests'], stewardOnly: { 'manual-tests': { why: 'QA', inCore: 'a later wave' } } })).toThrow(/'manual-tests' is steward-only but still in core/);
    expect(loadForkDefaultExcludes(p, { core: [], stewardOnly: { 'manual-tests': { why: 'QA' } } })).toEqual({ exclude: { 'manual-tests': 'QA console' } });
  });

  it('upstream still builds its own proofs (ci:distribution builds slim-proof)', () => {
    // On a tree with no fork signal the proof is buildable (a scratch upstream with only the manifest);
    // one adopter path makes it a fork, and the same build is refused.
    const up = mkdtempSync(join(tmpdir(), 'owp-up-'));
    try {
      mkdirSync(join(up, 'distributions'), { recursive: true });
      writeFileSync(join(up, 'distributions', 'p.json'), JSON.stringify({ proofOnly: true, exclude: [] }));
      expect(() => refuseForkProofBuild('p', up)).not.toThrow();
      mkdirSync(join(up, 'backend/typescript/src/adopter'), { recursive: true });
      expect(() => refuseForkProofBuild('p', up)).toThrow(/is proofOnly, and this tree is a fork/);
    } finally {
      rmSync(up, { recursive: true, force: true });
    }
  });

  it('refuses a non-steward-only id (slimming belongs in the adopter\'s own manifest), a missing reason, and unknown keys', () => {
    expect(() => loadForkDefaultExcludes(file('crm.json', { exclude: { crm: 'smaller build' } }))).toThrow(/'crm' is not steward-only/);
    expect(() => loadForkDefaultExcludes(file('why.json', { exclude: { 'manual-tests': '' } }))).toThrow(/'manual-tests' has no reason/);
    expect(() => loadForkDefaultExcludes(file('keys.json', { exclude: {}, include: ['crm'] }))).toThrow(/unknown key\(s\) include/);
    expect(() => loadForkDefaultExcludes(file('arr.json', { exclude: ['manual-tests'] }))).toThrow(/must be an object/);
  });
});

// ---------------------------------------------------------------------------
// 2026-12-20 sweep guard (KickTodo 9c546ec67): the fork-gap patterns cannot come back.
// ---------------------------------------------------------------------------

describe('fork-aware sweep guard: no backend test re-introduces a fork-gap pattern', () => {
  // Patterns are assembled from parts so this file does not match itself.
  const RAW_DEFAULT = new RegExp(["generate\\('default'", '[^\\n]*\\)\\.generated\\)\\.toBe\\(false\\)'].join(''));
  const HAND_WALKER = new RegExp(['function ', 'sources\\(dir'].join(''));
  const TEMP_MANIFEST = ["relative(join(REPO, 'distrib", "utions')"].join('');
  const TEST_ROOT = join(REPO, 'backend/typescript/test');
  const testFiles = (dir: string, out: string[] = []): string[] => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'helpers' && e.name !== 'node_modules') testFiles(p, out); }
      else if (e.name.endsWith('.test.ts')) out.push(p);
    }
    return out;
  };
  const files = testFiles(TEST_ROOT).map((p) => ({ rel: p.slice(TEST_ROOT.length + 1), text: readFileSync(p, 'utf8') }));

  it('non-vacuity: the scan reads the backend test tree', () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(files.filter((f) => f.text.includes('expectStockDefault(')).length, 'the helper is in use').toBeGreaterThan(10);
  });

  it('"default generates nothing" goes through expectStockDefault (a fork\'s default drops its overlay ids)', () => {
    expect(files.filter((f) => RAW_DEFAULT.test(f.text)).map((f) => f.rel)).toEqual([]);
  });

  it('a distribution test\'s importer scan goes through firstPartySources (generated registries and src/adopter are not importers)', () => {
    const offenders = files.filter((f) => f.text.includes('gen-distribution.mjs') && HAND_WALKER.test(f.text)).map((f) => f.rel);
    expect(offenders).toEqual([]);
  });

  it('a temp manifest is a proof (proofManifest), or a deployable one built with forkSafeExclude', () => {
    const offenders = files
      .filter((f) => f.text.includes(TEMP_MANIFEST))
      .filter((f) => !/proofManifest\(|forkSafeExclude\(|proofOnly: true/.test(f.text))
      .map((f) => f.rel);
    expect(offenders).toEqual([]);
  });

  it('witness: each rule fires on the shape it bans', () => {
    expect(RAW_DEFAULT.test(["expect(gen", "erate('default', { write: false }).gene", 'rated).toBe(false);'].join(''))).toBe(true);
    expect(HAND_WALKER.test(['function ', 'sources(dir: string, out: string[] = [])'].join(''))).toBe(true);
  });
});
