/**
 * ADR 1220 D3 (DOC-6) — declared feature-store indexes: their spec, their name
 * and their DDL on both backends. Pure: no storage, no catalog. The host side
 * (`host/hostExtIndexes.ts`) turns catalog declarations into specs; the
 * adapters build and drop them from these statements.
 *
 * One PARTIAL index per declaration, on `host_ext_kv`, for one namespace:
 *
 *   Postgres  CREATE INDEX CONCURRENTLY IF NOT EXISTS hek_i_<8 hex> ON host_ext_kv
 *               (tenant_id, (v_json #>> '{a,b}'), …, k text_pattern_ops) WHERE ns = '<ns>'
 *   SQLite    CREATE INDEX IF NOT EXISTS hek_i_<8 hex> ON host_ext_kv
 *               (tenant_id, (CASE WHEN json_valid(v) THEN json_extract(v, '$.a.b') END), …, k)
 *               WHERE ns = '<ns>'
 *
 * The namespace is a LITERAL in the DDL (and must be one in every query that
 * wants the index): a bound parameter cannot prove a partial index's predicate.
 * That is safe only because every name and path is checked against a strict
 * pattern here, again, before it is spliced; nothing reaches SQL unchecked.
 * A host-global collection omits `tenant_id`. `k` ends the index, so keyset
 * paging needs no sort.
 */
import { createHash } from 'node:crypto';
import { KV_JSON_COPY_REFUSED_ESCAPE_SQL } from './kvJsonCopy.js';

export interface HostExtIndexSpec {
  /** The collection namespace, e.g. `crm:deal`. */
  ns: string;
  /** The declared index name, unique per namespace. */
  name: string;
  /** 1–3 equality fields, dotted identifier paths of depth ≤ 3. */
  fields: readonly string[];
  /** Optional last field, for range and order. */
  order?: string;
  /** No tenant column in the index (a host-global collection). */
  hostGlobal: boolean;
  /** ADR 1220 P9 — the fields a projected read returns instead of the row: dotted
   *  identifier paths of depth ≤ 3. Not part of the index (or its name): it shapes
   *  the SELECT only. */
  projection?: readonly string[];
}

/** Every index this module builds is named this way, and only those are ever dropped. */
export const HOSTEXT_INDEX_NAME_RE = /^hek_i_[0-9a-f]{8}$/;
export const HOSTEXT_INDEX_DECL_NAME_RE = /^[a-z][a-z0-9_]{0,23}$/;
export const HOSTEXT_INDEX_FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*){0,2}$/;
export const HOSTEXT_INDEX_NS_RE = /^[a-z0-9][a-z0-9._-]*(:[a-z0-9._-]+)*$/i;

const check = (spec: HostExtIndexSpec): void => {
  if (!HOSTEXT_INDEX_NS_RE.test(spec.ns) || spec.ns.includes("'")) throw new Error(`host_ext_kv index: "${spec.ns}" is not a namespace`);
  if (!HOSTEXT_INDEX_DECL_NAME_RE.test(spec.name)) throw new Error(`host_ext_kv index ${spec.ns}/${spec.name}: bad index name`);
  if (spec.fields.length < 1 || spec.fields.length > 3) throw new Error(`host_ext_kv index ${spec.ns}/${spec.name}: 1 to 3 fields`);
  for (const f of [...spec.fields, ...(spec.order !== undefined ? [spec.order] : []), ...(spec.projection ?? [])]) {
    if (!HOSTEXT_INDEX_FIELD_RE.test(f)) throw new Error(`host_ext_kv index ${spec.ns}/${spec.name}: "${f}" is not a field path`);
  }
};

/** The columns of the index, in order, without dialect. Part of the name's hash. */
const shapeOf = (spec: HostExtIndexSpec): string =>
  [spec.hostGlobal ? '' : 'tenant', ...spec.fields, spec.order !== undefined ? `>${spec.order}` : ''].join('|');

