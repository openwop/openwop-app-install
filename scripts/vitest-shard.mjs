#!/usr/bin/env node
/**
 * vitest-shard.mjs — split the backend vitest lane across the gate pool's Macs
 * (ADR 1233 D4, item 13 of the 2026-12-03 CI plan).
 *
 * Each shard runs `vitest --shard=i/n --reporter=blob` on ONE machine; one
 * machine merges them with `vitest --merge-reports`. A merged verdict is GREEN
 * only when it is complete and comparable — it FAILS CLOSED otherwise:
 *   - every shard 1..n has a manifest, a blob whose sha256 matches, and exit 0;
 *   - every shard ran on the same TREE and TOOLCHAIN: git tree, node version,
 *     platform/arch, vitest version and the lockfile's sha256, all equal to each
 *     other and to the merging machine's;
 *   - the files the shards ran are disjoint and their union IS the file list
 *     `vitest list --filesOnly` gives on the merging machine (a shard cannot
 *     silently drop a file);
 *   - `vitest --merge-reports` itself exits 0.
 * A missing shard is exit 3 (INCOMPLETE), a mismatch exit 4, a red merge exit 1.
 *
 *   fingerprint [--dir D]                       the tree + toolchain record (JSON)
 *   run --shard i/n --out O [--dir D] [-- vitest args]   one shard → O/{blob,files,manifest}-i.json
 *   merge --total n --from O [--dir D] [--expect-tree T] [--json F] [-- vitest args]
 *   lane --total n [--dir D] [-- vitest args]   the gate's coordinator (ci.sh hook): queue
 *                                               shards 2..n on the pool, run shard 1 here,
 *                                               collect, run any missing shard HERE, merge
 *
 * `lane` exits 10 when it does not engage (pool off, fewer than two ready machines,
 * or a tree a helper cannot rebuild from origin) — the caller then runs the lane as
 * before. OFF unless OPENWOP_VITEST_SHARDS >= 2 and OPENWOP_GATE_POOL=on.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, copyFileSync, appendFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const log = (...a) => console.error('vitest-shard:', ...a);
const sha256 = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');
const vitestBin = (dir) => join(dir, 'node_modules/vitest/vitest.mjs');
const sleepMs = (ms) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** The facts every shard must share with every other shard and with the merger. */
export const COMPARED = ['tree', 'node', 'platform', 'arch', 'vitest', 'lockSha'];
export function fingerprint(dir) {
  const g = (...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  const lock = join(dir, 'package-lock.json');
  let vitest = null; try { vitest = JSON.parse(readFileSync(join(dir, 'node_modules/vitest/package.json'), 'utf8')).version; } catch { /* none */ }
  return {
    tree: g('rev-parse', 'HEAD^{tree}').stdout.trim() || null,
    dirty: Boolean(g('status', '--porcelain', '--untracked-files=no').stdout.trim()),
    node: process.version, platform: process.platform, arch: process.arch, vitest,
    lockSha: existsSync(lock) ? sha256(lock) : null,
    host: (env.OPENWOP_GATE_POOL_HOST || hostname()).split('.')[0],
  };
}
export function compareFingerprints(a, b) {
  return COMPARED.filter((k) => a[k] !== b[k] || a[k] === null || a[k] === undefined).map((k) => `${k}: ${a[k]} vs ${b[k]}`);
}

const parseShard = (s) => { const m = /^(\d+)\/(\d+)$/.exec(String(s ?? '')); if (!m) return null; const i = Number(m[1]); const n = Number(m[2]); return i >= 1 && n >= 1 && i <= n ? { i, n } : null; };
const real = (p) => { try { return realpathSync(p); } catch { return p; } };
/** Repo-relative, through realpaths (macOS /var vs /private/var), so two machines' lists compare. */
const relFiles = (dir, files) => files.map((f) => (isAbsolute(f) ? relative(real(dir), real(f)) : f)).sort();

/** One shard. Never throws for a red: the manifest records the exit code. */
export function runShard({ dir, i, n, out, args = [], extraEnv = {} }) {
  mkdirSync(out, { recursive: true });
  const fp = fingerprint(dir);
  if (fp.dirty) throw new Error(`shard ${i}/${n}: ${dir} has uncommitted changes — a shard verdict needs a committed tree`);
  const blob = join(out, `blob-${i}-${n}.json`); const files = join(out, `files-${i}.json`);
  const startedAt = new Date().toISOString();
  const r = spawnSync(process.execPath, [vitestBin(dir), 'run', `--shard=${i}/${n}`, '--passWithNoTests',
    '--reporter=default', '--reporter=blob', '--reporter=json', `--outputFile.blob=${blob}`, `--outputFile.json=${files}`, ...args],
  { cwd: dir, stdio: ['ignore', 'inherit', 'inherit'], env: { ...env, ...extraEnv } });
  const rc = r.status ?? 1;
  let ran = [];
  try { ran = relFiles(dir, (JSON.parse(readFileSync(files, 'utf8')).testResults ?? []).map((t) => t.name)); } catch { /* no json: the merge refuses */ }
  const manifest = { v: 1, index: i, total: n, rc, ...fp, files: ran, blobSha: existsSync(blob) ? sha256(blob) : null, startedAt, endedAt: new Date().toISOString() };
  writeFileSync(join(out, `manifest-${i}.json`), `${JSON.stringify(manifest, null, 1)}\n`);
  return manifest;
}

/** All test files vitest would run here (same config, same env), repo-relative to dir. */
export function listFiles(dir, args = [], extraEnv = {}) {
  const r = spawnSync(process.execPath, [vitestBin(dir), 'list', '--filesOnly', '--json', ...args], { cwd: dir, encoding: 'utf8', env: { ...env, ...extraEnv }, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`vitest list failed: ${(r.stderr || '').trim().split('\n').slice(-3).join(' ')}`);
  const j = JSON.parse(r.stdout.slice(r.stdout.indexOf('[')));
  return relFiles(dir, j.map((x) => x.file));
}

/**
 * Verify shards 1..n in `from` and merge them. Returns {rc, problems}.
 * rc 0 green · 1 red (a shard or the merge failed) · 3 incomplete · 4 not comparable.
 */
export function mergeShards({ dir, n, from, expectTree, json, args = [], extraEnv = {} }) {
  const problems = []; const here = fingerprint(dir); const manifests = [];
  if (expectTree && here.tree !== expectTree) return { rc: 4, problems: [`this checkout's tree ${here.tree} is not the expected ${expectTree}`] };
  for (let i = 1; i <= n; i += 1) {
    const mf = join(from, `manifest-${i}.json`); const blob = join(from, `blob-${i}-${n}.json`);
    if (!existsSync(mf)) { problems.push(`shard ${i}/${n}: no manifest`); continue; }
    let m; try { m = JSON.parse(readFileSync(mf, 'utf8')); } catch { problems.push(`shard ${i}/${n}: manifest is not JSON`); continue; }
    if (m.index !== i || m.total !== n) { problems.push(`shard ${i}/${n}: manifest says ${m.index}/${m.total}`); continue; }
    if (!existsSync(blob)) { problems.push(`shard ${i}/${n}: no blob`); continue; }
    if (!m.blobSha || sha256(blob) !== m.blobSha) { problems.push(`shard ${i}/${n}: the blob is not the one its manifest names`); continue; }
    manifests.push(m);
  }
  if (problems.length) return { rc: 3, problems };
  for (const m of manifests) {
    const diff = compareFingerprints(m, here);
    if (diff.length) problems.push(`shard ${m.index}/${n} (${m.host}) differs from this machine: ${diff.join('; ')}`);
    if (m.dirty) problems.push(`shard ${m.index}/${n} (${m.host}) ran on a dirty tree`);
  }
  if (problems.length) return { rc: 4, problems };
  // Coverage: disjoint, and the union is exactly what vitest would run here.
  const seen = new Map();
  for (const m of manifests) for (const f of m.files ?? []) { if (seen.has(f)) problems.push(`${f} ran in shard ${seen.get(f)} AND ${m.index}`); seen.set(f, m.index); }
  let want = [];
  try { want = listFiles(dir, args, extraEnv); } catch (e) { return { rc: 4, problems: [e.message] }; }
  const missing = want.filter((f) => !seen.has(f)); const extra = [...seen.keys()].filter((f) => !want.includes(f));
  if (missing.length) problems.push(`${missing.length} file(s) ran in no shard: ${missing.slice(0, 5).join(', ')}`);
  if (extra.length) problems.push(`${extra.length} file(s) ran in a shard but are not in this tree's list: ${extra.slice(0, 5).join(', ')}`);
  if (problems.length) return { rc: 4, problems };
  // Merge (vitest reads every blob in the directory: give it exactly these n).
  const blobs = mkdtempSync(join(tmpdir(), 'vitest-shard-blobs-'));
  try {
    for (let i = 1; i <= n; i += 1) copyFileSync(join(from, `blob-${i}-${n}.json`), join(blobs, `blob-${i}-${n}.json`));
    const rep = ['--reporter=default', ...(json ? ['--reporter=json', `--outputFile.json=${json}`] : [])];
    const r = spawnSync(process.execPath, [vitestBin(dir), 'run', `--merge-reports=${blobs}`, ...rep], { cwd: dir, stdio: ['ignore', 'inherit', 'inherit'], env: { ...env, ...extraEnv } });
    const red = manifests.filter((m) => m.rc !== 0).map((m) => `shard ${m.index}/${n} (${m.host}) exited ${m.rc}`);
    if (r.status !== 0) red.push(`vitest --merge-reports exited ${r.status}`);
    return { rc: red.length ? 1 : 0, problems: red, files: want.length };
  } finally { rmSync(blobs, { recursive: true, force: true }); }
}

// ── the pool side: recipe, helper jobs, coordinator ─────────────────────────
const g = (dir, ...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
/**
 * How a helper rebuilds THIS tree from origin alone: a base commit on origin/main
 * plus PR heads merged in order (a merge-train train), or a commit on origin/main.
 * null when the tree holds anything else (an allocation commit, local work).
 */
export function treeRecipe(dir) {
  g(dir, 'fetch', '-q', 'origin');
  const steps = []; let at = 'HEAD';
  for (let k = 0; k < 64; k += 1) {
    const subj = g(dir, 'log', '-1', '--format=%s', at).stdout.trim();
    const m = /^train: #(\d+) \(/.exec(subj);
    if (!m) break;
    steps.unshift({ pr: Number(m[1]), oid: g(dir, 'rev-parse', `${at}^2`).stdout.trim(), msg: subj });
    at = `${at}^1`;
  }
  const base = g(dir, 'rev-parse', at).stdout.trim();
  if (!base || g(dir, 'merge-base', '--is-ancestor', base, 'origin/main').status !== 0) return null;
  return { base, steps, tree: g(dir, 'rev-parse', 'HEAD^{tree}').stdout.trim() };
}
const SHA = /^[0-9a-f]{40}$/;
/** Rebuild a recipe in `wt` (a detached worktree). Returns the tree, or throws. Job data is DATA: validated, never executed. */
export function rebuild(wt, recipe) {
  if (!SHA.test(recipe.base) || !recipe.steps.every((s) => Number.isInteger(s.pr) && SHA.test(s.oid))) throw new Error('recipe is malformed');
  const run = (...a) => { const r = g(wt, ...a); if (r.status !== 0) throw new Error(`git ${a[0]} failed: ${(r.stderr || '').trim().split('\n').pop()}`); return r.stdout.trim(); };
  run('fetch', '-q', 'origin');
  run('checkout', '-q', '--detach', recipe.base);
  for (const s of recipe.steps) {
    if (g(wt, 'cat-file', '-e', `${s.oid}^{commit}`).status !== 0) run('fetch', '-q', 'origin', `pull/${s.pr}/head`);
    run('-c', 'user.email=gate-pool@localhost', '-c', 'user.name=gate-pool', 'merge', '-q', '--no-ff', '--no-edit', '-m', `train: #${s.pr} (shard rebuild)`, s.oid);
  }
  return run('rev-parse', 'HEAD^{tree}');
}
const ENV_ALLOW = new Set(['OPENWOP_SKIP_TESTCONTAINERS', 'OPENWOP_REQUIRE_WASI', 'OPENWOP_VITEST_EXCLUDE_LIST']);
/** Pass only allowlisted env, repo-relative paths only (a helper resolves them in its own worktree). */
export function jobEnv(extra, repoRoot) {
  const out = {};
  for (const [k, v] of Object.entries(extra)) {
    if (!ENV_ALLOW.has(k)) continue;
    const s = String(v);
    if (k === 'OPENWOP_VITEST_EXCLUDE_LIST') { const rel = isAbsolute(s) ? relative(repoRoot, s) : s; if (rel.startsWith('..') || !/^[A-Za-z0-9._/-]+$/.test(rel)) continue; out[k] = rel; } else if (/^[A-Za-z0-9._-]*$/.test(s)) out[k] = s;
  }
  return out;
}
const resolveJobEnv = (e, repoRoot) => Object.fromEntries(Object.entries(jobEnv(e ?? {}, repoRoot)).map(([k, v]) => [k, k === 'OPENWOP_VITEST_EXCLUDE_LIST' ? join(repoRoot, v) : v]));

/** Helper side: called by gate-pool.mjs's worker for a `shard` job it claimed. */
export async function runShardJob(job, lease, { renew, done, release }) {
  const pool = await import('./lib/gate-pool.mjs');
  const common = g(ROOT, 'rev-parse', '--path-format=absolute', '--git-common-dir').stdout.trim();
  const wt = env.OPENWOP_VITEST_SHARD_WORKTREE || `${dirname(common)}-pool-shard`;
  try {
    if (!existsSync(wt)) { const r = g(ROOT, 'worktree', 'add', '-q', '--detach', wt, 'origin/main'); if (r.status !== 0) throw new Error(`worktree add: ${r.stderr.trim()}`); }
    if (g(wt, 'status', '--porcelain', '--untracked-files=no').stdout.trim()) throw new Error(`${wt} has uncommitted changes`);
    const tree = rebuild(wt, job.recipe);
    if (tree !== job.recipe.tree) throw new Error(`rebuilt tree ${tree} is not the coordinator's ${job.recipe.tree}`);
    const be = join(wt, job.dir || 'backend/typescript');
    if ((env.OPENWOP_VITEST_SHARD_PREPARE || 'on') !== 'off') {
      const stamp = join(be, 'node_modules/.openwop-ci-lock-sha');
      const want = sha256(join(be, 'package-lock.json'));
      if (!existsSync(stamp) || readFileSync(stamp, 'utf8').trim() !== want) {
        if (spawnSync('npx', ['-y', 'npm@10.9.8', 'ci'], { cwd: be, stdio: 'inherit' }).status !== 0) throw new Error('npm ci failed');
        writeFileSync(stamp, `${want}\n`);
      }
      if (spawnSync('npm', ['run', 'build'], { cwd: be, stdio: 'inherit' }).status !== 0) throw new Error('backend build failed');
      if (existsSync(join(wt, 'scripts/sync-pythonwasm.sh')) && spawnSync('bash', [join(wt, 'scripts/sync-pythonwasm.sh')], { cwd: wt, stdio: 'inherit' }).status !== 0) throw new Error('sync-pythonwasm failed');
    }
    const out = mkdtempSync(join(tmpdir(), `vitest-shard-${job.index}-`));
    const audit = job.payloadAudit ? mkdtempSync(join(tmpdir(), 'vitest-shard-audit-')) : null;
    const extraEnv = { ...resolveJobEnv(job.env, wt), ...(audit ? { OPENWOP_PAYLOAD_AUDIT: audit } : {}) };
    const tick = setInterval(() => { try { if (renew() === false) log(`lost the lease on ${job.id}; finishing the shard anyway (the coordinator verifies it)`); } catch { /* next tick */ } }, (Number(env.OPENWOP_GATE_POOL_RENEW_S) || 300) * 1000);
    // runShard is synchronous: run it in a child so the renew timer keeps firing.
    const rc = await new Promise((res) => {
      const c = spawn(process.execPath, [fileURLToPath(import.meta.url), 'run', '--shard', `${job.index}/${job.total}`, '--out', out, '--dir', be, '--', ...(job.args ?? []).filter((a) => /^[A-Za-z0-9._/=:-]+$/.test(a) && !a.startsWith('--merge-reports') && !a.startsWith('--shard'))], { stdio: 'inherit', env: { ...env, ...extraEnv } });
      c.on('close', (code) => res(code ?? 1));
    });
    clearInterval(tick);
    const base = `shards/${job.runId}`;
    if (audit) {
      const lines = readdirSync(audit).filter((f) => f.endsWith('.jsonl')).map((f) => readFileSync(join(audit, f), 'utf8')).join('');
      writeFileSync(join(out, `payload-${job.index}.jsonl`), lines);
      pool.putFile(`${base}/payload-${job.index}.jsonl`, join(out, `payload-${job.index}.jsonl`));
    }
    pool.putFile(`${base}/blob-${job.index}-${job.total}.json`, join(out, `blob-${job.index}-${job.total}.json`));
    pool.putFile(`${base}/manifest-${job.index}.json`, join(out, `manifest-${job.index}.json`)); // last: its presence means "complete"
    done({ result: rc === 0 ? 'GREEN' : 'RED', rc, mode: 'shard' });
  } catch (e) {
    log(`shard job ${job.id} failed before a verdict: ${e.message}`);
    done({ result: 'STOPPED', note: e.message, mode: 'shard' });
  }
}

/** The coordinator. Exit 10 = not engaged (the caller runs the lane as before). */
export async function lane({ dir, n, args = [] }) {
  const pool = await import('./lib/gate-pool.mjs');
  if (!(n >= 2) || !pool.poolOn()) { log('not engaged (needs OPENWOP_VITEST_SHARDS >= 2 and OPENWOP_GATE_POOL=on)'); return 10; }
  let helpers = 0;
  try { helpers = pool.liveMachines().filter((m) => m.ready && m.host !== fingerprint(dir).host).length; } catch { helpers = 0; }
  if (helpers < 1 && env.OPENWOP_VITEST_SHARD_FORCE !== '1') { log('not engaged: no other ready machine in the pool'); return 10; }
  const repoRoot = g(dir, 'rev-parse', '--show-toplevel').stdout.trim();
  const recipe = treeRecipe(dir);
  if (!recipe) { log('not engaged: this tree cannot be rebuilt from origin (not main plus PR merges)'); return 10; }
  const runId = pool.newId();
  const passEnv = jobEnv(Object.fromEntries(Object.entries(env).filter(([k]) => ENV_ALLOW.has(k))), repoRoot);
  const payloadAudit = Boolean(env.OPENWOP_PAYLOAD_AUDIT);
  const rel = relative(repoRoot, dir) || '.';
  const ids = [];
  for (let i = 2; i <= n; i += 1) {
    const id = `${runId}.s${i}`;
    try { pool.createOnly(`jobs/${id}.json`, { v: 1, id, kind: 'shard', runId, index: i, total: n, recipe, dir: rel, env: passEnv, payloadAudit, args, prs: recipe.steps.map((s) => s.pr), createdAt: new Date().toISOString() }); ids.push(id); } catch (e) { log(`could not queue shard ${i}/${n} (${e.message}); it will run here`); }
  }
  log(`run ${runId}: queued shards 2..${n} for the pool; running shard 1/${n} here`);
  const out = mkdtempSync(join(tmpdir(), `vitest-shard-lane-`));
  const localEnv = {}; // the gate's own env is inherited
  runShard({ dir, i: 1, n, out, args, extraEnv: localEnv });
  const here = fingerprint(dir);
  const waitUntil = Date.now() + (Number(env.OPENWOP_VITEST_SHARD_WAIT_MIN) || 40) * 60_000;
  const pending = new Set(Array.from({ length: n - 1 }, (_, k) => k + 2));
  const fetchShard = (i) => {
    const base = `shards/${runId}`;
    if (!pool.getFile(`${base}/manifest-${i}.json`, join(out, `manifest-${i}.json`))) return false;
    pool.getFile(`${base}/blob-${i}-${n}.json`, join(out, `blob-${i}-${n}.json`));
    if (payloadAudit) pool.getFile(`${base}/payload-${i}.jsonl`, join(out, `payload-${i}.jsonl`));
    return true;
  };
  while (pending.size && Date.now() < waitUntil) {
    for (const i of [...pending]) {
      let got = false; try { got = fetchShard(i); } catch { got = false; }
      if (!got) continue;
      const m = JSON.parse(readFileSync(join(out, `manifest-${i}.json`), 'utf8'));
      const diff = compareFingerprints(m, here);
      if (diff.length || m.dirty) { log(`shard ${i}/${n} from ${m.host} is not comparable (${diff.join('; ') || 'dirty tree'}) — running it HERE instead`); rmSync(join(out, `manifest-${i}.json`), { force: true }); runShard({ dir, i, n, out, args }); }
      else log(`shard ${i}/${n}: delivered by ${m.host} (exit ${m.rc})`);
      pending.delete(i);
    }
    if (pending.size) sleepMs((Number(env.OPENWOP_GATE_POOL_POLL_S) || 30) * 1000);
  }
  for (const i of pending) { log(`shard ${i}/${n}: no machine delivered it in time — running it HERE (fail-closed merge needs every shard)`); runShard({ dir, i, n, out, args }); }
  for (const id of ids) { try { pool.createOnly(`done/${id}.json`, { job: id, result: 'CLOSED', note: 'the coordinator merged', at: new Date().toISOString() }); } catch { /* a helper's own record stands */ } }
  if (payloadAudit) for (let i = 2; i <= n; i += 1) { const f = join(out, `payload-${i}.jsonl`); if (existsSync(f)) appendFileSync(join(env.OPENWOP_PAYLOAD_AUDIT, `samples-shard-${i}.jsonl`), readFileSync(f)); }
  const json = env.OPENWOP_TRACEGATE_RECORD ? join(env.OPENWOP_TRACEGATE_RECORD, env.OPENWOP_TRACEGATE_RESULTS_NAME || 'results.json') : undefined;
  const r = mergeShards({ dir, n, from: out, json, args });
  for (const p of r.problems) log(p);
  log(r.rc === 0 ? `MERGED GREEN: ${n} shards, ${r.files} files, one tree and toolchain` : `NOT GREEN (exit ${r.rc})`);
  return r.rc;
}

function opts(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') { o.rest = argv.slice(i + 1); break; }
    if (a.startsWith('--')) { o[a.slice(2)] = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : 'true'; } else o._.push(a);
  }
  o.rest = o.rest ?? [];
  return o;
}
async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const o = opts(rest);
  const dir = resolve(o.dir || process.cwd());
  switch (cmd) {
    case 'fingerprint': console.log(JSON.stringify(fingerprint(dir), null, 1)); return 0;
    case 'run': {
      const s = parseShard(o.shard); if (!s || !o.out) { log('run needs --shard i/n and --out DIR'); return 2; }
      return runShard({ dir, i: s.i, n: s.n, out: resolve(o.out), args: o.rest }).rc;
    }
    case 'merge': {
      const n = Number(o.total); if (!(n >= 1) || !o.from) { log('merge needs --total n and --from DIR'); return 2; }
      const r = mergeShards({ dir, n, from: resolve(o.from), expectTree: o['expect-tree'], json: o.json, args: o.rest });
      for (const p of r.problems) log(p);
      log(r.rc === 0 ? `MERGED GREEN (${n} shards, ${r.files} files)` : r.rc === 3 ? 'INCOMPLETE — not green' : r.rc === 4 ? 'NOT COMPARABLE — not green' : 'RED');
      return r.rc;
    }
    case 'lane': return lane({ dir, n: Number(o.total || env.OPENWOP_VITEST_SHARDS), args: o.rest });
    default: log('usage: vitest-shard.mjs fingerprint | run --shard i/n --out D | merge --total n --from D | lane --total n'); return cmd ? 2 : 0;
  }
}
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) main().then((rc) => process.exit(rc), (e) => { log(e.message); process.exit(1); });
