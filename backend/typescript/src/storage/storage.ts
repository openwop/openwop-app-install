/**
 * Narrow storage interface used by the workflow-engine sample.
 *
 * As of P3.3, every method returns a Promise. The sqlite + memory
 * backends wrap their sync `better-sqlite3` calls in `async` (cheap;
 * the Promise is resolved synchronously). The Postgres backend uses
 * `pg` natively. Callers `await` every call.
 *
 * Backends implement these methods atomically (per-method ACID where
 * the backing store supports it). The sqlite impl uses transactions
 * where multiple writes must be atomic (e.g., event append + sequence
 * increment); the Postgres impl uses `BEGIN`/`COMMIT` around the same
 * sequences.
 */

import type {
  AnnotationRecord,
  ChatMessageRecord,
  ChatSessionRecord,
  DispatchOutboxRecord,
  DispatchOutboxStats,
  EventRecord,
  IdempotencyRecord,
  InterruptRecord,
  NotificationRecord,
  NotificationStatus,
  RequestResolution,
  PushSubscriptionRecord,
  RunRecord,
  UserAgentRecord,
  WebhookDeliveryRecord,
  WebhookSubscriptionRecord,
} from '../types.js';
import type {
  ChatEgressEnvelope,
  RelayChannel,
  DeliveryLogRecord,
  MessagingConnectorRecord,
  MessagingIdentityRecord,
  MessagingPolicyRecord,
  MessagingAllowlistEntry,
  MessagingPairingRecord,
  MessagingRoutingRuleRecord,
  MessagingSessionRecord,
  MessagingTurnRecord,
  RelayDeviceRecord,
} from '../messaging/types.js';
import type { ReassignTenantOptions, ReassignTenantResult } from './tenantMigration.js';
import type { HostExtIndexQuery, HostExtIndexSpec } from './hostExtIndexDdl.js';
import type { IdempotentClaim } from '../host/idempotentResponse.js';
import type { WorkspaceFileRow } from '../host/workspaceStore.js';
import type { AnalyticsOutboxRow, AppendEventOptions, StoredAnalyticsOutboxRow, ListPendingAnalyticsOutboxOptions, AnalyticsOutboxBacklog } from './analyticsOutbox.js';
import type { DbIsolationPosture } from './isolationPosture.js';
import type { TableDef, TableFilter, TablePage, TableQuery, TableRecord, TableRow } from './typedTable.js';
import type { ParentTenantTable } from './auditTenant.js';
import type { RunChildTable } from './runChildren.js';

/** One row of the append-only agent-attributed-run index (RFC 0086). */
export interface AgentRunAttributionRow {
  runId: string;
  tenantId: string;
  rosterId: string;
  agentId?: string;
  source: 'heartbeat' | 'schedule' | 'kanban' | 'approval';
  /** ISO-8601 run creation time. */
  createdAt: string;
}

/** ADR 0551 P1 — options for the run-insert write. */
export interface InsertRunOptions {
  /**
   * Append a dispatch-outbox row for this run **in the same atomic operation**
   * as the run insert (one sqlite write transaction / one Postgres
   * `BEGIN…COMMIT`). Either both rows land or neither does, so a caller that
   * has returned `201` can never be in the state "run exists, nothing will ever
   * start it".
   *
   * `nextAttemptAt` (epoch ms) is when the durable worker may first claim the
   * row. It is set slightly in the FUTURE on purpose — see
   * `DISPATCH_OUTBOX_HINT_GRACE_MS` in `host/runInsert.ts`. That delay is a
   * de-duplication window against the in-process wakeup hint, NOT the durability
   * mechanism; the row is.
   *
   * Omit for run inserts that are not accepted work with a start promise (a
   * `:fork` copy, a seam probe, a run whose definition is not catalog-
   * resolvable). Those keep their existing recovery story: the orphan sweeper.
   */
  dispatchOutbox?: { nextAttemptAt: number };
  /**
   * ADR 0549 H56 — commit the caller's HTTP idempotency claim as `completed`
   * **in the same atomic operation** as the run insert (and the outbox row, when
   * both are present). Either the run row AND the completed ledger row land, or
   * neither does.
   *
   * WHY. `POST /v1/runs` used to insert the run and then, ~40 lines later, call
   * `completeIdempotentResponse`. Two windows sat between them, and both minted
   * a SECOND run for one key: a holder that DIED (or was reclaimed) after the
   * insert left the ledger `pending`, so the retry reclaimed the key and created
   * again; and a THROW after the insert reached the `finally`, whose release
   * DELETED the pending row, so the retry won a fresh claim and created again.
   * With the commit inside the insert there is no instant at which a run exists
   * and the ledger does not say so — the same argument ADR 0551 P1 made for the
   * dispatch outbox, applied to the ledger. `releaseIdempotentResponse` in the
   * route's `finally` is then structurally harmless: the row is already
   * `completed`, and release refuses a completed row.
   *
   * The commit is the same compare-and-set as `completeIdempotentResponse`
   * (`claim_token` must still be THIS caller's). If the CAS matches no row —
   * the lease lapsed and another caller reclaimed the key while this request
   * ran — the adapter MUST roll the whole insert back and reject with
   * `IdempotentCommitRejectedError`: the reclaimer owns the key now, so this
   * holder's run must not exist. Returning `false` here (as `complete` does)
   * would leave the run row committed, which is exactly the duplicate this
   * option exists to make impossible.
   *
   * `responseBody` is the response the route WILL send; it is computable before
   * the insert because it needs only `run.runId` and the request host.
   */
  /**
   * ADR 0987 D2 — concurrency admission, counted from authoritative run state INSIDE
   * this insert. The adapter serializes on `key` (a Postgres transaction-scoped
   * advisory lock; SQLite's single write transaction), counts this scope's runs in
   * `ADMISSION_HOLDING_STATUSES`, and throws `AdmissionRefusedError` (rolling the
   * whole insert back) when `cap` are already held. Otherwise the run row is written
   * with `admission_key = key`, so it counts until it leaves a holding state, on
   * whichever instance that happens: there is no slot to release and nothing to
   * leak. `key` is a digest (never a raw session id, key or IP, S03-R4).
   */
  admission?: { key: string; cap: number };
  idempotencyCommit?: {
    tenantId: string;
    /** ADR 1194 I1 — the claim's `claimedAs`: the namespace the claimed row lives in. */
    endpoint: string;
    key: string;
    claimToken: string;
    responseStatus: number;
    responseBody: string;
    updatedAt: string;
  };
}

/**
 * ADR 0549 H56 — thrown by `insertRun` when `idempotencyCommit`'s compare-and-set
 * matches no row (the claim was reclaimed while this holder ran). The insert has
 * been rolled back: no run row, no outbox row. The route maps this to the
 * protocol's in-flight 409 — the key IS in flight, under the reclaimer.
 */
/**
 * ADR 0987 D2 — the run insert was refused because its admission scope already
 * holds `cap` runs in a holding state (`pending` or `running`). Thrown from INSIDE
 * the insert transaction, so the run, its outbox row and its idempotency commit
 * were all rolled back: nothing of this request exists.
 */
export class AdmissionRefusedError extends Error {
  readonly code = 'admission_refused' as const;
  constructor(public readonly cap: number, public readonly holding: number) {
    super(`run admission refused: the scope already holds ${holding} of ${cap} concurrent runs`);
    this.name = 'AdmissionRefusedError';
  }
}

/** ADR 0987 D4 — the run states that occupy a concurrency slot. A run suspended on
 *  an interrupt or approval (`waiting-*`, `paused`) holds no executor and no slot. */
export const ADMISSION_HOLDING_STATUSES = ['pending', 'running'] as const;

export class IdempotentCommitRejectedError extends Error {
  readonly code = 'idempotency_commit_rejected' as const;
  constructor(public readonly key: string) {
    super('idempotency commit rejected: the claim token no longer matches (reclaimed) — run insert rolled back');
    this.name = 'IdempotentCommitRejectedError';
  }
}

/** See `deleteManagedUsageForTenant`. Built by `usageBucketMatchersForTenant`. */
export interface UsageLikeMatcher { pattern: string; escape: string }

/** ADR 0740 — the outcome of `Storage.claimRunExecution`. See that method. */
export type RunExecutionClaim = 'claimed' | 'held' | 'not-runnable' | 'missing';

/** ADR 0754 — the payload-key grammar `findFirstEventByPayload` accepts (an identifier, never a path or SQL). */
export const PAYLOAD_KEY_RE = /^[A-Za-z0-9_]+$/;

/** Statuses that are final: a run in one of these is never executed again. */
export const RUN_FINAL_STATUSES = ['completed', 'failed', 'cancelled'] as const;

/**
 * RFC 0215 §A (ADR 0752) — per-subscription delivery lanes. The dispatcher claims
 * with both set: at most ONE row per subscription per claim (its oldest due row),
 * and none for a subscription this instance already has an attempt outstanding
 * for. So one subscription's backlog, or its unanswered attempt, can never occupy
 * capacity another subscription needs. Omitted, the claim is the plain oldest-due
 * batch (the deterministic `processDueWebhookDeliveries` test lane).
 */
export interface WebhookClaimOptions {
  onePerSubscription?: boolean;
  excludeSubscriptionIds?: readonly string[];
  /** RFC 0215 §A.3 (ADR 0752 P2): skip rows of these tenants — the dispatcher
   *  passes the tenants already at their in-flight cap. Rows with no tenant
   *  (enqueued before the column existed) are never excluded. */
  excludeTenantIds?: readonly string[];
}

/** ADR 0871 — one durable surface family's size, aggregated over tenants. */
export interface SurfaceFamilyRowStats {
  family: string;
  tenants: number;
  maxTenantRows: number;
  totalRows: number;
  tenantsAtOrOver: number;
}

/** ADR 1180 P1 — one key-prefix group of `host_ext_kv`, aggregated in the database.
 *  `registered`: the longest of the caller's collection prefixes the key starts
 *  with. `unregistered`: a `hostext:` key no given prefix matched, grouped by its
 *  first two segments (`hostext:<seg>:`). `other`: any other key, grouped by its
 *  first segment (`runvars:`); a key with no colon groups under `''`. */
export interface KvPrefixStats {
  keyPrefix: string;
  kind: 'registered' | 'unregistered' | 'other';
  rows: number;
  /** Sum of the UTF-8 byte length of the values (keys not counted). */
  bytes: number;
  /** The largest single value, in UTF-8 bytes. */
  maxBytes: number;
  /** The smallest `updated_at` in the group (ISO text, compared as text). */
  oldestUpdatedAt: string | null;
}

export interface KvNamespaceStats {
  groups: ReadonlyArray<KvPrefixStats>;
  /** On-disk size of `host_ext_kv` with its indexes and TOAST
   *  (`pg_total_relation_size`); `null` where the backend cannot say. */
  tableBytes: number | null;
}

/** ADR 1180 P3 — a `host_ext_kv` row whose `ns` is still NULL, as the stamp
 *  backfill reads it. `version` and `updatedAt` are what the row held when it
 *  was read; the stamp's tenant half is applied only if both still match. */
export interface KvUnstampedRow {
  key: string;
  value: string;
  version: number;
  updatedAt: string;
  /** The stored `ns`: NULL for a row with no stamps; set for a row listed
   *  because its `tenant_id` is missing (KV-3, `tenantNamespaces`). */
  ns: string | null;
  /** KV-NEW-1 — the value was over the caller's `maxBytes` and was NOT read
   *  (`value` is ''): the database measured it and left it there. */
  oversize?: boolean;
}

/** ADR 1180 P3 — one row's stamp. `ns` is derived from the KEY (registry
 *  match), so it is valid whatever the value now holds and is filled whenever
 *  the column is still NULL. `tenantId` is derived from the VALUE that was
 *  read, so it is filled only while the row is unchanged since that read
 *  (`expect`), and only into a NULL column. */
export interface KvStamp {
  key: string;
  ns: string;
  tenantId?: string;
  expect: { version: number; updatedAt: string };
}

/**
 * ADR 1180 P2 — the descriptive columns a `host_ext_kv` write may stamp. All
 * optional and all host-internal. `ns` is the owning collection's name (e.g.
 * `workflow:ownership`), stamped by the writer because it cannot be parsed back
 * out of a key whose collection name itself contains colons. `tenantId` is
 * stamped only by a writer that KNOWS the row's tenant (never guessed).
 * `expiresAt` is an ISO-8601 instant; nothing reads it yet.
 *
 * Omitting a field leaves the stored value as it was: the expand phase never
 * clears a stamp. Reads do not return these columns yet.
 */
export interface KvWriteMeta {
  ns?: string;
  tenantId?: string;
  /** ADR 1220 D4 — tri-state: a string sets the row's expiry, `null` CLEARS it,
   *  absent (undefined) keeps the stored value. */
  expiresAt?: string | null;
}

/** ADR 1223 D2 — the fence a `kvFenced` write is conditional on. */
export interface KvFence {
  key: string;
  expected: string;
}

/** ADR 1223 D2 — the write a `kvFenced` call makes when the fence holds. */
export type KvFencedOp =
  | { kind: 'set'; key: string; value: string; meta?: KvWriteMeta }
  | { kind: 'delete'; key: string }
  | { kind: 'cas'; key: string; expected: string | null; next: string; meta?: KvWriteMeta; expectedVersion?: number }
  | { kind: 'cad'; key: string; expected: string; expectedVersion?: number };

/** ADR 1223 D2 — `fenced: true` means the fence row did not hold `expected`
 *  (or was absent) and nothing was written. */
export type KvFencedResult =
  | { fenced: true }
  | { fenced: false; result: boolean | { swapped: boolean; actual: string | null } };

/** ADR 1221 D1 — what `kvExpiredPage` / `kvCountExpired` select. */
export interface KvExpiredQuery {
  /** The collection name, as stamped in `host_ext_kv.ns`. */
  ns: string;
  /** Rows whose `expires_at` is strictly before this ISO-8601 instant. */
  beforeIso: string;
  /** Tenants whose rows are never selected (legal holds). */
  excludeTenants: readonly string[];
  /** `only`: just the rows with no `tenant_id`, which D4 has the caller
   *  resolve. Default: they are included with the rest. Part of the shared
   *  fragment, so a page and a count with the same query agree. */
  untenanted?: 'include' | 'only';
}
/** The keyset cursor: the last row of the previous page. */
export interface KvExpiredCursor { expiresAt: string; key: string }
export interface KvExpiredRow {
  key: string;
  tenantId: string | null;
  updatedAt: string;
  expiresAt: string;
  /** ADR 1221 P3 — the row's version when the page read it. The sweep deletes
   *  only while `kvGet` still reports it, so a row rewritten after the page (a
   *  fresh `expires_at`) is never deleted on the stale reading. */
  version: number;
}

/** ADR 1220 D4 / P4 — a row the `kv-expiry-stamp` conversion may stamp: in a
 *  listed namespace, `expires_at` NULL. `value` is present only for the
 *  namespaces the caller asked values for, and only when it is at most
 *  `maxBytes`; a larger one reads `oversize` and the caller fetches it alone. */
export interface KvExpiryUnstampedRow {
  key: string;
  ns: string;
  version: number;
  updatedAt: string;
  value?: string;
  oversize?: true;
}
/** ADR 1220 D4 / P4 — fill `expires_at` on one row, only while it is still
 *  NULL and the row is unchanged since it was read. */
export interface KvExpiryStamp {
  key: string;
  expiresAt: string;
  expect: { version: number; updatedAt: string };
}

/** ADR 1180 P2 — `meta` as the `[ns, tenant_id, expires_at]` SQL parameters
 *  both adapters bind. An absent or EMPTY string binds NULL, which the write's
 *  COALESCE reads as "keep the stored value": an empty stamp is never written. */
export function kvMetaParams(meta?: KvWriteMeta): [string | null, string | null, string | null] {
  const v = (x: string | undefined): string | null => (typeof x === 'string' && x.length > 0 ? x : null);
  return [v(meta?.ns), v(meta?.tenantId), v(meta?.expiresAt ?? undefined)];
}

/** ADR 1220 D4 — whether a write CLEARS `expires_at` (`meta.expiresAt === null`).
 *  Both adapters bind it as one flag beside `kvMetaParams`: COALESCE alone cannot
 *  tell "keep" from "clear", since both bind NULL there. */
export function kvExpiryClear(meta?: KvWriteMeta): boolean {
  return meta?.expiresAt === null;
}

/**
 * ADR 0566 — what the notification retention sweep asks the store for.
 *  - `age`: rows created before `cutoffIso`, oldest first, keyset-paged by
 *    `(createdAt, notificationId)` so a row the sweep keeps (an open approval)
 *    is not read again on the next page.
 *  - `cap`: for each (tenant, stored recipient) group holding more than
 *    `maxPerRecipient` rows, its `read` and `archived` rows in eviction order
 *    (archived first, then read, each oldest first), the first
 *    `overflow + lookahead` of them. `unread` rows count toward the group size
 *    but are never returned: the cap never evicts an unread row. Rows with no
 *    `recipient_user_id` (broadcast and role rows) form one group per tenant.
 * Both skip every tenant in `excludeTenantIds` (legal holds).
 */
export type NotificationRetentionQuery =
  | { mode: 'age'; cutoffIso: string; excludeTenantIds: readonly string[]; limit: number; after?: { createdAt: string; notificationId: string } }
  | { mode: 'cap'; maxPerRecipient: number; lookahead: number; excludeTenantIds: readonly string[]; limit: number };

/** ADR 0566 — one row the retention sweep may consider. `overflow` and `rank`
 *  (1-based, in eviction order) are set in `cap` mode only. */
export interface NotificationRetentionCandidate {
  notificationId: string;
  tenantId: string;
  recipientUserId: string | null;
  status: NotificationStatus;
  createdAt: string;
  interruptId?: string;
  approvalId?: string;
  overflow?: number;
  rank?: number;
}

