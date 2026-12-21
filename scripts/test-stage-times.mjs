// ADR 1253 P0 — the gate's stage-times log and its reader.
//
// Why this exists: the log is the baseline every later phase of ADR 1253 is
// judged against. A row attributed to the wrong step, a lane's step written as an
// in-line one, or a red recorded as green would make that baseline wrong without
// any gate going red.
//
// The mini gate is built from ci.sh's OWN lines (the lib block, step(), the lane
// start and join, the EXIT trap), so an edit to that wiring is what runs here.
//
// Sabotage-witnessed 2026-12-18: dropping `STAGE_NAME=""` from stage_lane_enter
// reddens "a background lane"; writing `0` for the rc in stage_close reddens "a
// failing step"; counting incomplete runs in summarize() reddens "only complete
// runs"; in ci.sh, dropping `_rc=$?;` from the lane trap reddens "a red background
// lane", and dropping the digits guard reddens "the pre-run wait".
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, summarize } from './stage-times.mjs';

const LIB = join(dirname(fileURLToPath(import.meta.url)), 'lib', 'stage-times.sh');

const CI = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'ci.sh'), 'utf8');
/** The REAL lines of ci.sh that drive the lib, so an edit there is what this test runs. */
function fromCi(startRe, endRe) {
  const lines = CI.split('\n');
  const a = lines.findIndex((l) => startRe.test(l));
  assert.ok(a >= 0, `ci.sh no longer has a line matching ${startRe}`);
  if (!endRe) return lines[a];
  const b = lines.findIndex((l, i) => i > a && endRe.test(l));
  assert.ok(b > a, `ci.sh: no end ${endRe} after ${startRe}`);
  return lines.slice(a, b + 1).join('\n');
}
const REAL = [
  fromCi(/^if \[ -f "\$ROOT\/scripts\/lib\/stage-times\.sh" \]; then$/, /^unset CI_ENTERED_AT/),
  fromCi(/^step\(\) \{ stage_open /),
  fromCi(/^bg_lane_start\(\) \{/, /^\}$/),
  fromCi(/^bg_lane_join\(\) \{/, /^\}$/),
  fromCi(/^trap 'rc=\$\?; .*stage_close.*' EXIT$/),
].join('\n');

/** Run a mini gate built from ci.sh's own step, lane, join and EXIT-trap lines; return its rows and exit code. */
function miniGate(body, env = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'stage-times-'));
  try {
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x']);
    mkdirSync(join(repo, 'scripts', 'lib'), { recursive: true });
    copyFileSync(LIB, join(repo, 'scripts', 'lib', 'stage-times.sh'));
    writeFileSync(join(repo, 'scripts', 'preflight-suite.sh'), 'exit 0\n');
    execFileSync('git', ['-C', repo, 'add', '-A']);
    execFileSync('git', ['-C', repo, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'tooling']);
    // What the real lines call that is not under test here.
    const script = `set -euo pipefail
ROOT=${JSON.stringify(repo)}; QUICK=0; BG_LANES=""; CI_LAST_STEP=""
statics_summary() { :; }; bg_lanes_kill() { :; }; ci_load_note() { :; }
CI_T0=$(date +%s)
${REAL}
${body}
`;
    // Pinned: a gate run with OPENWOP_CI_SERIAL_LANES=1 must not change what this test builds.
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, OPENWOP_CI_SERIAL_LANES: '0', ...env } });
    const file = readdirSync(join(repo, '.git')).find((f) => f.startsWith('stage-times-'));
    return { status: r.status, stderr: r.stderr, rows: file ? parse(readFileSync(join(repo, '.git', file), 'utf8')) : [] };
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}
const noWait = (rows) => rows.filter((r) => r.kind !== 'wait');

