#!/usr/bin/env node
// ADR 1237 P1 — the honest post-P1 number: today's rule vs the P1 shadow rule, both
// through the gate's own predictor (scripts/tracegate.mjs decide / decideP1).
//
// For each of the last N first-parent commits on <ref> that touch backend/typescript,
// the commit's own diff is applied onto G (a commit with phase-split footprints: a gate
// or daemon run under OPENWOP_TRACEGATE_BOOT=1). G already contains those commits, so
// the diff is applied IN REVERSE: the same files and the same functions change. That is
// conservative where it differs: a function the commit ADDED is, in reverse, one the
// footprint executed and the change removes (a run), where forward it would be new code
// no footprint knew. Every test file's footprint
// AT G is then judged against that synthetic commit. Only footprints at G are used (a
// scratch ledger holds them; blobs are read from the real ledger), so the number is
// the rule's, not an artefact of which older footprints happen to be kept.
// Read-only on the real ledger. Commits whose diff does not apply onto G are skipped
// and counted.
//
//   node scripts/proofline/p1-replay.mjs --at <G> [--commits 50] [--ref origin/main] [--ledger dir] [--out f.json]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const o = {}; { const a = process.argv.slice(2); for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) { const v = a[i + 1]; if (v && !v.startsWith('--')) { o[a[i].slice(2)] = v; i++; } else o[a[i].slice(2)] = true; } }
const git = (...a) => execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8', maxBuffer: 1 << 30 });
const G = git('rev-parse', o.at ?? 'HEAD').trim();
const REAL = o.ledger && o.ledger !== true ? path.resolve(o.ledger) : path.join(git('rev-parse', '--path-format=absolute', '--git-common-dir').trim(), 'tracegate');
const N = Number(o.commits ?? 50);
const ref = o.ref ?? 'origin/main';

// 1. Scratch ledger: only the footprints recorded AT G.
const L = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-replay-ledger-'));
fs.mkdirSync(path.join(L, 'fp', 'backend'), { recursive: true });
fs.symlinkSync(path.join(REAL, 'blobs'), path.join(L, 'blobs'));
let kept = 0, phased = 0;
for (const d of fs.readdirSync(path.join(REAL, 'fp', 'backend'))) {
  const f = path.join(REAL, 'fp', 'backend', d, `${G}.json.gz`);
  if (!fs.existsSync(f)) continue;
  fs.mkdirSync(path.join(L, 'fp', 'backend', d));
  fs.copyFileSync(f, path.join(L, 'fp', 'backend', d, `${G}.json.gz`));
  kept++;
  if (JSON.parse(zlib.gunzipSync(fs.readFileSync(f))).boot?.only) phased++;
}
if (!kept) { console.error(`no backend footprints at ${G.slice(0, 9)}`); process.exit(1); }
process.env.OPENWOP_TRACEGATE_LEDGER = L;
process.env.OPENWOP_TRACEGATE_ROOT = ROOT;
process.env.OPENWOP_TRACEGATE_MAX_AGE_HOURS = '100000'; // the replay judges rules, not freshness
const tg = await import('../tracegate.mjs');
const files = [];
const durations = new Map();
for (const d of fs.readdirSync(path.join(L, 'fp', 'backend'))) {
  const fp = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(L, 'fp', 'backend', d, `${G}.json.gz`))));
  files.push(fp.testFile); durations.set(fp.testFile, fp.durationMs ?? 0);
}
const total = [...durations.values()].reduce((a, b) => a + b, 0);
console.log(`p1-replay: ${kept} footprints at ${G.slice(0, 9)} (${phased} phase-split), ${(total / 1000).toFixed(0)} s of test time.`);

// 2. Synthetic commits: each recent main commit's diff onto G, in a scratch worktree.
const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-replay-wt-'));
git('worktree', 'add', '-q', '--detach', wt, G);
const wg = (...a) => execFileSync('git', ['-C', wt, ...a], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['pipe', 'pipe', 'pipe'] });
const commits = git('log', '--first-parent', '--format=%H%x09%s', `-${N}`, ref, '--', 'backend/typescript', 'contracts', 'packs').trim().split('\n').map((l) => { const [h, ...s] = l.split('\t'); return { h, s: s.join('\t') }; });
const lock = tg.lockHash();
const rows = []; let skipped = 0;
const quiet = console.log;
try {
  for (const { h, s } of commits) {
    wg('checkout', '-q', '--detach', '--force', G);
    const patch = git('diff', '--binary', `${h}^1`, h);
    try { execFileSync('git', ['-C', wt, 'apply', '-R', '--index', '--whitespace=nowarn'], { input: patch, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch { skipped++; console.log(`${h.slice(0, 9)} skipped (does not apply onto G)  ${s.slice(0, 60)}`); continue; }
    wg('-c', 'user.email=p1@replay', '-c', 'user.name=p1-replay', 'commit', '-q', '--no-verify', '-m', `p1-replay ${h}`);
    const H = wg('rev-parse', 'HEAD').trim();
    const r = { commit: h, subject: s, today: { n: 0, ms: 0 }, p1: { n: 0, ms: 0 }, p1Only: 0, why: {} };
    for (const f of files) {
      const ms = durations.get(f);
      const t = tg.decide(f, H, process.version, lock);
      const p = tg.decideP1(f, H, process.version, lock);
      if (t.run) { r.today.n++; r.today.ms += ms; }
      if (p.run) { r.p1.n++; r.p1.ms += ms; const k = tg.reasonKey(p.reason); r.why[k] = (r.why[k] ?? 0) + 1; if (!t.run) r.p1Only++; }
    }
    rows.push(r);
    quiet(`${h.slice(0, 9)} today ${String(r.today.n).padStart(5)} (${(100 * r.today.ms / total).toFixed(1).padStart(5)}% time)  P1 ${String(r.p1.n).padStart(5)} (${(100 * r.p1.ms / total).toFixed(1).padStart(5)}% time)${r.p1Only ? `  P1-ONLY ${r.p1Only}` : ''}  ${s.slice(0, 50)}`);
  }
} finally {
  git('worktree', 'remove', '--force', wt);
  fs.rmSync(L, { recursive: true, force: true });
}
const med = (xs) => { const a = [...xs].sort((x, y) => x - y); return a.length ? a[Math.floor((a.length - 1) / 2)] : 0; };
const p90 = (xs) => { const a = [...xs].sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.ceil(0.9 * a.length) - 1)] : 0; };
const sum = (k) => ({
  medianFiles: med(rows.map((r) => r[k].n)), p90Files: p90(rows.map((r) => r[k].n)),
  medianTimeS: med(rows.map((r) => r[k].ms)) / 1000, p90TimeS: p90(rows.map((r) => r[k].ms)) / 1000,
  medianTimePct: med(rows.map((r) => 100 * r[k].ms / total)), p90TimePct: p90(rows.map((r) => 100 * r[k].ms / total)),
});
const why = {}; for (const r of rows) for (const [k, v] of Object.entries(r.why)) why[k] = (why[k] ?? 0) + v;
const summary = { at: G, footprints: kept, phased, suiteTimeS: total / 1000, commits: rows.length, skipped, today: sum('today'), p1: sum('p1'), p1OnlySelections: rows.reduce((a, r) => a + r.p1Only, 0), p1Reasons: Object.entries(why).sort((a, b) => b[1] - a[1]).slice(0, 15) };
console.log(JSON.stringify(summary, null, 1));
if (o.out && o.out !== true) fs.writeFileSync(o.out, JSON.stringify({ summary, rows }, null, 1));
