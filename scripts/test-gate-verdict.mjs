// ADR 1253 D1: the whole-gate verdict (scripts/lib/gate-verdict.sh + its two call sites in ci.sh).
// Run: node --test scripts/test-gate-verdict.mjs
// The mini gate is built from ci.sh's OWN lines, so an edit there is tested here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CI = fs.readFileSync(path.join(HERE, 'ci.sh'), 'utf8');
function fromCi(startRe, endRe) {
  const lines = CI.split('\n');
  const a = lines.findIndex((l) => startRe.test(l));
  assert.ok(a >= 0, `ci.sh no longer has a line matching ${startRe}`);
  if (!endRe) return lines[a];
  const b = lines.findIndex((l, i) => i > a && endRe.test(l));
  assert.ok(b > a, `ci.sh: no end ${endRe} after ${startRe}`);
  return lines.slice(a, b + 1).join('\n');
}
const EARLY = fromCi(/^GATE_REUSE_HIT=""$/, /^fi$/);
const SHADOW_NOTE = fromCi(/^  if \[ -n "\$\{GATE_REUSE_HIT:-\}" \]; then$/, /^  fi$/);
const TRAP = fromCi(/^trap 'rc=\$\?; .*gate_verdict_record.*' EXIT$/);
const LIB = fs.readFileSync(path.join(HERE, 'lib/gate-verdict.sh'), 'utf8');

