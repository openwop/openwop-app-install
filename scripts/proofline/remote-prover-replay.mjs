#!/usr/bin/env node
// ADR 1237, the remote prover — measurement: on the last N openwop-app trains, how
// many first-gate backend files would a prover on ANOTHER machine have had ready?
//
//   node scripts/proofline/remote-prover-replay.mjs [--trains 10] [--lane-min 100]
//        [--busy scripts/proofline/pro4-busy-2026-12-08.tsv] [--ready prev-train|<min>]
//        [--ceiling 0.98] [--json out.json]
//
// READ-ONLY. Inputs: this machine's heavy-slot history (when each train ran), its
// Tracegate shadow log (what each gate really reused), and the prover machine's busy
// intervals (--busy; that machine's trains and deploys, which the prover yields to).
//
// The model, per train T (each assumption errs toward the prover):
//   ready    T's PR mix is fixed at the end of the previous openwop-app train
//            (--ready prev-train), or <min> minutes before T starts.
//   proven   the prover machine has `cost` contiguous minutes free of its own
//            heavy work between `ready` and T's start. Upload and import are free.
//   cost     a whole backend lane on it (--lane-min), or with --delta (a DELTA
//            proof: only the files T's first gate had to run) that lane scaled by
//            the gate's run_time_pct (the must-run files' share of file time in
//            the shadow log) plus --overhead-min (start-up, collection).
//            A delta proof assumes the prover already holds verdicts for the rest
//            (both machines publish, or it proved main earlier).
//   then     T's FIRST backend gate reuses max(what it really reused, --ceiling),
//            the share a re-gate of an already-proven tree reuses in our logs.
//   else     what it really reused.
// Only the backend lane, and only the first gate of each train: later sub-gates
// (bisect halves, re-gates) need a proof of a tree nobody knew in advance.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const a = process.argv.slice(2); const o = {};
for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) o[a[i].slice(2)] = a[i + 1]?.startsWith('--') || a[i + 1] === undefined ? true : a[++i];
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const N = Number(o.trains ?? 10), LANE = 60 * Number(o['lane-min'] ?? 100), CEIL = Number(o.ceiling ?? 0.98);
const READY = o.ready ?? 'prev-train';
const DELTA = o.delta === true, OVER = 60 * Number(o['overhead-min'] ?? 5);
const common = path.resolve(ROOT, execFileSync('git', ['-C', ROOT, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim());
const ledger = process.env.OPENWOP_TRACEGATE_LEDGER || path.join(common, 'tracegate');
const host = (o.host ?? os.hostname().split('.')[0]).replace(/[^A-Za-z0-9_-]/g, '_');
const hist = o.history ?? path.join(process.env.OPENWOP_HEAVY_STATE_DIR || path.join(os.homedir(), '.openwop-heavy-state'), 'history.tsv');
const busyFile = o.busy ?? path.join(HERE, 'pro4-busy-2026-12-08.tsv');
// Busy times are wall-clock in the prover's zone (ET), read in this machine's zone.
const busy = fs.readFileSync(busyFile, 'utf8').split('\n').filter((l) => l && !l.startsWith('#'))
  .map((l) => l.split('\t')).map(([s, e, w]) => ({ s: new Date(s).getTime() / 1000, e: new Date(e).getTime() / 1000, w }));
const busyLo = Math.min(...busy.map((b) => b.s)), busyHi = Math.max(...busy.map((b) => b.e));

const runs = fs.readFileSync(hist, 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split('\t'))
  .filter((r) => r[5] === 'ran' && Number(r[7]) > 0).map((r) => ({ end: Number(r[0]), start: Number(r[0]) - Number(r[7]), owner: r[2], cls: r[3] }))
  .sort((x, y) => x.start - y.start);
const obs = fs.readFileSync(path.join(ledger, `shadow-${host}.tsv`), 'utf8').split('\n').slice(1).filter(Boolean).map((l) => l.split('\t'))
  .map((v) => ({ t: Date.parse(v[0]) / 1000, lane: v[1], files: Number(v[4]), mustRun: Number(v[5]), reusable: Number(v[6]), runPct: Number(v[8]) })).filter((x) => x.lane === 'backend');
const all = runs.filter((r) => r.cls === 'train' && r.owner.includes('openwop-app') && r.end - r.start >= 120);
const withGate = all.map((t) => ({ t, first: obs.filter((x) => x.t >= t.start && x.t <= t.end).sort((x, y) => x.t - y.t)[0] })).filter((x) => x.first);
const pick = withGate.slice(-N);

/** Longest stretch in [lo, hi] free of busy intervals. */
function longestFree(lo, hi) {
  let cur = lo, best = 0;
  for (const b of busy.filter((b) => b.e > lo && b.s < hi).sort((x, y) => x.s - y.s)) { best = Math.max(best, Math.min(b.s, hi) - cur); cur = Math.max(cur, b.e); }
  return Math.max(best, hi - cur);
}
const fmt = (s) => new Date(s * 1000).toLocaleString('sv-SE', { hour12: false }).slice(5, 16);
let files = 0, now = 0, remote = 0, nProven = 0; const rows = [];
for (const { t, first } of pick) {
  const prev = Math.max(0, ...all.filter((r) => r.end <= t.start && r !== t).map((r) => r.end));
  const ready = READY === 'prev-train' ? prev : t.start - 60 * Number(READY);
  const free = longestFree(ready, t.start);
  const known = t.start > busyLo && ready < busyHi;
  const cost = DELTA ? OVER + LANE * first.runPct / 100 : LANE;
  const proven = free >= cost;
  const got = proven ? Math.max(first.reusable, Math.round(CEIL * first.files)) : first.reusable;
  files += first.files; now += first.reusable; remote += got; if (proven) nProven++;
  rows.push({ train: t.owner, start: fmt(t.start), readyMin: Math.round((t.start - ready) / 60), freeMin: Math.round(free / 60), costMin: Math.round(cost / 60), mustRun: first.mustRun, runPct: first.runPct, proven, known, files: first.files, reusedNow: first.reusable, withRemote: got });
}
for (const r of rows) console.log(`${r.start}  ${r.train.padEnd(32)} window ${String(r.readyMin).padStart(4)} min, prover free ${String(r.freeMin).padStart(4)} min, proof costs ${String(r.costMin).padStart(3)} min (must-run ${r.mustRun}, ${r.runPct}% of file time)${r.known ? '' : ' (prover busy data not known)'}  first gate ${r.reusedNow}/${r.files} reused${r.proven ? ` → ${r.withRemote} with a remote proof` : ''}`);
const pct = (x) => (100 * x).toFixed(1) + '%';
console.log(`\nLast ${rows.length} openwop-app trains with a backend gate: ${nProven} would have had a remote proof waiting (${DELTA ? `DELTA proofs: ${OVER / 60} min + must-run share of a ${LANE / 60}-min lane` : `whole ${LANE / 60}-min lane`}, yielding to ${path.basename(busyFile)}).`);
console.log(`  first-gate backend files reusable: now ${now}/${files} (${pct(now / files)}), with the remote prover ${remote}/${files} (${pct(remote / files)}); ${remote - now} more files ready.`);
if (o.json && o.json !== true) fs.writeFileSync(o.json, JSON.stringify({ delta: DELTA, overheadMin: OVER / 60, laneMin: LANE / 60, ceiling: CEIL, ready: READY, rows, files, now, remote, proven: nProven }, null, 1));
