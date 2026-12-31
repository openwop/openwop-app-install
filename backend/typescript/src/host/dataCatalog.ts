/**
 * ADR 1169 — collection declarations and the data catalog.
 *
 * Every `DurableCollection` already registers itself (ADR 0284), so the app
 * always knew WHICH stores exist. It never knew, in one place, what each one
 * holds: who owns it, how it is scoped to a tenant, whether it carries personal
 * data, how long rows live, and what it points at. Those facts were scattered
 * across side-effect registrations (`declarePiiFields`, `registerSubjectEraser`,
 * `registerRetentionPurger`, …) or lived only in reviewers' heads.
 *
 * A DECLARATION attaches those facts to the namespace itself — the same place
 * the registry already lives — rather than to a second, feature-level manifest
 * that could drift from it. `defineCollection` builds the collection and its
 * declaration in one call. `buildDataCatalog` joins the live registry with the
 * declarations, so a collection nobody declared shows up as undeclared instead
 * of silently missing.
 *
 * Declarations are SET-ONCE per namespace (two handles over one namespace share
 * one declaration — the WF-SHARE-1 shape). A second, DIFFERENT declaration for
 * the same namespace throws at import, so two owners cannot disagree quietly.
 */
import { DurableCollection, registeredHostExtNamespaces, hostExtNamespaceIndexed, setNamespaceRetentionWindow, setNamespaceIndexes, HOSTEXT_VALUE_CAP_EXEMPT } from './hostExtPersistence.js';
import { HOSTEXT_INDEX_DECL_NAME_RE, HOSTEXT_INDEX_FIELD_RE } from '../storage/hostExtIndexDdl.js';
import { kvJsonCopyReadable } from '../storage/kvJsonCopy.js';
import { registerCollectionSchema, registerReferenceShapes, type CollectionSchema } from './hostExtSchema.js';
import { recordEntry } from './tracegateEntry.js';

/** How long rows in a collection live. The retention sweep (Data A+ plan WS9)
 *  will act on this; today it is a declared fact the catalog reports. */
export type RetentionClass =
  | { kind: 'permanent'; reason: string }
  | { kind: 'operational'; days: number }
  | { kind: 'event'; days: number }
  | { kind: 'scratch'; hours: number };

/** How a row is tied to its tenant. Drives teardown and, later, isolation. */
export type TenantKeying =
  /** `${tenantId}:…` at the start of the row id. */
  | 'id-prefix'
  /** A `tenantOf` index marker (`hostextidx:`). */
  | 'indexed'
  /** A top-level `tenantId` field in the row, no index. */
  | 'field'
  /** Host-level data that belongs to no tenant (config, registries). */
  | 'host-global';

export interface ReferenceDeclaration {
  /** Field in this collection's row that holds the referenced id. */
  field: string;
  /** Namespace of the referenced collection, or `sql:<table>`. */
  target: string;
  /** What deleting the target must do to rows here. */
  onDelete: 'cascade' | 'unlink' | 'refuse' | 'keep';
  /** ADR 1188 grade fix DEL-1 — the field stores the id behind this prefix
   *  (`conn:<connectionId>`), not the bare id. A value without the prefix points
   *  at something else (e.g. a `relay:` lane) and is not a reference to the
   *  target. The orphan scan strips it before the lookup; the delete engine
   *  matches `prefix + id`. Absent: the field holds the bare id. */
  valuePrefix?: string;
  /** ADR 1222 D7 (REF-9) — this reference applies to a row only when the row's
   *  `when.field` (a dotted path) is one of `when.in`. How a field declared
   *  against several targets tells them apart. */
  when?: { field: string; in: readonly string[] };
  /** ADR 1222 D7 — the field stores `<id><idBefore><suffix>` (or the bare id);
   *  the id is the text before the first `idBefore`, after `valuePrefix` is stripped. */
  idBefore?: string;
}

/**
 * ADR 1222 D7 — whether the declarations of ONE field can be told apart: a single
 * target, or every one with a `when` on the same discriminator and disjoint `in`
 * sets. Anything else is polymorphic: a value missing from one target may live in
 * another, so neither the orphan scan nor the delete engine can check it.
 */
