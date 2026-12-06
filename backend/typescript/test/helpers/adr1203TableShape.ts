/**
 * ADR 1203 D2 — what a typed table's declaration says the migrated table must
 * be, and a diff against what a database actually holds. Shared by the gate's
 * parity test (SQLite + pg-mem) and the SEC-6 live leg (real Postgres).
 */
import type Database from 'better-sqlite3';
import type { TableDef, TableDialect } from '../../src/storage/typedTable.js';
import { TABLE_SQL_TYPES } from '../../src/storage/typedTable.js';

export interface TableShape {
  /** column → `TYPE NULL|NOT NULL`, in table order. */
  columns: string[];
  primaryKey: string[];
  /** index name → columns, non-unique secondary indexes only. */
  indexes: Record<string, string[]>;
  /** Unique indexes other than the primary key (must be none, D5). */
  otherUnique: string[];
}

export function expectedShape(def: TableDef, dialect: TableDialect): TableShape {
  return {
    columns: def.columns.map((c) => `${c.column} ${TABLE_SQL_TYPES[c.type][dialect]} ${c.nullable ? 'NULL' : 'NOT NULL'}`),
    primaryKey: ['tenant_id', 'id'],
    indexes: Object.fromEntries(def.indexes.map((ix) => [ix.name, ['tenant_id', ...ix.fields.map((f) => def.columns.find((c) => c.field === f)!.column)]])),
    otherUnique: [],
  };
}

export function sqliteShape(db: Database.Database, table: string): TableShape {
  const cols = db.prepare(`SELECT name, type, "notnull" AS nn, pk FROM pragma_table_info(?) ORDER BY cid`).all(table) as Array<{ name: string; type: string; nn: number; pk: number }>;
  // A primary-key column is NOT NULL here because the DDL says so (SQLite
  // does not imply it for a composite TEXT key).
  const columns = cols.map((c) => `${c.name} ${c.type.toUpperCase()} ${c.nn ? 'NOT NULL' : 'NULL'}`);
  const primaryKey = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  const indexes: Record<string, string[]> = {};
  const otherUnique: string[] = [];
  const list = db.prepare(`SELECT name, "unique" AS u, origin FROM pragma_index_list(?)`).all(table) as Array<{ name: string; u: number; origin: string }>;
  for (const ix of list) {
    if (ix.origin === 'pk') continue;
    const icols = (db.prepare(`SELECT name FROM pragma_index_info(?) ORDER BY seqno`).all(ix.name) as Array<{ name: string }>).map((r) => r.name);
    if (ix.u) otherUnique.push(ix.name);
    else indexes[ix.name] = icols;
  }
  return { columns, primaryKey, indexes, otherUnique };
}

/** pg-mem's own catalog API. Its `information_schema` reports every column
 *  NOT NULL, and it stores BIGINT as `integer`, so the type map below folds
 *  that one alias; the live leg checks BIGINT exactly. */
export interface PgMemTableLike {
  getColumns(): Iterable<{ name: string; type: { primary: string }; nullable: boolean }>;
  listIndices(): Array<{ name: string; expressions: string[]; unique: boolean }>;
  readonly primaryIndex: { name: string; expressions: string[] } | null | undefined;
}

const PGMEM_TYPES: Record<string, string> = { text: 'TEXT', integer: 'BIGINT', bigint: 'BIGINT', bool: 'BOOLEAN', timestamptz: 'TIMESTAMPTZ', jsonb: 'JSONB' };

export function pgMemShape(t: PgMemTableLike): TableShape {
  const columns = [...t.getColumns()].map((c) => `${c.name} ${PGMEM_TYPES[c.type.primary] ?? c.type.primary.toUpperCase()} ${c.nullable ? 'NULL' : 'NOT NULL'}`);
  const pk = t.primaryIndex;
  const indexes: Record<string, string[]> = {};
  const otherUnique: string[] = [];
  for (const ix of t.listIndices()) {
    if (pk && ix.name === pk.name) continue;
    if (ix.unique) otherUnique.push(ix.name);
    else indexes[ix.name] = ix.expressions;
  }
  return { columns, primaryKey: pk ? [...pk.expressions] : [], indexes, otherUnique };
}

/** Real Postgres, through any `query` function. */
export async function postgresShape(query: (sql: string, params: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>, table: string): Promise<TableShape> {
  const PG_TYPES: Record<string, string> = { text: 'TEXT', bigint: 'BIGINT', boolean: 'BOOLEAN', 'timestamp with time zone': 'TIMESTAMPTZ', jsonb: 'JSONB' };
  const cols = await query(
    `SELECT column_name, data_type, is_nullable FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position`, [table]);
  const columns = cols.rows.map((r) => `${String(r.column_name)} ${PG_TYPES[String(r.data_type)] ?? String(r.data_type).toUpperCase()} ${r.is_nullable === 'YES' ? 'NULL' : 'NOT NULL'}`);
  const ix = await query(
    `SELECT i.relname::text AS name, x.indisunique AS u, x.indisprimary AS p,
            array_agg(a.attname::text ORDER BY k.ord) AS cols
       FROM pg_index x
       JOIN pg_class c ON c.oid = x.indrelid
       JOIN pg_class i ON i.oid = x.indexrelid
       JOIN LATERAL unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord) ON true
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
      WHERE c.relname = $1 AND c.relnamespace = current_schema()::regnamespace
      GROUP BY i.relname, x.indisunique, x.indisprimary`, [table]);
  let primaryKey: string[] = [];
  const indexes: Record<string, string[]> = {};
  const otherUnique: string[] = [];
  for (const r of ix.rows) {
    const c = r.cols as string[];
    if (r.p) primaryKey = c;
    else if (r.u) otherUnique.push(String(r.name));
    else indexes[String(r.name)] = c;
  }
  return { columns, primaryKey, indexes, otherUnique };
}

/** Human-readable differences; empty when the table matches its declaration. */
export function diffShape(expected: TableShape, actual: TableShape): string[] {
  const out: string[] = [];
  if (JSON.stringify(expected.columns) !== JSON.stringify(actual.columns)) out.push(`columns: expected ${JSON.stringify(expected.columns)}, got ${JSON.stringify(actual.columns)}`);
  if (JSON.stringify(expected.primaryKey) !== JSON.stringify(actual.primaryKey)) out.push(`primary key: expected ${expected.primaryKey}, got ${actual.primaryKey}`);
  const names = new Set([...Object.keys(expected.indexes), ...Object.keys(actual.indexes)]);
  for (const n of [...names].sort()) {
    if (JSON.stringify(expected.indexes[n]) !== JSON.stringify(actual.indexes[n])) out.push(`index ${n}: expected ${JSON.stringify(expected.indexes[n])}, got ${JSON.stringify(actual.indexes[n])}`);
  }
  if (actual.otherUnique.length > 0) out.push(`unique indexes other than the primary key (ADR 1203 D5): ${actual.otherUnique.join(', ')}`);
  return out;
}
