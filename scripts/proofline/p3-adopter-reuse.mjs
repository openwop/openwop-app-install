#!/usr/bin/env node
// ADR 1237 P3 — measurement: how much of an adopter's backend lane could reuse
// upstream's proofs, judged by the CONTENT rule (scripts/lib/tracegate-proof.mjs).
//
//   node scripts/proofline/p3-adopter-reuse.mjs --upstream <checkout> --adopter <checkout> [--ref origin/main] [--adopter-ref origin/main] [--json out.json]
//
// READ-ONLY on both repositories and on upstream's ledger: content proofs are
// built in memory from each kept upstream footprint's own commit (the tree and
// the owner digests at that commit), as an ingest would have written them, then
// judged against the adopter's tree. Owner digests go to a temp directory.
//
// Two numbers per adopter, because the lockfile is the coarsest key there is:
//   as-is     today's key: the backend package-lock.json must hash the same;
//   lock-agnostic   the same check with the lock key set aside, i.e. what a
//             per-package key would give IF the test loads none of the packages
//             that differ (the recorder does not yet record package loads, so this
//             is an upper bound for that key, not a safe rule).
//   core-synced     lock AND lane-global inputs set aside: what the per-file proofs
//             give once the adopter has synced upstream's global inputs (package
//             manifests, vitest config, test/setup). A counterfactual, never a rule.
// --as-of <upstream commit>: judge each test's newest footprint AS IF it had been
// recorded at that commit (its tree, its lockfile, its global inputs). Use the
// commit the adopter last synced core from: a footprint's dependence set moves
// slowly, its contents do not, and upstream keeps no footprint that old. An
// approximation (the footprint is not that commit's own), stated in the output.
// Age is ignored (each footprint is judged as of when it was recorded); node is
// taken from the footprint (every repo here pins .nvmrc 22).
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const a = process.argv.slice(2); const o = {};
for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) o[a[i].slice(2)] = a[i + 1]?.startsWith('--') || a[i + 1] === undefined ? true : a[++i];
if (!o.upstream || !o.adopter) { console.error('usage: p3-adopter-reuse.mjs --upstream <checkout> --adopter <checkout> [--ref r] [--adopter-ref r] [--json out]'); process.exit(2); }
const UP = path.resolve(o.upstream), AD = path.resolve(o.adopter);
process.env.OPENWOP_TRACEGATE_ROOT = UP; // tracegate.mjs only needs TypeScript from here
const tg = await import('../tracegate.mjs');
const { makeProof } = await import('../lib/tracegate-proof.mjs');
const gitIn = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] });
const upLedger = path.join(path.resolve(UP, gitIn(UP, 'rev-parse', '--git-common-dir').trim()), 'tracegate');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p3-measure-'));
const ln = { name: 'backend', ...tg.LANES.backend };
const mem = new Map();
const ungz = (p) => JSON.parse(zlib.gunzipSync(fs.readFileSync(p)).toString('utf8'));
const getBlob = (h) => { if (mem.has(h)) return mem.get(h); const v = ungz(path.join(upLedger, 'blobs', h + '.json.gz')); mem.set(h, v); return v; };
const putBlob = (v) => { const h = crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 32); mem.set(h, v); return h; };
let now = Date.now();
const mk = (root) => makeProof({
  root, ledger: tmp, host: 'measure', fpVersion: 4, keepPerTest: 6, maxAgeHours: () => Infinity, nowMs: () => now,
  model: (src, file) => tg.model(src, file), putBlob, getBlob, testDir: () => tmp, projectedAnswer: () => null,
});
const upP = mk(UP), adP = mk(AD);
const H = gitIn(AD, 'rev-parse', `${o['adopter-ref'] ?? 'origin/main'}^{commit}`).trim();
const adLock = (() => { try { return crypto.createHash('sha256').update(execFileSync('git', ['-C', AD, 'show', `${H}:backend/typescript/package-lock.json`], { maxBuffer: 1 << 28 })).digest('hex').slice(0, 16); } catch { return 'none'; } })();
const tests = gitIn(AD, 'ls-tree', '-r', '--name-only', H, '--', ln.dir).split('\n').filter((f) => /\.(test|spec)\.tsx?$/.test(f) && !f.includes('/node_modules/') && !f.startsWith(`${ln.dir}/e2e/`));
const fpDir = (f) => path.join(upLedger, 'fp', 'backend', crypto.createHash('sha256').update(f).digest('hex').slice(0, 32));
const proofs = new Map(); // commit → { tree, global } | null
const proofAt = (C) => {
  if (proofs.has(C)) return proofs.get(C);
  let p = null;
  try { const oids = upP.treeOids(C); const tree = {}; for (const [k, v] of oids) tree[k] = v; p = { tree: putBlob(tree), global: upP.globalDigest(ln, oids) }; } catch { /* commit gone */ }
  proofs.set(C, p);
  return p;
};
const adTree = adP.treeOids(H);
const AS_OF = o['as-of'] && o['as-of'] !== true ? gitIn(UP, 'rev-parse', `${o['as-of']}^{commit}`).trim() : null;
const asOfLock = AS_OF ? crypto.createHash('sha256').update(execFileSync('git', ['-C', UP, 'show', `${AS_OF}:backend/typescript/package-lock.json`], { maxBuffer: 1 << 28 })).digest('hex').slice(0, 16) : null;
const res = { adopter: path.basename(AD), head: H.slice(0, 12), lockSame: null, tests: tests.length, withFootprint: 0, asIs: 0, lockAgnostic: 0, coreSynced: 0, reasons: {}, reasonsSynced: {}, durationMs: { all: 0, asIs: 0, lockAgnostic: 0, coreSynced: 0 } };
const adGlobal = adP.globalDigest(ln, adTree);
const fold = (r) => tg.reasonKey(r).replace(/^value import \S+ (added, removed or changed in .*)$/, 'value import $1');
for (const f of tests) {
  let names = []; try { names = fs.readdirSync(fpDir(f)).filter((n) => n.endsWith('.json.gz')); } catch { continue; }
  const fps = names.map((n) => { try { return ungz(path.join(fpDir(f), n)); } catch { return null; } }).filter((x) => x && x.v === 4);
  if (!fps.length) continue;
  res.withFootprint++;
  const ms = Math.max(...fps.map((x) => x.durationMs ?? 0));
  res.durationMs.all += ms;
  let ok1 = false, ok2 = false, ok3 = false, first = null, first3 = null;
  const sorted = fps.sort((x, y) => (y.recordedAt ?? '').localeCompare(x.recordedAt ?? ''));
  for (const fp0 of AS_OF ? sorted.slice(0, 1) : sorted) {
    const fp = AS_OF ? { ...fp0, commit: AS_OF, lock: asOfLock } : fp0;
    const pr = proofAt(fp.commit); if (!pr) { first ??= 'footprint commit unavailable upstream'; continue; }
    // Owner digests at the footprint's commit, for the source modules that differ (what ingest records).
    const then = getBlob(pr.tree);
    for (const p of getBlob(fp.loaded)) if (then[p] && then[p] !== adTree.get(p) && /\.tsx?$/.test(p) && p.startsWith(ln.dir + '/src/')) upP.modDigests(then[p], p, { write: true });
    const withProof = { ...fp, proof: pr };
    now = Date.parse(fp.recordedAt);
    const w2 = adP.invalidatesContent(ln, f, withProof, H, fp.node, fp.lock);
    if (!w2) { ok2 = true; if (fp.lock === adLock) ok1 = true; }
    else first ??= w2;
    const w3 = adP.invalidatesContent(ln, f, { ...withProof, proof: { ...pr, global: adGlobal } }, H, fp.node, fp.lock);
    if (!w3) ok3 = true; else first3 ??= w3;
    if (ok1) break;
  }
  res.lockSame ??= fps[0].lock === adLock;
  if (ok1) { res.asIs++; res.durationMs.asIs += ms; }
  if (ok2) { res.lockAgnostic++; res.durationMs.lockAgnostic += ms; }
  else { const k = fold(first ?? '?'); res.reasons[k] = (res.reasons[k] ?? 0) + 1; }
  if (ok3) { res.coreSynced++; res.durationMs.coreSynced += ms; }
  else { const k = fold(first3 ?? '?'); res.reasonsSynced[k] = (res.reasonsSynced[k] ?? 0) + 1; }
}
res.reasonsSynced = Object.fromEntries(Object.entries(res.reasonsSynced).sort((x, y) => y[1] - x[1]).slice(0, 12));
res.reasons = Object.fromEntries(Object.entries(res.reasons).sort((x, y) => y[1] - x[1]).slice(0, 12));
const pct = (n, d) => (d ? (100 * n / d).toFixed(1) : '0.0') + '%';
res.asOf = AS_OF?.slice(0, 12) ?? null;
console.log(`${res.adopter} @ ${res.head}${AS_OF ? ` vs upstream footprints re-based to ${AS_OF.slice(0, 9)} (approximation)` : ''}: ${res.tests} backend test files, ${res.withFootprint} with an upstream footprint.`);
console.log(`  as-is (lockfile key):      ${res.asIs} reusable (${pct(res.asIs, res.withFootprint)} of files, ${pct(res.durationMs.asIs, res.durationMs.all)} of time)`);
console.log(`  lock-agnostic upper bound: ${res.lockAgnostic} reusable (${pct(res.lockAgnostic, res.withFootprint)} of files, ${pct(res.durationMs.lockAgnostic, res.durationMs.all)} of time)`);
console.log(`  core-synced counterfactual: ${res.coreSynced} reusable (${pct(res.coreSynced, res.withFootprint)} of files, ${pct(res.durationMs.coreSynced, res.durationMs.all)} of time)`);
console.log('  why the rest run (lock-agnostic):'); for (const [k, n] of Object.entries(res.reasons)) console.log(`    ${String(n).padStart(5)}  ${k}`);
console.log('  why the rest run (core-synced):'); for (const [k, n] of Object.entries(res.reasonsSynced)) console.log(`    ${String(n).padStart(5)}  ${k}`);
if (o.json && o.json !== true) fs.writeFileSync(o.json, JSON.stringify(res, null, 1));
fs.rmSync(tmp, { recursive: true, force: true });
