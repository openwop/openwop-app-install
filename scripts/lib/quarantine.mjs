#!/usr/bin/env node
/**
 * quarantine.mjs: the machine-written flaky-test quarantine (ADR 1231 P2).
 *
 * Replaces hand-editing scripts/lib/load-sensitive-tests.txt. The gate writes
 * the evidence itself, and the quarantine SET is a pure function of it:
 *
 *   outcome   a file, at a tree, in a lane:
 *     flaky   failed in a run, then PASSED re-run alone at the same tree
 *             (tracegate.mjs `red recheck` writes it — the gate and the probe);
 *     real    failed alone too (kept as evidence; never quarantines anything);
 *     clean   passed in a gate lane or the nightly low-resource probe
 *             (scripts/lib/quarantine-probe.sh);
 *     fail    failed in the non-blocking lane (resets the clean streak).
 *   Each row carries the TREE it ran on. Only evidence from a tree that reached
 *   main may DEMOTE a file (an unmerged PR or a bisect half cannot vouch).
 *
 *   JOIN      N flaky outcomes inside W days → tier `serial` (the gate's
 *             one-worker lane: still blocking, still under Tracegate).
 *   DEMOTE    N more flaky outcomes WHILE isolated (serial or non-blocking lane,
 *             on a main tree) → tier `nonblocking` — unless the file is CRITICAL,
 *             which stays `serial`. A non-blocking red is re-run alone at once
 *             (`nb-verdict`): failing alone fails the gate and is recorded `real`.
 *   BACK      a `real` outcome (failed alone) puts a quarantined file back in the
 *             blocking serial lane, and it must earn non-blocking from zero.
 *   LEAVE     M clean outcomes in a row after its last flaky one.
 *
 * A file in a critical area (auth, tenant data and erasure, payments/Stripe,
 * migrations, secrets/BYOK — the scripts/lib/risk-rules.mjs areas, judged by the
 * test's path and by the source it imports) is NEVER non-blocking.
 *
 * Every transition is logged (`log-<host>.tsv`: at, action, lane, file, tier,
 * reason). The state is re-derived from all hosts' outcomes on every update, so
 * two gates writing at once converge instead of racing.
 *
 * Store: <tracegate ledger>/quarantine/ (the git common dir: every worktree).
 *
 *   node scripts/lib/quarantine.mjs status [--json]
 *   node scripts/lib/quarantine.mjs list --lane backend --tier serial|nonblocking
 *          (paths relative to the lane dir, existing files only — ci.sh reads it)
 *   node scripts/lib/quarantine.mjs update
 *   node scripts/lib/quarantine.mjs record --lane <l> --file <repo path> --outcome flaky|real|clean|fail --where parallel|serial|nonblocking|probe [--head <sha>]
 *   node scripts/lib/quarantine.mjs probe-ingest --lane <l> --run <dir> [--batch 10]
 *   node scripts/lib/quarantine.mjs nb-verdict --lane backend --results <json> --files <f1,f2…> [--timeout-s 300]
 *          (exit 0 only if every failing non-blocking file PASSES alone)
 *
 * Knobs (env): OPENWOP_QUARANTINE=off (record nothing, list nothing: the
 * static list alone applies, as before ADR 1231); OPENWOP_QUARANTINE_JOIN_N (2),
 * _WINDOW_DAYS (14), _RELEASE_M (5), _DEMOTE_N (2); OPENWOP_QUARANTINE_NONBLOCKING=off
 * keeps every quarantined file in the serial lane.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryModule } from './entry-module.mjs';
import { RULES } from './risk-rules.mjs';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const LANE_DIRS = { backend: 'backend/typescript', frontend: 'frontend/react' };
export const STATIC_LIST = 'scripts/lib/load-sensitive-tests.txt'; // backend, lane-relative entries
const HOST = (process.env.OPENWOP_TRACEGATE_HOST || os.hostname().split('.')[0] || 'host').replace(/[^A-Za-z0-9_-]/g, '_');
const OUTCOMES = ['flaky', 'real', 'clean', 'fail'];
const WHERE = ['parallel', 'serial', 'nonblocking', 'probe'];

export function config() {
  const n = (k, d) => { const v = Number(process.env[k]); return Number.isFinite(v) && v > 0 && process.env[k] !== '' ? v : d; };
  return {
    on: process.env.OPENWOP_QUARANTINE !== 'off',
    joinN: n('OPENWOP_QUARANTINE_JOIN_N', 2),
    windowDays: n('OPENWOP_QUARANTINE_WINDOW_DAYS', 14),
    releaseM: n('OPENWOP_QUARANTINE_RELEASE_M', 5),
    demoteN: n('OPENWOP_QUARANTINE_DEMOTE_N', 2),
    nonblocking: process.env.OPENWOP_QUARANTINE_NONBLOCKING !== 'off',
  };
}

export function defaultRoot() { return path.resolve(process.env.OPENWOP_TRACEGATE_ROOT || HERE); }
export function defaultLedger(root = defaultRoot()) {
  if (process.env.OPENWOP_TRACEGATE_LEDGER) return process.env.OPENWOP_TRACEGATE_LEDGER;
  const common = execFileSync('git', ['-C', root, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  return path.join(path.resolve(root, common), 'tracegate');
}
const qdir = (ledger) => path.join(ledger, 'quarantine');

// ── critical areas ───────────────────────────────────────────────────────────
// A test is critical when its PATH names a critical area, or when it LOADS source
// that scripts/lib/risk-rules.mjs puts in one. "Loads" is TRANSITIVE: the test's
// newest Tracegate footprint lists every module it actually loaded (review lane,
// 2026-12-03: a direct-import check misses a test that reaches billing through a
// route). With no footprint it cannot be proven safe, so it counts as critical.
// Direct imports are still read, for the self-test and as a second witness. One
// list of areas, so the review lane and the quarantine cannot disagree.
export const CRITICAL_AREAS = ['auth', 'erasure-tenant', 'payments', 'secrets', 'migration', 'egress', 'approvals'];
export const CRITICAL_NAME = /(^|[^a-z])(auth|oidc|saml|scim|sso|session|csrf|cookie|login|principal|tenant|rls|isolation|erasure|eraser|dsar|gdpr|consent|portability|retention|purge|stripe|billing|payment|commerce|checkout|refund|payout|invoice|migration|migrate|secret|byok|kms|vault|credential|redact|encrypt|signing|api-?key|egress|ssrf|outbound)/i;
const criticalRules = RULES.filter((r) => CRITICAL_AREAS.includes(r.id));
const critOf = (mod) => criticalRules.find((r) => r.pattern.test(mod));
function importsOf(text) {
  const out = []; const re = /(?:from\s+|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g;
  let m; while ((m = re.exec(text))) out.push(m[1]);
  return out;
}
/** The modules a test loaded in its newest footprint (repo-relative), or null. */
export function loadedModules(file, ledger) {
  const lane = Object.keys(LANE_DIRS).find((l) => file.startsWith(`${LANE_DIRS[l]}/`)); if (!lane || !ledger) return null;
  const d = path.join(ledger, 'fp', lane, crypto.createHash('sha256').update(file).digest('hex').slice(0, 32));
  let newest = null;
  try {
    for (const n of fs.readdirSync(d).filter((f) => f.endsWith('.json.gz'))) {
      try { const fp = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(d, n))).toString('utf8')); if (!newest || (fp.recordedAt ?? '') > (newest.recordedAt ?? '')) newest = fp; } catch { /* torn */ }
    }
    if (!newest?.loaded) return null;
    return JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(ledger, 'blobs', `${newest.loaded}.json.gz`))).toString('utf8'));
  } catch { return null; }
}
export function criticalReason(file, root = defaultRoot(), ledger = null) {
  const base = file.split('/').pop();
  const hit = CRITICAL_NAME.exec(base);
  if (hit) return `path names a critical area (${hit[2].toLowerCase()})`;
  let text = ''; try { text = fs.readFileSync(path.join(root, file), 'utf8'); } catch { /* gone: judged by its footprint */ }
  for (const spec of importsOf(text)) {
    const rel = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)).replace(/\.(m?js)$/, '.ts');
    const cands = /\.[cm]?[jt]sx?$/.test(rel) ? [rel] : [`${rel}.ts`, `${rel}.tsx`, `${rel}/index.ts`];
    for (const c of cands) { const r = critOf(c); if (r) return `imports ${c} (${r.id})`; }
  }
  let led = ledger; if (led === null) { try { led = defaultLedger(root); } catch { led = null; } }
  const loaded = loadedModules(file, led);
  if (!loaded) return 'no Tracegate footprint, so it cannot be shown to load no critical module';
  for (const m of loaded) { const r = critOf(m); if (r) return `loads ${m} (${r.id})`; }
  return null;
}

