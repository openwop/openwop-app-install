#!/usr/bin/env node
// ADR 1253 P0 — where a gate's wall-clock goes.
//
// Reads the stage-times-<host>.tsv logs that scripts/ci.sh writes into the git
// common dir (scripts/lib/stage-times.sh) and prints, per stage, how often it
// ran and how long it took.
//
//   node scripts/stage-times.mjs [--days 7] [--mode full|quick] [--host <name>] [--dir <logs>] [--json]
//
// --mode prove | nightly reads the Tracegate daemon's rows (scripts/tracegate-daemon.sh):
// a speculative proof of the next train's tree, or the nightly full run. Each has a
// lane-total and a `files` row (test files run, not seconds) per lane.
//
// Read-only. Steps inside a background lane overlap the in-line steps, so the
// rows do not sum to the run total; `share` is each stage's median against the
// median run.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isEntryModule } from './lib/entry-module.mjs';

export const COLUMNS = ['at', 'run', 'head', 'mode', 'kind', 'name', 'start_s', 'secs', 'rc'];

export function parse(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    const f = line.split('\t');
    if (f.length !== COLUMNS.length) continue; // a torn or foreign line is not evidence
    const secs = Number(f[7]);
    if (!Number.isFinite(secs)) continue;
    rows.push({ at: f[0], run: f[1], head: f[2], mode: f[3], kind: f[4], name: f[5], start: Number(f[6]), secs, rc: Number(f[8]) });
  }
  return rows;
}

function quantile(sorted, q) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

/** Per (kind, name): runs, p50, p90, max and reds. Only complete runs count. */
export function summarize(rows, { mode = 'full', sinceMs = 0 } = {}) {
  const complete = new Set(rows.filter((r) => r.kind === 'run-total' && r.mode === mode && Date.parse(r.at) >= sinceMs).map((r) => r.run));
  const groups = new Map();
  for (const r of rows) {
    if (!complete.has(r.run)) continue;
    const key = `${r.kind}\t${r.name}`;
    if (!groups.has(key)) groups.set(key, { kind: r.kind, name: r.name, secs: [], reds: 0 });
    const g = groups.get(key);
    g.secs.push(r.secs);
    if (r.rc !== 0) g.reds += 1;
  }
  const stages = [...groups.values()].map((g) => {
    const s = g.secs.slice().sort((a, b) => a - b);
    return { kind: g.kind, name: g.name, n: s.length, p50: quantile(s, 0.5), p90: quantile(s, 0.9), max: s[s.length - 1], reds: g.reds };
  });
  const total = stages.find((s) => s.kind === 'run-total');
  // A `files` row (the daemon's) counts test files, not seconds: it has no share of the run.
  for (const s of stages) s.share = s.kind !== 'files' && total && total.p50 > 0 ? s.p50 / total.p50 : 0;
  stages.sort((a, b) => b.p50 - a.p50 || a.name.localeCompare(b.name));
  return { runs: complete.size, stages };
}

function main(argv) {
  const arg = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
  const days = Number(arg('days', '7'));
  const mode = arg('mode', 'full');
  const host = arg('host', '');
  // --dir: read logs another machine shared (scripts/stage-times-share.mjs pull) in place of this clone's own.
  const dir = arg('dir', '') || execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
  const files = readdirSync(dir).filter((f) => /^stage-times-.+\.tsv$/.test(f) && (!host || f === `stage-times-${host}.tsv`));
  const rows = files.flatMap((f) => parse(readFileSync(join(dir, f), 'utf8')));
  const out = summarize(rows, { mode, sinceMs: Date.now() - days * 86400000 });
  if (argv.includes('--json')) { console.log(JSON.stringify(out, null, 1)); return; }
  console.log(`stage times: ${out.runs} complete ${mode} run(s) in the last ${days} day(s), from ${files.length} log(s) in ${dir}`);
  if (!out.runs) { console.log('  no rows yet: a gate writes them as it runs (ADR 1253 P0)'); return; }
  console.log('  p50 s   p90 s   max s  share    n  red  kind         name');
  for (const s of out.stages) {
    console.log(`${String(s.p50).padStart(7)} ${String(s.p90).padStart(7)} ${String(s.max).padStart(7)} ${(s.share * 100).toFixed(1).padStart(5)}% ${String(s.n).padStart(4)} ${String(s.reds).padStart(4)}  ${s.kind.padEnd(12)} ${s.name.slice(0, 90)}`);
  }
}

if (isEntryModule(import.meta.url)) main(process.argv.slice(2));
