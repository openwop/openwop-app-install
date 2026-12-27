/**
 * ADR 1203 D2 — `adr1203-typed-table-parity`: every defined typed table equals
 * the table the migrations create, on SQLite and pg-mem: column names, portable
 * types, nullability, the (tenant_id, id) primary key, the declared indexes,
 * and no other unique index (D5). On Postgres the version sequence must exist
 * (D6). The SEC-6 live leg checks the same on real Postgres, BIGINT exactly.
 *
 * Every module under `src/` that calls `defineTable` is imported, so a
 * production table cannot be declared without being checked. In P13 there is
 * none: the only typed table is the test fixture, whose DDL stands in for a
 * migration.
 *
 * Also D5: a typed table that a production schema creates must be in
 * `RLS_SHAPE_MAP` as `tenant-private` with a NOT NULL tenant on both backends.
 *
 * Red when: a declaration and its migration disagree; a production typed table
 * is unmapped or mapped with another shape.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import Database from 'better-sqlite3';

const { pgMemDb, pgMemAdapters } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { newDb, DataType } = require('pg-mem') as typeof import('pg-mem');
  const db = newDb();
  db.public.registerFunction({ name: 'strpos', args: [DataType.text, DataType.text], returns: DataType.integer, implementation: (s: string, sub: string) => s.indexOf(sub) + 1 });
  return { pgMemDb: db, pgMemAdapters: db.adapters.createPg() };
});
vi.mock('pg', () => ({ default: pgMemAdapters, ...pgMemAdapters }));

import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { applyMigrations as applySqliteMigrations } from '../src/storage/sqlite/schema.js';
import type { Storage } from '../src/storage/storage.js';
import { compileTableDef, tableVersionSeq } from '../src/storage/typedTable.js';
import { defineTable, registeredTypedTables } from '../src/host/typedTables.js';
import { RLS_SHAPE_MAP } from '../src/storage/postgres/rlsShapeMap.js';
import { TEST_CHILD_SPEC, TEST_CHILD_TABLE, TEST_PARENT_SPEC, TEST_REF_DDL, TEST_TABLE, TEST_TABLE_DDL, TEST_TABLE_SPEC, forPgMem } from './helpers/adr1203TypedTableFixture.js';
import { diffShape, expectedShape, pgMemShape, sqliteShape } from './helpers/adr1203TableShape.js';

const SRC = join(process.cwd(), 'src');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

/** Modules under src/ that declare a typed table. */
const DEFINING_MODULES = walk(SRC).filter((f) => !f.endsWith(join('host', 'typedTables.ts')) && /\bdefineTable\s*[<(]/.test(readFileSync(f, 'utf8')));

const schemaText = {
  postgres: readFileSync(join(SRC, 'storage/postgres/schema.ts'), 'utf8'),
  sqlite: readFileSync(join(SRC, 'storage/sqlite/schema.ts'), 'utf8'),
};
const createdBy = (table: string): Array<'postgres' | 'sqlite'> =>
  (['postgres', 'sqlite'] as const).filter((b) => new RegExp(`CREATE TABLE (IF NOT EXISTS )?${table}\\b`).test(schemaText[b]));

let sqlite: Database.Database;
let pg: Storage;

beforeAll(async () => {
  for (const m of DEFINING_MODULES) await import(m);
  defineTable(TEST_TABLE_SPEC); // registers the fixture
  defineTable(TEST_PARENT_SPEC); // ADR 1222 D6: the keyed pair
  defineTable(TEST_CHILD_SPEC);
  sqlite = new Database(':memory:');
  applySqliteMigrations(sqlite);
  for (const sql of [...TEST_TABLE_DDL.sqlite, ...TEST_REF_DDL.sqlite]) sqlite.exec(sql);
  for (const sql of [...TEST_TABLE_DDL.postgres, ...TEST_REF_DDL.postgres]) pgMemDb.public.none(forPgMem(sql));
  pg = await openPostgresStorage('postgres://test/test');
});

afterAll(async () => {
  sqlite.close();
  await pg.close();
});

describe('typed-table parity (ADR 1203 D2)', () => {
  it('finds the defined tables (a floor, so an empty registry cannot pass)', () => {
    expect(registeredTypedTables().map((d) => d.name)).toContain(TEST_TABLE);
    expect(registeredTypedTables().map((d) => d.name)).toContain(TEST_CHILD_TABLE);
    // P13 moves no domain: no production module declares a typed table yet.
    // The first DOC-9 PR adds its module here and its migration to both schemas.
    expect(DEFINING_MODULES.map((f) => relative(process.cwd(), f))).toEqual([]);
  });

  it('every defined table equals its migrated table on SQLite', () => {
    for (const def of registeredTypedTables()) {
      expect({ table: def.name, diff: diffShape(expectedShape(def, 'sqlite'), sqliteShape(sqlite, def.name)) }).toEqual({ table: def.name, diff: [] });
    }
    // D6: SQLite's per-table version counter exists.
    expect(sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'typed_table_seq'`).get()).toBeTruthy();
  });

  it('every defined table equals its migrated table on pg-mem, and has its version sequence', () => {
    for (const def of registeredTypedTables()) {
      const t = pgMemDb.public.getTable(def.name, true);
      expect(t, def.name).not.toBeNull();
      expect({ table: def.name, diff: diffShape(expectedShape(def, 'postgres'), pgMemShape(t!)) }).toEqual({ table: def.name, diff: [] });
      expect(() => pgMemDb.public.many(`SELECT nextval('${tableVersionSeq(def)}')`)).not.toThrow();
    }
  });

  it('the diff sees drift: nullability, a missing or renamed index, a type, an extra unique index (witness)', () => {
    const def = compileTableDef(TEST_TABLE_SPEC);
    const drifted = (ddl: readonly string[]): string[] => {
      const db = new Database(':memory:');
      for (const sql of ddl) db.exec(sql);
      const d = diffShape(expectedShape(def, 'sqlite'), sqliteShape(db, TEST_TABLE));
      db.close();
      return d;
    };
    const [seq, table, ...idx] = TEST_TABLE_DDL.sqlite;
    expect(drifted([seq!, table!, ...idx])).toEqual([]);
    expect(drifted([seq!, table!.replace('kind TEXT NOT NULL', 'kind TEXT'), ...idx]).join()).toMatch(/columns/);
    expect(drifted([seq!, table!.replace('amount INTEGER', 'amount TEXT'), ...idx]).join()).toMatch(/columns/);
    expect(drifted([seq!, table!, ...idx.slice(1)]).join()).toMatch(/index typed_test_event_ts/);
    expect(drifted([seq!, table!, ...idx, `CREATE UNIQUE INDEX typed_test_event_nat ON typed_test_event (tenant_id, org_id, ts)`]).join()).toMatch(/D5/);
  });

  it('ADR 1222 D6: the diff sees a missing, immediate or wrongly-acting foreign key (witness)', () => {
    const def = compileTableDef(TEST_CHILD_SPEC);
    const [seq, parentDdl, childDdl, ...idx] = TEST_REF_DDL.sqlite;
    const drifted = (child: string): string[] => {
      const db = new Database(':memory:');
      for (const sql of [seq!, parentDdl!, child, ...idx]) db.exec(sql);
      const d = diffShape(expectedShape(def, 'sqlite'), sqliteShape(db, TEST_CHILD_TABLE));
      db.close();
      return d;
    };
    expect(drifted(childDdl!)).toEqual([]);
    // No key at all for the cascade reference.
    expect(drifted(childDdl!.replace(/,\s*CONSTRAINT typed_test_child_parent_id_fk .*?DEFERRED/s, '')).join()).toMatch(/foreign keys/);
    // Immediate, not deferred: the fold could not move parent and child in any order.
    expect(drifted(childDdl!.replace('ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED', 'ON DELETE CASCADE')).join()).toMatch(/foreign keys/);
    // A key that does not cascade.
    expect(drifted(childDdl!.replace('ON DELETE CASCADE DEFERRABLE', 'DEFERRABLE')).join()).toMatch(/foreign keys/);
    // A key on the id alone: a cross-tenant reference would be possible.
    expect(drifted(childDdl!.replace('FOREIGN KEY (tenant_id, parent_id) REFERENCES typed_test_parent (tenant_id, id)', 'FOREIGN KEY (parent_id) REFERENCES typed_test_parent (id)').replace('PRIMARY KEY (tenant_id, id)', 'PRIMARY KEY (tenant_id, id)')).join()).toMatch(/foreign keys/);
  });

  it('a typed table a production schema creates is tenant-private, NOT NULL tenant, on both backends (D5)', () => {
    for (const def of registeredTypedTables()) {
      const backends = createdBy(def.name);
      const entry = RLS_SHAPE_MAP[def.name];
      if (backends.length === 0) {
        // Test-only (the fixture): no production table, so no map entry.
        expect({ table: def.name, entry }).toEqual({ table: def.name, entry: undefined });
        continue;
      }
      expect({ table: def.name, backends: [...backends].sort() }).toEqual({ table: def.name, backends: ['postgres', 'sqlite'] });
      expect(entry, `${def.name} needs an RLS_SHAPE_MAP entry`).toBeDefined();
      expect({ shape: entry!.shape, tenantKey: entry!.tenantKey, sqliteTenantKey: entry!.sqliteTenantKey ?? entry!.tenantKey, backends: [...entry!.backends].sort() })
        .toEqual({ shape: 'tenant-private', tenantKey: 'not-null', sqliteTenantKey: 'not-null', backends: ['postgres', 'sqlite'] });
    }
    // D6 / review L7: once SQLite's counter ships in a migration it is mapped host-only.
    if (createdBy('typed_table_seq').length > 0) expect(RLS_SHAPE_MAP.typed_table_seq?.shape).toBe('host-only');
  });
});
