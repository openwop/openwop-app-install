/**
 * ADR 1192 (ANA-3 / ANA-4) — the analytics outbox exported to Parquet, read by
 * the embedded engine.
 *
 *  1. layout: the tenant segment is injective and path-safe; keys are exact.
 *  2. partitioning: one file per (UTC day, tenant) per batch, rows stamped.
 *  3. mark after upload: a failed upload leaves ITS partition's rows pending.
 *  4. dedupe on read: a re-delivered batch is counted once (real engine).
 *  5. tenant scoping: a query never reads another tenant's partition, even
 *     when a listing hands it a neighbour's key (stub + real engine).
 *  6. a missing engine degrades: the tick reports `unavailable`, rows stay
 *     pending, the query throws a typed error, Data Health says so.
 *
 * Cases 4 and 5b need the optional `@duckdb/node-api`; they skip without it.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { AnalyticsOutboxRow } from '../src/storage/analyticsOutbox.js';
import { batchIdFor, decodeTenantSegment, encodeTenantSegment, isPartFileKeyFor, partFileKey, partitionPrefix, daysInRange, AnalyticsRangeError } from '../src/host/analytics/analyticsLayout.js';
import { loadAnalyticsEngine, analyticsEngineSlotsInUse, __setAnalyticsEngineForTests, __openLockedForTests, type AnalyticsEngine, type AnalyticsParquetRow } from '../src/host/analytics/analyticsEngine.js';
import { createLocalAnalyticsStore, createBlobAnalyticsStore, resolveAnalyticsStorePlan, deleteAnalyticsPrefix, AnalyticsBudgetError, AnalyticsDeadlineError, ANALYTICS_BLOB_ROOT, type AnalyticsFileStore } from '../src/host/analytics/analyticsFileStore.js';
import { analyticsExportSettings, exportAnalyticsBatch, runAnalyticsExportTick, readAnalyticsExportState, maybePrune, purgeTenantAnalyticsFiles, parseLease, ANALYTICS_EXPORT_LEASE_KEY } from '../src/host/analytics/analyticsExporter.js';
import { tenantPrefix } from '../src/host/analytics/analyticsLayout.js';
import { buildHostSurfaceBundle, initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { ANALYTICS_DEAD_LETTER_AT } from '../src/storage/analyticsOutbox.js';
import { eventCountsByTypeAndDay, tenantPartFiles, AnalyticsEngineUnavailableError, __resetAnalyticsQueryStateForTests } from '../src/host/analytics/analyticsQuery.js';
import { analyticsExportCheck } from '../src/features/data-health/service.js';

const realEngine = await loadAnalyticsEngine();
/** ADR 1192 grade fix PQ-6 — with `OPENWOP_ANALYTICS_ENGINE_REQUIRED=1` (or
 *  `OPENWOP_REQUIRE_DUCKDB=1`) the real-engine suites RUN even without the
 *  binding, and fail, instead of skipping green. Set it where the engine ships
 *  (the gate on a machine with the optional package, the image build). */
const engineRequired = process.env.OPENWOP_ANALYTICS_ENGINE_REQUIRED === '1' || process.env.OPENWOP_REQUIRE_DUCKDB === '1';
const runRealEngine = realEngine.available || engineRequired;
/** The real engine, or a failure naming why it did not load (never a silent pass). */
function requireRealEngine(): AnalyticsEngine {
  if (!realEngine.available) throw new Error(`the analytics engine is required here but did not load: ${realEngine.reason}`);
  return realEngine.engine;
}
// The real loader result is cached; every test that stubs resets afterwards.
afterEach(() => { __setAnalyticsEngineForTests(null); __resetAnalyticsQueryStateForTests(); });

const DAY1 = '2026-11-27';
const DAY2 = '2026-11-28';
const row = (tenantId: string, key: string, occurredAt: string, eventType = 'pageview'): AnalyticsOutboxRow => ({
  tenantId, subjectRef: 'visitor:abc', eventType, occurredAt, source: 'behavioral',
  properties: { path: '/x' }, dedupeKey: `behavioral:${tenantId}:${key}`,
});

/** A blob-like store held in memory, with a switch to fail chosen uploads. */
function fakeStore(failPut: (key: string) => boolean = () => false): AnalyticsFileStore & { files: Map<string, Buffer> } {
  const files = new Map<string, Buffer>();
  return {
    kind: 'blob',
    location: 'fake',
    files,
    async put(key, bytes) {
      if (failPut(key)) throw new Error('upload refused');
      files.set(key, bytes);
    },
    async list(prefix) { return [...files.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, sizeBytes: b.byteLength })).sort((a, b) => (a.key < b.key ? -1 : 1)); },
    async delete(key) { return files.delete(key); },
    async withLocalFiles(keys, fn) {
      const dir = await mkdtemp(path.join(tmpdir(), 'adr1192-fake-'));
      try {
        const paths: string[] = [];
        for (const [i, k] of keys.entries()) { const p = path.join(dir, `${i}.parquet`); await writeFile(p, files.get(k) ?? Buffer.alloc(0)); paths.push(p); }
        return await fn(paths);
      } finally { await rm(dir, { recursive: true, force: true }); }
    },
  };
}

