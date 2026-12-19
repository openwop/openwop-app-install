/**
 * ADR 1173 — the tenant operation lock gets leases, a heartbeat and a lost-lock
 * re-check; the host event NOTIFY becomes a pointer once the event is logged.
 *
 * Red when: a holder that runs longer than its TTL is stolen from although it is
 * alive (2); a holder whose lock was taken goes on to write instead of stopping
 * (3); generation numbers stop increasing across holders (1); a lost holder's
 * release frees the thief's lock (3); a logged event's body rides NOTIFY (4); the
 * re-check's stated limit changes without the ADR saying so (5); a heartbeat
 * renew landing during `stillHeld`'s read reports a false "lost" (6, STO-3).
 *
 * CORRECTED 2026-12-10 (ADR 1223 P2): case 5 is FLIPPED. It pinned "a holder
 * that passes the re-check and then loses the lock still writes"; under a
 * fenced lock the write is now refused. The unfenced, after-release and
 * flag-off behaviours are pinned in `adr1223-lock-fence.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import {
  withTenantOpLock, assertTenantOpLeaseHeld, currentTenantOpLease, TenantOpLockLostError,
} from '../src/host/tenantOpLock.js';
import { ensureHostEventStreamSubscribed, publishHostEventToStream } from '../src/host/hostEventStream.js';
import { DurableCollection, __resetHostExtPersistence, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import type { HostEventEnvelope } from '../src/host/hostEventTypes.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('ADR 1173 — leases and the lost-lock re-check', () => {
  it('1. every acquisition gets a larger generation, and the lease is visible to deep code', async () => {
    const storage = await openStorage('memory://');
    const generations: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const out = await withTenantOpLock(storage, 'f:a', 60_000, async (lease) => {
        expect(currentTenantOpLease()?.generation).toBe(lease.generation);
        await assertTenantOpLeaseHeld('a write'); // held: no throw
        return lease.generation;
      });
      if (out.held) generations.push(out.value);
    }
    expect(generations).toEqual([1, 2, 3]);
    expect(currentTenantOpLease()).toBeUndefined();
    await expect(assertTenantOpLeaseHeld('outside any lock')).resolves.toBeUndefined();
  });

  it('2. a live holder that runs past its TTL is renewed, not stolen', async () => {
    const storage = await openStorage('memory://');
    const TTL = 120;
    let stolen: unknown = 'not tried';
    const holder = withTenantOpLock(storage, 'f:b', TTL, async (lease) => {
      await sleep(TTL * 3); // three TTLs; the heartbeat renews every TTL/3
      stolen = await withTenantOpLock(storage, 'f:b', TTL, async () => 'thief');
      await lease.assertHeld('the final write');
      return 'done';
    });
    expect(await holder).toEqual({ held: true, value: 'done' });
    expect(stolen).toEqual({ held: false });
  });

  it('3. a holder whose lock was taken stops before its write, and leaves the new holder\'s lock alone', async () => {
    const storage = await openStorage('memory://');
    let wrote = false;
    const run = withTenantOpLock(storage, 'f:c', 60_000, async () => {
      // Simulate the pause: while this holder slept, another took the lock.
      const cur = await storage.kvGet('f:c');
      await storage.kvCompareAndSwap('f:c', cur, `${Date.now()}:someone-else`);
      await assertTenantOpLeaseHeld('crm-merge.contact.tombstone');
      wrote = true;
    });
    await expect(run).rejects.toBeInstanceOf(TenantOpLockLostError);
    expect(wrote).toBe(false);
    expect(await storage.kvGet('f:c')).toMatch(/:someone-else$/); // release did not free it
  });
});

describe('ADR 1173 — what the re-check does not do, and the renew interleaving', () => {
  it('5. FLIPPED (ADR 1223 P2): a FENCED holder that passes the re-check and then loses the lock cannot write', async () => {
    // This case used to pin the stated limit: the holder passed assertHeld, lost
    // the lock, and its write still landed ("it is not a fencing token"). ADR
    // 1223 adds the fence: a fenced lease's DurableCollection writes compare the
    // generation inside the write's own transaction (Storage.kvFenced). The
    // re-check keeps its point-in-time limit; the WRITE no longer does.
    // Sabotage (ADR 1223 P2 row): the write helper ignoring the lease reds this.
    const storage = await openStorage('memory://');
    initHostExtPersistence(storage);
    const rows = new DurableCollection<{ id: string; by: string }>('adr1173:limit', (r) => r.id);
    let wrote = false;
    const run = withTenantOpLock(storage, 'f:limit', 60_000, async () => {
      await assertTenantOpLeaseHeld('crm-merge.contact.tombstone'); // passes
      // The pause: another holder takes the lock (a steal mints a new token AND
      // advances the generation) between the check and the write.
      const cur = await storage.kvGet('f:limit');
      await storage.kvCompareAndSwap('f:limit', cur, `${Date.now()}:someone-else`);
      const gen = await storage.kvGet('f:limit:generation');
      await storage.kvCompareAndSwap('f:limit:generation', gen, `${Number((gen ?? '0').split(':')[0]) + 1}:thief`);
      await rows.put({ id: 'r', by: 'stale holder' }); // the fence refuses it
      wrote = true;
    }, { fenced: true });
    const err = await run.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(TenantOpLockLostError);
    expect((err as TenantOpLockLostError).step).toBe('write:adr1173:limit');
    expect(wrote).toBe(false);
    expect(await rows.get('r')).toBeNull();
    expect(await storage.kvGet('f:limit')).toMatch(/:someone-else$/); // release did not free it
    __resetHostExtPersistence();
  });

  it('6. STO-3: a heartbeat renew that lands while stillHeld reads the lock still reads as held', async () => {
    const base = await openStorage('memory://');
    let interleave = false;
    // Every read of the lock key, while armed, first lets a "renew" land: the
    // exact CAS the heartbeat makes (same holder id, newer timestamp). The
    // lease's own token copy is still the old one at that moment.
    const storage = new Proxy(base, {
      get(target, prop) {
        if (prop === 'kvGet') {
          return async (k: string) => {
            if (interleave && k === 'f:renew') {
              const cur = await target.kvGet(k);
              if (cur !== null) {
                const renewed = `${Number(cur.split(':')[0]) + 1_000}:${cur.slice(cur.indexOf(':') + 1)}`;
                await target.kvCompareAndSwap(k, cur, renewed);
              }
            }
            return target.kvGet(k);
          };
        }
        const v: unknown = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as Storage;
    const out = await withTenantOpLock(storage, 'f:renew', 60_000, async (lease) => {
      interleave = true;
      const held = await lease.stillHeld();
      await lease.assertHeld('crm-merge.contact.survivor-fill'); // must not throw
      interleave = false;
      return held;
    });
    expect(out).toEqual({ held: true, value: true });
  });

  it('6b. a thief\'s token (a different holder id) still reads as lost', async () => {
    const storage = await openStorage('memory://');
    const out = await withTenantOpLock(storage, 'f:thief', 60_000, async (lease) => {
      const cur = await storage.kvGet('f:thief');
      await storage.kvCompareAndSwap('f:thief', cur, `${Date.now()}:another-holder`);
      return lease.stillHeld();
    });
    expect(out).toEqual({ held: true, value: false });
  });
});

describe('ADR 1173 — NOTIFY is a pointer once the event is logged', () => {
  it('4. with a log sequence only {tenantId, seq, eventId} is published; without one the body still goes', async () => {
    const published: string[] = [];
    const base = await openStorage('memory://');
    const fake = Object.assign(Object.create(base) as Storage, {
      subscribe: async () => undefined,
      publish: async (_channel: string, payload: string) => { published.push(payload); },
    });
    await ensureHostEventStreamSubscribed(fake);
    const event = { type: 'host.test.thing', eventId: 'ev-1', delivery: 'durable', data: { secret: 'x'.repeat(50) } } as unknown as HostEventEnvelope;
    await publishHostEventToStream(fake, 't1', event, 42);
    expect(JSON.parse(published[0]!)).toEqual({ tenantId: 't1', seq: 42, eventId: 'ev-1' });
    await publishHostEventToStream(fake, 't1', event, null);
    expect(JSON.parse(published[1]!)).toMatchObject({ tenantId: 't1', event: { eventId: 'ev-1' } });
  });
});
