#!/usr/bin/env node
// ADR 1216 D4 (QUA-2): re-run "we broke this ratchet once" from a committed patch.
//
//   node scripts/break-it.mjs <id> [<id>…] | --all | --unrun   --runner <who> [--batch N] [--deadline-min M]
//   node scripts/break-it.mjs --check        every patch: does it still apply?
//   node scripts/break-it.mjs --list         the inventory, one row per line
//
// For each ratchet in docs/qualification/ratchets.json, one at a time:
//   1. refuse unless the tree is clean (the ledger file itself excepted: it is
//      this script's output) — a sabotage must apply to the commit it names;
//   1b. refuse a patch that touches any path its row's `guards` do not name
//      (`patchProblems`; the shipped ledger test checks the same function);
//   2. take the machine's heavy slot through scripts/heavy.sh (one hold per
//      ratchet as a --light step, or per N ratchets with --batch N), and inside it:
//      run the ratchet's test file unpatched (the CONTROL, must be green),
//      `git apply --check` the patch, apply it, run the file again, and revert
//      the patch in a `finally` (and on SIGINT/SIGTERM);
//   3. outside the slot, check the patch is gone (revert it if not) and the
//      tree is clean again, then append one row to break-it-ledger.json.
//
// Outcomes (ADR 1216 D4, plus `red-off-case`, see its correction note):
//   red                   the named case failed on an assertion under sabotage
//   red-off-case          the file went red, but not on the named case (another
//                         case, or the file failed to load): not a witness
//   green-under-sabotage  nothing failed: the ratchet does not ratchet (a finding)
//   control-red           the file was not green before the patch: no verdict
//   patch-stale           the patch no longer applies: the code moved
//
// Lanes: `gate` (backend vitest), `frontend` (frontend vitest), `pg-live`
// (scripts/pg-live-lane.sh, which needs OPENWOP_PG_TEST_DSN; never printed).
// A pg-live row with `dsnEnv` is a live file the lane does not drive (the
// pgvector files read their own variable): it runs under backend vitest with
// that variable, which the caller sets. A live run that skips any case is not
// a green control.
//
// D4 says "in a scratch worktree at the named commit". This runs in the
// checkout it is started from, refusing a dirty one and reverting every patch,
// because a scratch worktree needs its own `npm ci` per run on an 8 GB machine.
// See the ADR's correction note.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryModule } from './lib/entry-module.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const QDIR = join(ROOT, 'docs', 'qualification');
const INVENTORY = join(QDIR, 'ratchets.json');
const LEDGER = join(QDIR, 'break-it-ledger.json');
const LEDGER_REL = 'docs/qualification/break-it-ledger.json';
const LANES = new Set(['gate', 'frontend', 'pg-live']);

function die(msg, code = 2) {
  process.stderr.write(`break-it: ${msg}\n`);
  process.exit(code);
}

function git(args, opts = {}) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', ...opts });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

/**
 * Every path a patch would change, as git itself applies it: the patch goes
 * onto a throwaway index read from HEAD, and the index is diffed against HEAD
 * with rename detection off. A rename therefore lists its old path (a
 * deletion) as well as its new one, which `git apply --numstat` does not.
 * Throws when the patch does not apply to HEAD.
 */
/** One index read from HEAD per (checkout, HEAD), copied for each patch: reading HEAD's
 *  ~15 000 entries for every one of ~80 patches took ~44 s on a loaded machine. */
const templates = new Map();
function headIndex(cwd) {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' });
  if (head.status !== 0) throw new Error(`git rev-parse HEAD: ${(head.stderr ?? '').trim()}`);
  const key = `${cwd}\0${head.stdout.trim()}`;
  let path = templates.get(key);
  if (!path || !existsSync(path)) {
    path = join(mkdtempSync(join(tmpdir(), 'break-it-head-')), 'index');
    const r = spawnSync('git', ['read-tree', 'HEAD'], { cwd, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: path } });
    if (r.status !== 0) throw new Error(`git read-tree HEAD: ${(r.stderr ?? '').trim()}`);
    templates.set(key, path);
  }
  return path;
}

