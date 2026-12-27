// ADR 0880: interrupted/partial results cannot become complete observations.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const tool = fileURLToPath(new URL('./tracegate.mjs', import.meta.url));
const A = 'backend/typescript/test/a.test.ts';
const B = 'backend/typescript/test/b.test.ts';
function fixture(t, mode = 'enforce', decisions = { [A]: { run: true }, [B]: { run: true } }) {
  // realpath: macOS's tmpdir is under the /var -> /private/var symlink, and the tools
  // resolve real paths, so an unresolved root names one file two ways.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tracegate-report-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), ledger = join(root, 'ledger'), run = join(root, 'run');
  for (const path of [repo, ledger, run]) mkdirSync(path);
  execFileSync('git', ['init', '-q', repo]);
  writeFileSync(join(run, 'predict.json'), JSON.stringify({ mode, head: 'a'.repeat(40), decisions }));
  return {
    repo, ledger, run,
    results(rows) {
      writeFileSync(join(run, 'results.json'), JSON.stringify({ testResults: rows.map(([file, status]) => ({
        name: join(repo, file), status, startTime: 0, endTime: 10, assertionResults: [],
      })) }));
    },
    report() {
      const result = spawnSync(process.execPath, [tool, 'report', '--lane', 'backend', '--run', run], {
        encoding: 'utf8', env: { ...process.env, OPENWOP_TRACEGATE_ROOT: repo,
          OPENWOP_TRACEGATE_LEDGER: ledger, OPENWOP_TRACEGATE_HOST: 'report-fixture' },
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    },
    coverage() { return JSON.parse(readFileSync(join(run, 'coverage.json'), 'utf8')); },
    observations() {
      return readdirSync(ledger).filter(name => name.startsWith('shadow-')).flatMap(name =>
        readFileSync(join(ledger, name), 'utf8').trim().split('\n').slice(1));
    },
  };
}

for (const broken of ['missing', 'malformed']) test(`${broken} results do not claim execution or add an observation`, t => {
  const f = fixture(t);
  if (broken === 'malformed') writeFileSync(join(f.run, 'results.json'), '{');
  const output = f.report();
  assert.deepEqual(f.observations(), []);
  assert.match(output, /incomplete.*0 of 2.*no.*observation/i);
  assert.doesNotMatch(output, /ran 2|0 misses\./);
});

test('one completed file cannot stand in for a missing required file', t => {
  const f = fixture(t); f.results([[A, 'passed']]);
  assert.match(f.report(), /incomplete.*1 of 2/i);
  assert.deepEqual(f.observations(), []);
});

test('a missing audit makes an enforce observation incomplete', t => {
  const f = fixture(t, 'enforce', { [A]: { run: true }, [B]: { run: false, audit: true } });
  f.results([[A, 'passed']]);
  assert.match(f.report(), /incomplete.*1 of 2/i);
  assert.deepEqual(f.observations(), []);
});

test('shadow mode needs results even for predicted reusable non-audits', t => {
  const f = fixture(t, 'shadow', { [A]: { run: true }, [B]: { run: false } });
  f.results([[A, 'passed']]);
  assert.match(f.report(), /incomplete.*1 of 2/i);
  assert.deepEqual(f.observations(), []);
});

test('an unrelated result cannot replace a missing selected file', t => {
  const f = fixture(t); f.results([[A, 'passed'], ['backend/typescript/test/other.test.ts', 'passed']]);
  assert.match(f.report(), /incomplete.*1 of 2/i);
  assert.deepEqual(f.observations(), []);
});

test('a nonterminal result is not an observed verdict', t => {
  const f = fixture(t); f.results([[A, 'passed'], [B, 'running']]);
  assert.match(f.report(), /incomplete.*1 of 2/i);
  assert.deepEqual(f.observations(), []);
});

test('a completed enforce selection records a real observation without demanding reused files', t => {
  const f = fixture(t, 'enforce', { [A]: { run: true }, [B]: { run: false } });
  f.results([[A, 'passed']]);
  assert.match(f.report(), /ran 1 files that needed it/);
  assert.equal(f.observations().length, 1);
});

test('a complete shadow run records its observed prediction result', t => {
  const f = fixture(t, 'shadow', { [A]: { run: true }, [B]: { run: false } });
  f.results([[A, 'passed'], [B, 'passed']]);
  assert.match(f.report(), /0 misses\./);
  assert.equal(f.observations().length, 1);
});

test('a wholly reused lane is not a new observation', t => {
  const f = fixture(t, 'enforce', { [A]: { run: false } });
  assert.match(f.report(), /no tests selected.*no.*observation/i);
  assert.deepEqual(f.observations(), []);
});

test('an incomplete run still reports a witnessed failed audit as a miss', t => {
  const f = fixture(t, 'enforce', { [A]: { run: true }, [B]: { run: false, audit: true, reason: 'green before' } });
  f.results([[B, 'failed']]);
  const output = f.report();
  assert.match(output, /incomplete.*1 of 2/i);
  assert.match(output, /1 MISS\(ES\)/);
  assert.equal(readFileSync(join(f.run, 'misses.txt'), 'utf8').trim(), B);
  assert(readdirSync(f.ledger).some(name => name.startsWith('misses-')));
  assert.deepEqual(f.observations(), []);
});

// Enforce is a scheduling choice, not proof that fewer than all files ran.
for (const mode of ['enforce', 'shadow']) test(`${mode} full passing results license the stale-entry check`, t => {
  const f = fixture(t, mode); f.results([[A, 'passed'], [B, 'passed']]); f.report();
  assert.deepEqual(f.coverage(), { version: 1, total: 2, expected: 2, observed: 2, allFilesPassed: true });
});
for (const state of ['missing', 'failed', 'running']) test(`${state} file never licenses the stale-entry check`, t => {
  const f = fixture(t); f.results([[A, 'passed'], ...(state === 'missing' ? [] : [[B, state]])]); f.report();
  assert.equal(f.coverage().allFilesPassed, false);
});
test('reused unobserved files cannot license the stale-entry check', t => {
  const f = fixture(t, 'enforce', { [A]: { run: true }, [B]: { run: false } });
  f.results([[A, 'passed']]); f.report(); assert.equal(f.coverage().allFilesPassed, false);
});
test('an audited reusable file counts when the entire lane actually passes', t => {
  const f = fixture(t, 'enforce', { [A]: { run: true }, [B]: { run: false, audit: true } });
  f.results([[A, 'passed'], [B, 'passed']]); f.report(); assert.equal(f.coverage().allFilesPassed, true);
});
test('empty coverage never licenses the stale-entry check', t => {
  const f = fixture(t, 'enforce', {}); f.results([]); f.report(); assert.equal(f.coverage().allFilesPassed, false);
});

function staleGate(t, mode, complete, audit) {
  const root = mkdtempSync(join(tmpdir(), 'tracegate-stale-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts')); mkdirSync(join(root, 'frontend/react'), { recursive: true });
  writeFileSync(join(root, 'scripts/check-live-fetch-stale.mjs'),
    readFileSync(new URL('./check-live-fetch-stale.mjs', import.meta.url)));
  writeFileSync(join(root, 'frontend/react/test-live-fetch-allowlist.txt'), 'source/a.test.ts\n');
  const auditPath = join(root, 'audit'); writeFileSync(auditPath, audit);
  const ci = readFileSync(new URL('./ci.sh', import.meta.url), 'utf8');
  const start = ci.indexOf('step "frontend: live-fetch allowlist has no STALE entries');
  const endText = 'rm -f "$LIVE_FETCH_AUDIT"';
  const end = ci.indexOf(endText, start);
  assert(start > 0 && end > start, 'actual CI stale-check block is present');
  return spawnSync('/bin/bash', ['-eu', '-c', 'step() { :; }\n' + ci.slice(start, end + endText.length)], {
    encoding: 'utf8', env: { ...process.env, ROOT: root, FE_TG_MODE: mode,
      FE_ALL_FILES_PASSED: complete, LIVE_FETCH_AUDIT: auditPath },
  });
}

test('enforce full coverage runs the actual stale checker and refuses a stale entry', t => {
  const result = staleGate(t, 'enforce', '1', 'source/b.test.ts\n');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /source\/a\.test\.ts/);
});
test('enforce full coverage accepts an actually witnessed entry', t => {
  const result = staleGate(t, 'enforce', '1', 'source/a.test.ts\n');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /witnessed making a live call/);
});
test('a partial enforce run cannot declare an unobserved entry stale', t => {
  const result = staleGate(t, 'enforce', '0', 'source/b.test.ts\n');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /no complete passing frontend coverage/);
});
for (const mode of ['shadow', 'off']) test(`${mode} keeps its existing stale-entry assertion`, t => {
  const result = staleGate(t, mode, '0', 'source/b.test.ts\n');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /source\/a\.test\.ts/);
});