test('each step gets one row, in order, and the run gets a total', () => {
  const { status, rows } = miniGate('step "first"\nstep "second"\n');
  assert.equal(status, 0);
  assert.deepEqual(noWait(rows).map((r) => [r.kind, r.name, r.rc]), [['step', 'first', 0], ['step', 'second', 0], ['run-total', 'gate', 0]]);
  assert.equal(new Set(rows.map((r) => r.run)).size, 1);
  assert.ok(rows.every((r) => r.mode === 'full' && /^[0-9a-f]{7,12}$/.test(r.head)));
});

test('a failing step is recorded red, and so is the run', () => {
  const { status, rows } = miniGate('step "fine"\nstep "breaks"\nfalse\nstep "never"\n');
  assert.equal(status, 1);
  assert.deepEqual(noWait(rows).map((r) => [r.kind, r.name, r.rc]), [['step', 'fine', 0], ['step', 'breaks', 1], ['run-total', 'gate', 1]]);
});

test('a background lane writes its own steps under its lane, never closes the parent step, and its join is timed', () => {
  const { status, rows } = miniGate(`step "parent step"
lane_body() { step "inside lane"; }
bg_lane_start side lane_body >/dev/null
bg_lane_join side >/dev/null
`);
  assert.equal(status, 0);
  const seen = noWait(rows).map((r) => `${r.kind}|${r.name}|${r.rc}`).sort();
  assert.deepEqual(seen, ['join|side|0', 'lane-total|side|0', 'lane:side|inside lane|0', 'run-total|gate|0', 'step|parent step|0']);
});

test('a red background lane is recorded red and still fails the gate at its join', () => {
  const { status, rows } = miniGate(`step "parent step"
lane_body() { step "lane breaks"; false; }
bg_lane_start side lane_body >/dev/null
bg_lane_join side >/dev/null
step "never"
`);
  assert.equal(status, 1);
  const seen = noWait(rows).map((r) => `${r.kind}|${r.name}|${r.rc}`).sort();
  assert.deepEqual(seen, ['join|side|1', 'lane-total|side|1', 'lane:side|lane breaks|1', 'run-total|gate|1', 'step|parent step|1']);
});

test('serial-lanes mode: the lane runs in line, its step is an ordinary step, and a red lane still fails the gate', () => {
  const body = (cmd) => `step "parent step"
lane_body() { step "inside lane"; ${cmd}; }
bg_lane_start side lane_body >/dev/null
bg_lane_join side >/dev/null
step "after"
`;
  const green = miniGate(body('true'), { OPENWOP_CI_SERIAL_LANES: '1' });
  assert.equal(green.status, 0);
  assert.deepEqual(noWait(green.rows).map((r) => `${r.kind}|${r.name}|${r.rc}`), ['step|parent step|0', 'step|inside lane|0', 'step|after|0', 'run-total|gate|0']);
  const red = miniGate(body('false'), { OPENWOP_CI_SERIAL_LANES: '1' });
  assert.equal(red.status, 1);
  assert.deepEqual(noWait(red.rows).map((r) => `${r.kind}|${r.name}|${r.rc}`), ['step|parent step|0', 'step|inside lane|1', 'run-total|gate|1']);
});

test('the pre-run wait is one row, and a non-numeric inherited entry time cannot stop the gate', () => {
  const now = Math.floor(Date.now() / 1000);
  const waited = miniGate('step "s"\n', { CI_ENTERED_AT: String(now - 100) }).rows.find((r) => r.kind === 'wait');
  assert.ok(waited.secs >= 100 && waited.secs < 160, `wait was ${waited.secs}`);
  const bad = miniGate('step "s"\n', { CI_ENTERED_AT: 'not-a-number' });
  assert.equal(bad.status, 0, bad.stderr);
  assert.equal(bad.rows.find((r) => r.kind === 'wait').secs, 0);
});

test('a tab or newline in a step name cannot tear a row', () => {
  const { rows } = miniGate('step "a\tb"\n');
  assert.equal(noWait(rows).length, 2);
  assert.equal(noWait(rows)[0].name, 'a b');
});