/** `hek_i_<first 8 hex of sha256(ns, name, shape)>`: a changed shape is a new index. */
export function hostExtIndexName(spec: HostExtIndexSpec): string {
  check(spec);
  return `hek_i_${createHash('sha256').update(`${spec.ns}\u0000${spec.name}\u0000${shapeOf(spec)}`).digest('hex').slice(0, 8)}`;
}

const paths = (spec: HostExtIndexSpec): string[] => [...spec.fields, ...(spec.order !== undefined ? [spec.order] : [])];

export function postgresHostExtIndexDdl(spec: HostExtIndexSpec): string {
  const name = hostExtIndexName(spec);
  const cols = [
    ...(spec.hostGlobal ? [] : ['tenant_id']),
    ...paths(spec).map((p) => `(v_json #>> '{${p.split('.').join(',')}}')`),
    'k text_pattern_ops',
  ];
  return `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON host_ext_kv (${cols.join(', ')}) WHERE ns = '${spec.ns}'`;
}

export function sqliteHostExtIndexDdl(spec: HostExtIndexSpec): string {
  const name = hostExtIndexName(spec);
  const cols = [
    ...(spec.hostGlobal ? [] : ['tenant_id']),
    ...paths(spec).map((p) => `(CASE WHEN json_valid(v) THEN json_extract(v, '$.${p}') END)`),
    'k',
  ];
  return `CREATE INDEX IF NOT EXISTS ${name} ON host_ext_kv (${cols.join(', ')}) WHERE ns = '${spec.ns}'`;
}

/** ADR 1220 P8c — the one shared index the no-copy leg of the Postgres indexed
 *  read searches: the rows of a namespace and tenant that have no JSONB copy, in
 *  `~<~` key order (`text_pattern_ops`, the order both legs page by). Partial on
 *  `v_json IS NULL`, so once `kv-json-copy` is done it holds only the values
 *  jsonb refuses. Not a declared index: its name is outside `hek_i_`, so the
 *  reconciler never lists it as undeclared or drops it. */
export const HOSTEXT_NOCOPY_INDEX = 'host_ext_kv_nocopy';

const NOCOPY_COLUMNS = '(ns, tenant_id, k text_pattern_ops)';
const NOCOPY_PREDICATE = 'v_json IS NULL AND ns IS NOT NULL';

export function postgresHostExtNoCopyIndexDdl(): string {
  return `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${HOSTEXT_NOCOPY_INDEX} ON host_ext_kv ${NOCOPY_COLUMNS} WHERE ${NOCOPY_PREDICATE}`;
}

/** True when `pg_get_indexdef` of the live no-copy index has this build's
 *  columns and predicate. Postgres re-prints the definition with its own
 *  parentheses and spacing, so both sides are compared with those removed. A
 *  release that changes the definition then rebuilds the index instead of
 *  keeping an old one that `IF NOT EXISTS` would leave in place. */
export function hostExtNoCopyIndexDefMatches(liveDef: string): boolean {
  const norm = (t: string): string => t.replace(/[()\s]/g, '').toLowerCase();
  const d = norm(liveDef);
  return d.includes(norm(`host_ext_kv USING btree ${NOCOPY_COLUMNS}`)) && d.endsWith(`where${norm(NOCOPY_PREDICATE)}`);
}

/** Drops the shared no-copy index, so an INVALID one (a failed concurrent build) can be rebuilt. */
export function postgresHostExtNoCopyIndexDropDdl(): string {
  return `DROP INDEX CONCURRENTLY IF EXISTS ${HOSTEXT_NOCOPY_INDEX}`;
}

/** The only DROP this module issues for a declared index; refuses any name it did not mint. */
export function hostExtIndexDropDdl(dialect: 'postgres' | 'sqlite', name: string): string {
  if (!HOSTEXT_INDEX_NAME_RE.test(name)) throw new Error(`host_ext_kv index: refusing to drop "${name}", not a declared-index name`);
  return dialect === 'postgres' ? `DROP INDEX CONCURRENTLY IF EXISTS ${name}` : `DROP INDEX IF EXISTS ${name}`;
}