export interface Storage {
  // ── runs ──
  insertRun(run: RunRecord, opts?: InsertRunOptions): Promise<void>;
  getRun(runId: string): Promise<RunRecord | null>;
  updateRun(runId: string, patch: Partial<RunRecord>): Promise<void>;
  /** ATOMIC top-level-key merge into `run.metadata` (ADR 0476 correction,
   *  grade-code H2). `updateRun({metadata})` is a whole-column write, so every
   *  read-modify-write caller races concurrent metadata writers (the ADR 0024
   *  connectionUse incident class). This merges `patch`'s top-level keys in
   *  ONE statement (pg `jsonb ||` / sqlite `json_patch`) — concurrent writers
   *  of DISJOINT keys can no longer clobber each other. RFC 7396 semantics: a
   *  `null` value DELETES the key. `ifAbsentKey` makes the write conditional:
   *  applied only while `metadata` lacks that key (atomic never-overwrite for
   *  terminal stamps). No-op on a missing run. Returns TRUE iff the row was
   *  written (ADR 0482 C1 — the spend fold must consume the WRITTEN stamp,
   *  never the computed figure: a cancel×executor terminal race otherwise
   *  folds one run's spend twice into the budget counter). */
  mergeRunMetadata(runId: string, patch: Record<string, unknown>, opts?: { ifAbsentKey?: string }): Promise<boolean>;
  /** Whether the run's row carries top-level metadata key `key` with JSON `true`, asked by
   *  primary key without returning the row. The executor asks it before every step (ADR 0787
   *  D5), where `getRun` would load inputs, outputs and the whole metadata each time. Any
   *  other value, an absent key and a missing run are false. */
  isRunMetadataFlagSet(runId: string, key: string): Promise<boolean>;
  /** Newest first (`created_at DESC, run_id DESC` — the tie-break makes the order total, so a
   *  keyset cursor is exact). `before` (RFC 0182 `listRuns` pagination, ADR 0658) returns
   *  only runs strictly older than the given (createdAt, runId) pair — the last item of the
   *  previous page. */
  listRuns(filter: {
    tenantId?: string;
    workflowId?: string;
    status?: string;
    limit?: number;
    before?: { createdAt: string; runId: string };
  }): Promise<readonly RunRecord[]>;
  /** ADR 1226 D6 / P5a — every tenant's runs that reached a terminal state in
   *  `[fromIso, toIso)` (`completed_at`, which only a terminal transition sets),
   *  newest first (`completed_at DESC, run_id DESC`, a total order, so the
   *  `before` cursor, the previous page's last row, is exact). The run-cost
   *  reconcile job's read; served by `idx_runs_completed`. Optional: a backend
   *  without it runs no reconcile. */
  listRunsCompletedBetween?(q: {
    fromIso: string;
    toIso: string;
    limit: number;
    before?: { completedAt: string; runId: string };
  }): Promise<readonly RunRecord[]>;
  /** #4531 — the home tiles' "my runs" read, done in the database. Scans at most
   *  `scanCap` of the tenant's newest runs (`created_at DESC, run_id DESC` on the
   *  tenant index — the BOUNDED inner LIMIT; a bare jsonb predicate under the outer
   *  LIMIT would scan the whole tenant when the caller owns few runs), keeps the rows
   *  whose owner MAY be `owner` (stamp principal, anon principal, or legacy
   *  `actingUserId` — a superset the caller re-checks exactly with `runOwner`), and
   *  returns at most `limit` of them as five columns plus the four owner keys of
   *  `metadata`. No `owner` ⇒ every scanned row. `scanExhausted` is true when the
   *  tenant has runs older than the scan reached. */
  listRunSummaries(filter: {
    tenantId: string;
    owner?: { principal: string; subject: string };
    scanCap: number;
    limit: number;
  }): Promise<{ runs: readonly RunSummaryRow[]; scanExhausted: boolean }>;
  /** Child runs of a parent (snapshot `childRuns` + the cancel cascade) —
   *  served by the parent_run_id index so it never scans the tenant's runs
   *  (the O(tenant) listRuns+filter it replaced blew the 30s statement
   *  timeout at ~4k runs/tenant: the 2026-07-14 silent-board incident). */
  listRunsByParent(parentRunId: string): Promise<readonly RunRecord[]>;
  /** Per-tenant activity summary for tenants matching `tenantPrefix` that own
   *  at least one run (ADR 0372 — the anon-tenant lifecycle sweep's evidence).
   *  `lastHumanRunAt` is the newest run WITHOUT a `metadata.schedule` stamp —
   *  scheduler-fired runs must never make an abandoned tenant look active (the
   *  2026-07-15 misclassification lesson). All timestamps ISO or null. */
  listTenantActivity(tenantPrefix: string, limit: number): Promise<ReadonlyArray<{
    tenantId: string;
    firstRunAt: string | null;
    lastHumanRunAt: string | null;
    lastChatAt: string | null;
  }>>;
  /** ADR 0372 correction (grade-pass DATA-1): the run-anchored enumerator
   *  above never sees a tenant with ZERO runs — yet hostext-only tenants
   *  exist (e.g. Studio provisioning writes roster/profile rows on first
   *  touch), and they were permanently invisible to the anon sweep. This leg
   *  enumerates tenants matching `tenantPrefix` that own at least one
   *  host-extension row CARRYING a JSON `tenantId` (the same probe the purge
   *  fallback trusts), with the newest hostext write + newest chat touch as
   *  the abandonment evidence. Known limitations (stated, not hidden): a row
   *  whose value lacks a TOP-LEVEL `tenantId` doesn't anchor its tenant here —
   *  every provisioning-shaped store (roster, agent-profile) carries it; and
   *  ANY hostext write counts as activity with no human/machine distinction —
   *  a future background rewriter of tenant-carrying rows would immortalize
   *  anon tenants (the inverse of the scheduler-flood lesson the run leg
   *  encodes; nothing does this today — marker self-heals live in the
   *  non-anchoring `hostextidx:` keyspace). */
  listHostExtTenantActivity(tenantPrefix: string, limit: number): Promise<ReadonlyArray<{
    tenantId: string;
    lastHostExtAt: string;
    lastChatAt: string | null;
  }>>;
  /** ADR 0369 — cheap EXISTS probe: does ANY run (optionally with the given
   *  status) reference this workflow definition? Serves the delete guard
   *  (refuse while referenced — replay/`:fork` re-resolve by id) and the
   *  promote gate (requires a 'completed' review run). Index-backed; never
   *  a tenant scan. */
  hasRunForWorkflow(workflowId: string, filter?: { status?: RunRecord['status'] }): Promise<boolean>;
  /** ADR 1254 §4.1 — the "here now" read: how many of a workflow's NON-terminal
   *  runs sit at each node, grouped by the definition revision they pinned
   *  (`metadata.definitionRevision`), the node (`current_node_id`), the status,
   *  and `readMeta` — the projection of exactly `readKeys` out of the run's
   *  metadata (absent keys omitted), so the caller can apply the run-read
   *  decision per GROUP without loading a run. One GROUP BY; capped at
   *  {@link ACTIVE_RUN_GROUPS_CAP} groups (or a smaller `cap`), `truncated` when
   *  more exist. */
  countActiveRunsByNode(filter: { tenantId: string; workflowId: string; readKeys: readonly string[]; cap?: number }): Promise<{
    groups: ReadonlyArray<{ revision: string | null; nodeId: string | null; status: string; readMeta: Record<string, unknown>; count: number }>;
    truncated: boolean;
  }>;
  /** ADR 0371 — the sweeper's feed: terminal runs whose removal_at has
   *  passed, oldest deadline first, index-backed. */
  listRunsPastRemoval(now: string, limit: number): Promise<readonly RunRecord[]>;
  /** ADR 1172 correction (grade-workflows) — of `runIds`, the ones that some
   *  NON-TERMINAL run names as its `parent_run_id` (a replay/branch fork, or a
   *  sub-run, that is still pending/running/waiting). A resumed replay fork
   *  re-reads its source's events and resolved interrupts
   *  (`executor.ts` `replaySourceRunId`, `forkReplayResolutions.ts`); if the
   *  source is gone the fork's side effects fire for real. Retention MUST keep
   *  every id returned here. ONE indexed query (the parent_run_id index) per
   *  call — the sweeper calls it once per batch. Empty input ⇒ empty set. */
  listRunIdsWithLiveDependents(runIds: readonly string[]): Promise<ReadonlySet<string>>;
  /** ADR 0371 — un-stamp a run (sweep found it non-terminal, or a pin needs
   *  the deadline gone). Explicit method: exactOptionalPropertyTypes bans an
   *  `undefined` patch field, and `null` isn't in the record shape. */
  clearRunRemoval(runId: string): Promise<void>;
  /** Permanently remove a run + its events / interrupts / invocation-log
   *  rows (no FK cascade in this schema, so the delete is explicit).
   *  Returns true if a run row existed. Tenant authorization is enforced at
   *  the route, not here. */
  deleteRun(runId: string): Promise<boolean>;

  // ── run dispatch lease (multi-instance crash recovery) ──
  /**
   * Stamp the dispatch lease on a run: `dispatchOwner = owner`,
   * `dispatchLeaseExpiresAt = leaseExpiresAt` (epoch ms). Called by `executeRun`
   * at start. Pass `(null, null)` to clear. Best-effort — a missing run is a no-op.
   */
  setRunDispatchLease(runId: string, owner: string | null, leaseExpiresAt: number | null): Promise<void>;
  /**
   * ADR 0740 — ATOMICALLY claim the right to EXECUTE a run. The execution fence.
   *
   * `setRunDispatchLease` above is an unconditional stamp: two deliveries of one
   * accepted run (the `setImmediate` dispatch hint racing a `dispatch_outbox`
   * redelivery, or two instances) both stamp it and BOTH EXECUTE — measured as
   * one HTTP effect arriving twice and two `run.completed` on one run
   * (`WHD-12`). This is the conditional form, ONE statement, so exactly one
   * contender wins on sqlite and on Postgres alike:
   *
   *   claimed       the caller now owns the run; the lease is stamped.
   *   held          another execution holds a LIVE lease on a pending/running
   *                 run. A fresh dispatch that gets this is a DUPLICATE DELIVERY
   *                 and must not execute.
   *   not-runnable  the run is terminal (`completed`/`failed`/`cancelled`).
   *                 Re-executing finished work is never a legitimate delivery.
   *   missing       no such row. Nothing to contend over; callers proceed.
   *
   * ADMITTED when the run is not terminal AND any of: no owner yet; the lease is
   * absent or EXPIRED (crash recovery — the orphan lane's re-dispatch must keep
   * working); or the run is SUSPENDED (`paused`/`waiting-*`). That last arm is
   * load-bearing: nothing clears `dispatch_owner` at suspend, so a run waiting
   * days on an approval still carries its first executor's lease, and a resume
   * dispatched on any OTHER instance is legitimate by definition — the previous
   * execution RETURNED. A plain owner/expiry CAS would reject it, intermittently
   * and only in multi-instance deploys.
   *
   * `seen` is for a resume, which acts on the run it READ. The claim then also
   * needs the row to still have that status and that scheduler snapshot, and it
   * sets the row to `running` in the same statement. So of two resumes that read
   * the same parked run only one wins, and the other gets `held` and reads again.
   */
  claimRunExecution(runId: string, owner: string, nowMs: number, leaseExpiresAt: number, seen?: Pick<RunRecord, 'status' | 'schedulerSnapshot'>): Promise<RunExecutionClaim>;
  /**
   * RENEW the dispatch lease **only if `owner` still holds it** (ADR 0585 P0b).
   * Returns `true` when the row was updated, `false` when this instance is no
   * longer the owner (or the run is gone).
   *
   * ── WHY THIS IS NOT `setRunDispatchLease` ─────────────────────────────────
   *
   * `setRunDispatchLease` is an UNCONDITIONAL `UPDATE … WHERE run_id = ?`. As a
   * DISPATCH-TIME stamp that is correct — the caller is claiming the run. As a
   * RENEWAL it is a defect: an instance that was reclaimed while suspended
   * (Cloud Run `cpu-throttling` stops a detached run mid-flight) would, on its
   * next heartbeat, **take the run back from the legitimate new owner** and
   * extend the lease by a full `RUN_DISPATCH_LEASE_MS`. The sweeper would then
   * see a healthy lease and never re-reclaim, so the new owner is silently
   * disowned and the zombie's ownership is self-renewing.
   *
   * Unreachable today only because the lease (ceiling + 120s) outlives the
   * longest legal run, so a live run is never reclaimed. ADR 0585 P1 — which
   * shortens the lease — is exactly what would activate it.
   *
   * The `false` return is also the LIVENESS SIGNAL P0b is built on: it is how a
   * resumed instance learns it lost the run, at no extra read, on a write it
   * was making anyway.
   *
   * Compare-and-swap on an owner token is the same shape as `kvCompareAndSwap`
   * below; this is not a new concurrency primitive in this interface.
   */
  renewRunDispatchLeaseIfOwner(runId: string, owner: string, leaseExpiresAt: number): Promise<boolean>;
  /**
   * Atomically claim up to `limit` ORPHANED runs for `workerId`: rows with
   * `status IN ('pending','running')`, `createdAt < staleBeforeIso` (a grace
   * window so freshly-dispatched runs are never raced), and the dispatch lease
   * absent or expired (`dispatchLeaseExpiresAt IS NULL OR < nowMs`). Sets a fresh
   * lease (`dispatchOwner=workerId`, `dispatchLeaseExpiresAt=nowMs+leaseMs`) and
   * returns the claimed runs for re-dispatch. MUST be multi-instance-safe
   * (Postgres `FOR UPDATE SKIP LOCKED`; sqlite a single write transaction).
   */
  claimOrphanedRuns(
    workerId: string,
    nowMs: number,
    staleBeforeIso: string,
    leaseMs: number,
    limit: number,
  ): Promise<readonly RunRecord[]>;

  // ── ADR 0551 P1 — durable dispatch outbox ──
  //
  // The outbox answers a question the dispatch LEASE cannot: the lease records
  // who is running a run, so it only exists once something has started running
  // it. Between `insertRun` and the first `executeRun` await there was nothing
  // durable at all — a process death in that window left an accepted run
  // `pending` with no record that anyone ever intended to start it, recoverable
  // only by the orphan sweeper's 2-minute grace scan of ALL pending runs.
  //
  // The outbox is written WITH the run and claimed by a leased worker, so the
  // intent is durable from the moment the run is visible. The run-dispatch
  // lease above remains the EXECUTION fence — this queue never becomes a second
  // executor, it only decides when `executeRun` is invoked.
  /**
   * Atomically claim up to `limit` DUE outbox rows for `workerId`: rows with
   * `status='pending'`, `nextAttemptAt <= nowMs`, and the claim lease absent or
   * expired. Sets the lease (`claimedBy=workerId`, `claimExpiresAt=nowMs+leaseMs`)
   * and returns the claimed rows. MUST be multi-instance-safe — Postgres uses
   * `FOR UPDATE SKIP LOCKED`; sqlite a single write transaction.
   */
  claimDispatchOutbox(
    workerId: string,
    nowMs: number,
    leaseMs: number,
    limit: number,
  ): Promise<readonly DispatchOutboxRecord[]>;
  /** Read one row (or null). Exists for the worker's own re-check and for tests. */
  getDispatchOutbox(runId: string): Promise<DispatchOutboxRecord | null>;
  /**
   * Retire a dispatch intent that has been DISCHARGED — the worker observed the
   * run leave `pending`, or the run no longer exists.
   *
   * DELETES the row rather than marking it terminal, for the same reason
   * `releaseIdempotentResponse` does (ADR 0549): a queue whose completed rows
   * accumulate needs a retention sweep, and a retention sweep is one more thing
   * that can silently stop running. Deleting makes the table self-bounding.
   *
   * Idempotent — deleting an absent row is a no-op, so a duplicate delivery
   * cannot fail on the second retire.
   */
  completeDispatchOutbox(runId: string): Promise<void>;
  /**
   * Return a claimed row to the queue with `attempts + 1`, the lease cleared and
   * the caller-computed backoff `nextAttemptAt`. When `dead` is true the row
   * becomes terminal `dead` instead (attempts exhausted); it is deliberately NOT
   * deleted, so an operator surface can see intents that were never discharged.
   */
  rescheduleDispatchOutbox(
    runId: string,
    nextAttemptAt: number,
    dead: boolean,
    error: string,
  ): Promise<void>;

  // ── ADR 0551 P2 — operator visibility + redrive ──
  /**
   * Whole-queue aggregates: pending depth, dead depth, and the creation time of
   * the oldest pending row. Computed by the adapter (COUNT/MIN) rather than by
   * counting a capped listing, because a capped count under-reports precisely
   * when the queue is deep enough to matter.
   */
  dispatchOutboxStats(): Promise<DispatchOutboxStats>;
  /** Newest-first page of rows in one state, for the operator projection. */
  listDispatchOutbox(filter: { status: DispatchOutboxRecord['status']; limit: number }): Promise<readonly DispatchOutboxRecord[]>;
  /**
   * REDRIVE a `dead` row back to `pending` with a fresh attempts budget.
   *
   * A COMPARE-AND-SET, not a state-machine check: the `WHERE ... AND status =
   * 'dead'` predicate is evaluated by the same statement that writes, so two
   * concurrent redrives of one row produce exactly ONE re-queue. A read-then-
   * write would let both callers observe `dead` and both write `pending`,
   * which is the "state machine is not a CAS" failure that has already produced
   * a duplicated refund in this codebase.
   *
   * Returns `true` when THIS call performed the transition, `false` when the row
   * is absent or was not `dead` (already redriven by a peer, or never dead).
   * `reason` is recorded on the row as `last_error` so the queue itself carries
   * why it was re-queued; the audit chain carries who did it.
   */
  redriveDispatchOutbox(runId: string, nextAttemptAt: number, reason: string): Promise<boolean>;

