/**
 * ADR 1174 — per-process rate limits that agree across instances, without a
 * storage round trip on the request path.
 *
 * `middleware/rateLimit.ts` decides every request in memory (SEC-3: a shared
 * counter checked per request would put a database read and CAS on the hottest
 * path in the app). With N instances the effective budget was N times the
 * limit. This module closes most of that gap:
 *
 *  1. The middleware still decides locally and, when it admits a request, calls
 *     `noteSharedHit(scope, key, limit)`. That only increments a map entry.
 *  2. Every `FLUSH_MS`, the deltas are added to the shared fixed-window counter
 *     (`addShared`, one CAS per hot key) and the returned totals are compared
 *     with each key's limit.
 *  3. A key whose total across every instance has reached its limit is refused
 *     by `sharedRefusal(scope, key)` on EVERY instance until that window ends.
 *
 * Overshoot is bounded by what the fleet admits in one flush interval, instead
 * of (N − 1) × limit. Only keys that are actually busy are flushed: a key whose
 * delta is below `max(2, limit / 20)` waits for the next tick (it is far from
 * its limit), and at most `MAX_KEYS_PER_FLUSH` keys are written per tick,
 * busiest first, so a flood of distinct keys cannot turn into a write flood.
 * A window that ENDS is still flushed, whatever its count (grade-code RL-1):
 * otherwise a quiet key's hits, and a busy key's last tick, were never written.
 *
 * On by default on Postgres (the only multi-instance backend);
 * `OPENWOP_RATELIMIT_SHARED=on|off` overrides. A failed flush keeps the local
 * decision, the posture the limiter always had (fail open on general traffic).
 */
import { addShared } from './sharedRateLimit.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.sharedWindowSync');

export const FLUSH_MS = 2_000;
export const WINDOW_S = 60;
const MAX_KEYS_PER_FLUSH = 500;
const MAX_PENDING = 20_000;

interface Pending { scope: string; key: string; limit: number; delta: number; windowIndex: number }

const pending = new Map<string, Pending>();
/** grade-code RL-1 — counts of windows that ended before they were written. They
 *  no longer refuse anything, but the fleet total must include them or every
 *  instance under-reports. Written on the next flush regardless of threshold. */
let finished: Pending[] = [];
/** A finished window older than this many windows is dropped unwritten (memory bound). */
const MAX_FINISHED_AGE_WINDOWS = 5;
/** `${scope}\0${key}` → epoch ms until which the fleet total is over the limit. */
const blocked = new Map<string, number>();
let timer: ReturnType<typeof setInterval> | null = null;
let flushing: Promise<void> | null = null;

export function sharedLimitsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.OPENWOP_RATELIMIT_SHARED;
  if (v === 'on') return true;
  if (v === 'off') return false;
  return (env.OPENWOP_STORAGE_DSN ?? '').startsWith('postgres');
}

const id = (scope: string, key: string): string => `${scope}\u0000${key}`;

/** Seconds until the fleet-wide window for this key ends, when the fleet has
 *  already used its whole budget; otherwise null. */
export function sharedRefusal(scope: string, key: string, now: number = Date.now()): number | null {
  const until = blocked.get(id(scope, key));
  if (until === undefined) return null;
  if (until <= now) { blocked.delete(id(scope, key)); return null; }
  return Math.max(1, Math.ceil((until - now) / 1000));
}

/** Record one admitted request for later accounting. Cheap and synchronous. */
export function noteSharedHit(scope: string, key: string, limit: number, now: number = Date.now()): void {
  if (!(limit > 0)) return;
  const windowIndex = Math.floor(now / (WINDOW_S * 1000));
  const k = id(scope, key);
  const cur = pending.get(k);
  if (cur && cur.windowIndex === windowIndex) { cur.delta += 1; cur.limit = limit; return; }
  // RL-1 — the key's previous window ended unflushed: keep its count for the next flush.
  if (cur && cur.delta > 0 && finished.length < MAX_PENDING) finished.push(cur);
  if (!cur && pending.size >= MAX_PENDING) return; // bounded; the local limit still applies
  pending.set(k, { scope, key, limit, delta: 1, windowIndex });
  ensureTimer();
}

/** Write the busy keys' deltas and learn which keys the fleet has exhausted. */
export async function flushSharedHits(now: number = Date.now()): Promise<void> {
  if (flushing) return flushing;
  flushing = (async () => {
    const currentIndex = Math.floor(now / (WINDOW_S * 1000));
    // Drop refusals whose window has ended, so keys never seen again do not stay
    // in memory (review).
    for (const [k, until] of blocked) if (until <= now) blocked.delete(k);
    const due: Pending[] = [];
    for (const [k, p] of pending) {
      if (p.windowIndex !== currentIndex) {
        // RL-1 — that window is over: its count is flushed below whatever its size,
        // never discarded (a key under the threshold was never written at all).
        pending.delete(k);
        if (p.delta > 0 && finished.length < MAX_PENDING) finished.push(p);
        continue;
      }
      if (p.delta >= Math.max(2, Math.floor(p.limit / 20))) due.push(p);
    }
    due.sort((a, b) => b.delta - a.delta);
    for (const p of due.slice(0, MAX_KEYS_PER_FLUSH)) {
      const k = id(p.scope, p.key);
      const delta = p.delta;
      p.delta = 0;
      const windowStart = p.windowIndex * WINDOW_S * 1000;
      const res = await addShared({ scope: p.scope, key: p.key, windowS: WINDOW_S, delta, now: windowStart });
      if (res === null) { p.delta += delta; continue; } // keep it for the next tick
      if (res.n >= p.limit) {
        blocked.set(k, res.windowEnd);
        log.info('shared_rate_limit_exhausted', { scope: p.scope, total: res.n, limit: p.limit });
      }
    }
    // RL-1 — finished windows, in the capacity the live keys left this tick. They
    // refuse nothing (the window is over); a failed write is kept for the next tick.
    let budget = MAX_KEYS_PER_FLUSH - Math.min(due.length, MAX_KEYS_PER_FLUSH);
    const carry: Pending[] = [];
    for (const p of finished) {
      if (currentIndex - p.windowIndex > MAX_FINISHED_AGE_WINDOWS) continue;
      if (budget <= 0) { carry.push(p); continue; }
      budget -= 1;
      const res = await addShared({ scope: p.scope, key: p.key, windowS: WINDOW_S, delta: p.delta, now: p.windowIndex * WINDOW_S * 1000 });
      if (res === null) carry.push(p);
    }
    finished = carry;
  })().catch((err) => { log.warn('shared_rate_limit_flush_failed', { error: err instanceof Error ? err.message : String(err) }); })
    .finally(() => { flushing = null; });
  return flushing;
}

function ensureTimer(): void {
  if (timer) return;
  timer = setInterval(() => { void flushSharedHits(); }, FLUSH_MS);
  timer.unref?.();
}

/** Test seam. */
export function __resetSharedWindowSync(): void {
  pending.clear();
  finished = [];
  blocked.clear();
  if (timer) { clearInterval(timer); timer = null; }
}
