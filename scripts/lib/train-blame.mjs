// ADR 1253 D3 / P4: name the car a red train's failure points at, from what the
// failing test LOADED, before (or instead of) a bisect.
//
// ADVISORY. Nothing here decides anything: the train prints the answer, logs it,
// and bisects exactly as before. The log is the measurement P4's exit criterion
// needs: how often this names the PR the bisect then finds.
//
// The rule, per failing test file:
//   - its footprint is what it loaded when it last passed (train-flaky.mjs
//     footprintOf: the live footprint, else the list kept before the drop);
//   - a car is a SUSPECT when its own change (merge-base..head) touches the test
//     file, a module the test loaded, or a whole-lane input (lockfile, config,
//     test setup: Tracegate's own `global` pattern);
//   - one suspect  → `one`: that car;
//     several      → `several`: a bisect only needs those;
//     none         → `none`: no single car touches what the test loaded. That is
//                    NOT an acquittal (see the limits), it is "look elsewhere
//                    first": load, environment, or two cars interacting.
//
// Limits, stated so nobody reads more into an answer than it holds:
//   - The footprint is the LAST GREEN run's. A car that makes the test load a
//     file it never loaded before is caught only if it did so by editing a file
//     the test already loaded (an import added to a loaded module). A new file
//     found by a directory scan or a registry is invisible here.
//   - Module level, not function level: a car that edits a loaded file in a
//     function the test never runs is still a suspect. It over-blames, by design.
//   - No footprint, or one that is old → `unknown`. Never a guess.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { footprintHits, footprintOf, FP_MAX_HOURS, watchedPaths } from './train-flaky.mjs';

export const LANE_DIRS = { backend: 'backend/typescript', frontend: 'frontend/react' };
// Whole-lane inputs. Kept in step with tracegate.mjs LANES[*].global by
// test-train-blame.mjs, which reads that file's own patterns.
export const GLOBAL = {
  backend: /^(backend\/typescript\/(package(-lock)?\.json|vitest\.config\.ts|tsconfig[^/]*\.json|test\/setup\/)|package(-lock)?\.json|\.nvmrc|\.node-version|scripts\/lib\/tracegate-recorder\.mjs)/,
  frontend: /^(frontend\/react\/(package(-lock)?\.json|vitest\.config\.ts|vite\.config\.ts|tsconfig[^/]*\.json|src\/test\/)|package(-lock)?\.json|\.nvmrc|\.node-version|scripts\/lib\/tracegate-recorder\.mjs)/,
};
export const laneOf = (file) => Object.keys(LANE_DIRS).find((l) => file.startsWith(`${LANE_DIRS[l]}/`)) ?? null;

const git = (root, args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });

/** What one car changed on its own: merge-base(base, head)..head. null when git cannot say. */
export function carChanges(root, base, head) { return carDiff(root, base, head)?.changed ?? null; }
/** The same, with the files the car ADDS (absent at its merge-base) apart: { changed, added } or null. */
export function carDiff(root, base, head) {
  try {
    const mb = git(root, ['merge-base', base, head]).trim();
    const names = (...flags) => git(root, ['diff', '--name-only', ...flags, mb, head]).split('\n').filter(Boolean);
    // `changed` lists both sides of a rename. `added` detects renames (-M), so a test
    // that was only MOVED is not "new": it ran before this car under its old name.
    return { changed: names('--no-renames'), added: names('-M', '--diff-filter=A') };
  } catch { return null; }
}

/**
 * Blame one failing file.
 * @param file    repo-relative test file
 * @param fp      { modules, recordedAt, source } or null
 * @param cars    [{ pr, changed: string[] | null, added?: string[] }]
 * @returns { file, verdict: 'one'|'several'|'none'|'unknown', suspects: [{pr, why}], reason }
 */
