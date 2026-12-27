/**
 * ADR 1106 D4 / P3 (ADR 1236 PR 9) — the distribution import-closure check.
 *
 * Excluding a feature drops its registry entry; it does not stop code that stays
 * in the build from importing the feature's package, which then ships with its
 * routes unregistered. `gen-distribution.mjs` now refuses that unless the import
 * site is listed in `scripts/distribution-import-closure.allowlist.json`.
 *
 * Fixture half: a core module importing an excluded package fails; a listed
 * guarded site passes (and a backlog site passes, reported as backlog); the scan
 * reads static, dynamic and type-only imports and comments correctly; an allowlist
 * that grows past its ceiling, or carries a stale site, a guarded site without a
 * test, or a group without a reason, fails.
 * Real-tree half: today's tree yields exactly the committed allowlist, including
 * the edges ADR 1106 names; `generate()` runs the check (an empty allowlist reds
 * the real slim-proof manifest).
 *
 * Sabotage (witnessed 2026-12-08): delete the `if (importClosure.violations.length
 * > 0) throw …` line in `generate()` (scripts/gen-distribution.mjs) and "generate()
 * runs the check" goes red. Witnessed 2026-12-09 (#6704 review): put the old
 * regex scanner back, and the three "a real import after …" cases go red (a comment
 * or a semicolon-less type swallowed the import). Other sabotages each case
 * names: dropping the dynamic `import()` branch reds the scan case; removing the
 * ceiling comparison reds the shrink-only case.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';
import {
  scanImportEdges,
  closureEdges,
  declaredDependency,
  loadImportClosureAllowlist,
  checkImportClosure,
  checkImportClosureInventory,
  ceilingHistoryPrefixErrors,
  moduleEdges,
  type ImportEdge,
} from '../../../scripts/lib/distribution-import-closure.mjs';
import { generate, checkImportClosureList } from '../../../scripts/gen-distribution.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const REAL_ALLOWLIST = join(ROOT, 'scripts', 'distribution-import-closure.allowlist.json');

let tmp: string;
let edges: ImportEdge[];

function write(rel: string, body: string): void {
  const p = join(tmp, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body, 'utf8');
}

function allowlistFile(name: string, body: unknown): string {
  const p = join(tmp, name);
  writeFileSync(p, JSON.stringify(body), 'utf8');
  return p;
}

const SRC = 'backend/typescript/src';
const CEILING = (count: number) => [{ date: '2026-12-08', count, why: 'fixture' }];

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'owp-import-closure-'));
  write(`${SRC}/features/index.ts`, [
    "import { alphaFeature } from './alpha/feature.js';",
    "import { betaFeature } from './beta/feature.js';",
    'export const all = [alphaFeature, betaFeature];',
  ].join('\n'));
  write(`${SRC}/features/alpha/feature.ts`, 'export const alphaFeature = { id: "alpha" };\n');
  write(`${SRC}/features/beta/feature.ts`, 'export const betaFeature = { id: "beta" };\n');
  write(`${SRC}/features/beta/service.ts`, 'export type Row = { id: string };\nexport function load(): Row[] { return []; }\n');
  // A core module that imports the beta package: the edge under test.
  write(`${SRC}/host/core.ts`, "import { load } from '../features/beta/service.js';\nexport const rows = load();\n");
  // A dynamic import ships the package too (esbuild inlines it).
  write(`${SRC}/host/lazy.ts`, "export async function later() {\n  const { load } = await import('../features/beta/service.js');\n  return load();\n}\n");
  // Erased at compile time, or prose: never edges.
  write(`${SRC}/host/typesOnly.ts`, [
    "import type { Row } from '../features/beta/service.js';",
    "import { type Row as R2 } from '../features/beta/service.js';",
    "// import { load } from '../features/beta/service.js';",
    '/**',
    " * See `import('../features/beta/service.js')` for the loader.",
    ' */',
    'export type Both = Row | R2;',
  ].join('\n'));
  // Feature → feature: alpha imports beta.
  write(`${SRC}/features/alpha/uses.ts`, "export { load } from '../beta/service.js';\n");
  // A package's own imports are not edges.
  write(`${SRC}/features/beta/self.ts`, "import { load } from './service.js';\nexport const own = load;\n");
  edges = scanImportEdges({ root: tmp, srcDir: join(tmp, SRC), registryFile: join(tmp, SRC, 'features/index.ts') });
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('the scan (fixture)', () => {
  it('reads static, re-export and dynamic imports; skips type-only imports, comments and a package\'s own imports', () => {
    // Sabotage: drop the dynamic-import branch (m[5]) from EDGE_RE, and lazy.ts disappears.
    expect(edges.map((e) => [e.file.replace(`${SRC}/`, ''), e.target, e.from, e.dynamic]).sort()).toEqual([
      ['features/alpha/uses.ts', 'beta', 'alpha', false],
      ['host/core.ts', 'beta', null, false],
      ['host/lazy.ts', 'beta', null, true],
    ]);
    expect(edges.find((e) => e.file.endsWith('host/lazy.ts'))?.line).toBe(2);
  });

  // #6704 review: a regex scanner let these three shapes hide the real import that
  // follows. Each must be found, as a value import, at its own line.
  it.each([
    ['a line comment ending in a statement-like phrase', 'lineComment.ts', "// keep lazy; import it below\nimport { load } from '../features/beta/service.js';\nexport const a = load;\n", 2],
    ['a block comment holding a semicolon', 'blockComment.ts', "/* see below; export it\n then */ import { load } from '../features/beta/service.js';\nexport const b = load;\n", 2],
    ['a semicolon-less exported type', 'typeNoSemi.ts', "export type Shape = {\n  a: number\n}\nimport { load } from '../features/beta/service.js'\nexport const c: Shape = { a: load().length }\n", 4],
  ] as const)('finds a real import after %s', (_label, name, body, line) => {
    const shapes = join(tmp, 'shapes');
    const src = join(shapes, SRC);
    mkdirSync(join(src, 'features', 'beta'), { recursive: true });
    mkdirSync(join(src, 'host'), { recursive: true });
    writeFileSync(join(src, 'features', 'index.ts'), "import { betaFeature } from './beta/feature.js';\nexport const all = [betaFeature];\n");
    writeFileSync(join(src, 'features', 'beta', 'feature.ts'), 'export const betaFeature = { id: "beta" };\n');
    writeFileSync(join(src, 'features', 'beta', 'service.ts'), 'export function load(): string[] { return []; }\n');
    writeFileSync(join(src, 'host', name), body);
    const found = scanImportEdges({ root: shapes, srcDir: src, registryFile: join(src, 'features', 'index.ts') })
      .filter((e) => e.file === `${SRC}/host/${name}`);
    expect(found.map((e) => [e.target, e.line, e.dynamic])).toEqual([['beta', line, false]]);
  });

  // 2026-12-22: `mayHaveCrossFeatureEdge` skips the parse for a file whose source
  // text holds no relative specifier into another feature. An escaped literal's
  // raw text differs from its cooked text, so the prefilter must parse it, not
  // skip it; a template may hold a bare `'`, which must not cut its capture short.
  // Sabotage (witnessed): with `\.\.?\/` in place of `[.\\]`, escInside goes
  // missing; with one shared quote class, quoteInTemplate does.
  it('the parse prefilter never hides an edge: escaped and template specifiers are still found', () => {
    const shapes = mkdtempSync(join(tmp, 'prefilter-'));
    const src = join(shapes, SRC);
    mkdirSync(join(src, 'features', 'beta'), { recursive: true });
    mkdirSync(join(src, 'features', 'alpha'), { recursive: true });
    mkdirSync(join(src, 'host'), { recursive: true });
    writeFileSync(join(src, 'features', 'index.ts'), "import { alphaFeature } from './alpha/feature.js';\nimport { betaFeature } from './beta/feature.js';\nexport const all = [alphaFeature, betaFeature];\n");
    writeFileSync(join(src, 'features', 'beta', 'service.ts'), 'export function load(): string[] { return []; }\n');
    writeFileSync(join(src, 'host', 'escInside.ts'), "// features/\nimport { load } from '..\\x2ffeatures/beta/service.js';\nexport const a = load;\n");
    writeFileSync(join(src, 'host', 'escFirst.ts'), "// features/\nimport { load } from '\\x2e./features/beta/service.js';\nexport const b = load;\n");
    writeFileSync(join(src, 'host', 'template.ts'), 'export const c = () => import(`../features/beta/service.js`);\n');
    writeFileSync(join(src, 'host', 'quoteInTemplate.ts'), "export const e = () => import(`../features/beta/'svc.js`);\n");
    // Inside a feature, only `./` and out-of-tree specifiers: nothing to parse, nothing found.
    writeFileSync(join(src, 'features', 'alpha', 'own.ts'), "import { x } from './x.js';\nimport { y } from '../../host/y.js';\nexport const d = [x, y];\n");
    const found = scanImportEdges({ root: shapes, srcDir: src, registryFile: join(src, 'features', 'index.ts') });
    expect(found.map((e) => [e.file.replace(`${SRC}/`, ''), e.target, e.line, e.dynamic]).sort()).toEqual([
      ['host/escFirst.ts', 'beta', 2, false],
      ['host/escInside.ts', 'beta', 2, false],
      ['host/quoteInTemplate.ts', 'beta', 1, true],
      ['host/template.ts', 'beta', 1, true],
    ]);
  });

  // core-shrink S8 (#6741): a second distribution-filtered registry (the dashboard
  // tile registry) is skipped like the feature registry; nothing else is.
  it('skips an `alsoRegistries` module like the registry, and only that module', () => {
    const tileRegistry = join(tmp, SRC, 'features/tiles.registry.ts');
    // (the comment names `features/`, as the real registry's does, so the scan's prefilter reads the file)
    writeFileSync(tileRegistry, "// lists features/<dir>/tiles\nimport { load } from './beta/service.js';\nexport const tiles = [load];\n");
    const base = { root: tmp, srcDir: join(tmp, SRC), registryFile: join(tmp, SRC, 'features/index.ts') };
    const file = `${SRC}/features/tiles.registry.ts`;
    expect(scanImportEdges(base).map((e) => e.file)).toContain(file);
    const skipped = scanImportEdges({ ...base, alsoRegistries: [tileRegistry] }).map((e) => e.file);
    expect(skipped).not.toContain(file);
    expect(skipped).toContain(`${SRC}/host/core.ts`);
    rmSync(tileRegistry);
  });

  // The per-process parse memo (2026-12-18) must be keyed on the source TEXT, not
  // only the path: an edited file must re-parse, and a caller's mutation of a
  // returned edge must not leak into the next answer.
  it('moduleEdges answers from the text it is given: same path, new text, new edges; results are not shared', () => {
    const file = join(tmp, SRC, 'host/memo.ts');
    const first = moduleEdges("import { a } from './one.js';\nexport const x = a;\n", file);
    expect(first.map((e) => [e.spec, e.line])).toEqual([['./one.js', 1]]);
    first[0]!.spec = 'mutated';
    const again = moduleEdges("import { a } from './one.js';\nexport const x = a;\n", file);
    expect(again.map((e) => e.spec), 'a caller mutation does not reach the memo').toEqual(['./one.js']);
    const edited = moduleEdges("export const y = 1;\nimport { b } from './two.js';\nimport('./three.js');\n", file);
    expect(edited.map((e) => [e.spec, e.line, e.dynamic])).toEqual([['./two.js', 2, false], ['./three.js', 3, true]]);
  });

  it('drops an edge along a declared dependsOn, and an importer that leaves with the excluded set', () => {
    const declared = declaredDependency({ alpha: ['beta'] });
    expect(closureEdges(edges, new Set(['beta']), declared).map((p) => p.file)).not.toContain(`${SRC}/features/alpha/uses.ts`);
    expect(closureEdges(edges, new Set(['alpha', 'beta'])).map((p) => p.file)).not.toContain(`${SRC}/features/alpha/uses.ts`);
    expect(closureEdges(edges, new Set(['beta'])).map((p) => p.file)).toContain(`${SRC}/features/alpha/uses.ts`);
  });
});

