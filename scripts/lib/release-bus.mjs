#!/usr/bin/env node
/**
 * release-bus.mjs — the cross-machine release bus (ADR 0991).
 *
 * A GCS bucket every machine and cloud session can read, so a gate or a
 * deploy on one machine is visible to the others. ADVISORY, with ONE bounded
 * exception: `acquire` makes a release wait for a live release on the SAME
 * target (user decision 2026-10-27, D9 below). Nothing else may block, refuse
 * or slow a release (AGENTS.md, #4762). Every command:
 *   - finishes within OPENWOP_RELEASE_BUS_TIMEOUT_MS (default 10 s) overall
 *     (`acquire` and `release` get 30 s per try; `release` tries twice, and the wait
 *     of `acquire` is bounded by OPENWOP_DEPLOY_QUEUE_MAX_MIN);
 *   - exits 0, whatever happened: no gcloud, no auth, offline, a hung call or
 *     a bad bucket all print `release-bus: unavailable (…)` and return;
 *   - is a no-op with OPENWOP_RELEASE_BUS=off.
 *
 *   publish '<event-json>'      write events/<ts>-<host>-<rand>.json, create-only
 *   claim --id I --kind gate|deploy|certify [--targets a,b] [--prs 1,2] [--base sha] [--tree sha]
 *         [--expected-min N] [--ttl-min N]       add or replace an `active` entry
 *   acquire --id I --kind deploy|certify --targets a,b [--max-wait-min N] [claim options]
 *                                                claim, but first queue behind any live
 *                                                lease on the SAME target (see TARGETS)
 *   release --id I                               remove an `active` entry
 *   renew --id I [--ttl-min N]                   push a RUNNING entry's lease to now + its TTL
 *                                                (never shortens it, never creates or revives one)
 *   set-production --commit sha --revision rev [--target t]   record what serves
 *   status [--minutes N]                         productions, active entries, recent events
 *   warn-others [--kinds gate,deploy] [--targets a,b]
 *                                                a WARN line per live lease held by ANOTHER host
 *   note --to <name|*> --re <PR-or-slot> [--from <name>] [--] <text…>   post a note to another session
 *   notes [--for <name>] [--minutes N]           read notes (all, or those to <name> or to everyone)
 *   failure-put --repo R --log F [--prs 1,2] [--kind K] [--head sha] [--attach a,b]
 *                                                upload a failure packet (log excerpt + meta);
 *                                                WITHHELD whole if any file looks like a credential
 *   failures [--repo R] [--minutes N]            list recent failure packets
 *   failure-show <id> | failure-fetch <id> [--to dir]   read one (fetch: into ~/.config/openwop/failures)
 *   scan                                   LOCAL: stdin matches a credential shape? (scan ok / scan FAIL)
 *
 * NOTES (user rule 2026-10-27): any session on any machine may post to and read
 * from any other through the bus. A note is an event (`kind: "note"`, `from`,
 * `to`, `re`, `text`); it asks or tells, it never approves (approval comes only
 * from the user in the session that acts) and it never holds anything. It must
 * not carry secrets, DSNs or PII: a note whose text looks like a credential or a
 * connection string is NOT sent, and the refusal says why.
 *
 * `queue.json` is read pinned to its generation (`queue.json#<gen>`) and written
 * with `--if-generation-match=<gen>`; a 412 (someone wrote in between) re-reads
 * and retries until the deadline. An entry whose `leaseUntil` has passed reads
 * as STALE, never as held: a crashed train must not look like a live one.
 *
 * TARGETS (user decision 2026-10-27, ADR 0991 D9): each server a release
 * touches is a target, derived from deploy.env by release-bus.sh, never typed:
 * `run:<project>/<region>/<service>` and `hosting:<firebase-project>/<target>`.
 * Two deploys COLLIDE only when they share a target, and only then does the
 * later one wait (`acquire`). This is the ONE place the bus waits, and it is
 * bounded and fail-open: OPENWOP_DEPLOY_QUEUE_MAX_MIN (default 60) and it
 * proceeds with a WARN; an unavailable bus proceeds; a STALE lease never
 * blocks; OPENWOP_DEPLOY_QUEUE=off skips the wait. Gates carry no target and
 * never wait. A waiter keeps a `waiting` entry with a fixed `queuedAt` and a
 * short lease it renews each poll, and the step from waiting to `running` is
 * decided inside the generation-matched write, so two simultaneous acquirers
 * cannot both go first and the queue is FIFO.
 *
 * UNATTENDED (correction 2026-12-22, five same-target overlaps on 12-21/22):
 * with OPENWOP_DEPLOY_UNATTENDED=1 (deploy-queued.sh, the heartbeat/drain path,
 * and the deploy.sh it starts) `acquire` FAILS CLOSED: an unavailable bus or a
 * wait that reaches its bound prints `release-bus: REFUSED …` and exits 75, the
 * code deploy-queued.sh already reads as "gave up waiting; re-queue next tick".
 * A deploy started by hand keeps the fail-open rule (nothing may block a
 * user-requested deploy), but its acquire now records it as running when it can,
 * and OPENWOP_DEPLOY_QUEUE=off names the live lease it claims over. `acquire` is
 * the only command that can exit non-zero.
 *
 * No dependencies: it shells to `gcloud storage`, which every deploying machine has.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { gcloudStorageSync } from './gcloud-storage.mjs';

const BUCKET = process.env.OPENWOP_RELEASE_BUS_BUCKET || 'openwop-dev-release-queue';
const TIMEOUT_MS = Number(process.env.OPENWOP_RELEASE_BUS_TIMEOUT_MS) || 10_000;
/** `acquire` and `release` get longer. One lease update is three gcloud starts, 4-5 s
 *  at load 16 (measured 2026-12-28), so a busy Mac overran 10 s: its deploy then went
 *  ahead beside another machine's, or left a live lease behind it. */
