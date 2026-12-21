/**
 * ADR 1180 P2 — the shared behaviour of the `host_ext_kv` descriptive columns,
 * run against every backend (sqlite file, pg-mem, live Postgres). Each lane
 * supplies the Storage under test and a RAW row reader, because the Storage
 * read API deliberately does not return the new columns yet (expand only).
 */
import { beforeEach, expect, it } from 'vitest';
import type { Storage } from '../src/storage/storage.js';
import { DurableCollection, initHostExtPersistence, registerExpiresOf, setNamespaceRetentionWindow } from '../src/host/hostExtPersistence.js';

export interface RawKvRow {
  ns: string | null;
  tenant_id: string | null;
  version: number;
  expires_at: string | null;
}

export interface KvColumnsLane {
  storage: () => Storage;
  raw: (key: string) => Promise<RawKvRow | null>;
  /** A per-lane namespace so a shared live database never collides. */
  ns: string;
  /** pg-mem returns the CONFLICTING row from `INSERT … ON CONFLICT DO NOTHING
   *  RETURNING`, so a losing insert-if-absent reports `swapped: true` there
   *  (real Postgres returns no row). Pre-existing and unrelated to ADR 1180; the
   *  lane skips only that one boolean, never the stored-row assertions. */
  doNothingReturningReportsConflict?: boolean;
}

interface Row { id: string; tenantId: string; n: number }

