#!/usr/bin/env node
/**
 * ADR 1237 E2 — summarise one measured run: per-file start cost (vitest's
 * prepare + collect + setup, i.e. everything before the file's own hooks and
 * tests), split into each worker's FIRST file (which pays the module import in
 * either mode) and every later file, plus test time and peak RSS per worker.
 *   node test/proofline/e2-summarize.mjs <out-prefix> [<other-prefix> to diff verdicts]
 */
import { readFileSync, existsSync } from 'node:fs';
const read = (p) => (existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const [prefix, other] = process.argv.slice(2);
const T = read(`${prefix}.timings`);
const R = read(`${prefix}.rss`);
const pidOf = new Map(R.map((r) => [r.file.replace(/.*backend\/typescript\//, ''), r.pid]));
const seen = new Set();
const first = [], later = [];
// RSS lines are appended in completion order per worker; the first line per pid is its first file.
const firstFiles = new Set();
for (const r of R) if (!seen.has(r.pid)) { seen.add(r.pid); firstFiles.add(r.file.replace(/.*backend\/typescript\//, '')); }
for (const t of T) (firstFiles.has(t.file) ? first : later).push(t.prepareMs + t.collectMs + t.setupMs);
const q = (a, f) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor((s.length - 1) * f)] : null; };
const sum = (a) => a.reduce((x, y) => x + y, 0);
const peak = {};
for (const r of R) peak[r.pid] = Math.max(peak[r.pid] ?? 0, r.rssMb);
const peaks = Object.values(peak);
const out = {
  files: T.length,
  workers: peaks.length,
  startMs: { firstPerWorker: { n: first.length, p50: q(first, 0.5) }, later: { n: later.length, p50: q(later, 0.5), p90: q(later, 0.9), max: q(later, 1), under100: later.filter((x) => x < 100).length } },
  startSumS: Math.round(sum(T.map((t) => t.prepareMs + t.collectMs + t.setupMs)) / 1000),
  testSumS: Math.round(sum(T.map((t) => t.durationMs)) / 1000),
  rssPeakMb: { p50: q(peaks, 0.5), max: q(peaks, 1) },
  failedFiles: T.filter((t) => t.state !== 'passed' && t.state !== 'skipped').map((t) => t.file),
};
console.log(JSON.stringify(out, null, 1));
if (other) {
  const O = new Map(read(`${other}.timings`).map((t) => [t.file, t.state]));
  for (const t of T) if (O.has(t.file) && O.get(t.file) !== t.state) console.log(`VERDICT DIFF ${t.file}: ${prefix.split('/').pop()}=${t.state} ${other.split('/').pop()}=${O.get(t.file)}`);
}
