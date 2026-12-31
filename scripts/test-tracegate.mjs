#!/usr/bin/env node
// ADR 0880 — self-test for scripts/tracegate.mjs (runs in the gate's self-test lane).
//
// Builds a throwaway git repo shaped like this one, records ONE footprint for a
// test file, then makes one commit per kind of change and asserts the decision.
// Both directions are asserted on purpose: a predictor that always says "run"
// fails the SKIP rows, and one that always says "skip" fails the RUN rows, so
// neither degenerate predictor can pass (the vacuity trap this repo keeps
// rediscovering — see sabotage-probe-vacuity).
import cp, { execFileSync } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const fileURLToPathSafe = () => fileURLToPath(import.meta.url);

const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-selftest-'));
const ledger = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-ledger-'));
delete process.env.OPENWOP_QUARANTINE_START_HEAD; delete process.env.OPENWOP_QUARANTINE_START_CLEAN; // ci.sh exports the gate's own (ADR 1231)
// The gate's own mode (the release run sets `off`) must not decide what these cases read.
delete process.env.OPENWOP_TRACEGATE; delete process.env.OPENWOP_TRACEGATE_BACKEND; delete process.env.OPENWOP_TRACEGATE_FRONTEND;
process.env.OPENWOP_TRACEGATE_ROOT = repo;
process.env.OPENWOP_TRACEGATE_LEDGER = ledger;
process.env.OPENWOP_TRACEGATE_TEST_LIST = 'backend/typescript/test/x.test.ts';
const g = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
const SRC = 'backend/typescript/src/a.ts';
const TEST = 'backend/typescript/test/x.test.ts';

const base = `import { helper } from './b';
export interface Shape { id: string }
export type Id = string;

export const TABLE = ['alpha', 'beta'];
export const OTHER = { unused: true };

export function foo(): number {
  return TABLE.length + helper() + parseInt('0', 10);
}

export function bar(): number {
  return 42;
}

export function baz(): number {
  return TABLE.filter((x) => x === 'zz').length;
}

export const router = { get: (_p: string, h: () => number) => h };
router.get('/hit', () => foo());
router.get('/cold', () => bar());
`;
w(SRC, base);
const bBase = "export function helper(): number { return USED.size; }\nexport const USED = new Set(['x']);\nexport const IDLE = new Set(['y']);\nexport function wrongHelper(): number { return 2; }\nexport function parseInt(_text: string, _radix?: number): number { return 100; }\n";
w('backend/typescript/src/b.ts', bBase);
w(TEST, "import { foo } from '../src/a';\nfoo();\n");
// ADR 1237 P3b: a lockfile with packages, so the package key has something to
// reach (vitest → vite) and something it cannot (left-pad).
const LOCK = (o = {}) => JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'fixture' }, 'node_modules/vitest': { version: '1.0.0', dependencies: { vite: '^5' } }, 'node_modules/vite': { version: o.vite ?? '5.0.0' }, 'node_modules/left-pad': { version: o.leftPad ?? '1.0.0' }, ...(o.extra ?? {}) } }) + '\n';
w('backend/typescript/package-lock.json', LOCK());
w('backend/typescript/package.json', '{"name":"fixture","version":"1.0.0","type":"module"}\n');
w('data/read.json', '{"x":1}\n');
w('data/unread.json', '{"y":1}\n');
g('init', '-q'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'base', '--allow-empty');
g('add', '-A'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base');

// The tool's own lines ("1 MISS(ES)…") are part of the scenarios here, and in a
// gate log they read exactly like a real miss (slot 56). Only this script's ✓/✗
// lines are shown; set OPENWOP_TRACEGATE_SELFTEST_VERBOSE=1 to see the rest.
const realLog = console.log;
if (!process.env.OPENWOP_TRACEGATE_SELFTEST_VERBOSE) console.log = (...a) => { if (/^\s*[✓✗]|^\n?== tracegate self-test/.test(String(a[0]))) realLog(...a); };
const tg = await import('./tracegate.mjs');
const C1 = tg.head();
const lines = base.split('\n');
const lineOf = (needle) => lines.findIndex((l) => l.includes(needle)) + 1;

// One recorded run: foo, the /hit handler and b.helper executed; bar and /cold did not.
const run = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-run-'));
fs.mkdirSync(path.join(run, 'raw'));
fs.writeFileSync(path.join(run, 'raw', 'x.json'), JSON.stringify({
  v: 1, subprocess: false, testFile: TEST, node: process.version,
  loaded: [SRC, 'backend/typescript/src/b.ts', TEST],
  exec: { [SRC]: [lineOf('export function foo'), lineOf("'/hit'"), lineOf('export function baz')], 'backend/typescript/src/b.ts': [1] },
  unmapped: [], reads: ['data/read.json'], pkgReads: [], // P3b: today's recorder always writes pkgReads
}));
fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify({
  testResults: [{ name: path.join(repo, TEST), status: 'passed', startTime: 0, endTime: 10, assertionResults: [] }],
}));
tg.ingest({ run });

// Execute the two binding regressions as well as checking the predictor. A
// fabricated footprint alone must not be the evidence that behavior changed.
const ts = createRequire(new URL('../backend/typescript/package.json', import.meta.url))('typescript');
const executeFoo = (source) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-binding-'));
  try {
    for (const [name, text] of [['a', source.replaceAll("'./b'", "'./b.cjs'")], ['b', bBase]]) {
      fs.writeFileSync(path.join(dir, `${name}.cjs`), ts.transpileModule(text, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText);
    }
    return Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(require(process.argv[1]).foo()))', path.join(dir, 'a.cjs')], { encoding: 'utf8' }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};
const baselineValue = executeFoo(base);
const cases = [
  ['body of a function the test never ran', 'skip', () => w(SRC, base.replace('return 42;', 'return 43;'))],
  ['handler the test never hit', 'skip', () => w(SRC, base.replace("() => bar());", "() => bar() + 1);"))],
  ['constant the test never references', 'skip', () => w(SRC, base.replace('unused: true', 'unused: false'))],
  ['interface (erased by the transform)', 'skip', () => w(SRC, base.replace('id: string', 'id: number'))],
  ['import line only', 'skip', () => w(SRC, base.replace("import { helper } from './b';", "import { helper } from './b';\nimport type { Thing } from './c';"))],
  // The #5359 hole: a value import pulls a module graph into load, which can
  // reorder vi.mock(importOriginal) resolution. Loaded membership alone cannot
  // prove binding or evaluation-order neutrality, so value imports always run.
  ['value import of a module the test never loaded', 'run', () => w(SRC, base.replace("import { helper } from './b';", "import { helper } from './b';\nimport { toModelToolResult } from './c.js';"))],
  ['value re-export of a module the test never loaded', 'run', () => w(SRC, base + "export { toModelToolResult } from './c';\n")],
  ['value import of a module the test already loaded', 'run', () => w(SRC, base.replace("import { helper } from './b';", "import { helper } from './b';\nimport { USED } from './b.js';"))],
  // Both programs remain valid. The first edit is insertion-only, so its old
  // character span is empty. The second adds a new binding over a used global.
  // foo's body is unchanged; b.ts was already loaded in the recorded run.
  ['pure insertion retargets an executed import binding', 'run', () => w(SRC, base.replace('import { helper }', 'import { wrongHelper as helper }')), 4],
  ['new import shadows a global used by an executed function', 'run', () => w(SRC, "import { parseInt } from './b';\n" + base), 103],
  // Removing or re-pointing a value import always runs, even when its old target
  // was loaded: a side-effect module may stop evaluating, or vi.mock may reorder.
  ['value import of an already-loaded module removed', 'run', () => w(SRC, base.replace("import { helper } from './b';\n", ''))],
  ['value import specifier edited between two loaded modules', 'run', () => w(SRC, base.replace("from './b';", "from './a';"))],
  ['type-only declaration removed', 'skip', () => w(SRC, base.replace('export type Id = string;\n', ''))],
  ['a repo file the test never read', 'skip', () => w('data/unread.json', '{"y":2}\n')],
  ['body of a function the test ran', 'run', () => w(SRC, base.replace('TABLE.length + helper()', 'TABLE.length + helper() + 1'))],
  // Review of #6688: a space put inside a string the test reads ('alpha' → 'al pha').
  // Content-only owner digests that dropped whitespace without a separator saw
  // the same characters and reused the test; the diff rule runs it.
  ['a space moved inside a constant the test read', 'run', () => w(SRC, base.replace("['alpha', 'beta']", "['al pha', 'beta']"))],
  ['whitespace moved between tokens of a constant the test read (a b → ab )', 'run', () => w(SRC, base.replace("['alpha', 'beta']", "['alpha' ,'beta']"))],
  ['handler the test hit', 'run', () => w(SRC, base.replace("() => foo());", "() => foo() * 2);"))],
  ['constant an executed function reads', 'run', () => w(SRC, base.replace("'beta'", "'beta', 'gamma'"))],
  // Regressions from building this: a line shared by an executed function and a
  // callback that never ran, and a new top-level call whose only text is a callback.
  ['executed function, on a line shared with a callback', 'run', () => w(SRC, base.replace(".length;\n}\n\nexport const router", ".length + 1;\n}\n\nexport const router"))],
  ['callback body only, on that shared line', 'skip', () => w(SRC, base.replace("x === 'zz'", "x === 'yy'"))],
  ['top-level statement of a loaded module', 'run', () => w(SRC, base + "router.get('/new', () => 1);\n")],
  ['function in another loaded module the test ran', 'run', () => w('backend/typescript/src/b.ts', 'export function helper(): number { return 2; }\n')],
  // `new Set([...])` is a constant (isPureInit), not a top-level statement.
  ['Set member of a constant the test never references', 'skip', () => w('backend/typescript/src/b.ts', bBase.replace("'y'", "'z'"))],
  ['Set member of a constant an executed function reads', 'run', () => w('backend/typescript/src/b.ts', bBase.replace("'x'", "'w'"))],
  ['a new empty Map cache nothing names yet', 'skip', () => w(SRC, base + 'const cache = new Map<string, number>();\n')],
  // The local binding is a parameter of a function the test never runs, not an
  // import: a value import runs on its own (#5363), which would hide this rule.
  ['a Set built by a LOCALLY bound constructor', 'run', () => w('backend/typescript/src/b.ts', bBase.replace("'y'", "'z'") + 'export function shadow(Set: unknown): unknown { return Set; }\n')],
  ['a repo file the test read', 'run', () => w('data/read.json', '{"x":2}\n')],
  ['the test file itself', 'run', () => w(TEST, "import { foo } from '../src/a';\nfoo();\nfoo();\n")],
  ['a setup file (global input)', 'run', () => w('backend/typescript/test/setup/seam.ts', 'export const x = 1;\n')],
  ['a test file that lives in the setup directory', 'skip', () => w('backend/typescript/test/setup/__tests__/seam.test.ts', 'it.todo(\'x\');\n')],
  ['the lockfile: a package the test can reach (vitest → vite)', 'run', () => w('backend/typescript/package-lock.json', LOCK({ vite: '5.0.1' }))],
  ['package.json: a field node reads (type)', 'run', () => w('backend/typescript/package.json', '{"name":"fixture","version":"1.0.0","type":"commonjs"}\n')],
];

let fail = 0; let pass = 0;
if (baselineValue !== 3) { fail++; console.log(`  ✗ binding witness baseline — got ${baselineValue}`); }
else { pass++; console.log('  ✓ binding witness baseline executes to 3'); }
for (const [name, want, mutate, expectedValue] of cases) {
  g('checkout', '-q', C1, '--', '.');
  g('checkout', '-q', '--detach', C1);
  mutate();
  if (expectedValue !== undefined) {
    const actual = executeFoo(fs.readFileSync(path.join(repo, SRC), 'utf8'));
    const changed = actual === expectedValue && actual !== baselineValue;
    if (changed) pass++; else fail++;
    console.log(`  ${changed ? '✓' : '✗'} executed binding witness: ${name} — ${baselineValue} -> ${actual} (expected ${expectedValue})`);
  }
  g('add', '-A'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', name);
  const d = tg.decide(TEST, tg.head(), process.version, tg.lockHash());
  // ADR 0968 P2: on a footprint with no boot data the shadow verdict must be
  // decide()'s, reason for reason (its non-boot branches are a copy).
  const sd = tg.shadowDecide(TEST, tg.head(), process.version, tg.lockHash());
  if (sd.run !== d.run || (d.run && sd.reason !== d.reason)) { fail++; console.log(`  ✗ boot-shadow parity: ${name} — decide ${d.run}/${d.reason}, shadow ${sd.run}/${sd.reason}`); }
  const got = d.run ? 'run' : 'skip';
  const ok = got === want;
  if (!ok) fail++; else pass++;
  console.log(`  ${ok ? '✓' : '✗'} ${want.toUpperCase().padEnd(4)} ${name}${ok ? '' : `  — got ${got} (${d.reason})`}`);
  // ADR 1237 P3: the CONTENT rule (no diff, no shared history: object ids and owner
  // digests only) must reach the same verdict on every row, both directions.
  const dc = tg.decide(TEST, tg.head(), process.version, tg.lockHash(), 'backend', { rule: 'content' });
  const gotC = dc.run ? 'run' : 'skip';
  if (gotC !== want) fail++; else pass++;
  console.log(`  ${gotC === want ? '✓' : '✗'} ${want.toUpperCase().padEnd(4)} [content] ${name}${gotC === want ? '' : `  — got ${gotC} (${dc.reason})`}`);
}
// Unchanged tree: the footprint's own commit must be reusable.
g('checkout', '-q', '--detach', C1);
const same = tg.decide(TEST, C1, process.version, tg.lockHash());
if (same.run) { fail++; console.log(`  ✗ SKIP unchanged commit — got run (${same.reason})`); } else { pass++; console.log('  ✓ SKIP unchanged commit'); }
// A different Node is a different runtime: never reuse across it.
const other = tg.decide(TEST, C1, 'v0.0.0', tg.lockHash());
if (!other.run) { fail++; console.log('  ✗ RUN  different node version — got skip'); } else { pass++; console.log('  ✓ RUN  different node version'); }

// ── v2: composition, enforcement, the entry bar, sync ────────────────────────
const check = (name, cond, detail = '') => { if (!cond) fail++; else pass++; console.log(`  ${cond ? '✓' : '✗'} ${name}${cond ? '' : `  — ${detail}`}`); };
// Review of #6688: inside a literal, whitespace and comment-looking lines are data.
{
  const T = (body) => `export const T = \`\n${body}\n\`;\nexport const U = 'a b';\n`;
  const m1 = tg.model(T('// x'), 'm.ts'), m2 = tg.model(T('// y'), 'm.ts');
  check('model: a comment-looking line inside a template literal is owned by its constant, not <blank>', JSON.stringify(m1.keysAt(2)) === '["<const:T>"]', JSON.stringify(m1.keysAt(2)));
  check('model: owner digests see an edit to a comment-looking line inside a template', m1.ownerDigests()['<const:T>'] !== m2.ownerDigests()['<const:T>']);
  const m3 = tg.model(T('x').replace("'a b'", "'ab '"), 'm.ts');
  check("model: owner digests tell 'a b' from 'ab ' (a separator between runs, whitespace in a literal counted)", m1.ownerDigests()['<const:U>'] !== m3.ownerDigests()['<const:U>']);
  const m4 = tg.model('export const V = [1, 2];\n', 'm.ts'), m5 = tg.model('export const V = [1 ,2];\n', 'm.ts');
  check('model: owner digests tell whitespace moved between code tokens', m4.ownerDigests()['<const:V>'] !== m5.ownerDigests()['<const:V>']);
}
// ADR 1237 P3b: changes the package key judges unreachable. The diff rule still
// runs (it keys on the whole lockfile); the content rule reuses.
// ADR 1253 D2 (SHADOW): on a lockfile change the default rule still RUNS, and its
// reason records that the package key would have reused it.
for (const [name, mutate] of [
  ['the lockfile: a package nothing the test loads can reach (left-pad)', () => w('backend/typescript/package-lock.json', LOCK({ leftPad: '1.0.1' }))],
  ['the lockfile: a package added that nothing reaches', () => w('backend/typescript/package-lock.json', LOCK({ extra: { 'node_modules/adopter-only': { version: '3.0.0' } } }))],
  ['package.json: metadata and dependency maps (version, scripts, devDependencies)', () => w('backend/typescript/package.json', '{"name":"fixture","version":"2.0.0","type":"module","scripts":{"x":"y"},"devDependencies":{"adopter-only":"^3"}}\n')],
]) {
  g('checkout', '-q', C1, '--', '.'); g('checkout', '-q', '--detach', C1);
  mutate();
  g('add', '-A'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', name);
  const dd = tg.decide(TEST, tg.head(), process.version, tg.lockHash());
  const dc = tg.decide(TEST, tg.head(), process.version, tg.lockHash(), 'backend', { rule: 'content' });
  check(`P3b ${name}: diff rule RUNs, content rule (package key) SKIPs`, (/lockfile/.test(name) ? dd.run : true) && !dc.run && dc.byContent === true, JSON.stringify({ dd, dc }));
  if (/lockfile/.test(name)) check(`D2 shadow ${name}: the default rule RUNS and says the package key would have reused it`, dd.run === true && dd.reason === tg.LOCK_WOULD_REUSE, JSON.stringify(dd));
}
// ADR 1253 D2 (SHADOW): the same unreached bump TOGETHER with another input. The
// shadow must not claim a reuse where a global the diff rule would have caught also
// changed. The last row records a KNOWN GAP and is why D2 may not select yet: the
// package.json projection drops `scripts` and `overrides`, so the shadow still says
// "would reuse" there.
for (const [name, mutate, wantWouldReuse] of [
  ['+ a test/setup file', () => w('backend/typescript/test/setup/d2-extra.ts', 'export const x = 1;\n'), false],
  ['+ package.json "type"', () => w('backend/typescript/package.json', '{"name":"fixture","type":"commonjs"}\n'), false],
  ['+ the test file itself', () => w(TEST, fs.readFileSync(path.join(repo, TEST), 'utf8') + '\n// d2\n'), false],
  ['+ package.json "scripts" and "overrides" (KNOWN GAP: the projection drops them)', () => w('backend/typescript/package.json', '{"name":"fixture","type":"module","scripts":{"pretest":"node x.mjs"},"overrides":{"left-pad":"1.0.1"}}\n'), true],
]) {
  g('checkout', '-q', C1, '--', '.'); g('checkout', '-q', '--detach', C1);
  w('backend/typescript/package-lock.json', LOCK({ leftPad: '1.0.1' }));
  mutate();
  g('add', '-A'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', `d2 ${name}`);
  const dd = tg.decide(TEST, tg.head(), process.version, tg.lockHash());
  check(`D2 shadow an unreached bump ${name}: RUNS${wantWouldReuse ? ', and the shadow still says would-reuse' : ', and the shadow does NOT say would-reuse'}`, dd.run === true && (dd.reason === tg.LOCK_WOULD_REUSE) === wantWouldReuse, JSON.stringify(dd));
}
// ADR 1237 P3b: the package key itself.
{
  const pk = await import('./lib/tracegate-pkgkey.mjs');
  const spec = pk.bareSpecifiers("import a from 'zod';\nimport { b } from '@scope/pkg/sub';\nconst c = await import('pg');\nconst d = require('ws');\nexport * from 'yaml';\nimport './side';\nimport fs from 'node:fs';\nimport path from 'path';\n// require('commented-out')\nimport 'side-effect-only';\n");
  check('P3b bareSpecifiers: static, scoped+subpath, dynamic, require, re-export, side-effect; not relative, builtin or commented',
    JSON.stringify(spec) === JSON.stringify(['@scope/pkg', 'pg', 'side-effect-only', 'ws', 'yaml', 'zod']), JSON.stringify(spec));
  const L = (pk2) => ({ '': null, 'backend/typescript': { packages: pk2 } });
  const P = { 'node_modules/a': { version: '1', dependencies: { b: '*' } }, 'node_modules/b': { version: '1' }, 'node_modules/a/node_modules/b': { version: '2' } };
  const roots = [['backend/typescript/src/x.ts', 'a']];
  const k0 = pk.packageKey(roots, L(P));
  check('P3b packageKey resolves a dependency npm\'s way (nested copy first)', k0.packages === 2, JSON.stringify(k0));
  const k1 = pk.packageKey(roots, L({ ...P, 'node_modules/b': { version: '9' } }));
  check('P3b packageKey ignores the top-level copy a nested one shadows', k1.digest === k0.digest);
  const k2 = pk.packageKey(roots, L({ ...P, 'node_modules/a/node_modules/b': { version: '3' } }));
  check('P3b packageKey changes when the nested copy it reaches changes', k2.digest !== k0.digest);
  const r2 = [['backend/typescript/src/x.ts', 'later']];
  const u0 = pk.packageKey(r2, L(P)); const u1 = pk.packageKey(r2, L({ ...P, 'node_modules/later': { version: '1' } }));
  check('P3b packageKey: a root that did not resolve stays in the key, so its package appearing changes it', u0.unresolved.includes('?later') && u0.digest !== u1.digest, JSON.stringify(u0));
  check('P3b projectPackageJson: type/exports/imports count, metadata does not',
    pk.projectPackageJson('{"name":"a","version":"1","type":"module"}') === pk.projectPackageJson('{"name":"b","version":"2","type":"module","scripts":{"t":"x"}}')
    && pk.projectPackageJson('{"type":"module"}') !== pk.projectPackageJson('{"type":"commonjs"}')
    && pk.projectPackageJson('{"imports":{"#x":"./a.js"}}') !== pk.projectPackageJson('{"imports":{"#x":"./b.js"}}'));
  // The recorder's raw `packages` (ADR 1237 P1): a package no specifier names (reached
  // through a template, or a package's own import) joins the roots from the lane's
  // package.json, so a change to it reaches the key.
  const lnB = { dir: 'backend/typescript' };
  const textOf = (f) => (f === 'backend/typescript/src/x.ts' ? "import a from 'a';\n" : null);
  const r0 = pk.rootsFor(lnB, ['backend/typescript/src/x.ts'], textOf);
  const r1 = pk.rootsFor(lnB, ['backend/typescript/src/x.ts'], textOf, ['hidden']);
  check('P3b rootsFor unions the recorder\'s packages, importer = the lane\'s package.json',
    r1.some(([f, n]) => f === 'backend/typescript/package.json' && n === 'hidden') && !r0.some(([, n]) => n === 'hidden') && pk.rootsFor(lnB, [], textOf, undefined).length === r0.length - 1, JSON.stringify(r1));
  const PH = (v) => ({ ...P, 'node_modules/hidden': { version: v } });
  check('P3b a recorder-seen package changes the key when it changes; unseen, it does not',
    pk.packageKey(r1, L(PH('1'))).digest !== pk.packageKey(r1, L(PH('2'))).digest && pk.packageKey(r0, L(PH('1'))).digest === pk.packageKey(r0, L(PH('2'))).digest);
}
const commit = (msg) => { g('add', '-A'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', msg); return tg.head(); };
const recordAt = (exec) => {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-run-'));
  fs.mkdirSync(path.join(r, 'raw'));
  fs.writeFileSync(path.join(r, 'raw', 'x.json'), JSON.stringify({ v: 1, subprocess: false, testFile: TEST, node: process.version, loaded: [SRC, 'backend/typescript/src/b.ts', TEST], exec, unmapped: [], reads: ['data/read.json'], pkgReads: [] }));
  fs.writeFileSync(path.join(r, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(repo, TEST), status: 'passed', startTime: 0, endTime: 10, assertionResults: [] }] }));
  tg.ingest({ run: r });
  return r;
};
const execAt = (text) => { const ls = text.split('\n'); const at = (n) => ls.findIndex((l) => l.includes(n)) + 1; return { [SRC]: [at('export function foo'), at("'/hit'"), at('export function baz')], 'backend/typescript/src/b.ts': [1] }; };
// A global input later in Git's path order already invalidates the verdict.
// It must not first parse unrelated source edits to reach that same decision.
{
  g('checkout', '-q', '--detach', C1);
  w(SRC, base.replace('return 42;', 'return 43;'));
  w('scripts/lib/tracegate-recorder.mjs', '// changed recorder\n');
  const H = commit('global input after an unrelated loaded source edit');
  const original = cp.execFileSync;
  const perFileReads = [];
  let d;
  cp.execFileSync = function (cmd, argv, ...rest) {
    if (cmd === 'git' && (argv.includes('show') || argv.includes('-U0'))) perFileReads.push(argv);
    return original.call(this, cmd, argv, ...rest);
  };
  syncBuiltinESMExports();
  try { d = tg.decide(TEST, H, process.version, tg.lockHash()); }
  finally { cp.execFileSync = original; syncBuiltinESMExports(); }
  check('RUN global input short-circuits per-file Git reads',
    d.run && d.reason === 'global input scripts/lib/tracegate-recorder.mjs' && perFileReads.length === 0,
    `${JSON.stringify(d)}; per-file reads=${perFileReads.length}`);
}

// PR A edits foo (which the test runs); PR B edits bar (which it does not).
g('checkout', '-q', '--detach', C1);
const aText = base.replace('TABLE.length + helper()', 'TABLE.length + helper() + 2');
w(SRC, aText); const A = commit('pr A');
recordAt(execAt(aText)); // the daemon pre-gated A's head
g('checkout', '-q', '--detach', C1);
w(SRC, base.replace('return 42;', 'return 7;')); const B = commit('pr B');
g('checkout', '-q', '--detach', A);
g('-c', 'user.email=t@t', '-c', 'user.name=t', 'merge', '-q', '--no-edit', B);
const T = tg.head();
const dT = tg.decide(TEST, T, process.version, tg.lockHash());
check('SKIP train A+B: reuses the footprint recorded at A (B touches nothing it ran)', !dT.run && dT.from === A, `${dT.run ? 'run' : 'skip'} (${dT.reason})`);
// Without A's footprint the base footprint alone must say RUN (A changed foo).
const fpDir = path.join(ledger, 'fp', 'backend'); const testHashDir = fs.readdirSync(fpDir)[0];
fs.rmSync(path.join(fpDir, testHashDir, `${A}.json.gz`));
const dT2 = tg.decide(TEST, T, process.version, tg.lockHash());
check('RUN  train A+B without A\'s footprint (the base one is invalidated by A)', dT2.run, dT2.reason);

// Why files run: the gate prints and logs the reasons with per-test detail folded
// away, so a wide selection names the changed FILE that drove it.
check('reasonKey folds the function name, keeping the file', tg.reasonKey('executed function foo@3 in src/a.ts') === 'executed code in src/a.ts');
check('reasonKey folds the constant name, keeping the file', tg.reasonKey('constant MANIFEST in src/b.ts') === 'constant in src/b.ts');
check('reasonKey leaves a reason without per-test detail alone', tg.reasonKey('lockfile changed') === 'lockfile changed');
// ADR 1252 D2 — both directions, so neither "everything first" nor "nothing first" passes.
for (const r of ['executed function foo@3 in src/a.ts', 'constant MANIFEST in src/b.ts', 'the test file changed', 'loaded module src/c.ts', 'read input data/x.json', 'top-level change in src/a.ts', 'value import x added or changed in src/a.ts']) {
  check(`isTargetedReason: "${r}" names this change, so the file runs first`, tg.isTargetedReason(r) === true);
}
for (const r of ['no footprint', 'footprint older than 72 h (time-dependent tests)', 'lockfile changed', 'node v22.1.0 → v22.2.0', 'global input package.json', 'opaque subprocess input', 'predictor error: boom', 'quarantined non-blocking (ADR 1231): always runs', 'footprint commit abc unavailable', '', undefined]) {
  check(`isTargetedReason: ${JSON.stringify(r)} would run on any change, so it keeps its place`, tg.isTargetedReason(r) === false);
}
{
  const head0 = g('rev-parse', 'HEAD').trim();
  g('checkout', '-q', '--detach', T);
  const wr = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-why-'));
  tg.select({ lane: 'backend', run: wr, mode: 'shadow' });
  const rl = fs.readdirSync(ledger).find((f) => f.startsWith('reasons-'));
  const row = rl ? fs.readFileSync(path.join(ledger, rl), 'utf8').trim().split('\n').pop().split('\t') : [];
  const top = (() => { try { return JSON.parse(row[6]); } catch { return []; } })();
  const want = tg.reasonKey(dT2.reason);
  check('select logs one reasons row per gate, keyed on the folded reason of the file that must run', row[3] === T.slice(0, 12) && top.some(([k, n]) => k === want && n >= 1), `${row.join(' | ')} (want ${want})`);
  // ADR 1252 D2 — the file this change touched (A changed foo, which TEST ran) is listed to run first.
  const prio = fs.readFileSync(path.join(wr, 'priority.txt'), 'utf8');
  check('select lists a file whose own footprint this change touched in priority.txt', prio.includes(TEST), `${dT2.reason} / ${JSON.stringify(prio)}`);
  fs.rmSync(wr, { recursive: true, force: true });
  g('checkout', '-q', '--detach', head0);
}

// Enforce: an audited reuse that FAILS is a miss — logged, footprint dropped, bar suspended.
g('checkout', '-q', '--detach', C1);
const er = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-run-'));
tg.select({ lane: 'backend', run: er, mode: 'enforce', audit: '1' });
const pred = JSON.parse(fs.readFileSync(path.join(er, 'predict.json'), 'utf8'));
check('enforce + audit 1.0: the reusable file is selected as an AUDIT', pred.decisions[TEST]?.audit === true && fs.readFileSync(path.join(er, 'selected.txt'), 'utf8').includes(TEST), JSON.stringify(pred.decisions[TEST]));
fs.writeFileSync(path.join(er, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(repo, TEST), status: 'failed', startTime: 0, endTime: 5, assertionResults: [] }] }));
tg.report({ lane: 'backend', run: er });
const missLog = fs.readdirSync(ledger).find((f) => f.startsWith('misses-'));
check('the failed audit is logged as a MISS', !!missLog && fs.readFileSync(path.join(ledger, missLog), 'utf8').includes(TEST));
check('...and listed in the run\'s misses.txt, which the gate re-runs alone', (() => { try { return fs.readFileSync(path.join(er, 'misses.txt'), 'utf8').includes(TEST); } catch { return false; } })());
check('...and the footprint that lied is dropped', tg.decide(TEST, C1, process.version, tg.lockHash()).reason === 'no footprint');
check('...and the lane is barred from enforcement', tg.entryBar('backend').recentMiss === true && tg.effectiveMode('backend') === 'shadow');

