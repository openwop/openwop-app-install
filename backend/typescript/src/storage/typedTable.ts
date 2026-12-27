/**
 * ADR 1203 (typed tables, phase P1 / plan DOC-8) — the declaration and the SQL
 * planner both storage adapters share.
 *
 * A typed table is reached through ONE storage port, `tables` (ADR 1203 D1,
 * `storage/ports.ts`), whose methods take the frozen {@link TableDef} that
 * `defineTable` (`host/typedTables.ts`) returns. This module holds everything
 * the two adapters must agree on, so they cannot drift:
 *
 * - {@link compileTableDef}: the declaration rules of D2–D5 (identifiers,
 *   required columns, the portable column vocabulary, indexes, no unique index
 *   but the primary key, no tenant copy inside a `json` column);
 * - the closed-world query of D4 and its index rule ({@link planQuery});
 * - value encoding and decoding per dialect (D3), and the keyset cursor.
 *
 * Every identifier in generated SQL comes from the compiled declaration, is
 * checked against `^[a-z][a-z0-9_]{0,62}$` and is quoted. Every value is a bound
 * parameter. A caller cannot pass SQL text, an identifier, or an operator the
 * declaration did not name.
 *
 * DDL is NOT generated here (D2): a typed table is created by an ordinary
 * numbered migration in both schemas, and a parity test holds the declaration
 * equal to what the migration created.
 */
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { jsonbStringify } from './jsonbSafe.js';

export type TableColumnType = 'text' | 'int' | 'bool' | 'timestamp' | 'json';
export type TableDialect = 'postgres' | 'sqlite';
/** What the tenant fold does when a source row's id already exists under the
 *  destination tenant (ADR 1203 D5, the 2026-12-01 correction):
 *  - `refuse` (the default) — the fold throws `table_fold_conflict` and rolls
 *    back; nothing moves and nothing is deleted;
 *  - `keep-destination` — the destination's row is kept, the source's row is
 *    deleted, and the fold counts it in `foldCollisions[<table>]`. A table
 *    must declare this; it is never the silent default. */
export type TableFoldConflict = 'refuse' | 'keep-destination';

/** A JSON Schema fragment, as far as the declaration check reads it. */
export interface TableJsonSchema {
  type?: string | readonly string[];
  properties?: Readonly<Record<string, unknown>>;
  additionalProperties?: boolean | TableJsonSchema;
  [k: string]: unknown;
}

/** One declared column, keyed by its row field name (camelCase). */
export interface TableColumnSpec {
  type: TableColumnType;
  /** Default false: the column is `NOT NULL`. */
  nullable?: boolean;
  /** May carry a range and an order (D4). `timestamp` or `int` only, and
   *  NOT NULL: keyset paging compares the column, and a NULL compares as
   *  unknown, so a page boundary on a NULL would end the walk early. */
  ordered?: boolean;
  /** Required for a `json` column (D3): what the value may hold. Every write
   *  is checked against it (draft 2020-12), and refused on a mismatch. */
  schema?: TableJsonSchema;
}

export interface TableSpec {
  /** The SQL table name. */
  name: string;
  /** Owning feature (the ADR 1182 catalog declaration). */
  owner: string;
  description: string;
  /** Declared columns, keyed by row field. The required columns (`tenantId`,
   *  `id`, `version`, `createdAt`, `updatedAt`) are added and may not appear. */
  columns: Readonly<Record<string, TableColumnSpec>>;
  /** Secondary indexes: name → row fields. `tenant_id` leads every index
   *  implicitly; each must end in `id` (keyset paging, D4 / review L8). All are
   *  non-unique: no uniqueness but the primary key (D5, the fold). */
  indexes?: Readonly<Record<string, readonly string[]>>;
  /** The time column `purgeBefore` ages out on: an ordered `timestamp` that
   *  leads some index. */
  timeColumn?: string;
  /** The org column the org-delete guard counts on (D5): a `text` column. */
  orgColumn?: string;
  /** Page cap for `query`. Default and maximum 500. */
  maxPage?: number;
  /** During a DOC-9 move: the `host_ext_kv` namespace this table replaces. */
  supersedes?: string;
  /** The tenant fold's answer to an id that exists under both tenants (D5).
   *  Default `refuse`. */
  foldConflict?: TableFoldConflict;
  /** ADR 1222 D6 (REF-6) — what a declared text column points at, keyed by row
   *  field. A reference to another typed table (`table:<name>`) whose
   *  `onDelete` is not `keep` gets a database foreign key; see
   *  {@link tableForeignKeys}. Every other reference stays catalog-only. */
  references?: Readonly<Record<string, TableReferenceSpec>>;
}

/** What a delete of the referenced row does to this row (the ADR 1169 verbs). */
export type TableReferenceOnDelete = 'cascade' | 'unlink' | 'refuse' | 'keep';

export interface TableReferenceSpec {
  /** `table:<name>` for another typed table, else a catalog namespace (`crm:contact`, `run`, …). */
  target: string;
  onDelete: TableReferenceOnDelete;
}

export interface TableReferenceDef {
  readonly field: string;
  readonly column: string;
  readonly target: string;
  readonly onDelete: TableReferenceOnDelete;
}

/** ADR 1222 D6 — a foreign key a declaration implies: composite on the tenant,
 *  so a cross-tenant reference cannot exist, and deferred, so the tenant fold
 *  can move parent and child in one transaction in any order. */
export interface TableForeignKeyDef {
  /** `<table>_<column>_fk`. */
  readonly name: string;
  readonly columns: readonly ['tenant_id', string];
  readonly refTable: string;
  readonly refColumns: readonly ['tenant_id', 'id'];
  /** `cascade` → CASCADE; `refuse` and `unlink` → NO ACTION (for `unlink` the
   *  delete engine clears the column first, and the key proves it did). */
  readonly onDelete: 'CASCADE' | 'NO ACTION';
}

export interface TableColumnDef {
  readonly field: string;
  readonly column: string;
  readonly type: TableColumnType;
  readonly nullable: boolean;
  readonly ordered: boolean;
  /** One of the five required columns. */
  readonly required: boolean;
  /** A `json` column's declared schema (D3), checked on every write. */
  readonly schema?: TableJsonSchema;
}

export interface TableIndexDef {
  readonly name: string;
  /** Row fields after the implicit leading `tenant_id`. */
  readonly fields: readonly string[];
}

