// ADR 1253 P0: scripts/stage-times-share.mjs. Run: node --test scripts/test-stage-times-share.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownLogs, isSharedName, tail, MAX_LINES } from './stage-times-share.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'stage-times-share.mjs');

test('push takes only THIS host\'s logs: never another host\'s copy, never anything else in the git dir', () => {
  const names = ['stage-times-A.tsv', 'gate-verdicts-A.tsv', 'stage-times-B.tsv', 'stage-times-A.tsv.bak', 'config', 'HEAD', 'stage-times-.tsv', 'release-queue.md', 'stage-times-AB.tsv'];
  assert.deepEqual(ownLogs(names, 'A'), ['gate-verdicts-A.tsv', 'stage-times-A.tsv']);
  assert.deepEqual(ownLogs(names, 'C'), []);
});

test('pull writes only names push could have written', () => {
  for (const ok of ['stage-times-MacBook-Pro-48.tsv', 'gate-verdicts-h.tsv']) assert.equal(isSharedName(ok), true, ok);
  for (const bad of ['../x.tsv', 'stage-times-a/../../b.tsv', 'stage-times-..tsv.sh', 'HEAD', 'stage-times-.tsv', 'stage-times-a.tsv.exe', '']) assert.equal(isSharedName(bad), false, bad);
});

test('a log is cut to its newest lines', () => {
  assert.equal(tail(''), ''); assert.equal(tail('a\nb\n', 1), 'b\n'); assert.equal(tail('a\nb', 5), 'a\nb\n');
  const big = Array.from({ length: MAX_LINES + 7 }, (_, i) => `r${i}`).join('\n') + '\n';
  const t = tail(big).split('\n');
  assert.equal(t.length - 1, MAX_LINES); assert.equal(t[0], 'r7'); assert.equal(t[MAX_LINES - 1], `r${MAX_LINES + 6}`);
});

// A fake `gcloud` on PATH that records its arguments and behaves as told.
function world(behaviour) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'share-')));
  execFileSync('git', ['-C', root, 'init', '-q']);
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
  const calls = path.join(root, 'calls.log');
  fs.writeFileSync(path.join(bin, 'gcloud'), `#!/bin/sh\necho "$@" >> ${JSON.stringify(calls)}\n${behaviour}\n`, { mode: 0o755 });
  const host = os.hostname().split('.')[0];
  const run = (cmd, env = {}) => {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('OPENWOP_')));
    return spawnSync(process.execPath, [SCRIPT, cmd], { cwd: root, encoding: 'utf8', env: { ...clean, PATH: `${bin}:${process.env.PATH}`, ...env } });
  };
  return { root, host, run, calls: () => { try { return fs.readFileSync(calls, 'utf8'); } catch { return ''; } } };
}

test('push uploads this host\'s logs to the shared prefix, and every failure is exit 0', () => {
  const w = world('exit 0');
  fs.writeFileSync(path.join(w.root, '.git', `stage-times-${w.host}.tsv`), 'a\tb\n');
  fs.writeFileSync(path.join(w.root, '.git', 'stage-times-someone-else.tsv'), 'x\n');
  fs.writeFileSync(path.join(w.root, '.git', `gate-verdicts-${w.host}.tsv`), '');
  const r = w.run('push');
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /pushed 1 log\(s\)/);
  assert.match(w.calls(), new RegExp(`storage cp \\S+stage-times-${w.host}\\.tsv gs://openwop-dev-release-queue/diagnostics/stage-times/stage-times-${w.host}\\.tsv`));
  assert.doesNotMatch(w.calls(), /someone-else|gate-verdicts/, 'another host\'s log and an empty log are not uploaded');
  const f = world('exit 1');
  fs.writeFileSync(path.join(f.root, '.git', `stage-times-${f.host}.tsv`), 'a\n');
  const bad = f.run('push');
  assert.equal(bad.status, 0); assert.match(bad.stdout, /could not upload/);
});

