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
import { analyticsExportSettings, exportAnalyticsBatch, runAnalyticsExportTick, readAnalyticsExportState, maybePrune, purgeTenantAnalyticsFiles, parseLease, ANALYTICS_EXPORT_LEASE_KEY, ANALYTICS_EXPORT_STATE_KEY, eraseAnalyticsFilesSubjectWith, exportAnalyticsFilesSubjectWith, type AnalyticsFileEraseDeps } from '../src/host/analytics/analyticsExporter.js';
import { ANALYTICS_ROLLUPS_PREFIX, ANALYTICS_ROOTS, ROLLUP_NAMES, rollupDayPrefix, rollupFileKey, tenantPrefixes } from '../src/host/analytics/analyticsLayout.js';
import { buildTenantDayRollups, lastClosedDay, runAnalyticsRollupTick } from '../src/host/analytics/analyticsRollups.js';
import { tenantPrefix } from '../src/host/analytics/analyticsLayout.js';
import { buildHostSurfaceBundle, initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { ANALYTICS_DEAD_LETTER_AT } from '../src/storage/analyticsOutbox.js';
import { eventCountsByTypeAndDay, tenantPartFiles, AnalyticsEngineUnavailableError, __resetAnalyticsQueryStateForTests } from '../src/host/analytics/analyticsQuery.js';
import { analyticsExportCheck } from '../src/features/data-health/service.js';
import { DASHBOARD_READS_AUTO_SINCE, RUN_COST_PARITY_STREAK_KEY, dashboardReadsMode, nextParityStreak, resolveDashboardSource, type ParityStreak } from '../src/host/analytics/dashboardReads.js';
import { FIRST_INSTALL_VERSION_KEY } from '../src/host/appVersion.js';
import { withWarehouseCostHistory, type FleetStats } from '../src/host/workflowFleetStats.js';
import { runCostDailyFromRollups } from '../src/host/analytics/analyticsQuery.js';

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

// ── ADR 1226 D3 (P3) — daily rollups beside the events ──────────────────────

const ROLLUP_ENV = { OPENWOP_ANALYTICS_EXPORT: 'on', OPENWOP_ANALYTICS_EXPORT_ANON_HOLD_HOURS: '0' } as NodeJS.ProcessEnv;
const runRow = (tenantId: string, n: string, eventType: string, occurredAt: string, workflowId: string): AnalyticsOutboxRow => ({
  tenantId, subjectRef: `run:r${n}`, eventType, occurredAt, source: 'run-events',
  properties: { runId: `r${n}`, workflowId }, dedupeKey: `run-events:e${n}`,
});
const costRow = (tenantId: string, n: string, occurredAt: string, model: string, usd: number, tin: number, tout: number): AnalyticsOutboxRow => ({
  tenantId, subjectRef: `run:r${n}`, eventType: 'run.cost', occurredAt, source: 'run-events',
  properties: { runId: `r${n}`, workflowId: 'wf-1', provider: 'anthropic', model, costUsd: usd, tokensIn: tin, tokensOut: tout, stampV: 2 },
  dedupeKey: `run-events:cost:r${n}:0`,
});
async function markExported(s: Storage, at: string): Promise<void> {
  await s.setAppMeta(ANALYTICS_EXPORT_STATE_KEY, JSON.stringify({ ...(await readAnalyticsExportState(s)), lastExportAt: at }));
}

describe('ADR 1226 D3 — rollups: layout, closed days, isolation, teardown', () => {
  it('R1. the roots list is every analytics/ prefix the layout defines, and lists them all', async () => {
    const src = await readFile(path.join(__dirname, '..', 'src', 'host', 'analytics', 'analyticsLayout.ts'), 'utf8');
    const declared = [...src.matchAll(/export const ANALYTICS_[A-Z_]+_PREFIX = '(analytics\/[^']*)'/g)].map((m) => m[1]).sort();
    expect(declared.length).toBeGreaterThanOrEqual(2);
    expect([...ANALYTICS_ROOTS].sort()).toEqual(declared);
    expect(tenantPrefixes('t-a')).toEqual(ANALYTICS_ROOTS.map((r) => `${r}tenant=t-a/`));
  });

  it('R2. teardown deletes the tenant under every root, and nothing of a neighbour', async () => {
    const store = fakeStore();
    for (const t of ['t-a', 't-b']) {
      await store.put(partFileKey(DAY1, t, batchIdFor([{ id: '1', createdAt: `${DAY1}T10:00:00.000Z` }])), Buffer.from('x'));
      for (const r of ROLLUP_NAMES) await store.put(rollupFileKey(DAY1, t, r), Buffer.from('x'));
    }
    await purgeTenantAnalyticsFiles('t-a', store, { storage });
    expect([...store.files.keys()].filter((k) => k.includes('tenant=t-a/'))).toEqual([]);
    expect([...store.files.keys()].filter((k) => k.includes('tenant=t-b/'))).toHaveLength(1 + ROLLUP_NAMES.length);
  });

  it('R3. only closed days: before today, and past the last export minus the anon hold', () => {
    expect(lastClosedDay(null, 0, new Date('2026-11-29T12:00:00.000Z'))).toBeNull();
    expect(lastClosedDay('2026-11-29T11:00:00.000Z', 0, new Date('2026-11-29T12:00:00.000Z'))).toBe('2026-11-28');
    expect(lastClosedDay('2026-11-28T23:00:00.000Z', 0, new Date('2026-11-29T12:00:00.000Z'))).toBe('2026-11-27');
    expect(lastClosedDay('2026-11-29T11:00:00.000Z', 24, new Date('2026-11-29T12:00:00.000Z'))).toBe('2026-11-27');
  });

  it('R4. a file outside the tenant-day is refused before anything is read', async () => {
    const store = fakeStore();
    const foreign = partFileKey(DAY1, 't-b', batchIdFor([{ id: '1', createdAt: `${DAY1}T10:00:00.000Z` }]));
    await store.put(foreign, Buffer.from('x'));
    let read = false;
    const engine: AnalyticsEngine = { ...stubEngine(), async buildRollups() { read = true; } };
    await expect(buildTenantDayRollups({ engine, store, candidate: { tenantId: 't-a', day: DAY1, files: [{ key: foreign, sizeBytes: 1 }], fingerprint: '0123456789abcdef' } }))
      .rejects.toThrow(/refused/);
    expect(read).toBe(false);
    expect(await store.list(ANALYTICS_ROLLUPS_PREFIX)).toEqual([]);
  });

  it('R6. teardown wins: a tenant purged while its rollups build keeps none of them, and a neighbour keeps its own', async () => {
    const store = fakeStore();
    const part = (t: string): string => partFileKey(DAY1, t, batchIdFor([{ id: '1', createdAt: `${DAY1}T10:00:00.000Z` }]));
    for (const t of ['t-a', 't-b']) await store.put(part(t), Buffer.from('x'));
    for (const r of ROLLUP_NAMES) await store.put(rollupFileKey(DAY1, 't-b', r), Buffer.from('b'));
    const engine: AnalyticsEngine = {
      ...stubEngine(),
      async buildRollups({ out }) {
        // The purge lands mid-build, after the part files were read.
        await purgeTenantAnalyticsFiles('t-a', store, { storage });
        for (const r of ROLLUP_NAMES) await writeFile(out[r], 'late');
      },
    };
    await buildTenantDayRollups({ engine, store, candidate: { tenantId: 't-a', day: DAY1, files: [{ key: part('t-a'), sizeBytes: 1 }], fingerprint: '0123456789abcdef' } });
    expect([...store.files.keys()].filter((k) => k.includes('tenant=t-a/'))).toEqual([]);
    expect(await store.list(rollupDayPrefix(DAY1, 't-b'))).toHaveLength(ROLLUP_NAMES.length);
  });
});

/** One workflow's fleet row with just the cost history set (ADR 1226 P4 cases). */
function fleetOf(costDaily: Array<{ day: string; usd: number }>): FleetStats {
  return {
    rowsConsidered: 3, truncated: false, sinceOldest: `${DAY1}T00:00:00.000Z`,
    workflows: [{
      workflowId: 'wf-1', runs: 3, nonProductionRuns: 0, completed: 3, failed: 0, cancelled: 0, active: 0, successRate: 1,
      p50Ms: 10, p95Ms: 20, costUsdTotal: 10, costUsdMedian: 1, costUsdP95: 9, costSamples: 3, costDaily, excludedV1Forks: 0,
      topFailures: [], nodeFailures: [], lastRunAt: `${DAY2}T09:00:00.000Z`,
    }],
  };
}

describe('ADR 1226 D2 (P4) — the dashboard reads switch', () => {
  const now = new Date('2026-11-29T12:00:00.000Z');
  const AUTO = { OPENWOP_ANALYTICS_DASHBOARD_READS: 'auto' } as NodeJS.ProcessEnv;
  const streakThrough = (lastDay: string, n: number): ParityStreak => {
    let st: ParityStreak | null = null;
    for (let i = n - 1; i >= 0; i--) st = nextParityStreak(st, new Date(Date.parse(`${lastDay}T00:00:00.000Z`) - i * 86_400_000).toISOString().slice(0, 10), true);
    return st!;
  };

  it('P4-1. live on an older install, auto on a new one; auto needs the engine, a current export and 7 clean parity days', async () => {
    expect(await dashboardReadsMode(storage, {})).toBe('live');
    await storage.setAppMeta(FIRST_INSTALL_VERSION_KEY, DASHBOARD_READS_AUTO_SINCE);
    expect(await dashboardReadsMode(storage, {})).toBe('auto');
    expect(await dashboardReadsMode(storage, { OPENWOP_ANALYTICS_DASHBOARD_READS: 'live' })).toBe('live');
    expect(await resolveDashboardSource(storage, { OPENWOP_ANALYTICS_DASHBOARD_READS: 'live' }, now)).toMatchObject({ source: 'live' });

    __setAnalyticsEngineForTests('not installed');
    expect(await resolveDashboardSource(storage, AUTO, now)).toMatchObject({ source: 'live', reason: 'engine' });
    expect(await resolveDashboardSource(storage, { OPENWOP_ANALYTICS_DASHBOARD_READS: 'warehouse' }, now)).toMatchObject({ source: 'unavailable' });

    __setAnalyticsEngineForTests(stubEngine());
    expect(await resolveDashboardSource(storage, AUTO, now)).toMatchObject({ source: 'live', reason: 'export' }); // nothing exported yet
    await markExported(storage, '2026-11-29T11:00:00.000Z');
    expect(await resolveDashboardSource(storage, AUTO, now)).toMatchObject({ source: 'live', reason: 'parity' }); // no check has run
    await storage.kvSet(RUN_COST_PARITY_STREAK_KEY, JSON.stringify(streakThrough('2026-11-28', 6)));
    expect(await resolveDashboardSource(storage, AUTO, now)).toMatchObject({ source: 'live', reason: 'parity' });
    await storage.kvSet(RUN_COST_PARITY_STREAK_KEY, JSON.stringify(streakThrough('2026-11-28', 7)));
    expect(await resolveDashboardSource(storage, AUTO, now)).toEqual({ source: 'warehouse', mode: 'auto', asOf: '2026-11-29T11:00:00.000Z' });
    // A streak that stopped running is stale; a dirty day breaks it.
    await storage.kvSet(RUN_COST_PARITY_STREAK_KEY, JSON.stringify(streakThrough('2026-11-25', 9)));
    expect(await resolveDashboardSource(storage, AUTO, now)).toMatchObject({ source: 'live', reason: 'parity' });
    expect(nextParityStreak(streakThrough('2026-11-27', 9), '2026-11-28', false).cleanDays).toBe(0);
    expect(nextParityStreak(streakThrough('2026-11-27', 9), '2026-11-28', true).cleanDays).toBe(10);
    expect(nextParityStreak(streakThrough('2026-11-26', 9), '2026-11-28', true).cleanDays).toBe(1); // a gap restarts it
    // The export switched off: live, whatever the streak.
    await storage.kvSet(RUN_COST_PARITY_STREAK_KEY, JSON.stringify(streakThrough('2026-11-28', 7)));
    expect(await resolveDashboardSource(storage, { ...AUTO, OPENWOP_ANALYTICS_EXPORT: 'off' }, now)).toMatchObject({ source: 'live', reason: 'export' });
  });

  it('P4-2. fleet cost history: live is unchanged; auto without the engine answers live; warehouse without it is a 503', async () => {
    const stats = fleetOf([{ day: DAY1, usd: 9 }]);
    expect(await withWarehouseCostHistory(storage, 't-a', stats, { OPENWOP_ANALYTICS_DASHBOARD_READS: 'live' }, now)).toEqual({ ...stats, source: 'live' });
    __setAnalyticsEngineForTests('not installed');
    expect(await withWarehouseCostHistory(storage, 't-a', stats, AUTO, now)).toEqual({ ...stats, source: 'live' });
    await expect(withWarehouseCostHistory(storage, 't-a', stats, { OPENWOP_ANALYTICS_DASHBOARD_READS: 'warehouse' }, now)).rejects.toMatchObject({ httpStatus: 503 });
    // auto is never an error: a source check that throws (here, the outbox count) answers live.
    __setAnalyticsEngineForTests(stubEngine());
    await markExported(storage, '2026-11-29T11:00:00.000Z');
    const broken = Object.create(storage, { analyticsOutboxBacklog: { value: async () => { throw new Error('database unreachable'); } } }) as Storage;
    expect(await withWarehouseCostHistory(broken, 't-a', stats, AUTO, now)).toEqual({ ...stats, source: 'live' });
  });
});

describe.skipIf(!runRealEngine)('ADR 1226 D3 — rollups on the real engine (DuckDB)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'adr1226-rollup-')); });
  afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  async function readRollup(store: AnalyticsFileStore, tenantId: string, day: string, r: (typeof ROLLUP_NAMES)[number]): Promise<Record<string, unknown>[]> {
    return store.withLocalFiles([rollupFileKey(day, tenantId, r)], async ([p]) => {
      const conn = await __openLockedForTests([p]);
      if (!conn) throw new Error('engine did not load');
      try { return (await conn.readRows(`SELECT * EXCLUDE (day) FROM read_parquet('${p}', hive_partitioning = false)`)).map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v]))); } finally { conn.close(); }
    });
  }

  it('R5. builds the three rollups of a closed day; counts equal a hand count; a late part file rebuilds by overwrite', async () => {
    const engine = requireRealEngine();
    const store = createLocalAnalyticsStore(dir);
    const at = (h: number): string => `${DAY1}T${String(h).padStart(2, '0')}:00:00.000Z`;
    await storage.appendAnalyticsOutbox([
      row('t-a', '1', at(9)), row('t-a', '2', at(10)), row('t-a', '3', at(11), 'click'),
      runRow('t-a', '1', 'run.started', at(9), 'wf-1'), runRow('t-a', '2', 'run.completed', at(10), 'wf-1'),
      runRow('t-a', '3', 'run.failed', at(10), 'wf-2'), runRow('t-a', '4', 'run.dead-lettered', at(11), 'wf-2'),
      costRow('t-a', '5', at(10), 'claude-x', 0.25, 100, 20), costRow('t-a', '6', at(11), 'claude-x', 0.5, 300, 40),
      row('t-b', '9', at(9)), // a neighbour's row: its own files, never in t-a's rollups
      row('t-a', '7', `${DAY2}T09:00:00.000Z`), // DAY2 is not closed yet
    ]);
    await exportAnalyticsBatch({ storage, engine, store, now: NOW }, settings);
    // The same event re-delivered in a second part file is counted once.
    await storage.appendAnalyticsOutbox([row('t-a', '1', at(9))]);
    await exportAnalyticsBatch({ storage, engine, store, now: NOW }, settings);
    await markExported(storage, `${DAY2}T06:00:00.000Z`);

    const first = await runAnalyticsRollupTick({ storage, env: ROLLUP_ENV, now: NOW, engine, store });
    expect(first).toMatchObject({ outcome: 'built', built: 2, failed: 0 });
    expect(await readRollup(store, 't-a', DAY1, 'event_counts_daily')).toEqual([
      { source: 'behavioral', event_type: 'click', count: 1 },
      { source: 'behavioral', event_type: 'pageview', count: 2 },
      { source: 'run-events', event_type: 'run.completed', count: 1 },
      { source: 'run-events', event_type: 'run.cost', count: 2 },
      { source: 'run-events', event_type: 'run.dead-lettered', count: 1 },
      { source: 'run-events', event_type: 'run.failed', count: 1 },
      { source: 'run-events', event_type: 'run.started', count: 1 },
    ]);
    expect(await readRollup(store, 't-a', DAY1, 'run_outcomes_daily')).toEqual([
      { workflow_id: 'wf-1', started: 1, completed: 1, failed: 0, cancelled: 0, dead_lettered: 0 },
      { workflow_id: 'wf-2', started: 0, completed: 0, failed: 1, cancelled: 0, dead_lettered: 1 },
    ]);
    expect(await readRollup(store, 't-a', DAY1, 'run_cost_daily')).toEqual([
      { workflow_id: 'wf-1', provider: 'anthropic', model: 'claude-x', runs: 2, cost_usd: 0.75, tokens_in: 400, tokens_out: 60 },
    ]);
    expect(await store.list(rollupDayPrefix(DAY2, 't-a'))).toEqual([]);
    expect(await readRollup(store, 't-b', DAY1, 'event_counts_daily')).toEqual([{ source: 'behavioral', event_type: 'pageview', count: 1 }]);

    // Nothing changed: the next tick builds nothing.
    expect(await runAnalyticsRollupTick({ storage, env: ROLLUP_ENV, now: NOW, engine, store })).toMatchObject({ outcome: 'idle', built: 0 });

    // A late export for DAY1: the fingerprint moves, the day rebuilds, the same three files are overwritten.
    await storage.appendAnalyticsOutbox([row('t-a', '8', at(15), 'click')]);
    await exportAnalyticsBatch({ storage, engine, store, now: NOW }, settings);
    expect(await runAnalyticsRollupTick({ storage, env: ROLLUP_ENV, now: NOW, engine, store })).toMatchObject({ built: 1 });
    expect((await readRollup(store, 't-a', DAY1, 'event_counts_daily'))[0]).toEqual({ source: 'behavioral', event_type: 'click', count: 2 });
    const dayFiles = (await store.list(rollupDayPrefix(DAY1, 't-a'))).map((e) => e.key.slice(rollupDayPrefix(DAY1, 't-a').length)).sort();
    expect(dayFiles.filter((k) => k.endsWith('.parquet'))).toEqual(ROLLUP_NAMES.map((r) => `${r}.parquet`).sort());
    expect(dayFiles.filter((k) => k.startsWith('built-'))).toHaveLength(1);

    // OPENWOP_ANALYTICS_ROLLUPS=off stops the builder.
    expect(await runAnalyticsRollupTick({ storage, env: { ...ROLLUP_ENV, OPENWOP_ANALYTICS_ROLLUPS: 'off' }, now: NOW, engine, store })).toMatchObject({ outcome: 'off' });
  });

  it('P4-3. closed days read their fresh rollups, a stale day reads its parts, and a tenant never sees another tenant\'s days', async () => {
    const engine = requireRealEngine();
    const store = createLocalAnalyticsStore(dir);
    const at = (h: number): string => `${DAY1}T${String(h).padStart(2, '0')}:00:00.000Z`;
    await storage.appendAnalyticsOutbox([
      row('t-a', '1', at(9)), row('t-a', '2', at(10)), row('t-a', '3', at(11), 'click'),
      runRow('t-a', '1', 'run.completed', at(10), 'wf-1'),
      costRow('t-a', '5', at(10), 'claude-x', 0.25, 100, 20), costRow('t-a', '6', at(11), 'claude-x', 0.5, 300, 40),
      row('t-b', '9', at(9)),
      row('t-a', '7', `${DAY2}T09:00:00.000Z`), // DAY2 is not closed: no rollups
    ]);
    await exportAnalyticsBatch({ storage, engine, store, now: NOW }, settings);
    await markExported(storage, `${DAY2}T06:00:00.000Z`);
    await runAnalyticsRollupTick({ storage, env: ROLLUP_ENV, now: NOW, engine, store });

    const fromParts = await eventCountsByTypeAndDay({ tenantId: 't-a', from: DAY1, to: DAY2 }, { engine: { ...engine, readRollup: undefined }, store });
    const mixed = await eventCountsByTypeAndDay({ tenantId: 't-a', from: DAY1, to: DAY2 }, { engine, store, env: { OPENWOP_ANALYTICS_QUERY_CACHE_TTL_MS: '0' } });
    expect(fromParts.rollupDays).toBe(0);
    expect(mixed.rollupDays).toBe(1);
    expect(mixed.rows).toEqual(fromParts.rows);
    expect(mixed.rows).toContainEqual({ eventType: 'pageview', day: DAY1, count: 2 });

    const cost = await runCostDailyFromRollups({ tenantId: 't-a', from: DAY1, to: DAY2 }, { engine, store });
    expect(cost.rollupDays).toEqual([DAY1]);
    expect(cost.rows).toEqual([{ day: DAY1, workflowId: 'wf-1', costUsd: 0.75 }]);
    expect((await runCostDailyFromRollups({ tenantId: 't-b', from: DAY1, to: DAY2 }, { engine, store })).rows).toEqual([]);

    // The fleet history: DAY1 comes from the rollup, DAY2 (not closed) stays live.
    const WH = { OPENWOP_ANALYTICS_DASHBOARD_READS: 'warehouse', OPENWOP_ANALYTICS_QUERY_CACHE_TTL_MS: '0' } as NodeJS.ProcessEnv;
    const live = fleetOf([{ day: DAY1, usd: 9 }, { day: DAY2, usd: 1 }]);
    expect(await withWarehouseCostHistory(storage, 't-a', live, WH, NOW(), { engine, store })).toMatchObject({
      source: 'warehouse', asOf: `${DAY2}T06:00:00.000Z`,
      workflows: [{ workflowId: 'wf-1', costDaily: [{ day: DAY1, usd: 0.75 }, { day: DAY2, usd: 1 }] }],
    });
    // t-b's DAY1 rollup holds no spend of its own: none of t-a's 0.75 reaches it.
    const tb = await withWarehouseCostHistory(storage, 't-b', live, WH, NOW(), { engine, store });
    expect(tb.workflows[0]?.costDaily).toEqual([{ day: DAY2, usd: 1 }]);

    // A late part file makes DAY1 stale: it reads its parts until the builder rebuilds it.
    await storage.appendAnalyticsOutbox([row('t-a', '8', at(15), 'click')]);
    await exportAnalyticsBatch({ storage, engine, store, now: NOW }, settings);
    const stale = await eventCountsByTypeAndDay({ tenantId: 't-a', from: DAY1, to: DAY1 }, { engine, store, env: { OPENWOP_ANALYTICS_QUERY_CACHE_TTL_MS: '0' } });
    expect(stale.rollupDays).toBe(0);
    expect(stale.rows).toContainEqual({ eventType: 'click', day: DAY1, count: 2 });
    expect((await runCostDailyFromRollups({ tenantId: 't-a', from: DAY1, to: DAY1 }, { engine, store, env: { OPENWOP_ANALYTICS_QUERY_CACHE_TTL_MS: '0' } })).rollupDays).toEqual([]);
  });
});