/** The frozen, validated declaration every `table*` storage method takes. */
export interface TableDef {
  readonly name: string;
  readonly owner: string;
  readonly description: string;
  readonly columns: readonly TableColumnDef[];
  readonly indexes: readonly TableIndexDef[];
  readonly timeColumn?: string;
  readonly orgColumn?: string;
  readonly maxPage: number;
  readonly supersedes?: string;
  readonly foldConflict: TableFoldConflict;
  /** ADR 1222 D6 — declared references, in field order. */
  readonly references: readonly TableReferenceDef[];
}

/** A row as written: the tenant and id plus the declared fields. */
export type TableRow = { tenantId: string; id: string } & Record<string, unknown>;
/** A row as read: adds the adapter-written `version`, `createdAt`, `updatedAt`. */
export type TableRecord = TableRow & { version: number; createdAt: string; updatedAt: string };

export type TableWhereValue = string | number | boolean;

/** Equality on declared columns, plus at most one range on an ordered column. */
export interface TableFilter {
  where?: Readonly<Record<string, TableWhereValue>>;
  range?: { field: string; gte?: string | number; lt?: string | number };
}

export interface TableQuery extends TableFilter {
  /** The ordered column the range is on, or `id`. Default: the range's field,
   *  else `id`. */
  orderBy?: string;
  direction?: 'asc' | 'desc';
  /** The opaque cursor a previous page returned. */
  after?: string;
  /** Required, 1..`def.maxPage`. */
  limit: number;
}

export interface TablePage {
  rows: TableRecord[];
  /** Pass as `after` for the next page; null on the last page. */
  next: string | null;
}

export type TypedTableErrorCode =
  | 'table_def_invalid'
  | 'table_tenant_invalid'
  | 'table_row_invalid'
  | 'table_query_invalid'
  | 'table_query_unindexed'
  | 'table_fold_conflict'
  /** ADR 1222 D6 — a write or delete a typed-table foreign key refused: the
   *  referenced row is missing in this tenant, or rows still point at it. */
  | 'table_reference_violated';

export class TypedTableError extends Error {
  constructor(public readonly code: TypedTableErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'TypedTableError';
  }
}

export const TABLE_IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/;
const FIELD_RE = /^[a-z][A-Za-z0-9]{0,62}$/;
export const TABLE_MAX_PAGE = 500;

/** The five required columns, in table order (D3). */
const REQUIRED_COLUMNS: readonly TableColumnDef[] = Object.freeze<TableColumnDef[]>([
  { field: 'tenantId', column: 'tenant_id', type: 'text', nullable: false, ordered: false, required: true },
  { field: 'id', column: 'id', type: 'text', nullable: false, ordered: false, required: true },
  { field: 'version', column: 'version', type: 'int', nullable: false, ordered: false, required: true },
  { field: 'createdAt', column: 'created_at', type: 'timestamp', nullable: false, ordered: true, required: true },
  { field: 'updatedAt', column: 'updated_at', type: 'timestamp', nullable: false, ordered: true, required: true },
]);

/** Portable type → SQL type, per dialect (D3). */
export const TABLE_SQL_TYPES: Readonly<Record<TableColumnType, Readonly<Record<TableDialect, string>>>> = Object.freeze({
  text: { postgres: 'TEXT', sqlite: 'TEXT' },
  int: { postgres: 'BIGINT', sqlite: 'INTEGER' },
  bool: { postgres: 'BOOLEAN', sqlite: 'INTEGER' },
  timestamp: { postgres: 'TIMESTAMPTZ', sqlite: 'TEXT' },
  json: { postgres: 'JSONB', sqlite: 'TEXT' },
});

const TENANT_KEYS_IN_JSON = ['tenantId', 'orgId'] as const;
const FOLD_CONFLICTS: readonly TableFoldConflict[] = ['refuse', 'keep-destination'];

/** The JSON Schema checker of `json` columns (D3). One instance; each column's
 *  validator is compiled once, by {@link compileTableDef}. */
const ajv = new Ajv2020({ allErrors: false, strict: false });
addFormats(ajv);
const JSON_VALIDATORS = new WeakMap<TableColumnDef, ValidateFunction>();

function compileJsonSchema(c: TableColumnDef, schema: TableJsonSchema, where: string): ValidateFunction {
  let check: ValidateFunction;
  try {
    check = ajv.compile(schema);
  } catch (err) {
    fail('table_def_invalid', `${where}: json column '${c.field}' schema does not compile: ${err instanceof Error ? err.message : String(err)}`);
  }
  JSON_VALIDATORS.set(c, check);
  return check;
}

function fail(code: TypedTableErrorCode, message: string): never {
  throw new TypedTableError(code, message);
}

/** camelCase field → snake_case column. */
export function fieldToColumn(field: string): string {
  return field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

/** Whether a JSON Schema can admit an object carrying `key` (D3): a non-object
 *  schema cannot; an object schema can unless it closes its properties
 *  (`additionalProperties: false`) without declaring `key`. */
function schemaAdmitsKey(schema: TableJsonSchema, key: string): boolean {
  const types = schema.type === undefined ? null : Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types !== null && !types.includes('object')) return false;
  if (schema.properties && Object.prototype.hasOwnProperty.call(schema.properties, key)) return true;
  return schema.additionalProperties !== false;
}

