/**
 * Host-extension durability helper (read-through, best-effort-hardened).
 *
 * Backs the host-extension stores (Kanban boards/cards, agent roster,
 * org-chart, RFC 0083 trigger bridge) with the generic `Storage` kv table —
 * but, unlike the previous boot-hydrate + in-memory write-back cache, this is
 * a READ-THROUGH, PER-ENTITY, SYNCHRONOUSLY-WRITTEN store:
 *
 *  - READ-THROUGH: every read hits storage, so a write made on one process is
 *    visible to every other process immediately (no boot-time snapshot that
 *    drifts). This is what makes a multi-instance deployment correct — the
 *    earlier cache forced a single instance.
 *  - PER-ENTITY: each entity is one row keyed `hostext:<name>:<id>`, so two
 *    concurrent writes to *different* entities never clobber each other (the
 *    prior whole-collection blob lost one of any two concurrent writes), and a
 *    mutation rewrites one row, not the whole collection.
 *  - SYNCHRONOUS: a write `await`s its `kvSet`/`kvDelete` before the service
 *    returns, closing the fire-and-forget data-loss window.
 *
 * FEAT-1 status (docs/steward/CODEBASE-ASSESSMENT.md) — the two concerns the audit raised
 * are addressed at the infrastructure level here:
 *  - OPTIMISTIC CONCURRENCY: `compareAndSwap()` below is a real cross-instance
 *    CAS (`If-Match`-equivalent) on a single entity — a service that needs
 *    last-writer-loses semantics reads, then swaps against the read value. (The
 *    plain `put()` remains last-writer-wins by design for the common
 *    no-contention path.)
 *  - SCOPED SCANS: `listByPrefix(idPrefix)` is a storage-level secondary-index
 *    read (ADR 0029) — a collection whose ids embed the dimensions
 *    (`${tenantId}:${entityId}`) turns a tenant query into a bounded scan of
 *    just that slice instead of `list()`'s full-collection scan + in-memory
 *    filter.
 *
 * Remaining per-feature work (not an infra gap): each feature still has to ADOPT
 * tenant-prefixed ids + call `listByPrefix('${tenantId}:')` to get the bounded
 * scan; collections that still call bare `list()` scan all tenants and filter in
 * the service layer (fine at demo scale, indexed by the kv primary key). That
 * adoption is a per-collection key-scheme + data-migration choice, not a change
 * to this helper.
 *
 * The Kanban SSE board-change fan-out is now CROSS-INSTANCE: see
 * `publishHostExtEvent`/`subscribeHostExtEvent` below, backed by the storage
 * pub/sub (Postgres LISTEN/NOTIFY; in-process emitter on sqlite).
 */

import type { KvFencedOp, KvWriteMeta, Storage } from '../storage/storage.js';
import { currentTenantOpLease, tenantOpGenerationKey, tenantOpLockFenced, tenantOpLockFenceUnsupported } from './tenantOpLock.js';
import { createLogger } from '../observability/logger.js';
import { checkValueSchema, observeReadSchema } from './hostExtSchema.js';
import { recordEntry } from './tracegateEntry.js';
import { HOSTEXT_INDEX_MAX_LIMIT, HOSTEXT_INDEX_STATE_KEY, checkHostExtIndexQuery, hostExtIndexName, hostExtIndexRowMatches, hostExtFlatProjection, nestHostExtProjection, type HostExtIndexSpec } from '../storage/hostExtIndexDdl.js';
import { isBackfillDone } from './backfill/backfillRunner.js';

const capLog = createLogger('hostext.value-cap');

/**
 * ADR 1180 (plan DOC-10 / BLOB-9) — the per-value size cap at the write seam.
 *
 * No single `host_ext_kv` value should exceed 256 KB: a feature-store row is read
 * whole on every `get()` and every `list()`, so one large value taxes every scan of
 * its namespace, and bytes belong in the blob store. `put`, `putIfAbsent` and
 * `compareAndSwap` measure the serialized row (UTF-8 bytes of the JSON) BEFORE any
 * write, marker included, and act by MODE:
 *
 *  - `enforce` — throw `HostExtValueTooLargeError`; nothing is written. The default
 *    ONLY under the test runner (`NODE_ENV=test` or `VITEST` set), so a new
 *    over-cap writer fails in the suite that exercises it rather than in a live
 *    install. A route that lets the throw escape answers HTTP 413
 *    `hostext_value_over_cap` (`middleware/errorEnvelope.ts`), never a generic 500.
 *  - `warn` — log `hostext_value_over_cap` (namespace, bytes, cap; never content)
 *    and write anyway. The default EVERYWHERE ELSE (dev, e2e, staging,
 *    production): live installs already hold such rows, and a large user write in
 *    a dev server must not turn into a failure the test suite never saw. The line
 *    is rate-limited to one per namespace per 5 minutes and carries `suppressed`
 *    (how many over-cap writes it stood for since the last line); an EXEMPT
 *    namespace logs at debug, since its large rows are known and expected.
 *  - `off` — no check.
 *
 * `OPENWOP_HOSTEXT_VALUE_CAP_MODE` overrides the mode and
 * `OPENWOP_HOSTEXT_VALUE_CAP_BYTES` the cap (a positive integer; anything else
 * keeps 262144). Both are read on every write, so a test can flip them.
 *
 * The namespaces in `HOSTEXT_VALUE_CAP_EXEMPT` are KNOWN to store larger values by
 * design today (each accepts, at its own validated limit, more than 256 KB); they
 * never throw and log at debug in `warn` mode. The list is shrink-only (`adr1180-value-cap.test.ts`): moving a namespace's
 * bytes to the blob store removes its row; nothing new is added to escape the cap.
 */
export const HOSTEXT_VALUE_CAP_DEFAULT_BYTES = 256 * 1024;

export const HOSTEXT_VALUE_CAP_EXEMPT: ReadonlyMap<string, string> = new Map([
  ['media:bytes', 'uploaded media bytes as base64 (media routes accept OPENWOP_MAX_UPLOAD_DECODED_BYTES, megabytes)'],
  ['media:asset', 'the legacy token-keyed byte rows share this prefix (inMemorySurfaces._legacyMediaBytes, base64 contentBase64)'],
  ['brand:asset-slot', 'brand asset bytes as base64, up to 512 KB decoded (brandAssets MAX_ASSET_BYTES)'],
  ['brand:font', 'font files as base64, up to 2 MiB decoded (brandFonts MAX_FONT_BYTES)'],
  ['cad:mesh', 'mesh files as base64, up to 4 MiB decoded (meshAssets MAX_MESH_BYTES)'],
  ['campaign-ops:intake-bytes', 'collaborator-supplied files as base64, up to an 8 MiB request (intake INTAKE_MAX_REQUEST_BYTES)'],
  ['agent:eval-suite', 'eval suites up to 512 KB of JSON (evals/suiteStore MAX_SUITE_BYTES)'],
  ['cms:page', 'page sections up to 975 kB (cmsService PAGE_SECTIONS_MAX_BYTES)'],
  ['cms:pageversion', 'a snapshot of a cms:page, so as large as the page'],
  ['cms:sharedsection', 'one CMS section with its locale overlays; a scheduleSim section is allowed 850,000 bytes base and overlays together (designSections DESIGN_MAX.simSectionBytes), and a page that uses it may reach 975 kB (cmsService PAGE_SECTIONS_MAX_BYTES)'],
  ['runartifact', 'inline run artifacts up to 1 MB (runArtifactStore MAX_INLINE_BYTES)'],
  ['documents:version', 'a document revision holds its full content, up to 1,000,000 characters (documentsService MAX.contentBytes, checked by boundString as string length)'],
  ['kb:document', 'a knowledge document holds its full source text, up to 400,000 characters (kbService MAX.text), plus an enrichment cache of up to 1000 prefixes of 400 characters each (MAX.chunksPerDoc x MAX_PREFIX_CHARS)'],
  ['roster', 'a roster entry carries its avatar as a data URI of up to 700,000 characters (routes/roster AVATAR_URL_MAX_LEN)'],
  ['entity:record', 'an entity record has no row-level size limit (bounded only by the 1 MB JSON body limit); a tutorial record alone may hold 256 Ki UTF-16 units of content (tutorialsService DOC_MAX_BYTES measures string length, not bytes) plus its envelope'],
  ['collab:snapshot', 'the base64 Yjs state of a collaboration room, so as large as the canvas it mirrors (canvas is exempt); only the 4 MiB websocket frame bound applies (OPENWOP_COLLAB_MAX_PAYLOAD_BYTES)'],
  ['collab:update', 'one fanned-out Yjs update as base64; a single frame may be up to 4 MiB (collabServer maxPayload), e.g. a paste or the first sync of a large canvas'],
  ['crm:lead-profile', 'a lead carries its routing history, up to 1 MiB (leadStore MAX_ROUTING_HISTORY_BYTES)'],
  ['canvas', 'canvas state has no write-side size limit; GC-CV-11 projected the tenant index because these rows carry large blobs'],
  ['canvas:version', 'a canvas version holds a full canvas snapshot (DATA-D8), so as large as the canvas'],
]);

export type HostExtValueCapMode = 'enforce' | 'warn' | 'off';

export function hostExtValueCapMode(): HostExtValueCapMode {
  const raw = (process.env.OPENWOP_HOSTEXT_VALUE_CAP_MODE ?? '').trim().toLowerCase();
  if (raw === 'enforce' || raw === 'warn' || raw === 'off') return raw;
  return process.env.NODE_ENV === 'test' || process.env.VITEST ? 'enforce' : 'warn';
}

export function hostExtValueCapBytes(): number {
  const n = Number(process.env.OPENWOP_HOSTEXT_VALUE_CAP_BYTES);
  return Number.isInteger(n) && n > 0 ? n : HOSTEXT_VALUE_CAP_DEFAULT_BYTES;
}

/** Thrown in `enforce` mode by a write whose serialized value exceeds the cap. */
export class HostExtValueTooLargeError extends Error {
  readonly code = 'hostext_value_over_cap';
  constructor(readonly namespace: string, readonly bytes: number, readonly cap: number) {
    super(`hostext '${namespace}': value is ${bytes} bytes, over the ${cap}-byte cap (ADR 1180 DOC-10). `
      + 'Store the bytes in the blob store and keep a reference here, or split the row.');
    this.name = 'HostExtValueTooLargeError';
  }
}

/** The cap check every write runs on its serialized row before touching storage. */
function checkValueSize(namespace: string, serialized: string): void {
  const mode = hostExtValueCapMode();
  if (mode === 'off') return;
  const cap = hostExtValueCapBytes();
  // Cheap reject first: UTF-8 is at most 3 bytes per UTF-16 unit, at least 1.
  if (serialized.length * 3 <= cap) return;
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes <= cap) return;
  const exempt = HOSTEXT_VALUE_CAP_EXEMPT.has(namespace);
  const refused = mode === 'enforce' && !exempt;
  countOverCap(namespace, bytes, exempt, refused);
  if (mode === 'warn') {
    logOverCap(namespace, bytes, cap, exempt);
    return;
  }
  if (refused) throw new HostExtValueTooLargeError(namespace, bytes, cap);
}

/**
 * ADR 1220 D2 / P1 — the per-process over-cap counters behind the Data Health
 * check `value-cap`. Counted only AFTER the size test, once per over-cap write,
 * exempt or not; `refused` is the subset `enforce` threw on. Sizes and counts
 * only, never content.
 */
interface ValueCapCount { overCap: number; refused: number; exempt: boolean; maxBytes: number; lastAt: string }
const capCounts = new Map<string, ValueCapCount>();
let capCountsSince = new Date().toISOString();

function countOverCap(namespace: string, bytes: number, exempt: boolean, refused: boolean): void {
  const c = capCounts.get(namespace) ?? { overCap: 0, refused: 0, exempt, maxBytes: 0, lastAt: '' };
  c.overCap += 1;
  if (refused) c.refused += 1;
  c.maxBytes = Math.max(c.maxBytes, bytes);
  c.lastAt = new Date().toISOString();
  capCounts.set(namespace, c);
}

export interface HostExtValueCapSnapshot {
  mode: HostExtValueCapMode;
  cap: number;
  /** When these counts started: this process's start, or the last test reset. */
  since: string;
  overCap: number;
  refused: number;
  /** Namespaces with an over-cap write, most writes first. */
  namespaces: Array<{ namespace: string; overCap: number; refused: number; exempt: boolean; maxBytes: number; lastAt: string }>;
}

export function hostExtValueCapSnapshot(): HostExtValueCapSnapshot {
  let overCap = 0; let refused = 0;
  const namespaces: HostExtValueCapSnapshot['namespaces'] = [];
  for (const [namespace, c] of capCounts) {
    overCap += c.overCap; refused += c.refused;
    namespaces.push({ namespace, ...c });
  }
  namespaces.sort((a, b) => b.refused - a.refused || b.overCap - a.overCap || a.namespace.localeCompare(b.namespace));
  return { mode: hostExtValueCapMode(), cap: hostExtValueCapBytes(), since: capCountsSince, overCap, refused, namespaces };
}

