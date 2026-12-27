/**
 * ADR 1192 — the 2026-11-29 grade fixes (DATA-ASSESSMENT PQ-1..7, GEN-W3-9,
 * W3WF-1), over the in-memory SQLite storage, a stub engine and an in-memory
 * store. The real-engine cases live in `adr1192-analytics-parquet.test.ts`.
 *
 * Red when:
 *  - PQ-1: the anon→user fold leaves the anon tenant's files behind; the route
 *    stops calling the purge right after `reassignTenant`; the orphan sweep
 *    purges a prefix that still has an anchor, a recent one, a `user:` one, or
 *    runs with the anon lifecycle off.
 *  - PQ-3: the exporter's engine runs outside the query budget; the defaults
 *    are not memory-safe (concurrency 1, 64 MiB, 128MB).
 *  - PQ-4: an outbox growing with no engine is a note, not attention; lag is
 *    measured on anon rows the fold holds back; a recent last error is dropped.
 *  - PQ-5: the purge deletes the prefix before the outbox rows; it misses a
 *    store location this install exported to before.
 *  - PQ-7: held anon rows alone wake the exporter; a glob in the store dir is
 *    accepted.
 *  - GEN-W3-9: re-exporting the same rows writes a second file.
 *  - PQ-2 / W3WF-1: the exporter's worker is unnamed.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { ANALYTICS_DEAD_LETTER_FLOOR, type AnalyticsOutboxRow } from '../src/storage/analyticsOutbox.js';
import { __setAnalyticsEngineForTests, tryAcquireAnalyticsEngineSlot, DEFAULT_ENGINE_MEMORY, type AnalyticsEngine } from '../src/host/analytics/analyticsEngine.js';
import { analyticsLocalDir, createLocalAnalyticsStore, __setAnalyticsFileStoreForTests, type AnalyticsFileStore } from '../src/host/analytics/analyticsFileStore.js';
import {
  analyticsExportSettings, exportAnalyticsBatch, purgeTenantAnalyticsFiles, readAnalyticsExportState, runAnalyticsExportTick,
  sweepOrphanAnalyticsPrefixes, ANALYTICS_EXPORT_STATE_KEY, ORPHAN_SWEEP_MAX_TENANTS,
  analyticsSubjectRefs, eraseAnalyticsOutboxSubject, exportAnalyticsOutboxSubject,
} from '../src/host/analytics/analyticsExporter.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { registeredSubjectEraserIds } from '../src/host/subjectErasure.js';
import { subjectExportCoverage } from '../src/host/subjectExport.js';
import { batchIdFor, partFileKey, rollupFileKey, tenantPrefix, ROLLUP_NAMES } from '../src/host/analytics/analyticsLayout.js';
import { analyticsQueryLimits, eventCountsByTypeAndDay, __resetAnalyticsQueryStateForTests } from '../src/host/analytics/analyticsQuery.js';
import { analyticsExportCheck } from '../src/features/data-health/service.js';
import { RETENTION_HOLD_KV_PREFIX } from '../src/host/retentionHold.js';

const DAY1 = '2026-11-27';
const NOW = (): Date => new Date('2026-11-29T12:00:00.000Z');
const settings = { ...analyticsExportSettings({}), anonHoldHours: 0, pauseMs: 0 };
const row = (tenantId: string, key: string, occurredAt = `${DAY1}T10:00:00.000Z`): AnalyticsOutboxRow => ({
  tenantId, subjectRef: 'visitor:abc', eventType: 'pageview', occurredAt, source: 'behavioral',
  properties: { path: '/x' }, dedupeKey: `behavioral:${tenantId}:${key}`,
});

function memStore(location = 'mem'): AnalyticsFileStore & { files: Map<string, Buffer> } {
  const files = new Map<string, Buffer>();
  return {
    kind: 'blob', location, files,
    async put(key, bytes) { files.set(key, bytes); },
    async list(prefix) { return [...files.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, sizeBytes: b.byteLength })).sort((a, b) => (a.key < b.key ? -1 : 1)); },
    async delete(key) { return files.delete(key); },
    async withLocalFiles(keys, fn) {
      const dir = await mkdtemp(path.join(tmpdir(), 'adr1192-gf-'));
      try {
        const paths: string[] = [];
        for (const [i, k] of keys.entries()) { const p = path.join(dir, `${i}.parquet`); await writeFile(p, files.get(k) ?? Buffer.alloc(0)); paths.push(p); }
        return await fn(paths);
      } finally { await rm(dir, { recursive: true, force: true }); }
    },
  };
}

function stubEngine(): AnalyticsEngine {
  return {
    name: 'stub',
    async writeParquet(files) { for (const f of files) await writeFile(f.path, f.rows.map((r) => JSON.stringify(r)).join('\n')); },
    async countEventsByTypeAndDay() { return []; },
  };
}

let storage: Storage;
const savedEnv = { ...process.env };
beforeEach(async () => { storage = await openStorage('memory://'); });
afterEach(() => {
  __setAnalyticsEngineForTests(null);
  __setAnalyticsFileStoreForTests(null);
  __resetAnalyticsQueryStateForTests();
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
});

describe('PQ-1 — anon-era files do not survive the fold or the account delete', () => {
  it('export as anon, fold, delete the account: the store is empty', async () => {
    const store = memStore();
    __setAnalyticsFileStoreForTests(store);
    const anon = 'anon:visitor-1';
    const user = 'user:u1';
    await storage.appendAnalyticsOutbox([row(anon, '1'), row(anon, '2')]);
    await exportAnalyticsBatch({ storage, engine: stubEngine(), store, now: NOW }, settings);
    expect((await store.list(tenantPrefix(anon))).length).toBe(1);

    // What the migrate route does: fold, then purge the anon prefix (outbox kept).
    await storage.appendAnalyticsOutbox([row(anon, 'pending')]);
    await storage.reassignTenant(anon, user);
    expect(await purgeTenantAnalyticsFiles(anon, undefined, { storage, outbox: false })).toBe(1);
    expect(await store.list(tenantPrefix(anon))).toEqual([]);
    // The pending row moved to the user and still exports, under the user's prefix.
    const pending = await storage.listPendingAnalyticsOutbox({ limit: 10 });
    expect(pending.map((r) => r.tenantId)).toEqual([user]);
    await exportAnalyticsBatch({ storage, engine: stubEngine(), store, now: NOW }, settings);
    expect((await store.list(tenantPrefix(user))).length).toBe(1);

    // The account delete's purge hook body: the user prefix goes too.
    await purgeTenantAnalyticsFiles(user, undefined, { storage });
    expect(await store.list('analytics/')).toEqual([]);
  });

  it('a tenant under legal hold keeps its files and outbox rows (ADR 0657 D8 census: the fold and the orphan sweep are doors of their own)', async () => {
    const store = memStore();
    const held = 'anon:visitor-held';
    await storage.appendAnalyticsOutbox([row(held, '1')]);
    await exportAnalyticsBatch({ storage, engine: stubEngine(), store, now: NOW }, settings);
    await storage.appendAnalyticsOutbox([row(held, 'pending')]);
    expect((await store.list(tenantPrefix(held))).length).toBe(1);
    // The hold collection's key (`listHeldTenantsFrom` reads the key, never the body).
    await storage.kvSet(`${RETENTION_HOLD_KV_PREFIX}${held}`, JSON.stringify({ tenantId: held, reason: 'litigation', createdAt: NOW().toISOString() }));
    expect(await purgeTenantAnalyticsFiles(held, store, { storage })).toBe(0);
    expect((await store.list(tenantPrefix(held))).length).toBe(1);
    expect((await storage.analyticsOutboxBacklog()).pending).toBe(1);
  });

  it('the route purges the anon tenant right after reassignTenant, never failing the sign-in on it', () => {
    const src = readFileSync(new URL('../src/routes/migrate.ts', import.meta.url), 'utf8');
    const fold = src.indexOf('await deps.storage.reassignTenant(anonTenantId, userTenantId, { reopenAnalyticsOutbox: true })');
    const purge = src.indexOf('purgeTenantAnalyticsFiles(anonTenantId, undefined, { storage: deps.storage, outbox: false })');
    expect(fold).toBeGreaterThan(0);
    expect(purge).toBeGreaterThan(fold);
    // Inside a try: a failed purge is logged and left to the orphan sweep.
    expect(src.slice(fold, purge)).toContain('try {');
    expect(src.slice(purge)).toContain("log.warn('analytics_fold_purge_failed'");
  });

  it('the orphan sweep purges only old anon prefixes with no anchor; with the lifecycle on it uses that window', async () => {
    const store = memStore();
    const put = (tenant: string, day: string): Promise<void> => store.put(partFileKey(day, tenant, batchIdFor([{ id: `${tenant}${day}`, createdAt: `${day}T00:00:00.000Z` }])), Buffer.from('x'));
    await put('anon:orphan', '2026-09-01');
    await put('anon:recent', '2026-11-28');
    await put('anon:anchored', '2026-09-01');
    await put('user:someone', '2026-09-01');
    // An anchor: a host-extension row carrying the tenant.
    await storage.kvSet('hostext:roster:anon:anchored:x', JSON.stringify({ tenantId: 'anon:anchored' }));

    // Turned off explicitly: nothing is touched.
    expect((await sweepOrphanAnalyticsPrefixes(storage, { store, env: { OPENWOP_ANALYTICS_ORPHAN_SWEEP: 'off' }, now: NOW() })).outcome).toBe('off');
    expect((await store.list('analytics/')).length).toBe(4);

    const r = await sweepOrphanAnalyticsPrefixes(storage, { store, env: { OPENWOP_ANON_TENANT_RETENTION_DAYS: '30' }, now: NOW() });
    expect(r).toMatchObject({ outcome: 'swept', purged: 1, files: 1 });
    const left = (await store.list('analytics/')).map((e) => e.key);
    expect(left.some((k) => k.startsWith(tenantPrefix('anon:orphan')))).toBe(false);
    expect(left.some((k) => k.startsWith(tenantPrefix('anon:recent')))).toBe(true);
    expect(left.some((k) => k.startsWith(tenantPrefix('user:someone')))).toBe(true);
  });
});

describe('PQ-1 residual / PQ-9 / PQ-10 — the orphan sweep on a default install', () => {
  const putDay = (store: ReturnType<typeof memStore>, tenant: string, day: string): Promise<void> =>
    store.put(partFileKey(day, tenant, batchIdFor([{ id: `${tenant}${day}`, createdAt: `${day}T00:00:00.000Z` }])), Buffer.from('x'));

  it('PQ-1: with OPENWOP_ANON_TENANT_RETENTION_DAYS unset it still sweeps, past a fixed 7-day floor', async () => {
    const store = memStore();
    await putDay(store, 'anon:old', '2026-11-01'); // 28 days old
    await putDay(store, 'anon:week', '2026-11-25'); // 4 days old: inside the floor
    const r = await sweepOrphanAnalyticsPrefixes(storage, { store, env: {}, now: NOW() });
    expect(r).toMatchObject({ outcome: 'swept', purged: 1 });
    const left = (await store.list('analytics/')).map((e) => e.key);
    expect(left.some((k) => k.startsWith(tenantPrefix('anon:old')))).toBe(false);
    expect(left.some((k) => k.startsWith(tenantPrefix('anon:week')))).toBe(true);
  });

  it('ADR 1226 D3: an anon tenant whose only files left are rollups is swept too', async () => {
    const store = memStore();
    for (const r of ROLLUP_NAMES) await store.put(rollupFileKey('2026-11-01', 'anon:rollups-only', r), Buffer.from('x'));
    const r = await sweepOrphanAnalyticsPrefixes(storage, { store, env: {}, now: NOW() });
    expect(r).toMatchObject({ outcome: 'swept', purged: 1 });
    expect(await store.list('analytics/')).toEqual([]);
  });

  it('PQ-10: the sweep never deletes the tenant\'s outbox rows; since review PR #6455 a pending row anchors its files', async () => {
    const store = memStore();
    await putDay(store, 'anon:fresh-events', '2026-11-01');
    await storage.appendAnalyticsOutbox([row('anon:fresh-events', 'new', '2026-11-29T10:00:00.000Z')]);
    expect((await sweepOrphanAnalyticsPrefixes(storage, { store, env: {}, now: NOW() })).purged).toBe(0);
    expect((await store.list(tenantPrefix('anon:fresh-events'))).length).toBe(1);
    expect((await storage.analyticsOutboxBacklog()).pending).toBe(1);
  });

  it('PQ-1 review (PR #6455): a chat session or any outbox row, exported or not, anchors an anon prefix', async () => {
    const store = memStore();
    await putDay(store, 'anon:chat-only', '2026-10-01');
    await putDay(store, 'anon:exported-only', '2026-10-01');
    await putDay(store, 'anon:nothing', '2026-10-01');
    const at = '2026-10-01T00:00:00.000Z';
    await storage.createChatSession({ sessionId: 'cs-anchor', tenantId: 'anon:chat-only', title: 'x', createdAt: at, updatedAt: at, messageCount: 0 });
    await storage.appendAnalyticsOutbox([row('anon:exported-only', '1')]);
    const ids = (await storage.listPendingAnalyticsOutbox({ limit: 10 })).map((r) => r.id);
    await storage.markAnalyticsOutboxExported(ids, at);
    expect((await storage.analyticsOutboxBacklog()).pending).toBe(0);
    const r = await sweepOrphanAnalyticsPrefixes(storage, { store, env: {}, now: NOW() });
    expect(r).toMatchObject({ checked: 3, purged: 1 });
    expect(await store.list(tenantPrefix('anon:nothing'))).toEqual([]);
    expect((await store.list(tenantPrefix('anon:chat-only'))).length).toBe(1);
    expect((await store.list(tenantPrefix('anon:exported-only'))).length).toBe(1);
  });

  it('PQ-9: a capped sweep resumes after the last prefix it checked', async () => {
    const store = memStore();
    // More anchored candidates than the cap sort first; the orphan sorts last.
    for (let i = 0; i < ORPHAN_SWEEP_MAX_TENANTS; i += 1) {
      const t = `anon:a${String(i).padStart(4, '0')}`;
      await putDay(store, t, '2026-10-01');
      await storage.kvSet(`hostext:roster:${t}:x`, JSON.stringify({ tenantId: t }));
    }
    await putDay(store, 'anon:zz-orphan', '2026-10-01');
    const first = await sweepOrphanAnalyticsPrefixes(storage, { store, env: {}, now: NOW() });
    expect(first).toMatchObject({ checked: ORPHAN_SWEEP_MAX_TENANTS, purged: 0 });
    expect(first.nextAfter).not.toBeNull();
    const second = await sweepOrphanAnalyticsPrefixes(storage, { store, env: {}, now: NOW(), after: first.nextAfter });
    expect(second).toMatchObject({ purged: 1, nextAfter: null });
    expect((await store.list(tenantPrefix('anon:zz-orphan')))).toEqual([]);
  });
});

describe('PQ-N5 — the orphan sweep reports held tenants as held, not purged', () => {
  it('an unanchored anon prefix under legal hold is kept and counted in skippedHold', async () => {
    const store = memStore();
    const t = 'anon:held-orphan';
    await store.put(partFileKey('2026-10-01', t, batchIdFor([{ id: `${t}x`, createdAt: '2026-10-01T00:00:00.000Z' }])), Buffer.from('x'));
    await storage.kvSet(`${RETENTION_HOLD_KV_PREFIX}${t}`, JSON.stringify({ tenantId: t, reason: 'litigation', createdAt: NOW().toISOString() }));
    const r = await sweepOrphanAnalyticsPrefixes(storage, { store, env: {}, now: NOW() });
    expect(r).toMatchObject({ checked: 1, purged: 0, skippedHold: 1, files: 0 });
    expect((await store.list(tenantPrefix(t))).length).toBe(1);
  });

  it('with no explicit store it sweeps every remembered local directory, not only the current store (review M4)', async () => {
    const oldDir = await mkdtemp(path.join(tmpdir(), 'adr1192-pqn5-'));
    try {
      const oldStore = createLocalAnalyticsStore(oldDir);
      await storage.setAppMeta(ANALYTICS_EXPORT_STATE_KEY, JSON.stringify({ storeLocations: [{ kind: 'local', location: oldStore.location }] }));
      __setAnalyticsFileStoreForTests(memStore('current'));
      const t = 'anon:old-dir-orphan';
      await oldStore.put(partFileKey('2026-10-01', t, batchIdFor([{ id: `${t}x`, createdAt: '2026-10-01T00:00:00.000Z' }])), Buffer.from('x'));
      const r = await sweepOrphanAnalyticsPrefixes(storage, { env: {}, now: NOW() });
      expect(r).toMatchObject({ checked: 1, purged: 1, skippedHold: 0 });
      expect(await oldStore.list(tenantPrefix(t))).toEqual([]);
    } finally {
      await rm(oldDir, { recursive: true, force: true });
    }
  });
});

describe('PQ-N2 / PQ-N3 — a bad store never fails erasure; folded analytics export again', () => {
  it('PQ-N2: a store that cannot be resolved is logged, and the purge still deletes the outbox rows', async () => {
    await storage.appendAnalyticsOutbox([row('user:bad-dir', '1')]);
    const n = await purgeTenantAnalyticsFiles('user:bad-dir', undefined, { storage, env: { OPENWOP_ANALYTICS_DIR: '/tmp/a[b' } });
    expect(n).toBe(0);
    expect((await storage.analyticsOutboxBacklog()).pending).toBe(0);
  });

  it('PQ-N3: the fold reopens exported anon rows, so they export again under the user', async () => {
    const store = memStore();
    const anon = 'anon:visitor-n3';
    const user = 'user:u-n3';
    await storage.appendAnalyticsOutbox([row(anon, '1'), row(anon, '2')]);
    await exportAnalyticsBatch({ storage, engine: stubEngine(), store, now: NOW }, settings);
    expect((await storage.analyticsOutboxBacklog()).pending).toBe(0);
    // A dead-lettered row stays dead-lettered.
    await storage.appendAnalyticsOutbox([row(anon, 'dead')]);
    const dead = (await storage.listPendingAnalyticsOutbox({ limit: 10 })).map((r) => r.id);
    await storage.markAnalyticsOutboxExported(dead, ANALYTICS_DEAD_LETTER_FLOOR);
    // The fold, in the route's order: re-key with the reopen, purge the anon files.
    const folded = await storage.reassignTenant(anon, user, { reopenAnalyticsOutbox: true });
    expect(folded.analyticsOutboxReopened).toBe(2);
    await purgeTenantAnalyticsFiles(anon, store, { storage, outbox: false });
    expect(await store.list(tenantPrefix(anon))).toEqual([]);
    await exportAnalyticsBatch({ storage, engine: stubEngine(), store, now: NOW }, settings);
    expect((await store.list(tenantPrefix(user))).length).toBe(1);
    expect((await storage.analyticsOutboxBacklog()).deadLettered).toBe(1);
    // Without the option a fold reopens nothing (other folds keep their stamps).
    await storage.appendAnalyticsOutbox([row('anon:other', '1')]);
    await exportAnalyticsBatch({ storage, engine: stubEngine(), store, now: NOW }, settings);
    expect((await storage.reassignTenant('anon:other', 'user:other')).analyticsOutboxReopened).toBeUndefined();
    expect((await storage.analyticsOutboxBacklog()).pending).toBe(0);
    // The route asks the fold for it.
    const src = readFileSync(new URL('../src/routes/migrate.ts', import.meta.url), 'utf8');
    expect(src).toContain('reassignTenant(anonTenantId, userTenantId, { reopenAnalyticsOutbox: true })');
  });

  it('PQ-N3 review (PR #6455): an exporter batch that runs while the fold commits loses no anon row', async () => {
    const anon = 'anon:visitor-race';
    const user = 'user:u-race';
    const plain = memStore();
    // Exported before sign-in: the file the fold will purge.
    await storage.appendAnalyticsOutbox([row(anon, 'old')]);
    await exportAnalyticsBatch({ storage, engine: stubEngine(), store: plain, now: NOW }, settings);
    // A second anon row is pending; an exporter batch has read it and is
    // uploading under the anon prefix when the route folds and purges.
    await storage.appendAnalyticsOutbox([row(anon, 'new')]);
    let folded = false;
    const racing: AnalyticsFileStore & { files: Map<string, Buffer> } = {
      ...plain,
      async put(key, bytes) {
        await plain.put(key, bytes);
        if (folded) return;
        folded = true;
        await storage.reassignTenant(anon, user, { reopenAnalyticsOutbox: true });
        await purgeTenantAnalyticsFiles(anon, plain, { storage, outbox: false });
      },
    };
    const raced = await exportAnalyticsBatch({ storage, engine: stubEngine(), store: racing, now: NOW }, settings);
    expect(folded).toBe(true);
    // The batch found the anon tenant gone and stamped nothing; its late file
    // is gone (the route's purge got there first, so the batch had none left).
    expect(raced.rowsMarked).toBe(0);
    expect(raced.filesWritten).toBe(0);
    expect(await plain.list(tenantPrefix(anon))).toEqual([]);
    // Both rows, the one exported before sign-in included, export under the user.
    const pending = await storage.listPendingAnalyticsOutbox({ limit: 10 });
    expect(pending.map((r) => r.tenantId).sort()).toEqual([user, user]);
    await exportAnalyticsBatch({ storage, engine: stubEngine(), store: plain, now: NOW }, settings);
    expect((await storage.analyticsOutboxBacklog()).pending).toBe(0);
    expect((await plain.list(tenantPrefix(user))).length).toBe(1);
  });
});

describe('PQ-8 — the exporter holds the engine slot only while it writes Parquet', () => {
  it('a query is not refused while the exporter uploads', async () => {
    await storage.appendAnalyticsOutbox([row('t-a', '1')]);
    const env = { OPENWOP_ANALYTICS_EXPORT_ANON_HOLD_HOURS: '0' };
    const store = memStore();
    let slotFreeDuringUpload: boolean | null = null;
    const watching: typeof store = {
      ...store,
      async put(key, bytes) {
        const probe = tryAcquireAnalyticsEngineSlot(1);
        slotFreeDuringUpload = probe !== null;
        probe?.();
        await store.put(key, bytes);
      },
    };
    let slotHeldDuringWrite: boolean | null = null;
    const engine: AnalyticsEngine = {
      ...stubEngine(),
      async writeParquet(files) {
        const probe = tryAcquireAnalyticsEngineSlot(1);
        slotHeldDuringWrite = probe === null;
        probe?.();
        await stubEngine().writeParquet(files);
      },
    };
    expect((await runAnalyticsExportTick({ storage, env, engine, store: watching, now: NOW })).outcome).toBe('exported');
    expect(slotHeldDuringWrite).toBe(true);
    expect(slotFreeDuringUpload).toBe(true);
  });
});

describe('PQ-5 — the purge deletes outbox rows first, then every location', () => {
  it('outbox rows go before the prefix, so a mid-batch exporter finds the tenant gone', async () => {
    const order: string[] = [];
    const store = memStore();
    const watched: AnalyticsFileStore = {
      ...store,
      async list(prefix) { order.push('list'); return store.list(prefix); },
    };
    const spy: Storage = {
      ...storage,
      async deleteAnalyticsOutboxForTenant(tenantId) { order.push('outbox'); return storage.deleteAnalyticsOutboxForTenant ? storage.deleteAnalyticsOutboxForTenant(tenantId) : { deleted: 0 }; },
    };
    await storage.appendAnalyticsOutbox([row('t-gone', '1')]);
    await purgeTenantAnalyticsFiles('t-gone', watched, { storage: spy });
    expect(order[0]).toBe('outbox');
    expect(order).toContain('list');
    expect((await storage.analyticsOutboxBacklog()).pending).toBe(0);
  });

  it('a purge reaches a local directory this install exported to before the store changed', async () => {
    const oldDir = await mkdtemp(path.join(tmpdir(), 'adr1192-old-'));
    try {
      const oldStore = createLocalAnalyticsStore(oldDir);
      await storage.appendAnalyticsOutbox([row('t-x', '1')]);
      const env = { OPENWOP_ANALYTICS_EXPORT_ANON_HOLD_HOURS: '0', OPENWOP_ANALYTICS_EXPORT_PAUSE_MS: '0' };
      expect((await runAnalyticsExportTick({ storage, env, engine: stubEngine(), store: oldStore, now: NOW })).outcome).toBe('exported');
      expect((await readAnalyticsExportState(storage)).storeLocations).toEqual([{ kind: 'local', location: oldStore.location }]);
      // The install now resolves another store; the purge still reaches the old one.
      __setAnalyticsFileStoreForTests(memStore('new'));
      expect(await purgeTenantAnalyticsFiles('t-x', undefined, { storage })).toBe(1);
      expect(await oldStore.list(tenantPrefix('t-x'))).toEqual([]);
    } finally { await rm(oldDir, { recursive: true, force: true }); }
  });

  it('a corrupt remembered-locations field reads as none, never a throw', async () => {
    await storage.setAppMeta(ANALYTICS_EXPORT_STATE_KEY, JSON.stringify({ storeLocations: [{ kind: 'ftp', location: 1 }, 'x'] }));
    expect((await readAnalyticsExportState(storage)).storeLocations).toEqual([]);
  });
});

describe('PQ-3 — one engine budget, memory-safe defaults', () => {
  it('defaults: one engine at a time, 64 MiB of files, 128MB of engine memory', () => {
    expect(analyticsQueryLimits({})).toMatchObject({ concurrency: 1, maxBytes: 64 * 1024 * 1024 });
    expect(DEFAULT_ENGINE_MEMORY).toBe('128MB');
  });

  it('the exporter waits while a query holds the slot, and a query is refused while the exporter holds it', async () => {
    await storage.appendAnalyticsOutbox([row('t-a', '1')]);
    const env = { OPENWOP_ANALYTICS_EXPORT_ANON_HOLD_HOURS: '0' };
    const held = tryAcquireAnalyticsEngineSlot(1);
    expect(held).not.toBeNull();
    expect((await runAnalyticsExportTick({ storage, env, engine: stubEngine(), store: memStore(), now: NOW })).outcome).toBe('engine-busy');
    expect((await storage.analyticsOutboxBacklog()).pending).toBe(1);
    await expect(eventCountsByTypeAndDay({ tenantId: 't-a', from: DAY1, to: DAY1 }, { engine: stubEngine(), store: memStore(), env: { OPENWOP_ANALYTICS_QUERY_CACHE_TTL_MS: '0' } }))
      .rejects.toMatchObject({ name: 'AnalyticsBusyError', kind: 'busy' });
    held?.();
    expect((await runAnalyticsExportTick({ storage, env, engine: stubEngine(), store: memStore(), now: NOW })).outcome).toBe('exported');
    // The tick released its slot.
    const again = tryAcquireAnalyticsEngineSlot(1);
    expect(again).not.toBeNull();
    again?.();
  });
});

describe('PQ-4 — Data Health escalates a growing outbox and measures real lag', () => {
  it('outbox on, no engine, rows pending: attention', async () => {
    process.env.OPENWOP_ANALYTICS_OUTBOX = 'on';
    __setAnalyticsEngineForTests('not installed');
    await storage.appendAnalyticsOutbox([row('t-a', '1')]);
    const check = await analyticsExportCheck(storage, {}, NOW());
    expect(check).toMatchObject({ status: 'attention', code: 'engine-unavailable' });
  });

  it('a held anon row is not lag; a non-anon row older than two intervals is', async () => {
    __setAnalyticsEngineForTests(stubEngine());
    await storage.appendAnalyticsOutbox([row('anon:v', '1')]);
    const created = Date.parse((await storage.analyticsOutboxBacklog()).oldestCreatedAt ?? '');
    const env = { OPENWOP_ANALYTICS_EXPORT_INTERVAL_MS: '60000', OPENWOP_ANALYTICS_EXPORT_ANON_HOLD_HOURS: '24' };
    // Ten minutes later the anon row is inside its hold: current.
    expect((await analyticsExportCheck(storage, env, new Date(created + 600_000))).code).toBe('current');
    await storage.appendAnalyticsOutbox([row('user:u', '2')]);
    const userCreated = Date.parse((await storage.analyticsOutboxBacklog()).oldestNonAnonCreatedAt ?? '');
    const check = await analyticsExportCheck(storage, env, new Date(userCreated + 3 * 60_000));
    expect(check).toMatchObject({ status: 'attention', code: 'behind' });
  });

  it('a recent last error rides as a param, on the ok check too', async () => {
    process.env.OPENWOP_ANALYTICS_OUTBOX = 'on';
    __setAnalyticsEngineForTests(stubEngine());
    await storage.setAppMeta(ANALYTICS_EXPORT_STATE_KEY, JSON.stringify({ lastError: 'batch x: 1 partition(s) failed', lastErrorAt: NOW().toISOString(), lastExportAt: NOW().toISOString() }));
    const check = await analyticsExportCheck(storage, {}, NOW());
    expect(check).toMatchObject({ status: 'ok', code: 'current', params: { lastError: 'batch x: 1 partition(s) failed' } });
    // A day-old error is not recent.
    const later = await analyticsExportCheck(storage, {}, new Date(NOW().getTime() + 86_400_000));
    expect(later.params?.lastError).toBeUndefined();
  });
});

describe('PQ-7 and GEN-W3-9', () => {
  it('held anon rows alone never wake the exporter', async () => {
    await storage.appendAnalyticsOutbox([row('anon:v', '1')]);
    const heldBefore = new Date(Date.now() - 3_600_000).toISOString();
    expect(await storage.hasPendingAnalyticsOutbox({ anonHeldBefore: heldBefore })).toBe(false);
    expect(await storage.hasPendingAnalyticsOutbox()).toBe(true);
    __setAnalyticsEngineForTests('must not be consulted');
    const tick = await runAnalyticsExportTick({ storage, env: { OPENWOP_ANALYTICS_EXPORT_ANON_HOLD_HOURS: '1' }, store: memStore(), now: () => new Date() });
    expect(tick.outcome).toBe('idle');
  });

  it('a glob character in OPENWOP_ANALYTICS_DIR is refused', () => {
    for (const bad of ['/mnt/a*', '/mnt/a?', '/mnt/[a]']) expect(() => analyticsLocalDir({ OPENWOP_ANALYTICS_DIR: bad })).toThrow(/glob/);
    expect(analyticsLocalDir({ OPENWOP_ANALYTICS_DIR: '/mnt/analytics' })).toBe('/mnt/analytics');
  });

  it('the same rows always get the same batch id; other rows another', () => {
    const rows = [{ id: 'a', createdAt: '2026-11-29T10:00:00.000Z' }, { id: 'b', createdAt: '2026-11-29T10:00:01.000Z' }];
    expect(batchIdFor(rows)).toBe(batchIdFor([...rows]));
    expect(batchIdFor(rows)).toMatch(/^20261129T100000Z-[0-9a-f]{12}$/);
    expect(batchIdFor(rows)).not.toBe(batchIdFor([rows[0]!]));
  });

  it('a re-export after a failed stamp overwrites the same file', async () => {
    const store = memStore();
    await storage.appendAnalyticsOutbox([row('t-a', '1'), row('t-a', '2')]);
    const failingMark: Storage = { ...storage, async markAnalyticsOutboxExported() { throw new Error('crash after upload'); } };
    await expect(exportAnalyticsBatch({ storage: failingMark, engine: stubEngine(), store, now: NOW }, settings)).rejects.toThrow();
    await exportAnalyticsBatch({ storage, engine: stubEngine(), store, now: () => new Date('2026-11-30T00:00:00.000Z') }, settings);
    expect(store.files.size).toBe(1);
  });
});

describe('PQ-2 / W3WF-1 — the exporter worker is named', () => {
  it('runUnderWorkerContract carries { job: analytics-export }', async () => {
    const src = await readFile(new URL('../src/host/analytics/analyticsExporter.ts', import.meta.url), 'utf8');
    expect(src).toContain("}, { job: 'analytics-export' })");
  });
});

/**
 * ADR 1186 D7 / ANA-7a — the outbox subject eraser and its export mirror.
 * Red when: the eraser matches a bare id or a ref prefix, touches another
 * tenant's rows, skips exported rows, or is not registered with a mirror.
 */
