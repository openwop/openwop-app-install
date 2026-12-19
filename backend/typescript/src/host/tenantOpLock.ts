/**
 * Per-tenant operation lock (ADR 0837 D3, extracted from the SEED lock).
 *
 * Serializes one kind of operation per tenant across instances: a second caller
 * gets `false` (the wrapper turns that into a 409) instead of racing. Built on
 * the atomic `kvCompareAndSwap` primitive. A lock left by a request the platform
 * killed expires after `ttlMs` and the next caller steals it, so a crash never
 * wedges the tenant.
 *
 * Two corrections over the seed lock this was lifted from (ADR 0837 architect
 * pass A2):
 *   - The held value is a TOKEN (`<ms>:<uuid>`), not a bare timestamp, so two
 *     acquirers in the same millisecond never hold the same value.
 *   - Release is a CAS from THAT token to a `released` sentinel, never a blind
 *     delete. The seed lock's `kvDelete` meant: holder X outlives the TTL, Y
 *     steals it, X's `finally` deletes Y's lock, and Z acquires while Y is still
 *     running. `Storage` has no compare-and-delete, so the sentinel stands in for
 *     "absent"; acquire treats `null` and `released` alike.
 * A holder whose release CAS loses (it was stolen) logs `tenant_op_lock_lost`,
 * the one signal that a TTL was sized below a real run.
 *
 * ADR 1173 — LEASES, a HEARTBEAT and a LOST-LOCK RE-CHECK. A TTL alone cannot
 * stop a holder that paused (GC, a throttled CPU, a network partition) past it:
 * the next caller steals the lock, and the paused holder wakes up and keeps
 * writing.
 *   - The holder's token is renewed every `ttlMs / 3` while `fn` runs, so a live
 *     holder is never stolen from however long it runs.
 *   - Every acquisition gets a GENERATION number, strictly greater than any
 *     earlier holder's (a CAS-incremented counter beside the lock). It is for
 *     logs and diagnosis only.
 *   - Before an irreversible write, the holder calls `assertTenantOpLeaseHeld()`.
 *     It re-reads the lock and throws `TenantOpLockLostError` if the lock is no
 *     longer this holder's, so a holder that lost the lock before the check
 *     stops BEFORE the write instead of logging afterwards. It reads the current
 *     lease through AsyncLocalStorage, so deep code does not need it passed in.
 *
 * THIS IS NOT A FENCING TOKEN (grade-workflows correction). No write compares
 * the generation, and `Storage` has only single-key CAS, so a write to a CRM row
 * cannot be made conditional on the lock key. The check is point-in-time: a
 * holder that passes it and then pauses past the TTL before the write still
 * writes after a new holder took the lock. The heartbeat makes that window
 * short, not zero. The residual race is stated in ADR 1173 and pinned by
 * `adr1173-lock-fencing.test.ts` case 5.
 *
 * > CORRECTED 2026-12-10 (ADR 1223 P2): a lock taken with `{ fenced: true }`
 * > now HAS a fence. Every `DurableCollection` write made under its open lease
 * > runs through `Storage.kvFenced`: one transaction that reads the
 * > `<key>:generation` row (`FOR SHARE` on Postgres) and writes only while the
 * > generation is still this holder's. A new holder cannot start work until its
 * > generation bump has committed, so a stale holder's write is either ordered
 * > before the new holder's reads or refused (`TenantOpLockLostError`). Case 5
 * > now asserts the refusal. The paragraph above still describes an UNFENCED
 * > lock, and writes that do not go through `DurableCollection` (ADR 1223 D3).
 * >
 * > The two callers (ADR 1223 CON-1): the CRM merge (`crm-merge:<tenant>`)
 * > is FENCED. The demo seed (`demo-seed-lock:<tenant>`, `seedLock.ts`) is
 * > deliberately UNFENCED: a stale seed holder can only duplicate demo rows in
 * > a workspace the user asked to fill with demo data, and a fence would turn
 * > each of a seed's thousands of writes into a four-round-trip transaction.
 * > `OPENWOP_TENANT_OP_FENCE=off` (read once per process, one release) turns
 * > every lock back into re-check-only.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { KvWriteMeta, Storage } from '../storage/storage.js';
import { createLogger } from '../observability/logger.js';
import { recordTenantOpLockFenced } from '../observability/metricSeams.js';
import { runUnderWorkerContract } from '../storage/eventEraAdapter.js';

const log = createLogger('host.tenantOpLock');

const RELEASED = 'released';

function heldSinceMs(token: string): number {
  return Number(token.split(':')[0]);
}

/** Claim `key`. Returns the held token, or null when a live holder has it. */
async function acquire(storage: Storage, key: string, ttlMs: number, meta: KvWriteMeta | undefined): Promise<string | null> {
  const nowMs = Date.now();
  const token = `${nowMs}:${randomUUID()}`;
  const fresh = await storage.kvCompareAndSwap(key, null, token, meta);
  if (fresh.swapped) return token;
  const actual = fresh.actual;
  if (actual === null) {
    // Lost a race with a releaser that then vanished — one more insert attempt.
    return (await storage.kvCompareAndSwap(key, null, token, meta)).swapped ? token : null;
  }
  // Free (a released sentinel) or stale (its holder was killed): take it by a CAS
  // on the exact value observed, so a holder that just took it is never stomped.
  const heldMs = heldSinceMs(actual);
  const stale = actual !== RELEASED && Number.isFinite(heldMs) && nowMs - heldMs > ttlMs;
  if (actual !== RELEASED && !stale) return null;
  const taken = await storage.kvCompareAndSwap(key, actual, token, meta);
  if (!taken.swapped) return null;
  if (stale) log.warn('tenant_op_lock_stolen', { key, ageMs: nowMs - heldMs });
  return token;
}