const LEASE_TIMEOUT_MS = Number(process.env.OPENWOP_RELEASE_BUS_TIMEOUT_MS) || 30_000;
/** Each bus command (and each poll of an `acquire` wait) gets one timeout; the wait itself does not. */
let deadline = Date.now() + TIMEOUT_MS;
const resetDeadline = (ms = TIMEOUT_MS) => { deadline = Date.now() + ms; };
const HOST = (process.env.OPENWOP_RELEASE_BUS_HOST || hostname()).split('.')[0];
const SESSION = process.env.CLAUDE_CODE_SESSION_ID || undefined;
/** Typical durations (minutes); the lease is about twice that. */
const TYPICAL_MIN = { gate: 45, deploy: 16, certify: 10 };

class Unavailable extends Error {}
/** queue.json kept changing under us until the deadline: contended, not down. */
class Contended extends Unavailable {}

const sleepMs = (ms) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const list = (v) => (v === undefined || v === 'true' ? [] : String(v).split(',').map((x) => x.trim()).filter(Boolean));
/** The app's own backend: what a pre-targets `production` key and a pre-targets deploy lease mean. */
const LEGACY_RUN_TARGET = process.env.OPENWOP_RELEASE_BUS_LEGACY_TARGET || 'run:openwop-dev/us-central1/openwop-app-backend';

/**
 * Every call goes through gcloud-storage.mjs, which runs gcloud as the leader
 * of its own process group, kills that whole group on a timeout, and kills
 * whatever is left of the group after a normal exit. A storage copy
 * starts a multiprocessing pool (a resource_tracker and spawn workers), and a
 * kill that reaches only gcloud orphans it: 53 Python processes, ~1.5 GB, the
 * oldest 20 days, on one Mac (measured 2026-12-02).
 *
 * MERGE NOTE 2026-12-11 (#6524 × c5ddfda52a): main had fixed the timeout case
 * here with a perl setpgrp group kill. Orphans kept appearing AFTER that fix
 * (an Air count on 12-11 found 54 orphaned, 4 of them under a day old), from
 * paths it does not cover: a normal exit that leaves the pool behind, and the
 * shell callers that call gcloud directly. The helper covers all of them, so
 * this file uses it instead of a second implementation.
 */
function gcloud(args, { input } = {}) {
  const left = deadline - Date.now();
  if (left <= 0) throw new Unavailable('timed out');
  const r = gcloudStorageSync([...args, '--quiet'], { timeoutMs: left, input });
  if (r.noGcloud) throw new Unavailable('no gcloud');
  if (r.timedOut) throw new Unavailable('timed out');
  if (r.error) throw new Unavailable(r.error.message);
  return { ok: r.status === 0, out: r.stdout, err: r.stderr };
}
const isPrecondition = (err) => /\b412\b|precondition/i.test(err);
const firstLine = (s) => (s.trim().split('\n').find(Boolean) ?? 'error').slice(0, 160);