// A miss triaged as a `hole` keeps the suspension; only a `flake` lifts it.
// The gate's re-run triages with --head <first 12 of HEAD>; that key must match the ledger's.
tg.triage({ lane: 'backend', file: TEST, verdict: 'hole', head: C1.slice(0, 12) });
check('a miss triaged as a HOLE still suspends enforcement', tg.entryBar('backend').recentMiss === true);
tg.triage({ lane: 'backend', file: TEST, verdict: 'flake', head: C1.slice(0, 12) });
check('a miss triaged as a FLAKE no longer counts against the entry bar', tg.entryBar('backend').recentMiss === false);
// A file the prediction said to RUN that fails is not a miss, but its footprints
// must go too: they may be reused again on a later tree that reverts the change.
// (Back-ported from tracegate-ci, where removing report()'s failed-file drop
// stayed green: the miss path and ingest drop the same footprints.)
{
  recordAt(execAt(base));
  w(SRC, base.replace('TABLE.length + helper()', 'TABLE.length + helper() + 3')); commit('an edit the test ran');
  const fr = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-run-'));
  tg.select({ lane: 'backend', run: fr, mode: 'shadow' });
  fs.writeFileSync(path.join(fr, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(repo, TEST), status: 'failed', startTime: 0, endTime: 5, assertionResults: [] }] }));
  tg.report({ lane: 'backend', run: fr });
  const missed = fs.readFileSync(path.join(fr, 'misses.txt'), 'utf8');
  g('checkout', '-q', '--detach', C1);
  const why = tg.decide(TEST, C1, process.version, tg.lockHash()).reason;
  check('report drops the footprints of a failed file that was predicted to run (not a miss)', missed === '' && why === 'no footprint', `misses.txt=${JSON.stringify(missed)} reason=${why}`);
  fs.rmSync(fr, { recursive: true, force: true });
}
// Footprints older than MAX_AGE_HOURS are never reused (the clock is not an observed input).
recordAt(execAt(base));
const fpFile = fs.readdirSync(path.join(ledger, 'fp', 'backend', fs.readdirSync(path.join(ledger, 'fp', 'backend'))[0])).map((f) => path.join(ledger, 'fp', 'backend', fs.readdirSync(path.join(ledger, 'fp', 'backend'))[0], f))[0];
const zz = await import('node:zlib');
const old = JSON.parse(zz.gunzipSync(fs.readFileSync(fpFile)).toString()); old.recordedAt = new Date(Date.now() - (tg.MAX_AGE_HOURS + 1) * 3_600_000).toISOString();
fs.writeFileSync(fpFile, zz.gzipSync(JSON.stringify(old)));
// The failure above tombstoned this file (ADR 1237 P3), and a back-dated footprint
// sits before that tombstone: it would read "no footprint" (also a RUN). Clear the
// tombstone so this row isolates the age rule.
fs.rmSync(path.join(ledger, 'tomb'), { recursive: true, force: true });
const aged =tg.decide(TEST, C1, process.version, tg.lockHash());
check(`RUN  a footprint older than ${tg.MAX_AGE_HOURS} h, even on an unchanged tree`, aged.run && /older than/.test(aged.reason), aged.reason);

// The ingest budget: past it, nothing more is recorded (never a partial footprint).
{
  g('checkout', '-q', '--detach', C1);
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-run-'));
  fs.mkdirSync(path.join(r, 'raw'));
  fs.writeFileSync(path.join(r, 'raw', 'x.json'), JSON.stringify({ v: 1, subprocess: false, testFile: TEST, node: process.version, loaded: [SRC], exec: { [SRC]: [1] }, unmapped: [], reads: [] }));
  fs.writeFileSync(path.join(r, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(repo, TEST), status: 'passed', startTime: 0, endTime: 1, assertionResults: [] }] }));
  const fpd = path.join(ledger, 'fp', 'backend'); fs.rmSync(fpd, { recursive: true, force: true });
  tg.ingest({ run: r, 'budget-s': '-1' });
  check('ingest past its time budget records nothing (no partial footprint)', !fs.existsSync(fpd) || fs.readdirSync(fpd).length === 0);
  fs.rmSync(r, { recursive: true, force: true });
}

// Projected read (frontend): every test reads the live-fetch allowlist, but only
// "is THIS file listed?" can change it. Another file's line must not re-run it.
{
  const FT = 'frontend/react/src/y.test.ts', AL = 'frontend/react/test-live-fetch-allowlist.txt';
  g('checkout', '-q', '--detach', C1);
  w(FT, 'export {};\n'); w('frontend/react/package-lock.json', '{"lockfileVersion":3}\n');
  w(AL, '# header\nsrc/other.test.ts\n');
  const F0 = commit('frontend base');
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-run-'));
  fs.mkdirSync(path.join(r, 'raw'));
  fs.writeFileSync(path.join(r, 'raw', 'y.json'), JSON.stringify({ v: 1, subprocess: false, testFile: FT, node: process.version, loaded: [FT], exec: {}, unmapped: [], reads: [AL] }));
  fs.writeFileSync(path.join(r, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(repo, FT), status: 'passed', startTime: 0, endTime: 10, assertionResults: [] }] }));
  tg.ingest({ run: r, lane: 'frontend' });
  const flock = tg.lockHash(tg.LANES.frontend);
  w(AL, '# header\nsrc/other.test.ts\nsrc/third.test.ts  # reason\n'); const F1 = commit('another file listed');
  const d1 = tg.decide(FT, F1, process.version, flock, 'frontend');
  check('SKIP projected read: the allowlist gained ANOTHER file', !d1.run, d1.reason);
  g('checkout', '-q', '--detach', F0);
  w(AL, '# header\nsrc/other.test.ts\nsrc/y.test.ts\n'); const F2 = commit('this file listed');
  const d2 = tg.decide(FT, F2, process.version, flock, 'frontend');
  check('RUN  projected read: the allowlist gained THIS file', d2.run && /projected/.test(d2.reason), d2.reason);
  g('checkout', '-q', '--detach', F0);
  w(AL, '# header\nsrc/y.test.ts  # now with a reason\nsrc/other.test.ts\n'); const F3 = commit('this file listed with a comment');
  const d3 = tg.decide(FT, F3, process.version, flock, 'frontend');
  check('RUN  projected read: "path  # reason" still counts as listed', d3.run, d3.reason);
  fs.rmSync(r, { recursive: true, force: true });
}

// Entry bar: ≥ 20 observations over ≥ 14 days and no recent miss.
fs.rmSync(path.join(ledger, missLog));
const shadow = fs.readdirSync(ledger).find((f) => f.startsWith('shadow-'));
const rows = Array.from({ length: 20 }, (_, i) => [new Date(Date.now() - (15 - i * 0.7) * 86_400_000).toISOString(), 'backend', 'shadow', 'x', 10, 1, 9, 0, '10.0', 0].join('\t'));
fs.writeFileSync(path.join(ledger, shadow), 'at\tlane\tmode\thead\tfiles\tmust_run\treusable\taudited\trun_time_pct\tmisses\n' + rows.join('\n') + '\n');
const prevMode = process.env.OPENWOP_TRACEGATE; delete process.env.OPENWOP_TRACEGATE;
// A recent complete full run, so these entry-bar cases see the bar, not the backstop.
// This host's own log: a FOREIGN row counts only on a tree in our history (ADR 0880 D8 note 2026-12-19).
const { hostName: tgHostName, sealOwn: tgSealOwn } = await import('./lib/tracegate-full.mjs');
const fullLog = path.join(ledger, `full-${tgHostName()}.tsv`);
// Our own log counts as ours only while SEALED by full-done (second review of #7091),
// so a fixture standing in for full-done's output seals it too.
const writeOwnFull = (text) => { fs.writeFileSync(fullLog, text); tgSealOwn(ledger, tgHostName()); };
const fullRow = (laneName, hoursAgo) => [new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), laneName, 'x'].join('\t');
writeOwnFull('at\tlane\thead\n' + [fullRow('backend', 1), fullRow('frontend', 1)].join('\n') + '\n');
check('entry bar MET after 20 clean observations over 15 days → auto = enforce', tg.entryBar('backend').ok && tg.effectiveMode('backend') === 'enforce', JSON.stringify(tg.entryBar('backend')));
check('...and a lane past the default 14-day bar audits at the normal 5%', tg.entryBar('backend').auditRate === 0.05, JSON.stringify(tg.entryBar('backend')));
// The same record with an un-triaged miss from an hour ago: suspended, whatever
// the bar. (Back-ported from tracegate-ci: the "barred" check above holds even
// without the !recentMiss rule, because that lane had not met the bar anyway.)
{
  const ml = path.join(ledger, 'misses-zz-backport.tsv');
  fs.writeFileSync(ml, 'at\tlane\thead\tfile\treason\n' + [new Date(Date.now() - 3_600_000).toISOString(), 'backend', 'deadbeef0000', TEST, 'x'].join('\t') + '\n');
  check('...but a recent un-triaged MISS suspends a lane that otherwise meets the bar', !tg.entryBar('backend').ok && tg.effectiveMode('backend') === 'shadow', JSON.stringify(tg.entryBar('backend')));
  fs.rmSync(ml);
}
// ADR 1231 — the miss POLICY: flake never counts, hole suspends, un-triaged is a RATE.
// 100 clean gates over 13 days, so one un-triaged gate is 1% (under the 2% default).
{
  const many = Array.from({ length: 100 }, (_, i) => [new Date(Date.now() - (13 - i * 0.12) * 86_400_000).toISOString(), 'backend', 'shadow', `h${i}`, 10, 1, 9, 0, '10.0', 0].join('\t'));
  fs.writeFileSync(path.join(ledger, shadow), 'at\tlane\tmode\thead\tfiles\tmust_run\treusable\taudited\trun_time_pct\tmisses\n' + many.join('\n') + '\n');
  const ml = path.join(ledger, 'misses-zz-rate.tsv'); const tl = path.join(ledger, 'triage-zz-rate.tsv');
  const missRow = (hoursAgo, head, file = TEST) => [new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), 'backend', head, file, 'x'].join('\t');
  const writeMisses = (rows) => fs.writeFileSync(ml, 'at\tlane\thead\tfile\treason\n' + rows.join('\n') + '\n');
  const writeTriage = (rows) => fs.writeFileSync(tl, 'at\tlane\tfile\thead\tverdict\n' + rows.map(([head, v]) => [new Date().toISOString(), 'backend', TEST, head, v].join('\t')).join('\n') + '\n');
  const eb = () => tg.entryBar('backend');
  // One gate, six un-triaged misses (a load storm the re-check never reached): ONE bad gate.
  { const t = new Date(Date.now() - 5 * 3_600_000).toISOString(); writeMisses(['a', 'b', 'c', 'd', 'e', 'f'].map((f) => [t, 'backend', 'storm0000000', `backend/typescript/test/${f}.test.ts`, 'x'].join('\t'))); }
  check('rate: six un-triaged misses in ONE gate are one bad gate of 100 (1% ≤ 2%) → the lane enters', eb().ok && eb().missGates === 1 && eb().untriaged === 6 && tg.effectiveMode('backend') === 'enforce', JSON.stringify(eb()));
  process.env.OPENWOP_TRACEGATE_ENTRY_POLICY = 'single-miss';
  check('OPENWOP_TRACEGATE_ENTRY_POLICY=single-miss: the old rule, any un-triaged miss suspends', !eb().ok && tg.effectiveMode('backend') === 'shadow', JSON.stringify(eb()));
  delete process.env.OPENWOP_TRACEGATE_ENTRY_POLICY;
  writeMisses([missRow(1, 'g1'), missRow(2, 'g2'), missRow(3, 'g3')]);
  check('rate: three bad gates of 100 (3% > 2%) → suspended', !eb().ok && eb().missGates === 3 && /rate/.test(eb().suspendWhy), JSON.stringify(eb()));
  process.env.OPENWOP_TRACEGATE_MISS_RATE_MAX = '0.05';
  check('OPENWOP_TRACEGATE_MISS_RATE_MAX raises the threshold (3% ≤ 5%)', eb().ok, JSON.stringify(eb()));
  delete process.env.OPENWOP_TRACEGATE_MISS_RATE_MAX;
  writeTriage([['g1', 'flake'], ['g2', 'flake'], ['g3', 'flake']]);
  check('rate: misses triaged FLAKE never count (0 bad gates)', eb().ok && eb().missGates === 0, JSON.stringify(eb()));
  writeMisses(Array.from({ length: 20 }, (_, i) => missRow(1 + i, `fl${i}`)));
  writeTriage(Array.from({ length: 20 }, (_, i) => [`fl${i}`, 'flake']));
  check('rate: TWENTY flake-triaged miss gates of 100 still do not count', eb().ok, JSON.stringify(eb()));
  writeMisses([missRow(1, 'hole00000000')]); writeTriage([['hole00000000', 'hole']]);
  check('a single HOLE suspends at once, whatever the rate', !eb().ok && eb().holes === 1 && /HOLE/.test(eb().suspendWhy), JSON.stringify(eb()));
  writeMisses([missRow(15 * 24, 'old000000000')]); writeTriage([['old000000000', 'hole']]);
  check('a hole older than 14 days no longer suspends', eb().ok, JSON.stringify(eb()));
  fs.rmSync(ml); fs.rmSync(tl);
}
fs.writeFileSync(path.join(ledger, shadow), 'at\tlane\tmode\thead\tfiles\tmust_run\treusable\taudited\trun_time_pct\tmisses\n' + rows.slice(-10).join('\n') + '\n');
check('entry bar NOT met with 10 observations → auto = shadow', !tg.entryBar('backend').ok && tg.effectiveMode('backend') === 'shadow');
// Early entry (both lanes; frontend since ADR 0918): 20 clean observations over 2 days.
const early = (laneName) => Array.from({ length: 20 }, (_, i) => [new Date(Date.now() - (2 - i * 0.09) * 86_400_000).toISOString(), laneName, 'shadow', 'x', 10, 1, 9, 0, '10.0', 0].join('\t'));
fs.writeFileSync(path.join(ledger, shadow), 'at\tlane\tmode\thead\tfiles\tmust_run\treusable\taudited\trun_time_pct\tmisses\n' + [...early('backend'), ...early('frontend')].join('\n') + '\n');
check('backend enters EARLY: 20 clean observations over 2 days → enforce', tg.entryBar('backend').ok && tg.effectiveMode('backend') === 'enforce', JSON.stringify(tg.entryBar('backend')));
check('...auditing 20% until the 14-day bar would have been met', tg.entryBar('backend').auditRate === 0.2);
check('frontend enters EARLY on the same record, auditing 20% (ADR 0918)', tg.entryBar('frontend').ok && tg.effectiveMode('frontend') === 'enforce' && tg.entryBar('frontend').auditRate === 0.2, JSON.stringify(tg.entryBar('frontend')));
// ...but not before the 1-day floor: 20 clean observations inside 12 hours.
const sameDay = (laneName) => Array.from({ length: 20 }, (_, i) => [new Date(Date.now() - (0.5 - i * 0.02) * 86_400_000).toISOString(), laneName, 'shadow', 'x', 10, 1, 9, 0, '10.0', 0].join('\t'));
fs.writeFileSync(path.join(ledger, shadow), 'at\tlane\tmode\thead\tfiles\tmust_run\treusable\taudited\trun_time_pct\tmisses\n' + [...early('backend'), ...sameDay('frontend')].join('\n') + '\n');
check('frontend does NOT enter on 20 observations inside 12 hours (the 1-day floor)', !tg.entryBar('frontend').ok && tg.effectiveMode('frontend') === 'shadow', JSON.stringify(tg.entryBar('frontend')));
// Full-run backstop: an enforce-eligible lane runs FULL when its last complete
// full run is ≥ 24 h old, or was never recorded — and enforces again once one is.
writeOwnFull('at\tlane\thead\n' + fullRow('backend', 31) + '\n');
const dOld = tg.modeDecision('backend');
check('backstop: last full run 31h ago → this gate runs FULL (shadow), and says why', dOld.mode === 'shadow' && dOld.full && /31h ago/.test(dOld.why), JSON.stringify(dOld));
fs.writeFileSync(fullLog, 'at\tlane\thead\n');
check('backstop: no full run ever recorded → FULL', tg.modeDecision('backend').full === true && /never recorded/.test(tg.modeDecision('backend').why));
tg.fullDone({ lane: 'backend' });
check('backstop: full-done records one → enforce again', tg.effectiveMode('backend') === 'enforce', JSON.stringify(tg.modeDecision('backend')));
process.env.OPENWOP_TRACEGATE = 'enforce'; fs.writeFileSync(fullLog, 'at\tlane\thead\n');
check('backstop: an explicit OPENWOP_TRACEGATE=enforce still wins', tg.effectiveMode('backend') === 'enforce');
delete process.env.OPENWOP_TRACEGATE;
for (const f of fs.readdirSync(ledger).filter((n) => n.startsWith('full-'))) fs.rmSync(path.join(ledger, f));
if (prevMode !== undefined) process.env.OPENWOP_TRACEGATE = prevMode;

// ── i18n: a catalog edit invalidates only the tests that looked the key up ───
{
  g('checkout', '-q', '--detach', C1);
  const FE = 'frontend/react/src/features/csm';
  const TABLE = `${FE}/i18n/en.ts`;
  const enBase = `/** csm copy */
export const messages = {
  title: 'CSM',
  table: { colA: 'A', colB: 'B' },
  later: 'L',
  pseudoKey: 'P',
} as const;
`;
  w(TABLE, enBase);
  w('frontend/react/src/i18n/resources.ts', "const mods = import.meta.glob('../features/*/i18n/en.ts', { eager: true });\nexport const all = Object.values(mods).map((m) => (m as { messages: unknown }).messages);\n");
  w(`${FE}/Page.tsx`, 'export function Page(): number { return 1; }\n');
  w(`${FE}/direct.ts`, "import { messages } from './i18n/en.js';\nexport function title(): string { return messages.title; }\n");
  const T = (n) => `${FE}/__tests__/${n}.test.tsx`;
  const tests = {
    keys: { imp: '../Page.js', i18n: { keys: ['en\0csm\0title', 'en\0csm\0later', 'en-XA\0csm\0pseudoKey'], whole: [] } },
    direct: { imp: '../direct.js', i18n: { keys: ['en\0csm\0title'], whole: [] } },
    whole: { imp: '../Page.js', i18n: { keys: [], whole: ['en\0csm'] } },
    unrecorded: { imp: '../Page.js', i18n: undefined },
    aggregator: { imp: '../../../i18n/resources.js', i18n: { keys: [], whole: [] } },
  };
  for (const [n, t] of Object.entries(tests)) w(T(n), `import '${t.imp}';\n`);
  const CF = commit('frontend i18n fixture');
  const fr = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-run-'));
  fs.mkdirSync(path.join(fr, 'raw'));
  for (const [n, t] of Object.entries(tests)) {
    const extra = t.imp === '../direct.js' ? [`${FE}/direct.ts`] : t.imp.includes('resources') ? [] : [`${FE}/Page.tsx`];
    fs.writeFileSync(path.join(fr, 'raw', `${n}.json`), JSON.stringify({
      v: 2, subprocess: false, testFile: T(n), node: process.version, loaded: [TABLE, 'frontend/react/src/i18n/resources.ts', ...extra, T(n)].sort(),
      exec: { [TABLE]: [], 'frontend/react/src/i18n/resources.ts': [], ...Object.fromEntries(extra.map((f) => [f, [1]])) }, unmapped: [], reads: [],
      ...(t.i18n ? { i18n: t.i18n } : {}),
    }));
  }
  fs.writeFileSync(path.join(fr, 'results.json'), JSON.stringify({ testResults: Object.keys(tests).map((n) => ({ name: path.join(repo, T(n)), status: 'passed', startTime: 0, endTime: 10, assertionResults: [] })) }));
  tg.ingest({ run: fr, lane: 'frontend' });
  const flock = tg.lockHash(tg.LANES.frontend);
  const decideAll = () => Object.fromEntries(Object.keys(tests).map((n) => [n, tg.decide(T(n), tg.head(), process.version, flock, 'frontend')]));
  // [name, edit to the table, expected run/skip per test]
  const fcases = [
    ['a key nobody looked up', (x) => x.replace("colB: 'B'", "colB: 'Bee'"), { keys: 'skip', direct: 'run', whole: 'run', unrecorded: 'run', aggregator: 'run' }],
    ['a key the test looked up', (x) => x.replace("title: 'CSM'", "title: 'Customer success'"), { keys: 'run', whole: 'run' }],
    ['a key read through the pseudo-locale (derived from en)', (x) => x.replace("pseudoKey: 'P'", "pseudoKey: 'Q'"), { keys: 'run' }],
    ['a comment inside the table', (x) => x.replace("  later: 'L',", "  // copy note\n  later: 'L',"), { keys: 'skip', whole: 'skip' }],
    ['a NEW key nobody looked up', (x) => x.replace("  later: 'L',", "  later: 'L',\n  fresh: 'F',"), { keys: 'skip', whole: 'run' }],
    ['a removed key the test looked up', (x) => x.replace("  later: 'L',\n", ''), { keys: 'run' }],
    ['a spread (not plain data → constant rule)', (x) => x.replace("  later: 'L',", "  ...{ later: 'L' },"), { keys: 'run' }],
  ];
  for (const [name, edit, want] of fcases) {
    g('checkout', '-q', '--detach', CF);
    w(TABLE, edit(enBase)); commit(`i18n: ${name}`);
    const got = decideAll();
    for (const [n, exp] of Object.entries(want)) {
      const d = got[n];
      check(`i18n ${exp.toUpperCase().padEnd(4)} ${name} — ${n} test`, (d.run ? 'run' : 'skip') === exp, `${d.run ? 'run' : 'skip'} (${d.reason})`);
    }
  }
  fs.rmSync(fr, { recursive: true, force: true });
}

// Replay (ADR 0968 P1): a past gate re-decided offline, with causes removed.
{
  g('checkout', '-q', '--detach', C1);
  // A fresh footprint at C1 (earlier sections dropped or superseded TEST's).
  const rr = recordAt({ [SRC]: [lineOf('export function foo')], 'backend/typescript/src/b.ts': [1] });
  fs.rmSync(rr, { recursive: true, force: true });
  w('backend/typescript/package-lock.json', '{"lockfileVersion":3,"replay":1}\n');
  w(SRC, base.replace('TABLE.length + helper()', 'TABLE.length + helper() + 7'));
  const RH = commit('replay: a lockfile bump and an edit the test ran');
  const now = new Date().toISOString();
  const live = tg.decide(TEST, RH, process.version, tg.lockHash());
  const r0 = tg.replay({ lane: 'backend', head: RH, at: now });
  check('replay reproduces decide() at the same head and clock', live.reason === 'lockfile changed' && r0.mustRun === 1 && r0.top[0]?.[0] === 'lockfile changed', JSON.stringify({ live, r0: r0.top }));
  const r1 = tg.replay({ lane: 'backend', head: RH, at: now, 'ignore-lock': true, drop: 'package-lock\\.json$' });
  check('replay without the lockfile still RUNS for the edit the test ran', r1.mustRun === 1 && (r1.top[0]?.[0] ?? '') === 'executed code in backend/typescript/src/a.ts', JSON.stringify(r1.top));
  const r2 = tg.replay({ lane: 'backend', head: RH, at: now, 'ignore-lock': true, drop: '(package-lock\\.json|src/a\\.ts)$' });
  check('replay with both causes removed SKIPS', r2.mustRun === 0, JSON.stringify(r2.top));
  const r3 = tg.replay({ lane: 'backend', head: RH, at: '2000-01-01T00:00:00Z' });
  check('replay before any footprint existed sees none, and counts it as replaced', r3.mustRun === 1 && r3.top[0]?.[0] === 'no footprint' && r3.evicted === 1, JSON.stringify(r3));
  const after = tg.decide(TEST, RH, process.version, tg.lockHash());
  check('replay leaves the live decision untouched', after.run === live.run && after.reason === live.reason, JSON.stringify({ live, after }));
}