test('this log can never skip a gate: no enforce mode, no exit in the lookup, the record after the verdict is known', () => {
  assert.doesNotMatch(EARLY, /\bexit\b|\breturn\b|enforce/, 'the lookup block cannot end the gate');
  assert.doesNotMatch(LIB.replace(/^\s*#.*$/gm, ''), /enforce|\bexit\b/, 'the library has no enforce mode and never exits');
  assert.ok(CI.indexOf('GATE_REUSE_HIT=""') > CI.indexOf('pin_node "$ROOT"'), 'after Node is pinned (the key holds node --version)');
  assert.match(TRAP, /^trap 'rc=\$\?; statics_summary; .*gate_verdict_record "\$rc" "\$ROOT" \|\| true; fi; .*exit \$rc' EXIT$/);
});

function repo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-verdict-')));
  const g = (...a) => execFileSync('git', ['-C', root, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  g('init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(root, 'scripts/lib'), { recursive: true });
  fs.copyFileSync(path.join(HERE, 'lib/gate-verdict.sh'), path.join(root, 'scripts/lib/gate-verdict.sh'));
  fs.writeFileSync(path.join(root, 'scripts/preflight-suite.sh'), 'exit 0\n');
  fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
  g('add', '-A'); g('commit', '-qm', 'base');
  const log = path.join(root, '.git', `gate-verdicts-${execFileSync('hostname', ['-s'], { encoding: 'utf8' }).trim()}.tsv`);
  const rows = () => { try { return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t')); } catch { return []; } };
  return { root, g, log, rows };
}
// One gate run: ci.sh's lookup block, a body, ci.sh's trap. `again` = the log said this proof was asked for before.
function gate(fx, { env = {}, quick = '0', args = [], body = ':' } = {}) {
  const script = [
    'set -euo pipefail', `ROOT=${JSON.stringify(fx.root)}`, `QUICK=${quick}`,
    EARLY,
    'CI_T0=$(date +%s); STATIC_FAILS=()',
    'statics_summary() { :; }; stage_close() { :; }; bg_lanes_kill() { :; }; ci_load_note() { :; }',
    'stage_row() { echo "ROW $1 $2"; }',
    SHADOW_NOTE.replace(/^ {2}/gm, ''),
    TRAP,
    'echo RAN', body,
  ].join('\n');
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(OPENWOP_|TRACEGATE_|VITEST_|CI_ENTERED_AT|NODE_OPTIONS$|TZ$|CI$)|_API_KEY$/.test(k)));
  const r = spawnSync('bash', ['-c', script, 'mini-gate', ...args], { cwd: fx.root, encoding: 'utf8', env: { ...clean, ...env } });
  const out = r.stdout + r.stderr;
  return { ran: /^RAN$/m.test(out), again: /ROW would-reuse gate/.test(out), status: r.status, out };
}
// Did a gate with these options find the verdict? It ALSO runs and records (shadow), like every gate.
const again = (fx, o = {}) => { const r = gate(fx, o); assert.equal(r.ran, true, 'a gate always runs'); return r.again; };

test('a green gate records its commit; the next gate on it RUNS again and says the proof was asked for twice', () => {
  const fx = repo();
  const a = gate(fx);
  assert.deepEqual([a.ran, a.again, a.status], [true, false, 0], a.out);
  assert.equal(fx.rows().length, 1);
  assert.equal(fx.rows()[0][2], fx.g('rev-parse', 'HEAD^{tree}'));
  const b = gate(fx);
  assert.deepEqual([b.ran, b.again, b.status], [true, true, 0], b.out);
  assert.match(b.out, /gate verdict \(shadow, ADR 1253 D1\).*never skips a gate/);
  assert.equal(fx.rows().length, 2, 'the second gate ran, so it records too');
  // Even a value that asks for a skip does not get one.
  const c = gate(fx, { env: { OPENWOP_GATE_REUSE: 'enforce' } });
  assert.deepEqual([c.ran, c.status], [true, 0], c.out);
});

test('a red gate records nothing', () => {
  const fx = repo();
  assert.equal(gate(fx, { body: 'exit 1' }).status, 1); assert.equal(fx.rows().length, 0);
  const b = gate(fx, { body: 'false' });
  assert.deepEqual([b.again, b.status], [false, 1]); assert.equal(fx.rows().length, 0);
});

test('a checkout the key does not describe is never looked up and never recorded', () => {
  const fx = repo(); gate(fx);
  fs.writeFileSync(path.join(fx.root, 'untracked.txt'), 'x');
  assert.equal(again(fx), false, 'an untracked file');
  assert.equal(fx.rows().length, 1, '…and that run is not recorded');
  fs.rmSync(path.join(fx.root, 'untracked.txt'));
  fs.writeFileSync(path.join(fx.root, 'a.txt'), 'edited\n');
  assert.equal(again(fx), false, 'an uncommitted edit');
  assert.equal(fx.rows().length, 1);
  fx.g('checkout', '-q', '--', 'a.txt');
  assert.equal(again(fx), true, 'clean again: the verdict stands');
});

test('a gate whose key moved while it ran records nothing', () => {
  const G = 'git -C "$ROOT" -c user.email=t@t -c user.name=t';
  for (const [what, body] of [
    ['left a file behind', 'echo x > "$ROOT/left-behind.txt"'],
    ['a commit landed under it', `echo c > "$ROOT/a.txt"; ${G} commit -qam moved`],
    ['HEAD was reworded: same tree, another commit', `${G} commit -q --amend -m reworded`],
    ['origin/main was fetched', `${G} update-ref refs/remotes/origin/main "$(${G} commit-tree -m m 'HEAD^{tree}')"`],
    ['local main moved', `${G} checkout -q --detach; ${G} update-ref refs/heads/main "$(${G} commit-tree -m m 'HEAD^{tree}')"`],
    ['a release tag was fetched', `${G} tag v9.9.9`],
  ]) { const fx = repo(); assert.equal(gate(fx, { body }).status, 0, what); assert.equal(fx.rows().length, 0, what); }
  const fx = repo(); gate(fx, { body: 'git -C "$ROOT" tag not-a-release' });
  assert.equal(fx.rows().length, 1, 'a tag no test reads does not matter');
});

test('git state outside the tree is in the key', () => {
  const fx = repo(); gate(fx);
  assert.equal(again(fx), true, 'control');
  fx.g('commit', '-q', '--allow-empty', '-m', 'same tree, another commit');
  assert.equal(again(fx), false, 'a steward test reads commit subjects');
  assert.equal(again(fx), true);
  fx.g('update-ref', 'refs/remotes/origin/main', fx.g('rev-parse', 'HEAD'));
  assert.equal(again(fx, { quick: '1' }), false); assert.equal(again(fx, { quick: '1' }), true);
  fx.g('update-ref', 'refs/remotes/origin/main', fx.g('commit-tree', '-m', 'main moved', fx.g('rev-parse', 'HEAD^{tree}')));
  assert.equal(again(fx, { quick: '1' }), false, 'origin/main moved: the quick gate diffs against it for e2e');
  assert.ok(CI.includes('scripts/e2e-touched.sh'), 'ci.sh still selects e2e specs by diff');
  assert.equal(again(fx), false); assert.equal(again(fx), true);
  fx.g('tag', 'v1.2.3');
  assert.equal(again(fx), false, 'a release tag: a steward test compares tagged entries');
  assert.equal(again(fx), true);
  fx.g('tag', '-f', 'v1.2.3', fx.g('commit-tree', '-m', 'retag', fx.g('rev-parse', 'HEAD^{tree}')));
  assert.equal(again(fx), false, 'the same tag on another commit');
});

test('anything that changes WHAT is proven is a miss; what only changes the waiting is not', () => {
  const fx = repo(); gate(fx);
  const miss = (o, why) => assert.equal(again(fx, o), false, why);
  const hit = (o, why) => assert.equal(again(fx, o), true, why);
  hit({}, 'control');
  miss({ env: { OPENWOP_CI_SKIP_E2E: '1' } }, 'a gate setting');
  miss({ env: { OPENWOP_TRACEGATE: 'enforce' } }, 'the Tracegate mode');
  miss({ env: { OPENWOP_TRACEGATE_BACKEND: 'off' } });
  miss({ env: { OPENWOP_VITEST_POOL: 'warm' } });
  miss({ env: { OPENWOP_PG_TEST_DSN: 'postgres://x' } }, 'a live-database lane switched on');
  miss({ env: { OPENWOP_ANALYTICS_ENGINE_REQUIRED: '0' } }, 'the analytics-engine opt-out');
  miss({ env: { OPENWOP_CLOCKSHIFT_DAYS: '30' } }, 'the date-bomb horizon');
  miss({ env: { OPENWOP_DISTRIBUTION: 'host' } }, 'the distribution built');
  miss({ env: { OPENWOP_PROOFLINE_AB: 'on' } }, 'whether the warm A/B can red the gate');
  miss({ env: { OPENWOP_SOMETHING_NOBODY_LISTED: '1' } }, 'an unknown setting counts as one that matters');
  miss({ env: { TRACEGATE_RED_RECHECK: 'off' } });
  miss({ env: { TZ: 'Asia/Tokyo' } }, 'the time zone');
  miss({ env: { NODE_OPTIONS: '--max-old-space-size=4096' } }, 'NODE_OPTIONS');
  miss({ env: { SOME_VENDOR_API_KEY: 'k' } }, 'a key in the environment switches live lanes on');
  miss({ env: { OPENWOP_CI_NOTE: 'a\nb' } }, 'a multi-line value');
  miss({ env: { OPENWOP_CI_NOTE: 'a\nc' } }, '…is hashed whole, not by its first line');
  hit({ env: { OPENWOP_CI_NOTE: 'a\nb' } });
  miss({ quick: '1' }, 'quick is not full');
  hit({ quick: '1' }, 'a quick verdict serves a quick gate');
  miss({ args: ['--only', 'x'] }, 'arguments');
  hit({ env: { OPENWOP_CI_WAIT_MAX_MIN: '5' } }, 'how long to wait');
  hit({ env: { OPENWOP_CI_NO_WAIT: '1' } });
  hit({ env: { TRACEGATE_TRAIN_ID: 'y', TRACEGATE_TRAIN_PRS: '1 2', OPENWOP_TRAIN_EXPECT_HEADS: 'a' } }, 'who asked');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-node-'));
  fs.writeFileSync(path.join(bin, 'node'), '#!/bin/sh\necho v99.0.0\n', { mode: 0o755 });
  miss({ env: { PATH: `${bin}:${process.env.PATH}` } }, 'node --version');
});

test('one key along the gate\'s own exec chain (ci.sh → heavy.sh → preflight-suite.sh → ci.sh)', () => {
  const src = ['ci.sh', 'heavy.sh', 'preflight-suite.sh', 'lib/broker-observe.sh'].map((f) => fs.readFileSync(path.join(HERE, f), 'utf8'));
  for (const [i, re] of [[0, /export OPENWOP_CI_HEAVY_DONE=1/], [1, /export OPENWOP_HEAVY_HELD=/], [1, /export OPENWOP_HEAVY_PHASE_FILE=/], [2, /exec env OPENWOP_CI_PREFLIGHT_DONE=1 /], [3, /export OPENWOP_BROKER_OBSERVED=1/]]) assert.match(src[i], re);
  const head = CI.slice(CI.indexOf('GATE_REUSE_HIT=""'), CI.indexOf('exec bash "$ROOT/scripts/preflight-suite.sh" --ci-exec'));
  assert.deepEqual([...head.matchAll(/^\s*export ((?:OPENWOP|TRACEGATE|VITEST)_[A-Z0-9_]+)/gm)].map((m) => m[1]), ['OPENWOP_CI_HEAVY_DONE']);
  const CHAIN = { OPENWOP_CI_HEAVY_DONE: '1', OPENWOP_HEAVY_HELD: '4242', OPENWOP_HEAVY_PHASE_FILE: '/tmp/x/phase', OPENWOP_CI_PREFLIGHT_DONE: '1', OPENWOP_BROKER_OBSERVED: '1' };
  const fx = repo(); gate(fx, { env: CHAIN });
  assert.equal(again(fx), true, 'a fresh pass finds what the last pass recorded');
  const fy = repo(); gate(fy);
  assert.equal(again(fy, { env: CHAIN }), true);
});

test('a verdict expires, and the switch turns the log off', () => {
  const fx = repo(); gate(fx);
  const age = (h) => { const at = new Date(Date.now() - h * 3600e3).toISOString().replace(/\.\d+Z$/, 'Z'); fs.writeFileSync(fx.log, [at, ...fx.rows()[0].slice(1)].join('\t') + '\n'); };
  age(25); assert.equal(again(fx), false, 'over 24 h old');
  age(25); assert.equal(again(fx, { env: { OPENWOP_GATE_REUSE_MAX_H: '48' } }), true, 'inside a longer limit');
  age(25); assert.equal(again(fx, { env: { OPENWOP_GATE_REUSE_MAX_H: 'banana' } }), false, 'a bad limit is the default limit');
  age(23); assert.equal(again(fx), true);
  const fy = repo();
  gate(fy, { env: { OPENWOP_GATE_REUSE: 'off' } }); assert.equal(fy.rows().length, 0, 'off: nothing recorded');
  gate(fy); assert.equal(again(fy, { env: { OPENWOP_GATE_REUSE: 'off' } }), false, 'off: nothing looked up');
});

test('the gate runs when the log or the library cannot be used', () => {
  const fx = repo(); gate(fx);
  fs.writeFileSync(fx.log, 'not a row\n\t\t\n');
  const a = gate(fx); assert.deepEqual([a.ran, a.again, a.status], [true, false, 0], a.out);
  const fy = repo();
  fs.rmSync(path.join(fy.root, 'scripts/lib/gate-verdict.sh')); fy.g('commit', '-qam', 'no lib');
  const r = gate(fy); assert.deepEqual([r.ran, r.status], [true, 0], r.out); assert.equal(fy.rows().length, 0);
});

test('the gate\'s OWN exports while it runs do not stop the row being written', () => {
  // Every keyed variable ci.sh exports after the lookup, taken from the file: a new one is covered without an edit here.
  const after = CI.slice(CI.indexOf('exec bash "$ROOT/scripts/preflight-suite.sh" --ci-exec'));
  const names = [...new Set([...after.matchAll(/^\s*(?:if [^\n]*then )?export ((?:OPENWOP|TRACEGATE|VITEST)_[A-Z0-9_]+)=/gm)].map((m) => m[1]))];
  for (const n of ['OPENWOP_QUARANTINE_START_HEAD', 'OPENWOP_VITEST_POOL', 'OPENWOP_ANALYTICS_ENGINE_REQUIRED', 'OPENWOP_REQUIRE_WASI']) assert.ok(names.includes(n), `ci.sh still exports ${n} mid-gate`);
  const body = names.map((n) => `export ${n}="set-by-the-gate-$RANDOM"`).join('\n');
  const fx = repo();
  assert.equal(gate(fx, { body }).status, 0);
  assert.equal(fx.rows().length, 1, 'a real gate writes its row');
  assert.equal(gate(fx, { body }).again, true, '…and the next identical gate is seen as a repeat');
});
