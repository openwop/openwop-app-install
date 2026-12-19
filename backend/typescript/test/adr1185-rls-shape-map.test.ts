/**
 * ADR 1185 ISO-6 (D3) — the table→shape map names every table either schema
 * creates, and says what each table's tenant column really is.
 *
 * - SQLite: the migrations are RUN (an in-memory database), and the map is
 *   compared against `sqlite_master` and `pragma_table_info`.
 * - Postgres: the migration source is parsed for `CREATE TABLE` and for every
 *   `tenant_id` the migrations create (in the table body or by `ADD COLUMN`).
 *   The live leg (`adr1185-isolation-posture-postgres-live`) checks the same map
 *   against a real Postgres catalog after the migrations.
 *
 * Sabotage witnesses (2026-11-30): deleting the `relay_outbound` entry → both
 * "is mapped" cases and the consistency case red; marking `chat_messages`
 * `tenantKey: 'not-null'` → both tenant-column cases and the consistency case
 * red; moving `events` to group 1 → "group 1" red. The first real run found a
 * genuine drift: SQLite's `workflows.tenant_id` is nullable (Postgres: NOT NULL),
 * now recorded on the entry as `sqliteTenantKey`.
 *
 * ADR 1185 ISO-9 (Data A+ Wave 3 P6): the four ISO-9 tables moved to group 3
 * with a nullable column. Witness (2026-11-30): with Postgres mig 58's ALTERs
 * removed, the Postgres tenant-column case reds on exactly those four; with
 * SQLite mig 60 removed, the SQLite case reds on the same four.
 */
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../src/storage/sqlite/schema.js';
import { RLS_SHAPE_MAP, rlsTablesFor, rlsTenantKeyFor, type RlsTenantKey } from '../src/storage/postgres/rlsShapeMap.js';

const PG_SCHEMA = readFileSync(join(__dirname, '..', 'src', 'storage', 'postgres', 'schema.ts'), 'utf8');

/** Postgres tables, from the migration source: created and not later dropped
 *  (ADR 1008 P2: pg mig 61 drops `envelope_correlations`). */
