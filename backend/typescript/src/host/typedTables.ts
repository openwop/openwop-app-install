/**
 * ADR 1203 (typed tables, phase P1 / plan DOC-8) — `defineTable()`.
 *
 * `defineTable` validates a declaration (`storage/typedTable.ts`
 * `compileTableDef`), registers it in the typed-table registry, and returns a
 * typed handle whose verbs reach the database through the ONE `tables` storage
 * port (ADR 1203 D1; `storage/ports.ts`). `TypedTable` is to `tables` what
 * `DurableCollection` is to `kv`. It is the only caller of the `table*`
 * storage methods outside the adapters and tests (the D1 ratchet in
 * `test/adr1203-typed-table-ratchets.test.ts`).
 *
 * It issues NO DDL (D2): the table and its indexes come from a numbered
 * migration in both schemas, held equal to the declaration by
 * `test/adr1203-typed-table-parity.test.ts`. In P13 nothing in production
 * defines a table; the only typed table is a test fixture.
 */
import { randomUUID } from 'node:crypto';
import { compileTableDef, registerTypedTableFold, rowKey, type TableDef, type TableFilter, type TableQuery, type TableRecord, type TableRow, type TableSpec, type TableWhereValue, TypedTableError, assertTableTenant, assertTableId } from '../storage/typedTable.js';
import type { TablesPort } from '../storage/ports.js';
import { hostExtStorage } from './hostExtPersistence.js';
import { retentionDryRunScope } from './retentionPurger.js';
import { declareTable, type CollectionDeclaration, type RetentionClass } from './dataCatalog.js';

/** The adapter-written fields every read row carries. */
export interface TableMeta { version: number; createdAt: string; updatedAt: string }

/** A typed table's row: its tenant and id plus the declared fields. */
export type TypedRow = { tenantId: string; id: string };

/** A row to insert: `id` may be left out, and the handle then generates an
 *  opaque one (a UUID), so two tenants cannot hold the same id by accident
 *  and the fold cannot collide (D5). A caller-chosen id is still validated. */
export type TypedInsertRow<Row extends TypedRow> = Omit<Row, 'id'> & { id?: string };

export interface TypedTableSpec<Row extends TypedRow> extends TableSpec {
  /** ADR 1203 "Data catalog" (grade-data T-6) — the catalog facts every store
   *  declares, as `defineCollection` takes them: the columns that hold personal
   *  data (`[]` when none), how a subject erasure reaches the rows, the eraser
   *  id with `erasure: 'eraser'`, and the retention class. */
  pii: readonly string[];
  erasure: CollectionDeclaration['erasure'];
  eraser?: string;
  retention: RetentionClass;
  /** WF-SHARE-1 parity (D5): runs after a delete that removed a row. May throw;
   *  the delete has happened by then and the error reaches the caller. */
  onDeleted?: (tenantId: string, id: string) => Promise<void>;
  /** Type witness only; never read. */
  readonly __row?: Row;
}

type RowField<Row> = Extract<Exclude<keyof Row, 'tenantId'>, string> | 'id' | 'createdAt' | 'updatedAt';

export interface TypedFilter<Row> {
  where?: Partial<Record<RowField<Row>, TableWhereValue>>;
  range?: { field: RowField<Row>; gte?: string | number; lt?: string | number };
}

export interface TypedQuery<Row> extends TypedFilter<Row> {
  orderBy?: RowField<Row>;
  direction?: 'asc' | 'desc';
  after?: string;
  limit: number;
}

export interface TypedTable<Row extends TypedRow> {
  readonly def: TableDef;
  get(tenantId: string, id: string): Promise<(Row & TableMeta) | null>;
  /** Insert-if-absent: the written row (with its id, generated when the row
   *  had none), or null when the id exists. */
  insert(row: TypedInsertRow<Row>): Promise<(Row & TableMeta) | null>;
  /** Upsert, or a version compare-and-swap (null when the swap lost). */
  put(row: Row, opts?: { expectedVersion?: number }): Promise<(Row & TableMeta) | null>;
  /** True only when a row was deleted; then `onDeleted` runs. */
  delete(tenantId: string, id: string, opts?: { expectedVersion?: number }): Promise<boolean>;
  query(tenantId: string, query: TypedQuery<Row>): Promise<{ rows: Array<Row & TableMeta>; next: string | null }>;
  count(tenantId: string, filter?: TypedFilter<Row>): Promise<number>;
  /** Age out the tenant's rows whose `timeColumn` is strictly before `cutoff`,
   *  in bounded batches. Inside a retention dry run it counts and deletes
   *  nothing (D5). */
  purgeBefore(tenantId: string, cutoff: string, opts?: { batch?: number }): Promise<{ deleted: number }>;
}

interface Registered { def: TableDef; fingerprint: string }

/**
 * grade-data T-8 — a table's `onDeleted` cascade, keyed by table name, not
 * held on one handle. It is a fact about the data ("these rows depend on that
 * row"), so every handle's `delete` fires it. Before this, a second
 * `defineTable` of the same table without the hook (identical declaration,
 * which the registry accepts) gave a handle whose deletes skipped the cascade:
 * the WF-SHARE-1 bug of `DurableCollection`, repeated. A define that passes a
 * hook sets it; one that passes none leaves it as it was.
 */
