#!/usr/bin/env node
/**
 * test-redundancy — the deletion QUEUE for the /grade-tests skill.
 *
 * Reads the Tracegate footprints (ADR 0880: per test file, the product functions
 * it executed and how long it ran) and reports, for every tracked test file:
 *
 *   n    product functions the file executes
 *   u1   of those, functions NO other test file executes
 *   u3   of those, functions at most 3 other test files execute
 *   ms   recorded run time
 *
 * and three candidate classes:
 *
 *   NO_PRODUCT   n = 0          the file runs no product function (a source-text,
 *                               doc or constant test, or a subprocess test)
 *   ZERO_UNIQUE  n > 0, u1 = 0  every function it runs, another file also runs
 *   SATURATED    n > 0, u3 = 0  every function it runs, more than 3 others run
 *
 * A class is a QUEUE POSITION, never a verdict. Two files can run the same
 * function and assert different things about it, so function overlap cannot
 * prove a test redundant. The skill deletes on a probe (scripts/test-probe.mjs),
 * and this report only decides which files are probed first.
 *
 * It reads the newest footprint per test file, whatever commit recorded it. A
 * file with no footprint is listed as NO_FOOTPRINT and is not classified.
 *
 * Usage:
 *   node scripts/test-redundancy.mjs [--json <out.json>] [--ledger <tracegate dir>] [path-prefix …]
 *   node scripts/test-redundancy.mjs --who-runs <product file>[::<function>]
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const jsonOut = opt('--json');
const ledgerArg = opt('--ledger');
const whoRuns = opt('--who-runs');
const prefixes = args;

const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
const ROOT = git('rev-parse', '--show-toplevel');
const LEDGER = ledgerArg ? resolve(ledgerArg) : join(resolve(ROOT, git('rev-parse', '--git-common-dir')), 'tracegate');
if (!existsSync(join(LEDGER, 'fp'))) {
  console.error(`test-redundancy: no footprints under ${LEDGER}/fp. Run a gate (npm run ci) first; Tracegate records them.`);
  process.exit(2);
}

const TEST_RE = /\.(test|spec)\.(ts|tsx|mts|mjs|js)$/;
const IS_TEST_PATH = /\.(test|spec)\.|\/test\/|__tests__/;
const tracked = git('ls-files').split('\n')
  .filter((f) => TEST_RE.test(f) && !f.includes('node_modules/'))
  .filter((f) => prefixes.length === 0 || prefixes.some((p) => f.startsWith(p)));
const trackedSet = new Set(tracked);

// Newest footprint per test file. Overlap is counted over EVERY tracked test
// file, not only the ones under a path prefix, so a narrowed report still says
// whether a file outside the prefix covers the same functions.
const allTracked = new Set(git('ls-files').split('\n').filter((f) => TEST_RE.test(f)));
const latest = new Map();
for (const lane of readdirSync(join(LEDGER, 'fp'))) {
  const laneDir = join(LEDGER, 'fp', lane);
  for (const bucket of readdirSync(laneDir)) {
    for (const f of readdirSync(join(laneDir, bucket))) {
      let rec;
      try { rec = JSON.parse(gunzipSync(readFileSync(join(laneDir, bucket, f)))); } catch { continue; }
      if (!allTracked.has(rec.testFile)) continue;
      const prev = latest.get(rec.testFile);
      if (!prev || rec.recordedAt > prev.recordedAt) latest.set(rec.testFile, rec);
    }
  }
}

const fnSets = new Map();
const coveredBy = new Map();
for (const rec of latest.values()) {
  const set = new Set();
  for (const [file, fns] of Object.entries(rec.keys ?? {})) {
    if (IS_TEST_PATH.test(file)) continue;
    for (const fn of fns) set.add(`${file}::${fn}`);
  }
  fnSets.set(rec.testFile, set);
  for (const k of set) coveredBy.set(k, (coveredBy.get(k) ?? 0) + 1);
}

// --who-runs <product file>[::<function>] lists the test files that execute it:
// the `rivals` of a probe on that code (scripts/test-probe.mjs).
if (whoRuns) {
  const [srcFile, fn] = whoRuns.split('::');
  const hits = [];
  for (const [testFile, set] of fnSets) {
    const match = fn ? set.has(`${srcFile}::${fn}`) : [...set].some((k) => k.startsWith(`${srcFile}::`));
    if (match) hits.push(testFile);
  }
  console.log(hits.sort().join('\n'));
  console.error(`${hits.length} test file(s) execute ${whoRuns} (newest footprint per file; a file with no footprint is not listed)`);
  process.exit(0);
}

const rows = tracked.map((file) => {
  const rec = latest.get(file);
  if (!rec) return { file, class: 'NO_FOOTPRINT' };
  const set = fnSets.get(file);
  let u1 = 0;
  let u3 = 0;
  for (const k of set) {
    const c = coveredBy.get(k);
    if (c === 1) u1 += 1;
    if (c <= 4) u3 += 1; // this file plus at most 3 others
  }
  const cls = set.size === 0 ? 'NO_PRODUCT' : u3 === 0 ? 'SATURATED' : u1 === 0 ? 'ZERO_UNIQUE' : 'UNIQUE';
  return {
    file, lane: rec.lane, class: cls, n: set.size, u1, u3,
    ms: Math.round(rec.durationMs ?? 0), subprocess: rec.subprocess === true,
    commit: String(rec.commit).slice(0, 10), recordedAt: rec.recordedAt,
  };
});

const summary = {};
for (const r of rows) {
  const lane = r.lane ?? 'none';
  const s = (summary[lane] ??= {});
  const c = (s[r.class] ??= { files: 0, seconds: 0 });
  c.files += 1;
  c.seconds += (r.ms ?? 0) / 1000;
}
for (const s of Object.values(summary)) for (const c of Object.values(s)) c.seconds = Math.round(c.seconds);

const out = {
  generatedAt: new Date().toISOString(),
  head: git('rev-parse', '--short=10', 'HEAD'),
  ledger: LEDGER,
  trackedTestFiles: tracked.length,
  withFootprint: rows.filter((r) => r.class !== 'NO_FOOTPRINT').length,
  summary,
  files: trackedSet.size ? rows : [],
};
if (jsonOut) writeFileSync(jsonOut, `${JSON.stringify(out)}\n`);
console.log(JSON.stringify({ ...out, files: undefined }, null, 1));
console.log('\nA class is a queue position, not a verdict: probe before deleting (scripts/test-probe.mjs).');
