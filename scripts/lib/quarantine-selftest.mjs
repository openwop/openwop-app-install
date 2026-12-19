#!/usr/bin/env node
// ADR 1231 P2 — self-test for scripts/lib/quarantine.mjs (the gate's self-test lane).
//
// Drives the REAL recordRecheck / recordRun / update / list against a temp
// ledger and a temp repo, and asserts both directions of every rule, so neither
// "quarantine everything" nor "quarantine nothing" can pass:
//   join after N flaky outcomes inside the window, and NOT after N-1 or after N
//   spread wider than the window; a `real` (failed alone) never joins; clean runs
//   release after M in a row and a flake resets the streak; a serial-lane clean
//   pass does not count (it is not full load); isolated flakes demote a plain
//   file to non-blocking and a CRITICAL file never; every transition is logged;
//   OPENWOP_QUARANTINE=off records and lists nothing.
// Sabotage hooks: QUARANTINE_SABOTAGE=no-critical|no-window|no-reset|no-real|no-main-tree|no-dirty-check|no-start-check|direct-imports-only breaks one rule
// in a copy of the module, and this test must go red.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
let modPath = path.join(here, 'quarantine.mjs');
// ci.sh exports the gate's own starting fingerprint; this suite sets its own.
delete process.env.OPENWOP_QUARANTINE_START_HEAD; delete process.env.OPENWOP_QUARANTINE_START_CLEAN;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quarantine-selftest-'));
const sab = process.env.QUARANTINE_SABOTAGE;
if (sab) {
  let src = fs.readFileSync(modPath, 'utf8');
  const swap = (a, b) => { if (!src.includes(a)) throw new Error(`sabotage anchor gone: ${a}`); src = src.replace(a, b); };
  if (sab === 'no-critical') swap('const c = critical();', 'const c = null;');
  else if (sab === 'no-window') swap('x > releasedAt && x > t - W', 'x > releasedAt');
  else if (sab === 'no-reset') swap("q.clean = 0;\n          // Flaked", "// Flaked");
  else if (sab === 'no-real') swap("if (q) { q.clean = 0; q.isolatedFlakes = 0; if (q.tier !== 'serial')", "if (false) { if (q.tier !== 'serial')");
  else if (sab === 'no-main-tree') swap("&& isMainTree(e.tree)) q.isolatedFlakes++", ") q.isolatedFlakes++");
  else if (sab === 'no-dirty-check') swap("if (dirty) return '';", "");
  else if (sab === 'no-start-check') swap("if (sc !== undefined && sc !== '1') return '';", "");
  else if (sab === 'direct-imports-only') swap("const loaded = loadedModules(file, led);", "const loaded = [];");
  else throw new Error(`unknown sabotage ${sab}`);
  for (const f of ['entry-module.mjs', 'risk-rules.mjs']) fs.copyFileSync(path.join(here, f), path.join(tmp, f));
  modPath = path.join(tmp, 'quarantine.mjs'); fs.writeFileSync(modPath, src);
}
const repo = path.join(tmp, 'repo'); const ledger = path.join(tmp, 'ledger');
const T = (n) => `backend/typescript/test/${n}.test.ts`;
for (const n of ['plain', 'twice', 'twice-pr', 'spread', 'real', 'release', 'stripe-pay', 'hand', 'reach-out', 'unknown']) {
  fs.mkdirSync(path.dirname(path.join(repo, T(n))), { recursive: true }); fs.writeFileSync(path.join(repo, T(n)), '');
}
fs.mkdirSync(path.join(repo, 'scripts/lib'), { recursive: true });
fs.writeFileSync(path.join(repo, 'scripts/lib/load-sensitive-tests.txt'), '# hand list\ntest/hand.test.ts\n');
// A git repo whose `main` holds one tree: the only tree that may demote.
const gitc = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
gitc('init', '-q', '-b', 'main'); gitc('add', '-A'); gitc('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base');
const MAIN_TREE = gitc('rev-parse', 'HEAD^{tree}').trim();
// Tracegate footprints: what each test LOADED (transitive). No footprint = critical.
const footprint = (file, loaded) => {
  const h = crypto.createHash('sha256').update(JSON.stringify(loaded)).digest('hex').slice(0, 16);
  fs.mkdirSync(path.join(ledger, 'blobs'), { recursive: true });
  fs.writeFileSync(path.join(ledger, 'blobs', `${h}.json.gz`), zlib.gzipSync(JSON.stringify(loaded)));
  const d = path.join(ledger, 'fp', 'backend', crypto.createHash('sha256').update(file).digest('hex').slice(0, 32));
  fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'c.json.gz'), zlib.gzipSync(JSON.stringify({ testFile: file, recordedAt: new Date().toISOString(), loaded: h })));
};
for (const n of ['plain', 'twice', 'twice-pr', 'spread', 'real', 'hand']) footprint(`backend/typescript/test/${n}.test.ts`, ['backend/typescript/src/plain.ts']);
footprint('backend/typescript/test/release.test.ts', ['backend/typescript/src/plain.ts', 'backend/typescript/src/routes/checkout.ts', 'backend/typescript/src/features/billing/stripeApi.ts']);
footprint('backend/typescript/test/reach-out.test.ts', ['backend/typescript/src/host/webhookEgressGuard.ts']);
process.env.OPENWOP_TRACEGATE_LEDGER = ledger; process.env.OPENWOP_TRACEGATE_ROOT = repo;
process.env.OPENWOP_TRACEGATE_HOST = 'selftest';
for (const k of Object.keys(process.env)) if (k.startsWith('OPENWOP_QUARANTINE')) delete process.env[k];
const q = await import(pathToFileURL(modPath).href);