/** A stub engine: "Parquet" is JSON lines, and counting dedupes on dedupe_key
 *  exactly as the real SQL does. Records which files each query was handed. */
function stubEngine(): AnalyticsEngine & { queried: string[][] } {
  const queried: string[][] = [];
  return {
    name: 'stub',
    queried,
    async writeParquet(files) {
      for (const f of files) await writeFile(f.path, f.rows.map((r) => JSON.stringify(r)).join('\n'));
    },
    async countEventsByTypeAndDay({ files, tenantId, fromIso, toExclusiveIso }) {
      queried.push([...files]);
      const seen = new Map<string, AnalyticsParquetRow>();
      for (const f of files) {
        const text = await readFile(f, 'utf8');
        for (const line of text.split('\n').filter(Boolean)) {
          const r = JSON.parse(line) as AnalyticsParquetRow;
          if (r.tenantId === tenantId && !seen.has(r.dedupeKey)) seen.set(r.dedupeKey, r);
        }
      }
      const counts = new Map<string, number>();
      for (const r of seen.values()) {
        if (r.occurredAt < fromIso || r.occurredAt >= toExclusiveIso) continue;
        const k = `${r.occurredAt.slice(0, 10)}|${r.eventType}`;
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
      return [...counts.entries()].sort().map(([k, count]) => { const [day, eventType] = k.split('|'); return { day, eventType, count }; });
    },
  };
}

const settings = { ...analyticsExportSettings({}), anonHoldHours: 0, pauseMs: 0 };
const NOW = () => new Date('2026-11-29T12:00:00.000Z');

let storage: Storage;
beforeEach(async () => { storage = await openStorage('memory://'); });

describe('ADR 1192 — layout', () => {
  it('1. the tenant segment is injective, path-safe and reversible', () => {
    const ids = ['user:a', 'user_a', 'user~3Aa', 'org/../../etc', "t'quote", 'ünï', 'a.b'];
    const enc = ids.map(encodeTenantSegment);
    expect(new Set(enc).size).toBe(ids.length);
    for (const [i, e] of enc.entries()) {
      expect(e).toMatch(/^(?:[A-Za-z0-9_-]|~[0-9A-F]{2})+$/);
      expect(decodeTenantSegment(e)).toBe(ids[i]);
    }
    expect(partFileKey(DAY1, 'user:a', '20261129T120000Z-0123456789ab'))
      .toBe('analytics/events/tenant=user~3Aa/day=2026-11-27/part-20261129T120000Z-0123456789ab.parquet');
    // A key from a neighbouring directory is never "a part file of" this one.
    expect(isPartFileKeyFor(`${partitionPrefix(DAY1, 'user:ab')}part-20261129T120000Z-0123456789ab.parquet`, DAY1, 'user:a')).toBe(false);
    expect(isPartFileKeyFor(`${partitionPrefix(DAY1, 'user:a')}../x/part-20261129T120000Z-0123456789ab.parquet`, DAY1, 'user:a')).toBe(false);
    expect(() => daysInRange('2026-01-01', '2027-06-01')).toThrow(AnalyticsRangeError);
    expect(() => daysInRange('2026-02-30', '2026-03-01')).toThrow(AnalyticsRangeError);
  });
});

describe('ADR 1192 — exporter', () => {
  it('2. one Parquet file per (day, tenant), rows stamped after upload', async () => {
    await storage.appendAnalyticsOutbox([
      row('t-a', '1', `${DAY1}T10:00:00.000Z`), row('t-a', '2', `${DAY1}T23:59:59.000Z`),
      row('t-a', '3', `${DAY2}T00:00:00.000Z`), row('t-b', '4', `${DAY1}T08:00:00.000Z`),
    ]);
    // ADR 1192 GEN-W3-9 (grade fix, c6febb344) — each partition's file is named after
    // THAT partition's own rows (`batchIdFor(partition rows)`), not the batch's id, so a
    // crash between upload and stamp re-exports to the same key. Expected keys are
    // derived from the pending rows the exporter is about to read.
    const pending = await storage.listPendingAnalyticsOutbox({ limit: 100 });
    const partKey = (day: string, tenant: string): string =>
      partFileKey(day, tenant, batchIdFor(pending.filter((p) => p.tenantId === tenant && p.occurredAt.startsWith(day)), NOW()));
    const store = fakeStore();
    const r = await exportAnalyticsBatch({ storage, engine: stubEngine(), store, now: NOW }, settings);
    expect(r).toMatchObject({ rowsRead: 4, rowsMarked: 4, filesWritten: 3, failedPartitions: [] });
    const keys = [...store.files.keys()].sort();
    expect(keys).toEqual([partKey(DAY1, 't-a'), partKey(DAY1, 't-b'), partKey(DAY2, 't-a')].sort());
    // …and those per-partition names are distinct from one another.
    expect(new Set(keys.map((k) => k.slice(k.lastIndexOf('/part-')))).size).toBe(3);
    // ADR 1192 PQ-4 (grade fix, c6febb344) — the backlog also measures non-anon lag.
    expect(await storage.analyticsOutboxBacklog()).toEqual({ pending: 0, oldestCreatedAt: null, oldestNonAnonCreatedAt: null, deadLettered: 0 });
    // A second batch finds nothing.
    expect((await exportAnalyticsBatch({ storage, engine: stubEngine(), store, now: NOW }, settings)).rowsRead).toBe(0);
  });

  it('3. a failed upload leaves that partition\'s rows un-exported; the others are stamped', async () => {
    await storage.appendAnalyticsOutbox([row('t-a', '1', `${DAY1}T10:00:00.000Z`), row('t-b', '2', `${DAY1}T10:00:00.000Z`)]);
    const failB = encodeTenantSegment('t-b');
    const store = fakeStore((k) => k.includes(`tenant=${failB}/`));
    const r = await exportAnalyticsBatch({ storage, engine: stubEngine(), store, now: NOW }, settings);
    expect(r).toMatchObject({ rowsRead: 2, rowsMarked: 1, filesWritten: 1, failedPartitions: [`${DAY1}/t-b`] });
    const pending = await storage.listPendingAnalyticsOutbox({ limit: 10 });
    expect(pending.map((p) => p.tenantId)).toEqual(['t-b']);

    // A failed STAMP after a good upload also leaves the rows pending (they are
    // re-exported, and reads deduplicate — case 4).
    const failingMark: Storage = { ...storage, async markAnalyticsOutboxExported() { throw new Error('db down'); } };
    await expect(exportAnalyticsBatch({ storage: failingMark, engine: stubEngine(), store: fakeStore(), now: NOW }, settings)).rejects.toThrow('db down');
    expect((await storage.listPendingAnalyticsOutbox({ limit: 10 })).map((p) => p.tenantId)).toEqual(['t-b']);
  });

  it('3b. the tick records its state and the switch turns it off', async () => {
    await storage.appendAnalyticsOutbox([row('t-a', '1', `${DAY1}T10:00:00.000Z`)]);
    const off = await runAnalyticsExportTick({ storage, env: { OPENWOP_ANALYTICS_EXPORT: 'off' }, engine: stubEngine(), store: fakeStore(), now: NOW });
    expect(off.outcome).toBe('off');
    expect((await storage.analyticsOutboxBacklog()).pending).toBe(1);
    const on = await runAnalyticsExportTick({ storage, env: { OPENWOP_ANALYTICS_EXPORT_ANON_HOLD_HOURS: '0', OPENWOP_ANALYTICS_EXPORT_PAUSE_MS: '0' }, engine: stubEngine(), store: fakeStore(), now: NOW });
    expect(on).toMatchObject({ outcome: 'exported', batches: 1, rowsMarked: 1, filesWritten: 1 });
    expect(await readAnalyticsExportState(storage)).toMatchObject({ rowsExported: 1, filesWritten: 1, lastExportAt: NOW().toISOString() });
  });

  it('3c. an anon: tenant\'s rows wait out the fold hold; others do not', async () => {
    await storage.appendAnalyticsOutbox([row('anon:x', '1', `${DAY1}T10:00:00.000Z`), row('user:y', '2', `${DAY1}T10:00:00.000Z`)]);
    const held = await storage.listPendingAnalyticsOutbox({ limit: 10, anonHeldBefore: '2000-01-01T00:00:00.000Z' });
    expect(held.map((p) => p.tenantId)).toEqual(['user:y']);
    const due = await storage.listPendingAnalyticsOutbox({ limit: 10, anonHeldBefore: '2999-01-01T00:00:00.000Z' });
    expect(due.map((p) => p.tenantId).sort()).toEqual(['anon:x', 'user:y']);
  });
});

describe('ADR 1192 — query', () => {
  it('5. a query reads only the caller\'s partitions, even if a listing returns a neighbour\'s key', async () => {
    await storage.appendAnalyticsOutbox([
      row('t-a', '1', `${DAY1}T10:00:00.000Z`), row('t-a', '2', `${DAY1}T11:00:00.000Z`, 'click'),
      row('t-b', '3', `${DAY1}T10:00:00.000Z`), row('t-ab', '4', `${DAY1}T10:00:00.000Z`),
    ]);
    const store = fakeStore();
    const engine = stubEngine();
    await exportAnalyticsBatch({ storage, engine, store, now: NOW }, settings);
    // A listing that ignores its prefix (a misbehaving backend) still cannot
    // smuggle another tenant's file to the engine.
    const leaky: AnalyticsFileStore = { ...store, list: async () => [...store.files.entries()].map(([key, b]) => ({ key, sizeBytes: b.byteLength })) };
    expect((await tenantPartFiles(leaky, 't-a', [DAY1])).map((e) => e.key)).toEqual([...store.files.keys()].filter((k) => k.includes('/tenant=t-a/')));

    const r = await eventCountsByTypeAndDay({ tenantId: 't-a', from: DAY1, to: DAY1 }, { engine, store: leaky });
    expect(r.files).toBe(1);
    expect(r.rows).toEqual([{ day: DAY1, eventType: 'click', count: 1 }, { day: DAY1, eventType: 'pageview', count: 1 }]);
    expect(engine.queried).toHaveLength(1);
    expect(engine.queried[0]).toHaveLength(1);
    await expect(eventCountsByTypeAndDay({ tenantId: 't-a', from: DAY2, to: DAY1 }, { engine, store })).rejects.toBeInstanceOf(AnalyticsRangeError);
  });
});

describe('ADR 1192 grade fix PQ-6 — the engine is present when required', () => {
  it('OPENWOP_ANALYTICS_ENGINE_REQUIRED=1 fails a run whose engine did not load', () => {
    if (!engineRequired) return; // not required here: the suites below skip, and say so in the run's skip count
    expect(realEngine.available ? 'loaded' : `missing: ${realEngine.reason}`).toBe('loaded');
  });
});

describe.skipIf(!runRealEngine)('ADR 1192 — the real engine (DuckDB)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'adr1192-duck-')); });
  afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  it('4. a re-delivered batch (stamp failed after upload) is counted once', async () => {
    const engine = requireRealEngine();
    const store = createLocalAnalyticsStore(dir);
    await storage.appendAnalyticsOutbox([row('t-a', '1', `${DAY1}T10:00:00.000Z`), row('t-a', '2', `${DAY1}T12:00:00.000Z`, 'click')]);
    const failingMark: Storage = { ...storage, async markAnalyticsOutboxExported() { throw new Error('crash after upload'); } };
    await expect(exportAnalyticsBatch({ storage: failingMark, engine, store, now: NOW }, settings)).rejects.toThrow();
    const second = await exportAnalyticsBatch({ storage, engine, store, now: NOW }, settings);
    expect(second.rowsMarked).toBe(2);
    // GEN-W3-9 (grade fix): the re-export of the SAME rows writes the SAME key
    // (an overwrite), so one part file, not two that only the read dedupe hid.
    expect(await store.list(partitionPrefix(DAY1, 't-a'))).toHaveLength(1);
    const r = await eventCountsByTypeAndDay({ tenantId: 't-a', from: DAY1, to: DAY1 }, { engine, store });
    expect(r.files).toBe(1);
    expect(r.rows).toEqual([{ eventType: 'click', day: DAY1, count: 1 }, { eventType: 'pageview', day: DAY1, count: 1 }]);
  });

  it('5b. the engine filters on tenant even when handed a foreign file, and cannot open an unlisted one', async () => {
    const engine = requireRealEngine();
    const store = createLocalAnalyticsStore(dir);
    await storage.appendAnalyticsOutbox([row('t-a', '1', `${DAY1}T10:00:00.000Z`), row('t-b', '2', `${DAY1}T10:00:00.000Z`)]);
    await exportAnalyticsBatch({ storage, engine, store, now: NOW }, settings);
    const [{ key: bKey }] = await store.list(partitionPrefix(DAY1, 't-b'));
    const [{ key: aKey }] = await store.list(partitionPrefix(DAY1, 't-a'));
    const bPath = path.join(dir, bKey);
    const aPath = path.join(dir, aKey);
    expect(await engine.countEventsByTypeAndDay({ files: [bPath], tenantId: 't-a', fromIso: `${DAY1}T00:00:00.000Z`, toExclusiveIso: `${DAY2}T00:00:00.000Z` })).toEqual([]);
    expect(await engine.countEventsByTypeAndDay({ files: [aPath], tenantId: 't-a', fromIso: `${DAY1}T00:00:00.000Z`, toExclusiveIso: `${DAY2}T00:00:00.000Z` }))
      .toEqual([{ eventType: 'pageview', day: DAY1, count: 1 }]);
  });
});

