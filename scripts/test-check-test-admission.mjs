/**
 * Behaviour test for scripts/check-test-admission.mjs.
 *
 * Each case builds a throwaway tree with NO .git, so the check walks the
 * directory and its shrink-only leg (which needs origin/main) is not exercised
 * here. That leg is covered by the last case, in a real temporary git repo.
 *
 * Run: node --test scripts/test-check-test-admission.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHECK = join(dirname(fileURLToPath(import.meta.url)), 'check-test-admission.mjs');
const LIST = 'docs/steward/test-admission-grandfather.txt';

const CAP = 'docs/steward/test-file-cap.txt';
function tree(input) {
  // Every full-repo fixture carries a roomy cap unless the case sets its own.
  const files = LIST in input && !(CAP in input) ? { ...input, [CAP]: '100\n' } : input;
  const root = mkdtempSync(join(tmpdir(), 'test-admission-'));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}
function run(root, ...extra) {
  const r = spawnSync('node', [CHECK, '--root', root, ...extra], { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const SRC = { 'src/pay.ts': 'export const fee = (n: number) => n * 2;\n' };
const STATEMENT = '// unique-kill: src/pay.ts — dropping the multiplier in fee() returns the input unchanged\n';

test('a grandfathered file needs no statement', () => {
  const root = tree({ ...SRC, 'test/old.test.ts': 'it("x", () => {});\n', [LIST]: 'test/old.test.ts\n' });
  const r = run(root);
  rmSync(root, { recursive: true });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /1 grandfathered, 0 admitted/);
});

test('a new file with no statement is refused, and named', () => {
  const root = tree({ ...SRC, 'test/new.test.ts': 'it("x", () => {});\n', [LIST]: '\n' });
  const r = run(root);
  rmSync(root, { recursive: true });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /test\/new\.test\.ts/);
  assert.match(r.out, /no `unique-kill:` statement/);
});

test('a new file whose statement names a real product file is admitted', () => {
  const root = tree({ ...SRC, 'test/new.test.ts': `${STATEMENT}it("x", () => {});\n`, [LIST]: '\n' });
  const r = run(root);
  rmSync(root, { recursive: true });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /0 grandfathered, 1 admitted/);
});

test('a statement naming a file that does not exist is refused', () => {
  const body = '// unique-kill: src/gone.ts — dropping the multiplier in fee() returns the input unchanged\n';
  const root = tree({ ...SRC, 'test/new.test.ts': body, [LIST]: '\n' });
  const r = run(root);
  rmSync(root, { recursive: true });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /not a file in this repo/);
});

test('a statement naming a test file is refused', () => {
  const body = '// unique-kill: test/old.test.ts — dropping the multiplier in fee() returns the input unchanged\n';
  const root = tree({ ...SRC, 'test/old.test.ts': '', 'test/new.test.ts': body, [LIST]: 'test/old.test.ts\n' });
  const r = run(root);
  rmSync(root, { recursive: true });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /which is a test/);
});

test('a statement with a one-word description is refused', () => {
  const root = tree({ ...SRC, 'test/new.test.ts': '// unique-kill: src/pay.ts — fee breaks\n', [LIST]: '\n' });
  const r = run(root);
  rmSync(root, { recursive: true });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /at least 40/);
});

test('a statement below the header window does not count', () => {
  const body = `${'// filler\n'.repeat(60)}${STATEMENT}`;
  const root = tree({ ...SRC, 'test/new.test.ts': body, [LIST]: '\n' });
  const r = run(root);
  rmSync(root, { recursive: true });
  assert.equal(r.code, 1, r.out);
});

test('an adopter bundle (neither steward marker) skips', () => {
  const root = tree({ ...SRC, 'test/new.test.ts': 'it("x", () => {});\n' });
  const r = run(root);
  rmSync(root, { recursive: true });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /SKIPPED — adopter bundle/);
});

// Review lane, #6973: the skip used to key on the list being absent, so a PR
// that deleted the list switched the gate off and read green.
test('the full repo with the list deleted FAILS (docs/steward present)', () => {
  const root = tree({ ...SRC, 'test/new.test.ts': 'it("x", () => {});\n', 'docs/steward/TODO.md': '' });
  const r = run(root);
  rmSync(root, { recursive: true });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /is missing, and this is the full repo/);
});

test('the full repo with the list deleted FAILS (only the steward test lane present)', () => {
  const root = tree({ ...SRC, 'test/new.test.ts': 'it("x", () => {});\n', 'backend/typescript/test/steward/x.test.ts': '' });
  const r = run(root);
  rmSync(root, { recursive: true });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /is missing, and this is the full repo/);
});

test('a stale line is reported, not failed, and --prune removes it', () => {
  const root = tree({ ...SRC, 'test/old.test.ts': '', [LIST]: 'test/old.test.ts\ntest/deleted.test.ts\n' });
  const before = run(root);
  const pruned = run(root, '--prune');
  const after = run(root);
  rmSync(root, { recursive: true });
  assert.equal(before.code, 0, before.out);
  assert.match(before.out, /1 stale/);
  assert.match(pruned.out, /pruned 1 stale/);
  assert.match(after.out, /0 stale/);
});

test('adding a line to the list is refused when origin/main has the list (shrink-only)', () => {
  const root = tree({ ...SRC, 'test/old.test.ts': '', [LIST]: 'test/old.test.ts\n' });
  const git = (...a) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  writeFileSync(join(root, 'test/new.test.ts'), 'it("x", () => {});\n');
  writeFileSync(join(root, LIST), 'test/old.test.ts\ntest/new.test.ts\n');
  git('add', '.');
  const r = run(root);
  rmSync(root, { recursive: true });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /gained 1 line/);
});

test('over the cap FAILS even when the new file carries a statement', () => {
  const root = tree({ ...SRC, 'test/old.test.ts': '', 'test/new.test.ts': `${STATEMENT}it("x", () => {});\n`, [LIST]: 'test/old.test.ts\n', [CAP]: '1\n' });
  const r = run(root);
  rmSync(root, { recursive: true });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /2 test files, and the cap is 1/);
});

test('at the cap passes, and reports the room left', () => {
  const root = tree({ ...SRC, 'test/old.test.ts': '', [LIST]: 'test/old.test.ts\n', [CAP]: '1\n' });
  const r = run(root);
  rmSync(root, { recursive: true });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Cap 1 \(0 free\)/);
});

test('a deleted cap file FAILS', () => {
  const root = tree({ ...SRC, 'test/old.test.ts': '', [LIST]: 'test/old.test.ts\n', [CAP]: '1\n' });
  rmSync(join(root, CAP));
  const r = run(root);
  rmSync(root, { recursive: true });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /test-file-cap\.txt is missing/);
});

test('--set-cap lowers the cap and refuses to raise it', () => {
  const root = tree({ ...SRC, 'test/old.test.ts': '', [LIST]: 'test/old.test.ts\n', [CAP]: '5\n' });
  const lowered = run(root, '--set-cap');
  writeFileSync(join(root, 'test/second.test.ts'), `${STATEMENT}`);
  const raised = run(root, '--set-cap');
  rmSync(root, { recursive: true });
  assert.match(lowered.out, /cap set to 1 \(was 5\)/);
  assert.equal(raised.code, 2, raised.out);
  assert.match(raised.out, /would RAISE the cap/);
});

test('raising the cap file is refused when origin/main has a lower one', () => {
  const root = tree({ ...SRC, 'test/old.test.ts': '', [LIST]: 'test/old.test.ts\n', [CAP]: '1\n' });
  const git = (...a) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  writeFileSync(join(root, CAP), '9\n');
  git('add', '.');
  const r = run(root);
  rmSync(root, { recursive: true });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /was raised \(1 -> 9\)/);
});