test('push also shares this host\'s train-blame log from the Tracegate ledger, and pull keeps it', () => {
  const w = world('exit 0');
  fs.mkdirSync(path.join(w.root, '.git', 'tracegate'));
  fs.writeFileSync(path.join(w.root, '.git', 'tracegate', `blame-${w.host}.tsv`), 'predict\tt1\n');
  fs.writeFileSync(path.join(w.root, '.git', 'tracegate', 'blame-someone-else.tsv'), 'x\n');
  const r = w.run('push');
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /pushed 1 log\(s\)/);
  assert.match(w.calls(), new RegExp(`storage cp \\S+blame-${w.host}\\.tsv gs://openwop-dev-release-queue/diagnostics/stage-times/blame-${w.host}\\.tsv`));
  assert.doesNotMatch(w.calls(), /someone-else/);
  assert.equal(isSharedName('blame-MacBook-Pro-48.tsv'), true);
  assert.deepEqual(ownLogs(['blame-A.tsv', 'blame-B.tsv', 'blame-A.tsv.bak'], 'A'), ['blame-A.tsv']);
});

test('the switches turn it off before anything is contacted', () => {
  for (const env of [{ OPENWOP_RELEASE_BUS: 'off' }, { OPENWOP_STAGE_TIMES_SHARE: 'off' }]) {
    const w = world('exit 0');
    fs.writeFileSync(path.join(w.root, '.git', `stage-times-${w.host}.tsv`), 'a\n');
    for (const cmd of ['push', 'pull']) { const r = w.run(cmd, env); assert.equal(r.status, 0); assert.match(r.stdout, /: off/); }
    assert.equal(w.calls(), '');
  }
  assert.equal(world('exit 0').run('nonsense').status, 2);
});

test('pull keeps only well-named logs, and a failed listing pulls nothing', () => {
  const w = world(`case "$*" in
  *" ls "*) echo gs://b/diagnostics/stage-times/stage-times-far.tsv; echo gs://b/diagnostics/stage-times/evil.sh; echo "gs://b/diagnostics/stage-times/..%2f..%2fHEAD" ;;
  *" cp "*) for a in "$@"; do case "$a" in /*) printf 'row\\n' > "$a" ;; esac; done ;;
esac; exit 0`);
  const r = w.run('pull');
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /pulled 1 log\(s\)/);
  assert.deepEqual(fs.readdirSync(path.join(w.root, '.git', 'shared-logs')), ['stage-times-far.tsv']);
  const f = world('exit 1'); const bad = f.run('pull');
  assert.equal(bad.status, 0); assert.match(bad.stdout, /nothing pulled/);
  assert.equal(fs.existsSync(path.join(f.root, '.git', 'shared-logs')), false);
});

// A rename from the system temp dir into the git dir throws EXDEV when they are
// different filesystems (a tmpfs /tmp on a Linux gate host), and the pull then
// silently got nothing. The fake refuses any download outside the git dir.
test('pull stages its downloads beside their destination, and leaves no staging dir', () => {
  const w = world(`case "$*" in
  *" ls "*) echo gs://b/diagnostics/stage-times/stage-times-far.tsv ;;
  *" cp "*) for a in "$@"; do case "$a" in /*) case "$a" in "$PWD/.git/"*) printf 'row\\n' > "$a" ;; *) exit 1 ;; esac ;; esac; done ;;
esac; exit 0`);
  const r = w.run('pull');
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /pulled 1 log\(s\)/);
  assert.deepEqual(fs.readdirSync(path.join(w.root, '.git')).filter((n) => n.startsWith('stage-times-share-')), []);
});

test('the train shares detached and guarded; the report reads a shared directory', () => {
  const train = fs.readFileSync(path.join(HERE, 'merge-train.sh'), 'utf8');
  assert.match(train, /if \[ -f "\$ROOT\/scripts\/stage-times-share\.mjs" \]; then \( node "\$ROOT\/scripts\/stage-times-share\.mjs" push >\/dev\/null 2>&1 & \) \|\| true; fi/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-logs-'));
  const at = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  fs.writeFileSync(path.join(dir, 'stage-times-far.tsv'), [[at, 'r1', 'abc', 'full', 'step', 'backend build', 0, 42, 0], [at, 'r1', 'abc', 'full', 'run-total', 'gate', 0, 900, 0]].map((r) => r.join('\t')).join('\n') + '\n');
  const out = execFileSync(process.execPath, [path.join(HERE, 'stage-times.mjs'), '--dir', dir], { encoding: 'utf8' });
  assert.match(out, /1 complete full run\(s\)/); assert.match(out, /backend build/);
});