describe.skipIf(!runRealEngine)('ADR 1192 review H3 — the engine sandbox holds (DuckDB)', () => {
  let dir: string;
  let aPath: string;
  let bPath: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'adr1192-sandbox-'));
    const engine = requireRealEngine();
    const store = createLocalAnalyticsStore(dir);
    await storage.appendAnalyticsOutbox([row('t-a', '1', `${DAY1}T10:00:00.000Z`), row('t-b', '2', `${DAY1}T10:00:00.000Z`)]);
    await exportAnalyticsBatch({ storage, engine, store, now: NOW }, settings);
    aPath = path.join(dir, (await store.list(partitionPrefix(DAY1, 't-a')))[0].key);
    bPath = path.join(dir, (await store.list(partitionPrefix(DAY1, 't-b')))[0].key);
  });
  afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  const sql = (p: string): string => `'${p.replace(/'/g, "''")}'`;

  it('H3a. a listed file reads; an unlisted file does not', async () => {
    const conn = await __openLockedForTests([aPath]);
    expect(conn).not.toBeNull();
    if (!conn) return;
    try {
      const ok = await conn.readRows(`SELECT count(*)::BIGINT AS n FROM read_parquet([${sql(aPath)}])`);
      expect(Number(ok[0].n)).toBe(1);
      await expect(conn.readRows(`SELECT count(*) FROM read_parquet([${sql(bPath)}])`)).rejects.toThrow();
    } finally { conn.close(); }
  });

  it('H3b. external access cannot be switched back on after the lock', async () => {
    const conn = await __openLockedForTests([aPath]);
    expect(conn).not.toBeNull(); // PQ-6: never a silent pass
    if (!conn) return;
    try {
      await expect(conn.run('SET enable_external_access = true')).rejects.toThrow();
      // And the unlisted file is still unreadable afterwards.
      await expect(conn.readRows(`SELECT count(*) FROM read_parquet([${sql(bPath)}])`)).rejects.toThrow();
    } finally { conn.close(); }
  });

  it('H3c. allowed_paths cannot be widened after the lock', async () => {
    const conn = await __openLockedForTests([aPath]);
    expect(conn).not.toBeNull(); // PQ-6: never a silent pass
    if (!conn) return;
    try {
      await expect(conn.run(`SET allowed_paths = [${sql(aPath)}, ${sql(bPath)}]`)).rejects.toThrow();
      await expect(conn.readRows(`SELECT count(*) FROM read_parquet([${sql(bPath)}])`)).rejects.toThrow();
    } finally { conn.close(); }
  });
});