/** Where the reconciler records each index's status. Here, in the pure module, so
 *  `hostExtPersistence` can read it without importing the reconciler (a cycle
 *  through the catalog). `host/hostExtIndexes.ts` re-exports it. */
export const HOSTEXT_INDEX_STATE_KEY = 'hostext-index:state';

/** ADR 1220 D3 / P8a — one page of an indexed read, closed-world. */
export interface HostExtIndexQuery {
  /** The row's tenant; `null` only for a host-global index. */
  tenantId: string | null;
  /** One string per declared equality field, in order. */
  equals: readonly string[];
  /** On the declared `order` field only: `gte` inclusive, `lt` exclusive. */
  range?: { gte?: string; lt?: string };
  /** Keyset: return keys strictly after this one. */
  afterKey?: string;
  /** 1 to 500. */
  limit: number;
  /** ADR 1220 P9 — return each row's declared projection, as a flat JSON object
   *  keyed by path ({@link hostExtFlatProjection}), instead of the row. */
  project?: boolean;
}

export const HOSTEXT_INDEX_MAX_LIMIT = 500;

const pathValue = (row: unknown, path: string): unknown => {
  let cur: unknown = row;
  for (const part of path.split('.')) {
    if (typeof cur !== 'object' || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
};

/** Throws when the query does not fit the spec. Both backends and the fallback call it. */
export function checkHostExtIndexQuery(spec: HostExtIndexSpec, q: HostExtIndexQuery): void {
  check(spec);
  const where = `host_ext_kv index ${spec.ns}/${spec.name}`;
  if (q.equals.length !== spec.fields.length || q.equals.some((v) => typeof v !== 'string')) {
    throw new Error(`${where}: one string per declared field (${spec.fields.join(', ')})`);
  }
  if (spec.hostGlobal ? q.tenantId !== null : typeof q.tenantId !== 'string' || q.tenantId === '') {
    throw new Error(`${where}: ${spec.hostGlobal ? 'a host-global index takes no tenant' : 'a tenant is required'}`);
  }
  if (q.range && (spec.order === undefined || [q.range.gte, q.range.lt].some((v) => v !== undefined && typeof v !== 'string'))) {
    throw new Error(`${where}: a range needs a declared order field and string bounds`);
  }
  if (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > HOSTEXT_INDEX_MAX_LIMIT) {
    throw new Error(`${where}: limit must be 1 to ${HOSTEXT_INDEX_MAX_LIMIT}`);
  }
  if (q.project && (spec.projection === undefined || spec.projection.length === 0)) {
    throw new Error(`${where}: declares no projection`);
  }
}

/**
 * ADR 1220 P9 — a row's projection in the shape both SQL reads return: one key per
 * declared path, its value or `null` when the path is absent. The Postgres no-copy
 * leg and the collection's fallback build it in Node with this; SQLite
 * (`sqliteHostExtProjectionSql`) and the Postgres indexed leg build the same object
 * in the statement, so no read of it touches a tenant-index marker.
 */
export function hostExtFlatProjection(spec: HostExtIndexSpec, row: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of spec.projection ?? []) {
    const v = pathValue(row, p);
    out[p] = v === undefined ? null : v;
  }
  return out;
}

/** ADR 1220 P9 — a flat projection (`{ 'snapshot.title': … }`) as the nested object a
 *  caller reads (`{ snapshot: { title: … } }`). A `null` is dropped, so an absent field
 *  and a null one read the same on every backend and on the fallback. */
export function nestHostExtProjection(flat: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [path, v] of Object.entries(flat)) {
    if (v === null || v === undefined || !HOSTEXT_INDEX_FIELD_RE.test(path)) continue;
    const parts = path.split('.');
    let cur = out;
    for (const part of parts.slice(0, -1)) {
      const next = cur[part];
      if (typeof next !== 'object' || next === null || Array.isArray(next)) cur[part] = {};
      cur = cur[part] as Record<string, unknown>;
    }
    cur[parts[parts.length - 1]!] = v;
  }
  return out;
}