  // ── annotations (RFC 0056 — per-run side-store, NOT the event log) ──
  insertAnnotation(record: AnnotationRecord): Promise<void>;
  listAnnotations(runId: string): Promise<readonly AnnotationRecord[]>;

  // ── events ──
  /** Atomic append: assigns next sequence per (runId), returns sequence.
   *  `opts.analytics: 'skip'` (ADR 1186 D3b) writes no analytics outbox row:
   *  for an append that is a copy, not a new business event (the `:fork`
   *  prefix). */
  appendEvent(input: Omit<EventRecord, 'sequence'>, opts?: AppendEventOptions): Promise<EventRecord>;
  /**
   * Bulk append for INITIAL LOADS (the demo seed) — one round-trip instead of N.
   * Assigns the same monotonic per-(runId) `sequence` as `appendEvent` (continuing
   * from each run's current max, in array order) and preserves the per-run
   * serialization, so the result is byte-identical to N `appendEvent` calls. Use
   * for bulk-loading; the hot path stays on `appendEvent`.
   *
   * `opts.analytics: 'skip'` (ADR 1186 D3b, OUT-1 grade-data) writes no
   * analytics outbox row for any event in the batch: for a load that is not a
   * real business event (the demo seed's fabricated history).
   */
  appendEventsBatch(inputs: readonly Omit<EventRecord, 'sequence'>[], opts?: AppendEventOptions): Promise<EventRecord[]>;
  /**
   * ADR 1186 (WS14 ANA-2) — write analytics events to `analytics_event_outbox`.
   * Each row is validated (`validateAnalyticsOutboxRow`; a bad row throws and
   * nothing in the call is written) and inserted `ON CONFLICT (dedupe_key) DO
   * NOTHING`, all in one transaction. Returns how many rows were NEW.
   *
   * This is the AT-LEAST-ONCE lane for streams whose own write is a KV write
   * (behavioral analytics, CDP collect, email engagement): no transaction spans
   * a `kvSet` and this insert, so the caller writes its own record first and
   * this second, and the dedupe key makes a retry safe. Run events do NOT use
   * it: `appendEvent` / `appendEventsBatch` write their outbox rows inside the
   * event append's own transaction when `OPENWOP_ANALYTICS_OUTBOX=on`, for the
   * lifecycle types in `RUN_EVENT_ANALYTICS_TYPES` only.
   *
   * Writes regardless of the flag; callers check `analyticsOutboxEnabled()`.
   * Subject to the pending-row cap (ADR 1186 D6): at the cap nothing is
   * written and `inserted` is 0.
   */
  appendAnalyticsOutbox(rows: readonly AnalyticsOutboxRow[]): Promise<{ inserted: number }>;
  /**
   * ADR 1192 (ANA-3) — the exporter's read of its work queue: un-exported rows
   * (`exported_at IS NULL`) oldest `created_at` first, at most `opts.limit`
   * (clamped to `ANALYTICS_OUTBOX_LIMITS.maxBatch`). Read-only: it claims
   * nothing. The exporter's cross-instance lease makes one reader the normal
   * case, and the at-least-once contract (dedupe on read) covers the rest.
   */
  listPendingAnalyticsOutbox(opts: ListPendingAnalyticsOutboxOptions): Promise<StoredAnalyticsOutboxRow[]>;
  /**
   * ADR 1192 — stamp `exported_at` on rows the exporter has UPLOADED. Only
   * rows still un-exported are touched; returns how many changed. Called after
   * the upload succeeds, never before.
   */
  markAnalyticsOutboxExported(ids: readonly string[], exportedAt: string): Promise<{ updated: number }>;
  /** ADR 1192 — the un-exported backlog (count and oldest) and the
   *  dead-letter count, for Data Health. */
  analyticsOutboxBacklog(): Promise<AnalyticsOutboxBacklog>;
  /** ADR 1192 review L5 — is there ANY un-exported row? `SELECT 1 … LIMIT 1`
   *  on the partial index, so the exporter's idle tick never counts the queue.
   *  PQ-7: with `anonHeldBefore`, an `anon:` row younger than the hold does not
   *  count (the same filter `listPendingAnalyticsOutbox` applies), so a queue
   *  holding only held rows never loads the engine or takes the lease. */
  hasPendingAnalyticsOutbox(opts?: { anonHeldBefore?: string }): Promise<boolean>;
  /** ADR 1192 grade fix PQ-5 — delete every outbox row of `tenantId`,
   *  exported or not. The analytics purge hook runs it BEFORE it deletes the
   *  tenant's file prefix, so an exporter mid-batch finds the tenant gone at
   *  its re-check and deletes its late file instead of stamping it. OPTIONAL. */
  deleteAnalyticsOutboxForTenant?(tenantId: string): Promise<{ deleted: number }>;
  /** ADR 1186 ANA-7a — the rows of `tenantId` whose `subject_ref` is one of
   *  `subjectRefs`, exported or not, oldest first, at most `limit`. The subject
   *  access export reads it. An empty `subjectRefs` returns `[]`. OPTIONAL. */
  listAnalyticsOutboxForSubject?(tenantId: string, subjectRefs: readonly string[], limit: number): Promise<StoredAnalyticsOutboxRow[]>;
  /** ADR 1186 ANA-7a — delete the rows of `tenantId` whose `subject_ref` is one
   *  of `subjectRefs`, exported or not (the subject eraser). Rows of another
   *  tenant with the same ref are never touched. An empty `subjectRefs` deletes
   *  nothing. OPTIONAL. */
  deleteAnalyticsOutboxForSubject?(tenantId: string, subjectRefs: readonly string[]): Promise<{ deleted: number }>;
  /** ADR 1192 review M4 — the distinct tenants that still own at least one of
   *  `ids` (exported or not). A tenant torn down between the exporter's read
   *  and its stamp owns none: its late file is deleted, not stamped. */
  analyticsOutboxTenantsPresent(ids: readonly string[]): Promise<string[]>;
  /** ADR 1192 PQ-1 review (PR #6455) — does `tenantId` own ANY outbox row,
   *  exported or not? The orphan-prefix sweep treats one as an anchor: a
   *  tenant with outbox rows is live, and its files are not orphans. OPTIONAL
   *  (absent: the sweep falls back to its other anchors). */
  analyticsOutboxHasTenant?(tenantId: string): Promise<boolean>;
  /**
   * ADR 1186 D6 / ADR 1192 — delete EXPORTED rows whose `exported_at` is before
   * `before`, at most `limit` per call. Un-exported rows are never touched.
   */
  pruneExportedAnalyticsOutbox(before: string, limit: number): Promise<{ deleted: number }>;
  /**
   * THE SEAT (`spec/v2/core/persistence.md` §"The seat"). The one event-list
   * method, and therefore where the era adapter sits: an era-`2` log (a run
   * created before this host's v2 cut) is translated through
   * `schemas/v2/event-codemap.json` for a major-2 reader, and an era-`3` log is
   * mapped back to its v1 spelling for the v1 wire. `sequence` is preserved
   * verbatim, INCLUDING `0`; the cursor stays exclusive (`sequence > fromSeq`).
   *
   * `contract` names the protocol major the caller is serving. Omit it: the
   * adapter reads the current request's negotiated major from its async context,
   * so no route has to remember. Pass it ONLY where the read escapes the
   * request's context — the SSE gap fetch, scheduled from the appender.
   */
  listEvents(runId: string, opts?: { fromSeq?: number; limit?: number; contract?: 1 | 2 }): Promise<readonly EventRecord[]>;
  /**
   * RFC 0194 §A — the terminal event type that CLOSED this run's log
   * (`run.completed` | `run.failed` | `run.cancelled`), or null while it is
   * open. The same indexed question `appendEvent` asks before a forward append,
   * exposed so a recovery path can ask it BEFORE writing anything. OPTIONAL:
   * a caller without it falls back to catching `RunLogClosedError`.
   */
  runLogClosedBy?(runId: string): Promise<string | null>;
  /**
   * ADR 0754 — the FIRST event of `type` in `runId`'s log whose top-level
   * `payload[payloadKey]` equals `payloadValue`, found by the DATABASE in one
   * round-trip over the existing `(run_id, sequence)` index — never by paging the
   * log into the process (`getArtifact` used to page up to 100 × 500 events and
   * silently 404 past 50k). `payloadKey` is an identifier (`^[A-Za-z0-9_]+$`);
   * `type` is the caller's (v1) vocabulary, translated to the stored era by the
   * event-era wrapper exactly as `appendEvent` translates it.
   */
  findFirstEventByPayload(runId: string, type: string, payloadKey: string, payloadValue: string, opts?: { nodeId?: string; newestFirst?: boolean }): Promise<EventRecord | null>;
  /** The highest sequence in the run's log, or **-1 when the log is empty** —
   *  the first event is 0 (RFC 0171 §A.3), so 0 is a real sequence and cannot
   *  double as the empty sentinel. */
  getMaxSequence(runId: string): Promise<number>;

  // ── interrupts ──
  insertInterrupt(record: InterruptRecord): Promise<void>;
  getInterrupt(interruptId: string): Promise<InterruptRecord | null>;
  getInterruptByToken(token: string): Promise<InterruptRecord | null>;
  /** The newest OPEN interrupt of this node; with `includeResolved`, the newest of any state. */
  getInterruptByNode(runId: string, nodeId: string, opts?: { includeResolved?: boolean }): Promise<InterruptRecord | null>;
  /** ADR 1001 D3.2 — the newest RESOLVED interrupt of this run and node whose
   *  re-invoke resume key (`data.__resumeKey`) equals `resumeKey`, or null. The
   *  served-by-key read behind an opt-in `durable` ctx.suspend: a node that
   *  suspends more than once is re-entered with only the LATEST resolution
   *  seeded, so an earlier key must be readable from its own resolved row. */
  getResolvedInterruptByKey(runId: string, nodeId: string, resumeKey: string): Promise<InterruptRecord | null>;
  /** Resolve an interrupt — CONDITIONAL on it still being open (resolved_at
   *  IS NULL). Returns true iff THIS call won the resolve (changed a row), so a
   *  concurrent lazy-timeout + periodic-sweep (or two votes) can't both emit
   *  `interrupt.resolved`/`run.failed` (ENG-6). An already-resolved interrupt
   *  returns false and is left untouched. */
  resolveInterrupt(interruptId: string, resolvedValue: unknown, resolvedAt: string): Promise<boolean>;
  listOpenInterrupts(runId: string): Promise<readonly InterruptRecord[]>;
  /** All UNRESOLVED interrupts across runs (oldest first, up to `limit`).
   *  Backs the RFC 0093 §D approval-gate timeout sweep
   *  (`executor/approvalGateTimeout.ts`). */
  /**
   * Open interrupts across all runs, `limit` at a time, oldest first.
   * `after` is a keyset cursor `(createdAt, interruptId)` for paging, and
   * `newestFirst` returns the most recent instead. A single fixed window is not
   * enough for a sweep: interrupts that never expire pile up at the front of an
   * oldest-first window, and past `limit` of them nothing newer is ever reached
   * (see `executor/openInterruptSweep.ts`).
   */
  listOpenInterruptsAll(
    limit: number,
    opts?: { after?: { createdAt: string; interruptId: string }; newestFirst?: boolean },
  ): Promise<readonly InterruptRecord[]>;
  /** UNRESOLVED interrupts whose run belongs to `tenantId` (oldest first, up to
   *  `limit`), in ONE query. Backs the review inbox, which used to scan every
   *  tenant's open interrupts and fetch each one's run to discard it: ~500
   *  sequential reads per page load on a 4-connection pool, which starved the
   *  whole backend in prod (2026-09-28). Optional so storage fakes need not
   *  implement it; absent ⇒ the caller falls back to the global scan. */
  listOpenInterruptsForTenant?(tenantId: string, limit: number): Promise<readonly InterruptRecord[]>;
  /** ADR 0778 D8 — the runs named by `runIds`, in ONE query (missing ids are
   *  simply absent; order unspecified). The review inbox read the distinct runs
   *  of its interrupt page one `getRun` at a time, sequentially — up to 500
   *  reads per page on a 4-connection pool, re-reading rows its own JOIN had
   *  just touched. Optional so storage fakes need not implement it; absent ⇒
   *  the caller falls back to per-id `getRun`. */
  getRunsByIds?(runIds: readonly string[]): Promise<readonly RunRecord[]>;

  // ── webhooks ──
  insertWebhook(record: WebhookSubscriptionRecord): Promise<void>;
  getWebhook(subscriptionId: string): Promise<WebhookSubscriptionRecord | null>;
  /**
   * RFC 0201 §E / ADR 0747 — rotate an opted-in subscription's secret in ONE
   * statement: the current secret becomes `previousSecret`, `secret` becomes
   * the new (already-sealed) value. Doing it in SQL rather than read-modify-
   * write is what makes a second rotation inside an overlap retire the OLDEST
   * secret even when two rotations race: each UPDATE reads the row it writes.
   * Returns false when no row matched.
   */
  rotateWebhookSecret(
    subscriptionId: string,
    rotation: { secret: string; rotatedAt: number; previousSecretExpiresAt: number },
  ): Promise<boolean>;
  /**
   * `/grade-data` 2026-09-26 (WHROT-1) — NULL the at-rest `previous_secret` of every
   * subscription whose rotation overlap ended at or before `now`. Past that instant
   * the worker already refuses to sign with it (RFC 0201 §E.20); without this the
   * retired secret stayed in the row until the NEXT rotation or the row's delete,
   * i.e. indefinitely for a subscription rotated once. `rotated_at` and
   * `previous_secret_expires_at` are kept (rotation history, not key material).
   * Returns the number of rows cleared.
   */
  retireExpiredWebhookSecrets(now: number): Promise<number>;
  /**
   * ADR 0755 correction (2026-12-23) — replace the recorded registrant of ONE webhook in
   * `tenantId`, only while it still is `expected` (`null` = nobody recorded). Two
   * callers: an admin confirming a webhook nobody is recorded for, and the subject
   * erasure. Returns false when no row matched, and always on a Postgres boot held
   * below the migration that adds the column.
   */
  setWebhookCreator(tenantId: string, subscriptionId: string, expected: string | null, next: string): Promise<boolean>;
  /** The tenants that own at least one webhook nobody is recorded for (ADR 0755). Empty on
   *  a Postgres boot held below the migration that adds the column: nobody could be
   *  recorded there yet. */
  listTenantsWithUnknownWebhookCreators(): Promise<readonly string[]>;
  /**
   * WHROT-3 backfill — blank the enqueue-time `secret` copy on up to `limit`
   * terminal (`delivered`/`dead`) delivery rows still holding one: the rows
   * written before `markWebhookDeliveryDelivered` / the dead transition started
   * blanking. Bounded per call so a large backlog never becomes one long
   * statement; returns the rows changed (0 once the backlog is gone).
   */
  blankTerminalDeliverySecrets(limit: number): Promise<number>;
  /** Delete a subscription AND its `pending` deliveries, atomically (WHD-16):
   *  unregistering stops delivery. Delivered/dead rows are kept. */
  deleteWebhook(subscriptionId: string): Promise<void>;
  /** `tenantId` filter is exact-match on the owning tenant (RFC 0093 §A.3) —
   *  the delivery fanout and the tenant-scoped list/seam surfaces pass it so
   *  cross-tenant subscriptions never match. */
  listWebhooks(filter: { eventType?: string; tags?: readonly string[]; tenantId?: string }): Promise<readonly WebhookSubscriptionRecord[]>;

  // ── webhook deliveries (durable retry queue) ──
  /** Enqueue a delivery for the background worker (`webhookWorker.ts`) to attempt.
   *
   *  `requireSubscription` (RFC 0215 §B, ADR 0752): insert ONLY if the subscription
   *  still exists, atomically with respect to `deleteWebhook`. The fan-out reads
   *  `listWebhooks` and enqueues afterwards; without this an event racing an
   *  unregister inserts a fresh row AFTER the 204 and the worker attempts it.
   *  Returns false when the row was not inserted. Callers that enqueue for a
   *  subscription they do not persist (tests, the replay suppression lane) omit it. */
  enqueueWebhookDelivery(record: WebhookDeliveryRecord, opts?: { requireSubscription?: boolean }): Promise<boolean>;
  /**
   * Atomically claim up to `limit` *due* deliveries for `workerId`: rows with
   * `status='pending'`, `nextAttemptAt <= now`, and the claim lease absent or
   * expired. Sets the lease (`claimedBy=workerId`, `claimExpiresAt=now+leaseMs`)
   * and returns the claimed rows. MUST be multi-instance-safe — Postgres uses
   * `FOR UPDATE SKIP LOCKED`; sqlite a single write transaction.
   */
  claimDueWebhookDeliveries(
    workerId: string,
    now: number,
    leaseMs: number,
    limit: number,
    opts?: WebhookClaimOptions,
  ): Promise<readonly WebhookDeliveryRecord[]>;
  /** Mark a claimed delivery `delivered` (terminal). */
  /** Also blanks the row's enqueue-time `secret` copy (WHROT-2): since ADR 0747
   *  nothing on this revision reads it (the worker signs from the SUBSCRIPTION at
   *  send time, retries included), so keeping it only kept a possibly retired
   *  secret at rest for the delivery-retention window — unbounded by default
   *  (`OPENWOP_WEBHOOK_DELIVERY_RETENTION_DAYS` is opt-in). A row reaching `dead`
   *  is blanked the same way (WHROT-3, in `rescheduleWebhookDelivery`); only
   *  `pending` rows keep the copy, for a rollback to a pre-0747 revision. */
  markWebhookDeliveryDelivered(deliveryId: string, now: number): Promise<void>;
  /**
   * Reschedule a failed delivery: increment `attempts`, record `error`, clear the
   * lease. When `dead` is true the row becomes terminal `dead`; otherwise it
   * returns to `pending` with the caller-computed backoff `nextAttemptAt`.
   * A row already `delivered` is left alone (`/grade-data` 2026-09-26): a worker
   * whose lease lapsed mid-send must not re-arm a row a peer delivered — that
   * was a duplicate send, and would re-arm a row whose secret copy is blanked.
   */
  rescheduleWebhookDelivery(
    deliveryId: string,
    now: number,
    nextAttemptAt: number,
    dead: boolean,
    error: string,
  ): Promise<void>;
  /**
   * ADR 0395 (operator webhook-health panel) — READ over the existing queue:
   * deliveries for a set of subscriptions (server-side fan-in; the panel never
   * N+1s), optionally filtered by status, newest schedule first. A read, not a
   * new store.
   */
  listWebhookDeliveries(filter: {
    subscriptionIds?: readonly string[];
    status?: WebhookDeliveryRecord['status'];
    limit?: number;
  }): Promise<readonly WebhookDeliveryRecord[]>;
  /**
   * ADR 0395 — operator MANUAL RETRY: reset a `dead` (or stuck `pending`) row
   * back to a due `pending` with a fresh attempt budget and no lease. Returns
   * false when the delivery does not exist or is already `delivered`. Rides
   * the existing worker; no new sender.
   */
  retryWebhookDelivery(deliveryId: string, now: number): Promise<boolean>;

