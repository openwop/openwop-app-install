#!/usr/bin/env node
// ADR 1237 P4 — measurement: on recent trains, what fraction of a train gate's
// backend files would have had a reusable verdict WAITING, with the speculative
// prover (scripts/tracegate-daemon.sh speculate_one) versus without it.
//
//   node scripts/proofline/p4-train-replay.mjs [--days 7] [--repo openwop-app] [--need-min 20] [--ceiling 0.98]
//
// READ-ONLY. Inputs: the heavy slot's history (who held the machine's one heavy
// slot, when: ~/.openwop-heavy-state/history.tsv) and this repo's Tracegate
// observations (<ledger>/shadow-<host>.tsv, one row per gate lane).
//
// The prover yields to every gate, train and suite, exactly as the pre-gate does,
// so it can only prove a train's tree in an IDLE gap of the slot before that
// train starts. During an idle gap nothing lands on main, so the composition it
// proves is the one the train then builds (unless a PR moves). The model:
//   waiting  the slot was idle for >= --need-min minutes just before the train
//            (proving the tree costs about one enforce run of the lanes);
//   then     the train's FIRST gate reuses --ceiling of its files (the share a
//            re-gate of an already-proven tree reuses in the same logs: 97-98%;
//            the rest are files that always run: quarantined, no footprint);
//   else     what that gate really reused.
// Later sub-gates of a train (bisect halves, re-gates) run while the train holds
// the slot, so the prover cannot help them; they are counted unchanged.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const a = process.argv.slice(2); const o = {};
for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) o[a[i].slice(2)] = a[i + 1]?.startsWith('--') || a[i + 1] === undefined ? true : a[++i];
const DAYS = Number(o.days ?? 7), NEED = 60 * Number(o['need-min'] ?? 20), CEIL = Number(o.ceiling ?? 0.98);
const REPO = o.repo ?? 'openwop-app';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const common = path.resolve(ROOT, execFileSync('git', ['-C', ROOT, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim());
const ledger = process.env.OPENWOP_TRACEGATE_LEDGER || path.join(common, 'tracegate');
const hist = o.history ?? path.join(process.env.OPENWOP_HEAVY_STATE_DIR || path.join(os.homedir(), '.openwop-heavy-state'), 'history.tsv');
const host = (o.host ?? os.hostname().split('.')[0]).replace(/[^A-Za-z0-9_-]/g, '_');

const runs = fs.readFileSync(hist, 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split('\t'))
  .filter((r) => r[5] === 'ran' && Number(r[7]) > 0).map((r) => ({ end: Number(r[0]), start: Number(r[0]) - Number(r[7]), owner: r[2], cls: r[3] }))
  .sort((x, y) => x.start - y.start);
const lo = Math.max(...runs.map((r) => r.end)) - DAYS * 86400;
const obs = fs.readFileSync(path.join(ledger, `shadow-${host}.tsv`), 'utf8').split('\n').slice(1).filter(Boolean).map((l) => l.split('\t'))
  .map((v) => ({ t: Date.parse(v[0]) / 1000, lane: v[1], files: Number(v[4]), reusable: Number(v[6]) })).filter((x) => x.lane === 'backend');
const trains = runs.filter((r) => r.cls === 'train' && r.owner.includes(REPO) && r.end > lo && r.end - r.start >= 120);
let nT = 0, nWait = 0, f = 0, now = 0, p4 = 0, firstNow = 0, firstP4 = 0, firstAll = 0, allAll = 0;
const rows = [];
for (const t of trains) {
  const mine = obs.filter((x) => x.t >= t.start && x.t <= t.end).sort((x, y) => x.t - y.t);
  if (!mine.length) continue;
  const prevEnd = Math.max(0, ...runs.filter((r) => r.end <= t.start).map((r) => r.end));
  const gap = t.start - prevEnd;
  const waiting = gap >= NEED;
  nT++; if (waiting) nWait++;
  mine.forEach((x, i) => {
    f += x.files; now += x.reusable;
    p4 += i === 0 && waiting ? Math.max(x.reusable, Math.round(CEIL * x.files)) : x.reusable;
    allAll += i === 0 ? Math.max(x.reusable, Math.round(CEIL * x.files)) : x.reusable;
  });
  firstAll += Math.max(mine[0].reusable / mine[0].files, CEIL);
  firstNow += mine[0].reusable / mine[0].files;
  firstP4 += waiting ? Math.max(mine[0].reusable / mine[0].files, CEIL) : mine[0].reusable / mine[0].files;
  rows.push({ at: new Date(t.start * 1000).toISOString().slice(5, 16), owner: t.owner, gapMin: +(gap / 60).toFixed(1), gates: mine.length, firstReuse: +(mine[0].reusable / mine[0].files).toFixed(3), waiting });
}
const pct = (x) => (100 * x).toFixed(1) + '%';
for (const r of rows) console.log(`${r.at}  ${r.owner.padEnd(38)} idle before ${String(r.gapMin).padStart(6)} min  ${r.gates} backend gate(s)  first reused ${pct(r.firstReuse)}${r.waiting ? '  ← a proof would have been waiting' : ''}`);
console.log(`\n${REPO}, last ${DAYS} d: ${nT} trains with a recorded backend gate; ${nWait} had >= ${NEED / 60} min of idle slot just before them.`);
console.log(`  first gate of each train, mean share of backend files reusable: now ${pct(firstNow / nT)}, with the prover ${pct(firstP4 / nT)}`);
console.log(`  every backend gate of those trains, files reusable: now ${pct(now / f)}, with the prover ${pct(p4 / f)}`);
console.log(`  upper bound (a proof ready before EVERY train, e.g. proved on an idle machine): first gate ${pct(firstAll / nT)}, every gate ${pct(allAll / f)}`);
if (o.json && o.json !== true) fs.writeFileSync(o.json, JSON.stringify({ days: DAYS, needMin: NEED / 60, ceiling: CEIL, trains: nT, waiting: nWait, firstNow: firstNow / nT, firstP4: firstP4 / nT, firstUpper: firstAll / nT, allUpper: allAll / f, allNow: now / f, allP4: p4 / f, rows }, null, 1));