/** Validate a declaration and freeze it (D2–D5). Throws `table_def_invalid`. */
export function compileTableDef(spec: TableSpec): TableDef {
  const where = `table '${String(spec?.name)}'`;
  if (typeof spec.name !== 'string' || !TABLE_IDENT_RE.test(spec.name)) fail('table_def_invalid', `${where}: name must match ${TABLE_IDENT_RE}`);
  // `<name>_version_seq` must itself fit Postgres's 63-byte identifier.
  if (spec.name.length > 63 - '_version_seq'.length) fail('table_def_invalid', `${where}: name is too long for its version sequence`);
  if (typeof spec.owner !== 'string' || spec.owner.length === 0) fail('table_def_invalid', `${where}: owner is required`);
  if (typeof spec.description !== 'string' || spec.description.length === 0) fail('table_def_invalid', `${where}: description is required`);

  const columns: TableColumnDef[] = [...REQUIRED_COLUMNS];
  const seenColumns = new Set(columns.map((c) => c.column));
  for (const [field, col] of Object.entries(spec.columns ?? {})) {
    if (REQUIRED_COLUMNS.some((r) => r.field === field)) fail('table_def_invalid', `${where}: '${field}' is a required column and cannot be declared`);
    if (!FIELD_RE.test(field)) fail('table_def_invalid', `${where}: field '${field}' must be camelCase ASCII`);
    const column = fieldToColumn(field);
    if (!TABLE_IDENT_RE.test(column)) fail('table_def_invalid', `${where}: column '${column}' must match ${TABLE_IDENT_RE}`);
    if (seenColumns.has(column)) fail('table_def_invalid', `${where}: column '${column}' declared twice`);
    if (!(col.type in TABLE_SQL_TYPES)) fail('table_def_invalid', `${where}: '${field}' has unknown type '${String(col.type)}'`);
    const ordered = col.ordered === true;
    if (ordered && col.type !== 'timestamp' && col.type !== 'int') fail('table_def_invalid', `${where}: '${field}' is ordered, so it must be timestamp or int`);
    // Keyset paging compares `(column, id)`; a NULL compares as unknown, so a
    // cursor on a NULL would silently end the walk (D4).
    if (ordered && col.nullable === true) fail('table_def_invalid', `${where}: '${field}' is ordered, so it must be NOT NULL (keyset paging cannot step past a NULL)`);
    if (col.type === 'json') {
      if (!col.schema || typeof col.schema !== 'object') fail('table_def_invalid', `${where}: json column '${field}' needs a schema`);
      for (const key of TENANT_KEYS_IN_JSON) {
        if (schemaAdmitsKey(col.schema, key)) {
          fail('table_def_invalid', `${where}: json column '${field}' admits a '${key}' key; the tenant and org live only in their columns (ADR 1203 D3)`);
        }
      }
    }
    seenColumns.add(column);
    const def: TableColumnDef = Object.freeze({
      field, column, type: col.type, nullable: col.nullable === true, ordered, required: false,
      ...(col.type === 'json' && col.schema ? { schema: col.schema } : {}),
    });
    if (def.schema) compileJsonSchema(def, def.schema, where);
    columns.push(def);
  }
  const byField = new Map(columns.map((c) => [c.field, c]));

  const indexes: TableIndexDef[] = [];
  const indexNames = new Set<string>();
  for (const [name, fields] of Object.entries(spec.indexes ?? {})) {
    if (!TABLE_IDENT_RE.test(name)) fail('table_def_invalid', `${where}: index name '${name}' must match ${TABLE_IDENT_RE}`);
    if (indexNames.has(name)) fail('table_def_invalid', `${where}: index '${name}' declared twice`);
    const list = [...fields];
    if (list.length < 2) fail('table_def_invalid', `${where}: index '${name}' needs at least one column before 'id' (the primary key already serves id alone)`);
    if (list[list.length - 1] !== 'id') fail('table_def_invalid', `${where}: index '${name}' must end in 'id' (keyset paging)`);
    if (new Set(list).size !== list.length) fail('table_def_invalid', `${where}: index '${name}' repeats a column`);
    for (const f of list) {
      const c = byField.get(f);
      if (!c) fail('table_def_invalid', `${where}: index '${name}' names unknown field '${f}'`);
      if (c.field === 'tenantId') fail('table_def_invalid', `${where}: index '${name}' names tenantId; it leads every index implicitly`);
      if (c.type === 'json') fail('table_def_invalid', `${where}: index '${name}' names json column '${f}'`);
    }
    indexNames.add(name);
    indexes.push(Object.freeze({ name, fields: Object.freeze(list) }));
  }
  // D5: uniqueness beyond (tenant_id, id) would make the tenant fold abort.
  const unique = (spec as { unique?: unknown }).unique;
  if (unique !== undefined) fail('table_def_invalid', `${where}: no unique index but the primary key (ADR 1203 D5, the tenant fold)`);

  if (spec.timeColumn !== undefined) {
    const c = byField.get(spec.timeColumn);
    if (!c || c.type !== 'timestamp' || !c.ordered || c.nullable) fail('table_def_invalid', `${where}: timeColumn '${spec.timeColumn}' must be a NOT NULL ordered timestamp`);
    if (!indexes.some((i) => i.fields[0] === spec.timeColumn)) fail('table_def_invalid', `${where}: timeColumn '${spec.timeColumn}' must lead an index`);
  }
  if (spec.orgColumn !== undefined) {
    const c = byField.get(spec.orgColumn);
    if (!c || c.type !== 'text' || c.required) fail('table_def_invalid', `${where}: orgColumn '${spec.orgColumn}' must be a declared text column`);
  }
  const maxPage = spec.maxPage ?? TABLE_MAX_PAGE;
  if (!Number.isInteger(maxPage) || maxPage < 1 || maxPage > TABLE_MAX_PAGE) fail('table_def_invalid', `${where}: maxPage must be 1..${TABLE_MAX_PAGE}`);
  const foldConflict = spec.foldConflict ?? 'refuse';
  if (!FOLD_CONFLICTS.includes(foldConflict)) fail('table_def_invalid', `${where}: foldConflict must be one of ${FOLD_CONFLICTS.join(', ')}`);

  // ADR 1222 D6 — references.
  const references: TableReferenceDef[] = [];
  for (const [field, r] of Object.entries(spec.references ?? {})) {
    const c = byField.get(field);
    if (!c || c.required) fail('table_def_invalid', `${where}: reference '${field}' names no declared column`);
    if (c.type !== 'text') fail('table_def_invalid', `${where}: reference '${field}' must be a text column`);
    if (!r || !REFERENCE_ON_DELETE.includes(r.onDelete)) fail('table_def_invalid', `${where}: reference '${field}' onDelete must be one of ${REFERENCE_ON_DELETE.join(', ')}`);
    if (typeof r.target !== 'string' || r.target.length === 0) fail('table_def_invalid', `${where}: reference '${field}' needs a target`);
    if (r.onDelete === 'unlink' && !c.nullable) fail('table_def_invalid', `${where}: reference '${field}' is unlink, so its column must be nullable`);
    if (r.target.startsWith(TABLE_TARGET_PREFIX)) {
      const refTable = r.target.slice(TABLE_TARGET_PREFIX.length);
      if (!TABLE_IDENT_RE.test(refTable)) fail('table_def_invalid', `${where}: reference '${field}' target '${r.target}' is not a table name`);
      if (r.onDelete !== 'keep') {
        if (`${spec.name}_${c.column}_fk`.length > 63) fail('table_def_invalid', `${where}: reference '${field}': foreign key name '${spec.name}_${c.column}_fk' is longer than 63 bytes`);
        // A cascade or a NO ACTION check reads the child by this column: without
        // an index it scans the child table on every parent delete.
        if (!indexes.some((i) => i.fields[0] === field)) fail('table_def_invalid', `${where}: reference '${field}' has a foreign key, so it must lead an index`);
      }
    }
    references.push(Object.freeze({ field, column: c.column, target: r.target, onDelete: r.onDelete }));
  }

  return Object.freeze({
    name: spec.name,
    owner: spec.owner,
    description: spec.description,
    columns: Object.freeze(columns),
    indexes: Object.freeze(indexes),
    ...(spec.timeColumn !== undefined ? { timeColumn: spec.timeColumn } : {}),
    ...(spec.orgColumn !== undefined ? { orgColumn: spec.orgColumn } : {}),
    maxPage,
    ...(spec.supersedes !== undefined ? { supersedes: spec.supersedes } : {}),
    foldConflict,
    references: Object.freeze(references),
  });
}