describe('ADR 1192 — a missing engine degrades cleanly', () => {
  it('6. tick → unavailable, rows stay pending, query throws typed, Data Health says so', async () => {
    __setAnalyticsEngineForTests('@duckdb/node-api is not installed');
    await storage.appendAnalyticsOutbox([row('t-a', '1', `${DAY1}T10:00:00.000Z`)]);
    const tick = await runAnalyticsExportTick({ storage, env: {}, store: fakeStore(), now: NOW });
    expect(tick.outcome).toBe('unavailable');
    expect((await storage.analyticsOutboxBacklog()).pending).toBe(1);
    await expect(eventCountsByTypeAndDay({ tenantId: 't-a', from: DAY1, to: DAY1 }, { store: fakeStore() })).rejects.toBeInstanceOf(AnalyticsEngineUnavailableError);
    const check = await analyticsExportCheck(storage, {}, NOW());
    expect(check).toMatchObject({ id: 'analytics-export', status: 'info', code: 'engine-unavailable', params: { engine: 'unavailable', pending: 1 } });
    expect(check.action).toBeTruthy();
  });

  it('6b. with an empty outbox the tick never asks for the engine', async () => {
    __setAnalyticsEngineForTests('should not be consulted');
    const tick = await runAnalyticsExportTick({ storage, env: {}, store: fakeStore(), now: NOW });
    expect(tick.outcome).toBe('idle');
  });
});