function withTemp(text, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'release-bus-'));
  try {
    const f = join(dir, 'body.json');
    writeFileSync(f, text);
    return fn(f);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'); // 20261026T193000Z
const base = () => ({ host: HOST, ...(SESSION ? { session: SESSION } : {}) });

// ── events ───────────────────────────────────────────────────────────────────
function publish(event) {
  const body = { ...base(), at: new Date().toISOString(), ...event };
  const name = `events/${stamp()}-${HOST}-${randomBytes(3).toString('hex')}.json`;
  const r = withTemp(`${JSON.stringify(body)}\n`, (f) => gcloud(['cp', f, `gs://${BUCKET}/${name}`, '--if-generation-match=0']));
  if (!r.ok) throw new Unavailable(firstLine(r.err));
  console.log(body.kind === 'note' ? `release-bus: note sent to ${body.to} [${body.re}]` : `release-bus: published ${body.kind ?? 'event'} ${body.phase ?? ''}`.trimEnd());
}

/**
 * The listing prefixes a window needs: one per UTC hour it touches, or one per
 * UTC day when that is fewer calls. Each listing starts gcloud (0.75-1.5 s on a
 * loaded Mac) and the whole command has OPENWOP_RELEASE_BUS_TIMEOUT_MS (10 s),
 * so a 15-hour `notes` read listed by hour (16 calls) could never finish, and a
 * 2-hour `status` timed out under load (measured 2026-12-19). A day holds a few
 * hundred events, so listing one costs the same as listing an hour.
 */
function eventPrefixes(minutes, now) {
  const hours = new Set();
  for (let t = now - minutes * 60_000; t <= now + 3_600_000; t += 3_600_000) hours.add(stamp(new Date(t)).slice(0, 11)); // YYYYMMDDTHH
  const days = new Set([...hours].map((h) => h.slice(0, 8))); // YYYYMMDD
  return [...(days.size < hours.size ? days : hours)].sort();
}

function recentEvents(minutes) {
  const now = Date.now();
  // The bucket keeps 90 days: list only the prefixes the window touches.
  const urls = [];
  for (const p of eventPrefixes(minutes, now)) {
    const r = gcloud(['ls', `gs://${BUCKET}/events/${p}*`]);
    if (r.ok) urls.push(...r.out.split('\n').filter((u) => u.startsWith('gs://')));
  }
  const cutoff = stamp(new Date(now - minutes * 60_000));
  const wanted = urls.filter((u) => u.slice(u.lastIndexOf('/') + 1) >= cutoff).sort().slice(-50);
  if (wanted.length === 0) return [];
  const r = gcloud(['cat', ...wanted]);
  if (!r.ok) throw new Unavailable(firstLine(r.err));
  return r.out.split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}

// ── queue.json (read, modify, write with a generation precondition) ─────────
function readQueue() {
  const d = gcloud(['objects', 'describe', `gs://${BUCKET}/queue.json`, '--format=value(generation)']);
  if (!d.ok) throw new Unavailable(firstLine(d.err));
  const gen = d.out.trim();
  const c = gcloud(['cat', `gs://${BUCKET}/queue.json#${gen}`]);
  if (!c.ok) return null; // replaced between the two calls: retry
  let q;
  try { q = JSON.parse(c.out); } catch { throw new Unavailable('queue.json is not JSON'); }
  if (!Array.isArray(q.active)) q.active = [];
  return { gen, q };
}

function updateQueue(mutate) {
  let saw412 = false;
  try {
    for (let attempt = 1; ; attempt += 1) {
      const cur = readQueue();
      if (cur) {
        const next = mutate(cur.q);
        next.updatedAt = new Date().toISOString();
        const w = withTemp(`${JSON.stringify(next)}\n`, (f) => gcloud(['cp', f, `gs://${BUCKET}/queue.json`, `--if-generation-match=${cur.gen}`]));
        if (w.ok) return attempt;
        if (!isPrecondition(w.err)) throw new Unavailable(firstLine(w.err));
        saw412 = true;
      }
      if (Date.now() >= deadline) throw new Contended('queue.json kept changing (412) until the deadline');
      sleepMs(Math.min(100 + Math.floor(Math.random() * 400), Math.max(0, deadline - Date.now()))); // jitter, so writers spread out
    }
  } catch (err) {
    // The deadline can run out inside the NEXT read rather than at the check
    // above. After a 412 that is still contention, not an unreachable bus.
    if (saw412 && err instanceof Unavailable && !(err instanceof Contended) && err.message === 'timed out') {
      throw new Contended('queue.json kept changing (412) until the deadline');
    }
    throw err;
  }
}

const isLive = (e, now = Date.now()) => typeof e.leaseUntil === 'string' && Date.parse(e.leaseUntil) > now;
// A long-dead entry is noise: drop those a day past their lease when we write.
const keep = (e) => !(typeof e.leaseUntil === 'string' && Date.parse(e.leaseUntil) < Date.now() - 86_400_000);

/** A pre-targets deploy or certify lease (an older checkout) is read as the app's own backend. */
const targetsOf = (e) => (Array.isArray(e.targets) ? e.targets : e.kind === 'deploy' || e.kind === 'certify' ? [LEGACY_RUN_TARGET] : []);
const sharedTarget = (a, b) => targetsOf(a).find((t) => targetsOf(b).includes(t));

function makeEntry(o, now = Date.now()) {
  const kind = o.kind ?? 'gate';
  const typical = Number(o['expected-min']) || TYPICAL_MIN[kind] || 30;
  const ttl = Number(o['ttl-min']) || typical * 2;
  const targets = list(o.targets);
  return {
    id: o.id, ...base(), kind, state: 'running',
    ...(targets.length ? { targets } : {}),
    ...(o.prs ? { prs: String(o.prs).split(',').filter(Boolean).map((p) => (/^\d+$/.test(p) ? Number(p) : p)) } : {}),
    ...(o.base ? { base: o.base } : {}), ...(o.tree ? { tree: o.tree } : {}), ...(o.commit ? { commit: o.commit } : {}),
    startedAt: new Date(now).toISOString(),
    expectedEndAt: new Date(now + typical * 60_000).toISOString(),
    leaseUntil: new Date(now + ttl * 60_000).toISOString(),
    ttlMin: ttl,
  };
}
const without = (q, id) => q.active.filter((e) => e.id !== id && keep(e));

function claim(o) {
  const entry = makeEntry(o);
  const tries = updateQueue((q) => ({ ...q, active: [...without(q, o.id), entry] }));
  console.log(`release-bus: claimed ${entry.kind} ${o.id}${entry.targets ? ` on ${entry.targets.join(',')}` : ''}${tries > 1 ? ` (after ${tries - 1} retr${tries > 2 ? 'ies' : 'y'})` : ''}`);
}

// ── acquire: the per-target deploy queue (ADR 0991 D9) ─────────────────────
/** (queuedAt, id) order; a lease written before queuedAt existed sorts by startedAt. */
const orderKey = (e) => `${e.queuedAt ?? e.startedAt ?? ''}\u0000${e.id ?? ''}`;
/** The live lease that must go before `me`, and the target they share. A RUNNING lease
 *  on a shared target always does; a WAITING one does only when it queued first. */
function blockerFor(q, me, exempt, now = Date.now()) {
  for (const e of q.active) {
    if (e.id === me.id || exempt.has(e.id) || !isLive(e, now)) continue;
    const t = sharedTarget(e, me);
    if (!t) continue;
    if (e.state !== 'waiting' || orderKey(e) < orderKey(me)) return { e, t };
  }
  return null;
}

/** Exit status of an UNATTENDED acquire that refused to deploy (deploy-queued.sh reads 75
 *  as "gave up waiting; the next heartbeat re-queues it"). Every other command exits 0. */
const REFUSED_RC = 75;
let refusedRc = 0;
/** Set by deploy-queued.sh (the heartbeat/drain path) and inherited by its deploy.sh.
 *  A deploy someone started by hand never sets it, and keeps the fail-open rule. */
const unattended = () => process.env.OPENWOP_DEPLOY_UNATTENDED === '1';
function refuse(why) {
  console.log(`release-bus: REFUSED (unattended deploy): ${why}. Not deploying; the next heartbeat re-queues it.`);
  refusedRc = REFUSED_RC;
}

function acquire(o) {
  if (list(o.targets).length === 0) { claim(o); return; }
  if ((process.env.OPENWOP_DEPLOY_QUEUE ?? '').toLowerCase() === 'off') {
    // Skips the wait, but not the record: a live same-target lease is named, and the
    // claim lands as a running lease so the other machine can see this deploy.
    let over = null;
    resetDeadline(LEASE_TIMEOUT_MS);
    updateQueue((q) => {
      const me = makeEntry(o);
      over = blockerFor(q, me, new Set(list(process.env.OPENWOP_RELEASE_BUS_PARENT)));
      return { ...q, active: [...without(q, o.id), me] };
    });
    if (over) console.log(`WARN release-bus: OPENWOP_DEPLOY_QUEUE=off: claiming over ${fmtEntry(over.e)} on ${over.t}. Two releases now share that target.`);
    console.log(`release-bus: claimed ${o.kind ?? 'deploy'} ${o.id} on ${list(o.targets).join(',')} (queue off)`);
    return;
  }
  const maxMin = Number(o['max-wait-min'] ?? process.env.OPENWOP_DEPLOY_QUEUE_MAX_MIN ?? 60);
  const pollMs = Math.max(1, Number(process.env.OPENWOP_DEPLOY_QUEUE_POLL_S) || 30) * 1000;
  // A waiter renews once per poll; its lease outlives two missed polls, so a crashed
  // waiter holds nobody up for longer than that.
  const waitLeaseMs = Math.max(120_000, 3 * pollMs);
  // Exact ids only: deploy.sh exports its own id so the certify it runs does not queue behind it.
  const exempt = new Set(list(process.env.OPENWOP_RELEASE_BUS_PARENT));
  const t0 = Date.now();
  const queuedAt = new Date(t0).toISOString();
  const giveUpAt = t0 + (Number.isFinite(maxMin) ? maxMin : 60) * 60_000;
  // A slow bus is not a down bus. A timeout, or any failure once we have been queued,
  // is retried for this long before the unavailable rule below applies.
  const retrySet = Number(process.env.OPENWOP_DEPLOY_QUEUE_RETRY_S ?? 180);
  const retryMs = (Number.isFinite(retrySet) ? Math.max(0, retrySet) : 180) * 1000;
  let failingSince = 0;
  let said = '';
  for (;;) {
    resetDeadline(LEASE_TIMEOUT_MS);
    let outcome = null;
    try {
      updateQueue((q) => {
        const now = Date.now();
        const me = { ...makeEntry(o, now), queuedAt };
        const b = blockerFor(q, me, exempt, now);
        if (b && now < giveUpAt) {
          outcome = { blocked: b };
          return { ...q, active: [...without(q, o.id), { ...me, state: 'waiting', leaseUntil: new Date(now + waitLeaseMs).toISOString() }] };
        }
        // Unattended, the bounded wait ends in giving up, never in a second release
        // on the same target: take our waiting entry off and write nothing running.
        if (b && unattended()) { outcome = { gaveUp: b }; return { ...q, active: without(q, o.id) }; }
        outcome = { go: true, forced: b };
        return { ...q, active: [...without(q, o.id), me] };
      });
      failingSince = 0;
    } catch (err) {
      if (err instanceof Contended && Date.now() < giveUpAt) {
        failingSince = 0; // a 412 is an answer
        // Busy, not down: a 412 storm is other writers, so it is no reason to stop queueing.
        console.log('release-bus: queue.json is busy (412); still queued, retrying');
        sleepMs(Math.min(pollMs, giveUpAt - Date.now()));
        continue;
      }
      const why = err instanceof Error ? err.message : String(err);
      failingSince ||= Date.now();
      const retryUntil = Math.min(failingSince + retryMs, giveUpAt);
      if ((why === 'timed out' || said) && Date.now() < retryUntil) {
        console.log(`release-bus: no answer (${why}); retrying before this deploy goes on without the queue`);
        sleepMs(Math.min(pollMs, 5000, Math.max(0, retryUntil - Date.now())));
        continue;
      }
      // ADR 0991 D9 correction (2026-12-22): failing open here is what let two machines
      // deploy one target at once. A timeout on ANY poll, mid-wait included, used to
      // proceed with no lease written, so the deploy was invisible to the other machine.
      if (unattended()) { refuse(`the bus is unavailable (${why}), so the same-target queue cannot be checked`); return; }
      console.log(`release-bus: unavailable (${why}); proceeding without the queue`);
      // A hand deploy may proceed (user rule), but should still be SEEN: one more
      // try, on a fresh deadline, to record it as running.
      try { resetDeadline(LEASE_TIMEOUT_MS); claim(o); } catch (e2) { console.log(`release-bus: unavailable (${e2 instanceof Error ? e2.message : String(e2)}); this deploy holds no lease`); }
      return;
    }
    const waited = Math.round((Date.now() - t0) / 60_000);
    if (outcome.gaveUp) {
      refuse(`waited ${waited} min (max ${maxMin}) for ${fmtEntry(outcome.gaveUp.e)} on ${outcome.gaveUp.t}`);
      return;
    }
    if (outcome.go) {
      if (outcome.forced) {
        console.log(`WARN release-bus: waited ${waited} min (max ${maxMin}) for ${fmtEntry(outcome.forced.e)} on ${outcome.forced.t}; PROCEEDING anyway. Two releases now share that target.`);
      }
      // Only a clean turn says so: the caller may then ignore what happened while it queued.
      else if (o['turn-file']) writeFileSync(o['turn-file'], 'turn\n');
      console.log(`release-bus: acquired ${o.kind ?? 'deploy'} ${o.id} on ${list(o.targets).join(',')}${said ? ` after ${waited} min` : ''}`);
      return;
    }
    const msg = `release-bus: queued behind ${fmtEntry(outcome.blocked.e)} on ${outcome.blocked.t}`;
    if (msg !== said) { console.log(msg); said = msg; }
    sleepMs(Math.min(pollMs, Math.max(0, giveUpAt - Date.now())));
  }
}

/** The heartbeat (release-bus.sh) calls this while a train or deploy runs: a train that
 *  rebuilds and re-gates, or bisects, outlives the lease it claimed, and read STALE to
 *  peers mid-gate (train 201, 2026-11-03). A missing or `waiting` entry is left alone, so
 *  a heartbeat racing the EXIT hook's release cannot bring the lease back. */
function renew(o) {
  let said = `release-bus: renew: no running lease ${o.id}; nothing renewed`;
  updateQueue((q) => ({ ...q, active: q.active.map((e) => {
    if (e.id !== o.id || e.state === 'waiting') return e;
    const ttl = Number(o['ttl-min']) || Number(e.ttlMin) || (Date.parse(e.leaseUntil) - Date.parse(e.startedAt)) / 60_000 || 60;
    const until = Math.max(Date.parse(e.leaseUntil) || 0, Date.now() + ttl * 60_000);
    said = `release-bus: renewed ${e.kind} ${o.id} to ${new Date(until).toISOString()}`;
    return { ...e, leaseUntil: new Date(until).toISOString() };
  }) }));
  console.log(said);
}

function release(o) {
  const drop = (q) => ({ ...q, active: q.active.filter((e) => e.id !== o.id && keep(e)) });
  // One retry on a fresh deadline: a release that timed out left a LIVE lease for up
  // to its TTL (2026-12-21: 13:07Z's and 22:20Z's), and every later same-target
  // deploy queued behind a deploy that had already ended.
  try { resetDeadline(LEASE_TIMEOUT_MS); updateQueue(drop); } catch (err) {
    if (!(err instanceof Unavailable)) throw err;
    resetDeadline(LEASE_TIMEOUT_MS); updateQueue(drop);
  }
  console.log(`release-bus: released ${o.id}`);
}

function setProduction(o) {
  const target = o.target && o.target !== 'true' ? o.target : LEGACY_RUN_TARGET;
  const rec = { commit: o.commit, revision: o.revision, at: new Date().toISOString(), host: HOST };
  updateQueue((q) => ({
    ...q,
    productions: { ...(q.productions ?? {}), [target]: rec },
    // Older checkouts read only `production`: keep it for the app's own backend.
    ...(target === LEGACY_RUN_TARGET ? { production: rec } : {}),
  }));
  console.log(`release-bus: production ${target} = ${String(o.commit).slice(0, 9)} ${o.revision ?? ''}`.trimEnd());
}

// ── notes ──────────────────────────────────────────────────────────────────
const MAX_NOTE_CHARS = 2000;
/** Credential and connection-string shapes a note must never carry (not exhaustive: a guard, not a scanner). */
const SECRET_SHAPES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\b(sk|rk|pk)_(live|test)_[A-Za-z0-9]{8,}/, /\bsk-[A-Za-z0-9_-]{20,}/, /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/, /\bgithub_pat_[A-Za-z0-9_]{20,}/, /\bglpat-[A-Za-z0-9_-]{20,}/, /\bnpm_[A-Za-z0-9]{30,}/,
  /\b1\/\/[A-Za-z0-9_-]{20,}/, /\bxox[abposr]-[A-Za-z0-9-]{10,}/, /\bAIza[0-9A-Za-z_-]{30,}/,
  /\bhf_[A-Za-z0-9]{20,}/, /\br8_[A-Za-z0-9]{20,}/, /\bxai-[A-Za-z0-9_-]{20,}/, // Hugging Face, Replicate, xAI
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i, // scheme://user:password@host — a DSN
  /\b[a-z][a-z0-9+.-]*:\/\/[A-Za-z0-9._~%+-]{16,}@/i, // scheme://<token>@host — userinfo that is the credential itself
  /\b(?:set-)?cookie\s*:\s*[^\s;=]{1,64}=[^\s;]{8,}/i, // Cookie:/Set-Cookie: name=value
];
const noteFrom = (o) => `${o.from || process.env.NOTE_FROM || process.env.USER || 'session'}@${HOST}`;