export function blameFile(file, fp, cars, { now = Date.now() } = {}) {
  const lane = laneOf(file);
  if (!lane) return { file, verdict: 'unknown', suspects: [], reason: 'not a file of a lane with footprints' };
  const unread = cars.filter((c) => !Array.isArray(c.changed)).map((c) => c.pr);
  if (unread.length) return { file, verdict: 'unknown', suspects: [], reason: `the change of #${unread.join(', #')} could not be read` };
  // The test file itself and the whole-lane inputs need no footprint to be judged.
  const direct = [];
  for (const c of cars) {
    if (c.changed.includes(file)) direct.push({ pr: c.pr, why: 'changes the test file itself' });
    else { const g = c.changed.find((p) => GLOBAL[lane].test(p)); if (g) direct.push({ pr: c.pr, why: `changes a whole-lane input (${g})` }); }
  }
  if (!fp || !Array.isArray(fp.modules)) {
    // The one case with an answer: the test file is NEW in exactly one car (absent at
    // its merge-base) and no other car changes it. It never ran before that car, so
    // that car wrote the failing test. An EDIT to an existing test proves nothing
    // here: without a footprint no other car has been judged.
    const adders = cars.filter((c) => Array.isArray(c.added) && c.added.includes(file));
    const touchers = cars.filter((c) => c.changed.includes(file));
    if (adders.length === 1 && touchers.length === 1) return { file, verdict: 'one', suspects: [{ pr: adders[0].pr, why: 'adds the test file (it never ran before this car)' }], reason: 'no footprint, and one car adds the test file' };
    return { file, verdict: 'unknown', suspects: direct, reason: 'no footprint: what it loads is not known' };
  }
  const ageH = (now - Date.parse(fp.recordedAt ?? '')) / 3600e3;
  if (!(ageH <= FP_MAX_HOURS)) return { file, verdict: 'unknown', suspects: direct, reason: `its footprint is ${Number.isFinite(ageH) ? `${Math.round(ageH)} h` : 'of unknown age'} old (limit ${FP_MAX_HOURS} h)` };
  // What it loaded AND what it read: a car that edits a data file the test reads
  // (a ledger, a fixture) is as much a suspect as one that edits an import.
  const watch = new Set(watchedPaths(fp));
  const named = new Set(direct.map((s) => s.pr));
  const suspects = [...direct];
  for (const c of cars) {
    if (named.has(c.pr)) continue;
    const hit = footprintHits(fp, c.changed);
    if (hit.length) suspects.push({ pr: c.pr, why: `changes ${hit.length} file(s) it loaded or read (${hit.slice(0, 2).join(', ')}${hit.length > 2 ? ', …' : ''})` });
  }
  const verdict = suspects.length === 0 ? 'none' : suspects.length === 1 ? 'one' : 'several';
  const reason = verdict === 'none' ? `no car changes the test, the ${watch.size} files it loaded or read, or a whole-lane input`
    : verdict === 'one' ? `only #${suspects[0].pr} touches it` : `${suspects.length} of ${cars.length} cars touch it`;
  return { file, verdict, suspects, reason };
}

/**
 * The train's answer over every failing file.
 *   named       every file blames the same single car
 *   narrowed    every file has suspects; a bisect needs only `among`
 *   not-a-car   no failing file is touched by any car
 *   unknown     at least one file could not be judged (so nothing is ruled out)
 */
export function blameTrain(files, cars) {
  const all = cars.map((c) => c.pr);
  if (!files.length) return { verdict: 'unknown', among: all, reason: 'no failing file to judge', files };
  const unknown = files.filter((f) => f.verdict === 'unknown');
  if (unknown.length) return { verdict: 'unknown', among: all, reason: `${unknown.length} of ${files.length} failing file(s) could not be judged (${unknown[0].file}: ${unknown[0].reason})`, files };
  if (files.every((f) => f.verdict === 'none')) return { verdict: 'not-a-car', among: [], reason: `no car touches what the ${files.length} failing file(s) loaded`, files };
  const touched = files.filter((f) => f.verdict !== 'none');
  const among = [...new Set(touched.flatMap((f) => f.suspects.map((s) => s.pr)))];
  // A file no car touches, beside files a car does: the car is still the first place to look.
  const partial = touched.length < files.length ? `; ${files.length - touched.length} other failing file(s) are touched by no car` : '';
  if (among.length === 1 && touched.every((f) => f.verdict === 'one')) return { verdict: 'named', among, reason: `#${among[0]} is the only car that touches ${touched.length} failing file(s)${partial}`, files };
  return { verdict: 'narrowed', among, reason: `${among.length} of ${all.length} cars touch the failing files${partial}`, files };
}

/** Blame a red from its packets. cars: [{ pr, head }]. */
export function blame({ root, base, cars, packets, ledger, now = Date.now() }) {
  const withChanges = cars.map((c) => { const d = carDiff(root, base, c.head); return { pr: String(c.pr), changed: d?.changed ?? null, added: d?.added ?? [] }; });
  const failing = [...new Set(packets.flatMap((p) => [...(p.failed ?? []), ...(p.moreFailed ?? [])].map((f) => (typeof f === 'string' ? f : f.file)).filter(Boolean)))];
  const files = failing.map((f) => blameFile(f, footprintOf(f, ledger), withChanges, { now }));
  return blameTrain(files, withChanges);
}

