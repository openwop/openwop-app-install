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
import { compileTableDef, type TableSpec } from '../src/storage/typedTable.js';
import { defineTable, registeredTypedTables } from '../src/host/typedTables.js';
import { __resetHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { TEST_NOTE_DDL, TEST_TABLE, TEST_TABLE_DDL, TEST_TABLE_SPEC, typedTableContract } from './helpers/adr1203TypedTableFixture.js';

const dir = mkdtempSync(join(tmpdir(), 'adr1203-'));
const storages: Record<'sqlite' | 'pg-mem', Storage | null> = { sqlite: null, 'pg-mem': null };

beforeAll(async () => {
  // The fixture DDL runs BEFORE the adapter opens, as a migration would: the
  // adapters cache their `tenant_id` table list on first use.
  const file = join(dir, 'typed.db');
  const raw = new Database(file);
  for (const sql of [...TEST_TABLE_DDL.sqlite, ...TEST_NOTE_DDL.sqlite]) raw.exec(sql);
  raw.close();
  storages.sqlite = openSqliteStorage(file);
  for (const sql of [...TEST_TABLE_DDL.postgres, ...TEST_NOTE_DDL.postgres]) pgMemDb.public.none(sql);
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
