#!/usr/bin/env node
/**
 * gate-pool.mjs — the gate-machine pool (ADR 1233, items 12 and 14 of the
 * 2026-12-03 CI plan).
 *
 * A train becomes a JOB on the release bus's bucket (ADR 0991). Any idle Mac
 * with a fresh checkout and a green machine preflight claims the next job with
 * a LEASE, gates it with the unchanged `scripts/merge-train.sh`, and lands it
 * with merge-train's own exact-tree rules. Builds stay on the local Macs: the
 * bucket holds small JSON records and, for the sharded lane only, test-report
 * blobs: a merge is never decided on another machine's word, but a shard's result
 * IS trusted from a pool Mac after its tree/toolchain/coverage checks (ADR 1233 D4).
 *
 * OFF unless OPENWOP_GATE_POOL=on. Off, every command prints `gate-pool: off`
 * and does nothing (exit 0), and merge-train's hook is a no-op.
 *
 *   enqueue --prs 1,2,3                  add a train job (FIFO by id)
 *   status                               jobs with their state, live machines
 *   worker [--once]                      preflight, claim the next job, gate, land
 *   preflight                            the machine preflight alone (exit 1 = not ready)
 *   land-token --job J --epoch E --tree T   (merge-train hook) take the ONE right to land
 *                                        job J; exit 0 only for the live lease holder
 *
 * Bucket layout (OPENWOP_GATE_POOL_BUCKET, default the release bus's bucket;
 * prefix OPENWOP_GATE_POOL_PREFIX, default `pool`):
 *   jobs/<id>.json      create-only. {id, kind:'train'|'shard', prs, parent?, side?, …}
 *   leases/<id>.json    generation-matched (CAS). {epoch, host, leaseUntil, mode, prefix?, released?, noSpec?}
 *   land/<id>.json      create-only: the ONE lander of job <id> (its epoch and host)
 *   done/<id>.json      create-only: the job's result
 *   decide/<id>.json    create-only: the ONE decision about a red pair of halves
 *   machines/<host>.json  heartbeat (overwrite): who is in the pool, and its toolchain
 *
 * Safety (each one test-witnessed in scripts/test-gate-pool.sh):
 *   - exactly one claim per epoch: a claim is a create-only or generation-matched write;
 *   - a lost lease is re-queued: an expired lease is claimable, at epoch + 1;
 *   - exactly one lander: merge-train calls `land-token` before its first merge,
 *     and only a create-only write of land/<id>.json by the live lease holder
 *     passes. This FAILS CLOSED: an unreachable bucket refuses to land;
 *   - a holder whose lease renewal fails kills its train before it can land;
 *   - nothing here weakens merge-train: a pool train still lands only if
 *     main's tree is the gated tree (merge-train's checks run unchanged).
 *
 * Item 14 (OPENWOP_GATE_POOL_SPECULATE=on, OPENWOP_GATE_POOL_PARALLEL_BISECT=on,
 * both default off) — see ADR 1233 D5/D6.
 *
 * No dependencies: `gcloud storage`, `git`, `gh`, as the release bus.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, createWriteStream } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { gcloudStorageSync } from './gcloud-storage.mjs';

const env = process.env;
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const BUCKET = env.OPENWOP_GATE_POOL_BUCKET || env.OPENWOP_RELEASE_BUS_BUCKET || 'openwop-dev-release-queue';
const PREFIX = (env.OPENWOP_GATE_POOL_PREFIX || 'pool').replace(/\/+$/, '');
const HOST = (env.OPENWOP_GATE_POOL_HOST || env.OPENWOP_RELEASE_BUS_HOST || hostname()).split('.')[0];
const SESSION = env.CLAUDE_CODE_SESSION_ID || undefined;
const CALL_MS = Number(env.OPENWOP_GATE_POOL_CALL_TIMEOUT_MS) || 20_000;
const TTL_MIN = Number(env.OPENWOP_GATE_POOL_TTL_MIN) || 20;
const RENEW_S = Number(env.OPENWOP_GATE_POOL_RENEW_S) || 300;
const POLL_S = Number(env.OPENWOP_GATE_POOL_POLL_S) || 30;
const MACHINE_LIVE_MIN = Number(env.OPENWOP_GATE_POOL_MACHINE_LIVE_MIN) || 30;
const on = (v) => v === 'on' || v === '1' || v === 'true';
export const poolOn = () => on(env.OPENWOP_GATE_POOL ?? 'off');
const speculateOn = () => on(env.OPENWOP_GATE_POOL_SPECULATE ?? 'off');
const parallelBisectOn = () => on(env.OPENWOP_GATE_POOL_PARALLEL_BISECT ?? 'off');

const log = (...a) => console.log('gate-pool:', ...a);
const sleepMs = (ms) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

export class Unavailable extends Error {}

// ── storage: gcloud storage over the bus bucket ─────────────────────────────
function gcloud(args, { input } = {}) {
  // Through gcloud-storage.mjs (#6524): no worker pool, and a timeout kills
  // gcloud's whole process group, so a timed-out call orphans nothing.
  const r = gcloudStorageSync([...args, '--quiet'], { timeoutMs: CALL_MS, input, maxBuffer: 64 * 1024 * 1024 });
  if (r.noGcloud) throw new Unavailable('no gcloud');
  if (r.timedOut) throw new Unavailable('timed out');
  if (r.error) throw new Unavailable(r.error.message);
  return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' };
}
const url = (name) => `gs://${BUCKET}/${PREFIX}/${name}`;
const isPrecondition = (err) => /\b412\b|precondition/i.test(err);
const isNotFound = (err) => /\b404\b|not found|No URLs matched|matched no objects/i.test(err);
const firstLine = (s) => (s.trim().split('\n').find(Boolean) ?? 'error').slice(0, 200);

function withTemp(text, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'gate-pool-'));
  try { const f = join(dir, 'body.json'); writeFileSync(f, text); return fn(f); } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** {gen, body} or null when the object does not exist. Throws Unavailable otherwise. */
