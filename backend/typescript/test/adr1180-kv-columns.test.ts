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
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { openStorage } from '../src/storage/index.js';
import { applyMigrations, MIGRATIONS } from '../src/storage/sqlite/schema.js';
import type { Storage } from '../src/storage/storage.js';
import { DurableCollection, initHostExtPersistence, setNamespaceRetentionWindow, __resetIndexGateForTests } from '../src/host/hostExtPersistence.js';
import { legacyDbAtVersion } from './_legacyDbFixture.js';
import { hostExtIndexDropDdl, hostExtIndexName, postgresHostExtIndexDdl, postgresHostExtIndexRead, sqliteHostExtIndexDdl } from '../src/storage/hostExtIndexDdl.js';
import { stateKey as backfillStateKey } from '../src/host/backfill/backfillRunner.js';
import { reconcileHostExtIndexes } from '../src/host/hostExtIndexes.js';
import { collectionDeclaration, declareCollection, __undeclareCollectionForTests, type CollectionDeclaration } from '../src/host/dataCatalog.js';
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
    db.exec(`DROP INDEX host_ext_kv_ns_tenant; DROP INDEX host_ext_kv_expires_at; DROP INDEX IF EXISTS host_ext_kv_ns_expires;`); // the last is mig 64 (ADR 1221 P2), later than this step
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

/**
 * ADR 1220 D6 / P5 (DOC-11, the gate half): every `host_ext_kv` read shape the
 * SQLite adapter runs is planned on a 20,000-row table. A shape must SEARCH its
 * named index and never SCAN the table. A shape that does scan is on the
 * shrink-only KV_KNOWN_SCANS list. Each shape's SQL is pinned to the adapter
 * source, and the number of `FROM host_ext_kv` sites is pinned, so a new query
 * cannot arrive without being classified here. Dropping an index turns its
 * shapes red. The Postgres buffers half is P6.
 */
