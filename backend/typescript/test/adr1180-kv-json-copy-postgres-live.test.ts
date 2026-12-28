/**
 * ADR 1180 P7 (D5, DOC-10) — the JSONB copy of each `host_ext_kv` value, on
 * REAL Postgres: every write path that sets `v` sets `v_json`, a value that is
 * not JSON (or that jsonb refuses) leaves it NULL without failing the write,
 * `version` semantics are unchanged, and the `kv-json-copy` backfill fills rows
 * an old binary wrote, resumably, without writing them.
 *
 * Runs against `OPENWOP_PG_TEST_DSN` when set, else skips with a notice. Point
 * it at a database of its own (e.g. a fresh `CREATE DATABASE`): the backfill's
 * `remaining()` counts every row in the table. Every key it writes is under
 * `adr1180jsl`, deleted before and after.
 *
 * Live-infra: skipped in `npm run ci` (no DSN), so it is not sabotage-probed in
 * the gate.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { Storage } from '../src/storage/storage.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { MIGRATIONS } from '../src/storage/postgres/schema.js';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import {
  __resetBackfillsForTests,
  readBackfillState,
  runBackfillSlice,
  stateKey,
} from '../src/host/backfill/backfillRunner.js';
import { KV_JSON_COPY_BACKFILL_ID, kvJsonCopyBackfill, registerKvJsonCopyBackfill } from '../src/host/backfill/kvJsonCopyBackfill.js';
import { kvJsonVerifyBackfill } from '../src/host/backfill/kvJsonVerifyBackfill.js';

const dsn = process.env.OPENWOP_PG_TEST_DSN;
let storage: Storage | null = null;
let client: pg.Client | null = null;
const S = (): Storage => storage!;
const L = 'adr1180jsl';
const noSleep = { batchDelayMs: 0, sleep: async (): Promise<void> => {} };

interface RawRow { v: string; v_json: unknown; version: number; updated_at: string }

const raw = async (k: string): Promise<RawRow | null> => {
  const { rows } = await client!.query<{ v: string; v_json: unknown; version: string; updated_at: string }>(
    `SELECT v, v_json, version, updated_at FROM host_ext_kv WHERE k = $1`, [k]);
  const r = rows[0];
  return r ? { v: r.v, v_json: r.v_json, version: Number(r.version), updated_at: r.updated_at } : null;
};

const OVERFLOW = '{"n":1e200000}';

/** The invariant every write must keep: `v_json` is the parse of `v` when `v`
 *  is eligible JSON Postgres accepts, else NULL. */
/** KVJ-6 (grade fix) — no longer checks against `kvJsonCopyEligible`, the
 *  code under test. It asserts the one invariant that needs no oracle: a copy,
 *  when present, IS the stored value (NULL is always allowed). Whether a row
 *  has a copy is pinned by each call site's hard-coded `v_json` expectation. */
const expectCopyOf = async (k: string): Promise<RawRow> => {
  const r = (await raw(k))!;
  expect(r, k).not.toBeNull();
  if (r.v_json !== null) expect(r.v_json, k).toEqual(JSON.parse(r.v));
  return r;
};

/** What a binary from before mig 56 writes: no `v_json`. */
const oldBinaryInsert = async (k: string, v: string): Promise<void> => {
  await client!.query(
    `INSERT INTO host_ext_kv (k, v, updated_at) VALUES ($1, $2, $3)
     ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, updated_at = EXCLUDED.updated_at`,
    [k, v, new Date().toISOString()],
  );
};

const cleanup = async (): Promise<void> => {
  await client?.query(`DELETE FROM host_ext_kv WHERE k LIKE '%${L}%'`);
};

beforeAll(async () => {
  if (!dsn) {
    console.warn('[adr1180-kv-json-copy-postgres-live] no OPENWOP_PG_TEST_DSN — skipping.');
    return;
  }
  storage = await openPostgresStorage(dsn);
  client = new pg.Client({ connectionString: dsn });
  await client.connect();
  await cleanup();
});

afterAll(async () => {
  await cleanup();
  await client?.end();
  await storage?.close();
});