  // ── fire-once mutex (host-generated keys ONLY) ──
  /**
   * Atomically: if `key` is unknown, insert a `__pending__` placeholder and
   * return `{ claimed: true, existing: null }`. If `key` is already present,
   * return `{ claimed: false, existing: <the record> }`.
   *
   * Concurrent callers see exactly one `claimed: true`; the rest get the
   * existing record (which may itself be `__pending__` if the holder is
   * still building the response — caller MUST handle that case).
   *
   * ADR 0549 — **this is the daemons' distributed fire-once mutex, and NOTHING
   * ELSE.** It was previously named `claimIdempotency` and doubled as the HTTP
   * `Idempotency-Key` cache. That sharing was a critical defect: caller-supplied
   * keys landed in the same keyspace as machine-generated ones, so a request
   * carrying `Idempotency-Key: schedule-fire:<jobId>:<slot>` could win the
   * scheduler's claim and suppress the job. **Every key passed here MUST be
   * host-generated.** A caller-supplied value reaching this method is a security
   * bug, and `test/idempotency-lane-tripwire.test.ts` fails the build if a route
   * module calls it.
   *
   * Note the deliberate asymmetry with the HTTP lane: a claim here is NEVER
   * released on failure. Releasing would let a second instance re-fire work the
   * first instance may have partially performed; one skipped tick is the cheaper
   * error. The HTTP lane needs the opposite (release so the caller can retry),
   * which is precisely why the two cannot share an implementation.
   */
  claimOnce(key: string, createdAt: string): Promise<{ claimed: boolean; existing: IdempotencyRecord | null }>;
  /** Insert-or-replace a mutex marker (used to upgrade `__pending__` → a completion marker). */
  putOnce(record: IdempotencyRecord): Promise<void>;
  /**
   * Delete mutex rows whose key starts with `keyPrefix` and whose `createdAt`
   * is older than `olderThanIso`. Returns the number deleted.
   *
   * The daemons' keys are only needed for the brief concurrent-poll window, so
   * each daemon prunes its own prefix every tick to keep the table bounded.
   */
  pruneOnceByPrefix(keyPrefix: string, olderThanIso: string): Promise<number>;

  // ── RFC 0059 agent workspace (ADR 0551 — durable) ──
  /**
   * Read one workspace file, or null when absent FOR THIS OWNER.
   *
   * The owner triple is part of the key, so a miss for {T,W} can never surface
   * a file owned by {T2,W2} — the WCT-1 protocol-tier SECURITY invariant holds
   * structurally rather than by filtering after the read.
   */
  getWorkspaceFile(tenantId: string, workspaceId: string, path: string): Promise<WorkspaceFileRow | null>;
  /** List metadata (no bodies) for this owner, optionally prefix-filtered. */
  listWorkspaceFiles(tenantId: string, workspaceId: string, prefix?: string): Promise<Omit<WorkspaceFileRow, 'content'>[]>;
  /**
   * Atomic create/replace with optimistic concurrency.
   *
   * `ifMatch` is compared against the CURRENT row inside the same transaction
   * (sqlite) or a single conditional statement (postgres), so the check and the
   * write cannot straddle another writer. That is the whole point of moving off
   * the module Map: the previous CAS was instance-local, so two Cloud Run
   * instances could each believe they had won the same compare-and-set.
   *
   * Returns null when `ifMatch` does not match, with the current version so the
   * route can render `workspace_conflict`.
   */
  putWorkspaceFile(input: {
    tenantId: string;
    workspaceId: string;
    path: string;
    content: string;
    contentType: string;
    etagFor: (version: number, content: string) => string;
    ifMatch?: string;
    updatedAt: string;
  }): Promise<{ ok: true; row: WorkspaceFileRow } | { ok: false; currentVersion: number }>;
  /** Delete a file; true when one existed (so the route can 404). */
  deleteWorkspaceFile(tenantId: string, workspaceId: string, path: string): Promise<boolean>;

  // ── ADR 1219 D3 (BLOB-10) — media bytes in their own table ──
  // For installs with no object store: the bytes of a `media:bytes` row whose
  // `bytesAt` is `'table'`. Raw bytes, never base64. Every method names the
  // tenant, and a row is found only under its own tenant. Optional: a backend
  // without them never holds a `'table'` row.
  /** Insert or replace one asset's bytes. */
  mediaBytesPut?(input: { tenantId: string; token: string; content: Buffer; createdAt: string }): Promise<void>;
  /** The whole of one asset's bytes, or null when absent for this tenant. */
  mediaBytesGet?(tenantId: string, token: string): Promise<Buffer | null>;
  /** `length` bytes from `start` (fewer at the end), or null when absent for this tenant. */
  mediaBytesGetRange?(tenantId: string, token: string, start: number, length: number): Promise<Buffer | null>;
  /** Delete one asset's bytes; true when a row existed. */
  mediaBytesDelete?(tenantId: string, token: string): Promise<boolean>;

  // ── HTTP idempotency ledger (caller-supplied keys) ──
  /**
   * ADR 0549 — atomically claim `(tenantId, endpoint, key)` for a request whose
   * body digests to `requestDigest`.
   *
   * The tenant component is what makes this tenant-safe, and it MUST be the
   * tenant the request was AUTHORIZED under (post-`forbidden_tenant` check),
   * never a value read straight off the request. The endpoint component keeps
   * two routes from colliding on one key.
   *
   * Storage decides the outcome inside the same transaction as the claim, so
   * the route cannot introduce a check-then-act race between "is there a row"
   * and "what does it say".
   */
  claimIdempotentResponse(input: {
    tenantId: string;
    endpoint: string;
    key: string;
    requestDigest: string;
    createdAt: string;
    /**
     * ADR 0549 P1 — how long this claim is held before another caller may
     * reclaim it. Pass `idempotencyLeaseMs()`; do NOT hand-pick a value. A
     * lease shorter than the request timeout lets a merely-SLOW holder be
     * reclaimed, and then both it and the reclaimer create work — the exact
     * duplicate the ledger exists to prevent.
     */
    leaseMs: number;
    /**
     * ADR 1194 I1 — the SAME `(tenantId, key)` may already live under a second
     * namespace (the persisted `/v1` spelling, `LEGACY_LEDGER_NAMESPACE`), whose
     * rows carry their own digest. When set, the adapter decides inside ONE
     * transaction (Postgres: under `pg_advisory_xact_lock` on the tenant and key):
     *
     *   - the namespace a new row is NOT inserted under is looked up first; a row
     *     there decides the outcome against ITS digest (replay, mismatch,
     *     in-flight, or an expired pending row reclaimed in place);
     *   - otherwise the claim runs as before in the insert namespace, which is
     *     `legacy.endpoint` when `insertHere` (I1) and `endpoint` otherwise (I2).
     *
     * `claimedAs` on a `claimed` result names the namespace the row lives in.
     * Pass it through `claimIdempotentLedger`; never build this by hand.
     */
    legacy?: { endpoint: string; requestDigest: string; insertHere: boolean };
  }): Promise<IdempotentClaim>;
  /**
   * Commit the final response for a claim this caller won. Never overwrites a
   * row that is already `completed`. `endpoint` is the claim's `claimedAs`
   * (ADR 1194 I1), the namespace the row lives in.
   */
  completeIdempotentResponse(input: {
    tenantId: string;
    endpoint: string;
    key: string;
    responseStatus: number;
    responseBody: string;
    runId?: string | null;
    updatedAt: string;
    /**
     * ADR 0549 P1 — compare-and-set. The write applies only if the row still
     * carries THIS token, so a holder whose lease expired and was reclaimed
     * cannot overwrite the response the reclaimer already committed.
     */
    claimToken: string;
  }): Promise<boolean>;
  /**
   * ADR 0549 P1 — give up a claim this caller holds, so the key is immediately
   * retryable instead of being 409-locked until the lease expires.
   *
   * DELETES the row rather than marking it `released`: the retry path then
   * becomes byte-identical to a first attempt, with no second "revive a
   * released row" code path to get wrong. Losing the digest is correct — the
   * attempt FAILED, so there is no response for a differing body to be
   * inconsistent with.
   *
   * A no-op when the row is already `completed`. That is what makes the
   * caller's `finally` safe without it having to reason about which errors
   * count as pre-commit: the state machine closes the window, not the handler.
   *
   * `endpoint` is the claim's `claimedAs` (ADR 1194 I1).
   */
  releaseIdempotentResponse(input: {
    tenantId: string;
    endpoint: string;
    key: string;
    claimToken: string;
  }): Promise<void>;
  /**
   * Delete ledger rows created before `olderThanIso`. Returns the number
   * deleted. Driven by the ADR 0380 size-hygiene tick on the same TTL the
   * mutex table uses.
   *
   * This exists because splitting the lanes also split their retention: the
   * `pruneOnceByPrefix('')` sweep that used to be the HTTP cache's only
   * cleaner no longer reaches these rows. A cache without expiry is a defect,
   * not a policy choice.
   */
  pruneIdempotentResponses(olderThanIso: string): Promise<number>;

  /**
   * ADR 0987 D6 — runs currently holding a concurrency slot: an admission key and
   * a status in `ADMISSION_HOLDING_STATUSES`, across every scope. Bounded: it
   * counts at most `limit` rows (the status-led runs index, never a scan of the
   * table), so a return of `limit` means "at least `limit`". The keys are
   * digests, so the count cannot be split by scope family.
   */
  countAdmissionHolding(limit: number): Promise<number>;

  // ── audit log ──
  /** Total audit rows — the RUNDATA-3 growth gauge (audit_log is unbounded
   *  BY DESIGN: security events persist past deletion; measure before deciding
   *  any retention for it). Emitted hourly by the retention sweep tick. */
  countAuditRows(): Promise<number>;
  appendAudit(input: {
    timestamp: string;
    principalId?: string;
    action: string;
    resource?: string;
    outcome?: string;
    payload?: unknown;
    /** ADR 1165 — the tenant this event belongs to. Optional: when absent the
     *  adapter reads `payload.tenantId` (the long-standing convention); a row
     *  with neither is a host-level event and stores NULL. */
    tenantId?: string;
  }): Promise<void>;

  // ── ADR 1165 conversions (driven by the ADR 1164 backfill runner) ──
  /** Fill `audit_log.tenant_id` from `payload.tenantId` for one window of rows
   *  ordered by `audit_id`. Idempotent. `cursor: null` ⇒ no rows remain. */
  backfillAuditTenant(afterAuditId: string | null, limit: number): Promise<{ cursor: string | null; updated: number }>;
  /** Fill `tenant_id` on events / interrupts / invocation_log / invocation_claim
   *  from the owning run, for one window of RUNS ordered by `run_id`. Idempotent. */
  backfillRunChildrenTenant(afterRunId: string | null, limit: number): Promise<{ cursor: string | null; updated: number }>;
  /** ADR 1185 ISO-9 — fill `tenant_id` on one {@link ParentTenantTable} from its
   *  parent (session, relay device, run; for `run_budget`, the autonomous bucket
   *  key), for one window of PARENT keys ordered ascending after `afterKey`.
   *  Idempotent: only rows whose `tenant_id` is still NULL are touched.
   *  `cursor: null` ⇒ no parents remain for this table. */
  backfillParentTenant(table: ParentTenantTable, afterKey: string | null, limit: number): Promise<{ cursor: string | null; updated: number }>;
  /** Rows still missing a derivable `tenant_id`, per table (Data Health). Covers
   *  ADR 1165's tables and the ISO-9 parent-tenant tables.
   *
   *  TK-W3-2 — each run-child and parent-tenant table also has a
   *  `<table>.unfillable` key: rows with a NULL `tenant_id` that no conversion
   *  can fill, because their run, session or relay device is gone (or, for
   *  `run_budget`, the bucket names no tenant). The plain `<table>` key excludes
   *  them, so a zero there never means "no NULLs left". */
  countRowsMissingTenant(): Promise<Record<string, number>>;

  /** Read-side of the audit log (ADR 0028 — the governance audit VIEW
   *  composes over this; no second audit store exists). Newest first.
   *  `beforeIso` is an INCLUSIVE upper bound (timestamp <= beforeIso) — the
   *  paging cursor for reads past the per-call limit clamp; same-timestamp
   *  boundary rows repeat across pages, so pagers dedupe by auditId.
   *  `resource` is an EXACT-match pushdown (indexed: idx_audit_resource_ts) —
   *  a per-subject consumer MUST use it instead of newest-N-then-filter,
   *  which truncates the subject's history behind unrelated rows (the
   *  twin-recall reader shipped that shape and showed "never recalled" over
   *  real recalls once 500 other rows landed). */
  listAudit(filter?: { actionPrefix?: string; resource?: string; sinceIso?: string; beforeIso?: string; limit?: number; /** ADR 1165 — only this tenant's rows, filtered in SQL. */ tenantId?: string }): Promise<
    Array<{
      auditId: string;
      timestamp: string;
      principalId?: string;
      action: string;
      resource?: string;
      outcome?: string;
      payload?: unknown;
      /** ADR 1165 — the row's tenant column (absent for host-level events and for
       *  rows the `audit-tenant-column` conversion has not reached yet). */
      tenantId?: string;
    }>
  >;

  // ── invocation log (engine-side idempotency, `spec/v1/idempotency.md` Layer 2) ──
  /**
   * ADR 0549 P3 — keyed on the RFC 0150 §B **logical effect identity**
   * (`host/effectIdentity.ts`), which already folds in tenant, run, node,
   * logical-invocation ordinal and provider key.
   *
   * `attempt` is NOT part of the identity — §B retired the `attempt`-bearing
   * composition as a safety-fix. It is retained as a COLUMN because the spec
   * keeps it as telemetry and because ADR 0326 P3a's replay/fork fidelity needs
   * the per-attempt outcome sequence: a replay must reproduce "failed at
   * attempt 1, succeeded at attempt 2" rather than compressing it.
   *
   * So there are two reads, and the difference is the point:
   *   - `getInvocation` — EXACT `(identity, attempt)`. The replay/fork path.
   *   - `getLatestInvocation` — the newest outcome recorded for the identity,
   *     whatever attempt produced it. The LIVE path, and the read that is
   *     retry-stable.
   *
   * `runId`/`nodeId` ride along because they are the table's cascade-delete and
   * index columns, not because the identity needs them.
   */
  getInvocation(key: { runId: string; nodeId: string; attempt: number; invocationId: string }): Promise<unknown | null>;
  /** Retry-stable read — the newest recorded outcome for this logical effect. */
  getLatestInvocation(key: { runId: string; nodeId: string; invocationId: string }): Promise<unknown | null>;
  putInvocation(
    key: { runId: string; nodeId: string; attempt: number; invocationId: string },
    result: unknown,
    /** RFC 0173 §C.2 — the idempotency key this attempt PRESENTED to the
     *  provider, when the caller put one on the wire. Recorded so the effect
     *  ledger can report it as `providerKey`; an update that omits it keeps the
     *  value already stored rather than clearing it. */
    opts?: {
      presentedKey?: string;
      /** RFC 0260 §C (ADR 1142 D7) — the recipe-2 key of an LLM provider call,
       *  `"<recipe>:<digest>"`. Like `presentedKey`, an update that omits it
       *  keeps the stored value. */
      llmCacheKey?: string;
    },
  ): Promise<void>;
  /** RFC 0260 §C.3 (ADR 1142 D8) — the stored recipe-2 key of one record, so a
   *  fork copies it verbatim instead of recomputing it. */
  getInvocationLlmCacheKey(key: { runId: string; nodeId: string; attempt: number; invocationId: string }): Promise<string | null>;

  /**
   * ADR 0618 — the ATOMIC CLAIM the Layer-2 effect guard must be.
   *
   * `spec/v1/idempotency.md` §"Concurrent duplicates (Layer 2)" (Stable v1.7):
   *
   * > *the persist that guards the effect **MUST** be an atomic claim: exactly
   * > one executor wins the compare-and-set / insert-if-absent and fires, and
   * > the other observes the hit … A non-atomic read-then-write does **NOT**
   * > satisfy the exactly-once guarantee under concurrent delivery.*
   *
   * WHY THE MEMO CANNOT BE THE CLAIM. `putInvocation` is `INSERT OR REPLACE`
   * keyed `(run, node, attempt, providerKey)`. It always wins — so it can never
   * report a conflict, which is the one thing a claim exists to do — and its key
   * carries `attempt`, so two ATTEMPTS at one identity would each mint a row.
   * The claim is keyed on the RETRY-STABLE identity, without `attempt`, which is
   * the identity §B made retry-stable in the first place.
   *
   * TAKEOVER, and why it is not optional. A pure insert-if-absent converts a
   * duplicate into a LOST effect when the winner dies between claiming and
   * firing: the row is present, no result is ever written, and every later
   * executor declines forever. Layer 1 already answers this — v1.5 defines
   * "atomic reclaim of an expired pending owner" — so Layer 2 takes the same
   * shape: a claim older than `staleAfterMs` with NO recorded result may be
   * taken over, atomically, by exactly one contender.
   *
   * Returns `true` iff THIS caller now holds the claim and must fire.
   */
  claimInvocation(
    key: { runId: string; nodeId: string; invocationId: string },
    opts: { nowMs: number; staleAfterMs: number },
  ): Promise<boolean>;