/** Warn-mode log rate limit: one line per namespace per window. */
export const HOSTEXT_VALUE_CAP_LOG_WINDOW_MS = 5 * 60_000;
const capLogWindows = new Map<string, { since: number; suppressed: number }>();

/** One `hostext_value_over_cap` line per namespace per window; the line carries
 *  `suppressed`, the over-cap writes the previous window swallowed. A hot
 *  namespace in a live install would otherwise log on every write. */
function logOverCap(namespace: string, bytes: number, cap: number, exempt: boolean): void {
  const now = Date.now();
  const win = capLogWindows.get(namespace);
  if (win && now - win.since < HOSTEXT_VALUE_CAP_LOG_WINDOW_MS) { win.suppressed += 1; return; }
  const fields = { namespace, bytes, cap, exempt, suppressed: win?.suppressed ?? 0 };
  if (exempt) capLog.debug('hostext_value_over_cap', fields);
  else capLog.warn('hostext_value_over_cap', fields);
  capLogWindows.set(namespace, { since: now, suppressed: 0 });
}

/** Test-only: forget the warn-mode log windows. */
export function __resetHostExtValueCapLog(): void {
  capLogWindows.clear();
  capCounts.clear();
  capCountsSince = new Date().toISOString();
}

let storageRef: Storage | null = null;

/** Wire the durability layer to the host's storage. Called once at boot. */
export function initHostExtPersistence(storage: Storage): void {
  storageRef = storage;
}

/** Test-only: drop the storage ref. */
export function __resetHostExtPersistence(): void {
  storageRef = null;
}

/** ADR 0823 D5 — whether host-ext persistence is bound at all. An authz check
 *  that reads host-ext rows uses this to tell "no store in this process" (no rows
 *  can exist) apart from "the store failed" (fail closed). */
export function isHostExtPersistenceInitialized(): boolean {
  return storageRef !== null;
}

/** ADR 1237 P2 — the bound storage as an identity key (never to read or write
 *  through), so a boot-time memo can be scoped to the storage it seeded rather
 *  than to the process. See storageScopedOnce.ts. */
export function hostExtStorageIdentity(): object | null {
  return storageRef;
}

/** Test-only: the bound storage handle, so route tests can assert persisted
 *  rows (e.g. server-side run.metadata stamps) the wire snapshot rightly omits. */
export function __hostExtStorage(): Storage | null {
  return storageRef;
}

/** ADR 0284 — the live-collection registry tenant teardown walks. Populated by the
 *  `DurableCollection` constructor (module-singleton instances, created at import). */
const HOSTEXT_COLLECTIONS: Array<{
  prefix: string;
  /** WF-ORGINV-1 — whether this collection maintains a `hostextidx:` tenant
   *  secondary index. The kvAgeOut seam consults this at registration time
   *  (tripwire) and at sweep time (delete via the collection so markers can
   *  never strand). */
  indexed: boolean;
  /** Marker-aware delete by row id (WF-ORGINV-1) — identical to a raw
   *  `kvDelete` for index-free collections, and additionally cleans the
   *  tenant-index marker for indexed ones. */
  deleteById: (id: string) => Promise<boolean>;
  /** ADR 1221 P3 — delete one row only while its stored text and version are
   *  still `expected` / `version`; the namespace's cascade runs after a real
   *  removal. Markers are left for read-side self-healing, as `compareAndDelete`. */
  compareAndDeleteRaw: (id: string, expected: string, version: number) => Promise<boolean>;
  purge: (tenantId: string) => Promise<number>;
  countFor: (tenantId: string, orgId?: string, skip?: (row: unknown) => boolean) => Promise<number>;
  /** ADR 1180 P3 — the row's tenant read through this collection's own
   *  validator and `tenantOf`; `null` when the collection has no `tenantOf`. */
  tenantFromRaw: ((raw: string) => string | null) | null;
  /** ADR 1237 P5 — the collection's own key functions, validator and write path,
   *  for the generated probes (`src/proofline/probes.ts`) only. */
  probe: HostExtCollectionProbe;
}> = [];

/** ADR 1237 P5 — what a generated probe needs to write one row the way the
 *  collection's own writer would: its id and tenant functions, its validator
 *  (to know whether a synthetic row would be read back at all), and `put`. */
export interface HostExtCollectionProbe {
  idOf: (item: unknown) => string;
  tenantOf: ((item: unknown) => string) | null;
  validate: ((parsed: unknown) => unknown) | null;
  put: (item: unknown) => Promise<void>;
}

/** ADR 1237 P5 — the probe surface of the live collection for `namespace`, if any.
 *  Probes only: production code writes through its own collection handle. */
export function hostExtCollectionProbe(namespace: string): HostExtCollectionProbe | null {
  return HOSTEXT_COLLECTIONS.find((c) => c.prefix === `hostext:${namespace}:`)?.probe ?? null;
}

/**
 * WF-SHARE-1 — delete cascades, keyed by NAMESPACE rather than by handle.
 *
 * This is a map and not a constructor field because a namespace can legitimately
 * have MORE THAN ONE `DurableCollection` handle over it, and the registry above
 * dedupes by prefix with last-construction-wins. Sharing has exactly that shape:
 * `links` (the live hash-keyed view) and `legacyLinksView` (the ADR 0448 P2
 * raw-token migration view) both name `sharing:link`, and the legacy one is
 * constructed second. With the cascade stored on the instance, the entry the
 * kvAgeOut sweep resolves was the hook-LESS one — so the frame-view cascade was
 * silently inert on the exact lane it was written for, while every direct
 * `links.delete()` still worked. It read as correct in review and failed only
 * under the retention test.
 *
 * A cascade is a fact about the DATA ("frame-view rows belong to a link row"),
 * so it belongs to the namespace: registered once, fired by whichever handle
 * performs the delete, and never cleared by a later hook-less construction.
 */
const HOSTEXT_DELETE_HOOKS = new Map<string, (id: string) => Promise<void>>();

/** ADR 1180 P1 — the `hostext:<name>:` key prefix of every collection constructed
 *  in this process, for measuring the feature store per namespace. A name can
 *  contain colons (`workflow:ownership`), so a key cannot be split into name and id
 *  without this list. Read-only: a fresh array each call. Collections constructed
 *  lazily (e.g. `queue:${name}`) appear once they exist. */
export function registeredHostExtPrefixes(): readonly string[] {
  return HOSTEXT_COLLECTIONS.map((c) => c.prefix);
}

/** ADR 1180 P3 — for the `ns`/`tenant_id` stamp backfill: the tenant of a stored
 *  row of the collection registered at `prefix`, read through that collection's
 *  validator and `tenantOf`. Returns `null` (never a guess) when the prefix is not
 *  registered, the collection declares no `tenantOf`, the value does not parse or
 *  validate, or `tenantOf` throws or yields an empty string. */
export function hostExtTenantOfRaw(prefix: string, raw: string): string | null {
  const c = HOSTEXT_COLLECTIONS.find((e) => e.prefix === prefix);
  return c?.tenantFromRaw ? c.tenantFromRaw(raw) : null;
}

/** ADR 1180 P3 / KV-3 (grade-data) — the names (not prefixes) of the registered
 *  collections that declare `tenantOf`: the namespaces whose rows the stamp
 *  backfill must also give a `tenant_id`. A fresh array each call. */
export function registeredTenantNamespaces(): readonly string[] {
  recordEntry('manifest:stores', '*');
  return HOSTEXT_COLLECTIONS.filter((c) => c.tenantFromRaw !== null).map((c) => c.prefix.slice('hostext:'.length, -1));
}

/** ADR 1179 — every handle constructed per namespace prefix, in construction order. */
const HOSTEXT_HANDLES = new Map<string, Array<{ indexed: boolean }>>();

/** Test-only (ADR 1237 P2): forget a probe collection a test constructed, so a
 *  warm worker's later files do not see it registered. Never a shipped namespace. */
export function __forgetHostExtCollectionForTests(namespace: string): void {
  const prefix = `hostext:${namespace}:`;
  const at = HOSTEXT_COLLECTIONS.findIndex((c) => c.prefix === prefix);
  if (at >= 0) HOSTEXT_COLLECTIONS.splice(at, 1);
  HOSTEXT_HANDLES.delete(prefix);
  HOSTEXT_DELETE_HOOKS.delete(prefix);
}

/** ADR 1179 — namespaces with more than one live handle, and whether their
 *  handles agree on tenant indexing. One handle per namespace is the rule; the
 *  registry slot (teardown, indexed purge) belongs to the LAST handle built, so
 *  two handles that disagree make teardown depend on import order. */
export function hostExtNamespacesWithSeveralHandles(): Array<{ namespace: string; handles: number; indexedAgree: boolean }> {
  const out: Array<{ namespace: string; handles: number; indexedAgree: boolean }> = [];
  for (const [prefix, hs] of HOSTEXT_HANDLES) {
    if (hs.length < 2) continue;
    out.push({ namespace: prefix.slice('hostext:'.length, -1), handles: hs.length, indexedAgree: hs.every((h) => h.indexed === hs[0]!.indexed) });
  }
  return out.sort((a, b) => a.namespace.localeCompare(b.namespace));
}

/** ADR 1169 — every `hostext:` namespace a live collection has registered, in
 *  registration order (namespace = the prefix without `hostext:` and the
 *  trailing `:`). The data catalog is built from this, so it is complete by
 *  construction for every collection constructed in this process. */
export function registeredHostExtNamespaces(): string[] {
  recordEntry('manifest:stores', '*');
  return HOSTEXT_COLLECTIONS.map((c) => c.prefix.slice('hostext:'.length, -1));
}

/** ADR 1169 — whether a registered collection keeps a tenant secondary index. */
export function hostExtNamespaceIndexed(namespace: string): boolean | undefined {
  recordEntry('manifest:stores', namespace);
  return HOSTEXT_COLLECTIONS.find((c) => c.prefix === `hostext:${namespace}:`)?.indexed;
}

/** WF-ORGINV-1 — the live collection registered for a `hostext:<name>:` prefix,
 *  if any (collections self-register at construction). Lets the kvAgeOut seam
 *  detect a tenant-indexed collection and delete THROUGH it (cleaning the
 *  `hostextidx:` marker) instead of deleting raw kv rows underneath it. */
export function hostExtCollectionForPrefix(
  prefix: string,
): { indexed: boolean; deleteById: (id: string) => Promise<boolean>; compareAndDeleteRaw: (id: string, expected: string, version: number) => Promise<boolean> } | null {
  const c = HOSTEXT_COLLECTIONS.find((e) => e.prefix === prefix);
  return c ? { indexed: c.indexed, deleteById: c.deleteById, compareAndDeleteRaw: c.compareAndDeleteRaw } : null;
}

/**
 * PMXWF-1 (ADR 0590) — feature-registered tenant-purge PRE-hooks. A feature
 * whose child rows carry NO tenant marker (neither `tenantOf` nor a JSON
 * `tenantId`) and are tenant-resolvable only through a PARENT row this walk
 * deletes (e.g. priority-matrix overlays keyed `listId::cardId`) registers a
 * purge here. Hooks run FIRST inside `purgeTenantHostExt` — before the generic
 * walk destroys the parent rows that are the children's only tenant resolution
 * — so EVERY teardown lane (account delete, the anon retention sweep, any
 * future caller) is covered at the one composition owner rather than per call
 * site (the KT-D1 `purgeTenantKanban` pre-step covers only the account lane).
 * A hook MUST be idempotent and strictly tenant-scoped. Hook failures
 * PROPAGATE: an incomplete purge must never report success.
 */
const TENANT_PURGE_HOOKS: Array<{ id: string; run: (tenantId: string) => Promise<number> }> = [];
/** ADR 1191 — the `onPurged` name a tenant purge hook's deletions are reported under. */
export const TENANT_PURGE_HOOK_PREFIX = 'purge-hook:';

/**
 * A tenant id that can lead a `${tenant}::…` composite key. `::` is the
 * delimiter, so a tenant id containing it could make one tenant's key prefix
 * match another's (ADR 0973 architect finding 6; shared with ADR 0977).
 */
export function keyableTenant(tenantId: string): boolean {
  return tenantId.length > 0 && !tenantId.includes('::');
}

/** The ids of every registered tenant purge hook, in registration order (the
 *  data-catalog test checks each one declared what it deletes, grade ENV-N4). */
export function registeredTenantPurgeHookIds(): string[] {
  recordEntry('manifest:stores', '*');
  return TENANT_PURGE_HOOKS.map((h) => h.id);
}

export function registerTenantPurgeHook(id: string, run: (tenantId: string) => Promise<number>): void {
  const existing = TENANT_PURGE_HOOKS.findIndex((h) => h.id === id);
  if (existing >= 0) TENANT_PURGE_HOOKS[existing] = { id, run }; // idempotent re-registration (test re-boots)
  else TENANT_PURGE_HOOKS.push({ id, run });
}

