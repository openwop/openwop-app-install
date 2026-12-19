#!/usr/bin/env node
/**
 * train-ready.mjs — which open PRs are ready to ride a merge train.
 *
 * WHY (2026-11-30). Trains on this machine were ~80% red, and each red cost a
 * ~25-minute gate plus a bisect, because the drain put PRs on a train whose own
 * head had never passed anything. A train should test the COMBINATION of PRs
 * that each already passed alone. This classifies every candidate PR head:
 *
 *   READY    its exact head has a green pre-gate verdict (the Tracegate daemon
 *            merged it onto origin/main and ran the files that merge can affect),
 *            or every posted check named in OPENWOP_TRAIN_READY_CHECKS is green
 *   RED      a train already named this exact head as its culprit (< 24 h,
 *            <git-common-dir>/train-red-heads.tsv, merge-train.sh), its
 *            pre-gate was red or did not merge onto main, GitHub reports it
 *            CONFLICTING, or a posted check failed
 *   UNKNOWN  nothing above says either way
 *
 * WHAT READY COVERS, AND WHAT IT DOES NOT. The daemon's pre-gate runs ONLY the
 * backend and frontend VITEST lanes, and only the files Tracegate's enforce
 * selection picks for that merge (the rest reuse green footprints), with no audit
 * sample. It runs no build, typecheck, lint, frontend build-integrity checks,
 * conformance, e2e, date-bomb sweep or tooling tests. So READY means "its tests
 * already passed", not "its gate already passed": the train still runs the whole
 * gate. Every output says so (`coverage` in --json).
 *
 * Verdicts come from <ledger>/pregate-verdicts.tsv, which the daemon writes since
 * 2026-11-30. Heads pre-gated before that are in daemon-done.tsv with no verdict
 * (that file records red and green alike) and read as UNKNOWN, never READY.
 *
 *   node scripts/train-ready.mjs                    every open non-draft PR against main (gh)
 *   node scripts/train-ready.mjs 6440 6441          only these
 *   node scripts/train-ready.mjs --heads 6440=<oid>,6441=<oid>   these exact heads, offline (no gh)
 *     --json              the JSON summary only
 *     --tsv               pr<TAB>class<TAB>reason, one per PR (merge-train.sh reads this)
 *     --candidates        the train candidates only, space-separated, in order
 *     --include-unknown   UNKNOWN PRs follow the READY ones in the candidate list
 *     --max N             at most N candidates
 *
 * Candidates are READY PRs, smallest change first (additions + deletions):
 * small PRs are the likeliest to land, and a red one is the cheapest to bisect out.
 *
 * Env: OPENWOP_TRACEGATE_LEDGER (default <git-common-dir>/tracegate),
 * OPENWOP_TRAIN_RED_LEDGER (default <git-common-dir>/train-red-heads.tsv),
 * OPENWOP_TRAIN_READY_MAX_AGE_H (default 72: an older green verdict reads
 * UNKNOWN, as Tracegate reuses no footprint older than 72 h),
 * OPENWOP_TRAIN_READY_CHECKS (comma-separated posted check names; empty by
 * default, as no PR in this repo posts checks while hosted CI is disabled).
 *
 * Exit: 0 whenever it classified, 2 on bad arguments or when gh cannot list PRs.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COVERAGE = {
  covered: ['backend vitest (Tracegate enforce selection at the head merged onto main)', 'frontend vitest (same)'],
  notCovered: ['backend build + tsc', 'frontend lint + `npm run build` integrity checks', 'conformance', 'e2e', 'date-bomb sweep', 'scripts/ci.sh tooling tests', 'Tracegate audit sample'],
};

function die(msg) { process.stderr.write(`train-ready: ${msg}\n`); process.exit(2); }

const opts = { prs: [], heads: null, json: false, tsv: false, candidates: false, includeUnknown: false, max: Infinity };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--json') opts.json = true;
  else if (a === '--tsv') opts.tsv = true;
  else if (a === '--candidates') opts.candidates = true;
  else if (a === '--include-unknown') opts.includeUnknown = true;
  else if (a === '--max') { opts.max = Number(argv[++i]); if (!Number.isInteger(opts.max) || opts.max < 1) die('--max takes a positive integer'); }
  else if (a === '--heads' || a.startsWith('--heads=')) {
    const v = a === '--heads' ? argv[++i] : a.slice(8);
    opts.heads = new Map();
    for (const pair of (v ?? '').split(',').filter(Boolean)) {
      const m = pair.match(/^(\d+)=([0-9a-f]{7,40})$/);
      if (!m) die(`--heads: not <pr>=<oid>: ${pair}`);
      opts.heads.set(Number(m[1]), m[2]);
    }
  } else if (a === '-h' || a === '--help') { process.stdout.write(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(2, 46).join('\n') + '\n'); process.exit(0); }
  else if (/^\d+$/.test(a)) opts.prs.push(Number(a));
  else die(`not a PR number or option: ${a}`);
}

function git(...args) {
  try { return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
}
const COMMON = git('rev-parse', '--path-format=absolute', '--git-common-dir') ?? path.join(ROOT, '.git');
const LEDGER = process.env.OPENWOP_TRACEGATE_LEDGER || path.join(COMMON, 'tracegate');
const RED_LEDGER = process.env.OPENWOP_TRAIN_RED_LEDGER || path.join(COMMON, 'train-red-heads.tsv');
const MAX_AGE_MS = Number(process.env.OPENWOP_TRAIN_READY_MAX_AGE_H || 72) * 3600e3;
const READY_CHECKS = (process.env.OPENWOP_TRAIN_READY_CHECKS || '').split(',').map((s) => s.trim()).filter(Boolean);
const NOW = Date.now();

function tsv(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t')); } catch { return []; }
}
// A head is matched by its full oid, or by a prefix either way (--heads may pass a short one).
const sameOid = (a, b) => !!a && !!b && (a.startsWith(b) || b.startsWith(a));
const ago = (t) => { const h = Math.round((NOW - Date.parse(t)) / 3600e3); return h < 1 ? '<1h ago' : `${h}h ago`; };

// ── the PRs ──────────────────────────────────────────────────────────────────
let prs;
if (opts.heads) {
  prs = [...opts.heads].map(([number, oid]) => ({ number, oid, volume: null, draft: false, mergeable: 'UNKNOWN', checks: [], title: '' }));
} else {
  let raw;
  try {
    raw = execFileSync('gh', ['pr', 'list', '--state', 'open', '--base', 'main', '--limit', '200',
      '--json', 'number,headRefOid,isDraft,mergeable,additions,deletions,statusCheckRollup,title'],
    { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) { die(`gh pr list failed: ${String(e.stderr || e.message).split('\n')[0]}`); }
  const open = new Map(JSON.parse(raw).map((p) => [p.number, p]));
  const wanted = opts.prs.length ? opts.prs : [...open.keys()];
  prs = [];
  for (const n of wanted) {
    const p = open.get(n);
    if (!p) { prs.push({ number: n, missing: true }); continue; }
    prs.push({
      number: n, oid: p.headRefOid, volume: (p.additions ?? 0) + (p.deletions ?? 0), draft: !!p.isDraft,
      mergeable: p.mergeable ?? 'UNKNOWN', title: p.title ?? '',
      checks: (p.statusCheckRollup ?? []).map((c) => ({ name: c.context ?? c.name ?? '?', state: String(c.state ?? c.conclusion ?? c.status ?? '').toUpperCase() })),
    });
  }
}

// ── the evidence ─────────────────────────────────────────────────────────────
const redHeads = tsv(RED_LEDGER);                                   // pr oid time
const verdicts = tsv(path.join(LEDGER, 'pregate-verdicts.tsv'));    // time pr oid main verdict backend frontend failed
const done = tsv(path.join(LEDGER, 'daemon-done.tsv'));             // time pr oid
const attempts = tsv(path.join(LEDGER, 'daemon-attempts.tsv'));     // time pr oid
const originMain = git('rev-parse', 'origin/main');
const behind = (main) => {
  if (!originMain || !main) return null;
  const n = git('rev-list', '--count', `${main}..${originMain}`);
  return n === null ? null : Number(n);
};
const FAILING = new Set(['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

function classify(p) {
  if (p.missing) return { cls: 'SKIP', reason: 'not an open PR against main' };
  if (p.draft) return { cls: 'SKIP', reason: 'draft' };
  const red = redHeads.filter((r) => r[0] === String(p.number) && sameOid(r[1], p.oid) && NOW - Date.parse(r[2]) < 24 * 3600e3).pop();
  if (red) return { cls: 'RED', reason: `a train named this head red ${ago(red[2])} (train-red-heads.tsv); push a fix` };
  if (p.mergeable === 'CONFLICTING') return { cls: 'RED', reason: 'GitHub reports it CONFLICTING with main' };
  const failed = p.checks.filter((c) => FAILING.has(c.state));
  if (failed.length) return { cls: 'RED', reason: `posted check failed: ${failed.map((c) => c.name).join(', ')}` };
  const v = verdicts.filter((r) => sameOid(r[2], p.oid)).pop();
  if (v) {
    const [t, , , main, verdict, be, fe, files] = v;
    const evidence = { at: t, main, verdict, backend: be, frontend: fe, failing: files && files !== '-' ? files.split(',') : [], mainBehind: behind(main) };
    if (verdict === 'conflict') return { cls: 'RED', reason: `did not merge cleanly onto main ${main} at pre-gate (${ago(t)})`, evidence };
    if (verdict !== 'green') {
      const f = evidence.failing.length ? `: ${evidence.failing.slice(0, 3).join(', ')}${evidence.failing.length > 3 ? ` +${evidence.failing.length - 3}` : ''}` : '';
      return { cls: 'RED', reason: `pre-gate red (backend ${be}, frontend ${fe}) on main ${main}, ${ago(t)}${f}`, evidence };
    }
    if (NOW - Date.parse(t) > MAX_AGE_MS) return { cls: 'UNKNOWN', reason: `pre-gate green but ${ago(t)}, older than ${MAX_AGE_MS / 3600e3}h`, evidence };
    const b = evidence.mainBehind;
    return { cls: 'READY', reason: `pre-gate green (backend + frontend vitest) on main ${main}${b === null ? '' : b === 0 ? ' (current main)' : ` (main has moved ${b} commit(s) since)`}, ${ago(t)}`, evidence };
  }
  if (READY_CHECKS.length) {
    const st = READY_CHECKS.map((n) => p.checks.find((c) => c.name === n)?.state ?? 'MISSING');
    if (st.every((s) => s === 'SUCCESS')) return { cls: 'READY', reason: `posted checks green: ${READY_CHECKS.join(', ')}` };
  }
  if (done.some((r) => sameOid(r[2], p.oid))) return { cls: 'UNKNOWN', reason: 'pre-gated before verdicts were recorded (daemon-done.tsv keeps no verdict)' };
  const n = attempts.filter((r) => sameOid(r[2], p.oid)).length;
  if (n) return { cls: 'UNKNOWN', reason: `pre-gate started ${n} time(s), no verdict yet (running now, yielded to a gate, or stopped)` };
  return { cls: 'UNKNOWN', reason: 'no pre-gate verdict for this head yet' };
}

const rows = prs.map((p) => ({ pr: p.number, oid: p.oid ?? null, volume: p.volume ?? null, title: p.title ?? '', ...classify(p) }));
// READY first, smallest first; a stable sort keeps the given order where volume is unknown (--heads).
const byVolume = (a, b) => (a.volume ?? 0) - (b.volume ?? 0);
const ready = rows.filter((r) => r.cls === 'READY').sort(byVolume);
const unknown = rows.filter((r) => r.cls === 'UNKNOWN').sort(byVolume);
const candidates = [...ready, ...(opts.includeUnknown ? unknown : [])].slice(0, opts.max).map((r) => r.pr);
const counts = Object.fromEntries(['READY', 'UNKNOWN', 'RED', 'SKIP'].map((c) => [c, rows.filter((r) => r.cls === c).length]));
const summary = { generatedAt: new Date(NOW).toISOString(), originMain, counts, candidates, coverage: COVERAGE, prs: rows };

if (opts.json) { process.stdout.write(JSON.stringify(summary, null, 2) + '\n'); process.exit(0); }
if (opts.tsv) { for (const r of rows) process.stdout.write(`${r.pr}\t${r.cls}\t${r.reason}\n`); process.exit(0); }
if (opts.candidates) { process.stdout.write(candidates.join(' ') + '\n'); process.exit(0); }

const out = [];
out.push(`train-ready: ${rows.length} PR(s) — READY ${counts.READY}, UNKNOWN ${counts.UNKNOWN}, RED ${counts.RED}${counts.SKIP ? `, SKIP ${counts.SKIP}` : ''}`);
out.push(`  READY = ${COVERAGE.covered.join('; ')}. NOT covered: ${COVERAGE.notCovered.join(', ')}.`);
for (const r of [...ready, ...unknown, ...rows.filter((x) => x.cls === 'RED' || x.cls === 'SKIP')]) {
  out.push(`  ${r.cls.padEnd(7)} #${r.pr}${r.volume === null ? '' : `  ${r.volume} lines`}  ${r.reason}`);
}
out.push(`candidates: ${candidates.length ? candidates.join(' ') : '(none)'}`);
process.stdout.write(out.join('\n') + '\n');
