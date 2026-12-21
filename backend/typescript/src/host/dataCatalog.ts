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
import { DurableCollection, registeredHostExtNamespaces, hostExtNamespaceIndexed, setNamespaceRetentionWindow } from './hostExtPersistence.js';
import { registerCollectionSchema, type CollectionSchema } from './hostExtSchema.js';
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
}

const DECLARATIONS = new Map<string, CollectionDeclaration>();

const canonical = (d: CollectionDeclaration): string => JSON.stringify({
  owner: d.owner, description: d.description, tenantKey: d.tenantKey, pii: [...d.pii].sort(), erasure: d.erasure, eraser: d.eraser ?? null,
  retention: d.retention, references: [...(d.references ?? [])].map((r) => `${r.field}>${r.target}:${r.onDelete}${r.valuePrefix !== undefined ? `@${r.valuePrefix}` : ''}`).sort(),
  rowKey: d.rowKey ?? null,
  schema: d.schema ?? null,
});

/**
 * Attach a declaration to a namespace. Idempotent for an identical declaration;
 * throws for a conflicting one. Validates what it can at declaration time.
 */
export function declareCollection(namespace: string, decl: CollectionDeclaration): void {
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
  }
  if (decl.rowKey && decl.tenantKey !== 'id-prefix') throw new Error(`declareCollection(${namespace}): rowKey describes a tenant-prefixed key, so tenantKey must be 'id-prefix'`);
  const prior = DECLARATIONS.get(namespace);
  if (prior && canonical(prior) !== canonical(decl)) {
    throw new Error(`declareCollection: "${namespace}" is declared twice with different facts (owners: ${prior.owner}, ${decl.owner})`);
  }
  // ADR 1182 P5 — compiled now, so a malformed schema fails at import.
  if (decl.schema) registerCollectionSchema(namespace, decl.schema);
  DECLARATIONS.set(namespace, decl);
  // ADR 1220 D4 — a non-permanent class stamps `expires_at` = last write + window.
  setNamespaceRetentionWindow(namespace, r.kind === 'permanent' ? null : r.kind === 'scratch' ? r.hours * 3_600_000 : r.days * 86_400_000);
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
  'external:analytics-files', // analytics, ADR 1192: Parquet files under analytics/events/tenant=<tenant>/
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
  };
}