let fails = 0;
const check = (name, cond, detail = '') => { console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : ` — ${detail}`}`); if (!cond) fails++; };
const o = { ledger, root: repo };
const D = 86_400_000;
const at = (daysAgo) => new Date(Date.now() - daysAgo * D).toISOString();
// Rows straight into the outcomes log (with chosen times), then a real update().
const outFile = path.join(ledger, 'quarantine', 'outcomes-selftest.tsv');
const put = (file, outcome, where, daysAgo, tree = MAIN_TREE) => {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  if (!fs.existsSync(outFile)) fs.writeFileSync(outFile, 'at\tlane\tfile\thead\toutcome\twhere\tload1\tcores\ttree\n');
  fs.appendFileSync(outFile, [at(daysAgo), 'backend', file, 'h', outcome, where, '9', '10', tree].join('\t') + '\n');
};
const tierOf = (f) => q.readState(ledger).files?.backend?.[f]?.tier ?? null;

// ── through the gate's own entry points ──────────────────────────────────────
q.recordRecheck({ lane: 'backend', head: 'h1', results: { [T('plain')]: { result: 'passed' } }, ...o });
check('one flaky outcome does NOT quarantine (N = 2)', tierOf(T('plain')) === null);
q.recordRecheck({ lane: 'backend', head: 'h2', results: { [T('plain')]: { result: 'passed' }, [T('real')]: { result: 'failed' } }, ...o });
check('two flaky outcomes inside the window → serial tier', tierOf(T('plain')) === 'serial', JSON.stringify(q.readState(ledger)));
q.recordRecheck({ lane: 'backend', head: 'h3', results: { [T('real')]: { result: 'failed' } }, ...o });
check('a file that FAILS alone (real) never joins', tierOf(T('real')) === null);
q.recordRecheck({ lane: 'backend', head: 'h4', results: { [T('real')]: { result: 'timeout' } }, ...o });
check('a timed-out re-check records nothing', !fs.readFileSync(outFile, 'utf8').includes('\th4\t'));
check('list: the serial tier, lane-relative', JSON.stringify(q.list({ lane: 'backend', tier: 'serial', ...o })) === JSON.stringify(['test/plain.test.ts']));
const log = () => fs.readFileSync(path.join(ledger, 'quarantine', 'log-selftest.tsv'), 'utf8');
check('the addition is logged with its reason', /\tadd\tbackend\tbackend\/typescript\/test\/plain\.test\.ts\tserial\t2 flaky outcomes/.test(log()), log());

// Release must be reachable from the gate alone: clean passes in ANY lane count.
const res = (f, status) => new Map([[f, { status }]]);
for (let i = 0; i < 4; i++) q.recordRun({ lane: 'backend', head: `s${i}`, results: res(T('plain'), 'passed'), ...o });
check('4 clean runs (serial lane) do not release (M = 5)', tierOf(T('plain')) === 'serial');
q.recordRecheck({ lane: 'backend', head: 'p-flake', results: { [T('plain')]: { result: 'passed' } }, source: 'probe', ...o });
for (let i = 0; i < 4; i++) q.recordRun({ lane: 'backend', head: `r${i}`, results: res(T('plain'), 'passed'), ...o });
check('a flake resets the clean streak (4 more after it still hold)', tierOf(T('plain')) === 'serial', JSON.stringify(q.readState(ledger).files?.backend?.[T('plain')]));
q.recordRun({ lane: 'backend', head: 'r4', results: res(T('plain'), 'passed'), ...o });
check('5 clean runs in a row in the GATE\'s serial lane → released (no probe needed)', tierOf(T('plain')) === null);
check('the removal is logged', /\tremove\tbackend\tbackend\/typescript\/test\/plain\.test\.ts\t/.test(log()), log());
check('a probe flake while quarantined never demotes (it is starved on purpose)', !/demote/.test(log()));

// ── the window ───────────────────────────────────────────────────────────────
put(T('spread'), 'flaky', 'parallel', 30); put(T('spread'), 'flaky', 'parallel', 1);
q.update(o);
check('two flakes 29 days apart (window 14) do NOT join', tierOf(T('spread')) === null);

// ── demotion: plain → non-blocking; critical never ───────────────────────────
for (const f of [T('twice'), T('twice-pr'), T('stripe-pay')]) { put(f, 'flaky', 'parallel', 5, ''); put(f, 'flaky', 'parallel', 4, 'f00dfeed'); } // join: any tree
q.update(o);
check('joined serial first, on evidence from ANY tree (joining is safe)', tierOf(T('twice')) === 'serial' && tierOf(T('twice-pr')) === 'serial' && tierOf(T('stripe-pay')) === 'serial');
for (const f of [T('twice'), T('stripe-pay')]) { put(f, 'flaky', 'serial', 3); put(f, 'flaky', 'serial', 2); } // flaky while isolated, on main's tree
put(T('twice-pr'), 'flaky', 'serial', 3, 'deadbeefcafe'); put(T('twice-pr'), 'flaky', 'serial', 2, ''); // ...on trees that never reached main
q.update(o);
check('isolated flakes on trees that never reached main (an unmerged PR, a bisect half) do NOT demote', tierOf(T('twice-pr')) === 'serial', JSON.stringify(q.readState(ledger).files?.backend?.[T('twice-pr')]));
check('isolated flakes demote a plain file to NON-BLOCKING', tierOf(T('twice')) === 'nonblocking', JSON.stringify(q.readState(ledger).files?.backend));
const flaky = await import('./train-flaky.mjs');
check('the approval gate is a critical area here and in train-flaky, and the two lists agree', q.CRITICAL_AREAS.includes('approvals')
  && JSON.stringify([...q.CRITICAL_AREAS].sort()) === JSON.stringify([...flaky.CRITICAL_AREAS].sort()), `${q.CRITICAL_AREAS} vs ${[...flaky.CRITICAL_AREAS]}`);
check('a CRITICAL file (payments) stays SERIAL however often it flakes', tierOf(T('stripe-pay')) === 'serial', JSON.stringify(q.readState(ledger).files?.backend));
check('...and says why', /critical/.test(q.readState(ledger).files.backend[T('stripe-pay')]?.criticalHold ?? ''));
check('list nonblocking: the plain file only', JSON.stringify(q.list({ lane: 'backend', tier: 'nonblocking', ...o })) === JSON.stringify(['test/twice.test.ts']));
check('the demotion is logged', /\tdemote\tbackend\tbackend\/typescript\/test\/twice\.test\.ts\tnonblocking\t/.test(log()), log());
q.recordRun({ lane: 'backend', head: 'nbf', results: res(T('twice'), 'failed'), ...o });
{
  // A `real` (failed alone) puts a non-blocking file back in the blocking serial lane.
  const sp0 = path.join(ledger, 'quarantine', 'state.json'); const before0 = fs.readFileSync(sp0, 'utf8');
  const out0 = fs.readFileSync(outFile, 'utf8');
  put(T('twice'), 'real', 'nonblocking', 0.5, '');
  q.update(o);
  check('a REAL failure (fails alone, any tree) moves a non-blocking file back to BLOCKING serial', tierOf(T('twice')) === 'serial', JSON.stringify(q.readState(ledger).files?.backend?.[T('twice')]));
  check('...and that is logged', /\tpromote\tbackend\tbackend\/typescript\/test\/twice\.test\.ts\tserial\t/.test(log()), log());
  fs.writeFileSync(outFile, out0); fs.writeFileSync(sp0, before0); // back to the non-blocking state for what follows
}
check('a non-blocking red is recorded as `fail`', /\tnbf\tfail\tnonblocking\t/.test(fs.readFileSync(outFile, 'utf8')));
process.env.OPENWOP_QUARANTINE_NONBLOCKING = 'off';
check('OPENWOP_QUARANTINE_NONBLOCKING=off: the non-blocking file runs serial', q.list({ lane: 'backend', tier: 'nonblocking', ...o }).length === 0 && q.list({ lane: 'backend', tier: 'serial', ...o }).includes('test/twice.test.ts'));
delete process.env.OPENWOP_QUARANTINE_NONBLOCKING;
// Defence in depth: a hand-edited state calling a critical file non-blocking.
const sp = path.join(ledger, 'quarantine', 'state.json'); const st = JSON.parse(fs.readFileSync(sp, 'utf8'));
st.files.backend[T('stripe-pay')].tier = 'nonblocking'; fs.writeFileSync(sp, JSON.stringify(st));
check('list never returns a critical file as non-blocking, whatever the state says', !q.list({ lane: 'backend', tier: 'nonblocking', ...o }).includes('test/stripe-pay.test.ts') && q.list({ lane: 'backend', tier: 'serial', ...o }).includes('test/stripe-pay.test.ts'));
q.update(o);

// ── the hand list is watched (being retired) and its clean runs recorded ────
q.recordRun({ lane: 'backend', head: 'hand1', results: res(T('hand'), 'passed'), ...o });
check('a hand-list file passing in the gate is recorded clean, where=serial', fs.readFileSync(outFile, 'utf8').includes('\thand1\tclean\tserial\t'));
check('...but a serial pass does not count toward RETIRING a hand-list entry (needs full load)', q.status({ ...o, json: true, quiet: true }).static.find((x) => x.file === T('hand'))?.cleanStreak === 0);
q.recordRun({ lane: 'backend', head: 'hand2', results: res(T('hand'), 'passed'), source: 'probe', ...o });
check('a hand-list file passing in the probe: a clean outcome (toward retiring it)', fs.readFileSync(outFile, 'utf8').includes('\thand2\tclean\tprobe\t'));
q.recordRun({ lane: 'backend', head: 'unwatched', results: res(T('release'), 'passed'), ...o });
check('an unwatched file records nothing (the log stays small)', !fs.readFileSync(outFile, 'utf8').includes('\tunwatched\t'));

// ── the nightly probe's ingest: clean outcomes + re-check batches ───────────
{
  const run = path.join(tmp, 'probe-run'); fs.mkdirSync(run, { recursive: true });
  const fails = Array.from({ length: 12 }, (_, i) => ({ name: path.join(repo, `backend/typescript/test/f${i}.test.ts`), status: 'failed', assertionResults: [] }));
  fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify({ testResults: [{ name: path.join(repo, T('hand')), status: 'passed' }, ...fails] }));
  const r = q.probeIngest({ lane: 'backend', run, head: 'probe1', ...o });
  check('probe-ingest: 12 failures → 2 re-check batches of ≤ 10', r.dirs.length === 2 && JSON.parse(fs.readFileSync(path.join(r.dirs[1], 'results.json'), 'utf8')).testResults.length === 2, JSON.stringify(r.dirs));
  check('probe-ingest: a watched file passing in the probe is recorded clean', fs.readFileSync(outFile, 'utf8').includes('\tprobe1\tclean\tprobe\t'));
}

// ── evidence tree: a dirty working tree or a moved HEAD carries NO demotion weight ──
{
  const H = gitc('rev-parse', 'HEAD').trim().slice(0, 12);
  const treeCol = (head) => { const rows = fs.readFileSync(outFile, 'utf8').trim().split('\n'); const hdr = rows[0].split('\t'); const r = rows.reverse().find((l) => l.split('\t')[hdr.indexOf('head')] === head); return r ? r.split('\t')[hdr.indexOf('tree')] : undefined; };
  q.recordRecheck({ lane: 'backend', head: H, results: { [T('spread')]: { result: 'passed' } }, ...o });
  check('a clean checkout at a main HEAD records main\'s tree (demotion weight)', treeCol(H) === MAIN_TREE, `${treeCol(H)} vs ${MAIN_TREE}`);
  fs.appendFileSync(path.join(repo, T('spread')), '// local edit\n'); // a tracked file, uncommitted
  const before = fs.readFileSync(outFile, 'utf8');
  q.recordRecheck({ lane: 'backend', head: H, results: { [T('twice-pr')]: { result: 'passed' } }, ...o });
  const added = fs.readFileSync(outFile, 'utf8').slice(before.length);
  check('a DIRTY tree at a main HEAD records tree "" (no demotion weight)', added.includes(T('twice-pr')) && added.replace(/\n$/, '').split('\t').pop() === '', JSON.stringify(added));
  check('...and evidenceTree says so directly', q.evidenceTree(H, repo) === '');
  gitc('checkout', '--', T('spread'));
  check('a clean tree whose HEAD MOVED since the run started records tree ""', q.evidenceTree('0123456789ab', repo) === '');
  check('...and back on the run\'s own HEAD it is main\'s tree again', q.evidenceTree(H, repo) === MAIN_TREE);
  // Round 3: the run's STARTING fingerprint. Dirty at start, clean again by record
  // time on the same HEAD, is still no evidence about main's tree.
  process.env.OPENWOP_QUARANTINE_START_HEAD = gitc('rev-parse', 'HEAD').trim(); process.env.OPENWOP_QUARANTINE_START_CLEAN = '0';
  check('a tree DIRTY AT START (clean again at record time, same HEAD) records tree ""', q.evidenceTree(H, repo) === '');
  const b2 = fs.readFileSync(outFile, 'utf8');
  q.recordRecheck({ lane: 'backend', head: H, results: { [T('twice-pr')]: { result: 'passed' } }, ...o });
  check('...and the recorded row carries tree ""', fs.readFileSync(outFile, 'utf8').slice(b2.length).replace(/\n$/, '').split('\t').pop() === '');
  process.env.OPENWOP_QUARANTINE_START_CLEAN = '1';
  check('clean at start and at record time, same HEAD: main\'s tree', q.evidenceTree(H, repo) === MAIN_TREE);
  process.env.OPENWOP_QUARANTINE_START_HEAD = '0123456789abcdef';
  check('a run that STARTED on another HEAD records tree ""', q.evidenceTree(H, repo) === '');
  delete process.env.OPENWOP_QUARANTINE_START_HEAD; delete process.env.OPENWOP_QUARANTINE_START_CLEAN;
}

// ── the classifier ───────────────────────────────────────────────────────────
check('critical by name: kms, tenant, stripe, migration, byok', ['kms-backends', 'adr1185-iso10-cross-tenant-routes', 'stripe-webhook', 'app-version-migrations', 'byok-store'].every((n) => q.criticalReason(T(n), repo)));
fs.writeFileSync(path.join(repo, T('release')), "import { x } from '../src/features/billing/stripeApi';\n");
check('critical by import: a test importing features/billing/ (payments)', /payments/.test(q.criticalReason(T('release'), repo) ?? ''));
fs.writeFileSync(path.join(repo, T('release')), '');
check('critical TRANSITIVELY: no critical import, but its footprint LOADED features/billing/', /loads .*billing.*payments/.test(q.criticalReason(T('release'), repo) ?? ''), q.criticalReason(T('release'), repo));
check('critical transitively: loaded an egress module (egress area)', /egress/.test(q.criticalReason(T('reach-out'), repo) ?? ''), q.criticalReason(T('reach-out'), repo));
check('critical by name: egress / ssrf / outbound', ['webhook-egress-guard', 'ssrf-probe', 'outbound-fetch'].every((n) => q.criticalReason(T(n), repo)));
check('NO footprint = critical (cannot be shown safe)', /no Tracegate footprint/.test(q.criticalReason(T('unknown'), repo) ?? ''));
check('NOT critical: a plain name whose footprint loads nothing critical', q.criticalReason(T('twice'), repo) === null, q.criticalReason(T('twice'), repo));

// ── off switch ───────────────────────────────────────────────────────────────
process.env.OPENWOP_QUARANTINE = 'off';
const before = fs.readFileSync(outFile, 'utf8');
q.recordRecheck({ lane: 'backend', head: 'off', results: { [T('plain')]: { result: 'passed' } }, ...o });
check('OPENWOP_QUARANTINE=off records nothing and lists nothing', fs.readFileSync(outFile, 'utf8') === before && q.list({ lane: 'backend', tier: 'serial', ...o }).length === 0);
delete process.env.OPENWOP_QUARANTINE;

fs.rmSync(tmp, { recursive: true, force: true });
if (fails) { console.error(`quarantine-selftest: ${fails} failure(s)`); process.exit(1); }
console.log('quarantine-selftest: all checks passed');
