// ADR 1253 D3 / P4: train-blame.mjs names the car a red train's failure points at.
// Run: node --test scripts/test-train-blame.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { blame, blameFile, blameStages, blameTrain, carChanges, carDiff, GLOBAL, logRow, readFailedStages, readLog, score, touching } from './lib/train-blame.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const T = 'backend/typescript/test/a.test.ts';
const fresh = (modules) => ({ modules, recordedAt: new Date().toISOString(), source: 'live' });
const car = (pr, ...changed) => ({ pr: String(pr), changed });

test('one car changes a file the test loaded: that car, and only it', () => {
  const r = blameFile(T, fresh(['backend/typescript/src/a.ts', 'backend/typescript/src/b.ts']), [car(1, 'backend/typescript/src/a.ts'), car(2, 'backend/typescript/src/z.ts'), car(3, 'docs/x.md')]);
  assert.equal(r.verdict, 'one');
  assert.deepEqual(r.suspects.map((s) => s.pr), ['1']);
});

test('two cars touch it: several, naming both and not the third', () => {
  const r = blameFile(T, fresh(['backend/typescript/src/a.ts', 'backend/typescript/src/b.ts']), [car(1, 'backend/typescript/src/a.ts'), car(2, 'backend/typescript/src/b.ts'), car(3, 'docs/x.md')]);
  assert.equal(r.verdict, 'several');
  assert.deepEqual(r.suspects.map((s) => s.pr).sort(), ['1', '2']);
});

test('no car touches what it loaded: none (not an acquittal, and it says what it looked at)', () => {
  const r = blameFile(T, fresh(['backend/typescript/src/a.ts']), [car(1, 'backend/typescript/src/z.ts'), car(2, 'docs/x.md')]);
  assert.equal(r.verdict, 'none');
  assert.match(r.reason, /1 files it loaded/);
});

test('the test file itself and a whole-lane input each make a suspect', () => {
  const r = blameFile(T, fresh(['backend/typescript/src/a.ts']), [car(1, T), car(2, 'backend/typescript/package-lock.json'), car(3, 'frontend/react/package-lock.json')]);
  assert.deepEqual(r.suspects.map((s) => s.pr).sort(), ['1', '2']);
  assert.match(r.suspects.find((s) => s.pr === '2').why, /whole-lane input/);
});

test('a car that changes a file the test READ (not loaded) is a suspect', () => {
  // 2026-12-19: adr1216-break-it-ledger reads docs/qualification/break-it-ledger.json and
  // hashes sabotage patches; it loads neither. A car editing them was invisible to blame.
  const fp = { ...fresh(['backend/typescript/src/a.ts']), reads: ['docs/qualification/break-it-ledger.json'] };
  const r = blameFile(T, fp, [car(1, 'backend/typescript/src/z.ts'), car(2, 'docs/qualification/break-it-ledger.json')]);
  assert.equal(r.verdict, 'one');
  assert.equal(r.suspects[0].pr, '2');
  assert.match(r.suspects[0].why, /loaded or read/);
  // A `reads` entry can be a DIRECTORY the test listed: a car ADDING a file under it
  // is a suspect too (Tracegate's own rule; review lane, #7068).
  const dir = { ...fresh(['backend/typescript/src/a.ts']), reads: ['docs/qualification/sabotage'] };
  const d = blameFile(T, dir, [car(1, 'docs/qualification/sabotage/new.patch'), car(2, 'docs/qualification/sabotage-notes.md')]);
  assert.deepEqual(d.suspects.map((s) => s.pr), ['1']);
});