function note(o, words) {
  const text = words.join(' ').trim();
  const printable = clean(text);
  if (!o.to || !o.re || !text) { console.log('release-bus: note needs --to <name|*> --re <PR-or-slot> and a text'); return; }
  if (printable.length > MAX_NOTE_CHARS) { console.log(`release-bus: note NOT sent — longer than ${MAX_NOTE_CHARS} characters; link the PR instead`); return; }
  // The packet scan guards notes too (review-lane on #6727): a note quoting a FAIL line
  // carries whatever the log carried. Scan the RAW text AND the escape-cleaned one —
  // a token split by a terminal escape (ya29.\e[K…) is whole again once cleaned, which
  // is how every reader's terminal renders it — and the cleaned text is what publishes,
  // so the scan always covers exactly what the bus carries.
  if (secretShapeIn(text) || secretShapeIn(printable)) { console.log('release-bus: note NOT sent — it looks like it carries a credential or a connection string (no secrets, DSNs or PII on the bus)'); return; }
  publish({ kind: 'note', from: noteFrom(o), to: o.to, re: o.re, text: printable });
}

/** A note is for <name> when it is to everyone, to <name> with or without an @host, or to a role
 *  (`release-manager@<host>`) <name> holds on THIS machine (ADR 0991 D10). */
