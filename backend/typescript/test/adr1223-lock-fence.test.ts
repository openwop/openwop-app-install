/**
 * ADR 1223 P2 — the tenant operation lock fence at the feature-store choke.
 *
 * `adr1173-lock-fencing.test.ts` case 5 (flipped) is the headline: a FENCED
 * holder that passed its re-check and then lost the lock cannot write. This
 * file pins the rest of D3–D6:
 *
 *   - a fenced lease whose generation is current writes normally;
 *   - a write made AFTER release (detached work the locked function started) is
 *     not fenced, even once a newer holder advanced the generation (D3);
 *   - an UNFENCED lock (the demo seed's shape) writes as before (D3);
 *   - `OPENWOP_TENANT_OP_FENCE=off` turns a fenced lock back into re-check-only (D6);
 *   - a backend without `kvFenced` writes unfenced and logs once (D2);
 *   - a refusal counts `openwop.tenant_op_lock.fenced` by lock family only (D4);
 *   - with `tenantId`, the lock and generation rows carry `ns` + `tenant_id` (D5);
 *   - the ratchet: every `host_ext_kv` write in `hostExtPersistence.ts` goes
 *     through the one helper (D3).
 *
 * Sabotage-witnessed (2026-12-10): the helper ignoring the lease (`if (false &&
 * lease …)`) reds case 5 in the ADR 1173 file and "a stale fenced holder's
 * write is refused and counted" here; dropping `open = false` from
 * `withTenantOpLock`'s finally reds "a write after release is not fenced".
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { __sqliteHandleOf } from '../src/storage/sqlite/index.js';
import {
  withTenantOpLock, TenantOpLockLostError, tenantOpFenceStats, __resetTenantOpFenceFlag, __resetTenantOpFenceStats,
} from '../src/host/tenantOpLock.js';
import { DurableCollection, __resetHostExtPersistence, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { _resetMetricsForTest, emissionsOf } from '../src/observability/metrics.js';

interface Row { id: string; by: string }

/** Advance `key`'s lock to a thief: a new token and the next generation. */
async function steal(storage: Storage, key: string): Promise<void> {
  const cur = await storage.kvGet(key);
  await storage.kvCompareAndSwap(key, cur, `${Date.now()}:thief`);
  const gen = await storage.kvGet(`${key}:generation`);
  await storage.kvCompareAndSwap(`${key}:generation`, gen, `${Number((gen ?? '0').split(':')[0]) + 1}:thief`);
}

let storage: Storage;
let rows: DurableCollection<Row>;
let n = 0;

beforeEach(async () => {
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  rows = new DurableCollection<Row>(`adr1223:rows${n++}`, (r) => r.id);
  delete process.env.OPENWOP_TENANT_OP_FENCE;
  __resetTenantOpFenceFlag();
  __resetTenantOpFenceStats();
  _resetMetricsForTest();
});

afterEach(() => {
  delete process.env.OPENWOP_TENANT_OP_FENCE;
  __resetTenantOpFenceFlag();
  __resetHostExtPersistence();
});

