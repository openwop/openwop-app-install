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