// THE address rule: release-bus-listen.mjs imports it from here, so there is one copy. It lives in
// this file (not a shared module) because adopter repos port release-bus.mjs alone.
export const ROLES = new Set(['release-manager']);
/** Is note `n` for any of `names` (a reader on `host`)? A role is host-scoped; a name is not. */
export function noteForAt(n, names, host) {
  const to = String(n?.to ?? '');
  if (to === '*') return true;
  const [toName, toHost] = to.split('@');
  return names.some((x) => {
    const want = String(x).trim().split('@')[0];
    return ROLES.has(toName) ? want === toName && (!toHost || toHost === host) : want === toName;
  });
}
const noteFor = (n, name) => noteForAt(n, String(name).split(','), HOST);
const fmtNote = (n) => `${n.at ?? '?'} ${n.from ?? n.host ?? '?'} -> ${n.to ?? '*'} [${n.re ?? ''}] ${String(n.text ?? '').replace(/\s+/g, ' ').slice(0, 300)}`;

// ── failure packets (ADR 0991 amendment, 2026-12-10) ──────────────────────
// A red train or a failed deploy is reported by launchd scripts with no agent
// session, but its note could only name a LOCAL log path no other machine can
// open. A packet puts the evidence itself on the bus:
//   failures/<repo>/<UTC>-<host>-<kind>-<pr>/meta.json   who, what, which log
//   failures/<repo>/<UTC>-<host>-<kind>-<pr>/log.txt     the failure blocks + the tail
//   failures/<repo>/<UTC>-<host>-<kind>-<pr>/<attachment> e.g. Tracegate's red list
// Text only, and NEVER redact-and-upload (review-lane block on #6727, 2026-12-10):
// a gate log is up to a megabyte, not a 2,000-character note, so a pattern list
// will miss some credential. Any file that matches PACKET_SECRET_SHAPES withholds
// the WHOLE packet; the caller still sends its plain note. False positives cost a
// packet, never a secret.
const PACKET_MAX_BYTES = 1024 * 1024;
const FAIL_LINE = /FAIL |✗|AssertionError|Error:|ERR!|error TS\d+|check-[a-z-]+:|Could not resolve|^not ok |exit(ed)? (code |status )?[1-9]/;
const STEP_LINE = /^\s*▶ /;
// Every terminal escape, ECMA-48 shape: OSC first (it runs to BEL/ST), then CSI,
// then the generic ESC + intermediates (0x20-0x2F) + final (0x30-0x7E), then any other control character but tab/newline. The generic
// is what catches the non-CSI forms a token can hide behind (review-lane on #6727,
// round 4): charset designates like \e(B (tput sgr0 emits \e(B\e[m), and single-byte
// Fs like \e7 \e8 \e= \e> — ya2\e79. renders as ya29. on every terminal.
const ESCAPES = /\x1b(?:[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[ -/]*[0-~])/g;
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g;
// Unicode invisible characters too (review-lane on #6727, round 5): C1 controls
// (U+0080–U+009F) and format characters (Cf — U+00AD soft hyphen, U+200B zero-width
// space, ZWNJ/ZWJ, bidi marks and isolates, word joiner, BOM). A token split by one
// matches nothing in the raw bytes and reassembles on every display.
const UNI = /[\u0080-\u009f\u00ad\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g;
const clean = (s) => s.replace(ESCAPES, '').replace(UNI, '').replace(CONTROL, '');
const safeSeg = (s) => String(s ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'x';

/** The note guard plus the shapes a long log carries. Each entry is [name, regex]. */
const PACKET_SECRET_SHAPES = [
  ...SECRET_SHAPES.map((re, i) => [`note-shape-${i}`, re]),
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/],
  ['google-oauth', /\bya29\.[A-Za-z0-9_-]{10,}/],
  ['stripe-webhook', /\bwhsec_[A-Za-z0-9]{10,}/],
  ['bearer-or-basic', /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/i],
  ['dsn-password', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:[^\s/@]+@/i],
  ['slack-webhook', /\bhooks\.slack\.com\/(services|workflows|triggers)\/[A-Za-z0-9_/-]{10,}/i],
  // Any case, any separator: PGPASSWORD=, password: '…', client_secret=, ?access_token=,
  // {"token":"…"}, x-api-key:, DB_PASS=, OPENWOP_PII_HASH_KEY=, STRIPE_API_KEY=\"…\" (JSON-escaped quotes).
  // A count, a boolean or a placeholder (tokens: 128000, password: undefined) is not a secret.
  ['env-secret', /(^|[^A-Za-z0-9])[A-Za-z0-9_.-]*(secret|token|passw(or)?d|pass|pwd|private[_-]?key|api[_-]?key|access[_-]?key|(encryption|signing|hash|hmac|master)[_-]?key|credentials?)[A-Za-z0-9_.-]*\\?["']?\s*[=:]\s*\\?["']?(?!(\d+|undefined|null|true|false|none|\*+|x+|<[^>\s]*>|\[[A-Z_]+\])([\s'"\\,;&}]|$))[^\s'"\\,;&}]{6,}/i],
  ['key-material', /(^|\s)(?=[A-Za-z0-9+/]*[+/])[A-Za-z0-9+/]{60,}={0,2}(?=\s|$)/m],
];
/** The first credential shape a text matches, or null. */
const secretShapeIn = (text) => PACKET_SECRET_SHAPES.find(([, re]) => re.test(text))?.[0] ?? null;

/** `scan` — a LOCAL credential check for shell callers (never touches the bucket): stdin
 *  is scanned raw AND escape-cleaned, before the caller truncates or quotes it (a token
 *  cut in half by `cut -c` matches nothing, so scanning after truncating is no guard).
 *  Prints `scan ok` or `scan FAIL (<shape>)`; the caller greps, because every bus command
 *  exits 0. */
function scan() {
  let input = '';
  try { input = readFileSync(0, 'utf8'); } catch { /* no stdin */ }
  const hit = secretShapeIn(input) || secretShapeIn(clean(input));
  console.log(hit ? `release-bus: scan FAIL (${hit})` : 'release-bus: scan ok');
}

/** Cap on whole LINES (never split one, so a scan sees every line whole), keeping the end. */
function capLines(text, maxBytes = PACKET_MAX_BYTES) {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const lines = text.split('\n');
  let size = 0;
  let i = lines.length;
  while (i > 0 && size + Buffer.byteLength(lines[i - 1]) + 1 <= maxBytes) { i -= 1; size += Buffer.byteLength(lines[i]) + 1; }
  return `… (truncated: the first ${i} lines dropped to fit ${maxBytes} bytes)\n${lines.slice(i).join('\n')}`;
}

/** The lines an owner needs: each failure line with context, then the tail; capped on lines. */
function excerptLog(raw, { context = 15, tail = 300 } = {}) {
  const lines = clean(raw).split('\n');
  const keep = new Set();
  lines.forEach((l, i) => { if (FAIL_LINE.test(l) && !/^\s*✓/.test(l)) for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j += 1) keep.add(j); });
  for (let j = Math.max(0, lines.length - tail); j < lines.length; j += 1) keep.add(j);
  let out = '';
  let prev = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (prev >= 0 && i !== prev + 1) out += `… (${i - prev - 1} lines omitted)\n`;
    out += `${lines[i]}\n`;
    prev = i;
  }
  return capLines(out);
}