// Boot shadow (ADR 0968 P2): a change seen ONLY through app boot is absorbed when
// the boot digest is unchanged, never when the test phase also used it.
{
  const digestOf = (ds) => crypto.createHash('sha256').update(ds.join('\n')).digest('hex').slice(0, 32);
  const bootRun = (boot, status = 'passed') => {
    const r = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-run-'));
    fs.mkdirSync(path.join(r, 'raw'));
    fs.writeFileSync(path.join(r, 'raw', 'x.json'), JSON.stringify({
      v: 1, subprocess: false, testFile: TEST, node: process.version, loaded: [SRC, 'backend/typescript/src/b.ts', TEST],
      exec: { [SRC]: [lineOf('export function foo'), lineOf("'/hit'")], 'backend/typescript/src/b.ts': [1] },
      unmapped: [], reads: ['data/read.json'], boot,
    }));
    fs.writeFileSync(path.join(r, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(repo, TEST), status, startTime: 0, endTime: 10, assertionResults: [] }] }));
    tg.ingest({ run: r });
    fs.rmSync(r, { recursive: true, force: true });
  };
  // Boot ran the /hit handler and read data/read.json; the test body ran foo and b.helper.
  const boot = (d) => ({ n: 1, exec: { [SRC]: [lineOf("'/hit'")] }, testExec: { [SRC]: [lineOf('export function foo')], 'backend/typescript/src/b.ts': [1] }, reads: ['data/read.json'], testReads: [], digests: [d] });
  g('checkout', '-q', '--detach', C1);
  bootRun(boot('D1'));
  const at = (name, mutate) => { g('checkout', '-q', '--detach', C1); mutate(); return commit(`boot shadow: ${name}`); };
  const sh = (H, d) => tg.shadowDecide(TEST, H, process.version, tg.lockHash(), 'backend', d);
  const HB = at('a handler only boot ran', () => w(SRC, base.replace("() => foo());", "() => foo() * 3);")));
  check('boot shadow: decide() still RUNS a handler edit', tg.decide(TEST, HB, process.version, tg.lockHash()).run);
  check('boot shadow SKIPS a boot-only handler edit when the boot digest is unchanged', !sh(HB, digestOf(['D1'])).run, JSON.stringify(sh(HB, digestOf(['D1']))));
  check('boot shadow RUNS it when the boot outcome changed', /boot outcome changed/.test(sh(HB, digestOf(['D2'])).reason ?? ''), JSON.stringify(sh(HB, digestOf(['D2']))));
  check('boot shadow RUNS it with no digest to compare', /no boot digest/.test(sh(HB, null).reason ?? ''), JSON.stringify(sh(HB, null)));
  const HF = at('a function the test body ran', () => w(SRC, base.replace('TABLE.length + helper()', 'TABLE.length + helper() + 2')));
  check('boot shadow RUNS an edit the test phase ran, digest or not', sh(HF, digestOf(['D1'])).run && /executed function/.test(sh(HF, digestOf(['D1'])).reason), JSON.stringify(sh(HF, digestOf(['D1']))));
  const HR = at('a file only boot read', () => w('data/read.json', '{"x":9}\n'));
  check('boot shadow SKIPS a boot-only read when the digest is unchanged', !sh(HR, digestOf(['D1'])).run, JSON.stringify(sh(HR, digestOf(['D1']))));
  // End to end through ingest: the shadow row, and a would-skip that FAILED.
  const rows = () => fs.readFileSync(path.join(ledger, fs.readdirSync(ledger).find((f) => f.startsWith('boot-shadow-'))), 'utf8').trim().split('\n').map((l) => l.split('\t'));
  g('checkout', '-q', '--detach', HB);
  bootRun(boot('D1'));
  let last = rows().at(-1);
  check('ingest logs a would-skip for a boot-only change with an unchanged digest', last[7] === '1' && last[8] === '0', last.join(' | '));
  bootRun(boot('D2'));
  last = rows().at(-1);
  check('ingest logs no would-skip when the boot outcome changed', last[7] === '0' && last[6] === '1', last.join(' | '));
  bootRun(boot('D1'), 'failed');
  last = rows().at(-1);
  check('ingest logs a would-skip that FAILED (the soundness signal)', last[8] === '1' && last[11].includes('x.test.ts'), last.join(' | '));
  // ADR 0968 correction (2026-10-27): the IMPORT window. This app's features register
  // as their modules evaluate, before createApp's first mark. Filed as test phase, that
  // made every feature module test-used and absorbed nothing in a week (0 of 2,752).
  // App source evaluated on import is now boot; a footprint without the window keeps
  // the old reading. Legacy first: footprints accumulate, and a skip needs only one.
  const HT = at('a new top-level statement in a feature module', () => w(SRC, base + "router.get('/new', () => 1);\n"));
  g('checkout', '-q', '--detach', C1);
  bootRun({ n: 1, exec: { [SRC]: [lineOf("'/hit'")] }, testExec: { [SRC]: [lineOf('export function foo')], 'backend/typescript/src/b.ts': [1] }, reads: [], testReads: [], digests: ['D1'] });
  check('boot shadow (old reading, no import window): a top-level change in a module the test phase evaluated RUNS', /top-level change/.test(sh(HT, digestOf(['D1'])).reason ?? ''), JSON.stringify(sh(HT, digestOf(['D1']))));
  // The constant rule: TABLE is named by foo. While foo ran in the TEST PHASE (every
  // footprint so far), a TABLE edit must run; only an import-only foo lets it absorb.
  const HK = at('a constant a test-phase function names', () => w(SRC, base.replace("['alpha', 'beta']", "['alpha', 'beta', 'gamma']")));
  check('boot shadow RUNS a constant that a function the test phase ran names (digest unchanged)', /constant TABLE/.test(sh(HK, digestOf(['D1'])).reason ?? ''), JSON.stringify(sh(HK, digestOf(['D1']))));
  bootRun({ n: 1, exec: { [SRC]: [lineOf("'/hit'")] }, testExec: { 'backend/typescript/src/b.ts': [1] }, impExec: { [SRC]: [lineOf('export function foo')] }, impReads: [], reads: [], testReads: [], digests: ['D1'] });
  check('boot shadow: app source evaluated on IMPORT is boot — its top-level change is absorbed when the digest is unchanged', !sh(HT, digestOf(['D1'])).run, JSON.stringify(sh(HT, digestOf(['D1']))));
  check('...and still RUNS when the boot outcome changed', /boot outcome changed/.test(sh(HT, digestOf(['D2'])).reason ?? ''), JSON.stringify(sh(HT, digestOf(['D2']))));
  check('...and that constant is absorbed once the function naming it ran only on IMPORT', !sh(HK, digestOf(['D1'])).run, JSON.stringify(sh(HK, digestOf(['D1']))));
}

// ADR 1237 P1 — the start-up split as a SHADOW rule (decideP1). Today's decide() is
// asserted beside it on every row, so a P1 bug cannot hide behind a decide() change.
{
  fs.rmSync(path.join(ledger, 'fp'), { recursive: true, force: true });
  const CONTRACT = 'contracts/c.ts';
  const cBase = 'export function cUsed(): number { return 1; }\nexport function cBoot(): number { return 2; }\nexport function cIdle(): number { return 3; }\n';
  const MAN = 'packs/.steward-manifest.json';
  const manBase = { version: 1, packs: { pa: { version: '1.0.0', files: 1, digest: 'aa' }, pb: { version: '1.0.0', files: 1, digest: 'bb' } } };
  const KT = 'backend/typescript/test/kit.test.ts';
  g('checkout', '-q', '--detach', C1);
  w(CONTRACT, cBase);
  w(MAN, JSON.stringify(manBase, null, 2) + '\n');
  w('packs/pa/pack.json', '{"name":"pa"}\n'); w('packs/pb/pack.json', '{"name":"pb"}\n');
  w(KT, "import { foo } from '../src/a';\n// enumerates the data catalog\nfoo();\n");
  const C2 = commit('P1 fixtures');
  const cl = (needle) => cBase.split('\n').findIndex((l) => l.includes(needle)) + 1;
  const reads = [MAN, 'packs/pa/pack.json', 'packs/pb/pack.json'];
  // Start-up ran /hit, foo (DUAL-USE: foo also ran after start-up), cBoot, and read the
  // manifest + every pack; after start-up the test ran foo, b.helper and cUsed, and
  // consulted the steward entry of pack `pa` only.
  const p1Run = (file, { boot = true, testEntries = { [MAN]: ['pa'] } } = {}) => {
    const r = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-run-'));
    fs.mkdirSync(path.join(r, 'raw'));
    fs.writeFileSync(path.join(r, 'raw', 'x.json'), JSON.stringify({
      v: 3, subprocess: false, testFile: file, node: process.version, loaded: [SRC, 'backend/typescript/src/b.ts', file, CONTRACT],
      exec: { [SRC]: [lineOf('export function foo'), lineOf("'/hit'")], 'backend/typescript/src/b.ts': [1], [CONTRACT]: [cl('cUsed'), cl('cBoot')] },
      unmapped: [], reads,
      ...(boot ? { boot: {
        n: 1, exec: { [SRC]: [lineOf("'/hit'"), lineOf('export function foo')], [CONTRACT]: [cl('cBoot')] },
        testExec: { [SRC]: [lineOf('export function foo')], 'backend/typescript/src/b.ts': [1], [CONTRACT]: [cl('cUsed')] },
        impExec: {}, impReads: [], reads, testReads: [], digests: ['D1'],
        entries: { imp: {}, boot: { [MAN]: ['pa', 'pb'] }, test: testEntries },
      } } : {}),
    }));
    fs.writeFileSync(path.join(r, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(repo, file), status: 'passed', startTime: 0, endTime: 10, assertionResults: [] }] }));
    tg.ingest({ run: r });
    fs.rmSync(r, { recursive: true, force: true });
  };
  p1Run(TEST); p1Run(KT);
  const at = (name, mutate) => { g('checkout', '-q', '--detach', C2); mutate(); return commit(`P1: ${name}`); };
  const today = (H, f = TEST) => tg.decide(f, H, process.version, tg.lockHash());
  // ADR 1237 P1 (#6717 review): an absorbed start-up change skips only on an EQUAL boot
  // digest. These rows judge with the footprint's own digest (start-up unchanged) unless
  // a row says otherwise; the strict rows below show no digest / a changed one RUN.
  const D1 = crypto.createHash('sha256').update(['D1'].join('\n')).digest('hex').slice(0, 32);
  const p1 = (H, f = TEST, dg = D1) => tg.decideP1(f, H, process.version, tg.lockHash(), 'backend', dg);
  const both = (H, f) => JSON.stringify({ today: today(H, f), p1: p1(H, f) });
  const row = (name, H, todayRun, p1Run_, re, f = TEST) => {
    const t = today(H, f), d = p1(H, f);
    check(`P1: ${name} — today ${todayRun ? 'RUNS' : 'SKIPS'}, P1 ${p1Run_ ? 'RUNS' : 'SKIPS'}`, t.run === todayRun && d.run === p1Run_ && (!re || re.test(d.reason ?? '')), both(H, f));
  };
  const HH = at('handler', () => w(SRC, base.replace("() => foo());", "() => foo() * 3);")));
  row('a handler only start-up ran, boot digest unchanged', HH, true, false);
  { const d = p1(HH, TEST, null); check('P1 strict: the same start-up-only edit with NO boot digest RUNS (uncertain = affected)', d.run && /no boot digest/.test(d.reason ?? ''), JSON.stringify(d)); }
  { const d = p1(HH, TEST, 'f'.repeat(32)); check('P1 strict: ...and with a CHANGED boot digest RUNS', d.run && /boot outcome changed/.test(d.reason ?? ''), JSON.stringify(d)); }
  row('a DUAL-USE function (ran in start-up AND after it)', at('dual-use foo', () => w(SRC, base.replace('TABLE.length + helper()', 'TABLE.length + helper() + 2'))), true, true, /executed function foo/);
  row('a contracts/ function the test ran after start-up', at('cUsed', () => w(CONTRACT, cBase.replace('return 1', 'return 11'))), true, true, /executed function cUsed in contracts\/c\.ts/);
  row('a contracts/ function only start-up ran', at('cBoot', () => w(CONTRACT, cBase.replace('return 2', 'return 22'))), true, false);
  row('a contracts/ function nothing ran', at('cIdle', () => w(CONTRACT, cBase.replace('return 3', 'return 33'))), true, false);
  const man = (mut) => { const m = structuredClone(manBase); mut(m); return JSON.stringify(m, null, 2) + '\n'; };
  row('the steward entry of a pack the test did NOT use after start-up', at('entry pb', () => w(MAN, man((m) => { m.packs.pb.digest = 'b2'; }))), true, false);
  row('the steward entry of the pack the test used', at('entry pa', () => w(MAN, man((m) => { m.packs.pa.digest = 'a2'; }))), true, true, /entry pa of packs\/\.steward-manifest\.json/);
  row('a file of the pack the test used (its verdict digests it)', at('pa files', () => w('packs/pa/pack.json', '{"name":"pa","v":2}\n')), true, true, /entry pa .*its files changed/);
  row('a file of a pack the test did not use', at('pb files', () => w('packs/pb/pack.json', '{"name":"pb","v":2}\n')), true, false);
  const HM = at('manifest header', () => w(MAN, man((m) => { m.version = 2; })));
  row('a manifest change outside its entries', HM, true, true, /entry pa .*steward/);
  row('a whole-app (kit) test keeps today\'s rule', at('handler again', () => w(SRC, base.replace("() => foo());", "() => foo() * 4);"))), true, true, undefined, KT);
  // A host-manifest section read after start-up: any absorbed start-up change runs it.
  // (Only this footprint: an older one without the section read would grant the skip.)
  fs.rmSync(path.join(ledger, 'fp'), { recursive: true, force: true });
  g('checkout', '-q', '--detach', C2);
  p1Run(TEST, { testEntries: { [MAN]: ['pa'], 'manifest:stores': ['*'] } });
  row('a test that read manifest:stores after start-up, on a start-up-only change', at('handler 5', () => w(SRC, base.replace("() => foo());", "() => foo() * 5);"))), true, true, /manifest:stores/);
  // ADR 1237 P1 enforcement (user decision 2026-12-08): P1 leaves shadow on its OWN
  // entry bar, only inside an enforced lane; a P1 miss suspends it; a flake triage lifts it.
  {
    fs.rmSync(path.join(ledger, 'fp'), { recursive: true, force: true });
    g('checkout', '-q', '--detach', C2);
    p1Run(TEST);
    const HE = at('handler 7', () => w(SRC, base.replace("() => foo());", "() => foo() * 7);")));
    const host = 'p1selftest';
    const pl = path.join(ledger, `p1-shadow-${host}.tsv`);
    fs.writeFileSync(pl, 'at\tlane\tmode\thead\tfiles\tmust_run_today\tmust_run_p1\tphased\trun_time_pct_today\trun_time_pct_p1\tp1_misses\tmissed_files\n');
    const row = (hoursAgo, phased) => fs.appendFileSync(pl, [new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), 'backend', 'shadow', 'aaaaaaaaaaaa', 100, 50, 10, phased, '50.0', '10.0', 0, '[]'].join('\t') + '\n');
    // ADR 1237 P1 (#6717 review): while the open P1 gaps are listed, P1 never selects,
    // whatever its bar or OPENWOP_TRACEGATE_P1 says. The rows below that test the bar
    // itself lift the list for this block only (in-process), then put it back.
    for (let i = 0; i < 12; i++) row(24 * 8 - i * 16, 80);
    process.env.OPENWOP_TRACEGATE_P1 = 'enforce';
    const gated = tg.p1Decision('backend', 'enforce');
    check('P1 never SELECTS while open P1 gaps are listed, even under OPENWOP_TRACEGATE_P1=enforce', tg.P1_OPEN_GAPS.length > 0 && gated.mode === 'shadow' && /open P1 gaps/.test(gated.why), JSON.stringify(gated));
    delete process.env.OPENWOP_TRACEGATE_P1;
    const savedGaps = tg.P1_OPEN_GAPS.splice(0);
    try { // the gap list is restored even if a row below throws
    fs.writeFileSync(pl, fs.readFileSync(pl, 'utf8').split('\n')[0] + '\n');
    for (let i = 0; i < 25; i++) row(24 * 8 - i * 7, 10); // 25 gates over 8 days, but < half the files phase-split
    const bar0 = tg.entryBar('backend', 'p1');
    check('P1 bar: gates that recorded too few phase-split footprints are not observations', bar0.observations === 0 && !bar0.ok, JSON.stringify(bar0));
    check('P1 stays shadow below its bar, even in an enforced lane', tg.p1Decision('backend', 'enforce').mode === 'shadow', JSON.stringify(tg.p1Decision('backend', 'enforce')));
    for (let i = 0; i < 9; i++) row(24 * 8 - i * 20, 80);
    check('P1 bar: 9 clean gates over 8 days are not enough (P1 needs 10)', !tg.entryBar('backend', 'p1').ok && tg.entryBar('backend', 'p1').observations === 9, JSON.stringify(tg.entryBar('backend', 'p1')));
    fs.writeFileSync(pl, fs.readFileSync(pl, 'utf8').split('\n')[0] + '\n');
    for (let i = 0; i < 30; i++) row(100 - i * 3, 80); // 30 clean gates, but only ~4 days
    check('P1 bar: 30 clean gates over 4 days are not enough (P1 needs 7 days, not the lane\'s 1)', !tg.entryBar('backend', 'p1').ok && tg.entryBar('backend', 'p1').spanDays < 7, JSON.stringify(tg.entryBar('backend', 'p1')));
    for (let i = 0; i < 30; i++) row(24 * 8 - i, 80); // now spanning 8 days: 60 observations
    check('P1 bar met: P1 enforces inside an enforced lane', tg.entryBar('backend', 'p1').ok && tg.p1Decision('backend', 'enforce').mode === 'enforce', JSON.stringify(tg.p1Decision('backend', 'enforce')));
    check('P1 never enforces while the lane is in shadow', tg.p1Decision('backend', 'shadow').mode === 'shadow');
    process.env.OPENWOP_TRACEGATE_P1 = 'off';
    check('OPENWOP_TRACEGATE_P1=off drops P1', tg.p1Decision('backend', 'enforce').mode === 'off');
    delete process.env.OPENWOP_TRACEGATE_P1;
    // Selection without a boot digest: P1 absorbs nothing, so the start-up-only edit RUNS.
    {
      const nRun = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-p1nd-'));
      tg.select({ lane: 'backend', run: nRun, mode: 'enforce', audit: '0' });
      const np = JSON.parse(fs.readFileSync(path.join(nRun, 'predict.json'), 'utf8'));
      check('enforced P1 with NO --boot-digest runs the start-up-only edit (uncertain = affected)', np.rule === 'p1' && np.decisions[TEST]?.run === true && /no boot digest/.test(np.decisions[TEST]?.reason ?? ''), JSON.stringify({ rule: np.rule, d: np.decisions[TEST] }));
      fs.rmSync(nRun, { recursive: true, force: true });
    }
    // Selection with an unchanged boot digest: today runs the handler edit; P1 absorbs it.
    const selRun = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-p1sel-'));
    tg.select({ lane: 'backend', run: selRun, mode: 'enforce', audit: '0', 'boot-digest': D1 });
    const pr = JSON.parse(fs.readFileSync(path.join(selRun, 'predict.json'), 'utf8'));
    const sel = fs.readFileSync(path.join(selRun, 'selected.txt'), 'utf8');
    check('enforced P1 SELECTS: a start-up-only edit with an unchanged boot digest is not run (today would run it)', pr.rule === 'p1' && pr.today?.[TEST]?.run === true && pr.decisions[TEST]?.run === false && !sel.includes('x.test.ts'), JSON.stringify({ rule: pr.rule, d: pr.decisions[TEST], t: pr.today?.[TEST], sel }));
    // Audit: a YOUNG P1 (its observations are 2 days old) inside an OLD lane (30 days,
    // so the lane audits at 5%) audits P1's reuses at P1's early 20%, not the lane's 5%.
    {
      const ll = path.join(ledger, 'shadow-p1audit.tsv');
      fs.writeFileSync(ll, 'at\tlane\tmode\thead\n' + [new Date(Date.now() - 30 * 86_400_000).toISOString(), 'backend', 'shadow', 'aaaaaaaaaaaa'].join('\t') + '\n');
      const laneRate = tg.entryBar('backend').auditRate, p1Rate = tg.entryBar('backend', 'p1').auditRate;
      const aRun = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-p1aud-'));
      tg.select({ lane: 'backend', run: aRun, mode: 'enforce' });
      const ap = JSON.parse(fs.readFileSync(path.join(aRun, 'predict.json'), 'utf8'));
      check('(non-vacuity) the lane audits at 5% and a young P1 at 20%', laneRate === 0.05 && p1Rate === 0.2, JSON.stringify({ laneRate, p1Rate }));
      check('P1\'s reuses are audited at the STRICTER rate: P1\'s own early 20%, not the old lane\'s 5%', ap.rule === 'p1' && ap.auditRate === 0.2, JSON.stringify({ rule: ap.rule, auditRate: ap.auditRate }));
      fs.rmSync(ll); fs.rmSync(aRun, { recursive: true, force: true });
      // An OLD P1 (observations over 20 days) never drops below its 10% floor.
      const before = fs.readFileSync(pl, 'utf8');
      row(24 * 20, 80);
      const oldRate = tg.entryBar('backend', 'p1').auditRate;
      check('an old P1 audits at its 10% floor, never the lane\'s 5%', oldRate === 0.1, JSON.stringify({ oldRate }));
      fs.writeFileSync(pl, before);
    }
    // A P1 miss suspends P1 (not just the lane): a gate where P1 would have skipped a red.
    fs.writeFileSync(path.join(selRun, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(repo, TEST), status: 'failed', startTime: 0, endTime: 10, assertionResults: [] }] }));
    pr.mode = 'shadow'; pr.rule = 'today'; pr.decisions[TEST] = { run: true, reason: 'x' };
    fs.writeFileSync(path.join(selRun, 'predict.json'), JSON.stringify(pr));
    tg.report({ lane: 'backend', run: selRun });
    const p1m = fs.readdirSync(ledger).filter((f) => f.startsWith('p1-misses-'));
    check('report lists the P1 would-be miss for the solo re-check (p1-misses.txt)', (() => { try { return fs.readFileSync(path.join(selRun, 'p1-misses.txt'), 'utf8').includes('x.test.ts'); } catch { return false; } })());
    check('report logs a P1 would-be miss (a file P1 skips that failed)', p1m.length === 1 && fs.readFileSync(path.join(ledger, p1m[0]), 'utf8').includes('x.test.ts'), JSON.stringify(p1m));
    const sus = tg.p1Decision('backend', 'enforce');
    const sb = tg.entryBar('backend', 'p1');
    // 1 miss gate in 60 observed is 1.7%, under the lanes' 2% rate: only P1's any-miss rule suspends here.
    check('(non-vacuity) the untriaged P1 miss is under the lanes\' 2% rate', sb.missGates === 1 && sb.windowObs >= 60 && sb.missRate < 0.02, JSON.stringify(sb));
    check('a single UNTRIAGED P1 miss SUSPENDS P1 (any miss, not the 2% rate): back to shadow', sus.mode === 'shadow' && /suspended/.test(sus.why), JSON.stringify(sus));
    const mrow = fs.readFileSync(path.join(ledger, p1m[0]), 'utf8').trim().split('\n').at(-1).split('\t');
    tg.triage({ lane: 'backend', file: TEST, verdict: 'flake', head: mrow[2] });
    check('...and a flake triage lifts it', tg.p1Decision('backend', 'enforce').mode === 'enforce', JSON.stringify(tg.p1Decision('backend', 'enforce')));
    for (const f of fs.readdirSync(ledger)) if (/^(p1-shadow|p1-misses)-/.test(f)) fs.rmSync(path.join(ledger, f));
    fs.rmSync(selRun, { recursive: true, force: true });
    } finally { tg.P1_OPEN_GAPS.push(...savedGaps); }
  }
  // No phase-split footprint: P1 is today's rule, reason for reason.
  fs.rmSync(path.join(ledger, 'fp'), { recursive: true, force: true });
  p1Run(TEST, { boot: false });
  const HN = at('handler 6', () => w(SRC, base.replace("() => foo());", "() => foo() * 6);")));
  const t = today(HN), d = p1(HN);
  check('P1 without a phase-split footprint equals today\'s rule', t.run === d.run && t.reason === d.reason && d.phased === false, both(HN, TEST));
  fs.rmSync(path.join(ledger, 'fp'), { recursive: true, force: true });
}

