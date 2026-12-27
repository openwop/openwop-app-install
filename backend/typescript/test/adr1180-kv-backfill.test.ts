/**
 * ADR 1180 P3 (D2, DOC-3/4) — the `kv-namespace-stamp` backfill on SQLite: a
 * file database read back raw through a second connection (the shared spec,
 * `_adr1180KvBackfillSpec.ts`), and the `memory://` DSN every hermetic test
 * uses (behaviour through the Storage API only: an in-memory database has no
 * second connection). Live Postgres is `adr1180-kv-backfill-postgres-live.test.ts`.
 *
 * Red when: `ns` is taken from a shorter registered prefix or parsed from the
 * key; `tenant_id` is guessed from JSON or stamped from an invalid row; a stamp
 * changes `v`, `updated_at` or `version`; a stamp overwrites a concurrent
 * writer's stamp, or stamps a tenant read from a value that has since changed;
 * unmatched rows keep the job running or go uncounted; the cursor is not
 * resumed after a restart.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { __resetBackfillsForTests, readBackfillState, runBackfillSlice } from '../src/host/backfill/backfillRunner.js';
import { KV_NAMESPACE_BACKFILL_ID, kvNamespaceBackfill, registerKvNamespaceBackfill } from '../src/host/backfill/kvNamespaceBackfill.js';
import { defineKvBackfillSpec, type RawStampRow } from './_adr1180KvBackfillSpec.js';

describe('ADR 1180 P3 — sqlite file', () => {
  let dir = '';
  let storage: Storage;
  let raw: Database.Database;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'adr1180-p3-'));
    const path = join(dir, 'kv.db');
    storage = await openStorage(`sqlite://${path}`);
    raw = new Database(path, { readonly: true });
  });
  afterAll(async () => {
    raw.close();
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  defineKvBackfillSpec({
    storage: () => storage,
    ns: 'adr1180bf',
    raw: async (k) =>
      (raw.prepare(`SELECT v, ns, tenant_id, version, updated_at FROM host_ext_kv WHERE k = ?`).get(k) as RawStampRow | undefined) ?? null,
    clear: async (keys) => { for (const k of keys) await storage.kvDelete(k); },
    expiresAt: async (k) => ((raw.prepare(`SELECT expires_at FROM host_ext_kv WHERE k = ?`).get(k) as { expires_at: string | null } | undefined)?.expires_at ?? null),
  });
});

describe('ADR 1180 P3 — memory://', () => {
  it('stamps every matchable row and finishes with unmatched rows left behind and counted', async () => {
    __resetBackfillsForTests();
    const storage = await openStorage('memory://');
    initHostExtPersistence(storage);
    const owned = new DurableCollection<{ id: string; tenantId: string }>('adr1180bfm:a:b', (r) => r.id, undefined, (r) => r.tenantId);
    new DurableCollection<{ id: string }>('adr1180bfm:a', (r) => r.id);
    await storage.kvSet('hostext:adr1180bfm:a:b:x', JSON.stringify({ id: 'x', tenantId: 'tX' }));
    await storage.kvSet('hostext:adr1180bfm:a:y', JSON.stringify({ id: 'y' }));
    await storage.kvSet('hostext:adr1180bfmghost:z', '{}');
    const value = await storage.kvGet('hostext:adr1180bfm:a:b:x');
    expect(await kvNamespaceBackfill.remaining!(storage)).toBe(2);

    expect(registerKvNamespaceBackfill(storage)).toBe(true);
    expect((await runBackfillSlice(storage, kvNamespaceBackfill, { batchDelayMs: 0, batchSize: 1, sleep: async () => {} })).outcome).toBe('done');
    expect(await kvNamespaceBackfill.remaining!(storage)).toBe(0);
    expect((await readBackfillState(storage, KV_NAMESPACE_BACKFILL_ID)).counters).toMatchObject({ stamped: 2, withTenant: 1, unmatched: 1 });
    expect(await storage.kvGet('hostext:adr1180bfm:a:b:x')).toBe(value);
    // The stamped rows are no longer listed; the ghost still is.
    const left = (await storage.kvListUnstamped!({ limit: 100 })).map((r) => r.key);
    expect(left).toContain('hostext:adr1180bfmghost:z');
    expect(left.some((k) => k.startsWith('hostext:adr1180bfm:'))).toBe(false);
    expect(await owned.get('x')).toEqual({ id: 'x', tenantId: 'tX' });
    await storage.close();
    __resetBackfillsForTests();
  });

  it('is not registered on a backend that cannot list or stamp', async () => {
    __resetBackfillsForTests();
    const storage = await openStorage('memory://');
    const bare: Storage = Object.create(storage, { kvStampBatch: { value: undefined } });
    expect(registerKvNamespaceBackfill(bare)).toBe(false);
    await storage.close();
  });
});