/** The gate step ("▶ …" header) the first failure line sits under, if any. */
function failingStep(raw) {
  let step = null;
  for (const l of clean(raw).split('\n')) {
    if (STEP_LINE.test(l)) step = l.replace(STEP_LINE, '').replace(/\s*\[\+\d+s\]\s*$/, '').trim().slice(0, 160);
    else if (FAIL_LINE.test(l) && !/^\s*✓/.test(l)) return step;
  }
  return null;
}

/** Each object gets its own TIMEOUT_MS window: a packet is a few files, each bounded. */
function putText(object, text) {
  resetDeadline();
  const r = withTemp(text, (f) => gcloud(['cp', f, `gs://${BUCKET}/${object}`, '--if-generation-match=0']));
  if (!r.ok) throw new Unavailable(firstLine(r.err));
}

function failurePut(o) {
  const repo = safeSeg(o.repo);
  const prs = list(String(o.prs ?? '').replace(/\s+/g, ','));
  const kind = safeSeg(o.kind || 'red');
  if (!o.repo || !o.log || o.log === 'true') { console.log('release-bus: failure-put needs --repo and --log <file>'); return; }
  let raw;
  try { raw = readFileSync(o.log, 'utf8'); } catch { console.log(`release-bus: failure-put: cannot read ${o.log}`); return; }
  const id = `${repo}/${stamp()}-${HOST}-${kind}-${safeSeg(prs[0] ?? 'none')}`;
  const prefix = `failures/${id}`;
  // Build every file first and scan it AS IT WOULD BE UPLOADED; upload nothing on a match.
  const files = [['log.txt', excerptLog(raw)]];
  for (const a of list(o.attach)) {
    let body;
    try { body = readFileSync(a, 'utf8'); } catch { continue; }
    files.push([safeSeg(basename(a)), capLines(clean(body))]);
  }
  const step = failingStep(raw);
  const meta = { ...base(), at: new Date().toISOString(), repo: o.repo, kind, prs, ...(o.head && o.head !== 'true' ? { head: o.head } : {}),
    ...(step ? { step } : {}), sourceLog: basename(o.log), sourceLines: raw.split('\n').length, files: files.map(([n]) => n) };
  files.push(['meta.json', `${JSON.stringify(meta, null, 2)}\n`]);
  for (const [name, text] of files) {
    const shape = secretShapeIn(text);
    if (shape) { console.log(`release-bus: failure packet WITHHELD — ${name} looks like it carries a credential (${shape}); nothing uploaded`); return; }
  }
  for (const [name, text] of files) putText(`${prefix}/${name}`, text);
  console.log(`release-bus: failure packet ${id} gs://${BUCKET}/${prefix}/`);
}