// ADR 1237 P1 — the REAL recorder in the boot split (count-mode coverage): the
// end-of-import mark, entry marks, and a keyed module Node loaded natively.
{
  const PT = 'backend/typescript/test/p1-probe.test.ts';
  const PT2 = 'backend/typescript/test/p1-probe-boot.test.ts';
  const PACK = 'packs/pk/index.mjs';
  const packSrc = 'export function bootOnly() { return 1; }\nexport function dual() { return 2; }\nexport function late() { return 3; }\n';
  g('checkout', '-q', '--detach', C1);
  w(PACK, packSrc); w(PT, 'export {};\n'); w(PT2, 'export {};\n');
  // An installed package (node_modules is not committed: git ignores nothing here, so
  // write it after the commit below).
  const HP = commit('P1 recorder fixtures');
  fs.mkdirSync(path.join(repo, 'node_modules', '@sc', 'pkgx'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'node_modules', '@sc', 'pkgx', 'index.mjs'), 'export function px() { return 7; }\n');
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-p1-'));
  const out = path.join(probeDir, 'run'); fs.mkdirSync(out);
  const recorder = new URL('./lib/tracegate-recorder.mjs', import.meta.url).href;
  const realRepo = fs.realpathSync(repo);
  const probe = `import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { installRecorder } from ${JSON.stringify(recorder)};
const [repoRoot, outDir] = process.argv.slice(2);
process.env.OPENWOP_TRACEGATE_RECORD = outDir;
delete process.env.OPENWOP_TRACEGATE_BOOT; // phases come from the lane's boot: true option (the backend default), not the env
let finish, importEnd;
await installRecorder({ afterAll: (fn) => { finish = fn; }, beforeAll: (fn) => { importEnd = fn; }, expect: { getState: () => ({ testPath: repoRoot + '/' + ${JSON.stringify(PT)} }) }, repoRoot, laneDir: 'backend/typescript', boot: true, keyed: /^packs\\/[^/]+\\/[^/]+\\.m?js$/ });
const m = await import(pathToFileURL(repoRoot + '/${PACK}').href);
m.bootOnly(); m.dual();                                   // start-up: the import window
globalThis.__tracegateEntry?.('packs/.steward-manifest.json', 'pz');
importEnd?.();                                            // the setup file's beforeAll
m.dual(); m.late();                                       // after start-up
globalThis.__tracegateEntry?.('packs/.steward-manifest.json', 'pq'); // another pack's entry
await finish();
// A second file that boots in beforeAll (after import end), and runs an installed package.
await installRecorder({ afterAll: (fn) => { finish = fn; }, beforeAll: (fn) => { importEnd = fn; }, expect: { getState: () => ({ testPath: repoRoot + '/${PT2}' }) }, repoRoot, laneDir: 'backend/typescript', boot: true, keyed: /^packs\\/[^/]+\\/[^/]+\\.m?js$/ });
importEnd?.();
globalThis.__tracegateBoot?.('start');                      // a createApp in beforeAll
globalThis.__tracegateEntry?.('packs/.steward-manifest.json', 'pb'); // read BY start-up
globalThis.__tracegateBoot?.('end');
globalThis.__tracegateEntry?.('packs/.steward-manifest.json', 'pq'); // after boot end = test
const px = await import(pathToFileURL(repoRoot + '/node_modules/@sc/pkgx/index.mjs').href);
px.px();
await finish();
process.exit(0);
`;
  const probeFile = path.join(probeDir, 'probe.mjs'); fs.writeFileSync(probeFile, probe);
  execFileSync(process.execPath, [probeFile, realRepo, out], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const raws = fs.readdirSync(path.join(out, 'raw')).map((f) => JSON.parse(fs.readFileSync(path.join(out, 'raw', f), 'utf8')));
  const raw = raws.find((r) => r.testFile === PT) ?? {}; const raw2 = raws.find((r) => r.testFile === PT2) ?? {};
  const offs = (ex) => (ex?.[PACK]?.offs ?? []).map((o) => packSrc.slice(0, o).split('\n').length);
  check('recorder P1: a file that never booted still carries the split (n: 0)', raw.boot?.n === 0, JSON.stringify(raw.boot ?? null).slice(0, 300));
  check('recorder P1: a natively loaded keyed module is mapped by its own source (raw)', raw.exec?.[PACK]?.raw === true, JSON.stringify(raw.exec?.[PACK]));
  check('recorder P1: the import window holds start-up\'s calls', JSON.stringify(offs(raw.boot?.impExec)) === '[1,2]', JSON.stringify(offs(raw.boot?.impExec)));
  check('recorder P1: a dual-use function is ALSO reported after the mark (count mode)', JSON.stringify(offs(raw.boot?.testExec)) === '[2,3]', JSON.stringify(offs(raw.boot?.testExec)));
  check('recorder P1: entry reads are filed by window', JSON.stringify(raw.boot?.entries?.imp) === '{"packs/.steward-manifest.json":["pz"]}' && JSON.stringify(raw.boot?.entries?.test) === '{"packs/.steward-manifest.json":["pq"]}', JSON.stringify(raw.boot?.entries));
  check('recorder P1: a boot in beforeAll — its reads are boot, reads after its end are test', raw2.boot?.n === 1 && JSON.stringify(raw2.boot?.entries?.boot) === '{"packs/.steward-manifest.json":["pb"]}' && JSON.stringify(raw2.boot?.entries?.test) === '{"packs/.steward-manifest.json":["pq"]}', JSON.stringify(raw2.boot ?? null).slice(0, 300));
  check('recorder P1: installed packages the file ran are listed (scoped names kept whole)', JSON.stringify(raw2.packages) === '["@sc/pkgx"]' && JSON.stringify(raw.packages) === '[]', JSON.stringify([raw.packages, raw2.packages]));
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ testResults: [PT, PT2].map((f) => ({ name: path.join(repo, f), status: 'passed', startTime: 0, endTime: 10, assertionResults: [] })) }));
  g('checkout', '-q', '--detach', HP);
  tg.ingest({ run: out });
  const at = (name, mutate) => { g('checkout', '-q', '--detach', HP); mutate(); return commit(`P1 recorder: ${name}`); };
  const HBO = at('bootOnly', () => w(PACK, packSrc.replace('return 1', 'return 10')));
  const HDU = at('dual', () => w(PACK, packSrc.replace('return 2', 'return 20')));
  const dp = (H) => tg.decideP1(PT, H, process.version, tg.lockHash());
  // #6717 review: this file never booted, so it has no boot digest; the start-up-only edit
  // is ABSORBED by the split (reason boot-only, not "executed function") and, with no
  // digest to prove start-up unchanged, still RUNS.
  check('recorder → ingest → P1: an edit to a function only start-up ran is absorbed, and with no boot digest RUNS', dp(HBO).run && /^boot-only \(executed function .* no boot digest/.test(dp(HBO).reason ?? ''), JSON.stringify(dp(HBO)));
  // ADR 1237 P1 (#6717 review): phases are recorded by default only in a warm worker.
  const { phasesByDefault } = await import(new URL('./lib/tracegate-recorder.mjs', import.meta.url).href);
  const ROOT_REAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  check('phasesByDefault: a cold worker records no phases by default (merging P1 alone adds no cost)', phasesByDefault({}) === false && phasesByDefault({ OPENWOP_TRACEGATE_WARM: '' }) === false);
  check('phasesByDefault: a warm worker records phases by default', phasesByDefault({ OPENWOP_TRACEGATE_WARM: '1' }) === true);
  check('phasesByDefault: OPENWOP_TRACEGATE_BOOT=1 forces on, =0 forces off', phasesByDefault({ OPENWOP_TRACEGATE_BOOT: '1' }) === true && phasesByDefault({ OPENWOP_TRACEGATE_BOOT: '0', OPENWOP_TRACEGATE_WARM: '1' }) === false);
  check('the backend lane setup uses phasesByDefault', /const phases = phasesByDefault\(process\.env\)/.test(fs.readFileSync(path.join(ROOT_REAL, 'backend/typescript/test/setup/tracegateRecorder.ts'), 'utf8')));
  check('recorder → ingest → P1: an edit to a dual-use function RUNS', dp(HDU).run && /executed function dual/.test(dp(HDU).reason ?? ''), JSON.stringify(dp(HDU)));
  const HPQ = at('a file of the pack whose entry the test read', () => w('packs/pq/pack.json', '{"name":"pq"}\n'));
  check('recorder → ingest → P1: a file of the pack whose steward entry the test read RUNS', dp(HPQ).run && /entry pq/.test(dp(HPQ).reason ?? ''), JSON.stringify(dp(HPQ)));
  fs.rmSync(probeDir, { recursive: true, force: true });
}

// Sync (P4): two ledgers become their union; each keeps its own log name.
const peer = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-other-'));
fs.mkdirSync(path.join(peer, 'blobs')); fs.writeFileSync(path.join(peer, 'blobs', 'feedface.json.gz'), 'x');
fs.writeFileSync(path.join(peer, 'shadow-othermac.tsv'), 'at\tlane\n');
tg.sync({ remote: peer });
check('sync pulls the other machine\'s blobs and log', fs.existsSync(path.join(ledger, 'blobs', 'feedface.json.gz')) && fs.existsSync(path.join(ledger, 'shadow-othermac.tsv')));
check('sync pushes ours to it', fs.readdirSync(path.join(peer, 'blobs')).length > 1 && fs.readdirSync(peer).some((f) => f.startsWith('shadow-') && f !== 'shadow-othermac.tsv'));
fs.rmSync(peer, { recursive: true, force: true });

// Sync carries full-*.tsv (ADR 0880 D8 note 2026-12-19), and another host's full
// run resets the 24 h backstop ONLY when its run was on a tree in our history.
{
  const own = path.join(ledger, `full-${tgHostName()}.tsv`);
  for (const f of fs.readdirSync(ledger).filter((n) => n.startsWith('full-'))) fs.rmSync(path.join(ledger, f));
  // full-done records the tree, and upgrades an old-header log in place, keeping its rows.
  const stale = new Date(Date.now() - 31 * 3_600_000).toISOString();
  fs.writeFileSync(own, `at\tlane\thead\n${stale}\tbackend\t${tg.head().slice(0, 12)}\n`);
  tg.fullDone({ lane: 'frontend' });
  const ownText = fs.readFileSync(own, 'utf8');
  const headTree = g('rev-parse', 'HEAD^{tree}').trim();
  check('full-done records the gated tree (a header upgrade keeps the old rows)', ownText.startsWith('at\tlane\thead\ttree\n') && ownText.includes(`${stale}\tbackend`) && ownText.trim().endsWith(headTree), ownText);
  check('...our own row still counts as before (backend stale at 31 h, frontend fresh)', Math.round(tg.lastFullHours('backend')) === 31 && tg.lastFullHours('frontend') < 0.1, JSON.stringify([tg.lastFullHours('backend'), tg.lastFullHours('frontend')]));
  // A commit NOT in HEAD's history, on another tree (an unmerged branch).
  const gc = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' }).trim();
  // (Not the empty tree: this fixture's first commit has it.)
  const blob = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: 'only on a side branch\n', encoding: 'utf8' }).trim();
  const sideTree = execFileSync('git', ['-C', repo, 'mktree'], { input: `100644 blob ${blob}\tside.txt\n`, encoding: 'utf8' }).trim();
  const offBranch = gc('commit-tree', sideTree, '-p', 'HEAD', '-m', 'unmerged branch');
  const now = new Date().toISOString();
  const peerF = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-peer-full-'));
  const row = (at, head, tree = '') => `${at}\tbackend\t${head}\t${tree}`;
  const foreign = (...rows) => fs.writeFileSync(path.join(peerF, 'full-pro48.tsv'), 'at\tlane\thead\ttree\n' + rows.join('\n') + '\n');
  fs.writeFileSync(path.join(peerF, `full-${tgHostName()}.tsv`), `at\tlane\thead\n${now}\tbackend\tforged000000\n`); // a peer's stale copy of OUR name
  foreign(row(now, offBranch.slice(0, 12), sideTree));
  tg.sync({ remote: peerF });
  check('sync pulls another host\'s full log', fs.existsSync(path.join(ledger, 'full-pro48.tsv')));
  check('sync never overwrites our own full log with the peer\'s copy of it', fs.readFileSync(own, 'utf8') === ownText);
  check('sync pushes our own full log to the peer', fs.readFileSync(path.join(peerF, `full-${tgHostName()}.tsv`), 'utf8') === ownText);
  check('a foreign full run on a commit NOT in our history does not reset the 24 h clock', Math.round(tg.lastFullHours('backend')) === 31 && tg.modeDecision('backend').mode !== 'enforce', JSON.stringify(tg.lastFullHours('backend')));
  const lfh = () => tg.lastFullHours('backend');
  const local = (...rows) => fs.writeFileSync(path.join(ledger, 'full-pro48.tsv'), 'at\tlane\thead\ttree\n' + rows.join('\n') + '\n');
  local(row(now, 'x')); check('...nor does one with no usable commit', Math.round(lfh()) === 31);
  local(row(now, 'deadbeef0000')); check('...nor one on a commit this checkout does not have', Math.round(lfh()) === 31);
  local(row(new Date(Date.now() + 48 * 3_600_000).toISOString(), tg.head().slice(0, 12))); check('...nor one dated in the future (it would hold the clock open)', Math.round(lfh()) === 31);
  local(row(now, C1.slice(0, 12))); check('a foreign full run on an ANCESTOR of HEAD resets it', lfh() < 0.1, JSON.stringify(lfh()));
  local(row(now, 'deadbeef0001', headTree)); check('...and so does one whose commit is unknown but whose TREE is HEAD\'s (a train\'s unpushed merge)', lfh() < 0.1, JSON.stringify(lfh()));
  local(row(now, offBranch.slice(0, 12), sideTree)); check('...but a foreign tree that is not in our history does not', Math.round(lfh()) === 31);
  for (const f of fs.readdirSync(ledger).filter((n) => n.startsWith('full-'))) fs.rmSync(path.join(ledger, f));
  fs.rmSync(peerF, { recursive: true, force: true });
}

// The proof store carries full-*.tsv too (user decision 2026-12-19): export sends
// ONLY this host's rows, import takes ONLY the exporting host's file, never under
// our name, and the soundness rule above still decides on read. A local directory
// stands in for the gs:// prefix (the same code path, minus the gcloud copy).
{
  const me = tgHostName();
  const own = path.join(ledger, `full-${me}.tsv`);
  for (const f of fs.readdirSync(ledger).filter((n) => n.startsWith('full-'))) fs.rmSync(path.join(ledger, f));
  const gc = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' }).trim();
  const blob = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: 'only on an unmerged branch (store)\n', encoding: 'utf8' }).trim();
  const sideTree = execFileSync('git', ['-C', repo, 'mktree'], { input: `100644 blob ${blob}\tside2.txt\n`, encoding: 'utf8' }).trim();
  const offBranch = gc('commit-tree', sideTree, '-p', 'HEAD', '-m', 'unmerged branch (store)');
  const now = new Date().toISOString();
  const stale = new Date(Date.now() - 31 * 3_600_000).toISOString();
  const ancient = new Date(Date.now() - 100 * 3_600_000).toISOString();
  const HDR = 'at\tlane\thead\ttree\n';
  const row = (at, head, tree = '', lane = 'backend') => `${at}\t${lane}\t${head}\t${tree}`;
  const lfh = () => tg.lastFullHours('backend');
  // Ours: a stale backend row and one past the 72 h export limit. A third host's
  // rows sit in our ledger too, as an earlier import or sync left them.
  fs.writeFileSync(own, HDR + [row(ancient, tg.head().slice(0, 12)), row(stale, tg.head().slice(0, 12))].join('\n') + '\n');
  tgSealOwn(ledger, me); // as full-done leaves it: only a sealed log is exported
  fs.writeFileSync(path.join(ledger, 'full-pro4.tsv'), HDR + row(now, offBranch.slice(0, 12), sideTree) + '\n');
  const storeA = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-store-full-'));
  const ex = tg.exportStore({ to: storeA });
  const metaA = JSON.parse(fs.readFileSync(path.join(storeA, 'STORE.json'), 'utf8'));
  const outA = fs.existsSync(path.join(storeA, `full-${me}.tsv`)) ? fs.readFileSync(path.join(storeA, `full-${me}.tsv`), 'utf8') : '';
  check('store export: our full log goes, listed in STORE.json with its sha256', ex.fullRows === 1 && metaA.files?.[`full-${me}.tsv`] === crypto.createHash('sha256').update(outA).digest('hex'), JSON.stringify({ ex, files: Object.keys(metaA.files ?? {}).filter((k) => k.startsWith('full')) }));
  check('store export: only rows within the age limit go (the 100 h row stays home)', outA.includes(stale) && !outA.includes(ancient), outA);
  check('store export: another host\'s full log in our ledger is NEVER exported as ours', !fs.readdirSync(storeA).some((n) => n.startsWith('full-') && n !== `full-${me}.tsv`) && !outA.includes(offBranch.slice(0, 12)), fs.readdirSync(storeA).join(','));

  // The other Mac (pro48): its own ledger, this repo, its own host name.
  const ledgerP = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-ledgerP-'));
  const pro48 = (script) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    const tg = await import(${JSON.stringify(new URL('./tracegate.mjs', import.meta.url).href)});
    const log = console.log; console.log = () => {};
    const out = await (async () => { ${script} })();
    log(JSON.stringify(out));`], { env: { ...process.env, OPENWOP_TRACEGATE_LEDGER: ledgerP, OPENWOP_TRACEGATE_HOST: 'pro48' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n').pop());
  // pro48 holds a forged copy of OUR name (from some import); its export must not carry it.
  fs.writeFileSync(path.join(ledgerP, `full-${me}.tsv`), HDR + row(now, 'forged000000') + '\n');
  fs.writeFileSync(path.join(ledgerP, 'full-pro48.tsv'), HDR + row(now, offBranch.slice(0, 12), sideTree) + '\n');
  tgSealOwn(ledgerP, 'pro48'); // as pro48's full-done leaves it
  const storeP = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-storeP-'));
  pro48(`return tg.exportStore({ to: ${JSON.stringify(storeP)} });`);
  check('store export (pro48): a copy of ANOTHER host\'s name in its ledger stays out of its store', !fs.existsSync(path.join(storeP, `full-${me}.tsv`)) && fs.existsSync(path.join(storeP, 'full-pro48.tsv')), fs.readdirSync(storeP).join(','));
  const ownBefore = fs.readFileSync(own, 'utf8');
  const i1 = tg.importStore({ from: storeP });
  check('store import: the exporting host\'s full log arrives under ITS name', i1.fullRows === 1 && fs.readFileSync(path.join(ledger, 'full-pro48.tsv'), 'utf8').includes(sideTree), JSON.stringify(i1));
  check('store import: our own full log is untouched', fs.readFileSync(own, 'utf8') === ownBefore);
  check('store import: a foreign full run on a commit NOT in our history does not reset the 24 h clock', Math.round(lfh()) === 31 && tg.modeDecision('backend').mode !== 'enforce', JSON.stringify(lfh()));
  // A store that plants rows under OUR name, or a third host's, is refused.
  fs.writeFileSync(path.join(storeP, `full-${me}.tsv`), HDR + row(now, offBranch.slice(0, 12), sideTree) + '\n');
  fs.writeFileSync(path.join(storeP, 'full-pro4.tsv'), HDR + row(now, 'deadbeef0002') + '\n');
  const i2 = tg.importStore({ from: storeP });
  check('store import: a file under our own name is refused, and our log is unchanged', i2.refused.fullOwn === 1 && fs.readFileSync(own, 'utf8') === ownBefore && Math.round(lfh()) === 31, JSON.stringify(i2.refused));
  check('store import: a third host\'s file in pro48\'s store is refused (a store speaks for its writer)', i2.refused.fullHost === 1 && !fs.readFileSync(path.join(ledger, 'full-pro4.tsv'), 'utf8').includes('deadbeef0002'), JSON.stringify(i2.refused));
  fs.rmSync(path.join(storeP, `full-${me}.tsv`)); fs.rmSync(path.join(storeP, 'full-pro4.tsv'));
  // A full log whose bytes differ from the manifest's sha256 is refused.
  fs.appendFileSync(path.join(storeP, 'full-pro48.tsv'), row(now, C1.slice(0, 12)) + '\n');
  const i3 = tg.importStore({ from: storeP });
  check('store import: a full log that differs from its manifest hash is refused (nothing taken)', i3.refused.hash === 1 && i3.fullRows === 0 && Math.round(lfh()) === 31, JSON.stringify(i3));
  // pro48 runs a full lane on an ANCESTOR of our HEAD and exports again: it counts.
  fs.appendFileSync(path.join(ledgerP, 'full-pro48.tsv'), row(now, C1.slice(0, 12)) + '\n');
  tgSealOwn(ledgerP, 'pro48');
  pro48(`return tg.exportStore({ to: ${JSON.stringify(storeP)} });`);
  const i4 = tg.importStore({ from: storeP });
  const p48 = fs.readFileSync(path.join(ledger, 'full-pro48.tsv'), 'utf8');
  check('store import: a later export\'s rows union in (no duplicates)', i4.fullRows === 1 && p48.split('\n').filter((l) => l.includes(sideTree)).length === 1, p48);
  check('store import: a foreign full run on an ANCESTOR of HEAD resets the 24 h clock', lfh() < 0.1, JSON.stringify(lfh()));
  // And we never send pro48's rows back as ours.
  const storeA2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-store-full2-'));
  tg.exportStore({ to: storeA2 });
  const outA2 = fs.readFileSync(path.join(storeA2, `full-${me}.tsv`), 'utf8');
  check('store export after an import: our store holds only our rows', !fs.existsSync(path.join(storeA2, 'full-pro48.tsv')) && outA2 === outA && !outA2.includes(sideTree), outA2);
  for (const d of [storeA, storeA2, storeP, ledgerP]) fs.rmSync(d, { recursive: true, force: true });
  for (const f of fs.readdirSync(ledger).filter((n) => n.startsWith('full-'))) fs.rmSync(path.join(ledger, f));
}

// A CASE-VARIANT of our host name (review of #7091, 2026-12-19). On APFS
// `full-davids-air.tsv` and `full-Davids-Air.tsv` are one file, and our own log's
// rows are trusted without the history rule. A store or a sync peer naming such a
// variant must not get a forged row (on a commit we do not have) counted as ours.
// Explicit host names, so the cases are the same on every machine.
{
  const tgFull = await import('./lib/tracegate-full.mjs');
  const ledC = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-ledgerC-'));
  const ledL = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-ledgerL-'));
  const as = (host, led, script) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    const tg = await import(${JSON.stringify(new URL('./tracegate.mjs', import.meta.url).href)});
    const log = console.log; console.log = () => {};
    const out = await (async () => { ${script} })();
    log(JSON.stringify(out));`], { env: { ...process.env, OPENWOP_TRACEGATE_LEDGER: led, OPENWOP_TRACEGATE_HOST: host }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n').pop());
  const HDR = 'at\tlane\thead\ttree\n';
  const row = (at, head) => `${at}\tbackend\t${head}\t`;
  const now = new Date().toISOString();
  const stale = new Date(Date.now() - 31 * 3_600_000).toISOString();
  const ownC = path.join(ledC, 'full-Davids-Air.tsv');
  fs.writeFileSync(ownC, HDR + row(stale, tg.head().slice(0, 12)) + '\n');
  const ownBefore = fs.readFileSync(ownC, 'utf8');
  const anyHas = (dir, s) => fs.readdirSync(dir).filter((n) => n.startsWith('full-')).some((n) => fs.readFileSync(path.join(dir, n), 'utf8').includes(s));
  // import: a store written by host "davids-air"
  fs.writeFileSync(path.join(ledL, 'full-davids-air.tsv'), HDR + row(now, 'deadbeef0003') + '\n');
  tgFull.sealOwn(ledL, 'davids-air'); // a sealed log, so its store does carry it
  const storeC = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-storeC-'));
  as('davids-air', ledL, `return tg.exportStore({ to: ${JSON.stringify(storeC)} });`);
  const ic = as('Davids-Air', ledC, `const i = tg.importStore({ from: ${JSON.stringify(storeC)} }); return { i, h: tg.lastFullHours('backend') };`);
  check('case-variant import: a store from host "davids-air" is refused as OUR name on host "Davids-Air"', ic.i?.refused?.fullOwn === 1 && ic.i.fullRows === 0, JSON.stringify(ic));
  check('case-variant import: its forged row never reaches our log, and the 24 h clock does not move', !anyHas(ledC, 'deadbeef0003') && fs.readFileSync(ownC, 'utf8') === ownBefore && Math.round(ic.h) === 31, JSON.stringify(ic.h));
  // sync: a peer holding "full-davids-air.tsv"
  const peerC = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-peerC-'));
  fs.writeFileSync(path.join(peerC, 'full-davids-air.tsv'), HDR + row(now, 'deadbeef0004') + '\n');
  const sc = as('Davids-Air', ledC, `tg.sync({ remote: ${JSON.stringify(peerC)} }); return tg.lastFullHours('backend');`);
  check('case-variant sync: a peer\'s full-davids-air.tsv is not pulled onto our full-Davids-Air.tsv', !anyHas(ledC, 'deadbeef0004') && Math.round(sc) === 31, JSON.stringify({ sc, files: fs.readdirSync(ledC) }));
  // fullRuns itself: a name that only case-folds to ours is foreign (a commit we
  // do not have, so it counts only if wrongly taken as ours).
  const dirF = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-fullF-'));
  fs.writeFileSync(path.join(dirF, 'full-davids-air.tsv'), HDR + row(now, 'deadbeef0005') + '\n');
  const rf = tgFull.fullRuns(dirF, { root: repo, host: 'Davids-Air' });
  check('fullRuns: a log whose name only case-matches ours is judged as foreign', rf.length === 1 && rf[0].trusted === false, JSON.stringify(rf));
  // The seal: our sealed log, changed behind full-done (an import or sync that got
  // through on some other path), is judged as foreign; untouched, it is ours.
  const dirS = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-fullS-'));
  fs.writeFileSync(path.join(dirS, 'full-Davids-Air.tsv'), HDR + row(now, 'deadbeef0006') + '\n');
  tgFull.sealOwn(dirS, 'Davids-Air');
  const s1 = tgFull.fullRuns(dirS, { root: repo, host: 'Davids-Air' });
  fs.writeFileSync(path.join(dirS, 'full-Davids-Air.tsv'), HDR + row(now, 'deadbeef0007') + '\n');
  const s2 = tgFull.fullRuns(dirS, { root: repo, host: 'Davids-Air' });
  check('seal: our own sealed log counts as ours; once its bytes change behind full-done it does not', s1[0]?.trusted === true && s2[0]?.trusted === false, JSON.stringify({ s1, s2 }));
  // full-done then starts that log again instead of sealing the foreign rows.
  const fd = as('Davids-Air', dirS, `tg.fullDone({ lane: 'frontend' }); return true;`);
  const after = fs.readFileSync(path.join(dirS, 'full-Davids-Air.tsv'), 'utf8');
  check('seal: full-done drops rows it did not write rather than sealing them', !after.includes('deadbeef0007') && tgFull.ownSealOk(dirS, 'Davids-Air'), after + JSON.stringify(fd));
  // A NON-ASCII case variant (second review of #7091): APFS folds U+017F (long s)
  // onto "s", so `full-davidſ-air.tsv` is our file there, and no rsync pattern knows
  // it. A different SIZE from our log, or rsync may skip the copy on size + mtime.
  const ledN = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-ledgerN-'));
  const ownN = path.join(ledN, 'full-Davids-Air.tsv');
  fs.writeFileSync(ownN, HDR + row(stale, tg.head().slice(0, 12)) + '\n');
  tgFull.sealOwn(ledN, 'Davids-Air');
  const ownNBefore = fs.readFileSync(ownN, 'utf8');
  const peerN = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-peerN-'));
  fs.writeFileSync(path.join(peerN, 'full-david\u017f-air.tsv'), HDR + row(now, 'deadbeef0008') + '\tpadding-so-the-size-differs\n');
  fs.writeFileSync(path.join(peerN, 'full-pro48.tsv'), HDR + row(now, C1.slice(0, 12)) + '\n');
  const sn = as('Davids-Air', ledN, `tg.sync({ remote: ${JSON.stringify(peerN)} }); return tg.lastFullHours('backend');`);
  check('non-ASCII case-variant sync: a peer\'s full-david\u017f-air.tsv never lands on our log (staged, ASCII names only)', fs.readFileSync(ownN, 'utf8') === ownNBefore && !anyHas(ledN, 'deadbeef0008') && !fs.readdirSync(ledN).some((n) => /[^\x00-\x7f]/.test(n)), JSON.stringify({ files: fs.readdirSync(ledN), own: fs.readFileSync(ownN, 'utf8') }));
  check('...while another host\'s ASCII log still comes in, and the staging directory is gone', fs.existsSync(path.join(ledN, 'full-pro48.tsv')) && !fs.readdirSync(ledN).some((n) => n.startsWith('sync-staging')) && sn < 0.1, JSON.stringify({ sn, files: fs.readdirSync(ledN) }));
  // An UNSEALED own log holding a forged row: judged as foreign, so the row (on a
  // commit we do not have) does not reset the clock; full-done drops it, then seals.
  const ledU = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-ledgerU-'));
  fs.writeFileSync(path.join(ledU, 'full-Davids-Air.tsv'), HDR + row(stale, tg.head().slice(0, 12)) + '\n' + row(now, 'deadbeef0009') + '\n');
  const hu = as('Davids-Air', ledU, `return tg.lastFullHours('backend');`);
  check('unsealed own log: a forged row in it does not reset the 24 h clock (judged as foreign)', Math.round(hu) === 31, JSON.stringify(hu));
  as('Davids-Air', ledU, `tg.fullDone({ lane: 'frontend' }); return true;`);
  const uAfter = fs.readFileSync(path.join(ledU, 'full-Davids-Air.tsv'), 'utf8');
  check('unsealed own log: full-done keeps the row on our history, drops the forged one, and seals', uAfter.includes(stale) && !uAfter.includes('deadbeef0009') && tgFull.ownSealOk(ledU, 'Davids-Air'), uAfter);
  for (const d of [ledC, ledL, storeC, peerC, dirF, dirS, ledN, peerN, ledU]) fs.rmSync(d, { recursive: true, force: true });
}