export function referencesDiscriminated(siblings: readonly ReferenceDeclaration[]): boolean {
  if (siblings.length <= 1) return true;
  const field = siblings[0]!.when?.field;
  if (field === undefined || siblings.some((s) => s.when?.field !== field)) return false;
  const seen = new Set<string>();
  for (const s of siblings) for (const v of s.when!.in) { if (seen.has(v)) return false; seen.add(v); }
  return true;
}

/** A field whose declarations are polymorphic and not discriminated, with at least
 *  one non-`keep` target (an all-`keep` field needs nothing, ADR 1222 D7). */
export function undiscriminatedReferenceFields(decl: CollectionDeclaration): string[] {
  const byField = new Map<string, ReferenceDeclaration[]>();
  for (const r of decl.references ?? []) byField.set(r.field, [...(byField.get(r.field) ?? []), r]);
  return [...byField].filter(([, refs]) => refs.some((r) => r.onDelete !== 'keep') && !referencesDiscriminated(refs)).map(([f]) => f);
}

export interface CollectionDeclaration {
  /** The feature id that owns the data, or `host` for core stores. */
  owner: string;
  /** One sentence: what a row is. */
  description: string;
  tenantKey: TenantKeying;
  /** Fields that hold personal data, or `[]` when none do. */
  pii: readonly string[];
  /** How a data-subject erasure reaches this data. `eraser`: a registered
   *  subject eraser deletes or scrubs it. `not-subject-keyed`: no row names a
   *  person. `tenant-only`: the data is personal but reachable only by tenant
   *  teardown (a stated gap, not a pass). */
  erasure: 'eraser' | 'not-subject-keyed' | 'tenant-only';
  /** ADR 1182 P4b — the id of the registered subject eraser that reaches this
   *  data (an id in `EXPECTED_SUBJECT_ERASERS`). Only with `erasure: 'eraser'`.
   *  Optional while the count of `eraser` declarations without one goes down
   *  (`test/subject-eraser-manifest.test.ts`); the id must be registered at boot. */
  eraser?: string;
  /** ADR 1222 D8 — a delete that leaves a marker row (this field `true`) in place
   *  of the entity: the orphan scan and the delete engine both read it as gone. */
  retiredField?: string;
  retention: RetentionClass;
  references?: readonly ReferenceDeclaration[];
  /** ADR 1181 — how a row's KEY is built from the entity id, for a collection
   *  whose `tenantKey` is `id-prefix` (the tenant leads the key, so a bare id
   *  found in another row's reference field is not the key). `tenant-id` means
   *  `${tenantId}${separator}${id}`. Optional: the orphan scan reports a
   *  reference to an id-prefix collection without it as unresolvable rather than
   *  guessing the separator. */
  rowKey?: { kind: 'tenant-id'; separator: ':' | '::' };
  /** ADR 1182 P5 (plan DOC-7) — the JSON Schema (draft 2020-12) of one row.
   *  Every write through a `DurableCollection` over this namespace is checked
   *  against it: logged and counted by default, refused only under the test
   *  runner or `OPENWOP_HOSTEXT_SCHEMA_MODE=enforce` (`hostExtSchema.ts`).
   *  Optional; the number of namespaces without one only goes down. */
  schema?: CollectionSchema;
  /** ADR 1220 D3 (DOC-6) — query indexes on this collection's rows, built after
   *  listen by `host/hostExtIndexes.ts` as partial expression indexes on
   *  `host_ext_kv`. At most 3. Optional; most collections need none. */
  indexes?: readonly IndexDeclaration[];
}

/** ADR 1220 D3 — one declared index. Equality on `fields`, then an optional
 *  range or order on `order` (an ISO-8601 UTC string). */
export interface IndexDeclaration {
  /** `[a-z][a-z0-9_]{0,23}`, unique per namespace. */
  name: string;
  /** 1–3 equality fields, each a dotted path of identifiers, depth ≤ 3. */
  fields: readonly string[];
  order?: string;
  /** The fields `listByIndexProjected` returns instead of the row (ADR 1220 P9):
   *  dotted identifier paths of depth ≤ 3. Must include every equality field and
   *  `order` (the read re-checks them on the projection) and whatever the
   *  collection's `tenantOf` reads. */
  projection?: readonly string[];
}