// ── a red OUTSIDE the test lanes: blame by the failed stage ──────────────────
// A red in a static stage (the test-admission check, a typecheck, the frontend
// build, the gate's own self-tests) leaves no Tracegate packet, so `predict` said
// "no red packet" for 18 of 46 predictions (MacBook-Pro-48, 2026-12-20..22). The
// stage log (scripts/lib/stage-times.sh) says which stage failed. A stage with a
// rule below names the cars that change what that stage checks; a failed stage
// with NO rule keeps the answer `unknown`, never a guess. Like the file rule it
// over-blames (any frontend change is a suspect of a frontend build red).
const TEST_FILE = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$|^scripts\/test-[^/]+$/;
export const STAGE_RULES = [
  { stage: /^test admission:/, what: 'adds a test file or changes the admission rules',
    hit: (c) => (c.added ?? []).filter((p) => TEST_FILE.test(p)).concat(c.changed.filter((p) => /^(docs\/steward\/test-(file-cap|admission-grandfather)\.txt|scripts\/check-test-admission\.mjs)$/.test(p))) },
  { stage: /^(frontend-static$|frontend: lint \+ build)/, what: 'changes the frontend or a whole-lane input',
    hit: (c) => c.changed.filter((p) => p.startsWith('frontend/react/') || GLOBAL.frontend.test(p)) },
  { stage: /^backend: (build|typecheck)/, what: 'changes the backend or a whole-lane input',
    hit: (c) => c.changed.filter((p) => p.startsWith('backend/typescript/') || GLOBAL.backend.test(p)) },
  { stage: /^(selftests$|gate tooling self-tests|deploy gates)/, what: 'changes the gate tooling (scripts/)',
    hit: (c) => c.changed.filter((p) => p.startsWith('scripts/')) },
];
// Suites leave packets; a suite red with none is not a stage this rule can judge.
const SUITE_STAGE = /vitest|^tracegate-|serial load-sensitive/;
const IGNORED_STAGE = (name, rc) => !name || rc === 143 || /^heavy slot:/.test(name);

/** The failed stages of the LATEST gate run on <head> at or after <since> that failed a stage (a
 *  later run the heavy slot killed, or that failed nothing, does not hide it), from the stage log. */
export function readFailedStages({ root, head, since = '', file }) {
  let path = file ?? process.env.OPENWOP_STAGE_TIMES_FILE;
  if (!path) {
    try { path = join(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim(), `stage-times-${hostname().split('.')[0]}.tsv`); } catch { return []; }
  }
  let text = ''; try { text = readFileSync(path, 'utf8'); } catch { return []; }
  const h = String(head ?? '').slice(0, 12);
  if (!h) return [];
  const rows = text.split('\n').filter(Boolean).map((l) => l.split('\t')).map(([at, run, hd, mode, kind, name, , , rc]) => ({ at, run, head: hd, mode, kind, name, rc: Number(rc) }))
    .filter((r) => r.head?.startsWith(h) && r.at >= since && (r.kind === 'step' || r.kind === 'lane-total'));
  const failed = rows.filter((r) => r.rc !== 0 && Number.isFinite(r.rc) && !IGNORED_STAGE(r.name, r.rc));
  if (!failed.length) return [];
  const run = failed.reduce((a, r) => (r.at > a.at ? r : a)).run;
  return [...new Set(failed.filter((r) => r.run === run).map((r) => r.name))];
}

/** Blame failed stages the way blameTrain blames failing files. cars: [{ pr, changed, added }]. */
export function blameStages(stages, cars) {
  const files = stages.map((name) => {
    const file = `stage: ${name}`;
    if (SUITE_STAGE.test(name)) return { file, verdict: 'unknown', suspects: [], reason: 'a suite red with no packet' };
    const rule = STAGE_RULES.find((r) => r.stage.test(name));
    if (!rule) return { file, verdict: 'unknown', suspects: [], reason: 'no stage rule for it' };
    const unread = cars.filter((c) => !Array.isArray(c.changed)).map((c) => c.pr);
    if (unread.length) return { file, verdict: 'unknown', suspects: [], reason: `the change of #${unread.join(', #')} could not be read` };
    const suspects = cars.map((c) => ({ c, hit: rule.hit(c) })).filter((x) => x.hit.length).map((x) => ({ pr: x.c.pr, why: `${rule.what} (${x.hit.slice(0, 2).join(', ')}${x.hit.length > 2 ? ', …' : ''})` }));
    return { file, verdict: suspects.length === 0 ? 'none' : suspects.length === 1 ? 'one' : 'several', suspects, reason: rule.what };
  });
  return blameTrain(files, cars);
}

/** No packet: blame from the stage log, else say so. */
export function blameFromStages({ root, base, cars, head, since }) {
  const stages = readFailedStages({ root, head, since });
  if (!stages.length) return null;
  const withChanges = cars.map((c) => { const d = carDiff(root, base, c.head); return { pr: String(c.pr), changed: d?.changed ?? null, added: d?.added ?? [] }; });
  const r = blameStages(stages, withChanges);
  const reason = r.reason.replace(/failing file\(s\) loaded/g, 'failed stage(s) check').replace(/failing file\(s\)/g, 'failed stage(s)').replace(/the failing files/g, 'the failed stages');
  return { ...r, reason: `${reason} [no red packet; from the failed stage(s): ${stages.map((s) => s.slice(0, 40)).join('; ')}]` };
}