/** Best-effort JSON `tenantId` probe for rows whose collection has no `tenantOf`. */
function jsonTenantId(row: unknown): string | undefined {
  if (typeof row !== 'object' || row === null) return undefined;
  const t = (row as { tenantId?: unknown }).tenantId;
  return typeof t === 'string' ? t : undefined;
}

/**
 * The rows `countRowsFor` must examine for an org-scoped count — every row of the
 * collection, narrowed IN THE DATABASE to those whose raw JSON contains the org id's
 * text, when that narrowing is provably lossless.
 *
 * WHY (2026-09-26): `deleteOrg`'s refuse-while-populated guard pulled EVERY row of
 * EVERY collection into the app to count one org's rows — ~134k rows / ~60 MB on
 * production — and hit the Postgres statement timeout, so deleting any org 500'd.
 *
 * WHY IT CANNOT UNDERCOUNT: a row only counts when its JSON `orgId` equals `orgId`,
 * and `JSON.stringify` writes a printable-ASCII string with no `"` or `\` verbatim,
 * so every row that counts contains that exact text. The database filter is
 * therefore a SUPERSET — it can only drop rows that could not have counted — and the
 * exact filter below still decides. An org id outside that alphabet (whose JSON
 * spelling could differ from its raw text) takes the full scan, as does a backend
 * without `kvListContaining`. NOT the tenant index: it tolerates missing markers
 * (FU-DATA-1), and an undercount here would let a populated org be deleted.
 */