const TABLE_TARGET_PREFIX = 'table:';
const REFERENCE_ON_DELETE: readonly TableReferenceOnDelete[] = ['cascade', 'unlink', 'refuse', 'keep'];

/**
 * ADR 1222 D6 — the foreign keys a declaration implies: one per reference to
 * another typed table whose `onDelete` is not `keep`. A reference to a
 * `host_ext_kv` collection, to `run`, or to `wfreg` has none: it stays a catalog
 * reference. The table's creating migration writes exactly these, in both
 * schemas, `DEFERRABLE INITIALLY DEFERRED`; the parity test holds them equal.
 */
export function tableForeignKeys(def: TableDef): TableForeignKeyDef[] {
  return def.references
    .filter((r) => r.target.startsWith(TABLE_TARGET_PREFIX) && r.onDelete !== 'keep')
    .map((r) => Object.freeze({
      name: `${def.name}_${r.column}_fk`,
      columns: Object.freeze(['tenant_id', r.column]) as readonly ['tenant_id', string],
      refTable: r.target.slice(TABLE_TARGET_PREFIX.length),
      refColumns: Object.freeze(['tenant_id', 'id']) as readonly ['tenant_id', 'id'],
      onDelete: r.onDelete === 'cascade' ? 'CASCADE' as const : 'NO ACTION' as const,
    }));
}

/** Every foreign-key name a defined typed table declared (`defineTable` →
 *  {@link registerTypedTableFold}). A Postgres 23503 on one of these is mapped. */
const TYPED_TABLE_FKS = new Set<string>();

/**
 * ADR 1222 D6 — a foreign-key refusal from a typed-table statement, as the
 * typed error; null for anything else. Postgres names the constraint (23503);
 * SQLite does not (`SQLITE_CONSTRAINT_FOREIGNKEY`), but only typed-table
 * statements reach this, so a foreign-key failure there is a typed table's.
 * The message names the table, never a tenant or an id.
 */
export function typedTableReferenceError(err: unknown, table: string): TypedTableError | null {
  if (typeof err !== 'object' || err === null) return null;
  const e = err as { code?: unknown; constraint?: unknown };
  const pg = e.code === '23503' && typeof e.constraint === 'string' && TYPED_TABLE_FKS.has(e.constraint);
  const lite = e.code === 'SQLITE_CONSTRAINT_FOREIGNKEY';
  if (!pg && !lite) return null;
  return new TypedTableError('table_reference_violated',
    `table '${table}': a foreign key refused the statement${pg ? ` (${String(e.constraint)})` : ''}: the referenced row is missing in this tenant, or rows still point at the row being deleted (ADR 1222 D6)`);
}

// ── identifiers ─────────────────────────────────────────────────────────────

/** A declaration identifier, re-checked and quoted (defence in depth: a
 *  `TableDef` built by hand, not by `compileTableDef`, still cannot inject). */
export function qi(name: string): string {
  if (!TABLE_IDENT_RE.test(name)) fail('table_def_invalid', `identifier '${name}' must match ${TABLE_IDENT_RE}`);
  return `"${name}"`;
}

function columnOf(def: TableDef, field: string): TableColumnDef {
  const c = def.columns.find((x) => x.field === field);
  if (!c) fail('table_query_invalid', `table '${def.name}' has no field '${field}'`);
  return c;
}

/** The Postgres sequence that issues a table's versions (D6). */
export function tableVersionSeq(def: TableDef): string {
  return `${def.name}_version_seq`;
}

// ── tenant and values ───────────────────────────────────────────────────────

/** D5: an empty or non-keyable tenant is refused (the `keyableTenant` rule). */
export function assertTableTenant(tenantId: unknown): string {
  if (typeof tenantId !== 'string' || tenantId.length === 0 || tenantId.includes('::')) {
    fail('table_tenant_invalid', 'tenantId must be a non-empty string without "::"');
  }
  return tenantId;
}

/** The longest id a typed table accepts (D3). */
export const TABLE_MAX_ID_LENGTH = 256;
// eslint-disable-next-line no-control-regex
const ID_CONTROL_RE = /[\u0000-\u001f\u007f]/;

export function assertTableId(tenantId: string, id: unknown): string {
  if (typeof id !== 'string' || id.length === 0) fail('table_row_invalid', 'id must be a non-empty string');
  if (id.length > TABLE_MAX_ID_LENGTH) fail('table_row_invalid', `id must be at most ${TABLE_MAX_ID_LENGTH} characters`);
  if (ID_CONTROL_RE.test(id)) fail('table_row_invalid', 'id must not contain a control character');
  // D3 / review M4: the fold rewrites tenant_id only, so an id naming its tenant
  // would keep naming the old one. `::` is the tenant-key separator: an id
  // carrying it names SOME tenant, maybe not this one (a row folded from it).
  if (id.startsWith(`${tenantId}:`) || id.includes('::')) fail('table_row_invalid', 'id must not embed a tenant (ADR 1203 D3)');
  return id;
}

function normTimestamp(v: unknown, what: string): string {
  if (typeof v !== 'string' && !(v instanceof Date)) fail('table_row_invalid', `${what} must be an ISO-8601 string`);
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) fail('table_row_invalid', `${what} is not a valid timestamp`);
  return d.toISOString();
}

/** A value as bound for a column (D3). `null` only for a nullable column. */
export function encodeValue(dialect: TableDialect, c: TableColumnDef, v: unknown, what = `'${c.field}'`): unknown {
  if (v === undefined || v === null) {
    if (!c.nullable) fail('table_row_invalid', `${what} is required`);
    return null;
  }
  switch (c.type) {
    case 'text':
      if (typeof v !== 'string') fail('table_row_invalid', `${what} must be a string`);
      if (v.includes('\u0000')) fail('table_row_invalid', `${what} must not contain NUL`);
      return v;
    case 'int':
      if (typeof v !== 'number' || !Number.isSafeInteger(v)) fail('table_row_invalid', `${what} must be an integer within ±(2^53 − 1)`);
      return v;
    case 'bool':
      if (typeof v !== 'boolean') fail('table_row_invalid', `${what} must be a boolean`);
      return dialect === 'sqlite' ? (v ? 1 : 0) : v;
    case 'timestamp':
      return normTimestamp(v, what);
    case 'json':
      return encodeJson(c, v, what);
  }
}