describe('generation (fixture)', () => {
  const none = declaredDependency({});

  it('a core module importing an excluded package fails', () => {
    const allowlist = loadImportClosureAllowlist(allowlistFile('empty.json', { ceilingHistory: CEILING(0), features: {} }), tmp);
    const r = checkImportClosure({ edges, excluded: new Set(['beta']), declared: none, allowlist });
    expect(r.violations.map((p) => [p.file, p.feature, p.lines])).toEqual([
      [`${SRC}/features/alpha/uses.ts`, 'beta', [1]],
      [`${SRC}/host/core.ts`, 'beta', [1]],
      [`${SRC}/host/lazy.ts`, 'beta', [2]],
    ]);
  });

  it('a listed guarded site passes; a listed backlog site passes as backlog', () => {
    write('test/guard.test.ts', '// the fixture guard test\n');
    const allowlist = loadImportClosureAllowlist(allowlistFile('listed.json', {
      ceilingHistory: CEILING(3),
      features: {
        beta: {
          why: 'fixture: core reads beta rows',
          sites: [
            { file: `${SRC}/host/core.ts`, guard: 'rows() returns [] when the beta toggle is off', test: 'test/guard.test.ts' },
            `${SRC}/host/lazy.ts`,
            `${SRC}/features/alpha/uses.ts`,
          ],
        },
      },
    }), tmp);
    const r = checkImportClosure({ edges, excluded: new Set(['beta']), declared: none, allowlist });
    expect(r.violations).toEqual([]);
    expect(r.guarded.map((p) => p.file)).toEqual([`${SRC}/host/core.ts`]);
    expect(r.backlog.map((p) => p.file)).toEqual([`${SRC}/features/alpha/uses.ts`, `${SRC}/host/lazy.ts`]);
  });

  it('an allowlist entry matches on file AND feature, never the file alone', () => {
    const allowlist = loadImportClosureAllowlist(allowlistFile('wrong-feature.json', {
      ceilingHistory: CEILING(1),
      features: { alpha: { why: 'fixture', sites: [`${SRC}/host/core.ts`] } },
    }), tmp);
    const r = checkImportClosure({ edges, excluded: new Set(['beta']), declared: none, allowlist });
    expect(r.violations.map((p) => p.file)).toContain(`${SRC}/host/core.ts`);
  });
});