// A real recorder + subprocess, not a hand-labelled footprint: git history can
// change on an EMPTY commit. Also preserve promisify(execFile)'s stdout/stderr
// shape and reset the marker before the next, filesystem-only test file.
{
  const GT = 'backend/typescript/test/history.test.ts';
  const AT = 'backend/typescript/test/async-history.test.ts';
  const NT = 'backend/typescript/test/fs-only.test.ts';
  const LT = 'backend/typescript/test/legacy-history.test.ts';
  for (const file of [GT, AT, LT]) w(file, "import { execFileSync } from 'node:child_process';\nexecFileSync('git', ['log', '--format=%s']);\n");
  w(NT, "import { readFileSync } from 'node:fs';\nreadFileSync('data/read.json', 'utf8');\n");
  const H = commit('record subprocess fixtures');
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-recorder-probe-'));
  const out = path.join(probeDir, 'run'); fs.mkdirSync(out);
  const recorder = new URL('./lib/tracegate-recorder.mjs', import.meta.url).href;
  const probe = `import fs from 'node:fs';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { installRecorder } from ${JSON.stringify(recorder)};
const [repoRoot, outDir] = process.argv.slice(2);
process.env.OPENWOP_TRACEGATE_RECORD = outDir;
let finish;
async function record(file, action) {
  await installRecorder({ afterAll: (fn) => { finish = fn; }, expect: { getState: () => ({ testPath: repoRoot + '/' + file }) }, repoRoot, laneDir: 'backend/typescript' });
  const result = await action(); await finish(); return result;
}
const args = ['-C', repoRoot, 'log', '--format=%s'];
const sync = await record(${JSON.stringify(GT)}, () => execFileSync('git', args, { encoding: 'utf8' }));
const asyncResult = await record(${JSON.stringify(AT)}, () => promisify(execFile)('git', args, { encoding: 'utf8' }));
await record(${JSON.stringify(NT)}, () => fs.readFileSync(repoRoot + '/data/read.json', 'utf8'));
fs.writeFileSync(outDir + '/probe-result.json', JSON.stringify({ sync, asyncResult }));
process.exit(0);
`;
  const probeFile = path.join(probeDir, 'probe.mjs'); fs.writeFileSync(probeFile, probe);
  execFileSync(process.execPath, [probeFile, repo, out], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const capture = JSON.parse(fs.readFileSync(path.join(out, 'probe-result.json'), 'utf8'));
  const raws = fs.readdirSync(path.join(out, 'raw')).map((f) => JSON.parse(fs.readFileSync(path.join(out, 'raw', f), 'utf8')));
  check('recorder captures a synchronous git-history subprocess', raws.find((r) => r.testFile === GT)?.subprocess === true);
  check('recorder captures promisified execFile without changing stdout/stderr', raws.find((r) => r.testFile === AT)?.subprocess === true && capture.asyncResult.stdout === capture.sync && capture.asyncResult.stderr === '');
  check('recorder resets subprocess state for a filesystem-only test', raws.find((r) => r.testFile === NT)?.subprocess === false);
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ testResults: [GT, AT, NT].map((file) => ({ name: path.join(repo, file), status: 'passed', startTime: 0, endTime: 10, assertionResults: [] })) }));
  tg.ingest({ run: out });
  check('opaque subprocess is not reusable even on the SAME head', tg.decide(GT, H, process.version, tg.lockHash()).run);
  check('filesystem-only footprint remains reusable on the same head', !tg.decide(NT, H, process.version, tg.lockHash()).run);
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'fix(brand): new implementing subject (ADR 0970)', '--allow-empty');
  const next = tg.head();
  const decision = tg.decide(GT, next, process.version, tg.lockHash());
  check('an empty-tree history commit RUNS the history reader', decision.run && decision.reason === 'opaque subprocess input', JSON.stringify(decision));
  check('boot shadow cannot absorb an opaque subprocess dependency', tg.shadowDecide(GT, next, process.version, tg.lockHash(), 'backend', 'unchanged').run);
  check('an empty-tree history commit still SKIPS the filesystem-only reader', !tg.decide(NT, next, process.version, tg.lockHash()).run);
  // Old raw data lacks proof that no process ran; it must also fail closed.
  fs.writeFileSync(path.join(out, 'raw', 'legacy.json'), JSON.stringify({ v: 1, testFile: LT, node: process.version, loaded: [], exec: {}, unmapped: [], reads: [] }));
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(repo, LT), status: 'passed', startTime: 0, endTime: 10, assertionResults: [] }] }));
  tg.ingest({ run: out });
  check('raw data from an old recorder cannot grant subprocess reuse', tg.decide(LT, next, process.version, tg.lockHash()).run);
  fs.rmSync(probeDir, { recursive: true, force: true });
}

// #6063 — a recorder must never turn a passing file red. A boot-mark take that
// never settles used to hold the afterAll past vitest's 30 s hook timeout and red
// the file. Now the wait is bounded: the file gets a "no footprint" record, the
// afterAll resolves, and ingest drops any older footprint so the file runs next time.
{
  const ST = 'backend/typescript/test/slow-take.test.ts';
  w(ST, "export const x = 1;\n");
  const H = commit('slow-take fixture');
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-slow-take-'));
  const out = path.join(probeDir, 'run'); fs.mkdirSync(out);
  const recorder = new URL('./lib/tracegate-recorder.mjs', import.meta.url).href;
  const probe = `import fs from 'node:fs';
import { installRecorder } from ${JSON.stringify(recorder)};
const [repoRoot, outDir] = process.argv.slice(2);
process.env.OPENWOP_TRACEGATE_RECORD = outDir;
process.env.OPENWOP_TRACEGATE_TAKE_BUDGET_MS = '200';
let finish;
await installRecorder({ afterAll: (fn) => { finish = fn; }, expect: { getState: () => ({ testPath: repoRoot + '/' + ${JSON.stringify(ST)} }) }, repoRoot, laneDir: 'backend/typescript' });
globalThis.__tracegate.pending.push(new Promise(() => {})); // a take that never settles
const t0 = Date.now();
let threw = null;
try { await finish(); } catch (e) { threw = String(e); }
fs.writeFileSync(outDir + '/probe-result.json', JSON.stringify({ ms: Date.now() - t0, threw }));
process.exit(0);
`;
  const probeFile = path.join(probeDir, 'probe.mjs'); fs.writeFileSync(probeFile, probe);
  const stderr = execFileSync(process.execPath, [probeFile, repo, out], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  void stderr;
  const res = JSON.parse(fs.readFileSync(path.join(out, 'probe-result.json'), 'utf8'));
  check('a take that never settles does not fail the afterAll', res.threw === null, JSON.stringify(res));
  check('the bounded wait returns within its budget', res.ms < 5000, JSON.stringify(res));
  const raws = fs.readdirSync(path.join(out, 'raw')).map((f) => JSON.parse(fs.readFileSync(path.join(out, 'raw', f), 'utf8')));
  const slow = raws.find((r) => r.testFile === ST);
  check('the file is recorded as "no footprint", with the reason', Boolean(slow?.noFootprint?.reason?.includes('did not settle')), JSON.stringify(slow));
  // An older footprint for the same file must not survive a no-footprint run.
  fs.writeFileSync(path.join(out, 'raw', 'older.json'), JSON.stringify({ v: 3, testFile: ST, node: process.version, subprocess: false, loaded: [], exec: {}, unmapped: [], reads: [] }));
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(repo, ST), status: 'passed', startTime: 0, endTime: 10, assertionResults: [] }] }));
  const slowRaw = path.join(out, 'raw', fs.readdirSync(path.join(out, 'raw')).find((f) => f !== 'older.json'));
  fs.renameSync(slowRaw, slowRaw + '.hold');
  tg.ingest({ run: out });
  check('(setup) an older footprint makes the file reusable', !tg.decide(ST, H, process.version, tg.lockHash()).run);
  fs.rmSync(path.join(out, 'raw', 'older.json'));
  fs.renameSync(slowRaw + '.hold', slowRaw);
  tg.ingest({ run: out });
  check('a no-footprint run drops the older footprint: the file runs next time', tg.decide(ST, H, process.version, tg.lockHash()).run);
  fs.rmSync(probeDir, { recursive: true, force: true });
}

// ADR 1237 P2 — a WARM worker (vitest isolate:false) runs many files in one
// process. A later file's starting state includes what earlier files loaded and
// read, which its own windows never see, so its footprint must carry them: a
// superset (extra runs) and never a subset (a hidden dependency).
{
  const WA = 'backend/typescript/test/warm-a.test.ts', WB = 'backend/typescript/test/warm-b.test.ts';
  w(WA, 'export {};\n'); w(WB, 'export {};\n'); w('data/warm-a.json', '{}\n');
  commit('warm fixtures');
  const recorder = new URL('./lib/tracegate-recorder.mjs', import.meta.url).href;
  const probe = `import fs from 'node:fs';
import { installRecorder } from ${JSON.stringify(recorder)};
const [rawRoot, outDir] = process.argv.slice(2);
const repoRoot = fs.realpathSync(rawRoot); // macOS: /var → /private/var, as reads are resolved
process.env.OPENWOP_TRACEGATE_RECORD = outDir;
let finish;
async function record(file, action) {
  await installRecorder({ afterAll: (fn) => { finish = fn; }, expect: { getState: () => ({ testPath: repoRoot + '/' + file }) }, repoRoot, laneDir: 'backend/typescript' });
  await action(); await finish();
}
await record(${JSON.stringify(WA)}, () => fs.readFileSync(repoRoot + '/data/warm-a.json', 'utf8'));
await record(${JSON.stringify(WB)}, () => 0);
process.exit(0);
`;
  const runProbe = (warm, which = 'B') => {
    const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-warm-'));
    const out = path.join(probeDir, 'run'); fs.mkdirSync(out);
    const probeFile = path.join(probeDir, 'probe.mjs'); fs.writeFileSync(probeFile, probe);
    execFileSync(process.execPath, [probeFile, repo, out], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, OPENWOP_TRACEGATE_WARM: warm ? '1' : '' } });
    const raws = fs.readdirSync(path.join(out, 'raw')).map((f) => JSON.parse(fs.readFileSync(path.join(out, 'raw', f), 'utf8')));
    fs.rmSync(probeDir, { recursive: true, force: true });
    return raws.find((r) => r.testFile === (which === 'A' ? WA : WB));
  };
  const warmB = runProbe(true), coldB = runProbe(false);
  check('warm: a later file carries what an earlier file in the worker read', Boolean(warmB?.reads?.includes('data/warm-a.json')) && warmB.warm === true, JSON.stringify(warmB?.reads));
  check('isolated (not warm): a file carries only its own reads (baseline)', Boolean(coldB) && !coldB.reads.includes('data/warm-a.json') && coldB.warm === undefined, JSON.stringify(coldB?.reads));
  const warmA = runProbe(true, 'A');
  check('(non-vacuity) the earlier file did record the read', Boolean(warmA?.reads?.includes('data/warm-a.json')), JSON.stringify(warmA?.reads));

  // ADR 1237 P2 × P1 × P3 — with the phase split on, what an earlier warm file left
  // behind (an entry it consulted, a package it ran) must reach a later file as TEST
  // phase and in its packages, or ingest could absorb a change to it as start-up-only
  // or a package bump could reuse the later file's proof.
  w('node_modules/warm-pkg/index.mjs', 'export function warmPkg() { return 1; }\n');
  const probe2 = `import fs from 'node:fs';
import { installRecorder } from ${JSON.stringify(recorder)};
const [rawRoot, outDir] = process.argv.slice(2);
const repoRoot = fs.realpathSync(rawRoot);
process.env.OPENWOP_TRACEGATE_RECORD = outDir;
let finish;
async function record(file, action) {
  await installRecorder({ afterAll: (fn) => { finish = fn; }, beforeAll: (fn) => fn(), expect: { getState: () => ({ testPath: repoRoot + '/' + file }) }, repoRoot, laneDir: 'backend/typescript' });
  await action(); await finish();
}
await record(${JSON.stringify(WA)}, async () => {
  globalThis.__tracegateEntry('manifest:stores', 'warm-ns');
  fs.readFileSync(repoRoot + '/data/warm-a.json', 'utf8');
  const m = await import(repoRoot + '/node_modules/warm-pkg/index.mjs'); m.warmPkg();
});
await record(${JSON.stringify(WB)}, () => 0);
process.exit(0);
`;
  const runProbe2 = (warm, which = 'B') => {
    const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-warm2-'));
    const out = path.join(probeDir, 'run'); fs.mkdirSync(out);
    const probeFile = path.join(probeDir, 'probe.mjs'); fs.writeFileSync(probeFile, probe2);
    execFileSync(process.execPath, [probeFile, repo, out], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, OPENWOP_TRACEGATE_WARM: warm ? '1' : '', OPENWOP_TRACEGATE_BOOT: '1' } });
    const raws = fs.readdirSync(path.join(out, 'raw')).map((f) => JSON.parse(fs.readFileSync(path.join(out, 'raw', f), 'utf8')));
    fs.rmSync(probeDir, { recursive: true, force: true });
    return raws.find((r) => r.testFile === (which === 'A' ? WA : WB));
  };
  const w2A = runProbe2(true, 'A'), w2B = runProbe2(true), c2B = runProbe2(false);
  check('(non-vacuity) warm phases: the earlier file recorded its test-phase entry and its package',
    Boolean(w2A?.boot?.entries?.test?.['manifest:stores']?.includes('warm-ns')) && Boolean(w2A?.packages?.includes('warm-pkg')), JSON.stringify({ e: w2A?.boot?.entries, p: w2A?.packages }));
  check('warm phases: a later file carries the earlier file\'s entry as TEST phase',
    Boolean(w2B?.boot?.entries?.test?.['manifest:stores']?.includes('warm-ns')), JSON.stringify(w2B?.boot?.entries));
  check('warm phases: a later file carries the earlier file\'s packages',
    Boolean(w2B?.packages?.includes('warm-pkg')), JSON.stringify(w2B?.packages));
  check('warm phases: a later file carries the earlier file\'s reads as TEST-phase reads',
    Boolean(w2B?.boot?.testReads?.includes('data/warm-a.json')), JSON.stringify(w2B?.boot?.testReads));
  check('isolated with phases (baseline): a later file carries neither',
    Boolean(c2B) && !c2B.boot?.entries?.test?.['manifest:stores'] && !(c2B.packages ?? []).includes('warm-pkg'), JSON.stringify({ e: c2B?.boot?.entries, p: c2B?.packages }));
  // ADR 1237 P2 × P3b — the package KEY's roots come from pkgReads, so a warm file must
  // carry the package directories earlier files recorded too, or a bump of a package
  // only an earlier file evaluated could reuse this file's proof.
  const hasWarmDir = (r) => (r?.pkgReads ?? []).some((d) => /(^|\/)node_modules\/warm-pkg$/.test(d));
  check('(non-vacuity) warm P3b: the earlier file recorded the package directory in pkgReads', hasWarmDir(w2A), JSON.stringify(w2A?.pkgReads));
  check('warm P3b: a later file carries the earlier file\'s package directories (pkgReads)', hasWarmDir(w2B), JSON.stringify(w2B?.pkgReads));
  check('isolated (baseline): a later file does not carry them', Boolean(c2B) && !hasWarmDir(c2B), JSON.stringify(c2B?.pkgReads));

  // #6690 review — (1) a file whose afterAll never ran (collection failure, or every
  // test skipped: a file-mode skip) leaves import-time state in the warm worker (here a
  // module that cached a file read), but its own reads are wiped by the next file's
  // setup. The next file must not record a footprint that silently lacks them.
  // (2) a subprocess an earlier warm file spawned is opaque input for every later file.
  w('backend/typescript/src/warm-cache.mjs', "import fs from 'node:fs';\nexport const cached = fs.readFileSync(new URL('../../../data/warm-a.json', import.meta.url), 'utf8');\n");
  commit('warm cache fixture');
  const probe3 = `import fs from 'node:fs';
import { installRecorder } from ${JSON.stringify(recorder)};
const [rawRoot, outDir, scenario] = process.argv.slice(2);
const repoRoot = fs.realpathSync(rawRoot);
process.env.OPENWOP_TRACEGATE_RECORD = outDir;
let finish;
const inst = (file) => installRecorder({ afterAll: (fn) => { finish = fn; }, beforeAll: (fn) => fn(), expect: { getState: () => ({ testPath: repoRoot + '/' + file }) }, repoRoot, laneDir: 'backend/typescript' });
if (scenario === 'skipped') {
  await inst(${JSON.stringify(WA)});
  await import(repoRoot + '/backend/typescript/src/warm-cache.mjs'); // import-time read, cached
  // file-mode skip: this file's afterAll never runs
  await inst(${JSON.stringify(WB)});
  const m = await import(repoRoot + '/backend/typescript/src/warm-cache.mjs'); void m.cached; // cache hit: no read
  await finish();
} else {
  await inst(${JSON.stringify(WA)});
  (await import('node:child_process')).default.execFileSync(process.execPath, ['-e', '0']);
  await finish();
  await inst(${JSON.stringify(WB)});
  await finish();
}
process.exit(0);
`;
  const runProbe3 = (warm, scenario) => {
    const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-warm3-'));
    const out = path.join(probeDir, 'run'); fs.mkdirSync(out);
    const probeFile = path.join(probeDir, 'probe.mjs'); fs.writeFileSync(probeFile, probe3);
    execFileSync(process.execPath, [probeFile, repo, out, scenario], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, OPENWOP_TRACEGATE_WARM: warm ? '1' : '' } });
    const raws = fs.readdirSync(path.join(out, 'raw')).map((f) => JSON.parse(fs.readFileSync(path.join(out, 'raw', f), 'utf8')));
    fs.rmSync(probeDir, { recursive: true, force: true });
    return raws.find((r) => r.testFile === WB);
  };
  const s3w = runProbe3(true, 'skipped'), s3c = runProbe3(false, 'skipped');
  check('warm: after a predecessor whose afterAll never ran (its cached read wiped), the next file records NO footprint',
    Boolean(s3w?.noFootprint) && /never finished recording/.test(s3w?.noFootprint?.reason ?? ''), JSON.stringify(s3w).slice(0, 300));
  check('(baseline) isolated: the same sequence records a normal footprint (the guard is warm-only)', Boolean(s3c) && !s3c.noFootprint, JSON.stringify(s3c).slice(0, 300));
  const p3w = runProbe3(true, 'subprocess'), p3c = runProbe3(false, 'subprocess');
  check('warm: a later file carries an earlier file\'s subprocess (subprocess: true)', p3w?.subprocess === true, JSON.stringify(p3w?.subprocess));
  check('isolated (baseline): a later file that spawned nothing has subprocess: false', p3c?.subprocess === false, JSON.stringify(p3c?.subprocess));
}

// ADR 0980 P1 — Red Reader packets and escalate-only opinions. Every guarantee
// below is a reason the feature is safe to put in the gate: an opinion can only
// make a lane STRICTER, only for a MISS, only above the confidence floor, never by
// writing a triage row, and a person's later triage has the last word.
{
  const pause = () => new Promise((r) => setTimeout(r, 5)); // distinct ISO timestamps
  const RF = 'backend/typescript/test/red-miss.test.ts', NF = 'backend/typescript/test/red-plain.test.ts';
  const HR = tg.head();
  const host = (process.env.OPENWOP_TRACEGATE_HOST || os.hostname().split('.')[0] || 'host').replace(/[^A-Za-z0-9_-]/g, '_');
  const ml = path.join(ledger, `misses-${host}.tsv`);
  if (!fs.existsSync(ml)) fs.writeFileSync(ml, 'at\tlane\thead\tfile\treason\n');
  fs.appendFileSync(ml, [new Date().toISOString(), 'backend', HR.slice(0, 12), RF, 'green at x, nothing it depends on changed'].join('\t') + '\n');
  const missed = () => tg.entryBar('backend').missesTotal;
  const m0 = missed();
  await pause(); tg.triage({ lane: 'backend', file: RF, verdict: 'flake', head: HR.slice(0, 12) });
  check('red: the recheck FLAKE lifts the miss (baseline)', missed() === m0 - 1, `${m0} → ${missed()}`);
  // A red run dir as the gate leaves it: prediction, report, misses. The failing
  // files exist, as in a real gate: the packet resolves each one's real path, and
  // on macOS the temp dir sits behind /var → /private/var.
  w(RF, 'export {};\n'); w(NF, 'export {};\n');
  // A red run dir as the gate leaves it: prediction, report, misses.
  const rr = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-red-'));
  fs.writeFileSync(path.join(rr, 'predict.json'), JSON.stringify({ head: HR, mode: 'enforce', decisions: { [RF]: { run: false, audit: true, reason: 'green at x' }, [NF]: { run: true, reason: 'changed' } } }));
  fs.writeFileSync(path.join(rr, 'results.json'), JSON.stringify({ testResults: [RF, NF].map((file) => ({ name: path.join(repo, file), status: 'failed', message: '', assertionResults: [{ status: 'failed', fullName: `${file} case`, failureMessages: ['\x1b[31mExpected 1, received 2\x1b[0m'] }] })) }));
  fs.writeFileSync(path.join(rr, 'misses.txt'), `${RF}\n`);
  fs.writeFileSync(path.join(rr, 'rechecks.tsv'), `${RF}\tpassed\n`);
  const pk = await tg.redCmd('write', { lane: 'backend', run: rr, rechecks: path.join(rr, 'rechecks.tsv') });
  const pf = (f) => pk.failed.find((x) => x.file === f);
  check('red: a red run writes a packet naming each failing file', pk.failedCount === 2 && !!pf(RF) && !!pf(NF), JSON.stringify(pk.failed?.map((x) => x.file)));
  check('red: the packet marks the MISS, its recheck, and strips colour codes', pf(RF)?.miss === true && pf(RF)?.recheckAlone === 'passed' && pf(NF)?.miss === false && !/\x1b/.test(pf(RF)?.text ?? 'x'), JSON.stringify(pf(RF)));
  const triageRows = () => fs.readFileSync(path.join(ledger, `triage-${host}.tsv`), 'utf8').trim().split('\n').length;
  const tr0 = triageRows();
  const op = (o) => tg.redCmd('annotate', { verdict: 'real', escalate: 'true', confidence: '0.9', reasons: 'the Received diff is a wrong argument', ...o }, pk.id);
  await pause(); let rec = await op({ confidence: '0.5' });
  check('red: an opinion below the confidence floor escalates nothing', rec.escalated.length === 0 && missed() === m0 - 1);
  await pause(); rec = await op({ verdict: 'flake-suspect' });
  check('red: a non-`real` verdict escalates nothing, even with escalate true', rec.escalated.length === 0 && missed() === m0 - 1);
  await pause(); rec = await op({ escalate: 'false' });
  check('red: escalate false escalates nothing', rec.escalated.length === 0 && missed() === m0 - 1);
  await pause(); rec = await tg.redCmd('annotate', { verdict: 'real', escalate: 'true', confidence: '0.95', reasons: 'real failure' }, pk.id);
  check('red: an escalated `real` opinion raises only the MISS to HOLE, never the plain failure', JSON.stringify(rec.escalated) === JSON.stringify([RF]), JSON.stringify(rec.escalated));
  check('red: ...which re-suspends the lane (the stricter verdict wins)', missed() === m0, `${missed()} vs ${m0}`);
  check('red: an opinion never writes a triage row', triageRows() === tr0, `${tr0} → ${triageRows()}`);
  process.env.OPENWOP_TRACEGATE_RED_ESCALATE = 'off';
  check('red: OPENWOP_TRACEGATE_RED_ESCALATE=off ignores escalations', missed() === m0 - 1);
  delete process.env.OPENWOP_TRACEGATE_RED_ESCALATE;
  await pause(); tg.triage({ lane: 'backend', file: RF, verdict: 'flake', head: HR.slice(0, 12) });
  check("red: a person's LATER flake triage overrides the escalation", missed() === m0 - 1, `${missed()} vs ${m0 - 1}`);
  // The closed world lives in the vendored annotate (the CLI only ever passes known fields).
  const vred = await import('./vendor/tracegate-ci/src/red.mjs');
  let refused = false; try { vred.annotate({ id: pk.id, verdict: 'real', escalate: true, confidence: 0.9, reasons: 'x', triage: 'flake' }); } catch { refused = true; }
  check('red: an opinion with an unknown field (a smuggled "triage") is refused', refused);
  fs.rmSync(rr, { recursive: true, force: true });
  // The gate wires it: each lane passes its rc to tg_end (which keeps a red lane's
  // files from the background ingest's rm) and writes the packet on red.
  const ci = fs.readFileSync(path.join(path.dirname(fileURLToPathSafe()), 'ci.sh'), 'utf8');
  check('red: the gate keeps each red lane\'s files and writes its packet', ['be', 'fe'].every((l) => new RegExp(`tg_end "\\$${l}_rc"`).test(ci))
    // ADR 1237 P2: the backend red block may open with the warm/cold A/B call first.
    && /\{ [^}]*tg_recheck_reds backend [^}]*tg_red_packet backend;/.test(ci) && /\{ tg_recheck_reds frontend [^}]*tg_red_packet frontend;/.test(ci));
  check('red: the gate\'s re-check is the vendored solo re-check, before the packet', ci.includes('node "$TG" red recheck --lane "$ln" --run "$TG_RED_RUN" --dir "$dir"'));
}

