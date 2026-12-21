/**
 * ADR 1180 P2 (DOC-2 expand) — `host_ext_kv` gains `ns`, `tenant_id`, `version`
 * and `expires_at`, stamped on write. SQLite lanes: a file database read back
 * through a second (raw) connection, the `memory://` DSN every hermetic test
 * uses (behaviour only: an in-memory database has no second connection), and
 * the migration itself on a database that predates the columns.
 *
 * The pg-mem lane is `adr1180-kv-columns-pgmem.test.ts`; live Postgres is
 * `adr1180-kv-columns-postgres-live.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { openStorage } from '../src/storage/index.js';
import { applyMigrations, MIGRATIONS } from '../src/storage/sqlite/schema.js';
import type { Storage } from '../src/storage/storage.js';
import { DurableCollection, initHostExtPersistence, setNamespaceRetentionWindow } from '../src/host/hostExtPersistence.js';
import { legacyDbAtVersion } from './_legacyDbFixture.js';
import { defineKvColumnsSpec, type RawKvRow } from './_adr1180KvColumnsSpec.js';

const MIG = 56; // sqlite step that adds the columns (postgres mig 54)

describe('ADR 1180 P2 — sqlite file', () => {
  let dir = '';
  let storage: Storage;
  let raw: Database.Database;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'adr1180-'));
    const path = join(dir, 'kv.db');
    storage = await openStorage(`sqlite://${path}`);
    raw = new Database(path, { readonly: true });
  });
  afterAll(() => {
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  });

  defineKvColumnsSpec({
    storage: () => storage,
    ns: 'adr1180',
    raw: async (k) =>
      (raw.prepare(`SELECT ns, tenant_id, version, expires_at FROM host_ext_kv WHERE k = ?`).get(k) as RawKvRow | undefined) ?? null,
  });

  it('the tenant fold moves a tenant_id stamp with the row and bumps version', async () => {
    initHostExtPersistence(storage);
    // ADR 1220 D4: the row's expires_at stamp is carried by the fold, unchanged.
    setNamespaceRetentionWindow('adr1180:fold', 7 * 86_400_000);
    const c = new DurableCollection<{ id: string; tenantId: string }>('adr1180:fold', (r) => r.id, undefined, (r) => r.tenantId);
    await c.put({ id: 'f1', tenantId: 'anon:fold-src' });
    setNamespaceRetentionWindow('adr1180:fold', null);
    const stamped = (raw.prepare(`SELECT expires_at FROM host_ext_kv WHERE k = 'hostext:adr1180:fold:f1'`).get() as { expires_at: string | null }).expires_at;
    expect(stamped).toMatch(/^\d{4}-\d\d-\d\dT/);
    await storage.reassignTenant('anon:fold-src', 'fold-dst');
    expect(await c.get('f1')).toEqual({ id: 'f1', tenantId: 'fold-dst' });
    expect(raw.prepare(`SELECT ns, tenant_id, version, expires_at FROM host_ext_kv WHERE k = 'hostext:adr1180:fold:f1'`).get())
      .toEqual({ ns: 'adr1180:fold', tenant_id: 'fold-dst', version: 2, expires_at: stamped });
  });

  it('host_ext_kv is NOT a tenant table to the introspected bulk ops (fold layer 1, teardown)', async () => {
    // A stamped row the fold's own layer leaves alone (access-control scaffolding)…
    await storage.kvSet('hostext:access-orgs:adr1180-org', JSON.stringify({ orgId: 'adr1180-org' }), { ns: 'access-orgs', tenantId: 'anon:intro-src' });
    await storage.reassignTenant('anon:intro-src', 'intro-dst');
    // …keeps its stamp: a blind `UPDATE … SET tenant_id` would have re-stamped it.
    expect(raw.prepare(`SELECT tenant_id, version FROM host_ext_kv WHERE k = 'hostext:access-orgs:adr1180-org'`).get())
      .toEqual({ tenant_id: 'anon:intro-src', version: 1 });
    // Teardown purges host-ext rows through purgeTenantHostExt, never by the stamp.
    await storage.deleteAllTenantData('anon:intro-src');
    expect(await storage.kvGet('hostext:access-orgs:adr1180-org')).not.toBeNull();
    await storage.kvDelete('hostext:access-orgs:adr1180-org');
  });
});

describe('ADR 1180 P2 — memory:// (behaviour unchanged)', () => {
  it('put / CAS / putIfAbsent round-trip exactly as before', async () => {
    initHostExtPersistence(await openStorage('memory://'));
    const c = new DurableCollection<{ id: string; tenantId: string; n: number }>('adr1180:mem', (r) => r.id, undefined, (r) => r.tenantId);
    await c.put({ id: 'a', tenantId: 't', n: 1 });
    expect(await c.compareAndSwap(await c.get('a'), { id: 'a', tenantId: 't', n: 2 })).toBe(true);
    expect(await c.putIfAbsent({ id: 'a', tenantId: 't', n: 3 })).toBe(false);
    expect(await c.get('a')).toEqual({ id: 'a', tenantId: 't', n: 2 });
    expect((await c.listForTenantIndexed('t')).map((r) => r.id)).toEqual(['a']);
  });
});

describe(`ADR 1180 P2 — sqlite migration ${MIG}`, () => {
  const cols = (db: Database.Database) =>
    (db.prepare(`SELECT name, type, "notnull" AS nn, dflt_value AS d FROM pragma_table_info('host_ext_kv') ORDER BY cid`).all() as Array<{ name: string; type: string; nn: number; d: string | null }>);
  const indexes = (db: Database.Database) =>
    (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'host_ext_kv' ORDER BY name`).all() as Array<{ name: string }>).map((r) => r.name);

  it('adds the columns and indexes to a table that predates them; old rows read NULL / version 0', () => {
    // A REAL database at the previous version, with this step's artifacts removed.
    const db = legacyDbAtVersion(MIG - 1);
    db.exec(`DROP INDEX host_ext_kv_ns_tenant; DROP INDEX host_ext_kv_expires_at;`);
    for (const c of ['ns', 'tenant_id', 'version', 'expires_at']) db.exec(`ALTER TABLE host_ext_kv DROP COLUMN ${c};`);
    expect(cols(db).map((c) => c.name)).toEqual(['k', 'v', 'updated_at']);
    db.prepare(`INSERT INTO host_ext_kv (k, v, updated_at) VALUES ('old', '1', '2026-01-01')`).run();

    applyMigrations(db);

    expect(cols(db)).toEqual([
      { name: 'k', type: 'TEXT', nn: 0, d: null },
      { name: 'v', type: 'TEXT', nn: 1, d: null },
      { name: 'updated_at', type: 'TEXT', nn: 1, d: null },
      { name: 'ns', type: 'TEXT', nn: 0, d: null },
      { name: 'tenant_id', type: 'TEXT', nn: 0, d: null },
      { name: 'version', type: 'INTEGER', nn: 1, d: '0' },
      { name: 'expires_at', type: 'TEXT', nn: 0, d: null },
    ]);
    expect(indexes(db)).toEqual(expect.arrayContaining(['host_ext_kv_ns_tenant', 'host_ext_kv_expires_at']));
    expect(db.prepare(`SELECT ns, tenant_id, version, expires_at FROM host_ext_kv WHERE k = 'old'`).get())
      .toEqual({ ns: null, tenant_id: null, version: 0, expires_at: null });
    db.close();
  });

  it('is re-runnable: replaying the step over an already-migrated table is a no-op', () => {
    const db = legacyDbAtVersion(MIG - 1); // columns already present
    const before = cols(db);
    expect(() => MIGRATIONS[MIG]!(db)).not.toThrow();
    expect(() => applyMigrations(db)).not.toThrow();
    expect(cols(db)).toEqual(before);
    db.close();
  });
});