describe('the allowlist (fixture)', () => {
  it('refuses a guarded site with no test, a test that does not exist, a group with no reason, a ceiling with no reason', () => {
    const load = (name: string, body: unknown) => () => loadImportClosureAllowlist(allowlistFile(name, body), tmp);
    expect(load('no-test.json', { ceilingHistory: CEILING(1), features: { beta: { why: 'x', sites: [{ file: 'a.ts', guard: 'g' }] } } }))
      .toThrowError(/must name its guard and its test/);
    expect(load('ghost-test.json', { ceilingHistory: CEILING(1), features: { beta: { why: 'x', sites: [{ file: 'a.ts', guard: 'g', test: 'test/nope.test.ts' }] } } }))
      .toThrowError(/names a test that does not exist: test\/nope\.test\.ts/);
    expect(load('no-why.json', { ceilingHistory: CEILING(1), features: { beta: { sites: ['a.ts'] } } }))
      .toThrowError(/features\['beta'\] has no why/);
    expect(load('ceiling-no-why.json', { ceilingHistory: [{ date: '2026-12-08', count: 1 }], features: { beta: { why: 'x', sites: ['a.ts'] } } }))
      .toThrowError(/needs a date, an integer count and a why/);
  });

  it('is shrink-only: growing past the last ceiling record fails, and so does a stale site', () => {
    // Sabotage: remove the `count > last.count` comparison, and the first expectation reds.
    const sites = [`${SRC}/host/core.ts`, `${SRC}/host/lazy.ts`, `${SRC}/features/alpha/uses.ts`];
    const grown = loadImportClosureAllowlist(allowlistFile('grown.json', { ceilingHistory: CEILING(2), features: { beta: { why: 'x', sites } } }), tmp);
    const g = checkImportClosureInventory({ edges, universe: new Set(['beta']), declared: declaredDependency({}), allowlist: grown });
    expect(g.errors.join('\n')).toMatch(/lists 3 sites, above its ceiling of 2: it is shrink-only/);
    expect(g.unlisted).toEqual([]);

    const stale = loadImportClosureAllowlist(allowlistFile('stale.json', {
      ceilingHistory: CEILING(4),
      features: { beta: { why: 'x', sites: [...sites, `${SRC}/host/gone.ts`] } },
    }), tmp);
    const s = checkImportClosureInventory({ edges, universe: new Set(['beta']), declared: declaredDependency({}), allowlist: stale });
    expect(s.stale.map((x) => x.file)).toEqual([`${SRC}/host/gone.ts`]);
    expect(s.errors).toEqual([]);
  });
});