/** The first `tenantId` / `orgId` key at any depth of a JSON value, as a JSON
 *  pointer, or null. */
function tenantKeyPath(v: unknown, path: string): string | null {
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const p = tenantKeyPath(v[i], `${path}/${i}`);
      if (p !== null) return p;
    }
    return null;
  }
  if (v === null || typeof v !== 'object') return null;
  for (const [k, child] of Object.entries(v)) {
    if ((TENANT_KEYS_IN_JSON as readonly string[]).includes(k)) return `${path}/${k}`;
    const p = tenantKeyPath(child, `${path}/${k}`);
    if (p !== null) return p;
  }
  return null;
}

/** D3: a `json` value is checked as a later read will see it (after the
 *  `jsonbSafe` rewrite), against the column's declared schema, and refused if
 *  it carries a tenant or org key at ANY depth (the fold rewrites the column,
 *  never a copy inside content). Errors name the path and keyword, never the
 *  value. */
function encodeJson(c: TableColumnDef, v: unknown, what: string): string {
  let text: string;
  try {
    text = jsonbStringify(v);
  } catch (err) {
    fail('table_row_invalid', `${what} is not JSON-serialisable: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (text === undefined) fail('table_row_invalid', `${what} is not JSON-serialisable`);
  const seen: unknown = JSON.parse(text);
  const tenantPath = tenantKeyPath(seen, '');
  if (tenantPath !== null) fail('table_row_invalid', `${what} carries a tenant key at '${tenantPath}'; the tenant and org live only in their columns (ADR 1203 D3)`);
  if (c.schema) {
    const check = JSON_VALIDATORS.get(c) ?? compileJsonSchema(c, c.schema, `table column '${c.field}'`);
    if (!check(seen)) {
      const e = check.errors?.[0];
      fail('table_row_invalid', `${what} does not match its declared schema at '${e?.instancePath || '/'}' (${e?.keyword ?? 'schema'}) (ADR 1203 D3)`);
    }
  }
  return text;
}

/** A value as read back, the same on both dialects (D3). A `json` column is
 *  TEXT on SQLite (parse it) and JSONB on Postgres, which node-pg has already
 *  parsed: parsing again would throw on the string `"abc"` and turn the string
 *  `"123"` into a number. */
export function decodeValue(dialect: TableDialect, c: TableColumnDef, v: unknown): unknown {
  if (v === null || v === undefined) return null;
  switch (c.type) {
    case 'text':
      return String(v);
    case 'int':
      return typeof v === 'number' ? v : Number(v);
    case 'bool':
      return v === true || v === 1 || v === '1' || v === 't' || v === 'true';
    case 'timestamp':
      return normTimestamp(v, `'${c.field}'`);
    case 'json':
      return dialect === 'sqlite' && typeof v === 'string' ? JSON.parse(v) : v;
  }
}

export function decodeRecord(dialect: TableDialect, def: TableDef, raw: Record<string, unknown>): TableRecord {
  const out: Record<string, unknown> = {};
  for (const c of def.columns) out[c.field] = decodeValue(dialect, c, raw[c.column]);
  return out as TableRecord;
}

/** The declared (non-required) fields of a row, validated and encoded, in
 *  table order. Refuses a field the declaration does not name. */
export function encodeRowFields(dialect: TableDialect, def: TableDef, row: TableRow): Array<{ c: TableColumnDef; v: unknown }> {
  const known = new Set(def.columns.map((c) => c.field));
  for (const k of Object.keys(row)) {
    if (!known.has(k)) fail('table_row_invalid', `table '${def.name}' has no field '${k}'`);
  }
  return def.columns.filter((c) => !c.required).map((c) => ({ c, v: encodeValue(dialect, c, row[c.field]) }));
}

// ── parameters ──────────────────────────────────────────────────────────────

/** Accumulates bound parameters; `p` returns the placeholder (`$n` with a cast
 *  on Postgres, `?` on SQLite). */
export class TableParams {
  readonly values: unknown[] = [];
  constructor(private readonly dialect: TableDialect) {}
  p(v: unknown, type?: TableColumnType): string {
    this.values.push(v);
    if (this.dialect === 'sqlite') return '?';
    const n = `$${this.values.length}`;
    if (type === 'timestamp') return `${n}::timestamptz`;
    if (type === 'json') return `${n}::jsonb`;
    if (type === 'int') return `${n}::bigint`;
    if (type === 'bool') return `${n}::boolean`;
    return `${n}::text`;
  }
}

export function selectList(def: TableDef): string {
  return def.columns.map((c) => qi(c.column)).join(', ');
}

// ── the closed-world query (D4) ─────────────────────────────────────────────

interface FilterPlan {
  whereFields: string[];
  rangeField?: string;
}

function checkFilter(def: TableDef, filter: TableFilter | undefined): FilterPlan {
  const whereFields: string[] = [];
  for (const [field, value] of Object.entries(filter?.where ?? {})) {
    const c = columnOf(def, field);
    if (c.field === 'tenantId') fail('table_query_invalid', 'tenantId is the method argument, not a where field');
    if (c.type === 'json') fail('table_query_invalid', `cannot filter on json column '${field}'`);
    if (value === null || value === undefined) fail('table_query_invalid', `where '${field}' needs a value`);
    whereFields.push(field);
  }
  const range = filter?.range;
  if (range === undefined) return { whereFields };
  const rc = columnOf(def, range.field);
  if (!rc.ordered) fail('table_query_invalid', `range field '${range.field}' is not declared ordered`);
  if (whereFields.includes(range.field)) fail('table_query_invalid', `'${range.field}' is both a where and a range field`);
  if (range.gte === undefined && range.lt === undefined) fail('table_query_invalid', 'a range needs gte or lt');
  return { whereFields, rangeField: range.field };
}

/** The declared index that serves a shape, or a `table_query_unindexed` throw.
 *  `tail` is what must follow the where columns: e.g. `[orderBy, 'id']`. */
function requireServingIndex(def: TableDef, whereFields: readonly string[], tail: readonly string[], shape: string): void {
  // The primary key (tenant_id, id) serves "no where, then id".
  if (whereFields.length === 0 && (tail.length === 0 || (tail.length === 1 && tail[0] === 'id'))) return;
  const w = new Set(whereFields);
  const served = def.indexes.some((ix) => {
    if (ix.fields.length < w.size + tail.length) return false;
    for (let i = 0; i < w.size; i++) if (!w.has(ix.fields[i]!)) return false;
    for (let j = 0; j < tail.length; j++) if (ix.fields[w.size + j] !== tail[j]) return false;
    return true;
  });
  if (!served) {
    fail('table_query_unindexed', `table '${def.name}': no declared index serves ${shape} (ADR 1203 D4: the where columns, then the range/order column, must lead an index after tenant_id)`);
  }
}

function appendFilter(def: TableDef, prm: TableParams, tenantId: string, filter: TableFilter | undefined, dialect: TableDialect): string[] {
  const clauses = [`${qi('tenant_id')} = ${prm.p(tenantId, 'text')}`];
  for (const [field, value] of Object.entries(filter?.where ?? {})) {
    const c = columnOf(def, field);
    clauses.push(`${qi(c.column)} = ${prm.p(encodeValue(dialect, c, value, `where '${field}'`), c.type)}`);
  }
  const range = filter?.range;
  if (range) {
    const c = columnOf(def, range.field);
    if (range.gte !== undefined) clauses.push(`${qi(c.column)} >= ${prm.p(encodeValue(dialect, c, range.gte, `range gte`), c.type)}`);
    if (range.lt !== undefined) clauses.push(`${qi(c.column)} < ${prm.p(encodeValue(dialect, c, range.lt, `range lt`), c.type)}`);
  }
  return clauses;
}

/** `tableCount`'s statement (the same index rule as a query, with no order). */
export function planCount(dialect: TableDialect, def: TableDef, tenantId: string, filter?: TableFilter): { sql: string; params: unknown[] } {
  assertTableTenant(tenantId);
  const fp = checkFilter(def, filter);
  requireServingIndex(def, fp.whereFields, fp.rangeField ? [fp.rangeField] : [], 'this count');
  const prm = new TableParams(dialect);
  const clauses = appendFilter(def, prm, tenantId, filter, dialect);
  return { sql: `SELECT COUNT(*) AS n FROM ${qi(def.name)} WHERE ${clauses.join(' AND ')}`, params: prm.values };
}

interface Cursor { o: string; v: unknown; id: string }

function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify([c.o, c.v, c.id]), 'utf8').toString('base64url');
}

function decodeCursor(s: string, orderBy: string): Cursor {
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')); } catch { fail('table_query_invalid', 'after is not a cursor this table issued'); }
  if (!Array.isArray(parsed) || parsed.length !== 3 || typeof parsed[0] !== 'string' || typeof parsed[2] !== 'string') {
    fail('table_query_invalid', 'after is not a cursor this table issued');
  }
  if (parsed[0] !== orderBy) fail('table_query_invalid', `after was issued for orderBy '${parsed[0]}', not '${orderBy}'`);
  return { o: parsed[0], v: parsed[1], id: parsed[2] };
}

export interface QueryPlan {
  sql: string;
  params: unknown[];
  limit: number;
  orderBy: string;
  dialect: TableDialect;
}

/** `tableQuery`'s statement: closed-world, index-shaped, keyset-paged (D4).
 *  It fetches `limit + 1` rows so {@link pageOf} knows whether a next page
 *  exists without a second statement. */
export function planQuery(dialect: TableDialect, def: TableDef, tenantId: string, q: TableQuery): QueryPlan {
  assertTableTenant(tenantId);
  if (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > def.maxPage) fail('table_query_invalid', `limit must be 1..${def.maxPage}`);
  const fp = checkFilter(def, q);
  const orderBy = q.orderBy ?? fp.rangeField ?? 'id';
  const oc = columnOf(def, orderBy);
  if (orderBy !== 'id' && !oc.ordered) fail('table_query_invalid', `orderBy '${orderBy}' is not declared ordered`);
  if (fp.rangeField !== undefined && fp.rangeField !== orderBy) fail('table_query_invalid', `a range on '${fp.rangeField}' must order by it`);
  if (fp.whereFields.includes(orderBy)) fail('table_query_invalid', `orderBy '${orderBy}' is also a where field`);
  requireServingIndex(def, fp.whereFields, orderBy === 'id' ? ['id'] : [orderBy, 'id'], 'this query');
  const dir = q.direction === 'desc' ? 'DESC' : 'ASC';
  const cmp = dir === 'DESC' ? '<' : '>';

  const prm = new TableParams(dialect);
  const clauses = appendFilter(def, prm, tenantId, q, dialect);
  if (q.after !== undefined) {
    const cur = decodeCursor(q.after, orderBy);
    if (orderBy === 'id') {
      clauses.push(`${qi('id')} ${cmp} ${prm.p(cur.id, 'text')}`);
    } else {
      const v = encodeValue(dialect, oc, cur.v, 'cursor');
      const a = prm.p(v, oc.type);
      const b = prm.p(v, oc.type);
      clauses.push(`(${qi(oc.column)} ${cmp} ${a} OR (${qi(oc.column)} = ${b} AND ${qi('id')} ${cmp} ${prm.p(cur.id, 'text')}))`);
    }
  }
  const order = orderBy === 'id' ? `${qi('id')} ${dir}` : `${qi(oc.column)} ${dir}, ${qi('id')} ${dir}`;
  const sql = `SELECT ${selectList(def)} FROM ${qi(def.name)} WHERE ${clauses.join(' AND ')} ORDER BY ${order} LIMIT ${prm.p(q.limit + 1, 'int')}`;
  return { sql, params: prm.values, limit: q.limit, orderBy, dialect };
}

/** Rows of one page and the cursor to the next. */
export function pageOf(def: TableDef, plan: QueryPlan, raw: ReadonlyArray<Record<string, unknown>>): TablePage {
  const rows = raw.slice(0, plan.limit).map((r) => decodeRecord(plan.dialect, def, r));
  if (raw.length <= plan.limit || rows.length === 0) return { rows, next: null };
  const last = rows[rows.length - 1]!;
  return { rows, next: encodeCursor({ o: plan.orderBy, v: plan.orderBy === 'id' ? null : last[plan.orderBy], id: last.id }) };
}

/** `tablePurgeBefore`, step 1: the ids of at most `limit` of the tenant's rows
 *  whose `timeColumn` is strictly before `cutoff`, oldest first. Step 2 is
 *  {@link planDeleteIds}, in the same transaction. (Two statements rather than
 *  `DELETE … WHERE id IN (SELECT … LIMIT n)`: pg-mem ignores a LIMIT inside an
 *  IN subquery, and the gate's Postgres leg is pg-mem.) */
export function planPurgeSelect(dialect: TableDialect, def: TableDef, tenantId: string, cutoff: string, limit: number): { sql: string; params: unknown[] } {
  assertTableTenant(tenantId);
  if (def.timeColumn === undefined) fail('table_query_invalid', `table '${def.name}' declares no timeColumn`);
  if (!Number.isInteger(limit) || limit < 1 || limit > TABLE_MAX_PAGE) fail('table_query_invalid', `limit must be 1..${TABLE_MAX_PAGE}`);
  const tc = columnOf(def, def.timeColumn);
  requireServingIndex(def, [], [def.timeColumn], 'purgeBefore');
  const prm = new TableParams(dialect);
  const sql = `SELECT ${qi('id')} FROM ${qi(def.name)} WHERE ${qi('tenant_id')} = ${prm.p(tenantId, 'text')} `
    + `AND ${qi(tc.column)} < ${prm.p(encodeValue(dialect, tc, cutoff, 'cutoff'), 'timestamp')} `
    + `ORDER BY ${qi(tc.column)}, ${qi('id')} LIMIT ${prm.p(limit, 'int')}`;
  return { sql, params: prm.values };
}

/** Delete the tenant's rows with these ids (at most {@link TABLE_MAX_PAGE}). */
export function planDeleteIds(dialect: TableDialect, def: TableDef, tenantId: string, ids: readonly string[]): { sql: string; params: unknown[] } {
  assertTableTenant(tenantId);
  if (ids.length === 0 || ids.length > TABLE_MAX_PAGE) fail('table_query_invalid', `ids must be 1..${TABLE_MAX_PAGE}`);
  const prm = new TableParams(dialect);
  const t = prm.p(tenantId, 'text');
  const list = ids.map((id) => prm.p(id, 'text')).join(', ');
  return { sql: `DELETE FROM ${qi(def.name)} WHERE ${qi('tenant_id')} = ${t} AND ${qi('id')} IN (${list})`, params: prm.values };
}

/** The tenant + id of a row, checked (D3, D5). */
export function rowKey(row: TableRow): { tenantId: string; id: string } {
  const tenantId = assertTableTenant(row?.tenantId);
  return { tenantId, id: assertTableId(tenantId, row.id) };
}

// ── writes ──────────────────────────────────────────────────────────────────

/** SQLite's per-table version counter (D6): one row per typed table, bumped in
 *  the write's own transaction. SQLite only; Postgres uses a sequence. */
export const SQLITE_TABLE_SEQ = 'typed_table_seq';
export const SQLITE_TABLE_SEQ_BUMP = `INSERT INTO ${SQLITE_TABLE_SEQ} (table_name, last_version) VALUES (?, 1)
  ON CONFLICT (table_name) DO UPDATE SET last_version = last_version + 1 RETURNING last_version`;

/** The version expression: the table's sequence on Postgres, the counter value
 *  the adapter just took on SQLite. */
function versionExpr(dialect: TableDialect, def: TableDef, prm: TableParams, sqliteVersion: number | undefined): string {
  if (dialect === 'postgres') return `nextval('${tableVersionSeq(def)}')`;
  if (sqliteVersion === undefined) fail('table_query_invalid', 'sqlite writes need a version');
  return prm.p(sqliteVersion, 'int');
}

export interface WritePlan { sql: string; params: unknown[] }

/** INSERT of a whole row. Postgres: `ON CONFLICT DO NOTHING` (the adapter reads
 *  no RETURNING row as "exists"). SQLite: plain, after the adapter checked the
 *  id is absent inside its transaction (so a lost insert takes no version). */
export function planInsert(dialect: TableDialect, def: TableDef, row: TableRow, now: string, sqliteVersion?: number): WritePlan {
  const { tenantId, id } = rowKey(row);
  const fields = encodeRowFields(dialect, def, row);
  const prm = new TableParams(dialect);
  const cols = ['tenant_id', 'id', 'version', 'created_at', 'updated_at', ...fields.map((f) => f.c.column)];
  const vals = [
    prm.p(tenantId, 'text'), prm.p(id, 'text'), versionExpr(dialect, def, prm, sqliteVersion),
    prm.p(now, 'timestamp'), prm.p(now, 'timestamp'),
    ...fields.map((f) => prm.p(f.v, f.c.type)),
  ];
  // No conflict target: the primary key is the table's only unique index (D5),
  // and pg-mem returns the EXISTING row from a targeted DO NOTHING … RETURNING.
  const conflict = dialect === 'postgres' ? ' ON CONFLICT DO NOTHING' : '';
  return {
    sql: `INSERT INTO ${qi(def.name)} (${cols.map(qi).join(', ')}) VALUES (${vals.join(', ')})${conflict} RETURNING ${selectList(def)}`,
    params: prm.values,
  };
}

/** Upsert of a whole row: a new version, `updated_at` now, `created_at` kept. */
export function planUpsert(dialect: TableDialect, def: TableDef, row: TableRow, now: string, sqliteVersion?: number): WritePlan {
  const { tenantId, id } = rowKey(row);
  const fields = encodeRowFields(dialect, def, row);
  const prm = new TableParams(dialect);
  const cols = ['tenant_id', 'id', 'version', 'created_at', 'updated_at', ...fields.map((f) => f.c.column)];
  const vals = [
    prm.p(tenantId, 'text'), prm.p(id, 'text'), versionExpr(dialect, def, prm, sqliteVersion),
    prm.p(now, 'timestamp'), prm.p(now, 'timestamp'),
    ...fields.map((f) => prm.p(f.v, f.c.type)),
  ];
  const set = ['version', 'updated_at', ...fields.map((f) => f.c.column)].map((c) => `${qi(c)} = EXCLUDED.${qi(c)}`);
  return {
    sql: `INSERT INTO ${qi(def.name)} (${cols.map(qi).join(', ')}) VALUES (${vals.join(', ')}) `
      + `ON CONFLICT (${qi('tenant_id')}, ${qi('id')}) DO UPDATE SET ${set.join(', ')} RETURNING ${selectList(def)}`,
    params: prm.values,
  };
}

/** The version compare-and-swap: rewrite an existing row only when its version
 *  still equals `expectedVersion`. */
export function planSwap(dialect: TableDialect, def: TableDef, row: TableRow, expectedVersion: number, now: string, sqliteVersion?: number): WritePlan {
  const { tenantId, id } = rowKey(row);
  if (!Number.isSafeInteger(expectedVersion)) fail('table_query_invalid', 'expectedVersion must be an integer');
  const fields = encodeRowFields(dialect, def, row);
  const prm = new TableParams(dialect);
  const set = [
    `${qi('version')} = ${versionExpr(dialect, def, prm, sqliteVersion)}`,
    `${qi('updated_at')} = ${prm.p(now, 'timestamp')}`,
    ...fields.map((f) => `${qi(f.c.column)} = ${prm.p(f.v, f.c.type)}`),
  ];
  const sql = `UPDATE ${qi(def.name)} SET ${set.join(', ')} WHERE ${qi('tenant_id')} = ${prm.p(tenantId, 'text')} `
    + `AND ${qi('id')} = ${prm.p(id, 'text')} AND ${qi('version')} = ${prm.p(expectedVersion, 'int')} RETURNING ${selectList(def)}`;
  return { sql, params: prm.values };
}

export function planGet(dialect: TableDialect, def: TableDef, tenantId: string, id: string, columns: 'all' | 'version' = 'all'): WritePlan {
  assertTableTenant(tenantId);
  assertTableId(tenantId, id);
  const prm = new TableParams(dialect);
  const list = columns === 'all' ? selectList(def) : qi('version');
  return { sql: `SELECT ${list} FROM ${qi(def.name)} WHERE ${qi('tenant_id')} = ${prm.p(tenantId, 'text')} AND ${qi('id')} = ${prm.p(id, 'text')}`, params: prm.values };
}

export function planDelete(dialect: TableDialect, def: TableDef, tenantId: string, id: string, expectedVersion?: number): WritePlan {
  assertTableTenant(tenantId);
  assertTableId(tenantId, id);
  if (expectedVersion !== undefined && !Number.isSafeInteger(expectedVersion)) fail('table_query_invalid', 'expectedVersion must be an integer');
  const prm = new TableParams(dialect);
  let sql = `DELETE FROM ${qi(def.name)} WHERE ${qi('tenant_id')} = ${prm.p(tenantId, 'text')} AND ${qi('id')} = ${prm.p(id, 'text')}`;
  if (expectedVersion !== undefined) sql += ` AND ${qi('version')} = ${prm.p(expectedVersion, 'int')}`;
  return { sql, params: prm.values };
}

// ── the tenant fold (D5) ────────────────────────────────────────────────────

/** Every typed table's fold policy, by table name, for the adapters'
 *  `reassignTenant`. `defineTable` fills it; the adapters cannot import the
 *  host registry, so the storage layer keeps this one map. */
const FOLD_POLICIES = new Map<string, TableFoldConflict>();

/** Every cascade foreign key a defined typed table declared, as child → parent. */
const CASCADE_REFS: Array<{ child: string; field: string; parent: string }> = [];

/** Record a defined table's fold policy (`defineTable` calls this).
 *
 *  Refuses a cascade reference to a `keep-destination` parent, whichever is defined
 *  first: the fold deletes the source rows of a colliding parent, and the cascade
 *  would delete that parent's children with them, rows that did not collide, are not
 *  counted, and survive or not by the order the fold visits the tables (ADR 1203 D5
 *  "a fold never silently deletes data"; review of #7443). */
export function registerTypedTableFold(def: TableDef): void {
  for (const r of def.references) {
    if (r.onDelete !== 'cascade' || !r.target.startsWith(TABLE_TARGET_PREFIX)) continue;
    const parent = r.target.slice(TABLE_TARGET_PREFIX.length);
    // A self-reference: this table's own policy is not recorded yet on its first registration.
    if (parent === def.name && def.foldConflict === 'keep-destination') fail('table_def_invalid', `table '${def.name}': foldConflict 'keep-destination' and reference '${r.field}' cascades from the table itself: a tenant fold would delete non-colliding rows that point at a colliding one (ADR 1203 D5)`);
    if (FOLD_POLICIES.get(parent) === 'keep-destination') fail('table_def_invalid', `table '${def.name}': reference '${r.field}' cascades from '${parent}', whose foldConflict is 'keep-destination': a tenant fold would delete this table's rows with each colliding parent (ADR 1203 D5)`);
  }
  if (def.foldConflict === 'keep-destination') {
    const child = CASCADE_REFS.find((c) => c.parent === def.name && c.child !== def.name);
    if (child) fail('table_def_invalid', `table '${def.name}': foldConflict 'keep-destination', but '${child.child}'.'${child.field}' cascades from it: a tenant fold would delete those rows with each colliding parent (ADR 1203 D5)`);
  }
  for (const r of def.references) {
    if (r.onDelete === 'cascade' && r.target.startsWith(TABLE_TARGET_PREFIX)) CASCADE_REFS.push({ child: def.name, field: r.field, parent: r.target.slice(TABLE_TARGET_PREFIX.length) });
  }
  FOLD_POLICIES.set(def.name, def.foldConflict);
  for (const fk of tableForeignKeys(def)) TYPED_TABLE_FKS.add(fk.name);
}

/** The fold policy of a defined typed table, or undefined for any other
 *  table (which keeps the generic ADR 1175 collision handling). */
export function typedTableFoldPolicy(table: string): TableFoldConflict | undefined {
  return FOLD_POLICIES.get(table);
}

/** The fold's collision statement for a typed table: count (`refuse`) or
 *  delete (`keep-destination`) the source rows whose id the destination
 *  already holds. `(tenant_id, id)` is the only unique key (D5), so `id` is
 *  the whole match, and the statement needs no catalog (pg-mem has none). */
export function planFoldCollisions(dialect: TableDialect, table: string, from: string, to: string, action: 'count' | 'delete'): { sql: string; params: unknown[] } {
  const prm = new TableParams(dialect);
  const f = prm.p(from, 'text');
  const t = prm.p(to, 'text');
  const match = `${qi('tenant_id')} = ${f} AND ${qi('id')} IN (SELECT ${qi('id')} FROM ${qi(table)} WHERE ${qi('tenant_id')} = ${t})`;
  return {
    sql: action === 'count' ? `SELECT COUNT(*) AS n FROM ${qi(table)} WHERE ${match}` : `DELETE FROM ${qi(table)} WHERE ${match}`,
    params: prm.values,
  };
}

/** The `refuse` policy's error: nothing moved, nothing deleted. Names the
 *  table and the count, never a tenant or an id. */
export function foldConflictError(table: string, n: number): TypedTableError {
  return new TypedTableError('table_fold_conflict',
    `table '${table}': ${n} row id(s) of the source tenant already exist under the destination, and the table declares foldConflict 'refuse' (ADR 1203 D5). The fold was rolled back.`);
}