export function patchPaths(patchFile, cwd = ROOT) {
  const dir = mkdtempSync(join(tmpdir(), 'break-it-idx-'));
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') };
  const git = (args) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args[0]} ${args[1] ?? ''} ${patchFile}: ${(r.stderr ?? '').trim()}`);
    return r.stdout ?? '';
  };
  try {
    copyFileSync(headIndex(cwd), join(dir, 'index'));
    git(['apply', '--cached', patchFile]);
    return git(['diff', '--cached', '--no-renames', '--name-only', '-z', 'HEAD']).split('\0').filter(Boolean);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Test code, fixtures and baselines, wherever they sit: a `test/`, `tests/`,
 * `__tests__/`, `__snapshots__/`, `__fixtures__/` or `e2e/` directory, a
 * `*.test.*` or `*.spec.*` file, a snapshot, or a recorded expected value
 * (`baseline*`, `golden*` or `expected*` data files, such as
 * `scripts/kb-eval/baseline.json`). A sabotage patch may never
 * touch one, and no guard may name one, even under a directory guard such as
 * `backend/typescript/src/`, which holds `__tests__/` directories.
 */
export const TEST_PATH = /(^|\/)(test|tests|__tests__|__snapshots__|__fixtures__|e2e)\/|\.(test|spec)\.[mc]?[jt]sx?$|\.snap$|(^|\/)(baseline|golden|expected)[^/]*\.(json|ya?ml|txt|csv)$/;

/** A guard is a file, or a directory when it ends in `/`. */
export function outsideGuards(paths, guards) {
  return paths.filter((p) => !guards.some((g) => (g.endsWith('/') ? p.startsWith(g) : p === g)));
}

/**
 * Why a row's sabotage may not run, or [] when it may. The patch must change
 * only the code its test guards: an allowlist, so a test, a fixture or a
 * committed baseline is refused without being listed.
 */
export function patchProblems(row, cwd = ROOT) {
  if (!Array.isArray(row.guards) || row.guards.length === 0) return [`${row.id}: no guards`];
  let paths;
  try { paths = patchPaths(resolve(cwd, row.sabotage), cwd); } catch (e) { return [`${row.id}: ${e.message}`]; }
  if (paths.length === 0) return [`${row.id}: the patch touches no file`];
  return [
    ...row.guards.filter((g) => TEST_PATH.test(g)).map((g) => `${row.id}: a guard names test code ${g}`),
    ...paths.filter((p) => TEST_PATH.test(p)).map((p) => `${row.id}: the patch touches test code ${p}`),
    ...outsideGuards(paths, row.guards).filter((p) => !TEST_PATH.test(p)).map((p) => `${row.id}: the patch touches ${p}, which its guards do not name`),
  ];
}

export function loadInventory(path = INVENTORY) {
  const inv = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(inv.ratchets)) throw new Error('ratchets.json: no `ratchets` array');
  return inv;
}

function loadLedger() {
  return existsSync(LEDGER) ? JSON.parse(readFileSync(LEDGER, 'utf8')) : { schema: 1, runs: [] };
}

function dirtyPaths() {
  // Not git(): its trim() would eat the leading status column of line one.
  const r = spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: ROOT, encoding: 'utf8' });
  if (r.status !== 0) die(`git status failed: ${r.stderr}`);
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(3))
    .filter((p) => p !== LEDGER_REL);
}

function requireClean(when) {
  const d = dirtyPaths();
  if (d.length > 0) {
    die(`${when}: the tree is not clean (${d.length} path(s), first: ${d[0]}). ` +
      'A sabotage must apply to a committed tree; commit or move your work first.');
  }
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

// ---- inside the slot -------------------------------------------------------

function runTest(row, label, scratch) {
  const out = join(scratch, `${label}.json`);
  const log = join(scratch, `${label}.log`);
  let r;
  if (row.lane === 'pg-live' && !row.dsnEnv) {
    const rel = row.test.replace(/^backend\/typescript\//, '');
    const reports = join(scratch, `${label}-reports`);
    r = spawnSync('bash', [join(ROOT, 'scripts', 'pg-live-lane.sh'), rel], {
      cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20,
      env: { ...process.env, OPENWOP_PG_LIVE_REPORT_DIR: reports },
    });
    const files = existsSync(reports) ? readdirSync(reports).filter((f) => f.endsWith('.json')) : [];
    if (files.length === 1) writeFileSync(out, readFileSync(join(reports, files[0])));
  } else {
    const cwd = join(ROOT, row.lane === 'frontend' ? 'frontend/react' : 'backend/typescript');
    const rel = row.test.replace(/^(backend\/typescript|frontend\/react)\//, '');
    r = spawnSync(process.execPath, [
      'node_modules/vitest/vitest.mjs', 'run', rel,
      '--reporter=default', '--reporter=json', `--outputFile.json=${out}`,
    ], {
      cwd, encoding: 'utf8', maxBuffer: 64 << 20,
      env: { ...process.env, OPENWOP_VITEST_NO_WAIT: '1', OPENWOP_HEAVY_SLOT: 'off', OPENWOP_SKIP_TESTCONTAINERS: '1' },
    });
  }
  writeFileSync(log, `${r.stdout ?? ''}\n${r.stderr ?? ''}`);
  // A live file that skips proved nothing (the H59 rule pg-live-lane.sh applies).
  return { ...summarise(out, r.status, row), strict: row.lane === 'pg-live' };
}

/** Reduce a vitest JSON report to what the ledger records. */
export function summarise(reportPath, exitCode, row) {
  let rep;
  try {
    rep = JSON.parse(readFileSync(reportPath, 'utf8'));
  } catch {
    return { exit: exitCode, report: false, passed: 0, failed: 0, skipped: 0, loadError: true, failingCases: [], firstFailure: null };
  }
  const failingCases = [];
  let firstFailure = null;
  let loadError = false;
  const base = basename(row.test);
  for (const file of rep.testResults ?? []) {
    if (file.status === 'failed' && (file.assertionResults ?? []).every((a) => a.status !== 'failed')) loadError = true;
    for (const a of file.assertionResults ?? []) {
      if (a.status !== 'failed') continue;
      failingCases.push(a.title);
      if (!firstFailure) {
        const msg = (a.failureMessages ?? []).join('\n');
        const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const m = new RegExp(`${esc}:(\\d+):(\\d+)`).exec(msg);
        firstFailure = { case: a.title, file: row.test, line: m ? Number(m[1]) : null };
      }
    }
  }
  return {
    exit: exitCode,
    report: true,
    passed: rep.numPassedTests ?? 0,
    failed: rep.numFailedTests ?? 0,
    skipped: (rep.numPendingTests ?? 0) + (rep.numTodoTests ?? 0),
    loadError,
    failingCases,
    firstFailure,
  };
}

export function controlGreen(control) {
  return control.report && control.failed === 0 && !control.loadError && control.passed > 0 && control.exit === 0 &&
    !(control.strict && control.skipped > 0);
}

export function verdict(control, sabotaged, caseName) {
  if (!controlGreen(control)) return 'control-red';
  if (!sabotaged) return 'patch-stale';
  if (sabotaged.failed === 0 && !sabotaged.loadError && sabotaged.exit === 0) return 'green-under-sabotage';
  if (sabotaged.failingCases.includes(caseName)) return 'red';
  return 'red-off-case';
}

function execMany(ids, outPath) {
  if (!process.env.OPENWOP_HEAVY_HELD) die('--exec runs only inside scripts/heavy.sh (OPENWOP_HEAVY_HELD is unset)');
  const results = [];
  for (const id of ids) {
    results.push(execOne(id));
    // Written after every ratchet, so a slot that ends early keeps what ran.
    writeFileSync(outPath, JSON.stringify(results));
    // A revert that failed leaves this ratchet's patch in the tree, and the next
    // one would run its control and sabotage on top of it. Stop the batch; the
    // caller's ensureReverted repairs the tree or stops with exit 3.
    const dirty = git(['status', '--porcelain', '--untracked-files=no']).out;
    if (dirty) die(`tree not clean after ${id}; stopping the batch (${ids.length - results.length} not run):\n${dirty}`, 3);
  }
}

function execOne(id) {
  const row = loadInventory().ratchets.find((r) => r.id === id);
  if (!row) die(`no ratchet ${id}`);
  const patch = join(ROOT, row.sabotage);
  const scratch = mkdtempSync(join(tmpdir(), `break-it-${id}-`));
  const result = { id, scratch };
  result.control = runTest(row, 'control', scratch);
  const check = git(['apply', '--check', patch]);
  if (!check.ok) {
    result.sabotaged = null;
    result.applyError = check.err.split('\n')[0];
  } else {
    let applied = false;
    const revert = () => {
      if (applied) {
        const r = git(['apply', '-R', patch]);
        if (!r.ok) process.stderr.write(`break-it: REVERT FAILED for ${id}: ${r.err}\n`);
        applied = false;
      }
    };
    const onSignal = (sig) => { revert(); process.exit(sig === 'SIGINT' ? 130 : 143); };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    try {
      const a = git(['apply', patch]);
      if (!a.ok) throw new Error(`git apply failed after --check passed: ${a.err}`);
      applied = true;
      result.sabotaged = runTest(row, 'sabotaged', scratch);
    } finally {
      revert();
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    }
  }
  return result;
}

// ---- outside the slot ------------------------------------------------------

function ensureReverted(row) {
  const patch = join(ROOT, row.sabotage);
  // If the reverse applies cleanly, the patch is still in the tree: take it out.
  if (git(['apply', '-R', '--check', patch]).ok) {
    process.stderr.write(`break-it: ${row.id}: patch still applied after the run; reverting\n`);
    const r = git(['apply', '-R', patch]);
    if (!r.ok) die(`could not revert ${row.sabotage}: ${r.err}. Fix the tree by hand before anything else.`, 3);
  }
  requireClean(`after ${row.id}`);
}

function runnable(row) {
  if (!LANES.has(row.lane)) die(`${row.id}: unknown lane ${row.lane}`);
  const dsnVar = row.dsnEnv ?? 'OPENWOP_PG_TEST_DSN';
  if (row.lane === 'pg-live' && !process.env[dsnVar]) {
    process.stderr.write(`break-it: ${row.id}: pg-live lane needs ${dsnVar}; not run\n`);
    return false;
  }
  return true;
}

/** One heavy-slot hold for `rows` (one row is a --light step), then a ledger row each. */
function runGroup(rows, runner) {
  const refused = rows.flatMap((r) => patchProblems(r));
  if (refused.length) die(`refusing to apply:\n  ${refused.join('\n  ')}`);
  requireClean(`before ${rows.map((r) => r.id).join(', ')}`);
  const commit = git(['rev-parse', 'HEAD']).out;
  const outDir = mkdtempSync(join(tmpdir(), 'break-it-out-'));
  const outPath = join(outDir, 'result.json');
  const label = rows.length === 1 ? rows[0].id : `${rows[0].id}+${rows.length - 1}`;
  const r = spawnSync('bash', [
    join(ROOT, 'scripts', 'heavy.sh'), ...(rows.length === 1 ? ['--light'] : []), `breakit:${label}`, '--',
    process.execPath, fileURLToPath(import.meta.url), '--exec', rows.map((x) => x.id).join(','), '--out', outPath,
  ], { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'] });
  for (const row of rows) ensureReverted(row);
  const results = existsSync(outPath) ? JSON.parse(readFileSync(outPath, 'utf8')) : [];
  rmSync(outDir, { recursive: true, force: true });
  if (results.length < rows.length) {
    process.stderr.write(`break-it: ${rows.length - results.length} of ${rows.length} not run (heavy.sh exit ${r.status}); no row written for them\n`);
  }
  const entries = [];
  for (const res of results) {
    const row = rows.find((x) => x.id === res.id);
    const outcome = verdict(res.control, res.sabotaged, row.case);
    const entry = {
      ratchet: row.id,
      patchSha256: sha256(join(ROOT, row.sabotage)),
      commit,
      date: new Date().toISOString(),
      runner,
      outcome,
      case: row.case,
      failingCases: res.sabotaged?.failingCases ?? [],
      firstFailure: res.sabotaged?.firstFailure ?? null,
      control: {
        result: controlGreen(res.control) ? 'green' : 'red',
        passed: res.control.passed, failed: res.control.failed, skipped: res.control.skipped,
      },
      sabotaged: res.sabotaged
        ? { passed: res.sabotaged.passed, failed: res.sabotaged.failed, skipped: res.sabotaged.skipped, loadError: res.sabotaged.loadError }
        : null,
      ...(res.applyError ? { applyError: res.applyError } : {}),
    };
    const ledger = loadLedger();
    ledger.runs.push(entry);
    writeFileSync(LEDGER, JSON.stringify(ledger, null, 2) + '\n');
    process.stdout.write(`break-it: ${row.id}: ${outcome}` +
      (entry.failingCases.length ? ` (failing: ${entry.failingCases.slice(0, 3).join(' | ')})` : '') + `; logs ${res.scratch}\n`);
    entries.push(entry);
  }
  return entries;
}

function main(argv) {
  const args = argv.slice(2);
  const flag = (name) => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  if (args[0] === '--exec') return execMany(args[1].split(','), args[args.indexOf('--out') + 1]);
  const inv = loadInventory();
  if (args.includes('--list')) {
    for (const r of inv.ratchets) process.stdout.write(`${r.id}\t${r.lane}\t${r.adr}\t${r.test}\n`);
    return;
  }
  if (args.includes('--check')) {
    let stale = 0;
    for (const r of inv.ratchets) {
      const ok = existsSync(join(ROOT, r.sabotage)) && git(['apply', '--check', join(ROOT, r.sabotage)]).ok;
      const problems = ok ? patchProblems(r) : [];
      if (!ok || problems.length) stale++;
      process.stdout.write(`${!ok ? 'STALE  ' : problems.length ? 'REFUSED' : 'applies'}  ${r.id}\n`);
      for (const p of problems) process.stdout.write(`         ${p}\n`);
    }
    process.exit(stale ? 1 : 0);
  }
  // The runner edits guarded source in place. In the shared checkout another
  // session's commit, gate or deploy could pick up a sabotaged file, so it runs
  // only in a linked worktree (CLAUDE.md: risky work goes in your own worktree).
  if (git(['rev-parse', '--git-dir']).out === git(['rev-parse', '--git-common-dir']).out) {
    die('refusing to run in the main checkout: sabotage patches are applied in place. Use a linked worktree (git worktree add).');
  }
  const batchArg = flag('--batch') ?? '1';
  const batch = Number(batchArg);
  if (!Number.isInteger(batch) || batch < 1) die(`--batch takes a whole number >= 1, not ${batchArg}`);
  // Start no new group after this many minutes, so a run inside a bounded
  // heavy-slot hold stops on its own rather than being killed mid-patch.
  const deadlineMin = Number(flag('--deadline-min') ?? 0);
  const deadline = deadlineMin > 0 ? Date.now() + deadlineMin * 60_000 : Infinity;
  const runner = flag('--runner') ?? process.env.OPENWOP_BREAKIT_RUNNER;
  if (!runner) die('name who is running this: --runner <session> (or OPENWOP_BREAKIT_RUNNER). ADR 1216 D7 reads it.');
  let rows;
  if (args.includes('--all')) rows = inv.ratchets;
  else if (args.includes('--unrun')) {
    // Done means a `red` run on the CURRENT patch; any other run, or a red run on
    // an older patch, leaves the row to run again.
    const done = new Set(loadLedger().runs
      .filter((x) => x.outcome === 'red')
      .filter((x) => { const r = inv.ratchets.find((y) => y.id === x.ratchet); return r && x.patchSha256 === sha256(join(ROOT, r.sabotage)); })
      .map((x) => x.ratchet));
    rows = inv.ratchets.filter((r) => !done.has(r.id));
  } else {
    rows = args.map((id) => inv.ratchets.find((r) => r.id === id) ?? die(`no ratchet ${id} in ratchets.json`));
  }
  if (rows.length === 0) die('nothing to run: name ids, or --all / --unrun');
  requireClean('start');
  // Ctrl-C or a SIGTERM from heavy.sh: start no new group. The group in flight
  // returns once its child is gone, and runGroup reverts it (ensureReverted)
  // before we exit. Without a handler Node would exit at once, unreverted.
  let stopSignal = null;
  const onStop = (sig) => { stopSignal = sig; };
  process.on('SIGINT', onStop);
  process.on('SIGTERM', onStop);
  const tally = {};
  const todo = rows.filter(runnable);
  if (todo.length < rows.length) tally['not-run'] = rows.length - todo.length;
  for (let i = 0; i < todo.length; i += batch) {
    if (stopSignal) {
      tally['not-run'] = (tally['not-run'] ?? 0) + todo.length - i;
      process.stdout.write(`break-it: ${stopSignal}; reverted, ${todo.length - i} left for --unrun\n`);
      break;
    }
    if (Date.now() > deadline) {
      tally['not-run'] = (tally['not-run'] ?? 0) + todo.length - i;
      process.stdout.write(`break-it: --deadline-min ${deadlineMin} reached; ${todo.length - i} left for --unrun\n`);
      break;
    }
    const group = todo.slice(i, i + batch);
    const entries = runGroup(group, runner);
    for (const e of entries) tally[e.outcome] = (tally[e.outcome] ?? 0) + 1;
    if (entries.length < group.length) tally['not-run'] = (tally['not-run'] ?? 0) + group.length - entries.length;
  }
  process.stdout.write(`break-it: done ${JSON.stringify(tally)}\n`);
  if (stopSignal) process.exit(stopSignal === 'SIGINT' ? 130 : 143);
}

if (isEntryModule(import.meta.url)) main(process.argv);
