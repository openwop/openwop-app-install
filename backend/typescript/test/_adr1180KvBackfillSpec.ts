/**
 * ADR 1180 P3 — the shared behaviour of the `ns` / `tenant_id` stamp backfill
 * (`kv-namespace-stamp`), run against the sqlite file adapter and live
 * Postgres. Each lane supplies the Storage under test and a RAW row reader,
 * because the Storage read API deliberately does not return the columns yet.
 *
 * Rows are seeded with a plain `kvSet` and no meta, which is exactly what a row
 * written before the columns existed looks like to this job: `ns` and
 * `tenant_id` NULL. The assertions read the columns raw.
 *
 * ADR 1220 P4 adds the `kv-expiry-stamp` cases at the end: a class row gets
 * `updated_at + window`, an `expiresOf` row what it returns, a permanent row
 * nothing; `v`, `version` and `updated_at` never move; a writer's stamp beats a
 * stale one; a new unstamped row reopens the done job. Red when the stamp is a
 * write, ignores the guard, or reads the window from the wrong place.
 */
import { beforeEach, expect, it } from 'vitest';
import type { KvStamp, Storage } from '../src/storage/storage.js';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import {
  __resetBackfillsForTests,
  readBackfillState,
  runBackfillSlice,
  stateKey,
} from '../src/host/backfill/backfillRunner.js';
import { KV_NAMESPACE_BACKFILL_ID, kvNamespaceBackfill, registerKvNamespaceBackfill } from '../src/host/backfill/kvNamespaceBackfill.js';
import { registeredHostExtPrefixes } from '../src/host/hostExtPersistence.js';
import { declareCollection } from '../src/host/dataCatalog.js';
import { KV_EXPIRY_WINDOWS_META, kvExpiryBackfill, kvExpiryRestampBackfill } from '../src/host/backfill/kvExpiryBackfill.js';
import { registerExpiresOf, setNamespaceRetentionWindow } from '../src/host/hostExtPersistence.js';

export interface RawStampRow {
  v: string;
  ns: string | null;
  tenant_id: string | null;
  version: number;
  updated_at: string;
}

export interface KvBackfillLane {
  storage: () => Storage;
  raw: (key: string) => Promise<RawStampRow | null>;
  /** Deletes every key the lane wrote (a shared database must start clean). */
  clear: (keys: readonly string[]) => Promise<void>;
  /** Per-lane name so a shared live database never collides. */
  ns: string;
  /** ADR 1220 P4 — the raw `expires_at` column of one row. */
  expiresAt: (key: string) => Promise<string | null>;
}

interface Owned { id: string; tenantId: string }

const noSleep = { batchDelayMs: 0, sleep: async (): Promise<void> => {} };