// ── ADR 1192 review (H1/H2/H3/M2/M4/M7/L7) ──────────────────────────────────

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A stub engine that refuses to write any file holding a row of `poison`.
 *  Records every batch id whose rows it was asked to write for that tenant. */
function poisonEngine(poison: string): AnalyticsEngine & { poisonBatches: Set<string> } {
  const base = stubEngine();
  const poisonBatches = new Set<string>();
  return {
    ...base,
    poisonBatches,
    async writeParquet(files) {
      for (const f of files) for (const r of f.rows) if (r.tenantId === poison) { poisonBatches.add(r.batchId); throw new Error('engine: bad row'); }
      await base.writeParquet(files);
    },
  };
}

describe('ADR 1192 review H3 — the blob store against the memory blob surface', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'adr1192-blob-'));
    initInMemorySurfaces({ dataDir: dir });
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('lists a tenant prefix with sizes, downloads, enforces the byte budget and deadline, and deletes a prefix', async () => {
    const blob = buildHostSurfaceBundle({ tenantId: ANALYTICS_BLOB_ROOT }).storage.blob;
    const store = createBlobAnalyticsStore(blob, { location: 'memory', tmpRoot: dir });
    const kA1 = partFileKey(DAY1, 't-a', '20261129T120000Z-0123456789ab');
    const kA2 = partFileKey(DAY2, 't-a', '20261129T120000Z-0123456789ac');
    const kB = partFileKey(DAY1, 't-b', '20261129T120000Z-0123456789ad');
    await store.put(kA1, Buffer.from('aaaa'));
    await store.put(kA2, Buffer.from('bb'));
    await store.put(kB, Buffer.from('cccccc'));

    const listed = await store.list(tenantPrefix('t-a'));
    expect(listed).toEqual([{ key: kA1, sizeBytes: 4 }, { key: kA2, sizeBytes: 2 }].sort((x, y) => (x.key < y.key ? -1 : 1)));

    const contents = await store.withLocalFiles([kA1, kA2], async (paths) => Promise.all(paths.map((p) => readFile(p, 'utf8'))));
    expect(contents).toEqual(['aaaa', 'bb']);
    await expect(store.withLocalFiles([kA1, kA2], async () => 'never', { maxBytes: 5 })).rejects.toBeInstanceOf(AnalyticsBudgetError);
    await expect(store.withLocalFiles([kA1], async () => 'never', { deadlineAt: Date.now() - 1 })).rejects.toBeInstanceOf(AnalyticsDeadlineError);

    expect(await deleteAnalyticsPrefix(store, tenantPrefix('t-a'))).toBe(2);
    expect(await store.list(tenantPrefix('t-a'))).toEqual([]);
    expect((await store.list(tenantPrefix('t-b'))).map((e) => e.key)).toEqual([kB]);
    // The teardown hook body: one prefix, other tenants untouched. It reads the legal
    // hold first (census fix, ADR 0657 D8), through the storage it is handed; with none,
    // through the host-ext collection, which this suite never initialises.
    expect(await purgeTenantAnalyticsFiles('t-b', store, { storage })).toBe(1);
    expect(await store.list('analytics/')).toEqual([]);
  });

  it('a query over the blob store refuses a range above the byte budget', async () => {
    const blob = buildHostSurfaceBundle({ tenantId: ANALYTICS_BLOB_ROOT }).storage.blob;
    const store = createBlobAnalyticsStore(blob, { location: 'memory', tmpRoot: dir });
    await store.put(partFileKey(DAY1, 't-budget', '20261129T120000Z-0123456789ab'), Buffer.alloc(64));
    await expect(eventCountsByTypeAndDay({ tenantId: 't-budget', from: DAY1, to: DAY1 }, { engine: stubEngine(), store, env: { OPENWOP_ANALYTICS_QUERY_MAX_BYTES: '10' } }))
      .rejects.toBeInstanceOf(AnalyticsBudgetError);
  });
});