function failures(o) {
  const minutes = Number(o.minutes) || 24 * 60;
  const r = gcloud(['ls', `gs://${BUCKET}/failures/${o.repo && o.repo !== 'true' ? `${safeSeg(o.repo)}/` : ''}**`]);
  if (!r.ok) { if (/matched no objects|not found|404/i.test(r.err)) { console.log('release-bus: 0 failure packet(s)'); return; } throw new Unavailable(firstLine(r.err)); }
  const cutoff = stamp(new Date(Date.now() - minutes * 60_000));
  const ids = r.out.split('\n').filter((u) => u.endsWith('/meta.json'))
    .map((u) => u.slice(u.indexOf('/failures/') + '/failures/'.length, -'/meta.json'.length))
    .filter((id) => (id.split('/')[1] ?? '') >= cutoff).sort();
  console.log(`release-bus: ${ids.length} failure packet(s), last ${minutes} min`);
  for (const id of ids.slice(-50)) console.log(`  ${id}`);
}

function failureFiles(id) {
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(id) || id.includes('..')) throw new Unavailable(`not a packet id: ${id}`);
  const r = gcloud(['ls', `gs://${BUCKET}/failures/${id}/*`]);
  if (!r.ok) throw new Unavailable(firstLine(r.err));
  return r.out.split('\n').filter((u) => u.startsWith('gs://'));
}

function failureShow(o, words) {
  const id = words[0];
  if (!id) { console.log('release-bus: failure-show needs a packet id (see `failures`)'); return; }
  for (const u of failureFiles(id)) {
    resetDeadline();
    const c = gcloud(['cat', u]);
    if (!c.ok) throw new Unavailable(firstLine(c.err));
    console.log(`── ${u.slice(u.lastIndexOf('/') + 1)}\n${clean(c.out)}`);
  }
}

function failureFetch(o, words) {
  const id = words[0];
  if (!id) { console.log('release-bus: failure-fetch needs a packet id (see `failures`)'); return; }
  const dest = join(o.to && o.to !== 'true' ? o.to : join(process.env.HOME ?? tmpdir(), '.config/openwop/failures'), id);
  mkdirSync(dest, { recursive: true });
  for (const u of failureFiles(id)) {
    resetDeadline();
    const c = gcloud(['cat', u]);
    if (!c.ok) throw new Unavailable(firstLine(c.err));
    writeFileSync(join(dest, u.slice(u.lastIndexOf('/') + 1)), c.out);
  }
  console.log(`release-bus: fetched ${id} into ${dest}`);
}

function notes(o) {
  const minutes = Number(o.minutes) || 120;
  const all = recentEvents(minutes).filter((e) => e.kind === 'note');
  const mine = o.for ? all.filter((n) => noteFor(n, o.for)) : all;
  console.log(`release-bus: ${mine.length} note(s), last ${minutes} min${o.for ? ` for ${o.for}` : ''}`);
  for (const n of mine) console.log(`  ${fmtNote(n)}`);
}

const fmtEntry = (e) => `${isLive(e) ? 'LIVE ' : 'STALE'} ${e.state === 'waiting' ? 'waiting ' : ''}${e.kind ?? '?'} ${e.host ?? '?'}${e.targets ? ` [${e.targets.join(',')}]` : ''}${e.prs ? ` #${e.prs.join(' #')}` : ''}${e.commit ? ` ${String(e.commit).slice(0, 9)}` : ''} since ${e.startedAt ?? '?'} (lease to ${e.leaseUntil ?? '?'})`;