// Evidence that may DEMOTE a file must come from a tree that reached main (a
// train's landed tree is main's tree by merge-train.sh's own check). An unmerged
// PR, or a bisect half, cannot vouch that a red is "only flaky". Joining the
// serial lane, a \`real\` (back to blocking) and release need no such proof: each
// moves a file toward MORE blocking or back to the parallel lane.
const _mainTrees = new Map();
export function mainTrees(root = defaultRoot()) {
  if (_mainTrees.has(root)) return _mainTrees.get(root);
  let set = new Set();
  for (const ref of ['origin/main', 'main']) {
    try { set = new Set(execFileSync('git', ['-C', root, 'log', ref, '--format=%T', '-n', '3000'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 }).split('\n').filter(Boolean)); break; } catch { /* next */ }
  }
  _mainTrees.set(root, set); return set;
}
const _trees = new Map();
export function treeOf(head, root = defaultRoot()) {
  if (!head) return '';
  const k = `${root}\0${head}`;
  if (!_trees.has(k)) { try { _trees.set(k, execFileSync('git', ['-C', root, 'rev-parse', `${head}^{tree}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()); } catch { _trees.set(k, ''); } }
  return _trees.get(k);
}

// ── io ───────────────────────────────────────────────────────────────────────
function readTsv(dir, prefix) {
  let names = []; try { names = fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith('.tsv')); } catch { return []; }
  const rows = [];
  for (const n of names) {
    const lines = fs.readFileSync(path.join(dir, n), 'utf8').trim().split('\n');
    const hdr = lines.shift()?.split('\t') ?? [];
    for (const l of lines) { if (!l) continue; const v = l.split('\t'); rows.push(Object.fromEntries(hdr.map((h, i) => [h, v[i]]))); }
  }
  return rows;
}
function append(dir, name, header, row) {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name);
  if (!fs.existsSync(f)) fs.writeFileSync(f, `${header.join('\t')}\n`);
  fs.appendFileSync(f, `${row.map((v) => String(v ?? '').replace(/[\t\n]/g, ' ')).join('\t')}\n`);
}
export function staticEntries(root = defaultRoot()) {
  let text = ''; try { text = fs.readFileSync(path.join(root, STATIC_LIST), 'utf8'); } catch { return []; }
  return text.split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean).map((e) => `${LANE_DIRS.backend}/${e}`);
}
export function readState(ledger) {
  try { return JSON.parse(fs.readFileSync(path.join(qdir(ledger), 'state.json'), 'utf8')); } catch { return { version: 1, files: {} }; }
}

// ── the derivation: outcomes → quarantine set (pure) ─────────────────────────
export function derive(rows, { cfg = config(), isCritical = () => null, isMainTree = () => false } = {}) {
  const W = cfg.windowDays * 86_400_000;
  const byFile = new Map();
  for (const r of rows) {
    if (!OUTCOMES.includes(r.outcome) || !r.lane || !r.file) continue;
    const k = `${r.lane}\0${r.file}`;
    if (!byFile.has(k)) byFile.set(k, []);
    byFile.get(k).push(r);
  }
  const files = {};
  for (const [k, evs] of byFile) {
    const [lane, file] = k.split('\0');
    evs.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    let q = null; let releasedAt = -Infinity; const flakes = [];
    let crit; const critical = () => (crit === undefined ? (crit = isCritical(lane, file)) : crit);
    for (const e of evs) {
      const t = Date.parse(e.at); if (!Number.isFinite(t)) continue;
      if (e.outcome === 'flaky') {
        flakes.push(t);
        if (!q) {
          const n = flakes.filter((x) => x > releasedAt && x > t - W).length;
          if (n >= cfg.joinN) q = { tier: 'serial', since: e.at, reason: `${n} flaky outcomes (failed, then passed alone) within ${cfg.windowDays} days`, clean: 0, isolatedFlakes: 0 };
        } else {
          q.clean = 0;
          // Flaked even where it was meant to be safe: in the serial or the
          // non-blocking lane. Isolation did not cure it.
          // (A probe flake does not count: the probe starves it on purpose. Nor
          // does one from a tree that never reached main: see mainTrees.)
          if ((e.where === 'serial' || e.where === 'nonblocking') && isMainTree(e.tree)) q.isolatedFlakes++;
          if (q.tier === 'serial' && q.isolatedFlakes >= cfg.demoteN) {
            const c = critical();
            if (c) q.criticalHold = `critical (${c}): stays in the serial lane — it can never be non-blocking; fix the test`;
            else if (cfg.nonblocking) { q.tier = 'nonblocking'; q.demotedAt = e.at; q.reason = `${q.isolatedFlakes} flaky outcomes after joining, while isolated: the serial lane does not cure it`; }
          }
        }
      } else if (e.outcome === 'real') {
        // Failed ALONE at the same tree: not a flake. A quarantined file goes back
        // to the BLOCKING serial lane and must earn non-blocking again from zero.
        if (q) { q.clean = 0; q.isolatedFlakes = 0; if (q.tier !== 'serial') { q.tier = 'serial'; q.reason = `failed alone at ${e.head || 'a tree'} (real): back to the blocking serial lane`; delete q.demotedAt; } }
      } else if (e.outcome === 'fail') {
        if (q) q.clean = 0;
      } else if (e.outcome === 'clean' && q) {
        // Any lane counts toward release (review lane, 2026-12-03): the gate runs a
        // quarantined file serial or non-blocking, so full-load-only evidence left
        // release to the probe alone. Release returns it to the parallel lane,
        // which blocks; if it is still load-sensitive it re-joins after N flakes.
        q.clean++;
        if (q.clean >= cfg.releaseM) { q = null; releasedAt = t; }
      }
    }
    if (q) {
      files[lane] ??= {};
      files[lane][file] = { tier: q.tier, since: q.since, reason: q.reason, clean: q.clean, ...(q.criticalHold ? { criticalHold: q.criticalHold } : {}), ...(q.demotedAt ? { demotedAt: q.demotedAt } : {}) };
    }
  }
  return { version: 1, files };
}

// ── update: derive, diff against the last state, log every transition ──────
export function update({ ledger = defaultLedger(), root = defaultRoot(), quiet = false } = {}) {
  const cfg = config();
  const dir = qdir(ledger);
  const prev = readState(ledger);
  const trees = mainTrees(root);
  const next = derive(readTsv(dir, 'outcomes-'), { cfg, isCritical: (_l, f) => criticalReason(f, root, ledger), isMainTree: (t) => !!t && trees.has(t) });
  next.at = new Date().toISOString();
  const changes = [];
  const lanes = new Set([...Object.keys(prev.files ?? {}), ...Object.keys(next.files)]);
  for (const lane of lanes) {
    const a = prev.files?.[lane] ?? {}; const b = next.files[lane] ?? {};
    for (const f of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!a[f]) changes.push({ action: 'add', lane, file: f, tier: b[f].tier, reason: b[f].reason });
      else if (!b[f]) changes.push({ action: 'remove', lane, file: f, tier: a[f].tier, reason: `${cfg.releaseM} clean runs in a row` });
      else if (a[f].tier !== b[f].tier) changes.push({ action: b[f].tier === 'nonblocking' ? 'demote' : 'promote', lane, file: f, tier: b[f].tier, reason: b[f].reason });
    }
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const c of changes) {
    append(dir, `log-${HOST}.tsv`, ['at', 'action', 'lane', 'file', 'tier', 'reason'], [next.at, c.action, c.lane, c.file, c.tier, c.reason]);
    if (!quiet) console.log(`quarantine: ${c.action.toUpperCase()} ${c.file} → ${c.action === 'remove' ? 'released' : c.tier} (${c.reason})`);
  }
  const tmp = path.join(dir, `.state.${process.pid}.json`);
  fs.writeFileSync(tmp, JSON.stringify(next, null, 1));
  fs.renameSync(tmp, path.join(dir, 'state.json')); // atomic: a reader sees the old or the new set
  return { state: next, changes };
}

// Where did this file run in a gate? The static list and the serial tier run in
// the serial lane, the non-blocking tier in its own lane, the rest in parallel.
export function whereRan(lane, file, { source, state, statics }) {
  if (source === 'probe') return 'probe';
  const tier = state.files?.[lane]?.[file]?.tier;
  if (tier === 'nonblocking' && !config().nonblocking) return 'serial';
  if (tier) return tier;
  if (lane === 'backend' && statics.includes(file)) return 'serial';
  return 'parallel';
}

// The tree a row may claim (review lane round 2): '' — no demotion weight — when
// the working tree has uncommitted tracked edits (a worktree at origin/main with
// local changes did NOT test main's tree), or when HEAD is no longer the head the
// run started at. Otherwise the head's committed tree.
export function evidenceTree(head, root = defaultRoot()) {
  if (!head) return '';
  // The run's STARTING fingerprint (ci.sh / quarantine-probe.sh export it): a tree
  // that was dirty when the run began, or a different HEAD, did not test main's
  // tree, even if it is clean again by record time (review lane round 3).
  const sc = process.env.OPENWOP_QUARANTINE_START_CLEAN; const sh = process.env.OPENWOP_QUARANTINE_START_HEAD;
  if (sc !== undefined && sc !== '1') return '';
  if (sh && !sh.startsWith(head)) return '';
  try {
    const dirty = execFileSync('git', ['-C', root, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (dirty) return '';
    const now = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!now.startsWith(head)) return '';
  } catch { return ''; }
  return treeOf(head, root);
}
function recordRows(ledger, rows, root = defaultRoot()) {
  if (!rows.length) return;
  const trees = new Map(); const tOf = (h) => { if (!trees.has(h)) trees.set(h, evidenceTree(h, root)); return trees.get(h); };
  for (const r of rows) {
    append(qdir(ledger), `outcomes-${HOST}.tsv`, ['at', 'lane', 'file', 'head', 'outcome', 'where', 'load1', 'cores', 'tree'],
      [r.at ?? new Date().toISOString(), r.lane, r.file, r.head ?? '', r.outcome, r.where, os.loadavg()[0].toFixed(2), os.cpus().length, tOf(r.head ?? '')]);
  }
}

/** After a solo re-check: file → {result: passed|failed|timeout}. Never throws. */
export function recordRecheck({ lane, head, results, source = process.env.OPENWOP_QUARANTINE_SOURCE, ledger = defaultLedger(), root = defaultRoot() }) {
  try {
    if (!config().on) return null;
    const state = readState(ledger); const statics = staticEntries(root);
    const rows = [];
    for (const [file, r] of Object.entries(results ?? {})) {
      const outcome = r?.result === 'passed' ? 'flaky' : r?.result === 'failed' ? 'real' : null;
      if (outcome) rows.push({ lane, file, head, outcome, where: whereRan(lane, file, { source, state, statics }) });
    }
    recordRows(ledger, rows, root);
    return rows.length ? update({ ledger, root }) : null;
  } catch (e) { console.log(`quarantine: recording the re-check failed (ignored): ${e.message}`); return null; }
}

/**
 * After a lane run: results is a Map(file → {status}). Records `clean` for the
 * files that matter (quarantined, statically listed, or flaky inside the window)
 * when they passed (any lane: see derive), and `fail` for a non-blocking red. Never throws.
 */
export function recordRun({ lane, head, results, source = process.env.OPENWOP_QUARANTINE_SOURCE, ledger = defaultLedger(), root = defaultRoot() }) {
  try {
    const cfg = config(); if (!cfg.on) return null;
    const state = readState(ledger); const statics = staticEntries(root);
    const since = Date.now() - cfg.windowDays * 86_400_000;
    const flakyRecently = new Set(readTsv(qdir(ledger), 'outcomes-').filter((r) => r.lane === lane && r.outcome === 'flaky' && Date.parse(r.at) > since).map((r) => r.file));
    const watched = new Set([...Object.keys(state.files?.[lane] ?? {}), ...(lane === 'backend' ? statics : []), ...flakyRecently]);
    const rows = [];
    for (const file of watched) {
      const r = results.get(file); if (!r) continue;
      const where = whereRan(lane, file, { source, state, statics });
      if (r.status === 'passed') rows.push({ lane, file, head, outcome: 'clean', where });
      else if (r.status === 'failed' && where === 'nonblocking') rows.push({ lane, file, head, outcome: 'fail', where });
    }
    recordRows(ledger, rows, root);
    return rows.length ? update({ ledger, root }) : null;
  } catch (e) { console.log(`quarantine: recording the run failed (ignored): ${e.message}`); return null; }
}

/** The tier's files, lane-relative, existing only (a renamed file just drops out). */
export function list({ lane = 'backend', tier, ledger = defaultLedger(), root = defaultRoot() }) {
  const cfg = config();
  if (!cfg.on) return [];
  const dir = LANE_DIRS[lane];
  // Effective tier: non-blocking switched off, or a CRITICAL file the state calls
  // non-blocking (derive() never does; defence in depth), runs serial instead.
  const tierOf = (f, q) => (q.tier === 'nonblocking' && (!cfg.nonblocking || criticalReason(f, root, ledger)) ? 'serial' : q.tier);
  return Object.entries(readState(ledger).files?.[lane] ?? {})
    .filter(([f, q]) => tierOf(f, q) === tier)
    .map(([f]) => f)
    .filter((f) => f.startsWith(`${dir}/`) && fs.existsSync(path.join(root, f)))
    .map((f) => f.slice(dir.length + 1))
    .sort();
}

function loadResults(run, root) {
  const out = new Map();
  let j; try { j = JSON.parse(fs.readFileSync(path.join(run, 'results.json'), 'utf8')); } catch { return out; }
  for (const r of j.testResults ?? []) {
    const failed = r.status === 'failed' || (r.assertionResults ?? []).some((a) => a.status === 'failed');
    out.set(path.relative(root, r.name), { status: failed ? 'failed' : r.status === 'passed' ? 'passed' : r.status, raw: r });
  }
  return out;
}

/**
 * The probe's results: record clean outcomes, then split the failing files into
 * re-check batches (`<run>/batch-N/results.json`) for `tracegate.mjs red recheck`,
 * which is bounded per call. Prints the batch dirs, one per line.
 */
export function probeIngest({ lane, run, head, batch = 10, ledger = defaultLedger(), root = defaultRoot() }) {
  const results = loadResults(run, root);
  recordRun({ lane, head, results: new Map([...results].map(([f, r]) => [f, { status: r.status }])), source: 'probe', ledger, root });
  const failing = [...results].filter(([, r]) => r.status === 'failed');
  const dirs = [];
  for (let i = 0; i < failing.length; i += batch) {
    const d = path.join(run, `batch-${dirs.length}`); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'results.json'), JSON.stringify({ success: false, testResults: failing.slice(i, i + batch).map(([, r]) => r.raw) }));
    dirs.push(d);
  }
  return { failing: failing.map(([f]) => f), dirs };
}

// ── nb-verdict: a non-blocking red gets the same solo re-check as a red lane ──
// Each failing non-blocking file is re-run ALONE (its own process group, killed
// at the timeout). Passed alone → `flaky`, the gate may continue. Failed alone or
// timed out → `real`, the file goes back to the blocking serial lane (derive), and
// this returns non-zero so ci.sh fails the gate: a deterministic failure in a
// non-blocking file never lets the gate pass (review lane, 2026-12-03).
// OPENWOP_QUARANTINE_RECHECK_CMD (bash -c, the lane-relative file as $1) replaces
// `npm run test -- <file>` for the self-test.
const RUN_ALONE = `const { spawn } = require('node:child_process');
const [cwd, rel, ms, cmd] = process.argv.slice(1);
const c = cmd ? spawn('bash', ['-c', cmd, '_', rel], { cwd, stdio: 'inherit', detached: true })
  : spawn('npm', ['run', 'test', '--', rel], { cwd, stdio: 'inherit', detached: true });
const t = setTimeout(() => { try { process.kill(-c.pid, 'SIGKILL'); } catch {} process.exit(124); }, Number(ms));
c.on('exit', (code) => { clearTimeout(t); process.exit(code ?? 1); });`;
// A fake solo runner is for self-tests only: honoured ONLY beside
// OPENWOP_QUARANTINE_SELFTEST=1, and a gate that sees it without the marker refuses.
export function recheckCmd() {
  const c = process.env.OPENWOP_QUARANTINE_RECHECK_CMD || '';
  if (c && process.env.OPENWOP_QUARANTINE_SELFTEST !== '1') throw new Error('OPENWOP_QUARANTINE_RECHECK_CMD is set outside a self-test (no OPENWOP_QUARANTINE_SELFTEST=1): refusing to fake the solo re-check');
  return c;
}
export function nbVerdict({ lane = 'backend', results, files = null, head, timeoutS = 300, ledger = defaultLedger(), root = defaultRoot() }) {
  try { recheckCmd(); } catch (e) { console.log(`quarantine nb-verdict: ${e.message}. The red stands.`); return { ok: false, real: [], flaky: [] }; }
  let j = null; try { j = JSON.parse(fs.readFileSync(results, 'utf8')); } catch { /* none */ }
  if (!j) { console.log('quarantine nb-verdict: no non-blocking results to read: the red stands (fail the gate).'); return { ok: false, real: [], flaky: [] }; }
  const failing = (j.testResults ?? []).filter((r) => r.status === 'failed' || (r.assertionResults ?? []).some((a) => a.status === 'failed')).map((r) => path.relative(root, r.name));
  if (!failing.length) { console.log('quarantine nb-verdict: the non-blocking lane exited red with no failing file: the red stands.'); return { ok: false, real: [], flaky: [] }; }
  // The failures must ACCOUNT for the red: every non-blocking file that ran must
  // have a terminal result. A missing one (crash, OOM, a killed worker) is a red
  // no solo pass of another file can explain (review lane round 2).
  const done = new Set((j.testResults ?? []).filter((r) => ['passed', 'failed'].includes(r.status)).map((r) => path.relative(root, r.name)));
  if (!Array.isArray(files) || !files.length) { console.log('quarantine nb-verdict: the expected non-blocking files were not given (--files): the red stands.'); return { ok: false, real: [], flaky: [] }; }
  const missing = files.filter((f) => !done.has(f));
  if (missing.length) { console.log(`quarantine nb-verdict: ${missing.length} non-blocking file(s) reported NO result (${missing.join(', ')}): the red stands.`); return { ok: false, real: [], flaky: [], missing }; }
  // Re-run EVERY non-blocking file alone, not only the ones marked failed: vitest
  // exits 1 on an unhandled error while every file is still marked passed, so a
  // flake in A could otherwise launder an unhandled throw in B (review lane round
  // 3). The red is forgiven only if every file passes alone.
  const dir = LANE_DIRS[lane]; const real = []; const flaky = []; const rows = [];
  const failed = new Set(failing);
  for (const f of files) {
    const rel = f.startsWith(`${dir}/`) ? f.slice(dir.length + 1) : f;
    console.log(`quarantine nb-verdict: re-running the non-blocking ${failed.has(f) ? 'red' : 'file'} ${rel} alone …`);
    const r = spawnSync(process.execPath, ['-e', RUN_ALONE, path.join(root, dir), rel, String(timeoutS * 1000), recheckCmd()], { stdio: ['ignore', 'ignore', 'ignore'] });
    if (r.status === 0) {
      if (failed.has(f)) { flaky.push(f); rows.push({ lane, file: f, head, outcome: 'flaky', where: 'nonblocking' }); console.log(`quarantine nb-verdict: ${rel} PASSED alone: a flake. It stays non-blocking.`); }
      else console.log(`quarantine nb-verdict: ${rel} passes alone.`);
    } else { real.push(f); rows.push({ lane, file: f, head, outcome: 'real', where: 'nonblocking' }); console.log(`\x1b[31mquarantine nb-verdict: ${rel} ${r.status === 124 ? `timed out alone after ${timeoutS} s` : 'FAILS alone'}${failed.has(f) ? '' : ' (it was marked passed in the lane: an unhandled error or a crash outside its tests)'}: not a flake. It goes back to the BLOCKING serial lane and this gate FAILS.\x1b[0m`); }
  }
  try { if (config().on) { recordRows(ledger, rows, root); update({ ledger, root }); } } catch (e) { console.log(`quarantine nb-verdict: recording failed (ignored; the verdict stands): ${e.message}`); }
  return { ok: real.length === 0, real, flaky };
}

export function status({ ledger = defaultLedger(), root = defaultRoot(), json = false, quiet = false } = {}) {
  const st = readState(ledger); const cfg = config();
  const log = readTsv(qdir(ledger), 'log-').slice(-10);
  const statics = staticEntries(root);
  const outcomes = readTsv(qdir(ledger), 'outcomes-');
  // The static list is being retired: show each entry's clean full-load streak.
  const streak = (f) => { let n = 0; for (const r of outcomes.filter((x) => x.file === f).sort((a, b) => (a.at < b.at ? -1 : 1))) { if (r.outcome === 'clean' && (r.where === 'parallel' || r.where === 'probe')) n++; else if (r.outcome === 'flaky' || r.outcome === 'fail') n = 0; } return n; };
  const out = { config: cfg, files: st.files, updated: st.at ?? null, static: statics.map((f) => ({ file: f, cleanStreak: streak(f), retireable: streak(f) >= cfg.releaseM })), log };
  if (json) { if (!quiet) console.log(JSON.stringify(out, null, 1)); return out; }
  console.log(`quarantine (ADR 1231): ${cfg.on ? 'on' : 'OFF'} — join ${cfg.joinN} flaky/${cfg.windowDays}d, leave after ${cfg.releaseM} clean full-load runs, non-blocking after ${cfg.demoteN} isolated flakes${cfg.nonblocking ? '' : ' (non-blocking OFF)'}`);
  for (const [lane, fs_] of Object.entries(st.files ?? {})) for (const [f, q] of Object.entries(fs_)) console.log(`  ${lane.padEnd(8)} ${q.tier.padEnd(11)} ${f}  since ${q.since}, clean ${q.clean}/${cfg.releaseM}${q.criticalHold ? `  [${q.criticalHold}]` : ''}`);
  if (!Object.keys(st.files ?? {}).length) console.log('  (nothing quarantined)');
  console.log(`static list (${STATIC_LIST}, being retired):`);
  for (const s of out.static) console.log(`  ${s.file}  clean full-load streak ${s.cleanStreak}/${cfg.releaseM}${s.retireable ? '  → retireable' : ''}`);
  if (log.length) { console.log('last transitions:'); for (const l of log) console.log(`  ${l.at}  ${l.action.padEnd(7)} ${l.tier.padEnd(11)} ${l.file}  (${l.reason})`); }
  return out;
}

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) { const k = argv[i].slice(2); o[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; }
  return o;
}

if (isEntryModule(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2); const o = args(rest);
  try {
    if (cmd === 'status') status({ json: o.json === true });
    else if (cmd === 'update') update();
    else if (cmd === 'list') {
      if (!['serial', 'nonblocking'].includes(o.tier)) throw new Error('list needs --tier serial|nonblocking');
      const l = list({ lane: o.lane || 'backend', tier: o.tier }); if (l.length) process.stdout.write(`${l.join('\n')}\n`);
    } else if (cmd === 'record') {
      if (!LANE_DIRS[o.lane] || !o.file || !OUTCOMES.includes(o.outcome) || !WHERE.includes(o.where)) throw new Error('record needs --lane backend|frontend --file <repo path> --outcome flaky|real|clean|fail --where parallel|serial|nonblocking|probe');
      const ledger = defaultLedger(); recordRows(ledger, [{ lane: o.lane, file: o.file, head: o.head === true ? '' : o.head, outcome: o.outcome, where: o.where }]); update({ ledger });
    } else if (cmd === 'probe-ingest') {
      if (!LANE_DIRS[o.lane] || !o.run || o.run === true) throw new Error('probe-ingest needs --lane <l> --run <dir>');
      const r = probeIngest({ lane: o.lane, run: o.run, head: o.head === true ? '' : o.head, batch: Number(o.batch) || 10 });
      for (const d of r.dirs) console.log(d);
    } else if (cmd === 'nb-verdict') {
      if (!o.results || o.results === true) throw new Error('nb-verdict needs --results <json>');
      let head = o.head === true ? '' : o.head; if (!head) { try { head = execFileSync('git', ['-C', defaultRoot(), 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().slice(0, 12); } catch { head = ''; } }
      const ln = o.lane || 'backend';
      // --files: the lane's own argv (absolute or lane-relative), as repo-relative paths.
      const files = String(o.files === true ? '' : o.files ?? '').split(',').filter(Boolean).map((f) => (path.isAbsolute(f) ? path.relative(defaultRoot(), f) : `${LANE_DIRS[ln]}/${f}`));
      const v = nbVerdict({ lane: ln, results: o.results, files, head, timeoutS: Number(o['timeout-s']) || 300 });
      process.exit(v.ok ? 0 : 1);
    } else { console.error('usage: quarantine.mjs status [--json] | list --lane <l> --tier serial|nonblocking | update | record … | probe-ingest --lane <l> --run <dir>'); process.exit(2); }
  } catch (e) { console.error(`quarantine: ${e.message}`); process.exit(1); }
}