/** The holder id inside a token (`<ms>:<uuid>`): the part a renew keeps. */
function holderIdOf(token: string): string {
  return token.slice(token.indexOf(':') + 1);
}

/** ADR 1223 — the row holding `key`'s generation: the fence a fenced lease's
 *  writes are conditional on. */
export function tenantOpGenerationKey(key: string): string {
  return `${key}:generation`;
}

/** ADR 1223 N1 (2026-12-10) — the generation number in a generation row. The
 *  row holds `<n>:<holderId>`; a row written before N1 holds a bare `<n>`. */
export function generationNumberOf(raw: string | null): number {
  if (raw === null) return 0;
  const n = Number(raw.split(':')[0]);
  return Number.isFinite(n) ? n : 0;
}

/** ADR 1173 — the next generation number for `key`. Strictly increasing across
 *  every acquisition, on every instance (a CAS loop on a counter beside the
 *  lock). ADR 1223: for a fenced lock the ROW VALUE is the fence — a fenced
 *  write compares it inside its own transaction (`Storage.kvFenced`).
 *
 *  ADR 1223 N1 (2026-12-10): the row is `<n>:<holderId>`, not `<n>`. Tenant
 *  teardown deletes the row, and the next holder then restarts at 1; with a bare
 *  number a holder paused since before the teardown that also held generation 1
 *  would match it. The holder id (a fresh uuid per acquisition) makes the fence
 *  value unique per holder, so it never can. Returns the number and the value. */
async function nextGeneration(storage: Storage, key: string, meta: KvWriteMeta | undefined, holderId: string): Promise<{ n: number; value: string }> {
  const counterKey = tenantOpGenerationKey(key);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const cur = await storage.kvGet(counterKey);
    const n = generationNumberOf(cur) + 1;
    const value = `${n}:${holderId}`;
    if ((await storage.kvCompareAndSwap(counterKey, cur, value, meta)).swapped) return { n, value };
  }
  throw new Error(`tenantOpLock: could not advance the generation for ${key}`);
}

/** Renew a held token in place: same holder (uuid), fresh timestamp. Returns the
 *  new token, or null when the lock is no longer this holder's. */
async function renew(storage: Storage, key: string, token: string, meta: KvWriteMeta | undefined): Promise<string | null> {
  const next = `${Date.now()}:${holderIdOf(token)}`;
  if (next === token) return token;
  return (await storage.kvCompareAndSwap(key, token, next, meta)).swapped ? next : null;
}

/** ADR 1173 — thrown when a holder finds, before a write, that its lock was taken. */
export class TenantOpLockLostError extends Error {
  constructor(readonly key: string, readonly step: string, readonly generation: number) {
    super(`The ${key} lock was taken by another holder before "${step}"; stopping before the write.`);
    this.name = 'TenantOpLockLostError';
  }
}