/** ADR 1220 P9 — SQLite's projection: `json_object` of `v -> '$.<path>'`, which keeps
 *  each value's JSON type. Only rows the index read matched reach it, and those are
 *  valid JSON (`json_valid` guards every index expression). */
export function sqliteHostExtProjectionSql(spec: HostExtIndexSpec): string {
  check(spec);
  if (!spec.projection?.length) throw new Error(`host_ext_kv index ${spec.ns}/${spec.name}: declares no projection`);
  return `json_object(${spec.projection.map((p) => `'${p}', v -> '$.${p}'`).join(', ')})`;
}

/**
 * The SQLite read for one declared index. The namespace is a literal (a bound one
 * cannot prove the partial index's predicate) and the index is NAMED: SQLite's
 * planner prefers `host_ext_kv_ns_tenant` on its own (P7a), and an `INDEXED BY` it
 * cannot use is an error, never a silent table scan. Each expression is the
 * index's own, character for character, or SQLite will not match it.
 */
export function sqliteHostExtIndexRead(spec: HostExtIndexSpec, q: HostExtIndexQuery): { where: string; params: unknown[]; indexName: string } {
  checkHostExtIndexQuery(spec, q);
  const expr = (p: string): string => `(CASE WHEN json_valid(v) THEN json_extract(v, '$.${p}') END)`;
  const parts: string[] = [`ns = '${spec.ns}'`];
  const params: unknown[] = [];
  if (!spec.hostGlobal) { parts.push('tenant_id = ?'); params.push(q.tenantId); }
  spec.fields.forEach((f, i) => { parts.push(`${expr(f)} = ?`); params.push(q.equals[i]); });
  if (q.range?.gte !== undefined) { parts.push(`${expr(spec.order!)} >= ?`); params.push(q.range.gte); }
  if (q.range?.lt !== undefined) { parts.push(`${expr(spec.order!)} < ?`); params.push(q.range.lt); }
  parts.push('k > ?'); params.push(q.afterKey ?? '');
  params.push(q.limit);
  return { where: parts.join(' AND '), params, indexName: hostExtIndexName(spec) };
}

/** ADR 1220 D3 — the index predicate in Node: string equality on the declared
 *  fields, string range on `order`. A non-string value never matches. The SQL is
 *  NOT quite the same rule on Postgres: `#>>` turns a number or boolean into text,
 *  so `{status: 5}` matches `equals ['5']` there, and a range compares under the
 *  database collation, not byte order. The collection re-checks every row with
 *  this (so such a row is dropped, leaving a short page), and the Postgres no-copy
 *  leg is filtered with it. */
export function hostExtIndexRowMatches(spec: HostExtIndexSpec, q: Pick<HostExtIndexQuery, 'equals' | 'range'>, row: unknown): boolean {
  if (!spec.fields.every((f, i) => pathValue(row, f) === q.equals[i])) return false;
  if (q.range) {
    const v = spec.order === undefined ? undefined : pathValue(row, spec.order);
    if (typeof v !== 'string') return false;
    if (q.range.gte !== undefined && v < q.range.gte) return false;
    if (q.range.lt !== undefined && v >= q.range.lt) return false;
  }
  return true;
}

/**
 * ADR 1220 D3 / P8b — the Postgres read for one declared index, as two legs:
 *  - `indexed`: the rows whose JSONB copy matches, through the declared partial
 *    index. The namespace is a literal and each expression is the index's own,
 *    or the planner cannot use it. Key order by `~<~`, the `k text_pattern_ops`
 *    the index ends with, so paging needs no sort.
 *  - `noCopy`: the rows with no copy (`v_json IS NULL`: refused escapes, over the
 *    copy cap), keyset-paged; the caller filters them from `v` with
 *    `hostExtIndexRowMatches`. `upTo` bounds them to the indexed page's range.
 * Each returns a WHERE clause and its parameters, the LIMIT last; the adapter
 * writes the statement (`FROM host_ext_kv … ORDER BY k USING ~<~ LIMIT $n`),
 * as SQLite's does with `sqliteHostExtIndexRead`.
 * Only this module writes the copy expression (the ADR 1180 read guard).
 */