test('summarize: only complete runs of the asked mode count, slowest first', () => {
  const row = (run, mode, kind, name, secs, rc = 0) => ['2026-12-18T00:00:00Z', run, 'abc1234', mode, kind, name, 0, secs, rc].join('\t');
  const text = [
    row('r1', 'full', 'step', 'tsc', 100), row('r1', 'full', 'step', 'vitest', 900), row('r1', 'full', 'run-total', 'gate', 1000),
    row('r2', 'full', 'step', 'tsc', 120), row('r2', 'full', 'step', 'vitest', 700, 1), row('r2', 'full', 'run-total', 'gate', 800, 1),
    row('r3', 'full', 'step', 'tsc', 9999), // killed before its total: not a run
    row('r4', 'quick', 'step', 'tsc', 5), row('r4', 'quick', 'run-total', 'gate', 5),
    'torn line',
  ].join('\n');
  const out = summarize(parse(text));
  assert.equal(out.runs, 2);
  assert.deepEqual(out.stages.map((s) => [s.name, s.n, s.p50, s.max, s.reds]), [['gate', 2, 1000, 1000, 1], ['vitest', 2, 900, 900, 1], ['tsc', 2, 120, 120, 0]]);
  assert.equal(out.stages.find((s) => s.name === 'tsc').share, 0.12);
  assert.equal(summarize(parse(text), { mode: 'quick' }).runs, 1);
});

test('the Tracegate daemon writes prove rows: lane totals, file counts and a run total; none before a run begins', () => {
  // The REAL block from scripts/tracegate-daemon.sh, so an edit there is what runs here.
  const D = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'tracegate-daemon.sh'), 'utf8').split('\n');
  const a = D.findIndex((l) => /^DAEMON_ST_RUN=""; DAEMON_ST_MODE=""; DAEMON_ST_T0=0$/.test(l));
  const b = D.findIndex((l, i) => i > a && /^daemon_st_row\(\) \{/.test(l));
  assert.ok(a >= 0 && b > a, 'tracegate-daemon.sh no longer has the stage-times block');
  const end = D.findIndex((l, i) => i > b && /^\}$/.test(l));
  const block = D.slice(a, end + 1).join('\n');
  const repo = mkdtempSync(join(tmpdir(), 'stage-times-daemon-'));
  try {
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x']);
    mkdirSync(join(repo, 'scripts', 'lib'), { recursive: true });
    copyFileSync(LIB, join(repo, 'scripts', 'lib', 'stage-times.sh'));
    const script = `set -uo pipefail
ROOT=${JSON.stringify(repo)}; WORK=${JSON.stringify(repo)}
${block}
t=$(date +%s)
daemon_st_row lane-total backend "$t" 9 0
daemon_st_begin prove
daemon_st_row lane-total backend "$t" 300 0
daemon_st_row files backend "$t" 42 0
daemon_st_row lane-total frontend "$t" 100 1
daemon_st_row run-total total "$t" 400 1
`;
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const file = readdirSync(join(repo, '.git')).find((f) => f.startsWith('stage-times-'));
    const rows = parse(readFileSync(join(repo, '.git', file), 'utf8'));
    assert.deepEqual(rows.map((x) => [x.mode, x.kind, x.name, x.secs, x.rc]), [
      ['prove', 'lane-total', 'backend', 300, 0], ['prove', 'files', 'backend', 42, 0],
      ['prove', 'lane-total', 'frontend', 100, 1], ['prove', 'run-total', 'total', 400, 1],
    ]);
    assert.match(rows[0].head, /^[0-9a-f]{12}$/);
    const out = summarize(rows, { mode: 'prove' });
    assert.equal(out.runs, 1);
    assert.equal(out.stages.find((s) => s.kind === 'files').share, 0);
    assert.equal(out.stages.find((s) => s.kind === 'lane-total' && s.name === 'backend').share, 0.75);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