export function defineKvColumnsSpec(lane: KvColumnsLane): void {
  // Collection names with colons are the reason `ns` is stamped, not parsed.
  const name = `${lane.ns}:with:colons`;
  const indexed = () => new DurableCollection<Row>(name, (r) => r.id, undefined, (r) => r.tenantId);
  const plain = () => new DurableCollection<Row>(`${lane.ns}:plain`, (r) => r.id);
  const key = (id: string) => `hostext:${name}:${id}`;

  // Delete by exact key rather than `__clear()`: that scans by prefix with
  // `LIKE … ESCAPE`, which pg-mem cannot parse.
  const used = [
    key('a'), key('b'), `hostextidx:${name}:tA:a`, `hostextidx:${name}:tB:b`,
    `hostext:${lane.ns}:plain:a`, `${lane.ns}:raw:new`,
    `hostext:${lane.ns}:cls:a`, `hostextidx:${lane.ns}:cls:tA:a`, `hostext:${lane.ns}:own:a`,
  ];
  beforeEach(async () => {
    initHostExtPersistence(lane.storage());
    for (const k of used) await lane.storage().kvDelete(k);
  });

  it('put stamps ns = the collection name and tenant_id = tenantOf(item)', async () => {
    await indexed().put({ id: 'a', tenantId: 'tA', n: 1 });
    const row = await lane.raw(key('a'));
    expect(row).toMatchObject({ ns: name, tenant_id: 'tA', expires_at: null });
  });

  it('a collection with NO tenantOf stamps ns only (tenant is never guessed from the JSON)', async () => {
    await plain().put({ id: 'a', tenantId: 'tA', n: 1 });
    const row = await lane.raw(`hostext:${lane.ns}:plain:a`);
    expect(row).toMatchObject({ ns: `${lane.ns}:plain`, tenant_id: null });
  });

  it('hostextidx: marker rows are NOT stamped with ns', async () => {
    await indexed().put({ id: 'a', tenantId: 'tA', n: 1 });
    const marker = await lane.raw(`hostextidx:${name}:tA:a`);
    expect(marker).not.toBeNull();
    expect(marker).toMatchObject({ ns: null, tenant_id: null });
  });

  it('the database bumps version 1, 2, 3 across put, put and compareAndSwap', async () => {
    const c = indexed();
    await c.put({ id: 'a', tenantId: 'tA', n: 1 });
    expect((await lane.raw(key('a')))?.version).toBe(1);
    await c.put({ id: 'a', tenantId: 'tA', n: 2 });
    expect((await lane.raw(key('a')))?.version).toBe(2);
    const cur = await c.get('a');
    expect(await c.compareAndSwap(cur, { id: 'a', tenantId: 'tA', n: 3 })).toBe(true);
    expect((await lane.raw(key('a')))?.version).toBe(3);
    // A LOST swap writes nothing, so it bumps nothing. The comparison is still text.
    expect(await c.compareAndSwap({ id: 'a', tenantId: 'tA', n: 1 }, { id: 'a', tenantId: 'tA', n: 9 })).toBe(false);
    expect((await lane.raw(key('a')))?.version).toBe(3);
  });

  it('putIfAbsent inserts at version 1 with the stamp, and a losing call changes nothing', async () => {
    const c = indexed();
    expect(await c.putIfAbsent({ id: 'b', tenantId: 'tB', n: 1 })).toBe(true);
    expect(await lane.raw(key('b'))).toMatchObject({ ns: name, tenant_id: 'tB', version: 1 });
    const lost = await c.putIfAbsent({ id: 'b', tenantId: 'tB', n: 2 });
    if (!lane.doNothingReturningReportsConflict) expect(lost).toBe(false);
    expect((await lane.raw(key('b')))?.version).toBe(1);
    expect(await c.get('b')).toEqual({ id: 'b', tenantId: 'tB', n: 1 });
  });

  it('a raw kvSet with no meta keeps ns/tenant_id and still bumps version', async () => {
    await indexed().put({ id: 'a', tenantId: 'tA', n: 1 });
    await lane.storage().kvSet(key('a'), JSON.stringify({ id: 'a', tenantId: 'tA', n: 5 }));
    expect(await lane.raw(key('a'))).toMatchObject({ ns: name, tenant_id: 'tA', version: 2 });
    // …and so does a raw CAS with no meta.
    const raw = await lane.storage().kvGet(key('a'));
    const res = await lane.storage().kvCompareAndSwap(key('a'), raw, JSON.stringify({ id: 'a', tenantId: 'tA', n: 6 }));
    expect(res.swapped).toBe(true);
    expect(await lane.raw(key('a'))).toMatchObject({ ns: name, tenant_id: 'tA', version: 3 });
  });

  it('a raw kvSet of a new key leaves the columns NULL and starts at version 1', async () => {
    const k = `${lane.ns}:raw:new`;
    await lane.storage().kvDelete(k);
    await lane.storage().kvSet(k, 'x');
    expect(await lane.raw(k)).toMatchObject({ ns: null, tenant_id: null, version: 1, expires_at: null });
    await lane.storage().kvSet(k, 'y', { expiresAt: '2030-01-01T00:00:00.000Z' });
    expect(await lane.raw(k)).toMatchObject({ version: 2, expires_at: '2030-01-01T00:00:00.000Z' });
    await lane.storage().kvDelete(k);
  });

  it('reads are unchanged: get/list return the value only', async () => {
    const c = indexed();
    await c.put({ id: 'a', tenantId: 'tA', n: 1 });
    expect(await c.get('a')).toEqual({ id: 'a', tenantId: 'tA', n: 1 });
    expect(await lane.storage().kvGet(key('a'))).toBe(JSON.stringify({ id: 'a', tenantId: 'tA', n: 1 }));
  });

  // ADR 1220 D4 (RET-3) — `expires_at` is written at the write seam.
  const DAY = 86_400_000;
  const near = (iso: string | null | undefined, target: number): boolean =>
    typeof iso === 'string' && Math.abs(Date.parse(iso) - target) < 60_000;

  it('ADR 1220 D4: a class namespace stamps expires_at = write + window on put and CAS, and a later write refreshes it', async () => {
    const ns = `${lane.ns}:cls`;
    setNamespaceRetentionWindow(ns, 30 * DAY);
    try {
      const c = new DurableCollection<Row>(ns, (r) => r.id, undefined, (r) => r.tenantId);
      await c.put({ id: 'a', tenantId: 'tA', n: 1 });
      const first = await lane.raw(`hostext:${ns}:a`);
      expect(near(first?.expires_at, Date.now() + 30 * DAY)).toBe(true);
      // The index marker is scaffolding: it never carries an expiry.
      expect((await lane.raw(`hostextidx:${ns}:tA:a`))?.expires_at ?? null).toBeNull();
      await lane.storage().kvSet(`hostext:${ns}:a`, JSON.stringify({ id: 'a', tenantId: 'tA', n: 1 }), { expiresAt: '2000-01-01T00:00:00.000Z' });
      const cur = await c.get('a');
      expect(await c.compareAndSwap(cur, { id: 'a', tenantId: 'tA', n: 2 })).toBe(true);
      expect(near((await lane.raw(`hostext:${ns}:a`))?.expires_at, Date.now() + 30 * DAY)).toBe(true);
    } finally {
      setNamespaceRetentionWindow(ns, null);
    }
  });

  it('ADR 1220 D4: expiresOf wins over the class; null CLEARS the stamp, undefined keeps it', async () => {
    const ns = `${lane.ns}:own`;
    interface Own { id: string; exp?: string | null }
    setNamespaceRetentionWindow(ns, 30 * DAY);
    registerExpiresOf<Own>(ns, (r) => r.exp);
    try {
      const c = new DurableCollection<Own>(ns, (r) => r.id);
      await c.put({ id: 'a', exp: '2031-02-03T04:05:06.000Z' });
      expect((await lane.raw(`hostext:${ns}:a`))?.expires_at).toBe('2031-02-03T04:05:06.000Z');
      await c.put({ id: 'a' }); // undefined: keep
      expect((await lane.raw(`hostext:${ns}:a`))?.expires_at).toBe('2031-02-03T04:05:06.000Z');
      await c.put({ id: 'a', exp: null }); // null: clear
      expect((await lane.raw(`hostext:${ns}:a`))?.expires_at ?? null).toBeNull();
    } finally {
      registerExpiresOf<Own>(ns, () => undefined);
      setNamespaceRetentionWindow(ns, null);
    }
  });

  it('ADR 1220 D4: a raw write clears expires_at with null (kvSet and CAS) and keeps it when absent', async () => {
    const k = `${lane.ns}:raw:new`;
    await lane.storage().kvSet(k, 'x', { expiresAt: '2030-01-01T00:00:00.000Z' });
    await lane.storage().kvSet(k, 'y');
    expect((await lane.raw(k))?.expires_at).toBe('2030-01-01T00:00:00.000Z');
    await lane.storage().kvSet(k, 'z', { expiresAt: null });
    expect((await lane.raw(k))?.expires_at ?? null).toBeNull();
    await lane.storage().kvSet(k, 'z', { expiresAt: '2030-01-01T00:00:00.000Z' });
    const res = await lane.storage().kvCompareAndSwap(k, 'z', 'w', { expiresAt: null });
    expect(res.swapped).toBe(true);
    expect((await lane.raw(k))?.expires_at ?? null).toBeNull();
    await lane.storage().kvDelete(k);
  });
}
