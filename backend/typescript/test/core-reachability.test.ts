/**
 * ADR 1241 D6 / D1.4 — core reachability (core-shrink G1b + G2; user decision U1,
 * which amends ADR 1106 D3.1).
 *
 * G1b: the non-core feature packages a core-only build compiles, because core code
 * imports them, must equal `scripts/core-reachability.ledger.json` `coreClosure`
 * exactly, including HOW each is reached (host / core-feature / transitive).
 * G2: the core ids no boot entry reaches outside the registry must equal
 * `unreachableCore` exactly. An always-on feature may leave core only when the
 * ledger records it `disposition: "moves"`, no boot entry reaches it, and no
 * sellable bundle holds it. FAIL CLOSED (#6769 review): the walk cannot see
 * registry or id coupling, so a `stays` id (notifications, whose registration
 * installs the executor's emitter backend) or an unlisted id keeps the original
 * "MUST be in core" error even though no import reaches it.
 *
 * Fixture half: the walk follows static and dynamic imports, skips type-only ones,
 * never enters the registry or adopter code, and classifies host / core-feature /
 * transitive; the check reds on an unlisted package, a `via` that moved toward
 * host, a stale entry, an unlisted unreachable core id and a ceiling mismatch.
 * Real-tree half: today's tree yields exactly the committed ledger, and a ledger
 * without model-router (the chat loop's non-core import) reds.
 *
 * Sabotage (witnessed in the PR): delete the "is not listed" push in
 * `checkCoreReachability` (scripts/lib/core-reachability.mjs) and the
 * "an unlisted non-core package fails" and real-tree "without model-router" cases
 * go red. Second witness (the U1 branch): treat a `stays` disposition like
 * `moves` in `checkBundleCatalog` (scripts/gen-distribution.mjs) and "notifications
 * may not leave core" goes red.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeCoreReachability,
  bootReachableIds,
  checkCoreReachability,
  entryReachableIds,
  loadCoreReachabilityLedger,
  reachedFiles,
  resolveSpecifier,
  summarize,
  type CoreReachabilityAnalysis,
  type CoreReachabilityLedger,
} from '../../../scripts/lib/core-reachability.mjs';
import { checkCoreReachabilityList, checkBundleCatalog } from '../../../scripts/gen-distribution.mjs';

// These cases walk the whole source tree: seconds alone, past 15 s on a loaded machine.
vi.setConfig({ testTimeout: 60_000 });

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const REAL_LEDGER = join(ROOT, 'scripts', 'core-reachability.ledger.json');

let tmp: string;
let analysis: CoreReachabilityAnalysis;

function write(rel: string, body: string): void {
  const p = join(tmp, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body, 'utf8');
}

const SRC = 'backend/typescript/src';
const LAYERS = [{ layer: 'backend', srcDir: SRC, registry: `${SRC}/features/index.ts`, entries: [`${SRC}/index.ts`] }];
// core = alpha, zeta. beta, gamma, delta, epsilon, omega are not core.
const CORE = ['alpha', 'zeta'];
const ceiling = (count: number) => [{ date: '2026-12-11', count, why: 'fixture' }];

function ledger(over: Partial<{ closure: CoreReachabilityLedger['coreClosure']['features']; unreachable: CoreReachabilityLedger['unreachableCore']['features']; closureCeiling: number; unreachableCeiling: number }> = {}): CoreReachabilityLedger {
  const closure = over.closure ?? {
    beta: { via: { backend: 'host' }, why: 'host/a.ts' },
    gamma: { via: { backend: 'core-feature' }, why: 'alpha imports it' },
    delta: { via: { backend: 'transitive' }, why: 'gamma imports it' },
  };
  const unreachable = over.unreachable ?? { zeta: { disposition: 'stays', why: 'fixture: registry only' } };
  return {
    coreClosure: { ceilingHistory: ceiling(over.closureCeiling ?? Object.keys(closure).length), features: closure },
    unreachableCore: { ceilingHistory: ceiling(over.unreachableCeiling ?? Object.keys(unreachable).length), features: unreachable },
  };
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'owp-core-reach-'));
  write(`${SRC}/features/index.ts`, [
    "import { alphaFeature } from './alpha/feature.js';",
    "import { betaFeature } from './beta/feature.js';",
    "import { gammaFeature } from './gamma/feature.js';",
    "import { deltaFeature } from './delta/feature.js';",
    "import { epsilonFeature } from './epsilon/feature.js';",
    "import { zetaFeature } from './zeta/feature.js';",
    "import { omegaFeature } from './omega/feature.js';",
    'export const all = [alphaFeature, betaFeature, gammaFeature, deltaFeature, epsilonFeature, zetaFeature, omegaFeature];',
  ].join('\n'));
  for (const id of ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'omega']) {
    write(`${SRC}/features/${id}/feature.ts`, `export const ${id}Feature = { id: '${id}' };\n`);
  }
  // Boot entry: imports host/a (→ beta, a non-core package: a HOST edge), alpha's
  // service (alpha is boot-reachable), and the registry (never entered).
  write(`${SRC}/index.ts`, [
    "import './host/a.js';",
    "import './host/adopterLoader.js';",
    "import { a } from './features/alpha/service.js';",
    "import { all } from './features/index.js';",
    'export const boot = [a, all];',
  ].join('\n'));
  write(`${SRC}/host/a.ts`, [
    "import type { E } from '../features/epsilon/types.js';", // erased: not an edge
    "export async function later() { return import('../features/beta/svc.js'); }", // dynamic: an edge
    'export type X = E;',
  ].join('\n'));
  write(`${SRC}/features/alpha/service.ts`, "export const a = 1;\n");
  // alpha's registry entry imports gamma (a CORE-FEATURE edge); gamma imports delta
  // (TRANSITIVE: only a non-core package imports it).
  write(`${SRC}/features/alpha/feature.ts`, "import { g } from '../gamma/svc.js';\nexport const alphaFeature = { id: 'alpha', g };\n");
  write(`${SRC}/features/gamma/svc.ts`, "import { d } from '../delta/svc.js';\nexport const g = d;\n");
  write(`${SRC}/features/delta/svc.ts`, 'export const d = 1;\n');
  write(`${SRC}/features/beta/svc.ts`, 'export const b = 1;\n');
  write(`${SRC}/features/epsilon/types.ts`, 'export type E = string;\n');
  // omega is imported only by adopter code (ADR 1031): never part of upstream's list.
  write(`${SRC}/adopter/features/mine/feature.ts`, "import '../../../features/omega/feature.js';\n");
  write(`${SRC}/host/adopterLoader.ts`, "import '../adopter/features/mine/feature.js';\n");
  analysis = analyzeCoreReachability({ root: tmp, core: CORE, layers: LAYERS });
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('the walk (fixture)', () => {
  it('resolves .js specifiers to their .ts source and drops assets', () => {
    expect(resolveSpecifier(join(tmp, `${SRC}/index.ts`), './host/a.js')).toBe(join(tmp, `${SRC}/host/a.ts`));
    expect(resolveSpecifier(join(tmp, `${SRC}/index.ts`), './styles.css')).toBeNull();
  });

  it('classifies host, core-feature and transitive; skips type-only imports, the registry and adopter code', () => {
    const L = analysis.layers[0];
    expect(Object.fromEntries(L.via)).toEqual({ beta: 'host', gamma: 'core-feature', delta: 'transitive' });
    expect(L.hostSites.get('beta')).toEqual([`${SRC}/host/a.ts`]);
    // alpha is boot-reachable (index.ts imports its service); zeta only through the registry.
    expect([...L.entryFeatures].sort()).toEqual(['alpha', 'beta']);
    expect(summarize(analysis)).toMatchObject({ total: 3, host: 1, coreFeature: 1, transitive: 1, hostSites: 1 });
  });
});

describe('the boot walk the catalog check uses (it parses only what it needs)', () => {
  it('answers what the full analysis answers, on the fixture and on the real tree', () => {
    expect([...bootReachableIds({ root: tmp, layers: LAYERS })].sort()).toEqual(['alpha', 'beta']);
    const full = [...entryReachableIds(analyzeCoreReachability({ root: ROOT, core: [] }))].sort();
    expect(full.length).toBeGreaterThan(10); // not vacuous
    expect([...bootReachableIds({ root: ROOT })].sort()).toEqual(full);
  });

  it('parses a file whose specifier is escaped, follows a cycle, and skips a type-only import', () => {
    const src = join(tmp, 'walk/src');
    write('walk/src/index.ts', "import './a.js';\nimport type { T } from './erased.js';\nexport type X = T;\n");
    write('walk/src/a.ts', "import './index.js';\nimport '.\\x2fb.js'; // ./b.js, spelled with an escape\n");
    write('walk/src/b.ts', "export const later = () => import('./c.js');\n");
    write('walk/src/c.ts', "export * from './stopped.js';\n");
    for (const f of ['erased', 'stopped']) write(`walk/src/${f}.ts`, 'export type T = 1;\n');
    const seen = reachedFiles(src, [join(src, 'index.ts')], (f) => f.endsWith('stopped.ts'));
    expect([...seen].map((f) => f.slice(src.length + 1)).sort()).toEqual(['a.ts', 'b.ts', 'c.ts', 'index.ts']);
  });
});

describe('the check (fixture)', () => {
  it('passes on an exact ledger', () => {
    expect(checkCoreReachability({ analysis, core: CORE, ledger: ledger() }).errors).toEqual([]);
  });

  it('an unlisted non-core package fails', () => {
    const l = ledger({ closure: { gamma: { via: { backend: 'core-feature' }, why: 'x' }, delta: { via: { backend: 'transitive' }, why: 'x' } } });
    const errors = checkCoreReachability({ analysis, core: CORE, ledger: l }).errors;
    expect(errors.some((e) => e.includes("non-core 'beta'") && e.includes('is not listed'))).toBe(true);
  });

  it('a package now reached from host that the ledger calls transitive fails', () => {
    const l = ledger({ closure: {
      beta: { via: { backend: 'transitive' }, why: 'x' },
      gamma: { via: { backend: 'core-feature' }, why: 'x' },
      delta: { via: { backend: 'transitive' }, why: 'x' },
    } });
    const errors = checkCoreReachability({ analysis, core: CORE, ledger: l }).errors;
    expect(errors.some((e) => e.includes("'beta' is reached backend:host"))).toBe(true);
  });

  it('a stale closure entry fails, and so does a ceiling that does not match', () => {
    const l = ledger({ closure: { ...ledger().coreClosure.features, omega: { via: { backend: 'host' }, why: 'x' } }, closureCeiling: 3 });
    const errors = checkCoreReachability({ analysis, core: CORE, ledger: l }).errors;
    expect(errors.some((e) => e.includes("'omega' is listed but no longer compiles"))).toBe(true);
    expect(errors.some((e) => e.includes('coreClosure lists 4 entries, above its ceiling of 3'))).toBe(true);
  });

  it('a core id no boot entry reaches must be listed; a listed id that is reachable or not core is stale', () => {
    const missing = checkCoreReachability({ analysis, core: CORE, ledger: ledger({ unreachable: {} }) }).errors;
    expect(missing.some((e) => e.includes("core 'zeta' is reached from no boot entry"))).toBe(true);
    const stale = checkCoreReachability({ analysis, core: CORE, ledger: ledger({ unreachable: { zeta: { disposition: 'stays', why: 'x' }, alpha: { disposition: 'stays', why: 'x' }, beta: { disposition: 'stays', why: 'x' } } }) }).errors;
    expect(stale.some((e) => e.includes("'alpha' is listed but is now reached"))).toBe(true);
    expect(stale.some((e) => e.includes("'beta' is listed as staying core but is not core"))).toBe(true);
    // A `moves` entry outlives the move: it is the record that authorised the exit.
    const moved = checkCoreReachability({ analysis, core: CORE, ledger: ledger({ unreachable: { zeta: { disposition: 'stays', why: 'x' }, beta: { disposition: 'moves', why: 'x' } } }) }).errors;
    expect(moved.some((e) => e.includes("'beta'"))).toBe(false);
  });

  it('the loader refuses an entry with no reason, a bad via and an empty ceiling', () => {
    const p = join(tmp, 'bad-ledger.json');
    writeFileSync(p, JSON.stringify({
      coreClosure: { ceilingHistory: [], features: { beta: { via: { backend: 'sideways' }, why: '' } } },
      unreachableCore: { ceilingHistory: ceiling(1), features: { zeta: { why: '' } } },
    }));
    expect(() => loadCoreReachabilityLedger(p)).toThrow(/ceilingHistory is empty[\s\S]*'beta' has no why[\s\S]*sideways[\s\S]*'zeta' has no why[\s\S]*'zeta' needs a disposition/);
  });
});

describe("today's tree (the committed ledger)", () => {
  it('yields exactly the committed ledger, at both ceilings', () => {
    const r = checkCoreReachabilityList();
    expect(r.errors).toEqual([]);
    // ADR 1241's metric, printed by --check. The ledger's ceilings pin the counts.
    expect(r.closureCount).toBeGreaterThan(0);
    expect(r.summary.total).toBe(r.closureCount);
  });

  it('lists crm as a host import (the demo seeders) — and a ledger without it reds', () => {
    const real = JSON.parse(readFileSync(REAL_LEDGER, 'utf8')) as CoreReachabilityLedger;
    expect(real.coreClosure.features['crm']?.via.backend).toBe('host');
    const p = join(tmp, 'no-crm.json');
    const { ['crm']: _gone, ...rest } = real.coreClosure.features;
    const count = Object.keys(rest).length;
    writeFileSync(p, JSON.stringify({
      ...real,
      coreClosure: { ...real.coreClosure, ceilingHistory: [...real.coreClosure.ceilingHistory, { date: '2026-12-11', count, why: 'sabotage' }], features: rest },
    }));
    const errors = checkCoreReachabilityList({ ledgerPath: p }).errors;
    expect(errors.some((e) => e.includes("non-core 'crm'") && e.includes('is not listed'))).toBe(true);
  });
});

describe('U1 — an always-on feature leaves core only when unreachable and unsold (real tree)', () => {
  const real = () => JSON.parse(readFileSync(join(ROOT, 'distributions', 'bundles.json'), 'utf8')) as { core: string[]; bundles: Record<string, { features: string[]; sellable?: boolean }> };
  const alwaysOnErrors = (errors: string[], id: string) => errors.filter((e) => e.includes(`always-on feature '${id}'`));

  // Core-shrink W3 (w3ch): this used `channels`, which left core with a toggle and so
  // is no longer always-on. `ambient-work-graph` is the same shape today: always-on
  // (a retired toggle id), core, a ledger `moves` candidate no boot entry reaches.
  const PROBE = 'ambient-work-graph';

  it('ambient-work-graph (always-on, no boot entry reaches it) may become standalone', () => {
    const c = real();
    expect(c.core, 'the probe is still core').toContain(PROBE);
    const errors = checkBundleCatalog({ ...c, core: c.core.filter((f) => f !== PROBE) });
    expect(alwaysOnErrors(errors, PROBE)).toEqual([]);
  });

  it('but not in a sellable bundle; a `sellable: false` grouping is fine', () => {
    const c = real();
    const core = c.core.filter((f) => f !== PROBE);
    const sold = checkBundleCatalog({ ...c, core, bundles: { ...c.bundles, qa: { features: [PROBE] } } });
    expect(alwaysOnErrors(sold, PROBE).some((e) => e.includes("sellable bundle 'qa'"))).toBe(true);
    const grouped = checkBundleCatalog({ ...c, core, bundles: { ...c.bundles, qa: { features: [PROBE], sellable: false } } });
    expect(alwaysOnErrors(grouped, PROBE)).toEqual([]);
  });

  it('users (always-on, not a ledger move candidate) may not leave core', () => {
    const c = real();
    const errors = checkBundleCatalog({ ...c, core: c.core.filter((f) => f !== 'users') });
    expect(alwaysOnErrors(errors, 'users').some((e) => e.includes('MUST be in core'))).toBe(true);
  });

  it('FAIL CLOSED: notifications may not leave core although no import reaches it (registry coupling the walk cannot see)', () => {
    const real0 = JSON.parse(readFileSync(REAL_LEDGER, 'utf8')) as CoreReachabilityLedger;
    expect(real0.unreachableCore.features.notifications?.disposition).toBe('stays');
    // Core-shrink W4 (w4a): data-health left core for operator-console (U8), so the
    // always-on `stays` probe it filled here is now proposals (always-on, staying core).
    for (const id of ['notifications', 'proposals', 'access-hub', 'navigation-settings', 'dashboard']) {
      const c = real();
      const errors = checkBundleCatalog({ ...c, core: c.core.filter((f) => f !== id) });
      expect(alwaysOnErrors(errors, id).some((e) => e.includes('MUST be in core')), id).toBe(true);
    }
  });
});