// Run the actual shell lifecycle, with real report/ingest/triage commands in a
// disposable Git repo. Closed fixture reporters below test file lifetime, not app
// behavior. No full CI, browser, install or application module is needed.
const ciSource = readFileSync(new URL('./ci.sh', import.meta.url), 'utf8');
function ciFunction(name) {
  const start = ciSource.indexOf(`\n${name}() {`);
  assert(start >= 0, `actual CI function ${name} is present`);
  const end = ciSource.indexOf('\n}', start + 1);
  assert(end > start, `actual CI function ${name} ends`);
  return ciSource.slice(start + 1, end + 2);
}
function ciBlock(startText, endText) {
  const start = ciSource.indexOf(startText), end = ciSource.indexOf(endText, start);
  assert(start >= 0 && end > start, 'actual CI lifecycle block is present');
  return ciSource.slice(start, end);
}
function commitFixture(f) {
  execFileSync('git', ['-C', f.repo, 'add', '.']);
  execFileSync('git', ['-C', f.repo, '-c', 'user.name=retention-fixture',
    '-c', 'user.email=retention-fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
    'commit', '-q', '--allow-empty', '-m', 'closed retention fixture']);
  const prediction = JSON.parse(readFileSync(join(f.run, 'predict.json')));
  prediction.head = execFileSync('git', ['-C', f.repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  writeFileSync(join(f.run, 'predict.json'), JSON.stringify(prediction));
}
function ciRun(f, keep, body, extra = {}) {
  const tmp = join(f.run, '..');
  const userConfig = join(tmp, 'empty-user.npmrc'), globalConfig = join(tmp, 'empty-global.npmrc');
  for (const file of [userConfig, globalConfig]) writeFileSync(file, '', { mode: 0o600 });
  const env = { ...process.env, HOME: tmp, TMPDIR: tmp, npm_config_cache: join(tmp, '.npm'),
    NPM_CONFIG_USERCONFIG: userConfig, NPM_CONFIG_GLOBALCONFIG: globalConfig, OPENWOP_RELEASE_BUS: 'off',
    ROOT: f.repo, TG: tool, TEST_RUN: f.run, TEST_RESULTS: join(f.run, 'results.json'),
    TEST_PATH: join(tmp, 'run-path'), TEST_RED_PATH: join(tmp, 'red-path'),
    OPENWOP_TRACEGATE_ROOT: f.repo, OPENWOP_TRACEGATE_LEDGER: f.ledger,
    OPENWOP_TRACEGATE_HOST: 'retention-fixture', OPENWOP_TRACEGATE: 'shadow',
    OPENWOP_TRACEGATE_TEST_LIST: [A, B].join('\n'), ...extra };
  delete env.OPENWOP_CI_KEEP_RUN_ARTIFACTS;
  if (keep !== undefined) env.OPENWOP_CI_KEEP_RUN_ARTIFACTS = keep;
  const ingesters = ['tg_ingest_backend', 'tg_ingest_frontend'].map(name => {
    const line = ciSource.split('\n').find(s => s.startsWith(`${name}()`));
    assert(line, `actual ${name} adapter is present`); return line;
  });
  // ci.sh's own stage-timing no-ops (its STAGE_TIMES=off arm, ADR 1253 P0): the lane
  // functions below call them, and timing is not what these cases test.
  const stageStubs = ciSource.split('\n').find(l => /^\s*stage_row\(\) \{ :; \};.*stage_lane_enter\(\) \{ :; \}/.test(l));
  assert(stageStubs, 'actual CI stage-timing no-ops are present');
  const script = ['set -euo pipefail', 'BG_LANES=""; TG_TMP_DIRS=(); TG_MISSES=()', 'CI_T0=$(date +%s)', stageStubs,
    ciBlock('tree_fingerprint() {', '\n# The ONLY writer'),
    'CI_HEAD_AT_START="$(git -C "$ROOT" rev-parse HEAD)"',
    ...['bg_lane_start', 'bg_lane_join', 'bg_lanes_kill', 'tg_begin', 'tg_end', 'tg_ingest',
      'tg_recheck_reds', 'tg_red_packet'].map(ciFunction), ...ingesters, body].join('\n');
  return spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8', env });
}
function registered(result, kind) {
  const prefix = `ci run artifact (${kind}): `;
  return result.stdout.split('\n').filter(s => s.startsWith(prefix)).map(s => s.slice(prefix.length));
}

for (const keep of [undefined, '0', 'true', '1']) test(`actual green lane keeps raw bytes only for literal1 (mode ${keep ?? 'unset'})`, t => {
  const f = fixture(t); commitFixture(f); f.results([[A, 'passed'], [B, 'passed']]);
  const expected = readFileSync(join(f.run, 'results.json'));
  const result = ciRun(f, keep, `
tg_begin backend
printf '%s' "$TG_RUN" > "$TEST_PATH"
cp "$TEST_RESULTS" "$TG_RUN/results.json"
tg_end 0
bg_lane_join tracegate-backend
`);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /tracegate ingest \(backend\): 0 footprint/);
  const run = readFileSync(join(f.run, '..', 'run-path'), 'utf8');
  assert.equal(existsSync(run), keep === '1');
  assert.deepEqual(registered(result, 'tracegate-backend'), keep === '1' ? [run] : []);
  if (keep === '1') {
    assert.deepEqual(readFileSync(join(run, 'results.json')), expected);
    assert.deepEqual(readFileSync(join(run, 'selected.txt'), 'utf8').trim().split('\n'), [join(f.repo, A), join(f.repo, B)]);
    assert.equal(JSON.parse(readFileSync(join(run, 'predict.json'))).mode, 'shadow');
    assert.deepEqual(JSON.parse(readFileSync(join(run, 'coverage.json'))), { version: 1, total: 2, expected: 2, observed: 2, allFilesPassed: true });
    assert.equal(readFileSync(join(run, 'misses.txt'), 'utf8'), '');
  }
  const background = registered(result, 'background-tracegate-backend');
  for (const log of background) assert.match(readFileSync(log, 'utf8'), /tracegate ingest \(backend\):/);
});

for (const keep of ['0', '1']) test(`actual EXIT cleanup keeps background bytes without skipping teardown (mode ${keep})`, t => {
  const f = fixture(t); commitFixture(f);
  const result = ciRun(f, keep, `
closed_lane() { printf 'closed background producer\\n'; }
bg_lane_start fixture closed_lane
for e in $BG_LANES; do own_pid="\${e#*:}"; own_pid="\${own_pid%%:*}"; done
wait "$own_pid"
# The child has already exited. Check the unchanged teardown delegation only;
# this file-lifetime fixture does not requalify process signaling.
gate_kill_tree() { [ "$1" = "$own_pid" ]; printf 'teardown delegated\\n'; }
bg_lanes_kill
[ -z "$BG_LANES" ]
`, { OPENWOP_CI_SERIAL_LANES: '0' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /teardown delegated/);
  const files = readdirSync(join(f.run, '..')).filter(s => s.startsWith('owp-ci-lane-fixture.'));
  assert.equal(files.length, keep === '1' ? 1 : 0);
  if (keep === '1') {
    const log = join(f.run, '..', files[0]);
    assert.deepEqual(registered(result, 'background-fixture'), [log]);
    assert.match(readFileSync(log, 'utf8'), /^closed background producer\n/);
  }
});

for (const keep of ['0', '1']) test(`real failed audits retain rechecks after ingest finishes first (mode ${keep})`, t => {
  const f = fixture(t, 'enforce', { [A]: { run: false, audit: true }, [B]: { run: false, audit: true } });
  mkdirSync(join(f.repo, 'backend/typescript'), { recursive: true });
  writeFileSync(join(f.repo, 'backend/typescript/package.json'), JSON.stringify({ scripts: { test: 'node ../../recheck.cjs' } }));
  writeFileSync(join(f.repo, 'recheck.cjs'), "console.log('closed recheck: '+process.argv.at(-1)); process.exit(process.argv.at(-1).includes('b.test.ts') ? 4 : 0);\n");
  commitFixture(f); f.results([[A, 'failed'], [B, 'failed']]);
  writeFileSync(join(f.run, 'selected.txt'), [join(f.repo, A), join(f.repo, B)].join('\n') + '\n');
  f.report();
  const names = ['predict.json', 'selected.txt', 'results.json', 'coverage.json', 'misses.txt'];
  const before = new Map(names.map(name => [name, readFileSync(join(f.run, name))]));
  const result = ciRun(f, keep, `
TG_LANE=backend; TG_RUN="$TEST_RUN"; TG_MODE=enforce
tg_end 1
# This ordering is possible both with fast background ingest and in serial mode.
bg_lane_join tracegate-backend
printf '%s' "$TG_RED_RUN" > "$TEST_RED_PATH"
tg_recheck_reds backend backend/typescript
tg_red_packet backend
exit 1
`);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /tracegate ingest \(backend\):/);
  assert.match(result.stdout, /PASSED alone/);
  assert.match(result.stdout, /FAILS alone/);
  assert.match(result.stdout, /The gate is still red/);
  const red = readFileSync(join(f.run, '..', 'red-path'), 'utf8');
  assert.equal(existsSync(f.run), keep === '1');
  assert.equal(existsSync(red), keep === '1');
  const logs = readdirSync(join(f.run, '..')).filter(s => s.startsWith('owp-tg-recheck-'));
  assert.equal(logs.length, 2); // Existing default log lifetime is unchanged.
  for (const log of logs) assert.match(readFileSync(join(f.run, '..', log), 'utf8'), /closed recheck: test\/[ab]\.test\.ts/);
  const packets = readdirSync(join(f.ledger, 'red')).filter(s => s.endsWith('.json'));
  assert.equal(packets.length, 1, 'actual Red Reader still writes its packet');
  if (keep === '1') {
    for (const [name, bytes] of before) assert.deepEqual(readFileSync(join(f.run, name)), bytes);
    assert.equal(readFileSync(join(red, 'rechecks.tsv'), 'utf8'), `${A}\tpassed\n${B}\tfailed\n`);
    assert.deepEqual(registered(result, 'tracegate-red-backend'), [red]);
    assert.deepEqual(registered(result, 'tracegate-recheck-backend').sort(), logs.map(l => join(f.run, '..', l)).sort());
  }
});

for (const keep of ['0', '1']) test(`failed actual selection keeps only its partial path when requested (mode ${keep})`, t => {
  const f = fixture(t); commitFixture(f);
  // The real selector cannot list Vitest in this deliberately empty fixture.
  const result = ciRun(f, keep, 'tg_begin backend\n[ -z "$TG_RUN" ] && [ "$TG_MODE" = off ]', { OPENWOP_TRACEGATE_TEST_LIST: '' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /selection failed.*running the whole backend lane/);
  const runs = readdirSync(join(f.run, '..')).filter(s => s.startsWith('owp-tracegate-backend.'));
  assert.equal(runs.length, keep === '1' ? 1 : 0);
  if (keep === '1') {
    assert.deepEqual(registered(result, 'tracegate-backend'), [join(f.run, '..', runs[0])]);
    assert.equal(existsSync(join(f.run, '..', runs[0], 'results.json')), false);
    assert.equal(existsSync(join(f.run, '..', runs[0], 'coverage.json')), false);
  }
});

// unique-kill: scripts/ci.sh — the EXIT path leaving Tracegate run dirs behind (up to 1.3 GB each).
for (const how of ['red', 'TERM']) for (const keep of ['0', '1']) test(`a gate that ends ${how} before ingest finishes leaves its run dirs only when kept (mode ${keep})`, t => {
  const f = fixture(t); commitFixture(f); f.results([[A, 'passed'], [B, 'failed']]);
  const result = ciRun(f, keep, `
gate_kill_tree() { kill "$1" 2>/dev/null || true; wait "$1" 2>/dev/null || true; }
trap 'rc=$?; bg_lanes_kill; exit $rc' EXIT
trap 'exit 143' TERM
tg_ingest_backend() { exec sleep 30; }
tg_begin backend
cp "$TEST_RESULTS" "$TG_RUN/results.json"
tg_end 1
[ -d "$TG_RUN" ] && [ -d "$TG_RED_RUN" ] && echo both-present
${how === 'red' ? 'exit 1' : 'kill -TERM $$; sleep 5'}
`);
  assert.equal(result.status, how === 'red' ? 1 : 143, result.stdout + result.stderr);
  assert.match(result.stdout, /both-present/);
  const left = readdirSync(join(f.run, '..')).filter(s => s.startsWith('owp-tracegate-'));
  assert.equal(left.length, keep === '1' ? 2 : 0, left.join(' '));
});

test('interruption retains original partial reporter bytes without claiming completion', t => {
  const f = fixture(t); commitFixture(f);
  const result = ciRun(f, '1', `
tg_begin backend
printf '{"testResults":' > "$TG_RUN/results.json"
kill -TERM $$
`);
  assert.equal(result.status, null); assert.equal(result.signal, 'SIGTERM');
  const paths = registered(result, 'tracegate-backend'); assert.equal(paths.length, 1);
  assert.equal(readFileSync(join(paths[0], 'results.json'), 'utf8'), '{"testResults":');
  assert.equal(existsSync(join(paths[0], 'coverage.json')), false);
  assert.equal(existsSync(join(paths[0], 'misses.txt')), false);
  assert.doesNotMatch(result.stdout, /all.*passed|local CI gate passed|0 misses\./i);
});

for (const outcome of ['pass', 'unreported', 'confirmed']) for (const keep of ['0', '1']) {
  test(`actual sweep ${outcome} cleanup retains bytes only when requested (mode ${keep})`, t => {
    const f = fixture(t), frontend = join(f.repo, 'frontend/react');
    mkdirSync(join(frontend, 'node_modules/vitest'), { recursive: true });
    writeFileSync(join(frontend, 'package.json'), JSON.stringify({ scripts: { test: 'node node_modules/vitest/vitest.mjs run' } }));
    // A closed command producer emits the JSON consumed by the actual sweep
    // branch. It is not an installed/copied dependency or an app/Vitest test.
    writeFileSync(join(frontend, 'node_modules/vitest/vitest.mjs'), `
import fs from 'node:fs';
const output=process.argv.find(a=>a.startsWith('--outputFile='));
if(output){
 const mode=process.env.RETENTION_SWEEP_CASE;
 const rows=mode==='unreported'?[]:[{name:process.cwd()+'/a.test.ts',status:mode==='pass'?'passed':'failed'}];
 fs.writeFileSync(output.slice('--outputFile='.length),JSON.stringify({testResults:rows}));
 process.exit(mode==='pass'?0:1);
}
console.error('closed sweep recheck refused');process.exit(4);
`);
    commitFixture(f);
    const block = ciBlock('SWEEP_ARGS=()', '\n# The lane AND the whole sweep passed:');
    const result = ciRun(f, keep, `
FE_TG_MODE=shadow; FE_TG_ARGS=(); CW_ENV=()
cw_begin() { :; }; cw_watch() { :; }; cw_end() { :; }
${block}
`, { RETENTION_SWEEP_CASE: outcome });
    assert.equal(result.status, outcome === 'pass' ? 0 : 1, result.stdout + result.stderr);
    if (outcome === 'unreported') assert.match(result.stderr, /not confirmable in isolation/);
    if (outcome === 'confirmed') assert.match(result.stderr, /CONFIRMED date-bomb/);
    const paths = registered(result, 'clockshift-sweep');
    const files = readdirSync(join(f.run, '..')).filter(s => s.startsWith('owp-clockshift-sweep.'));
    assert.equal(files.length, keep === '1' ? 1 : 0);
    if (keep === '1') {
      assert.deepEqual(paths, [join(f.run, '..', files[0])]);
      const expected = outcome === 'unreported' ? [] : [{ name: frontend + '/a.test.ts', status: outcome === 'pass' ? 'passed' : 'failed' }];
      assert.equal(readFileSync(paths[0], 'utf8'), JSON.stringify({ testResults: expected }));
    } else assert.deepEqual(paths, []);
  });
}