describe('ADR 1223 D3/D4 — fenced writes', () => {
  it('a fenced lease whose generation is current writes every kind normally', async () => {
    const out = await withTenantOpLock(storage, 'f:ok', 60_000, async (lease) => {
      expect(lease.fenced).toBe(true);
      expect(lease.open).toBe(true);
      await rows.put({ id: 'a', by: 'holder' });
      expect(await rows.putIfAbsent({ id: 'b', by: 'holder' })).toBe(true);
      const a = await rows.get('a');
      expect(await rows.compareAndSwap(a, { id: 'a', by: 'holder 2' })).toBe(true);
      expect(await rows.delete('b')).toBe(true);
      return (await rows.get('a'))?.by;
    }, { fenced: true });
    expect(out).toEqual({ held: true, value: 'holder 2' });
    expect(tenantOpFenceStats().refused).toBe(0);
  });

  it('a stale fenced holder\'s write is refused and counted by lock family, never by tenant', async () => {
    const run = withTenantOpLock(storage, 'crm-merge:tenant-x', 60_000, async () => {
      await rows.put({ id: 'a', by: 'before' });
      await steal(storage, 'crm-merge:tenant-x');
      await rows.put({ id: 'a', by: 'stale' });
    }, { fenced: true, tenantId: 'tenant-x' });
    const err = await run.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(TenantOpLockLostError);
    expect((await rows.get('a'))?.by).toBe('before');
    expect(tenantOpFenceStats().refused).toBe(1);
    const emitted = emissionsOf('openwop.tenant_op_lock.fenced');
    expect(emitted.map((e) => e.attributes)).toEqual([{ lock_family: 'crm-merge' }]);
  });

  it('a write after release is not fenced (D3: the lease closes at release)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let detached: Promise<void> | null = null;
    const out = await withTenantOpLock(storage, 'f:after', 60_000, async (lease) => {
      // Work the locked function starts and does not await: it inherits the
      // async context, so it still sees this lease after release.
      detached = gate.then(() => rows.put({ id: 'late', by: 'detached' }));
      return lease;
    }, { fenced: true });
    if (!out.held) throw new Error('not held');
    expect(out.value.open).toBe(false);
    // The next operation takes the lock and advances the generation.
    await withTenantOpLock(storage, 'f:after', 60_000, async () => undefined, { fenced: true });
    release();
    await detached;
    expect((await rows.get('late'))?.by).toBe('detached');
    expect(tenantOpFenceStats().refused).toBe(0);
  });

  it('an UNFENCED lock (the seed\'s shape) writes as before, even after losing the lock', async () => {
    const out = await withTenantOpLock(storage, 'f:unfenced', 60_000, async (lease) => {
      expect(lease.fenced).toBe(false);
      await steal(storage, 'f:unfenced');
      await rows.put({ id: 'a', by: 'stale but unfenced' });
      return 'done';
    });
    expect(out).toEqual({ held: true, value: 'done' });
    expect((await rows.get('a'))?.by).toBe('stale but unfenced');
  });

  it('OPENWOP_TENANT_OP_FENCE=off makes a fenced lock re-check-only (D6)', async () => {
    process.env.OPENWOP_TENANT_OP_FENCE = 'off';
    __resetTenantOpFenceFlag();
    const out = await withTenantOpLock(storage, 'f:off', 60_000, async (lease) => {
      expect(lease.fenced).toBe(false);
      await steal(storage, 'f:off');
      await rows.put({ id: 'a', by: 'stale, fence off' });
      return 'done';
    }, { fenced: true });
    expect(out).toEqual({ held: true, value: 'done' });
    expect((await rows.get('a'))?.by).toBe('stale, fence off');
  });

  it('a backend without kvFenced writes unfenced and never fails the operation (D2)', async () => {
    const plain: Storage = Object.assign({}, storage, { kvFenced: undefined });
    initHostExtPersistence(plain);
    const out = await withTenantOpLock(plain, 'f:nofence', 60_000, async () => {
      await steal(plain, 'f:nofence');
      await rows.put({ id: 'a', by: 'no fence support' });
      await rows.put({ id: 'b', by: 'no fence support' });
      return 'done';
    }, { fenced: true });
    expect(out).toEqual({ held: true, value: 'done' });
    expect((await rows.get('b'))?.by).toBe('no fence support');
  });
});

describe('ADR 1223 D5 — the lock rows carry their tenant', () => {
  it('with tenantId, the lock and generation rows are stamped ns=tenant-op-lock + tenant_id; without, they are not', async () => {
    await withTenantOpLock(storage, 'f:stamped', 60_000, async () => undefined, { tenantId: 'tenant-s' });
    await withTenantOpLock(storage, 'f:bare', 60_000, async () => undefined);
    const db = __sqliteHandleOf(storage);
    if (!db) throw new Error('no sqlite handle');
    const stamp = (k: string): unknown => db.prepare('SELECT ns, tenant_id FROM host_ext_kv WHERE k = ?').get(k);
    expect(stamp('f:stamped')).toEqual({ ns: 'tenant-op-lock', tenant_id: 'tenant-s' });
    expect(stamp('f:stamped:generation')).toEqual({ ns: 'tenant-op-lock', tenant_id: 'tenant-s' });
    expect(stamp('f:bare')).toEqual({ ns: null, tenant_id: null });
    expect(stamp('f:bare:generation')).toEqual({ ns: null, tenant_id: null });
  });
});

describe('ADR 1223 D3 — the write-path ratchet', () => {
  it('every host_ext_kv write in hostExtPersistence.ts is inside the one fence helper', () => {
    const src = readFileSync(join(process.cwd(), 'src/host/hostExtPersistence.ts'), 'utf8');
    const begin = src.indexOf('// fence-helper:begin');
    const end = src.indexOf('// fence-helper:end');
    expect(begin).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(begin);
    const writeCall = /\.kv(?:Set|Delete|CompareAndSwap|CompareAndDelete|Fenced)\(/g;
    const inside = src.slice(begin, end).match(writeCall) ?? [];
    // The five calls the helper makes: kvFenced and the four plain methods.
    expect(inside.length).toBe(5);
    const outside = [...src.slice(0, begin).matchAll(writeCall), ...src.slice(end).matchAll(writeCall)].map((m) => m[0]);
    expect(outside, 'write through kvWrite*() so a fenced lease can fence it (ADR 1223 D3)').toEqual([]);
  });
});