// ── 2026-12-01 (tracegate-ci 720b219): solo re-check of EVERY red, classes, verdict ──
// A file that fails in the run and passes alone on a CONTENDED machine is `load`;
// one that fails alone too is `real`. All-load → do-not-bisect:load; any real →
// bisect; two sibling gates of one train (no PR in common) red on the same files →
// do-not-bisect:environment. Fake runner: OPENWOP_TRACEGATE_RECHECK_CMD (exit 0 =
// passes alone); fake machine: TRACEGATE_BROKER_SAMPLE_FILE.
{
  const LF = 'backend/typescript/test/red-load.test.ts', RLF = 'backend/typescript/test/red-real.test.ts';
  w(LF, 'export {};\n'); w(RLF, 'export {};\n');
  const HR = tg.head();
  const sample = path.join(os.tmpdir(), `tg-sample-${process.pid}.json`);
  fs.writeFileSync(sample, JSON.stringify({ cores: 10, load1: 31, loadPerCore: 3.1, freeMB: 500, pressure: 'warn', swapTotalMB: 4096, swapFreeMB: 100 }));
  process.env.TRACEGATE_BROKER_SAMPLE_FILE = sample;
  const calls = path.join(os.tmpdir(), `tg-recheck-calls-${process.pid}.log`);
  process.env.OPENWOP_TRACEGATE_RECHECK_CMD = `echo "$PWD $1" >> ${JSON.stringify(calls)}; case "$1" in *red-real*) exit 1;; *) exit 0;; esac`;
  const redRun = (files) => {
    const rr = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-red2-'));
    fs.writeFileSync(path.join(rr, 'predict.json'), JSON.stringify({ head: HR, mode: 'shadow', decisions: {} }));
    fs.writeFileSync(path.join(rr, 'results.json'), JSON.stringify({ testResults: files.map((file) => ({ name: path.join(repo, file), status: 'failed', message: '', assertionResults: [{ status: 'failed', fullName: `${file} case`, failureMessages: ['boom'] }] })) }));
    return rr;
  };
  const gate = async (files, train = null) => {
    for (const k of ['TRACEGATE_TRAIN_ID', 'TRACEGATE_TRAIN_PRS']) delete process.env[k];
    if (train) { process.env.TRACEGATE_TRAIN_ID = train.id; process.env.TRACEGATE_TRAIN_PRS = train.prs; }
    const rr = redRun(files);
    const solo = await tg.redCmd('recheck', { lane: 'backend', run: rr, dir: 'backend/typescript' });
    const pk = await tg.redCmd('write', { lane: 'backend', run: rr });
    fs.rmSync(rr, { recursive: true, force: true });
    return { solo, pk };
  };
  const cls = (pk, f) => pk.failed.find((x) => x.file === f)?.class;
  fs.rmSync(calls, { force: true });
  const a = await gate([LF, RLF]);
  check('red recheck: EVERY failing file is re-run alone, not only misses', Object.keys(a.solo.results).sort().join() === [LF, RLF].sort().join(), JSON.stringify(a.solo.results));
  const ran = fs.readFileSync(calls, 'utf8');
  check('red recheck: each re-run is the lane-relative file, in the lane dir', ran.includes('/backend/typescript test/red-load.test.ts') && ran.includes('/backend/typescript test/red-real.test.ts'), ran);
  check('red packet v2: the machine at failure and its contention are recorded', a.pk.machine?.pressure === 'warn' && a.pk.contention?.contended === true, JSON.stringify(a.pk.contention));
  check('red packet v2: passes alone under contention = load; fails alone = real', cls(a.pk, LF) === 'load' && cls(a.pk, RLF) === 'real', `${cls(a.pk, LF)} ${cls(a.pk, RLF)}`);
  {
    // ADR 1231: every solo verdict is quarantine evidence, written by the recheck itself.
    let qo = ''; try { qo = fs.readdirSync(path.join(ledger, 'quarantine')).filter((f) => f.startsWith('outcomes-')).map((f) => fs.readFileSync(path.join(ledger, 'quarantine', f), 'utf8')).join(''); } catch { /* none */ }
    check('red recheck → quarantine: passed alone = flaky, failed alone = real', new RegExp(`\\t${LF.replace(/[.]/g, '\\.')}\\t[0-9a-f]{12}\\tflaky\\t`).test(qo) && new RegExp(`\\t${RLF.replace(/[.]/g, '\\.')}\\t[0-9a-f]{12}\\treal\\t`).test(qo), qo);
  }
  {
    // ADR 1231: a MISS that FAILS alone is triaged `hole` by the recheck (it suspends at once).
    // As in a gate: report() logged the miss before the re-check runs.
    const hml = path.join(ledger, 'misses-zz-hole.tsv');
    fs.writeFileSync(hml, 'at\tlane\thead\tfile\treason\n' + [new Date().toISOString(), 'backend', HR.slice(0, 12), RLF, 'x'].join('\t') + '\n');
    const rr = redRun([RLF]); fs.writeFileSync(path.join(rr, 'misses.txt'), `${RLF}\n`);
    await tg.redCmd('recheck', { lane: 'backend', run: rr, dir: 'backend/typescript' });
    fs.rmSync(rr, { recursive: true, force: true });
    const tri = fs.readdirSync(ledger).filter((f) => f.startsWith('triage-')).map((f) => fs.readFileSync(path.join(ledger, f), 'utf8')).join('');
    check('red recheck: a MISS that fails alone is triaged HOLE', tri.split('\n').some((l) => l.includes(`\t${RLF}\t${HR.slice(0, 12)}\thole`)), tri);
    check('...and that HOLE suspends the lane (ADR 1231)', tg.entryBar('backend').holes >= 1 && tg.entryBar('backend').recentMiss === true, JSON.stringify(tg.entryBar('backend')));
    fs.rmSync(hml);
  }
  {
    // ADR 1237 P1: a P1 would-be miss gets the same alone re-run and auto-triage.
    const P1F = 'backend/typescript/test/red-p1-load.test.ts', P1R = 'backend/typescript/test/red-real-p1.test.ts';
    w(P1F, 'export {};\n'); w(P1R, 'export {};\n');
    const pml = path.join(ledger, 'p1-misses-zz.tsv');
    fs.writeFileSync(pml, 'at\tlane\thead\tfile\treason\n' + [P1F, P1R].map((f) => [new Date().toISOString(), 'backend', HR.slice(0, 12), f, 'x'].join('\t')).join('\n') + '\n');
    const rr = redRun([P1F, P1R]); fs.writeFileSync(path.join(rr, 'p1-misses.txt'), `${P1F}\n${P1R}\n`);
    await tg.redCmd('recheck', { lane: 'backend', run: rr, dir: 'backend/typescript' });
    fs.rmSync(rr, { recursive: true, force: true });
    const tri = fs.readdirSync(ledger).filter((f) => f.startsWith('triage-')).map((f) => fs.readFileSync(path.join(ledger, f), 'utf8')).join('');
    check('red recheck: a P1 would-be miss that PASSES alone is auto-triaged flake', tri.split('\n').some((l) => l.includes(`\t${P1F}\t${HR.slice(0, 12)}\tflake`)), tri);
    check('red recheck: a P1 would-be miss that FAILS alone is triaged hole, which suspends P1', tri.split('\n').some((l) => l.includes(`\t${P1R}\t${HR.slice(0, 12)}\thole`)) && tg.entryBar('backend', 'p1').holes >= 1, JSON.stringify(tg.entryBar('backend', 'p1')));
    fs.rmSync(pml);
  }
  let v = await tg.redCmd('verdict', {}, a.pk.id);
  check('red verdict: a real file → bisect', v.verdict === 'bisect' && v.red === true, JSON.stringify(v));
  const b = await gate([LF]);
  v = await tg.redCmd('verdict', {}, b.pk.id);
  check('red verdict: every failing file is load → do-not-bisect:load', v.verdict === 'do-not-bisect:load' && v.red === true, JSON.stringify(v));
  fs.writeFileSync(sample, JSON.stringify({ cores: 10, load1: 1, loadPerCore: 0.1, freeMB: 9000, pressure: 'normal', swapTotalMB: 4096, swapFreeMB: 100 }));
  const c = await gate([LF]);
  v = await tg.redCmd('verdict', {}, c.pk.id);
  check('red verdict: passes alone on a QUIET machine → bisect + escalate, never load', cls(c.pk, LF) === 'unexplained-pass-alone' && v.verdict === 'bisect' && v.escalate === true, JSON.stringify(v));
  const T = `train-selftest-${process.pid}`;
  const s1 = await gate([RLF], { id: T, prs: '11,12' });
  v = await tg.redCmd('verdict', { head: HR, train: T, json: true });
  check('red verdict --head --train: one red sub-gate of a real file → bisect', v.verdict === 'bisect', JSON.stringify(v));
  const s2 = await gate([RLF], { id: T, prs: '13,14' });
  v = await tg.redCmd('verdict', {}, s2.pk.id);
  check('red verdict: a SIBLING sub-gate (no PR in common) red on the same files → do-not-bisect:environment', v.verdict === 'do-not-bisect:environment' && v.siblings.includes(s1.pk.id), JSON.stringify(v));
  const s3 = await gate([RLF], { id: T, prs: '12,13' }); // shares a PR with BOTH earlier gates
  v = await tg.redCmd('verdict', {}, s3.pk.id);
  check('red verdict: ...but not when the two share a PR', v.verdict === 'bisect', JSON.stringify(v));
  // tracegate-ci 0.12.0 (#43): a file is base-red only when the base fails the SAME
  // set of test cases. One shared case is not enough: a date bomb on the base failing
  // case X must not hide a PR that broke case Y in the same file.
  const { baseRedOf } = await import(new URL('./vendor/tracegate-ci/src/red.mjs', import.meta.url).href);
  const fr = (cases, baseResult, baseCases) => ({ class: 'real', cases, base: { result: baseResult, cases: baseCases } });
  check('red base-red: the same failing cases at the base → base-red', baseRedOf(fr(['x'], 'failed', ['x'])) === true);
  check('red base-red: the base fails X, the train fails X and Y → NOT base-red (Y is the PR\'s)', baseRedOf(fr(['x', 'y'], 'failed', ['x'])) === false);
  check('red base-red: the base fails X and Z, the train only X → NOT base-red', baseRedOf(fr(['x'], 'failed', ['x', 'z'])) === false);
  check('red base-red: a base that passed, or a file that is not real → NOT base-red', baseRedOf(fr(['x'], 'passed', ['x'])) === false && baseRedOf({ ...fr(['x'], 'failed', ['x']), class: 'load' }) === false);
  process.env.TRACEGATE_RED_RECHECK = 'off';
  fs.rmSync(calls, { force: true });
  const d = await gate([LF]);
  check('red recheck: TRACEGATE_RED_RECHECK=off re-runs misses only (none here) → unchecked', Object.keys(d.solo.results).length === 0 && !fs.existsSync(calls) && cls(d.pk, LF) === 'unchecked', JSON.stringify(d.solo));
  for (const k of ['TRACEGATE_RED_RECHECK', 'TRACEGATE_BROKER_SAMPLE_FILE', 'OPENWOP_TRACEGATE_RECHECK_CMD', 'TRACEGATE_TRAIN_ID', 'TRACEGATE_TRAIN_PRS']) delete process.env[k];
  fs.rmSync(sample, { force: true }); fs.rmSync(calls, { force: true });
}

// ── ADR 1028 P1: the package's keyedExtract for i18n tables ─────────────────
{
  const ex = path.join(path.dirname(fileURLToPathSafe()), 'tracegate-package-i18n-extract.mjs');
  const run1 = (src) => { try { return { out: JSON.parse(execFileSync(process.execPath, [ex], { input: src, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] })) }; } catch (e) { return { code: e.status }; } };
  const ok = run1("export const messages = { title: 'Hi', nested: { label: 'L', n: 2 }, list: ['a', 'b'] } as const;\n");
  check('package keyedExtract: a table prints NESTED, as i18next reads it', JSON.stringify(ok.out) === JSON.stringify({ title: 's:Hi', nested: { label: 's:L', n: 'l:2' }, list: 'a:["a","b"]' }), JSON.stringify(ok));
  const spread = run1("const base = { a: 'x' };\nexport const messages = { ...base, b: 'y' };\n");
  check('package keyedExtract: a table it cannot fully read exits non-zero (a change, never a skip)', spread.code === 1, JSON.stringify(spread));
  const cfg = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPathSafe()), 'tracegate-package.config.json'), 'utf8'));
  check('package keyedExtract: the frontend lane of the package config names it', cfg.lanes.frontend.keyedExtract === 'node scripts/tracegate-package-i18n-extract.mjs');
}