  /** Release a claim whose effect did NOT fire, so a contender is not made to
   *  wait out `staleAfterMs` for a failure the holder already knows about.
   *  Best-effort: a crash simply falls back to the takeover path. */
  releaseInvocationClaim(key: { runId: string; nodeId: string; invocationId: string }): Promise<void>;

  /**
   * ADR 0591 — the durable effect ESCAPE ledger. A SEPARATE concern from the
   * invocation log above, and the separation is load-bearing.
   *
   * `putInvocation` MEMOIZES a result: one row per identity, overwritten, which
   * is right for dedup/replay. This APPENDS a fact: the effect for this
   * identity left the host, again. A second escape is a new row, never an
   * overwrite — that is the entire point, because counting the memo table
   * cannot distinguish "dedup suppressed the second fire" from "it fired twice
   * and the write overwrote the evidence" (measured; sqlite mig 42).
   *
   * THE CALLER DOES NOT NAME THE ROW, and that is a correctness requirement
   * rather than an ergonomic one. An earlier draft took an `escapeSeq` from the
   * caller and keyed on it. Every sequence a caller can produce is
   * process-local, so it restarts at 0 in the process that resumes after the
   * kill §C.7 is built around — and the resumed append then collides with the
   * pre-kill row for that identity (measured: `UNIQUE constraint failed`, count
   * frozen at 1). The row id is generated by the store, so an append is
   * incapable of addressing an existing row.
   */
  appendEffectEscape(entry: {
    runId: string;
    nodeId: string;
    invocationId: string;
    effectKind: string;
    createdAt: string;
  }): Promise<void>;
  /**
   * Per-identity escape counts for a run — the RFC 0158 §C.7 read.
   *
   * Returns a count PER `invocationId`, never a per-run scalar: §C.7:162 asserts
   * "per effect identity, not by end state", and an aggregate equals the
   * per-identity count only when the graph happens to hold one identity.
   *
   * The count is a FLOOR on escapes, not an exact tally — the row is written
   * when the escape is recorded, so an effect that escapes and then crashes
   * before the write is uncounted. Safe direction for a double-fire assertion:
   * it can miss a fire, never invent one, so a count ≥ 2 is always real.
   */
  listEffectEscapes(runId: string): Promise<Array<{ invocationId: string; nodeId: string; count: number }>>;

  /**
   * RFC 0173 §C.2 — the Layer-2 attempt rows for one run, for the
   * `GET /runs/{runId}/effects` projection.
   *
   * Reads the INVOCATION LOG rather than the escape ledger. Only these rows
   * carry `attempt`, which the projection schema REQUIRES (`minimum: 1`); the
   * claim and escape tables key on `invocation_id` and have no attempt column,
   * so a row sourced from them could not be represented without inventing the
   * one field that makes an attempt identifiable. Projecting escapes alone was
   * considered and rejected: a correctly-suppressed effect writes no escape, so
   * such a projection reads EMPTY on both a source run and its replay fork and
   * `v2-effect-seam-no-refire` would pass while witnessing nothing.
   */
  listRunEffects(runId: string): Promise<Array<{
    nodeId: string;
    attempt: number;
    /** The RFC 0150 §B logical invocation id. NOT `providerKey`: migration 39
     *  RENAMED that column to `invocation_id` — reading the initial CREATE TABLE
     *  and not the migrations is how the first draft of this query shipped a
     *  statement against a column that had not existed for months. */
    invocationId: string;
    /** The key the attempt presented on the wire, when one was recorded. */
    presentedKey?: string;
    /** RFC 0260 §C — the stored recipe-2 key, `"<recipe>:<digest>"`, when recorded. */
    llmCacheKey?: string;
    completed: boolean;
    at: string;
  }>>;

  // ── BYOK secrets (encrypted at rest) ──
  /** Persist an encrypted secret record. Caller MUST encrypt before calling. */
  upsertEncryptedSecret(credentialRef: string, encryptedRecordJson: string, now: string): Promise<void>;
  /** Read back the encrypted record (caller decrypts). Returns null if absent. */
  getEncryptedSecret(credentialRef: string): Promise<string | null>;
  /**
   * ADR 1183 — replace an encrypted record ONLY if the stored record is still
   * byte-for-byte `expectedRecordJson`. Returns whether it swapped. The local-key
   * re-wrap job uses it so a concurrent `setSecret` between its read and its
   * write is never overwritten with the re-wrapped OLD value. Never inserts: a
   * row deleted meanwhile stays deleted.
   */
  compareAndSwapEncryptedSecret(credentialRef: string, expectedRecordJson: string, nextRecordJson: string, now: string): Promise<boolean>;
  /** Remove a secret entirely. */
  deleteSecret(credentialRef: string): Promise<void>;
  /** List all stored credentialRefs (NEVER values). */
  listSecretRefs(): Promise<readonly string[]>;

  // ── Tenant-scoped BYOK secrets (KMS-encrypted, signed-in users) ──
  /** Persist a tenant-scoped encrypted secret. Caller MUST encrypt before calling.
   *  ADR 1202 — `expiresAt` (ISO) marks an anonymous-lane row; omitted = never
   *  expires. An upsert always writes the column, so a rewrite without it clears
   *  any expiry the row had. */
  upsertTenantSecret(tenantId: string, credentialRef: string, encryptedRecordJson: string, now: string, expiresAt?: string): Promise<void>;
  /** Read back a tenant-scoped encrypted record. Returns null if absent or
   *  expired (ADR 1202: an expired row is unreadable before the sweep purges it). */
  getTenantSecret(tenantId: string, credentialRef: string): Promise<string | null>;
  /** ADR 1202 — like `getTenantSecret`, with the row's expiry (null = none). */
  getTenantSecretWithExpiry(tenantId: string, credentialRef: string): Promise<{ encryptedRecord: string; expiresAt: string | null } | null>;
  /** ADR 1202 — delete up to `limit` tenant-secret rows whose expiry is at or
   *  before `nowIso`. Returns the count deleted. Rows without an expiry are never touched. */
  purgeExpiredTenantSecrets(nowIso: string, limit: number): Promise<number>;
  /** Remove a tenant-scoped secret. */
  deleteTenantSecret(tenantId: string, credentialRef: string): Promise<void>;
  /** List a tenant's live credentialRefs (NEVER values; expired rows excluded, ADR 1202). */
  listTenantSecretRefs(tenantId: string): Promise<readonly string[]>;
  /** Remove every secret owned by a tenant. Used for account deletion. */
  deleteAllTenantSecrets(tenantId: string): Promise<number>;

  // ── engine-table retention (ADR 0287) ──
  /**
   * Prune TERMINAL runs (`succeeded|failed|canceled|cancelled|completed`) whose
   * `updated_at` is older than `cutoffIso`, WITH all their children (events,
   * interrupts, invocation_log, annotations,
   * agent_run_activity) in one transaction. WHOLE-run pruning only — thinning
   * events under a kept run would be replay-dishonest. Batched by `limit` runs
   * per call so a sweep tick stays bounded; call again to continue. Operator
   * opt-in: the daemon gates on `OPENWOP_RUN_RETENTION_DAYS` (unset/0 = never).
   *
   * ADR 1172 correction (grade-workflows) — the prune now keeps, IN its own
   * selection (so a kept run never starves the batch): a run whose
   * `metadata.pinned` is true (or the string "true" — keep when unsure), a run
   * some NON-TERMINAL run names as `parent_run_id` (a live fork's source — see
   * `listRunIdsWithLiveDependents`), and every run of a tenant in
   * `opts.heldTenantIds` (legal hold). The caller reads the holds
   * (`listHeldTenantsFrom`); the pin and fork guards are unconditional.
   */
  pruneTerminalRuns(cutoffIso: string, limit: number, opts?: { heldTenantIds?: readonly string[] }): Promise<{ runs: number; childRows: number }>;
  /**
   * ADR 1222 D2 — the run-child orphan gauge's read. The next `limit` DISTINCT
   * `run_id` values of `table` after `afterRunId` (`''` = from the start), in
   * order, each with whether its `runs` row exists. A loose index scan: one
   * probe of the table's `run_id`-leading index per distinct run, never a table
   * scan. Fewer than `limit` rows means the walk reached the end. Read-only,
   * every tenant (a host job); returns ids, never row content.
   */
  walkRunChildRuns(table: RunChildTable, afterRunId: string, limit: number): Promise<Array<{ runId: string; live: boolean }>>;
  /**
   * ADR 1222 D5 (P7c) — the run-children lane of orphan cleanup. Of `table`'s
   * rows whose `run_id` is in `runIds` (at most 100) AND whose `runs` row does
   * not exist NOW, count (`dryRun`) or delete the ones that may go, and count
   * the ones a hold keeps. A row is held when `heldTenants` is non-empty and
   * the row's tenant is held or NULL (unknown). The run's absence is re-checked in the same statement, so a
   * run that came back is never touched. A host job (`orphan-cleanup`).
   * OPTIONAL: absent, the run-children lane is not offered.
   */
  cleanRunChildOrphans?(table: RunChildTable, runIds: readonly string[], opts: { heldTenants: readonly string[]; dryRun: boolean }): Promise<{ rows: number; held: number }>;
  /** Prune webhook deliveries in a TERMINAL status (`delivered`/`dead`) whose
   *  `updated_at` (epoch ms) is older than `cutoffMs`. Pending/retrying rows are
   *  never touched. Returns rows deleted. */
  pruneWebhookDeliveries(cutoffMs: number): Promise<number>;
  /** Retention dry run (`OPENWOP_RETENTION_SWEEP_DRY_RUN`): how many rows the two
   *  prunes above WOULD delete at these cutoffs (terminal runs, not batched, and
   *  terminal deliveries). Read-only. */
  countPrunableEngineRows(cutoffIso: string, cutoffMs: number, opts?: { heldTenantIds?: readonly string[] }): Promise<{ terminalRuns: number; webhookDeliveries: number }>;

  // ── tenant hard delete (account deletion) ──
  /**
   * Hard-delete every row owned by `tenantId`. Returns per-table row
   * counts. Used by the account-deletion flow (P3.6.5).
   *
   * ADR 0284 correction note: the original contract hand-listed five tables,
   * which silently orphaned every OTHER tenant-keyed table (chat, user_agents,
   * webhooks, messaging, usage meters). Coverage is now BY INTROSPECTION — the
   * same doctrine as `reassignTenant`: every table with a `tenant_id` column,
   * plus explicit child cascades for the run-/session-/subscription-keyed
   * tables that carry no tenant column (events, interrupts, idempotency,
   * invocation_log, chat_messages, webhook_deliveries).
   * The named counts below are kept for callers/audit; everything else sums
   * into `otherRows`. `run_budget` (windowed rate counters keyed by opaque
   * bucket) is accepted residue — entries expire with their window.
   *
   * Note: this does NOT touch the audit log — security-relevant events
   * persist past account deletion by design (audit_log has no tenant column,
   * so introspection excludes it naturally).
   */
  deleteAllTenantData(tenantId: string): Promise<{
    runs: number;
    events: number;
    interrupts: number;
    workflows: number;
    secrets: number;
    notifications: number;
    pushSubscriptions: number;
    /** Rows deleted from introspected tables beyond the named ones + child cascades. */
    otherRows: number;
    /** How many tenant-keyed tables the introspection covered this run. */
    tablesCovered: number;
  }>;

  /**
   * Issue 7539 — what `deleteAllTenantData` would delete, counted per table. Reads
   * only. Lists tables with at least one row. Two things it does not count: the
   * run-keyed kv rows (`runKvKeys.ts`) and `run_budget`, a rate counter that expires.
   *
   * A count that runs past `perCountMs`, or that `budgetMs` leaves no time for, is named in
   * `unread` and never fails the others. SQLite is synchronous and ignores both limits.
   */
  countTenantData(tenantId: string, opts?: { budgetMs?: number; perCountMs?: number }): Promise<{ rows: Record<string, number>; unread: string[] }>;

  // ── tenant reassignment (anon → user migration) ──
  /**
   * Reassign every row owned by `fromTenant` to `toTenant`. Used when
   * an anonymous visitor signs up — their `anon:<sid>` work becomes
   * persistent under their new `user:<sha>` tenant id. Returns per-
   * table row counts so the caller can attribute audit entries.
   *
   * Idempotent: re-calling with no remaining rows returns zeros. Does
   * NOT touch BYOK secrets (handled out-of-band by the resolver —
   * anon secrets are ephemeral-only). Events/interrupts move implicitly
   * via their `run_id` foreign key (their rows carry no `tenant_id`).
   *
   * Covers every tenant-scoped store the source can hold in ONE transaction
   * (ADR 0003 Phase 4c): every SQL table with a `tenant_id` column (discovered
   * by schema introspection — complete by construction) PLUS host-extension
   * content rows inside `host_ext_kv` (a read-modify-write re-keying any JSON
   * `tenantId`/`orgId === from`). The access-control scaffolding (the personal-
   * workspace org + deterministic owner member, whose ROW KEYS encode the
   * tenant) is intentionally excluded — the destination re-seeds it. See
   * `tenantMigration.ts`. The four named counts are retained for callers + the
   * audit log; `tables` is the full per-table breakdown, `hostExt` the KV rows.
   */
  reassignTenant(fromTenant: string, toTenant: string, opts?: ReassignTenantOptions): Promise<ReassignTenantResult>;

  // ── managed-provider per-day usage ──
  /**
   * Increment a tenant's token usage for a managed (server-held-key)
   * provider on a given UTC date. Upserts; first call for a (tenant,
   * date, provider) inserts a row with the supplied counts.
   *
   * Used by `src/providers/managedProvider.ts` to enforce per-user
   * daily caps against the operator's shared MiniMax (etc.) key.
   */
  incrementManagedUsage(
    tenantId: string,
    providerId: string,
    dateUtc: string,
    inputTokens: number,
    outputTokens: number,
  ): Promise<void>;
  /** Read a tenant's accumulated tokens for a managed provider on a UTC date.
   *  Returns `{ inputTokens: 0, outputTokens: 0 }` when no row exists. */
  getManagedUsage(
    tenantId: string,
    providerId: string,
    dateUtc: string,
  ): Promise<{ inputTokens: number; outputTokens: number }>;
  /**
   * ADR 0821 D2 (architect #6) — the SUM of a tenant's managed usage on a UTC day
   * across its OWN row and every row matched by `alsoLike` (its participants'
   * per-subject buckets). Read-only; the per-tenant daily ceiling
   * (`OPENWOP_MANAGED_TENANT_DAILY_TOKEN_CAP`) is the only caller, and it is only
   * asked for multi-principal tenants while that ceiling is configured, so the
   * per-call hot path is unchanged by default. The pattern comes from
   * `usageBucketMatchersForTenant`, the same matcher teardown uses, and is never
   * interpreted here.
   */
  sumManagedUsageForTenant(
    tenantId: string,
    providerId: string,
    dateUtc: string,
    alsoLike: UsageLikeMatcher,
  ): Promise<{ inputTokens: number; outputTokens: number }>;
  /**
   * An additional SQL `LIKE` match for usage rows a tenant OWNS but is not keyed
   * by — its participants' per-subject buckets (ADR 0693 / ADR 0697 follow-up).
   *
   * Passed in rather than built here on purpose: `providers/managedUsageScope.ts`
   * is the ONE place ADR 0693 §2 allows a bucket key to be composed, and storage
   * must not become a second composer. Storage receives a pattern it does not
   * interpret.
   *
   * `escape` is mandatory rather than defaulted so an adapter cannot quietly run
   * the pattern unescaped — on a DELETE, a `%` reaching the planner as a wildcard
   * is the difference between one tenant and all of them.
   */
  /** Remove EVERY managed-usage row for `tenantId`, across dates and providers.
   *  Returns how many rows went.
   *
   *  ADR 0693 §4 — exists for subject ERASURE. Once the free tier meters a
   *  per-subject bucket, those rows are subject-linked personal data and a DSAR
   *  must be able to remove them; the rest of this surface can only ADD to a
   *  row. Takes a bucket id (a real tenant or a `managed:` bucket) because the
   *  caller composing the key is the one that knows which. NOT a normative
   *  protocol surface. */
  deleteManagedUsageForTenant(tenantId: string, alsoLike?: UsageLikeMatcher): Promise<number>;
  /** Remove EVERY media-usage row for `tenantId`, across dates. Returns how
   *  many rows went.
   *
   *  ADR 0693 §4 + phase 3 — the media twin of `deleteManagedUsageForTenant`.
   *  Once TTS/STT meter a per-subject bucket those rows are subject-linked
   *  personal data too, and erasing only the token buckets would leave half a
   *  DSAR done — which is the same "regression, not a partial success" the ADR
   *  refuses for the token half. NOT a normative protocol surface. */
  deleteMediaUsageForTenant(tenantId: string, alsoLike?: UsageLikeMatcher): Promise<number>;
  /** ADR 1170 P2 — the read half of the two deletes above, for ONE bucket id (no
   *  `alsoLike`): every managed-token and media-usage row keyed exactly by it, across
   *  dates and providers, sorted by date. The subject-access export of a per-subject
   *  bucket reads this; nothing else should. NOT a normative protocol surface. */
  listUsageForBucket(bucket: string): Promise<{
    managed: { providerId: string; dateUtc: string; inputTokens: number; outputTokens: number }[];
    media: { dateUtc: string; ttsChars: number; sttBytes: number }[];
  }>;