/** What `fn` holds while it runs. */
export interface TenantOpLease {
  readonly key: string;
  /** Strictly greater than every earlier holder's generation for this key.
   *  For a FENCED lease it is the fence every feature-store write compares
   *  (ADR 1223); for an unfenced one it is diagnostic only. */
  readonly generation: number;
  /** ADR 1223 — the exact value this holder wrote to the generation row
   *  (`<generation>:<holderId>`, N1): what a fenced write compares. */
  readonly fenceValue: string;
  /** ADR 1223 D3 — the lock was taken `{ fenced: true }` and the fence is not
   *  switched off (`OPENWOP_TENANT_OP_FENCE=off`). */
  readonly fenced: boolean;
  /** ADR 1223 D3 — true until `withTenantOpLock` releases. A write made after
   *  release (detached work the locked function started and did not await) is
   *  not part of the operation and is not fenced. */
  readonly open: boolean;
  /** True while the lock is still this holder's. */
  stillHeld(): Promise<boolean>;
  /** Throw `TenantOpLockLostError` unless the lock is still this holder's. Call
   *  it immediately before an irreversible write. A point-in-time re-check: a
   *  pause between it and the write is not covered (see the file doc). */
  assertHeld(step: string): Promise<void>;
}

const currentLease = new AsyncLocalStorage<TenantOpLease>();

/** The lease the current async context holds, if any. */
export function currentTenantOpLease(): TenantOpLease | undefined {
  return currentLease.getStore();
}

/** Before an irreversible write: throw if the enclosing `withTenantOpLock` has
 *  lost its lock. A no-op outside any lock (a caller that is not locked has
 *  nothing to re-check). */
export async function assertTenantOpLeaseHeld(step: string): Promise<void> {
  await currentLease.getStore()?.assertHeld(step);
}

// ── ADR 1223 — the fence switch, the refusal signal ───────────────────────────

let fenceFlag: boolean | null = null;

/** ADR 1223 D6 — `OPENWOP_TENANT_OP_FENCE=off` restores re-check-only locks for
 *  one release. Read once per process. */
export function tenantOpFenceEnabled(): boolean {
  if (fenceFlag === null) fenceFlag = (process.env.OPENWOP_TENANT_OP_FENCE ?? '').trim().toLowerCase() !== 'off';
  return fenceFlag;
}

/** Test-only: forget the cached fence switch (it is read once per process). */
export function __resetTenantOpFenceFlag(): void {
  fenceFlag = null;
}

let fencedRefusals = 0;
let unsupportedLogged = false;

/** ADR 1223 D4 — the lock family of a key, the metric's only label: the part
 *  before the first `:` (`crm-merge`), never the tenant. */
function lockFamilyOf(key: string): string {
  const i = key.indexOf(':');
  return i > 0 ? key.slice(0, i) : key;
}

/** ADR 1223 D4 — a stale holder's write was refused by the fence. Logs
 *  `tenant_op_lock_fenced` (key, namespace, generation; no row id), counts
 *  `openwop.tenant_op_lock.fenced`, and returns the error the write throws. */
export function tenantOpLockFenced(lease: TenantOpLease, namespace: string): TenantOpLockLostError {
  fencedRefusals += 1;
  log.warn('tenant_op_lock_fenced', { key: lease.key, namespace, generation: lease.generation });
  recordTenantOpLockFenced(lockFamilyOf(lease.key));
  return new TenantOpLockLostError(lease.key, `write:${namespace}`, lease.generation);
}

/** ADR 1223 D2 — a fenced lease met a backend without `kvFenced`: the write
 *  runs unfenced (the re-check stays), logged once per process. */
export function tenantOpLockFenceUnsupported(lease: TenantOpLease): void {
  if (unsupportedLogged) return;
  unsupportedLogged = true;
  log.warn('tenant_op_lock_fence_unsupported', { key: lease.key });
}

/** ADR 1223 D4 — fenced refusals in this process (Data Health, P5). */
export function tenantOpFenceStats(): { refused: number } {
  return { refused: fencedRefusals };
}

/** Test-only: zero the per-process refusal count and the once-only log. */
export function __resetTenantOpFenceStats(): void {
  fencedRefusals = 0;
  unsupportedLogged = false;
}

async function release(storage: Storage, key: string, token: string, meta: KvWriteMeta | undefined): Promise<void> {
  try {
    const out = await storage.kvCompareAndSwap(key, token, RELEASED, meta);
    if (!out.swapped) log.warn('tenant_op_lock_lost', { key });
  } catch (err) {
    log.warn('tenant_op_lock_release_failed', { key, error: err instanceof Error ? err.message : String(err) });
  }
}