const TABLE_ON_DELETED = new Map<string, (tenantId: string, id: string) => Promise<void>>();

/** ADR 1203 D5 — every table `defineTable` declared in this process. Each
 *  lifecycle path that walks the collection registry must also walk this one
 *  (the D5 ratchet in `test/adr1203-typed-table-ratchets.test.ts`). */
const TYPED_TABLES = new Map<string, Registered>();

/** The declarations of every typed table defined in this process, in
 *  definition order. A fresh array each call. */
export function registeredTypedTables(): readonly TableDef[] {
  return [...TYPED_TABLES.values()].map((r) => r.def);
}

const DEFAULT_PURGE_BATCH = 500;

function toRow<Row extends TypedRow>(r: TableRecord): Row & TableMeta {
  return r as Row & TableMeta;
}

/**
 * Declare a typed table and get its handle. Throws `table_def_invalid` on a
 * declaration ADR 1203 D2–D5 refuses, and on a second, DIFFERENT declaration
 * of the same table name (re-defining an identical one replaces it, as a test
 * re-import does).
 */
export function defineTable<Row extends TypedRow>(spec: TypedTableSpec<Row>, opts: { storage?: () => TablesPort } = {}): TypedTable<Row> {
  const def = compileTableDef(spec);
  const fingerprint = JSON.stringify(def);
  const prior = TYPED_TABLES.get(def.name);
  if (prior && prior.fingerprint !== fingerprint) {
    throw new TypedTableError('table_def_invalid', `table '${def.name}' is already defined with a different declaration`);
  }
  // ADR 1203 "Data catalog" (T-6) — the table's catalog facts. A PII field must
  // be a declared column, and a second, different set of facts is refused.
  if (!Array.isArray(spec.pii)) throw new TypedTableError('table_def_invalid', `table '${def.name}' declares no pii list (use [] when no column holds personal data)`);
  for (const f of spec.pii) {
    if (!Object.prototype.hasOwnProperty.call(spec.columns, f)) throw new TypedTableError('table_def_invalid', `table '${def.name}' declares PII field '${f}', which is not a declared column`);
  }
  try {
    declareTable(def.name, {
      owner: spec.owner, description: spec.description, tenantKey: 'field', pii: spec.pii, erasure: spec.erasure,
      ...(spec.eraser !== undefined ? { eraser: spec.eraser } : {}), retention: spec.retention,
      ...(def.references.length > 0 ? { references: def.references.map((r) => ({ field: r.field, target: r.target, onDelete: r.onDelete })) } : {}),
    });
  } catch (err) {
    throw new TypedTableError('table_def_invalid', err instanceof Error ? err.message : String(err));
  }
  // The adapters' `reassignTenant` reads the table's fold policy (D5). It may refuse
  // the declaration, so the table enters the registry only after it passes.
  registerTypedTableFold(def);
  TYPED_TABLES.set(def.name, { def, fingerprint });
  const port = opts.storage ?? ((): TablesPort => hostExtStorage());
  if (spec.onDeleted) TABLE_ON_DELETED.set(def.name, spec.onDeleted);

  return {
    def,
    async get(tenantId, id) {
      const r = await port().tableGet(def, tenantId, id);
      return r ? toRow<Row>(r) : null;
    },
    async insert(input) {
      const row = { ...input, id: input.id ?? randomUUID() } as TableRow;
      rowKey(row);
      const r = await port().tableInsert(def, row);
      return r ? toRow<Row>(r) : null;
    },
    async put(row, o) {
      rowKey(row);
      const r = await port().tablePut(def, row, o);
      return r ? toRow<Row>(r) : null;
    },
    async delete(tenantId, id, o) {
      assertTableId(assertTableTenant(tenantId), id);
      const deleted = await port().tableDelete(def, tenantId, id, o);
      const onDeleted = TABLE_ON_DELETED.get(def.name);
      if (deleted && onDeleted) await onDeleted(tenantId, id);
      return deleted;
    },
    async query(tenantId, q) {
      const page = await port().tableQuery(def, tenantId, q as TableQuery);
      return { rows: page.rows.map((r) => toRow<Row>(r)), next: page.next };
    },
    async count(tenantId, filter) {
      return port().tableCount(def, tenantId, filter as TableFilter | undefined);
    },
    async purgeBefore(tenantId, cutoff, o) {
      assertTableTenant(tenantId);
      if (def.timeColumn === undefined) throw new TypedTableError('table_query_invalid', `table '${def.name}' declares no timeColumn`);
      const dry = retentionDryRunScope();
      if (dry) {
        dry.matched += await port().tableCount(def, tenantId, { range: { field: def.timeColumn, lt: cutoff } });
        return { deleted: 0 };
      }
      const batch = o?.batch ?? DEFAULT_PURGE_BATCH;
      let deleted = 0;
      for (;;) {
        const n = await port().tablePurgeBefore(def, tenantId, cutoff, { limit: batch });
        deleted += n;
        if (n < batch) return { deleted };
      }
    },
  };
}