  // ── media-generation usage (ADR 0106 — per-org cost governance) ──
  /** Accumulate a tenant's media-generation usage for a UTC date — `ttsChars`
   *  (text-to-speech characters) and `sttBytes` (speech-to-text decoded input
   *  bytes). Tenant = workspace = org at root (ADR 0015). Upserts (adds). */
  incrementMediaUsage(
    tenantId: string,
    dateUtc: string,
    ttsChars: number,
    sttBytes: number,
  ): Promise<void>;
  /** Read a tenant's accumulated media usage on a UTC date.
   *  Returns `{ ttsChars: 0, sttBytes: 0 }` when no row exists. */
  getMediaUsage(
    tenantId: string,
    dateUtc: string,
  ): Promise<{ ttsChars: number; sttBytes: number }>;

  // ── BYOK chat token usage (ADR 0173 — per-org LLM spend governance) ──
  /** Increment a tenant's BYOK LLM chat token usage for a given provider on a UTC
   *  date. Upserts (adds); first call for a (tenant, provider, date) inserts a row
   *  with the supplied counts. Used by `src/aiProviders/byokChatBudget.ts` to
   *  enforce a per-org daily token cap on BYOK-direct chat dispatch. Tenant =
   *  workspace = org at root (ADR 0015). */
  incrementByokChatUsage(
    tenantId: string,
    providerId: string,
    dateUtc: string,
    inputTokens: number,
    outputTokens: number,
  ): Promise<void>;
  /** Read a tenant's accumulated BYOK chat tokens for a provider on a UTC date.
   *  Returns `{ inputTokens: 0, outputTokens: 0 }` when no row exists. */
  getByokChatUsage(
    tenantId: string,
    providerId: string,
    dateUtc: string,
  ): Promise<{ inputTokens: number; outputTokens: number }>;

  // ── chat sessions (Phase 2C.1) ──
  /**
   * Sample-namespaced chat-session history backing the new
   * `/v1/host/openwop-app/chat/sessions/*` routes. Two tables: session
   * headers (this method family) + per-session messages (below).
   * Sessions are tenant-scoped; the in-memory adapter holds them in
   * a Map keyed by tenantId; sqlite/postgres back them with the
   * `chat_sessions` + `chat_messages` tables added in their next
   * migration.
   */
  listChatSessions(tenantId: string, limit?: number): Promise<readonly ChatSessionRecord[]>;
  /** Insert-or-throw (caller picks the sessionId; collision is a
   *  programming error, not a wire-level conflict). */
  createChatSession(record: ChatSessionRecord): Promise<void>;
  getChatSession(tenantId: string, sessionId: string): Promise<ChatSessionRecord | null>;
  /** Patch the mutable fields (title, titleSource, updatedAt, messageCount).
   *  `sessionId`/`tenantId`/`createdAt` are immutable. */
  updateChatSession(
    tenantId: string,
    sessionId: string,
    patch: Partial<Pick<ChatSessionRecord, 'title' | 'titleSource' | 'updatedAt' | 'messageCount'>>,
  ): Promise<void>;
  /** ATC-3/4 — CAS the title ONLY if `title_source` still equals `expectTitleSource`
   *  (the auto-title path passes `'default'`). Returns true iff a row matched the
   *  precondition and was updated; false if a concurrent manual rename already moved
   *  `title_source` off the expected value (or the session is gone). This makes the
   *  auto-title check+write ATOMIC, closing the sub-ms TOCTOU the app-level re-read
   *  leaves and the concurrent-double-write window. */
  casChatSessionTitle(
    tenantId: string,
    sessionId: string,
    patch: { title: string; titleSource: NonNullable<ChatSessionRecord['titleSource']>; updatedAt: string },
    expectTitleSource: NonNullable<ChatSessionRecord['titleSource']>,
  ): Promise<boolean>;
  /** ADR 1019 D2 — move ONLY `title_source` from `from` to `to` (NULL counts as
   *  `'default'`), leaving `title` and `updated_at` alone so the rail neither shows
   *  nor reorders anything. True iff this call made the move: the auto-titler's
   *  claim on the one model call a chat gets. */
  claimChatSessionTitleSource(
    tenantId: string,
    sessionId: string,
    from: NonNullable<ChatSessionRecord['titleSource']>,
    to: NonNullable<ChatSessionRecord['titleSource']>,
  ): Promise<boolean>;
  /** Cascade-delete: drops both the session header AND all messages.
   *  Returns true if a row was removed, false if absent (idempotent). */
  deleteChatSession(tenantId: string, sessionId: string): Promise<boolean>;
  /** Load messages for a session in insertion order (`created_at` then
   *  `message_id`, ascending — the chat replay order).
   *
   *  With no `opts`, returns the full thread (unchanged legacy behavior).
   *  With `opts.limit = N`, returns up to the N MOST-RECENT messages, ascending
   *  — and when `opts.before` is given, the N messages strictly OLDER than that
   *  cursor. This backs "load earlier messages" reverse pagination (ADR 0043
   *  Phase 3b); the route layer derives the next cursor + has-more from the
   *  result. The cursor is a `(createdAt, messageId)` tuple so messages sharing
   *  a millisecond timestamp page deterministically. */
  listChatSessionMessages(
    sessionId: string,
    opts?: { limit?: number; before?: { createdAt: string; messageId: string } },
  ): Promise<readonly ChatMessageRecord[]>;
  /** Exact message count for a session (SELECT COUNT(*)). The belt-and-braces
   *  truth for unread math — exact even for rows written outside the adapter's
   *  atomic counter bump (post-merge CS-CH-3 architect review). */
  countChatSessionMessages(sessionId: string): Promise<number>;
  /** ADR 0997 D1 — candidate rows for conversation search: messages in `sessionIds`
   *  whose stored content contains EVERY needle (case-insensitive substring; SQLite
   *  folds ASCII case only), ADR 0195 tombstones excluded, newest first, at most
   *  `opts.limit`. A database PREFILTER over the raw stored envelope — the caller
   *  re-checks each row against `messageView(row).text`, which is what decides a hit. */
  searchChatMessages(
    sessionIds: readonly string[],
    needles: readonly string[],
    opts: { limit: number },
  ): Promise<readonly ChatMessageRecord[]>;
  /** Append a single message. The adapter bumps `chat_sessions.message_count`
   *  + `updated_at` ATOMICALLY with the insert (an earlier hardening — the old
   *  caller-side read-modify-write lost increments under concurrency; callers
   *  must NOT bump it again). */
  appendChatMessage(record: ChatMessageRecord): Promise<void>;
  /** Update an existing message's `content` (+ optional `meta`) in place, keyed by
   *  `(sessionId, messageId)`. `created_at`/`role` are immutable (thread order is
   *  stable). Returns true if a row was updated, false if no such message exists.
   *  Backs re-saving a run-backed `workflow_run` message as its state evolves
   *  (ADR 0067) — append can't (the messageId is unique). Does NOT touch
   *  `message_count` (no new message). */
  updateChatMessageContent(sessionId: string, messageId: string, content: string, meta: string | null): Promise<boolean>;
  /** ADR 0879 D6 — DSAR: in ONE tenant-scoped write, every message of a session in
   *  `tenantId` whose `author_subject` is in `authorRefs` becomes the ADR 0195
   *  tombstone (`{"deleted":true}`, meta `{"deletedAt":<at>,"erased":true}`) and its
   *  author becomes `replacementAuthor`; each touched session's `updated_at` moves
   *  to `at`, so the search index (watermarked on `messageCount:updatedAt`)
   *  re-indexes. Returns the number of messages rewritten. Idempotent. */
  redactChatMessagesByAuthor(tenantId: string, authorRefs: readonly string[], replacementAuthor: string, at: string): Promise<number>;
  /** ADR 1170 P2 — the READ mirror of `redactChatMessagesByAuthor`: the messages
   *  it would rewrite (a session in `tenantId`, `author_subject` in `authorRefs`,
   *  exact match), oldest first, at most `limit` (default 10,001, one past the
   *  export cap so the export can report truncation). Empty refs return nothing. */
  listChatMessagesByAuthor(tenantId: string, authorRefs: readonly string[], limit?: number): Promise<readonly ChatMessageRecord[]>;
  /** The `author_subject` of a single message (for the edit-authz gate, ADR 0102
   *  Phase 2), or `undefined` if no such message exists. A present row with a null
   *  author returns `{ authorSubject: null }` (legacy/anon ⇒ owner-writable). */
  getChatMessageAuthor(sessionId: string, messageId: string): Promise<{ authorSubject: string | null } | undefined>;
  /** ADR 0195 — fetch ONE message row (role + prior content/meta drive the
   *  server-derived `editedAt` stamp and the tombstone merge). */
  getChatMessage(sessionId: string, messageId: string): Promise<ChatMessageRecord | undefined>;

  // ── notifications (PR #143) ──
  /**
   * Per-tenant inbox of action-needed signals. Emitted by the executor
   * + suspend manager when a HITL interrupt opens, a run fails, etc.
   * The /v1/notifications routes back the bell + panel in the FE app.
   *
   * Status lifecycle: `unread` → `read` (via updateNotificationStatus)
   *                          → `archived` (via updateNotificationStatus)
   *                          → deleted (via deleteNotification).
   * `read_at` / `archived_at` columns are set by the storage adapter on
   * transition; callers pass the target status.
   */
  insertNotification(record: NotificationRecord): Promise<void>;
  listNotifications(filter: {
    tenantId: string;
    /** ADR 0050 — when set, return this user's addressed rows PLUS the tenant's
     *  broadcast rows (`recipient_user_id IS NULL`). Omit for an admin/legacy
     *  view of every tenant row. */
    recipientUserId?: string;
    /** ADR 0050 Phase 3 — the caller's RBAC roles. A role-addressed row
     *  (`recipient_role` set) is visible only when its role is in this set;
     *  empty/absent ⇒ role rows are hidden (default-deny). Only consulted
     *  alongside `recipientUserId` (the scoped inbox view). */
    recipientRoles?: readonly string[];
    status?: NotificationStatus | readonly NotificationStatus[];
    /** Exclude `archived` rows by default — the inbox view doesn't
     *  surface them. Pass `includeArchived: true` from the Archived tab. */
    includeArchived?: boolean;
    /** Oldest-first when true; default newest-first. */
    ascending?: boolean;
    limit?: number;
  }): Promise<readonly NotificationRecord[]>;
  getNotification(notificationId: string): Promise<NotificationRecord | null>;
  /**
   * Move a notification to a new status. The adapter sets `read_at` /
   * `archived_at` automatically based on the target status. Returns
   * the updated record, or null if the row was absent.
   */
  updateNotificationStatus(
    notificationId: string,
    status: NotificationStatus,
    now: string,
  ): Promise<NotificationRecord | null>;
  /** Mark every unread row for the tenant as read. Returns the count touched.
   *  ADR 0050 — when `recipientUserId` is given, only rows that user can see
   *  (their addressed rows + tenant broadcasts) are cleared, never another
   *  member's addressed items. */
  markAllNotificationsRead(tenantId: string, now: string, recipientUserId?: string, recipientRoles?: readonly string[]): Promise<number>;
  /**
   * ADR 1114 (#5868) — retire the requests a finished step leaves behind. Every
   * non-archived row of the tenant that names this run AND an interrupt (only
   * `interruptId` when given) and carries no `metadata.resolution` yet gets the
   * resolution stamped, and moves `unread` → `read`. Rows without an
   * `interrupt_id` (run failed/completed notices) are never touched. Returns the
   * count stamped. Idempotent: a second call finds nothing unstamped.
   */
  resolveRequestNotifications(input: {
    tenantId: string;
    runId: string;
    interruptId?: string;
    resolution: RequestResolution;
  }): Promise<number>;
  /**
   * #5922 — host-wide: stamp `resolution` on every open request row whose
   * `metadata.kind` is `kind` (same row rules as `resolveRequestNotifications`).
   * Used once, by the `retire-conversation-requests` background job. Optional so
   * a storage without it leaves the job pending. Idempotent.
   */
  resolveRequestNotificationsOfKind?(kind: string, resolution: RequestResolution): Promise<number>;
  /**
   * ADR 1124 D2 — host-wide, one page of the request rows ADR 1114 has not
   * stamped: non-archived, naming an interrupt, no `metadata.resolution`. Ordered
   * and paged by `(tenantId, runId, notificationId)`, the leading columns of the
   * ADR 1114 partial index, so no page scans the whole table. Ids only. Optional
   * so a storage without it leaves the `stale-request-reconcile` job pending.
   */
  listUnstampedRequestRows?(opts: { after?: { tenantId: string; runId: string; notificationId: string }; limit: number }): Promise<Array<{ notificationId: string; tenantId: string; runId: string; interruptId: string }>>;
  deleteNotification(notificationId: string): Promise<boolean>;
  /** Drop every notification owned by a tenant (used by account-delete). */
  deleteAllTenantNotifications(tenantId: string): Promise<number>;
  /**
   * CMNT-11 — drop every notification in this tenant that NAMES a data subject.
   *
   * A notification carries the subject in up to three places: `recipient_user_id`
   * (who it was addressed to) and `metadata.actorId` / `metadata.recipientId`
   * (who caused it / who it is about — the comments emitter writes all three, and
   * the message body quotes the parent resource's title). Until this existed the
   * ONLY reclamation was `deleteAllTenantNotifications` ("used by account-delete")
   * — tenant-level, never per-subject — so a DSAR erased the comment and left a
   * notification naming its author standing.
   *
   * Tenant-scoped and fail-closed on a falsy tenant or subject: a subject eraser
   * that widens to "everything" on an empty key is worse than one that misses.
   * Returns the number of rows removed so the caller can report a real count
   * rather than a silent void.
   */
  deleteNotificationsForSubject(tenantId: string, subjectKey: string): Promise<number>;
  /**
   * ADR 1170 P2 — the READ mirror of `deleteNotificationsForSubject`: the rows it
   * would delete (same tenant, same three columns, exact match), newest first,
   * archived included, at most `limit` (default 10,001, one past the export cap so
   * the export can report truncation). Fail-closed: a falsy tenant or subject
   * returns nothing.
   */
  listNotificationsForSubject(tenantId: string, subjectKey: string, limit?: number): Promise<readonly NotificationRecord[]>;
  /**
   * ADR 0566 — one page of retention candidates (see `NotificationRetentionQuery`).
   * Host-wide by design: the retention sweep reads every tenant except the held
   * ones it names. Read-only.
   */
  listNotificationRetentionCandidates(query: NotificationRetentionQuery): Promise<NotificationRetentionCandidate[]>;
  /**
   * ADR 0566 — delete the named rows, but only those that still match the
   * guard at delete time: `createdBefore` (the age window) and/or `statuses`
   * (the cap evicts only `read`/`archived`). A row that changed between the
   * sweep's read and this delete (marked unread again, say) is kept. Returns
   * the count removed; an empty id list deletes nothing.
   */
  deleteNotificationsForRetention(input: { notificationIds: readonly string[]; createdBefore?: string; statuses?: readonly NotificationStatus[] }): Promise<number>;

  // ── Web Push subscriptions (PR #174) ──
  /**
   * Per-tenant push subscription rows. One per browser/device, identified
   * by the `endpoint` URL the browser hands us at `pushManager.subscribe()`
   * time. The same endpoint re-subscribing (e.g., key rotation, user
   * re-enabled permission) UPSERTs by endpoint — keeps the row count
   * matched to active browsers, not historical subscription attempts.
   */
  insertPushSubscription(record: PushSubscriptionRecord): Promise<void>;
  /** List every active subscription owned by a tenant. Used by the
   *  notification emitter to fan out a push delivery on emit. */
  listPushSubscriptions(tenantId: string): Promise<readonly PushSubscriptionRecord[]>;
  /** Look up a subscription by endpoint — used to detect duplicates
   *  and to delete one specific browser's row on permission-revoke. */
  getPushSubscriptionByEndpoint(endpoint: string): Promise<PushSubscriptionRecord | null>;
  /** Drop a single subscription. Returns true when a row was removed. */
  deletePushSubscription(subscriptionId: string): Promise<boolean>;
  /** Drop every subscription owned by a tenant — wired into the
   *  account-delete cascade. */
  deleteAllTenantPushSubscriptions(tenantId: string): Promise<number>;