const DECLARATIONS = new Map<string, CollectionDeclaration>();

const canonical = (d: CollectionDeclaration): string => JSON.stringify({
  owner: d.owner, description: d.description, tenantKey: d.tenantKey, pii: [...d.pii].sort(), erasure: d.erasure, eraser: d.eraser ?? null,
  retention: d.retention, references: [...(d.references ?? [])].map((r) => `${r.field}>${r.target}:${r.onDelete}${r.valuePrefix !== undefined ? `@${r.valuePrefix}` : ''}${r.when ? `?${r.when.field}=${[...r.when.in].sort().join('|')}` : ''}${r.idBefore !== undefined ? `#${r.idBefore}` : ''}`).sort(),
  rowKey: d.rowKey ?? null,
  retiredField: d.retiredField ?? null,
  schema: d.schema ?? null,
  indexes: (d.indexes ?? []).map((i) => `${i.name}(${i.fields.join(',')}${i.order !== undefined ? `>${i.order}` : ''})${i.projection ? `[${i.projection.join(',')}]` : ''}`),
});

/**
 * Attach a declaration to a namespace. Idempotent for an identical declaration;
 * throws for a conflicting one. Validates what it can at declaration time.
 */
export function declareCollection(namespace: string, decl: CollectionDeclaration): void {
  checkDeclaration(namespace, decl);
  validateIndexDeclarations(namespace, decl);
  const r = decl.retention;
  const prior = DECLARATIONS.get(namespace);
  if (prior && canonical(prior) !== canonical(decl)) {
    throw new Error(`declareCollection: "${namespace}" is declared twice with different facts (owners: ${prior.owner}, ${decl.owner})`);
  }
  // ADR 1182 P5 — compiled now, so a malformed schema fails at import.
  if (decl.schema) registerCollectionSchema(namespace, decl.schema);
  // ADR 1222 D7 — the write-time shape check of discriminated and composite references.
  registerReferenceShapes(namespace, (decl.references ?? []).filter((r) => r.when || r.idBefore !== undefined)
    .map((r) => ({ field: r.field, ...(r.when ? { when: r.when.field, whenIn: r.when.in } : {}), ...(r.idBefore !== undefined ? { idBefore: r.idBefore } : {}), ...(r.valuePrefix !== undefined ? { valuePrefix: r.valuePrefix } : {}) })));
  DECLARATIONS.set(namespace, decl);
  // ADR 1220 D3 / P8a — `DurableCollection.listByIndex` reads the declared shape.
  setNamespaceIndexes(namespace, (decl.indexes ?? []).map((i) => ({
    ns: namespace, name: i.name, fields: [...i.fields], ...(i.order !== undefined ? { order: i.order } : {}), hostGlobal: decl.tenantKey === 'host-global',
    ...(i.projection !== undefined ? { projection: [...i.projection] } : {}),
  })));
  // ADR 1220 D4 — a non-permanent class stamps `expires_at` = last write + window.
  setNamespaceRetentionWindow(namespace, r.kind === 'permanent' ? null : r.kind === 'scratch' ? r.hours * 3_600_000 : r.days * 86_400_000);
}

/** The checks every declaration passes, a collection's or a typed table's.
 *  Throws on the first fact ADR 1169/1182 refuses. */
function checkDeclaration(namespace: string, decl: CollectionDeclaration): void {
  if (!/^[a-z0-9][a-z0-9._-]*(:[a-z0-9._-]+)*$/i.test(namespace)) throw new Error(`declareCollection: "${namespace}" is not a namespace`);
  if (!decl.owner.trim()) throw new Error(`declareCollection(${namespace}): owner is required`);
  if (!decl.description.trim()) throw new Error(`declareCollection(${namespace}): description is required`);
  if (decl.pii.length > 0 && decl.erasure === 'not-subject-keyed') {
    throw new Error(`declareCollection(${namespace}): declares PII fields but says no row names a person`);
  }
  if (decl.eraser !== undefined && decl.erasure !== 'eraser') throw new Error(`declareCollection(${namespace}): names eraser ${decl.eraser} but erasure is '${decl.erasure}'`);
  if (decl.eraser !== undefined && !/^[A-Za-z_]\w*$/.test(decl.eraser)) throw new Error(`declareCollection(${namespace}): eraser "${decl.eraser}" is not an eraser id`);
  const r = decl.retention;
  if ((r.kind === 'operational' || r.kind === 'event') && !(Number.isInteger(r.days) && r.days > 0)) throw new Error(`declareCollection(${namespace}): retention days must be a positive integer`);
  if (r.kind === 'scratch' && !(Number.isInteger(r.hours) && r.hours > 0)) throw new Error(`declareCollection(${namespace}): retention hours must be a positive integer`);
  if (r.kind === 'permanent' && !r.reason.trim()) throw new Error(`declareCollection(${namespace}): permanent retention needs a reason`);
  for (const ref of decl.references ?? []) {
    if (ref.valuePrefix !== undefined && ref.valuePrefix.length === 0) throw new Error(`declareCollection(${namespace}): reference ${ref.field} declares an empty valuePrefix`);
    // ADR 1222 D7 — malformed is refused at import; an undiscriminated polymorphic
    // field is NOT (an operator's own declaration is reported unresolvable instead).
    if (ref.idBefore !== undefined && ref.idBefore.length === 0) throw new Error(`declareCollection(${namespace}): reference ${ref.field} declares an empty idBefore`);
    if (ref.when !== undefined && (!ref.when.field.trim() || ref.when.in.length === 0 || ref.when.in.some((v) => typeof v !== 'string' || v.length === 0))) {
      throw new Error(`declareCollection(${namespace}): reference ${ref.field} declares a when with no field or no values`);
    }
  }
  if (decl.rowKey && decl.tenantKey !== 'id-prefix') throw new Error(`declareCollection(${namespace}): rowKey describes a tenant-prefixed key, so tenantKey must be 'id-prefix'`);
}

/**
 * ADR 1203 "Data catalog" (grade-data T-6) — a typed table's catalog facts,
 * keyed `table:<name>`. `defineTable` calls this; nothing else should.
 *
 * Held apart from the collection declarations on purpose. The delete engine,
 * the orphan scan, the teardown walk, the retention sweep and the ns backfill
 * read `entries` as `host_ext_kv` namespaces, and a typed table has none: it
 * would read as an empty namespace and report clean. Those walkers reach typed
 * tables through the typed-table registry (the ADR 1203 D5 ratchet). The
 * catalog document lists tables in its own `tables` array, with
 * `store: 'table'`. Idempotent for identical facts.
 */
const TABLE_DECLARATIONS = new Map<string, CollectionDeclaration>();

export function declareTable(name: string, decl: CollectionDeclaration): void {
  const namespace = `table:${name}`;
  checkDeclaration(namespace, decl);
  if (decl.tenantKey !== 'field') throw new Error(`declareTable(${namespace}): a typed table keys its tenant by the tenant_id column, so tenantKey must be 'field'`);
  if (decl.schema !== undefined || decl.rowKey !== undefined || decl.retiredField !== undefined) {
    throw new Error(`declareTable(${namespace}): schema, rowKey and retiredField describe a feature-store namespace, not a table`);
  }
  const prior = TABLE_DECLARATIONS.get(namespace);
  if (prior && canonical(prior) !== canonical(decl)) throw new Error(`declareTable: "${namespace}" is declared twice with different facts`);
  TABLE_DECLARATIONS.set(namespace, decl);
}

/** Test-only: drop a table declaration a test made, so a warm worker's later
 *  files do not read it in the catalog. */
export function __undeclareTableForTests(name: string): void {
  TABLE_DECLARATIONS.delete(`table:${name}`);
}

/**
 * ADR 1220 D3 — refused at import: a malformed index; more than 3; any index on
 * a value-cap-exempt namespace (its rows are too large to index) or on one whose
 * JSONB copy must never be read (ADR 1180 D6); and a tenant-keyed index on an
 * `id-prefix` collection, whose `tenant_id` column the write seam does not fill.
 * (Correction to the ADR's "no tenantOf": the declaration does not know the
 * handle; the reconciler also refuses a non-host-global index whose live
 * collection keeps no tenant index, at build time.)
 */
function validateIndexDeclarations(namespace: string, decl: CollectionDeclaration): void {
  const idx = decl.indexes ?? [];
  if (idx.length === 0) return;
  const fail = (why: string): never => { throw new Error(`declareCollection(${namespace}): indexes: ${why}`); };
  if (idx.length > 3) fail('at most 3 per namespace; use a typed table (ADR 1203) for more');
  // ADR 1220 P9a (correction to D3): an exempt namespace keeps rows over the cap, which
  // have no JSONB copy and come back through the slower no-copy leg. Only a projected
  // index is allowed there: the read exists so a list of such rows never returns them whole.
  if (HOSTEXT_VALUE_CAP_EXEMPT.has(namespace) && idx.some((i) => i.projection === undefined)) {
    fail('a value-cap-exempt namespace may declare only projected indexes');
  }
  if (!kvJsonCopyReadable(`hostext:${namespace}:`)) fail('this namespace\'s JSON copy is never read (ADR 1180 D6), so it cannot be indexed');
  if (decl.tenantKey === 'id-prefix') fail('an id-prefix collection has no tenant column to index; declare tenantKey indexed or field, or use a typed table');
  const names = new Set<string>();
  for (const i of idx) {
    if (!HOSTEXT_INDEX_DECL_NAME_RE.test(i.name)) fail(`"${i.name}" is not an index name ([a-z][a-z0-9_]{0,23})`);
    if (names.has(i.name)) fail(`"${i.name}" is declared twice`);
    names.add(i.name);
    if (i.fields.length < 1 || i.fields.length > 3) fail(`${i.name}: 1 to 3 equality fields`);
    for (const f of [...i.fields, ...(i.order !== undefined ? [i.order] : [])]) {
      if (!HOSTEXT_INDEX_FIELD_RE.test(f)) fail(`${i.name}: "${f}" is not a dotted identifier path of depth 3 or less`);
    }
    if (i.projection !== undefined) {
      if (i.projection.length === 0 || i.projection.length > 24) fail(`${i.name}: a projection names 1 to 24 fields`);
      for (const f of i.projection) {
        if (!HOSTEXT_INDEX_FIELD_RE.test(f)) fail(`${i.name}: projection "${f}" is not a dotted identifier path of depth 3 or less`);
      }
      if (new Set(i.projection).size !== i.projection.length) fail(`${i.name}: a projection names a field twice`);
      for (const f of [...i.fields, ...(i.order !== undefined ? [i.order] : [])]) {
        if (!i.projection.includes(f)) fail(`${i.name}: the projection must include "${f}", which the read re-checks`);
      }
    }
  }
}

/** Test-only (ADR 1237 P2): drop a probe namespace a test declared, so a warm
 *  worker's later files do not read it in the catalog. Never a shipped namespace. */
export function __undeclareCollectionForTests(namespace: string): void {
  DECLARATIONS.delete(namespace);
  setNamespaceRetentionWindow(namespace, null);
  setNamespaceIndexes(namespace, []);
}

export function collectionDeclaration(namespace: string): CollectionDeclaration | undefined {
  recordEntry('manifest:stores', namespace);
  return DECLARATIONS.get(namespace);
}

/** Every namespace with a declaration, constructed yet or not. The `ns`
 *  backfill (ADR 1180 P3) reads it: a declared namespace that is not yet
 *  registered must not lose its rows to a registered parent prefix. */
export function declaredCollectionNamespaces(): readonly string[] {
  recordEntry('manifest:stores', '*');
  return [...DECLARATIONS.keys()];
}

export interface DefineCollectionOptions<T> extends CollectionDeclaration {
  name: string;
  idOf: (item: T) => string;
  validate?: (parsed: unknown) => T | null;
  tenantOf?: (item: T) => string;
}

/**
 * Build a `DurableCollection` and declare it, in one call. The preferred way to
 * add a store from ADR 1169 on. A `tenantKey: 'indexed'` declaration must pass
 * `tenantOf`, and only an indexed one may.
 */
export function defineCollection<T>(opts: DefineCollectionOptions<T>): DurableCollection<T> {
  const { name, idOf, validate, tenantOf, ...decl } = opts;
  if (decl.tenantKey === 'indexed' && !tenantOf) throw new Error(`defineCollection(${name}): tenantKey 'indexed' needs tenantOf`);
  if (decl.tenantKey !== 'indexed' && tenantOf) throw new Error(`defineCollection(${name}): tenantOf builds an index, so tenantKey must be 'indexed'`);
  declareCollection(name, decl);
  return new DurableCollection<T>(name, idOf, validate, tenantOf);
}

export interface DataCatalogEntry {
  namespace: string;
  declared: boolean;
  /** For an undeclared namespace, the part before the first `:` — a hint at the
   *  owner, not a fact. */
  owner: string;
  indexed: boolean;
  /** grade-code CAT-1 — present (and `false`) only when a declaration names a
   *  namespace no live collection registered: a mistyped `declareCollection`, or
   *  a store that was removed. Absent on every registered namespace, so the
   *  committed catalog only changes when there is such a finding. */
  registered?: false;
  /** ADR 1203 (grade-data T-6) — `table` for a typed table (in `tables`, never
   *  in `entries`). Absent for a feature-store namespace. */
  store?: 'table';
  declaration?: CollectionDeclaration;
}

export interface DataCatalog {
  /** Bumped when the shape of this file changes. */
  version: 1;
  summary: { namespaces: number; declared: number; undeclared: number; withPii: number };
  entries: DataCatalogEntry[];
  /** ENV-N4 (ADR 1191 correction) — tenant purge hooks that declared what they
   *  delete. Sorted by id. A hook absent here still runs; the teardown compare
   *  reports its deletions as undeclared. */
  purgeHooks?: PurgeHookDeclaration[];
  /** ADR 1203 (grade-data T-6) — every typed table `defineTable` declared,
   *  keyed `table:<name>`, sorted. Kept apart from `entries`, which the
   *  feature-store walkers read as `host_ext_kv` namespaces. Absent when no
   *  table is defined, so the committed catalog changes only when one is. */
  tables?: DataCatalogEntry[];
}

/**
 * ENV-N4 — what a tenant purge hook (`registerTenantPurgeHook`) deletes. Each
 * `covers` item is a catalog namespace, `sql:<table>`, or `external:<store>` for
 * data outside the feature store (a raw kv prefix, object storage, files). Kept
 * apart from `entries`, so a raw store never reads as a mistyped namespace
 * (CAT-1).
 */
export interface PurgeHookDeclaration {
  id: string;
  owner: string;
  description: string;
  covers: readonly string[];
}

const PURGE_HOOK_DECLARATIONS = new Map<string, PurgeHookDeclaration>();

/**
 * The closed list of `external:` and `sql:` stores a purge hook may claim to
 * cover. The teardown compare counts such a cover as declared on the hook's word
 * alone (no catalog entry backs it), so an open set let any hook mark any store
 * covered just by naming it. A new store is added here, in review, with the hook
 * that deletes it.
 */
// ADR 1235 A4: every `external:` entry carries an owner comment naming its ADR,
// and every `sql:` entry names a table both migration ladders create
// (test/adr1235-purge-hook-store-parity.test.ts).
export const PURGE_HOOK_EXTERNAL_STORES: ReadonlySet<string> = new Set([
  'external:analytics-files', // analytics, ADR 1192 / ADR 1226 D3: Parquet files under analytics/events/tenant=<tenant>/ and analytics/rollups/tenant=<tenant>/
  'external:media-blobs', // host, ADR 1168: media bytes under media/<tenant>/ in object storage
  'external:postgres-tenant-schema', // host, ADR 0867: the tenant's Postgres schema and large objects
  'external:replay-chunks', // analytics, ADR 0284: session-replay chunk blobs
  'external:secret-envelope-quarantine', // byok, ADR 1190: raw kv rows secret-envelope-quarantine:<store>:<key>
  'external:tenant-op-lock-rows', // host, ADR 1223: raw kv rows <family>:<tenant>[:generation]
  'sql:analytics_event_outbox', // analytics, ADR 1192
]);

/** Declare what a tenant purge hook deletes. Idempotent for identical facts. */
export function declarePurgeHook(decl: PurgeHookDeclaration): void {
  if (!decl.owner.trim() || !decl.description.trim()) throw new Error(`declarePurgeHook(${decl.id}): owner and description are required`);
  if (decl.covers.length === 0) throw new Error(`declarePurgeHook(${decl.id}): covers names nothing`);
  for (const c of decl.covers) {
    if (/^(external|sql):/.test(c)) {
      if (!PURGE_HOOK_EXTERNAL_STORES.has(c)) throw new Error(`declarePurgeHook(${decl.id}): "${c}" is not in PURGE_HOOK_EXTERNAL_STORES (dataCatalog.ts); add it there in review`);
      continue;
    }
    if (!/^[a-z0-9][a-z0-9._-]*(:[a-z0-9._-]+)*$/i.test(c)) throw new Error(`declarePurgeHook(${decl.id}): "${c}" is not a namespace, sql:<table> or external:<store>`);
  }
  const prior = PURGE_HOOK_DECLARATIONS.get(decl.id);
  const canon = (d: PurgeHookDeclaration): string => JSON.stringify([d.owner, d.description, [...d.covers].sort()]);
  if (prior && canon(prior) !== canon(decl)) throw new Error(`declarePurgeHook: "${decl.id}" is declared twice with different facts`);
  PURGE_HOOK_DECLARATIONS.set(decl.id, { ...decl, covers: [...decl.covers].sort() });
}

/** Every declared purge hook, by id. */
export function declaredPurgeHooks(): ReadonlyMap<string, PurgeHookDeclaration> {
  recordEntry('manifest:stores', '*');
  return PURGE_HOOK_DECLARATIONS;
}

/**
 * Join the live collection registry with the declarations. Sorted by namespace
 * so the committed file diffs cleanly. A declaration for a namespace that no
 * live collection registered is reported too (`declared: true, indexed: false`)
 * — a declared store that no longer exists is a finding, not a silent pass.
 */
export function buildDataCatalog(): DataCatalog {
  recordEntry('manifest:stores', '*');
  const registered = new Set(registeredHostExtNamespaces());
  const names = new Set([...registered, ...DECLARATIONS.keys()]);
  const entries: DataCatalogEntry[] = [...names].sort().map((namespace) => {
    const declaration = DECLARATIONS.get(namespace);
    return {
      namespace,
      declared: declaration !== undefined,
      owner: declaration?.owner ?? namespace.split(':')[0]!,
      indexed: hostExtNamespaceIndexed(namespace) ?? false,
      ...(registered.has(namespace) ? {} : { registered: false as const }),
      ...(declaration ? { declaration } : {}),
    };
  });
  const declared = entries.filter((e) => e.declared).length;
  return {
    version: 1,
    summary: {
      namespaces: entries.length,
      declared,
      undeclared: entries.length - declared,
      withPii: entries.filter((e) => (e.declaration?.pii.length ?? 0) > 0).length,
    },
    entries,
    ...(PURGE_HOOK_DECLARATIONS.size > 0 ? { purgeHooks: [...PURGE_HOOK_DECLARATIONS.values()].sort((a, b) => a.id.localeCompare(b.id)) } : {}),
    ...(TABLE_DECLARATIONS.size > 0 ? {
      tables: [...TABLE_DECLARATIONS.keys()].sort().map((namespace): DataCatalogEntry => {
        const declaration = TABLE_DECLARATIONS.get(namespace)!;
        return { namespace, declared: true, owner: declaration.owner, indexed: false, store: 'table', declaration };
      }),
    } : {}),
  };
}
