// ADR 1253 D1 / P1 — stage keys and the shadow replay.
//
// Why this exists: a stage key that fails to change when a declared input
// changes would, once reuse is on, skip a stage that had to run. A replay that
// counts a red or a dirty-tree run as reusable would report savings that are not
// there and hide the mismatches that disqualify a scope.
//
// Sabotage-witnessed 2026-12-18: dropping the `always` paths from scopeOf()
// reddens "a change to the gate's own scripts"; hashing only the path names in
// keyAt() reddens "a declared input"; treating a prior red as reusable reddens
// "a red is never reused"; not skipping `+dirty` heads reddens "dirty and unknown".
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { keyAt, loadInputs, scopeOf, shadow } from './stage-verdicts.mjs';

const repo = mkdtempSync(join(tmpdir(), 'stage-verdicts-'));
after(() => rmSync(repo, { recursive: true, force: true }));
const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...a], { encoding: 'utf8' }).trim();
function commit(files) {
  for (const [p, body] of Object.entries(files)) { mkdirSync(join(repo, p, '..'), { recursive: true }); writeFileSync(join(repo, p), body); }
  g('add', '-A'); g('commit', '-q', '-m', 'x');
  return g('rev-parse', '--short=12', 'HEAD');
}
execFileSync('git', ['init', '-q', repo]);
const c1 = commit({ 'frontend/a.ts': '1', 'backend/b.ts': '1', 'scripts/ci.sh': '1' });
const c2 = commit({ 'frontend/a.ts': '2' });
const c3 = commit({ 'scripts/ci.sh': '2' });

const inputs = { always: ['scripts'], stages: [{ name: '^fe$', inputs: ['frontend'], status: 'candidate', re: /^fe$/ }, { name: '^be$', inputs: ['backend'], status: 'candidate', re: /^be$/ }] };
const fe = scopeOf(inputs, 'fe').paths;
const be = scopeOf(inputs, 'be').paths;

test('a declared input that changes moves the key; an undeclared one does not', () => {
  assert.notEqual(keyAt(repo, c1, fe), keyAt(repo, c2, fe));
  assert.equal(keyAt(repo, c1, be), keyAt(repo, c2, be));
  assert.notEqual(keyAt(repo, c1, null), keyAt(repo, c2, null));
});

test("a change to the gate's own scripts moves every key", () => {
  assert.notEqual(keyAt(repo, c2, be), keyAt(repo, c3, be));
  assert.notEqual(keyAt(repo, c2, fe), keyAt(repo, c3, fe));
});

test('a path that does not exist keys differently from one that does, and an unknown commit throws', () => {
  assert.notEqual(keyAt(repo, c1, ['backend', 'nope']), keyAt(repo, c1, ['backend', 'frontend']));
  assert.throws(() => keyAt(repo, 'deadbeefdead', be));
  assert.throws(() => keyAt(repo, 'deadbeefdead', null));
});

test('an unmatched stage has no scope: it is keyed on the whole tree', () => {
  assert.equal(scopeOf(inputs, 'e2e'), null);
});

const row = (run, at, head, kind, name, secs, rc = 0) => ({ at, run, head, mode: 'full', kind, name, start: 0, secs, rc });
function gate(run, at, head, { feRc = 0 } = {}) {
  return [row(run, at, head, 'step', 'fe', 100, feRc), row(run, at, head, 'step', 'be', 900), row(run, at, head, 'step', 'e2e', 50), row(run, at, head, 'run-total', 'gate', 1050, feRc)];
}
const by = (s, name) => s.stages.find((x) => x.name === name);

test('shadow: a stage is reusable only where its own key was already green', () => {
  const rows = [...gate('r1', '2026-12-01T00:00:00Z', c1), ...gate('r2', '2026-12-02T00:00:00Z', c2), ...gate('r3', '2026-12-03T00:00:00Z', c2)];
  const s = shadow(rows, { cwd: repo, inputs });
  assert.equal(s.runs, 3);
  assert.deepEqual([by(s, 'be').reusable, by(s, 'be').savedSecs], [2, 1800]); // backend untouched since r1
  assert.deepEqual([by(s, 'fe').reusable, by(s, 'fe').savedSecs], [1, 100]); // frontend changed at c2
  assert.deepEqual([by(s, 'e2e').reusable, by(s, 'e2e').scope], [1, 'whole-tree']); // identical tree only
  const w = shadow(rows, { cwd: repo, inputs, wholeTreeOnly: true });
  assert.equal(by(w, 'be').reusable, 1);
});

test('shadow: a red is never reused, and the same key with a different verdict is a mismatch', () => {
  const rows = [...gate('r1', '2026-12-01T00:00:00Z', c2, { feRc: 1 }), ...gate('r2', '2026-12-02T00:00:00Z', c2, { feRc: 1 }), ...gate('r3', '2026-12-03T00:00:00Z', c2)];
  const s = shadow(rows, { cwd: repo, inputs });
  assert.deepEqual([by(s, 'fe').reusable, by(s, 'fe').mismatches, by(s, 'fe').savedSecs], [0, 1, 0]);
});

test('shadow: dirty and unknown-commit runs are skipped and counted, incomplete runs ignored', () => {
  const rows = [...gate('r1', '2026-12-01T00:00:00Z', c1), ...gate('r2', '2026-12-02T00:00:00Z', `${c1}+dirty`), ...gate('r3', '2026-12-03T00:00:00Z', 'deadbeefdead'), row('r4', '2026-12-04T00:00:00Z', c1, 'step', 'be', 900)];
  const s = shadow(rows, { cwd: repo, inputs });
  assert.deepEqual([s.runs, s.skippedDirty, s.skippedUnknownCommit], [1, 1, 1]);
  assert.equal(by(s, 'be').reusable, 0);
});

test('the committed declarations load, and every narrowed scope is still only a candidate', () => {
  const real = loadInputs();
  assert.ok(real.always.includes('scripts'));
  assert.ok(real.stages.length > 0);
  for (const s of real.stages) assert.equal(s.status, 'candidate', `${s.name}: a scope may not be promoted without a read trace and a sabotage witness (ADR 1253 D1)`);
  assert.equal(scopeOf(real, 'frontend-static').status, 'candidate');
  assert.equal(scopeOf(real, 'e2e: anything'), null);
});