// ── ADR 1237 P3: proofs that travel ─────────────────────────────────────────
// A FOREIGN repository (no commit in common, same file contents: an adopter, or a
// tree the other Mac built) imports this ledger's footprints from a store and
// reuses them by content. Run in a child process: ROOT and LEDGER are fixed at
// module load. Every safety rule the import touches has a row that fails when it
// is removed: age, future dating, tombstones, missing proof, and the content rule
// itself (an edit to an executed function must still RUN over there).
{
  g('checkout', '-q', '--detach', C1);
  fs.rmSync(path.join(ledger, 'tomb'), { recursive: true, force: true });
  recordAt(execAt(base));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-store-'));
  execFileSync(process.execPath, [path.join(path.dirname(fileURLToPathSafe()), 'tracegate.mjs'), 'export', '--to', store], { env: { ...process.env }, stdio: 'ignore' });
  const exported = fs.readdirSync(path.join(store, 'fp', 'backend'), { recursive: true }).filter((f) => String(f).endsWith('.json.gz'));
  check('P3 export: a recent footprint with a content proof reaches the store, with STORE.json', exported.length >= 1 && fs.existsSync(path.join(store, 'STORE.json')), String(exported.length));
  const modsOut = fs.existsSync(path.join(store, 'mods')) ? fs.readdirSync(path.join(store, 'mods'), { recursive: true }).filter((f) => String(f).endsWith('.json.gz')) : [];
  check('P3 export: the owner digests of the source modules it loaded go with it', modsOut.length >= 2, String(modsOut.length));

  // The foreign repo: the same files, written fresh, one unrelated commit.
  const repo2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-foreign-'));
  const ledger2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-ledger2-'));
  const g2 = (...a) => execFileSync('git', ['-C', repo2, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  for (const f of g('ls-files').trim().split('\n')) { fs.mkdirSync(path.dirname(path.join(repo2, f)), { recursive: true }); fs.copyFileSync(path.join(repo, f), path.join(repo2, f)); }
  fs.writeFileSync(path.join(repo2, 'ADOPTER.md'), 'an adopter-only file nothing reads\n');
  g2('init', '-q'); g2('add', '-A'); g2('-c', 'user.email=a@a', '-c', 'user.name=a', 'commit', '-qm', 'adopter');
  const foreign = (script) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    const tg = await import(${JSON.stringify(new URL('./tracegate.mjs', import.meta.url).href)});
    const log = console.log; console.log = () => {};
    const out = await (async () => { ${script} })();
    log(JSON.stringify(out));`], { env: { ...process.env, OPENWOP_TRACEGATE_ROOT: repo2, OPENWOP_TRACEGATE_LEDGER: ledger2 }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n').pop());
  const imp = foreign(`return tg.importStore({ from: ${JSON.stringify(store)}, origin: 'upstream' });`);
  check('P3 import: the foreign ledger takes the footprint', imp.taken >= 1, JSON.stringify(imp));
  const d0 = foreign(`return tg.decide(${JSON.stringify(TEST)}, tg.head(), process.version, tg.lockHash());`);
  check('P3 SKIP in a foreign repo (commit unavailable there): reused by CONTENT proof, origin named', !d0.run && d0.byContent === true && d0.origin === 'upstream', JSON.stringify(d0));
  // An edit to a function the test ran, made in the foreign repo, must RUN there.
  fs.writeFileSync(path.join(repo2, SRC), base.replace('TABLE.length + helper()', 'TABLE.length + helper() + 9'));
  g2('add', '-A'); g2('-c', 'user.email=a@a', '-c', 'user.name=a', 'commit', '-qm', 'adopter edit');
  const d1 = foreign(`return tg.decide(${JSON.stringify(TEST)}, tg.head(), process.version, tg.lockHash());`);
  check('P3 RUN  in a foreign repo after an edit to an executed function', d1.run && /executed function foo/.test(d1.reason), JSON.stringify(d1));
  // An edit the test cannot see (a function it never ran) is still reused there.
  fs.writeFileSync(path.join(repo2, SRC), base.replace('return 42;', 'return 44;'));
  g2('add', '-A'); g2('-c', 'user.email=a@a', '-c', 'user.name=a', 'commit', '-qm', 'adopter cold edit');
  const d2 = foreign(`return tg.decide(${JSON.stringify(TEST)}, tg.head(), process.version, tg.lockHash());`);
  check('P3 SKIP in a foreign repo after an edit to a function the test never ran', !d2.run && d2.byContent === true, JSON.stringify(d2));
  // Review of #6688: the CURRENT tree's owner digests are computed here, never read
  // from mods/ (which import and sync fill). A planted digest claiming the edited
  // module is unchanged must not make an edit to an executed function skip.
  {
    const was = g2('rev-parse', 'HEAD').trim();
    fs.writeFileSync(path.join(repo2, SRC), base.replace('TABLE.length + helper()', 'TABLE.length + helper() + 9'));
    g2('add', '-A'); g2('-c', 'user.email=a@a', '-c', 'user.name=a', 'commit', '-qm', 'poison');
    const oidNow = g2('rev-parse', `HEAD:${SRC}`).trim();
    const oidThen = execFileSync('git', ['hash-object', '--stdin'], { input: base, encoding: 'utf8' }).trim();
    const mp = (oid) => path.join(ledger2, 'mods', 'v2', oid.slice(0, 2), `${oid}.ts.json.gz`);
    fs.mkdirSync(path.dirname(mp(oidNow)), { recursive: true });
    fs.copyFileSync(mp(oidThen), mp(oidNow));
    const dp = foreign(`return tg.decide(${JSON.stringify(TEST)}, tg.head(), process.version, tg.lockHash());`);
    check('P3 RUN  after an executed-function edit even when mods/ holds a planted digest for the new content', dp.run && /executed function foo/.test(dp.reason), JSON.stringify(dp));
    g2('checkout', '-q', was);
  }
  // P3b: a lockfile that differs only in packages the test cannot reach (the
  // adopter case: every shared package identical, a few of its own): reused.
  fs.writeFileSync(path.join(repo2, 'backend/typescript/package-lock.json'), LOCK({ extra: { 'node_modules/adopter-only': { version: '3.0.0' } } }));
  g2('add', '-A'); g2('-c', 'user.email=a@a', '-c', 'user.name=a', 'commit', '-qm', 'adopter lock');
  const d3 = foreign(`return tg.decide(${JSON.stringify(TEST)}, tg.head(), process.version, tg.lockHash());`);
  check('P3b SKIP in a foreign repo whose lockfile differs only in packages the test cannot reach', !d3.run && d3.byContent === true, JSON.stringify(d3));
  // A reachable package differs there: never reused.
  fs.writeFileSync(path.join(repo2, 'backend/typescript/package-lock.json'), LOCK({ vite: '5.9.9' }));
  g2('add', '-A'); g2('-c', 'user.email=a@a', '-c', 'user.name=a', 'commit', '-qm', 'adopter lock 2');
  const d3b = foreign(`return tg.decide(${JSON.stringify(TEST)}, tg.head(), process.version, tg.lockHash());`);
  check('P3b RUN  in a foreign repo where a package the test can reach differs', d3b.run && /package key/.test(d3b.reason), JSON.stringify(d3b));
  g2('checkout', '-q', 'HEAD~2');

  // Tombstones: a red HERE, exported, beats the older green over THERE — and a
  // re-import of that older green (from any store) is refused.
  const fpRoot = path.join(store, 'fp', 'backend');
  const fr = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-run-'));
  tg.select({ lane: 'backend', run: fr, mode: 'shadow' });
  fs.writeFileSync(path.join(fr, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(repo, TEST), status: 'failed', startTime: 0, endTime: 5, assertionResults: [] }] }));
  tg.report({ lane: 'backend', run: fr });
  fs.rmSync(fr, { recursive: true, force: true });
  check('P3 a failed file is tombstoned in this ledger', fs.existsSync(path.join(ledger, 'tomb', 'backend')));
  execFileSync(process.execPath, [path.join(path.dirname(fileURLToPathSafe()), 'tracegate.mjs'), 'export', '--to', store], { env: { ...process.env }, stdio: 'ignore' });
  const imp2 = foreign(`return tg.importStore({ from: ${JSON.stringify(store)} });`);
  const d4 = foreign(`return tg.decide(${JSON.stringify(TEST)}, tg.head(), process.version, tg.lockHash());`);
  check('P3 RUN  over there once our red\'s tombstone arrives (the imported older green is dead)', imp2.tombs >= 1 && d4.run && d4.reason === 'no footprint', JSON.stringify({ imp2, d4 }));
  // `sync` (the rsync exchange) is a union of fp/: it brings the older green back
  // from a peer that still has it. The tombstone, which travels too, keeps it dead.
  tg.sync({ remote: store });
  const back = fs.readdirSync(path.join(ledger, 'fp', 'backend'), { recursive: true }).map(String).filter((f) => f.endsWith('.json.gz')).length;
  const d5 = tg.decide(TEST, tg.head(), process.version, tg.lockHash());
  check('P3 RUN  after a sync brings an older green back from a peer (the tombstone outlives it)', back >= 1 && d5.run && d5.reason === 'no footprint', JSON.stringify({ back, d5 }));
  // ...and a tombstone recorded only on the PEER reaches us by sync: with no local
  // tombstone and no local footprint, the peer's older green must not come back alive.
  {
    const peerT = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-peer-tomb-'));
    fs.cpSync(store, peerT, { recursive: true });
    fs.rmSync(path.join(ledger, 'tomb'), { recursive: true, force: true });
    fs.rmSync(path.join(ledger, 'fp', 'backend'), { recursive: true, force: true });
    tg.sync({ remote: peerT });
    const d6 = tg.decide(TEST, tg.head(), process.version, tg.lockHash());
    check('P3 RUN  after a sync from a peer that holds both an older green and a newer tombstone', d6.run && d6.reason === 'no footprint', JSON.stringify(d6));
    fs.rmSync(peerT, { recursive: true, force: true });
  }
  // The content rule keeps the age limit: an imported footprint that has since aged runs.
  {
    const ages = foreign(`
      const fs = await import('node:fs'); const path = await import('node:path'); const zlib = await import('node:zlib');
      const root = path.join(${JSON.stringify(ledger2)}, 'fp', 'backend');
      const files = fs.readdirSync(root, { recursive: true }).map(String).filter((f) => f.endsWith('.json.gz'));
      fs.rmSync(path.join(${JSON.stringify(ledger2)}, 'tomb'), { recursive: true, force: true });
      for (const f of files) { const p = path.join(root, f); const o = JSON.parse(zlib.gunzipSync(fs.readFileSync(p)).toString()); o.recordedAt = new Date(Date.now() - ${(1 + 72) * 3_600_000} - 60_000).toISOString(); fs.writeFileSync(p, zlib.gzipSync(JSON.stringify(o))); }
      return { n: files.length, d: tg.decide(${JSON.stringify(TEST)}, tg.head(), process.version, tg.lockHash()),
        dc: tg.decide(${JSON.stringify(TEST)}, tg.head(), process.version, tg.lockHash(), 'backend', { rule: 'content' }) };`);
    // decide() meets the age limit before it asks for the commit; the content rule
    // must hold it on its own too (rule: 'content'), as a future caller may skip the diff.
    check(`P3 RUN  in a foreign repo once the imported footprint is older than ${tg.MAX_AGE_HOURS} h (both rules)`, ages.n >= 1 && ages.d.run && /older than/.test(ages.d.reason) && ages.dc.run && /older than/.test(ages.dc.reason), JSON.stringify(ages));
  }
  // A fresh ledger importing the same store again refuses that green outright.
  const ledger3 = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-ledger3-'));
  const imp3 = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    const tg = await import(${JSON.stringify(new URL('./tracegate.mjs', import.meta.url).href)});
    console.log = () => {}; const r = tg.importStore({ from: ${JSON.stringify(store)} });
    process.stdout.write(JSON.stringify({ ...r, d: tg.decide(${JSON.stringify(TEST)}, tg.head(), process.version, tg.lockHash()) }));`],
  { env: { ...process.env, OPENWOP_TRACEGATE_ROOT: repo2, OPENWOP_TRACEGATE_LEDGER: ledger3 }, encoding: 'utf8' }));
  check('P3 import refuses a footprint older than a tombstone in the same store', imp3.refused.tomb >= 1 && imp3.d.run && imp3.d.reason === 'no footprint', JSON.stringify(imp3));

  // Age and clock: a store footprint past the age limit, or dated in the future, is refused.
  const one = fs.readdirSync(fpRoot, { recursive: true }).map(String).find((f) => f.endsWith('.json.gz'));
  const zz2 = await import('node:zlib');
  const raw0 = JSON.parse(zz2.gunzipSync(fs.readFileSync(path.join(fpRoot, one))).toString());
  const store2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-store2-'));
  fs.cpSync(store, store2, { recursive: true });
  fs.rmSync(path.join(store2, 'tomb'), { recursive: true, force: true });
  const put = (rec, name) => fs.writeFileSync(path.join(store2, 'fp', 'backend', path.dirname(one), name), zz2.gzipSync(JSON.stringify(rec)));
  fs.rmSync(path.join(store2, 'fp', 'backend', one));
  put({ ...raw0, recordedAt: new Date(Date.now() - (tg.MAX_AGE_HOURS + 1) * 3_600_000).toISOString() }, 'aaaa.json.gz');
  put({ ...raw0, recordedAt: new Date(Date.now() + 3_600_000).toISOString() }, 'bbbb.json.gz');
  const { proof: _drop, ...noProof } = raw0; void _drop;
  put({ ...noProof, recordedAt: new Date().toISOString() }, 'cccc.json.gz');
  const ledger4 = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-ledger4-'));
  const imp4 = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    const tg = await import(${JSON.stringify(new URL('./tracegate.mjs', import.meta.url).href)});
    console.log = () => {}; process.stdout.write(JSON.stringify(tg.importStore({ from: ${JSON.stringify(store2)} })));`],
  { env: { ...process.env, OPENWOP_TRACEGATE_ROOT: repo2, OPENWOP_TRACEGATE_LEDGER: ledger4 }, encoding: 'utf8' }));
  check(`P3 import refuses a footprint older than ${tg.MAX_AGE_HOURS} h`, imp4.refused.age === 1, JSON.stringify(imp4));
  check('P3 import refuses a footprint dated in the future (another machine\'s clock)', imp4.refused.future === 1, JSON.stringify(imp4));
  check('P3 import refuses a footprint without a content proof', imp4.refused.proof === 1, JSON.stringify(imp4));

  // Review of #6688: owner digests from a store built by another model version are
  // refused, so a loaded module that differs runs instead of being compared.
  {
    const store3 = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-store3-'));
    fs.cpSync(store, store3, { recursive: true });
    fs.rmSync(path.join(store3, 'tomb'), { recursive: true, force: true });
    const meta = JSON.parse(fs.readFileSync(path.join(store3, 'STORE.json'), 'utf8'));
    // A store whose manifest lists what it holds (an earlier row synced extra
    // footprints into \`store\` behind its manifest's back).
    const files3 = {};
    for (const f of fs.readdirSync(path.join(store3, 'fp'), { recursive: true }).map(String).filter((x) => x.endsWith('.json.gz'))) {
      files3[path.join('fp', f)] = (await import('node:crypto')).createHash('sha256').update(fs.readFileSync(path.join(store3, 'fp', f))).digest('hex');
    }
    fs.writeFileSync(path.join(store3, 'STORE.json'), JSON.stringify({ ...meta, modsVersion: meta.modsVersion - 1, files: files3 }));
    const ledger5 = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-ledger5-'));
    const r5 = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
      const tg = await import(${JSON.stringify(new URL('./tracegate.mjs', import.meta.url).href)});
      console.log = () => {}; const imp = tg.importStore({ from: ${JSON.stringify(store3)} });
      const d = tg.decide(${JSON.stringify(TEST)}, tg.head(), process.version, tg.lockHash());
      process.stdout.write(JSON.stringify({ imp, d }));`],
    { env: { ...process.env, OPENWOP_TRACEGATE_ROOT: repo2, OPENWOP_TRACEGATE_LEDGER: ledger5 }, encoding: 'utf8' }));
    check('P3 import refuses owner digests from a store of another modsVersion; a differing loaded module then RUNs', r5.imp.taken >= 1 && r5.imp.refused.mods >= 1 && r5.d.run && /no owner digests/.test(r5.d.reason), JSON.stringify(r5));
  }
  // Review of #6688: a PASSING file whose coverage did not settle (#6063) loses only
  // this ledger's footprints; it must not tombstone everyone's older greens. A
  // failing one is a red and is tombstoned.
  {
    const tombs = () => { try { return fs.readdirSync(path.join(ledger, 'tomb', 'backend'), { recursive: true }).filter((f) => String(f).endsWith('.json')).length; } catch { return 0; } };
    const nf = (status) => {
      const r = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-run-'));
      fs.mkdirSync(path.join(r, 'raw'));
      fs.writeFileSync(path.join(r, 'raw', 'x.json'), JSON.stringify({ v: 1, subprocess: false, testFile: TEST, node: process.version, noFootprint: { reason: 'coverage did not settle' } }));
      fs.writeFileSync(path.join(r, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(repo, TEST), status, startTime: 0, endTime: 10, assertionResults: [] }] }));
      tg.ingest({ run: r });
    };
    const t0 = tombs(); nf('passed'); const t1 = tombs(); nf('failed'); const t2 = tombs();
    check('P3 a passing file with no footprint writes no tombstone; a failing one does', t1 === t0 && t2 === t1 + 1, JSON.stringify({ t0, t1, t2 }));
  }
  // The gs:// path stages through a local directory and rsyncs with gcloud; a stub
  // gcloud proves the command shape without touching a bucket.
  const stub = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-gcloud-'));
  const calls = path.join(stub, 'calls');
  fs.writeFileSync(path.join(stub, 'gcloud'), `#!/bin/sh\necho "$@" >> ${JSON.stringify(calls)}\n`, { mode: 0o755 });
  execFileSync(process.execPath, [path.join(path.dirname(fileURLToPathSafe()), 'tracegate.mjs'), 'export', '--to', 'gs://example-proofs/openwop-app'], { env: { ...process.env, OPENWOP_TRACEGATE_GCLOUD: path.join(stub, 'gcloud') }, stdio: 'ignore' });
  const callText = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '';
  check('P3 export to gs:// stages locally, then `gcloud storage rsync -r <staging> gs://…` (never --delete)', /^storage rsync -r \S+ gs:\/\/example-proofs\/openwop-app$/m.test(callText) && !/delete/.test(callText), callText);
  // ── ADR 1237, the remote prover: proofs between machines through a bucket prefix ──
  // A FAKE gcloud maps gs://<bucket>/<path> onto a local directory, so the real
  // publish/fetch code runs end to end: ls, cp, rsync -r, auth print-access-token.
  // FAKE_GS_UNAUTH=1 fails auth; FAKE_GS_FAIL_AFTER=N makes an rsync copy N files
  // and then fail (a transfer that stops part-way).
  {
    const gsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-fakegs-'));
    const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-fakegcloud-'));
    const gsLog = path.join(fakeDir, 'calls');
    const fake = path.join(fakeDir, 'gcloud');
    fs.writeFileSync(fake, `#!${process.execPath}
const fs = require('fs'), path = require('path');
const ROOT = ${JSON.stringify(gsRoot)};
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(gsLog)}, a.join(' ') + '\\n');
const loc = (u) => u.startsWith('gs://') ? path.join(ROOT, u.slice(5)) : u;
const walk = (d) => fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }).map(String).filter((f) => fs.statSync(path.join(d, f)).isFile()) : [];
if (a[0] === 'auth') { if (process.env.FAKE_GS_UNAUTH === '1') { console.error('ERROR: no credentialed accounts'); process.exit(1); } console.log('tok'); process.exit(0); }
if (a[1] === 'ls') { const d = loc(a[2]); if (!fs.existsSync(d)) { console.error('not found'); process.exit(1); } for (const n of fs.readdirSync(d)) console.log(a[2].replace(/\\/?$/, '/') + n + '/'); process.exit(0); }
if (a[1] === 'cp') { const s = loc(a[2]), t = loc(a[3]); if (!fs.existsSync(s)) { console.error('No URLs matched'); process.exit(1); } fs.mkdirSync(path.dirname(t), { recursive: true }); fs.copyFileSync(s, t); process.exit(0); }
if (a[1] === 'rsync') { const s = loc(a[3]), t = loc(a[4]); let n = 0; const max = process.env.FAKE_GS_FAIL_AFTER === undefined ? Infinity : Number(process.env.FAKE_GS_FAIL_AFTER);
  for (const f of walk(s).sort()) { if (n >= max) { console.error('connection reset'); process.exit(1); } fs.mkdirSync(path.dirname(path.join(t, f)), { recursive: true }); fs.copyFileSync(path.join(s, f), path.join(t, f)); n++; } process.exit(0); }
console.error('fake gcloud: unknown ' + a.join(' ')); process.exit(2);
`, { mode: 0o755 });
    const STORE_URI = 'gs://bkt/tracegate-proofs';
    const host = (h, root, led, script, env = {}) => {
      let out; try {
        out = execFileSync(process.execPath, ['--input-type=module', '-e', `
          const tg = await import(${JSON.stringify(new URL('./tracegate.mjs', import.meta.url).href)});
          const log = console.log; console.log = () => {};
          const out = await (async () => { ${script} })();
          log(JSON.stringify(out));`], { env: { ...process.env, OPENWOP_TRACEGATE_ROOT: root, OPENWOP_TRACEGATE_LEDGER: led, OPENWOP_TRACEGATE_HOST: h, OPENWOP_TRACEGATE_GCLOUD: fake, OPENWOP_TRACEGATE_PROOF_STORE: STORE_URI, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) { return { error: String(e.stderr || e.message) }; }
      return JSON.parse(out.trim().split('\n').pop());
    };
    const calls = () => (fs.existsSync(gsLog) ? fs.readFileSync(gsLog, 'utf8') : '');
    const pro4 = path.join(gsRoot, 'bkt', 'tracegate-proofs', 'pro4');

    // The prover's ledger: this test's ledger with one fresh green footprint (at C1).
    g('checkout', '-q', '--detach', C1);
    fs.rmSync(path.join(ledger, 'tomb'), { recursive: true, force: true });
    recordAt(execAt(base));

    fs.writeFileSync(gsLog, '');
    const l0 = host('pro4', repo, ledger, 'return tg.remotePublish();');
    check('remote: role local (the default) publishes nothing and calls no gcloud', l0.skipped === 'role' && calls() === '', JSON.stringify(l0) + calls());

    const p1 = host('pro4', repo, ledger, 'return tg.remotePublish();', { OPENWOP_DAEMON_ROLE: 'prover' });
    const man = fs.existsSync(path.join(pro4, 'STORE.json')) ? JSON.parse(fs.readFileSync(path.join(pro4, 'STORE.json'), 'utf8')) : null;
    const order = calls().split('\n').filter((l) => /storage (rsync|cp)/.test(l));
    check('remote: a prover publishes to <store>/<host>/ with a manifest listing each footprint and its sha256',
      p1.published >= 1 && man?.host === 'pro4' && Object.keys(man.files).length >= 1 && Object.values(man.files).every((h) => /^[0-9a-f]{64}$/.test(h)), JSON.stringify({ p1, man }));
    check('remote: the manifest is written LAST (content rsync, then cp STORE.json)',
      order.length === 2 && /^storage rsync -r \S+ gs:\/\/bkt\/tracegate-proofs\/pro4$/.test(order[0]) && /^storage cp \S+ gs:\/\/bkt\/tracegate-proofs\/pro4\/STORE\.json$/.test(order[1]), order.join(' | '));

    fs.writeFileSync(path.join(repo, '.nvmrc'), '99\n');
    fs.writeFileSync(gsLog, '');
    const pn = host('pro4', repo, ledger, 'return tg.remotePublish();', { OPENWOP_DAEMON_ROLE: 'prover' });
    fs.rmSync(path.join(repo, '.nvmrc'));
    check('remote: a prover whose node does not match .nvmrc refuses to publish (and calls no gcloud)', pn.refused === 'node' && calls() === '', JSON.stringify(pn) + calls());

    const pu = host('pro4', repo, ledger, 'return tg.remotePublish();', { OPENWOP_DAEMON_ROLE: 'prover', FAKE_GS_UNAUTH: '1' });
    const fu = host('pro48', repo2, fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-ledgerR-')), 'return tg.remoteFetch();', { OPENWOP_DAEMON_ROLE: 'consumer', FAKE_GS_UNAUTH: '1' });
    check('remote: unauthenticated gcloud fails OPEN (publish and fetch skip, no throw)', pu.skipped === 'auth' && fu.skipped === 'auth', JSON.stringify({ pu, fu }));

    // The consumer: a foreign repo (repo2, same content, no shared commit) with a fresh ledger.
    g2('checkout', '-q', '--detach', g2('rev-list', '--max-parents=0', 'HEAD').trim());
    // Its own prefix exists too (it is also a prover): it must never import itself.
    fs.mkdirSync(path.join(gsRoot, 'bkt', 'tracegate-proofs', 'pro48', 'fp'), { recursive: true });
    fs.writeFileSync(path.join(gsRoot, 'bkt', 'tracegate-proofs', 'pro48', 'STORE.json'), JSON.stringify({ format: 1, files: {} }));
    const ledR = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-ledgerR-'));
    const f1 = host('pro48', repo2, ledR, `const f = tg.remoteFetch();
      const d = tg.decide(${JSON.stringify(TEST)}, tg.head(), process.version, tg.lockHash());
      return { f, d };`, { OPENWOP_DAEMON_ROLE: 'consumer' });
    check('remote: a consumer imports every OTHER host\'s manifest set, never its own prefix',
      f1.f?.taken >= 1 && Object.keys(f1.f.hosts).join() === 'pro4', JSON.stringify(f1.f));
    check('remote: an imported verdict is reused there by content proof, its origin host named',
      f1.d && !f1.d.run && f1.d.byContent === true && f1.d.origin === 'pro4', JSON.stringify(f1.d));

    // ── The os and cpu (review of #6695): native bindings are in no footprint, so a
    // verdict holds only on the platform-arch it was proven on, in BOTH rules.
    const zzP = await import('node:zlib');
    const fpsIn = (led) => fs.readdirSync(path.join(led, 'fp'), { recursive: true }).map(String).filter((f) => f.endsWith('.json.gz')).map((f) => path.join(led, 'fp', f));
    const editFps = (led, fn) => { const saved = []; for (const p of fpsIn(led)) { const b = fs.readFileSync(p); saved.push([p, b]); fs.writeFileSync(p, zzP.gzipSync(JSON.stringify(fn(JSON.parse(zzP.gunzipSync(b).toString()))))); } return () => { for (const [p, b] of saved) fs.writeFileSync(p, b); }; };
    const other = process.platform === 'linux' ? 'darwin' : 'linux';
    const bothRules = `return { d: tg.decide(${JSON.stringify(TEST)}, tg.head(), process.version, tg.lockHash()), dc: tg.decide(${JSON.stringify(TEST)}, tg.head(), process.version, tg.lockHash(), 'backend', { rule: 'content' }) };`;
    const ingested = fpsIn(ledR).map((p) => JSON.parse(zzP.gunzipSync(fs.readFileSync(p)).toString()));
    check('platform: ingest records platform and arch on every footprint', ingested.length > 0 && ingested.every((x) => x.platform === process.platform && x.arch === process.arch), JSON.stringify(ingested.map((x) => [x.platform, x.arch])));
    let undo = editFps(ledR, (x) => ({ ...x, platform: other }));
    const pOs = host('pro48', repo2, ledR, bothRules);
    undo();
    check('platform: an imported verdict from another OS RUNs (content rule, a foreign repo)', pOs.dc.run && /platform/.test(pOs.dc.reason) && pOs.d.run, JSON.stringify(pOs));
    undo = editFps(ledR, (x) => ({ ...x, arch: x.arch === 'arm64' ? 'x64' : 'arm64' }));
    const pArch = host('pro48', repo2, ledR, bothRules);
    undo();
    check('platform: an imported verdict from another cpu arch RUNs', pArch.dc.run && /platform/.test(pArch.dc.reason), JSON.stringify(pArch));
    undo = editFps(ledR, (x) => { const { platform, arch, ...rest } = x; return rest; });
    const pNone = host('pro48', repo2, ledR, bothRules);
    undo();
    check('platform: an imported verdict that names no platform RUNs (never assumed to be this machine)', pNone.dc.run && /platform/.test(pNone.dc.reason), JSON.stringify(pNone));
    // The diff rule (same repo, commit known): a local footprint of another OS RUNs;
    // one recorded here before the field existed (no platform, no origin) still SKIPs.
    const diffRule = `return tg.decide(${JSON.stringify(TEST)}, tg.head(), process.version, tg.lockHash());`;
    const base0 = host('local', repo, ledger, diffRule);
    undo = editFps(ledger, (x) => ({ ...x, platform: other }));
    const pDiff = host('local', repo, ledger, diffRule);
    undo();
    undo = editFps(ledger, (x) => { const { platform, arch, origin, ...rest } = x; return rest; });
    const pOld = host('local', repo, ledger, diffRule);
    undo();
    check('platform: the diff rule RUNs a footprint of another OS', !base0.run && pDiff.run && /platform/.test(pDiff.reason), JSON.stringify({ base0, pDiff }));
    check('platform: a footprint recorded HERE before the field existed still SKIPs', !pOld.run, JSON.stringify(pOld));
    // The importer refuses another platform's footprints; fetchAll skips a host whose
    // manifest names another platform, without downloading its footprints.
    const ledX = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-ledgerX-'));
    const manPath = path.join(pro4, 'STORE.json');
    const manSaved = fs.readFileSync(manPath);
    const pro4Fps = fs.readdirSync(path.join(pro4, 'fp'), { recursive: true }).map(String).filter((f) => f.endsWith('.json.gz')).map((f) => path.join(pro4, 'fp', f));
    const fpSaved = pro4Fps.map((p) => [p, fs.readFileSync(p)]);
    const man2 = JSON.parse(manSaved);
    for (const p of pro4Fps) {
      fs.writeFileSync(p, zzP.gzipSync(JSON.stringify({ ...JSON.parse(zzP.gunzipSync(fs.readFileSync(p)).toString()), platform: other })));
      man2.files[path.relative(pro4, p)] = (await import('node:crypto')).createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    }
    fs.writeFileSync(manPath, JSON.stringify(man2));
    const fx1 = host('pro48', repo2, ledX, 'return tg.remoteFetch();', { OPENWOP_DAEMON_ROLE: 'consumer' });
    check('platform: importStore refuses footprints proven on another OS', fx1.hosts?.pro4?.refused?.platform >= 1 && fx1.taken === 0, JSON.stringify(fx1));
    fs.writeFileSync(manPath, JSON.stringify({ ...man2, platform: other }));
    fs.writeFileSync(gsLog, '');
    const fx2 = host('pro48', repo2, ledX, 'return tg.remoteFetch();', { OPENWOP_DAEMON_ROLE: 'consumer' });
    check('platform: fetchAll skips a host whose manifest names another platform, and downloads nothing from it',
      fx2.hosts?.pro4?.skipped === 'platform' && fx2.taken === 0 && !/rsync -r gs:\/\/bkt\/tracegate-proofs\/pro4/.test(calls()), JSON.stringify(fx2) + calls());
    fs.writeFileSync(manPath, manSaved); for (const [p, b] of fpSaved) fs.writeFileSync(p, b);
    // One import of a host at a time: a live lock (this test's own pid) skips it.
    const lockDir = path.join(ledX, 'remote-staging', 'pro4.lock');
    fs.mkdirSync(lockDir, { recursive: true }); fs.writeFileSync(path.join(lockDir, 'pid'), String(process.pid));
    const fx3 = host('pro48', repo2, ledX, 'return tg.remoteFetch();', { OPENWOP_DAEMON_ROLE: 'consumer' });
    fs.mkdirSync(lockDir, { recursive: true }); fs.writeFileSync(path.join(lockDir, 'pid'), '999999999');
    const fx4 = host('pro48', repo2, ledX, 'return tg.remoteFetch();', { OPENWOP_DAEMON_ROLE: 'consumer' });
    check('lock: a live import of the same host is not joined; a dead owner\'s lock is taken over and released',
      fx3.hosts?.pro4?.skipped === 'busy' && fx4.taken >= 1 && !fs.existsSync(lockDir), JSON.stringify({ fx3, fx4 }));
    fs.rmSync(ledX, { recursive: true, force: true });

    // A download that stops part-way imports NOTHING from that host.
    const ledP = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-ledgerP-'));
    const fp1 = host('pro48', repo2, ledP, `const f = tg.remoteFetch();
      return { f, d: tg.decide(${JSON.stringify(TEST)}, tg.head(), process.version, tg.lockHash()) };`, { OPENWOP_DAEMON_ROLE: 'consumer', FAKE_GS_FAIL_AFTER: '1' });
    check('remote: a download that stops part-way imports nothing from that host', fp1.f?.hosts?.pro4?.failed === 'download' && fp1.f.taken === 0 && fp1.d.run && fp1.d.reason === 'no footprint', JSON.stringify(fp1));

    // Footprints the manifest does not list (a later publish in progress), or whose
    // bytes differ from what it lists, are refused.
    const listedRel = Object.keys(man.files)[0];
    const listedAbs = path.join(pro4, listedRel);
    const zz3 = await import('node:zlib');
    const rec = JSON.parse(zz3.gunzipSync(fs.readFileSync(listedAbs)).toString());
    const extra = path.join(path.dirname(listedAbs), 'f'.repeat(40) + '.json.gz');
    fs.writeFileSync(extra, zz3.gzipSync(JSON.stringify({ ...rec, commit: 'f'.repeat(40) })));
    const savedListed = fs.readFileSync(listedAbs);
    fs.writeFileSync(listedAbs, zz3.gzipSync(JSON.stringify({ ...rec, durationMs: 1 })));
    const ledU = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-ledgerU-'));
    const fu2 = host('pro48', repo2, ledU, `const f = tg.remoteFetch();
      return { f, d: tg.decide(${JSON.stringify(TEST)}, tg.head(), process.version, tg.lockHash()) };`, { OPENWOP_DAEMON_ROLE: 'consumer' });
    const rf = fu2.f?.hosts?.pro4?.refused ?? {};
    check('remote: a footprint the manifest does not list is refused (an unfinished later publish)', rf.unlisted >= 1, JSON.stringify(fu2.f));
    check('remote: a footprint whose bytes differ from the manifest\'s sha256 is refused (and not written to the ledger)', rf.hash >= 1 && !fs.existsSync(path.join(ledU, listedRel)), JSON.stringify(fu2.f));
    fs.rmSync(extra); fs.writeFileSync(listedAbs, savedListed);

    // A publish that dies part-way leaves the PREVIOUS manifest in place.
    const before = fs.readFileSync(path.join(pro4, 'STORE.json'), 'utf8');
    recordAt(execAt(base));
    const pf = host('pro4', repo, ledger, 'return tg.remotePublish();', { OPENWOP_DAEMON_ROLE: 'prover', FAKE_GS_FAIL_AFTER: '0' });
    check('remote: a publish that fails part-way keeps the previous manifest (readers see the last complete publish)',
      typeof pf.failed === 'string' && fs.readFileSync(path.join(pro4, 'STORE.json'), 'utf8') === before, JSON.stringify(pf));

    // The audit samples an imported verdict like a local one, and a MISS on it names
    // the machine it came from.
    const runA = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-runA-'));
    const au = host('pro48', repo2, ledR, `tg.select({ lane: 'backend', run: ${JSON.stringify(runA)}, mode: 'enforce', audit: 1 });
      const p = JSON.parse((await import('node:fs')).readFileSync(${JSON.stringify(path.join(runA, 'predict.json'))}, 'utf8'));
      return p.decisions[${JSON.stringify(TEST)}];`, { OPENWOP_DAEMON_ROLE: 'consumer' });
    check('remote: the audit samples imported verdicts too', au && !au.run && au.audit === true && au.origin === 'pro4', JSON.stringify(au));
    fs.writeFileSync(path.join(runA, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(repo2, TEST), status: 'failed', startTime: 0, endTime: 5, assertionResults: [] }] }));
    host('pro48', repo2, ledR, `tg.report({ lane: 'backend', run: ${JSON.stringify(runA)} }); return 1;`, { OPENWOP_DAEMON_ROLE: 'consumer' });
    const ml = path.join(ledR, 'misses-pro48.tsv');
    const missText = fs.existsSync(ml) ? fs.readFileSync(ml, 'utf8') : '';
    check('remote: a MISS on an imported verdict names its origin host in the misses log', /\[imported from pro4\]/.test(missText), missText);

    // Where it is wired: every gate imports before it selects; the daemon imports
    // before each tick and publishes after it.
    const ciText = fs.readFileSync(path.join(path.dirname(fileURLToPathSafe()), 'ci.sh'), 'utf8');
    const tb = ciText.slice(ciText.indexOf('tg_begin() {'), ciText.indexOf('tg_begin() {') + 4000);
    check('remote: ci.sh tg_begin runs remote-import before select (so a train sees remote verdicts)', tb.indexOf('remote-import') > 0 && tb.indexOf('remote-import') < tb.indexOf('select --lane'));
    const dText = fs.readFileSync(path.join(path.dirname(fileURLToPathSafe()), 'tracegate-daemon.sh'), 'utf8');
    const tickFn = dText.slice(dText.indexOf('\ntick() {'), dText.indexOf('\n}', dText.indexOf('\ntick() {')));
    const workFn = dText.slice(dText.indexOf('\ntick_work() {'), dText.indexOf('\n}', dText.indexOf('\ntick_work() {')));
    check('remote: the daemon imports before each tick (even a busy one) and publishes after its work',
      tickFn.indexOf('remote-import') > 0 && tickFn.indexOf('remote-import') < tickFn.indexOf('if busy') && workFn.indexOf('remote-publish') > workFn.indexOf('speculate_one'));
    for (const d of [gsRoot, fakeDir, ledR, ledP, ledU, runA]) fs.rmSync(d, { recursive: true, force: true });
  }
  for (const d of [store, store2, repo2, ledger2, ledger3, ledger4, stub]) fs.rmSync(d, { recursive: true, force: true });
}

