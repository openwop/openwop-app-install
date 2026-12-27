/**
 * ADR 1203 P1 (plan DOC-8) — the `defineTable` seam, on SQLite and pg-mem.
 *
 * The contract spec (`helpers/adr1203TypedTableFixture.ts`) runs against the
 * test-only table on both backends: tenant isolation, version CAS with delete
 * and recreate (D6), keyset paging, the refused query shapes (D4),
 * `purgeBefore` with the retention dry run, and fold + teardown through the
 * adapters' `tenant_id` introspection (D5). The declaration rules (D2–D5) are
 * pinned below, with no database.
 *
 * Red when: either adapter drifts from the shared planner's contract; a
 * declaration ADR 1203 refuses is accepted.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const { pgMemDb, pgMemAdapters } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { newDb, DataType } = require('pg-mem') as typeof import('pg-mem');
  const db = newDb();
  db.public.registerFunction({ name: 'strpos', args: [DataType.text, DataType.text], returns: DataType.integer, implementation: (s: string, sub: string) => s.indexOf(sub) + 1 });
  return { pgMemDb: db, pgMemAdapters: db.adapters.createPg() };
});
vi.mock('pg', () => ({ default: pgMemAdapters, ...pgMemAdapters }));

import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import type { Storage } from '../src/storage/storage.js';
import { compileTableDef, registerTypedTableFold, tableForeignKeys, type TableSpec } from '../src/storage/typedTable.js';
import { defineTable, registeredTypedTables } from '../src/host/typedTables.js';
import { buildDataCatalog, __undeclareTableForTests } from '../src/host/dataCatalog.js';
import { __resetHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { TEST_CHILD_SPEC, TEST_NOTE_DDL, TEST_REF_DDL, TEST_TABLE, TEST_TABLE_DDL, TEST_TABLE_SPEC, forPgMem, typedTableContract } from './helpers/adr1203TypedTableFixture.js';

const dir = mkdtempSync(join(tmpdir(), 'adr1203-'));
const storages: Record<'sqlite' | 'pg-mem', Storage | null> = { sqlite: null, 'pg-mem': null };

beforeAll(async () => {
  // The fixture DDL runs BEFORE the adapter opens, as a migration would: the
  // adapters cache their `tenant_id` table list on first use.
  const file = join(dir, 'typed.db');
  const raw = new Database(file);
  for (const sql of [...TEST_TABLE_DDL.sqlite, ...TEST_NOTE_DDL.sqlite, ...TEST_REF_DDL.sqlite]) raw.exec(sql);
  raw.close();
  storages.sqlite = openSqliteStorage(file);
  for (const sql of [...TEST_TABLE_DDL.postgres, ...TEST_NOTE_DDL.postgres, ...TEST_REF_DDL.postgres]) pgMemDb.public.none(forPgMem(sql));
  storages['pg-mem'] = await openPostgresStorage('postgres://test/test');
});

afterAll(async () => {
  __resetHostExtPersistence();
  for (const s of Object.values(storages)) await s?.close();
  rmSync(dir, { recursive: true, force: true });
});

typedTableContract('sqlite', () => storages.sqlite!);
typedTableContract('pg-mem', () => storages['pg-mem']!);

describe('defineTable declaration rules (ADR 1203 D2–D5)', () => {
  const base: TableSpec = { name: 'ok_table', owner: 'test', description: 'd', columns: { ts: { type: 'timestamp', ordered: true } } };
  const refused = (patch: Partial<TableSpec>, re: RegExp): void => {
    expect(() => compileTableDef({ ...base, ...patch })).toThrow(re);
  };

  it('adds the required columns first, with tenant_id NOT NULL and (tenant_id, id) as the key', () => {
    const def = compileTableDef(base);
    expect(def.columns.slice(0, 5).map((c) => [c.column, c.type, c.nullable])).toEqual([
      ['tenant_id', 'text', false], ['id', 'text', false], ['version', 'int', false],
      ['created_at', 'timestamp', false], ['updated_at', 'timestamp', false],
    ]);
    expect(Object.isFrozen(def)).toBe(true);
    expect(def.maxPage).toBe(500);
  });

  it('refuses unsafe identifiers, required-column redeclaration and unknown types', () => {
    refused({ name: 'Bad-Name' }, /table_def_invalid/);
    refused({ name: 'x'.repeat(52) }, /version sequence/);
    refused({ name: 'a"; DROP TABLE runs; --' }, /table_def_invalid/);
    refused({ columns: { tenantId: { type: 'text' } } }, /required column/);
    refused({ columns: { version: { type: 'int' } } }, /required column/);
    refused({ columns: { 'bad field': { type: 'text' } } }, /camelCase/);
    refused({ columns: { x: { type: 'float' as never } } }, /unknown type/);
    refused({ columns: { x: { type: 'text', ordered: true } } }, /timestamp or int/);
    // T-3: keyset paging cannot step past a NULL, so an ordered column is NOT NULL.
    refused({ columns: { x: { type: 'int', ordered: true, nullable: true } } }, /NOT NULL/);
    refused({ columns: { x: { type: 'timestamp', ordered: true, nullable: true } } }, /NOT NULL/);
    refused({ foldConflict: 'merge' as never }, /foldConflict/);
    refused({ columns: { body: { type: 'json', schema: { type: 'nonsense-type' } } } }, /does not compile/);
    refused({ owner: '' }, /owner/);
  });

  it('refuses a json column with no schema, or whose schema admits a tenantId or orgId key (D3)', () => {
    refused({ columns: { body: { type: 'json' } } }, /needs a schema/);
    refused({ columns: { body: { type: 'json', schema: { type: 'object' } } } }, /admits a 'tenantId'/);
    refused({ columns: { body: { type: 'json', schema: { type: 'object', properties: { orgId: {} }, additionalProperties: false } } } }, /admits a 'orgId'/);
    expect(() => compileTableDef({ ...base, columns: { body: { type: 'json', schema: { type: 'array' } } } })).not.toThrow();
    expect(() => compileTableDef({ ...base, columns: { body: { type: 'json', schema: { type: 'object', properties: { a: {} }, additionalProperties: false } } } })).not.toThrow();
  });

  it('indexes: known non-json fields, end in id, no tenantId, no unique index but the key (D4, D5)', () => {
    refused({ indexes: { ix: ['ts'] } }, /at least one column before 'id'|must end in 'id'/);
    refused({ indexes: { ix: ['ts', 'ts', 'id'] } }, /repeats/);
    refused({ indexes: { ix: ['nope', 'id'] } }, /unknown field/);
    refused({ indexes: { ix: ['tenantId', 'id'] } }, /leads every index/);
    refused({ indexes: { ix: ['ts', 'id', 'createdAt'] } }, /must end in 'id'/);
    refused({ indexes: { 'Bad': ['ts', 'id'] } }, /index name/);
    expect(() => compileTableDef({ ...base, unique: { u: ['ts', 'id'] } } as TableSpec)).toThrow(/no unique index/);
  });

  it('timeColumn must be an ordered NOT NULL timestamp leading an index; orgColumn a declared text column', () => {
    refused({ timeColumn: 'ts' }, /lead an index/);
    refused({ timeColumn: 'nope', indexes: { ix: ['ts', 'id'] } }, /timeColumn/);
    refused({ orgColumn: 'ts' }, /orgColumn/);
    refused({ orgColumn: 'tenantId' }, /orgColumn/);
    expect(compileTableDef({ ...base, timeColumn: 'ts', indexes: { ix: ['ts', 'id'] } }).timeColumn).toBe('ts');
  });

  it('references: a declared text column; unlink only on a nullable one; a key leads an index; keys only for non-keep table targets (ADR 1222 D6)', () => {
    const cols = { ts: { type: 'timestamp' as const, ordered: true }, ownerId: { type: 'text' as const }, maybeId: { type: 'text' as const, nullable: true } };
    const ix = { indexes: { by_owner: ['ownerId', 'id'], by_maybe: ['maybeId', 'id'] } };
    refused({ columns: cols, references: { nope: { target: 'table:x', onDelete: 'cascade' } } }, /names no declared column/);
    refused({ columns: cols, references: { tenantId: { target: 'table:x', onDelete: 'cascade' } } }, /names no declared column/);
    refused({ columns: cols, ...ix, references: { ts: { target: 'table:x', onDelete: 'cascade' } } }, /must be a text column/);
    refused({ columns: cols, ...ix, references: { ownerId: { target: 'table:x', onDelete: 'unlink' } } }, /must be nullable/);
    refused({ columns: cols, ...ix, references: { ownerId: { target: 'table:x', onDelete: 'drop' as never } } }, /onDelete/);
    refused({ columns: cols, ...ix, references: { ownerId: { target: 'table:Bad-Name', onDelete: 'cascade' } } }, /not a table name/);
    refused({ columns: cols, ...ix, references: { ownerId: { target: '', onDelete: 'cascade' } } }, /needs a target/);
    refused({ columns: cols, references: { ownerId: { target: 'table:x', onDelete: 'cascade' } } }, /must lead an index/);
    // keep, and a non-table target, need no key and so no index.
    expect(() => compileTableDef({ ...base, columns: cols, references: { ownerId: { target: 'table:x', onDelete: 'keep' }, maybeId: { target: 'crm:contact', onDelete: 'unlink' } } })).not.toThrow();
    // The rule itself: cascade -> CASCADE, unlink -> NO ACTION; keep and catalog targets -> none.
    expect(tableForeignKeys(compileTableDef(TEST_CHILD_SPEC)).map((k) => [k.name, k.columns.join(','), k.refTable, k.onDelete])).toEqual([
      ['typed_test_child_parent_id_fk', 'tenant_id,parent_id', 'typed_test_parent', 'CASCADE'],
      ['typed_test_child_link_id_fk', 'tenant_id,link_id', 'typed_test_parent', 'NO ACTION'],
    ]);
  });

  it('a cascade reference to a keep-destination parent is refused, whichever is defined first (ADR 1203 D5; review of #7443)', () => {
    const parent = (name: string, foldConflict: 'refuse' | 'keep-destination') => compileTableDef({ ...base, name, foldConflict });
    const child = (name: string, target: string, onDelete: 'cascade' | 'unlink' = 'cascade') => compileTableDef({
      ...base, name, columns: { ts: { type: 'timestamp', ordered: true }, parentId: { type: 'text', nullable: true } },
      indexes: { by_parent: ['parentId', 'id'] }, references: { parentId: { target: `table:${target}`, onDelete } },
    });
    // Parent first: the cascading child is refused.
    registerTypedTableFold(parent('kd_parent_a', 'keep-destination'));
    expect(() => registerTypedTableFold(child('kd_child_a', 'kd_parent_a'))).toThrow(/cascades from 'kd_parent_a'.*keep-destination/);
    // Child first: the keep-destination parent is refused.
    registerTypedTableFold(child('kd_child_b', 'kd_parent_b'));
    expect(() => registerTypedTableFold(parent('kd_parent_b', 'keep-destination'))).toThrow(/'kd_child_b'.'parentId' cascades from it/);
    // A refuse parent, or an unlink child (NO ACTION, which the fold reports), is fine.
    registerTypedTableFold(parent('kd_parent_c', 'refuse'));
    expect(() => registerTypedTableFold(child('kd_child_c', 'kd_parent_c'))).not.toThrow();
    registerTypedTableFold(parent('kd_parent_d', 'keep-destination'));
    expect(() => registerTypedTableFold(child('kd_child_d', 'kd_parent_d', 'unlink'))).not.toThrow();
    // A keep-destination table cascading to itself is the same fold hazard inside one table.
    const selfRef = (name: string, foldConflict: 'refuse' | 'keep-destination') => compileTableDef({
      ...base, name, foldConflict, columns: { ts: { type: 'timestamp', ordered: true }, parentId: { type: 'text', nullable: true } },
      indexes: { by_parent: ['parentId', 'id'] }, references: { parentId: { target: `table:${name}`, onDelete: 'cascade' } },
    });
    expect(() => registerTypedTableFold(selfRef('kd_self_a', 'keep-destination'))).toThrow(/cascades from the table itself/);
    expect(() => registerTypedTableFold(selfRef('kd_self_b', 'refuse'))).not.toThrow();
    // defineTable registers a table only after the check passes: a refused one is not listed.
    expect(() => defineTable({ ...base, pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'test-only table' }, name: 'kd_child_e', columns: { ts: { type: 'timestamp', ordered: true }, parentId: { type: 'text', nullable: true } },
      indexes: { by_parent: ['parentId', 'id'] }, references: { parentId: { target: 'table:kd_parent_a', onDelete: 'cascade' } } } as never)).toThrow(/keep-destination/);
    expect(registeredTypedTables().some((d) => d.name === 'kd_child_e')).toBe(false);
  });

  it('grade-data T-6: a typed table declares its catalog facts, listed under tables and never in entries', () => {
    const spec = { ...TEST_TABLE_SPEC, name: 't6_catalog', pii: ['kind'], erasure: 'tenant-only' as const };
    try {
      defineTable(spec);
      const cat = buildDataCatalog();
      const t = cat.tables?.find((e) => e.namespace === 'table:t6_catalog');
      expect(t).toMatchObject({ declared: true, owner: 'test', store: 'table', indexed: false });
      expect(t?.declaration).toMatchObject({ tenantKey: 'field', pii: ['kind'], erasure: 'tenant-only', retention: { kind: 'permanent' } });
      expect(cat.entries.some((e) => e.namespace === 'table:t6_catalog')).toBe(false);
      // Different facts under the same table name are refused.
      expect(() => defineTable({ ...spec, pii: [] })).toThrow(/different facts/);
      // A PII field must be a declared column.
      expect(() => defineTable({ ...spec, name: 't6_bad_pii', pii: ['nope'] })).toThrow(/not a declared column/);
      expect(registeredTypedTables().some((d) => d.name === 't6_bad_pii')).toBe(false);
    } finally {
      __undeclareTableForTests('t6_catalog');
    }
  });

  it('registers each table once; a different declaration under the same name is refused', () => {
    defineTable(TEST_TABLE_SPEC);
    defineTable(TEST_TABLE_SPEC); // identical: replaces
    expect(registeredTypedTables().filter((d) => d.name === TEST_TABLE)).toHaveLength(1);
    expect(() => defineTable({ ...TEST_TABLE_SPEC, maxPage: 10 })).toThrow(/different declaration/);
  });

  it('the handle refuses to run before host persistence is bound when no storage is given', async () => {
    __resetHostExtPersistence();
    const t = defineTable(TEST_TABLE_SPEC);
    await expect(t.get('t', 'x')).rejects.toThrow(/not initialized/);
  });
});