function pgTables(): string[] {
  const dropped = new Set([...PG_SCHEMA.matchAll(/DROP TABLE IF EXISTS\s+([a-z_][a-z0-9_]*)\s*;/gi)].map((m) => m[1]));
  return [...new Set([...PG_SCHEMA.matchAll(/CREATE TABLE IF NOT EXISTS\s+([a-z_][a-z0-9_]*)\s*\(/gi)].map((m) => m[1]))]
    .filter((t) => !dropped.has(t)).sort();
}

/**
 * The `tenant_id` a table's Postgres migrations create: in its CREATE body, or by
 * ADD COLUMN. A later `ALTER COLUMN tenant_id SET NOT NULL` makes a nullable
 * column NOT NULL, so it wins over what the column was created as.
 */
function pgTenantKey(table: string, src: string = PG_SCHEMA): RlsTenantKey {
  const create = new RegExp(`CREATE TABLE IF NOT EXISTS\\s+${table}\\s*\\(([\\s\\S]*?)\\n\\s*\\);`, 'i').exec(src);
  const body = create?.[1] ?? '';
  const inBody = /^\s*tenant_id\s+TEXT([^,\n]*)/im.exec(body);
  const added = new RegExp(`ALTER TABLE\\s+${table}\\s+ADD COLUMN IF NOT EXISTS\\s+tenant_id\\s+TEXT([^;\\n]*)`, 'i').exec(src);
  const declared = inBody?.[1] ?? added?.[1];
  if (declared === undefined) return 'none';
  if (/NOT NULL/i.test(declared)) return 'not-null';
  const setNotNull = new RegExp(`ALTER TABLE\\s+(?:IF EXISTS\\s+)?${table}\\s+ALTER COLUMN\\s+tenant_id\\s+SET NOT NULL`, 'i').test(src);
  return setNotNull ? 'not-null' : 'nullable';
}

function sqliteDb(): Database.Database {
  const db = new Database(':memory:');
  applyMigrations(db);
  return db;
}

describe('ADR 1185 — the RLS table→shape map', () => {
  it('every Postgres table is mapped, and every Postgres entry exists', () => {
    expect(rlsTablesFor('postgres')).toEqual(pgTables());
  });

  it('every SQLite table is mapped, and every SQLite entry exists (migrations run)', () => {
    const db = sqliteDb();
    try {
      const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>)
        .map((r) => r.name);
      expect(rlsTablesFor('sqlite')).toEqual(tables);
    } finally {
      db.close();
    }
  });

  it("each Postgres table's tenant column is what the migrations create", () => {
    const wrong = rlsTablesFor('postgres')
      .map((t) => ({ table: t, map: rlsTenantKeyFor(t, 'postgres'), schema: pgTenantKey(t) }))
      .filter((x) => x.map !== x.schema);
    expect(wrong).toEqual([]);
  });

  it('the Postgres parser notices a later ALTER COLUMN tenant_id SET NOT NULL', () => {
    const src = [
      'CREATE TABLE IF NOT EXISTS widgets (',
      '  id TEXT PRIMARY KEY,',
      '  tenant_id TEXT',
      ');',
      'CREATE TABLE IF NOT EXISTS gadgets (',
      '  id TEXT PRIMARY KEY',
      ');',
      'ALTER TABLE gadgets ADD COLUMN IF NOT EXISTS tenant_id TEXT;',
      'ALTER TABLE widgets ALTER COLUMN tenant_id SET NOT NULL;',
    ].join('\n');
    expect(pgTenantKey('widgets', src)).toBe('not-null');
    expect(pgTenantKey('gadgets', src)).toBe('nullable');
    expect(pgTenantKey('gadgets', `${src}\nALTER TABLE gadgets ALTER COLUMN tenant_id SET NOT NULL;`)).toBe('not-null');
    expect(pgTenantKey('nothing', src)).toBe('none');
  });

  it("each SQLite table's tenant column is what the migrations create", () => {
    const db = sqliteDb();
    try {
      const wrong = rlsTablesFor('sqlite').map((t) => {
        const col = db.prepare(`SELECT "notnull" AS nn FROM pragma_table_info(?) WHERE name = 'tenant_id'`).get(t) as { nn: number } | undefined;
        const schema: RlsTenantKey = col === undefined ? 'none' : col.nn === 1 ? 'not-null' : 'nullable';
        return { table: t, map: rlsTenantKeyFor(t, 'sqlite'), schema };
      }).filter((x) => x.map !== x.schema);
      expect(wrong).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('group 1 is exactly the five NOT NULL tables written in tenant-stamped transactions', () => {
    const g1 = Object.entries(RLS_SHAPE_MAP).filter(([, e]) => e.group === 1).map(([t]) => t).sort();
    expect(g1).toEqual(['chat_sessions', 'dispatch_outbox', 'idempotent_response', 'runs', 'workspace_files']);
    for (const t of g1) expect(RLS_SHAPE_MAP[t].tenantKey).toBe('not-null');
  });

  it('the shapes and groups are consistent with each other', () => {
    for (const [t, e] of Object.entries(RLS_SHAPE_MAP)) {
      expect(e.reason.trim().length, `${t} needs a reason`).toBeGreaterThan(0);
      expect(e.backends.length, `${t} must name a backend`).toBeGreaterThan(0);
      // A table with no tenant column cannot be shadowed: it is `never`.
      if (e.tenantKey === 'none') expect(e.group, t).toBe('never');
      // Host-only and retired tables never get a policy.
      if (e.shape === 'host-only' || e.shape === 'retired') expect(e.group, t).toBe('never');
    }
    // Only the feature store has the shared-read shape (ADR 1185 D3 correction).
    expect(Object.entries(RLS_SHAPE_MAP).filter(([, e]) => e.shape === 'tenant-or-shared-read').map(([t]) => t)).toEqual(['host_ext_kv']);
    // ISO-9's corrected scope (Wave 3 ruling, finding 5), done by Postgres mig 58
    // / SQLite mig 60 (P6): the four tables carry a nullable tenant column and
    // sit in group 3, and no tenant-private table is left without one.
    for (const t of ['chat_messages', 'effect_escape_ledger', 'relay_outbound', 'run_budget']) {
      expect(RLS_SHAPE_MAP[t], t).toMatchObject({ shape: 'tenant-private', tenantKey: 'nullable', group: 3 });
    }
    expect(Object.entries(RLS_SHAPE_MAP).filter(([, e]) => e.shape === 'tenant-private' && e.tenantKey === 'none' && e.sqliteTenantKey === undefined).map(([t]) => t))
      .toEqual([]);
    expect(RLS_SHAPE_MAP.idempotency.shape).toBe('host-only');
    // ADR 1008 P2: the one retired table was dropped on both backends.
    expect(RLS_SHAPE_MAP.envelope_correlations).toBeUndefined();
  });
});