describe.skipIf(!runRealEngine)('ADR 1192 D8 / ANA-7b — a subject erased from the exported files (DuckDB)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'ana7b-')); });
  afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  const subj = (tenantId: string, key: string, occurredAt: string, subjectRef: string): AnalyticsOutboxRow => ({ ...row(tenantId, key, occurredAt), subjectRef });
  const deps = (store: AnalyticsFileStore, extra: Partial<AnalyticsFileEraseDeps> = {}): AnalyticsFileEraseDeps => ({
    storage, stores: [store], loadEngine: async () => realEngine, env: {} as NodeJS.ProcessEnv, waitMs: 300, ...extra,
  });
  /** Every subject ref left in a tenant's part files, by dedupe key. */
  async function refsIn(store: AnalyticsFileStore, tenantId: string): Promise<string[]> {
    const keys = (await store.list(tenantPrefix(tenantId))).map((e) => e.key).filter((k) => k.includes('/part-'));
    if (keys.length === 0) return [];
    return store.withLocalFiles(keys, async (paths) => {
      const conn = await __openLockedForTests(paths);
      if (!conn) throw new Error('engine did not load');
      try {
        return (await conn.readRows(`SELECT subject_ref FROM read_parquet([${paths.map((p) => `'${p}'`).join(', ')}], hive_partitioning = false) ORDER BY dedupe_key`)).map((r) => String(r.subject_ref));
      } finally { conn.close(); }
    });
  }
  async function seed(store: AnalyticsFileStore): Promise<void> {
    await storage.appendAnalyticsOutbox([
      subj('t-a', '1', `${DAY1}T09:00:00.000Z`, 'visitor:abc'),
      subj('t-a', '2', `${DAY1}T10:00:00.000Z`, 'visitor:zzz'),
      subj('t-a', '3', `${DAY2}T09:00:00.000Z`, 'visitor:abc'), // DAY2 holds only the subject
      subj('t-b', '4', `${DAY1}T09:00:00.000Z`, 'visitor:abc'), // a neighbour with the same ref
    ]);
    await exportAnalyticsBatch({ storage, engine: requireRealEngine(), store, now: NOW }, settings);
  }

  it('E1. removes this tenant\'s rows of the subject and nothing else; a file left empty goes with its day\'s rollups; a re-run finds nothing', async () => {
    const store = createLocalAnalyticsStore(dir);
    await seed(store);
    await store.put(rollupFileKey(DAY2, 't-a', 'event_counts_daily'), Buffer.from('stale'));
    const bBefore = await store.list(tenantPrefix('t-b'));
    // Two outbox rows and two file rows of t-a's subject.
    expect(await eraseAnalyticsFilesSubjectWith(deps(store), 't-a', 'visitor:abc')).toEqual({ rowsTouched: 4 });
    expect(await refsIn(store, 't-a')).toEqual(['visitor:zzz']);
    expect(await store.list(partitionPrefix(DAY2, 't-a'))).toEqual([]);
    expect(await store.list(rollupDayPrefix(DAY2, 't-a'))).toEqual([]);
    expect(await store.list(tenantPrefix('t-b'))).toEqual(bBefore);
    expect(await refsIn(store, 't-b')).toEqual(['visitor:abc']);
    expect(await eraseAnalyticsFilesSubjectWith(deps(store), 't-a', 'visitor:abc')).toEqual({ rowsTouched: 0 });
    expect(await storage.kvGet(ANALYTICS_EXPORT_LEASE_KEY)).toBeNull();
  });

  it('E2. the access export reads the same rows, this tenant only, and is empty after the erasure', async () => {
    const store = createLocalAnalyticsStore(dir);
    await seed(store);
    const before = await exportAnalyticsFilesSubjectWith(deps(store), 't-a', 'visitor:abc');
    expect(before.analyticsFileEvents?.map((e) => [(e as { subjectRef: string }).subjectRef, (e as { occurredAt: string }).occurredAt]))
      .toEqual([['visitor:abc', `${DAY1}T09:00:00.000Z`], ['visitor:abc', `${DAY2}T09:00:00.000Z`]]);
    await eraseAnalyticsFilesSubjectWith(deps(store), 't-a', 'visitor:abc');
    expect(await exportAnalyticsFilesSubjectWith(deps(store), 't-a', 'visitor:abc')).toEqual({});
  });

  it('E3. a live export lease held by another worker makes it fail, and nothing is touched', async () => {
    const store = createLocalAnalyticsStore(dir);
    await seed(store);
    await storage.kvCompareAndSwap(ANALYTICS_EXPORT_LEASE_KEY, null, JSON.stringify({ holder: 'another-worker', expiresAt: Date.now() + 60_000 }));
    const filesBefore = await store.list(tenantPrefix('t-a'));
    await expect(eraseAnalyticsFilesSubjectWith(deps(store, { waitMs: 50 }), 't-a', 'visitor:abc')).rejects.toThrow(/export lease stayed busy/);
    expect(await store.list(tenantPrefix('t-a'))).toEqual(filesBefore);
    expect(await refsIn(store, 't-a')).toEqual(['visitor:abc', 'visitor:zzz', 'visitor:abc']);
  });

  it('E4. files and no engine is a failure, never an empty success; no files needs no engine', async () => {
    const store = createLocalAnalyticsStore(dir);
    await seed(store);
    const noEngine = async (): Promise<{ available: false; reason: string }> => ({ available: false, reason: 'not installed' });
    await expect(eraseAnalyticsFilesSubjectWith(deps(store, { loadEngine: noEngine }), 't-a', 'visitor:abc')).rejects.toThrow(/engine is unavailable/);
    await expect(exportAnalyticsFilesSubjectWith(deps(store, { loadEngine: noEngine }), 't-a', 'visitor:abc')).rejects.toThrow(/engine is unavailable/);
    const never = async (): Promise<never> => { throw new Error('the engine was loaded with no file to read'); };
    expect(await eraseAnalyticsFilesSubjectWith(deps(store, { loadEngine: never }), 't-none', 'visitor:abc')).toEqual({ rowsTouched: 0 });
    expect(await exportAnalyticsFilesSubjectWith(deps(store, { loadEngine: never }), 't-none', 'visitor:abc')).toEqual({});
  });
});