describe('ADR 1192 review — the exporter', () => {
  it('L7/lease: a live foreign lease skips the tick; an expired or malformed one is taken', async () => {
    await storage.appendAnalyticsOutbox([row('t-a', '1', `${DAY1}T10:00:00.000Z`)]);
    const env = { OPENWOP_ANALYTICS_EXPORT_ANON_HOLD_HOURS: '0', OPENWOP_ANALYTICS_EXPORT_PAUSE_MS: '0' };
    await storage.kvSet(ANALYTICS_EXPORT_LEASE_KEY, JSON.stringify({ holder: 'peer', expiresAt: Date.now() + 60_000 }));
    expect((await runAnalyticsExportTick({ storage, env, engine: stubEngine(), store: fakeStore(), now: NOW })).outcome).toBe('skipped');
    expect((await storage.analyticsOutboxBacklog()).pending).toBe(1);

    await storage.kvSet(ANALYTICS_EXPORT_LEASE_KEY, JSON.stringify({ holder: 'peer', expiresAt: 'soon' }));
    expect(parseLease(JSON.stringify({ holder: 'peer', expiresAt: 'soon' }))).toBeNull();
    expect((await runAnalyticsExportTick({ storage, env, engine: stubEngine(), store: fakeStore(), now: NOW })).outcome).toBe('exported');
    // The lease is released after the tick.
    expect(await storage.kvGet(ANALYTICS_EXPORT_LEASE_KEY)).toBeNull();
  });

  it('M2: a poison partition counts attempts only when others succeed, then is dead-lettered', async () => {
    const engine = poisonEngine('t-poison');
    const s5 = { ...settings, maxAttempts: 5 };
    await storage.appendAnalyticsOutbox([row('t-poison', 'p', `${DAY1}T10:00:00.000Z`)]);
    // Alone in its batch, the failure is indistinguishable from an outage:
    // systemic, no attempt counted.
    const alone = await exportAnalyticsBatch({ storage, engine, store: fakeStore(), now: NOW }, s5);
    expect(alone).toMatchObject({ systemicFailure: true, rowsDeadLettered: 0 });
    for (let i = 0; i < 5; i++) {
      await storage.appendAnalyticsOutbox([row('t-a', `good-${i}`, `${DAY1}T11:00:00.000Z`)]);
      const r = await exportAnalyticsBatch({ storage, engine, store: fakeStore(), now: NOW }, s5);
      expect(r.systemicFailure).toBe(false);
      expect(r.rowsMarked).toBe(1);
      expect(r.rowsDeadLettered).toBe(i === 4 ? 1 : 0);
    }
    const backlog = await storage.analyticsOutboxBacklog();
    expect(backlog).toMatchObject({ pending: 0, deadLettered: 1 });
    // A dead letter is never pruned.
    const pruned = await maybePrune(storage, { ...settings, retainDays: 0 }, new Date('3000-01-01T00:00:00.000Z'));
    expect(pruned.pruned).toBe(true);
    expect((await storage.analyticsOutboxBacklog()).deadLettered).toBe(1);
    expect(ANALYTICS_DEAD_LETTER_AT.startsWith('9999-')).toBe(true);
    // Data Health counts it.
    const check = await analyticsExportCheck(storage, {}, NOW());
    expect(check.params).toMatchObject({ deadLettered: 1 });
  });

  it('M2: a tick pages past a failing row instead of re-reading it at the head of every batch', async () => {
    const engine = poisonEngine('t-poison');
    await storage.appendAnalyticsOutbox([row('t-poison', 'p', `${DAY1}T10:00:00.000Z`)]);
    await sleepMs(5); // created_at strictly after the poison row
    await storage.appendAnalyticsOutbox([1, 2, 3, 4, 5].map((i) => row(`t-${i}`, `g${i}`, `${DAY1}T11:00:00.000Z`)));
    const env = { OPENWOP_ANALYTICS_EXPORT_ANON_HOLD_HOURS: '0', OPENWOP_ANALYTICS_EXPORT_PAUSE_MS: '0', OPENWOP_ANALYTICS_EXPORT_BATCH: '2' };
    const tick = await runAnalyticsExportTick({ storage, env, engine, store: fakeStore(), now: NOW });
    expect(tick.rowsMarked).toBe(5);
    expect(engine.poisonBatches.size).toBe(1); // read once in the tick, not once per batch
    expect((await storage.listPendingAnalyticsOutbox({ limit: 10 })).map((r) => r.tenantId)).toEqual(['t-poison']);
  });

  it('M4: a partition whose tenant was torn down meanwhile has its late file deleted, not stamped', async () => {
    await storage.appendAnalyticsOutbox([row('t-gone', '1', `${DAY1}T10:00:00.000Z`), row('t-a', '2', `${DAY1}T10:00:00.000Z`)]);
    const store = fakeStore();
    const tornDown: Storage = { ...storage, analyticsOutboxTenantsPresent: async (ids) => (await storage.analyticsOutboxTenantsPresent(ids)).filter((t) => t !== 't-gone') };
    const r = await exportAnalyticsBatch({ storage: tornDown, engine: stubEngine(), store, now: NOW }, settings);
    expect(r).toMatchObject({ filesWritten: 1, rowsMarked: 1, lateFilesDeleted: 1 });
    expect([...store.files.keys()].every((k) => k.startsWith(tenantPrefix('t-a')))).toBe(true);
    expect((await storage.listPendingAnalyticsOutbox({ limit: 10 })).map((p) => p.tenantId)).toEqual(['t-gone']);
  });

  it('M7: one prune pass drains more than one page, at most once an hour', async () => {
    for (let b = 0; b < 6; b++) {
      await storage.appendAnalyticsOutbox(Array.from({ length: 1000 }, (_, i) => row('t-a', `${b}-${i}`, `${DAY1}T10:00:00.000Z`)));
    }
    // Mark every row exported long ago, page by page.
    let marked = 0;
    for (;;) {
      const page = await storage.listPendingAnalyticsOutbox({ limit: 1000 });
      if (page.length === 0) break;
      marked += (await storage.markAnalyticsOutboxExported(page.map((r) => r.id), '2026-01-01T00:00:00.000Z')).updated;
    }
    expect(marked).toBe(6000);
    const first = await maybePrune(storage, { ...settings, retainDays: 7 }, NOW());
    expect(first).toEqual({ pruned: true, deleted: 6000 });
    const again = await maybePrune(storage, { ...settings, retainDays: 7 }, NOW());
    expect(again.pruned).toBe(false);
  });

  it('H2: auto mode with no durable store exports nothing and Data Health says why', async () => {
    await storage.appendAnalyticsOutbox([row('t-a', '1', `${DAY1}T10:00:00.000Z`)]);
    const env = { OPENWOP_STORAGE_DSN: 'postgres://db.invalid/x', OPENWOP_ANALYTICS_EXPORT_ANON_HOLD_HOURS: '0' };
    const plan = resolveAnalyticsStorePlan(env);
    expect(plan).toMatchObject({ durable: false, basis: 'ephemeral-local' });
    const tick = await runAnalyticsExportTick({ storage, env, engine: stubEngine(), now: NOW });
    expect(tick.outcome).toBe('no-durable-store');
    expect((await storage.analyticsOutboxBacklog()).pending).toBe(1);
    const check = await analyticsExportCheck(storage, env, NOW());
    expect(check).toMatchObject({ status: 'attention', code: 'store-ephemeral', params: { kind: 'local' } });
    // SQLite and an explicit directory are durable.
    expect(resolveAnalyticsStorePlan({}).durable).toBe(true);
    expect(resolveAnalyticsStorePlan({ ...env, OPENWOP_ANALYTICS_DIR: '/mnt/analytics' })).toMatchObject({ durable: true, basis: 'explicit-dir' });
  });
});