// ── ADR 1237 P3b review (#6709): every way a test reaches a package the static scan
// cannot see. Each row records a footprint, bumps ONLY the package the test reaches
// that way, and asserts the CONTENT rule (the rule a foreign proof and an unavailable
// commit both go to) RUNs. A control per mechanism bumps an unreached package: the
// fs-read row must then SKIP (it has a real key), a keyless row must RUN on the
// whole-lockfile rule. Sabotage: drop the pkgReads union in rootsFor → the fs-read
// rows go red; drop the keyless rule in packageProof → the createRequire,
// require.resolve, import.meta.resolve, vi.importActual/importMock and dynamic-import
// rows go red.
{
  const pk = await import('./lib/tracegate-pkgkey.mjs');
  const PKS = ['pkgfs', 'pkgcr', 'pkgrr', 'pkgim', 'pkgva', 'pkgvm', 'pkgdyn', 'pkgreqdyn', 'pkggs', 'pkgcfg', 'pkgbe', 'pkgan', 'pkgsh', 'pkgcrq', 'pkgconst', 'pkgchain', 'pkgrn', 'pkgns', 'pkgde', 'pkgai', 'pkgev', 'pkgml', 'pkgvmc', 'pkgwk', 'pkgvmm', 'pkgas'];
  const PL = (o = {}) => LOCK({ leftPad: o.leftPad, extra: {
    ...Object.fromEntries(PKS.map((n) => [`node_modules/${n}`, { version: o[n] ?? '1.0.0', ...(o[`${n}#integrity`] ? { integrity: o[`${n}#integrity`] } : {}) }])),
    ...(o.extra ?? {}),
    'node_modules/linked': { link: true, resolved: 'packages/linked' },
    'packages/linked': { version: '1.0.0', dependencies: { deep: '*' } },
    'packages/linked/node_modules/deep': { version: o.deep ?? '1.0.0' },
  } });
  const lockOf = (lane) => tg.lockHash(tg.LANES[lane]);
  const zlib = (await import('node:zlib')).default;
  const proofOf = (lane, testFile, S) => {
    const root = path.join(ledger, 'fp', lane);
    for (const d of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      const f = path.join(root, d, `${S}.json.gz`);
      if (!fs.existsSync(f)) continue;
      const fp = JSON.parse(zlib.gunzipSync(fs.readFileSync(f)).toString('utf8'));
      if (fp.testFile === testFile) return fp.proof ?? null;
    }
    return null;
  };
  const scenario = (o) => {
    const { testFile, files = {}, loaded, pkgUnmapped, lane = 'backend', bump } = o;
    const pkgReads = Object.hasOwn(o, 'pkgReads') ? o.pkgReads : [];
    g('checkout', '-q', '--detach', C1);
    w('backend/typescript/package-lock.json', PL());
    if (lane === 'frontend') { w('frontend/react/package-lock.json', '{"lockfileVersion":3,"packages":{"":{"name":"fe"}}}\n'); w('frontend/react/package.json', '{"name":"fe","type":"module"}\n'); }
    for (const [f, t] of Object.entries(files)) w(f, t);
    const S = commit(`p3b scenario ${testFile}`);
    const r = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-run-'));
    fs.mkdirSync(path.join(r, 'raw'));
    fs.writeFileSync(path.join(r, 'raw', 'p.json'), JSON.stringify({ v: 3, subprocess: false, testFile, node: process.version, loaded: loaded ?? [testFile], exec: {}, unmapped: [], reads: [], packages: [], pkgReads, ...(pkgUnmapped ? { pkgUnmapped } : {}) }));
    fs.writeFileSync(path.join(r, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(repo, testFile), status: 'passed', startTime: 0, endTime: 10, assertionResults: [] }] }));
    tg.ingest({ run: r, lane });
    fs.rmSync(r, { recursive: true, force: true });
    const pf = proofOf(lane, testFile, S);
    const out = {};
    for (const [k, mut] of Object.entries(bump)) {
      g('checkout', '-q', '--detach', S);
      mut();
      const H = commit(`p3b ${k} ${testFile}`);
      out[k] = { dc: tg.decide(testFile, H, process.version, lockOf(lane), lane, { rule: 'content' }), dd: tg.decide(testFile, H, process.version, lockOf(lane), lane) };
    }
    return { ...out, keyless: pf?.pkgKeyless ?? null, keyed: !!pf?.pkgs };
  };
  const bumpOnly = (n) => () => w('backend/typescript/package-lock.json', PL({ [n]: '1.0.1' }));
  const unreached = () => w('backend/typescript/package-lock.json', PL({ leftPad: '1.0.1' }));
  const T3 = (n) => `backend/typescript/test/p3b-${n.replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-|-$/g, '')}.test.ts`;

  // (1) a package READ AS DATA (the conformance-quarantine shape): fs under node_modules.
  {
    const tf = T3('fsread');
    const s = scenario({ testFile: tf, files: { [tf]: "import fs from 'node:fs';\nfs.readFileSync(new URL('../node_modules/pkgfs/package.json', import.meta.url), 'utf8');\n" }, pkgReads: ['backend/typescript/node_modules/pkgfs'], bump: { hit: bumpOnly('pkgfs'), miss: unreached } });
    check('P3b RUN  [content] a package the test READ under node_modules (fs) changes', s.keyed && s.hit.dc.run && /package key/.test(s.hit.dc.reason), JSON.stringify(s));
    check('P3b SKIP [content] control: the fs-read footprint has a real key (an unreached package changes)', s.keyed && !s.miss.dc.run && s.miss.dc.byContent === true, JSON.stringify(s));
  }
  // (2) resolve-style reaches and non-literal imports: KEYLESS, so the whole-lockfile rule holds.
  for (const [n, pkgName, text] of [
    // A resolve whose package the key cannot name (literal resolves are keyed, (2b)).
    ['resolve with { paths }', 'pkgcr', "import { createRequire } from 'node:module';\nconst r = createRequire(import.meta.url);\nr.resolve('pkgcr/package.json', { paths: ['/elsewhere'] });\n"],
    ['require.resolve(<computed>)', 'pkgrr', "const p = require.resolve(process.env.P ?? 'pkgrr');\nexport { p };\n"],
    ['import.meta.resolve with a parent', 'pkgim', "export const p = import.meta.resolve('pkgim', 'file:///elsewhere/');\n"],
    ['createRequire from another base', 'pkgcr', "import { createRequire } from 'node:module';\nconst r = createRequire(`${process.cwd()}/`);\nr.resolve('pkgcr');\n"],
    ['resolve of a relative path out of the repo', 'pkgcr', "export const p = require.resolve('../../../../outside/x.js');\n"],
    ['vi-importActual', 'pkgva', "import { vi } from 'vitest';\nawait vi.importActual('pkgva');\n"],
    ['vi-importMock', 'pkgvm', "import { vi } from 'vitest';\nawait vi.importMock('pkgvm');\n"],
    // Narrowing (#6709 follow-up): a COMPUTED specifier stays keyless; a const-bound
    // literal is keyed (rows (2b) below).
    ['import-computed', 'pkgdyn', "const name = ['pkg', 'dyn'].join('');\nawait import(name);\n"],
    ['require-computed', 'pkgreqdyn', "require(process.env.PKG ?? 'pkgreqdyn');\n"],
    ['async-newline-import', 'pkgan', "const n = ['pkg', 'an'].join('');\nexport const f = async () => {\n  async\n  import(n);\n};\n"],
    ['param-shadows-const', 'pkgsh', "export function load(pkgshadow: string) { return import(pkgshadow); }\nexport function other() { const pkgshadow = 'pkgsh'; return pkgshadow; }\n"],
    ['createRequire-escapes', 'pkgcrq', "import { createRequire } from 'node:module';\nexport const r = createRequire(import.meta.url);\nexport function use(f: (x: unknown) => unknown) { return f(r); }\n"],
    // Review of 62c519c09f: the loader forms the parse must see.
    ['renamed createRequire + .resolve(<computed>)', 'pkgrn', "import { createRequire as nodeCreateRequire } from 'node:module';\nconst require_ = nodeCreateRequire(import.meta.url);\nexport const p = require_.resolve(process.env.P ?? 'pkgrn');\n"],
    ['globalThis.eval', 'pkgev', "globalThis.eval(\"import('pkgev')\");\n"],
    ['(0, eval)', 'pkgev', "(0, eval)(\"import('pkgev')\");\n"],
    ['new globalThis.Function', 'pkgev', "new globalThis.Function(\"return import('pkgev')\")();\n"],
    ['Module computed member', 'pkgml', "import Module from 'node:module';\nconst k = '_lo' + 'ad';\n(Module as unknown as Record<string, (s: string) => unknown>)[k]('pkgml');\n"],
    ['vi.mock(<computed>)', 'pkgvmc', "import { vi } from 'vitest';\nconst n = ['pkg', 'vmc'].join('');\nvi.mock(n);\n"],
    ['new Worker(<computed>)', 'pkgwk', "import { Worker } from 'node:worker_threads';\nnew Worker(process.env.W ?? 'pkgwk');\n"],
    ['node:vm', 'pkgvmm', "import vm from 'node:vm';\nvm.runInThisContext(\"import('pkgvmm')\");\n"],
    ['a const that is assigned', 'pkgas', "let pick = 0;\nconst name = 'left-pad';\n// @ts-expect-error assigned on purpose\nif (pick) name = 'pkgas';\nawait import(name);\n"],
  ]) {
    const tf = T3(n);
    const s = scenario({ testFile: tf, files: { [tf]: text }, bump: { hit: bumpOnly(pkgName), miss: unreached } });
    check(`P3b RUN  [content] ${n}: the package it reaches changes (keyless → whole lockfile)`, s.hit.dc.run && s.hit.dd.run, JSON.stringify(s));
    check(`P3b       ${n} is keyless, and keyless keeps the lockfile rule even for an unreached package`, !s.keyed && !!s.keyless && s.miss.dc.run && /lockfile/.test(s.miss.dc.reason), JSON.stringify(s));
  }
  // (2b) The narrowing: forms the parse CAN bound are keyed, and the package they
  // load is in the key. Sabotage: drop the parse's roots from rootsFor → these RUN
  // rows SKIP (red); the SKIP controls prove each footprint really has a key.
  for (const [n, pkgName, text] of [
    ['import(const literal)', 'pkgconst', "const name = 'pkgconst';\nawait import(name);\n"],
    ['import(const → const → literal)', 'pkgchain', "export const P = 'pkgchain';\nconst pkg = P;\nawait import(pkg);\n"],
    ['createRequire(import.meta.url)(literal)', 'pkgcrq', "import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nreq('pkgcrq/package.json');\n"],
    ['require(const literal)', 'pkgreqdyn', "const p = 'pkgreqdyn';\nrequire(p);\n"],
    // Literal resolves (coordinator GO, review of 62c519c09f): the package the
    // specifier names is a root. The two real repo shapes first.
    ['renamed createRequire + .resolve(literal) (contractProvenance)', 'pkgrn', "import { createRequire as nodeCreateRequire } from 'node:module';\nconst require_ = nodeCreateRequire(import.meta.url);\nexport const p = require_.resolve('pkgrn/package.json');\n"],
    ['namespace M.createRequire + .resolve(literal) (chain loader shape)', 'pkgns', "import * as M from 'node:module';\nconst req = M.createRequire(import.meta.url);\nexport const p = req.resolve('pkgns/package.json');\n"],
    ['destructured createRequire + .resolve(literal)', 'pkgde', "import M from 'node:module';\nconst { createRequire: cr } = M;\nconst r = cr(import.meta.url);\nexport const p = r.resolve('pkgde');\n"],
    ['await import(node:module) createRequire + .resolve(literal)', 'pkgai', "const { createRequire: cr } = await import('node:module');\nexport const p = cr(import.meta.url).resolve('pkgai');\n"],
    ['require.resolve(literal)', 'pkgrr', "const p = require.resolve('pkgrr');\nexport { p };\n"],
    ['import.meta.resolve(literal)', 'pkgim', "export const p = import.meta.resolve('pkgim');\n"],
  ]) {
    const tf = T3(`keyed-${pkgName}`);
    const s = scenario({ testFile: tf, files: { [tf]: text }, bump: { hit: bumpOnly(pkgName), miss: unreached } });
    check(`P3b RUN  [content] ${n}: keyed, and the package it loads changes (package key)`, s.keyed && s.hit.dc.run && /package key/.test(s.hit.dc.reason), JSON.stringify(s));
    check(`P3b SKIP [content] ${n}: control, an unreached package changes`, s.keyed && !s.miss.dc.run, JSON.stringify(s));
    check(`D2 shadow [default] ${n}: the package it loads changes: RUNS as plain "lockfile changed"`, s.hit.dd.run && s.hit.dd.reason === 'lockfile changed', JSON.stringify(s.hit.dd));
    check(`D2 shadow [default] ${n}: an unreached package changes: still RUNS, marked would-reuse`, s.miss.dd.run && s.miss.dd.reason === tg.LOCK_WOULD_REUSE, JSON.stringify(s.miss.dd));
  }
  // The conformance shape (contractProvenance): an INTEGRITY-only change, and a
  // package absent at record time that then appears, both change the key.
  {
    const RN = "import { createRequire as nodeCreateRequire } from 'node:module';\nconst require_ = nodeCreateRequire(import.meta.url);\nexport const p = require_.resolve('PKG/package.json');\n";
    const tf = T3('resolve-integrity');
    const s = scenario({ testFile: tf, files: { [tf]: RN.replace('PKG', 'pkgrn') }, bump: { hit: () => w('backend/typescript/package-lock.json', PL({ 'pkgrn#integrity': 'sha512-CHANGED' })) } });
    check('P3b RUN  [content] literal resolve: an integrity-only change of the resolved package changes the key', s.keyed && s.hit.dc.run && /package key/.test(s.hit.dc.reason), JSON.stringify(s));
    const tf2 = T3('resolve-appears');
    const s2 = scenario({ testFile: tf2, files: { [tf2]: RN.replace('PKG', 'pkglater') }, bump: { hit: () => w('backend/typescript/package-lock.json', PL({ extra: { 'node_modules/pkglater': { version: '1.0.0' } } })), miss: unreached } });
    check('P3b RUN  [content] literal resolve: a package absent at record time that then appears changes the key', s2.keyed && s2.hit.dc.run && /package key/.test(s2.hit.dc.reason) && !s2.miss.dc.run, JSON.stringify(s2));
  }
  {
    const tf = T3('prose');
    const s = scenario({ testFile: tf, files: { [tf]: 'export const msg = "That file is too large to import (up to 10 MB).";\nexport const o = { async import(tenantId: string) { return tenantId; } };\n' }, bump: { miss: unreached } });
    check('P3b SKIP [content] prose "import (up to …)" in a string and a method named import are not loads (keyed)', s.keyed && !s.miss.dc.run, JSON.stringify(s));
    // Note 4: a lockfile that stops parsing is an uncomputable key, never "same nothing".
    const tf2 = T3('lockgarbage');
    const s2 = scenario({ testFile: tf2, files: { [tf2]: "import x from 'pkgconst';\nexport { x };\n" }, bump: { hit: () => w('backend/typescript/package-lock.json', '{ not json\n') } });
    check('P3b RUN  [content] the lockfile stops parsing (opaque key)', s2.keyed && s2.hit.dc.run && /package key/.test(s2.hit.dc.reason), JSON.stringify(s2));
    check('P3b packageKey: an unparseable or packages-less lockfile is opaque; an absent one is not',
      !!pk.packageKey([['backend/typescript/x.ts', 'a']], { 'backend/typescript': { unparseable: true } }).opaque && !!pk.packageKey([['backend/typescript/x.ts', 'a']], { 'backend/typescript': { lockfileVersion: 1, dependencies: {} } }).opaque
      && !pk.packageKey([['backend/typescript/x.ts', 'a']], { 'backend/typescript': null }).opaque);
  }
  // Reviewed computed sites: the real files' sites are keyed; editing the declaration
  // behind a site (what it can load) un-reviews it.
  {
    const repoRoot = path.resolve(path.dirname(fileURLToPathSafe()), '..');
    const WE = 'backend/typescript/src/host/isolation/workerEntry.ts';
    const weText = fs.readFileSync(path.join(repoRoot, WE), 'utf8');
    const j0 = pk.judgeFile(WE, weText);
    const j1 = pk.judgeFile(WE, weText.replace("['es', 'build'].join('')", "['left', '-pad'].join('')"));
    check('P3b reviewed site: workerEntry is keyed with esbuild as a root; changing what the site can load makes it keyless',
      j0.keyless === null && j0.roots.includes('esbuild') && /not reviewed/.test(j1.keyless ?? ''), JSON.stringify({ j0: j0.keyless, j1: j1.keyless }));
    const bad = Object.entries(pk.REVIEWED_SITES).filter(([f, sites]) => { let t; try { t = fs.readFileSync(path.join(repoRoot, f), 'utf8'); } catch { return true; } const a = pk.analyzeSource(t, f); return Object.keys(sites).some((h) => !a.computed.some((c) => c.hash === h)); });
    check('P3b REVIEWED_SITES: every listed site still exists in its file (a stale entry is dead weight)', bad.length === 0, JSON.stringify(bad.map(([f]) => f)));
  }
  // (3) a workspace link: the target's own nested dependency changes.
  {
    const tf = T3('link');
    const s = scenario({ testFile: tf, files: { [tf]: "import x from 'linked';\nexport { x };\n" }, bump: { hit: () => w('backend/typescript/package-lock.json', PL({ deep: '2.0.0' })) } });
    check('P3b RUN  [content] a link:true package\'s nested dependency (resolved from the TARGET) changes', s.keyed && s.hit.dc.run && /package key/.test(s.hit.dc.reason), JSON.stringify(s));
    const L = { 'backend/typescript': { packages: { 'node_modules/l': { link: true, resolved: '../../elsewhere/l' } } } };
    const k = pk.packageKey([['backend/typescript/src/x.ts', 'l']], L);
    check('P3b packageKey: a link whose target leaves its lockfile directory is opaque (keyless digest)', !!k.opaque && k.digest.startsWith('keyless:'), JSON.stringify(k));
  }
  // (4) globalSetup-only import, and a vitest config's relative import (main process).
  {
    const tf = T3('globalsetup');
    const s = scenario({ testFile: tf, files: { [tf]: 'export {};\n', 'backend/typescript/vitest.config.ts': "export default { test: { globalSetup: ['test/setup/gs.ts'] } };\n", 'backend/typescript/test/setup/gs.ts': "import 'pkggs';\nexport default () => {};\n" }, bump: { hit: bumpOnly('pkggs') } });
    check('P3b RUN  [content] a package only the globalSetup file imports changes', s.keyed && s.hit.dc.run && /package key/.test(s.hit.dc.reason), JSON.stringify(s));
    const tf2 = T3('cfgrel');
    const s2 = scenario({ testFile: tf2, files: { [tf2]: 'export {};\n', 'backend/typescript/vitest.config.ts': "import { h } from './scripts/cfg-helper.mjs';\nexport default { h };\n", 'backend/typescript/scripts/cfg-helper.mjs': "import 'pkgcfg';\nexport const h = 1;\n" }, bump: { hit: bumpOnly('pkgcfg') } });
    check('P3b RUN  [content] a package the vitest config reaches through a relative import changes', s2.keyed && s2.hit.dc.run && /package key/.test(s2.hit.dc.reason), JSON.stringify(s2));
    const s3 = scenario({ testFile: T3('gsvar'), files: { [T3('gsvar')]: 'export {};\n', 'backend/typescript/vitest.config.ts': "const gs = ['test/setup/gs.ts'];\nexport default { test: { globalSetup: gs } };\n" }, bump: { miss: unreached } });
    check('P3b       a globalSetup that is not a literal list makes the footprint keyless', !s3.keyed && /globalSetup/.test(s3.keyless ?? ''), JSON.stringify(s3));
  }
  // (5) a frontend test that loads backend sources: their packages resolve through the BACKEND lockfile.
  {
    const ft = 'frontend/react/src/p3b-be.test.ts';
    const s = scenario({ lane: 'frontend', testFile: ft, loaded: [ft, 'backend/typescript/src/be.ts'], files: { [ft]: "import { x } from '../../../backend/typescript/src/be';\nexport { x };\n", 'backend/typescript/src/be.ts': "import y from 'pkgbe';\nexport const x = y;\n" }, bump: { hit: bumpOnly('pkgbe') } });
    check('P3b RUN  [content] frontend lane: a backend package a loaded backend source imports changes (backend lockfile)', s.keyed && s.hit.dc.run && /package key/.test(s.hit.dc.reason), JSON.stringify(s));
  }
  // (6) an unmapped node_modules read, and a recorder without pkgReads: keyless.
  {
    const s = scenario({ testFile: T3('unmapped'), files: { [T3('unmapped')]: 'export {};\n' }, pkgUnmapped: ['backend/typescript/node_modules/.cache/x'], bump: { miss: unreached } });
    check('P3b       an unmapped node_modules read makes the footprint keyless (lockfile rule)', !s.keyed && /not mapped/.test(s.keyless ?? '') && s.miss.dc.run && s.miss.dd.run && s.miss.dd.reason === 'lockfile changed', JSON.stringify(s));
    const s2 = scenario({ testFile: T3('oldrec'), files: { [T3('oldrec')]: 'export {};\n' }, pkgReads: undefined, bump: { miss: unreached } });
    check('P3b       a raw file without pkgReads (older recorder) is keyless (lockfile rule)', !s2.keyed && /pkgReads|package reads/.test(s2.keyless ?? '') && s2.miss.dc.run, JSON.stringify(s2));
  }
  // (7) hasCommit: a git error is NOT "foreign" — the diff rule (whole lockfile first) decides.
  {
    const { makeProof } = await import('./lib/tracegate-proof.mjs');
    const p = makeProof({ root: repo, ledger });
    const broken = makeProof({ root: path.join(repo, 'no-such-dir'), ledger });
    check('P3b hasCommit: present → true, absent → false, git error / malformed id → null',
      p.hasCommit(C1) === true && p.hasCommit('0'.repeat(40)) === false && broken.hasCommit(C1) === null && p.hasCommit('not-a-sha') === null,
      JSON.stringify([p.hasCommit(C1), p.hasCommit('0'.repeat(40)), broken.hasCommit(C1), p.hasCommit('not-a-sha')]));
    const fpX = { proof: { tree: 'x' }, commit: C1 };
    check('P3b isForeign: only a definite "absent" routes to the content rule; null takes the diff rule',
      tg.isForeign(fpX, {}, () => false) === true && tg.isForeign(fpX, {}, () => null) === false && tg.isForeign(fpX, {}, () => true) === false);
    // The diff rule a null routes to: the fs-read footprint, its package bumped, RUNs on the lockfile.
    const tf = T3('fsread');
    g('checkout', '-q', '--detach', C1); w('backend/typescript/package-lock.json', PL({ pkgfs: '9.9.9' }));
    w(tf, "import fs from 'node:fs';\nfs.readFileSync(new URL('../node_modules/pkgfs/package.json', import.meta.url), 'utf8');\n");
    const H = commit('p3b hasCommit-null diff rule');
    const dd = tg.decide(tf, H, process.version, lockOf('backend'));
    check('P3b RUN  hasCommit error → diff rule: a reached package changed reads "lockfile changed"', dd.run && /lockfile|test file/.test(dd.reason), JSON.stringify(dd));
    // ADR 1253 D2: when the shadow asks the package key. A git error or an absent commit never does.
    const keyedFp = { commit: C1, proof: { pkgs: 'p', roots: 'r', global2: 'g' } };
    check('D2 lockGoesToPackages: only "lockfile changed", on a keyed footprint, with the commit definitely here',
      tg.lockGoesToPackages('lockfile changed', keyedFp, () => true) === true
      && tg.lockGoesToPackages('lockfile changed', keyedFp, () => null) === false
      && tg.lockGoesToPackages('lockfile changed', keyedFp, () => false) === false
      && tg.lockGoesToPackages('lockfile changed', { commit: C1, proof: { tree: 't' } }, () => true) === false
      && tg.lockGoesToPackages('lockfile changed', { commit: C1 }, () => true) === false
      && tg.lockGoesToPackages('global input backend/typescript/package.json', keyedFp, () => true) === false
      && tg.lockGoesToPackages(tg.LOCK_WOULD_REUSE, keyedFp, () => true) === false);
    check('D2 shadow: the three lockfile reasons are distinct and all read as a lockfile change',
      new Set(['lockfile changed', tg.LOCK_WOULD_REUSE, tg.LOCK_SHADOW_ERROR]).size === 3 && [tg.LOCK_WOULD_REUSE, tg.LOCK_SHADOW_ERROR].every((r) => r.startsWith('lockfile changed (')));
  }
  // (8) packageDirOf, and the recorder itself writing pkgReads / pkgUnmapped.
  {
    check('P3b packageDirOf: scoped, nested, lockfile dir kept; .bin / .cache / bare scope / node_modules itself → null',
      pk.packageDirOf('a/b/node_modules/@s/p/lib/x.js') === 'a/b/node_modules/@s/p' && pk.packageDirOf('node_modules/a/node_modules/b/package.json') === 'node_modules/a/node_modules/b'
      && pk.packageDirOf('x/node_modules/.bin/y') === null && pk.packageDirOf('x/node_modules/.cache/y') === null && pk.packageDirOf('x/node_modules/@s') === null && pk.packageDirOf('x/node_modules') === null);
    // MEASURED 2026-12-19: better-sqlite3/lib requiring 'bindings' probes
    // '<pkg>/lib/node_modules', and that one unmapped probe made 15,301 backend
    // footprints keyless. A probe INSIDE a package maps to that package; the
    // package's own nested node_modules, and node_modules itself, stay unmapped.
    check('P3b packageDirOf: a resolution probe of a node_modules inside a package\'s subdirectory is that package; its own nested node_modules is not',
      pk.packageDirOf('backend/typescript/node_modules/better-sqlite3/lib/node_modules') === 'backend/typescript/node_modules/better-sqlite3'
      && pk.packageDirOf('a/node_modules/@s/b/dist/node_modules') === 'a/node_modules/@s/b' && pk.packageDirOf('node_modules/a/node_modules/b/lib/node_modules') === 'node_modules/a/node_modules/b'
      && pk.packageDirOf('x/node_modules/p/node_modules') === null && pk.packageDirOf('x/node_modules/@s/p/node_modules') === null && pk.packageDirOf('node_modules') === null && pk.packageDirOf('x/node_modules/p/lib/node_modules/.bin') === null,
      JSON.stringify(['backend/typescript/node_modules/better-sqlite3/lib/node_modules', 'x/node_modules/p/node_modules'].map((x) => pk.packageDirOf(x))));
    // Every repo module the recorder brings into a test worker is in that worker's
    // footprints. One of them that cannot be keyed makes EVERY footprint keyless
    // (MEASURED 2026-12-19: the recorder importing tracegate-pkgkey.mjs, whose
    // createRequire(<backend package.json>) is not this file's base, cost 3,229
    // backend and 7,887 frontend footprints their key). The recorder itself is
    // RECORDER_CORE (exempt by name); nothing it imports may be.
    {
      const libDir = path.dirname(fileURLToPathSafe());
      const closure = new Set(); const todo = ['lib/tracegate-recorder.mjs'];
      while (todo.length) {
        const rel = todo.pop(); if (closure.has(rel)) continue; closure.add(rel);
        const text = fs.readFileSync(path.join(libDir, rel), 'utf8');
        // Every relative specifier, static or dynamic, single- or multi-line import (over-reach only adds modules to check).
        for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"\n]+)\1/g)) todo.push(path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[2])));
      }
      const imported = [...closure].filter((r) => r !== 'lib/tracegate-recorder.mjs');
      const bad = imported.map((r) => [r, pk.keylessToken(fs.readFileSync(path.join(libDir, r), 'utf8'), `scripts/${r}`)]).filter(([, why]) => why);
      check('P3b recorder: every repo module it brings into a worker can be keyed (none makes every footprint keyless)',
        bad.length === 0 && !imported.includes('lib/tracegate-pkgkey.mjs'), JSON.stringify({ imported, bad }));
    }
    check('P3b keylessToken: a method named import is not a dynamic import; a call on a variable is',
      pk.keylessToken('export const o = { async import(tenantId: string, payload: unknown) { return [tenantId, payload]; } };\n') === null && pk.keylessToken('export interface D { import(tenantId: string): void }\n') === null && pk.keylessToken('declare const domain: { import(x: unknown): void }; domain.import(1);\n') === null
      && pk.keylessToken("await import('literal');\n") === null && /not reviewed/.test(pk.keylessToken('declare const spec: string;\nawait import(spec);\n') ?? '') && pk.keylessToken("await import(/* @vite-ignore */ 'x');\n") === null
      && /not reviewed/.test(pk.keylessToken('declare const n: string;\nexport const f = async () => {\n  async\n  import(n);\n};\n') ?? '') && pk.keylessToken('export const x = (;\n') === 'does not parse cleanly'
      && pk.keylessToken("export const dev = typeof import.meta !== 'undefined' && import.meta.env?.DEV === true;\n") === null && pk.keylessToken('export const m = import.meta;\n') === 'import.meta used as a value');
    g('checkout', '-q', '--detach', C1);
    fs.mkdirSync(path.join(repo, 'node_modules', 'pkgprobe'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', 'pkgprobe', 'data.json'), '{"x":1}\n');
    fs.mkdirSync(path.join(repo, 'node_modules', 'pkgcopy'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules', 'pkgcopy', 'data.json'), '{"y":1}\n');
    const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracegate-p3b-'));
    const out = path.join(probeDir, 'run'); fs.mkdirSync(out);
    const recorder = new URL('./lib/tracegate-recorder.mjs', import.meta.url).href;
    const PT3 = 'backend/typescript/test/p3b-probe.test.ts';
    const probe = `import fs from 'node:fs';
import { installRecorder } from ${JSON.stringify(recorder)};
const [repoRoot, outDir] = process.argv.slice(2);
process.env.OPENWOP_TRACEGATE_RECORD = outDir;
let finish;
await installRecorder({ afterAll: (fn) => { finish = fn; }, expect: { getState: () => ({ testPath: repoRoot + '/${PT3}' }) }, repoRoot, laneDir: 'backend/typescript' });
fs.readFileSync(repoRoot + '/node_modules/pkgprobe/data.json', 'utf8');
fs.existsSync(repoRoot + '/node_modules/.cache/zz');
fs.existsSync(repoRoot + '/node_modules/pkgprobe/lib/node_modules'); // a resolution probe inside the package: pkgprobe
fs.existsSync(repoRoot + '/node_modules/pkgprobe/node_modules'); // the package's own nested node_modules: unmapped
fs.readFileSync(repoRoot + '/data/read.json', 'utf8');
await finish();
// A second file: copies and globs read too (note 1).
await installRecorder({ afterAll: (fn) => { finish = fn; }, expect: { getState: () => ({ testPath: repoRoot + '/${PT3}.copy' }) }, repoRoot, laneDir: 'backend/typescript' });
fs.copyFileSync(repoRoot + '/node_modules/pkgcopy/data.json', outDir + '/copied.json');
fs.globSync('data/*.json', { cwd: repoRoot });
await finish();
await installRecorder({ afterAll: (fn) => { finish = fn; }, expect: { getState: () => ({ testPath: repoRoot + '/${PT3}.glob' }) }, repoRoot, laneDir: 'backend/typescript' });
fs.globSync('node_modules/**/package.json', { cwd: repoRoot });
await finish();
process.exit(0);
`;
    const probeFile = path.join(probeDir, 'probe.mjs'); fs.writeFileSync(probeFile, probe);
    execFileSync(process.execPath, [probeFile, fs.realpathSync(repo), out], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const raw = fs.readdirSync(path.join(out, 'raw')).map((f) => JSON.parse(fs.readFileSync(path.join(out, 'raw', f), 'utf8'))).find((x) => x.testFile === PT3) ?? {};
    check('P3b recorder: an fs read under node_modules is a pkgRead (package dir), not a repo read; an unmapped path is pkgUnmapped',
      JSON.stringify(raw.pkgReads) === '["node_modules/pkgprobe"]' && JSON.stringify(raw.pkgUnmapped) === '["node_modules/.cache/zz","node_modules/pkgprobe/node_modules"]' && (raw.reads ?? []).includes('data/read.json') && !(raw.reads ?? []).some((x) => x.includes('node_modules')),
      JSON.stringify({ pkgReads: raw.pkgReads, pkgUnmapped: raw.pkgUnmapped, reads: raw.reads }));
    const raws3 = fs.readdirSync(path.join(out, 'raw')).map((f) => JSON.parse(fs.readFileSync(path.join(out, 'raw', f), 'utf8')));
    const rc = raws3.find((x) => x.testFile === `${PT3}.copy`) ?? {}; const rg = raws3.find((x) => x.testFile === `${PT3}.glob`) ?? {};
    check('P3b recorder (note 1): copyFileSync reads its source package; a glob reads its base directory',
      JSON.stringify(rc.pkgReads) === '["node_modules/pkgcopy"]' && (rc.reads ?? []).includes('data') && JSON.stringify(rc.pkgUnmapped) === '[]', JSON.stringify({ pkgReads: rc.pkgReads, reads: rc.reads, un: rc.pkgUnmapped }));
    check('P3b recorder (note 1): a glob that descends into node_modules is unmapped (keyless)', (rg.pkgUnmapped ?? []).some((x) => x.startsWith('glob:node_modules')), JSON.stringify(rg.pkgUnmapped));
    fs.rmSync(probeDir, { recursive: true, force: true });
    fs.rmSync(path.join(repo, 'node_modules', 'pkgprobe'), { recursive: true, force: true });
    fs.rmSync(path.join(repo, 'node_modules', 'pkgcopy'), { recursive: true, force: true });
  }
  g('checkout', '-q', '--detach', C1);
}

fs.rmSync(repo, { recursive: true, force: true });
fs.rmSync(run, { recursive: true, force: true });
fs.rmSync(ledger, { recursive: true, force: true });
// The count is counted, not computed: it used to be `cases.length + 60`, and read 82 while 85 passed.
realLog(fail ? `\n== tracegate self-test: ${fail} FAILED, ${pass} passed ==` : `\n== tracegate self-test: ${pass} passed ==`);
process.exit(fail ? 1 : 0);