describe.skipIf(!dsn)('ADR 1180 P7 — postgres live', () => {
  beforeEach(async () => {
    await cleanup();
    __resetBackfillsForTests();
    initHostExtPersistence(S());
  });

  it('mig 56 adds a nullable jsonb v_json with no default, and re-running it is a no-op', async () => {
    const col = async (): Promise<unknown> => (await client!.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'host_ext_kv' AND column_name = 'v_json'`)).rows;
    expect(await col()).toEqual([{ data_type: 'jsonb', is_nullable: 'YES', column_default: null }]);
    await MIGRATIONS[56]!(client!);
    await MIGRATIONS[56]!(client!);
    expect(await col()).toEqual([{ data_type: 'jsonb', is_nullable: 'YES', column_default: null }]);
  });

  it('KVJ-3: the guard trigger only fires for a row that HAS a copy (WHEN OLD.v_json IS NOT NULL)', async () => {
    const def = (await client!.query<{ def: string }>(
      `SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = 'host_ext_kv'::regclass AND tgname = 'host_ext_kv_vjson_guard'`)).rows[0]?.def ?? '';
    expect(def).toMatch(/WHEN \(\(?old\.v_json IS NOT NULL\)?\)/i);
  });

  it('KVJ-1: a capped page never reads a value over the cap, and the separate count reports it', async () => {
    const big = `${L}:kvj1:b-big`;
    const small = `${L}:kvj1:a-small`;
    await oldBinaryInsert(big, JSON.stringify({ s: 'x'.repeat(200) }));
    await oldBinaryInsert(small, '{"s":"x"}');
    const page = await S().kvListWithoutJsonCopy!({ after: `${L}:kvj1:`, limit: 1000, maxBytes: 64 });
    expect(page.some((r) => r.key === small)).toBe(true);
    expect(page.some((r) => r.key === big)).toBe(false);
    expect(await S().kvCountJsonCopyTooLarge!({ after: `${L}:kvj1:`, upTo: `${L}:kvj1:~`, maxBytes: 64 })).toBe(1);
  });

  it('mig 56 installs the stale-copy guard trigger, and re-running it leaves exactly one', async () => {
    const triggers = async (): Promise<unknown> => (await client!.query(
      `SELECT tgname FROM pg_trigger WHERE tgrelid = 'host_ext_kv'::regclass AND NOT tgisinternal AND tgname = 'host_ext_kv_vjson_guard'`)).rows;
    expect(await triggers()).toEqual([{ tgname: 'host_ext_kv_vjson_guard' }]);
    await MIGRATIONS[56]!(client!);
    expect(await triggers()).toEqual([{ tgname: 'host_ext_kv_vjson_guard' }]);
  });

  it('an OLD binary that sets v alone clears the copy (plain UPDATE and the upsert DO UPDATE arm), so no stale copy survives', async () => {
    const a = `${L}:stale:a`;
    const b = `${L}:stale:b`;
    await S().kvSet(a, '{"n":1}');
    await S().kvSet(b, '{"n":1}');
    expect(await raw(a)).toMatchObject({ v_json: { n: 1 } });
    // The OLD SQL: an UPDATE that sets only `v` (and updated_at).
    await client!.query(`UPDATE host_ext_kv SET v = $1, updated_at = $2 WHERE k = $3`, ['{"n":2}', new Date().toISOString(), a]);
    expect(await raw(a)).toMatchObject({ v: '{"n":2}', v_json: null });
    // The OLD upsert: INSERT … ON CONFLICT DO UPDATE SET v.
    await oldBinaryInsert(b, '{"n":2}');
    expect(await raw(b)).toMatchObject({ v: '{"n":2}', v_json: null });
    // The backfill then refills both from the value each row holds now.
    expect(await S().kvFillJsonCopyBatch!([a, b])).toBe(2);
    expect(await raw(a)).toMatchObject({ v_json: { n: 2 } });
    expect(await raw(b)).toMatchObject({ v_json: { n: 2 } });
    // An old-binary write of the SAME bytes keeps the copy (still correct).
    await client!.query(`UPDATE host_ext_kv SET v = $1, updated_at = $2 WHERE k = $3`, ['{"n":2}', new Date().toISOString(), a]);
    expect(await raw(a)).toMatchObject({ v_json: { n: 2 } });
  });

  it('a new-binary write whose copy equals the old one is cleared (harmless) and the CAS result is unchanged', async () => {
    const k = `${L}:respaced`;
    expect(await S().kvCompareAndSwap(k, null, '{"n":1}')).toMatchObject({ swapped: true });
    // Same JSON value, different bytes: the new copy equals the old, so the
    // trigger cannot tell this write from an old binary's and clears it.
    expect(await S().kvCompareAndSwap(k, '{"n":1}', '{ "n": 1 }', undefined, 1)).toEqual({ swapped: true, actual: '{ "n": 1 }' });
    expect(await raw(k)).toMatchObject({ v: '{ "n": 1 }', v_json: null, version: 2 });
    // A real change gets its copy as before.
    await S().kvSet(k, '{"n":2}');
    expect(await expectCopyOf(k)).toMatchObject({ v_json: { n: 2 }, version: 3 });
  });

  it('a value over OPENWOP_KV_JSON_COPY_MAX_BYTES gets no copy, from a writer or the backfill', async () => {
    const saved = process.env.OPENWOP_KV_JSON_COPY_MAX_BYTES;
    process.env.OPENWOP_KV_JSON_COPY_MAX_BYTES = '64';
    try {
      const big = JSON.stringify({ s: 'x'.repeat(100) });
      const small = '{"s":"x"}';
      await S().kvSet(`${L}:cap:w-big`, big);
      await S().kvSet(`${L}:cap:w-small`, small);
      expect(await raw(`${L}:cap:w-big`)).toMatchObject({ v: big, v_json: null, version: 1 });
      expect(await raw(`${L}:cap:w-small`)).toMatchObject({ v_json: { s: 'x' } });
      // The backfill's fill checks octet_length on the row itself.
      await oldBinaryInsert(`${L}:cap:b-big`, big);
      expect(await S().kvFillJsonCopyBatch!([`${L}:cap:b-big`])).toBe(0);
      expect(await raw(`${L}:cap:b-big`)).toMatchObject({ v_json: null });
      // And a batch counts both oversized NULL rows (b-big, w-big) as tooLarge
      // and leaves them NULL. `>=`: the page also passes any other database
      // rows after the cursor.
      const page = await kvJsonCopyBackfill.runBatch(S(), `${L}:cap:a`, { batchSize: 1000 });
      expect(page.counters?.tooLarge ?? 0).toBeGreaterThanOrEqual(2);
      expect(await raw(`${L}:cap:b-big`)).toMatchObject({ v_json: null });
      expect(await raw(`${L}:cap:w-big`)).toMatchObject({ v_json: null });
    } finally {
      if (saved === undefined) delete process.env.OPENWOP_KV_JSON_COPY_MAX_BYTES;
      else process.env.OPENWOP_KV_JSON_COPY_MAX_BYTES = saved;
    }
  });

  it('kvSet writes the copy beside v, v keeps its exact bytes, and a later non-JSON write clears the copy', async () => {
    const k = `${L}:set`;
    const spaced = '{ "b" : [1, 2],  "a": "x" }';
    await S().kvSet(k, spaced);
    let r = await expectCopyOf(k);
    expect(r.v).toBe(spaced); // not jsonb's normalised text
    expect(r.v_json).toEqual({ a: 'x', b: [1, 2] });
    expect(r.version).toBe(1);

    await S().kvSet(k, 'opaque, not json');
    r = await expectCopyOf(k);
    expect(r).toMatchObject({ v: 'opaque, not json', v_json: null, version: 2 });

    await S().kvSet(k, '"a json string"');
    r = await expectCopyOf(k);
    expect(r).toMatchObject({ v_json: 'a json string', version: 3 });
  });

  it('a value jsonb refuses never fails the write: NUL escape, lone surrogate, numeric overflow', async () => {
    for (const [i, v] of ['{"s":"a\\u0000b"}', '{"s":"\\ud800"}', OVERFLOW].entries()) {
      const k = `${L}:refuse:${i}`;
      await S().kvSet(k, v);
      expect(await raw(k), v).toMatchObject({ v, v_json: null, version: 1 });
      await S().kvSet(k, v); // the update path too, and one bump per write
      expect(await raw(k), v).toMatchObject({ v, v_json: null, version: 2 });
    }
    // The NUL escape round-trips through v unchanged.
    expect(JSON.parse((await S().kvGet(`${L}:refuse:0`))!)).toEqual({ s: 'a\u0000b' });
  });

  it('compare-and-swap writes the copy (insert-if-absent, text-only, version-checked), and a lost swap leaves it alone', async () => {
    const k = `${L}:cas`;
    expect(await S().kvCompareAndSwap(k, null, '{"n":1}')).toMatchObject({ swapped: true });
    expect(await expectCopyOf(k)).toMatchObject({ v_json: { n: 1 }, version: 1 });

    expect(await S().kvCompareAndSwap(k, '{"n":1}', '{"n":2}')).toMatchObject({ swapped: true });
    expect(await expectCopyOf(k)).toMatchObject({ v_json: { n: 2 }, version: 2 });

    expect(await S().kvCompareAndSwap(k, '{"n":2}', '{"n":3}', undefined, 2)).toMatchObject({ swapped: true });
    expect(await expectCopyOf(k)).toMatchObject({ v_json: { n: 3 }, version: 3 });

    // Lost: wrong text, then right text with a stale version.
    expect(await S().kvCompareAndSwap(k, '{"n":2}', '{"n":9}')).toMatchObject({ swapped: false });
    expect(await S().kvCompareAndSwap(k, '{"n":3}', '{"n":9}', undefined, 2)).toMatchObject({ swapped: false });
    expect(await expectCopyOf(k)).toMatchObject({ v_json: { n: 3 }, version: 3 });

    // A swap to a non-JSON value, and to a value jsonb refuses (retry path).
    expect(await S().kvCompareAndSwap(k, '{"n":3}', 'raw', undefined, 3)).toMatchObject({ swapped: true });
    expect(await expectCopyOf(k)).toMatchObject({ v_json: null, version: 4 });
    expect(await S().kvCompareAndSwap(k, 'raw', OVERFLOW, undefined, 4)).toMatchObject({ swapped: true });
    expect(await raw(k)).toMatchObject({ v: OVERFLOW, v_json: null, version: 5 });
    // A refused value on insert-if-absent, too.
    expect(await S().kvCompareAndSwap(`${L}:cas2`, null, OVERFLOW)).toMatchObject({ swapped: true, actual: OVERFLOW });
    expect(await raw(`${L}:cas2`)).toMatchObject({ v_json: null, version: 1 });
    // A lost insert-if-absent changes nothing.
    expect(await S().kvCompareAndSwap(`${L}:cas2`, null, '{"x":1}')).toMatchObject({ swapped: false, actual: OVERFLOW });
    expect(await raw(`${L}:cas2`)).toMatchObject({ v: OVERFLOW, v_json: null, version: 1 });
  });

  it('DurableCollection put / compareAndSwap / putIfAbsent carry the copy, and the P5 version CAS still holds', async () => {
    const c = new DurableCollection<{ id: string; n: number }>(`${L}:coll`, (r) => r.id);
    await c.put({ id: 'a', n: 1 });
    expect(await expectCopyOf(`hostext:${L}:coll:a`)).toMatchObject({ v_json: { id: 'a', n: 1 }, version: 1 });

    const cur = (await c.get('a'))!;
    expect(await c.compareAndSwap(cur, { ...cur, n: 2 })).toBe(true);
    expect(await expectCopyOf(`hostext:${L}:coll:a`)).toMatchObject({ v_json: { id: 'a', n: 2 }, version: 2 });

    // ABA through the collection: a read, then an intervening same-bytes write.
    const stale = (await c.get('a'))!;
    await S().kvSet(`hostext:${L}:coll:a`, JSON.stringify({ id: 'a', n: 2 }));
    expect(await c.compareAndSwap(stale, { ...stale, n: 99 })).toBe(false);
    expect(await expectCopyOf(`hostext:${L}:coll:a`)).toMatchObject({ v_json: { id: 'a', n: 2 }, version: 3 });

    expect(await c.putIfAbsent({ id: 'b', n: 7 })).toBe(true);
    expect(await expectCopyOf(`hostext:${L}:coll:b`)).toMatchObject({ v_json: { id: 'b', n: 7 }, version: 1 });
  });

  it('the tenant fold rewrites the copy with the value (in place and on a key move), even for a value jsonb refuses', async () => {
    const c = new DurableCollection<{ id: string; tenantId: string }>(`${L}:fold`, (r) => r.id, undefined, (r) => r.tenantId);
    await c.put({ id: 'f1', tenantId: `anon:${L}-src` });
    // The marker the put wrote names the source tenant in its KEY, so the fold
    // MOVES it. A sibling marker whose value jsonb refuses (a marker value the
    // fold carries over as text) aborts the fold's transaction, which must
    // re-run without that copy instead of failing.
    const { rows: markers } = await client!.query<{ k: string }>(`SELECT k FROM host_ext_kv WHERE k LIKE $1`, [`hostextidx:${L}:fold:%`]);
    expect(markers).toHaveLength(1);
    const oddMarker = `${markers[0]!.k}-odd`;
    await S().kvSet(oddMarker, OVERFLOW);
    // An in-place value rewrite of a raw row: re-serialised by the fold.
    await S().kvSet(`hostext:${L}:fold:f2`, `{"id":"f2","tenantId":"anon:${L}-src","big":1e200000}`);
    await S().reassignTenant(`anon:${L}-src`, `${L}-dst`);

    expect(await c.get('f1')).toEqual({ id: 'f1', tenantId: `${L}-dst` });
    expect(await expectCopyOf(`hostext:${L}:fold:f1`)).toMatchObject({ v_json: { id: 'f1', tenantId: `${L}-dst` }, version: 2 });
    // The fold re-serialises the value (an overflowing number becomes null), so
    // the copy is of what it wrote.
    const f2 = await expectCopyOf(`hostext:${L}:fold:f2`);
    expect(f2.v).toContain(`${L}-dst`);
    expect(f2.v_json).toMatchObject({ tenantId: `${L}-dst` });
    expect(await raw(oddMarker)).toBeNull(); // moved
    const { rows: moved } = await client!.query<{ k: string; v: string; v_json: unknown }>(
      `SELECT k, v, v_json FROM host_ext_kv WHERE k LIKE $1 AND k LIKE '%-odd'`, [`hostextidx:${L}:fold:%`]);
    expect(moved).toEqual([expect.objectContaining({ v: OVERFLOW, v_json: null })]);
    // Every row the fold touched under this spec (markers moved by key included)
    // holds the copy of its CURRENT value.
    const { rows } = await client!.query<{ k: string }>(`SELECT k FROM host_ext_kv WHERE k LIKE $1`, [`%${L}%`]);
    expect(rows.some((r) => r.k.startsWith('hostextidx:') && r.k.includes(`${L}-dst`))).toBe(true);
    for (const r of rows) await expectCopyOf(r.k);
  });

  it('ADR 1180 D5: the verification sweep clears a stale copy and an uncastable value\'s copy, keeps a true one, and writes nothing else', async () => {
    const good = `${L}:vf:a-good`;
    const stale = `${L}:vf:b-stale`;
    const broken = `${L}:vf:c-broken`;
    await S().kvSet(good, '{"a":1}');
    await S().kvSet(stale, '{"b":2}');
    await oldBinaryInsert(broken, OVERFLOW);
    // A copy written before the guard trigger: the column alone, out of step with v.
    await client!.query(`UPDATE host_ext_kv SET v_json = '{"b":3}'::jsonb WHERE k = $1`, [stale]);
    await client!.query(`UPDATE host_ext_kv SET v_json = '{"n":1}'::jsonb WHERE k = $1`, [broken]);
    expect((await raw(stale))!.v_json).toEqual({ b: 3 });
    expect((await raw(broken))!.v_json).toEqual({ n: 1 });
    const before = { good: (await raw(good))!, stale: (await raw(stale))!, broken: (await raw(broken))! };
    // Pages of two, so the sweep crosses a page edge and takes the row-by-row
    // path for the page holding the value Postgres refuses to cast.
    let cursor: string | null = `${L}:vf:`;
    let cleared = 0;
    let checked = 0;
    do {
      const r = await kvJsonVerifyBackfill.runBatch(S(), cursor, { batchSize: 2 });
      cleared += r.counters?.cleared ?? 0;
      checked += r.counters?.checked ?? 0;
      cursor = r.cursor !== null && r.cursor.startsWith(`${L}:vf:`) ? r.cursor : null;
    } while (cursor !== null);
    expect(checked).toBeGreaterThanOrEqual(3);
    expect(cleared).toBeGreaterThanOrEqual(2);
    expect((await raw(good))!.v_json).toEqual({ a: 1 });
    expect((await raw(stale))!.v_json).toBeNull();
    expect((await raw(broken))!.v_json).toBeNull();
    // A clear is not a write: value, version and write time are as they were.
    for (const [k, b] of [[good, before.good], [stale, before.stale], [broken, before.broken]] as const) {
      const now = (await raw(k))!;
      expect([now.v, now.version, now.updated_at], k).toEqual([b.v, b.version, b.updated_at]);
    }
    // A second pass finds nothing left to clear on these rows.
    const again = await kvJsonVerifyBackfill.runBatch(S(), `${L}:vf:`, { batchSize: 10 });
    expect(again.counters?.cleared).toBe(0);
  });

  describe('the kv-json-copy backfill', () => {
    const keys = {
      obj: `${L}:bf:a-obj`,
      arr: `${L}:bf:b-arr`,
      scalar: `${L}:bf:c-scalar`,
      opaque: `${L}:bf:d-opaque`,
      nul: `${L}:bf:e-nul`,
      overflow: `${L}:bf:f-overflow`,
      obj2: `${L}:bf:g-obj2`,
    };
    const seed: Record<string, string> = {
      [keys.obj]: '{ "a": 1 }',
      [keys.arr]: '[1,"two"]',
      [keys.scalar]: '42',
      [keys.opaque]: 'opaque',
      [keys.nul]: '{"s":"\\u0000"}',
      [keys.overflow]: OVERFLOW,
      [keys.obj2]: '{"b":true}',
    };

    // Drain whatever else is in the database first (a dedicated database
    // has only this run's rows), so the counts below are this spec's own.
    let baseRemaining = 0;
    beforeEach(async () => {
      let cursor: string | null = null;
      do { cursor = (await kvJsonCopyBackfill.runBatch(S(), cursor, { batchSize: 500 })).cursor; } while (cursor !== null);
      baseRemaining = (await kvJsonCopyBackfill.remaining!(S())) ?? 0;
      await S().setAppMeta(stateKey(KV_JSON_COPY_BACKFILL_ID), '{}');
      for (const [k, v] of Object.entries(seed)) await oldBinaryInsert(k, v);
    });

    const snapshot = async (): Promise<Record<string, RawRow>> => {
      const out: Record<string, RawRow> = {};
      for (const k of Object.values(keys)) out[k] = (await raw(k))!;
      return out;
    };

    it('old-binary rows start with no copy, and remaining() counts the object/array ones', async () => {
      for (const k of Object.values(keys)) expect(await raw(k)).toMatchObject({ v_json: null, version: 0 });
      // obj, arr, nul, overflow, obj2 start with { or [. KVJ-6: the NUL escape is
      // refused by the writers' rule for good, so it is not counted.
      expect(await kvJsonCopyBackfill.remaining!(S())).toBe(baseRemaining + 4);
    });

    it('fills every eligible row from its own v without writing it, and counts what it skips', async () => {
      const before = await snapshot();
      expect(registerKvJsonCopyBackfill(S())).toBe(true);
      const out = await runBackfillSlice(S(), kvJsonCopyBackfill, { ...noSleep, batchSize: 3 });
      expect(out.outcome).toBe('done');
      const after = await snapshot();
      expect(after[keys.obj]!.v_json).toEqual({ a: 1 });
      expect(after[keys.arr]!.v_json).toEqual([1, 'two']);
      expect(after[keys.scalar]!.v_json).toBe(42);
      expect(after[keys.obj2]!.v_json).toEqual({ b: true });
      for (const k of [keys.opaque, keys.nul, keys.overflow]) expect(after[k]!.v_json, k).toBeNull();
      for (const k of Object.values(keys)) {
        expect(after[k]!.v, k).toBe(before[k]!.v);
        expect(after[k]!.version, k).toBe(before[k]!.version);
        expect(after[k]!.updated_at, k).toBe(before[k]!.updated_at);
      }
      const state = await readBackfillState(S(), KV_JSON_COPY_BACKFILL_ID);
      expect(state.status).toBe('done');
      // The overflow starts with `{` and can never be copied: it stays counted
      // (SQL cannot tell it apart without the cast), so the runner took its one
      // re-check pass and then finished (never stuck). KVJ-6: the NUL escape is
      // known-refused and no longer counted.
      expect(await kvJsonCopyBackfill.remaining!(S())).toBe(baseRemaining + 1);
      expect(state.rechecks).toBe(1);
      // Counters are the LAST pass's (the runner resets them per pass): by then
      // nothing was left to copy; opaque + the NUL escape are not eligible, and
      // the overflow is eligible in Node, refused by Postgres, and skipped by
      // the row-by-row retry.
      expect(state.counters.copied).toBe(0);
      expect(state.counters.notJson).toBeGreaterThanOrEqual(2);
      expect(state.counters.skipped).toBeGreaterThanOrEqual(1);
    });

    it('resumes from its saved cursor after the runner is rebuilt', async () => {
      let t = 0;
      const first = await runBackfillSlice(S(), kvJsonCopyBackfill, { ...noSleep, batchSize: 2, sliceMs: 0, now: () => (t += 1) });
      expect(first).toMatchObject({ outcome: 'yielded', batches: 1, processed: 2 });
      const mid = await readBackfillState(S(), KV_JSON_COPY_BACKFILL_ID);
      expect(mid).toMatchObject({ status: 'running' });
      expect(mid.cursor).not.toBeNull();

      __resetBackfillsForTests();
      expect(registerKvJsonCopyBackfill(S())).toBe(true);
      const rest = await runBackfillSlice(S(), kvJsonCopyBackfill, { ...noSleep, batchSize: 2 });
      expect(rest.outcome).toBe('done');
      const state = await readBackfillState(S(), KV_JSON_COPY_BACKFILL_ID);
      expect(state.batches).toBe(mid.batches + rest.batches);
      for (const k of Object.values(keys)) await expectCopyOf(k);
    });

    it('a write between the job\'s read and its fill: the fill copies what the row holds NOW, never what the job read', async () => {
      const page = await S().kvListWithoutJsonCopy!({ limit: 1000 });
      for (const k of [keys.obj, keys.obj2, keys.arr]) expect(page.some((r) => r.key === k), k).toBe(true);
      // A new binary rewrites obj (sets its own copy) …
      await S().kvSet(keys.obj, '{"a":"new"}');
      // … an OLD binary rewrites obj2 to a non-JSON value (no copy) …
      await oldBinaryInsert(keys.obj2, 'not json any more');
      // … and an OLD binary rewrites arr to different JSON (no copy).
      await oldBinaryInsert(keys.arr, '{"rewritten":true}');
      const n = await S().kvFillJsonCopyBatch!([keys.obj, keys.obj2, keys.arr]);
      expect(n).toBe(1);
      expect(await raw(keys.obj)).toMatchObject({ v_json: { a: 'new' }, version: 1 });
      expect(await raw(keys.obj2)).toMatchObject({ v: 'not json any more', v_json: null });
      expect(await raw(keys.arr)).toMatchObject({ v: '{"rewritten":true}', v_json: { rewritten: true } });
    });

    it('a fill is idempotent and a filled row is no longer listed', async () => {
      expect(await S().kvFillJsonCopyBatch!([keys.arr])).toBe(1);
      expect(await S().kvFillJsonCopyBatch!([keys.arr])).toBe(0);
      expect(await raw(keys.arr)).toMatchObject({ v_json: [1, 'two'], version: 0 });
      expect((await S().kvListWithoutJsonCopy!({ limit: 1000 })).some((r) => r.key === keys.arr)).toBe(false);
    });
  });
});