export function defineKvBackfillSpec(lane: KvBackfillLane): void {
  const L = lane.ns;
  // A parent and a child whose name extends it with a colon: the child's rows
  // must resolve to the child (longest match), the parent's to the parent.
  const parentName = `${L}:workflow`;
  const childName = `${L}:workflow:ownership`;
  const deepName = `${L}:workflow:ownership:audit`;
  const tenantName = `${L}:tenanted`;
  const validOwned = (x: unknown): Owned | null =>
    typeof x === 'object' && x !== null && typeof (x as Owned).id === 'string' && typeof (x as Owned).tenantId === 'string' ? (x as Owned) : null;
  const build = (): void => {
    new DurableCollection<Owned>(parentName, (r) => r.id);
    new DurableCollection<Owned>(childName, (r) => r.id);
    new DurableCollection<Owned>(deepName, (r) => r.id);
    new DurableCollection<Owned>(tenantName, (r) => r.id, validOwned, (r) => r.tenantId);
  };

  const k = {
    parent: `hostext:${parentName}:p1`,
    child: `hostext:${childName}:c1`,
    deep: `hostext:${deepName}:d1`,
    tenant: `hostext:${tenantName}:t1`,
    tenantEmpty: `hostext:${tenantName}:t2`,
    tenantInvalid: `hostext:${tenantName}:t3`,
    // a NON-tenant collection whose JSON carries a tenantId: never guessed
    plainWithTenantJson: `hostext:${childName}:c2`,
    ghost: `hostext:${L}ghost:g1`,
    other: `${L}raw:o1`,
  };
  const seed: Record<string, string> = {
    [k.parent]: JSON.stringify({ id: 'p1', tenantId: 'tP' }),
    [k.child]: JSON.stringify({ id: 'c1' }),
    [k.deep]: JSON.stringify({ id: 'd1' }),
    [k.tenant]: JSON.stringify({ id: 't1', tenantId: 'tenant-A' }),
    [k.tenantEmpty]: JSON.stringify({ id: 't2', tenantId: '' }),
    [k.tenantInvalid]: JSON.stringify({ id: 't3' }),
    [k.plainWithTenantJson]: JSON.stringify({ id: 'c2', tenantId: 'tC' }),
    [k.ghost]: JSON.stringify({ id: 'g1', tenantId: 'tG' }),
    [k.other]: 'opaque',
  };
  const all = Object.keys(seed);

  // The live lane may share its database with other test files (review,
  // ADR 1180): their rows must not move this spec's counts. Before seeding,
  // every foreign row this registry can stamp is stamped (a stamp is what the
  // job would do anyway), and what is left unstamped is counted as the
  // baseline. Every count below is this spec's rows PLUS that baseline.
  const base = { remaining: 0, unmatched: 0, nonCollection: 0 };
  const drainForeign = async (s: Storage): Promise<void> => {
    let cursor: string | null = null;
    do {
      cursor = (await kvNamespaceBackfill.runBatch(s, cursor, { batchSize: 500 })).cursor;
    } while (cursor !== null);
    base.unmatched = 0;
    base.nonCollection = 0;
    let after: string | undefined;
    for (;;) {
      const page = await s.kvListUnstamped!({ after, limit: 500 });
      for (const row of page) {
        if (row.key.startsWith('hostext:')) base.unmatched += 1; else base.nonCollection += 1;
      }
      if (page.length < 500) break;
      after = page[page.length - 1]!.key;
    }
    base.remaining = (await kvNamespaceBackfill.remaining!(s)) ?? 0;
  };

  beforeEach(async () => {
    __resetBackfillsForTests();
    initHostExtPersistence(lane.storage());
    build();
    await lane.clear(all);
    await drainForeign(lane.storage());
    await lane.storage().setAppMeta(stateKey(KV_NAMESPACE_BACKFILL_ID), '{}');
    for (const [key, v] of Object.entries(seed)) await lane.storage().kvSet(key, v); // no meta: NULL stamps
  });

  const snapshot = async (): Promise<Record<string, RawStampRow>> => {
    const out: Record<string, RawStampRow> = {};
    for (const key of all) out[key] = (await lane.raw(key))!;
    return out;
  };

  it('seeds start unstamped (the pre-column shape)', async () => {
    for (const key of all) expect(await lane.raw(key)).toMatchObject({ ns: null, tenant_id: null });
  });

  it('runs to completion: longest-prefix ns, tenant only from tenantOf, unmatched left NULL and counted, value and version untouched', async () => {
    const before = await snapshot();
    expect(await kvNamespaceBackfill.remaining!(lane.storage())).toBe(base.remaining + 7);
    expect(registerKvNamespaceBackfill(lane.storage())).toBe(true);
    const out = await runBackfillSlice(lane.storage(), kvNamespaceBackfill, { ...noSleep, batchSize: 3 });
    expect(out.outcome).toBe('done');

    const after = await snapshot();
    expect(after[k.parent]).toMatchObject({ ns: parentName, tenant_id: null });
    expect(after[k.child]).toMatchObject({ ns: childName, tenant_id: null });
    expect(after[k.deep]).toMatchObject({ ns: deepName, tenant_id: null });
    expect(after[k.tenant]).toMatchObject({ ns: tenantName, tenant_id: 'tenant-A' });
    expect(after[k.tenantEmpty]).toMatchObject({ ns: tenantName, tenant_id: null });
    expect(after[k.tenantInvalid]).toMatchObject({ ns: tenantName, tenant_id: null });
    expect(after[k.plainWithTenantJson]).toMatchObject({ ns: childName, tenant_id: null });
    expect(after[k.ghost]).toMatchObject({ ns: null, tenant_id: null });
    expect(after[k.other]).toMatchObject({ ns: null, tenant_id: null });
    for (const key of all) {
      expect(after[key]!.v, key).toBe(before[key]!.v);
      expect(after[key]!.version, key).toBe(before[key]!.version);
      expect(after[key]!.updated_at, key).toBe(before[key]!.updated_at);
    }

    const state = await readBackfillState(lane.storage(), KV_NAMESPACE_BACKFILL_ID);
    expect(state.status).toBe('done');
    // This spec's ghost and raw key on top of the baseline (foreign rows the
    // registry cannot stamp; zero on a fresh database).
    // A foreign row under a declared-but-unbuilt namespace is `deferred`, not
    // `unmatched`, so the baseline compares against their sum. The job's own
    // state row is non-collection and may land after the baseline: at least.
    expect(state.counters).toMatchObject({ stamped: 7, withTenant: 1 });
    expect((state.counters.unmatched ?? 0) + (state.counters.deferred ?? 0)).toBe(base.unmatched + 1);
    expect(state.counters.nonCollection).toBeGreaterThanOrEqual(base.nonCollection + 1);
    // Unmatched rows do not hold the conversion open.
    expect(await kvNamespaceBackfill.remaining!(lane.storage())).toBe(base.remaining);
    expect(registeredHostExtPrefixes()).toContain(`hostext:${childName}:`);
  });

  it('resumes from its saved cursor after the runner is rebuilt', async () => {
    let t = 0;
    const first = await runBackfillSlice(lane.storage(), kvNamespaceBackfill, { ...noSleep, batchSize: 2, sliceMs: 0, now: () => (t += 1) });
    expect(first).toMatchObject({ outcome: 'yielded', batches: 1, processed: 2 });
    const mid = await readBackfillState(lane.storage(), KV_NAMESPACE_BACKFILL_ID);
    expect(mid.status).toBe('running');
    expect(mid.cursor).not.toBeNull();

    // A new process: nothing in memory survives but the registry the modules rebuild.
    __resetBackfillsForTests();
    build();
    expect(registerKvNamespaceBackfill(lane.storage())).toBe(true);
    const rest = await runBackfillSlice(lane.storage(), kvNamespaceBackfill, { ...noSleep, batchSize: 2 });
    expect(rest.outcome).toBe('done');
    const state = await readBackfillState(lane.storage(), KV_NAMESPACE_BACKFILL_ID);
    expect(state.batches).toBe(mid.batches + rest.batches);
    expect(await kvNamespaceBackfill.remaining!(lane.storage())).toBe(base.remaining);
    expect(await lane.raw(k.deep)).toMatchObject({ ns: deepName });
    expect(await lane.raw(k.tenant)).toMatchObject({ ns: tenantName, tenant_id: 'tenant-A' });
  });

  it('a concurrent write between list and stamp keeps the writer\'s stamp', async () => {
    const s = lane.storage();
    const page = await s.kvListUnstamped!({ limit: 1000 });
    const read = page.find((r) => r.key === k.tenant)!;
    const readChild = page.find((r) => r.key === k.child)!;
    expect(read).toBeDefined();

    // A writer that stamps (a collection write) lands after our read …
    await s.kvSet(k.tenant, JSON.stringify({ id: 't1', tenantId: 'tenant-W' }), { ns: 'writer-ns', tenantId: 'tenant-W' });
    // … and a raw writer that rewrites a value WITHOUT a stamp.
    await s.kvSet(k.child, JSON.stringify({ id: 'c1', moved: true }));
    const writerVersion = (await lane.raw(k.tenant))!.version;

    const stale: KvStamp[] = [
      { key: k.tenant, ns: tenantName, tenantId: 'tenant-A', expect: { version: read.version, updatedAt: read.updatedAt } },
      { key: k.child, ns: childName, tenantId: 'stale-tenant', expect: { version: readChild.version, updatedAt: readChild.updatedAt } },
    ];
    await s.kvStampBatch!(stale);

    expect(await lane.raw(k.tenant)).toMatchObject({ ns: 'writer-ns', tenant_id: 'tenant-W', version: writerVersion });
    expect(JSON.parse((await s.kvGet(k.tenant))!)).toEqual({ id: 't1', tenantId: 'tenant-W' });
    // ns comes from the key, so it is still filled; the tenant came from a value
    // that has since changed, so it is refused.
    expect(await lane.raw(k.child)).toMatchObject({ ns: childName, tenant_id: null });
  });

  it('a stamp on an unchanged row fills NULLs only, and re-running it is a no-op', async () => {
    const s = lane.storage();
    const page = await s.kvListUnstamped!({ limit: 1000 });
    const read = page.find((r) => r.key === k.tenant)!;
    const stamp: KvStamp = { key: k.tenant, ns: tenantName, tenantId: 'tenant-A', expect: { version: read.version, updatedAt: read.updatedAt } };
    await s.kvStampBatch!([stamp]);
    const once = await lane.raw(k.tenant);
    await s.kvStampBatch!([{ ...stamp, ns: 'other', tenantId: 'other' }]);
    expect(await lane.raw(k.tenant)).toEqual(once);
    expect(once).toMatchObject({ ns: tenantName, tenant_id: 'tenant-A', version: read.version });
    // A stamped row is no longer listed.
    expect((await s.kvListUnstamped!({ limit: 1000 })).some((r) => r.key === k.tenant)).toBe(false);
  });

  // KV-3 (grade-data): a row of a tenantOf collection stamped with `ns` but no
  // tenant (a raw write that passed `ns` only) used to be invisible to the job,
  // which listed and counted only `ns IS NULL`.
  it('stamps the tenant on a row that has ns but no tenant_id, and counts it as work left until then', async () => {
    const s = lane.storage();
    const nsOnly = `hostext:${tenantName}:n1`;
    const nsOnlyNoTenant = `hostext:${tenantName}:n2`;
    await lane.clear([nsOnly, nsOnlyNoTenant]);
    try {
      await s.kvSet(nsOnly, JSON.stringify({ id: 'n1', tenantId: 'tenant-N' }), { ns: tenantName });
      await s.kvSet(nsOnlyNoTenant, JSON.stringify({ id: 'n2' }), { ns: tenantName });
      expect(await lane.raw(nsOnly)).toMatchObject({ ns: tenantName, tenant_id: null });
      const before = (await lane.raw(nsOnly))!;
      // The 7 seeded rows a batch stamps, plus ONLY the ns-only row whose tenantOf
      // yields a tenant: the one that yields none never holds the conversion open.
      expect(await kvNamespaceBackfill.remaining!(s)).toBe(base.remaining + 8);

      expect(registerKvNamespaceBackfill(s)).toBe(true);
      const out = await runBackfillSlice(s, kvNamespaceBackfill, { ...noSleep, batchSize: 3 });
      expect(out.outcome).toBe('done');

      expect(await lane.raw(nsOnly)).toMatchObject({ ns: tenantName, tenant_id: 'tenant-N', version: before.version, v: before.v });
      expect(await lane.raw(nsOnlyNoTenant)).toMatchObject({ ns: tenantName, tenant_id: null });
      const state = await readBackfillState(s, KV_NAMESPACE_BACKFILL_ID);
      expect(state.counters).toMatchObject({ stamped: 8, withTenant: 2, tenantOnly: 1 });
      // ≥: the seeded t2/t3 rows become ns-only-no-tenant once stamped, and a
      // re-check pass (if one runs) sees them again.
      expect(state.counters.noTenant ?? 0).toBeGreaterThanOrEqual(1);
      expect(await kvNamespaceBackfill.remaining!(s)).toBe(base.remaining);
    } finally {
      await lane.clear([nsOnly, nsOnlyNoTenant]);
    }
  });

  it('KV-NEW-1: a value over the cap is never read: ns from the key, no tenant from content, counted oversize', async () => {
    const s = lane.storage();
    const big = `hostext:${tenantName}:big1`;
    const small = `hostext:${tenantName}:small1`;
    await lane.clear([big, small]);
    const prev = process.env.OPENWOP_KV_STAMP_MAX_BYTES;
    process.env.OPENWOP_KV_STAMP_MAX_BYTES = '200';
    try {
      // A multi-byte payload: 150 characters, 300+ UTF-8 bytes (the cap counts bytes).
      await s.kvSet(big, JSON.stringify({ id: 'big1', tenantId: 'tenant-B', bytes: 'é'.repeat(150) }));
      await s.kvSet(small, JSON.stringify({ id: 'small1', tenantId: 'tenant-S' }));
      // The page itself carries no value for the big row.
      const page = await s.kvListUnstamped!({ after: `hostext:${tenantName}:b`, limit: 10, maxBytes: 200 });
      expect(page.find((r) => r.key === big)).toMatchObject({ value: '', oversize: true });
      expect(page.find((r) => r.key === small)?.oversize).toBeUndefined();
      expect(page.find((r) => r.key === small)?.value).toContain('tenant-S');
      expect(registerKvNamespaceBackfill(s)).toBe(true);
      const out = await runBackfillSlice(s, kvNamespaceBackfill, { ...noSleep, batchSize: 3 });
      expect(out.outcome).toBe('done');
      expect(await lane.raw(big)).toMatchObject({ ns: tenantName, tenant_id: null });
      expect(await lane.raw(small)).toMatchObject({ ns: tenantName, tenant_id: 'tenant-S' });
      const state = await readBackfillState(s, KV_NAMESPACE_BACKFILL_ID);
      expect(state.counters.oversize ?? 0).toBeGreaterThanOrEqual(1);
      // The oversize row never holds the conversion open.
      expect(await kvNamespaceBackfill.remaining!(s)).toBe(base.remaining);
    } finally {
      if (prev === undefined) delete process.env.OPENWOP_KV_STAMP_MAX_BYTES; else process.env.OPENWOP_KV_STAMP_MAX_BYTES = prev;
      await lane.clear([big, small]);
    }
  });

  // Review (ADR 1180): a stamp cannot be cleared, so a row under a nested
  // namespace that is declared but not yet constructed must NOT take the
  // parent's ns. Last in the spec: it constructs the child, and the registry
  // has no unregister.
  it('defers a row under a declared-but-unconstructed child, then stamps it with the child ns once built', async () => {
    const s = lane.storage();
    const lazyName = `${L}:workflow:lazy`;
    const lazyKey = `hostext:${lazyName}:z1`;
    declareCollection(lazyName, {
      owner: 'host', description: 'A lazily built child of the parent (test).', tenantKey: 'host-global',
      pii: [], erasure: 'not-subject-keyed', retention: { kind: 'scratch', hours: 1 },
    });
    expect(registeredHostExtPrefixes()).not.toContain(`hostext:${lazyName}:`);
    await lane.clear([lazyKey]);
    await s.kvSet(lazyKey, JSON.stringify({ id: 'z1' }));
    try {
      expect(registerKvNamespaceBackfill(s)).toBe(true);
      const first = await kvNamespaceBackfill.runBatch(s, null, { batchSize: 1000 });
      expect(first.counters?.deferred ?? 0).toBeGreaterThanOrEqual(1); // + any foreign deferred row
      // Not the parent's ns: still NULL, still counted as work left.
      expect(await lane.raw(lazyKey)).toMatchObject({ ns: null, tenant_id: null });
      expect(await lane.raw(k.parent)).toMatchObject({ ns: parentName });
      expect(await kvNamespaceBackfill.remaining!(s)).toBe(base.remaining + 1);

      new DurableCollection<Owned>(lazyName, (r) => r.id);
      const second = await kvNamespaceBackfill.runBatch(s, null, { batchSize: 1000 });
      expect(second.counters?.deferred ?? 0).toBe((first.counters?.deferred ?? 0) - 1);
      expect(await lane.raw(lazyKey)).toMatchObject({ ns: lazyName, tenant_id: null });
      expect(await kvNamespaceBackfill.remaining!(s)).toBe(base.remaining);
    } finally {
      await lane.clear([lazyKey]);
    }
  });

  // ─── ADR 1220 D4 / P4 — kv-expiry-stamp ────────────────────────────────────
  const DAY = 86_400_000;
  const classNs = `${L}:expclass`;
  const compNs = `${L}:expcomp`;
  const permNs = `${L}:expperm`;
  const ek = {
    c1: `hostext:${classNs}:a`, c2: `hostext:${classNs}:b`, c3: `hostext:${classNs}:c`,
    v1: `hostext:${compNs}:x`, v2: `hostext:${compNs}:y`, p1: `hostext:${permNs}:z`,
  };
  const walkExpiry = async (s: Storage): Promise<void> => {
    let cursor: string | null = null;
    let guard = 0;
    do {
      cursor = (await kvExpiryBackfill.runBatch(s, cursor, { batchSize: 2 })).cursor;
      guard += 1;
    } while (cursor !== null && guard < 100_000);
  };

  it('ADR 1220 P4: stamps updated_at + window, or what expiresOf returns; permanent gets nothing; v, version and updated_at untouched', async () => {
    const s = lane.storage();
    await lane.clear(Object.values(ek));
    setNamespaceRetentionWindow(classNs, DAY);
    registerExpiresOf<{ until?: string }>(compNs, (r) => r.until);
    try {
      await s.kvSet(ek.c1, JSON.stringify({ id: 'a' }), { ns: classNs });
      await s.kvSet(ek.c2, JSON.stringify({ id: 'b' }), { ns: classNs });
      await s.kvSet(ek.v1, JSON.stringify({ id: 'x', until: '2031-01-01T00:00:00.000Z' }), { ns: compNs });
      await s.kvSet(ek.v2, JSON.stringify({ id: 'y' }), { ns: compNs }); // expiresOf gives no instant
      await s.kvSet(ek.p1, JSON.stringify({ id: 'z' }), { ns: permNs }); // no window, no expiresOf
      for (const key of Object.values(ek).filter((x) => x !== ek.c3)) expect(await lane.expiresAt(key)).toBeNull();
      const before = { c1: (await lane.raw(ek.c1))!, c2: (await lane.raw(ek.c2))!, v1: (await lane.raw(ek.v1))! };
      expect(await s.kvCountExpiryUnstamped!([classNs])).toBe(2);

      await walkExpiry(s);

      expect(await lane.expiresAt(ek.c1)).toBe(new Date(Date.parse(before.c1.updated_at) + DAY).toISOString());
      expect(await lane.expiresAt(ek.c2)).toBe(new Date(Date.parse(before.c2.updated_at) + DAY).toISOString());
      expect(await lane.expiresAt(ek.v1)).toBe('2031-01-01T00:00:00.000Z');
      expect(await lane.expiresAt(ek.v2)).toBeNull();
      expect(await lane.expiresAt(ek.p1)).toBeNull();
      // A stamp is not a write.
      expect(await lane.raw(ek.c1)).toEqual(before.c1);
      expect(await lane.raw(ek.v1)).toEqual(before.v1);
      expect(await s.kvCountExpiryUnstamped!([classNs])).toBe(0);

      // A row that appears unstamped after the walk reopens the done job.
      await s.kvSet(ek.c3, JSON.stringify({ id: 'c' }), { ns: classNs });
      expect(await s.kvCountExpiryUnstamped!([classNs])).toBe(1);
      expect(await kvExpiryBackfill.reopen!(s)).toBe(true);
    } finally {
      setNamespaceRetentionWindow(classNs, null);
      await lane.clear(Object.values(ek));
    }
  });

  it('ADR 1220 P4: a write between the page and the stamp keeps the writer\'s expiry', async () => {
    const s = lane.storage();
    await lane.clear([ek.c1]);
    try {
      await s.kvSet(ek.c1, JSON.stringify({ id: 'a' }), { ns: classNs });
      const row = (await s.kvListExpiryUnstamped!({ namespaces: [classNs], limit: 10 })).find((r) => r.key === ek.c1)!;
      expect(row).toMatchObject({ ns: classNs });
      expect(row.value).toBeUndefined(); // not a computed namespace: no value read
      await s.kvSet(ek.c1, JSON.stringify({ id: 'a', n: 2 }), { ns: classNs, expiresAt: '2040-01-01T00:00:00.000Z' });
      const stale = { key: ek.c1, expiresAt: '2000-01-01T00:00:00.000Z', expect: { version: row.version, updatedAt: row.updatedAt } };
      expect(await s.kvStampExpiryBatch!([stale])).toBe(0);
      expect(await lane.expiresAt(ek.c1)).toBe('2040-01-01T00:00:00.000Z');
      // Unchanged but already stamped: still refused (only a NULL is filled).
      const now = (await lane.raw(ek.c1))!;
      expect(await s.kvStampExpiryBatch!([{ ...stale, expect: { version: now.version, updatedAt: now.updated_at } }])).toBe(0);
      expect(await lane.expiresAt(ek.c1)).toBe('2040-01-01T00:00:00.000Z');
    } finally {
      await lane.clear([ek.c1]);
    }
  });

  it('ADR 1220 P4: a computed-expiry value over the byte cap is not in the page; the job reads it alone', async () => {
    const s = lane.storage();
    await lane.clear([ek.v1]);
    registerExpiresOf<{ until?: string }>(compNs, (r) => r.until);
    const prev = process.env.OPENWOP_KV_STAMP_MAX_BYTES;
    process.env.OPENWOP_KV_STAMP_MAX_BYTES = '64';
    try {
      await s.kvSet(ek.v1, JSON.stringify({ id: 'x', until: '2032-02-02T00:00:00.000Z', pad: 'p'.repeat(200) }), { ns: compNs });
      const row = (await s.kvListExpiryUnstamped!({ namespaces: [compNs], withValue: [compNs], maxBytes: 64, limit: 10 })).find((r) => r.key === ek.v1)!;
      expect(row).toMatchObject({ oversize: true });
      expect(row.value).toBeUndefined();
      await walkExpiry(s);
      expect(await lane.expiresAt(ek.v1)).toBe('2032-02-02T00:00:00.000Z');
    } finally {
      if (prev === undefined) delete process.env.OPENWOP_KV_STAMP_MAX_BYTES; else process.env.OPENWOP_KV_STAMP_MAX_BYTES = prev;
      await lane.clear([ek.v1]);
    }
  });

  // ─── ADR 1220 D4 / P4b — kv-expiry-restamp ─────────────────────────────────
  const walkRestamp = async (s: Storage): Promise<number> => {
    let cursor: string | null = null;
    let guard = 0;
    let cleared = 0;
    do {
      const r = await kvExpiryRestampBackfill.runBatch(s, cursor, { batchSize: 2 });
      cursor = r.cursor;
      cleared += Number(r.counters?.cleared ?? 0);
      guard += 1;
    } while (cursor !== null && guard < 100_000);
    return cleared;
  };
  const recorded = async (s: Storage): Promise<Record<string, number>> =>
    JSON.parse((await s.getAppMeta(KV_EXPIRY_WINDOWS_META)) ?? '{}') as Record<string, number>;

  it('ADR 1220 P4b: a changed window clears the old stamps and the stamp job stamps the new window; a permanent class loses its stamps; v, version and updated_at untouched', async () => {
    const s = lane.storage();
    await lane.clear(Object.values(ek));
    setNamespaceRetentionWindow(classNs, DAY);
    try {
      for (const key of [ek.c1, ek.c2, ek.c3]) await s.kvSet(key, JSON.stringify({ id: key }), { ns: classNs });
      await walkExpiry(s);
      // First run: no record, so every class namespace is restamped once and recorded.
      await walkRestamp(s);
      await walkExpiry(s);
      expect((await recorded(s))[classNs]).toBe(DAY);
      expect(await kvExpiryRestampBackfill.reopen!(s)).toBe(false);
      const before = (await lane.raw(ek.c1))!;
      expect(await lane.expiresAt(ek.c1)).toBe(new Date(Date.parse(before.updated_at) + DAY).toISOString());

      // A release changes the window: pending, cleared in batches, stamped again.
      setNamespaceRetentionWindow(classNs, 2 * DAY);
      expect(await kvExpiryRestampBackfill.reopen!(s)).toBe(true);
      expect(await kvExpiryRestampBackfill.remaining!(s)).toBe(1);
      expect(await walkRestamp(s)).toBe(3);
      expect(await lane.expiresAt(ek.c1)).toBeNull(); // cleared: deletes nothing until stamped again
      expect(await kvExpiryBackfill.reopen!(s)).toBe(true);
      await walkExpiry(s);
      expect(await lane.expiresAt(ek.c1)).toBe(new Date(Date.parse(before.updated_at) + 2 * DAY).toISOString());
      expect(await lane.raw(ek.c1)).toEqual(before); // neither the clear nor the stamp is a write
      expect((await recorded(s))[classNs]).toBe(2 * DAY);
      expect(await kvExpiryRestampBackfill.reopen!(s)).toBe(false);

      // Reclassified permanent: the stamps go and the record drops the namespace.
      setNamespaceRetentionWindow(classNs, null);
      expect(await kvExpiryRestampBackfill.reopen!(s)).toBe(true);
      await walkRestamp(s);
      await walkExpiry(s);
      for (const key of [ek.c1, ek.c2, ek.c3]) expect(await lane.expiresAt(key)).toBeNull();
      expect(classNs in (await recorded(s))).toBe(false);
      expect(await kvExpiryRestampBackfill.reopen!(s)).toBe(false);
    } finally {
      setNamespaceRetentionWindow(classNs, null);
      await lane.clear(Object.values(ek));
    }
  });
}