test('no footprint is unknown, unless exactly one car ADDS the test file', () => {
  assert.equal(blameFile(T, null, [car(1, 'backend/typescript/src/a.ts'), car(2, 'docs/x.md')]).verdict, 'unknown');
  const adds = (pr, ...changed) => ({ pr: String(pr), changed, added: [T] });
  const r = blameFile(T, null, [adds(1, T), car(2, 'docs/x.md')]);
  assert.equal(r.verdict, 'one'); assert.equal(r.suspects[0].pr, '1');
  // An EDIT to an existing test is not an answer: car 2 was never judged (review lane, #6990).
  const edited = blameFile(T, null, [car(1, T), car(2, 'backend/typescript/src/a.ts')]);
  assert.equal(edited.verdict, 'unknown'); assert.deepEqual(edited.suspects.map((s) => s.pr), ['1']);
  // One car adds it and another also changes it: unknown.
  assert.equal(blameFile(T, null, [adds(1, T), car(2, T)]).verdict, 'unknown');
  // Two cars change it, or the only hit is a lane input: still unknown.
  assert.equal(blameFile(T, null, [car(1, T), car(2, T)]).verdict, 'unknown');
  assert.equal(blameFile(T, null, [car(1, 'package.json'), car(2, 'docs/x.md')]).verdict, 'unknown');
});

test('an old footprint, an unreadable car and a file outside the lanes are unknown', () => {
  const old = { modules: ['backend/typescript/src/a.ts'], recordedAt: new Date(Date.now() - 73 * 3600e3).toISOString() };
  assert.equal(blameFile(T, old, [car(1, 'backend/typescript/src/a.ts')]).verdict, 'unknown');
  assert.equal(blameFile(T, { modules: ['x'] }, [car(1, 'x')]).verdict, 'unknown', 'no recordedAt');
  assert.equal(blameFile(T, fresh(['backend/typescript/src/a.ts']), [{ pr: '1', changed: null }, car(2, 'backend/typescript/src/a.ts')]).verdict, 'unknown');
  assert.equal(blameFile('scripts/test-x.mjs', fresh([]), [car(1, 'scripts/test-x.mjs')]).verdict, 'unknown');
});

test('the train: named, narrowed, not-a-car, unknown', () => {
  const cars = [car(1), car(2), car(3)];
  const one = (pr) => ({ file: 'f', verdict: 'one', suspects: [{ pr, why: '' }] });
  const none = { file: 'g', verdict: 'none', suspects: [], reason: '' };
  assert.deepEqual(blameTrain([one('2'), one('2')], cars).among, ['2']);
  assert.equal(blameTrain([one('2'), one('2')], cars).verdict, 'named');
  const nar = blameTrain([one('2'), one('3')], cars);
  assert.equal(nar.verdict, 'narrowed'); assert.deepEqual(nar.among.sort(), ['2', '3']);
  assert.equal(blameTrain([{ file: 'f', verdict: 'several', suspects: [{ pr: '1' }, { pr: '2' }] }], cars).verdict, 'narrowed');
  assert.equal(blameTrain([none, none], cars).verdict, 'not-a-car');
  // A touched file beside an untouched one still names the car, and says so.
  const mixed = blameTrain([one('2'), none], cars);
  assert.equal(mixed.verdict, 'named'); assert.match(mixed.reason, /1 other failing file/);
  // One unjudgeable file rules nothing out.
  const unk = blameTrain([one('2'), { file: 'h', verdict: 'unknown', suspects: [], reason: 'no footprint' }], cars);
  assert.equal(unk.verdict, 'unknown'); assert.deepEqual(unk.among, ['1', '2', '3']);
  assert.equal(blameTrain([], cars).verdict, 'unknown');
});

test('GLOBAL agrees with tracegate.mjs on every whole-lane input it names', async () => {
  const tg = await import('./tracegate.mjs');
  const samples = ['package.json', 'package-lock.json', '.nvmrc', '.node-version', 'scripts/lib/tracegate-recorder.mjs', 'scripts/ci.sh', 'docs/x.md',
    'backend/typescript/package.json', 'backend/typescript/package-lock.json', 'backend/typescript/vitest.config.ts', 'backend/typescript/tsconfig.build.json', 'backend/typescript/test/setup/x.ts', 'backend/typescript/src/a.ts',
    'frontend/react/package-lock.json', 'frontend/react/vite.config.ts', 'frontend/react/vitest.config.ts', 'frontend/react/src/test/setup.ts', 'frontend/react/src/a.tsx'];
  for (const lane of ['backend', 'frontend']) for (const p of samples) assert.equal(GLOBAL[lane].test(p), tg.LANES[lane].global.test(p), `${lane}: ${p}`);
});

