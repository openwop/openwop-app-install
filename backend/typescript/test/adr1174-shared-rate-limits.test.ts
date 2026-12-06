/**
 * ADR 1174 — per-process rate limits that agree across instances.
 *
 * Another instance is simulated by writing its hits straight into the shared
 * counter (`addShared`), which is exactly what its flush would do.
 *
 * Red when: a key the whole fleet has exhausted is still admitted by an instance
 * that is locally under its limit (1, 4); a quiet key is written to storage on
 * every flush (2); a failed write loses the hits instead of retrying them (3);
 * the shared layer acts while switched off, or is off on Postgres by default (5).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence, hostExtStorage } from '../src/host/hostExtPersistence.js';
import { addShared } from '../src/host/sharedRateLimit.js';
import {
  noteSharedHit, flushSharedHits, sharedRefusal, sharedLimitsEnabled, WINDOW_S, __resetSharedWindowSync,
} from '../src/host/sharedWindowSync.js';
import { takeChannelInbound, _resetRateLimitState } from '../src/middleware/rateLimit.js';

const saved = { shared: process.env.OPENWOP_RATELIMIT_SHARED, chan: process.env.OPENWOP_RATELIMIT_CHANNEL_INBOUND_PER_MIN };

beforeEach(async () => {
  initHostExtPersistence(await openStorage('memory://'));
  __resetSharedWindowSync();
});
afterEach(() => {
  for (const [k, v] of [['OPENWOP_RATELIMIT_SHARED', saved.shared], ['OPENWOP_RATELIMIT_CHANNEL_INBOUND_PER_MIN', saved.chan]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  __resetSharedWindowSync();
});

/** A time in the middle of a window, so a test never straddles two windows. */
const midWindow = (): number => Math.floor(Date.now() / (WINDOW_S * 1000)) * WINDOW_S * 1000 + 30_000;

describe('ADR 1174 — sharedWindowSync', () => {
  it('1. a key the fleet has exhausted is refused here too, until the window ends', async () => {
    const now = midWindow();
    await addShared({ scope: 'mw.test', key: 'k1', windowS: WINDOW_S, delta: 95, now }); // the other instances
    for (let i = 0; i < 5; i += 1) noteSharedHit('mw.test', 'k1', 100, now);
    expect(sharedRefusal('mw.test', 'k1', now)).toBeNull(); // nothing learned until the flush
    await flushSharedHits(now);
    const wait = sharedRefusal('mw.test', 'k1', now);
    expect(wait).toBe(30); // the rest of the fixed window
    expect(sharedRefusal('mw.test', 'k1', now + 31_000)).toBeNull(); // the next window is fresh
  });

  it('2. a quiet key is not written; a busy one is', async () => {
    const now = midWindow();
    noteSharedHit('mw.test', 'quiet', 600, now); // 1 hit, threshold is 30
    for (let i = 0; i < 40; i += 1) noteSharedHit('mw.test', 'busy', 600, now);
    await flushSharedHits(now);
    const quiet = await addShared({ scope: 'mw.test', key: 'quiet', windowS: WINDOW_S, delta: 1, now });
    const busy = await addShared({ scope: 'mw.test', key: 'busy', windowS: WINDOW_S, delta: 1, now });
    expect(quiet?.n).toBe(1); // nothing was there before this probe
    expect(busy?.n).toBe(41);
  });

  it('3. hits survive a failed flush and land on the next one', async () => {
    const now = midWindow();
    for (let i = 0; i < 10; i += 1) noteSharedHit('mw.test', 'k3', 10, now);
    const storage = hostExtStorage();
    const real = storage.kvCompareAndSwap.bind(storage);
    storage.kvCompareAndSwap = async () => { throw new Error('db down'); };
    await flushSharedHits(now);
    expect(sharedRefusal('mw.test', 'k3', now)).toBeNull();
    storage.kvCompareAndSwap = real;
    await flushSharedHits(now);
    expect(sharedRefusal('mw.test', 'k3', now)).not.toBeNull(); // 10 of 10 reached
  });
});

describe('grade-code RL-1 — a finished window is written, not dropped', () => {
  it('3b. a quiet key under the threshold is written once its window ends, on the next flush', async () => {
    const now = midWindow();
    for (let i = 0; i < 3; i += 1) noteSharedHit('mw.test', 'quiet-end', 600, now); // threshold 30
    await flushSharedHits(now);
    const next = now + WINDOW_S * 1000;
    await flushSharedHits(next); // the window is over: flushed regardless of threshold
    const probe = await addShared({ scope: 'mw.test', key: 'quiet-end', windowS: WINDOW_S, delta: 1, now: now - 30_000 });
    expect(probe?.n).toBe(4);
    expect(sharedRefusal('mw.test', 'quiet-end', next)).toBeNull(); // a finished window refuses nothing
  });

  it('3c. a hit in the NEXT window does not discard the previous window\'s unflushed count', async () => {
    const now = midWindow();
    for (let i = 0; i < 5; i += 1) noteSharedHit('mw.test', 'rollover', 600, now);
    const next = now + WINDOW_S * 1000;
    noteSharedHit('mw.test', 'rollover', 600, next); // replaces the pending entry
    await flushSharedHits(next);
    const prev = await addShared({ scope: 'mw.test', key: 'rollover', windowS: WINDOW_S, delta: 1, now: now - 30_000 });
    expect(prev?.n).toBe(6);
  });
});

describe('ADR 1174 — wired into a limiter', () => {
  it('4. channel inbound: an instance under its own limit refuses once the fleet is over', async () => {
    process.env.OPENWOP_RATELIMIT_SHARED = 'on';
    process.env.OPENWOP_RATELIMIT_CHANNEL_INBOUND_PER_MIN = '10';
    _resetRateLimitState();
    for (let i = 0; i < 5; i += 1) expect(takeChannelInbound('conn:c1')).toEqual({ ok: true });
    await addShared({ scope: 'mw.channel-inbound', key: 'conn:c1', windowS: WINDOW_S, delta: 5 }); // other instances
    await flushSharedHits();
    const verdict = takeChannelInbound('conn:c1');
    expect(verdict.ok).toBe(false);
  });

  it('5. off switch, and the default follows the storage backend', () => {
    expect(sharedLimitsEnabled({ OPENWOP_STORAGE_DSN: 'postgres://x' })).toBe(true);
    expect(sharedLimitsEnabled({ OPENWOP_STORAGE_DSN: 'sqlite://./data.db' })).toBe(false);
    expect(sharedLimitsEnabled({ OPENWOP_STORAGE_DSN: 'postgres://x', OPENWOP_RATELIMIT_SHARED: 'off' })).toBe(false);
    expect(sharedLimitsEnabled({ OPENWOP_RATELIMIT_SHARED: 'on' })).toBe(true);
  });
});