export function readObj(name) {
  for (let i = 0; i < 3; i += 1) {
    const d = gcloud(['objects', 'describe', url(name), '--format=value(generation)']);
    if (!d.ok) { if (isNotFound(d.err)) return null; throw new Unavailable(firstLine(d.err)); }
    const gen = d.out.trim();
    const c = gcloud(['cat', `${url(name)}#${gen}`]);
    if (!c.ok) continue; // replaced between the two calls
    try { return { gen, body: JSON.parse(c.out) }; } catch { throw new Unavailable(`${name} is not JSON`); }
  }
  throw new Unavailable(`${name} kept changing`);
}
/** Write with a generation precondition: '0' = create-only. true, or false on 412. */
function writeObj(name, body, gen) {
  const args = ['cp', null, url(name)];
  if (gen !== undefined) args.push(`--if-generation-match=${gen}`);
  const r = withTemp(`${JSON.stringify(body)}\n`, (f) => { args[1] = f; return gcloud(args); });
  if (r.ok) return true;
  if (gen !== undefined && isPrecondition(r.err)) return false;
  throw new Unavailable(firstLine(r.err));
}
export const createOnly = (name, body) => writeObj(name, body, '0');
function listNames(dir) {
  const r = gcloud(['ls', url(`${dir}/`)]);
  if (!r.ok) { if (isNotFound(r.err)) return []; throw new Unavailable(firstLine(r.err)); }
  const pre = `${url(dir)}/`;
  return r.out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('gs://'))
    .map((l) => l.replace(/^gs:\/\/[^/]+\//, `gs://${BUCKET}/`)).filter((l) => l.startsWith(pre)).map((l) => l.slice(pre.length)).filter(Boolean).sort();
}
/**
 * Every object under `dir`, keyed by its file name, as {body}. ONE listing plus one
 * bulk `cat` per 50 objects (each record is one JSON line), not two calls per
 * object: a snapshot stays a handful of calls as the history grows. No generations
 * here; a claim re-reads its one lease with its generation.
 */
function readAll(dir) {
  const out = new Map();
  const names = listNames(dir).filter((n) => n.endsWith('.json') && !n.includes('/'));
  for (let i = 0; i < names.length; i += 50) {
    const chunk = names.slice(i, i + 50);
    const r = gcloud(['cat', ...chunk.map((n) => url(`${dir}/${n}`))]);
    if (!r.ok) { // one vanished between list and cat: fall back to one at a time
      for (const n of chunk) { const o = readObj(`${dir}/${n}`); if (o) out.set(n.slice(0, -5), o); }
      continue;
    }
    const lines = r.out.split('\n').filter((l) => l.trim());
    if (lines.length !== chunk.length) throw new Unavailable(`${dir}: ${chunk.length} objects but ${lines.length} records`);
    lines.forEach((l, k) => { try { out.set(chunk[k].slice(0, -5), { body: JSON.parse(l) }); } catch { throw new Unavailable(`${dir}/${chunk[k]} is not JSON`); } });
  }
  return out;
}
export function putFile(name, path) { const r = gcloud(['cp', path, url(name)]); if (!r.ok) throw new Unavailable(firstLine(r.err)); }
export function getFile(name, path) { const r = gcloud(['cp', url(name), path]); if (!r.ok) { if (isNotFound(r.err)) return false; throw new Unavailable(firstLine(r.err)); } return true; }
export { listNames };

// ── bus events (advisory, ADR 0991: never blocks, never fails us) ───────────
function busPublish(event) {
  if ((env.OPENWOP_RELEASE_BUS || 'on') === 'off') return;
  const bus = join(ROOT, 'scripts/lib/release-bus.mjs');
  if (!existsSync(bus)) return;
  spawnSync('node', [bus, 'publish', JSON.stringify({ kind: 'pool', ...event })], { stdio: 'ignore', timeout: 15_000 });
}

// ── leases ──────────────────────────────────────────────────────────────────
const nowIso = () => new Date().toISOString();
const isLive = (l, now = Date.now()) => Boolean(l) && !l.released && typeof l.leaseUntil === 'string' && Date.parse(l.leaseUntil) > now;
const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
export const newId = () => `${stamp()}-${HOST}-${randomBytes(3).toString('hex')}`;

/** Claim job `id` at the observed lease generation. Returns the lease, or null if someone else holds or won it. */
export function claim(id, extra = {}) {
  const cur = readObj(`leases/${id}.json`);
  if (cur && isLive(cur.body)) return null;
  const epoch = (cur?.body?.epoch ?? 0) + 1;
  const lease = {
    job: id, host: HOST, ...(SESSION ? { session: SESSION } : {}), epoch, mode: 'normal',
    ...(cur?.body?.noSpec ? { noSpec: true } : {}), ...extra,
    claimedAt: nowIso(), leaseUntil: new Date(Date.now() + TTL_MIN * 60_000).toISOString(),
  };
  const won = writeObj(`leases/${id}.json`, lease, cur ? cur.gen : '0');
  return won ? lease : null;
}
/** Push our lease forward. false = it is no longer ours (taken over, released, or expired and reclaimed). */
export function renew(id, epoch) {
  const cur = readObj(`leases/${id}.json`);
  if (!cur || cur.body.epoch !== epoch || cur.body.host !== HOST || cur.body.released) return false;
  if (Date.parse(cur.body.leaseUntil) <= Date.now()) return false; // expired: a peer may already be re-claiming it
  return writeObj(`leases/${id}.json`, { ...cur.body, leaseUntil: new Date(Date.now() + TTL_MIN * 60_000).toISOString(), renewedAt: nowIso() }, cur.gen);
}
/** Give the job back (re-queue). noSpec: the next claim must gate it normally. */
export function releaseLease(id, epoch, { noSpec = false, why = '' } = {}) {
  for (let i = 0; i < 5; i += 1) {
    const cur = readObj(`leases/${id}.json`);
    if (!cur || cur.body.epoch !== epoch || cur.body.host !== HOST) return false;
    const next = { ...cur.body, released: true, releasedAt: nowIso(), leaseUntil: nowIso(), ...(noSpec ? { noSpec: true } : {}), ...(why ? { why } : {}) };
    if (writeObj(`leases/${id}.json`, next, cur.gen)) return true;
  }
  return false;
}

/**
 * The ONE right to land job `id`. Passes only for the live lease holder at `epoch`,
 * and only once across all machines (create-only land/<id>.json). The same holder
 * asking again (merge-train's rebuild after a moved main) passes again.
 */
export function landToken(id, epoch, tree) {
  const cur = readObj(`leases/${id}.json`);
  if (!cur || cur.body.epoch !== epoch || cur.body.host !== HOST || !isLive(cur.body)) {
    return { ok: false, why: `the lease on ${id} is not ours at epoch ${epoch} (now ${cur ? `${cur.body.host} epoch ${cur.body.epoch}${isLive(cur.body) ? '' : ', not live'}` : 'absent'})` };
  }
  const tok = { job: id, host: HOST, epoch, tree, at: nowIso() };
  if (createOnly(`land/${id}.json`, tok)) return { ok: true };
  const have = readObj(`land/${id}.json`);
  if (have && have.body.epoch === epoch && have.body.host === HOST) return { ok: true, again: true };
  return { ok: false, why: `job ${id} is already being landed by ${have?.body?.host ?? '?'} (epoch ${have?.body?.epoch ?? '?'})` };
}

// ── jobs ────────────────────────────────────────────────────────────────────
export function enqueue(o) {
  const prs = String(o.prs ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (prs.length === 0 || prs.some((p) => !/^\d+$/.test(p))) throw new Error('enqueue: --prs takes PR numbers, comma-separated');
  const job = { v: 1, id: o.id || newId(), kind: 'train', prs: prs.map(Number), by: HOST, createdAt: nowIso(), ...(o.parent ? { parent: o.parent, side: o.side } : {}) };
  if (!createOnly(`jobs/${job.id}.json`, job)) throw new Error(`job ${job.id} exists`);
  log(`queued ${job.id} #${job.prs.join(' #')}${job.parent ? ` (${job.side} half of ${job.parent})` : ''}`);
  busPublish({ phase: 'queued', job: job.id, prs: job.prs.join(',') });
  return job;
}
export function snapshot() {
  const jobs = readAll('jobs'); const leases = readAll('leases'); const done = readAll('done'); const land = readAll('land');
  return { jobs, leases, done, land };
}
const leaseOf = (s, id) => s.leases.get(id)?.body;
export const stateOf = (s, id) => (s.done.has(id) ? `done:${s.done.get(id).body.result}` : isLive(leaseOf(s, id)) ? `running:${leaseOf(s, id).host}` : 'queued');

/**
 * What this machine should claim next, or null.
 *   shard jobs first (they are part of a gate already running);
 *   then the oldest queued train. With OPENWOP_GATE_POOL_SPECULATE=on and a train
 *   already running normally on another machine (and not itself a prefix yet), the
 *   train is claimed SPECULATIVELY on top of it (ADR 1233 D5).
 */
export function choose(s, kinds = ['shard', 'train']) {
  const grace = (Number(env.OPENWOP_GATE_POOL_LANDING_GRACE_MIN) || 30) * 60_000;
  const landing = (id) => { const t = s.land?.get(id)?.body; return Boolean(t) && Date.now() - Date.parse(t.at) < grace; };
  const queued = [...s.jobs.values()].map((o) => o.body).filter((j) => !s.done.has(j.id) && !isLive(leaseOf(s, j.id)) && !landing(j.id)).sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const kind of kinds) {
    const j = queued.find((x) => (x.kind ?? 'train') === kind);
    if (!j) continue;
    if (kind !== 'train' || !speculateOn() || leaseOf(s, j.id)?.noSpec) return { job: j, mode: 'normal' };
    const prefixed = new Set([...s.leases.values()].map((o) => o.body).filter((l) => isLive(l) && l.mode === 'spec').map((l) => l.prefix));
    const running = [...s.leases.values()].map((o) => o.body)
      .filter((l) => isLive(l) && l.mode === 'normal' && l.host !== HOST && !s.done.has(l.job) && !prefixed.has(l.job) && (s.jobs.get(l.job)?.body.kind ?? 'train') === 'train')
      .sort((a, b) => (a.job < b.job ? -1 : 1));
    if (running.length) return { job: j, mode: 'spec', prefix: s.jobs.get(running[0].job).body };
    return { job: j, mode: 'normal' };
  }
  return null;
}

// ── machine preflight ───────────────────────────────────────────────────────
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', cwd: ROOT, maxBuffer: 64 * 1024 * 1024, ...opts });
const git = (...a) => sh('git', a);

export function preflight() {
  const problems = [];
  const wantNode = env.OPENWOP_GATE_POOL_NODE || '';
  const nvmrc = existsSync(join(ROOT, '.nvmrc')) ? readFileSync(join(ROOT, '.nvmrc'), 'utf8').trim().replace(/^v/, '') : '';
  const have = process.version.replace(/^v/, '');
  if (wantNode && have !== wantNode.replace(/^v/, '')) problems.push(`node ${have} is not the pool's pinned ${wantNode}`);
  else if (!wantNode && nvmrc && have.split('.')[0] !== nvmrc.split('.')[0]) problems.push(`node ${have} does not match .nvmrc ${nvmrc}`);
  if (git('status', '--porcelain', '--untracked-files=no').stdout.trim()) problems.push('the checkout has uncommitted changes');
  if (env.OPENWOP_GATE_POOL_FETCH !== 'off' && git('fetch', '-q', 'origin').status !== 0) problems.push('git fetch origin failed');
  // A DEDICATED pool checkout may be moved to origin/main here (never a shared one: off by default).
  if (on(env.OPENWOP_GATE_POOL_SYNC ?? 'off') && problems.length === 0) git('checkout', '-q', '--detach', 'origin/main');
  const head = git('rev-parse', 'HEAD').stdout.trim(); const main = git('rev-parse', 'origin/main').stdout.trim();
  if (!head || head !== main) problems.push(`the checkout is not at origin/main (HEAD ${head.slice(0, 9)}, origin/main ${main.slice(0, 9)}): pool gates run main's own tooling`);
  if ((env.OPENWOP_GATE_POOL_HEAVY || 'on') !== 'off' && existsSync(join(ROOT, 'scripts/heavy.sh'))) {
    const st = sh('bash', [join(ROOT, 'scripts/heavy.sh'), '--status']).stdout;
    const holder = /^holder: (.*)$/m.exec(st)?.[1] ?? '';
    if (!/^(free|STALE)/.test(holder)) problems.push(`the heavy slot is busy (${holder.slice(0, 80) || 'unreadable'})`);
  }
  if (existsSync(join(ROOT, 'scripts/preflight-suite.sh')) && env.OPENWOP_GATE_POOL_SUITE_CHECK !== 'off') {
    if (sh('bash', [join(ROOT, 'scripts/preflight-suite.sh'), '--check']).status !== 0) problems.push('another suite is running on this machine (preflight-suite --check)');
  }
  return { ok: problems.length === 0, problems, toolchain: { node: process.version, platform: process.platform, arch: process.arch } };
}
function heartbeat(pre) {
  try { writeObj(`machines/${HOST}.json`, { host: HOST, at: nowIso(), ready: pre.ok, toolchain: pre.toolchain, problems: pre.problems.slice(0, 5) }); } catch { /* advisory */ }
}
export function liveMachines() {
  const cutoff = Date.now() - MACHINE_LIVE_MIN * 60_000;
  return [...readAll('machines').values()].map((o) => o.body).filter((m) => Date.parse(m.at) > cutoff);
}

// ── running a train under a renewed lease ───────────────────────────────────
const trainScript = () => env.OPENWOP_GATE_POOL_TRAIN_CMD || join(ROOT, 'scripts/merge-train.sh');
const commonDir = () => git('rev-parse', '--path-format=absolute', '--git-common-dir').stdout.trim() || join(ROOT, '.git');
const poolDir = () => { const d = join(commonDir(), 'gate-pool'); mkdirSync(d, { recursive: true }); return d; };
/** The pool's own train worktree, beside the main checkout (never the interactive `-train` one). */
export const trainDir = () => env.OPENWOP_GATE_POOL_TRAIN_DIR || `${dirname(commonDir())}-pool-train`;

/** Run merge-train with `args` while renewing the lease; a lost lease kills the train first. */
function runTrain(job, lease, args) {
  const logFile = join(poolDir(), `${job.id}.e${lease.epoch}.log`);
  const out = createWriteStream(logFile);
  const heavy = join(ROOT, 'scripts/heavy.sh');
  const cmd = (env.OPENWOP_GATE_POOL_HEAVY || 'on') !== 'off' && existsSync(heavy)
    ? ['bash', [heavy, `pool:${job.id}`, '--', 'bash', trainScript(), ...args]]
    : ['bash', [trainScript(), ...args]];
  const childEnv = { ...env, OPENWOP_GATE_POOL_JOB: job.id, OPENWOP_GATE_POOL_EPOCH: String(lease.epoch), OPENWOP_TRAIN_DIR: trainDir() };
  log(`gating ${job.id} (epoch ${lease.epoch}): ${['merge-train.sh', ...args].join(' ')}; log ${logFile}`);
  return new Promise((done) => {
    const child = spawn(cmd[0], cmd[1], { cwd: ROOT, env: childEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = ''; let lost = false;
    const take = (b) => { text += b; out.write(b); if (env.OPENWOP_GATE_POOL_QUIET !== '1') process.stdout.write(b); };
    child.stdout.on('data', take); child.stderr.on('data', take);
    const tick = setInterval(() => {
      let ok = false;
      try { ok = renew(job.id, lease.epoch); } catch (e) { ok = null; log(`renew: bucket unavailable (${e.message}); retrying next tick`); }
      if (ok === false && !lost) {
        // Already landing (we hold the land token)? Then we are the job's ONE lander:
        // killing merge-train between two merges would leave main half-landed.
        let landing = false;
        try { const t = readObj(`land/${job.id}.json`); landing = Boolean(t && t.body.epoch === lease.epoch && t.body.host === HOST); } catch { landing = false; }
        if (landing) { log(`lease on ${job.id} lapsed, but we hold its land token: finishing the landing`); return; }
        lost = true;
        log(`LOST the lease on ${job.id} (epoch ${lease.epoch}) — stopping the train before it can land`);
        try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
      }
    }, RENEW_S * 1000);
    child.on('close', (code, signal) => { clearInterval(tick); out.end(); done({ rc: code ?? (signal ? 143 : 1), text, lost, logFile }); });
  });
}

/**
 * merge-train's verdict, from its own words. These phrases are pinned against
 * merge-train.sh by scripts/test-gate-pool.sh (a drift tripwire), because a
 * misread RED would be split, and a misread STOPPED would blame PRs.
 */
export function classify(rc, text) {
  if (rc === 0) return 'GREEN';
  if (/the train is RED on the remote gate for #/.test(text)) return 'RED-REMOTE';
  if (/merge-train: STOPPED on do-not-bisect/.test(text)) return 'STOPPED';
  if (/merge-train: NOT A PR, left open:/.test(text)) return 'NOT-A-PR';
  if (/merge-train: the train is RED for #/.test(text)) return 'RED';
  if (rc === 3) return 'BUSY'; // the machine's train lock: give the job back
  if (rc === 143 || rc === 130) return 'INTERRUPTED';
  return 'STOPPED';
}

function writeDone(job, lease, rec) {
  const body = { job: job.id, prs: job.prs, host: HOST, epoch: lease.epoch, at: nowIso(), ...rec };
  let mine = false;
  try { mine = createOnly(`done/${job.id}.json`, body); } catch (e) { log(`could not record the result of ${job.id}: ${e.message}`); }
  if (mine) { log(`${job.id}: ${rec.result}${rec.note ? ` — ${rec.note}` : ''}`); busPublish({ phase: 'done', job: job.id, prs: job.prs.join(','), result: rec.result }); }
  return mine;
}

function split(job) {
  const half = Math.floor(job.prs.length / 2);
  const kids = [['left', job.prs.slice(0, half)], ['right', job.prs.slice(half)]];
  for (const [side, prs] of kids) enqueue({ id: `${job.id}.${side[0]}`, prs: prs.join(','), parent: job.id, side });
}

/**
 * Two halves of a red train, both finished: decide ONCE (create-only decide/<parent>).
 * Mirrors merge-train's bisect, made safe across machines:
 *   - both halves red: STOP. One culprit makes exactly one half red; two reds are
 *     two culprits or the environment, and merge-train's sibling verdict (which
 *     needs both halves' red packets on ONE machine) is the tool for that;
 *   - one half red with more than one PR, the other green: split the red half;
 *   - anything else: nothing more to do.
 */
export function decide(s, parentId) {
  const kids = [...s.jobs.values()].map((o) => o.body).filter((j) => j.parent === parentId);
  if (kids.length !== 2 || !kids.every((k) => s.done.has(k.id))) return null;
  const res = Object.fromEntries(kids.map((k) => [k.side, s.done.get(k.id).body.result]));
  let action = 'none'; let target = null;
  if (kids.every((k) => s.done.get(k.id).body.result === 'RED')) action = 'stop-both-red';
  else {
    const red = kids.find((k) => s.done.get(k.id).body.result === 'RED');
    const other = kids.find((k) => k !== red);
    if (red && red.prs.length > 1 && s.done.get(other.id).body.result === 'GREEN') { action = 'split'; target = red; }
  }
  if (!createOnly(`decide/${parentId}.json`, { parent: parentId, action, target: target?.id ?? null, results: res, host: HOST, at: nowIso() })) return null;
  if (action === 'split') split(target);
  if (action === 'stop-both-red') {
    log(`both halves of ${parentId} are RED — stopping its bisection: two culprits or the environment. Run a local bisecting train (merge-train.sh) on #${kids.flatMap((k) => k.prs).join(' #')}.`);
    busPublish({ phase: 'both-halves-red', job: parentId, prs: kids.flatMap((k) => k.prs).join(',') });
  }
  return action;
}

// ── item 14: the speculative lander ─────────────────────────────────────────
const gh = () => env.OPENWOP_GATE_POOL_GH || 'gh';
/** The train worktree after `merge-train.sh --no-merge --no-bisect <prefix…> <own…>`: P (tree after the prefix), T, own heads. */
export function readSpecTrain(dir, prefixPrs, ownPrs) {
  const all = [...prefixPrs, ...ownPrs];
  const g = (...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  if (spawnSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' }).stdout.trim()) return { ok: false, why: 'the train worktree is dirty' };
  const heads = {};
  for (let i = 0; i < all.length; i += 1) {
    const pr = all[all.length - 1 - i];
    const subj = g('log', '-1', '--format=%s', `HEAD~${i}`).stdout.trim();
    if (!subj.startsWith(`train: #${pr} (`)) return { ok: false, why: `HEAD~${i} is "${subj}", not the merge of #${pr} (an allocation or an unexpected commit: not speculating)` };
    heads[pr] = g('rev-parse', `HEAD~${i}^2`).stdout.trim();
  }
  return {
    ok: true,
    base: g('rev-parse', `HEAD~${all.length}`).stdout.trim(),
    prefixTree: g('rev-parse', `HEAD~${ownPrs.length}^{tree}`).stdout.trim(),
    tree: g('rev-parse', 'HEAD^{tree}').stdout.trim(),
    heads,
  };
}
/** origin/main's tree, fresh — or null when the fetch fails (a stale tree must never be compared). */
const mainTree = () => { if (git('fetch', '-q', 'origin').status !== 0) return null; return git('rev-parse', 'origin/main^{tree}').stdout.trim() || null; };
function prState(pr) {
  const r = sh(gh(), ['pr', 'view', String(pr), '--json', 'state,headRefOid', '--jq', '[.state,.headRefOid]|@tsv']);
  const [state, head] = (r.stdout || '').trim().split('\t');
  return { state, head };
}
/**
 * Land a speculative train's OWN PRs on the main its prefix landed. The same rules
 * as merge-train's merge step: main's tree must be the gated prefix tree; every
 * head must be the gated head (and `--match-head-commit` closes the race); after
 * the merges main's tree must be the gated tree. Returns {result, merged, note}.
 */
export function landSpec(job, lease, spec) {
  const before = mainTree();
  if (before === null) return { result: 'REQUEUE', note: 'git fetch origin failed: cannot see main, so cannot land on it' };
  if (before !== spec.prefixTree) return { result: 'REQUEUE', note: 'main is not the tree the speculation assumed (its prefix did not land as gated, or another writer moved main)' };
  for (const pr of job.prs) {
    const st = prState(pr);
    if (st.state !== 'OPEN' || st.head !== spec.heads[pr]) return { result: 'STOPPED', note: `#${pr} changed after gating (state ${st.state || '?'}, head ${st.head || '?'}; gated ${spec.heads[pr]})` };
  }
  const tok = landToken(job.id, lease.epoch, spec.tree);
  if (!tok.ok) return { result: 'LOST', note: tok.why };
  const merged = [];
  for (const pr of job.prs) {
    sh(gh(), ['pr', 'merge', String(pr), '--merge', '--match-head-commit', spec.heads[pr]]);
    const st = prState(pr);
    if (st.state !== 'MERGED') return { result: 'STOPPED', merged, note: `#${pr} is ${st.state || '?'} after merge; earlier PRs of this job ARE merged` };
    merged.push(pr);
  }
  const landed = mainTree();
  if (landed === null) return { result: 'STOPPED', merged, note: 'merged, but git fetch origin failed: main\'s tree is UNVERIFIED — treat main as ungated until checked' };
  if (landed !== spec.tree) return { result: 'STOPPED', merged, note: `merged, but main's tree ${landed.slice(0, 12)} is NOT the gated tree ${spec.tree.slice(0, 12)} — treat main as ungated` };
  return { result: 'GREEN', merged, note: `speculative: landed on its prefix, main's tree is the gated tree ${spec.tree.slice(0, 12)}` };
}

async function waitFor(job, lease, pred) {
  // Poll `pred` while keeping our own lease. Returns pred's value, or 'LOST'.
  for (;;) {
    const v = pred();
    if (v !== undefined) return v;
    sleepMs(POLL_S * 1000);
    let ok = true;
    try { ok = renew(job.id, lease.epoch); } catch { ok = true; }
    if (!ok) return 'LOST';
  }
}

async function runSpec(job, lease, prefix) {
  const r = await runTrain(job, lease, ['--no-merge', '--no-bisect', ...prefix.prs.map(String), ...job.prs.map(String)]);
  if (r.lost) return;
  if (r.rc !== 0) {
    releaseLease(job.id, lease.epoch, { noSpec: true, why: `speculative gate on top of ${prefix.id} was ${classify(r.rc, r.text)}` });
    log(`${job.id}: the speculative train was not green; re-queued to be gated on its own`);
    return;
  }
  const spec = readSpecTrain(trainDir(), prefix.prs, job.prs);
  if (!spec.ok) { releaseLease(job.id, lease.epoch, { noSpec: true, why: spec.why }); log(`${job.id}: ${spec.why}; re-queued`); return; }
  log(`${job.id}: speculative train GREEN (tree ${spec.tree.slice(0, 12)}); waiting for ${prefix.id} to land`);
  const outcome = await waitFor(job, lease, () => {
    const s = snapshot();
    if (s.done.has(prefix.id)) return s.done.get(prefix.id).body.result;
    if (!isLive(leaseOf(s, prefix.id))) return 'PREFIX-LOST';
    return undefined;
  });
  if (outcome === 'LOST') { log(`${job.id}: lost our lease while waiting; nothing landed`); return; }
  if (outcome !== 'GREEN') { releaseLease(job.id, lease.epoch, { noSpec: true, why: `prefix ${prefix.id} ended ${outcome}` }); log(`${job.id}: prefix ended ${outcome}; re-queued`); return; }
  finishSpec(job, lease, spec, prefix.id);
}

/** Land a green speculative train, or give it back to be gated normally (noSpec). */
export function finishSpec(job, lease, spec, prefixId) {
  const res = landSpec(job, lease, spec);
  if (res.result === 'REQUEUE') { releaseLease(job.id, lease.epoch, { noSpec: true, why: res.note }); log(`${job.id}: ${res.note}; re-queued`); return res; }
  if (res.result === 'LOST') { log(`${job.id}: ${res.note}; not landing`); return res; }
  writeDone(job, lease, { result: res.result, merged: res.merged ?? [], tree: spec.tree, mode: 'spec', prefix: prefixId, note: res.note });
  return res;
}

/**
 * A job whose land token an earlier epoch took: finish it without gating again.
 * Within OPENWOP_GATE_POOL_LANDING_GRACE_MIN (30) of the token, its holder may still
 * be merging (it keeps going without a lease once it holds the token): give the job
 * back untouched. After that, record what main shows.
 */
function recover(job, lease, tok) {
  const grace = (Number(env.OPENWOP_GATE_POOL_LANDING_GRACE_MIN) || 30) * 60_000;
  if (Date.now() - Date.parse(tok.at) < grace) {
    releaseLease(job.id, lease.epoch, { why: `land token held by ${tok.host} epoch ${tok.epoch} since ${tok.at}` });
    log(`${job.id}: ${tok.host} took its land token at ${tok.at} and may still be merging; left to it`);
    return;
  }
  const st = job.prs.map((p) => [p, prState(p).state]);
  if (st.every(([, s]) => s === 'MERGED')) {
    writeDone(job, lease, { result: 'GREEN', recovered: true, note: `landed by ${tok.host} epoch ${tok.epoch}, which did not record it` });
  } else {
    writeDone(job, lease, { result: 'STOPPED', note: `${tok.host} (epoch ${tok.epoch}) took the right to land and vanished; PR states ${st.map(([p, s]) => `#${p}=${s}`).join(' ')}. main may hold part of this train: check it, then enqueue the rest` });
  }
}

async function runNormal(job, lease, { pairwise }) {
  const args = [...(pairwise ? ['--no-bisect'] : []), ...job.prs.map(String)];
  const r = await runTrain(job, lease, args);
  if (r.lost) return;
  const result = classify(r.rc, r.text);
  if (result === 'BUSY' || result === 'INTERRUPTED') { releaseLease(job.id, lease.epoch, { why: result }); log(`${job.id}: ${result}; re-queued`); return; }
  const splitting = pairwise && result === 'RED' && job.prs.length > 1;
  if (!writeDone(job, lease, { result, rc: r.rc, mode: 'normal', ...(splitting && !job.parent ? { split: true } : {}) })) return;
  if (job.parent) decide(snapshot(), job.parent);
  else if (splitting) split(job);
}

export async function worker(o = {}) {
  if (!poolOn()) { log('off (OPENWOP_GATE_POOL=on enables it)'); return 0; }
  const pre = preflight();
  try { heartbeat(pre); } catch { /* advisory */ }
  if (!pre.ok) { log(`not ready, not claiming: ${pre.problems.join('; ')}`); return 0; }
  let s;
  try { s = snapshot(); } catch (e) { log(`bucket unavailable (${e.message}); not claiming`); return 0; }
  const kinds = o.kinds ? String(o.kinds).split(',') : ['shard', 'train'];
  const pick = choose(s, kinds);
  if (!pick) { log('no job to claim'); return 0; }
  const lease = claim(pick.job.id, pick.mode === 'spec' ? { mode: 'spec', prefix: pick.prefix.id } : {});
  if (!lease) { log(`lost the race for ${pick.job.id}`); return 0; }
  log(`claimed ${pick.job.id} (#${pick.job.prs?.join(' #') ?? ''}) epoch ${lease.epoch}${pick.mode === 'spec' ? `, SPECULATIVELY on top of ${pick.prefix.id}` : ''}`);
  busPublish({ phase: 'claimed', job: pick.job.id, epoch: lease.epoch, mode: pick.mode });
  const tok = readObj(`land/${pick.job.id}.json`);
  if (tok && tok.body.epoch !== lease.epoch) { recover(pick.job, lease, tok.body); return 0; }
  if ((pick.job.kind ?? 'train') === 'shard') {
    const { runShardJob } = await import('../vitest-shard.mjs');
    await runShardJob(pick.job, lease, { renew: () => renew(pick.job.id, lease.epoch), done: (rec) => writeDone(pick.job, lease, rec), release: (why) => releaseLease(pick.job.id, lease.epoch, { why }) });
    return 0;
  }
  if (pick.mode === 'spec') await runSpec(pick.job, lease, pick.prefix);
  else {
    let pairwise = false;
    if (parallelBisectOn() && pick.job.prs.length > 1) { try { pairwise = liveMachines().filter((m) => m.ready).length >= 2; } catch { pairwise = false; } }
    await runNormal(pick.job, lease, { pairwise });
  }
  return 0;
}

function status() {
  if (!poolOn()) log('off (OPENWOP_GATE_POOL=on enables it); reading anyway');
  const s = snapshot();
  const jobs = [...s.jobs.values()].map((o) => o.body).sort((a, b) => (a.id < b.id ? -1 : 1));
  console.log(`gate pool gs://${BUCKET}/${PREFIX}/ — ${jobs.length} job(s)`);
  for (const j of jobs) {
    const l = leaseOf(s, j.id);
    console.log(`  ${j.id}  ${(j.kind ?? 'train').padEnd(5)} #${(j.prs ?? []).join(' #')}  ${stateOf(s, j.id)}${l ? ` (epoch ${l.epoch}${l.mode === 'spec' ? `, spec on ${l.prefix}` : ''})` : ''}${j.parent ? ` [${j.side} of ${j.parent}]` : ''}`);
  }
  for (const m of liveMachines()) console.log(`  machine ${m.host}: ${m.ready ? 'ready' : `not ready (${(m.problems ?? []).join('; ')})`} node ${m.toolchain?.node ?? '?'} at ${m.at}`);
}

function parseOpts(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    if (a.includes('=')) { const k = a.slice(2, a.indexOf('=')); o[k] = a.slice(a.indexOf('=') + 1); } else o[a.slice(2)] = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
  }
  return o;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const o = parseOpts(rest);
  try {
    switch (cmd) {
      case 'enqueue': if (!poolOn()) { log('off; nothing queued'); return 0; } enqueue(o); return 0;
      case 'status': status(); return 0;
      case 'preflight': { const p = preflight(); console.log(p.ok ? 'gate-pool: preflight green' : `gate-pool: preflight RED: ${p.problems.join('; ')}`); return p.ok ? 0 : 1; }
      case 'worker': return await worker(o);
      case 'land-token': {
        // FAILS CLOSED: anything but a token we hold refuses the landing.
        if (!o.job || !o.epoch || !o.tree) { log('land-token needs --job, --epoch and --tree'); return 1; }
        const t = landToken(o.job, Number(o.epoch), o.tree);
        log(t.ok ? `land token for ${o.job} is ours (epoch ${o.epoch})${t.again ? ', again' : ''}` : `REFUSING to land: ${t.why}`);
        return t.ok ? 0 : 1;
      }
      default:
        console.log('usage: gate-pool.mjs enqueue --prs 1,2 | status | worker [--once] [--kinds shard,train] | preflight | land-token --job J --epoch E --tree T');
        return cmd ? 2 : 0;
    }
  } catch (e) {
    log(`${cmd}: ${e instanceof Unavailable ? 'bucket unavailable' : 'error'} (${e.message})`);
    return cmd === 'land-token' ? 1 : e instanceof Unavailable ? 0 : 1;
  }
}

// Entry check through realpaths: /var vs /private/var (macOS) once made this module a silent no-op
// as a script, and the land guard then read its exit 0 as a granted token (found by its own test).
const realOr = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
if (process.argv[1] && realOr(process.argv[1]) === realOr(fileURLToPath(import.meta.url))) {
  main().then((rc) => process.exit(rc));
}