function status(o) {
  const cur = readQueue();
  if (!cur) throw new Unavailable('queue.json changed while reading');
  const { q } = cur;
  console.log(`release-bus: gs://${BUCKET}  production ${q.production?.commit ? String(q.production.commit).slice(0, 9) : '?'} ${q.production?.revision ?? ''}`.trimEnd());
  const prods = { ...(q.productions ?? {}) };
  if (q.production?.commit && !prods[LEGACY_RUN_TARGET]) prods[LEGACY_RUN_TARGET] = q.production;
  const targets = new Set([...Object.keys(prods), ...q.active.flatMap(targetsOf)]);
  for (const t of [...targets].sort()) {
    const p = prods[t];
    const live = q.active.filter((e) => isLive(e) && targetsOf(e).includes(t));
    console.log(`  target ${t}: production ${p?.commit ? `${String(p.commit).slice(0, 9)} ${p.revision ?? ''}`.trimEnd() : '?'}; ${live.length ? `live: ${live.map((e) => `${e.state === 'waiting' ? 'waiting ' : ''}${e.kind} ${e.host}`).join(', ')}` : 'idle'}`);
  }
  if (q.active.length === 0) console.log('  active: none');
  for (const e of q.active) console.log(`  ${fmtEntry(e)}`);
  const minutes = Number(o.minutes) || 60;
  const evs = recentEvents(minutes);
  console.log(`  events, last ${minutes} min: ${evs.length}`);
  for (const e of evs) {
    if (e.kind === 'note') { console.log(`    note ${fmtNote(e)}`); continue; }
    console.log(`    ${e.at ?? '?'} ${e.host ?? '?'} ${e.kind ?? '?'} ${e.phase ?? ''}${e.prs ? ` #${[].concat(e.prs).join(' #')}` : ''}${e.result ? ` ${e.result}` : ''}`);
  }
}

function warnOthers(o) {
  const kinds = new Set(String(o.kinds ?? 'gate,deploy').split(','));
  const cur = readQueue();
  if (!cur) return;
  const mine = list(o.targets);
  const others = cur.q.active.filter((e) => e.host !== HOST && kinds.has(e.kind) && isLive(e));
  for (const e of others) {
    const theirs = targetsOf(e);
    // With --targets, a release on ANOTHER server is not ours to worry about (D9).
    if (mine.length && theirs.length && !theirs.some((t) => mine.includes(t))) {
      console.log(`INFO release-bus: another machine is releasing to a different target — ${fmtEntry(e)}.`);
      continue;
    }
    console.log(`WARN release-bus: another machine holds a live lease — ${fmtEntry(e)}. Advisory only; not waiting.`);
  }
}

function parseOpts(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') break;
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) o[a.slice(2, eq)] = a.slice(eq + 1);
    else o[a.slice(2)] = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
  }
  return o;
}

/** The words after the options: `note --to x --re 1 hello world` → ['hello', 'world'].
 *  Everything after a bare `--` is text, even if it starts with dashes. */
function positional(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') { out.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) { if (!a.includes('=') && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) i += 1; continue; }
    out.push(a);
  }
  return out;
}

/** listen / wait / who (ADR 0991 D10): long-running and async, so they leave the sync path. */
async function mainAsync(cmd, o) {
  try {
    // Loaded only here, so the rest of the bus still works from a lone copy of this file.
    const { listen, wait, who } = await import('./release-bus-listen.mjs');
    if (cmd === 'listen') return await listen({ bucket: BUCKET, host: HOST });
    if (cmd === 'who') return await who({ bucket: BUCKET });
    const names = list(o.for);
    if (!names.length) { console.log('release-bus: wait needs --for <name>[,release-manager,…]'); return; }
    await wait({ bucket: BUCKET, host: HOST, names, session: SESSION, minutesBack: Number(o.minutes) || 0, maxHours: Number(o['max-hours']) || 0 });
  } catch (err) {
    console.log(`release-bus: unavailable (${err instanceof Error ? err.message : String(err)})`);
  }
}

function main() {
  if ((process.env.OPENWOP_RELEASE_BUS ?? '').toLowerCase() === 'off') return;
  const [cmd, ...rest] = process.argv.slice(2);
  const o = parseOpts(rest);
  if (cmd === 'listen' || cmd === 'wait' || cmd === 'who') { mainAsync(cmd, o).finally(() => { process.exitCode = 0; }); return; }
  try {
    switch (cmd) {
      case 'publish': {
        let ev;
        try { ev = JSON.parse(rest[0] ?? ''); } catch { console.log('release-bus: publish needs one JSON object'); return; }
        publish(ev); return;
      }
      case 'claim': if (!o.id) { console.log('release-bus: claim needs --id'); return; } claim(o); return;
      case 'acquire': if (!o.id) { console.log('release-bus: acquire needs --id'); return; } acquire(o); return;
      case 'release': if (!o.id) { console.log('release-bus: release needs --id'); return; } release(o); return;
      case 'renew': if (!o.id) { console.log('release-bus: renew needs --id'); return; } renew(o); return;
      case 'set-production': if (!o.commit) { console.log('release-bus: set-production needs --commit'); return; } setProduction(o); return;
      case 'status': status(o); return;
      case 'warn-others': warnOthers(o); return;
      case 'note': note(o, positional(rest)); return;
      case 'notes': notes(o); return;
      case 'failure-put': failurePut(o); return;
      case 'failures': failures(o); return;
      case 'failure-show': failureShow(o, positional(rest)); return;
      case 'failure-fetch': failureFetch(o, positional(rest)); return;
      case 'scan': scan(); return;
      default: console.log('usage: release-bus.mjs publish|claim|acquire|release|renew|set-production|status|warn-others|note|notes|failure-put|failures|failure-show|failure-fetch|scan|listen|wait|who'); return;
    }
  } catch (err) {
    console.log(`release-bus: unavailable (${err instanceof Error ? err.message : String(err)})`);
  }
}

// Run only as a command: release-bus-listen.mjs imports the address rule from this file.
import { realpathSync } from 'node:fs';
import { fileURLToPath as toPath } from 'node:url';
const isMain = (() => { try { return realpathSync(process.argv[1] || '') === realpathSync(toPath(import.meta.url)); } catch { return false; } })();
if (isMain) { main(); process.exitCode = refusedRc; }