  // ── user-authored agents (phase E1, 2026-05-28) ──
  // Pack-installed agents come through the AgentRegistry from RFC 0003
  // pack manifests. These rows back `POST /v1/host/openwop-app/agents` —
  // the Agents-tab authoring form. On boot the app reads every row and
  // registers it with the AgentRegistry; the existing GET /v1/agents
  // surface then merges both sources without consumers distinguishing.
  insertUserAgent(record: UserAgentRecord): Promise<void>;
  /** List every user-authored agent owned by a tenant. Used by the
   *  agents-tab list view (filtered to the caller's tenant). */
  listUserAgents(tenantId: string): Promise<readonly UserAgentRecord[]>;
  /** Cross-tenant listing — used by the boot-time registry loader so
   *  every user-authored agent is registered in the process-local
   *  `AgentRegistry` without first enumerating tenants. The registry
   *  itself is not tenant-scoped; tenant-isolation lives at the
   *  storage + route layers. */
  listAllUserAgents(): Promise<readonly UserAgentRecord[]>;
  /** Read one user-authored agent WITHIN a tenant (ADR 0379 P1: the tenant is
   *  part of the predicate, not a caller-side post-check — a cross-tenant id
   *  returns null, indistinguishable from absent). */
  getUserAgent(tenantId: string, agentId: string): Promise<UserAgentRecord | null>;
  /** By-id-alone read — the ONE besides `listAllUserAgents` (ADR 0379 P1):
   *  exclusively for the registry miss-hook (`hydrateUserAgentIntoRegistry`),
   *  which has no tenant in scope; the loaded manifest carries its true
   *  `ownerTenant` and every consumer gates via `agentVisibleToTenant`.
   *  Tripwire-pinned to that single caller. Retired when Phase 2 re-keys the
   *  registry by (tenant, agentId). */
  getUserAgentAnyTenant(agentId: string): Promise<UserAgentRecord | null>;
  /** Remove one user-authored agent WITHIN a tenant (ADR 0379 P1 predicate).
   *  Returns true when a row was removed. Pack-installed agents aren't
   *  reachable through this surface (different storage). */
  deleteUserAgent(tenantId: string, agentId: string): Promise<boolean>;
  /** Update one user-authored agent's mutable fields (the editable
   *  "Instructions" panel — systemPrompt + persona-shaping metadata).
   *  `agentId`/`createdAt` are immutable. ADR 0379 P1: `expectedTenantId` is
   *  in the WHERE predicate, so a silent cross-tenant move is impossible; the
   *  ONE legitimate tenant move (the boot `_anon` → `default` legacy migration
   *  in `loadUserAgentsIntoRegistry`) passes the OLD tenant explicitly and
   *  writes the new one from the record. Returns true when a row matched.
   *
   *  ADR 0775 P4 (`ARWF-11`) — with `expected`, the update is a compare-and-swap:
   *  it matches only while every editable column still equals `expected`'s value
   *  (null-safe), so a concurrent edit makes it return false instead of being
   *  overwritten. */
  updateUserAgent(expectedTenantId: string, record: UserAgentRecord, expected?: UserAgentRecord): Promise<boolean>;

  // ── messaging relay-gateway (demo host-extension; NON-normative) ──
  // Device tokens are persisted as a SHA-256 hash only (see RelayDeviceRecord).
  upsertRelayDevice(record: RelayDeviceRecord): Promise<void>;
  getRelayDevice(relayId: string): Promise<RelayDeviceRecord | null>;
  /** Look up an active device by the SHA-256 hash of its presented token. */
  getRelayDeviceByTokenHash(tokenHash: string): Promise<RelayDeviceRecord | null>;
  /** List a tenant's relay devices (newest registration first). Backs the
   *  connector deliverability probe — "is there a live device that can actually
   *  deliver outbound for this channel right now?". */
  listRelayDevices(tenantId: string): Promise<readonly RelayDeviceRecord[]>;
  /**
   * ADR 1043 M3 — column-only, CONDITIONAL writes for the device lifecycle, so a
   * write made from a copy loaded earlier can never undo a concurrent one (a
   * heartbeat after a revoke, a heartbeat over a fresh rotation). Each returns
   * whether a row matched and changed.
   */
  /** Exchange the activation code for a token: only while still `registered` with that code. */
  activateRelayDevice(relayId: string, activationCode: string, tokenHash: string, tokenExpiresAt: string): Promise<boolean>;
  /** Record a heartbeat: only while `active` and still holding `tokenHash`. Touches no other column. */
  touchRelayDeviceHeartbeat(relayId: string, tokenHash: string, at: string, reportedStatus?: string): Promise<boolean>;
  /** Swap the token hash: only while `active` and still holding `expectedHash`. */
  rotateRelayDeviceToken(relayId: string, expectedHash: string, nextHash: string, tokenExpiresAt: string): Promise<boolean>;
  /** Revoke: status `revoked`, token hash and expiry cleared, whatever was loaded before. */
  revokeRelayDevice(relayId: string): Promise<boolean>;

  // ── agent-attributed run activity index (RFC 0086) ──
  /** Record (append-only, idempotent on runId) that a run is attributed to a
   *  roster member. Written once at run creation; immutable — live status is
   *  read from the runs table at query time. */
  recordAgentRunAttribution(row: AgentRunAttributionRow): Promise<void>;
  /** List agent-attributed runs via the index, joined to the live run row:
   *  filter by tenant, optional roster member, optional run status; newest
   *  first. Returns full RunRecords so callers project them as usual. */
  listAgentRunActivity(filter: {
    tenantId: string;
    rosterId?: string;
    status?: string;
    limit?: number;
  }): Promise<readonly RunRecord[]>;
  /** ADR 0380 §2 — delete activity rows whose run no longer exists (residue of
   *  runs swept BEFORE the deleteRun cascade covered this table). One-shot via
   *  app-migration v3; idempotent + concurrency-safe (a guarded DELETE).
   *  Returns the number deleted. */
  deleteOrphanAgentRunActivity(): Promise<number>;

  // ── autonomous-run budget (windowed counter) ──
  /** Atomically increment the run-budget counter for `bucket` (a `tenant:window`
   *  key) and return the new count. `windowStart` (epoch ms) is stamped on
   *  insert so rolled-over windows can be pruned. Multi-instance-safe (single
   *  upsert) — concurrent callers get distinct monotonically-increasing counts,
   *  so a ceiling compared against the returned value is enforced exactly once.
   *  `tenantId` (ADR 1185 ISO-9) stamps the row's `tenant_id`; a row stamped
   *  once keeps its stamp. Optional so a caller that cannot name the tenant
   *  writes NULL, never a guess. */
  consumeRunBudget(bucket: string, windowStart: number, tenantId?: string): Promise<number>;
  /** Delete run-budget rows for windows older than `olderThanWindowStart`
   *  (epoch ms). Best-effort housekeeping; returns the count removed. */
  pruneRunBudget(olderThanWindowStart: number): Promise<number>;

  /** Append an egress to a relay's outbound queue. */
  enqueueRelayOutbound(record: ChatEgressEnvelope): Promise<void>;
  /** Pull pending egress for a relay, oldest first. */
  listRelayOutbound(relayId: string, limit: number): Promise<readonly ChatEgressEnvelope[]>;
  /** Delete acked egress rows; returns the count removed. */
  ackRelayOutbound(relayId: string, egressIds: readonly string[]): Promise<number>;
  /** Drop a relay's whole queue (on revoke). */
  deleteRelayOutbound(relayId: string): Promise<void>;
  /** ADR 1043 CHAN-F12 — delete egress enqueued before `cutoffIso`, except rows whose
   *  device belongs to a tenant in `exceptTenants` (legal hold). Returns what it
   *  deleted; `tenantId` is absent when the row's device no longer exists. */
  pruneRelayOutbound(cutoffIso: string, exceptTenants: readonly string[]): Promise<ReadonlyArray<{ egressId: string; relayId: string; channel: RelayChannel; tenantId?: string }>>;
  // The five messaging upserts below save a row only for its own tenant: when the id
  // already belongs to another tenant nothing is written and the answer is false.
  upsertMessagingConnector(record: MessagingConnectorRecord): Promise<boolean>;
  getMessagingConnector(connectorId: string): Promise<MessagingConnectorRecord | null>;
  listMessagingConnectors(tenantId: string | undefined): Promise<readonly MessagingConnectorRecord[]>;
  upsertMessagingSession(record: MessagingSessionRecord): Promise<boolean>;
  getMessagingSession(sessionKey: string): Promise<MessagingSessionRecord | null>;
  listMessagingSessions(tenantId: string | undefined): Promise<readonly MessagingSessionRecord[]>;
  deleteMessagingSession(sessionKey: string): Promise<boolean>;
  // policies (per-connector access control) / routing / identity / delivery log
  upsertMessagingPolicy(record: MessagingPolicyRecord): Promise<boolean>;
  getMessagingPolicy(connectorId: string): Promise<MessagingPolicyRecord | null>;
  upsertMessagingRoutingRule(record: MessagingRoutingRuleRecord): Promise<boolean>;
  listMessagingRoutingRules(tenantId: string | undefined): Promise<readonly MessagingRoutingRuleRecord[]>;
  deleteMessagingRoutingRule(ruleId: string): Promise<boolean>;
  upsertMessagingIdentity(record: MessagingIdentityRecord): Promise<boolean>;
  getMessagingIdentity(identityId: string): Promise<MessagingIdentityRecord | null>;
  listMessagingIdentities(tenantId: string | undefined): Promise<readonly MessagingIdentityRecord[]>;
  deleteMessagingIdentity(identityId: string): Promise<boolean>;
  appendDeliveryLog(record: DeliveryLogRecord): Promise<void>;
  listDeliveryLog(filter: {
    tenantId: string | undefined;
    channel?: string;
    direction?: 'inbound' | 'outbound';
    status?: string;
    limit?: number;
  }): Promise<readonly DeliveryLogRecord[]>;
  /**
   * ADR 1043 RELAY-LOG-RETENTION-1 — the delivery log's three delete paths (tenant
   * teardown reaches it through `deleteAllTenantData`'s `tenant_id` introspection).
   * Each returns the rows deleted.
   *  - `pruneDeliveryLog`: rows with `at` before `cutoffIso`, skipping every tenant
   *    in `exceptTenants` (the tenants under legal hold).
   *  - `deleteDeliveryLogForConversation`: rows of one tenant whose
   *    `conversation_id` EQUALS the given id (subject erasure; no prefix match).
   *  - `deleteDeliveryLogForRelay`: rows of one tenant written for one relay device
   *    (revoke, and erasure of the device's owner).
   */
  pruneDeliveryLog(cutoffIso: string, exceptTenants: readonly string[]): Promise<number>;
  deleteDeliveryLogForConversation(tenantId: string, conversationId: string): Promise<number>;
  deleteDeliveryLogForRelay(tenantId: string, relayId: string): Promise<number>;
  appendMessagingTurn(record: MessagingTurnRecord): Promise<void>;
  /**
   * Return the most-recent `limit` turns for a session, oldest → newest.
   * `tenantId` is required defense-in-depth so a collision of
   * `${channel}:${conversationId}` across tenants cannot leak turns.
   */
  listMessagingTurns(sessionKey: string, limit: number, tenantId: string): Promise<readonly MessagingTurnRecord[]>;

  // ── pairing + allowlist (per-connector access gates) ──
  appendMessagingPairing(record: MessagingPairingRecord): Promise<void>;
  getMessagingPairingByCode(connectorId: string, code: string): Promise<MessagingPairingRecord | null>;
  listMessagingPairings(connectorId: string | undefined): Promise<readonly MessagingPairingRecord[]>;
  deleteMessagingPairing(pairingId: string): Promise<boolean>;
  addMessagingAllowlist(entry: MessagingAllowlistEntry): Promise<void>;
  getMessagingAllowlist(connectorId: string, channel: string, peerId: string): Promise<MessagingAllowlistEntry | null>;
  listMessagingAllowlist(connectorId: string | undefined): Promise<readonly MessagingAllowlistEntry[]>;
  deleteMessagingAllowlist(connectorId: string, channel: string, peerId: string): Promise<boolean>;