describe('ADR 1220 P5 — SQLite host_ext_kv read-shape plans', () => {
  const PK = 'sqlite_autoindex_host_ext_kv_1';
  const NS_EXPIRES = 'host_ext_kv_ns_expires';
  const ROWS = 20_000;
  interface Shape { name: string; sql: string; params: unknown[]; pin: string[]; index?: string }
  const KV_READ_SHAPES: Shape[] = [
    { name: 'kvGet', index: PK, sql: `SELECT v, version FROM host_ext_kv WHERE k = ?`, params: ['hostext:ns1:t1:1'], pin: ['SELECT v, version FROM host_ext_kv WHERE k = ?'] },
    { name: 'kvListPage', index: PK, sql: `SELECT k, v FROM host_ext_kv WHERE k >= ? AND k > ? AND k < ? ORDER BY k LIMIT ?`, params: ['hostext:ns1:', '', 'hostext:ns1;', 100], pin: ['SELECT k, v FROM host_ext_kv WHERE k >= ? AND k > ? AND k < ? ORDER BY k LIMIT ?'] },
    // ADR 1220 P10: the agreement gauge, the first SQLite reader of the (ns, tenant_id) index.
    { name: 'kvTenantCounts', index: 'host_ext_kv_ns_tenant', sql: `SELECT tenant_id, count(*) AS n FROM host_ext_kv WHERE ns = ? GROUP BY tenant_id`, params: ['ns1'], pin: ['SELECT tenant_id, count(*) AS n FROM host_ext_kv WHERE ns = ? GROUP BY tenant_id'] },
    { name: 'kvCount', index: PK, sql: `SELECT count(*) AS n FROM host_ext_kv WHERE k >= ? AND k < ?`, params: ['hostext:ns1:', 'hostext:ns1;'], pin: ['SELECT count(*) AS n FROM host_ext_kv WHERE k >= ? AND k < ?`'] },
    { name: 'kvCountOlderThan', index: PK, sql: `SELECT count(*) AS n FROM host_ext_kv WHERE k >= ? AND k < ? AND updated_at < ?`, params: ['hostext:ns1:', 'hostext:ns1;', '2030-01-01'], pin: ['SELECT count(*) AS n FROM host_ext_kv WHERE k >= ? AND k < ? AND updated_at < ?'] },
    { name: 'kvScanContaining', index: PK, sql: `SELECT k, v FROM (SELECT k, v FROM host_ext_kv WHERE k >= ? AND k < ? ORDER BY k LIMIT ?) WHERE v LIKE ? ORDER BY k LIMIT ?`, params: ['hostext:ns1:', 'hostext:ns1;', 1000, '%x%', 10], pin: ['SELECT k, v FROM (SELECT k, v FROM host_ext_kv WHERE ${range} ORDER BY k LIMIT ?)', "range = upper === null ? 'k >= ?' : 'k >= ? AND k < ?'"] },
    { name: 'kvListUnstamped', index: PK, sql: `SELECT k FROM host_ext_kv WHERE (ns IS NULL OR (tenant_id IS NULL AND ns IN (SELECT value FROM json_each(?)))) AND k > ? ORDER BY k LIMIT ?`, params: ['["ns1"]', '', 100], pin: ['FROM host_ext_kv WHERE ${where} AND k > ? ORDER BY k LIMIT ?', '`(ns IS NULL OR ${tenantMissing})`'] },
    // The planner serves `ns IS NULL` from the (ns, expires_at) index, not the key range.
    { name: 'kvCountUnstamped', index: NS_EXPIRES, sql: `SELECT count(*) AS n FROM host_ext_kv WHERE ns IS NULL AND k >= 'hostext:' AND k < 'hostext;'`, params: [], pin: ["SELECT count(*) AS n FROM host_ext_kv WHERE ns IS NULL AND k >= 'hostext:' AND k < 'hostext;'"] },
    { name: 'surfaceRowStats', index: PK, sql: `SELECT substr(k, 10) AS rest FROM host_ext_kv WHERE k >= 'hostsurf:' AND k < 'hostsurf;'`, params: [], pin: ["SELECT substr(k, 10) AS rest FROM host_ext_kv WHERE k >= 'hostsurf:' AND k < 'hostsurf;'"] },
    { name: 'kvExpiredPage', index: NS_EXPIRES, sql: `SELECT k, tenant_id, updated_at, expires_at, version FROM host_ext_kv WHERE ns = ? AND expires_at IS NOT NULL AND expires_at < ? AND (tenant_id IS NULL OR tenant_id NOT IN (SELECT value FROM json_each(?))) ORDER BY expires_at, k LIMIT ?`, params: ['ns1', '2030-01-01', '[]', 100], pin: ['ns = ? AND expires_at IS NOT NULL AND expires_at < ?', 'ORDER BY expires_at, k LIMIT ?'] },
    { name: 'kvCountExpired', index: NS_EXPIRES, sql: `SELECT count(*) AS n FROM host_ext_kv WHERE ns = ? AND expires_at IS NOT NULL AND expires_at < ? AND (tenant_id IS NULL OR tenant_id NOT IN (SELECT value FROM json_each(?)))`, params: ['ns1', '2030-01-01', '[]'], pin: ['SELECT count(*) AS n FROM host_ext_kv WHERE ${sqliteKvExpiredWhere(q.untenanted)}'] },
    { name: 'kvListExpiryUnstamped', index: NS_EXPIRES, sql: `SELECT k FROM host_ext_kv WHERE ns IN (SELECT value FROM json_each(?)) AND expires_at IS NULL AND k > ? ORDER BY k LIMIT ?`, params: ['["ns1"]', '', 100], pin: ['WHERE ns IN (SELECT value FROM json_each(?)) AND expires_at IS NULL AND k > ? ORDER BY k LIMIT ?'] },
    { name: 'kvCountExpiryUnstamped', index: NS_EXPIRES, sql: `SELECT count(*) AS n FROM host_ext_kv WHERE ns IN (SELECT value FROM json_each(?)) AND expires_at IS NULL`, params: ['["ns1"]'], pin: ['SELECT count(*) AS n FROM host_ext_kv WHERE ns IN (SELECT value FROM json_each(?)) AND expires_at IS NULL'] },
    { name: 'kvClearExpiryBatch', index: NS_EXPIRES, sql: `SELECT k FROM host_ext_kv WHERE ns = ? AND expires_at IS NOT NULL ORDER BY k LIMIT ?`, params: ['ns1', 100], pin: ['SELECT k FROM host_ext_kv WHERE ns = ? AND expires_at IS NOT NULL ORDER BY k LIMIT ?'] },
    // kvList left the known scans when it moved to a byte range, case-sensitive like Postgres (ADR 1220 P5 follow-up).
    { name: 'kvList', index: PK, sql: `SELECT k, v, version FROM host_ext_kv WHERE k >= ? AND k < ? ORDER BY k`, params: ['hostext:ns1:', 'hostext:ns1;'], pin: ['SELECT k, v, version FROM host_ext_kv WHERE k >= ? AND k < ? ORDER BY k'] },
    { name: 'kvList (open-ended prefix)', index: PK, sql: `SELECT k, v, version FROM host_ext_kv WHERE k >= ? ORDER BY k`, params: ['hostext:ns1:'], pin: ['SELECT k, v, version FROM host_ext_kv WHERE k >= ? ORDER BY k'] },
  ];
  /** Shrink-only (D6 "known over budget, pinned"). A shape leaves this list when
   *  it stops scanning, and the test says so; nothing may join it. */
  const KV_KNOWN_SCANS: Shape[] = [
    { name: 'kvListContaining', sql: `SELECT k, v FROM host_ext_kv WHERE k LIKE ? AND v LIKE ? ORDER BY k`, params: ['hostext:ns1:%', '%x%'], pin: ['SELECT k, v FROM host_ext_kv WHERE k LIKE ?'] },
    // The value scan: a tenant's activity across every collection.
    { name: 'hostExtTenantActivity', sql: `SELECT v, updated_at AS updatedAt FROM host_ext_kv WHERE k LIKE 'hostext:%' AND v LIKE ? ORDER BY updated_at DESC LIMIT ?`, params: ['%t1%', 100], pin: ["WHERE k LIKE 'hostext:%' AND v LIKE ?"] },
    // The tenant fold reads every row that names the tenant (key or value).
    { name: 'reassignTenant', sql: `SELECT k, v, ns, tenant_id, expires_at FROM host_ext_kv WHERE k NOT LIKE 'hostext:access-orgs:%' AND (instr(k, ?) > 0 OR instr(v, ?) > 0)`, params: ['t1', 't1'], pin: ['AND (instr(k, ?) > 0 OR instr(v, ?) > 0)'] },
    // The storage report groups the whole table by design.
    { name: 'kvPrefixStats', sql: `SELECT substr(k, 1, 12) AS g, count(*) AS n FROM host_ext_kv GROUP BY 1`, params: [], pin: ['FROM host_ext_kv GROUP BY 1'] },
  ];
  /** Indexes no SQLite read shape names yet, and why they exist. */
  const UNUSED_ON_SQLITE: Record<string, string> = {
    host_ext_kv_expires_at: 'the Postgres cross-namespace expiry read; SQLite reads expiry per namespace',
  };
  /** Every `FROM host_ext_kv` in the adapter: the shapes above plus point writes
   *  and deletes by key. A new site: classify it above, then update this count. */
  const FROM_SITES = 35; // + kvList as two range reads (open-ended and bounded), + kvClearExpiryBatch, + kvTenantCounts (ADR 1220 P10), + kvListByIndex (ADR 1220 P8a: a declared hek_i_ index, planned in the P8a block below)

  const norm = (s: string) => s.replace(/\s+/g, ' ');
  let dir = '';
  let db: Database.Database;
  const plan = (sh: Shape) =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sh.sql}`).all(...sh.params) as Array<{ detail: string }>).map((r) => r.detail).join(' | ');
  const searches = (p: string, index: string) => new RegExp(`SEARCH host_ext_kv USING (COVERING )?INDEX ${index} `).test(p);

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'adr1220-p5-'));
    const path = join(dir, 'kv.db');
    const s = await openStorage(`sqlite://${path}`);
    await s.close?.();
    db = new Database(path);
    const ins = db.prepare(`INSERT INTO host_ext_kv (k, v, updated_at, ns, tenant_id, expires_at, version) VALUES (?, ?, ?, ?, ?, ?, 1)`);
    db.transaction(() => {
      for (let i = 0; i < ROWS; i++) {
        const ns = `ns${i % 50}`;
        const at = new Date(1e12 + i * 1000).toISOString();
        ins.run(`hostext:${ns}:t${i % 200}:${i}`, `{"tenantId":"t${i % 200}","n":${i}}`, at, ns, `t${i % 200}`, i % 3 === 0 ? at : null);
      }
    })();
    db.exec('ANALYZE');
  });
  afterAll(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(KV_READ_SHAPES.map((s) => [s.name, s] as const))('%s searches its index and never scans the table', (_n, sh) => {
    const p = plan(sh);
    expect(p).not.toMatch(/SCAN host_ext_kv/);
    expect(searches(p, sh.index!), p).toBe(true);
  });

  it.each(KV_KNOWN_SCANS.map((s) => [s.name, s] as const))('%s is a known scan (shrink-only: move it to the shapes once it stops scanning)', (_n, sh) => {
    expect(plan(sh)).toMatch(/SCAN host_ext_kv/);
  });

  it('pins each shape to the adapter source, and every FROM host_ext_kv site is classified', () => {
    const src = norm(readFileSync(new URL('../src/storage/sqlite/index.ts', import.meta.url), 'utf8'));
    for (const sh of [...KV_READ_SHAPES, ...KV_KNOWN_SCANS]) {
      for (const frag of sh.pin) expect(src.includes(norm(frag)), `${sh.name}: "${frag}" is no longer in the adapter`).toBe(true);
    }
    expect(src.match(/FROM host_ext_kv/g)?.length).toBe(FROM_SITES);
    const all = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'host_ext_kv'`).all() as Array<{ name: string }>).map((r) => r.name);
    const used = new Set(KV_READ_SHAPES.map((s) => s.index!));
    expect(all.filter((n) => !used.has(n)).sort()).toEqual(Object.keys(UNUSED_ON_SQLITE).sort());
  });

  it('dropping an index turns the shapes that name it red', () => {
    const named = KV_READ_SHAPES.filter((s) => s.index === NS_EXPIRES);
    expect(named.length).toBeGreaterThan(0);
    const ddl = (db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).get(NS_EXPIRES) as { sql: string }).sql;
    db.exec(`DROP INDEX ${NS_EXPIRES}`);
    try {
      for (const sh of named) expect(searches(plan(sh), NS_EXPIRES), sh.name).toBe(false);
    } finally {
      db.exec(ddl);
    }
    for (const sh of named) expect(searches(plan(sh), NS_EXPIRES), sh.name).toBe(true);
  });
});

/**
 * ADR 1220 D3 (DOC-6), P7a — declared feature-store indexes: the SQLite plan,
 * the reconciler and the import-time refusals. The shared build/list/drop case
 * runs on SQLite and real Postgres in `test/support/storageContractCases.ts`.
 * Red when: a literal-namespace query stops using the declared partial index;
 * the reconciler leaves an INVALID index in place, builds a refused one, or
 * drops an undeclared index in the release that first saw it; a malformed or
 * forbidden declaration is accepted.
 */
describe('ADR 1220 D3 (P7a) — declared host_ext_kv indexes', () => {
  const spec = { ns: 'idx:deal', name: 'by_status', fields: ['status'], order: 'createdAt', hostGlobal: false };
  const idxDecl = (over: Partial<CollectionDeclaration> = {}): CollectionDeclaration => ({
    owner: 'test', description: 'a test store', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed',
    retention: { kind: 'operational', days: 30 }, indexes: [{ name: 'by_status', fields: ['status'], order: 'createdAt' }], ...over,
  });
  let dir = '';
  let db: Database.Database;
  let storage: Storage;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'adr1220-p7a-'));
    const path = join(dir, 'kv.db');
    storage = await openStorage(`sqlite://${path}`);
    db = new Database(path);
    const ins = db.prepare(`INSERT INTO host_ext_kv (k, v, updated_at, ns, tenant_id, version) VALUES (?, ?, ?, ?, ?, 1)`);
    db.transaction(() => {
      for (let i = 0; i < 6000; i++) {
        const ns = i % 3 === 0 ? 'idx:deal' : `other${i % 7}`;
        ins.run(`hostext:${ns}:${i}`, JSON.stringify({ tenantId: `t${i % 40}`, status: ['open', 'won', 'lost'][i % 3 === 0 ? (i / 3) % 3 : 0], createdAt: new Date(1e12 + i).toISOString() }), new Date(1e12).toISOString(), ns, `t${i % 40}`);
      }
    })();
  });
  afterAll(async () => {
    db.close();
    await storage.close?.();
    rmSync(dir, { recursive: true, force: true });
  });

  it('a query naming the namespace as a literal SEARCHes the declared partial index; with the namespace bound, it cannot', () => {
    db.exec(sqliteHostExtIndexDdl(spec));
    db.exec('ANALYZE');
    const name = hostExtIndexName(spec);
    const expr = `(CASE WHEN json_valid(v) THEN json_extract(v, '$.status') END)`;
    const planOf = (sql: string, ...p: unknown[]) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...p) as Array<{ detail: string }>).map((r) => r.detail).join(' | ');
    // SQLite's planner prefers host_ext_kv_ns_tenant on its own, so P8's reader
    // names the index (INDEXED BY). What this proves is that the partial index
    // CAN serve a literal-namespace query, and cannot serve a bound one: SQLite
    // refuses an INDEXED BY it cannot use ("no query solution").
    try {
      const literal = planOf(`SELECT k FROM host_ext_kv INDEXED BY ${name} WHERE ns = 'idx:deal' AND tenant_id = ? AND ${expr} = ? ORDER BY k LIMIT 50`, 't3', 'won');
      expect(literal).toMatch(new RegExp(`SEARCH host_ext_kv USING (COVERING )?INDEX ${name} \\(tenant_id=\\?`));
      expect(() => planOf(`SELECT k FROM host_ext_kv INDEXED BY ${name} WHERE ns = ? AND tenant_id = ? AND ${expr} = ? ORDER BY k LIMIT 50`, 'idx:deal', 't3', 'won')).toThrow(/no query solution/);
    } finally {
      db.exec(hostExtIndexDropDdl('sqlite', name));
    }
  });

  it('the name is a hash of namespace, name and shape: a changed shape is a new index; only hek_i_ names are ever dropped', () => {
    expect(hostExtIndexName(spec)).toMatch(/^hek_i_[0-9a-f]{8}$/);
    expect(hostExtIndexName({ ...spec, fields: ['status', 'ownerId'] })).not.toBe(hostExtIndexName(spec));
    expect(hostExtIndexName({ ...spec, hostGlobal: true })).not.toBe(hostExtIndexName(spec));
    expect(() => hostExtIndexDropDdl('postgres', 'host_ext_kv_ns_expires')).toThrow(/refusing to drop/);
    expect(() => hostExtIndexName({ ...spec, fields: ["status') OR 1=1 --"] })).toThrow(/not a field path/);
    expect(postgresHostExtIndexDdl(spec)).toBe(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${hostExtIndexName(spec)} ON host_ext_kv (tenant_id, (v_json #>> '{status}'), (v_json #>> '{createdAt}'), k text_pattern_ops) WHERE ns = 'idx:deal'`);
  });

  it('the reconciler builds, keeps, rebuilds an INVALID index, refuses an untenanted one, and drops an undeclared index only a release later', async () => {
    const entries = [
      { namespace: 'idx:deal', declaration: idxDecl() },
      { namespace: 'idx:loose', declaration: idxDecl({ tenantKey: 'field' }) },
    ];
    const invalid = new Set<string>();
    let noCopyCalls = 0;
    const s: Storage = {
      ...storage,
      // ADR 1220 P8c — the shared no-copy index: built only once a declared index is ready.
      async ensureHostExtNoCopyIndex() { noCopyCalls++; return noCopyCalls === 1 ? 'built' : 'ready'; },
      async listHostExtIndexes() { return (await storage.listHostExtIndexes!()).map((i) => ({ name: i.name, valid: !invalid.has(i.name) })); },
      async buildHostExtIndex(sp) { invalid.delete(hostExtIndexName(sp)); await storage.buildHostExtIndex!(sp); },
    };
    const tenantIndexed = (ns: string) => ns === 'idx:deal';
    const deal = hostExtIndexName(spec);
    const first = await reconcileHostExtIndexes(s, { entries, tenantIndexed, appVersion: '1.0.0' });
    expect(first.built).toEqual([deal]);
    expect(first.state!.indexes[deal]).toMatchObject({ status: 'ready' });
    expect(first.state!.noCopyIndex).toMatchObject({ status: 'ready' });
    expect(noCopyCalls).toBe(1);
    expect(Object.values(first.state!.indexes).find((e) => e.ns === 'idx:loose')).toMatchObject({ status: 'refused' });
    expect((await storage.listHostExtIndexes!()).map((i) => i.name)).toEqual([deal]);
    // Present and valid: nothing to do.
    expect(await reconcileHostExtIndexes(s, { entries, tenantIndexed, appVersion: '1.0.0' })).toMatchObject({ built: [], rebuilt: [], dropped: [] });
    // A failed concurrent build left it INVALID: dropped and built again.
    invalid.add(deal);
    expect((await reconcileHostExtIndexes(s, { entries, tenantIndexed, appVersion: '1.0.0' })).rebuilt).toEqual([deal]);
    // The declaration goes away: kept for the release that first sees it undeclared, dropped in the next.
    const kept = await reconcileHostExtIndexes(s, { entries: [], tenantIndexed, appVersion: '1.1.0' });
    expect(kept.dropped).toEqual([]);
    expect(kept.state!.noCopyIndex).toBeUndefined();
    expect(noCopyCalls).toBe(3);
    expect(kept.state!.undeclared[deal]).toMatchObject({ firstSeenVersion: '1.1.0' });
    expect((await reconcileHostExtIndexes(s, { entries: [], tenantIndexed, appVersion: '1.2.0', env: { OPENWOP_HOSTEXT_INDEXES: 'build-only' } })).dropped).toEqual([]);
    expect((await reconcileHostExtIndexes(s, { entries: [], tenantIndexed, appVersion: '1.2.0' })).dropped).toEqual([deal]);
    expect(await storage.listHostExtIndexes!()).toEqual([]);
    expect(await reconcileHostExtIndexes(s, { entries, tenantIndexed, env: { OPENWOP_HOSTEXT_INDEXES: 'off' } })).toMatchObject({ ran: false, reason: 'off' });
  });

  it('a malformed or forbidden index declaration is refused at import', () => {
    const bad: Array<[string, Partial<CollectionDeclaration>, RegExp]> = [
      ['p7a:a', { indexes: [{ name: 'Bad-Name', fields: ['x'] }] }, /not an index name/],
      ['p7a:b', { indexes: [{ name: 'x', fields: [] }] }, /1 to 3 equality fields/],
      ['p7a:c', { indexes: [{ name: 'x', fields: ['a.b.c.d'] }] }, /depth 3 or less/],
      ['p7a:d', { indexes: [1, 2, 3, 4].map((n) => ({ name: `i${n}`, fields: ['x'] })) }, /at most 3/],
      ['p7a:e', { indexes: [{ name: 'x', fields: ['a'] }, { name: 'x', fields: ['b'] }] }, /declared twice/],
      ['p7a:f', { tenantKey: 'id-prefix' }, /id-prefix collection/],
      ['media:bytes', {}, /value-cap-exempt namespace may declare only projected indexes/],
      ['workflow:revision', {}, /never read/],
      // ADR 1220 P9 — a projection is dotted paths, and carries what the read re-checks.
      ['p9:a', { indexes: [{ name: 'x', fields: ['a'], projection: [] }] }, /1 to 24 fields/],
      ['p9:b', { indexes: [{ name: 'x', fields: ['a'], projection: ['a', 'b.c.d.e'] }] }, /projection "b.c.d.e"/],
      ['p9:c', { indexes: [{ name: 'x', fields: ['a'], projection: ['a', 'a'] }] }, /a field twice/],
      ['p9:d', { indexes: [{ name: 'x', fields: ['a'], order: 'at', projection: ['a', 'b'] }] }, /must include "at"/],
    ];
    for (const [ns, over, why] of bad) expect(() => declareCollection(ns, idxDecl(over)), ns).toThrow(why);
    // ADR 1220 P9a: an exempt namespace may carry a projected index (cms:pageversion does).
    // A warm worker may already hold the real declaration: set it aside, then put it back.
    const real = collectionDeclaration('cms:pageversion');
    __undeclareCollectionForTests('cms:pageversion');
    try {
      expect(() => declareCollection('cms:pageversion', idxDecl({ indexes: [{ name: 'x', fields: ['a'], projection: ['a'] }] }))).not.toThrow();
    } finally {
      __undeclareCollectionForTests('cms:pageversion');
      if (real) declareCollection('cms:pageversion', real);
    }
  });

  it('P8a: kvListByIndex reads one page through the named index, the same rows a brute-force query finds, and refuses a query that does not fit', async () => {
    await storage.buildHostExtIndex!(spec);
    const name = hostExtIndexName(spec);
    try {
      const expr = (f: string) => `json_extract(v, '$.${f}')`;
      const brute = (db.prepare(`SELECT k FROM host_ext_kv WHERE ns = 'idx:deal' AND tenant_id = 't3' AND ${expr('status')} = 'won' AND ${expr('createdAt')} >= ? ORDER BY k`)
        .all('2001-09-09T01:46:40.300Z') as Array<{ k: string }>).map((r) => r.k);
      expect(brute.length).toBeGreaterThan(7);
      const seen: string[] = [];
      const versions = new Map<string, number>();
      let afterKey: string | undefined;
      for (;;) {
        const page = await storage.kvListByIndex!(spec, { tenantId: 't3', equals: ['won'], range: { gte: '2001-09-09T01:46:40.300Z' }, ...(afterKey ? { afterKey } : {}), limit: 3 }, (k, v) => versions.set(k, v));
        seen.push(...page.map((r) => r.key));
        if (page.length < 3) break;
        afterKey = page[page.length - 1]!.key;
      }
      expect(seen).toEqual(brute);
      expect([...versions.values()].every((v) => v === 1)).toBe(true);
      const planned = (db.prepare(`EXPLAIN QUERY PLAN SELECT k FROM host_ext_kv INDEXED BY ${name} WHERE ns = 'idx:deal' AND tenant_id = ? AND (CASE WHEN json_valid(v) THEN json_extract(v, '$.status') END) = ? ORDER BY k LIMIT ?`).all('t3', 'won', 3) as Array<{ detail: string }>).map((r) => r.detail).join(' | ');
      expect(planned).not.toMatch(/SCAN host_ext_kv/);
      await expect(storage.kvListByIndex!(spec, { tenantId: 't3', equals: [], limit: 3 })).rejects.toThrow(/one string per declared field/);
      await expect(storage.kvListByIndex!(spec, { tenantId: null, equals: ['won'], limit: 3 })).rejects.toThrow(/a tenant is required/);
      await expect(storage.kvListByIndex!(spec, { tenantId: 't3', equals: ['won'], limit: 501 })).rejects.toThrow(/limit must be/);
      await expect(storage.kvListByIndex!({ ...spec, order: undefined }, { tenantId: 't3', equals: ['won'], range: { gte: 'a' }, limit: 3 })).rejects.toThrow(/declared order field/);
    } finally {
      await storage.dropHostExtIndex!(name);
    }
  });

  it('P8a: listByIndex returns the same pages before the index is ready (the tenant slice) and after (the indexed read), never another tenant\'s row', async () => {
    const ns = 'p8a:item';
    const decl = idxDecl({ indexes: [{ name: 'by_kind', fields: ['org', 'kind'] }] });
    declareCollection(ns, decl);
    const items = new DurableCollection<{ id: string; tenantId: string; org: string; kind: string }>(ns, (r) => r.id, undefined, (r) => r.tenantId);
    initHostExtPersistence(storage);
    let indexedCalls = 0;
    const real = storage.kvListByIndex!.bind(storage);
    storage.kvListByIndex = async (...a) => { indexedCalls++; return real(...a); };
    __resetIndexGateForTests();
    for (let i = 0; i < 23; i++) {
      await items.put({ id: `i${String(i).padStart(3, '0')}`, tenantId: i % 2 === 0 ? 'ta' : 'tb', org: 'o1', kind: i % 3 === 0 ? 'x' : 'y' });
    }
    const pages = async (): Promise<string[][]> => {
      const out: string[][] = [];
      let after: string | undefined;
      do {
        const p = await items.listByIndex('by_kind', { tenantId: 'ta', equals: ['o1', 'y'], limit: 2, ...(after ? { after } : {}) });
        out.push(p.items.map((r) => r.id));
        after = p.next;
      } while (after);
      return out;
    };
    const slow = await pages();
    expect(indexedCalls).toBe(0);
    expect(slow.flat()).toEqual(['i002', 'i004', 'i008', 'i010', 'i014', 'i016', 'i020', 'i022']);
    // Ready: the reconciler built it, and the namespace stamp is done.
    await reconcileHostExtIndexes(storage, { entries: [{ namespace: ns, declaration: decl }], tenantIndexed: () => true, appVersion: '1.0.0' });
    await storage.setAppMeta(backfillStateKey('kv-namespace-stamp'), JSON.stringify({ status: 'done' }));
    __resetIndexGateForTests();
    try {
      const fast = await pages();
      expect(indexedCalls).toBeGreaterThan(0);
      expect(fast).toEqual(slow);
      // A page of the largest size reads through the index too. It used to ask the
      // adapter for one row past its cap and throw (forms asks for 500).
      const before = indexedCalls;
      const big = await items.listByIndex('by_kind', { tenantId: 'ta', equals: ['o1', 'y'], limit: 500 });
      expect(indexedCalls).toBe(before + 1);
      expect(big.items.map((r) => r.id)).toEqual(slow.flat());
      expect(big.next).toBeUndefined();
      // P8b, D3 condition 3: on a backend that keeps a JSONB copy, the indexed read
      // also waits for kv-json-copy and kv-json-verify (ADR 1180 D5).
      storage.kvClearStaleJsonCopyBatch = async () => ({ lastKey: null, scanned: 0, cleared: 0 });
      __resetIndexGateForTests();
      const held = indexedCalls;
      expect((await pages()).flat()).toEqual(slow.flat());
      expect(indexedCalls).toBe(held);
      await storage.setAppMeta(backfillStateKey('kv-json-copy'), JSON.stringify({ status: 'done' }));
      __resetIndexGateForTests();
      await pages();
      expect(indexedCalls, 'the copy is filled but not yet verified').toBe(held);
      await storage.setAppMeta(backfillStateKey('kv-json-verify'), JSON.stringify({ status: 'done' }));
      __resetIndexGateForTests();
      expect((await pages()).flat()).toEqual(slow.flat());
      expect(indexedCalls).toBeGreaterThan(held);
      await expect(items.listByIndex('nope', { tenantId: 'ta', equals: ['o1', 'y'], limit: 2 })).rejects.toThrow(/declares no index/);
      await expect(items.listByIndex('by_kind', { tenantId: 'ta', equals: ['o1', 'y'], limit: 2, after: Buffer.from('hostext:other:x').toString('base64url') })).rejects.toThrow(/another collection/);
    } finally {
      for (const i of await storage.listHostExtIndexes!()) await storage.dropHostExtIndex!(i.name);
      delete storage.kvClearStaleJsonCopyBatch;
      for (const id of ['kv-namespace-stamp', 'kv-json-copy', 'kv-json-verify']) await storage.setAppMeta(backfillStateKey(id), JSON.stringify({ status: 'pending' }));
      __resetIndexGateForTests();
    }
  });

  it('P9: on Postgres a row with no JSONB copy is projected in the statement, never returned whole unless the cast is refused', () => {
    // The review of #8157: a canvas over the copy cap has no copy, and a list must
    // not read its whole state. The no-copy leg builds the projection from v::jsonb.
    const spec = { ns: 'p9:sql', name: 'by_org', fields: ['org'], hostGlobal: false, projection: ['org', 'meta.title'] };
    const read = postgresHostExtIndexRead(spec, { tenantId: 't', equals: ['o'], limit: 5, project: true });
    expect(read.noCopySelect).toContain("'meta.title', (v::jsonb) #> '{meta,title}'");
    // The whole value comes back only for a row the copy writer refuses for good.
    expect(read.noCopySelect).toMatch(/CASE WHEN \(v LIKE '\{%' AND v !~ '[^']+'\) THEN NULL ELSE v END AS v$/);
    expect(postgresHostExtIndexRead(spec, { tenantId: 't', equals: ['o'], limit: 5 }).noCopySelect).toBeNull();
  });

  it('P9: listByIndexProjected returns the declared fields read off the rows, the same before and after the index is ready, never a marker\'s projection', async () => {
    const ns = 'p9:item';
    const decl = idxDecl({ indexes: [{ name: 'by_org', fields: ['org'], projection: ['id', 'tenantId', 'org', 'meta.title', 'n', 'gone'] }] });
    declareCollection(ns, decl);
    type Item = { id: string; tenantId: string; org: string; meta: { title: string; body: string }; n: number | null; gone?: string };
    const items = new DurableCollection<Item>(ns, (r) => r.id, undefined, (r) => r.tenantId,
      (r) => ({ id: r.id, tenantId: r.tenantId, org: r.org }));
    initHostExtPersistence(storage);
    let indexedCalls = 0;
    const real = storage.kvListByIndex!.bind(storage);
    storage.kvListByIndex = async (...a) => { indexedCalls++; return real(...a); };
    __resetIndexGateForTests();
    for (let i = 0; i < 9; i++) {
      await items.put({ id: `j${i}`, tenantId: i % 3 === 0 ? 'tb' : 'ta', org: 'o1', meta: { title: `T${i}`, body: 'x'.repeat(2000) }, n: i === 1 ? null : i });
    }
    // A marker in ta's slice that claims a row of ta's org: the row is tb's. And a
    // marker with no row at all. The marker-projected read returns both.
    await storage.kvSet(`hostextidx:${ns}:ta:j0`, JSON.stringify({ id: 'j0', p: { id: 'j0', tenantId: 'ta', org: 'o1' } }));
    await storage.kvSet(`hostextidx:${ns}:ta:ghost`, JSON.stringify({ id: 'ghost', p: { id: 'ghost', tenantId: 'ta', org: 'o1' } }));
    expect((await items.listForTenantProjected('ta')).map((p) => p.id)).toEqual(expect.arrayContaining(['j0', 'ghost']));
    const pages = async (): Promise<Record<string, unknown>[]> => {
      const out: Record<string, unknown>[] = [];
      let after: string | undefined;
      do {
        const pg = await items.listByIndexProjected('by_org', { tenantId: 'ta', equals: ['o1'], limit: 2, ...(after ? { after } : {}) });
        out.push(...pg.items);
        after = pg.next;
      } while (after);
      return out;
    };
    const want = [1, 2, 4, 5, 7, 8].map((i) => ({ id: `j${i}`, tenantId: 'ta', org: 'o1', meta: { title: `T${i}` }, ...(i === 1 ? {} : { n: i }) }));
    try {
      expect(await pages()).toEqual(want);
      expect(indexedCalls).toBe(0);
      await reconcileHostExtIndexes(storage, { entries: [{ namespace: ns, declaration: decl }], tenantIndexed: () => true, appVersion: '1.0.0' });
      await storage.setAppMeta(backfillStateKey('kv-namespace-stamp'), JSON.stringify({ status: 'done' }));
      __resetIndexGateForTests();
      expect(await pages()).toEqual(want);
      expect(indexedCalls).toBeGreaterThan(0);
      await expect(items.listByIndexProjected('nope', { tenantId: 'ta', equals: ['o1'], limit: 2 })).rejects.toThrow(/declares no index/);
    } finally {
      for (const i of await storage.listHostExtIndexes!()) await storage.dropHostExtIndex!(i.name);
      await storage.setAppMeta(backfillStateKey('kv-namespace-stamp'), JSON.stringify({ status: 'pending' }));
      __resetIndexGateForTests();
    }
  });
});