describe('the ceiling history only grows (fixture)', () => {
  const rec = (count: number, why: string) => ({ date: '2026-12-08', count, why });

  it('accepts appended records, and no base at all', () => {
    expect(ceilingHistoryPrefixErrors({ ceilingHistory: [rec(444, 'first')] }, [rec(444, 'first'), rec(440, 'P4 seam')])).toEqual([]);
    expect(ceilingHistoryPrefixErrors(undefined, [rec(444, 'first')])).toEqual([]);
  });

  it('refuses an edited or a dropped base record', () => {
    expect(ceilingHistoryPrefixErrors({ ceilingHistory: [rec(444, 'first')] }, [rec(450, 'first')]).join('\n'))
      .toMatch(/record 0 differs from the base branch's .* append a new record instead of editing one/);
    expect(ceilingHistoryPrefixErrors({ ceilingHistory: [rec(444, 'first'), rec(440, 'P4')] }, [rec(444, 'first')]).join('\n'))
      .toMatch(/fewer than the 2 on the base branch/);
  });
});

// Each case walks the whole tree, so it takes the shared walk limit, not the 15 s default
// (timed out warm under load in KickTodo #201 trains 201g and 201h).
describe('today\'s tree (the committed allowlist)', { timeout: CATALOG_WALK_TIMEOUT_MS }, () => {
  it('yields exactly the committed allowlist, at its ceiling', () => {
    const r = checkImportClosureList();
    expect(r.unlisted).toEqual([]);
    expect(r.stale).toEqual([]);
    expect(r.errors).toEqual([]);
    expect(r.count).toBe(r.ceiling);
  });

  it('lists the edges ADR 1106 names, each with a reason', () => {
    const allowlist = loadImportClosureAllowlist(REAL_ALLOWLIST, ROOT);
    for (const [file, feature] of [
      ['backend/typescript/src/middleware/auth.ts', 'developer-keys'],
      // persistExchange × memory-auto-extract is no longer here: core-shrink S1
      // (#6754) cut it with the exchange-observer seam, so the site is gone.
      // dispatchTurn × usage-analytics is no longer here either: core-shrink
      // S10.3 (#6734) moved recordUsage and the usage:rollup store into host/.
      ['backend/typescript/src/features/kb/kbService.ts', 'comments'],
    ] as const) {
      expect(allowlist.sites.get(`${file}\u0000${feature}`), `${file} × ${feature}`).toBeDefined();
    }
    const raw = JSON.parse(readFileSync(REAL_ALLOWLIST, 'utf8')) as { features: Record<string, { why: string }> };
    expect(raw.features['developer-keys']?.why).toMatch(/middleware\/auth\.ts verifies API keys on every request/);
  });

  it('generate() runs the check: the real slim-proof manifest fails against an empty allowlist', () => {
    // Sabotage (witnessed): delete the violations `throw` in generate(), and this reds.
    const empty = allowlistFile('real-empty.json', { ceilingHistory: CEILING(0), features: {} });
    expect(() => generate('slim-proof', { write: false, importClosureAllowlist: empty }))
      .toThrowError(/distribution 'slim-proof' violates the import closure \(ADR 1106 D4\)[\s\S]*backend\/typescript\/src\/features\/crm\/leadIntel\/signals\.ts:\d+ imports 'commerce' \(excluded\)/);
  });

  it('with the committed allowlist, slim-proof generates and reports what still ships', () => {
    const r = generate('slim-proof', { write: false });
    expect(r.generated).toBe(true);
    // core-shrink S8 (#6741): the commerce tile moved into features/commerce/ and its
    // registry entry is filtered out of slim-proof, so it is no longer a site at all.
    expect(r.importClosureGuarded?.map((p) => p.file)).not.toContain('frontend/react/src/features/dashboard/tiles/CommerceSummaryTile.tsx');
    expect(r.importClosureBacklog?.map((p) => `${p.file} × ${p.feature}`)).toContain('backend/typescript/src/features/crm/leadIntel/signals.ts × commerce');
  });
});