/**
 * Which cars touch what the failing files depend on: the test file itself, a
 * whole-lane input, or a file its footprint names. For a red MAIN (a train that
 * left its whole batch open) these are the candidate FIXES, not culprits (ADR 1253
 * D6, advisory). cars: [{ pr, changed: string[] }], e.g. every open PR's files.
 * A failing file with no usable footprint goes to `unknown`: nothing is inferred
 * for it, and its direct touchers (the test file, a whole-lane input) still count.
 */
export function touching(files, cars, ledger, { now = Date.now() } = {}) {
  const per = files.map((f) => blameFile(f, footprintOf(f, ledger), cars, { now }));
  const among = [...new Set(per.flatMap((r) => r.suspects.map((s) => String(s.pr))))].sort((a, b) => Number(a) - Number(b));
  const unknown = per.filter((r) => r.verdict === 'unknown').map((r) => r.file);
  return { among, unknown, files: per };
}

// ── the log: prediction now, the bisect's answer later ───────────────────────
// Per machine: `tracegate.mjs sync` does not copy this file, so a score is one
// machine's trains. The train logs an `actual` only when a bisect really ran to
// its end on a single batch (merge-train.sh blame_settle says when it does not).
export const logPath = (ledger, host = hostname().split('.')[0]) => join(ledger, `blame-${host}.tsv`);
const cell = (s) => String(s ?? '').replace(/[\t\n\r]+/g, ' ');
/** kind `predict`: what blame said. kind `actual`: what the bisect left open (`-` for none). */
export function logRow(ledger, row) {
  const cols = [row.at ?? new Date().toISOString(), row.kind, row.train, row.head ?? '', (row.cars ?? []).join(','), row.verdict ?? '', (row.among ?? []).join(',') || '-', row.reason ?? ''];
  appendFileSync(logPath(ledger), cols.map(cell).join('\t') + '\n');
}
export function readLog(ledger, host) {
  let text = ''; try { text = readFileSync(logPath(ledger, host), 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).map((l) => { const [at, kind, train, head, cars, verdict, among, reason] = l.split('\t'); return { at, kind, train, head, cars: cars ? cars.split(',') : [], verdict, among: among && among !== '-' ? among.split(',') : [], reason }; });
}
/**
 * How the predictions did, over trains that have BOTH a prediction and an actual.
 * A prediction is scored against the cars the bisect left open:
 *   named     right when the one car named is exactly the culprit set
 *   narrowed  right when every culprit is inside `among`; `saved` = cars it ruled out
 *   not-a-car right when the bisect left nothing open
 *   unknown   never scored (it claimed nothing)
 * `wrong` is the number that matters: a culprit this would have ruled out.
 * A train of ONE car is not scored: "named #N" is right there by construction
 * (counted in `oneCar`).
 */
export function score(rows) {
  const actual = new Map();
  for (const r of rows) if (r.kind === 'actual') actual.set(r.train, r.among);
  const out = { trains: 0, oneCar: 0, unknown: 0, named: { n: 0, right: 0 }, narrowed: { n: 0, right: 0, ruledOut: 0, of: 0 }, notACar: { n: 0, right: 0 }, wrong: [] };
  const seen = new Set();
  for (const r of rows) {
    // One prediction per train: its FIRST, on the whole train, before any half is gated.
    if (r.kind !== 'predict' || seen.has(r.train) || !actual.has(r.train)) continue;
    seen.add(r.train);
    if (r.cars.length < 2) { out.oneCar++; continue; }
    out.trains++;
    const culprits = actual.get(r.train);
    const inside = culprits.every((c) => r.among.includes(c));
    if (r.verdict === 'unknown') { out.unknown++; continue; }
    if (r.verdict === 'named') { out.named.n++; const ok = culprits.length === 1 && culprits[0] === r.among[0]; if (ok) out.named.right++; else out.wrong.push(r.train); continue; }
    if (r.verdict === 'narrowed') { out.narrowed.n++; out.narrowed.of += r.cars.length; if (inside && culprits.length) { out.narrowed.right++; out.narrowed.ruledOut += r.cars.length - r.among.length; } else if (!inside) out.wrong.push(r.train); continue; }
    if (r.verdict === 'not-a-car') { out.notACar.n++; if (culprits.length === 0) out.notACar.right++; else out.wrong.push(r.train); }
  }
  return out;
}