/** ADR 1223 D3/D5 — how a lock is taken. */
export interface TenantOpLockOptions {
  /** Fence every `DurableCollection` write made under the lease (ADR 1223). */
  fenced?: boolean;
  /** The lock's tenant. The lock and generation rows are then stamped
   *  `ns: 'tenant-op-lock'` + `tenant_id` (ADR 1180 columns), so a fenced read
   *  under row-level security sees the generation row (an unstamped row is
   *  host-only there, and a missing fence row is refused). Existing rows are
   *  stamped on their next acquisition. Tenant teardown removes them through
   *  the `tenant-op-lock` purge hook (`tenantOpLockPurge.ts`), not the stamp. */
  tenantId?: string;
}

/** ADR 1223 D5 — the `ns` the lock and generation rows are stamped with. */
export const TENANT_OP_LOCK_NS = 'tenant-op-lock';

/**
 * Run `fn` holding `key`. Returns `{ held: false }` without running `fn` when a
 * live holder has the lock; the caller decides the refusal (a typed 409). The
 * lock is released once `fn` settles or throws.
 */
export async function withTenantOpLock<T>(
  storage: Storage,
  key: string,
  ttlMs: number,
  fn: (lease: TenantOpLease) => Promise<T>,
  opts: TenantOpLockOptions = {},
): Promise<{ held: true; value: T } | { held: false }> {
  const meta: KvWriteMeta | undefined = opts.tenantId ? { ns: TENANT_OP_LOCK_NS, tenantId: opts.tenantId } : undefined;
  const acquired = await acquire(storage, key, ttlMs, meta);
  if (acquired === null) return { held: false };
  let token: string | null = acquired;
  let renewing: Promise<void> | null = null;
  const holderId = holderIdOf(acquired);
  let generation = 0;
  let fenceValue = '';
  try {
    ({ n: generation, value: fenceValue } = await nextGeneration(storage, key, meta, holderId));
  } catch (err) {
    await release(storage, key, acquired, meta);
    throw err;
  }
  let open = true;
  const lease: TenantOpLease = {
    key,
    generation,
    fenceValue,
    fenced: opts.fenced === true && tenantOpFenceEnabled(),
    get open() { return open; },
    // STO-3 — compare the holder id, never the full token. A heartbeat renew
    // rotates the timestamp half, and one can START after this check began: its
    // CAS lands while our kvGet is in flight, so the stored token is already the
    // renewed one while `token` is still the old. Awaiting `renewing` first did
    // not cover that interleaving and reported a false "lost", aborting a CRM
    // merge partway. The holder id is the part a renew keeps and a thief's
    // token never carries (each acquire mints a fresh uuid).
    async stillHeld() {
      if (token === null) return false;
      const stored = await storage.kvGet(key);
      return stored !== null && stored !== RELEASED && holderIdOf(stored) === holderId;
    },
    async assertHeld(step) {
      if (!(await lease.stillHeld())) {
        log.warn('tenant_op_lock_lost_before_write', { key, step, generation });
        throw new TenantOpLockLostError(key, step, generation);
      }
    },
  };
  // The heartbeat: renew a third of the way through each TTL. A renew that
  // finds the lock gone stops renewing; `assertHeld` then fails at the next write.
  const beat = setInterval(() => {
    if (renewing || token === null) return;
    const held = token;
    // ADR 0650: an interval tick enters storage under the named worker contract.
    // ADR 1189 grade fix TXC-1: with its own job name (never `worker:index`).
    renewing = runUnderWorkerContract(() => renew(storage, key, held, meta), { job: 'tenant-op-lock-renew' })
      .then((next) => { if (token === held) token = next; if (next === null) log.warn('tenant_op_lock_renew_lost', { key, generation }); })
      .catch((err) => { log.warn('tenant_op_lock_renew_failed', { key, error: err instanceof Error ? err.message : String(err) }); })
      .finally(() => { renewing = null; });
  }, Math.max(50, Math.floor(ttlMs / 3)));
  beat.unref?.();
  try {
    return { held: true, value: await currentLease.run(lease, () => fn(lease)) };
  } finally {
    open = false; // ADR 1223 D3 — the lease closes at release
    clearInterval(beat);
    if (renewing) await renewing;
    if (token !== null) await release(storage, key, token, meta);
    else log.warn('tenant_op_lock_lost', { key, generation });
  }
}