async function scanCandidates(prefix: string, orgId: string | undefined): Promise<ReadonlyArray<{ key: string; value: string }>> {
  const storage = requireStorage();
  const lossless = orgId !== undefined && /^[\x20-\x7e]+$/.test(orgId) && !/["\\]/.test(orgId);
  if (lossless && storage.kvListContaining) return storage.kvListContaining(prefix, orgId);
  return storage.kvList(prefix);
}

/** Best-effort JSON `orgId` probe (the RI-7 org-scoped guard uses it). */
function jsonOrgId(row: unknown): string | undefined {
  if (typeof row !== 'object' || row === null) return undefined;
  const o = (row as { orgId?: unknown }).orgId;
  return typeof o === 'string' ? o : undefined;
}

/**
 * Grade-data RI-7 — count a tenant's `host_ext_kv` rows scoped to `orgId` across
 * every live collection EXCEPT the excluded namespaces (the caller excludes its
 * own bookkeeping — e.g. `deleteOrg` excludes the access-control scaffolding it
 * legitimately deletes). Used as a refuse-while-populated guard, not a hot path.
 */
export async function countOrgHostExtRows(
  tenantId: string,
  orgId: string,
  excludeNamespacePrefixes: readonly string[] = [],
  /** Rows to leave out, judged in the same read as the count. */
  skip?: (namespace: string, row: unknown) => boolean,
): Promise<number> {
  if (!tenantId || !orgId) return 0;
  let total = 0;
  for (const c of HOSTEXT_COLLECTIONS) {
    if (excludeNamespacePrefixes.some((p) => c.prefix.startsWith(`hostext:${p}`))) continue;
    total += await c.countFor(tenantId, orgId, skip && ((row) => skip(c.prefix.slice('hostext:'.length, -1), row)));
  }
  return total;
}

/**
 * ADR 0284 — delete every `host_ext_kv` row a tenant owns, across (1) all LIVE
 * `DurableCollection`s (walked via the self-registration above — no hand-kept
 * manifest to forget) and (2) GHOST namespaces no live collection owns (rows left
 * behind by retired features), matched on their JSON `tenantId`. The account-
 * deletion flow calls this beside `storage.deleteAllTenantData` (the SQL half).
 * Idempotent and resumable: a re-run finds nothing left. Fail-closed on a falsy
 * tenant. A LIVE collection's `hostextidx:` markers are now swept by KEY
 * (GEN-1d — `purgeTenantRows` clears the `hostextidx:<name>:<tenant>:` slice even
 * for stale markers the content scan can't reach). Accepted residue (documented in
 * the ADR): `hostextidx:` markers of GHOST namespaces no live collection owns, and
 * non-`hostext:` host markers (e.g. seed-claim CAS rows) — marker-only rows with no
 * payload and no registered collection to drive the key sweep.
 */
export async function purgeTenantHostExt(
  tenantId: string,
  /** ADR 1191 — told each live namespace this purge deleted rows from, so the
   *  teardown compare can list the ones the catalog does not declare. A
   *  registered tenant purge hook that deleted rows is reported as
   *  `purge-hook:<hook id>`. */
  opts: { onPurged?: (namespace: string, rows: number) => void } = {},
): Promise<{ deleted: number; ghostRows: number; collections: number }> {
  if (!tenantId) return { deleted: 0, ghostRows: 0, collections: 0 };
  let deleted = 0;
  let collections = 0;
  // PMXWF-1 — feature pre-hooks FIRST, while the parent rows that resolve the
  // tenant for markerless child rows still exist. Failures propagate (an
  // incomplete purge must not report success).
  for (const hook of TENANT_PURGE_HOOKS) {
    const n = await hook.run(tenantId);
    deleted += n;
    // ADR 1191 review (LOW) — a hook's deletions are reported too, under
    // `purge-hook:<id>`: a hook names no collection, so the teardown compare
    // lists it as undeclared unless `<id>` is itself a declared namespace.
    if (n > 0) { try { opts.onPurged?.(`${TENANT_PURGE_HOOK_PREFIX}${hook.id}`, n); } catch { /* an observer never affects the purge */ } }
  }
  for (const c of HOSTEXT_COLLECTIONS) {
    const n = await c.purge(tenantId);
    if (n > 0) {
      deleted += n; collections += 1;
      try { opts.onPurged?.(c.prefix.slice('hostext:'.length, -1), n); } catch { /* an observer never affects the purge */ }
    }
  }
  let ghostRows = 0;
  const live = HOSTEXT_COLLECTIONS.map((c) => c.prefix);
  // (`hostextidx:`/`hostextidxmeta:` keyspaces don't match the `hostext:` prefix —
  // the scan sees content rows only.) ADR 1110 — paged, and a live namespace is skipped
  // as a key RANGE (jump past it), so a huge live collection is never read here.
  const storage = requireStorage();
  const ghost = async (key: string, value: string): Promise<void> => {
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { return; }
    if (jsonTenantId(parsed) !== tenantId) return;
    if (await kvWriteDelete('hostext', key)) ghostRows += 1;
  };
  if (!storage.kvListPage) {
    for (const { key, value } of await storage.kvList('hostext:')) {
      if (live.some((p) => key.startsWith(p))) continue; // handled above
      await ghost(key, value);
    }
  } else {
    let after: string | undefined;
    for (;;) {
      const rows = await storage.kvListPage('hostext:', { ...(after !== undefined ? { after } : {}), limit: 500 });
      if (rows.length === 0) break;
      let jumped = false;
      for (const { key, value } of rows) {
        after = key;
        const livePrefix = live.find((p) => key.startsWith(p));
        // A live namespace is handled above: jump past its whole key range.
        if (livePrefix) { after = `${livePrefix}\uffff`; jumped = true; break; }
        await ghost(key, value);
      }
      if (!jumped && rows.length < 500) break;
    }
  }
  return { deleted, ghostRows, collections };
}

/*
 * ADR 1223 D3 — THE feature-store write path. Every `host_ext_kv` write this
 * file makes goes through `writeKv` (the typed `kvWrite*` wrappers below only
 * narrow its result). When the current async context holds a tenant operation
 * lease that is FENCED and still OPEN, the write runs as `Storage.kvFenced`
 * against the lock's generation row, so a holder whose lock a newer holder took
 * cannot write (`TenantOpLockLostError`, nothing written). Otherwise it is the
 * plain method, exactly as before. A fenced lease on a backend without
 * `kvFenced` writes unfenced and logs `tenant_op_lock_fence_unsupported` once.
 * `adr1223-lock-fence.test.ts` refuses any other `.kv{Set,Delete,
 * CompareAndSwap,CompareAndDelete,Fenced}(` call in this file.
 */
// fence-helper:begin
async function writeKv(namespace: string, op: KvFencedOp): Promise<boolean | { swapped: boolean; actual: string | null }> {
  const storage = requireStorage();
  const lease = currentTenantOpLease();
  if (lease !== undefined && lease.fenced && lease.open) {
    if (storage.kvFenced) {
      const out = await storage.kvFenced({ key: tenantOpGenerationKey(lease.key), expected: lease.fenceValue }, op);
      if (out.fenced) throw tenantOpLockFenced(lease, namespace);
      return out.result;
    }
    tenantOpLockFenceUnsupported(lease);
  }
  switch (op.kind) {
    case 'set': await storage.kvSet(op.key, op.value, op.meta); return true;
    case 'delete': return storage.kvDelete(op.key);
    case 'cad': return storage.kvCompareAndDelete(op.key, op.expected, op.expectedVersion);
    case 'cas': return storage.kvCompareAndSwap(op.key, op.expected, op.next, op.meta, op.expectedVersion);
  }
}
// fence-helper:end

function boolResult(r: boolean | { swapped: boolean; actual: string | null }): boolean {
  if (typeof r !== 'boolean') throw new Error('hostext: a delete returned a swap result');
  return r;
}

function swapResult(r: boolean | { swapped: boolean; actual: string | null }): { swapped: boolean; actual: string | null } {
  if (typeof r === 'boolean') throw new Error('hostext: a compare-and-swap returned a boolean');
  return r;
}

async function kvWriteSet(namespace: string, key: string, value: string, meta?: KvWriteMeta): Promise<void> {
  await writeKv(namespace, { kind: 'set', key, value, ...(meta !== undefined ? { meta } : {}) });
}

async function kvWriteDelete(namespace: string, key: string): Promise<boolean> {
  return boolResult(await writeKv(namespace, { kind: 'delete', key }));
}

async function kvWriteCompareAndDelete(namespace: string, key: string, expected: string, expectedVersion?: number): Promise<boolean> {
  return boolResult(await writeKv(namespace, { kind: 'cad', key, expected, ...(expectedVersion !== undefined ? { expectedVersion } : {}) }));
}

async function kvWriteCompareAndSwap(
  namespace: string, key: string, expected: string | null, next: string, meta?: KvWriteMeta, expectedVersion?: number,
): Promise<{ swapped: boolean; actual: string | null }> {
  return swapResult(await writeKv(namespace, {
    kind: 'cas', key, expected, next,
    ...(meta !== undefined ? { meta } : {}),
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
  }));
}

function requireStorage(): Storage {
  if (!storageRef) {
    throw new Error('host-ext persistence not initialized — call initHostExtPersistence() at boot');
  }
  return storageRef;
}

/** The bound host-ext storage, or throw if boot hasn't wired it. Public
 *  accessor for host-side services that need `Storage` but aren't handed it
 *  through a route's deps (e.g. the assistant ensuring its seeded agent via
 *  the demo seeder). */
export function hostExtStorage(): Storage {
  return requireStorage();
}

/**
 * Cross-instance live-event fan-out for the host-ext surfaces (e.g. the Kanban
 * SSE board-change push). Delegates to the storage pub/sub — LISTEN/NOTIFY on
 * Postgres (every instance), an in-process emitter on sqlite (single node) —
 * so a mutation on one instance reaches SSE clients on every instance.
 */
export async function publishHostExtEvent(channel: string, payload: string): Promise<void> {
  await requireStorage().publish(channel, payload);
}

export async function subscribeHostExtEvent(
  channel: string,
  handler: (payload: string) => void,
): Promise<() => Promise<void>> {
  return requireStorage().subscribe(channel, handler);
}

/**
 * ADR 1180 P5 (D4 step 2) — the row version each entity object was READ at.
 *
 * `compareAndSwap(expected, next)` takes the expected ROW OBJECT, and has
 * hundreds of callers, so the version travels beside the object instead of
 * through the signature: a read through the collection (`get`, `list`,
 * `listByPrefix`, and every path built on them) records the version its own
 * SELECT returned against the object it hands back, and a later CAS or
 * compare-and-delete of THAT object passes it to storage, which then requires
 * `version = $v AND v = $text`. An object the collection did not hand out (a
 * spread copy, a JSON round-trip, a row from a paged or projected read) has no
 * entry, and the compare stays text only, as before.
 *
 * Module-level, not per instance, so two handles over one namespace (a legacy
 * view beside the production handle) share it; each entry carries the full row
 * key, so an object handed to a different key's CAS never lends it a version.
 * Weak, so nothing is retained past the caller's own reference. Entries are
 * dropped when this process writes the object (`put`) and advanced on a
 * version-guarded swap, so a caller's own write never makes its next CAS stale.
 *
 * ONE-SHOT (review, ADR 1180): the first `compareAndSwap` / `compareAndDelete`
 * that uses an object as `expected` CONSUMES its entry, won or lost. One object
 * can reach two callers (a single-flight read that hands every waiter the same
 * resolved promise, a per-request memo), and the collection cannot tell. With
 * a reusable entry, the second caller's CAS was refused whenever the first one's
 * write left the text unchanged but moved the version: a conflict over a read
 * the second caller did not own. Consumed, the first CAS is version-checked and
 * every later CAS of the same object compares text only, which is exactly the
 * pre-P5 behaviour and never a false refusal.
 */
const READ_VERSIONS = new WeakMap<object, { key: string; version: number }>();

function rememberVersion(item: unknown, key: string, version: number): void {
  if (typeof item === 'object' && item !== null && Number.isSafeInteger(version)) READ_VERSIONS.set(item, { key, version });
}

function forgetVersion(item: unknown): void {
  if (typeof item === 'object' && item !== null) READ_VERSIONS.delete(item);
}

function versionReadAt(item: unknown, key: string): number | undefined {
  if (typeof item !== 'object' || item === null) return undefined;
  const seen = READ_VERSIONS.get(item);
  return seen !== undefined && seen.key === key ? seen.version : undefined;
}

/** The version `item` was read at under `key`, removing the entry (see ONE-SHOT
 *  above). Only a CAS or compare-and-delete takes it this way. */
function takeVersionReadAt(item: unknown, key: string): number | undefined {
  const version = versionReadAt(item, key);
  if (version !== undefined) forgetVersion(item);
  return version;
}

/** Test-only: the version the collection recorded for `item` under `key`. */
export function __readVersionOf(item: unknown, key: string): number | undefined {
  return versionReadAt(item, key);
}

/**
 * ADR 1220 D4 (RET-3) — the expiry a primary-row write stamps in
 * `host_ext_kv.expires_at`, decided per namespace:
 *  1. a registered `expiresOf(row)` → that instant (`null` clears it; media,
 *     ADR 1219 D4);
 *  2. else the namespace's declared retention class, when it is not
 *     `permanent` → now + its window (`last write + window`, the age ADR 1177
 *     reports; every write refreshes it);
 *  3. else nothing: the stored value is kept.
 * Marker rows (`hostextidx:`) are written without meta and never carry one.
 *
 * Nothing deletes by `expires_at` yet: ADR 1221's sweep is the reader, and it
 * re-checks the current class and `updated_at` before it deletes, so a stale
 * stamp can never delete early. The data catalog fills the class half from
 * `declareCollection` (it imports this module, so the map lives here).
 */
const EXPIRY_WINDOW_MS = new Map<string, number>();
const EXPIRES_OF = new Map<string, (row: unknown) => string | null | undefined>();

/** Called by `declareCollection`: the namespace's retention window in ms, or
 *  `null` for `permanent` (which stamps nothing). */
export function setNamespaceRetentionWindow(ns: string, windowMs: number | null): void {
  if (windowMs === null) EXPIRY_WINDOW_MS.delete(ns);
  else EXPIRY_WINDOW_MS.set(ns, windowMs);
}

/** ADR 1220 D3 / P8a — each namespace's declared indexes, by index name. Set by
 *  `declareCollection` (the catalog imports this module, not the reverse). */
const NAMESPACE_INDEXES = new Map<string, ReadonlyMap<string, HostExtIndexSpec>>();

export function setNamespaceIndexes(ns: string, specs: readonly HostExtIndexSpec[]): void {
  if (specs.length === 0) NAMESPACE_INDEXES.delete(ns);
  else NAMESPACE_INDEXES.set(ns, new Map(specs.map((x) => [x.name, x])));
}

/** ADR 1220 D3 / P8a — a query on one declared index. Equality on the declared
 *  fields in order, one optional range on the declared `order` field. */
export interface ListByIndexOptions {
  /** The row's tenant (omit only for a host-global collection). */
  tenantId?: string;
  equals: readonly string[];
  range?: { gte?: string; lt?: string };
  /** The `next` of the previous page. Opaque. */
  after?: string;
  /** 1 to 500. */
  limit: number;
}

export interface ListByIndexPage<T> { items: T[]; next?: string }

/** How long a reading of the index state and the namespace conversion is trusted. */
const INDEX_GATE_TTL_MS = 60_000;
let indexGate: { at: number; storage: Storage; ready: ReadonlySet<string>; nsStamped: boolean } | null = null;

/** Test-only: forget the cached gate, so a test that changes the state reads it now. */
export function __resetIndexGateForTests(): void { indexGate = null; }

/** D3's gate, for the backends that have an indexed read: the reconciler recorded
 *  the index `ready`, and `kv-namespace-stamp` is done (an unstamped row has no
 *  `ns`, so the partial index cannot see it). Read at most once a minute. */
async function indexReadable(storage: Storage, indexName: string): Promise<boolean> {
  const now = Date.now();
  if (!indexGate || indexGate.storage !== storage || now - indexGate.at > INDEX_GATE_TTL_MS) {
    let ready = new Set<string>();
    try {
      const raw = await storage.kvGet(HOSTEXT_INDEX_STATE_KEY);
      const state = raw ? JSON.parse(raw) as { indexes?: Record<string, { status?: string }> } : null;
      ready = new Set(Object.entries(state?.indexes ?? {}).filter(([, e]) => e.status === 'ready').map(([n]) => n));
    } catch { /* unreadable state: the slow path is always correct */ }
    // The id is KV_NAMESPACE_BACKFILL_ID (`backfill/kvNamespaceBackfill.ts`), named
    // here as a literal because that module imports this one.
    let nsStamped = await isBackfillDone(storage, 'kv-namespace-stamp').catch(() => false);
    // ADR 1220 D3 condition 3: where the backend keeps a JSONB copy (Postgres), the
    // copy must be filled (`kv-json-copy`) and verified (`kv-json-verify`, ADR 1180
    // D5) before a read matches on it. Literal ids, for the same cycle reason.
    if (nsStamped && storage.kvClearStaleJsonCopyBatch) {
      nsStamped = await isBackfillDone(storage, 'kv-json-copy').catch(() => false)
        && await isBackfillDone(storage, 'kv-json-verify').catch(() => false);
    }
    indexGate = { at: now, storage, ready, nsStamped };
  }
  return indexGate.nsStamped && indexGate.ready.has(indexName);
}

/** The same predicate as the SQL, in Node (`hostExtIndexRowMatches`, shared with
 *  the Postgres no-copy leg). */
function matchesIndexQuery(row: unknown, spec: HostExtIndexSpec, q: ListByIndexOptions): boolean {
  return hostExtIndexRowMatches(spec, q, row);
}

const encodeCursor = (key: string): string => Buffer.from(key, 'utf8').toString('base64url');
const decodeCursor = (cursor: string): string => Buffer.from(cursor, 'base64url').toString('utf8');

/** A namespace whose rows carry their own expiry (ADR 1219 D4). It wins over
 *  the class window. Return `null` to clear, `undefined` to keep. */
export function registerExpiresOf<T>(ns: string, expiresOf: (row: T) => string | null | undefined): void {
  EXPIRES_OF.set(ns, expiresOf as (row: unknown) => string | null | undefined);
}

/** ADR 1221 D2 — whether `ns` has a row-declared expiry (`registerExpiresOf`). */
export function hasRowDeclaredExpiry(ns: string): boolean {
  return EXPIRES_OF.has(ns);
}

/**
 * ADR 1219 D4 / P6 — a namespace whose expired rows point at content outside kv
 * (media's blob objects) is removed by its owner, never by a plain kv delete.
 * The owner registers one handler; the row-expiry sweep
 * (`runRowExpirySweepOnce`, `retentionClassSweep.ts`) pages the rows whose
 * `expires_at` has passed and hands each key to it. The handler re-reads the
 * row and decides on what it holds NOW, so a row extended after the page was
 * read is kept: it returns `true` only when it removed the row.
 *
 * `held` is the set of tenants under a retention hold. The sweep already skips
 * rows whose `tenant_id` column names one, but a namespace without `tenantOf`
 * (media) stores no tenant column, so its rows reach the handler either way.
 * The handler MUST read the row's own tenant and return `false` without
 * removing anything when that tenant is in `held`.
 */
export type RowExpiryHandler = (key: string, nowMs: number, held: ReadonlySet<string>) => Promise<boolean>;
const ROW_EXPIRY_HANDLERS = new Map<string, RowExpiryHandler>();
export function registerRowExpiryHandler(ns: string, handler: RowExpiryHandler): void {
  ROW_EXPIRY_HANDLERS.set(ns, handler);
}
export function rowExpiryHandlers(): ReadonlyMap<string, RowExpiryHandler> {
  return new Map(ROW_EXPIRY_HANDLERS);
}

/** ADR 1220 D4 / P4 — what the `kv-expiry-stamp` conversion reaches: the
 *  class windows (ms) of namespaces with no `expiresOf`, and the namespaces
 *  that compute their own expiry. `expiresOf` wins over a class window, as in
 *  {@link namespaceExpiresAt}. */
export function expiryStampTargets(): { windows: ReadonlyMap<string, number>; computed: ReadonlyMap<string, (row: unknown) => string | null | undefined> } {
  const windows = new Map<string, number>();
  for (const [ns, ms] of EXPIRY_WINDOW_MS) if (!EXPIRES_OF.has(ns)) windows.set(ns, ms);
  return { windows, computed: new Map(EXPIRES_OF) };
}

/** The `expiresAt` a primary-row write of `row` in `ns` carries (see above). */
export function namespaceExpiresAt(ns: string, row: unknown, now: number = Date.now()): string | null | undefined {
  const own = EXPIRES_OF.get(ns);
  if (own) return own(row);
  const windowMs = EXPIRY_WINDOW_MS.get(ns);
  return windowMs === undefined ? undefined : new Date(now + windowMs).toISOString();
}

/**
 * A read-through, per-entity durable collection. `name` may contain `:` to
 * namespace sub-collections (e.g. `kanban:board`). `idOf` extracts an entity's
 * stable id (the row key suffix).
 */
export class DurableCollection<T> {
  /**
   * @param validate OPTIONAL runtime validator (DEBT-7). When provided, every
   *   row read from storage is run through it instead of a blind `as T` cast,
   *   so a corrupt / schema-drifted persisted row is rejected (returns null /
   *   skipped) rather than flowing into the app as a malformed `T`. Collections
   *   that want input validation at the persistence boundary pass a predicate
   *   (e.g. an Ajv validator or a hand-written type guard).
   */
  /**
   * @param tenantOf OPTIONAL (GOV-1 / FEAT-1). When provided, the collection maintains a
   *   TENANT SECONDARY INDEX in a separate `hostextidx:` keyspace — a marker per row keyed
   *   `${tenantId}:${id}` — so `listForTenantIndexed(tenantId)` is a BOUNDED scan of just
   *   that tenant's slice instead of `list()`'s full-collection scan + in-memory filter.
   *   Crucially this does NOT re-key the primary rows (`key(id)` is unchanged), so there is
   *   no data migration on the primary store and no data-loss risk: the worst case is a
   *   missing marker (the row is simply not enumerated this pass — retention is delayed, not
   *   lost; `ensureTenantIndex()` backfills) or a stale marker (a harmless skip).
   */
  constructor(
    private readonly name: string,
    private readonly idOf: (item: T) => string,
    private readonly validate?: (parsed: unknown) => T | null,
    private readonly tenantOf?: (item: T) => string,
    /**
     * OPTIONAL (GC-CV-11). When set, the tenant-index MARKER stores a small
     * identity PROJECTION of the row (`{id, p}`) alongside the id, so
     * `listForTenantProjected(tenantId)` returns those projections WITHOUT
     * reading + decoding the full primary rows — the fix for listing a tenant
     * whose rows carry large blobs (e.g. `canvas.state`). Opt-in per collection:
     * collections without it keep the bare-id marker, unchanged. Backward- and
     * forward-compatible: a legacy bare-id marker is transparently upgraded on
     * the next projected read (self-heal), and `listForTenantIndexed` reads the
     * id out of either marker shape.
     */
    private readonly indexProjection?: (item: T) => Record<string, unknown>,
    /**
     * WF-SHARE-1 — OPTIONAL sidecar cascade, fired AFTER a row is removed by
     * `delete()`. It exists because a collection can be reclaimed by paths its
     * owning feature never calls: the kvAgeOut tick (`deleteById`), tenant
     * teardown (`purgeTenantRows`), or a sibling feature's cascade. Sharing's
     * per-link `sharing:frameview` rows were previously reclaimed only by the
     * feature's own bespoke sweep, so moving that sweep onto the sanctioned
     * retention lane would have turned the analytics rows into the new orphans.
     *
     * Contract, stated because all three halves matter: it runs ONLY when the row
     * actually existed; it MAY THROW (a cascade that fails silently is how orphans
     * are minted — callers that must not fail, like the kvAgeOut tick, already wrap
     * their sweep); and it is registered per NAMESPACE, so EVERY handle over this
     * namespace fires it, including ones constructed later without it (see
     * `HOSTEXT_DELETE_HOOKS` above for the aliasing that makes that necessary).
     * Keep the handler bounded and idempotent: a re-delete of an already-gone row
     * does not fire it.
     */
    private readonly onDeleted?: (id: string) => Promise<void>,
    /**
     * ADR 1110 — OPTIONAL shape facts that let teardown stay bounded on a huge collection.
     *  - `tenantKeyed`: every id starts with `${tenantId}:` (the tenant as a raw,
     *    colon-bounded segment), so a tenant's rows are ONE key range: teardown deletes
     *    that range a page at a time instead of reading the whole collection.
     *  - `derived`: the rows are an index of other rows (rebuilt from them), never an
     *    org's own data, so the refuse-while-populated org guard does not count them.
     */
    private readonly shape: { tenantKeyed?: boolean; derived?: boolean } = {},
  ) {
    // ADR 0284 — every collection self-registers so tenant teardown can walk the
    // full live surface with no hand-kept manifest (complete by construction, the
    // same rationale as tenantMigration's schema introspection). Deduped by
    // namespace so a re-constructed collection (all are module singletons today;
    // this guards a future dynamic construction) replaces its slot instead of
    // stacking registry entries.
    const prefix = `hostext:${name}:`;
    const at = HOSTEXT_COLLECTIONS.findIndex((c) => c.prefix === prefix);
    const entry = {
      prefix,
      indexed: this.tenantOf !== undefined,
      deleteById: (id: string) => this.delete(id),
      compareAndDeleteRaw: (id: string, expected: string, version: number) => this.compareAndDeleteRaw(id, expected, version),
      purge: (tenantId: string) => this.purgeTenantRows(tenantId),
      countFor: (tenantId: string, orgId?: string, skip?: (row: unknown) => boolean) => (this.shape.derived ? Promise.resolve(0) : this.countRowsFor(tenantId, orgId, skip)),
      tenantFromRaw: this.tenantOf ? (raw: string) => this.tenantFromRaw(raw) : null,
      probe: {
        idOf: (item: unknown) => this.idOf(item as T),
        tenantOf: this.tenantOf ? (item: unknown) => this.tenantOf!(item as T) : null,
        validate: this.validate ? (parsed: unknown) => this.validate!(parsed) : null,
        put: (item: unknown) => this.put(item as T),
      },
    };
    if (at >= 0) HOSTEXT_COLLECTIONS[at] = entry; else HOSTEXT_COLLECTIONS.push(entry);
    // ADR 1179 — record every handle, so a second handle over one namespace is
    // visible (the slot above is replaced by whichever module loaded last).
    HOSTEXT_HANDLES.set(prefix, [...(HOSTEXT_HANDLES.get(prefix) ?? []), { indexed: entry.indexed }]);
    // Namespace-scoped, and deliberately SET-ONLY: a later handle over the same
    // namespace that declares no cascade must not silently remove one.
    if (this.onDeleted) HOSTEXT_DELETE_HOOKS.set(prefix, this.onDeleted);
  }

  private key(id: string): string {
    return `hostext:${this.name}:${id}`;
  }

  private prefix(): string {
    return `hostext:${this.name}:`;
  }

  // --- tenant secondary index (separate keyspace so `list()`/`listByPrefix` never see it) ---
  private idxKey(tenantId: string, id: string): string {
    // FU-DATA-4 — a `tenantOf` that probes a missing field at runtime would mint a
    // bogus `hostextidx:<name>:undefined:<id>` marker slice; throw instead so the
    // defective write fails loud at the source.
    if (typeof tenantId !== 'string' || tenantId.length === 0) {
      throw new Error(`hostext '${this.name}': tenantOf produced a non-string/empty tenantId for index marker '${id}'`);
    }
    return `hostextidx:${this.name}:${tenantId}:${id}`;
  }
  private idxPrefix(tenantId: string): string {
    return `hostextidx:${this.name}:${tenantId}:`;
  }
  private get backfillKey(): string {
    return `hostextidxmeta:${this.name}:backfilled`;
  }

  /**
   * ADR 1180 P2 — the `host_ext_kv` columns a PRIMARY-row write stamps: `ns` is
   * this collection's name (unparseable from the key, since names hold colons),
   * and `tenant_id` is `tenantOf(item)` only when the collection declares one
   * (never guessed from the JSON). `hostextidx:` marker rows are written WITHOUT
   * meta, so their `ns` stays NULL: a marker is index scaffolding, not a row of
   * the collection, and an `ns` equal to the collection's would double-count it
   * in every `(ns, tenant_id)` read. They retire in Wave 4 (ADR 1180 D4).
   */
  private writeMeta(item: T): KvWriteMeta {
    const tenantId = this.tenantOf ? this.tenantOf(item) : undefined;
    const meta: KvWriteMeta = typeof tenantId === 'string' && tenantId.length > 0 ? { ns: this.name, tenantId } : { ns: this.name };
    const expiresAt = namespaceExpiresAt(this.name, item);
    if (expiresAt !== undefined) meta.expiresAt = expiresAt;
    return meta;
  }

  /** ADR 1180 P3 — `tenantOf` of a stored value, or `null` when it cannot be
   *  KNOWN: no `tenantOf`, unparseable or invalid JSON, a throw, or an empty id. */
  private tenantFromRaw(raw: string): string | null {
    if (!this.tenantOf) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      const row = this.validate ? this.validate(parsed) : (parsed as T);
      if (row === null || row === undefined) return null;
      const t = this.tenantOf(row);
      return typeof t === 'string' && t.length > 0 ? t : null;
    } catch {
      return null;
    }
  }

  /** The marker VALUE for a row (GC-CV-11): the bare id, or `{id, p}` JSON when
   *  this collection projects into its index. */
  private markerValue(item: T): string {
    const id = this.idOf(item);
    return this.indexProjection ? JSON.stringify({ id, p: this.indexProjection(item) }) : id;
  }

  /** Read a marker value into `{ id, p? }`, tolerating BOTH shapes: a bare id
   *  string (legacy / non-projecting collections) and the `{id, p}` JSON. */
  private parseMarker(value: string): { id: string; p?: Record<string, unknown> } {
    if (value.startsWith('{')) {
      try {
        const o = JSON.parse(value) as { id?: unknown; p?: unknown };
        if (typeof o.id === 'string') return { id: o.id, ...(o.p && typeof o.p === 'object' ? { p: o.p as Record<string, unknown> } : {}) };
      } catch { /* fall through — treat as a bare id */ }
    }
    return { id: value };
  }

  /** Parse one stored row, applying the optional validator. */
  private decode(raw: string): T | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    observeReadSchema(this.name, parsed); // ADR 1182 DOC-7 — a read counts and logs a mismatch, never fails on it
    return this.validate ? this.validate(parsed) : (parsed as T);
  }

  /**
   * ADR 1190 review — one row exactly as stored, undecoded; `null` only when it
   * is absent. `get` returns `null` for a row that is not JSON too, so a caller
   * that must tell damage from a missing row reads this instead.
   */
  async getRaw(id: string): Promise<string | null> {
    return requireStorage().kvGet(this.key(id));
  }

  /**
   * ADR 1190 review — compare-and-swap one row on its exact stored bytes
   * (`expectedRaw`, as {@link getRaw} returned them) to `nextRaw`. Never inserts.
   * Only for collections without a tenant index: it writes no index marker.
   */
  async compareAndSwapRaw(id: string, expectedRaw: string, nextRaw: string): Promise<boolean> {
    if (this.tenantOf) throw new Error(`hostext '${this.name}': compareAndSwapRaw is only for collections without a tenant index`);
    checkValueSchema(this.name, nextRaw); // ADR 1182 DOC-7 (grade fix CS-3) — the raw lane is checked like every other write
    return (await kvWriteCompareAndSwap(this.name, this.key(id), expectedRaw, nextRaw)).swapped;
  }

  /** Read one entity by id (read-through). */
  async get(id: string): Promise<T | null> {
    const key = this.key(id);
    // ADR 1180 P5 — the version rides the same one read, through a callback
    // rather than a second method, so every wrapper or test double of `kvGet`
    // still sees (and can still intercept) this read. One that does not forward
    // the callback leaves the object unversioned: its CAS stays text-only.
    let version: number | undefined;
    const raw = await requireStorage().kvGet(key, (v) => { version = v; });
    if (raw === null) return null;
    const decoded = this.decode(raw);
    if (version !== undefined) rememberVersion(decoded, key, version);
    return decoded;
  }

  /** ADR 1180 P5 — a prefix scan that records each row's version from the same
   *  `kvList` query (see `get`). */
  private async scanRemembering(prefix: string): Promise<T[]> {
    const versions = new Map<string, number>();
    const rows = await requireStorage().kvList(prefix, (k, v) => { versions.set(k, v); });
    const out: T[] = [];
    for (const row of rows) {
      const decoded = this.decode(row.value); // corrupt / invalid → skipped
      if (decoded === null) continue;
      const version = versions.get(row.key);
      if (version !== undefined) rememberVersion(decoded, row.key, version);
      out.push(decoded);
    }
    return out;
  }

  /** Is there ANY stored row under this id, valid or not? A point read that skips the
   *  validator: `get` and the listings drop a row the validator rejects (an older shape),
   *  so "absent from a listing" does not mean the row is gone. Use this before treating
   *  a row as deleted (ADR 1169 RI-12). */
  async rowExists(id: string): Promise<boolean> {
    return (await requireStorage().kvGet(this.key(id))) !== null;
  }

  /**
   * Read the entities whose ID starts with `idPrefix` — a storage-level prefix
   * scan scoped BELOW the collection (ADR 0029's secondary-index read
   * primitive). An index collection whose ids embed the dimensions
   * (`${tenantId}:${status}:${entityId}`) turns hot-path queries into bounded
   * scans of just the matching slice, instead of `list()`'s full-collection
   * scan + in-memory filter.
   */
  async listByPrefix(idPrefix: string): Promise<T[]> {
    return this.scanRemembering(this.prefix() + idPrefix);
  }

  /**
   * ADR 1104 — `listByPrefix` with a hard bound: at most `limit` entities, and
   * whether more existed. Reads `limit + 1` keys through `kvListPage` (an ordered
   * index scan of just that page), so a huge slice never loads whole; a backend
   * without `kvListPage` falls back to `kvList` and slices.
   */
  async listByPrefixUpTo(idPrefix: string, limit: number): Promise<{ items: T[]; truncated: boolean }> {
    const storage = requireStorage();
    const prefix = this.prefix() + idPrefix;
    const rows = storage.kvListPage ? await storage.kvListPage(prefix, { limit: limit + 1 }) : (await storage.kvList(prefix)).slice(0, limit + 1);
    const items: T[] = [];
    for (const row of rows.slice(0, limit)) {
      const decoded = this.decode(row.value); // corrupt / invalid → skipped
      if (decoded !== null) items.push(decoded);
    }
    return { items, truncated: rows.length > limit };
  }

  /**
   * ADR 1110 — one page of the entities whose id starts with `idPrefix`, with id
   * greater than `afterId` in UTF-8 byte order (the order `kvListPage` reads), so a
   * caller can walk a slice of any size one page at a time. `lastId` is the id of
   * the last key READ, including a corrupt row the decoder skipped, so paging never
   * stalls on one; it is absent when the slice is exhausted. A backend without
   * `kvListPage` falls back to a complete sorted `kvList`.
   */
  async listByPrefixPage(idPrefix: string, opts: { afterId?: string; limit: number }): Promise<{ items: T[]; lastId?: string }> {
    const storage = requireStorage();
    const prefix = this.prefix() + idPrefix;
    const after = opts.afterId === undefined ? undefined : this.prefix() + opts.afterId;
    const limit = Math.max(1, Math.floor(opts.limit));
    let rows: ReadonlyArray<{ key: string; value: string }>;
    if (storage.kvListPage) {
      rows = await storage.kvListPage(prefix, { ...(after !== undefined ? { after } : {}), limit });
    } else {
      const all = [...(await storage.kvList(prefix))].sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
      const from = after === undefined ? 0 : all.findIndex((r) => Buffer.compare(Buffer.from(r.key), Buffer.from(after)) > 0);
      rows = from < 0 ? [] : all.slice(from, from + limit);
    }
    const items: T[] = [];
    for (const row of rows) {
      const decoded = this.decode(row.value); // corrupt / invalid → skipped
      if (decoded !== null) items.push(decoded);
    }
    const last = rows.length === limit ? rows[rows.length - 1] : undefined;
    return { items, ...(last ? { lastId: last.key.slice(this.prefix().length) } : {}) };
  }

  /** ADR 1110 — how many rows the tenant has, counted on its secondary-index slice in
   *  the database (requires `tenantOf`). */
  async countForTenantIndexed(tenantId: string): Promise<number> {
    if (!this.tenantOf || !tenantId) return 0;
    const storage = requireStorage();
    const prefix = this.idxPrefix(tenantId);
    return storage.kvCount ? storage.kvCount(prefix) : (await storage.kvList(prefix)).length;
  }

  /** ADR 1110 — how many rows have an id starting with `idPrefix`, counted by the
   *  database (`kvCount`) when the backend can, else by a complete `kvList`. */
  async countByPrefix(idPrefix: string): Promise<number> {
    const storage = requireStorage();
    const prefix = this.prefix() + idPrefix;
    return storage.kvCount ? storage.kvCount(prefix) : (await storage.kvList(prefix)).length;
  }

  /**
   * Bounded per-tenant scan for collections whose ids are tenant-prefixed
   * (`${tenantId}:${entityId}`) — the production-shaped alternative to `list()`
   * + a service-layer tenant filter (FEAT-1). Scans only the tenant's slice.
   */
  async listForTenant(tenantId: string): Promise<T[]> {
    return this.listByPrefix(`${tenantId}:`);
  }

  /**
   * Every entity whose JSON `orgId` is `orgId`, across tenants — the org-delete
   * cascade's read. Same rows `list().filter(r => r.orgId === orgId)` returns
   * (decode skips corrupt/invalid rows exactly as `list()` does), but narrowed
   * in the database by the lossless `scanCandidates` pre-filter instead of
   * pulling the whole namespace: `access-members` grows with every workspace,
   * and a full scan of it inside `deleteOrg` is the statement-timeout shape that
   * 500'd org deletes on 2026-09-26.
   */
  async listForOrg(orgId: string): Promise<T[]> {
    if (!orgId) return [];
    const out: T[] = [];
    for (const { value } of await scanCandidates(this.prefix(), orgId)) {
      const decoded = this.decode(value);
      if (decoded !== null && jsonOrgId(decoded) === orgId) out.push(decoded);
    }
    return out;
  }

  /**
   * Every entity for which `matches` holds, where every such entity is KNOWN to
   * carry `text` verbatim somewhere in its JSON (an id it stores in a field).
   * Same rows as `list().filter(matches)`, narrowed in the database by the
   * lossless `scanCandidates` pre-filter instead of pulling the namespace.
   *
   * The database filter is only a SUPERSET (it can drop only rows that do not
   * contain the text, and such a row cannot match); `matches` still decides, so
   * a longer id that merely contains `text` is never returned. `text` outside
   * printable ASCII, or containing `"` or `\`, takes the full scan — as does a
   * backend without `kvListContaining`. Fail-closed for an authorization read:
   * it can never return fewer matches than `list()` would.
   *
   * WHY (EVID-1, 2026-10-02): `workflow:ownership` was read with `list()` on
   * every by-id read of a workflow the caller does not own. On production that
   * was 1.2 s alone, 15–33 s (and a statement-timeout 500) under a suite.
   */
  async listContainingText(text: string, matches: (item: T) => boolean): Promise<T[]> {
    if (!text) return [];
    const out: T[] = [];
    for (const { value } of await scanCandidates(this.prefix(), text)) {
      const decoded = this.decode(value);
      if (decoded !== null && matches(decoded)) out.push(decoded);
    }
    return out;
  }

  /** Read every entity in the collection (prefix scan, read-through). */
  async list(): Promise<T[]> {
    return this.scanRemembering(this.prefix());
  }

  /** Upsert one entity (synchronous — awaits the write). */
  async put(item: T): Promise<void> {
    const id = this.idOf(item);
    const value = JSON.stringify(item);
    checkValueSize(this.name, value); // ADR 1180 DOC-10 — before the marker, so a refused write leaves nothing
    checkValueSchema(this.name, value); // ADR 1182 DOC-7 — warn by default; enforce refuses before the marker too
    // FU-DATA-2 — marker BEFORE row: a crash between the two writes leaves a
    // stale/early marker, which the indexed reads self-heal (a marker whose row
    // is missing is skipped + deleted). The reverse order left a committed row
    // permanently invisible to indexed reads (the backfill is sentinel-guarded
    // and runs at most once, so it never repairs a post-sentinel gap).
    if (this.tenantOf) await kvWriteSet(this.name, this.idxKey(this.tenantOf(item), id), this.markerValue(item)); // maintain index
    // ADR 1180 P5 — this write bumps the row's version, so any version recorded
    // for `item` is now stale; forgetting it keeps a later CAS of the same object
    // text-only rather than refusing a swap only this caller's own write raced.
    forgetVersion(item);
    await kvWriteSet(this.name, this.key(id), value, this.writeMeta(item));
  }

  /**
   * Insert one entity **iff its id is not already present**. Returns true iff
   * THIS caller created it.
   *
   * WHY THIS EXISTS. `get()`-then-`put()` is not a lock, and reads as one. The
   * ADR 0684 join ledger documented its `if (await get(id)) return false;` +
   * `put()` as "the record's existence is the lock" — but existence is only
   * checked BEFORE the write, with an `await` in between, so two concurrent
   * first sign-ins both read null, both write, and both are told they won. The
   * duplicate is invisible in the final state: both writes target the same key,
   * so the row count is right and only the SIDE EFFECTS downstream of the
   * boolean are doubled. That is the same shape as this repo's double-refund
   * incident — a legal-transition check only rejects a write it SEES.
   *
   * `kvCompareAndSwap(key, null, next)` is the real primitive (`storage.ts:1294`
   * — "swap only if the key is absent", a single atomic statement per backend,
   * correct ACROSS instances). It already existed; nothing surfaced it on this
   * collection, so every caller needing insert-once hand-rolled the racy form.
   *
   * MARKER ORDER IS DELIBERATE and matches `put()` (FU-DATA-2): the tenant-index
   * marker is written BEFORE the row. When the CAS then LOSES, that marker
   * describes a row another caller just created under the same id and tenant —
   * byte-identical to what the winner writes — so it is correct rather than
   * orphaned. Writing the row first would invert FU-DATA-2 and a crash between
   * the two would leave a committed row permanently invisible to indexed reads.
   */
  async putIfAbsent(item: T): Promise<boolean> {
    const id = this.idOf(item);
    const value = JSON.stringify(item);
    checkValueSize(this.name, value); // ADR 1180 DOC-10
    checkValueSchema(this.name, value); // ADR 1182 DOC-7
    if (this.tenantOf) await kvWriteSet(this.name, this.idxKey(this.tenantOf(item), id), this.markerValue(item));
    const res = await kvWriteCompareAndSwap(this.name, this.key(id), null, value, this.writeMeta(item));
    return res.swapped;
  }

  /** Delete one entity by id. Returns true if it existed. Fires `onDeleted`
   *  (when configured) after a real removal — see the constructor param. */
  async delete(id: string): Promise<boolean> {
    const removed = await this.deleteRow(id);
    if (removed) {
      const cascade = HOSTEXT_DELETE_HOOKS.get(this.prefix());
      if (cascade) await cascade(id);
    }
    return removed;
  }

  /** Remove only the exact entity previously read. A concurrent replacement is
   * never deleted. Indexed markers are deliberately left for existing read-side
   * self-healing: removing a marker after removal could hide a new row inserted
   * in that interval. Namespace deletion hooks run only after actual deletion.
   */
  async compareAndDelete(expected: T): Promise<boolean> {
    const id = this.idOf(expected);
    const key = this.key(id);
    // ADR 1180 P5 — text AND the version `expected` was read at, when known.
    const removed = await kvWriteCompareAndDelete(this.name, key, JSON.stringify(expected), takeVersionReadAt(expected, key));
    if (!removed) return false;
    const cascade = HOSTEXT_DELETE_HOOKS.get(this.prefix());
    if (cascade) await cascade(id);
    return true;
  }

  /** ADR 1221 P3 — `compareAndDelete` for a caller holding the stored TEXT and
   *  version rather than a parsed entity (the class sweep reads raw rows and must
   *  not round-trip them through this handle's validator). Same posture: a
   *  concurrent replacement is never deleted, markers are left for read-side
   *  self-healing, the namespace's cascade runs after a real removal. */
  async compareAndDeleteRaw(id: string, expected: string, version: number): Promise<boolean> {
    const removed = await kvWriteCompareAndDelete(this.name, this.key(id), expected, version);
    if (!removed) return false;
    const cascade = HOSTEXT_DELETE_HOOKS.get(this.prefix());
    if (cascade) await cascade(id);
    return true;
  }

  private async deleteRow(id: string): Promise<boolean> {
    if (this.tenantOf) {
      // Clean the tenant-index marker. We need the row's tenant; one extra read on delete
      // (only for indexed collections — deletes here are infrequent). If the row is already
      // gone we have nothing to unindex.
      //
      // FU-DATA-1 POSTURE, ADDED (R2 review, F2): the read is RAW with the
      // validator applied as a FALLBACK, not as a gate. `this.get(id)` alone
      // returns null for a row this handle's validator rejects, and `if (existing)`
      // then skipped the marker delete — so the row died and its
      // `hostextidx:<name>:<tenant>:<id>` marker STRANDED.
      //
      // That is not hypothetical: `HOSTEXT_COLLECTIONS` is deduped by namespace
      // and LAST CONSTRUCTION WINS, so a legacy migration VIEW constructed after
      // the production handle over the same namespace becomes the registry entry
      // that `hostExtCollectionForPrefix` hands to the kvAgeOut sweep. Sharing has
      // exactly that shape (`legacyLinksView` after `links`, both over
      // `hostext:sharing:link:`), and its legacy validator returns null for every
      // new-shape row — so every aged-out share link stranded a marker. Bounded
      // (the indexed reads self-heal a stale marker), but the sweep's own comment
      // claimed it could not happen, which is the part that was false.
      //
      // The raw JSON `tenantId` probe is the same fallback `purgeTenantRows` uses
      // for validator-rejected rows, and it is why the fix is at this layer rather
      // than in sharing: any namespace with two handles has the same hazard.
      const raw = await requireStorage().kvGet(this.key(id));
      let tenant: string | undefined;
      if (raw !== null) {
        let parsed: unknown;
        try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
        const row = parsed === undefined ? null : (this.validate ? this.validate(parsed) : (parsed as T));
        tenant = row !== null && row !== undefined ? this.tenantOf(row) : jsonTenantId(parsed);
      }
      // FU-DATA-2 (delete keeps row-first ordering — verified correct for delete
      // semantics): a crash between the two deletes leaves a lingering marker
      // whose row is gone, which the indexed reads self-heal (skip + delete).
      // Marker-first would instead make a still-live row invisible to indexed
      // reads until re-put — the exact failure mode put()'s ordering avoids.
      const removed = await kvWriteDelete(this.name, this.key(id));
      if (tenant) await kvWriteDelete(this.name, this.idxKey(tenant, id));
      return removed;
    }
    return kvWriteDelete(this.name, this.key(id));
  }

  /**
   * ADR 0284 — tenant teardown: delete every row this collection holds for `tenantId`.
   * Deliberately a FULL RAW scan with an exact per-row filter, NOT
   * `listForTenantIndexed`: the tenant index tolerates missing markers ("delayed, not
   * lost" — fine for retention), but a teardown miss is a PERMANENT orphan. Teardown is
   * rare; completeness wins over speed. FU-DATA-1: the scan decodes RAW rows, never
   * through the collection's validator — a validator-rejected legacy row under a shared
   * prefix (e.g. the token-keyed byte rows under `hostext:media:asset:`) still carries a
   * tenant's data and MUST be swept. Validated rows are matched via `tenantOf` (when set)
   * and deleted through `delete()` (keeps the tenant-index markers coherent); rejected
   * rows are matched on their JSON `tenantId` probe and deleted by raw key — they never
   * received a marker (the index backfill also runs through the validator), so there is
   * nothing to unindex. Fail-closed on a falsy tenant — never a cross-tenant or global
   * purge.
   */
  async purgeTenantRows(tenantId: string): Promise<number> {
    if (!tenantId) return 0;
    let deleted = 0;
    if (this.shape.tenantKeyed) {
      // ADR 1110 — the tenant's rows are one key range: delete it a page at a time.
      // Re-read from the start each pass (the rows just deleted are gone), so the walk
      // ends when the range is empty. `${tenantId}:` cannot match a longer tenant's range.
      for (;;) {
        const page = await this.listByPrefixPage(`${tenantId}:`, { limit: 500 });
        const ids = page.items.map((r) => this.idOf(r));
        if (ids.length === 0) break;
        for (const id of ids) if (await this.delete(id)) deleted += 1;
        if (!page.lastId) break;
      }
      return deleted;
    }
    for (const { key, value } of await requireStorage().kvList(this.prefix())) {
      let parsed: unknown;
      try { parsed = JSON.parse(value); } catch { continue; }
      const row = this.validate ? this.validate(parsed) : (parsed as T);
      const rowTenant = row !== null && this.tenantOf ? this.tenantOf(row) : jsonTenantId(parsed);
      if (rowTenant !== tenantId) continue;
      if (row !== null) {
        if (await this.delete(this.idOf(row))) deleted += 1;
      } else if (await kvWriteDelete(this.name, key)) {
        deleted += 1; // validator-rejected legacy row — no marker exists to clean
      }
    }
    // GEN-1d — the content scan above cleans a marker only via the primary row it
    // still finds; a marker whose primary row is already GONE (stale marker) or was
    // deleted by raw key (validator-rejected, so `delete()` never ran) survives it.
    // Sweep the tenant's index slice by KEY (the tenant is IN the marker key) so the
    // teardown leaves NO `hostextidx:<name>:<tenant>:` residue — the account-delete
    // mirror of the fold's GEN-1b marker move. The trailing ':' delimits, so a
    // shorter tenant can't prefix-match a longer tenant's slice. No-op on keys the
    // content scan already removed.
    if (this.tenantOf) {
      for (const { key } of await requireStorage().kvList(this.idxPrefix(tenantId))) {
        await kvWriteDelete(this.name, key).catch(() => undefined);
      }
    }
    return deleted;
  }

  /** ADR 0272-adjacent guard support (grade-data RI-7) — count this collection's
   *  rows for a tenant (optionally narrowed to rows whose JSON `orgId` matches).
   *  Same completeness stance as `purgeTenantRows` (FU-DATA-1 included): full RAW
   *  scan, exact filter, validator-rejected rows counted via the JSON probes. */
  async countRowsFor(tenantId: string, orgId?: string, skip?: (row: unknown) => boolean): Promise<number> {
    if (!tenantId) return 0;
    let n = 0;
    for (const { value } of await scanCandidates(this.prefix(), orgId)) {
      let parsed: unknown;
      try { parsed = JSON.parse(value); } catch { continue; }
      const row = this.validate ? this.validate(parsed) : (parsed as T);
      const rowTenant = row !== null && this.tenantOf ? this.tenantOf(row) : jsonTenantId(parsed);
      if (rowTenant !== tenantId) continue;
      if (orgId !== undefined && jsonOrgId(parsed) !== orgId) continue;
      if (skip?.(parsed)) continue;
      n += 1;
    }
    return n;
  }

  /**
   * GOV-1 — bounded per-tenant read via the secondary index: enumerate this tenant's row
   * ids from the index slice, then read each (a stale marker whose row is gone is skipped +
   * self-healed). Requires `tenantOf` set on the collection. Backfills legacy rows once.
   */
  async listForTenantIndexed(tenantId: string): Promise<T[]> {
    if (!this.tenantOf) throw new Error(`listForTenantIndexed requires a tenantOf on '${this.name}'`);
    await this.ensureTenantIndex();
    const markers = await requireStorage().kvList(this.idxPrefix(tenantId));
    const out: T[] = [];
    for (const m of markers) {
      const row = await this.get(this.parseMarker(m.value).id); // marker may be a bare id or {id,p}
      // ADR 0848 (grade-code M2) — a marker is not proof of tenancy: a crash between the
      // marker write and a lost CAS can leave one tenant's marker on another tenant's row.
      // The row is already in hand, so the check is free; a foreign row is skipped and its
      // marker removed, like a stale one.
      const owner = row === null ? null : this.tenantOf(row);
      if (row !== null && owner === tenantId) out.push(row);
      // ADR 1227 P5 — a longer tenant id sharing this prefix (`a` and `a:x`) owns its own
      // markers under `a`'s slice: skip them. Deleting them hid `a:x`'s rows from every
      // indexed read until the reconcile pass rebuilt the index.
      else if (owner !== null && owner.startsWith(`${tenantId}:`)) continue;
      else await kvWriteDelete(this.name, m.key).catch(() => undefined); // self-heal a stale/foreign marker
    }
    return out;
  }

  /**
   * ADR 1227 P5 (PRV-7) — one page of `listForTenantIndexed`: the tenant's index
   * markers in key order, at most `limit`, each row read and re-checked for the
   * tenant exactly as the whole-slice read does (a stale or foreign marker is
   * skipped and removed). `lastId` is set when the page was full; pass it back as
   * `afterId`. For an export of a slice too large to read in one request.
   */
  async listForTenantIndexedPage(tenantId: string, opts: { afterId?: string; limit: number }): Promise<{ items: T[]; lastId?: string }> {
    if (!this.tenantOf) throw new Error(`listForTenantIndexedPage requires a tenantOf on '${this.name}'`);
    await this.ensureTenantIndex();
    const storage = requireStorage();
    const prefix = this.idxPrefix(tenantId);
    const after = opts.afterId === undefined ? undefined : prefix + opts.afterId;
    const limit = Math.max(1, Math.floor(opts.limit));
    let markers: ReadonlyArray<{ key: string; value: string }>;
    if (storage.kvListPage) {
      markers = await storage.kvListPage(prefix, { ...(after !== undefined ? { after } : {}), limit });
    } else {
      const all = [...(await storage.kvList(prefix))].sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
      const from = after === undefined ? 0 : all.findIndex((r) => Buffer.compare(Buffer.from(r.key), Buffer.from(after)) > 0);
      markers = from < 0 ? [] : all.slice(from, from + limit);
    }
    const items: T[] = [];
    for (const m of markers) {
      const row = await this.get(this.parseMarker(m.value).id);
      const owner = row === null ? null : this.tenantOf(row);
      if (row !== null && owner === tenantId) items.push(row);
      // A longer tenant id sharing this prefix (`a` and `a:x`) owns its own markers: skip them.
      else if (owner !== null && owner.startsWith(`${tenantId}:`)) continue;
      else await kvWriteDelete(this.name, m.key).catch(() => undefined);
    }
    const last = markers.length === limit ? markers[markers.length - 1] : undefined;
    return { items, ...(last ? { lastId: last.key.slice(prefix.length) } : {}) };
  }

  /**
   * ADR 1220 D3 / P8a — one page of rows through a DECLARED index: equality on its
   * fields, an optional range on its `order` field, in key order, at most `limit`
   * (≤ 500). `next` is set when more rows may follow; pass it back as `after`.
   * Uses the indexed SQL when the backend has one and D3's gate holds; otherwise
   * it reads the tenant slice and filters in Node, so the answer is the same
   * before the index exists. Either way each row's tenant is re-checked, and each
   * row's version is recorded for compare-and-swap, as `list()` does.
   */
  async listByIndex(name: string, opts: ListByIndexOptions): Promise<ListByIndexPage<T>> {
    const spec = NAMESPACE_INDEXES.get(this.name)?.get(name);
    if (!spec) throw new Error(`listByIndex: '${this.name}' declares no index '${name}'`);
    const tenantId = spec.hostGlobal ? null : (opts.tenantId ?? '');
    const afterKey = opts.after !== undefined ? decodeCursor(opts.after) : undefined;
    if (afterKey !== undefined && !afterKey.startsWith(this.prefix())) throw new Error(`listByIndex: a cursor from another collection`);
    // One row past the page says whether another follows. The adapter caps a query at
    // HOSTEXT_INDEX_MAX_LIMIT, so a page of that size cannot look ahead: a full one
    // then says `next`, and the caller's next call may come back empty. Asking the
    // adapter for one row more than its cap made every such read throw.
    const lookAhead = opts.limit < HOSTEXT_INDEX_MAX_LIMIT;
    const q = { tenantId, equals: opts.equals, ...(opts.range ? { range: opts.range } : {}), ...(afterKey !== undefined ? { afterKey } : {}), limit: lookAhead ? opts.limit + 1 : opts.limit };
    checkHostExtIndexQuery(spec, { ...q, limit: opts.limit });
    if (!spec.hostGlobal && !this.tenantOf) throw new Error(`listByIndex requires a tenantOf on '${this.name}'`);
    const own = (row: T): boolean => (spec.hostGlobal || this.tenantOf!(row) === tenantId) && matchesIndexQuery(row, spec, opts);
    const storage = requireStorage();
    let rows: Array<{ key: string; item: T }>;
    if (storage.kvListByIndex && await indexReadable(storage, hostExtIndexName(spec))) {
      const versions = new Map<string, number>();
      const raw = await storage.kvListByIndex(spec, q, (k, v) => { versions.set(k, v); });
      // The page ends at the limit-th row the SQL returned, kept or not, so a row
      // dropped by the re-check never hides the rows after it.
      const window = raw.slice(0, opts.limit);
      const items: T[] = [];
      for (const r of window) {
        const item = this.decode(r.value);
        if (item === null || !own(item)) continue;
        const version = versions.get(r.key);
        if (version !== undefined) rememberVersion(item, r.key, version);
        items.push(item);
      }
      const more = lookAhead ? raw.length > opts.limit : raw.length === opts.limit;
      return { items, ...(more && window.length > 0 ? { next: encodeCursor(window[window.length - 1]!.key) } : {}) };
    } else {
      const all = spec.hostGlobal ? await this.list() : await this.listForTenantIndexed(tenantId!);
      rows = all.filter(own).map((item) => ({ key: this.key(this.idOf(item)), item }))
        .filter((r) => afterKey === undefined || r.key > afterKey)
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    }
    const page = rows.slice(0, opts.limit);
    return { items: page.map((r) => r.item), ...(rows.length > opts.limit ? { next: encodeCursor(page[page.length - 1]!.key) } : {}) };
  }

  /**
   * ADR 1220 D3 / P9 — {@link listByIndex}, returning each row's declared
   * `projection` instead of the row: the read for a list that must not decode large
   * rows. The projection is built FROM THE ROW, in the same statement on both
   * backends (or, on the fallback, from the whole row in Node), never from a
   * tenant-index marker, so a marker that outlived its row, or that a fold left under
   * another tenant, is never returned. A row is returned only when its own tenant
   * column and indexed fields match, and when the collection's `tenantOf` names the
   * asked tenant on the projection (so a projection must carry what `tenantOf`
   * reads). An absent and a null field both read as absent. Read-only: no version is
   * recorded, so a projection can never feed a compare-and-swap.
   */
  async listByIndexProjected(name: string, opts: ListByIndexOptions): Promise<ListByIndexPage<Record<string, unknown>>> {
    const spec = NAMESPACE_INDEXES.get(this.name)?.get(name);
    if (!spec) throw new Error(`listByIndexProjected: '${this.name}' declares no index '${name}'`);
    if (!spec.projection?.length) throw new Error(`listByIndexProjected: '${this.name}' index '${name}' declares no projection`);
    const storage = requireStorage();
    if (!(storage.kvListByIndex && await indexReadable(storage, hostExtIndexName(spec)))) {
      // Not ready: the whole rows of the tenant slice (each re-checked by listByIndex),
      // projected by the rule the SQL follows.
      const page = await this.listByIndex(name, opts);
      return { items: page.items.map((row) => nestHostExtProjection(hostExtFlatProjection(spec, row))), ...(page.next ? { next: page.next } : {}) };
    }
    const tenantId = spec.hostGlobal ? null : (opts.tenantId ?? '');
    const afterKey = opts.after !== undefined ? decodeCursor(opts.after) : undefined;
    if (afterKey !== undefined && !afterKey.startsWith(this.prefix())) throw new Error(`listByIndexProjected: a cursor from another collection`);
    if (!spec.hostGlobal && !this.tenantOf) throw new Error(`listByIndexProjected requires a tenantOf on '${this.name}'`);
    const lookAhead = opts.limit < HOSTEXT_INDEX_MAX_LIMIT;
    const q = { tenantId, equals: opts.equals, ...(opts.range ? { range: opts.range } : {}), ...(afterKey !== undefined ? { afterKey } : {}), limit: lookAhead ? opts.limit + 1 : opts.limit, project: true };
    checkHostExtIndexQuery(spec, { ...q, limit: opts.limit });
    const raw = await storage.kvListByIndex(spec, q);
    const window = raw.slice(0, opts.limit);
    const items: Record<string, unknown>[] = [];
    for (const r of window) {
      let flat: unknown;
      try { flat = JSON.parse(r.value); } catch { continue; }
      if (typeof flat !== 'object' || flat === null || Array.isArray(flat)) continue;
      const p = nestHostExtProjection(flat as Record<string, unknown>);
      if (!matchesIndexQuery(p, spec, opts)) continue;
      if (!spec.hostGlobal) {
        let owner: string | undefined;
        try { owner = this.tenantOf!(p as unknown as T); } catch { owner = undefined; }
        if (owner !== tenantId) continue;
      }
      items.push(p);
    }
    const more = lookAhead ? raw.length > opts.limit : raw.length === opts.limit;
    return { items, ...(more && window.length > 0 ? { next: encodeCursor(window[window.length - 1]!.key) } : {}) };
  }

  /**
   * GC-CV-11 — bounded per-tenant read that returns the index PROJECTIONS
   * WITHOUT reading the (potentially large) primary rows. Requires the
   * collection to be constructed with `indexProjection`. A marker that predates
   * the projection (a bare id / an old `{id}` with no `p`) is self-healed:
   * its row is read once, projected, and its marker rewritten. Newest writes
   * cost zero primary reads. A stale marker (row gone) is dropped.
   */
  async listForTenantProjected(tenantId: string): Promise<Record<string, unknown>[]> {
    if (!this.tenantOf || !this.indexProjection) throw new Error(`listForTenantProjected requires tenantOf + indexProjection on '${this.name}'`);
    await this.ensureTenantIndex();
    const storage = requireStorage();
    const markers = await storage.kvList(this.idxPrefix(tenantId));
    const out: Record<string, unknown>[] = [];
    for (const m of markers) {
      const parsed = this.parseMarker(m.value);
      if (parsed.p) { out.push(parsed.p); continue; }
      // Legacy/unprojected marker → read once, project, self-heal the marker.
      const row = await this.get(parsed.id);
      if (row === null) { await kvWriteDelete(this.name, m.key).catch(() => undefined); continue; }
      await kvWriteSet(this.name, m.key, this.markerValue(row)).catch(() => undefined);
      out.push(this.indexProjection(row));
    }
    return out;
  }

  /**
   * DATA-D8 — the PER-CANVAS analog of `listForTenantProjected`. Reads the light
   * marker projections for the tenant-index slice whose IDs start with `idPrefix`
   * (relative to the tenant), WITHOUT decoding the primary rows. Requires
   * `tenantOf` + `indexProjection`. Markers live at
   * `hostextidx:<name>:<tenantId>:<id>`, so scoping to `idPrefix` (e.g.
   * `${tenantId}:${canvasId}:`) yields exactly that entity slice — the version
   * list (50 rows × a large snapshot blob) reads 4 metadata fields per row
   * instead of decoding every snapshot. Same self-heal as the tenant-wide read:
   * a legacy bare-id marker is read once, projected, and rewritten.
   *
   * READ-ONLY use only: a marker can briefly outlive its primary row (delete is
   * two awaited kvDeletes), so a projection here is "delayed, not lost" for
   * READS but MUST NOT drive destructive ops (evictions) — those stay on the
   * authoritative primary `listByPrefix`.
   */
  async listByTenantAndIdPrefixProjected(tenantId: string, idPrefix: string): Promise<Record<string, unknown>[]> {
    if (!this.tenantOf || !this.indexProjection) throw new Error(`listByTenantAndIdPrefixProjected requires tenantOf + indexProjection on '${this.name}'`);
    await this.ensureTenantIndex();
    const storage = requireStorage();
    const markers = await storage.kvList(this.idxPrefix(tenantId) + idPrefix);
    const out: Record<string, unknown>[] = [];
    for (const m of markers) {
      const parsed = this.parseMarker(m.value);
      if (parsed.p) { out.push(parsed.p); continue; }
      const row = await this.get(parsed.id); // legacy bare-id marker → read once, project, self-heal
      if (row === null) { await kvWriteDelete(this.name, m.key).catch(() => undefined); continue; }
      await kvWriteSet(this.name, m.key, this.markerValue(row)).catch(() => undefined);
      out.push(this.indexProjection(row));
    }
    return out;
  }

  /**
   * One-time idempotent backfill of the tenant index for rows written before the index
   * existed. Guarded by a sentinel so it scans `list()` at most once per collection
   * (fleet-wide); concurrent backfills are harmless (idempotent marker writes).
   */
  async ensureTenantIndex(): Promise<void> {
    if (!this.tenantOf) return;
    const storage = requireStorage();
    if ((await storage.kvGet(this.backfillKey)) !== null) return; // already backfilled
    // A verified index (ADR 0866) already has a marker for every row: the reconcile
    // pass that verified it wrote each missing one. Scanning the whole collection here
    // would only rewrite identical markers, on whatever read comes first (ADR 1155 P0
    // measured 25,000 writes on one board GET), so record the backfill as done instead.
    if (await this.tenantIndexVerified()) {
      await kvWriteSet(this.name, this.backfillKey, '1');
      return;
    }
    for (const item of await this.list()) {
      // ADR 0872 D3 — a row with no tenant yet (a legacy row its owner stamps
      // later) gets no marker; the reconcile pass keeps the index unverified
      // until it is stamped, so no indexed read relies on this backfill for it.
      const tenantId = this.tenantOf(item);
      if (typeof tenantId !== 'string' || tenantId.length === 0) continue;
      await kvWriteSet(this.name, this.idxKey(tenantId, this.idOf(item)), this.markerValue(item));
    }
    await kvWriteSet(this.name, this.backfillKey, '1'); // sentinel — backfill complete
  }

  // --- ADR 0866: deploy-safe adoption of the tenant index ---
  //
  // `ensureTenantIndex` is not safe for a collection that gains `tenantOf` in a
  // deploy: the superseded revision keeps serving for up to an hour (WHD-28) and
  // writes rows with NO marker, after the sentinel says the backfill is done. Such
  // a row is invisible to every indexed read, forever. Adoption instead keeps
  // reads on the full scan until the index is VERIFIED: a reconcile pass that
  // listed the rows at least `windowMs` after this code first reconciled, so any
  // writer that predates the index has stopped serving and its rows were seen.
  // After that, every pass that still finds an unmarked row (a rollback to
  // pre-index code) un-verifies the index, so reads fall back to the scan again.

  private get adoptionKey(): string {
    return `hostextidxmeta:${this.name}:adoption`;
  }

  private parseAdoption(raw: string | null): { since: string; verifiedAt?: string } | null {
    if (raw === null) return null;
    try {
      const o = JSON.parse(raw) as { since?: unknown; verifiedAt?: unknown };
      if (typeof o.since !== 'string' || !Number.isFinite(Date.parse(o.since))) return null;
      if (o.verifiedAt !== undefined && (typeof o.verifiedAt !== 'string' || !Number.isFinite(Date.parse(o.verifiedAt)) || Date.parse(o.verifiedAt) < Date.parse(o.since))) return null;
      return { since: o.since, ...(typeof o.verifiedAt === 'string' ? { verifiedAt: o.verifiedAt } : {}) };
    } catch {
      return null;
    }
  }

  /** ADR 0866 — true once a reconcile pass has verified the tenant index (see above).
   *  A caller reads through `listForTenantIndexed` only when this is true. */
  async tenantIndexVerified(): Promise<boolean> {
    if (!this.tenantOf) return false;
    return this.parseAdoption(await requireStorage().kvGet(this.adoptionKey))?.verifiedAt !== undefined;
  }

  /**
   * ADR 0866 — one reconcile pass: write a marker for every row that lacks one,
   * then advance or reset verification. Full scan by design; run it from a
   * periodic tick under a lease, never on a request path.
   */
  async reconcileTenantIndex(opts: { windowMs: number; now?: number }): Promise<{ repaired: number; skipped: number; verified: boolean; verifiedNow: boolean; reset: boolean }> {
    if (!this.tenantOf) throw new Error(`reconcileTenantIndex requires a tenantOf on '${this.name}'`);
    const storage = requireStorage();
    const passStart = opts.now ?? Date.now();
    let rawMeta = await storage.kvGet(this.adoptionKey);
    let meta = this.parseAdoption(rawMeta);
    if (meta === null) {
      // Set-if-absent. A later `since` is always safe: it only delays verification.
      await kvWriteCompareAndSwap(this.name, this.adoptionKey, rawMeta, JSON.stringify({ since: new Date(passStart).toISOString() }));
      rawMeta = await storage.kvGet(this.adoptionKey);
      meta = this.parseAdoption(rawMeta) ?? { since: new Date(passStart).toISOString() };
    }
    // Rows BEFORE markers: a concurrent put writes its marker first, so a row we
    // list always has its marker in the later marker list, or gets an identical one.
    const rows = await this.list();
    const marked = new Set((await storage.kvList(`hostextidx:${this.name}:`)).map((m) => m.key));
    let repaired = 0;
    let skipped = 0;
    for (const row of rows) {
      const tenantId = this.tenantOf(row);
      if (typeof tenantId !== 'string' || tenantId.length === 0) { skipped += 1; continue; }
      const key = this.idxKey(tenantId, this.idOf(row));
      if (marked.has(key)) continue;
      await kvWriteSet(this.name, key, this.markerValue(row));
      repaired += 1;
    }
    let next = meta;
    let reset = false;
    if (skipped > 0) {
      // ADR 0872 D3 — a row with no tenant has no marker and cannot get one, so
      // every indexed read misses it. The index is not complete: restart the
      // window (a writer that does not stamp is still live), so this pass never
      // verifies, and a verified index is reset like on an unmarked row.
      next = { since: new Date(passStart).toISOString() };
      reset = meta.verifiedAt !== undefined;
    } else if (repaired > 0 && meta.verifiedAt !== undefined) {
      next = { since: new Date(passStart).toISOString() };
      reset = true;
    } else if (meta.verifiedAt === undefined && passStart - Date.parse(meta.since) >= opts.windowMs) {
      next = { ...meta, verifiedAt: new Date(passStart).toISOString() };
    }
    if (next !== meta) {
      // Reset is conservative. Verification must not overwrite a reset from a
      // reconcile that overlapped an hour boundary or a slow earlier pass.
      if (reset) await kvWriteSet(this.name, this.adoptionKey, JSON.stringify(next));
      else await kvWriteCompareAndSwap(this.name, this.adoptionKey, rawMeta, JSON.stringify(next));
    }
    const verified = await this.tenantIndexVerified();
    // verifiedNow: this pass found the index unverified and left it verified.
    return { repaired, skipped, verified, verifiedNow: verified && !reset && meta.verifiedAt === undefined, reset };
  }

  /**
   * A7 — atomic compare-and-swap on one entity, correct ACROSS instances (unlike
   * get→put, which races). `expected` is the value previously read (or `null` to
   * insert-only-if-absent); the swap occurs only if the stored row still byte-
   * matches it. Returns whether the swap happened. Pass the exact object from
   * `get()` as `expected` so the serialization matches. Backed by the storage
   * `kvCompareAndSwap` atomic primitive.
   *
   * ADR 1180 P5 — when `expected` is the very object a read of this collection
   * returned, the swap ALSO requires the row's version to be the one that read
   * saw (`READ_VERSIONS`), so a write that restored byte-identical text in
   * between (A→B→A) now loses the swap instead of being silently overwritten.
   * Any other object compares text only. The recorded version is used by ONE
   * swap (`takeVersionReadAt`): a later CAS of the same object, by this caller
   * or another that was handed the same object, compares text only.
   */
  async compareAndSwap(expected: T | null, next: T): Promise<boolean> {
    const id = this.idOf(next);
    const key = this.key(id);
    const expectedRaw = expected === null ? null : JSON.stringify(expected);
    const nextRaw = JSON.stringify(next);
    checkValueSize(this.name, nextRaw); // ADR 1180 DOC-10 — before the marker pre-write
    checkValueSchema(this.name, nextRaw); // ADR 1182 DOC-7
    const expectedVersion = expected === null ? undefined : takeVersionReadAt(expected, key);
    // FU-DATA-2 — same ordering as put(): marker BEFORE the row write, so a crash
    // between the two can only leave a stale marker (self-healed by the indexed
    // reads), never a swapped-in row that indexed reads can't see (an insert via
    // `expected: null` has no pre-existing marker to fall back on). A FAILED swap
    // then repairs the marker from the authoritative row, since the pre-written
    // marker described `next`, which never landed.
    if (this.tenantOf) await kvWriteSet(this.name, this.idxKey(this.tenantOf(next), id), this.markerValue(next));
    const res = await kvWriteCompareAndSwap(this.name, key, expectedRaw, nextRaw, this.writeMeta(next), expectedVersion);
    // ADR 1180 P5 — a won swap's new version is known exactly when it was
    // version-guarded (+1) or an insert (1); record it so the caller's next CAS of
    // `next` stays version-checked. Otherwise forget any stale entry for `next`.
    if (res.swapped) {
      if (expectedRaw === null) rememberVersion(next, key, 1);
      else if (expectedVersion !== undefined) rememberVersion(next, key, expectedVersion + 1);
      else forgetVersion(next);
    }
    if (!res.swapped && this.tenantOf) {
      const current = await this.get(id);
      if (current === null) await kvWriteDelete(this.name, this.idxKey(this.tenantOf(next), id)).catch(() => undefined);
      else {
        // ADR 0872 D3 — the winner may be a row with no tenant yet (no marker to repair).
        if (this.tenantOf(current)) await kvWriteSet(this.name, this.idxKey(this.tenantOf(current), id), this.markerValue(current)).catch(() => undefined);
        // ADR 0848 H2 — the marker pre-written for `next` lives under NEXT's tenant. When
        // the row that won belongs to another tenant, that marker pointed the loser's
        // tenant index at the winner's row, and `listForTenantIndexed` does not re-check
        // the tenant: a lost insert race listed another tenant's row as the loser's own.
        if (this.tenantOf(current) !== this.tenantOf(next)) {
          await kvWriteDelete(this.name, this.idxKey(this.tenantOf(next), id)).catch(() => undefined);
        }
      }
    }
    return res.swapped;
  }

  /** Test-only: remove every entity in this collection (and its tenant index). */
  async __clear(): Promise<void> {
    const storage = requireStorage();
    for (const row of await storage.kvList(this.prefix())) await kvWriteDelete(this.name, row.key);
    if (this.tenantOf) {
      for (const row of await storage.kvList(`hostextidx:${this.name}:`)) await kvWriteDelete(this.name, row.key);
      await kvWriteDelete(this.name, this.backfillKey);
      await kvWriteDelete(this.name, this.adoptionKey);
    }
  }
}