// ── end to end: a real git repo, a real ledger layout, a real packet ─────────
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'blame-'));
  const g = (...a) => execFileSync('git', ['-C', root, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const w = (f, t) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), t); };
  g('init', '-q', '-b', 'main');
  for (const f of ['backend/typescript/src/a.ts', 'backend/typescript/src/b.ts', 'backend/typescript/src/z.ts', T]) w(f, `// ${f}\n`);
  g('add', '-A'); g('commit', '-qm', 'base');
  const base = g('rev-parse', 'HEAD');
  const branch = (name, f) => { g('checkout', '-q', '-b', name, base); w(f, `// ${name}\n`); g('add', '-A'); g('commit', '-qm', name); const h = g('rev-parse', 'HEAD'); g('checkout', '-q', 'main'); return h; };
  const ledger = path.join(root, '.git', 'tracegate');
  const putFp = (file, modules, recordedAt = new Date().toISOString()) => {
    const blob = createHash('sha256').update(JSON.stringify(modules)).digest('hex');
    fs.mkdirSync(path.join(ledger, 'blobs'), { recursive: true });
    fs.writeFileSync(path.join(ledger, 'blobs', `${blob}.json.gz`), gzipSync(JSON.stringify(modules)));
    const d = path.join(ledger, 'fp', 'backend', createHash('sha256').update(file).digest('hex').slice(0, 32));
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `${base}.json.gz`), gzipSync(JSON.stringify({ testFile: file, commit: base, recordedAt, loaded: blob })));
  };
  return { root, base, branch, ledger, putFp, g, w };
}

test('end to end: three cars, the failing test loaded a.ts, only car 11 changed it', () => {
  const fx = fixture();
  const cars = [{ pr: 11, head: fx.branch('c11', 'backend/typescript/src/a.ts') }, { pr: 12, head: fx.branch('c12', 'backend/typescript/src/z.ts') }, { pr: 13, head: fx.branch('c13', 'docs/x.md') }];
  fx.putFp(T, [T, 'backend/typescript/src/a.ts', 'backend/typescript/src/b.ts']);
  const packets = [{ failed: [{ file: T }], moreFailed: [] }];
  const r = blame({ root: fx.root, base: 'main', cars, packets, ledger: fx.ledger });
  assert.equal(r.verdict, 'named'); assert.deepEqual(r.among, ['11']);
  // A car is judged on its OWN change: main moving under it adds nothing to it.
  fx.w('backend/typescript/src/b.ts', '// main moved\n'); fx.g('add', '-A'); fx.g('commit', '-qm', 'main moves');
  assert.deepEqual(carChanges(fx.root, 'main', cars[1].head), ['backend/typescript/src/z.ts']);
  assert.equal(carChanges(fx.root, 'main', '0'.repeat(40)), null);
  // Added apart from edited: car 13 adds docs/x.md, car 11 edits a file that was there.
  assert.deepEqual(carDiff(fx.root, 'main', cars[2].head), { changed: ['docs/x.md'], added: ['docs/x.md'] });
  assert.deepEqual(carDiff(fx.root, 'main', cars[0].head).added, []);
  // A test that a car only RENAMES is not added by it.
  fx.g('checkout', '-q', '-b', 'c16', fx.base); fx.g('mv', T, 'backend/typescript/test/moved.test.ts'); fx.g('commit', '-qm', 'c16');
  const h16 = fx.g('rev-parse', 'HEAD'); fx.g('checkout', '-q', 'main');
  assert.deepEqual(carDiff(fx.root, 'main', h16).added, []);
  assert.deepEqual(carDiff(fx.root, 'main', h16).changed.sort(), ['backend/typescript/test/a.test.ts', 'backend/typescript/test/moved.test.ts']);
  // A NEW failing test with no footprint names the car that adds it; an edited one names nobody.
  const NEW = 'backend/typescript/test/new.test.ts';
  const withNew = [...cars, { pr: 14, head: fx.branch('c14', NEW) }, { pr: 15, head: fx.branch('c15', T) }];
  assert.deepEqual(blame({ root: fx.root, base: 'main', cars: withNew, packets: [{ failed: [{ file: NEW }] }], ledger: fx.ledger }).among, ['14']);
  fs.rmSync(path.join(fx.ledger, 'fp'), { recursive: true, force: true });
  assert.equal(blame({ root: fx.root, base: 'main', cars: withNew, packets: [{ failed: [{ file: T }] }], ledger: fx.ledger }).verdict, 'unknown');
  // No footprint for the file: unknown, every car still in play.
  const r2 = blame({ root: fx.root, base: 'main', cars, packets: [{ failed: [{ file: 'backend/typescript/test/none.test.ts' }] }], ledger: fx.ledger });
  assert.equal(r2.verdict, 'unknown'); assert.deepEqual(r2.among, ['11', '12', '13']);
  fs.rmSync(fx.root, { recursive: true, force: true });
});

