// ADR 1252 D3 — behaviour test for this repo's train version allocator
// (scripts/lib/train-allocate-versions.mjs), in a throwaway git repo shaped like
// this one: an app pack with a schema `$id`, its pin in packPins.ts, and an
// upstream pack the allocator must leave alone. It runs the hook the way
// merge-train.sh does: after each car merges into the train, from the train tree.
//   node --test scripts/test-train-allocate-versions.mjs
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), 'lib/train-allocate-versions.mjs');
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const PACK = 'packs/feature.demo.nodes';
const UP = 'packs/core.openwop.demo';
const PINS = 'backend/typescript/src/features/packPins.ts';

function repo() {
  const r = mkdtempSync(join(tmpdir(), 'train-alloc-'));
  dirs.push(r);
  const g = (...a) => execFileSync('git', ['-C', r, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const w = (rel, text) => { mkdirSync(dirname(join(r, rel)), { recursive: true }); writeFileSync(join(r, rel), text); };
  const rd = (rel) => readFileSync(join(r, rel), 'utf8');
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); g('config', 'commit.gpgsign', 'false');
  const src = (a, b) => `export const a = ${a};\n// one\n// two\n// three\n// four\nexport const b = ${b};\n`;
  const pack = (v, extra = '') => `{\n  "name": "feature.demo.nodes",\n  "version": "${v}",\n  "nodes": [${extra}]\n}\n`;
  w(`${PACK}/pack.json`, pack('1.0.0'));
  w(`${PACK}/schemas/a.input.json`, '{\n  "$id": "https://packs.openwop.dev/feature.demo.nodes/1.0.0/a.input.json"\n}\n');
  w(`${PACK}/index.mjs`, src(1, 2));
  w(`${UP}/pack.json`, '{\n  "name": "core.openwop.demo",\n  "version": "2.0.0"\n}\n');
  w(PINS, "export const PACK_PINS = {\n  'feature.demo.nodes': '1.0.0',\n};\n");
  g('add', '-A'); g('commit', '-q', '-m', 'base');
  const commit = (msg) => { g('add', '-A'); g('commit', '-q', '-m', msg); return g('rev-parse', 'HEAD').trim(); };
  const hook = (...a) => execFileSync(process.execPath, [HOOK, ...a], { cwd: r, encoding: 'utf8', env: { ...process.env, OPENWOP_TRAIN_GATE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  return { r, g, w, rd, pack, src, commit, hook };
}

/** A car: a branch off main that edits the pack, then the train merges it and runs the hook as merge-train.sh does. */
function car(t, name, edit) {
  t.g('checkout', '-q', '-b', name, 'main');
  edit();
  const head = t.commit(name);
  return head;
}
function board(t, head) {
  const before = t.g('rev-parse', 'HEAD').trim();
  let conflicted = false;
  try { t.g('merge', '-q', '--no-ff', '--no-edit', head); } catch { conflicted = true; }
  if (conflicted) {
    t.hook('resolve', before, head, 'main');
    t.g('-c', 'core.editor=true', 'commit', '-q', '--no-edit');
  }
  const out = t.hook('allocate', before, head, 'main');
  if (t.g('status', '--porcelain', '--untracked-files=no').trim()) t.commit(`train: allocate versions for ${head.slice(0, 7)}`);
  return out;
}

test('two cars that each bump the same pack to the same version land under different versions', () => {
  const t = repo();
  const A = car(t, 'a', () => { t.w(`${PACK}/pack.json`, t.pack('1.0.1')); t.w(`${PACK}/index.mjs`, t.src(10, 2)); });
  const B = car(t, 'b', () => { t.w(`${PACK}/pack.json`, t.pack('1.0.1')); t.w(`${PACK}/index.mjs`, t.src(1, 20)); });
  t.g('checkout', '-q', '-b', 'train', 'main');
  assert.equal(board(t, A).trim(), '', 'the first car is already above the train: nothing to allocate');
  const out = board(t, B);
  assert.match(out, /feature\.demo\.nodes: 1\.0\.1 -> 1\.0\.2 \(patch; the train before this car had 1\.0\.1\)/);
  assert.equal(JSON.parse(t.rd(`${PACK}/pack.json`)).version, '1.0.2');
  assert.match(t.rd(`${PACK}/schemas/a.input.json`), /feature\.demo\.nodes\/1\.0\.2\/a\.input\.json/);
  assert.match(t.rd(PINS), /'feature\.demo\.nodes': '1\.0\.2'/);
  assert.equal(JSON.parse(t.rd(`${UP}/pack.json`)).version, '2.0.0', 'an upstream pack is never allocated');
});

test("a conflict only in the version line is resolved to the train's side, then allocated at the author's level", () => {
  const t = repo();
  const A = car(t, 'a', () => { t.w(`${PACK}/pack.json`, t.pack('1.1.0')); t.w(`${PACK}/index.mjs`, t.src(10, 2)); });
  const B = car(t, 'b', () => { t.w(`${PACK}/pack.json`, t.pack('1.0.1')); t.w(`${PACK}/index.mjs`, t.src(1, 20)); });
  t.g('checkout', '-q', '-b', 'train', 'main');
  board(t, A);
  const out = board(t, B);
  assert.match(out, /1\.1\.0 -> 1\.1\.1 \(patch/);
  assert.equal(JSON.parse(t.rd(`${PACK}/pack.json`)).version, '1.1.1');
  assert.match(t.rd(PINS), /'feature\.demo\.nodes': '1\.1\.1'/);
});

test('a conflict in more than versions is refused: it is the author\'s', () => {
  const t = repo();
  const A = car(t, 'a', () => { t.w(`${PACK}/index.mjs`, t.src(10, 2)); t.w(`${PACK}/pack.json`, t.pack('1.0.1')); });
  const B = car(t, 'b', () => { t.w(`${PACK}/index.mjs`, t.src(11, 2)); t.w(`${PACK}/pack.json`, t.pack('1.0.1')); });
  t.g('checkout', '-q', '-b', 'train', 'main');
  board(t, A);
  const before = t.g('rev-parse', 'HEAD').trim();
  assert.throws(() => t.g('merge', '-q', '--no-ff', '--no-edit', B));
  assert.throws(() => t.hook('resolve', before, B, 'main'), /a conflict in more than pack versions/);
});

test('scope relaxes nothing: an author in this repo still bumps every pack they change', () => {
  const t = repo();
  assert.equal(t.hook('scope').trim(), '');
});

const LOG = (...fixed) => `# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n${fixed.join('\n\n')}\n\n### Changed\n\n- **Old change.**\n`;
/** Two cars that each write CHANGELOG.md, the first one merged and the second one's merge left in conflict. */
function logClash(a, b) {
  const t = repo();
  t.w('CHANGELOG.md', LOG('- **Old fix.** It works.'));
  t.commit('changelog');
  const A = car(t, 'a', () => t.w('CHANGELOG.md', a));
  const B = car(t, 'b', () => t.w('CHANGELOG.md', b));
  t.g('checkout', '-q', '-b', 'train', 'main');
  board(t, A);
  return { t, B };
}

test('two cars that each add a changelog entry at one place both keep their entry', () => {
  const { t, B } = logClash(LOG('- **Fix A.** One.', '- **Old fix.** It works.'), LOG('- **Fix B.** Two.', '- **Old fix.** It works.'));
  board(t, B);
  assert.equal(t.rd('CHANGELOG.md'), LOG('- **Fix A.** One.', '- **Fix B.** Two.', '- **Old fix.** It works.'));
});

test('a changelog conflict that edits or removes an existing line is refused', () => {
  const edited = logClash(LOG('- **Old fix.** It works well.'), LOG('- **Old fix.** It works, mostly.'));
  assert.throws(() => board(edited.t, edited.B), /CHANGELOG\.md: a conflict in more than added entries/);
  const removed = logClash(LOG('- **Old fix, reworded.**'), LOG('- **Fix B.** Two.'));
  assert.throws(() => board(removed.t, removed.B), /CHANGELOG\.md: a conflict in more than added entries/);
});

test('a changelog conflict that brings its own heading is refused', () => {
  const at = (x) => LOG('- **Old fix.** It works.').replace('### Changed', `${x}\n\n### Changed`);
  const { t, B } = logClash(at('### Security\n\n- **A.**'), at('### Removed\n\n- **B.**'));
  assert.throws(() => board(t, B), /CHANGELOG\.md: a conflict in more than added entries/);
});

test('a changelog conflict where one car continues an existing entry is refused, either way round', () => {
  const more = LOG('- **Old fix.** It works.\n  And on phones.');
  const added = LOG('- **Old fix.** It works.\n- **Fix B.** Two.');
  for (const [a, b] of [[more, added], [added, more]]) {
    const { t, B } = logClash(a, b);
    assert.throws(() => board(t, B), /CHANGELOG\.md: a conflict in more than added entries/);
  }
});

test('a changelog conflict inside an entry is refused', () => {
  const t = repo();
  const long = (x) => LOG(`- **Old fix.** It works.\n${x}  Its second line.`);
  t.w('CHANGELOG.md', long(''));
  t.commit('changelog');
  const A = car(t, 'a', () => t.w('CHANGELOG.md', long('- **Fix A.** One.\n')));
  const B = car(t, 'b', () => t.w('CHANGELOG.md', long('- **Fix B.** Two.\n')));
  t.g('checkout', '-q', '-b', 'train', 'main');
  board(t, A);
  assert.throws(() => board(t, B), /CHANGELOG\.md: a conflict in more than added entries/);
});

test('a changelog conflict where both cars add the same entry, or one title in two wordings, is refused', () => {
  const old = '- **Old fix.** It works.';
  for (const [ours, theirs] of [
    ['- **Fix A.** One.', '- **Fix B.** Two.\n- **Fix A.** One.'],
    ['- **Fix A.** One.', '- **Fix A.** Said another way.'],
    ['- Fix A, with no title.', '- **Fix B.** Two.\n- Fix A, with no title.'],
  ]) {
    const { t, B } = logClash(LOG(`${ours}\n${old}`), LOG(`${theirs}\n${old}`));
    assert.throws(() => board(t, B), /CHANGELOG\.md: a conflict in more than added entries/);
  }
});

test('two added entries in another file are still refused', () => {
  const t = repo();
  const A = car(t, 'a', () => t.w('NOTES.md', 'a\n'));
  const B = car(t, 'b', () => t.w('NOTES.md', 'b\n'));
  t.g('checkout', '-q', '-b', 'train', 'main');
  board(t, A);
  assert.throws(() => board(t, B), /NOTES\.md: a conflict in more than pack versions/);
});