describe('ADR 1192 review H1 — query bounds', () => {
  it('refuses over the process concurrency limit and over the tenant rate', async () => {
    await storage.appendAnalyticsOutbox([row('t-a', '1', `${DAY1}T10:00:00.000Z`)]);
    const store = fakeStore();
    const base = stubEngine();
    await exportAnalyticsBatch({ storage, engine: base, store, now: NOW }, settings);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    let entered: () => void = () => {};
    const inEngine = new Promise<void>((r) => { entered = r; });
    const slow: AnalyticsEngine = { ...base, async countEventsByTypeAndDay(input) { entered(); await gate; return base.countEventsByTypeAndDay(input); } };
    const env = { OPENWOP_ANALYTICS_QUERY_CONCURRENCY: '1', OPENWOP_ANALYTICS_QUERY_TENANT_PER_MIN: '3', OPENWOP_ANALYTICS_QUERY_CACHE_TTL_MS: '0' };
    const first = eventCountsByTypeAndDay({ tenantId: 't-a', from: DAY1, to: DAY1 }, { engine: slow, store, env });
    await inEngine;
    await expect(eventCountsByTypeAndDay({ tenantId: 't-a', from: DAY1, to: DAY1 }, { engine: slow, store, env })).rejects.toMatchObject({ name: 'AnalyticsBusyError', kind: 'busy' });
    release();
    expect((await first).rows).toEqual([{ day: DAY1, eventType: 'pageview', count: 1 }]);
    // Third call this minute is still within 3; the fourth is over the rate.
    await eventCountsByTypeAndDay({ tenantId: 't-a', from: DAY1, to: DAY1 }, { engine: base, store, env });
    await expect(eventCountsByTypeAndDay({ tenantId: 't-a', from: DAY1, to: DAY1 }, { engine: base, store, env })).rejects.toMatchObject({ name: 'AnalyticsBusyError', kind: 'rate' });
    // Another tenant has its own budget.
    await expect(eventCountsByTypeAndDay({ tenantId: 't-b', from: DAY1, to: DAY1 }, { engine: base, store, env })).resolves.toMatchObject({ files: 0 });
  });

  it('a past deadline is a typed timeout, and closed past days are served from the cache', async () => {
    await storage.appendAnalyticsOutbox([row('t-a', '1', `${DAY1}T10:00:00.000Z`)]);
    const store = fakeStore();
    const engine = stubEngine();
    await exportAnalyticsBatch({ storage, engine, store, now: NOW }, settings);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const hung: AnalyticsEngine = { ...engine, async countEventsByTypeAndDay(input) { await gate; return engine.countEventsByTypeAndDay(input); } };
    await expect(eventCountsByTypeAndDay({ tenantId: 't-a', from: DAY1, to: DAY1 }, { engine: hung, store, env: { OPENWOP_ANALYTICS_QUERY_TIMEOUT_MS: '20' } }))
      .rejects.toBeInstanceOf(AnalyticsDeadlineError);
    release();
    // The slot is released when the timed-out WORK ends (after the store's temp
    // cleanup), not when the caller stops waiting. Wait for that, never a fixed
    // sleep: 5 ms lost the race under gate load (2026-12-03, AnalyticsBusyError).
    await vi.waitFor(() => expect(analyticsEngineSlotsInUse()).toBe(0), { timeout: 10_000, interval: 5 });
    const later = () => Date.parse('2026-12-15T00:00:00.000Z');
    const a = await eventCountsByTypeAndDay({ tenantId: 't-a', from: DAY1, to: DAY1 }, { engine, store, now: later });
    expect(a.cached).toBeUndefined();
    const calls = engine.queried.length;
    const b = await eventCountsByTypeAndDay({ tenantId: 't-a', from: DAY1, to: DAY1 }, { engine, store, now: later });
    expect(b.cached).toBe(true);
    expect(b.rows).toEqual(a.rows);
    expect(engine.queried).toHaveLength(calls); // the engine was not asked again
  });
});
