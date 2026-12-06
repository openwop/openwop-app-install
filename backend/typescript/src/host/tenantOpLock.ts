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
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Storage } from '../storage/storage.js';
import { createLogger } from '../observability/logger.js';
import { runUnderWorkerContract } from '../storage/eventEraAdapter.js';

const log = createLogger('host.tenantOpLock');

const RELEASED = 'released';

function heldSinceMs(token: string): number {
  return Number(token.split(':')[0]);
}

/** Claim `key`. Returns the held token, or null when a live holder has it. */
async function acquire(storage: Storage, key: string, ttlMs: number): Promise<string | null> {
  const nowMs = Date.now();
  const token = `${nowMs}:${randomUUID()}`;
  const fresh = await storage.kvCompareAndSwap(key, null, token);
  if (fresh.swapped) return token;
  const actual = fresh.actual;
  if (actual === null) {
    // Lost a race with a releaser that then vanished — one more insert attempt.
    return (await storage.kvCompareAndSwap(key, null, token)).swapped ? token : null;
  }
  // Free (a released sentinel) or stale (its holder was killed): take it by a CAS
  // on the exact value observed, so a holder that just took it is never stomped.
  const heldMs = heldSinceMs(actual);
  const stale = actual !== RELEASED && Number.isFinite(heldMs) && nowMs - heldMs > ttlMs;
  if (actual !== RELEASED && !stale) return null;
  const taken = await storage.kvCompareAndSwap(key, actual, token);
  if (!taken.swapped) return null;
  if (stale) log.warn('tenant_op_lock_stolen', { key, ageMs: nowMs - heldMs });
  return token;
}

/** The holder id inside a token (`<ms>:<uuid>`): the part a renew keeps. */
function holderIdOf(token: string): string {
  return token.slice(token.indexOf(':') + 1);
}

/** ADR 1173 — the next generation number for `key`. Strictly increasing across
 *  every acquisition, on every instance (a CAS loop on a counter beside the
 *  lock). Diagnostic only: nothing compares it at a write. */
async function nextGeneration(storage: Storage, key: string): Promise<number> {
  const counterKey = `${key}:generation`;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const cur = await storage.kvGet(counterKey);
    const n = cur === null ? 0 : Number(cur);
    const next = (Number.isFinite(n) ? n : 0) + 1;
    if ((await storage.kvCompareAndSwap(counterKey, cur, String(next))).swapped) return next;
  }
  throw new Error(`tenantOpLock: could not advance the generation for ${key}`);
}

/** Renew a held token in place: same holder (uuid), fresh timestamp. Returns the
 *  new token, or null when the lock is no longer this holder's. */
async function renew(storage: Storage, key: string, token: string): Promise<string | null> {
  const next = `${Date.now()}:${holderIdOf(token)}`;
  if (next === token) return token;
  return (await storage.kvCompareAndSwap(key, token, next)).swapped ? next : null;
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
   *  Diagnostic only: no write compares it, so it is not a fencing token. */
  readonly generation: number;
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

async function release(storage: Storage, key: string, token: string): Promise<void> {
  try {
    const out = await storage.kvCompareAndSwap(key, token, RELEASED);
    if (!out.swapped) log.warn('tenant_op_lock_lost', { key });
  } catch (err) {
    log.warn('tenant_op_lock_release_failed', { key, error: err instanceof Error ? err.message : String(err) });
  }
}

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
): Promise<{ held: true; value: T } | { held: false }> {
  const acquired = await acquire(storage, key, ttlMs);
  if (acquired === null) return { held: false };
  let token: string | null = acquired;
  let renewing: Promise<void> | null = null;
  const holderId = holderIdOf(acquired);
  let generation = 0;
  try {
    generation = await nextGeneration(storage, key);
  } catch (err) {
    await release(storage, key, acquired);
    throw err;
  }
  const lease: TenantOpLease = {
    key,
    generation,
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
    renewing = runUnderWorkerContract(() => renew(storage, key, held), { job: 'tenant-op-lock-renew' })
      .then((next) => { if (token === held) token = next; if (next === null) log.warn('tenant_op_lock_renew_lost', { key, generation }); })
      .catch((err) => { log.warn('tenant_op_lock_renew_failed', { key, error: err instanceof Error ? err.message : String(err) }); })
      .finally(() => { renewing = null; });
  }, Math.max(50, Math.floor(ttlMs / 3)));
  beat.unref?.();
  try {
    return { held: true, value: await currentLease.run(lease, () => fn(lease)) };
  } finally {
    clearInterval(beat);
    if (renewing) await renewing;
    if (token !== null) await release(storage, key, token);
    else log.warn('tenant_op_lock_lost', { key, generation });
  }
}