test('the CLI: predict logs a row and exits 0, with no packet too; actual and score close the loop', () => {
  const fx = fixture();
  const h11 = fx.branch('c11', 'backend/typescript/src/a.ts'), h12 = fx.branch('c12', 'backend/typescript/src/z.ts');
  fx.putFp(T, [T, 'backend/typescript/src/a.ts']);
  const head = 'a'.repeat(40);
  const pk = path.join(fx.root, 'packets.json');
  fs.writeFileSync(pk, JSON.stringify([{ id: `backend-${head.slice(0, 12)}-x`, at: new Date().toISOString(), head, failed: [{ file: T }] }]));
  const run = (args, env = {}) => execFileSync('node', [path.join(HERE, 'train-blame.mjs'), ...args, '--root', fx.root, '--ledger', fx.ledger], { encoding: 'utf8', env: { ...process.env, ...env } });
  const out = run(['predict', '--head', head, '--base', 'main', '--train', 't1', '--cars', `11=${h11},#12=${h12}`], { OPENWOP_TRAIN_PACKETS_FILE: pk });
  assert.match(out, /blame \(advisory\): named #11/);
  // No packet for the commit: unknown, still exit 0, still logged.
  assert.match(run(['predict', '--head', 'b'.repeat(40), '--base', 'main', '--train', 't2', '--cars', `11=${h11}`], { OPENWOP_TRAIN_PACKETS_FILE: pk }), /unknown — no red packet/);
  run(['actual', '--train', 't1', '--culprits', '#11']);
  run(['actual', '--train', 't2']);
  const rows = readLog(fx.ledger);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[0].among, ['11']); assert.deepEqual(rows[0].cars, ['11', '12']);
  const s = JSON.parse(run(['score', '--json']));
  assert.equal(s.trains, 1); assert.equal(s.oneCar, 1); assert.deepEqual(s.named, { n: 1, right: 1 }); assert.equal(s.unknown, 0); assert.equal(s.wrong.length, 0);
  // A usage error is the only non-zero exit.
  assert.throws(() => run(['predict', '--head', head]), /usage|status 2|Command failed/);
  fs.rmSync(fx.root, { recursive: true, force: true });
});

