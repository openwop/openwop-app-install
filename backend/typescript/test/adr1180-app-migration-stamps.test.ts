/**
 * KV-4 (ADR 1180 P2, grade-data) — the app migrations' raw `kvSet` writes stamp
 * the `host_ext_kv` columns the owning collection's `put` would: `ns` always,
 * `tenant_id` only where that collection declares `tenantOf`. Before the fix
 * they wrote unstamped rows AFTER the backfill had run, so the rows they
 * produced stayed invisible to every column-driven read.
 *
 * A sqlite FILE database, read back through a second raw connection, because
 * the Storage read API does not return the columns. Runs the REAL migrations
 * from `APP_MIGRATIONS`, not a copy.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { APP_MIGRATIONS } from '../src/host/appMigrations.js';

let dir = '';
let storage: Storage;
let raw: Database.Database;
const col = (k: string) => raw.prepare(`SELECT ns, tenant_id FROM host_ext_kv WHERE k = ?`).get(k);
const migration = (version: number) => {
  const m = APP_MIGRATIONS.find((x) => x.version === version);
  if (!m) throw new Error(`app migration ${version} missing`);
  return m;
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kv4-'));
  storage = await openStorage(`sqlite://${join(dir, 'kv.db')}`);
  raw = new Database(join(dir, 'kv.db'), { readonly: true });
  initHostExtPersistence(storage);
});
afterAll(async () => {
  raw.close();
  await storage.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('KV-4 — app migrations stamp what put() would', () => {
  it('v2 walkthrough copy: ns + tenant_id (the collection declares tenantOf)', async () => {
    await storage.kvSet('hostext:guided-tour-progress:t1:tour.x', JSON.stringify({ tenantId: 't1', tourId: 'tour.x', status: 'done' }));
    await migration(2).run(storage);
    expect(col('hostext:walkthrough-progress:t1:tour.x')).toEqual({ ns: 'walkthrough-progress', tenant_id: 't1' });
  });

  it('v5 roster rekey: ns only (no tenantOf, so the tenant is never guessed from the JSON)', async () => {
    await storage.kvSet('hostext:roster:host:r1', JSON.stringify({ tenantId: 't1', rosterId: 'host:r1' }));
    await migration(5).run(storage);
    expect(col('hostext:roster:t1:host:r1')).toEqual({ ns: 'roster', tenant_id: null });
  });
});