export function postgresHostExtIndexRead(spec: HostExtIndexSpec, q: HostExtIndexQuery): {
  /** The value column of the indexed leg: `v`, or (P9) the projection built from the
   *  JSONB copy. */
  select: string;
  /** P9, projected reads only: the no-copy leg's columns, `p` and `v`. A row Postgres
   *  can cast gets `p`, its projection built from `v::jsonb` in the statement, and a
   *  NULL `v`, so a row over the copy cap is neither returned nor parsed in Node. A row
   *  the copy writer refuses for good (a `\u0000` or surrogate escape, or not an
   *  object) gets `v`, and the adapter projects it with {@link hostExtFlatProjection}.
   *  `null` for an unprojected read, whose no-copy leg reads `v`. */
  noCopySelect: string | null;
  indexed: { where: string; params: unknown[] };
  noCopy: (after: string, upTo: string | null, limit: number) => { where: string; params: unknown[] };
} {
  checkHostExtIndexQuery(spec, q);
  const pgExpr = (p: string): string => `(v_json #>> '{${p.split('.').join(',')}}')`;
  const parts: string[] = [`ns = '${spec.ns}'`];
  const params: unknown[] = [];
  const bind = (v: unknown): string => { params.push(v); return `$${params.length}`; };
  if (!spec.hostGlobal) parts.push(`tenant_id = ${bind(q.tenantId)}`);
  spec.fields.forEach((f, i) => { parts.push(`${pgExpr(f)} = ${bind(q.equals[i])}`); });
  if (q.range?.gte !== undefined) parts.push(`${pgExpr(spec.order!)} >= ${bind(q.range.gte)}`);
  if (q.range?.lt !== undefined) parts.push(`${pgExpr(spec.order!)} < ${bind(q.range.lt)}`);
  parts.push(`k ~>~ ${bind(q.afterKey ?? '')}`);
  params.push(q.limit);
  const indexed = { where: parts.join(' AND '), params };
  const noCopy = (after: string, upTo: string | null, limit: number): { where: string; params: unknown[] } => {
    const ps: unknown[] = [];
    const b = (v: unknown): string => { ps.push(v); return `$${ps.length}`; };
    const w: string[] = [`ns = '${spec.ns}'`];
    if (!spec.hostGlobal) w.push(`tenant_id = ${b(q.tenantId)}`);
    w.push('v_json IS NULL', `k ~>~ ${b(after)}`);
    if (upTo !== null) w.push(`k ~<=~ ${b(upTo)}`);
    ps.push(limit);
    return { where: w.join(' AND '), params: ps };
  };
  const select = q.project
    ? `jsonb_build_object(${spec.projection!.map((p) => `'${p}', v_json #> '{${p.split('.').join(',')}}'`).join(', ')})::text`
    : 'v';
  // The writer's own rule for a value Postgres cannot cast (`kvJsonCopyEligible`),
  // minus the size cap: a row over it is exactly the one worth projecting here.
  const castable = `(v LIKE '{%' AND v !~ '${KV_JSON_COPY_REFUSED_ESCAPE_SQL}')`;
  const noCopySelect = q.project
    ? `CASE WHEN ${castable} THEN jsonb_build_object(${spec.projection!.map((p) => `'${p}', (v::jsonb) #> '{${p.split('.').join(',')}}'`).join(', ')})::text END AS p, CASE WHEN ${castable} THEN NULL ELSE v END AS v`
    : null;
  return { select, noCopySelect, indexed, noCopy };
}