test('a red outside the test lanes is blamed by its failed stage (no packet)', () => {
  const c = (pr, changed, added = []) => ({ pr: String(pr), changed, added });
  const cars = [c(1, ['backend/typescript/test/new.test.ts'], ['backend/typescript/test/new.test.ts']), c(2, ['frontend/react/src/App.tsx']), c(3, ['scripts/ci.sh']), c(4, ['docs/x.md'])];
  const adm = blameStages(['test admission: a NEW test file names the break only it catches (grandfather list may only shrink)'], cars);
  assert.equal(adm.verdict, 'named'); assert.deepEqual(adm.among, ['1']);
  // An EDITED test file is not a new one: the admission check does not judge it.
  assert.equal(blameStages(['test admission: x'], [c(5, ['backend/typescript/test/old.test.ts'])]).verdict, 'not-a-car');
  assert.deepEqual(blameStages(['frontend: lint + build + unit-test types — background result (ADR 0863 D7)', 'frontend-static'], cars).among, ['2']);
  assert.deepEqual(blameStages(['selftests', 'deploy gates + contention detector: background result (ADR 0863 D6)'], cars).among, ['3']);
  assert.deepEqual(blameStages(['frontend-static', 'selftests'], cars).among.sort(), ['2', '3']);
  // A stage with no rule, or a suite red with no packet, is unknown: never a guess.
  assert.equal(blameStages(['chain packs: content changed ⇒ version bumped'], cars).verdict, 'unknown');
  assert.equal(blameStages(['backend: vitest (OPENWOP_SKIP_TESTCONTAINERS=1, as in CI)'], cars).verdict, 'unknown');
  assert.equal(blameStages(['selftests'], [c(9, null)]).verdict, 'unknown');
});

test('readFailedStages: the LATEST run on the head since the gate began, killed and slot rows ignored', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'stages-'));
  const f = path.join(d, 'st.tsv'); const h = 'abcdef123456';
  const row = (at, run, name, rc, kind = 'step', head = h + '7890') => [at, run, head, 'full', kind, name, 0, 1, rc].join('\t');
  fs.writeFileSync(f, [
    row('2026-12-21T21:00:00Z', 'r0', 'selftests', 1, 'lane-total'),             // before the gate began
    row('2026-12-21T21:30:00Z', 'r1', 'test admission: x', 1),
    row('2026-12-21T21:30:01Z', 'r1', 'backend: typecheck (tsc --noEmit)', 0),
    row('2026-12-21T21:40:00Z', 'r2', 'frontend-static', 1, 'lane-total'),
    row('2026-12-21T21:40:01Z', 'r2', 'heavy slot: one heavy step at a time machine-wide (ADR 1166 D2)', 143),
    row('2026-12-21T21:40:02Z', 'r2', 'gate', 1, 'run-total'),
    row('2026-12-21T21:50:00Z', 'r3', 'selftests', 1, 'lane-total', 'ffffff000000'), // another head
    row('2026-12-21T22:00:00Z', 'r4', 'heavy slot: one heavy step at a time machine-wide (ADR 1166 D2)', 143), // a later run, killed: it does not hide r2
  ].join('\n') + '\n');
  assert.deepEqual(readFailedStages({ head: h, since: '2026-12-21T21:25:00Z', file: f }), ['frontend-static']);
  assert.deepEqual(readFailedStages({ head: 'nothere00000', since: '', file: f }), []);
  assert.deepEqual(readFailedStages({ head: h, since: '', file: path.join(d, 'missing.tsv') }), []);
  fs.rmSync(d, { recursive: true, force: true });
});

