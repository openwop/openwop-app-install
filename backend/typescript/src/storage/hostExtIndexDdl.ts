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
  for (const f of [...spec.fields, ...(spec.order !== undefined ? [spec.order] : [])]) {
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

/** The only DROP this module issues; refuses any name it did not mint. */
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
}

export const HOSTEXT_INDEX_MAX_LIMIT = 500;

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