  // ── host-extension durability (generic key→JSON store) ──
  // A single small table backing the reference app-extension stores (Kanban
  // boards, agent roster, org-chart) so they survive a restart on the file /
  // Postgres backends. Generic on purpose — a host-ext service serializes its
  // whole collection to one key, rather than the core Storage interface
  // fanning out a method per entity. NOT a normative protocol surface.
  /**
   * Read one row's value. ADR 1180 P5 — when `onVersion` is given and the row
   * exists, it is called (before the promise resolves) with the row's
   * database-bumped `version`, read by the same single-row SELECT. A row written
   * before the column existed reports `0` until its next write.
   * `DurableCollection` passes it so a later compare-and-swap can check the
   * version as well as the text. A caller (or a test double) that does not call
   * it just leaves that CAS text-only.
   */
  kvGet(key: string, onVersion?: (version: number) => void): Promise<string | null>;
  /**
   * Upsert one row. ADR 1180 P2 — the database also bumps the row's `version`
   * column on every write (1 on insert, +1 on update) and stamps the optional
   * `meta` columns. A write WITHOUT a given `meta` field keeps the row's stored
   * value for it (COALESCE), so a raw caller never erases a collection's stamp.
   */
  kvSet(key: string, value: string, meta?: KvWriteMeta): Promise<void>;
  /** Read-through scan of every (key,value) whose key starts with `keyPrefix`.
   *  Backs the per-entity host-ext collections (one row per board/card/roster
   *  entry/...), so a list reads live rows rather than a per-instance cache. */
  kvList(
    keyPrefix: string,
    /** ADR 1180 P5 — called once per returned row with its `version`, from the
     *  same scan (one more column, no second query). */
    onVersion?: (key: string, version: number) => void,
  ): Promise<ReadonlyArray<{ key: string; value: string }>>;
  /**
   * `kvList` narrowed in the DATABASE to rows whose raw value CONTAINS `needle`
   * (a literal substring — LIKE metacharacters are escaped). A SUPERSET filter by
   * construction: it can only drop rows that do not contain the text, so a caller
   * that needs rows whose JSON holds a given string value loses nothing, and still
   * applies its exact filter to what comes back. OPTIONAL: callers fall back to
   * `kvList` (complete, just slower) where a backend lacks it.
   *
   * `limit` (optional, ADR 1188 review HIGH-2): at most that many rows, the
   * FIRST in key order (`ORDER BY k LIMIT n`). A caller that needs to know
   * whether more matched asks for one more than it will use. Omitted: every
   * matching row, as before.
   */
  kvListContaining?(keyPrefix: string, needle: string, limit?: number): Promise<ReadonlyArray<{ key: string; value: string }>>;
  /**
   * ADR 1191 review H3 — `kvListContaining` with the SCAN bounded, not only the
   * result. `kvListContaining`'s LIMIT stops after `limit` MATCHES, so a prefix
   * with few matches is still read whole. Here the database reads at most
   * `scanCap` keys under `keyPrefix` (an ordered index range, first in key
   * order), filters THOSE by `needle` (the same superset filter), and returns
   * at most `limit` of them. `scanned` is how many keys the range held, read up
   * to `scanCap + 1`: `scanned > scanCap` means the range was cut, so rows past
   * it were not looked at.
   *
   * `timeoutMs` (optional): where the backend can, the probe runs under a
   * statement timeout that long (Postgres `SET LOCAL statement_timeout` in a
   * short transaction); a timeout throws. OPTIONAL method.
   *
   * ADR 1188/1191 grade fixes (DEL-9, TDW-5), both optional and both applied
   * INSIDE the capped range, so neither spends the cap:
   *  - `tenantId`: only rows whose ADR 1180 `tenant_id` stamp is that tenant OR
   *    is NULL (an unstamped row is kept: a superset, never narrower than the
   *    tenant's rows). The range then covers the tenant's rows, not the store's.
   *  - `excludePrefixes`: key prefixes left out (a child namespace's range).
   */
  kvScanContaining?(keyPrefix: string, needle: string, opts: { limit: number; scanCap: number; timeoutMs?: number; tenantId?: string; excludePrefixes?: readonly string[] }): Promise<{ rows: ReadonlyArray<{ key: string; value: string }>; scanned: number }>;
  /**
   * ADR 0868 — one PAGE of `kvList`: at most `limit` rows under `keyPrefix`
   * whose key is strictly greater than `after`, in BYTE order of the UTF-8 key
   * (Postgres `~<~` / SQLite BINARY), so a cursor taken from one page resumes
   * exactly on the next. The database reads only the page (an ordered index
   * scan), where `kvList` returns every row under the prefix, values included.
   * OPTIONAL: `durableStore.listPage` falls back to `kvList` (complete, unbounded).
   */
  kvListPage?(
    keyPrefix: string,
    opts: { after?: string; limit: number },
  ): Promise<ReadonlyArray<{ key: string; value: string }>>;
  /** ADR 0868 — the number of keys under `keyPrefix`, counted in the database
   *  (no values transferred). OPTIONAL: falls back to `kvList(...).length`. */
  kvCount?(keyPrefix: string): Promise<number>;
  /** ADR 1220 D5 / P10 — the rows of one collection (`ns`) per `tenant_id`
   *  stamp, counted in the database from the `(ns, tenant_id)` index; a NULL
   *  stamp is one group. Aggregates only, every tenant (the agreement gauge).
   *  OPTIONAL: the gauge reports itself unsupported without it. */
  kvTenantCounts?(ns: string): Promise<ReadonlyArray<{ tenantId: string | null; n: number }>>;
  /** ADR 1177 — keys under `keyPrefix` last written before `beforeIso`, counted
   *  in the database. The retention-class report's age test. OPTIONAL: the
   *  report says "not counted" on a backend without it. */
  kvCountOlderThan?(keyPrefix: string, beforeIso: string): Promise<number>;
  /**
   * ADR 1221 D1/D4 — the class sweep's selection: rows of collection `ns`
   * (the `ns` column) whose `expires_at` is before `beforeIso`. The tenants in
   * `excludeTenants` (legal holds) are excluded IN THE DATABASE, so kept rows
   * never fill a page. A row with no `tenant_id` is RETURNED, not excluded: the
   * caller resolves its tenant (D4). Keys and metadata only, no values.
   * Keyset-paged by (expires_at, key), on the `host_ext_kv_ns_expires` index.
   * OPTIONAL: the report and the sweep say `unsupported` without it.
   */
  kvExpiredPage?(q: KvExpiredQuery & { after?: KvExpiredCursor; limit: number }): Promise<ReadonlyArray<KvExpiredRow>>;
  /** ADR 1221 D4 — how many rows `kvExpiredPage` would return over every page.
   *  Built from the SAME SQL fragment, so the count can never include a row the
   *  sweep keeps (the defect ADR 1172 fixed for the engine prune). */
  kvCountExpired?(q: KvExpiredQuery): Promise<number>;
  /** ADR 1220 D3 (DOC-6) — the declared-feature-store indexes on `host_ext_kv`
   *  (names matching `hek_i_` + 8 hex) and whether each is usable (`valid`: a
   *  Postgres `CREATE INDEX CONCURRENTLY` that failed leaves an INVALID one).
   *  OPTIONAL: absent, or a throw (pg-mem), means the backend cannot report them. */
  listHostExtIndexes?(): Promise<ReadonlyArray<{ name: string; valid: boolean }>>;
  /** ADR 1220 D3 — build one declared index from its spec (`hostExtIndexDdl.ts`);
   *  `CONCURRENTLY` on Postgres, so it never blocks writes. Idempotent. */
  buildHostExtIndex?(spec: HostExtIndexSpec): Promise<void>;
  /** ADR 1220 P8c — builds the shared no-copy index the indexed read's second leg
   *  searches (Postgres only; SQLite reads `v` and has no second leg). Rebuilds an
   *  INVALID one. Returns what it found or did. */
  ensureHostExtNoCopyIndex?(): Promise<'ready' | 'built' | 'rebuilt' | 'failed'>;
  /** ADR 1220 D3 — drop one declared index by name. Refuses a name that is not
   *  `hek_i_` + 8 hex, so it can never drop an index it did not build. */
  dropHostExtIndex?(name: string): Promise<void>;
  /** ADR 1220 D3 / P8a — one page of rows in one namespace through its declared
   *  index: equality on the declared fields, an optional range on `order`, keys
   *  after `afterKey` in key order, at most `limit`. Each row's version goes to
   *  `onVersion`, as `kvList` does. Call it only when the reconciler recorded the
   *  index `ready` (`DurableCollection.listByIndex` checks). Postgres (P8b) reads
   *  two legs: the declared index over the JSONB copy, and the rows with no copy,
   *  filtered from `v`; both in byte order of the key. OPTIONAL: absent (pg-mem,
   *  memory), the collection reads the slow path. */
  kvListByIndex?(spec: HostExtIndexSpec, q: HostExtIndexQuery, onVersion?: (key: string, version: number) => void): Promise<Array<{ key: string; value: string }>>;
  /**
   * ADR 1220 D4 / P4 — the `kv-expiry-stamp` conversion's page: rows in
   * `namespaces` (the `ns` column) whose `expires_at` is NULL, in key order
   * after `after`, across every tenant. Values only for `withValue`
   * namespaces, capped at `maxBytes` (see {@link KvExpiryUnstampedRow}).
   * OPTIONAL: the conversion is not registered without it.
   */
  kvListExpiryUnstamped?(q: { namespaces: readonly string[]; withValue?: readonly string[]; maxBytes?: number; after?: string; limit: number }): Promise<ReadonlyArray<KvExpiryUnstampedRow>>;
  /** ADR 1220 D4 / P4 — a stamp is not a write: `v`, `version` and
   *  `updated_at` are untouched. A row is stamped only while `expires_at` is
   *  NULL and `version` / `updated_at` still match, so a concurrent writer's
   *  own stamp always wins. Returns how many rows were stamped. */
  kvStampExpiryBatch?(stamps: readonly KvExpiryStamp[]): Promise<number>;
  /** ADR 1220 D4 / P4 — rows in `namespaces` with `expires_at` NULL. */
  kvCountExpiryUnstamped?(namespaces: readonly string[]): Promise<number>;
  /** ADR 1220 D4 / P4b — set `expires_at` to NULL on up to `limit` rows of `ns`
   *  that have one, in key order. Like a stamp, not a write: `v`, `version` and
   *  `updated_at` are untouched. The restamp job calls it when the window the
   *  namespace was stamped with is no longer its window; the stamp conversion
   *  then stamps the rows again. Returns how many rows it cleared. */
  kvClearExpiryBatch?(q: { ns: string; limit: number }): Promise<number>;
  /**
   * ADR 0871 — growth of the durable host surfaces, one row per family. Groups
   * the `hostsurf:<family>:<encoded tenant>:` keys by family and tenant in the
   * database and returns only aggregates: how many tenants hold rows, the largest
   * tenant's row count, the total, and how many tenants hold at least
   * `minTenantRows`. No tenant id leaves the database. OPTIONAL: the hourly
   * gauge skips a backend without it.
   */
  surfaceRowStats?(minTenantRows: number): Promise<ReadonlyArray<SurfaceFamilyRowStats>>;
  /**
   * ADR 1180 P1 — the shape of `host_ext_kv` per namespace: rows, value bytes,
   * largest value and oldest write, grouped by key prefix IN THE DATABASE (one
   * query; only the groups come back, never a value). `collectionPrefixes` are the
   * registered `hostext:<name>:` prefixes (`registeredHostExtPrefixes()`); each
   * key is attributed to the LONGEST one it starts with. Read-only. It reads every
   * row, so it is an on-demand measurement, not a gauge. OPTIONAL.
   */
  kvNamespaceStats?(collectionPrefixes: readonly string[]): Promise<KvNamespaceStats>;
  /**
   * ADR 1185 ISO-12 (observe half) — the database login's isolation posture:
   * superuser, `BYPASSRLS`, `rolinherit`, and each mapped table's owner and
   * row-level-security flags, from the catalog. Read-only; no row is read.
   * SQLite reports `{ backend: 'sqlite' }` (no row-level security). OPTIONAL:
   * Data Health reports `not-applicable` for a backend without it.
   */
  dbIsolationPosture?(): Promise<DbIsolationPosture>;
  /**
   * ADR 1180 P3 — one page of rows whose `ns` is NULL, keys strictly after
   * `after`, in byte order of the key (the `kvListPage` order), values included.
   * Read by the stamp backfill. OPTIONAL: the backfill is not registered on a
   * backend without it.
   */
  kvListUnstamped?(opts: {
    after?: string;
    limit: number;
    /** KV-3 (grade-data) — ALSO list rows whose `ns` is one of these and whose
     *  `tenant_id` is NULL: stamped with a namespace but not a tenant (a write
     *  that passed `ns` only, or a stamp whose tenant half was refused). */
    tenantNamespaces?: readonly string[];
    /** With `tenantNamespaces`: list ONLY those tenant-missing rows. */
    tenantOnly?: boolean;
    /** KV-NEW-1 — a value over this many bytes is not returned (`oversize`,
     *  `value` ''): inline media rows reach several MB, and a 200-row page of
     *  them OOMed the process at the same cursor on every boot. */
    maxBytes?: number;
  }): Promise<ReadonlyArray<KvUnstampedRow>>;
  /**
   * ADR 1180 P3 — fill `ns` / `tenant_id` on existing rows WITHOUT writing the
   * value: `v`, `updated_at` and `version` are untouched. Only NULL columns are
   * filled (`COALESCE`), so a stamp a concurrent writer made always survives;
   * the tenant half also requires the row to be unchanged since it was read
   * (`expect`). Returns the number of rows the statement matched. OPTIONAL.
   */
  kvStampBatch?(stamps: readonly KvStamp[]): Promise<number>;
  /** ADR 1180 P3 — rows with a NULL `ns` whose key starts with one of
   *  `collectionPrefixes`: what the stamp backfill has left to do. OPTIONAL. */
  kvCountUnstamped?(collectionPrefixes: readonly string[]): Promise<number>;
  /**
   * ADR 1180 P7 — one page of rows whose `v_json` is NULL, keys strictly after
   * `after`, in byte order of the key (the `kvListPage` order), values
   * included. Read by the `kv-json-copy` backfill. OPTIONAL, and Postgres only:
   * SQLite has no `v_json` column (it reads `v` with json_extract), so the
   * backfill is not registered there.
   */
  kvListWithoutJsonCopy?(opts: { after?: string; limit: number; maxBytes?: number }): Promise<ReadonlyArray<KvUnstampedRow>>;
  /**
   * ADR 1180 grade fix KVJ-1 — with `maxBytes`, the page above leaves out rows
   * whose value is over the cap (`octet_length(v) > maxBytes`), so a page never
   * carries a multi-MB value into the process. This counts those rows in the
   * page's own key range: strictly after `after`, up to and including `upTo`
   * (the page's last key; omitted for the final, short page, which runs to the
   * end). OPTIONAL.
   */
  kvCountJsonCopyTooLarge?(opts: { after?: string; upTo?: string; maxBytes: number }): Promise<number>;
  /**
   * ADR 1180 P7 — set `v_json` from each row's own CURRENT `v` WITHOUT writing
   * the row: `v`, `updated_at` and `version` are untouched (a copy is not a
   * write, like the P3 stamp). Only a NULL `v_json` is filled. The cast reads
   * `v` inside the same UPDATE, so the copy is of whatever the row holds when
   * it is filled, never of the value the job read: a row rewritten since then
   * is copied correctly or (not JSON) refused, and needs no version guard.
   * Returns how many rows were filled. A batch Postgres refuses to cast is
   * retried row by row, and a row it still refuses stays NULL, uncounted.
   * OPTIONAL.
   */
  kvFillJsonCopyBatch?(keys: readonly string[]): Promise<number>;
  /** ADR 1180 P7 — rows the JSONB-copy backfill has left to do: `v_json` NULL
   *  and `v` starting with `{` or `[` (every `DurableCollection` value). A
   *  scalar JSON value is filled by a batch but not counted here, and a value
   *  that starts like JSON but is refused stays counted (one re-check pass and
   *  a `backfill_done_with_remainder` warning, never a stuck job). OPTIONAL. */
  kvCountWithoutJsonCopy?(): Promise<number>;
  /**
   * ADR 1180 D5 / ADR 1220 D3 — the verification sweep. One page of rows that
   * HAVE a copy (`v_json` NOT NULL), keys strictly after `after` in key order;
   * on that page, each copy that is not what `v` casts to now is set back to
   * NULL (a copy written before the mig 56 guard trigger could be stale). A row
   * whose `v` no longer casts has a stale copy by definition, and is cleared
   * too. Like the copy, the clear is not a write: `v`, `updated_at` and
   * `version` are untouched. `lastKey` is the page's last key, `null` when the
   * page was the last. OPTIONAL, and Postgres only (SQLite has no copy).
   */
  kvClearStaleJsonCopyBatch?(opts: { after?: string; limit: number }): Promise<{ lastKey: string | null; scanned: number; cleared: number }>;
  /** Delete one key. Returns true if a row existed. */
  kvDelete(key: string): Promise<boolean>;
  /** Atomically delete only if the stored bytes still equal `expected`.
   *  A concurrent replacement survives. True only for an actual deletion.
   *  ADR 1180 P5 — with `expectedVersion`, the row's `version` must ALSO equal
   *  it (text AND version); omitted, the compare is text only, as before. */
  kvCompareAndDelete(key: string, expected: string, expectedVersion?: number): Promise<boolean>;
  /** Atomically set `key` to `next` iff its current stored value equals
   *  `expected` (`expected: null` ⇒ swap only if the key is absent). Returns
   *  whether the swap occurred and the value observed at the call. This is the
   *  atomic building block for compare-and-set / read-modify-write host
   *  surfaces that must stay correct ACROSS instances — unlike kvGet+kvSet,
   *  which races. Backends implement it as a single atomic statement /
   *  transaction. NOT a normative protocol surface. */
  kvCompareAndSwap(
    key: string,
    expected: string | null,
    next: string,
    /** ADR 1180 P2 — stamped on a successful swap, same COALESCE rule as
     *  `kvSet`. */
    meta?: KvWriteMeta,
    /** ADR 1180 P5 (D4 step 2) — when given and `expected` is not null, the
     *  swap also requires the row's `version` to equal it: `v = expected AND
     *  version = expectedVersion`. Both must match, so passing it can only
     *  refuse a swap the text alone would have allowed (a text ABA), never
     *  allow one it would have refused. Omitted, the compare is text only, as
     *  before. Ignored for `expected: null` (insert-if-absent has no row). On a
     *  version-guarded success the row's version is `expectedVersion + 1`. */
    expectedVersion?: number,
  ): Promise<{ swapped: boolean; actual: string | null }>;
  /**
   * ADR 1223 D1/D2 — one kv write made conditional on a FENCE row, in one
   * database transaction: read `fence.key` (`FOR SHARE` on Postgres) and, only
   * when its value equals `fence.expected`, run `op` with exactly the semantics
   * of the unfenced method of the same kind (`kvSet`, `kvDelete`,
   * `kvCompareAndSwap`, `kvCompareAndDelete`). Otherwise nothing is written and
   * the answer is `{ fenced: true }`. A MISSING fence row is `fenced` (fail
   * closed). The tenant operation lock passes its `<key>:generation` row, so a
   * holder whose lock a newer holder took cannot write after the newer holder
   * advanced the generation (`host/tenantOpLock.ts`). `result` is `true` for a
   * set, the removal boolean for a delete or compare-and-delete, and the swap
   * result for a compare-and-swap. OPTIONAL: a backend without it makes a
   * fenced lock fall back to its point-in-time re-check.
   */
  kvFenced?(fence: KvFence, op: KvFencedOp): Promise<KvFencedResult>;

  // ── ADR 1203 — typed tables (the `tables` port) ──
  // Generic over the frozen declaration `defineTable` returns
  // (`host/typedTables.ts`); its handle is the only caller outside the adapters
  // and tests (the D1 ratchet in `adr1203-typed-table-ratchets.test.ts`). SQL is built
  // only from `def` by the shared planner (`storage/typedTable.ts`); every
  // method is scoped by `tenant_id` and refuses an empty or non-keyable tenant.
  // `version` is issued by the database and is monotonic per table (D6), so a
  // compare-and-swap compares the version only. NOT a normative protocol surface.
  /** One row, or null. */
  tableGet(def: TableDef, tenantId: string, id: string): Promise<TableRecord | null>;
  /** Insert-if-absent. The written row, or null when the id already exists (a
   *  lost insert writes nothing and issues no row version). */
  tableInsert(def: TableDef, row: TableRow): Promise<TableRecord | null>;
  /** Upsert (no `expectedVersion`; `createdAt` survives an update), or a
   *  version compare-and-swap of an existing row. The written row, or null when
   *  the swap lost (nothing written). */
  tablePut(def: TableDef, row: TableRow, opts?: { expectedVersion?: number }): Promise<TableRecord | null>;
  /** Delete, or a versioned delete. True only when a row was deleted. */
  tableDelete(def: TableDef, tenantId: string, id: string, opts?: { expectedVersion?: number }): Promise<boolean>;
  /** The closed-world, index-shaped, keyset-paged query (ADR 1203 D4). */
  tableQuery(def: TableDef, tenantId: string, query: TableQuery): Promise<TablePage>;
  /** A count under the same filter and index rule as a query. */
  tableCount(def: TableDef, tenantId: string, filter?: TableFilter): Promise<number>;
  /** Delete at most `limit` of the tenant's rows whose `timeColumn` is
   *  strictly before `cutoff`, oldest first. Returns how many were deleted. */
  tablePurgeBefore(def: TableDef, tenantId: string, cutoff: string, opts: { limit: number }): Promise<number>;

  // ── cross-instance pub/sub (host-ext live fan-out) ──
  // Publishes a small payload to a logical channel and delivers it to every
  // subscriber across ALL host instances. Backs the Kanban SSE board-change
  // fan-out so a mutation on one instance reaches SSE clients on every
  // instance. On Postgres this is LISTEN/NOTIFY; on sqlite (single node) it is
  // an in-process emitter. NOT a normative protocol surface.
  /** Publish `payload` to a logical `channel` (delivered cross-instance). */
  publish(channel: string, payload: string): Promise<void>;
  /** Subscribe to a logical `channel`. Returns an async unsubscribe. */
  subscribe(channel: string, handler: (payload: string) => void): Promise<() => Promise<void>>;

  // ── app metadata (ADR 0052) ──
  // App-tier key/value store in `__app_meta`, distinct from the schema-version
  // axis. Records `app_version` (fresh-vs-upgrade) + `app_migration_version`
  // (the §D5 app-migration counter).
  /** Read an `__app_meta` value, or null when absent. */
  getAppMeta(key: string): Promise<string | null>;
  /** Upsert an `__app_meta` value (stamps `updated_at`). */
  setAppMeta(key: string, value: string): Promise<void>;
  /**
   * Run `fn` while holding the cross-instance APP-MIGRATION lock (ADR 1163).
   *
   * Postgres: a session advisory lock on a dedicated connection, so a second
   * instance booting at the same time waits here instead of running the same
   * pending app migrations. SQLite: an in-process mutex (one process owns the
   * file). Optional so a hand-written test double need not implement it; the
   * runner falls back to the unlocked, idempotency-only path when it is absent.
   *
   * Throws `MigrationLockTimeoutError` when the lock is not acquired within
   * `timeoutMs`. `fn` has NOT run in that case.
   */
  withMigrationLock?<T>(fn: () => Promise<T>, opts?: { timeoutMs?: number }): Promise<T>;

  // ── lifecycle ──
  close(): Promise<void>;
}

/** ADR 1254 §4.1 — the group cap of `countActiveRunsByNode`. */
export const ACTIVE_RUN_GROUPS_CAP = 5000;

/** #4531 — the five columns `listRunSummaries` returns, plus the owner keys of
 *  `metadata` (`owner`, `anonPrincipal`, `principalKind`, `actingUserId`) that
 *  `runOwner` reads. Never inputs, variables, configurable or error text. */
export interface RunSummaryRow {
  runId: string;
  workflowId: string;
  status: string;
  createdAt: string;
  completedAt?: string;
  tenantId: string;
  metadata: Record<string, unknown>;
}

/** ADR 1163 — the migration lock was not acquired in time. Neutral home (not
 *  the Postgres adapter) so `host/appMigrations.ts` can catch it without
 *  importing an adapter. */
export class MigrationLockTimeoutError extends Error {
  constructor(public readonly waitedMs: number) {
    super(
      `Timed out after ${Math.round(waitedMs / 1000)}s waiting for another instance to finish schema migrations. ` +
        `Refusing to boot against a schema that may be mid-migration. If no other instance is running, a ` +
        `crashed session may still hold the lock: it is released when that connection closes.`,
    );
    this.name = 'MigrationLockTimeoutError';
  }
}