test('the CLI: with no packet, predict blames from the stage log', () => {
  const fx = fixture();
  const h21 = fx.branch('c21', 'backend/typescript/test/brand-new.test.ts'), h22 = fx.branch('c22', 'docs/y.md');
  const head = 'c'.repeat(40);
  const st = path.join(fx.root, 'st.tsv');
  fs.writeFileSync(path.join(fx.root, 'none.json'), '[]');
  fs.writeFileSync(st, [new Date().toISOString(), 'r1', head.slice(0, 12), 'full', 'step', 'test admission: a NEW test file names the break only it catches', 0, 1, 1].join('\t') + '\n');
  const out = execFileSync('node', [path.join(HERE, 'train-blame.mjs'), 'predict', '--head', head, '--base', 'main', '--train', 't9', '--cars', `21=${h21},22=${h22}`, '--root', fx.root, '--ledger', fx.ledger],
    { encoding: 'utf8', env: { ...process.env, OPENWOP_TRAIN_PACKETS_FILE: path.join(fx.root, 'none.json'), OPENWOP_STAGE_TIMES_FILE: st } });
  assert.match(out, /named #21 .*no red packet; from the failed stage/);
  fs.rmSync(fx.root, { recursive: true, force: true });
});

test('score: a culprit the prediction would have ruled out is WRONG, in every verdict', () => {
  const p = (train, verdict, among, cars = ['1', '2', '3', '4']) => ({ kind: 'predict', train, verdict, among, cars });
  const a = (train, among) => ({ kind: 'actual', train, among });
  const s = score([
    p('t1', 'named', ['1']), a('t1', ['1']),
    p('t2', 'named', ['1']), a('t2', ['2']),               // wrong car
    p('t3', 'narrowed', ['1', '2']), a('t3', ['2']),        // right, 2 of 4 ruled out
    p('t4', 'narrowed', ['1', '2']), a('t4', ['3']),        // the culprit was ruled out
    p('t5', 'not-a-car', []), a('t5', []),
    p('t6', 'not-a-car', []), a('t6', ['4']),               // there was a culprit
    p('t7', 'unknown', ['1', '2', '3', '4']), a('t7', ['1']),
    p('t8', 'named', ['1']),                                // no bisect result: not scored
    p('t1', 'named', ['9']),                                // a later prediction for a scored train: ignored
    p('t9', 'named', ['1'], ['1']), a('t9', ['1']),         // one car: right by construction, not scored
  ]);
  assert.equal(s.oneCar, 1);
  assert.equal(s.trains, 7);
  assert.deepEqual(s.named, { n: 2, right: 1 });
  assert.deepEqual(s.narrowed, { n: 2, right: 1, ruledOut: 2, of: 8 });
  assert.deepEqual(s.notACar, { n: 2, right: 1 });
  assert.equal(s.unknown, 1);
  assert.deepEqual(s.wrong.sort(), ['t2', 't4', 't6']);
});

test('logRow keeps one row per line whatever the reason holds', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'blame-log-'));
  logRow(d, { kind: 'predict', train: 't', head: 'h', cars: ['1'], verdict: 'named', among: ['1'], reason: 'a\tb\nc' });
  const rows = readLog(d);
  assert.equal(rows.length, 1); assert.equal(rows[0].reason, 'a b c');
  fs.rmSync(d, { recursive: true, force: true });
});

// ADR 1253 D6: a red MAIN. Which open PRs change what the failing tests depend on?
test('touching: the open PRs that change what the failing tests of a red main load are the candidates', () => {
  const fx = fixture();
  const U = 'backend/typescript/test/u.test.ts';
  fx.putFp(T, [T, 'backend/typescript/src/a.ts']);
  const open = [
    { pr: '21', changed: ['backend/typescript/src/a.ts'] },  // changes what T loaded
    { pr: '22', changed: ['docs/x.md'] },                    // unrelated
    { pr: '23', changed: [U] },                              // changes the other failing test itself
  ];
  const r = touching([T, U], open, fx.ledger);
  assert.deepEqual(r.among, ['21', '23']);
  assert.deepEqual(r.unknown, [U]);                          // no footprint for U: not judged beyond its direct touchers
  // The CLI reads the open PRs from a file and prints JSON (what drain-backlog.sh parses).
  const cars = path.join(fx.root, 'cars.json'); fs.writeFileSync(cars, JSON.stringify(open));
  const out = execFileSync('node', [path.join(HERE, 'train-blame.mjs'), 'touching', '--root', fx.root, '--files', `${T},${U}`, '--cars-json', cars, '--json'], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), { among: ['21', '23'], unknown: [U] });
  fs.rmSync(fx.root, { recursive: true, force: true });
});