describe('ANA-7a — the outbox subject eraser', () => {
  it('matches only the key\'s prefixed forms, exactly, in its own tenant; the export shows the same rows first', async () => {
    initHostExtPersistence(storage);
    expect(analyticsSubjectRefs('u1')).toContain('user:u1');
    expect(analyticsSubjectRefs('u1')).not.toContain('u1');
    expect(analyticsSubjectRefs('contact:c9')).toContain('contact:c9');
    const t = 'org:ana7a'; const other = 'org:ana7a-other';
    const ev = (tenantId: string, subjectRef: string, key: string): AnalyticsOutboxRow => ({ ...row(tenantId, key), subjectRef });
    await storage.appendAnalyticsOutbox([ev(t, 'user:u1', '1'), ev(t, 'user:u1', '2'), ev(t, 'user:u10', '3'), ev(t, 'run:r1', '4'), ev(other, 'user:u1', '5')]);
    const [first] = await storage.listAnalyticsOutboxForSubject!(t, ['user:u1'], 10);
    await storage.markAnalyticsOutboxExported([first!.id], NOW().toISOString());
    const exported = await exportAnalyticsOutboxSubject(t, 'u1');
    expect((exported.analyticsOutboxEvents as unknown[] | undefined)?.length).toBe(2);
    expect(await eraseAnalyticsOutboxSubject(t, 'u1')).toEqual({ rowsTouched: 2 });
    expect(await exportAnalyticsOutboxSubject(t, 'u1')).toEqual({});
    expect((await storage.listAnalyticsOutboxForSubject!(t, ['user:u10', 'run:r1'], 10)).length).toBe(2);
    expect((await storage.listAnalyticsOutboxForSubject!(other, ['user:u1'], 10)).length).toBe(1);
    expect(registeredSubjectEraserIds()).toContain('eraseAnalyticsOutboxSubject');
    expect(subjectExportCoverage().covered).toContain('eraseAnalyticsOutboxSubject');
  });
});
