/**
 * ADR 1180 P5 (D4 step 2, DOC-7/8) — compare-and-swap checks the row VERSION
 * as well as the text. Shared by the sqlite lanes and live Postgres
 * (`adr1180-kv-version-cas*.test.ts`), so the two adapters cannot drift.
 *
 * The hazard closed here is a text ABA: between a reader's read and its CAS,
 * other writes take the row A→B→A. The text compare alone cannot see that and
 * lets the stale reader overwrite; the DB-bumped version (P2) can.
 */
import { beforeEach, expect, it } from 'vitest';
import type { Storage } from '../src/storage/storage.js';
import { DurableCollection, __readVersionOf, initHostExtPersistence } from '../src/host/hostExtPersistence.js';

export interface KvVersionCasLane {
  storage: () => Storage;
  /** Per-lane name so a shared live database never collides. */
  ns: string;
}

interface Row { id: string; tenantId: string; n: number }

export function defineKvVersionCasSpec(lane: KvVersionCasLane): void {
  const L = lane.ns;
  const name = `${L}:rows`;
  const coll = (): DurableCollection<Row> => new DurableCollection<Row>(name, (r) => r.id);
  const indexed = (): DurableCollection<Row> =>
    new DurableCollection<Row>(`${L}:indexed`, (r) => r.id, undefined, (r) => r.tenantId);
  const key = (id: string): string => `hostext:${name}:${id}`;
  const rawKey = `${L}:raw:k`;
  const ids = ['a', 'b', 'race', 'del', 'fresh'];
  const used = [
    rawKey, ...ids.map(key),
    `hostext:${L}:indexed:a`, `hostextidx:${L}:indexed:tA:a`,
  ];
  const s = (): Storage => lane.storage();
  /** The value and the version the same `kvGet` read reports through `onVersion`. */
  const getV = async (k: string): Promise<{ value: string; version: number | undefined } | null> => {
    let version: number | undefined;
    const value = await s().kvGet(k, (v) => { version = v; });
    return value === null ? null : { value, version };
  };
  const A = JSON.stringify({ id: 'a', tenantId: 'tA', n: 1 });
  const B = JSON.stringify({ id: 'a', tenantId: 'tA', n: 2 });

  beforeEach(async () => {
    initHostExtPersistence(s());
    for (const k of used) await s().kvDelete(k);
  });

  // ── storage level ─────────────────────────────────────────────────────────

  it('storage: kvGet reports the DB-bumped version through onVersion, from the same read', async () => {
    expect(await getV(rawKey)).toBeNull();
    await s().kvSet(rawKey, A);
    expect(await getV(rawKey)).toEqual({ value: A, version: 1 });
    await s().kvSet(rawKey, B);
    expect(await getV(rawKey)).toEqual({ value: B, version: 2 });
  });

  it('storage: a text ABA between read and CAS is ACCEPTED text-only (the old behaviour) and REFUSED with the version', async () => {
    await s().kvSet(rawKey, A);
    const read = (await getV(rawKey))! as { value: string; version: number };
    await s().kvSet(rawKey, B);
    await s().kvSet(rawKey, A); // byte-identical text, version 3
    expect(await getV(rawKey)).toEqual({ value: A, version: read.version + 2 });

    const refused = await s().kvCompareAndSwap(rawKey, read.value, 'stale-writer', undefined, read.version);
    expect(refused).toEqual({ swapped: false, actual: A });
    // A refused swap writes nothing and bumps nothing.
    expect(await getV(rawKey)).toEqual({ value: A, version: read.version + 2 });

    // Without the version the same stale swap still wins: what P5 adds is opt-in.
    expect((await s().kvCompareAndSwap(rawKey, read.value, 'text-only-writer')).swapped).toBe(true);
    expect(await getV(rawKey)).toEqual({ value: 'text-only-writer', version: read.version + 3 });
  });

  it('storage: text AND version must both match; a matching pair swaps and bumps the version by one', async () => {
    await s().kvSet(rawKey, A);
    expect((await s().kvCompareAndSwap(rawKey, B, 'x', undefined, 1)).swapped).toBe(false); // right version, wrong text
    expect((await s().kvCompareAndSwap(rawKey, A, 'x', undefined, 7)).swapped).toBe(false); // right text, wrong version
    expect(await s().kvCompareAndSwap(rawKey, A, B, undefined, 1)).toEqual({ swapped: true, actual: B });
    expect(await getV(rawKey)).toEqual({ value: B, version: 2 });
  });

  it('storage: expectedVersion is ignored for an insert-if-absent', async () => {
    expect((await s().kvCompareAndSwap(rawKey, null, A, undefined, 99)).swapped).toBe(true);
    expect(await getV(rawKey)).toEqual({ value: A, version: 1 });
  });

  it('storage: kvCompareAndDelete with a version refuses a text ABA; without one it deletes', async () => {
    await s().kvSet(rawKey, A);
    await s().kvSet(rawKey, B);
    await s().kvSet(rawKey, A);
    expect(await s().kvCompareAndDelete(rawKey, A, 1)).toBe(false);
    expect(await s().kvGet(rawKey)).toBe(A);
    expect(await s().kvCompareAndDelete(rawKey, A, 3)).toBe(true);
    await s().kvSet(rawKey, A);
    expect(await s().kvCompareAndDelete(rawKey, A)).toBe(true);
  });

  it('storage: kvList reports each row with its version through onVersion; the rows are unchanged', async () => {
    await coll().put({ id: 'a', tenantId: 'tA', n: 1 });
    await coll().put({ id: 'b', tenantId: 'tA', n: 1 });
    await coll().put({ id: 'b', tenantId: 'tA', n: 2 });
    const seen: Array<[string, number]> = [];
    const rows = await s().kvList(`hostext:${name}:`, (k, v) => { seen.push([k, v]); });
    expect(seen).toEqual([[key('a'), 1], [key('b'), 2]]);
    expect(rows.map((r) => Object.keys(r).sort())).toEqual([['key', 'value'], ['key', 'value']]);
    expect(await s().kvList(`hostext:${name}:`)).toEqual(rows); // no callback: same rows
  });

  // ── DurableCollection ─────────────────────────────────────────────────────

  it('collection: a normal CAS of an object read by get() succeeds and bumps the version', async () => {
    const c = coll();
    await c.put({ id: 'a', tenantId: 'tA', n: 1 });
    const cur = (await c.get('a'))!;
    expect(__readVersionOf(cur, key('a'))).toBe(1);
    const next = { ...cur, n: 2 };
    expect(await c.compareAndSwap(cur, next)).toBe(true);
    expect((await getV(key('a')))?.version).toBe(2);
    // The won swap's version is recorded for `next`, so a follow-up CAS of it
    // stays version-checked and succeeds.
    expect(__readVersionOf(next, key('a'))).toBe(2);
    expect(await c.compareAndSwap(next, { ...next, n: 3 })).toBe(true);
    expect((await getV(key('a')))?.version).toBe(3);
  });

  it('collection: a text ABA between get() and compareAndSwap makes the CAS fail', async () => {
    const c = coll();
    await c.put({ id: 'a', tenantId: 'tA', n: 1 });
    const stale = (await c.get('a'))!;
    // Another writer goes A → B → A through its own handle: same bytes, new version.
    const other = coll();
    await other.put({ id: 'a', tenantId: 'tA', n: 2 });
    await other.put({ id: 'a', tenantId: 'tA', n: 1 });
    expect(await s().kvGet(key('a'))).toBe(JSON.stringify(stale));

    expect(await c.compareAndSwap(stale, { ...stale, n: 99 })).toBe(false);
    expect(await c.get('a')).toEqual({ id: 'a', tenantId: 'tA', n: 1 });
    expect((await getV(key('a')))?.version).toBe(3);
  });

  it('collection: the same ABA is caught for objects read through list() and listByPrefix()', async () => {
    const c = coll();
    await c.put({ id: 'a', tenantId: 'tA', n: 1 });
    await c.put({ id: 'b', tenantId: 'tA', n: 1 });
    const [fromList] = (await c.list()).filter((r) => r.id === 'a');
    const [fromPrefix] = await c.listByPrefix('b');
    for (const id of ['a', 'b']) {
      await coll().put({ id, tenantId: 'tA', n: 2 });
      await coll().put({ id, tenantId: 'tA', n: 1 });
    }
    expect(await c.compareAndSwap(fromList!, { ...fromList!, n: 9 })).toBe(false);
    expect(await c.compareAndSwap(fromPrefix!, { ...fromPrefix!, n: 9 })).toBe(false);
  });

  it('collection: compareAndDelete of a stale object refuses a text ABA', async () => {
    const c = coll();
    await c.put({ id: 'del', tenantId: 'tA', n: 1 });
    const stale = (await c.get('del'))!;
    await coll().put({ id: 'del', tenantId: 'tA', n: 2 });
    await coll().put({ id: 'del', tenantId: 'tA', n: 1 });
    expect(await c.compareAndDelete(stale)).toBe(false);
    expect(await c.get('del')).not.toBeNull();
    const fresh = (await c.get('del'))!;
    expect(await c.compareAndDelete(fresh)).toBe(true);
    expect(await c.get('del')).toBeNull();
  });

  it('collection: a row object NOT read through the collection falls back to the text compare', async () => {
    const c = coll();
    await c.put({ id: 'a', tenantId: 'tA', n: 1 });
    const read = (await c.get('a'))!;
    const copy: Row = { ...read }; // byte-identical, but not the object the read returned
    expect(__readVersionOf(copy, key('a'))).toBeUndefined();
    await coll().put({ id: 'a', tenantId: 'tA', n: 2 });
    await coll().put({ id: 'a', tenantId: 'tA', n: 1 });
    // Text-only, as before P5: the ABA is not seen and the swap wins.
    expect(await c.compareAndSwap(copy, { ...copy, n: 5 })).toBe(true);
    expect(await c.get('a')).toEqual({ id: 'a', tenantId: 'tA', n: 5 });
  });

  it("collection: the caller's own put() of the read object forgets its version (no self-inflicted conflict)", async () => {
    const c = coll();
    await c.put({ id: 'a', tenantId: 'tA', n: 1 });
    const cur = (await c.get('a'))!;
    await c.put(cur); // unchanged re-put: the row's version moves to 2
    expect(__readVersionOf(cur, key('a'))).toBeUndefined();
    expect(await c.compareAndSwap(cur, { ...cur, n: 2 })).toBe(true);
  });

  it('collection: a version recorded under one key is never lent to another key', async () => {
    const c = coll();
    await c.put({ id: 'a', tenantId: 'tA', n: 1 });
    const read = (await c.get('a'))!;
    expect(__readVersionOf(read, key('a'))).toBe(1);
    expect(__readVersionOf(read, key('b'))).toBeUndefined();
  });

  it('collection: an indexed (tenantOf) collection checks the version too and repairs nothing it should not', async () => {
    const c = indexed();
    await c.put({ id: 'a', tenantId: 'tA', n: 1 });
    const stale = (await c.get('a'))!;
    await indexed().put({ id: 'a', tenantId: 'tA', n: 2 });
    await indexed().put({ id: 'a', tenantId: 'tA', n: 1 });
    expect(await c.compareAndSwap(stale, { ...stale, n: 7 })).toBe(false);
    expect(await c.listForTenantIndexed('tA')).toEqual([{ id: 'a', tenantId: 'tA', n: 1 }]);
    const fresh = (await c.get('a'))!;
    expect(await c.compareAndSwap(fresh, { ...fresh, n: 7 })).toBe(true);
    expect(await c.listForTenantIndexed('tA')).toEqual([{ id: 'a', tenantId: 'tA', n: 7 }]);
  });

  it('collection: concurrent CAS of the same read — exactly one wins', async () => {
    const c = coll();
    await c.put({ id: 'race', tenantId: 'tA', n: 0 });
    const readers = await Promise.all(Array.from({ length: 8 }, () => coll().get('race')));
    const results = await Promise.all(readers.map((r, i) => c.compareAndSwap(r!, { ...r!, n: i + 1 })));
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner = results.indexOf(true);
    expect(await c.get('race')).toEqual({ id: 'race', tenantId: 'tA', n: winner + 1 });
    expect((await getV(key('race')))?.version).toBe(2);
  });

  it('collection: one object handed to two callers (a single-flight read) never refuses the second over the first one\'s write', async () => {
    // Review (ADR 1180): the second caller did not own the read. Caller 1 rewrites
    // the row with byte-identical text (version 1 → 2); caller 2's CAS of the
    // SAME object must not lose over that version move. Pre-P5 it won text-only,
    // and it still must. Red when the read version is reusable by a second CAS.
    const c = coll();
    await c.put({ id: 'a', tenantId: 'tA', n: 1 });
    const inflight = c.get('a'); // one read, every waiter gets its result
    const [mine, theirs] = await Promise.all([inflight, inflight]);
    expect(mine).toBe(theirs);
    expect(await c.compareAndSwap(mine!, { ...mine! })).toBe(true); // same bytes
    expect((await getV(key('a')))?.version).toBe(2);
    expect(__readVersionOf(theirs, key('a'))).toBeUndefined();
    expect(await c.compareAndSwap(theirs!, { ...theirs!, n: 2 })).toBe(true);
    expect(await c.get('a')).toEqual({ id: 'a', tenantId: 'tA', n: 2 });
    // A shared object whose first CAS CHANGED the text still loses on text.
    const again = (await c.get('a'))!;
    expect(await c.compareAndSwap(again, { ...again, n: 3 })).toBe(true);
    expect(await c.compareAndSwap(again, { ...again, n: 4 })).toBe(false);
  });

  it('collection: the first CAS of a read is still version-checked, and consumes it', async () => {
    const c = coll();
    await c.put({ id: 'b', tenantId: 'tA', n: 1 });
    const stale = (await c.get('b'))!;
    await coll().put({ id: 'b', tenantId: 'tA', n: 2 });
    await coll().put({ id: 'b', tenantId: 'tA', n: 1 });
    expect(await c.compareAndSwap(stale, { ...stale, n: 9 })).toBe(false); // ABA caught
    expect(__readVersionOf(stale, key('b'))).toBeUndefined();
  });

  it('collection: KNOWN LIMIT — ABA across a delete + recreate is still guarded by text only (version restarts at 1)', async () => {
    // ADR 1180 open question: an insert starts at version 1, so a key deleted and
    // written again with byte-identical text is indistinguishable to a reader
    // that read it at version 1. This pins the limit P6 must remove before it
    // drops the text compare; it is NOT the behaviour P6 may ship with.
    const c = coll();
    await c.put({ id: 'fresh', tenantId: 'tA', n: 1 });
    const stale = (await c.get('fresh'))!;
    expect(__readVersionOf(stale, key('fresh'))).toBe(1);
    await coll().delete('fresh');
    await coll().put({ id: 'fresh', tenantId: 'tA', n: 1 });
    expect((await getV(key('fresh')))?.version).toBe(1);
    expect(await c.compareAndSwap(stale, { ...stale, n: 2 })).toBe(true);
  });
}
