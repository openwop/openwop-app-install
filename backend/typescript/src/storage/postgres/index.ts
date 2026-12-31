/**
 * Postgres-backed Storage implementation.
 *
 * Targets Cloud SQL Postgres for the signed-in tier of the
 * app.openwop.dev demo (P3.3). Implements the same Storage interface
 * as sqlite + memory so the executor + routes don't care about the
 * backing store.
 *
 * Connection model:
 *   - One `pg.Pool` per process. Pool max is `OPENWOP_PG_POOL_MAX` (default 10),
 *     idleTimeoutMillis=30s.
 *   - **Connection BUDGET (load-bearing):** total connections ≈ `poolMax ×
 *     maxInstances`. This MUST stay under the Cloud SQL instance's
 *     `max_connections` (a `db-f1-micro` allows only ~25). Size it so
 *     `OPENWOP_PG_POOL_MAX × Cloud Run --max-instances ≤ max_connections − ~3`
 *     (the reserved superuser slots). Exceeding it manifests as
 *     `Connection terminated due to connection timeout` (the 10 s acquire wait) —
 *     which stalls in-flight runs (e.g. a chat stuck on "Thinking"). The
 *     app.openwop.dev demo runs db-f1-micro with maxScale=10, so it sets
 *     `OPENWOP_PG_POOL_MAX=4` + `--max-instances=5` (4×5=20 ≤ ~22).
 *   - The pool reconnects automatically on transient drops.
 *
 * Atomicity:
 *   - `appendEvent`         uses a single `WITH … INSERT` to read the
 *                            current max sequence and insert in one
 *                            statement (no explicit transaction needed).
 *   - `claimIdempotency`    uses `INSERT … ON CONFLICT DO NOTHING
 *                            RETURNING` to claim under a single round-trip.
 *   - `updateRun`           uses `UPDATE … RETURNING *` so we don't
 *                            need a SELECT-then-UPDATE pair.
 *
 * BYOK secrets carry an explicit tenant_id column (default `__global__`
 * for backward-compat). Sqlite/memory keep the flat shape; the
 * Postgres-backed flow gets per-tenant isolation for free.
 */

import { Client, Pool, type PoolClient, type PoolConfig } from 'pg';
import { HOSTEXT_INDEX_NAME_RE, HOSTEXT_NOCOPY_INDEX, hostExtIndexDropDdl, hostExtIndexRowMatches, hostExtFlatProjection, nestHostExtProjection, postgresHostExtIndexDdl, postgresHostExtIndexRead, postgresHostExtNoCopyIndexDdl, postgresHostExtNoCopyIndexDropDdl, hostExtNoCopyIndexDefMatches } from '../hostExtIndexDdl.js';
import { jsonbStringify, nulSafe } from '../jsonbSafe.js';
import { createPubSubListener } from './pubsubListener.js';
import { aggregateHostExtTenantActivity, HOSTEXT_ACTIVITY_ROW_CAP } from '../hostExtActivity.js';
import { kvPrefixRegistry, pgKvNamespaceStatsSql, sortKvPrefixStats } from '../kvNamespaceStats.js';
import { readPgIsolationPosture } from '../isolationPosture.js';
import { isJsonbRefusal, kvJsonCopyEligible, kvJsonCopyMaxBytes, withKvJsonCopy, KV_JSON_COPY_REFUSED_ESCAPE_SQL } from '../kvJsonCopy.js';
import { withRemovalStamp } from '../runRetentionStamp.js';
import { planHostExtRekey, rekeyTenantSegment, runBudgetBucketBelongsTo, runBudgetBucketTenant, tenantFoldNeedles, TENANT_FOLD_SUM_COLUMNS, quoteIdent } from '../tenantMigration.js';
import { TERMINAL_RUN_STATUSES } from '@openwop/openwop';
import { randomUUID } from 'node:crypto';
import type { NotificationRetentionCandidate, UsageLikeMatcher } from '../storage.js';
import type { IdempotentClaim } from '../../host/idempotentResponse.js';
import type {
  ChatMessageRecord,
  ChatSessionRecord,
  DispatchOutboxRecord,
  EventRecord,
  InterruptRecord,
  NotificationRecord,
  NotificationStatus,
  PushSubscriptionRecord,
  RunRecord,
  UserAgentRecord,
  WebhookDeliveryRecord,
  WebhookSubscriptionRecord,
} from '../../types.js';
import type {
  ChatEgressEnvelope,
  RelayChannel,
  DeliveryLogRecord,
  MessagingConnectorRecord,
  MessagingIdentityRecord,
  MessagingPolicyRecord,
  MessagingRoutingRuleRecord,
  MessagingAllowlistEntry,
  MessagingPairingRecord,
  MessagingSessionRecord,
  MessagingTurnRecord,
  RelayDeviceRecord,
} from '../../messaging/types.js';
import { egressExtraJson, applyEgressExtra } from '../../messaging/types.js';
import { ACTIVE_RUN_GROUPS_CAP, ADMISSION_HOLDING_STATUSES, AdmissionRefusedError, IdempotentCommitRejectedError, PAYLOAD_KEY_RE, RUN_FINAL_STATUSES, kvMetaParams, kvExpiryClear, type KvFencedResult, type KvWriteMeta, type Storage } from '../storage.js';
import { applyMigrationsLocked, parseContractGrant, stepApplied, withAdvisoryLock, APP_MIGRATION_LOCK_ID, WEBHOOK_CREATOR_VERSION } from './schema.js';
import { decodeRecord, foldConflictError, pageOf, planFoldCollisions, typedTableFoldPolicy, typedTableReferenceError, planCount, planDelete, planGet, planInsert, planDeleteIds, planPurgeSelect, planQuery, planSwap, planUpsert, type WritePlan } from '../typedTable.js';
import { createLogger } from '../../observability/logger.js';
import { beginTenantTx, beginTenantTxFolded, callSiteBelow, noteAutocommitStatement, probeTenantTxContext, resolveTxScope } from '../tenantTxContext.js';
import { clearTxClientStamp, tenantRowShadowOn, txSiteOf, watchPgResult } from '../tenantRowShadow.js';
import { dbShadowSnapshot, effectivePgRlsMode, noteDbShadowNotice, readEnforcedCatalog, readPgRlsMode, readRlsShadowGroups, rlsModeBinds, rlsShadowManagedTables, rlsShadowReconcileSettled, startRlsShadowReconcile, stopRlsShadowRetry, targetShadowTables } from './rlsShadowPolicies.js';
import { addRlsBoundTables, AMBIENT_MARKER_CACHE_MS, boundStatementScope, cachedFor, enforceGateFromCensus, flushRlsCensus, readAmbientMarker, RLS_CENSUS_FLUSH_MS, RLS_CENSUS_META_KEY as RLS_CENSUS_KEY, rlsRuntimeTables, scopeStorageMethods, setRlsCensusUrgentFlush, setRlsRuntimeTables } from '../rlsEnforce.js';
import { isForwardExecutionEvent, RunLogClosedError, TERMINAL_RUN_EVENT_TYPES } from '../runLogClosure.js';
import { nextChatMessageCreatedAt } from '../chatMessageOrder.js';
import { startPoolPressureProbe } from '../../observability/saturationProbe.js';
import { createRunChildFkReconciler } from './runChildFks.js';
import { TENANT_COUNT_CHILDREN, RUN_CHILD_TABLES, RunChildRunMissingError, isRunChildTable, RUN_CHILD_CLEAN_MAX_IDS, readRunChildFkMode, runChildKvKeys, runChildKvPatterns, runChildTableOfFk, runChildTenantKvPatterns, tenantRunKvPatterns, type RunChildTable } from '../runChildren.js';
import { auditTenantOf, TENANT_BULK_EXEMPT_TABLES, RUN_CHILD_TENANT_TABLES, PARENT_TENANT_TABLES, PARENT_TENANT_SOURCE, isTenantBulkTable } from '../auditTenant.js';
import { analyticsOutboxEnabled, noteAnalyticsOutboxInsertFailed, runAnalyticsOutboxFault, runEventOutboxRow, runOutboxSubjectRef, admitRunEventOutboxRow, validateAnalyticsOutboxRow, AnalyticsOutboxBudget, ANALYTICS_OUTBOX_LIMITS, ANALYTICS_DEAD_LETTER_FLOOR, type AnalyticsOutboxRow, type StoredAnalyticsOutboxRow, type AppendEventOptions } from '../analyticsOutbox.js';

const log = createLogger('storage.postgres');

type Row = Record<string, unknown>;

/**
 * Serialize a value destined for a JSONB column.
 *
 * node-postgres marshals a JS ARRAY parameter as a Postgres ARRAY literal
 * (`{a,b}`) rather than JSON, and a JSONB column rejects that outright with
 * `invalid input syntax for type json`. Objects are unaffected — the driver
 * JSON-stringifies those — which is why the defect hid: every fixture in the
 * repo used object-shaped payloads, and the one test written to catch it
 * (`storage-adapter-parity-testcontainers.test.ts`) never executed, because its
 * `skipIf` predicate was computed before the `beforeAll` that probed for Docker.
 *
 * Use this for EVERY JSONB parameter whose type admits an array. Do NOT use it
 * for a column whose value is already a JSON STRING (e.g.
 * `webhook_deliveries.payload`, typed `string`) — that would double-encode.
 */
/**
 * ADR 0287 + ADR 1172 correction (grade-workflows) — the ONE selection of runs
 * the engine-table prune may delete (shared by `pruneTerminalRuns` and its dry-run
 * `countPrunableEngineRows`, so the two cannot drift). Aliased `r`. A run is kept
 * when it is non-terminal, fresh, of a held tenant, pinned (`metadata.pinned`
 * true or "true" — keep when unsure), or the `parent_run_id` of any NON-terminal
 * run (a live fork re-reads its source's events). The subquery is UNcorrelated
 * (pg-mem cannot resolve an outer alias inside one) and its `IS NOT NULL` keeps
 * NOT IN's null trap shut; it rides the partial parent_run_id index. Placeholders: terminal statuses (text[]), cutoff ISO,
 * held tenant ids (text[]).
 */
function prunableRunWhere(terminal: string, cutoff: string, held: string): string {
  return `WHERE r.status = ANY(${terminal}::text[]) AND r.updated_at < ${cutoff}
    AND NOT (r.tenant_id = ANY(${held}::text[]))
    AND COALESCE(r.metadata->>'pinned', '') <> 'true'
    AND r.run_id NOT IN (SELECT f.parent_run_id FROM runs f WHERE f.parent_run_id IS NOT NULL AND NOT (f.status = ANY(${terminal}::text[])))`;
}

/**
 * ADR 1221 D4 — the ONE selection the class sweep's page and its count share
 * (mirrors `sqliteKvExpiredWhere`). A held tenant's rows are excluded here, in
 * the database. A row with no `tenant_id` is kept IN the selection: `NOT (NULL =
 * ANY(...))` is NULL, which would drop it, and D4 has the caller resolve it.
 */
export function pgKvExpiredWhere(ns: string, before: string, held: string, untenanted: 'include' | 'only' = 'include'): string {
  return `ns = ${ns} AND expires_at IS NOT NULL AND expires_at < ${before}
    AND (tenant_id IS NULL OR NOT (tenant_id = ANY(${held}::text[])))${untenanted === 'only' ? ' AND tenant_id IS NULL' : ''}`;
}

function jsonbParam(value: unknown): string | null {
  return value === undefined || value === null ? null : JSON.stringify(value, nulSafe);
}

/** ADR 0975 D10 / CC-SEARCH-1 / CC-SEARCH-1b — the shared jsonb sanitiser now lives
 *  in the leaf module `../jsonbSafe.ts`; re-exported here for its existing tests. */
export { nulSafe };

function rowToRun(r: Row): RunRecord {
  return {
    runId: r.run_id as string,
    workflowId: r.workflow_id as string,
    tenantId: r.tenant_id as string,
    scopeId: (r.scope_id as string | null) ?? undefined,
    status: r.status as RunRecord['status'],
    inputs: r.inputs ?? null,
    metadata: (r.metadata as Record<string, unknown> | null) ?? {},
    configurable: (r.configurable as Record<string, unknown> | null) ?? {},
    callbackUrl: (r.callback_url as string | null) ?? undefined,
    idempotencyKey: (r.idempotency_key as string | null) ?? undefined,
    parentRunId: (r.parent_run_id as string | null) ?? undefined,
    parentSeq: (r.parent_seq as number | null) ?? undefined,
    forkMode: (r.fork_mode as RunRecord['forkMode'] | null) ?? undefined,
    createdAt: (r.created_at as Date).toISOString(),
    updatedAt: (r.updated_at as Date).toISOString(),
    completedAt: r.completed_at ? (r.completed_at as Date).toISOString() : undefined,
    removalAt: r.removal_at ? (r.removal_at as Date).toISOString() : undefined,
    currentNodeId: (r.current_node_id as string | null) ?? undefined,
    schedulerSnapshot: (r.scheduler_snapshot as string | null) ?? undefined,
    dispatchOwner: (r.dispatch_owner as string | null) ?? null,
    // BIGINT — pg returns it as a string; coerce via Number(...), preserve null.
    dispatchLeaseExpiresAt:
      r.dispatch_lease_expires_at == null ? null : Number(r.dispatch_lease_expires_at),
    // v2 charter P4-C — the era key. `undefined` (not `2`) for a pre-cut row;
    // `eraOf()` is the single place absence becomes `2`.
    eventLogSchemaVersion:
      r.event_log_schema_version == null ? undefined : Number(r.event_log_schema_version),
    ...(r.error_code
      ? { error: { code: r.error_code as string, message: (r.error_message as string | null) ?? '' } }
      : {}),
  };
}

function rowToEvent(r: Row): EventRecord {
  return {
    eventId: r.event_id as string,
    runId: r.run_id as string,
    sequence: r.sequence as number,
    type: r.type as string,
    nodeId: (r.node_id as string | null) ?? undefined,
    payload: r.payload ?? null,
    timestamp: (r.timestamp as Date).toISOString(),
    causationId: (r.causation_id as string | null) ?? undefined,
  };
}

function rowToInterrupt(r: Row): InterruptRecord {
  return {
    interruptId: r.interrupt_id as string,
    runId: r.run_id as string,
    nodeId: r.node_id as string,
    kind: r.kind as InterruptRecord['kind'],
    token: r.token as string,
    data: r.data ?? null,
    resumeSchema: (r.resume_schema as Record<string, unknown> | null) ?? undefined,
    createdAt: (r.created_at as Date).toISOString(),
    expiresAt: r.expires_at ? (r.expires_at as Date).toISOString() : undefined,
    resolvedAt: r.resolved_at ? (r.resolved_at as Date).toISOString() : undefined,
    resolvedValue: r.resolved_value ?? undefined,
  };
}

function rowToNotification(r: Row): NotificationRecord {
  return {
    notificationId: r.notification_id as string,
    tenantId: r.tenant_id as string,
    recipientUserId: (r.recipient_user_id as string | null) ?? undefined,
    recipientRole: (r.recipient_role as string | null) ?? undefined,
    type: r.type as string,
    priority: r.priority as NotificationRecord['priority'],
    status: r.status as NotificationRecord['status'],
    title: r.title as string,
    message: r.message as string,
    runId: (r.run_id as string | null) ?? undefined,
    workflowId: (r.workflow_id as string | null) ?? undefined,
    nodeId: (r.node_id as string | null) ?? undefined,
    interruptId: (r.interrupt_id as string | null) ?? undefined,
    actionUrl: (r.action_url as string | null) ?? undefined,
    metadata: (r.metadata as Record<string, unknown> | null) ?? undefined,
    createdAt: (r.created_at as Date).toISOString(),
    readAt: r.read_at ? (r.read_at as Date).toISOString() : undefined,
    archivedAt: r.archived_at ? (r.archived_at as Date).toISOString() : undefined,
  };
}

function rowToPushSubscription(r: Row): PushSubscriptionRecord {
  return {
    subscriptionId: r.subscription_id as string,
    tenantId: r.tenant_id as string,
    userId: (r.user_id as string | null) ?? undefined,
    endpoint: r.endpoint as string,
    p256dhKey: r.p256dh_key as string,
    authKey: r.auth_key as string,
    userAgent: (r.user_agent as string | null) ?? undefined,
    createdAt: (r.created_at as Date).toISOString(),
    lastUsedAt: r.last_used_at ? (r.last_used_at as Date).toISOString() : undefined,
  };
}

function rowToUserAgent(r: Row): UserAgentRecord {
  return {
    agentId: r.agent_id as string,
    tenantId: r.tenant_id as string,
    persona: r.persona as string,
    label: (r.label as string | null) ?? undefined,
    description: (r.description as string | null) ?? undefined,
    modelClass: r.model_class as string,
    systemPrompt: r.system_prompt as string,
    // Postgres returns JSONB as a parsed object/array already — sqlite
    // returns a string; the two paths converge to a string[] here.
    toolAllowlist: Array.isArray(r.tool_allowlist)
      ? (r.tool_allowlist as string[])
      : (typeof r.tool_allowlist === 'string'
          ? (JSON.parse(r.tool_allowlist) as string[])
          : []),
    memoryShape: {
      scratchpad: r.memory_scratchpad === true,
      conversation: r.memory_conversation === true,
      longTerm: r.memory_long_term === true,
    },
    confidenceThreshold: (r.confidence_threshold as number | null) ?? undefined,
    createdAt: (r.created_at as Date).toISOString(),
  };
}

function rowToWebhook(r: Row): WebhookSubscriptionRecord {
  return {
    subscriptionId: r.subscription_id as string,
    // Pre-migration rows carry NULL; they belong to the default tenant.
    tenantId: (r.tenant_id as string | null) ?? 'default',
    url: r.url as string,
    events: (r.events as string[] | null) ?? [],
    tags: (r.tags as string[] | null) ?? undefined,
    secret: r.secret as string,
    createdAt: (r.created_at as Date).toISOString(),
    // NULL, or no such column yet, MEANS the registrant is unknown.
    ...(typeof r.created_by === 'string' ? { createdBy: r.created_by } : {}),
    // NULL (pre-migration or a v1 registration) MEANS major 1.
    ...(Number(r.protocol_major) === 2 ? { protocolMajor: 2 as const } : {}),
    // ADR 0747 — NULL means a non-opted (`["v1"]`) subscription; see the field doc.
    ...(Array.isArray(r.signature_algorithms) ? { signatureAlgorithms: r.signature_algorithms as string[] } : {}),
    ...(typeof r.previous_secret === 'string' ? { previousSecret: r.previous_secret } : {}),
    ...(r.previous_secret_expires_at != null ? { previousSecretExpiresAt: Number(r.previous_secret_expires_at) } : {}),
    ...(r.rotated_at != null ? { rotatedAt: Number(r.rotated_at) } : {}),
  };
}

function rowToDispatchOutbox(r: Row): DispatchOutboxRecord {
  // `next_attempt_at` / `claim_expires_at` are BIGINT — pg returns those as
  // strings, so coerce. `created_at` / `updated_at` are TEXT ISO-8601 here
  // (unlike webhook_deliveries' epoch-ms BIGINTs) because the outbox row is
  // written with the RUN's `createdAt`, which is already an ISO string.
  return {
    runId: r.run_id as string,
    tenantId: r.tenant_id as string,
    workflowId: r.workflow_id as string,
    status: r.status as DispatchOutboxRecord['status'],
    attempts: Number(r.attempts),
    nextAttemptAt: Number(r.next_attempt_at),
    claimedBy: (r.claimed_by as string | null) ?? null,
    claimExpiresAt: r.claim_expires_at == null ? null : Number(r.claim_expires_at),
    lastError: (r.last_error as string | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function rowToWebhookDelivery(r: Row): WebhookDeliveryRecord {
  // Epoch-ms columns are BIGINT — pg returns them as strings, so coerce
  // every one via Number(...). `claim_expires_at` is nullable; preserve null.
  return {
    deliveryId: r.delivery_id as string,
    subscriptionId: r.subscription_id as string,
    wireSubscriptionId: (r.wire_subscription_id as string | null) ?? null,
    tenantId: (r.tenant_id as string | null | undefined) ?? null,
    url: r.url as string,
    secret: r.secret as string,
    eventType: r.event_type as string,
    payload: r.payload as string,
    status: r.status as WebhookDeliveryRecord['status'],
    attempts: Number(r.attempts),
    maxAttempts: Number(r.max_attempts),
    nextAttemptAt: Number(r.next_attempt_at),
    claimedBy: (r.claimed_by as string | null) ?? null,
    claimExpiresAt: r.claim_expires_at == null ? null : Number(r.claim_expires_at),
    lastError: (r.last_error as string | null) ?? null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

export interface PostgresStorageOptions extends PoolConfig {
  connectionString: string;
}

/** Every public table with a `tenant_id` column, from the live catalog (memoized
 *  per Pool). The single source of truth for tenant-scoped bulk ops (ADR 0003
 *  Phase 4c, mirrors the sqlite adapter) — introspection, so a new tenant table
 *  is covered automatically. */
const tenantTablesPgCache = new WeakMap<Pool, string[]>();
/**
 * ADR 1165 — tables that carry a `tenant_id` column but are NOT touched by the
 * tenant-wide bulk operations (teardown, the anon→user fold).
 *
 * `audit_log`: security events persist past account deletion BY DESIGN (see
 * `countAuditRows`). Before ADR 1165 it survived teardown only because it had
 * no `tenant_id` column for the introspection below to find. Adding the column
 * without this exemption would have made every account deletion erase that
 * tenant's audit trail, and every fold rewrite it. Ratchet:
 * `adr1165-tenant-keys.test.ts`.
 */
export { TENANT_BULK_EXEMPT_TABLES };
/** ADR 1192 — a timestamp column as ISO-8601, whether node-postgres parsed it
 *  into a Date (the default for TIMESTAMPTZ) or left it as text. */
function pgIso(v: unknown): string {
  return v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString();
}

/** ADR 1192 — an `analytics_event_outbox` row as the exporter reads it. */
function rowToStoredOutbox(r: Record<string, unknown>): StoredAnalyticsOutboxRow {
  return {
    id: String(r.id),
    tenantId: String(r.tenant_id),
    subjectRef: String(r.subject_ref),
    eventType: String(r.event_type),
    occurredAt: pgIso(r.occurred_at),
    source: String(r.source),
    propertiesJson: typeof r.properties === 'string' ? r.properties : JSON.stringify(r.properties ?? {}),
    dedupeKey: String(r.dedupe_key),
    createdAt: pgIso(r.created_at),
    // `created_at::text` keeps the microseconds `pgIso` rounds away, so the
    // keyset cursor never re-reads (or skips) a row in the same millisecond.
    cursorCreatedAt: typeof r.created_at_exact === 'string' ? r.created_at_exact : pgIso(r.created_at),
  };
}

/** ADR 1186 — `(id, tenant_id, subject_ref, event_type, occurred_at, source,
 *  properties, dedupe_key)` tuples for an `analytics_event_outbox` insert. */
function analyticsOutboxTuples(rows: readonly AnalyticsOutboxRow[]): { tuples: string[]; params: unknown[] } {
  const tuples: string[] = [];
  const params: unknown[] = [];
  for (const r of rows) {
    const p = params.length;
    tuples.push(`($${p + 1},$${p + 2},$${p + 3},$${p + 4},$${p + 5},$${p + 6},$${p + 7},$${p + 8})`);
    params.push(randomUUID(), r.tenantId, r.subjectRef, r.eventType, r.occurredAt, r.source, JSON.stringify(r.properties), r.dedupeKey);
  }
  return { tuples, params };
}

/**
 * ADR 1186 (WS14 ANA-2) — the run events' outbox rows, written on the APPEND'S
 * OWN client inside its open transaction, so the event and its analytics row
 * commit or roll back together. The tenant is read from the run row in the
 * same statement (ADR 1165's rule for `events.tenant_id`); an event whose run
 * row is missing, or whose run is a `replay` fork (D3b), yields no outbox row.
 *
 * Only `RUN_EVENT_ANALYTICS_TYPES` become rows (D3a), and only under the
 * pending cap (D6). The insert runs inside a SAVEPOINT (L2): an outbox failure
 * rolls back to it, is counted and logged, and the event still commits. An
 * analytics backlog never fails or stalls a run event.
 */
/** OUT-3 — how many of `runIds` (one per would-be row) belong to a run the
 *  outbox insert would write for. Runs only at the cap, inside its own
 *  savepoint, so a failure here never aborts the append; on failure every row
 *  is counted, as before. */
async function countWritableRunEventRows(client: PoolClient, runIds: readonly string[]): Promise<number> {
  await client.query('SAVEPOINT analytics_outbox_count');
  try {
    const { rows } = await client.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n
       FROM (VALUES ${runIds.map((_, i) => `($${i + 1}::text)`).join(',')}) AS v (run_id)
       JOIN runs r ON r.run_id = v.run_id
       WHERE r.fork_mode IS NULL OR r.fork_mode <> 'replay'`,
      [...runIds],
    );
    await client.query('RELEASE SAVEPOINT analytics_outbox_count');
    return Number(rows[0]?.n ?? 0);
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT analytics_outbox_count');
    log.warn('analytics_outbox_drop_count_failed', { rows: runIds.length, error: err instanceof Error ? err.message : String(err) });
    return runIds.length;
  }
}

async function writeRunEventOutbox(client: PoolClient, events: readonly EventRecord[], budget: AnalyticsOutboxBudget, opts?: AppendEventOptions): Promise<void> {
  if (opts?.analytics === 'skip') return;
  const tuples: string[] = [];
  const params: unknown[] = [];
  const runIds: string[] = [];
  for (const e of events) {
    const o = runEventOutboxRow(e);
    if (!o) continue;
    if (!admitRunEventOutboxRow(o)) continue; // ANA-A — a bad row is skipped, not the batch
    runIds.push(e.runId);
    const p = params.length;
    tuples.push(`($${p + 1},$${p + 2},$${p + 3},$${p + 4},$${p + 5}::timestamptz,$${p + 6},$${p + 7}::jsonb,$${p + 8})`);
    params.push(randomUUID(), e.runId, o.subjectRef, o.eventType, o.occurredAt, o.source, JSON.stringify(o.properties), o.dedupeKey);
  }
  if (tuples.length === 0) return;
  // OUT-3 — at the cap, count as dropped only the rows the insert below would
  // have written: a replay fork's or a missing run's events were never rows.
  if (budget.isFull()) {
    budget.dropFull(await countWritableRunEventRows(client, runIds));
    return;
  }
  if (!budget.admit(tuples.length)) return;
  await client.query('SAVEPOINT analytics_outbox');
  try {
    const res = await client.query(
      `INSERT INTO analytics_event_outbox (id, tenant_id, subject_ref, event_type, occurred_at, source, properties, dedupe_key)
       SELECT v.id, r.tenant_id, v.subject_ref, v.event_type, v.occurred_at, v.source,
              -- ADR 1226 D5: the run's workflow, read from the same row as its tenant.
              v.properties || jsonb_build_object('workflowId', r.workflow_id), v.dedupe_key
       FROM (VALUES ${tuples.join(',')}) AS v (id, run_id, subject_ref, event_type, occurred_at, source, properties, dedupe_key)
       JOIN runs r ON r.run_id = v.run_id
       WHERE r.fork_mode IS NULL OR r.fork_mode <> 'replay'
       ON CONFLICT (dedupe_key) DO NOTHING`,
      params,
    );
    runAnalyticsOutboxFault('insert');
    await client.query('RELEASE SAVEPOINT analytics_outbox');
    budget.record(res.rowCount ?? 0);
  } catch (err) {
    // If the rollback itself fails the connection is broken and the caller's
    // ROLLBACK handles it; that error propagates as the append's.
    await client.query('ROLLBACK TO SAVEPOINT analytics_outbox');
    noteAnalyticsOutboxInsertFailed(tuples.length, err);
  }
  runAnalyticsOutboxFault('after');
}

/** D6 — the cached pending count, re-read on the POOL (outside the append's
 *  transaction and its advisory lock) at most once a minute. */
function refreshOutboxBudget(pool: Pool, budget: AnalyticsOutboxBudget): Promise<void> {
  return budget.refresh(async () => {
    const { rows } = await pool.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM analytics_event_outbox WHERE exported_at IS NULL`);
    return Number(rows[0]?.n ?? 0);
  });
}

/** ADR 1203 — one typed-table write statement in a tenant-stamped transaction;
 *  the RETURNING row, or null when the statement wrote nothing. */
async function typedTableWrite(pool: Pool, site: string, tenantId: string, w: WritePlan, table: string): Promise<Record<string, unknown> | null> {
  const client = await pool.connect();
  try {
    await beginTenantTx(client, site, { tenantId });
    const { rows } = await client.query<Record<string, unknown>>(w.sql, w.params);
    await client.query('COMMIT');
    return rows[0] ?? null;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => { /* connection already broken */ });
    // ADR 1222 D6 — a deferred key fails at COMMIT; either way it is the typed error.
    throw typedTableReferenceError(err, table) ?? err;
  } finally {
    client.release();
  }
}

async function tenantScopedTablesPg(pool: Pool): Promise<string[]> {
  const cached = tenantTablesPgCache.get(pool);
  if (cached) return cached;
  const { rows } = await pool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.columns
     WHERE table_schema = 'public' AND column_name = 'tenant_id'
     ORDER BY table_name`,
  );
  // ADR 1165 STO-1 — and never the run's child tables (see `isTenantBulkTable`).
  const names = rows.map((r) => r.table_name).filter(isTenantBulkTable);
  tenantTablesPgCache.set(pool, names);
  return names;
}

/** Runs per statement in {@link restampRunChildrenPg}: each is bounded well
 *  inside the 30 s `statement_timeout`, however many runs a tenant has. */
/** ADR 1180 P7 — the `v_json` expression for a value parameter `$v` and a copy
 *  flag `$f` (`kvJsonCopy.ts`). The CASE yields the TEXT or NULL and only then
 *  is cast, so a false flag never casts the value (pg-mem evaluates a CASE's
 *  branches eagerly, so `CASE WHEN $f THEN $v::jsonb END` fails there for a
 *  non-JSON value). `$v` is typed text inside the CASE: a bare `$v::jsonb`
 *  could infer the parameter as jsonb and store jsonb's normalised text in `v`. */
const kvJsonCopyExpr = (v: number, flag: number): string => `(CASE WHEN $${flag}::boolean THEN $${v}::text END)::jsonb`;
const KV_JSON_COPY_OF_2 = kvJsonCopyExpr(2, 7);

/** ADR 1223 — the pool or a transaction's client. Every kv write statement
 *  returns at most a `v` column. Passed as the object, not a bound function, so
 *  the untenanted-statement counter (`callSiteBelow`) still names the helper
 *  that issued the statement rather than a wrapper. */
interface PgKvQuery {
  query(sql: string, params: unknown[]): Promise<{ rows: Array<{ v: string }>; rowCount: number | null }>;
}

/** ADR 1223 — the kv write statements, shared by the unfenced methods and
 *  `kvFenced` so both run the same SQL text. */
async function kvSetSql(q: PgKvQuery, key: string, value: string, meta: KvWriteMeta | undefined, copy: boolean): Promise<void> {
  // ADR 1180 P2 — `version` is bumped here, by the database, on every write;
  // an omitted meta field keeps the stored stamp (COALESCE), never clears it.
  // ADR 1180 P7 — `v_json` is REPLACED on every write (never COALESCEd: a
  // stale copy of an older value would be wrong), NULL for a non-JSON value.
  const kvWriteAt = new Date().toISOString();
  await q.query(
    `INSERT INTO host_ext_kv (k, v, updated_at, ns, tenant_id, expires_at, version, v_json)
     VALUES ($1, $2, $3, $4, $5, $6, 1, ${KV_JSON_COPY_OF_2})
     ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, updated_at = EXCLUDED.updated_at,
       ns = COALESCE(EXCLUDED.ns, host_ext_kv.ns),
       tenant_id = COALESCE(EXCLUDED.tenant_id, host_ext_kv.tenant_id),
       expires_at = CASE WHEN $8::boolean THEN NULL ELSE COALESCE(EXCLUDED.expires_at, host_ext_kv.expires_at) END,
       version = host_ext_kv.version + 1, v_json = EXCLUDED.v_json`,
    // ADR 1220 D4 — $8 is the clear flag: `meta.expiresAt === null` sets NULL.
    [key, value, kvWriteAt, ...kvMetaParams(meta), copy, kvExpiryClear(meta)],
  );
}

async function kvDeleteSql(q: PgKvQuery, key: string): Promise<boolean> {
  const { rowCount } = await q.query(`DELETE FROM host_ext_kv WHERE k = $1`, [key]);
  return (rowCount ?? 0) > 0;
}

async function kvCompareAndDeleteSql(q: PgKvQuery, key: string, expected: string, expectedVersion: number | undefined): Promise<boolean> {
  // ADR 1180 P5 — a version, when given, is checked IN ADDITION to the text.
  const { rowCount } = expectedVersion === undefined
    ? await q.query('DELETE FROM host_ext_kv WHERE k = $1 AND v = $2', [key, expected])
    : await q.query('DELETE FROM host_ext_kv WHERE k = $1 AND v = $2 AND version = $3', [key, expected, expectedVersion]);
  return (rowCount ?? 0) > 0;
}

async function kvCompareAndSwapSql(
  q: PgKvQuery, key: string, expected: string | null, next: string,
  meta: KvWriteMeta | undefined, expectedVersion: number | undefined, copy: boolean,
): Promise<{ swapped: boolean; actual: string | null }> {
  const kvWriteAt = new Date().toISOString();
  const [ns, tenantId, expiresAt] = kvMetaParams(meta);
  if (expected === null) {
    // Swap only if absent: INSERT … ON CONFLICT DO NOTHING is atomic.
    const kvCasInsert = await q.query(
      `INSERT INTO host_ext_kv (k, v, updated_at, ns, tenant_id, expires_at, version, v_json)
       VALUES ($1, $2, $3, $4, $5, $6, 1, ${KV_JSON_COPY_OF_2})
       ON CONFLICT (k) DO NOTHING RETURNING v`,
      [key, next, kvWriteAt, ns, tenantId, expiresAt, copy],
    );
    if ((kvCasInsert.rowCount ?? 0) > 0) return { swapped: true, actual: next };
    const kvCasNow = await q.query(`SELECT v FROM host_ext_kv WHERE k = $1`, [key]);
    return { swapped: false, actual: kvCasNow.rows[0]?.v ?? null };
  }
  // Swap only if the current value matches: a single guarded UPDATE that
  // bumps `version` (ADR 1180 P2). ADR 1180 P5: with `expectedVersion` the
  // guard is text AND version; without it, text only, exactly as before.
  // ADR 1180 P7: `v_json` is the copy of `next` ($3), flagged by $8.
  const kvCasSetClause = `UPDATE host_ext_kv SET v = $3, updated_at = $4,
       ns = COALESCE($5::text, ns), tenant_id = COALESCE($6::text, tenant_id),
       expires_at = CASE WHEN $9::boolean THEN NULL ELSE COALESCE($7::text, expires_at) END, version = version + 1,
       v_json = ${kvJsonCopyExpr(3, 8)}`;
  // ADR 1220 D4 — $9 is the clear flag; the version guard moves to $10.
  const clear = kvExpiryClear(meta);
  const kvCasUpdate = expectedVersion === undefined
    ? await q.query(`${kvCasSetClause} WHERE k = $1 AND v = $2 RETURNING v`, [key, expected, next, kvWriteAt, ns, tenantId, expiresAt, copy, clear])
    : await q.query(`${kvCasSetClause} WHERE k = $1 AND v = $2 AND version = $10 RETURNING v`, [key, expected, next, kvWriteAt, ns, tenantId, expiresAt, copy, clear, expectedVersion]);
  if ((kvCasUpdate.rowCount ?? 0) > 0) return { swapped: true, actual: next };
  const kvCasNow = await q.query(`SELECT v FROM host_ext_kv WHERE k = $1`, [key]);
  return { swapped: false, actual: kvCasNow.rows[0]?.v ?? null };
}

/** ADR 1180 P7 — a JSONB copy the tenant fold's transaction could not cast. The
 *  failed statement aborted the transaction, so the fold rolls back and runs
 *  again with no copy for `key` (no savepoint per row: pg-mem cannot parse one,
 *  and the common case pays nothing). */
class FoldKvJsonCopyRefused extends Error {
  // KVJ-4 — the key stays in memory for the retry; the message and the log
  // carry only the SQLSTATE and the value's size.
  constructor(readonly key: string, readonly code: string, readonly bytes: number) {
    super(`jsonb refused a copy (${code}, ${bytes} bytes)`);
  }
}

/** Bound on the fold's re-runs for refused copies; past it the fold runs with
 *  no copies at all (NULL is always a correct `v_json`). */
const FOLD_KV_JSON_RETRIES = 8;

const RUN_CHILD_RESTAMP_CHUNK = 1000;

/**
 * ADR 1165 STO-1/STO-2 — the fold's re-stamp of the run's child tables.
 *
 * Addressed BY `run_id` (every child table's leading index column), for exactly
 * the runs this fold moved, never by `tenant_id` (no index; a full scan of
 * `events`). It runs AFTER `runs` moved, as the fold's last statement before
 * COMMIT, so a child row written mid-fold (whose tenant is read from the run
 * row at write time) is caught here. The `IS NULL OR <>` predicate (pg-mem has
 * no `IS DISTINCT FROM`) also fills a row the `run-children-tenant-column`
 * backfill has not reached yet.
 */
async function restampRunChildrenPg(
  client: PoolClient,
  toTenant: string,
  runIds: readonly string[],
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of RUN_CHILD_TENANT_TABLES) counts[table] = 0;
  for (let i = 0; i < runIds.length; i += RUN_CHILD_RESTAMP_CHUNK) {
    const chunk = runIds.slice(i, i + RUN_CHILD_RESTAMP_CHUNK);
    for (const table of RUN_CHILD_TENANT_TABLES) {
      // `table` is a compile-time constant from RUN_CHILD_TENANT_TABLES.
      const r = await client.query(
        `UPDATE ${table} SET tenant_id = $1 WHERE run_id = ANY($2::text[]) AND (tenant_id IS NULL OR tenant_id <> $1)`,
        [toTenant, chunk],
      );
      counts[table] = (counts[table] ?? 0) + (r.rowCount ?? 0);
    }
  }
  return counts;
}

/**
 * ADR 1185 ISO-9 — the fold's re-stamp of the {@link PARENT_TENANT_TABLES}
 * (except `run_budget`, whose moved rows are inserted with the new tenant).
 *
 * Each is addressed through its PARENT key, never its unindexed `tenant_id`, and
 * runs AFTER the parents moved, so a row written mid-fold with the old tenant
 * (read from the parent before the move) is caught. Each is reached through the
 * parents THIS fold moved (TK-W3-1): chat messages by the moved session ids,
 * relay egress by the moved relay ids, the escape ledger by the moved run ids,
 * each in chunks on the child's leading parent-key index. It used to reach chat
 * and relay through every destination session and device, so a fold into a
 * long-lived account read all of that account's messages. A NULL row under a
 * parent the destination already had is the `parent-tenant-columns`
 * conversion's to fill, not the fold's.
 * `IS NULL OR <>` (pg-mem has no `IS DISTINCT FROM`) also fills a row the
 * `parent-tenant-columns` conversion has not reached yet.
 */
async function restampParentTenantTablesPg(
  client: PoolClient,
  toTenant: string,
  runIds: readonly string[],
  sessionIds: readonly string[],
  relayIds: readonly string[],
): Promise<Record<string, number>> {
  let chat = 0;
  for (let i = 0; i < sessionIds.length; i += RUN_CHILD_RESTAMP_CHUNK) {
    const r = await client.query(
      `UPDATE chat_messages SET tenant_id = $1 WHERE session_id = ANY($2::text[]) AND (tenant_id IS NULL OR tenant_id <> $1)`,
      [toTenant, sessionIds.slice(i, i + RUN_CHILD_RESTAMP_CHUNK)],
    );
    chat += r.rowCount ?? 0;
  }
  let relay = 0;
  for (let i = 0; i < relayIds.length; i += RUN_CHILD_RESTAMP_CHUNK) {
    const r = await client.query(
      `UPDATE relay_outbound SET tenant_id = $1 WHERE relay_id = ANY($2::text[]) AND (tenant_id IS NULL OR tenant_id <> $1)`,
      [toTenant, relayIds.slice(i, i + RUN_CHILD_RESTAMP_CHUNK)],
    );
    relay += r.rowCount ?? 0;
  }
  let escapes = 0;
  for (let i = 0; i < runIds.length; i += RUN_CHILD_RESTAMP_CHUNK) {
    const r = await client.query(
      `UPDATE effect_escape_ledger SET tenant_id = $1 WHERE run_id = ANY($2::text[]) AND (tenant_id IS NULL OR tenant_id <> $1)`,
      [toTenant, runIds.slice(i, i + RUN_CHILD_RESTAMP_CHUNK)],
    );
    escapes += r.rowCount ?? 0;
  }
  return { chat_messages: chat, relay_outbound: relay, effect_escape_ledger: escapes };
}

/**
 * ADR 1175 — per tenant table, the OTHER columns of each unique key (primary key
 * or unique index) that includes `tenant_id`. A fold must resolve collisions on
 * these before re-keying. Expression and partial indexes are skipped. A backend
 * whose catalog cannot answer (pg-mem) gets an empty map, i.e. the old behaviour.
 */
const tenantUniqueKeysPgCache = new WeakMap<Pool, Map<string, string[][]>>();
async function tenantUniqueKeysPg(pool: Pool): Promise<Map<string, string[][]>> {
  const cached = tenantUniqueKeysPgCache.get(pool);
  if (cached) return cached;
  const out = new Map<string, string[][]>();
  try {
    const { rows } = await pool.query<{ tbl: string; cols: string[] }>(
      `SELECT c.relname::text AS tbl, array_agg(a.attname::text ORDER BY k.ord) AS cols
         FROM pg_index x
         JOIN pg_class c ON c.oid = x.indrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN LATERAL unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord) ON true
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
        WHERE x.indisunique AND x.indexprs IS NULL AND x.indpred IS NULL AND n.nspname = 'public'
        GROUP BY c.relname, x.indexrelid`,
    );
    for (const r of rows) {
      const cols = Array.isArray(r.cols) ? r.cols : [];
      if (!cols.includes('tenant_id')) continue;
      const list = out.get(r.tbl) ?? [];
      list.push(cols.filter((col) => col !== 'tenant_id'));
      out.set(r.tbl, list);
    }
  } catch (err) {
    // Catalog not queryable here (pg-mem, or a restricted role): the fold keeps
    // the old collision-unsafe behaviour. Said out loud, and NOT cached, so the
    // next fold tries again (review finding, ADR 1175).
    log.warn('tenant_fold_unique_keys_unavailable', { error: err instanceof Error ? err.message : String(err) });
    return out;
  }
  tenantUniqueKeysPgCache.set(pool, out);
  return out;
}

/**
 * Build the `listAudit` query. Extracted (and exported) because the `sinceIso`
 * binding is a real prod-only failure mode worth a hermetic ratchet:
 * `audit_log.timestamp` is TIMESTAMPTZ, so an ABSENT `sinceIso` must DROP the
 * clause — binding `''` makes Postgres reject the empty string as a timestamp
 * and the whole read 500s. The sqlite adapter stores the column as TEXT, where
 * `>= ''` is a harmless always-true string compare, so every test passed while
 * the CDP compliance tab's governance-decision log (and the superadmin
 * `/governance/audit` read, which also defaults `since` to undefined) was dead
 * in production.
 */
export function buildListAuditQuery(
  filter?: { actionPrefix?: string; resource?: string; sinceIso?: string; beforeIso?: string; limit?: number; tenantId?: string },
): { sql: string; params: unknown[] } {
  const limit = Math.min(Math.max(filter?.limit ?? 100, 1), 500);
  const params: unknown[] = [`${(filter?.actionPrefix ?? '').replace(/[%_\\]/g, '\\$&')}%`];
  let sinceClause = '';
  // Exact-match subject pushdown (idx_audit_resource_ts). EXACT, not LIKE:
  // resource strings are structured ids (`user:<id>`), and a prefix semantics
  // here would let `user:a` read `user:ab`'s rows.
  if (filter?.resource) {
    params.push(filter.resource);
    sinceClause = ` AND resource = $${params.length}`;
  }
  // ADR 1165 — tenant pushdown (idx_audit_tenant_ts). The COALESCE reads the
  // payload stamp for rows the `audit-tenant-column` conversion has not reached
  // yet, so the filter is correct from the first boot, not only once it is done.
  if (filter?.tenantId !== undefined) {
    params.push(filter.tenantId);
    sinceClause += ` AND COALESCE(tenant_id, CASE WHEN jsonb_typeof(payload) = 'object' AND jsonb_typeof(payload->'tenantId') = 'string' THEN payload->>'tenantId' END) = $${params.length}`;
  }
  if (filter?.sinceIso) {
    params.push(filter.sinceIso);
    sinceClause += ` AND timestamp >= $${params.length}::timestamptz`;
  }
  // Paging cursor (INCLUSIVE — pagers dedupe same-timestamp boundary rows).
  if (filter?.beforeIso) {
    params.push(filter.beforeIso);
    sinceClause += ` AND timestamp <= $${params.length}::timestamptz`;
  }
  params.push(limit);
  return {
    sql: `SELECT audit_id, timestamp, principal_id, action, resource, outcome, payload, tenant_id
           FROM audit_log
          WHERE action LIKE $1${sinceClause}
          ORDER BY timestamp DESC
          LIMIT $${params.length}`,
    params,
  };
}

export async function openPostgresStorage(options: PostgresStorageOptions | string): Promise<Storage> {
  const opts: PostgresStorageOptions =
    typeof options === 'string' ? { connectionString: options } : options;
  // Pool max is env-tunable so a deploy can fit the connection budget to its
  // Cloud SQL `max_connections` (see the header note): `poolMax × maxInstances`
  // MUST stay under it, or connection acquisition times out and stalls in-flight
  // runs. Default 10; clamped ≥ 1.
  const poolMax = Math.max(1, Number(process.env.OPENWOP_PG_POOL_MAX ?? 10) || 10);
  // ADR 1185 ISO-6b — refuse an unknown OPENWOP_PG_RLS value (or one the tenant
  // switch contradicts) before anything connects: a typed boot error, never a
  // silent fallback to a weaker mode than the operator asked for.
  // ADR 1185 group 2, step two — the same for OPENWOP_PG_RLS_GROUPS whenever the
  // layer is on: a bad list would otherwise fail every reconcile, group 1 included.
  if (readPgRlsMode() !== 'off') readRlsShadowGroups();
  // ADR 1185 correction 2026-12-03 — under `rehearse` / `enforce` the targeted
  // tables are bound from the first statement: every storage method that
  // touches one sends its scope with each statement it issues.
  if (rlsModeBinds(effectivePgRlsMode())) addRlsBoundTables(targetShadowTables().tables);
  const pool = new Pool({
    max: poolMax,
    idleTimeoutMillis: 30_000,
    // #6133 — TCP keepalive. The pub/sub LISTEN connection is a checked-out client
    // that can sit idle for hours, which is what a connector or NAT idle cut kills.
    // Keepalive prevents most cuts; the listener's self-ping catches the rest.
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    // Bound how long we wait to acquire a connection and how long a single
    // statement may run, so a stuck query can't hold a pool slot forever
    // (DATA-1). Both overridable through the caller's opts.
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000,
    // statement_timeout bounds a single statement; a multi-statement
    // transaction that stalls between statements could still pin a slot beyond
    // the per-statement budget. idle_in_transaction_session_timeout bounds that
    // idle gap (DATA-2) — server-side, widely supported (PG ≥ 9.6). Tunable via
    // OPENWOP_PG_IDLE_IN_TXN_TIMEOUT_MS for deploys whose batch transactions
    // legitimately idle longer (0 disables); still overridable through opts.
    idle_in_transaction_session_timeout:
      Number(process.env.OPENWOP_PG_IDLE_IN_TXN_TIMEOUT_MS ?? 60_000),
    ...opts,
  });

  // ADR 1189 (ISO-5) — count every autocommit `pool.query` by tenant scope, and
  // the untenanted ones by call site, so ISO-7 can see what ISO-5c still has to
  // wrap (Data Health, `tenant-context`). Counting only: the statement, its
  // parameters and its result are untouched, and no round trip is added. The
  // call-site name (a one-frame stack capture) is taken only for an untenanted
  // statement. Transactions are counted in `beginTenantTx` instead.
  //
  // ADR 1185 ISO-6a — the same pass-through hands the result promise to the
  // result-row tenant shadow when `OPENWOP_TENANT_SHADOW=log`. Off, that is one
  // cached boolean read. The caller gets the same promise either way; the scope
  // is resolved here, synchronously, in the caller's async context.
  const boundQuery = pool.query.bind(pool);
  /**
   * ADR 1185 correction 2026-12-03 — one autocommit statement of a bound storage
   * method, sent with the method's scope: `BEGIN` (the host marker rides it),
   * the tenant setting, the statement, `COMMIT`. That is ADR 1185 D1 as
   * measured (three more round trips with a tenant, two with a host job), paid
   * only by an install that turned rehearsal or enforcement on, and only for
   * methods on the tables it named.
   */
  async function runBoundStatement(bound: { method: string; declared: { tenantId?: string; hostJob?: string } }, args: unknown[]): Promise<unknown> {
    const client = await pool.connect();
    let destroy = false;
    try {
      await beginTenantTx(client, `stmt:${bound.method}`, bound.declared);
      const out: unknown = await Reflect.apply(client.query, client, args);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      // A client whose ROLLBACK failed may still hold the settings: never back to the pool.
      try { await client.query('ROLLBACK'); } catch { destroy = true; }
      throw err;
    } finally {
      client.release(destroy ? true : undefined);
    }
  }
  function countedQuery(...args: unknown[]): unknown {
    const bound = boundStatementScope();
    if (bound) return runBoundStatement(bound, args);
    noteAutocommitStatement(() => callSiteBelow(countedQuery));
    const out: unknown = Reflect.apply(boundQuery, undefined, args);
    if (tenantRowShadowOn()) watchPgResult(out, resolveTxScope({}, { countMismatch: false }), args[0]);
    return out;
  }
  Object.defineProperty(pool, 'query', { value: countedQuery, writable: true, configurable: true, enumerable: false });
  // ADR 1223 — the kv write statements run on the pool (autocommit, through the
  // counted query above) or on a transaction's client (`kvFenced`).
  const poolKvQuery: PgKvQuery = pool;
  // ADR 1185 ISO-6a — a released client's transaction is over: drop its shadow
  // stamp (COMMIT / ROLLBACK already does; this covers a client released without one).
  pool.on('release', (_err: Error | undefined, client: object) => { clearTxClientStamp(client); });
  // ADR 1185 ISO-6b — the database shadow's RAISE WARNING reaches the client as a
  // notice. Count it for Data Health (rls-shadow, database layer), attributed to
  // the site beginTenantTx stamped on this client. Any other notice is ignored.
  pool.on('connect', (client) => {
    client.on('notice', (notice: { message?: string }) => { noteDbShadowNotice(notice.message, txSiteOf(client)); });
  });

  // ADR 1186 D6 — this instance's cached analytics-outbox pending count.
  const outboxBudget = new AnalyticsOutboxBudget();

  // A pooled client can emit 'error' asynchronously while idle (server-side
  // termination, network reset). node-pg re-raises this on the Pool, and an
  // UNHANDLED 'error' here crashes the Node process — the classic pg footgun.
  // Log and swallow: the pool evicts the broken client and hands out a fresh
  // one on the next acquire (DATA-1). The LISTEN client has its own handler.
  pool.on('error', (err) => {
    log.error('pg_pool_idle_client_error', { error: err instanceof Error ? err.message : String(err) });
  });

  // Surface the effective pool max at startup — the connection-budget knob
  // (`poolMax × maxInstances` vs Cloud SQL max_connections) is the first thing to
  // check when runs stall on `Connection terminated due to connection timeout`.
  log.info('pg_pool_configured', { poolMax });

  // Record when callers QUEUE for a connection (EVID-3): a slow request on an
  // idle host is waiting on this pool or on the event loop, and neither was
  // logged. Quiet unless a caller actually waited.
  const poolPressure = startPoolPressureProbe(pool, poolMax);

  // Run migrations once at boot. Single dedicated client; avoid
  // holding a pool slot for the duration of DDL.
  // ADR 1163 — serialised across instances by a session advisory lock: a second
  // instance booting at the same time waits, then finds the version current.
  // ADR 1185 correction 2026-12-03 — tables that carry the ENFORCING policy from
  // an earlier boot are bound before anything reads them, whatever this boot's
  // env says (only OPENWOP_PG_RLS_ESCAPE=1 ever removes the policy; until then
  // an unbound statement on such a table would read as an empty table).
  // Review HIGH-3: a catalog that cannot be read FAILS the boot (only a missing
  // row-level security catalog reads as "nothing enforced").
  const rlsCatalog = await readEnforcedCatalog({ query: (sql, params) => boundQuery(sql, params) });
  const enforcedAtBoot = rlsCatalog.tables;
  if (enforcedAtBoot.length > 0) addRlsBoundTables(enforcedAtBoot, enforcedAtBoot);
  // False when this boot stopped below the step that adds `webhooks.created_by` (a
  // contract before it was not granted): registration then works without the creator.
  let webhookCreatorColumn = false;
  const migrationClient = await pool.connect();
  // FORCE applies the policy to the owner too (ADR 1185 D4), so a migration that
  // reads or backfills an enforced table would see no rows and report success.
  // Review HIGH-3: the migration client carries the host marker for its SESSION
  // on EVERY boot (another instance may enforce a table while this one migrates),
  // and it is ALWAYS destroyed afterwards, never returned to the pool. The marker
  // is the one session-level setting the ratchet allows
  // (adr1185-tenant-bypass-ratchet). A database that refuses the setting can
  // only run unmarked when nothing is enforced; with a table enforced it fails
  // the boot rather than migrate blind.
  try {
    try {
      await migrationClient.query(`SELECT set_config('app.tenant_bypass', 'on', false), set_config('app.tenant_job', 'migration', false)`);
    } catch (err) {
      if (enforcedAtBoot.length > 0) throw err;
      log.warn('pg_migration_marker_refused', { error: err instanceof Error ? err.message.slice(0, 300) : String(err), note: 'no table is enforced; migrating without the host marker' });
    }
    const migrationStarted = Date.now();
    // ADR 1169 F6 (decision 2026-12-20) — contracts run only when this revision
    // was granted them; deploy.sh stamps the grant from the migration guard.
    const contractGrant = parseContractGrant(process.env.OPENWOP_PG_CONTRACT_GRANT);
    if (contractGrant.invalid !== undefined) {
      log.warn('pg_contract_grant_invalid', { value: contractGrant.invalid.slice(0, 80), note: 'OPENWOP_PG_CONTRACT_GRANT is not a number or "all"; no contract migration will run' });
    }
    const result = await applyMigrationsLocked(migrationClient, {
      onWait: () => log.info('pg_schema_migration_waiting', { note: 'another instance holds the migration lock' }),
      onUnavailable: (reason) => log.warn('pg_migration_lock_unavailable', { reason, note: 'this database has no advisory locks; migrating unlocked' }),
      contractGrant: contractGrant.grant,
    });
    // ADR 1374: "has the step run", not "is the version past it" — a skipped step
    // can sit below the recorded version.
    webhookCreatorColumn = stepApplied(result, WEBHOOK_CREATOR_VERSION);
    log.info('pg_schema_migration_done', { from: result.from, to: result.to, applied: result.applied.length, pending: result.pending.map((p) => p.version).join(','), ms: Date.now() - migrationStarted });
    for (const p of result.pending) {
      if (p.reason === 'contract-not-granted') {
        log.info('pg_schema_contract_deferred', { version: p.version, expands: p.expands, at: result.to, grant: String(contractGrant.grant), note: 'contract not granted to this revision; skipped, later steps still ran (ADR 1374). The next deploy grants it once its expand has been live and healthy for the contract window.' });
      } else {
        log.info('pg_schema_step_deferred', { version: p.version, reason: p.reason, waitsFor: p.waitsFor.join(','), at: result.to, note: p.reason === 'after-pending' ? 'this step declares it runs after a step that has not run; it runs on the boot after that one does (ADR 1374)' : 'recorded as not run, and this binary has no migration for it (an older binary); left recorded' });
      }
    }
  } finally {
    // A session that carried the host marker is never reused.
    migrationClient.release(true);
  }

  // ADR 1189 review — probe the tenant setting once, after migrations, on a pool
  // client: `BEGIN; SELECT set_config('app.tenant_id', 'probe', true); ROLLBACK`.
  // A database that refuses it would abort every transaction below; instead the
  // feature latches off for this process (as OPENWOP_DB_TENANT_CONTEXT=off does)
  // and Data Health shows `latched-off`. Logged once; never fails the boot.
  await probeTenantTxContext(pool, (error) => {
    log.warn('pg_tenant_context_latched_off', { error, note: 'set_config refused at boot; transactions will not carry app.tenant_id on this instance' });
  }, (error, attempt, retryInMs) => {
    // TXC-2 — a connect/BEGIN failure is transient: off for now, re-probed later.
    log.warn('pg_tenant_context_probe_deferred', { error, attempt, retryInMs, note: 'could not reach the database to probe set_config; transactions carry no app.tenant_id until a re-probe succeeds' });
  });

  // ADR 1185 ISO-6b — bring the group-1 shadow policies to what OPENWOP_PG_RLS
  // asks (default off: on a fresh install one catalog read, no DDL). NOT awaited:
  // every table change is bounded by a 2 s lock_timeout, a busy table is retried
  // in the background, and boot never waits on any of it.
  // ADR 1185 correction 2026-12-03 — `enforce` moves a table only past its gate
  // (the build's coverage lists and this install's rehearsal census).
  // Review HIGH-2 and condition (b) — the enforcement announcements, the
  // catalog refresh and the ambient-marker probe are set up below, once the
  // pub/sub listener exists; the reconcile starts there.

  // ── cross-instance pub/sub via LISTEN/NOTIFY ──
  // One physical channel (`openwop_host_ext`) multiplexes all logical channels;
  // the payload is `{ c: logicalChannel, p: payload }`. A dedicated connection
  // (held out of the pool) LISTENs and fans notifications to the handlers. It
  // recovers on 'error' AND on a clean 'end', and a periodic self-ping recycles a
  // connection that has gone silent (#6133, pubsubListener.ts).
  const PUBSUB_CHANNEL = 'openwop_host_ext';
  const pubsub = createPubSubListener({
    connect: () => pool.connect(),
    notify: async (channel, payload) => { await pool.query(`SELECT pg_notify($1, $2)`, [channel, payload]); },
    physicalChannel: PUBSUB_CHANNEL,
    log,
    // Overridable for the Postgres-live test of a half-open connection; defaults 60 s / 10 s.
    ...(Number(process.env.OPENWOP_PUBSUB_PING_INTERVAL_MS) > 0 ? { pingIntervalMs: Number(process.env.OPENWOP_PUBSUB_PING_INTERVAL_MS) } : {}),
    ...(Number(process.env.OPENWOP_PUBSUB_PING_TIMEOUT_MS) > 0 ? { pingTimeoutMs: Number(process.env.OPENWOP_PUBSUB_PING_TIMEOUT_MS) } : {}),
  });

  // ── ADR 1185 correction 2026-12-03, review HIGH-2 — one cluster-wide view of
  // what is enforced. An instance learns that a table became enforced (or was
  // rolled back) in three ways: its own reconcile, an announcement on the
  // pub/sub channel from the instance that changed it (sent BEFORE the DDL, so
  // it binds first), and a catalog re-read at most every 60 s, off the request
  // path. The re-read is the one that may NARROW the set; an announcement only
  // adds, and is honoured for `RLS_ANNOUNCE_GRACE_MS` even if a re-read lands
  // between the announcement and the DDL.
  const RLS_CHANNEL = 'rls-enforce';
  const RLS_REFRESH_MS = 60_000;
  const RLS_ANNOUNCE_GRACE_MS = 120_000;
  const announceWaitMs = Math.max(0, Number(process.env.OPENWOP_PG_RLS_ANNOUNCE_WAIT_MS ?? 5_000) || 0);
  const announced = new Map<string, number>();
  const applyDbEnforced = (tables: readonly string[]): void => {
    const now = Date.now();
    for (const [t, at] of announced) if (now - at > RLS_ANNOUNCE_GRACE_MS) announced.delete(t);
    const enforced = [...new Set([...tables, ...announced.keys()])].sort();
    const envBind = rlsModeBinds(effectivePgRlsMode()) ? targetShadowTables().tables : [];
    setRlsRuntimeTables({ bind: [...new Set([...envBind, ...enforced])], enforced });
  };
  const onRlsMessage = (payload: string): void => {
    try {
      const msg: unknown = JSON.parse(payload);
      if (typeof msg !== 'object' || msg === null) return;
      const raw: unknown = Reflect.get(msg, 'tables');
      const tables = Array.isArray(raw) ? raw.filter((t): t is string => typeof t === 'string' && rlsShadowManagedTables().includes(t)) : [];
      const kind: unknown = Reflect.get(msg, 'k');
      if (kind === 'intent') {
        const now = Date.now();
        for (const t of tables) announced.set(t, now);
        addRlsBoundTables(tables, tables);
        log.info('pg_rls_enforce_announced', { tables, note: 'another instance is about to enforce these tables; bound here first' });
      } else if (kind === 'state') {
        // Add-only: a `state` message may be stale or reordered behind a newer
        // change, so it never narrows what this instance binds and refuses. Only
        // this instance's own catalog read (the 60 s refresh) may narrow it.
        if (tables.length > 0) addRlsBoundTables(tables, tables);
      }
    } catch { /* not ours */ }
  };
  let rlsUnsubscribe: (() => Promise<void>) | null = null;
  let rlsRefreshTimer: ReturnType<typeof setInterval> | null = null;
  /** Architect condition (b): `app.tenant_bypass` on a brand-new autocommit connection. */
  const freshAmbientMarker = async (): Promise<string> => {
    // Outside the pool, so it gets the pool's bounds itself: a hung connect or
    // statement must not hold a reconcile pass or a Data Health read forever.
    const fresh = new Client({ connectionTimeoutMillis: 10_000, statement_timeout: 30_000, ...opts });
    await fresh.connect();
    try {
      return await readAmbientMarker((sql, params) => fresh.query(sql, params));
    } finally {
      await fresh.end().catch(() => undefined);
    }
  };
  const postureAmbientMarker = cachedFor(AMBIENT_MARKER_CACHE_MS, freshAmbientMarker);
  if (rlsCatalog.applicable) {
    try {
      const marker = await freshAmbientMarker();
      if (marker !== '') log.warn('pg_rls_marker_ambient', { value: marker.slice(0, 20), note: 'a new session already carries app.tenant_bypass (a database, role or DSN/PGOPTIONS default): every statement without a tenant sees every row, and no table can be enforced (ADR 1185 condition b)' });
    } catch (err) {
      log.warn('pg_rls_marker_probe_failed', { error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
    }
    try {
      rlsUnsubscribe = await pubsub.subscribe(RLS_CHANNEL, onRlsMessage);
    } catch (err) {
      log.warn('pg_rls_subscribe_failed', { error: err instanceof Error ? err.message.slice(0, 300) : String(err), note: 'this instance learns of enforcement from its catalog re-read only (every 60 s)' });
    }
    rlsRefreshTimer = setInterval(() => {
      void readEnforcedCatalog({ query: (sql, params) => boundQuery(sql, params) }).then((r) => {
        if (r.applicable) applyDbEnforced(r.tables);
      }, (err: unknown) => {
        // Unreadable: keep what is bound and refused (only a successful read narrows it).
        log.warn('pg_rls_catalog_refresh_failed', { error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
      });
    }, RLS_REFRESH_MS);
    rlsRefreshTimer.unref?.();
  }
  const publishRls = async (msg: { k: 'intent' | 'state'; tables: string[] }): Promise<void> => {
    await pool.query(`SELECT pg_notify($1, $2)`, [PUBSUB_CHANNEL, JSON.stringify({ c: RLS_CHANNEL, p: JSON.stringify(msg) })]);
  };
  // ADR 1222 D3 — run-child foreign keys, `NOT VALID`, by a reconciler boot does
  // not await (a held lock leaves a table `pending` and retries every 3 minutes).
  // An unknown OPENWOP_PG_RUN_CHILD_FK refuses the boot here, before any DDL.
  readRunChildFkMode(process.env);
  const runChildFks = createRunChildFkReconciler(pool, process.env);
  void runChildFks.start();
  void startRlsShadowReconcile(pool, process.env, {
    enforceGate: enforceGateFromCensus(process.env, { ambientMarker: freshAmbientMarker }),
    announce: async (tables) => {
      await publishRls({ k: 'intent', tables });
      if (announceWaitMs > 0) await new Promise((resolve) => setTimeout(resolve, announceWaitMs));
    },
    enforcedChanged: (enforced) => {
      void publishRls({ k: 'state', tables: enforced }).catch((err: unknown) => {
        log.warn('pg_rls_enforce_publish_failed', { error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
      });
    },
  });

  const INSERT_RUN_SQL = `INSERT INTO runs (
          run_id, workflow_id, tenant_id, scope_id, status,
          inputs, metadata, configurable, callback_url,
          idempotency_key, parent_run_id, parent_seq, fork_mode,
          created_at, updated_at, completed_at, error_code, error_message,
          current_node_id, scheduler_snapshot, event_log_schema_version
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21
        )`;

  const insertRunParams = (run: RunRecord): unknown[] => [
    run.runId, run.workflowId, run.tenantId, run.scopeId ?? null, run.status,
    // ADR 0549 review — every one of these is a JSONB column, and
    // `inputs` is typed `unknown` and arrives VERBATIM from the
    // `POST /v1/runs` request body. A client sending a top-level array
    // (`"inputs": [1,2,3]`) made run creation fail outright on Postgres,
    // the production adapter. See `jsonbParam` for the mechanism.
    jsonbParam(run.inputs),
    jsonbParam(run.metadata ?? {}),
    jsonbParam(run.configurable ?? {}),
    run.callbackUrl ?? null,
    run.idempotencyKey ?? null,
    run.parentRunId ?? null,
    run.parentSeq ?? null,
    run.forkMode ?? null,
    run.createdAt, run.updatedAt, run.completedAt ?? null,
    run.error?.code ?? null, run.error?.message ?? null,
    run.currentNodeId ?? null,
    run.schedulerSnapshot ?? null,
    // v2 charter P4-C — the era key (schema mig 41). Mirrors the sqlite adapter:
    // NULL is the v1 era, and the storage seat is the only thing that ever puts
    // a non-NULL here.
    run.eventLogSchemaVersion ?? null,
  ];

  const INSERT_DISPATCH_OUTBOX_SQL = `INSERT INTO dispatch_outbox (
          run_id, tenant_id, workflow_id, status, attempts,
          next_attempt_at, claimed_by, claim_expires_at, last_error,
          created_at, updated_at
        ) VALUES ($1,$2,$3,'pending',0,$4,NULL,NULL,NULL,$5,$5)`;

  // ADR 0987 Q3 — the admitted forms of the two inserts above, for the single
  // statement that follows the admission lock. Same columns, same parameter
  // order ($1..$21 from `insertRunParams`), plus `admission_key`; the run row is
  // written only when the CTE `held` counts fewer holding runs than the cap
  // (`$k+3`), and the outbox row only when that run row was written.
  const INSERT_ADMITTED_RUN_SQL = (k: number): string => `INSERT INTO runs (
          run_id, workflow_id, tenant_id, scope_id, status,
          inputs, metadata, configurable, callback_url,
          idempotency_key, parent_run_id, parent_seq, fork_mode,
          created_at, updated_at, completed_at, error_code, error_message,
          current_node_id, scheduler_snapshot, event_log_schema_version,
          admission_key
        ) SELECT ${Array.from({ length: k }, (_, i) => `$${i + 1}`).join(',')}, $${k + 1}
            FROM held WHERE held.n < $${k + 3}
        RETURNING run_id, tenant_id, workflow_id`;
  // The outbox stamps are TEXT where `runs.created_at` is TIMESTAMPTZ, so they take
  // their own parameter (`$p+1`, the same ISO string the separate insert passes)
  // rather than the run row's value, which would render in Postgres's format.
  const INSERT_DISPATCH_OUTBOX_FROM_ADMITTED_SQL = (p: number): string => `INSERT INTO dispatch_outbox (
          run_id, tenant_id, workflow_id, status, attempts,
          next_attempt_at, claimed_by, claim_expires_at, last_error,
          created_at, updated_at
        ) SELECT run_id, tenant_id, workflow_id, 'pending', 0, $${p}, NULL, NULL, NULL, $${p + 1}, $${p + 1}
            FROM admitted RETURNING 1`;

  // ADR 0549 P1 compare-and-set commit; ONE text so `insertRun`'s in-transaction
  // commit (H56) and `completeIdempotentResponse` cannot drift apart.
  // `$2` is the claim's `claimedAs` (ADR 1194 I1): the namespace the claimed row
  // lives in, which in I1 is the legacy `/v1` spelling for a new row.
  const COMPLETE_IDEMPOTENT_RESPONSE_SQL = `UPDATE idempotent_response
            SET state = 'completed', response_status = $4, response_body = $5,
                run_id = $6, updated_at = $7::timestamptz
          WHERE tenant_id = $1 AND endpoint_id = $2 AND idempotency_key = $3
            AND state <> 'completed' AND claim_token = $8`;

  const impl: Storage = {
    async insertRun(run, opts) {
      if (!opts?.dispatchOutbox && !opts?.idempotencyCommit && !opts?.admission) {
        await pool.query(INSERT_RUN_SQL, insertRunParams(run));
        return;
      }
      // ADR 0551 P1 — the run and its dispatch intent commit TOGETHER. A
      // pooled `pool.query` pair would be two autocommitted statements with a
      // crash window between them, which is precisely the window the outbox
      // exists to close, so this takes a dedicated connection and one
      // BEGIN/COMMIT.
      // ADR 0549 H56 — the HTTP idempotency commit rides in the SAME
      // BEGIN/COMMIT (`InsertRunOptions.idempotencyCommit`). Its UPDATE is the
      // compare-and-set from `completeIdempotentResponse`; zero rows means the
      // claim was reclaimed while this holder ran, and the ROLLBACK below takes
      // the run + outbox rows with it. Must match the SQLite adapter exactly.
      const client = await pool.connect();
      try {
        await beginTenantTx(client, 'insertRun', { tenantId: run.tenantId });
        // ADR 0549 H56 — the idempotency compare-and-set does not depend on the
        // admission count, so it runs BEFORE the admission lock below (ADR 0987
        // Q3): every statement between the lock and COMMIT is time another
        // creator on the same key spends queued. A rejected commit throws here
        // and the ROLLBACK takes nothing with it; a later admission refusal rolls
        // this UPDATE back, exactly as before.
        if (opts.idempotencyCommit) {
          const c = opts.idempotencyCommit;
          const res = await client.query(COMPLETE_IDEMPOTENT_RESPONSE_SQL, [
            c.tenantId, c.endpoint, c.key, c.responseStatus, c.responseBody,
            run.runId, c.updatedAt, c.claimToken,
          ]);
          if ((res.rowCount ?? 0) === 0) throw new IdempotentCommitRejectedError(c.key);
        }
        // ADR 0987 D2 — admission is counted from run state inside this
        // transaction. Partition 3 of the advisory-lock space (1: event sequence,
        // 2: chat sessions) serializes admissions for one scope across every
        // instance; two creators on one key cannot both read "4 of 5" and both
        // insert. The lock is released by COMMIT or ROLLBACK.
        //
        // ADR 0987 Q3 — the lock is held until COMMIT, so the section after it is
        // ONE statement: the count, the run insert (stamping `admission_key`) and
        // the outbox row, as data-modifying CTEs. The count MUST stay a separate
        // statement from the lock: a READ COMMITTED statement takes its snapshot
        // when it starts, so a count in the lock statement itself would be read
        // before the previous holder's commit became visible.
        if (opts.admission) {
          const a = opts.admission;
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1), 3)', [a.key]);
          const params = insertRunParams(run);
          const k = params.length;
          params.push(a.key, [...ADMISSION_HOLDING_STATUSES], a.cap);
          let outboxCte = '';
          if (opts.dispatchOutbox) {
            params.push(opts.dispatchOutbox.nextAttemptAt, run.createdAt);
            outboxCte = `, outbox AS (${INSERT_DISPATCH_OUTBOX_FROM_ADMITTED_SQL(k + 4)})`;
          }
          const res = await client.query<{ n: string; inserted: number }>(
            `WITH held AS (SELECT count(*) AS n FROM runs WHERE admission_key = $${k + 1} AND status = ANY($${k + 2}::text[])),
                  admitted AS (${INSERT_ADMITTED_RUN_SQL(k)})${outboxCte}
             SELECT held.n::text AS n, (SELECT count(*) FROM admitted)::int AS inserted FROM held`,
            params,
          );
          const row = res.rows[0];
          if (!row || row.inserted !== 1) throw new AdmissionRefusedError(a.cap, Number(row?.n ?? 0));
          await client.query('COMMIT');
          return;
        }
        await client.query(INSERT_RUN_SQL, insertRunParams(run));
        if (opts.dispatchOutbox) {
          await client.query(INSERT_DISPATCH_OUTBOX_SQL, [
            run.runId, run.tenantId, run.workflowId,
            opts.dispatchOutbox.nextAttemptAt, run.createdAt,
          ]);
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => { /* connection already broken */ });
        throw err;
      } finally {
        client.release();
      }
    },

    async getRun(runId) {
      const { rows } = await pool.query<Row>(`SELECT * FROM runs WHERE run_id = $1`, [runId]);
      return rows[0] ? rowToRun(rows[0]) : null;
    },

    async getRunsByIds(runIds) {
      if (runIds.length === 0) return [];
      const { rows } = await pool.query<Row>(`SELECT * FROM runs WHERE run_id = ANY($1::text[])`, [[...new Set(runIds)]]);
      return rows.map(rowToRun);
    },

    async updateRun(runId, rawPatch) {
      const patch = withRemovalStamp(rawPatch);
      const existing = await impl.getRun(runId);
      if (!existing) return;
      const merged: RunRecord = { ...existing, ...patch, updatedAt: new Date().toISOString() };
      // COLUMN-SCOPED write: only the fields present in `patch` (plus
      // updated_at) are SET — see the sqlite adapter for the race this closes
      // (concurrent disjoint-field writers clobbering each other's columns).
      const has = (k: keyof RunRecord): boolean => Object.prototype.hasOwnProperty.call(patch, k);
      const sets: string[] = [];
      const values: unknown[] = [];
      const add = (column: string, value: unknown): void => {
        values.push(value);
        sets.push(`${column} = $${values.length}`);
      };
      add('updated_at', merged.updatedAt);
      if (has('status')) add('status', merged.status);
      if (has('removalAt')) add('removal_at', merged.removalAt ?? null);
      // CC-SEARCH-1b — serialized through the sanitiser (a raw object let node-pg
      // stringify it with no replacer, so a lone surrogate failed the UPDATE).
      if (has('inputs')) add('inputs', jsonbParam(merged.inputs ?? null));
      if (has('metadata')) add('metadata', jsonbParam(merged.metadata ?? {}));
      if (has('configurable')) add('configurable', jsonbParam(merged.configurable ?? {}));
      if (has('callbackUrl')) add('callback_url', merged.callbackUrl ?? null);
      if (has('completedAt')) add('completed_at', merged.completedAt ?? null);
      if (has('error')) {
        add('error_code', merged.error?.code ?? null);
        add('error_message', merged.error?.message ?? null);
      }
      if (has('currentNodeId')) add('current_node_id', merged.currentNodeId ?? null);
      if (has('schedulerSnapshot')) add('scheduler_snapshot', merged.schedulerSnapshot ?? null);
      values.push(runId);
      await pool.query(`UPDATE runs SET ${sets.join(', ')} WHERE run_id = $${values.length}`, values);
    },

    async mergeRunMetadata(runId, patch, opts) {
      // ONE atomic statement — no read-modify-write window (grade-code H2).
      // `ifAbsentKey` folds the never-overwrite check into the same statement.
      // RFC 7396 semantics to match sqlite's json_patch: a `null` value
      // DELETES the key. Returns wrote (ADR 0482 C1 — the fold ticket).
      const removals = Object.keys(patch).filter((k) => patch[k] === null);
      const sets = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== null));
      const res = await pool.query(
        `UPDATE runs
           SET metadata = (COALESCE(metadata, '{}'::jsonb) || $2::jsonb) - $5::text[],
               updated_at = $3
         WHERE run_id = $1
           AND ($4::text IS NULL OR NOT (COALESCE(metadata, '{}'::jsonb) ? $4::text))`,
        [runId, jsonbStringify(sets), new Date().toISOString(), opts?.ifAbsentKey ?? null, removals],
      );
      return (res.rowCount ?? 0) > 0;
    },

    async isRunMetadataFlagSet(runId, key) {
      const { rows } = await pool.query<Row>(
        `SELECT 1 AS hit FROM runs WHERE run_id = $1 AND metadata @> $2::jsonb`,
        [runId, jsonbStringify({ [key]: true })],
      );
      return rows.length > 0;
    },

    async listRuns({ tenantId, workflowId, status, limit = 100, before }) {
      const { rows } = await pool.query<Row>(
        `SELECT * FROM runs
         WHERE ($1::text IS NULL OR tenant_id = $1)
           AND ($2::text IS NULL OR status = $2)
           AND ($4::text IS NULL OR workflow_id = $4)
           AND ($5::timestamptz IS NULL
                OR created_at < $5::timestamptz
                OR (created_at = $5::timestamptz AND run_id < $6))
         ORDER BY created_at DESC, run_id DESC
         LIMIT $3`,
        [tenantId ?? null, status ?? null, limit, workflowId ?? null, before?.createdAt ?? null, before?.runId ?? null],
      );
      return rows.map(rowToRun);
    },

    async listRunsCompletedBetween({ fromIso, toIso, limit, before }) {
      // ADR 1226 P5a — `idx_runs_completed` (completed_at, run_id), walked backwards.
      const { rows } = await pool.query<Row>(
        `SELECT * FROM runs
         WHERE completed_at >= $1::timestamptz AND completed_at < $2::timestamptz
           AND ($4::timestamptz IS NULL
                OR completed_at < $4::timestamptz
                OR (completed_at = $4::timestamptz AND run_id < $5))
         ORDER BY completed_at DESC, run_id DESC
         LIMIT $3`,
        [fromIso, toIso, limit, before?.completedAt ?? null, before?.runId ?? null],
      );
      return rows.map(rowToRun);
    },

    async listRunSummaries({ tenantId, owner, scanCap, limit }) {
      // #4531 — inner LIMIT on the tenant index FIRST, the owner predicate outside it.
      const { rows } = await pool.query<{
        run_id: string; workflow_id: string; status: string; created_at: Date; completed_at: Date | null;
        md_owner: unknown; md_anon: string | null; md_kind: string | null; md_acting: string | null;
      }>(
        `SELECT run_id, workflow_id, status, created_at, completed_at, md_owner, md_anon, md_kind, md_acting FROM (
           SELECT run_id, workflow_id, status, created_at, completed_at,
                  metadata->'owner' AS md_owner, metadata->>'anonPrincipal' AS md_anon,
                  metadata->>'principalKind' AS md_kind, metadata->>'actingUserId' AS md_acting
             FROM runs WHERE tenant_id = $1
            ORDER BY created_at DESC, run_id DESC
            LIMIT $2
         ) scan
         WHERE $3::text IS NULL
            OR md_owner->>'principal' = $3
            OR md_anon = $3
            OR md_acting = $4
         ORDER BY created_at DESC, run_id DESC
         LIMIT $5`,
        [tenantId, scanCap, owner?.principal ?? null, owner?.subject ?? null, limit],
      );
      const { rows: more } = await pool.query(
        `SELECT 1 FROM runs WHERE tenant_id = $1 ORDER BY created_at DESC, run_id DESC LIMIT 1 OFFSET $2`,
        [tenantId, scanCap],
      );
      return {
        runs: rows.map((r) => ({
          runId: r.run_id, workflowId: r.workflow_id, status: r.status, tenantId,
          createdAt: (r.created_at instanceof Date ? r.created_at : new Date(r.created_at)).toISOString(),
          ...(r.completed_at ? { completedAt: (r.completed_at instanceof Date ? r.completed_at : new Date(r.completed_at)).toISOString() } : {}),
          metadata: {
            ...(r.md_owner != null ? { owner: r.md_owner } : {}),
            ...(r.md_anon != null ? { anonPrincipal: r.md_anon } : {}),
            ...(r.md_kind != null ? { principalKind: r.md_kind } : {}),
            ...(r.md_acting != null ? { actingUserId: r.md_acting } : {}),
          },
        })),
        scanExhausted: more.length > 0,
      };
    },

    async listRunsByParent(parentRunId) {
      const { rows } = await pool.query<Row>(
        `SELECT * FROM runs WHERE parent_run_id = $1 ORDER BY created_at ASC`,
        [parentRunId],
      );
      return rows.map(rowToRun);
    },

    async hasRunForWorkflow(workflowId, filter) {
      const { rows } = filter?.status
        ? await pool.query<{ one: number }>(
            `SELECT 1 AS one FROM runs WHERE workflow_id = $1 AND status = $2 LIMIT 1`,
            [workflowId, filter.status],
          )
        : await pool.query<{ one: number }>(
            `SELECT 1 AS one FROM runs WHERE workflow_id = $1 LIMIT 1`,
            [workflowId],
          );
      return rows.length > 0;
    },

    async countActiveRunsByNode({ tenantId, workflowId, readKeys, cap: wanted }) {
      const cap = Math.max(1, Math.min(ACTIVE_RUN_GROUPS_CAP, wanted ?? ACTIVE_RUN_GROUPS_CAP));
      // ADR 1254 §4.1 — ONE GROUP BY over the workflow's non-terminal runs. `read_meta`
      // projects exactly `readKeys` (the keys the run-read decision reads) so the
      // route decides access per group, never per run. Cap + 1 tells truncation.
      const { rows } = await pool.query<{ revision: string | null; node_id: string | null; status: string; read_meta: Record<string, unknown> | null; n: number }>(
        `SELECT metadata->>'definitionRevision' AS revision,
                current_node_id AS node_id,
                status,
                COALESCE((SELECT jsonb_object_agg(k, metadata->k) FROM unnest($3::text[]) AS k WHERE metadata ? k), '{}'::jsonb) AS read_meta,
                COUNT(*)::int AS n
           FROM runs
          WHERE tenant_id = $1 AND workflow_id = $2 AND NOT (status = ANY($4::text[]))
          GROUP BY 1, 2, 3, 4
          LIMIT $5`,
        [tenantId, workflowId, [...readKeys], [...RUN_FINAL_STATUSES], cap + 1],
      );
      return {
        groups: rows.slice(0, cap).map((r) => ({
          revision: r.revision, nodeId: r.node_id, status: r.status, readMeta: r.read_meta ?? {}, count: Number(r.n),
        })),
        truncated: rows.length > cap,
      };
    },

    async listRunsPastRemoval(now, limit) {
      const { rows } = await pool.query<Row>(
        `SELECT * FROM runs WHERE removal_at IS NOT NULL AND removal_at < $1 ORDER BY removal_at ASC LIMIT $2`,
        [now, limit],
      );
      return rows.map(rowToRun);
    },

    async clearRunRemoval(runId) {
      await pool.query(`UPDATE runs SET removal_at = NULL WHERE run_id = $1`, [runId]);
    },

    async listRunIdsWithLiveDependents(runIds) {
      // ADR 1172 correction — a live fork's source must outlive the fork.
      // Served by runs_parent_run_id_idx; one query per sweep batch.
      if (runIds.length === 0) return new Set<string>();
      const { rows } = await pool.query<{ parent_run_id: string }>(
        `SELECT DISTINCT parent_run_id FROM runs WHERE parent_run_id = ANY($1::text[]) AND NOT (status = ANY($2::text[]))`,
        [[...runIds], [...TERMINAL_RUN_STATUSES]],
      );
      return new Set(rows.map((r) => r.parent_run_id));
    },

    async listTenantActivity(tenantPrefix, limit) {
      // ADR 0372 — activity evidence per tenant. `metadata->>'schedule' IS
      // NULL` = a human/API-initiated run (the scheduler stamps every run it
      // fires; scheduleDaemon.ts spreads the block LAST so it can't be
      // spoofed away). Prefix matched on an escaped LIKE (tenant ids are
      // host-minted, but never trust a prefix into LIKE unescaped).
      const esc = tenantPrefix.replace(/[\\%_]/g, (m) => `\\${m}`);
      const { rows } = await pool.query<{ tenant_id: string; first_run_at: string | null; last_human_run_at: string | null; last_chat_at: string | null }>(
        `SELECT r.tenant_id,
                -- TDW-8: rendered as UTC ISO, never ::text. The ::text form is
                -- 'YYYY-MM-DD hh:mm:ss+00' in the SESSION time zone, and its
                -- space sorts below the 'T' of an ISO cutoff, so a same-day
                -- run compared as older than a teardown it came after.
                to_char(min(r.created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS first_run_at,
                to_char(max(CASE WHEN r.metadata->>'schedule' IS NULL THEN r.created_at END) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_human_run_at,
                (SELECT to_char(max(c.updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM chat_sessions c WHERE c.tenant_id = r.tenant_id) AS last_chat_at
         FROM runs r
         WHERE r.tenant_id LIKE $1
         GROUP BY r.tenant_id
         ORDER BY r.tenant_id
         LIMIT $2`,
        [`${esc}%`, limit],
      );
      return rows.map((x) => ({
        tenantId: x.tenant_id,
        firstRunAt: x.first_run_at ?? null,
        lastHumanRunAt: x.last_human_run_at ?? null,
        lastChatAt: x.last_chat_at ?? null,
      }));
    },

    async listHostExtTenantActivity(tenantPrefix, limit) {
      // Grade-pass DATA-1 (review H1) — SQL only PREFILTERS: `k LIKE
      // 'hostext:%'` restricts to the keyspace `purgeTenantHostExt` can
      // actually clear (indexed trailing-wildcard — never a whole-store scan
      // over durable-surface/bus payloads whose nested tenantIds the teardown
      // can't purge), the value LIKE narrows candidates. The AUTHORITATIVE
      // top-level extraction is the shared TS aggregator (adapter parity).
      const esc = tenantPrefix.replace(/[\\%_]/g, (m) => `\\${m}`);
      const { rows } = await pool.query<{ v: string; updated_at: string }>(
        `SELECT v, updated_at FROM host_ext_kv
         WHERE k LIKE 'hostext:%' AND v LIKE $1
         ORDER BY updated_at DESC
         LIMIT $2`,
        [`%"tenantId":"${esc}%`, HOSTEXT_ACTIVITY_ROW_CAP],
      );
      const agg = aggregateHostExtTenantActivity(rows.map((r) => ({ v: r.v, updatedAt: r.updated_at })), tenantPrefix, limit);
      if (agg.length === 0) return [];
      const { rows: chats } = await pool.query<{ tenant_id: string; last: string | null }>(
        // to_char at UTC (grade-pass F-7): the bare ::text render is
        // 'YYYY-MM-DD hh:mm:ss+00' — a SPACE at position 10 string-compares
        // below 'T', so a same-day chat touch read as stale vs the ISO cutoff.
        `SELECT tenant_id, to_char(max(updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last FROM chat_sessions WHERE tenant_id = ANY($1::text[]) GROUP BY tenant_id`,
        [agg.map((a) => a.tenantId)],
      );
      const chatBy = new Map(chats.map((c) => [c.tenant_id, c.last]));
      return agg.map((a) => ({ ...a, lastChatAt: chatBy.get(a.tenantId) ?? null }));
    },

    async appendEvent(input, opts) {
      const eventId = input.eventId || randomUUID();
      const outbox = analyticsOutboxEnabled() && opts?.analytics !== 'skip';
      if (outbox) await refreshOutboxBudget(pool, outboxBudget);
      // Serialize per-run via a transaction-scoped advisory lock so
      // concurrent appends can't both read MAX(sequence) before either
      // INSERTs. Without this, parallel critic dispatches (Triple-AI
      // fan-out: 3 chat-responder nodes each emitting reasoning.delta
      // + openwop-app.node.message + node.completed events concurrently) race on
      // sequence-assignment and one INSERT loses to the unique
      // constraint `events_run_id_sequence_key`, crashing the run
      // with "inline dispatch failed" — observed 2026-05-25 against
      // run 31c2b04c-… (only chat_2 + chat_6 completed; chat_4 never
      // started because the executor crashed in mid-emit).
      //
      // pg_advisory_xact_lock takes two int4 keys; we partition the
      // 64-bit hashtext namespace into (run_id-hash, scope-tag). The
      // scope tag (1 = events.append) lets us add other per-run
      // serialized regions later without aliasing.
      const client = await pool.connect();
      try {
        // ADR 1189 — the tenant setting rides the lock statement (no extra round trip).
        const fold = await beginTenantTxFolded(client, 'appendEvent');
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1), 1)${fold.sql(2)}`, [input.runId, ...fold.params]);
        // RFC 0194 §A — the STORE is the authority for the closed log: this
        // check runs under the per-run lock every appender takes, so it holds
        // across instances (a cancel on one, the executor on another).
        if (isForwardExecutionEvent(input.type)) {
          const closed = await client.query<{ type: string }>(
            `SELECT type FROM events WHERE run_id = $1 AND type = ANY($2) LIMIT 1`,
            [input.runId, TERMINAL_RUN_EVENT_TYPES],
          );
          if (closed.rows[0]) throw new RunLogClosedError(input.runId, input.type, closed.rows[0].type);
        }
        const { rows } = await client.query<Row>(
          `WITH next AS (
             SELECT COALESCE(MAX(sequence) + 1, 0) AS seq FROM events WHERE run_id = $1
           )
           INSERT INTO events (event_id, run_id, sequence, type, node_id, payload, timestamp, causation_id, tenant_id)
           SELECT $2, $1, next.seq, $3, $4, $5, $6, $7, (SELECT tenant_id FROM runs WHERE run_id = $1) FROM next
           RETURNING event_id, run_id, sequence, type, node_id, payload, timestamp, causation_id`,
          [
            input.runId, eventId, input.type, input.nodeId ?? null,
            jsonbParam(input.payload), input.timestamp, input.causationId ?? null,
          ],
        );
        const appended = rowToEvent(rows[0]!);
        if (outbox) await writeRunEventOutbox(client, [appended], outboxBudget, opts);
        await client.query('COMMIT');
        return appended;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => { /* connection already broken */ });
        throw runChildFkViolation(err, input.runId) ?? err; // ADR 1222 D3 (a keyed `events`, mode `all`)
      } finally {
        client.release();
      }
    },

    async appendEventsBatch(inputs, opts) {
      if (inputs.length === 0) return [];
      const withIds = inputs.map((i) => ({ ...i, eventId: i.eventId || randomUUID() }));
      // ADR 1165 — SORTED, so every batch takes its per-run locks in the same
      // order. Two batches naming the same runs in opposite order used to be able
      // to deadlock (each holding the lock the other waits for).
      const runIds = [...new Set(withIds.map((i) => i.runId))].sort();
      const outbox = opts?.analytics !== 'skip' && analyticsOutboxEnabled();
      if (outbox) await refreshOutboxBudget(pool, outboxBudget);
      const client = await pool.connect();
      try {
        // ADR 1189 — the tenant setting rides the first lock statement.
        const fold = await beginTenantTxFolded(client, 'appendEventsBatch');
        // Same per-run serialization as appendEvent (advisory lock per run), so a
        // concurrent appender can't race sequence assignment.
        let folded = false;
        for (const rid of runIds) {
          if (!folded) {
            folded = true;
            await client.query(`SELECT pg_advisory_xact_lock(hashtext($1), 1)${fold.sql(2)}`, [rid, ...fold.params]);
          } else {
            await client.query('SELECT pg_advisory_xact_lock(hashtext($1), 1)', [rid]);
          }
        }
        // One read of the current max sequence per run.
        const { rows: maxRows } = await client.query<{ run_id: string; max: string }>(
          `SELECT run_id, COALESCE(MAX(sequence), -1)::text AS max FROM events WHERE run_id = ANY($1) GROUP BY run_id`,
          [runIds],
        );
        // -1 = empty log ⇒ the first append of the batch takes sequence 0 (RFC 0171 §A.3).
        const nextSeq = new Map<string, number>(runIds.map((r) => [r, -1]));
        for (const row of maxRows) nextSeq.set(row.run_id, Number(row.max));

        const tuples: string[] = [];
        const params: unknown[] = [];
        const out: EventRecord[] = [];
        let p = 0;
        for (const e of withIds) {
          const seq = (nextSeq.get(e.runId) ?? -1) + 1;
          nextSeq.set(e.runId, seq);
          // ADR 1165 — `tenant_id` is read from the run row in the same statement
          // ($p+2 is this tuple's run_id), so it can never disagree with the run.
          tuples.push(`($${p + 1},$${p + 2},$${p + 3},$${p + 4},$${p + 5},$${p + 6},$${p + 7},$${p + 8},(SELECT tenant_id FROM runs WHERE run_id = $${p + 2}))`);
          p += 8;
          params.push(e.eventId, e.runId, seq, e.type, e.nodeId ?? null, e.payload ?? null, e.timestamp, e.causationId ?? null);
          out.push({ ...e, sequence: seq });
        }
        // One multi-row INSERT — the round-trip win over N appendEvent calls.
        await client.query(
          `INSERT INTO events (event_id, run_id, sequence, type, node_id, payload, timestamp, causation_id, tenant_id) VALUES ${tuples.join(',')}`,
          params,
        );
        if (outbox) await writeRunEventOutbox(client, out, outboxBudget);
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => { /* connection already broken */ });
        throw runChildFkViolation(err, runIds[0] ?? '') ?? err; // ADR 1222 D3 (a keyed `events`, mode `all`)
      } finally {
        client.release();
      }
    },

    async appendAnalyticsOutbox(rows) {
      if (rows.length === 0) return { inserted: 0 };
      if (rows.length > ANALYTICS_OUTBOX_LIMITS.maxBatch) throw new Error(`appendAnalyticsOutbox: batch of ${rows.length} exceeds ${ANALYTICS_OUTBOX_LIMITS.maxBatch}`);
      for (const r of rows) validateAnalyticsOutboxRow(r);
      await refreshOutboxBudget(pool, outboxBudget);
      if (!outboxBudget.admit(rows.length)) return { inserted: 0 };
      const { tuples, params } = analyticsOutboxTuples(rows);
      // One statement is one transaction: the whole batch lands or none of it.
      const res = await pool.query(
        `INSERT INTO analytics_event_outbox (id, tenant_id, subject_ref, event_type, occurred_at, source, properties, dedupe_key)
         VALUES ${tuples.join(',')}
         ON CONFLICT (dedupe_key) DO NOTHING`,
        params,
      );
      outboxBudget.record(res.rowCount ?? 0);
      return { inserted: res.rowCount ?? 0 };
    },

    async listPendingAnalyticsOutbox(opts) {
      const limit = Math.max(1, Math.min(Math.floor(opts.limit), ANALYTICS_OUTBOX_LIMITS.maxBatch));
      // The partial index `idx_analytics_outbox_unexported (created_at) WHERE
      // exported_at IS NULL` serves this; `anon:` rows younger than the hold are
      // filtered, not claimed (ADR 1192 D5).
      const { rows } = await pool.query<Record<string, unknown>>(
        `SELECT id, tenant_id, subject_ref, event_type, occurred_at, source, properties, dedupe_key, created_at, created_at::text AS created_at_exact
         FROM analytics_event_outbox
         WHERE exported_at IS NULL
           AND ($2::timestamptz IS NULL OR tenant_id NOT LIKE 'anon:%' OR created_at < $2::timestamptz)
           AND ($3::timestamptz IS NULL OR (created_at, id) > ($3::timestamptz, $4::text))
         ORDER BY created_at, id
         LIMIT $1`,
        [limit, opts.anonHeldBefore ?? null, opts.after?.createdAt ?? null, opts.after?.id ?? ''],
      );
      return rows.map(rowToStoredOutbox);
    },

    async markAnalyticsOutboxExported(ids, exportedAt) {
      if (ids.length === 0) return { updated: 0 };
      const res = await pool.query(
        `UPDATE analytics_event_outbox SET exported_at = $2::timestamptz WHERE id = ANY($1::text[]) AND exported_at IS NULL`,
        [ids, exportedAt],
      );
      return { updated: res.rowCount ?? 0 };
    },

    async analyticsOutboxBacklog() {
      // PQ-4 — the oldest NON-anon pending row too: `anon:` rows wait out the
      // fold hold on purpose, so only the others measure the exporter's lag.
      const { rows } = await pool.query<{ n: string; oldest: unknown; oldest_non_anon: unknown; dead: string }>(
        `SELECT
           (SELECT COUNT(*) FROM analytics_event_outbox WHERE exported_at IS NULL)::text AS n,
           (SELECT MIN(created_at) FROM analytics_event_outbox WHERE exported_at IS NULL) AS oldest,
           (SELECT MIN(created_at) FROM analytics_event_outbox WHERE exported_at IS NULL AND tenant_id NOT LIKE 'anon:%') AS oldest_non_anon,
           (SELECT COUNT(*) FROM analytics_event_outbox WHERE exported_at >= $1::timestamptz)::text AS dead`,
        [ANALYTICS_DEAD_LETTER_FLOOR],
      );
      const r = rows[0];
      return {
        pending: Number(r?.n ?? 0), oldestCreatedAt: r?.oldest ? pgIso(r.oldest) : null, deadLettered: Number(r?.dead ?? 0),
        oldestNonAnonCreatedAt: r?.oldest_non_anon ? pgIso(r.oldest_non_anon) : null,
      };
    },

    async listAnalyticsOutboxForSubject(tenantId, subjectRefs, limit) {
      if (subjectRefs.length === 0) return [];
      const n = Math.max(1, Math.min(Math.floor(limit), ANALYTICS_OUTBOX_LIMITS.maxBatch));
      // ADR 1186 ANA-7a — `idx_analytics_outbox_tenant` serves the tenant; the
      // subject filter is residual (an erasure, not a hot path).
      const { rows } = await pool.query<Record<string, unknown>>(
        `SELECT id, tenant_id, subject_ref, event_type, occurred_at, source, properties, dedupe_key, created_at
         FROM analytics_event_outbox
         WHERE tenant_id = $1 AND subject_ref = ANY($2::text[])
         ORDER BY created_at, id
         LIMIT $3`,
        [tenantId, [...subjectRefs], n],
      );
      return rows.map(rowToStoredOutbox);
    },

    async deleteAnalyticsOutboxForSubject(tenantId, subjectRefs) {
      if (subjectRefs.length === 0) return { deleted: 0 };
      // ADR 1186 ANA-7a — the subject eraser: this tenant's rows about this
      // subject, exported, pending or dead-lettered.
      const res = await pool.query(`DELETE FROM analytics_event_outbox WHERE tenant_id = $1 AND subject_ref = ANY($2::text[])`, [tenantId, [...subjectRefs]]);
      return { deleted: res.rowCount ?? 0 };
    },

    async deleteAnalyticsOutboxForTenant(tenantId) {
      // PQ-5 — every row of the tenant, exported, pending or dead-lettered.
      const res = await pool.query(`DELETE FROM analytics_event_outbox WHERE tenant_id = $1`, [tenantId]);
      return { deleted: res.rowCount ?? 0 };
    },

    async hasPendingAnalyticsOutbox(opts) {
      // PQ-7 — the anon hold filter of `listPendingAnalyticsOutbox`, so held
      // rows alone never wake the exporter.
      const { rows } = await pool.query(
        `SELECT 1 FROM analytics_event_outbox
          WHERE exported_at IS NULL AND ($1::timestamptz IS NULL OR tenant_id NOT LIKE 'anon:%' OR created_at < $1::timestamptz)
          LIMIT 1`,
        [opts?.anonHeldBefore ?? null],
      );
      return rows.length > 0;
    },

    async analyticsOutboxTenantsPresent(ids) {
      if (ids.length === 0) return [];
      const { rows } = await pool.query<{ tenant_id: string }>(
        `SELECT DISTINCT tenant_id FROM analytics_event_outbox WHERE id = ANY($1::text[])`,
        [ids],
      );
      return rows.map((r) => String(r.tenant_id));
    },

    async analyticsOutboxHasTenant(tenantId) {
      // PQ-1 review (PR #6455) — any row, exported or not; idx_analytics_outbox_tenant.
      const { rows } = await pool.query(`SELECT 1 FROM analytics_event_outbox WHERE tenant_id = $1 LIMIT 1`, [tenantId]);
      return rows.length > 0;
    },

    async pruneExportedAnalyticsOutbox(before, limit) {
      const res = await pool.query(
        `DELETE FROM analytics_event_outbox WHERE id IN (
           SELECT id FROM analytics_event_outbox WHERE exported_at IS NOT NULL AND exported_at < $1::timestamptz LIMIT $2
         )`,
        [before, Math.max(1, Math.floor(limit))],
      );
      return { deleted: res.rowCount ?? 0 };
    },

    async listEvents(runId, opts = {}) {
      const fromSeq = opts.fromSeq ?? -1;
      const limit = opts.limit ?? 1000;
      const { rows } = await pool.query<Row>(
        `SELECT * FROM events
         WHERE run_id = $1 AND sequence > $2
         ORDER BY sequence ASC
         LIMIT $3`,
        [runId, fromSeq, limit],
      );
      return rows.map(rowToEvent);
    },

    async findFirstEventByPayload(runId, type, payloadKey, payloadValue, opts) {
      if (!PAYLOAD_KEY_RE.test(payloadKey)) throw new Error(`findFirstEventByPayload: invalid payload key ${payloadKey}`);
      const { rows } = await pool.query<Row>(
        `SELECT * FROM events
         WHERE run_id = $1 AND type = $2 AND payload->>$3 = $4
           AND ($5::text IS NULL OR node_id = $5)
         ORDER BY sequence ${opts?.newestFirst ? 'DESC' : 'ASC'}
         LIMIT 1`,
        [runId, type, payloadKey, payloadValue, opts?.nodeId ?? null],
      );
      return rows[0] ? rowToEvent(rows[0]) : null;
    },

    async getMaxSequence(runId) {
      const { rows } = await pool.query<{ max: string | number | null }>(
        `SELECT COALESCE(MAX(sequence), -1) AS max FROM events WHERE run_id = $1`,
        [runId],
      );
      return Number(rows[0]?.max ?? -1);
    },

    async insertInterrupt(record) {
      await childWrite(record.runId, () => pool.query(
        `INSERT INTO interrupts (interrupt_id, run_id, node_id, kind, token, data, resume_schema, created_at, expires_at, resolved_at, resolved_value, tenant_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,(SELECT tenant_id FROM runs WHERE run_id = $2))`,
        [
          record.interruptId, record.runId, record.nodeId, record.kind, record.token,
          // Same JSONB marshalling trap as `insertWebhook` above, and confirmed
          // by probe: node-postgres turns a JS ARRAY into a Postgres array
          // literal that JSONB rejects. `data` and `resumeSchema` are typed
          // `unknown`, so an array is entirely legal here — an interrupt
          // offering a list of choices was simply unstorable on Postgres.
          // Objects were unaffected (node-postgres JSON-stringifies those),
          // which is why every existing fixture passed.
          jsonbParam(record.data),
          jsonbParam(record.resumeSchema),
          record.createdAt,
          record.expiresAt ?? null,
          // Inserted already resolved: see the sqlite adapter (a replay fork's derived gate).
          record.resolvedAt ?? null,
          record.resolvedAt ? jsonbParam(record.resolvedValue ?? null) : null,
        ],
      ));
    },

    async getInterrupt(interruptId) {
      const { rows } = await pool.query<Row>(`SELECT * FROM interrupts WHERE interrupt_id = $1`, [interruptId]);
      return rows[0] ? rowToInterrupt(rows[0]) : null;
    },

    async getInterruptByToken(token) {
      const { rows } = await pool.query<Row>(`SELECT * FROM interrupts WHERE token = $1`, [token]);
      return rows[0] ? rowToInterrupt(rows[0]) : null;
    },

    async getInterruptByNode(runId, nodeId, opts) {
      const { rows } = await pool.query<Row>(
        `SELECT * FROM interrupts
         WHERE run_id = $1 AND node_id = $2 ${opts?.includeResolved ? '' : 'AND resolved_at IS NULL'}
         ORDER BY created_at DESC, interrupt_id DESC LIMIT 1`,
        [runId, nodeId],
      );
      return rows[0] ? rowToInterrupt(rows[0]) : null;
    },

    async getResolvedInterruptByKey(runId, nodeId, resumeKey) {
      const { rows } = await pool.query<Row>(
        `SELECT * FROM interrupts
         WHERE run_id = $1 AND node_id = $2 AND resolved_at IS NOT NULL
           AND data->>'__resumeKey' = $3
         ORDER BY resolved_at DESC LIMIT 1`,
        [runId, nodeId, resumeKey],
      );
      return rows[0] ? rowToInterrupt(rows[0]) : null;
    },

    async resolveInterrupt(interruptId, resolvedValue, resolvedAt) {
      // CONDITIONAL on resolved_at IS NULL — rowCount is 1 iff this call won the
      // resolve, 0 if it was already resolved (ENG-6).
      const res = await pool.query(
        `UPDATE interrupts SET resolved_at = $1, resolved_value = $2
         WHERE interrupt_id = $3 AND resolved_at IS NULL`,
        // `resolvedValue` is `unknown` and comes from the resume request body.
        [resolvedAt, jsonbParam(resolvedValue), interruptId],
      );
      return (res.rowCount ?? 0) > 0;
    },

    async listOpenInterrupts(runId) {
      const { rows } = await pool.query<Row>(
        `SELECT * FROM interrupts WHERE run_id = $1 AND resolved_at IS NULL`,
        [runId],
      );
      return rows.map(rowToInterrupt);
    },

    async listOpenInterruptsForTenant(tenantId, limit) {
      const { rows } = await pool.query<Row>(
        // ADR 0778 D3 — a gate on a terminal run is not waiting on anyone. It
        // used to stay listed (and actionable), and undeadlined dead gates
        // crowded this window until a busy tenant stopped seeing new ones.
        `SELECT i.* FROM interrupts i JOIN runs r ON r.run_id = i.run_id
         WHERE r.tenant_id = $1 AND i.resolved_at IS NULL
           AND r.status NOT IN ('completed', 'failed', 'cancelled')
         ORDER BY i.created_at ASC, i.interrupt_id ASC LIMIT $2`,
        [tenantId, limit],
      );
      return rows.map(rowToInterrupt);
    },

    async listOpenInterruptsAll(limit, opts) {
      if (opts?.newestFirst) {
        const { rows } = await pool.query<Row>(
          `SELECT * FROM interrupts WHERE resolved_at IS NULL ORDER BY created_at DESC, interrupt_id DESC LIMIT $1`,
          [limit],
        );
        return rows.map(rowToInterrupt);
      }
      if (opts?.after) {
        const { rows } = await pool.query<Row>(
          `SELECT * FROM interrupts WHERE resolved_at IS NULL
             AND (created_at > $2::timestamptz OR (created_at = $2::timestamptz AND interrupt_id > $3))
             ORDER BY created_at ASC, interrupt_id ASC LIMIT $1`,
          [limit, opts.after.createdAt, opts.after.interruptId],
        );
        return rows.map(rowToInterrupt);
      }
      const { rows } = await pool.query<Row>(
        `SELECT * FROM interrupts WHERE resolved_at IS NULL ORDER BY created_at ASC, interrupt_id ASC LIMIT $1`,
        [limit],
      );
      return rows.map(rowToInterrupt);
    },

    async insertWebhook(record) {
      const withCreator = record.createdBy !== undefined && webhookCreatorColumn;
      await pool.query(
        withCreator
          ? `INSERT INTO webhooks (subscription_id, tenant_id, url, events, tags, secret, created_at, protocol_major, signature_algorithms, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`
          : `INSERT INTO webhooks (subscription_id, tenant_id, url, events, tags, secret, created_at, protocol_major, signature_algorithms)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          record.subscriptionId, record.tenantId, record.url,
          // `events`/`tags` are JSONB columns, so the arrays MUST be serialized
          // by hand. Passing a JS array lets node-postgres marshal it as a
          // Postgres ARRAY literal (`{a,b}`), which JSONB rejects outright with
          // `invalid input syntax for type json` — i.e. webhook registration
          // was broken on every Postgres deployment.
          //
          // This is the first entry in this file's own `PG_MEM_INCOMPAT` list,
          // and `storage-adapter-parity-testcontainers.test.ts` was written to
          // catch exactly it. That test never ran: its `skipIf` predicate was a
          // module-level const computed before the `beforeAll` that probed for
          // Docker, so it was permanently `true`. Un-skipping the file is what
          // surfaced this.
          JSON.stringify(record.events),
          record.tags ? JSON.stringify(record.tags) : null,
          record.secret, record.createdAt,
          // NULL for a v1 registration — read back as major 1.
          record.protocolMajor ?? null,
          // JSONB — serialized by hand for the same reason as `events` above.
          record.signatureAlgorithms ? JSON.stringify(record.signatureAlgorithms) : null,
          ...(withCreator ? [record.createdBy] : []),
        ],
      );
    },

    async rotateWebhookSecret(subscriptionId, rotation) {
      // ONE statement: the SET list's right-hand sides read the row as it was
      // before this UPDATE, so `previous_secret = secret` captures the secret
      // being replaced (ADR 0747; see the Storage doc).
      const res = await pool.query(
        `UPDATE webhooks
            SET previous_secret = secret, secret = $2, previous_secret_expires_at = $3, rotated_at = $4
          WHERE subscription_id = $1`,
        [subscriptionId, rotation.secret, rotation.previousSecretExpiresAt, rotation.rotatedAt],
      );
      return (res.rowCount ?? 0) > 0;
    },

    async listTenantsWithUnknownWebhookCreators() {
      if (!webhookCreatorColumn) return [];
      const { rows } = await pool.query<Row>(
        `SELECT DISTINCT COALESCE(tenant_id, 'default') AS tenant_id FROM webhooks WHERE created_by IS NULL`,
      );
      return rows.map((r) => String(r.tenant_id)).sort();
    },

    async setWebhookCreator(tenantId, subscriptionId, expected, next) {
      if (!webhookCreatorColumn) return false;
      const res = expected === null
        ? await pool.query(
          `UPDATE webhooks SET created_by = $3
            WHERE subscription_id = $1 AND COALESCE(tenant_id, 'default') = $2 AND created_by IS NULL`,
          [subscriptionId, tenantId, next],
        )
        : await pool.query(
          `UPDATE webhooks SET created_by = $3
            WHERE subscription_id = $1 AND COALESCE(tenant_id, 'default') = $2 AND created_by = $4`,
          [subscriptionId, tenantId, next, expected],
        );
      return (res.rowCount ?? 0) > 0;
    },

    async retireExpiredWebhookSecrets(now) {
      // Row-atomic: a rotation racing this UPDATE either lands first (its new,
      // future expiry fails the WHERE on re-check) or after (it re-sets the column).
      const res = await pool.query(
        `UPDATE webhooks SET previous_secret = NULL
          WHERE previous_secret IS NOT NULL AND previous_secret_expires_at <= $1`,
        [now],
      );
      return res.rowCount ?? 0;
    },

    async blankTerminalDeliverySecrets(limit) {
      const res = await pool.query(
        `UPDATE webhook_deliveries SET secret = ''
          WHERE delivery_id IN (
            SELECT delivery_id FROM webhook_deliveries
             WHERE status IN ('delivered','dead') AND secret <> '' LIMIT $1)`,
        [limit],
      );
      return res.rowCount ?? 0;
    },

    async getWebhook(subscriptionId) {
      const { rows } = await pool.query<Row>(`SELECT * FROM webhooks WHERE subscription_id = $1`, [subscriptionId]);
      return rows[0] ? rowToWebhook(rows[0]) : null;
    },

    async deleteWebhook(subscriptionId) {
      // WHD-16 — unregistering STOPS delivery: the subscription's PENDING rows go
      // with it, in one statement. Left behind, they kept POSTing signed events to
      // a URL its owner had withdrawn — and, retrying, starved every live
      // subscription queued behind them. Delivered/dead rows are kept (history).
      //
      // RFC 0215 §B (ADR 0752) — and nothing enqueued CONCURRENTLY survives it. The
      // single-statement form could not promise that: its snapshot is taken when
      // the statement starts, so a fan-out INSERT committing mid-statement left a
      // fresh pending row for a subscription that no longer existed, and the
      // worker attempted it after the 204. Now the subscription row is locked
      // FIRST (`FOR UPDATE`), which waits out any in-progress conditional enqueue
      // (it holds `FOR SHARE` on the same row), and the delivery DELETE runs as a
      // later statement with a fresh READ COMMITTED snapshot that sees that
      // insert. An enqueue arriving after the lock sees no subscription, and
      // inserts nothing. A row claimed and in flight is still `pending`, so it
      // goes too: the attempt may complete (§B permits it), and its reschedule
      // then matches no row, so no retry is ever started.
      const client = await pool.connect();
      try {
        await beginTenantTx(client, 'deleteWebhook');
        await client.query(`SELECT 1 FROM webhooks WHERE subscription_id = $1 FOR UPDATE`, [subscriptionId]);
        await client.query(
          `DELETE FROM webhook_deliveries WHERE subscription_id = $1 AND status = 'pending'`,
          [subscriptionId],
        );
        await client.query(`DELETE FROM webhooks WHERE subscription_id = $1`, [subscriptionId]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },

    async listWebhooks({ eventType, tags, tenantId }) {
      // WHDATA-2 — tenant scope is enforced in SQL, not only by the JS filter
      // below. RFC 0093 §A.3 makes cross-tenant delivery a protocol violation,
      // so the isolation should be structural: a future refactor that reorders
      // or short-circuits the predicate chain cannot widen it past the WHERE.
      // The JS check is deliberately KEPT as a redundant second gate (and it
      // still covers the pre-migration NULL -> 'default' mapping rowToWebhook
      // applies, which SQL alone would not).
      const { rows } = tenantId === undefined
        ? await pool.query<Row>(`SELECT * FROM webhooks`)
        : await pool.query<Row>(
            `SELECT * FROM webhooks WHERE tenant_id = $1 OR (tenant_id IS NULL AND $1 = 'default')`,
            [tenantId],
          );
      const all = rows.map(rowToWebhook);
      return all.filter((sub) => {
        // RFC 0093 §A.3 — tenant scope is exact-match; cross-tenant
        // subscriptions never match regardless of filter breadth.
        if (tenantId !== undefined && sub.tenantId !== tenantId) return false;
        if (eventType && !sub.events.includes(eventType) && !sub.events.includes('*')) return false;
        const subTags = sub.tags;
        if (tags && tags.length > 0 && subTags && subTags.length > 0) {
          const hasTag = tags.some((t) => subTags.includes(t));
          if (!hasTag) return false;
        }
        return true;
      });
    },

    // ── webhook deliveries (durable retry queue) ──
    async enqueueWebhookDelivery(record, opts) {
      // RFC 0215 §B — `requireSubscription` inserts only while the subscription
      // exists, holding `FOR SHARE` on it so `deleteWebhook` (which takes
      // `FOR UPDATE` first) cannot interleave. See `deleteWebhook`.
      const values = opts?.requireSubscription
        ? `SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17
            WHERE EXISTS (SELECT 1 FROM webhooks WHERE subscription_id = $2 FOR SHARE)`
        : `VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`;
      const res = await pool.query(
        `INSERT INTO webhook_deliveries (
          delivery_id, subscription_id, wire_subscription_id, url, secret, event_type, payload,
          status, attempts, max_attempts, next_attempt_at,
          claimed_by, claim_expires_at, last_error, created_at, updated_at, tenant_id
        ) ${values}`,
        [
          record.deliveryId, record.subscriptionId, record.wireSubscriptionId ?? null, record.url, record.secret,
          record.eventType, record.payload, record.status,
          record.attempts, record.maxAttempts, record.nextAttemptAt,
          record.claimedBy ?? null, record.claimExpiresAt ?? null,
          record.lastError ?? null, record.createdAt, record.updatedAt, record.tenantId ?? null,
        ],
      );
      return (res.rowCount ?? 0) > 0;
    },

    async claimDueWebhookDeliveries(workerId, now, leaseMs, limit, opts) {
      // Multi-instance-safe claim: the locking SELECT picks the due rows and
      // takes a row lock with FOR UPDATE SKIP LOCKED so concurrent workers on
      // other instances skip rows already being claimed; the outer UPDATE then
      // stamps the lease and RETURNs the claimed rows in one statement.
      //
      // RFC 0215 §A lanes (ADR 0752): with `onePerSubscription` the candidates
      // are each subscription's OLDEST due row (`DISTINCT ON`), minus the
      // subscriptions this instance already has in flight. `DISTINCT ON` cannot
      // carry `FOR UPDATE`, so it narrows the candidates in an unlocked subquery
      // and the locking layer re-states the due predicate; READ COMMITTED
      // re-checks it against the latest row version when it takes the lock.
      const exclude = opts?.excludeSubscriptionIds ?? [];
      const excludeTenants = opts?.excludeTenantIds ?? [];
      const lanes = opts?.onePerSubscription === true;
      const params: unknown[] = [workerId, now + leaseMs, now, now, limit];
      const bind = (v: unknown): string => {
        params.push(v);
        return `$${params.length}`;
      };
      // §A.3 (ADR 0752 P2): tenants at their in-flight cap. A NULL tenant_id row
      // predates the column and is never excluded.
      const tenantClause = excludeTenants.length > 0
        ? `AND (tenant_id IS NULL OR NOT (tenant_id = ANY(${bind([...excludeTenants])}::text[])))`
        : '';
      const due = `status = 'pending'
               AND next_attempt_at <= $4
               AND (claim_expires_at IS NULL OR claim_expires_at < $4)
               ${tenantClause}`;
      const subClause = lanes || exclude.length > 0
        ? `AND NOT (subscription_id = ANY(${bind([...exclude])}::text[]))`
        : '';
      const candidates = lanes
        ? `AND delivery_id IN (
               SELECT DISTINCT ON (subscription_id) delivery_id FROM webhook_deliveries
                WHERE ${due} ${subClause}
                ORDER BY subscription_id, next_attempt_at ASC, delivery_id ASC
             )`
        : subClause;
      const { rows } = await pool.query<Row>(
        `UPDATE webhook_deliveries
            SET claimed_by = $1, claim_expires_at = $2, updated_at = $3
          WHERE delivery_id IN (
            SELECT delivery_id FROM webhook_deliveries
             WHERE ${due}
               ${candidates}
             ORDER BY next_attempt_at ASC
             LIMIT $5
             FOR UPDATE SKIP LOCKED
          )
          RETURNING *`,
        params,
      );
      return rows.map(rowToWebhookDelivery);
    },

    async markWebhookDeliveryDelivered(deliveryId, now) {
      await pool.query(
        `UPDATE webhook_deliveries
            SET status = 'delivered', updated_at = $2,
                claimed_by = NULL, claim_expires_at = NULL, secret = ''
          WHERE delivery_id = $1`,
        [deliveryId, now],
      );
    },

    async rescheduleWebhookDelivery(deliveryId, now, nextAttemptAt, dead, error) {
      await pool.query(
        `UPDATE webhook_deliveries
            SET attempts = attempts + 1,
                last_error = $2,
                claimed_by = NULL,
                claim_expires_at = NULL,
                updated_at = $3,
                status = CASE WHEN $4 THEN 'dead' ELSE 'pending' END,
                secret = CASE WHEN $4 THEN '' ELSE secret END,
                next_attempt_at = $5
          WHERE delivery_id = $1 AND status != 'delivered'`,
        [deliveryId, error, now, dead, nextAttemptAt],
      );
    },

    async listWebhookDeliveries({ subscriptionIds, status, limit = 200 }) {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (subscriptionIds !== undefined) {
        if (subscriptionIds.length === 0) return [];
        params.push([...subscriptionIds]);
        clauses.push(`subscription_id = ANY($${params.length})`);
      }
      if (status) { params.push(status); clauses.push(`status = $${params.length}`); }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      params.push(limit);
      const { rows } = await pool.query(
        `SELECT * FROM webhook_deliveries ${where} ORDER BY next_attempt_at DESC LIMIT $${params.length}`,
        params,
      );
      return rows.map(rowToWebhookDelivery);
    },

    async retryWebhookDelivery(deliveryId, now) {
      // GRADE-CODE 2026-07-17 — never re-arm a row a worker is CURRENTLY
      // delivering (live lease); dead rows always re-arm (sqlite twin).
      const res = await pool.query(
        `UPDATE webhook_deliveries
            SET status = 'pending', attempts = 0, next_attempt_at = $2,
                claimed_by = NULL, claim_expires_at = NULL, updated_at = $2
          WHERE delivery_id = $1 AND status != 'delivered'
            AND (status = 'dead' OR claim_expires_at IS NULL OR claim_expires_at < $2)`,
        [deliveryId, now],
      );
      return (res.rowCount ?? 0) > 0;
    },

    // ── RFC 0059 workspace (ADR 0551 P0) ──
    async getWorkspaceFile(tenantId, workspaceId, path) {
      const { rows } = await pool.query(
        `SELECT path, content, content_type, version, etag, size_bytes, updated_at
           FROM workspace_files WHERE tenant_id = $1 AND workspace_id = $2 AND path = $3`,
        [tenantId, workspaceId, path],
      );
      const r = rows[0];
      return r
        ? {
            path: r.path as string, content: r.content as string,
            contentType: r.content_type as string, version: r.version as number,
            etag: r.etag as string, sizeBytes: r.size_bytes as number,
            updatedAt: (r.updated_at as Date).toISOString(),
          }
        : null;
    },
    async listWorkspaceFiles(tenantId, workspaceId, prefix) {
      const { rows } = prefix === undefined
        ? await pool.query(
            `SELECT path, content_type, version, etag, size_bytes, updated_at
               FROM workspace_files WHERE tenant_id = $1 AND workspace_id = $2 ORDER BY path`,
            [tenantId, workspaceId],
          )
        : await pool.query(
            `SELECT path, content_type, version, etag, size_bytes, updated_at
               FROM workspace_files
              WHERE tenant_id = $1 AND workspace_id = $2 AND path LIKE $3 ESCAPE '\\'
              ORDER BY path`,
            [tenantId, workspaceId, `${prefix.replace(/[%_\\]/g, '\\$&')}%`],
          );
      return rows.map((r) => ({
        path: r.path as string, contentType: r.content_type as string,
        version: r.version as number, etag: r.etag as string,
        sizeBytes: r.size_bytes as number, updatedAt: (r.updated_at as Date).toISOString(),
      }));
    },
    async putWorkspaceFile(input) {
      // ONE statement does the compare-and-set. The `WHERE` on the DO UPDATE is
      // the CAS: it applies only when the stored etag still matches what the
      // caller saw, so two instances racing the same file cannot both win —
      // which the module-Map version could not prevent, its CAS being
      // instance-local.
      const sizeBytes = Buffer.byteLength(input.content, 'utf8');
      if (input.ifMatch === undefined) {
        // No If-Match: create-or-replace, version = current + 1.
        //
        // ONE TRANSACTION, not two autocommitted statements (H59, 2026-08-18).
        // The etag depends on the final version, which only the upsert knows,
        // so it is stamped by a second statement. Left unsynchronised those two
        // interleave: A upserts to v2, B upserts to v3, B stamps etag(v3,B), A
        // then stamps etag(v2,A) OVER it — the row is (v3, contentB) carrying
        // an etag derived from content it never held. Everything downstream
        // treats the etag as content-derived (`workspace-durability.test.ts`
        // asserts exactly that), and an If-Match CAS would then accept a
        // caller who had never seen the current bytes.
        //
        // The upsert's row lock is held to COMMIT, so a racing writer blocks
        // rather than interleaving, and each writer stamps its own version.
        // The sqlite adapter already did this — it wraps the pair in
        // `db.transaction` — so this is also an adapter-parity fix.
        const client = await pool.connect();
        try {
          await beginTenantTx(client, 'putWorkspaceFile', { tenantId: input.tenantId });
          const { rows } = await client.query(
            `INSERT INTO workspace_files
               (tenant_id, workspace_id, path, content, content_type, version, etag, size_bytes, updated_at)
             VALUES ($1,$2,$3,$4,$5,1,$6,$7,$8::timestamptz)
             ON CONFLICT (tenant_id, workspace_id, path) DO UPDATE SET
               content = EXCLUDED.content, content_type = EXCLUDED.content_type,
               version = workspace_files.version + 1,
               size_bytes = EXCLUDED.size_bytes, updated_at = EXCLUDED.updated_at
             RETURNING version`,
            [input.tenantId, input.workspaceId, input.path, input.content, input.contentType,
             input.etagFor(1, input.content), sizeBytes, input.updatedAt],
          );
          const version = rows[0]!.version as number;
          const etag = input.etagFor(version, input.content);
          await client.query(
            `UPDATE workspace_files SET etag = $4
              WHERE tenant_id = $1 AND workspace_id = $2 AND path = $3`,
            [input.tenantId, input.workspaceId, input.path, etag],
          );
          await client.query('COMMIT');
          return {
            ok: true,
            row: { path: input.path, content: input.content, contentType: input.contentType,
                   version, etag, sizeBytes, updatedAt: input.updatedAt },
          };
        } catch (err) {
          await client.query('ROLLBACK').catch(() => { /* connection already broken */ });
          throw err;
        } finally {
          client.release();
        }
      }
      const { rows: cur } = await pool.query(
        `SELECT version, etag FROM workspace_files WHERE tenant_id = $1 AND workspace_id = $2 AND path = $3`,
        [input.tenantId, input.workspaceId, input.path],
      );
      const existing = cur[0];
      if (!existing || (existing.etag as string) !== input.ifMatch) {
        return { ok: false, currentVersion: (existing?.version as number | undefined) ?? 0 };
      }
      const version = (existing.version as number) + 1;
      const etag = input.etagFor(version, input.content);
      const upd = await pool.query(
        `UPDATE workspace_files
            SET content = $4, content_type = $5, version = $6, etag = $7,
                size_bytes = $8, updated_at = $9::timestamptz
          WHERE tenant_id = $1 AND workspace_id = $2 AND path = $3 AND etag = $10`,
        [input.tenantId, input.workspaceId, input.path, input.content, input.contentType,
         version, etag, sizeBytes, input.updatedAt, input.ifMatch],
      );
      // The `AND etag = $10` predicate lost ⇒ another writer moved it between
      // our SELECT and UPDATE. Report a conflict rather than clobbering.
      if ((upd.rowCount ?? 0) === 0) {
        return { ok: false, currentVersion: existing.version as number };
      }
      return {
        ok: true,
        row: { path: input.path, content: input.content, contentType: input.contentType,
               version, etag, sizeBytes, updatedAt: input.updatedAt },
      };
    },
    async deleteWorkspaceFile(tenantId, workspaceId, path) {
      const { rowCount } = await pool.query(
        `DELETE FROM workspace_files WHERE tenant_id = $1 AND workspace_id = $2 AND path = $3`,
        [tenantId, workspaceId, path],
      );
      return (rowCount ?? 0) > 0;
    },

    // ADR 1219 D3 — media bytes for installs with no object store.
    async mediaBytesPut(input) {
      await pool.query(
        `INSERT INTO media_bytes (tenant_id, token, content, size_bytes, created_at) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (tenant_id, token) DO UPDATE SET content = EXCLUDED.content, size_bytes = EXCLUDED.size_bytes, created_at = EXCLUDED.created_at`,
        [input.tenantId, input.token, input.content, input.content.length, input.createdAt],
      );
    },

    async mediaBytesGet(tenantId, token) {
      const { rows } = await pool.query(`SELECT content FROM media_bytes WHERE tenant_id = $1 AND token = $2`, [tenantId, token]);
      return rows[0] ? Buffer.from(rows[0].content as Buffer) : null;
    },

    async mediaBytesGetRange(tenantId, token, start, length) {
      if (!Number.isInteger(start) || start < 0 || !Number.isInteger(length) || length < 0) throw new RangeError('mediaBytesGetRange: start and length must be non-negative integers');
      // `substring` on bytea is 1-based; with STORAGE EXTERNAL it reads only the chunks it needs.
      const { rows } = await pool.query(
        `SELECT substring(content from $3::int + 1 for $4::int) AS part FROM media_bytes WHERE tenant_id = $1 AND token = $2`,
        [tenantId, token, start, length],
      );
      return rows[0] ? Buffer.from(rows[0].part as Buffer) : null;
    },

    async mediaBytesDelete(tenantId, token) {
      const { rowCount } = await pool.query(`DELETE FROM media_bytes WHERE tenant_id = $1 AND token = $2`, [tenantId, token]);
      return (rowCount ?? 0) > 0;
    },

    async claimIdempotentResponse(input) {
      // ADR 1194 I1 — ONE transaction under a transaction-scoped advisory lock on
      // (tenant, key), partition 4 of the advisory-lock space (1: event sequence,
      // 2: chat sessions, 3: run admission). The ledger now spans two namespaces
      // for one key (the persisted `/v1` spelling and the canonical id), and a
      // primary key cannot make two different `endpoint_id`s exclusive: without
      // the lock, an I1 claim and an I2 claim could each find "no row" and insert
      // under different namespaces, and both callers would create work
      // (`idempotency.md` "MUST process exactly one"). I2 takes the same lock.
      //
      // A pre-I1 binary takes no lock, but it inserts under the same legacy
      // namespace I1 inserts under, so the INSERT … ON CONFLICT below still keeps
      // the two exclusive on the primary key, exactly as before.
      //
      // ADR 1185 (tenant-scoped transactions, Proposed): its D7.3 rule is that a
      // port method that already opens its own transaction puts the tenant
      // `set_config(…, true)` right after its own BEGIN. The lock is
      // transaction-scoped like that setting, so the two compose: BEGIN with the
      // tenant settings (ADR 1189 TXC-4, `beginTenantTx`), this lock, the claim,
      // COMMIT. Nothing here is session-scoped, so a pooled connection carries
      // neither past COMMIT.
      const client = await pool.connect();
      try {
        await beginTenantTx(client, 'claimIdempotentResponse', { tenantId: input.tenantId });
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1), 4)', [
          `${input.tenantId.length}:${input.tenantId}:${input.key}`,
        ]);
        const result = await claimIdempotentResponseIn(client, input);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => { /* connection already broken */ });
        throw err;
      } finally {
        client.release();
      }
    },
    async completeIdempotentResponse(input) {
      const res = await pool.query(
        COMPLETE_IDEMPOTENT_RESPONSE_SQL,
        [
          input.tenantId,
          input.endpoint,
          input.key,
          input.responseStatus,
          input.responseBody,
          input.runId ?? null,
          input.updatedAt,
          input.claimToken,
        ],
      );
      return (res.rowCount ?? 0) > 0;
    },
    async releaseIdempotentResponse(input) {
      await pool.query(
        `DELETE FROM idempotent_response
          WHERE tenant_id = $1 AND endpoint_id = $2 AND idempotency_key = $3
            AND claim_token = $4 AND state <> 'completed'`,
        [input.tenantId, input.endpoint, input.key, input.claimToken],
      );
    },
    async pruneIdempotentResponses(olderThanIso) {
      const { rowCount } = await pool.query(
        `DELETE FROM idempotent_response WHERE created_at < $1::timestamptz`,
        [olderThanIso],
      );
      return rowCount ?? 0;
    },

    async claimOnce(key, createdAt) {
      // INSERT … ON CONFLICT DO NOTHING — returns row only if we won
      // the insert. If empty, fetch the existing record.
      const ins = await pool.query<Row>(
        `INSERT INTO idempotency (key, response_body, response_status, created_at)
         VALUES ($1, '__pending__', 0, $2)
         ON CONFLICT (key) DO NOTHING
         RETURNING key`,
        [key, createdAt],
      );
      if (ins.rowCount === 1) return { claimed: true, existing: null };
      const { rows } = await pool.query<Row>(
        `SELECT key, response_body, response_status, created_at FROM idempotency WHERE key = $1`,
        [key],
      );
      // Reachable only when the INSERT hit the (key) UNIQUE conflict,
      // which means a row already exists with that key. The SELECT
      // therefore returns exactly one row.
      const r = rows[0]!;
      return {
        claimed: false,
        existing: {
          key: r.key as string,
          responseBody: r.response_body as string,
          responseStatus: r.response_status as number,
          createdAt: (r.created_at as Date).toISOString(),
        },
      };
    },

    async putOnce(record) {
      await pool.query(
        `INSERT INTO idempotency (key, response_body, response_status, created_at)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (key) DO UPDATE SET
           response_body = EXCLUDED.response_body,
           response_status = EXCLUDED.response_status,
           created_at = EXCLUDED.created_at`,
        [record.key, record.responseBody, record.responseStatus, record.createdAt],
      );
    },
    async pruneOnceByPrefix(keyPrefix, olderThanIso) {
      const escaped = keyPrefix.replace(/[%_\\]/g, '\\$&');
      const { rowCount } = await pool.query(
        `DELETE FROM idempotency WHERE key LIKE $1 AND created_at < $2::timestamptz`,
        [`${escaped}%`, olderThanIso],
      );
      return rowCount ?? 0;
    },

    async countAdmissionHolding(limit) {
      const { rows } = await pool.query<{ n: string | number }>(
        `SELECT count(*) AS n FROM (SELECT 1 FROM runs WHERE status = ANY($1::text[]) AND admission_key IS NOT NULL LIMIT $2) held`,
        [[...ADMISSION_HOLDING_STATUSES], limit],
      );
      return Number(rows[0]?.n ?? 0);
    },

    async countAuditRows() {
      const { rows } = await pool.query<{ n: string | number }>(`SELECT count(*) AS n FROM audit_log`);
      return Number(rows[0]?.n ?? 0);
    },

    // ADR 1165 — background conversions (ADR 1164). Each call converts one
    // window and returns where the next one starts; `null` means finished.
    async backfillAuditTenant(afterAuditId, limit) {
      const window = await pool.query<{ audit_id: string }>(
        `SELECT audit_id FROM audit_log WHERE ($1::text IS NULL OR audit_id > $1) ORDER BY audit_id LIMIT $2`,
        [afterAuditId, limit],
      );
      if (window.rows.length === 0) return { cursor: null, updated: 0 };
      const ids = window.rows.map((r) => r.audit_id);
      const res = await pool.query(
        `UPDATE audit_log SET tenant_id = payload->>'tenantId'
          WHERE audit_id = ANY($1::text[]) AND tenant_id IS NULL
            AND jsonb_typeof(payload) = 'object' AND jsonb_typeof(payload->'tenantId') = 'string' AND payload->>'tenantId' <> ''`,
        [ids],
      );
      return { cursor: window.rows.length < limit ? null : ids[ids.length - 1]!, updated: res.rowCount ?? 0 };
    },
    async backfillRunChildrenTenant(afterRunId, limit) {
      const window = await pool.query<{ run_id: string }>(
        `SELECT run_id FROM runs WHERE ($1::text IS NULL OR run_id > $1) ORDER BY run_id LIMIT $2`,
        [afterRunId, limit],
      );
      if (window.rows.length === 0) return { cursor: null, updated: 0 };
      const ids = window.rows.map((r) => r.run_id);
      let updated = 0;
      for (const table of RUN_CHILD_TENANT_TABLES) {
        // `table` is a compile-time constant from RUN_CHILD_TENANT_TABLES.
        const res = await pool.query(
          `UPDATE ${table} c SET tenant_id = r.tenant_id FROM runs r
            WHERE c.run_id = r.run_id AND c.run_id = ANY($1::text[]) AND c.tenant_id IS NULL`,
          [ids],
        );
        updated += res.rowCount ?? 0;
      }
      return { cursor: window.rows.length < limit ? null : ids[ids.length - 1]!, updated };
    },
    async backfillParentTenant(table, afterKey, limit) {
      // ADR 1185 ISO-9 — one window of PARENT keys; each UPDATE only touches
      // rows still NULL, so a repeated or concurrent batch is a no-op.
      if (table === 'run_budget') {
        // No parent row: the tenant is parsed from an autonomous bucket key
        // (`runBudgetBucketTenant`); a deep bucket stays NULL and ages out.
        const w = await pool.query<{ bucket: string }>(
          `SELECT bucket FROM run_budget WHERE ($1::text IS NULL OR bucket > $1) ORDER BY bucket LIMIT $2`,
          [afterKey, limit],
        );
        if (w.rows.length === 0) return { cursor: null, updated: 0 };
        let updated = 0;
        for (const { bucket } of w.rows) {
          const tenant = runBudgetBucketTenant(bucket);
          if (tenant === null) continue;
          const r = await pool.query(`UPDATE run_budget SET tenant_id = $1 WHERE bucket = $2 AND tenant_id IS NULL`, [tenant, bucket]);
          updated += r.rowCount ?? 0;
        }
        return { cursor: w.rows.length < limit ? null : w.rows[w.rows.length - 1]!.bucket, updated };
      }
      const parent = PARENT_TENANT_SOURCE[table];
      // `parent.*` are compile-time constants (PARENT_TENANT_SOURCE).
      const w = await pool.query<{ k: string; tenant_id: string }>(
        `SELECT ${parent.key} AS k, tenant_id FROM ${parent.table} WHERE ($1::text IS NULL OR ${parent.key} > $1) ORDER BY ${parent.key} LIMIT $2`,
        [afterKey, limit],
      );
      if (w.rows.length === 0) return { cursor: null, updated: 0 };
      let updated = 0;
      // Grouped by tenant: one UPDATE per tenant in the window, on the child's
      // parent-key index.
      const byTenant = new Map<string, string[]>();
      for (const r of w.rows) {
        if (typeof r.tenant_id !== 'string' || r.tenant_id === '') continue;
        const keys = byTenant.get(r.tenant_id) ?? [];
        keys.push(r.k);
        byTenant.set(r.tenant_id, keys);
      }
      for (const [tenant, keys] of byTenant) {
        const r = await pool.query(
          `UPDATE ${table} SET tenant_id = $1 WHERE ${parent.key} = ANY($2::text[]) AND tenant_id IS NULL`,
          [tenant, keys],
        );
        updated += r.rowCount ?? 0;
      }
      return { cursor: w.rows.length < limit ? null : w.rows[w.rows.length - 1]!.k, updated };
    },
    async countRowsMissingTenant() {
      const out: Record<string, number> = {};
      const audit = await pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM audit_log
          WHERE tenant_id IS NULL AND jsonb_typeof(payload) = 'object' AND jsonb_typeof(payload->'tenantId') = 'string' AND payload->>'tenantId' <> ''`,
      );
      out.audit_log = Number(audit.rows[0]?.n ?? 0);
      for (const table of RUN_CHILD_TENANT_TABLES) {
        const r = await pool.query<{ n: string }>(
          `SELECT count(*) AS n FROM ${table} c WHERE c.tenant_id IS NULL AND EXISTS (SELECT 1 FROM runs r WHERE r.run_id = c.run_id)`,
        );
        out[table] = Number(r.rows[0]?.n ?? 0);
        // TK-W3-2 — NULL rows whose run is gone: no conversion can fill them.
        const u = await pool.query<{ n: string }>(
          `SELECT count(*) AS n FROM ${table} c WHERE c.tenant_id IS NULL AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.run_id = c.run_id)`,
        );
        out[`${table}.unfillable`] = Number(u.rows[0]?.n ?? 0);
      }
      // ADR 1185 ISO-9 — rows whose parent can still name the tenant.
      for (const table of PARENT_TENANT_TABLES) {
        if (table === 'run_budget') {
          const nulls = await pool.query<{ bucket: string }>(`SELECT bucket FROM run_budget WHERE tenant_id IS NULL`);
          out[table] = nulls.rows.filter((r) => runBudgetBucketTenant(r.bucket) !== null).length;
          out[`${table}.unfillable`] = nulls.rows.length - out[table]!;
          continue;
        }
        const parent = PARENT_TENANT_SOURCE[table];
        const r = await pool.query<{ n: string }>(
          `SELECT count(*) AS n FROM ${table} c WHERE c.tenant_id IS NULL AND EXISTS (SELECT 1 FROM ${parent.table} p WHERE p.${parent.key} = c.${parent.key} AND p.tenant_id IS NOT NULL AND p.tenant_id <> '')`,
        );
        out[table] = Number(r.rows[0]?.n ?? 0);
        // TK-W3-2 — NULL rows whose parent is gone or names no tenant.
        const u = await pool.query<{ n: string }>(
          `SELECT count(*) AS n FROM ${table} c WHERE c.tenant_id IS NULL AND NOT EXISTS (SELECT 1 FROM ${parent.table} p WHERE p.${parent.key} = c.${parent.key} AND p.tenant_id IS NOT NULL AND p.tenant_id <> '')`,
        );
        out[`${table}.unfillable`] = Number(u.rows[0]?.n ?? 0);
      }
      return out;
    },

    async appendAudit(input) {
      await pool.query(
        `INSERT INTO audit_log (audit_id, timestamp, principal_id, action, resource, outcome, payload, tenant_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          randomUUID(), input.timestamp, input.principalId ?? null,
          input.action, input.resource ?? null, input.outcome ?? null,
          input.payload ?? null, auditTenantOf(input),
        ],
      );
    },

    async listAudit(filter) {
      const { sql, params } = buildListAuditQuery(filter);
      const { rows } = await pool.query<{
        audit_id: string;
        timestamp: string;
        principal_id: string | null;
        action: string;
        resource: string | null;
        outcome: string | null;
        payload: unknown;
        tenant_id: string | null;
      }>(sql, params);
      return rows.map((r) => ({
        auditId: r.audit_id,
        timestamp: r.timestamp,
        action: r.action,
        ...(r.principal_id !== null ? { principalId: r.principal_id } : {}),
        ...(r.resource !== null ? { resource: r.resource } : {}),
        ...(r.outcome !== null ? { outcome: r.outcome } : {}),
        ...(r.payload !== null && r.payload !== undefined ? { payload: r.payload } : {}),
        ...(r.tenant_id !== null && r.tenant_id !== undefined ? { tenantId: r.tenant_id } : {}),
      }));
    },

    async getInvocation({ runId, nodeId, attempt, invocationId }) {
      const { rows } = await pool.query<{ result: unknown }>(
        `SELECT result FROM invocation_log
         WHERE run_id = $1 AND node_id = $2 AND attempt = $3 AND invocation_id = $4`,
        [runId, nodeId, attempt, invocationId],
      );
      return rows[0]?.result ?? null;
    },

    async getInvocationLlmCacheKey({ runId, nodeId, attempt, invocationId }) {
      const { rows } = await pool.query<{ k: string | null }>(
        `SELECT llm_cache_key AS k FROM invocation_log
         WHERE run_id = $1 AND node_id = $2 AND attempt = $3 AND invocation_id = $4`,
        [runId, nodeId, attempt, invocationId],
      );
      return rows[0]?.k ?? null;
    },

    // ADR 0549 P3 — the retry-stable read (RFC 0150 §B). Newest outcome for the
    // logical effect identity, whatever attempt produced it.
    async getLatestInvocation({ runId, nodeId, invocationId }) {
      const { rows } = await pool.query<{ result: unknown }>(
        `SELECT result FROM invocation_log
         WHERE run_id = $1 AND node_id = $2 AND invocation_id = $3
         ORDER BY attempt DESC LIMIT 1`,
        [runId, nodeId, invocationId],
      );
      return rows[0]?.result ?? null;
    },

    async putInvocation({ runId, nodeId, attempt, invocationId }, result, opts) {
      // `presented_key` keeps the stored value when an update carries none —
      // the same property the sqlite twin gets from its COALESCE.
      await childWrite(runId, () => pool.query(
        `INSERT INTO invocation_log (run_id, node_id, attempt, invocation_id, result, created_at, presented_key, llm_cache_key, tenant_id)
         VALUES ($1,$2,$3,$4,$5,NOW(),$6,$7,(SELECT tenant_id FROM runs WHERE run_id = $1))
         ON CONFLICT (run_id, node_id, attempt, invocation_id) DO UPDATE SET
           result = EXCLUDED.result,
           created_at = EXCLUDED.created_at,
           presented_key = COALESCE(EXCLUDED.presented_key, invocation_log.presented_key),
           llm_cache_key = COALESCE(EXCLUDED.llm_cache_key, invocation_log.llm_cache_key)`,
        [runId, nodeId, attempt, invocationId, jsonbParam(result), opts?.presentedKey ?? null, opts?.llmCacheKey ?? null],
      ));
    },
    async claimInvocation({ runId, nodeId, invocationId }, { nowMs, staleAfterMs }) {
      // ONE statement: `INSERT … ON CONFLICT DO UPDATE … WHERE` is atomic, so the
      // insert-if-absent and the stale-takeover cannot interleave between two
      // instances. `rowCount > 0` iff THIS caller now holds the claim.
      const res = await childWrite(runId, () => pool.query(
        `INSERT INTO invocation_claim (run_id, node_id, invocation_id, claimed_at, tenant_id)
         VALUES ($1,$2,$3,$4,(SELECT tenant_id FROM runs WHERE run_id = $1))
         ON CONFLICT (run_id, node_id, invocation_id) DO UPDATE SET claimed_at = $4
           WHERE invocation_claim.claimed_at < $5`,
        [runId, nodeId, invocationId, nowMs, nowMs - staleAfterMs],
      ));
      return (res.rowCount ?? 0) > 0;
    },
    async releaseInvocationClaim({ runId, nodeId, invocationId }) {
      await pool.query(
        `DELETE FROM invocation_claim WHERE run_id = $1 AND node_id = $2 AND invocation_id = $3`,
        [runId, nodeId, invocationId],
      );
    },

    // ADR 0591 — plain INSERT with NO `ON CONFLICT DO UPDATE`. The upsert just
    // above is correct for the memo table; here an overwrite would destroy the
    // very evidence the row exists to preserve. A duplicate `escape_seq` SHOULD
    // raise rather than silently collapse.
    async appendEffectEscape({ runId, nodeId, invocationId, effectKind, createdAt }) {
      await childWrite(runId, () => pool.query(
        // ADR 1185 ISO-9 — `tenant_id` is the run's, read in the same statement.
        `INSERT INTO effect_escape_ledger
           (run_id, node_id, invocation_id, effect_kind, created_at, tenant_id)
         VALUES ($1,$2,$3,$4,$5,(SELECT r.tenant_id FROM runs r WHERE r.run_id = $1))`,
        [runId, nodeId, invocationId, effectKind, createdAt],
      ));
    },

    async listRunEffects(runId) {
      // See the sqlite twin: `result IS NOT NULL` excludes the `__pending__`
      // placeholder the atomic claim writes, so an in-flight claim is not
      // projected as a completed effect.
      const res = await pool.query(
        `SELECT node_id AS "nodeId", attempt, invocation_id AS "invocationId",
                presented_key AS "presentedKey", llm_cache_key AS "llmCacheKey",
                (result IS NOT NULL) AS completed, created_at AS at
           FROM invocation_log
          WHERE run_id = $1
            -- ADR 1002 native lane: a locator row is lane metadata, not an effect.
            AND (result IS NULL OR result->>'kind' IS DISTINCT FROM 'openwop-app.google-native-locator')
          ORDER BY created_at, node_id, attempt`,
        [runId],
      );
      return res.rows.map((r: { nodeId: string; attempt: number; invocationId: string; presentedKey: string | null; llmCacheKey: string | null; completed: boolean; at: unknown }) => ({
        nodeId: r.nodeId,
        attempt: Number(r.attempt),
        invocationId: r.invocationId,
        ...(r.presentedKey ? { presentedKey: r.presentedKey } : {}),
        ...(r.llmCacheKey ? { llmCacheKey: r.llmCacheKey } : {}),
        completed: Boolean(r.completed),
        at: r.at instanceof Date ? r.at.toISOString() : String(r.at),
      }));
    },

    async listEffectEscapes(runId) {
      const res = await pool.query(
        `SELECT invocation_id AS "invocationId", node_id AS "nodeId", COUNT(*)::int AS count
           FROM effect_escape_ledger
          WHERE run_id = $1
          GROUP BY invocation_id, node_id
          ORDER BY invocation_id`,
        [runId],
      );
      return res.rows as Array<{ invocationId: string; nodeId: string; count: number }>;
    },

    async upsertEncryptedSecret(credentialRef, encryptedRecordJson, now) {
      // Backend signature stays flat (no tenantId) — sqlite has the same
      // shape. The byok_secrets table has tenant_id with a __global__
      // default so legacy callers keep working. KMS-encrypted per-tenant
      // BYOK (P3.4) writes via a different path that respects tenantId.
      await pool.query(
        `INSERT INTO byok_secrets (credential_ref, tenant_id, encrypted_record, created_at, updated_at)
         VALUES ($1, '__global__', $2, $3, $3)
         ON CONFLICT (tenant_id, credential_ref) DO UPDATE SET
           encrypted_record = EXCLUDED.encrypted_record,
           updated_at = EXCLUDED.updated_at`,
        [credentialRef, encryptedRecordJson, now],
      );
    },

    async getEncryptedSecret(credentialRef) {
      const { rows } = await pool.query<{ encrypted_record: string }>(
        `SELECT encrypted_record FROM byok_secrets WHERE tenant_id = '__global__' AND credential_ref = $1`,
        [credentialRef],
      );
      return rows[0]?.encrypted_record ?? null;
    },

    async compareAndSwapEncryptedSecret(credentialRef, expectedRecordJson, nextRecordJson, now) {
      const res = await pool.query(
        `UPDATE byok_secrets SET encrypted_record = $3, updated_at = $4
          WHERE tenant_id = '__global__' AND credential_ref = $1 AND encrypted_record = $2`,
        [credentialRef, expectedRecordJson, nextRecordJson, now],
      );
      return (res.rowCount ?? 0) === 1;
    },

    async deleteSecret(credentialRef) {
      await pool.query(
        `DELETE FROM byok_secrets WHERE tenant_id = '__global__' AND credential_ref = $1`,
        [credentialRef],
      );
    },

    async listSecretRefs() {
      const { rows } = await pool.query<{ credential_ref: string }>(
        `SELECT credential_ref FROM byok_secrets WHERE tenant_id = '__global__' ORDER BY credential_ref ASC`,
      );
      return rows.map((r) => r.credential_ref);
    },

    async upsertTenantSecret(tenantId, credentialRef, encryptedRecordJson, now, expiresAt) {
      // ADR 1202 — the upsert always writes `expires_at`, so a rewrite without
      // one (every signed-in write) clears any expiry the row had.
      await pool.query(
        `INSERT INTO byok_secrets (credential_ref, tenant_id, encrypted_record, created_at, updated_at, expires_at)
         VALUES ($1, $2, $3, $4, $4, $5::timestamptz)
         ON CONFLICT (tenant_id, credential_ref) DO UPDATE SET
           encrypted_record = EXCLUDED.encrypted_record,
           updated_at = EXCLUDED.updated_at,
           expires_at = EXCLUDED.expires_at`,
        [credentialRef, tenantId, encryptedRecordJson, now, expiresAt ?? null],
      );
    },

    async getTenantSecret(tenantId, credentialRef) {
      const { rows } = await pool.query<{ encrypted_record: string }>(
        `SELECT encrypted_record FROM byok_secrets
          WHERE tenant_id = $1 AND credential_ref = $2 AND (expires_at IS NULL OR expires_at > $3::timestamptz)`,
        [tenantId, credentialRef, new Date().toISOString()],
      );
      return rows[0]?.encrypted_record ?? null;
    },

    async getTenantSecretWithExpiry(tenantId, credentialRef) {
      const { rows } = await pool.query<{ encrypted_record: string; expires_at: Date | string | null }>(
        `SELECT encrypted_record, expires_at FROM byok_secrets
          WHERE tenant_id = $1 AND credential_ref = $2 AND (expires_at IS NULL OR expires_at > $3::timestamptz)`,
        [tenantId, credentialRef, new Date().toISOString()],
      );
      const row = rows[0];
      if (!row) return null;
      const exp = row.expires_at;
      return { encryptedRecord: row.encrypted_record, expiresAt: exp === null ? null : new Date(exp).toISOString() };
    },

    async purgeExpiredTenantSecrets(nowIso, limit) {
      // Never the `__global__` partition: tenant rows only, expired only. Two
      // steps (pick a bounded batch, then delete it) so no row-value IN is
      // needed; the delete re-checks the expiry, so a row re-set in between
      // (new expiry) survives. `expires_at <= $n` already excludes NULL rows;
      // no `IS NOT NULL` beside it, because pg-mem answers that conjunction
      // through the index as empty (MEASURED).
      const { rows } = await pool.query<{ tenant_id: string; credential_ref: string }>(
        `SELECT tenant_id, credential_ref FROM byok_secrets
          WHERE expires_at <= $1::timestamptz AND tenant_id <> '__global__'
          LIMIT $2`,
        [nowIso, limit],
      );
      if (rows.length === 0) return 0;
      // Grade fix ANS-1 — delete exactly the picked (tenant, ref) PAIRS. The
      // earlier `tenant_id = ANY($1) AND credential_ref = ANY($2)` matched the
      // cross product of the batch's tenants and refs, so one call could delete
      // more than `limit` rows. One parameter pair per row, OR-ed (pg-mem has no
      // row-value IN and no multi-array unnest).
      const pairs = rows.map((_, i) => `(tenant_id = $${2 * i + 2} AND credential_ref = $${2 * i + 3})`).join(' OR ');
      const res = await pool.query(
        `DELETE FROM byok_secrets
          WHERE expires_at <= $1::timestamptz AND tenant_id <> '__global__' AND (${pairs})`,
        [nowIso, ...rows.flatMap((r) => [r.tenant_id, r.credential_ref])],
      );
      return res.rowCount ?? 0;
    },

    async deleteTenantSecret(tenantId, credentialRef) {
      await pool.query(
        `DELETE FROM byok_secrets WHERE tenant_id = $1 AND credential_ref = $2`,
        [tenantId, credentialRef],
      );
    },

    async listTenantSecretRefs(tenantId) {
      const { rows } = await pool.query<{ credential_ref: string }>(
        `SELECT credential_ref FROM byok_secrets
          WHERE tenant_id = $1 AND (expires_at IS NULL OR expires_at > $2::timestamptz) ORDER BY credential_ref ASC`,
        [tenantId, new Date().toISOString()],
      );
      return rows.map((r) => r.credential_ref);
    },

    async deleteAllTenantSecrets(tenantId) {
      const res = await pool.query(`DELETE FROM byok_secrets WHERE tenant_id = $1`, [tenantId]);
      return res.rowCount ?? 0;
    },

    async deleteRun(runId) {
      const client = await pool.connect();
      try {
        await beginTenantTx(client, 'deleteRun');
        // ADR 0889 EVD-2 — the tool-boundary capture is keyed by the run's TENANT,
        // so read it before the run row goes.
        const owner = await client.query<{ tenant_id: string }>(`SELECT tenant_id FROM runs WHERE run_id = $1`, [runId]);
        const tid = owner.rows[0]?.tenant_id;
        // ADR 1222 D1 (verification 2026-12-14) — a run this caller cannot see
        // deletes nothing. Under enforcement another tenant's run reads as absent,
        // and the child tables that are not enforced (events, interrupts, …) would
        // otherwise lose that run's rows to a delete by id from the wrong tenant.
        if (!tid) { await client.query('COMMIT'); return false; }
        // ADR 1222 D1 — every child from the one list (SQL tables and the
        // run-keyed kv rows: variables, channels, agent stamp, artifacts,
        // clarification checkpoints, the ADR 0889 tool-boundary capture).
        await deleteRunChildrenPg(client, [{ runId, tenantId: tid }]);
        // ADR 1124 D1 — a deleted run appends no event, so retire its requests here.
        await stampDeletedRunRequests(client, tid, runId);
        const rr = await client.query(`DELETE FROM runs WHERE run_id = $1`, [runId]);
        await client.query('COMMIT');
        return (rr.rowCount ?? 0) > 0;
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    },

    // ── run dispatch lease (multi-instance crash recovery) ──
    async setRunDispatchLease(runId, owner, leaseExpiresAt) {
      // Best-effort stamp; a missing run updates 0 rows (no-op). Does NOT
      // touch updated_at — the lease is a dispatch-control column, orthogonal
      // to the run's logical updated_at.
      await pool.query(
        `UPDATE runs SET dispatch_owner = $2, dispatch_lease_expires_at = $3
          WHERE run_id = $1`,
        [runId, owner, leaseExpiresAt],
      );
    },

    async claimRunExecution(runId, owner, nowMs, leaseExpiresAt, seen) {
      // ADR 0740 — the EXECUTION CLAIM. Predicate kept IDENTICAL to the sqlite
      // arm; see `Storage.claimRunExecution` for why each disjunct exists. A
      // single UPDATE takes the row lock, so two contenders serialise and the
      // second re-evaluates the predicate against the first one's write.
      const values: unknown[] = [runId, owner, nowMs, leaseExpiresAt];
      let unchanged = '';
      if (seen) {
        values.push(seen.status);
        unchanged = `AND status = $${values.length}`;
        if (seen.schedulerSnapshot === undefined) unchanged += ' AND scheduler_snapshot IS NULL';
        else {
          values.push(seen.schedulerSnapshot);
          unchanged += ` AND scheduler_snapshot = $${values.length}`;
        }
      }
      const res = await pool.query(
        `UPDATE runs SET dispatch_owner = $2, dispatch_lease_expires_at = $4${seen ? ", status = 'running'" : ''}
          WHERE run_id = $1 ${unchanged}
            AND status NOT IN ('completed', 'failed', 'cancelled')
            AND (
              dispatch_owner IS NULL
              OR dispatch_lease_expires_at IS NULL
              OR dispatch_lease_expires_at < $3
              OR status IN ('paused', 'waiting-approval', 'waiting-input', 'waiting-external')
            )`,
        values,
      );
      if ((res.rowCount ?? 0) > 0) return 'claimed';
      const row = await pool.query<{ status: string }>(`SELECT status FROM runs WHERE run_id = $1`, [runId]);
      const status = row.rows[0]?.status;
      if (status === undefined) return 'missing';
      return (RUN_FINAL_STATUSES as readonly string[]).includes(status) ? 'not-runnable' : 'held';
    },

    async renewRunDispatchLeaseIfOwner(runId, owner, leaseExpiresAt) {
      // ADR 0585 P0b — the RENEWAL form: same UPDATE plus `AND dispatch_owner
      // = $2`. `rowCount` is 0 when the run is gone OR the owner moved on; the
      // caller cannot distinguish those and must not try to, because both mean
      // "this instance no longer owns this run".
      const res = await pool.query(
        `UPDATE runs SET dispatch_lease_expires_at = $3
          WHERE run_id = $1 AND dispatch_owner = $2`,
        [runId, owner, leaseExpiresAt],
      );
      return (res.rowCount ?? 0) > 0;
    },

    async runLogClosedBy(runId) {
      const { rows } = await pool.query<{ type: string }>(
        `SELECT type FROM events WHERE run_id = $1 AND type = ANY($2) LIMIT 1`,
        [runId, TERMINAL_RUN_EVENT_TYPES],
      );
      return rows[0]?.type ?? null;
    },

    async claimOrphanedRuns(workerId, nowMs, staleBeforeIso, leaseMs, limit) {
      // Multi-instance-safe atomic claim: the inner SELECT picks orphaned runs
      // (pending/running, created before the grace window, lease absent or
      // expired) and takes a row lock with FOR UPDATE SKIP LOCKED so concurrent
      // re-dispatchers on other instances skip rows already being claimed; the
      // outer UPDATE stamps a fresh lease and RETURNs the claimed rows in one
      // statement. `created_at` is TIMESTAMPTZ, so compare against the ISO
      // stale-before bound cast to timestamptz.
      const { rows } = await pool.query<Row>(
        `UPDATE runs
            SET dispatch_owner = $1,
                dispatch_lease_expires_at = $2,
                updated_at = NOW()
          WHERE run_id IN (
            SELECT run_id FROM runs
             WHERE status IN ('pending','running')
               AND created_at < $3::timestamptz
               AND (dispatch_lease_expires_at IS NULL OR dispatch_lease_expires_at < $4)
             ORDER BY created_at ASC
             LIMIT $5
             FOR UPDATE SKIP LOCKED
          )
          RETURNING *`,
        [workerId, nowMs + leaseMs, staleBeforeIso, nowMs, limit],
      );
      return rows.map(rowToRun);
    },

    async claimDispatchOutbox(workerId, nowMs, leaseMs, limit) {
      // Same multi-instance-safe shape as claimDueWebhookDeliveries: the inner
      // SELECT takes FOR UPDATE SKIP LOCKED row locks so a concurrent claimer
      // on another instance skips rows this one is taking, and the outer UPDATE
      // stamps the lease + RETURNs in one statement.
      const { rows } = await pool.query<Row>(
        `UPDATE dispatch_outbox
            SET claimed_by = $1, claim_expires_at = $2, updated_at = $3
          WHERE run_id IN (
            SELECT run_id FROM dispatch_outbox
             WHERE status = 'pending'
               AND next_attempt_at <= $4
               AND (claim_expires_at IS NULL OR claim_expires_at < $4)
             ORDER BY next_attempt_at ASC
             LIMIT $5
             FOR UPDATE SKIP LOCKED
          )
          RETURNING *`,
        [workerId, nowMs + leaseMs, new Date(nowMs).toISOString(), nowMs, limit],
      );
      return rows.map(rowToDispatchOutbox);
    },

    async getDispatchOutbox(runId) {
      const { rows } = await pool.query<Row>(
        `SELECT * FROM dispatch_outbox WHERE run_id = $1`,
        [runId],
      );
      return rows[0] ? rowToDispatchOutbox(rows[0]) : null;
    },

    async completeDispatchOutbox(runId) {
      await pool.query(`DELETE FROM dispatch_outbox WHERE run_id = $1`, [runId]);
    },

    async rescheduleDispatchOutbox(runId, nextAttemptAt, dead, error) {
      await pool.query(
        `UPDATE dispatch_outbox
            SET attempts = attempts + 1,
                status = $2,
                next_attempt_at = $3,
                last_error = $4,
                claimed_by = NULL,
                claim_expires_at = NULL,
                updated_at = $5
          WHERE run_id = $1`,
        [runId, dead ? 'dead' : 'pending', nextAttemptAt, error, new Date().toISOString()],
      );
    },

    // ── ADR 0551 P2 — operator projection + redrive ──

    async dispatchOutboxStats() {
      // ONE round trip. Aggregates over the whole table, never over a capped
      // page — a count taken from a listing under-reports exactly when the
      // backlog is deep enough for an operator to be looking at it.
      const { rows } = await pool.query<Row>(
        `SELECT
            COUNT(*) FILTER (WHERE status = 'pending') AS pending,
            COUNT(*) FILTER (WHERE status = 'dead')    AS dead,
            MIN(created_at) FILTER (WHERE status = 'pending') AS oldest_pending
           FROM dispatch_outbox`,
      );
      const r = rows[0];
      return {
        pending: Number(r?.pending ?? 0),
        dead: Number(r?.dead ?? 0),
        oldestPendingCreatedAt: (r?.oldest_pending as string | null) ?? null,
      };
    },

    async listDispatchOutbox({ status, limit }) {
      const { rows } = await pool.query<Row>(
        `SELECT * FROM dispatch_outbox WHERE status = $1 ORDER BY created_at DESC LIMIT $2`,
        [status, limit],
      );
      return rows.map(rowToDispatchOutbox);
    },

    async redriveDispatchOutbox(runId, nextAttemptAt, reason) {
      // The CAS: `status = 'dead'` is in the WHERE of the writing statement, so
      // two concurrent redrives of one row yield exactly one `rowCount = 1`.
      const result = await pool.query(
        `UPDATE dispatch_outbox
            SET status = 'pending',
                attempts = 0,
                next_attempt_at = $2,
                last_error = $3,
                claimed_by = NULL,
                claim_expires_at = NULL,
                updated_at = $4
          WHERE run_id = $1 AND status = 'dead'`,
        [runId, nextAttemptAt, reason, new Date().toISOString()],
      );
      return (result.rowCount ?? 0) > 0;
    },

    async insertAnnotation(record) {
      await childWrite(record.runId, () => pool.query(
        `INSERT INTO annotations (annotation_id, run_id, tenant_id, payload, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [record.annotationId, record.runId, record.tenantId, jsonbStringify(record.payload), record.createdAt],
      ));
    },

    async listAnnotations(runId) {
      const res = await pool.query<{ annotation_id: string; run_id: string; tenant_id: string; payload: unknown; created_at: string }>(
        `SELECT annotation_id, run_id, tenant_id, payload, created_at FROM annotations WHERE run_id = $1 ORDER BY created_at ASC`,
        [runId],
      );
      return res.rows.map((r) => ({
        annotationId: r.annotation_id,
        runId: r.run_id,
        tenantId: r.tenant_id,
        payload: r.payload,
        createdAt: r.created_at,
      }));
    },

    async pruneTerminalRuns(cutoffIso, limit, opts) {
      // ADR 0287 — whole-run retention: terminal runs past the cutoff go WITH
      // all their children in one transaction (never event-thinning under a
      // kept run). Racing instances may select overlapping batches; the second
      // instance's deletes no-op — idempotent, counts best-effort. The terminal
      // set is the SDK's wire constant — no hand-kept list to drift.
      const TERMINAL = [...TERMINAL_RUN_STATUSES];
      const client = await pool.connect();
      try {
        await beginTenantTx(client, 'pruneTerminalRuns', { hostJob: 'retention-prune' });
        // ADR 1172 correction (grade-workflows) — the same keeps the run-
        // retention sweeper honours, in the selection itself so kept rows never
        // fill the batch: a held tenant, a pinned run, a live fork's source.
        const picked = await client.query<{ run_id: string; tenant_id: string }>(
          `SELECT r.run_id, r.tenant_id FROM runs r ${prunableRunWhere('$1', '$2', '$4')} ORDER BY r.updated_at ASC LIMIT $3`,
          [TERMINAL, cutoffIso, limit, [...(opts?.heldTenantIds ?? [])]],
        );
        const runIds = picked.rows.map((r) => r.run_id);
        if (runIds.length === 0) {
          await client.query('COMMIT');
          return { runs: 0, childRows: 0 };
        }
        // ADR 1222 D1 — every child from the one list, SQL and kv. The kv rows
        // include the run ARTIFACTS (ADR 0287 correction: 48k orphans-in-waiting
        // found in prod 2026-07-15 before they retired with their run), the
        // clarification checkpoints and the tool-boundary capture.
        const removed = await deleteRunChildrenPg(client, picked.rows.map((r) => ({ runId: r.run_id, tenantId: r.tenant_id })));
        const childRows = Object.values(removed).reduce((a, b) => a + b, 0);
        for (const { run_id: rid, tenant_id: tid } of picked.rows) {
          await stampDeletedRunRequests(client, tid, rid); // ADR 1124 D1
        }
        const rr = await client.query(`DELETE FROM runs WHERE run_id = ANY($1::text[])`, [runIds]);
        await client.query('COMMIT');
        return { runs: rr.rowCount ?? 0, childRows };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },

    async walkRunChildRuns(table, afterRunId, limit) {
      if (!isRunChildTable(table)) throw new Error(`walkRunChildRuns: not a run-child table: ${String(table).slice(0, 60)}`);
      const n = Math.max(1, Math.min(Math.floor(limit), 10_000));
      const client = await pool.connect();
      try {
        await beginTenantTx(client, 'walkRunChildRuns', { hostJob: 'run-child-integrity-gauge' });
        const { rows } = await client.query<{ run_id: string; live: boolean }>(walkRunChildRunsSql(table, '$1', '$2'), [afterRunId, n]);
        await client.query('COMMIT');
        return rows.map((r) => ({ runId: r.run_id, live: r.live === true }));
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },

    async cleanRunChildOrphans(table, runIds, opts) {
      if (!isRunChildTable(table)) throw new Error(`cleanRunChildOrphans: not a run-child table: ${String(table).slice(0, 60)}`);
      if (runIds.length === 0) return { rows: 0, held: 0 };
      if (runIds.length > RUN_CHILD_CLEAN_MAX_IDS) throw new Error(`cleanRunChildOrphans: at most ${RUN_CHILD_CLEAN_MAX_IDS} run ids`);
      const holds = opts.heldTenants.length > 0;
      // The row may go: no hold exists, or its tenant is known and not held.
      // Every run-child table carries tenant_id on both backends (ADR 1165,
      // the effect-ledger migration, and the three created with it).
      const may = !holds ? 'TRUE' : `(${table}.tenant_id IS NOT NULL AND ${table}.tenant_id <> ALL($2::text[]))`;
      const gone = `${table}.run_id = ANY($1::text[]) AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.run_id = ${table}.run_id)`;
      const params: unknown[] = holds ? [runIds, opts.heldTenants] : [runIds];
      const client = await pool.connect();
      try {
        await beginTenantTx(client, 'cleanRunChildOrphans', { hostJob: 'orphan-cleanup' });
        const { rows } = await client.query<{ rows: string; held: string }>(
          `SELECT count(*) FILTER (WHERE ${may}) AS rows, count(*) FILTER (WHERE NOT (${may})) AS held FROM ${table} WHERE ${gone}`, params);
        let n = Number(rows[0]?.rows ?? 0);
        const held = Number(rows[0]?.held ?? 0);
        if (!opts.dryRun && n > 0) n = (await client.query(`DELETE FROM ${table} WHERE ${gone} AND ${may}`, params)).rowCount ?? 0;
        await client.query('COMMIT');
        return { rows: n, held };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },

    async pruneWebhookDeliveries(cutoffMs) {
      const r = await pool.query(
        `DELETE FROM webhook_deliveries WHERE status IN ('delivered','dead') AND updated_at < $1`,
        [cutoffMs],
      );
      return r.rowCount ?? 0;
    },

    async countPrunableEngineRows(cutoffIso, cutoffMs, opts) {
      // The same predicates as the two prunes above, counted.
      const runs = await pool.query<{ n: string }>(
        `SELECT COUNT(*) AS n FROM runs r ${prunableRunWhere('$1', '$2', '$3')}`,
        [[...TERMINAL_RUN_STATUSES], cutoffIso, [...(opts?.heldTenantIds ?? [])]],
      );
      const deliveries = await pool.query<{ n: string }>(
        `SELECT COUNT(*) AS n FROM webhook_deliveries WHERE status IN ('delivered','dead') AND updated_at < $1`,
        [cutoffMs],
      );
      return { terminalRuns: Number(runs.rows[0]?.n ?? 0), webhookDeliveries: Number(deliveries.rows[0]?.n ?? 0) };
    },

    async countTenantData(tenantId, { budgetMs = 10_000, perCountMs = 3_000 } = {}) {
      const deadline = Date.now() + budgetMs;
      const tables = await tenantScopedTablesPg(pool);
      const out: Record<string, number> = {};
      const unread: string[] = [];
      // One short transaction per table: a timed-out count spoils only itself, and no
      // connection or snapshot is held across the whole walk.
      const count = async (table: string, sql: string): Promise<void> => {
        const left = Math.min(deadline - Date.now(), perCountMs);
        if (left <= 0) { unread.push(table); return; }
        const client = await pool.connect();
        try {
          await beginTenantTx(client, 'countTenantData', { tenantId, hostJob: 'tenant-teardown' });
          await client.query(`SELECT set_config('statement_timeout', $1, true)`, [String(Math.max(1, Math.floor(left)))]);
          const { rows } = await client.query<{ n: string }>(sql, [tenantId]);
          await client.query('COMMIT');
          const n = Number(rows[0]?.n ?? 0);
          if (n > 0) out[table] = n;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          if ((err as { code?: string }).code !== '57014') throw err; // only a timed-out count is "unread"
          unread.push(table);
        } finally {
          client.release();
        }
      };
      // Table names come from information_schema or a constant (trusted), quoted defensively.
      for (const t of tables) await count(t, `SELECT COUNT(*) AS n FROM "${t.replace(/"/g, '""')}" WHERE tenant_id = $1`);
      for (const [t, key, parent] of TENANT_COUNT_CHILDREN) await count(t, `SELECT COUNT(*) AS n FROM ${t} WHERE ${key} IN (SELECT ${key} FROM ${parent} WHERE tenant_id = $1)`);
      return { rows: out, unread };
    },

    async deleteAllTenantData(tenantId) {
      // ADR 0284 — introspection-complete teardown, the delete twin of
      // `reassignTenant` below (same doctrine: every `tenant_id` table is covered
      // by construction — the previous hand-kept 7-table list silently orphaned
      // chat, user_agents, webhooks, messaging, and the usage meters). `audit_log`
      // is exempt from introspection (ADR 1165 `isTenantBulkTable`) — security
      // events persist past deletion BY DESIGN. The run's child tables carry a
      // `tenant_id` too (ADR 1165) but are exempt as well (STO-1: unindexed, a
      // full scan): the run_id-keyed cascade below is what removes them. Children without `tenant_id`
      // (run-/session-/subscription-keyed) are cascaded explicitly first.
      const tables = await tenantScopedTablesPg(pool);
      const client = await pool.connect();
      try {
        await beginTenantTx(client, 'deleteAllTenantData', { tenantId, hostJob: 'tenant-teardown' });
        const runRows = await client.query<{ run_id: string }>(
          `SELECT run_id FROM runs WHERE tenant_id = $1`,
          [tenantId],
        );
        const runIds = runRows.rows.map((r) => r.run_id);
        let events = 0;
        let interrupts = 0;
        let otherRows = 0;
        {
          // ADR 1222 D1 — every child from the one list. Before it, teardown
          // named six of the eight tables and three of the run-keyed kv rows,
          // so a tenant's run artifacts and clarification checkpoints (no
          // tenant index) outlived the erasure.
          // NOTE: `idempotency` (the L1 HTTP response cache) is key-only BY DESIGN
          // on both backends — no run/tenant linkage exists to cascade on. Its rows
          // age out via `pruneIdempotencyByPrefix` retention.
          const removed = await deleteRunChildrenPg(client, runIds.map((runId) => ({ runId, tenantId })), { tenantWide: tenantId });
          events = removed.events;
          interrupts = removed.interrupts;
          otherRows += Object.entries(removed).reduce((a, [t, n]) => (t === 'events' || t === 'interrupts' ? a : a + n), 0);
        }
        const sessionRows = await client.query<{ session_id: string }>(
          `SELECT session_id FROM chat_sessions WHERE tenant_id = $1`,
          [tenantId],
        );
        if (sessionRows.rows.length > 0) {
          const mr = await client.query(`DELETE FROM chat_messages WHERE session_id = ANY($1::text[])`, [sessionRows.rows.map((r) => r.session_id)]);
          otherRows += mr.rowCount ?? 0;
        }
        const hookRows = await client.query<{ subscription_id: string }>(
          `SELECT subscription_id FROM webhooks WHERE tenant_id = $1`,
          [tenantId],
        );
        if (hookRows.rows.length > 0) {
          const dr = await client.query(`DELETE FROM webhook_deliveries WHERE subscription_id = ANY($1::text[])`, [hookRows.rows.map((r) => r.subscription_id)]);
          otherRows += dr.rowCount ?? 0;
        }
        // ADR 1185 ISO-9 — a relay device's egress queue leaves with the device,
        // keyed by relay_id (its index), before the introspected delete below
        // removes the devices. `relay_outbound.tenant_id` is never the key
        // (`PARENT_TENANT_TABLES`: unindexed, and NULL on rows before mig 58).
        const relayRows = await client.query<{ relay_id: string }>(
          `SELECT relay_id FROM relay_devices WHERE tenant_id = $1`,
          [tenantId],
        );
        if (relayRows.rows.length > 0) {
          const ro = await client.query(`DELETE FROM relay_outbound WHERE relay_id = ANY($1::text[])`, [relayRows.rows.map((r) => r.relay_id)]);
          otherRows += ro.rowCount ?? 0;
        }
        const named: Record<string, number> = {};
        for (const t of tables) {
          // `t` comes from information_schema (trusted catalog), quoted defensively.
          const r = await client.query(`DELETE FROM "${t.replace(/"/g, '""')}" WHERE tenant_id = $1`, [tenantId]);
          named[t] = r.rowCount ?? 0;
        }
        // GEN-1c: introspection skips run_budget (a PARENT_TENANT_TABLES member: its
        // tenant_id is unindexed and NULL on rows older than ADR 1185 ISO-9), so
        // delete the tenant's buckets by the encoded-tenant predicate. Counts into otherRows.
        const budgetRows = await client.query<{ bucket: string }>(`SELECT bucket FROM run_budget`);
        for (const { bucket } of budgetRows.rows) {
          if (!runBudgetBucketBelongsTo(bucket, tenantId)) continue;
          const br = await client.query(`DELETE FROM run_budget WHERE bucket = $1`, [bucket]);
          otherRows += br.rowCount ?? 0;
        }
        await client.query('COMMIT');
        const take = (t: string): number => {
          const n = named[t] ?? 0;
          delete named[t];
          return n;
        };
        const result = {
          runs: take('runs'),
          events,
          interrupts,
          workflows: take('workflows'),
          secrets: take('byok_secrets'),
          notifications: take('notifications'),
          pushSubscriptions: take('push_subscriptions'),
          otherRows: otherRows + Object.values(named).reduce((a, b) => a + b, 0),
          tablesCovered: tables.length,
        };
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },

    async reassignTenant(fromTenant, toTenant, opts) {
      // ADR 0003 Phase 4c — adopt-migration (see sqlite/index.ts + tenantMigration.ts
      // for the full contract). ONE transaction: every `tenant_id` SQL table
      // (discovered by introspection — complete by construction) + a read-modify-
      // write of host-ext KV content rows (re-key tenantId/orgId === from),
      // EXCLUDING the tenant-key-encoding access-control scaffolding. Atomic +
      // idempotent (a re-run finds nothing under `from`).
      const tables = await tenantScopedTablesPg(pool);
      // ADR 1180 P7 — keys whose JSONB copy Postgres refused in an earlier run
      // of this transaction (see FoldKvJsonCopyRefused).
      const noCopy = new Set<string>();
      let copyNone = false;
      const uniqueKeys = await tenantUniqueKeysPg(pool);
      for (;;) {
        const client = await pool.connect();
        try {
          await beginTenantTx(client, 'reassignTenant', { hostJob: 'tenant-fold' });
          const counts: Record<string, number> = {};
          const foldCollisions: Record<string, number> = {};
          let analyticsOutboxReopened = 0;
          // ADR 1165 STO-1 — the runs this fold moves, for the run-child re-stamp below.
          let movedRunIds: string[] = [];
          // TK-W3-1 — the sessions and relay devices this fold moves, for the
          // parent-tenant re-stamp below.
          let movedSessionIds: string[] = [];
          let movedRelayIds: string[] = [];
          for (const t of tables) {
            // ADR 1175 — resolve unique-key collisions first, or the UPDATE below
            // throws and rolls back the whole fold. Counters are summed into the
            // destination row; any other row keeps the destination's copy.
            const qt = quoteIdent(t);
            // ADR 1203 D5 (2026-12-01 correction) — a typed table answers a
            // collision by its DECLARED policy, never the silent ADR 1175
            // destination-wins delete: `refuse` rolls the fold back,
            // `keep-destination` deletes the source row and counts it.
            const typedFold = typedTableFoldPolicy(t);
            if (typedFold !== undefined) {
              const plan = planFoldCollisions('postgres', t, fromTenant, toTenant, typedFold === 'refuse' ? 'count' : 'delete');
              const r = await client.query<{ n: string | number }>(plan.sql, plan.params);
              if (typedFold === 'refuse') {
                const n = Number(r.rows[0]?.n ?? 0);
                if (n > 0) throw foldConflictError(t, n);
              } else if ((r.rowCount ?? 0) > 0) {
                foldCollisions[t] = (foldCollisions[t] ?? 0) + (r.rowCount ?? 0);
              }
            }
            for (const others of typedFold !== undefined ? [] : uniqueKeys.get(t) ?? []) {
              const match = others.length ? others.map((col) => `d.${quoteIdent(col)} IS NOT DISTINCT FROM s.${quoteIdent(col)}`).join(' AND ') : 'TRUE';
              const sum = TENANT_FOLD_SUM_COLUMNS[t];
              if (sum) {
                await client.query(
                  `UPDATE ${qt} AS d SET ${sum.map((col) => `${quoteIdent(col)} = d.${quoteIdent(col)} + s.${quoteIdent(col)}`).join(', ')}
                     FROM ${qt} AS s WHERE d.tenant_id = $1 AND s.tenant_id = $2 AND ${match}`,
                  [toTenant, fromTenant],
                );
              }
              const dropped = await client.query(
                `DELETE FROM ${qt} AS s WHERE s.tenant_id = $2 AND EXISTS (SELECT 1 FROM ${qt} AS d WHERE d.tenant_id = $1 AND ${match})`,
                [toTenant, fromTenant],
              );
              if ((dropped.rowCount ?? 0) > 0) foldCollisions[t] = (foldCollisions[t] ?? 0) + (dropped.rowCount ?? 0);
            }
            if (t === 'runs') {
              const r = await client.query<{ run_id: string }>(
                `UPDATE runs SET tenant_id = $1 WHERE tenant_id = $2 RETURNING run_id`,
                [toTenant, fromTenant],
              );
              movedRunIds = r.rows.map((row) => row.run_id);
              counts[t] = r.rowCount ?? 0;
              continue;
            }
            if (t === 'analytics_event_outbox' && opts?.reopenAnalyticsOutbox) {
              // ADR 1192 PQ-N3 (review, PR #6455) — reopen INSIDE the fold
              // transaction, then re-key below: the exported rows come back
              // pending under `to` in one commit, so no exporter batch can run
              // between a reopen and the re-key and export them again under
              // `from` (whose files the caller purges next). A dead-lettered row
              // (exported_at at or past the floor) stays dead-lettered.
              const reopened = await client.query(
                `UPDATE analytics_event_outbox SET exported_at = NULL
                  WHERE tenant_id = $1 AND exported_at IS NOT NULL AND exported_at < $2::timestamptz`,
                [fromTenant, ANALYTICS_DEAD_LETTER_FLOOR],
              );
              analyticsOutboxReopened = reopened.rowCount ?? 0;
            }
            if (t === 'chat_sessions' || t === 'relay_devices') {
              const col = t === 'chat_sessions' ? 'session_id' : 'relay_id';
              const r = await client.query<Record<string, string>>(
                `UPDATE ${t} SET tenant_id = $1 WHERE tenant_id = $2 RETURNING ${col}`,
                [toTenant, fromTenant],
              );
              const ids = r.rows.map((row) => String(row[col]));
              if (t === 'chat_sessions') movedSessionIds = ids; else movedRelayIds = ids;
              counts[t] = r.rowCount ?? 0;
              continue;
            }
            // `t` comes from information_schema (trusted catalog), quoted defensively.
            const r = await client.query(
              `UPDATE "${t.replace(/"/g, '""')}" SET tenant_id = $1 WHERE tenant_id = $2`,
              [toTenant, fromTenant],
            );
            counts[t] = r.rowCount ?? 0;
          }
          // GEN-1c: introspection skips run_budget (PARENT_TENANT_TABLES; its tenant_id
          // is NULL on rows older than ADR 1185 ISO-9) — move
          // the tenant's buckets by rewriting the encoded-tenant segment; keep the
          // TARGET on a same-window collision (its own budget wins). Counts into `counts`.
          // Bounded to buckets that contain `from` (tenantFoldNeedles): the rewrite below
          // needs that substring, so no bucket it would move is dropped.
          const [fromNeedle, fromJsonNeedle] = tenantFoldNeedles(fromTenant);
          const budgetRows = await client.query<{ bucket: string; window_start: number; count: number }>(
            `SELECT bucket, window_start, count FROM run_budget WHERE strpos(bucket, $1) > 0`,
            [fromNeedle],
          );
          let runBudgetMoved = 0;
          for (const r of budgetRows.rows) {
            const nb = rekeyTenantSegment(r.bucket, fromTenant, toTenant);
            if (nb === r.bucket) continue;
            await client.query(
              `INSERT INTO run_budget (bucket, window_start, count, tenant_id) VALUES ($1, $2, $3, $4) ON CONFLICT (bucket) DO NOTHING`,
              [nb, r.window_start, r.count, toTenant],
            );
            await client.query(`DELETE FROM run_budget WHERE bucket = $1`, [r.bucket]);
            runBudgetMoved++;
          }
          if (runBudgetMoved > 0) counts.run_budget = runBudgetMoved;
          // host-ext KV: content re-key IN PLACE (tenantId/orgId value) + GEN-1b
          // tenant-embedded KEY move (primary PK rows + `hostextidx:` markers).
          // Excludes the access-control scaffolding in BOTH keyspaces (re-seeded at
          // the destination via ensurePersonalWorkspace, never moved). `planHostExtRekey`
          // decides each row's action purely; see tenantMigration.ts for the semantics.
          const now = new Date().toISOString();
          // Only rows whose key or value text contains `from` (tenantFoldNeedles
          // proves this is a superset of what planHostExtRekey rewrites). This used to read
          // the WHOLE table and parse every value on each adoption (KT-AUTH-2 follow-up).
          const kv = await client.query<{ k: string; v: string; ns: string | null; tenant_id: string | null; expires_at: string | null }>(
            `SELECT k, v, ns, tenant_id, expires_at FROM host_ext_kv
             WHERE k NOT LIKE 'hostext:access-orgs:%'    AND k NOT LIKE 'hostext:access-members:%'
               AND k NOT LIKE 'hostextidx:access-orgs:%' AND k NOT LIKE 'hostextidx:access-members:%'
               AND (strpos(k, $1) > 0 OR strpos(v, $2) > 0)`,
            [fromNeedle, fromJsonNeedle],
          );
          let hostExt = 0;
          let hostExtKeysRekeyed = 0;
          let hostExtKeysDeduped = 0;
          for (const row of kv.rows) {
            const action = planHostExtRekey(row.k, row.v, fromTenant, toTenant);
            if (action.kind === 'none') continue;
            // ADR 1180 P2 — a fold moves the row to `toTenant`, so a `tenant_id`
            // stamp of `fromTenant` moves with it (a stale stamp would name the
            // wrong tenant); `ns`/`expires_at` carry over, and `version` bumps.
            // KV-2 (grade-data): the stamp is computed in SQL from the row AS IT IS
            // NOW, never from the value read above. The ns/tenant backfill can stamp
            // the row between that read and this write, and writing the read value
            // back would put NULL over the backfill's stamp.
            // ADR 1180 P7 — the rewritten value's JSONB copy replaces the old one.
            const destKey = action.kind === 'value' ? row.k : action.k;
            const copy = !copyNone && !noCopy.has(destKey) && kvJsonCopyEligible(action.v);
            const foldWrite = async <R>(q: Promise<R>): Promise<R> => {
              try { return await q; } catch (err) {
                if (copy && isJsonbRefusal(err)) {
                  const code = typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string' ? String((err as { code: string }).code) : 'unknown';
                  throw new FoldKvJsonCopyRefused(destKey, code, Buffer.byteLength(action.v, 'utf8'));
                }
                throw err;
              }
            };
            if (action.kind === 'value') {
              await foldWrite(client.query(
                `UPDATE host_ext_kv SET v = $1, updated_at = $2,
                   tenant_id = CASE WHEN tenant_id = $4 THEN $5 ELSE tenant_id END,
                   version = version + 1,
                   v_json = ${kvJsonCopyExpr(1, 6)}
                 WHERE k = $3`,
                [action.v, now, row.k, fromTenant, toTenant, copy],
              ));
              hostExt++;
              continue;
            }
            // move: keep the destination's own row on collision (fold dedup), then
            // drop the source key either way. The new row's stamps come from the
            // source row as it is now (KV-2), not from the read above.
            const ins = await foldWrite(client.query(
              `INSERT INTO host_ext_kv (k, v, updated_at, ns, tenant_id, expires_at, version, v_json)
               SELECT $1, $2, $3, ns, CASE WHEN tenant_id = $5 THEN $6 ELSE tenant_id END, expires_at, 1, ${KV_JSON_COPY_OF_2}
                 FROM host_ext_kv WHERE k = $4
               ON CONFLICT (k) DO NOTHING`,
              [action.k, action.v, now, row.k, fromTenant, toTenant, copy],
            ));
            await client.query(`DELETE FROM host_ext_kv WHERE k = $1`, [row.k]);
            if ((ins.rowCount ?? 0) > 0) hostExtKeysRekeyed++; else hostExtKeysDeduped++;
          }

          // ADR 1165 STO-1/STO-2 — LAST, after `runs` moved: re-stamp the moved
          // runs' children by run_id (see restampRunChildrenPg).
          Object.assign(counts, await restampRunChildrenPg(client, toTenant, movedRunIds));
          // ADR 1185 ISO-9 — the same for the parent-tenant tables, from their
          // parents (which have all moved by now).
          Object.assign(counts, await restampParentTenantTablesPg(client, toTenant, movedRunIds, movedSessionIds, movedRelayIds));
          await client.query('COMMIT');
          if (Object.keys(foldCollisions).length > 0) log.info('tenant_fold_collisions', { foldCollisions });
          return {
            tables: counts,
            hostExt,
            hostExtKeysRekeyed,
            hostExtKeysDeduped,
            foldCollisions,
            ...(opts?.reopenAnalyticsOutbox ? { analyticsOutboxReopened } : {}),
            runs: counts.runs ?? 0,
            workflows: counts.workflows ?? 0,
            notifications: counts.notifications ?? 0,
            pushSubscriptions: counts.push_subscriptions ?? 0,
          };
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          if (err instanceof FoldKvJsonCopyRefused) {
            if (noCopy.size >= FOLD_KV_JSON_RETRIES) copyNone = true;
            noCopy.add(err.key);
            log.warn('kv_json_copy_refused_in_fold', { code: err.code, bytes: err.bytes, retrying: true });
            continue;
          }
          throw err;
        } finally {
          client.release();
        }
      }
    },

    async incrementManagedUsage(tenantId, providerId, dateUtc, inputTokens, outputTokens) {
      await pool.query(
        `INSERT INTO managed_provider_usage (tenant_id, date, provider_id, input_tokens, output_tokens)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, date, provider_id) DO UPDATE SET
           input_tokens  = managed_provider_usage.input_tokens  + EXCLUDED.input_tokens,
           output_tokens = managed_provider_usage.output_tokens + EXCLUDED.output_tokens`,
        [tenantId, dateUtc, providerId, inputTokens, outputTokens],
      );
    },

    async deleteManagedUsageForTenant(tenantId: string, alsoLike?: UsageLikeMatcher) {
      // ADR 0693 §4 — subject erasure. Every date, every provider, one bucket.
      // `alsoLike` additionally reaches the per-subject buckets a TENANT owns
      // (ADR 0697 follow-up); the pattern is composed by the caller and escaped
      // there, never interpreted here.
      const { rowCount } = alsoLike
        ? await pool.query(
          `DELETE FROM managed_provider_usage WHERE tenant_id = $1 OR tenant_id LIKE $2 ESCAPE $3`,
          [tenantId, alsoLike.pattern, alsoLike.escape])
        : await pool.query(
          `DELETE FROM managed_provider_usage WHERE tenant_id = $1`, [tenantId]);
      return rowCount ?? 0;
    },

    async sumManagedUsageForTenant(tenantId, providerId, dateUtc, alsoLike) {
      // ADR 0821 D2 — the tenant ceiling's read. SUM over the tenant's own row and
      // its participants' buckets; BIGINT sums come back as strings, hence Number().
      const { rows } = await pool.query<{ i: string | number; o: string | number }>(
        `SELECT COALESCE(SUM(input_tokens), 0) AS i, COALESCE(SUM(output_tokens), 0) AS o
           FROM managed_provider_usage
          WHERE date = $1 AND provider_id = $2 AND (tenant_id = $3 OR tenant_id LIKE $4 ESCAPE $5)`,
        [dateUtc, providerId, tenantId, alsoLike.pattern, alsoLike.escape],
      );
      return { inputTokens: Number(rows[0]?.i ?? 0), outputTokens: Number(rows[0]?.o ?? 0) };
    },

    async getManagedUsage(tenantId, providerId, dateUtc) {
      const { rows } = await pool.query<{ input_tokens: number; output_tokens: number }>(
        `SELECT input_tokens, output_tokens FROM managed_provider_usage
           WHERE tenant_id = $1 AND date = $2 AND provider_id = $3`,
        [tenantId, dateUtc, providerId],
      );
      const row = rows[0];
      if (!row) return { inputTokens: 0, outputTokens: 0 };
      // pg returns INTEGER as JS number; BIGINT would come back as string
      // (the daily cap is small enough that INTEGER suffices, but
      // belt-and-suspenders coerce in case a deployer widens the column).
      return {
        inputTokens: typeof row.input_tokens === 'number' ? row.input_tokens : Number(row.input_tokens),
        outputTokens: typeof row.output_tokens === 'number' ? row.output_tokens : Number(row.output_tokens),
      };
    },

    async deleteMediaUsageForTenant(tenantId: string, alsoLike?: UsageLikeMatcher) {
      // ADR 0693 §4 — subject erasure, media half.
      const { rowCount } = alsoLike
        ? await pool.query(
          `DELETE FROM media_provider_usage WHERE tenant_id = $1 OR tenant_id LIKE $2 ESCAPE $3`,
          [tenantId, alsoLike.pattern, alsoLike.escape])
        : await pool.query(
          `DELETE FROM media_provider_usage WHERE tenant_id = $1`, [tenantId]);
      return rowCount ?? 0;
    },

    async incrementMediaUsage(tenantId, dateUtc, ttsChars, sttBytes) {
      await pool.query(
        `INSERT INTO media_provider_usage (tenant_id, date, tts_chars, stt_bytes)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, date) DO UPDATE SET
           tts_chars = media_provider_usage.tts_chars + EXCLUDED.tts_chars,
           stt_bytes = media_provider_usage.stt_bytes + EXCLUDED.stt_bytes`,
        [tenantId, dateUtc, ttsChars, sttBytes],
      );
    },

    async listUsageForBucket(bucket) {
      // ADR 1170 P2 — DSAR export path. Exact bucket match, never a LIKE.
      const managed = await pool.query<{ provider_id: string; date: string; input_tokens: number | string; output_tokens: number | string }>(
        `SELECT provider_id, date, input_tokens, output_tokens FROM managed_provider_usage WHERE tenant_id = $1 ORDER BY date, provider_id`, [bucket]);
      const media = await pool.query<{ date: string; tts_chars: number | string; stt_bytes: number | string }>(
        `SELECT date, tts_chars, stt_bytes FROM media_provider_usage WHERE tenant_id = $1 ORDER BY date`, [bucket]);
      return {
        managed: managed.rows.map((r) => ({ providerId: r.provider_id, dateUtc: String(r.date), inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens) })),
        media: media.rows.map((r) => ({ dateUtc: String(r.date), ttsChars: Number(r.tts_chars), sttBytes: Number(r.stt_bytes) })),
      };
    },

    async getMediaUsage(tenantId, dateUtc) {
      const { rows } = await pool.query<{ tts_chars: number | string; stt_bytes: number | string }>(
        `SELECT tts_chars, stt_bytes FROM media_provider_usage WHERE tenant_id = $1 AND date = $2`,
        [tenantId, dateUtc],
      );
      const row = rows[0];
      if (!row) return { ttsChars: 0, sttBytes: 0 };
      // BIGINT comes back as a string from pg — coerce.
      return {
        ttsChars: typeof row.tts_chars === 'number' ? row.tts_chars : Number(row.tts_chars),
        sttBytes: typeof row.stt_bytes === 'number' ? row.stt_bytes : Number(row.stt_bytes),
      };
    },

    async incrementByokChatUsage(tenantId, providerId, dateUtc, inputTokens, outputTokens) {
      await pool.query(
        `INSERT INTO byok_chat_usage (tenant_id, provider_id, date_utc, input_tokens, output_tokens)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, provider_id, date_utc) DO UPDATE SET
           input_tokens  = byok_chat_usage.input_tokens  + EXCLUDED.input_tokens,
           output_tokens = byok_chat_usage.output_tokens + EXCLUDED.output_tokens`,
        [tenantId, providerId, dateUtc, inputTokens, outputTokens],
      );
    },

    async getByokChatUsage(tenantId, providerId, dateUtc) {
      const { rows } = await pool.query<{ input_tokens: number | string; output_tokens: number | string }>(
        `SELECT input_tokens, output_tokens FROM byok_chat_usage
           WHERE tenant_id = $1 AND provider_id = $2 AND date_utc = $3`,
        [tenantId, providerId, dateUtc],
      );
      const row = rows[0];
      if (!row) return { inputTokens: 0, outputTokens: 0 };
      // BIGINT comes back as a string from pg — coerce.
      return {
        inputTokens: typeof row.input_tokens === 'number' ? row.input_tokens : Number(row.input_tokens),
        outputTokens: typeof row.output_tokens === 'number' ? row.output_tokens : Number(row.output_tokens),
      };
    },

    // ── chat sessions (Phase 2C.1) ────────────────────────────────────
    async listChatSessions(tenantId, limit) {
      const r = await pool.query<{
        session_id: string;
        tenant_id: string;
        title: string;
        title_source: string | null;
        created_at: Date;
        updated_at: Date;
        message_count: number;
      }>(
        `SELECT session_id, tenant_id, title, title_source, created_at, updated_at, message_count
         FROM chat_sessions
         WHERE tenant_id = $1
         ORDER BY updated_at DESC
         LIMIT $2`,
        [tenantId, limit ?? 200],
      );
      return r.rows.map((row): ChatSessionRecord => ({
        sessionId: row.session_id,
        tenantId: row.tenant_id,
        title: row.title,
        ...(row.title_source ? { titleSource: row.title_source as ChatSessionRecord['titleSource'] } : {}),
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
        messageCount: row.message_count,
      }));
    },

    async createChatSession(record) {
      await pool.query(
        `INSERT INTO chat_sessions (session_id, tenant_id, title, title_source, created_at, updated_at, message_count)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          record.sessionId,
          record.tenantId,
          record.title,
          record.titleSource ?? null,
          record.createdAt,
          record.updatedAt,
          record.messageCount,
        ],
      );
    },

    async getChatSession(tenantId, sessionId) {
      const r = await pool.query<{
        session_id: string;
        tenant_id: string;
        title: string;
        title_source: string | null;
        created_at: Date;
        updated_at: Date;
        message_count: number;
      }>(
        `SELECT session_id, tenant_id, title, title_source, created_at, updated_at, message_count
         FROM chat_sessions
         WHERE tenant_id = $1 AND session_id = $2`,
        [tenantId, sessionId],
      );
      const row = r.rows[0];
      if (!row) return null;
      return {
        sessionId: row.session_id,
        tenantId: row.tenant_id,
        title: row.title,
        ...(row.title_source ? { titleSource: row.title_source as ChatSessionRecord['titleSource'] } : {}),
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
        messageCount: row.message_count,
      };
    },

    async updateChatSession(tenantId, sessionId, patch) {
      await pool.query(
        `UPDATE chat_sessions
            SET title         = COALESCE($3, title),
                title_source  = COALESCE($4, title_source),
                updated_at    = COALESCE($5, updated_at),
                message_count = COALESCE($6, message_count)
          WHERE tenant_id = $1 AND session_id = $2`,
        [
          tenantId,
          sessionId,
          patch.title ?? null,
          patch.titleSource ?? null,
          patch.updatedAt ?? null,
          patch.messageCount ?? null,
        ],
      );
    },

    async casChatSessionTitle(tenantId, sessionId, patch, expectTitleSource) {
      const r = await pool.query(
        `UPDATE chat_sessions
            SET title = $3, title_source = $4, updated_at = $5
          WHERE tenant_id = $1 AND session_id = $2 AND COALESCE(title_source, 'default') = $6`,
        [tenantId, sessionId, patch.title, patch.titleSource, patch.updatedAt, expectTitleSource],
      );
      return (r.rowCount ?? 0) > 0;
    },

    async claimChatSessionTitleSource(tenantId, sessionId, from, to) {
      const r = await pool.query(
        `UPDATE chat_sessions
            SET title_source = $3
          WHERE tenant_id = $1 AND session_id = $2 AND COALESCE(title_source, 'default') = $4`,
        [tenantId, sessionId, to, from],
      );
      return (r.rowCount ?? 0) > 0;
    },

    async deleteChatSession(tenantId, sessionId) {
      const r = await pool.query(
        `DELETE FROM chat_sessions WHERE tenant_id = $1 AND session_id = $2`,
        [tenantId, sessionId],
      );
      return (r.rowCount ?? 0) > 0;
    },

    async countChatSessionMessages(sessionId) {
      const r = await pool.query<{ n: string }>('SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = $1', [sessionId]);
      return Number(r.rows[0]?.n ?? 0);
    },
    async searchChatMessages(sessionIds, needles, opts) {
      if (sessionIds.length === 0 || needles.length === 0 || opts.limit <= 0) return [];
      type Row = { message_id: string; session_id: string; role: string; content: string; meta: string | null; author_subject: string | null; created_at: Date };
      // ADR 0997 D1 — `ILIKE ALL` is the AND of the needles; each is LIKE-escaped
      // (backslash is Postgres's default LIKE escape). Uses idx_chat_messages_session.
      const patterns = needles.map((n) => `%${n.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      const r = await pool.query<Row>(
        `SELECT message_id, session_id, role, content, meta, author_subject, created_at
         FROM chat_messages
         WHERE session_id = ANY($1::text[])
           AND content <> '{"deleted":true}'
           AND content ILIKE ALL($2::text[])
         ORDER BY created_at DESC, message_id DESC
         LIMIT $3`,
        [[...sessionIds], patterns, opts.limit],
      );
      return r.rows.map((row): ChatMessageRecord => ({
        messageId: row.message_id,
        sessionId: row.session_id,
        role: row.role as ChatMessageRecord['role'],
        content: row.content,
        meta: row.meta,
        authorSubject: row.author_subject,
        createdAt: row.created_at.toISOString(),
      }));
    },
    async listChatSessionMessages(sessionId, opts) {
      type Row = { message_id: string; session_id: string; role: string; content: string; meta: string | null; author_subject: string | null; created_at: Date };
      let rows: Row[];
      if (opts?.limit !== undefined) {
        // Bounded page: most-recent `limit` (optionally strictly older than the
        // cursor) DESC, then reversed to ASC. The row-value comparison
        // `(created_at, message_id) < ($2::timestamptz, $3)` pages
        // deterministically across millisecond ties (ADR 0043 Phase 3b). The
        // cursor's createdAt is an ISO string → cast to timestamptz so it
        // compares against the column type.
        const r = opts.before
          ? await pool.query<Row>(
              `SELECT message_id, session_id, role, content, meta, author_subject, created_at
               FROM chat_messages
               WHERE session_id = $1 AND (created_at, message_id) < ($2::timestamptz, $3)
               ORDER BY created_at DESC, message_id DESC
               LIMIT $4`,
              [sessionId, opts.before.createdAt, opts.before.messageId, opts.limit],
            )
          : await pool.query<Row>(
              `SELECT message_id, session_id, role, content, meta, author_subject, created_at
               FROM chat_messages
               WHERE session_id = $1
               ORDER BY created_at DESC, message_id DESC
               LIMIT $2`,
              [sessionId, opts.limit],
            );
        rows = r.rows.slice().reverse();
      } else {
        const r = await pool.query<Row>(
          `SELECT message_id, session_id, role, content, meta, author_subject, created_at
           FROM chat_messages
           WHERE session_id = $1
           ORDER BY created_at ASC, message_id ASC`,
          [sessionId],
        );
        rows = r.rows;
      }
      return rows.map((row): ChatMessageRecord => ({
        messageId: row.message_id,
        sessionId: row.session_id,
        role: row.role as ChatMessageRecord['role'],
        content: row.content,
        meta: row.meta,
        authorSubject: row.author_subject,
        createdAt: row.created_at.toISOString(),
      }));
    },

    async appendChatMessage(record) {
      // Atomic insert + counter bump in one transaction — see the
      // sqlite mirror in `../sqlite/index.ts` for the rationale. Pool
      // checkout + BEGIN/COMMIT so concurrent appends serialize at the
      // row level instead of racing on read-then-write.
      const client = await pool.connect();
      try {
        // ADR 1189 — the tenant setting rides the session lock below.
        const fold = await beginTenantTxFolded(client, 'appendChatMessage');
        // Stamp strictly after the session's newest message so same-ms
        // appends list in append order (`chatMessageOrder.ts`). The xact lock
        // serialises appends to ONE session: without it two READ COMMITTED
        // transactions read the same head and mint the same stamp. Key 2
        // keeps it apart from the per-run lock (`hashtext(runId), 1`).
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1), 2)${fold.sql(2)}`, [record.sessionId, ...fold.params]);
        const headRes = await client.query<{ head: Date | null }>(
          'SELECT MAX(created_at) AS head FROM chat_messages WHERE session_id = $1',
          [record.sessionId],
        );
        const head = headRes.rows[0]?.head ?? null;
        const createdAt = nextChatMessageCreatedAt(record.createdAt, head ? head.toISOString() : null);
        await client.query(
          // ADR 1185 ISO-9 — `tenant_id` is the session's, read in the same statement.
          `INSERT INTO chat_messages (message_id, session_id, role, content, meta, author_subject, created_at, tenant_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, (SELECT s.tenant_id FROM chat_sessions s WHERE s.session_id = $2))`,
          [
            record.messageId,
            record.sessionId,
            record.role,
            record.content,
            record.meta,
            record.authorSubject,
            createdAt,
          ],
        );
        await client.query(
          `UPDATE chat_sessions
              SET message_count = message_count + 1,
                  updated_at = $1
            WHERE session_id = $2`,
          [createdAt, record.sessionId],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => { /* */ });
        throw err;
      } finally {
        client.release();
      }
    },

    async updateChatMessageContent(sessionId, messageId, content, meta) {
      const res = await pool.query(
        `UPDATE chat_messages SET content = $1, meta = $2
          WHERE session_id = $3 AND message_id = $4`,
        [content, meta, sessionId, messageId],
      );
      return (res.rowCount ?? 0) > 0;
    },

    async redactChatMessagesByAuthor(tenantId, authorRefs, replacementAuthor, at) {
      if (authorRefs.length === 0) return 0;
      const meta = JSON.stringify({ deletedAt: at, erased: true });
      const res = await pool.query<{ session_id: string }>(
        `WITH hit AS (
           UPDATE chat_messages m
              SET content = '{"deleted":true}', meta = $3, author_subject = $4
             FROM chat_sessions s
            WHERE s.session_id = m.session_id AND s.tenant_id = $1 AND m.author_subject = ANY($2::text[])
           RETURNING m.session_id
         ), bumped AS (
           UPDATE chat_sessions SET updated_at = $5
            WHERE tenant_id = $1 AND session_id IN (SELECT DISTINCT session_id FROM hit)
           RETURNING session_id
         )
         SELECT session_id FROM hit`,
        [tenantId, [...authorRefs], meta, replacementAuthor, at],
      );
      return res.rowCount ?? res.rows.length;
    },

    // ADR 1170 P2 — the read mirror of the redact above (same tenant join, same ANY).
    async listChatMessagesByAuthor(tenantId, authorRefs, limit = 10_001) {
      if (!tenantId || authorRefs.length === 0) return [];
      const res = await pool.query<{ message_id: string; session_id: string; role: string; content: string; meta: string | null; author_subject: string | null; created_at: string | Date }>(
        `SELECT m.message_id, m.session_id, m.role, m.content, m.meta, m.author_subject, m.created_at
           FROM chat_messages m
           JOIN chat_sessions s ON s.session_id = m.session_id
          WHERE s.tenant_id = $1 AND m.author_subject = ANY($2::text[])
          ORDER BY m.created_at ASC, m.message_id ASC LIMIT $3`,
        [tenantId, [...authorRefs], limit],
      );
      return res.rows.map((row) => ({
        messageId: row.message_id, sessionId: row.session_id,
        role: row.role as 'user' | 'assistant' | 'system' | 'workflow_run',
        content: row.content, meta: row.meta, authorSubject: row.author_subject,
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      }));
    },

    async getChatMessageAuthor(sessionId, messageId) {
      const res = await pool.query<{ author_subject: string | null }>(
        `SELECT author_subject FROM chat_messages WHERE session_id = $1 AND message_id = $2`,
        [sessionId, messageId],
      );
      const row = res.rows[0];
      return row ? { authorSubject: row.author_subject } : undefined;
    },

    // ADR 0195 — one full row (role/content/meta) for edit/tombstone semantics.
    async getChatMessage(sessionId, messageId) {
      const res = await pool.query<{ message_id: string; session_id: string; role: string; content: string; meta: string | null; author_subject: string | null; created_at: string }>(
        `SELECT message_id, session_id, role, content, meta, author_subject, created_at
           FROM chat_messages WHERE session_id = $1 AND message_id = $2`,
        [sessionId, messageId],
      );
      const row = res.rows[0];
      if (!row) return undefined;
      return {
        messageId: row.message_id, sessionId: row.session_id,
        role: row.role as 'user' | 'assistant' | 'system' | 'workflow_run',
        content: row.content, meta: row.meta, authorSubject: row.author_subject, createdAt: row.created_at,
      };
    },

    async insertNotification(record) {
      await pool.query(
        `INSERT INTO notifications (
          notification_id, tenant_id, recipient_user_id, recipient_role, type, priority, status,
          title, message, run_id, workflow_id, node_id,
          interrupt_id, action_url, metadata,
          created_at, read_at, archived_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
        [
          record.notificationId, record.tenantId, record.recipientUserId ?? null, record.recipientRole ?? null,
          record.type, record.priority, record.status,
          record.title, record.message,
          record.runId ?? null, record.workflowId ?? null, record.nodeId ?? null,
          record.interruptId ?? null, record.actionUrl ?? null, record.metadata ?? null,
          record.createdAt, record.readAt ?? null, record.archivedAt ?? null,
        ],
      );
    },

    async listNotifications({ tenantId, recipientUserId, recipientRoles, status, includeArchived, ascending, limit = 100 }) {
      const wantStatuses: readonly string[] | null = status
        ? (Array.isArray(status) ? status : [status as string])
        : null;
      // Default: hide archived rows from the inbox view. The Archived
      // tab passes `includeArchived: true` to opt in.
      const params: unknown[] = [tenantId];
      let where = `tenant_id = $1`;
      // ADR 0050 — addressed rows for this user + TRUE broadcasts (both NULL) +
      // role-addressed rows the caller holds (Phase 3). A role row is never a plain
      // broadcast → default-deny when roles is empty.
      if (recipientUserId) {
        const roles = recipientRoles ?? [];
        params.push(recipientUserId);
        let clause = `(recipient_user_id = $${params.length} OR (recipient_user_id IS NULL AND (recipient_role IS NULL`;
        if (roles.length > 0) {
          const ph = roles.map((_, i) => `$${params.length + i + 1}`).join(', ');
          clause += ` OR recipient_role IN (${ph})`;
          for (const r of roles) params.push(r);
        }
        clause += ')))';
        where += ` AND ${clause}`;
      }
      if (wantStatuses && wantStatuses.length > 0) {
        const placeholders = wantStatuses.map((_, i) => `$${params.length + i + 1}`).join(', ');
        where += ` AND status IN (${placeholders})`;
        for (const s of wantStatuses) params.push(s);
      } else if (!includeArchived) {
        where += ` AND status <> 'archived'`;
      }
      params.push(limit);
      const order = ascending ? 'ASC' : 'DESC';
      const { rows } = await pool.query<Row>(
        `SELECT * FROM notifications WHERE ${where}
          ORDER BY created_at ${order}
          LIMIT $${params.length}`,
        params,
      );
      return rows.map(rowToNotification);
    },

    async getNotification(notificationId) {
      const { rows } = await pool.query<Row>(
        `SELECT * FROM notifications WHERE notification_id = $1`,
        [notificationId],
      );
      return rows[0] ? rowToNotification(rows[0]) : null;
    },

    async updateNotificationStatus(notificationId, status, now) {
      // `read_at` and `archived_at` are set on transition. Re-reading or
      // re-archiving an already-archived row is a no-op for the timestamp
      // (COALESCE keeps the first transition's timestamp).
      const readAt = status === 'read' ? now : null;
      const archivedAt = status === 'archived' ? now : null;
      const { rows } = await pool.query<Row>(
        `UPDATE notifications
            SET status = $1,
                read_at = CASE WHEN $2::timestamptz IS NOT NULL
                                THEN COALESCE(read_at, $2)
                                ELSE read_at END,
                archived_at = CASE WHEN $3::timestamptz IS NOT NULL
                                    THEN COALESCE(archived_at, $3)
                                    ELSE archived_at END
          WHERE notification_id = $4
          RETURNING *`,
        [status, readAt, archivedAt, notificationId],
      );
      return rows[0] ? rowToNotification(rows[0]) : null;
    },

    async resolveRequestNotifications({ tenantId, runId, interruptId, resolution }) {
      // ADR 1114 (#5868). SET expressions read the OLD row, so `status` below is
      // the pre-update value: an unread row becomes read, read/archived stay.
      const res = await pool.query(
        `UPDATE notifications
            SET metadata = COALESCE(metadata, '{}'::jsonb) || $4::jsonb,
                read_at = CASE WHEN status = 'unread' THEN COALESCE(read_at, $5::timestamptz) ELSE read_at END,
                status = CASE WHEN status = 'unread' THEN 'read' ELSE status END
          WHERE tenant_id = $1 AND run_id = $2 AND interrupt_id IS NOT NULL
            AND ($3::text IS NULL OR interrupt_id = $3)
            AND status <> 'archived'
            AND (metadata IS NULL OR metadata->'resolution' IS NULL)`,
        [tenantId, runId, interruptId ?? null, JSON.stringify({ resolution }), resolution.at],
      );
      return res.rowCount ?? 0;
    },

    async listUnstampedRequestRows({ after, limit }) {
      // ADR 1124 D2 — one page of ADR 1114's unstamped request rows, keyset on the
      // partial index's leading columns (tenant_id, run_id), then notification_id.
      const res = await pool.query<{ notification_id: string; tenant_id: string; run_id: string; interrupt_id: string }>(
        `SELECT notification_id, tenant_id, run_id, interrupt_id FROM notifications
          WHERE interrupt_id IS NOT NULL AND run_id IS NOT NULL
            AND status <> 'archived'
            AND (metadata IS NULL OR metadata->'resolution' IS NULL)
            AND (tenant_id, run_id, notification_id) > ($1, $2, $3)
          ORDER BY tenant_id, run_id, notification_id
          LIMIT $4`,
        [after?.tenantId ?? '', after?.runId ?? '', after?.notificationId ?? '', limit],
      );
      return res.rows.map((r) => ({ notificationId: r.notification_id, tenantId: r.tenant_id, runId: r.run_id, interruptId: r.interrupt_id }));
    },

    async resolveRequestNotificationsOfKind(kind, resolution) {
      // #5922 — the ADR 1114 stamp above, host-wide, chosen by the interrupt kind
      // the emitter wrote into `metadata.kind`.
      const res = await pool.query(
        `UPDATE notifications
            SET metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb,
                read_at = CASE WHEN status = 'unread' THEN COALESCE(read_at, $3::timestamptz) ELSE read_at END,
                status = CASE WHEN status = 'unread' THEN 'read' ELSE status END
          WHERE interrupt_id IS NOT NULL
            AND metadata->>'kind' = $1
            AND status <> 'archived'
            AND metadata->'resolution' IS NULL`,
        [kind, JSON.stringify({ resolution }), resolution.at],
      );
      return res.rowCount ?? 0;
    },

    async markAllNotificationsRead(tenantId, now, recipientUserId, recipientRoles) {
      // ADR 0050 — scoped to the rows this user can see (their addressed rows +
      // true broadcasts + role rows they hold, Phase 3), never another member's
      // addressed or unheld-role items.
      const params: unknown[] = [tenantId, now];
      let recipientClause = '';
      if (recipientUserId) {
        const roles = recipientRoles ?? [];
        params.push(recipientUserId);
        recipientClause = ` AND (recipient_user_id = $${params.length} OR (recipient_user_id IS NULL AND (recipient_role IS NULL`;
        if (roles.length > 0) {
          const ph = roles.map((_, i) => `$${params.length + i + 1}`).join(', ');
          recipientClause += ` OR recipient_role IN (${ph})`;
          for (const r of roles) params.push(r);
        }
        recipientClause += ')))';
      }
      const r = await pool.query(
        `UPDATE notifications
            SET status = 'read',
                read_at = COALESCE(read_at, $2)
          WHERE tenant_id = $1
            AND status = 'unread'
            ${recipientClause}`,
        params,
      );
      return r.rowCount ?? 0;
    },

    async deleteNotification(notificationId) {
      const r = await pool.query(
        `DELETE FROM notifications WHERE notification_id = $1`,
        [notificationId],
      );
      return (r.rowCount ?? 0) > 0;
    },

    async deleteAllTenantNotifications(tenantId) {
      const r = await pool.query(
        `DELETE FROM notifications WHERE tenant_id = $1`,
        [tenantId],
      );
      return r.rowCount ?? 0;
    },

    // CMNT-11 — per-SUBJECT reclamation (the DSAR lane). Mirrors the sqlite
    // adapter: the addressed recipient column plus the two metadata keys the
    // emitters write. `metadata` is JSONB, so `->>` yields text or NULL and a
    // row with no metadata does not match. Fail-closed on a falsy tenant/subject.
    async deleteNotificationsForSubject(tenantId, subjectKey) {
      if (!tenantId || !subjectKey) return 0;
      const r = await pool.query(
        `DELETE FROM notifications
          WHERE tenant_id = $1
            AND (recipient_user_id = $2
              OR metadata->>'actorId' = $2
              OR metadata->>'recipientId' = $2)`,
        [tenantId, subjectKey],
      );
      return r.rowCount ?? 0;
    },

    // ADR 1170 P2 — the read mirror of the delete above (same WHERE clause).
    async listNotificationsForSubject(tenantId, subjectKey, limit = 10_001) {
      if (!tenantId || !subjectKey) return [];
      const r = await pool.query<Row>(
        `SELECT * FROM notifications
          WHERE tenant_id = $1
            AND (recipient_user_id = $2
              OR metadata->>'actorId' = $2
              OR metadata->>'recipientId' = $2)
          ORDER BY created_at DESC LIMIT $3`,
        [tenantId, subjectKey, limit],
      );
      return r.rows.map(rowToNotification);
    },

    // ADR 0566 — retention candidates. IN-lists, not `= ANY($n)` (pg-mem
    // matches nothing for ANY). Host-wide: the sweep names the held tenants.
    async listNotificationRetentionCandidates(query) {
      const params: unknown[] = [];
      const ph = (v: unknown): string => { params.push(v); return `$${params.length}`; };
      const excl = query.excludeTenantIds.length > 0
        ? `tenant_id NOT IN (${query.excludeTenantIds.map((t) => ph(t)).join(', ')})`
        : 'TRUE';
      const toCandidate = (r: Row): NotificationRetentionCandidate => ({
        notificationId: r.notification_id as string,
        tenantId: r.tenant_id as string,
        recipientUserId: (r.recipient_user_id as string | null) ?? null,
        status: r.status as NotificationStatus,
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : new Date(r.created_at as string).toISOString(),
        ...(r.interrupt_id ? { interruptId: r.interrupt_id as string } : {}),
        ...(r.approval_id ? { approvalId: r.approval_id as string } : {}),
        ...(r.overflow != null ? { overflow: Number(r.overflow) } : {}),
        ...(r.rank != null ? { rank: Number(r.rank) } : {}),
      });
      if (query.mode === 'age') {
        let where = `created_at < ${ph(query.cutoffIso)} AND ${excl}`;
        if (query.after) {
          const a = ph(query.after.createdAt);
          const b = ph(query.after.notificationId);
          where += ` AND (created_at > ${a} OR (created_at = ${a} AND notification_id > ${b}))`;
        }
        const { rows } = await pool.query<Row>(
          `SELECT notification_id, tenant_id, recipient_user_id, status, created_at, interrupt_id,
                  metadata->>'approvalId' AS approval_id
             FROM notifications WHERE ${where}
            ORDER BY created_at ASC, notification_id ASC
            LIMIT ${ph(query.limit)}`,
          params,
        );
        return rows.map(toCandidate);
      }
      const max = ph(query.maxPerRecipient);
      const { rows } = await pool.query<Row>(
        `WITH totals AS (
           SELECT tenant_id, recipient_user_id, COUNT(*) AS n
             FROM notifications WHERE ${excl}
            GROUP BY tenant_id, recipient_user_id
           HAVING COUNT(*) > ${max}
         ), ranked AS (
           SELECT x.notification_id, x.tenant_id, x.recipient_user_id, x.status, x.created_at, x.interrupt_id,
                  x.metadata->>'approvalId' AS approval_id,
                  t.n - ${max} AS overflow,
                  ROW_NUMBER() OVER (PARTITION BY x.tenant_id, x.recipient_user_id
                    ORDER BY CASE x.status WHEN 'archived' THEN 0 ELSE 1 END, x.created_at ASC, x.notification_id ASC) AS rank
             FROM notifications x
             JOIN totals t ON t.tenant_id = x.tenant_id AND t.recipient_user_id IS NOT DISTINCT FROM x.recipient_user_id
            WHERE x.status IN ('archived', 'read')
         )
         SELECT * FROM ranked WHERE rank <= overflow + ${ph(query.lookahead)}
          ORDER BY tenant_id ASC, recipient_user_id ASC NULLS FIRST, rank ASC
          LIMIT ${ph(query.limit)}`,
        params,
      );
      return rows.map(toCandidate);
    },

    async deleteNotificationsForRetention({ notificationIds, createdBefore, statuses }) {
      if (notificationIds.length === 0) return 0;
      if (statuses && statuses.length === 0) return 0;
      const params: unknown[] = [];
      const ph = (v: unknown): string => { params.push(v); return `$${params.length}`; };
      let where = `notification_id IN (${notificationIds.map((id) => ph(id)).join(', ')})`;
      if (createdBefore) where += ` AND created_at < ${ph(createdBefore)}`;
      if (statuses) where += ` AND status IN (${statuses.map((st) => ph(st)).join(', ')})`;
      const r = await pool.query(`DELETE FROM notifications WHERE ${where}`, params);
      return r.rowCount ?? 0;
    },

    async insertPushSubscription(record) {
      // Upsert by endpoint — the same browser re-subscribing after key
      // rotation / permission re-grant produces a fresh subscriptionId
      // server-side but keeps the unique endpoint constraint happy.
      await pool.query(
        `INSERT INTO push_subscriptions (
          subscription_id, tenant_id, user_id, endpoint, p256dh_key, auth_key,
          user_agent, created_at, last_used_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT (endpoint) DO UPDATE SET
          p256dh_key = EXCLUDED.p256dh_key,
          auth_key = EXCLUDED.auth_key,
          user_agent = EXCLUDED.user_agent,
          tenant_id = EXCLUDED.tenant_id,
          user_id = EXCLUDED.user_id`,
        [
          record.subscriptionId, record.tenantId, record.userId ?? null, record.endpoint,
          record.p256dhKey, record.authKey,
          record.userAgent ?? null,
          record.createdAt, record.lastUsedAt ?? null,
        ],
      );
    },

    async listPushSubscriptions(tenantId) {
      const { rows } = await pool.query<Row>(
        `SELECT * FROM push_subscriptions WHERE tenant_id = $1 ORDER BY created_at DESC`,
        [tenantId],
      );
      return rows.map(rowToPushSubscription);
    },

    async getPushSubscriptionByEndpoint(endpoint) {
      const { rows } = await pool.query<Row>(
        `SELECT * FROM push_subscriptions WHERE endpoint = $1`,
        [endpoint],
      );
      return rows[0] ? rowToPushSubscription(rows[0]) : null;
    },

    async deletePushSubscription(subscriptionId) {
      const r = await pool.query(
        `DELETE FROM push_subscriptions WHERE subscription_id = $1`,
        [subscriptionId],
      );
      return (r.rowCount ?? 0) > 0;
    },

    async deleteAllTenantPushSubscriptions(tenantId) {
      const r = await pool.query(
        `DELETE FROM push_subscriptions WHERE tenant_id = $1`,
        [tenantId],
      );
      return r.rowCount ?? 0;
    },

    // ── user-authored agents (phase E1, 2026-05-28) ──
    async insertUserAgent(record) {
      await pool.query(
        `INSERT INTO user_agents (
          agent_id, tenant_id, persona, label, description, model_class,
          system_prompt, tool_allowlist,
          memory_scratchpad, memory_conversation, memory_long_term,
          confidence_threshold, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13)`,
        [
          record.agentId,
          record.tenantId,
          record.persona,
          record.label ?? null,
          record.description ?? null,
          record.modelClass,
          record.systemPrompt,
          JSON.stringify(record.toolAllowlist),
          record.memoryShape.scratchpad,
          record.memoryShape.conversation,
          record.memoryShape.longTerm,
          record.confidenceThreshold ?? null,
          record.createdAt,
        ],
      );
    },

    async listUserAgents(tenantId) {
      const r = await pool.query<Record<string, unknown>>(
        `SELECT * FROM user_agents WHERE tenant_id = $1 ORDER BY created_at DESC`,
        [tenantId],
      );
      return r.rows.map(rowToUserAgent);
    },

    async listAllUserAgents() {
      const r = await pool.query<Record<string, unknown>>(
        `SELECT * FROM user_agents ORDER BY created_at DESC`,
      );
      return r.rows.map(rowToUserAgent);
    },

    async getUserAgentAnyTenant(agentId) {
      const r = await pool.query<Record<string, unknown>>(
        `SELECT * FROM user_agents WHERE agent_id = $1`,
        [agentId],
      );
      return r.rows[0] ? rowToUserAgent(r.rows[0]) : null;
    },

    async getUserAgent(tenantId, agentId) {
      const r = await pool.query<Record<string, unknown>>(
        `SELECT * FROM user_agents WHERE agent_id = $1 AND tenant_id = $2`,
        [agentId, tenantId],
      );
      return r.rows[0] ? rowToUserAgent(r.rows[0]) : null;
    },

    async deleteUserAgent(tenantId, agentId) {
      const r = await pool.query(
        `DELETE FROM user_agents WHERE agent_id = $1 AND tenant_id = $2`,
        [agentId, tenantId],
      );
      return (r.rowCount ?? 0) > 0;
    },

    async updateUserAgent(expectedTenantId, record, expected) {
      const cas = expected
        ? ` AND persona = $14 AND label IS NOT DISTINCT FROM $15 AND description IS NOT DISTINCT FROM $16
            AND model_class = $17 AND system_prompt = $18 AND tool_allowlist = $19::jsonb
            AND memory_scratchpad = $20 AND memory_conversation = $21 AND memory_long_term = $22
            AND confidence_threshold IS NOT DISTINCT FROM $23`
        : '';
      const r = await pool.query(
        `UPDATE user_agents SET
          tenant_id = $12,
          persona = $2, label = $3, description = $4, model_class = $5,
          system_prompt = $6, tool_allowlist = $7::jsonb,
          memory_scratchpad = $8, memory_conversation = $9, memory_long_term = $10,
          confidence_threshold = $11
        WHERE agent_id = $1 AND tenant_id = $13${cas}`,
        [
          record.agentId,
          record.persona,
          record.label ?? null,
          record.description ?? null,
          record.modelClass,
          record.systemPrompt,
          JSON.stringify(record.toolAllowlist),
          record.memoryShape.scratchpad,
          record.memoryShape.conversation,
          record.memoryShape.longTerm,
          record.confidenceThreshold ?? null,
          record.tenantId,
          expectedTenantId,
          ...(expected
            ? [
                expected.persona,
                expected.label ?? null,
                expected.description ?? null,
                expected.modelClass,
                expected.systemPrompt,
                JSON.stringify(expected.toolAllowlist),
                expected.memoryShape.scratchpad,
                expected.memoryShape.conversation,
                expected.memoryShape.longTerm,
                expected.confidenceThreshold ?? null,
              ]
            : []),
        ],
      );
      return (r.rowCount ?? 0) > 0;
    },

    // ── messaging relay-gateway (demo host-extension) ──
    async upsertRelayDevice(record) {
      await pool.query(
        `INSERT INTO relay_devices (
          relay_id, tenant_id, channel, device_name, status,
          device_token_hash, token_expires_at, activation_code, activation_expires_at,
          registered_at, last_heartbeat_at, last_reported_status
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT (relay_id) DO UPDATE SET
          channel=EXCLUDED.channel, device_name=EXCLUDED.device_name, status=EXCLUDED.status,
          device_token_hash=EXCLUDED.device_token_hash, token_expires_at=EXCLUDED.token_expires_at,
          activation_code=EXCLUDED.activation_code, activation_expires_at=EXCLUDED.activation_expires_at,
          last_heartbeat_at=EXCLUDED.last_heartbeat_at, last_reported_status=EXCLUDED.last_reported_status`,
        [
          record.relayId, record.tenantId, record.channel, record.deviceName ?? null, record.status,
          record.deviceTokenHash ?? null, record.tokenExpiresAt ?? null,
          record.activationCode ?? null, record.activationExpiresAt ?? null,
          record.registeredAt, record.lastHeartbeatAt ?? null, record.lastReportedStatus ?? null,
        ],
      );
    },
    async activateRelayDevice(relayId, activationCode, tokenHash, tokenExpiresAt) {
      const res = await pool.query(
        `UPDATE relay_devices SET status = 'active', device_token_hash = $1, token_expires_at = $2,
           activation_code = NULL, activation_expires_at = NULL
         WHERE relay_id = $3 AND status = 'registered' AND activation_code = $4`,
        [tokenHash, tokenExpiresAt, relayId, activationCode],
      );
      return (res.rowCount ?? 0) > 0;
    },
    async touchRelayDeviceHeartbeat(relayId, tokenHash, at, reportedStatus) {
      const res = await pool.query(
        `UPDATE relay_devices SET last_heartbeat_at = $1, last_reported_status = COALESCE($2, last_reported_status)
         WHERE relay_id = $3 AND status = 'active' AND device_token_hash = $4`,
        [at, reportedStatus ?? null, relayId, tokenHash],
      );
      return (res.rowCount ?? 0) > 0;
    },
    async rotateRelayDeviceToken(relayId, expectedHash, nextHash, tokenExpiresAt) {
      const res = await pool.query(
        `UPDATE relay_devices SET device_token_hash = $1, token_expires_at = $2
         WHERE relay_id = $3 AND status = 'active' AND device_token_hash = $4`,
        [nextHash, tokenExpiresAt, relayId, expectedHash],
      );
      return (res.rowCount ?? 0) > 0;
    },
    async revokeRelayDevice(relayId) {
      const res = await pool.query(
        `UPDATE relay_devices SET status = 'revoked', device_token_hash = NULL, token_expires_at = NULL,
           activation_code = NULL, activation_expires_at = NULL
         WHERE relay_id = $1`,
        [relayId],
      );
      return (res.rowCount ?? 0) > 0;
    },
    async getRelayDevice(relayId) {
      const { rows } = await pool.query<Row>(`SELECT * FROM relay_devices WHERE relay_id = $1`, [relayId]);
      return rows[0] ? rowToRelayDevicePg(rows[0]) : null;
    },
    async getRelayDeviceByTokenHash(tokenHash) {
      const { rows } = await pool.query<Row>(
        `SELECT * FROM relay_devices WHERE device_token_hash = $1 AND status = 'active'`,
        [tokenHash],
      );
      return rows[0] ? rowToRelayDevicePg(rows[0]) : null;
    },
    async listRelayDevices(tenantId) {
      const { rows } = await pool.query<Row>(
        `SELECT * FROM relay_devices WHERE tenant_id = $1 ORDER BY registered_at DESC`,
        [tenantId],
      );
      return rows.map(rowToRelayDevicePg);
    },
    async consumeRunBudget(bucket, windowStart, tenantId) {
      // ADR 1185 ISO-9 — stamp `tenant_id`; a row already stamped keeps it, and a
      // NULL one (written before mig 58) takes the stamp on its next consume.
      const { rows } = await pool.query<{ count: string }>(
        `INSERT INTO run_budget (bucket, window_start, count, tenant_id) VALUES ($1, $2, 1, $3)
         ON CONFLICT (bucket) DO UPDATE SET count = run_budget.count + 1,
           tenant_id = COALESCE(run_budget.tenant_id, EXCLUDED.tenant_id)
         RETURNING count`,
        [bucket, windowStart, tenantId ?? null],
      );
      // INSERT … RETURNING always yields exactly one row; default defensively.
      return rows[0] ? Number(rows[0].count) : 0;
    },
    async pruneRunBudget(olderThanWindowStart) {
      const { rowCount } = await pool.query(`DELETE FROM run_budget WHERE window_start < $1`, [olderThanWindowStart]);
      return rowCount ?? 0;
    },

    async recordAgentRunAttribution(row) {
      await childWrite(row.runId, () => pool.query(
        `INSERT INTO agent_run_activity (run_id, tenant_id, roster_id, agent_id, source, created_at)
         VALUES ($1,$2,$3,$4,$5,$6::timestamptz)
         ON CONFLICT (run_id) DO NOTHING`,
        [row.runId, row.tenantId, row.rosterId, row.agentId ?? null, row.source, row.createdAt],
      ));
    },
    async deleteOrphanAgentRunActivity() {
      const { rowCount } = await pool.query(
        `DELETE FROM agent_run_activity a
          WHERE NOT EXISTS (SELECT 1 FROM runs r WHERE r.run_id = a.run_id)`,
      );
      return rowCount ?? 0;
    },
    async listAgentRunActivity({ tenantId, rosterId, status, limit = 50 }) {
      const { rows } = await pool.query<Row>(
        `SELECT r.* FROM agent_run_activity a
           JOIN runs r ON r.run_id = a.run_id
          WHERE a.tenant_id = $1
            AND ($2::text IS NULL OR a.roster_id = $2)
            AND ($3::text IS NULL OR r.status = $3)
          ORDER BY r.created_at DESC
          LIMIT $4`,
        [tenantId, rosterId ?? null, status ?? null, limit],
      );
      return rows.map(rowToRun);
    },
    async enqueueRelayOutbound(record) {
      await pool.query(
        // ADR 1185 ISO-9 — `tenant_id` is the relay device's, read in the same
        // statement (NULL for a relay with no device row, never a guess).
        `INSERT INTO relay_outbound (egress_id, relay_id, channel, conversation_id, text, reply_to_message_id, enqueued_at, extra, tenant_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,(SELECT d.tenant_id FROM relay_devices d WHERE d.relay_id = $2))`,
        [record.egressId, record.relayId, record.channel, record.conversationId, record.text, record.replyToMessageId ?? null, record.enqueuedAt, egressExtraJson(record)],
      );
    },
    async listRelayOutbound(relayId, limit) {
      const { rows } = await pool.query<Row>(
        `SELECT * FROM relay_outbound WHERE relay_id = $1 ORDER BY enqueued_at ASC, egress_id ASC LIMIT $2`,
        [relayId, limit],
      );
      return rows.map(rowToEgressPg);
    },
    async ackRelayOutbound(relayId, egressIds) {
      if (egressIds.length === 0) return 0;
      const r = await pool.query(
        `DELETE FROM relay_outbound WHERE relay_id = $1 AND egress_id = ANY($2::text[])`,
        [relayId, [...egressIds]],
      );
      return r.rowCount ?? 0;
    },
    async deleteRelayOutbound(relayId) {
      await pool.query(`DELETE FROM relay_outbound WHERE relay_id = $1`, [relayId]);
    },
    async pruneRelayOutbound(cutoffIso, exceptTenants) {
      // ADR 1043 CHAN-F12. The delete reports what it deleted (`RETURNING`), so it
      // cannot race a concurrent ack or enqueue; the tenant read after it is only for
      // the caller's log line.
      const { rows } = await pool.query<Row>(
        `DELETE FROM relay_outbound
          WHERE enqueued_at < $1
            AND relay_id NOT IN (SELECT relay_id FROM relay_devices WHERE tenant_id = ANY($2::text[]))
          RETURNING egress_id, relay_id, channel`,
        [cutoffIso, [...exceptTenants]],
      );
      if (rows.length === 0) return [];
      const relayIds = [...new Set(rows.map((r) => String(r.relay_id)))];
      const { rows: devices } = await pool.query<Row>(
        `SELECT relay_id, tenant_id FROM relay_devices WHERE relay_id IN (${relayIds.map((_, i) => `$${i + 1}`).join(',')})`,
        relayIds,
      );
      const tenantOf = new Map(devices.map((d) => [String(d.relay_id), String(d.tenant_id)]));
      return rows.map((r) => {
        const tenantId = tenantOf.get(String(r.relay_id));
        return { egressId: String(r.egress_id), relayId: String(r.relay_id), channel: r.channel as RelayChannel, ...(tenantId ? { tenantId } : {}) };
      });
    },
    async upsertMessagingConnector(record) {
      const r = await pool.query(
        `INSERT INTO messaging_connectors (connector_id, tenant_id, channel, display_name, enabled, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (connector_id) DO UPDATE SET
           channel=EXCLUDED.channel, display_name=EXCLUDED.display_name, enabled=EXCLUDED.enabled, updated_at=EXCLUDED.updated_at
         WHERE messaging_connectors.tenant_id = EXCLUDED.tenant_id`,
        [record.connectorId, record.tenantId, record.channel, record.displayName, record.enabled, record.createdAt, record.updatedAt],
      );
      return (r.rowCount ?? 0) > 0;
    },
    async getMessagingConnector(connectorId) {
      const { rows } = await pool.query<Row>(`SELECT * FROM messaging_connectors WHERE connector_id = $1`, [connectorId]);
      return rows[0] ? rowToConnectorPg(rows[0]) : null;
    },
    async listMessagingConnectors(tenantId) {
      const { rows } = tenantId === undefined
        ? await pool.query<Row>(`SELECT * FROM messaging_connectors ORDER BY created_at ASC`)
        : await pool.query<Row>(`SELECT * FROM messaging_connectors WHERE tenant_id = $1 ORDER BY created_at ASC`, [tenantId]);
      return rows.map(rowToConnectorPg);
    },
    async upsertMessagingSession(record) {
      const r = await pool.query(
        `INSERT INTO messaging_sessions (session_key, tenant_id, channel, conversation_id, peer_id, peer_display, last_inbound_at, message_count, last_run_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (session_key) DO UPDATE SET
           peer_id=EXCLUDED.peer_id, peer_display=EXCLUDED.peer_display,
           last_inbound_at=EXCLUDED.last_inbound_at, message_count=EXCLUDED.message_count, last_run_id=EXCLUDED.last_run_id
         WHERE messaging_sessions.tenant_id = EXCLUDED.tenant_id`,
        [record.sessionKey, record.tenantId, record.channel, record.conversationId, record.peerId, record.peerDisplay ?? null, record.lastInboundAt, record.messageCount, record.lastRunId ?? null],
      );
      return (r.rowCount ?? 0) > 0;
    },
    async getMessagingSession(sessionKey) {
      const { rows } = await pool.query<Row>(`SELECT * FROM messaging_sessions WHERE session_key = $1`, [sessionKey]);
      return rows[0] ? rowToSessionPg(rows[0]) : null;
    },
    async listMessagingSessions(tenantId) {
      const { rows } = tenantId === undefined
        ? await pool.query<Row>(`SELECT * FROM messaging_sessions ORDER BY last_inbound_at DESC`)
        : await pool.query<Row>(`SELECT * FROM messaging_sessions WHERE tenant_id = $1 ORDER BY last_inbound_at DESC`, [tenantId]);
      return rows.map(rowToSessionPg);
    },
    async deleteMessagingSession(sessionKey) {
      const r = await pool.query(`DELETE FROM messaging_sessions WHERE session_key = $1`, [sessionKey]);
      return (r.rowCount ?? 0) > 0;
    },

    async upsertMessagingPolicy(record) {
      const r = await pool.query(
        `INSERT INTO messaging_policies (connector_id, tenant_id, dm_policy, group_policy, require_mention, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (connector_id) DO UPDATE SET
           dm_policy=EXCLUDED.dm_policy, group_policy=EXCLUDED.group_policy,
           require_mention=EXCLUDED.require_mention, updated_at=EXCLUDED.updated_at
         WHERE messaging_policies.tenant_id = EXCLUDED.tenant_id`,
        [record.connectorId, record.tenantId, record.dmPolicy, record.groupPolicy, record.requireMention, record.updatedAt],
      );
      return (r.rowCount ?? 0) > 0;
    },
    async getMessagingPolicy(connectorId) {
      const { rows } = await pool.query<Row>(`SELECT * FROM messaging_policies WHERE connector_id = $1`, [connectorId]);
      return rows[0] ? rowToPolicyPg(rows[0]) : null;
    },
    async upsertMessagingRoutingRule(record) {
      const r = await pool.query(
        `INSERT INTO messaging_routing_rules (rule_id, tenant_id, channel, pattern, workflow_id, agent_id, priority, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (rule_id) DO UPDATE SET
           channel=EXCLUDED.channel, pattern=EXCLUDED.pattern,
           workflow_id=EXCLUDED.workflow_id, agent_id=EXCLUDED.agent_id, priority=EXCLUDED.priority
         WHERE messaging_routing_rules.tenant_id = EXCLUDED.tenant_id`,
        [record.ruleId, record.tenantId, record.channel ?? null, record.pattern,
         record.workflowId ?? null, record.agentId ?? null, record.priority, record.createdAt],
      );
      return (r.rowCount ?? 0) > 0;
    },
    async listMessagingRoutingRules(tenantId) {
      const { rows } = tenantId === undefined
        ? await pool.query<Row>(`SELECT * FROM messaging_routing_rules ORDER BY priority DESC, created_at ASC`)
        : await pool.query<Row>(`SELECT * FROM messaging_routing_rules WHERE tenant_id = $1 ORDER BY priority DESC, created_at ASC`, [tenantId]);
      return rows.map(rowToRoutingRulePg);
    },
    async deleteMessagingRoutingRule(ruleId) {
      const r = await pool.query(`DELETE FROM messaging_routing_rules WHERE rule_id = $1`, [ruleId]);
      return (r.rowCount ?? 0) > 0;
    },
    async upsertMessagingIdentity(record) {
      const r = await pool.query(
        `INSERT INTO messaging_identities (identity_id, tenant_id, display_name, peers, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (identity_id) DO UPDATE SET
           display_name=EXCLUDED.display_name,
           peers=EXCLUDED.peers, updated_at=EXCLUDED.updated_at
         WHERE messaging_identities.tenant_id = EXCLUDED.tenant_id`,
        [record.identityId, record.tenantId, record.displayName ?? null, JSON.stringify(record.peers), record.createdAt, record.updatedAt],
      );
      return (r.rowCount ?? 0) > 0;
    },
    async getMessagingIdentity(identityId) {
      const { rows } = await pool.query<Row>(`SELECT * FROM messaging_identities WHERE identity_id = $1`, [identityId]);
      return rows[0] ? rowToIdentityPg(rows[0]) : null;
    },
    async listMessagingIdentities(tenantId) {
      const { rows } = tenantId === undefined
        ? await pool.query<Row>(`SELECT * FROM messaging_identities ORDER BY created_at ASC`)
        : await pool.query<Row>(`SELECT * FROM messaging_identities WHERE tenant_id = $1 ORDER BY created_at ASC`, [tenantId]);
      return rows.map(rowToIdentityPg);
    },
    async deleteMessagingIdentity(identityId) {
      const r = await pool.query(`DELETE FROM messaging_identities WHERE identity_id = $1`, [identityId]);
      return (r.rowCount ?? 0) > 0;
    },
    async appendDeliveryLog(record) {
      await pool.query(
        `INSERT INTO messaging_delivery_log (log_id, tenant_id, relay_id, channel, direction, conversation_id, status, detail, at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [record.logId, record.tenantId, record.relayId ?? null, record.channel, record.direction, record.conversationId, record.status, record.detail ?? null, record.at],
      );
    },
    async listDeliveryLog(filter) {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (filter.tenantId !== undefined) { params.push(filter.tenantId); clauses.push(`tenant_id = $${params.length}`); }
      if (filter.channel !== undefined) { params.push(filter.channel); clauses.push(`channel = $${params.length}`); }
      if (filter.direction !== undefined) { params.push(filter.direction); clauses.push(`direction = $${params.length}`); }
      if (filter.status !== undefined) { params.push(filter.status); clauses.push(`status = $${params.length}`); }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      // Clamp to [1, 1000]; coerce a non-finite limit (e.g. NaN) to the default.
      const rawLimit = filter.limit ?? 100;
      const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(Math.floor(rawLimit), 1000) : 100;
      params.push(limit);
      const { rows } = await pool.query<Row>(
        `SELECT * FROM messaging_delivery_log ${where} ORDER BY at DESC LIMIT $${params.length}`,
        params,
      );
      return rows.map(rowToDeliveryLogPg);
    },
    async pruneDeliveryLog(cutoffIso, exceptTenants) {
      // ADR 1043 RELAY-LOG-RETENTION-1. Served by `idx_messaging_delivery_log_at` (mig 50).
      const held = exceptTenants.length ? ` AND tenant_id NOT IN (${exceptTenants.map((_, i) => `$${i + 2}`).join(',')})` : '';
      const r = await pool.query(`DELETE FROM messaging_delivery_log WHERE at < $1${held}`, [cutoffIso, ...exceptTenants]);
      return r.rowCount ?? 0;
    },
    async deleteDeliveryLogForConversation(tenantId, conversationId) {
      const r = await pool.query(`DELETE FROM messaging_delivery_log WHERE tenant_id = $1 AND conversation_id = $2`, [tenantId, conversationId]);
      return r.rowCount ?? 0;
    },
    async deleteDeliveryLogForRelay(tenantId, relayId) {
      const r = await pool.query(`DELETE FROM messaging_delivery_log WHERE tenant_id = $1 AND relay_id = $2`, [tenantId, relayId]);
      return r.rowCount ?? 0;
    },

    async appendMessagingTurn(record) {
      await pool.query(
        `INSERT INTO messaging_turns (turn_id, session_key, tenant_id, role, content, run_id, at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [record.turnId, record.sessionKey, record.tenantId, record.role, record.content, record.runId ?? null, record.at],
      );
    },
    async listMessagingTurns(sessionKey, limit, tenantId) {
      const lim = Number.isFinite(limit) && limit >= 1 ? Math.min(Math.floor(limit), 1000) : 100;
      // Fetch the most-recent N then return them oldest → newest (for
      // messages[]). tenant_id filter is defense-in-depth.
      const { rows } = await pool.query<Row>(
        `SELECT * FROM (
           SELECT * FROM messaging_turns
            WHERE session_key = $1 AND tenant_id = $2
            ORDER BY at DESC, turn_id DESC LIMIT $3
         ) t ORDER BY at ASC, turn_id ASC`,
        [sessionKey, tenantId, lim],
      );
      return rows.map(rowToTurnPg);
    },

    async appendMessagingPairing(record) {
      await pool.query(
        `INSERT INTO messaging_pairings (pairing_id, connector_id, tenant_id, channel, peer_id, code, expires_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [record.pairingId, record.connectorId, record.tenantId, record.channel, record.peerId, record.code, record.expiresAt, record.createdAt],
      );
    },
    async getMessagingPairingByCode(connectorId, code) {
      const { rows } = await pool.query<Row>(`SELECT * FROM messaging_pairings WHERE connector_id = $1 AND code = $2`, [connectorId, code]);
      return rows[0] ? rowToPairingPg(rows[0]) : null;
    },
    async listMessagingPairings(connectorId) {
      const { rows } = connectorId === undefined
        ? await pool.query<Row>(`SELECT * FROM messaging_pairings ORDER BY created_at DESC`)
        : await pool.query<Row>(`SELECT * FROM messaging_pairings WHERE connector_id = $1 ORDER BY created_at DESC`, [connectorId]);
      return rows.map(rowToPairingPg);
    },
    async deleteMessagingPairing(pairingId) {
      const r = await pool.query(`DELETE FROM messaging_pairings WHERE pairing_id = $1`, [pairingId]);
      return (r.rowCount ?? 0) > 0;
    },
    async addMessagingAllowlist(entry) {
      await pool.query(
        `INSERT INTO messaging_allowlist (entry_id, connector_id, tenant_id, channel, peer_id, added_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (connector_id, channel, peer_id) DO NOTHING`,
        [entry.entryId, entry.connectorId, entry.tenantId, entry.channel, entry.peerId, entry.addedAt],
      );
    },
    async getMessagingAllowlist(connectorId, channel, peerId) {
      const { rows } = await pool.query<Row>(
        `SELECT * FROM messaging_allowlist WHERE connector_id = $1 AND channel = $2 AND peer_id = $3`,
        [connectorId, channel, peerId],
      );
      return rows[0] ? rowToAllowlistPg(rows[0]) : null;
    },
    async listMessagingAllowlist(connectorId) {
      const { rows } = connectorId === undefined
        ? await pool.query<Row>(`SELECT * FROM messaging_allowlist ORDER BY added_at DESC`)
        : await pool.query<Row>(`SELECT * FROM messaging_allowlist WHERE connector_id = $1 ORDER BY added_at DESC`, [connectorId]);
      return rows.map(rowToAllowlistPg);
    },
    async deleteMessagingAllowlist(connectorId, channel, peerId) {
      const r = await pool.query(
        `DELETE FROM messaging_allowlist WHERE connector_id = $1 AND channel = $2 AND peer_id = $3`,
        [connectorId, channel, peerId],
      );
      return (r.rowCount ?? 0) > 0;
    },

    async kvGet(key, onVersion) {
      // ADR 1180 P5 — the version rides the same single-row read (one more
      // column). BIGINT arrives as a string from node-postgres.
      const { rows } = await pool.query<{ v: string; version: string }>(`SELECT v, version FROM host_ext_kv WHERE k = $1`, [key]);
      const r = rows[0];
      if (!r) return null;
      onVersion?.(Number(r.version));
      return r.v;
    },
    async kvSet(key, value, meta) {
      await withKvJsonCopy(value, (copy) => kvSetSql(poolKvQuery, key, value, meta, copy));
    },
    async kvList(keyPrefix, onVersion) {
      const escaped = keyPrefix.replace(/[\\%_]/g, '\\$&');
      const { rows } = await pool.query<{ k: string; v: string; version: string }>(
        `SELECT k, v, version FROM host_ext_kv WHERE k LIKE $1 ESCAPE '\\' ORDER BY k`,
        [`${escaped}%`],
      );
      if (onVersion) for (const r of rows) onVersion(r.k, Number(r.version)); // ADR 1180 P5
      return rows.map((r) => ({ key: r.k, value: r.v }));
    },
    async kvListPage(keyPrefix, { after, limit }) {
      // `~>~` / `~<~` are the text_pattern_ops (byte-order) operators, so this is
      // an ordered range scan of `host_ext_kv_k_pattern` that stops at `limit`
      // (ADR 0868; plan verified: Index Scan → Limit, rows read = page size).
      const escaped = keyPrefix.replace(/[\\%_]/g, '\\$&');
      const { rows } = await pool.query<{ k: string; v: string }>(
        `SELECT k, v FROM host_ext_kv WHERE k LIKE $1 ESCAPE '\\' AND k ~>~ $2 ORDER BY k USING ~<~ LIMIT $3`,
        [`${escaped}%`, after ?? '', Math.max(0, Math.floor(limit))],
      );
      return rows.map((r) => ({ key: r.k, value: r.v }));
    },
    async surfaceRowStats(minTenantRows) {
      // ADR 0871 — `split_part` on ':' is safe: the tenant segment is
      // encodeURIComponent'd (durableStore), so it never contains the delimiter.
      // The range is the `hostsurf:` prefix in byte order, which the
      // text_pattern_ops index serves.
      const { rows } = await pool.query<{ family: string; tenants: number; max_rows: number; total_rows: string; over: number }>(
        `SELECT fam AS family, count(*)::int AS tenants, max(n)::int AS max_rows,
                sum(n)::bigint AS total_rows, count(*) FILTER (WHERE n >= $1)::int AS over
           FROM (SELECT split_part(k, ':', 2) AS fam, split_part(k, ':', 3) AS t, count(*) AS n
                   FROM host_ext_kv WHERE k ~>=~ 'hostsurf:' AND k ~<~ 'hostsurf;'
                  GROUP BY 1, 2) s
          GROUP BY fam ORDER BY fam`,
        [minTenantRows],
      );
      return rows.map((r) => ({
        family: r.family, tenants: r.tenants, maxTenantRows: r.max_rows,
        totalRows: Number(r.total_rows), tenantsAtOrOver: r.over,
      }));
    },
    async kvNamespaceStats(collectionPrefixes) {
      // ADR 1180 P1 — one aggregate over the table; only groups come back. The
      // grouping rule is `kvGroupOf` (kvNamespaceStats.ts), expressed as SQL.
      const reg = kvPrefixRegistry(collectionPrefixes);
      const { rows } = await pool.query<{ key_prefix: string; kind: 'registered' | 'unregistered' | 'other'; rows: string; bytes: string; max_bytes: string; oldest: string | null }>(
        pgKvNamespaceStatsSql(reg),
        [[...reg.prefixes]],
      );
      const size = await pool.query<{ n: string }>(`SELECT pg_total_relation_size('host_ext_kv')::bigint AS n`);
      const n = size.rows[0]?.n;
      return {
        groups: sortKvPrefixStats(rows.map((r) => ({
          keyPrefix: r.key_prefix, kind: r.kind, rows: Number(r.rows), bytes: Number(r.bytes),
          maxBytes: Number(r.max_bytes), oldestUpdatedAt: r.oldest,
        }))),
        tableBytes: n === undefined ? null : Number(n),
      };
    },
    async dbIsolationPosture() {
      // ADR 1185 ISO-12 (observe half) — catalog reads only (isolationPosture.ts).
      // Each Data Health read would otherwise open a connection outside the pool:
      // the marker is read at most once a minute (failures are not cached).
      return readPgIsolationPosture(pool, { ambientMarker: postureAmbientMarker });
    },
    async kvListUnstamped({ after, limit, tenantNamespaces, tenantOnly, maxBytes }) {
      // ADR 1180 P3 — byte order (`~>~` / `~<~`, the `kvListPage` order), so
      // the backfill's cursor resumes exactly on the next page. KV-3: also the
      // rows of a tenantOf namespace with `ns` set but `tenant_id` NULL.
      const tns = [...(tenantNamespaces ?? [])];
      const tenantMissing = `(tenant_id IS NULL AND ns = ANY($3::text[]))`;
      const where = tenantOnly ? tenantMissing : `(ns IS NULL OR ${tenantMissing})`;
      // KV-NEW-1 — the KVJ-1 cap: a value over `maxBytes` is never read
      // (`octet_length` of a TOASTed value comes from the TOAST pointer).
      const { rows } = await pool.query<{ k: string; v: string | null; version: string; updated_at: string; ns: string | null }>(
        `SELECT k, CASE WHEN $4::bigint IS NULL OR octet_length(v) <= $4::bigint THEN v END AS v, version, updated_at, ns
           FROM host_ext_kv WHERE ${where} AND k ~>~ $1 ORDER BY k USING ~<~ LIMIT $2`,
        [after ?? '', Math.max(0, Math.floor(limit)), tns, maxBytes === undefined ? null : Math.max(0, Math.floor(maxBytes))],
      );
      return rows.map((r) => ({ key: r.k, value: r.v ?? '', version: Number(r.version), updatedAt: r.updated_at, ns: r.ns, ...(r.v === null ? { oversize: true } : {}) }));
    },
    async kvStampBatch(stamps) {
      // ADR 1180 P3 — a stamp is not a write: `v`, `updated_at` and `version`
      // are untouched, so no concurrent CAS holder's view goes stale. Only NULL
      // columns are filled; the tenant half also needs the row unchanged since
      // it was read (its value is what the tenant came from). One statement.
      const use = stamps.filter((x) => x.ns.length > 0);
      if (use.length === 0) return 0;
      const res = await pool.query(
        `UPDATE host_ext_kv h SET ns = COALESCE(h.ns, s.ns),
           tenant_id = CASE WHEN h.tenant_id IS NULL AND h.version = s.ver AND h.updated_at = s.upd THEN s.tid ELSE h.tenant_id END
          FROM unnest($1::text[], $2::text[], $3::text[], $4::bigint[], $5::text[]) AS s(k, ns, tid, ver, upd)
         WHERE h.k = s.k`,
        [
          use.map((x) => x.key),
          use.map((x) => x.ns),
          use.map((x) => (typeof x.tenantId === 'string' && x.tenantId.length > 0 ? x.tenantId : null)),
          use.map((x) => String(x.expect.version)),
          use.map((x) => x.expect.updatedAt),
        ],
      );
      return res.rowCount ?? 0;
    },
    async kvCountUnstamped(collectionPrefixes) {
      // ADR 1180 P3 — "starts with a registered prefix" is exactly the
      // registered case of `kvGroupOf` (a key that starts with `hostext:<n>:`
      // always has a segment after it), so LIKE ANY matches what a batch stamps.
      const reg = kvPrefixRegistry(collectionPrefixes);
      if (reg.prefixes.size === 0) return 0;
      const patterns = [...reg.prefixes].map((p) => `${p.replace(/[\\%_]/g, '\\$&')}%`);
      const { rows } = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM host_ext_kv WHERE ns IS NULL AND k LIKE ANY ($1::text[])`,
        [patterns],
      );
      return rows[0]?.n ?? 0;
    },
    async kvListWithoutJsonCopy({ after, limit, maxBytes }) {
      // ADR 1180 P7 — the P3 page shape and order, over NULL `v_json`.
      // KVJ-1 — with `maxBytes`, a value over the cap is never read: CAD mesh
      // rows reach 4 MB, so a 200-row page could pull ~800 MB and an OOM would
      // resume at the same cursor on every boot. `octet_length` of a TOASTed
      // value reads its size from the TOAST pointer, not the value.
      const { rows } = await pool.query<{ k: string; v: string; version: string; updated_at: string; ns: string | null }>(
        `SELECT k, v, version, updated_at, ns FROM host_ext_kv
          WHERE v_json IS NULL AND k ~>~ $1 AND ($3::bigint IS NULL OR octet_length(v) <= $3::bigint)
          ORDER BY k USING ~<~ LIMIT $2`,
        [after ?? '', Math.max(0, Math.floor(limit)), maxBytes === undefined ? null : Math.max(0, Math.floor(maxBytes))],
      );
      return rows.map((r) => ({ key: r.k, value: r.v, version: Number(r.version), updatedAt: r.updated_at, ns: r.ns }));
    },
    async kvCountJsonCopyTooLarge({ after, upTo, maxBytes }) {
      // KVJ-1 — the rows the capped page above left out, in that page's range.
      const { rows } = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM host_ext_kv
          WHERE v_json IS NULL AND octet_length(v) > $1::bigint AND k ~>~ $2
            AND ($3::text IS NULL OR k ~<=~ $3::text)`,
        [Math.max(0, Math.floor(maxBytes)), after ?? '', upTo ?? null],
      );
      return rows[0]?.n ?? 0;
    },
    async kvFillJsonCopyBatch(keys) {
      // ADR 1180 P7 — a copy is not a write: only `v_json` changes. The cast
      // reads the row's own `v` in this statement (under the row lock, re-read
      // if a concurrent write lands first), so the copy is always of the value
      // the row holds now, whatever the job read. One statement per batch; if
      // Postgres refuses one value's cast the whole statement wrote nothing, so
      // the batch is retried one row at a time and the refused row is skipped
      // (it stays NULL). The size cap is checked on the row's CURRENT `v` here
      // too (`octet_length` counts UTF-8 bytes, as the writers do), so a
      // concurrent rewrite to an oversized value is never copied.
      if (keys.length === 0) return 0;
      const maxBytes = kvJsonCopyMaxBytes();
      const fill = async (batch: readonly string[]): Promise<number> => (await pool.query(
        `UPDATE host_ext_kv SET v_json = v::jsonb
          WHERE k = ANY($1::text[]) AND v_json IS NULL AND octet_length(v) <= $2`,
        [batch, maxBytes],
      )).rowCount ?? 0;
      try {
        return await fill(keys);
      } catch (err) {
        if (!isJsonbRefusal(err)) throw err;
      }
      let n = 0;
      for (const one of keys) {
        try { n += await fill([one]); } catch (err) { if (!isJsonbRefusal(err)) throw err; }
      }
      return n;
    },
    async kvClearStaleJsonCopyBatch({ after, limit }) {
      // ADR 1180 D5 (review HIGH-4) — the verification sweep the indexed reads
      // depend on (ADR 1220 D3). The page is keys only: the column is compared
      // in SQL, never read into this process (the read guard). A clear is not
      // a write, like the copy: only `v_json` changes.
      const { rows } = await pool.query<{ k: string }>(
        `SELECT k FROM host_ext_kv WHERE v_json IS NOT NULL AND k ~>~ $1 ORDER BY k USING ~<~ LIMIT $2`,
        [after ?? '', Math.max(0, Math.floor(limit))],
      );
      const keys = rows.map((r) => r.k);
      const last = keys[keys.length - 1];
      const page = { lastKey: keys.length < limit || last === undefined ? null : last, scanned: keys.length };
      if (keys.length === 0) return { ...page, cleared: 0 };
      // `v` cast inside the statement, under the row lock: a concurrent writer
      // sets both columns together, so a copy it just wrote matches and stays.
      const clearStale = async (batch: readonly string[]): Promise<number> => (await pool.query(
        `UPDATE host_ext_kv SET v_json = NULL
          WHERE k = ANY($1::text[]) AND v_json IS NOT NULL AND v_json IS DISTINCT FROM v::jsonb`,
        [batch],
      )).rowCount ?? 0;
      try {
        return { ...page, cleared: await clearStale(keys) };
      } catch (err) {
        if (!isJsonbRefusal(err)) throw err;
      }
      // One value no longer casts, so the batch wrote nothing: row by row, and
      // a row Postgres still refuses holds a stale copy by definition.
      let cleared = 0;
      for (const one of keys) {
        try {
          cleared += await clearStale([one]);
        } catch (err) {
          if (!isJsonbRefusal(err)) throw err;
          cleared += (await pool.query(`UPDATE host_ext_kv SET v_json = NULL WHERE k = $1 AND v_json IS NOT NULL`, [one])).rowCount ?? 0;
        }
      }
      return { ...page, cleared };
    },
    async kvCountWithoutJsonCopy() {
      // Rows over the size cap never get a copy, so they are not counted (a
      // count they kept up would cost every pass a re-check).
      // KVJ-6 — `octet_length` first (cheap: the TOAST pointer), and the rows
      // the writers' own rule refuses for good (a `\u0000` or surrogate escape,
      // `kvJsonCopy.ts`) are left out, so `remaining()` can reach 0. A value
      // that starts like JSON but does not parse still counts: SQL cannot tell
      // without the cast this count must not run.
      const { rows } = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM host_ext_kv
          WHERE v_json IS NULL AND octet_length(v) <= $1 AND (v LIKE '{%' OR v LIKE '[%')
            AND v !~ $2`,
        [kvJsonCopyMaxBytes(), KV_JSON_COPY_REFUSED_ESCAPE_SQL],
      );
      return rows[0]?.n ?? 0;
    },
    async kvCountOlderThan(keyPrefix, beforeIso) {
      const escaped = keyPrefix.replace(/[\\%_]/g, '\\$&');
      const { rows } = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM host_ext_kv WHERE k LIKE $1 ESCAPE '\\' AND updated_at < $2`,
        [`${escaped}%`, beforeIso],
      );
      return rows[0]?.n ?? 0;
    },
    async kvExpiredPage(q) {
      const params: unknown[] = [q.ns, q.beforeIso, [...q.excludeTenants], q.limit];
      let after = '';
      if (q.after) {
        params.push(q.after.expiresAt, q.after.key);
        after = 'AND (expires_at > $5 OR (expires_at = $5 AND k > $6))';
      }
      const { rows } = await pool.query<{ k: string; tenant_id: string | null; updated_at: string; expires_at: string; version: string }>(
        `SELECT k, tenant_id, updated_at, expires_at, version FROM host_ext_kv
          WHERE ${pgKvExpiredWhere('$1', '$2', '$3', q.untenanted)} ${after}
          ORDER BY expires_at, k LIMIT $4`,
        params,
      );
      return rows.map((r) => ({ key: r.k, tenantId: r.tenant_id, updatedAt: r.updated_at, expiresAt: r.expires_at, version: Number(r.version) }));
    },
    // ADR 1220 D3 — declared indexes. Plain pool statements: CONCURRENTLY
    // cannot run inside a transaction. The catalog read is by the table's own
    // oid, so another schema's host_ext_kv is never listed.
    async listHostExtIndexes() {
      const { rows } = await pool.query<{ name: string; valid: boolean }>(
        `SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
          WHERE i.indrelid = 'host_ext_kv'::regclass AND c.relname LIKE 'hek\\_i\\_%'`,
      );
      return rows.filter((r) => HOSTEXT_INDEX_NAME_RE.test(r.name)).map((r) => ({ name: r.name, valid: r.valid === true }));
    },
    async buildHostExtIndex(spec) {
      await pool.query(postgresHostExtIndexDdl(spec));
    },
    async dropHostExtIndex(name) {
      await pool.query(hostExtIndexDropDdl('postgres', name));
    },
    async ensureHostExtNoCopyIndex() {
      // ADR 1220 P8c — CONCURRENTLY, so plain pool statements (never a transaction).
      // A valid index whose definition is not this build's (a changed predicate
      // or column list) counts as stale and is rebuilt, like an invalid one.
      const valid = async (): Promise<boolean | undefined> => {
        const row = (await pool.query<{ valid: boolean; def: string }>(
          `SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
            WHERE i.indrelid = 'host_ext_kv'::regclass AND c.relname = $1`, [HOSTEXT_NOCOPY_INDEX])).rows[0];
        return row ? row.valid && hostExtNoCopyIndexDefMatches(row.def) : undefined;
      };
      const before = await valid();
      if (before === true) return 'ready';
      if (before === false) await pool.query(postgresHostExtNoCopyIndexDropDdl());
      await pool.query(postgresHostExtNoCopyIndexDdl());
      if ((await valid()) !== true) return 'failed';
      return before === false ? 'rebuilt' : 'built';
    },
    async kvListByIndex(spec, q, onVersion) {
      // ADR 1220 D3 / P8b — two legs, merged in key order (`postgresHostExtIndexRead`).
      // The caller (`DurableCollection.listByIndex`) runs this only once the index
      // is ready and kv-json-copy and kv-json-verify are done.
      const read = postgresHostExtIndexRead(spec, q);
      type Row = { k: string; v: string; version: string };
      const select = (part: { where: string; params: unknown[] }, value = 'v') => pool.query<Row>(
        `SELECT k, ${value} AS v, version FROM host_ext_kv WHERE ${part.where} ORDER BY k USING ~<~ LIMIT $${part.params.length}`, part.params);
      // ADR 1220 P9 — a projected read builds the indexed leg's projection from the
      // row's JSONB copy in the statement, and the no-copy leg's from `v::jsonb`
      // (`read.noCopySelect`), so a row over the copy cap is not returned whole.
      const indexed = (await select(read.indexed, read.select)).rows;
      type NoCopyRow = { k: string; v: string | null; p?: string | null; version: string };
      const noCopyPage = async (part: { where: string; params: unknown[] }): Promise<NoCopyRow[]> => {
        if (read.noCopySelect) {
          // A value that starts like an object and still does not parse fails the cast.
          // This is one statement outside a transaction (as `withKvJsonCopy`), so the
          // page is read again whole, the path every row took before P9's SQL projection.
          try {
            return (await pool.query<NoCopyRow>(
              `SELECT k, ${read.noCopySelect}, version FROM host_ext_kv WHERE ${part.where} ORDER BY k USING ~<~ LIMIT $${part.params.length}`, part.params)).rows;
          } catch (err) {
            if (!isJsonbRefusal(err)) throw err;
          }
        }
        return (await select(part)).rows;
      };
      // The no-copy leg only matters up to the indexed page's last key when that
      // page is full; past it the next page will look again.
      const upTo = indexed.length >= q.limit ? indexed[indexed.length - 1]!.k : null;
      const extra: Row[] = [];
      let after = q.afterKey ?? '';
      for (;;) {
        const page = await noCopyPage(read.noCopy(after, upTo, 500));
        for (const r of page) {
          if (typeof r.p === 'string') {
            // Projected in SQL: the projection holds every field and `order`
            // (declaration rule), so it is matched as the row would be.
            if (hostExtIndexRowMatches(spec, q, nestHostExtProjection(JSON.parse(r.p) as Record<string, unknown>))) extra.push({ k: r.k, v: r.p, version: r.version });
            continue;
          }
          if (r.v === null) continue;
          let value: unknown;
          try { value = JSON.parse(r.v); } catch { continue; }
          if (hostExtIndexRowMatches(spec, q, value)) extra.push(q.project ? { k: r.k, v: JSON.stringify(hostExtFlatProjection(spec, value)), version: r.version } : { k: r.k, v: r.v, version: r.version });
        }
        if (page.length < 500 || (upTo === null && extra.length >= q.limit)) break;
        after = page[page.length - 1]!.k;
      }
      // Byte order of the key, the `~<~` order both legs used.
      const byteCmp = (a: string, b: string): number => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
      const merged = [...indexed, ...extra].sort((a, b) => byteCmp(a.k, b.k)).slice(0, q.limit);
      if (onVersion) for (const r of merged) onVersion(r.k, Number(r.version));
      return merged.map((r) => ({ key: r.k, value: r.v }));
    },
    async kvCountExpired(q) {
      const { rows } = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM host_ext_kv WHERE ${pgKvExpiredWhere('$1', '$2', '$3', q.untenanted)}`,
        [q.ns, q.beforeIso, [...q.excludeTenants]],
      );
      return rows[0]?.n ?? 0;
    },
    // ADR 1220 P4: IN-lists and OR-ed row groups, not `= ANY($n)` / multi-array
    // `unnest` (pg-mem matches nothing for ANY; see listNotificationRetentionCandidates).
    // `NOT (expires_at IS NOT NULL)`, not `expires_at IS NULL`: pg-mem answers a bare
    // `IS NULL` from the partial index `host_ext_kv_expires_at (… WHERE expires_at IS
    // NOT NULL)` and finds no row, in SELECT and UPDATE alike. Postgres's planner folds
    // the NOT back to `IS NULL`, so the (ns, expires_at) index still serves it.
    async kvListExpiryUnstamped(q) {
      // ADR 1220 D4 / P4 — key order on the primary key, so the walk over every
      // page reads the table once. A value is returned only for the namespaces
      // that compute their own expiry, and only up to maxBytes (KVJ-1).
      if (q.namespaces.length === 0) return [];
      const params: unknown[] = [];
      const ph = (v: unknown): string => { params.push(v); return `$${params.length}`; };
      const inList = q.namespaces.map((n) => ph(n)).join(', ');
      const withValue = q.withValue ?? [];
      const valueNs = withValue.length > 0 ? `ns IN (${withValue.map((n) => ph(n)).join(', ')})` : 'FALSE';
      const max = q.maxBytes === undefined ? null : Math.max(0, Math.floor(q.maxBytes));
      const fits = max === null ? 'TRUE' : `octet_length(v) <= ${ph(max)}`;
      const over = max === null ? 'FALSE' : `octet_length(v) > ${ph(max)}`;
      const after = ph(q.after ?? '');
      const limit = ph(Math.max(0, Math.floor(q.limit)));
      const { rows } = await pool.query<{ k: string; ns: string; version: string; updated_at: string; v: string | null; oversize: boolean | null }>(
        `SELECT k, ns, version, updated_at,
                CASE WHEN ${valueNs} AND ${fits} THEN v END AS v,
                CASE WHEN ${valueNs} AND ${over} THEN TRUE ELSE FALSE END AS oversize
           FROM host_ext_kv
          WHERE ns IN (${inList}) AND NOT (expires_at IS NOT NULL) AND k > ${after}
          ORDER BY k LIMIT ${limit}`,
        params,
      );
      return rows.map((r) => ({
        key: r.k, ns: r.ns, version: Number(r.version), updatedAt: r.updated_at,
        ...(r.v !== null ? { value: r.v } : {}), ...(r.oversize ? { oversize: true as const } : {}),
      }));
    },
    async kvStampExpiryBatch(stamps) {
      // ADR 1220 D4 / P4 — a stamp is not a write: v, version and updated_at
      // are untouched. Only a NULL expires_at on an unchanged row is filled, so
      // a writer that raced the page has already stamped its own and wins.
      if (stamps.length === 0) return 0;
      const params: unknown[] = [];
      const ph = (v: unknown): string => { params.push(v); return `$${params.length}`; };
      const arms = stamps.map((x) => {
        const k = ph(x.key);
        return {
          when: `WHEN k = ${k} THEN ${ph(x.expiresAt)}`,
          match: `(k = ${k} AND version = ${ph(x.expect.version)} AND updated_at = ${ph(x.expect.updatedAt)})`,
        };
      });
      const res = await pool.query(
        `UPDATE host_ext_kv SET expires_at = CASE ${arms.map((r) => r.when).join(' ')} END
          WHERE NOT (expires_at IS NOT NULL) AND (${arms.map((r) => r.match).join(' OR ')})`,
        params,
      );
      return res.rowCount ?? 0;
    },
    async kvClearExpiryBatch(q) {
      // ADR 1220 D4 / P4b — not a write: only expires_at changes. Two
      // statements (no LIMIT inside UPDATE); a row stamped again between them
      // is cleared too, and the stamp conversion stamps it from updated_at.
      const { rows } = await pool.query<{ k: string }>(
        `SELECT k FROM host_ext_kv WHERE ns = $1 AND expires_at IS NOT NULL ORDER BY k LIMIT $2`,
        [q.ns, q.limit],
      );
      if (rows.length === 0) return 0;
      const res = await pool.query(
        `UPDATE host_ext_kv SET expires_at = NULL WHERE ns = $1 AND k IN (${rows.map((_, i) => `$${i + 2}`).join(', ')})`,
        [q.ns, ...rows.map((r) => r.k)],
      );
      return res.rowCount ?? 0;
    },
    async kvCountExpiryUnstamped(namespaces) {
      if (namespaces.length === 0) return 0;
      const { rows } = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM host_ext_kv WHERE ns IN (${namespaces.map((_, i) => `$${i + 1}`).join(', ')}) AND NOT (expires_at IS NOT NULL)`,
        [...namespaces],
      );
      return rows[0]?.n ?? 0;
    },
    async kvTenantCounts(ns) {
      const { rows } = await pool.query<{ tenant_id: string | null; n: number }>(
        `SELECT tenant_id, count(*)::int AS n FROM host_ext_kv WHERE ns = $1 GROUP BY tenant_id`,
        [ns],
      );
      return rows.map((r) => ({ tenantId: r.tenant_id, n: Number(r.n) }));
    },
    async kvCount(keyPrefix) {
      const escaped = keyPrefix.replace(/[\\%_]/g, '\\$&');
      const { rows } = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM host_ext_kv WHERE k LIKE $1 ESCAPE '\\'`,
        [`${escaped}%`],
      );
      return rows[0]?.n ?? 0;
    },
    async kvListContaining(keyPrefix, needle, limit) {
      const esc = (s: string): string => s.replace(/[\\%_]/g, '\\$&');
      const bounded = limit !== undefined && Number.isInteger(limit) && limit > 0;
      const { rows } = await pool.query<{ k: string; v: string }>(
        // DEL-4 — `USING ~<~`: the order the `text_pattern_ops` index walks, so a
        // LIMITed read stops in the index (the same byte order as kvListPage).
        `SELECT k, v FROM host_ext_kv WHERE k LIKE $1 ESCAPE '\\' AND v LIKE $2 ESCAPE '\\' ORDER BY k USING ~<~${bounded ? ' LIMIT $3' : ''}`,
        bounded ? [`${esc(keyPrefix)}%`, `%${esc(needle)}%`, limit] : [`${esc(keyPrefix)}%`, `%${esc(needle)}%`],
      );
      return rows.map((r) => ({ key: r.k, value: r.v }));
    },
    async kvScanContaining(keyPrefix, needle, { limit, scanCap, timeoutMs, tenantId, excludePrefixes }) {
      // ADR 1191 review H3 — the key RANGE is cut at `scanCap` first: an
      // ordered range scan of `host_ext_kv_k_pattern` (`USING ~<~`, as
      // kvListPage) that stops at the cap; only that slice is filtered by
      // `needle`. Both statements run in one short transaction under
      // `SET LOCAL statement_timeout` when `timeoutMs` is given, so a probe can
      // never outlive the caller's remaining wall budget.
      const esc = (s: string): string => s.replace(/[\\%_]/g, '\\$&');
      const cap = Math.max(0, Math.floor(scanCap));
      const lim = Math.max(0, Math.floor(limit));
      const like = `${esc(keyPrefix)}%`;
      // DEL-9 / TDW-5 — the tenant stamp and the child ranges narrow the RANGE
      // itself (before the cap), as extra parameters after the fixed four.
      const extra: unknown[] = [];
      let narrow = '';
      if (tenantId !== undefined) { extra.push(tenantId); narrow += ` AND (tenant_id = $${4 + extra.length} OR tenant_id IS NULL)`; }
      if (excludePrefixes && excludePrefixes.length > 0) {
        extra.push(excludePrefixes.map((p) => `${esc(p)}%`));
        narrow += ` AND NOT (k LIKE ANY($${4 + extra.length}::text[]))`;
      }
      // The count statement binds `like`, cap+1, then the same extras at $3…;
      // renumber the extras' placeholders for it.
      const narrowCount = narrow.replace(/\$(\d+)/g, (_m, n: string) => `$${Number(n) - 2}`);
      const client = await pool.connect();
      try {
        // TXC-4 — through beginTenantTx like every other adapter transaction,
        // so the scan carries the caller's scope (a named host job).
        await beginTenantTx(client, 'kvScanContaining');
        if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
          // SET takes no bind parameter; the value is a clamped integer.
          await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}`);
        }
        const { rows } = await client.query<{ k: string; v: string }>(
          `SELECT k, v FROM (SELECT k, v FROM host_ext_kv WHERE k LIKE $1 ESCAPE '\\'${narrow} ORDER BY k USING ~<~ LIMIT $2) s
            WHERE v LIKE $3 ESCAPE '\\' ORDER BY k USING ~<~ LIMIT $4`,
          [like, cap, `%${esc(needle)}%`, lim, ...extra],
        );
        const counted = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM (SELECT 1 FROM host_ext_kv WHERE k LIKE $1 ESCAPE '\\'${narrowCount} ORDER BY k USING ~<~ LIMIT $2) s`,
          [like, cap + 1, ...extra],
        );
        await client.query('COMMIT');
        return { rows: rows.map((r) => ({ key: r.k, value: r.v })), scanned: counted.rows[0]?.n ?? 0 };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    async kvDelete(key) {
      return kvDeleteSql(poolKvQuery, key);
    },
    async kvCompareAndDelete(key, expected, expectedVersion) {
      return kvCompareAndDeleteSql(poolKvQuery, key, expected, expectedVersion);
    },
    async kvCompareAndSwap(key, expected, next, meta, expectedVersion) {
      return withKvJsonCopy(next, (copy) => kvCompareAndSwapSql(poolKvQuery, key, expected, next, meta, expectedVersion, copy));
    },
    async kvFenced(fence, op) {
      // ADR 1223 D1/D2 — the fence read and the write in ONE transaction. The
      // `FOR SHARE` read conflicts with the new lock holder's generation UPDATE,
      // so either this transaction commits first (its write is ordered before
      // everything the new holder reads) or it reads the new generation and
      // writes nothing. A missing fence row is `fenced` (fail closed). The write
      // is the same SQL the unfenced method runs. A JSONB refusal aborts the
      // transaction, so `withKvJsonCopy`'s retry wraps the WHOLE transaction.
      const runTx = async (copy: boolean): Promise<KvFencedResult> => {
        const client = await pool.connect();
        let destroy = false;
        try {
          await beginTenantTx(client, 'kvFenced');
          const q: PgKvQuery = client;
          const g = await q.query(`SELECT v FROM host_ext_kv WHERE k = $1 FOR SHARE`, [fence.key]);
          if (g.rows[0]?.v !== fence.expected) {
            await client.query('ROLLBACK');
            return { fenced: true };
          }
          let result: boolean | { swapped: boolean; actual: string | null };
          switch (op.kind) {
            case 'set': await kvSetSql(q, op.key, op.value, op.meta, copy); result = true; break;
            case 'delete': result = await kvDeleteSql(q, op.key); break;
            case 'cad': result = await kvCompareAndDeleteSql(q, op.key, op.expected, op.expectedVersion); break;
            case 'cas': result = await kvCompareAndSwapSql(q, op.key, op.expected, op.next, op.meta, op.expectedVersion, copy); break;
          }
          await client.query('COMMIT');
          return { fenced: false, result };
        } catch (err) {
          // A client whose ROLLBACK failed may still hold the settings: never back to the pool.
          try { await client.query('ROLLBACK'); } catch { destroy = true; }
          throw err;
        } finally {
          client.release(destroy ? true : undefined);
        }
      };
      const value = op.kind === 'set' ? op.value : op.kind === 'cas' ? op.next : null;
      return value === null ? runTx(false) : withKvJsonCopy(value, runTx);
    },

    // ── ADR 1203 — typed tables (the `tables` port) ──
    // SQL comes from the shared planner (`storage/typedTable.ts`), the same one
    // the SQLite adapter runs. Each write is one statement inside an ADR 1189
    // tenant-stamped transaction (`beginTenantTx` → `resolveTxScope`, D5).
    // `version` is the table's sequence (D6): a lost insert or swap writes no
    // row, and a gap in the sequence is harmless.
    async tableGet(def, tenantId, id) {
      const g = planGet('postgres', def, tenantId, id);
      const { rows } = await pool.query<Record<string, unknown>>(g.sql, g.params);
      return rows[0] ? decodeRecord('postgres', def, rows[0]) : null;
    },
    async tableInsert(def, row) {
      const w = planInsert('postgres', def, row, new Date().toISOString());
      const raw = await typedTableWrite(pool, 'tableInsert', row.tenantId, w, def.name);
      return raw ? decodeRecord('postgres', def, raw) : null;
    },
    async tablePut(def, row, opts) {
      const now = new Date().toISOString();
      const w = opts?.expectedVersion === undefined
        ? planUpsert('postgres', def, row, now)
        : planSwap('postgres', def, row, opts.expectedVersion, now);
      const raw = await typedTableWrite(pool, 'tablePut', row.tenantId, w, def.name);
      return raw ? decodeRecord('postgres', def, raw) : null;
    },
    async tableDelete(def, tenantId, id, opts) {
      const d = planDelete('postgres', def, tenantId, id, opts?.expectedVersion);
      const client = await pool.connect();
      try {
        await beginTenantTx(client, 'tableDelete', { tenantId });
        const r = await client.query(d.sql, d.params);
        await client.query('COMMIT');
        return (r.rowCount ?? 0) > 0;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => { /* connection already broken */ });
        throw typedTableReferenceError(err, def.name) ?? err;
      } finally {
        client.release();
      }
    },
    async tableQuery(def, tenantId, query) {
      const plan = planQuery('postgres', def, tenantId, query);
      const { rows } = await pool.query<Record<string, unknown>>(plan.sql, plan.params);
      return pageOf(def, plan, rows);
    },
    async tableCount(def, tenantId, filter) {
      const c = planCount('postgres', def, tenantId, filter);
      const { rows } = await pool.query<{ n: string | number }>(c.sql, c.params);
      return Number(rows[0]?.n ?? 0);
    },
    async tablePurgeBefore(def, tenantId, cutoff, opts) {
      const sel = planPurgeSelect('postgres', def, tenantId, cutoff, opts.limit);
      const client = await pool.connect();
      try {
        await beginTenantTx(client, 'tablePurgeBefore', { tenantId });
        const { rows } = await client.query<{ id: string }>(sel.sql, sel.params);
        let deleted = 0;
        if (rows.length > 0) {
          const d = planDeleteIds('postgres', def, tenantId, rows.map((r) => r.id));
          deleted = (await client.query(d.sql, d.params)).rowCount ?? 0;
        }
        await client.query('COMMIT');
        return deleted;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => { /* connection already broken */ });
        throw typedTableReferenceError(err, def.name) ?? err;
      } finally {
        client.release();
      }
    },

    async publish(channel, payload) {
      await pool.query(`SELECT pg_notify($1, $2)`, [PUBSUB_CHANNEL, JSON.stringify({ c: channel, p: payload })]);
    },
    async subscribe(channel, handler) {
      return pubsub.subscribe(channel, handler);
    },

    // ADR 1163 — the app-migration lock. A dedicated connection holds the
    // session advisory lock for the whole of `fn`; `fn` itself uses the pool.
    async withMigrationLock(fn, opts) {
      const lockClient = await pool.connect();
      try {
        return await withAdvisoryLock(lockClient, APP_MIGRATION_LOCK_ID, fn, {
          ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          onWait: () => log.info('pg_app_migration_waiting', { note: 'another instance holds the app-migration lock' }),
          onUnavailable: (reason) => log.warn('pg_migration_lock_unavailable', { reason, note: 'this database has no advisory locks; app migrations run unlocked' }),
        });
      } finally {
        lockClient.release();
      }
    },

    // ── app metadata (ADR 0052) ──
    async getAppMeta(key) {
      const { rows } = await pool.query<{ value: string }>(
        `SELECT value FROM __app_meta WHERE key = $1`, [key]);
      return rows[0] ? rows[0].value : null;
    },
    async setAppMeta(key, value) {
      await pool.query(
        `INSERT INTO __app_meta (key, value, updated_at) VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
        [key, value, new Date().toISOString()],
      );
    },

    async close() {
      if (rlsRefreshTimer) clearInterval(rlsRefreshTimer);
      setRlsCensusUrgentFlush(null);
      await rlsUnsubscribe?.().catch(() => undefined);
      pubsub.close();
      poolPressure.stop();
      stopRlsShadowRetry();
      runChildFks.stop();
      if (censusTimer) clearInterval(censusTimer);
      await rlsShadowReconcileSettled();
      await runChildFks.settled();
      await flushCensus();
      await pool.end();
    },
  };

  // ADR 1185 correction 2026-12-03 — the rehearsal census: this instance's
  // record of scoped calls and would-be refusals, merged into one `__app_meta`
  // row every few minutes and at close. Only while a table is rehearsed.
  // Review MEDIUM-5 — the merge is ONE transaction that holds the row
  // (`SELECT … FOR UPDATE`), so two instances flushing at once cannot drop each
  // other's findings; and a new kind of would-be refusal is flushed within ten
  // seconds (`setRlsCensusUrgentFlush`), not at the next five-minute tick.
  const updateCensusRow = async (fn: (raw: string | null) => string): Promise<void> => {
    const c = await pool.connect();
    let destroy = false;
    try {
      // A host job's transaction (ADR 1189 TXC-4: no bare BEGIN in src/). The
      // census row is install-wide, never a tenant's.
      await beginTenantTx(c, 'rlsCensusMerge', { hostJob: 'rls-census' });
      const now = new Date().toISOString();
      await c.query(`INSERT INTO __app_meta (key, value, updated_at) VALUES ($1, $2, $3) ON CONFLICT (key) DO NOTHING`, [RLS_CENSUS_KEY, '', now]);
      const cur = await c.query<{ value: string }>(`SELECT value FROM __app_meta WHERE key = $1 FOR UPDATE`, [RLS_CENSUS_KEY]);
      const next = fn(cur.rows[0]?.value ?? null);
      await c.query(`UPDATE __app_meta SET value = $2, updated_at = $3 WHERE key = $1`, [RLS_CENSUS_KEY, next, now]);
      await c.query('COMMIT');
    } catch (err) {
      try { await c.query('ROLLBACK'); } catch { destroy = true; }
      throw err;
    } finally {
      c.release(destroy ? true : undefined);
    }
  };
  let flushing: Promise<void> | null = null;
  const flushCensus = async (): Promise<void> => {
    if (flushing) return flushing;
    const { bind, enforced } = rlsRuntimeTables();
    const rehearsing = bind.filter((t) => !enforced.includes(t));
    if (rehearsing.length === 0) return;
    flushing = (async () => {
      try {
        await flushRlsCensus({ update: updateCensusRow }, rehearsing, new Date(), dbShadowSnapshot());
      } catch (err) {
        log.warn('pg_rls_census_flush_failed', { error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
      }
    })().finally(() => { flushing = null; });
    return flushing;
  };
  const censusTimer = rlsModeBinds(effectivePgRlsMode()) ? setInterval(() => { void flushCensus(); }, RLS_CENSUS_FLUSH_MS) : null;
  censusTimer?.unref?.();
  if (censusTimer) {
    setRlsCensusUrgentFlush(() => { void flushCensus(); });
    // Review HIGH-4: once at boot, so the window's "still reporting" stamp is
    // current from the first minute, not five minutes in.
    void flushCensus();
  }

  return scopeStorageMethods(impl);
}

function rowToRelayDevicePg(r: Row): RelayDeviceRecord {
  return {
    relayId: r.relay_id as string,
    tenantId: r.tenant_id as string,
    channel: r.channel as RelayDeviceRecord['channel'],
    deviceName: (r.device_name as string | null) ?? undefined,
    status: r.status as RelayDeviceRecord['status'],
    deviceTokenHash: (r.device_token_hash as string | null) ?? undefined,
    tokenExpiresAt: (r.token_expires_at as string | null) ?? undefined,
    activationCode: (r.activation_code as string | null) ?? undefined,
    activationExpiresAt: (r.activation_expires_at as string | null) ?? undefined,
    registeredAt: r.registered_at as string,
    lastHeartbeatAt: (r.last_heartbeat_at as string | null) ?? undefined,
    lastReportedStatus: (r.last_reported_status as string | null) ?? undefined,
  };
}

function rowToEgressPg(r: Row): ChatEgressEnvelope {
  return applyEgressExtra({
    egressId: r.egress_id as string,
    relayId: r.relay_id as string,
    channel: r.channel as ChatEgressEnvelope['channel'],
    conversationId: r.conversation_id as string,
    text: r.text as string,
    replyToMessageId: (r.reply_to_message_id as string | null) ?? undefined,
    enqueuedAt: r.enqueued_at as string,
  }, r.extra as string | null | undefined);
}

function rowToConnectorPg(r: Row): MessagingConnectorRecord {
  return {
    connectorId: r.connector_id as string,
    tenantId: r.tenant_id as string,
    channel: r.channel as MessagingConnectorRecord['channel'],
    displayName: r.display_name as string,
    enabled: Boolean(r.enabled),
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function rowToSessionPg(r: Row): MessagingSessionRecord {
  return {
    sessionKey: r.session_key as string,
    tenantId: r.tenant_id as string,
    channel: r.channel as MessagingSessionRecord['channel'],
    conversationId: r.conversation_id as string,
    peerId: r.peer_id as string,
    peerDisplay: (r.peer_display as string | null) ?? undefined,
    lastInboundAt: r.last_inbound_at as string,
    messageCount: Number(r.message_count),
    lastRunId: (r.last_run_id as string | null) ?? undefined,
  };
}

function rowToPolicyPg(r: Row): MessagingPolicyRecord {
  return {
    connectorId: r.connector_id as string,
    tenantId: r.tenant_id as string,
    dmPolicy: r.dm_policy as MessagingPolicyRecord['dmPolicy'],
    groupPolicy: r.group_policy as MessagingPolicyRecord['groupPolicy'],
    requireMention: Boolean(r.require_mention),
    updatedAt: r.updated_at as string,
  };
}

function rowToRoutingRulePg(r: Row): MessagingRoutingRuleRecord {
  return {
    ruleId: r.rule_id as string,
    tenantId: r.tenant_id as string,
    channel: (r.channel as MessagingRoutingRuleRecord['channel'] | null) ?? undefined,
    pattern: r.pattern as string,
    ...(r.workflow_id ? { workflowId: r.workflow_id as string } : {}),
    ...(r.agent_id ? { agentId: r.agent_id as string } : {}),
    priority: Number(r.priority),
    createdAt: r.created_at as string,
  };
}

function rowToIdentityPg(r: Row): MessagingIdentityRecord {
  let peers: MessagingIdentityRecord['peers'] = [];
  try { peers = JSON.parse((r.peers as string) || '[]'); } catch { peers = []; }
  return {
    identityId: r.identity_id as string,
    tenantId: r.tenant_id as string,
    displayName: (r.display_name as string | null) ?? undefined,
    peers,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function rowToPairingPg(r: Row): MessagingPairingRecord {
  return {
    pairingId: r.pairing_id as string,
    connectorId: r.connector_id as string,
    tenantId: r.tenant_id as string,
    channel: r.channel as MessagingPairingRecord['channel'],
    peerId: r.peer_id as string,
    code: r.code as string,
    expiresAt: r.expires_at as string,
    createdAt: r.created_at as string,
  };
}

function rowToAllowlistPg(r: Row): MessagingAllowlistEntry {
  return {
    entryId: r.entry_id as string,
    connectorId: r.connector_id as string,
    tenantId: r.tenant_id as string,
    channel: r.channel as MessagingAllowlistEntry['channel'],
    peerId: r.peer_id as string,
    addedAt: r.added_at as string,
  };
}

function rowToTurnPg(r: Row): MessagingTurnRecord {
  return {
    turnId: r.turn_id as string,
    sessionKey: r.session_key as string,
    tenantId: r.tenant_id as string,
    role: r.role as MessagingTurnRecord['role'],
    content: r.content as string,
    runId: (r.run_id as string | null) ?? undefined,
    at: r.at as string,
  };
}

function rowToDeliveryLogPg(r: Row): DeliveryLogRecord {
  return {
    logId: r.log_id as string,
    tenantId: r.tenant_id as string,
    relayId: (r.relay_id as string | null) ?? undefined,
    channel: r.channel as DeliveryLogRecord['channel'],
    direction: r.direction as DeliveryLogRecord['direction'],
    conversationId: r.conversation_id as string,
    status: r.status as string,
    detail: (r.detail as string | null) ?? undefined,
    at: r.at as string,
  };
}

/** ADR 1124 D1 — the ADR 1114 stamp, for a run that is being DELETED (mirrors
 *  sqlite): every still-open request about it reads `run-deleted`, unread →
 *  read. Runs inside the delete's own transaction, on the ADR 1114 partial
 *  index `(tenant_id, run_id) WHERE interrupt_id IS NOT NULL`. */
type IdemClaimInput = Parameters<Storage['claimIdempotentResponse']>[0];

/**
 * ADR 0549 / ADR 1194 I1 — the ledger claim, run on `client` inside the caller's
 * transaction (which holds the (tenant, key) advisory lock).
 *
 * The namespace a new row is NOT inserted under is read first: a row there was
 * written by the other side of a rolling deploy (I2 writes canonical, I1 and
 * pre-I1 write legacy) and decides the outcome against ITS digest. Otherwise
 * one statement decides, so there is no window between "is there a row" and
 * "what does it say": the INSERT wins or the ON CONFLICT DO NOTHING loses, and
 * only the loser reads.
 */
async function claimIdempotentResponseIn(client: PoolClient, input: IdemClaimInput): Promise<IdempotentClaim> {
  const claimExpiresAt = new Date(Date.parse(input.createdAt) + input.leaseMs).toISOString();
  const canonical = { endpoint: input.endpoint, requestDigest: input.requestDigest };
  const legacy = input.legacy ? { endpoint: input.legacy.endpoint, requestDigest: input.legacy.requestDigest } : undefined;
  const insertNs = legacy && input.legacy!.insertHere ? legacy : canonical;
  const otherNs = legacy ? (insertNs === legacy ? canonical : legacy) : undefined;
  const selectRow = async (endpoint: string) => (await client.query(
    `SELECT request_digest, state, response_status, response_body, claim_token, claim_expires_at
       FROM idempotent_response
      WHERE tenant_id = $1 AND endpoint_id = $2 AND idempotency_key = $3`,
    [input.tenantId, endpoint, input.key],
  )).rows;
  if (otherNs) {
    const other = await selectRow(otherNs.endpoint);
    if (other.length > 0) return decideIdempotentRow(client, input, otherNs, other[0]!, claimExpiresAt);
  }
  const firstToken = randomUUID();
  const insert = () => client.query(
    `INSERT INTO idempotent_response
       (tenant_id, endpoint_id, idempotency_key, request_digest, state,
        claim_token, claim_expires_at, created_at, updated_at)
     VALUES ($1,$2,$3,$4,'pending',$5,$6::timestamptz,$7::timestamptz,$7::timestamptz)
     ON CONFLICT (tenant_id, endpoint_id, idempotency_key) DO NOTHING
     RETURNING idempotency_key`,
    [input.tenantId, insertNs.endpoint, input.key, insertNs.requestDigest, firstToken, claimExpiresAt, input.createdAt],
  );
  const ins = await insert();
  if (ins.rowCount === 1) return { outcome: 'claimed', claimToken: firstToken, claimedAs: insertNs.endpoint };
  const rows = await selectRow(insertNs.endpoint);
  // NOT "reachable only when a row exists" — that comment was wrong, and the
  // `!` it justified was a 500 waiting for a race.
  //
  // The INSERT conflicted, so a row existed at THAT instant. Between the
  // conflict and this SELECT the winner can finish and its `finally` can
  // release the pending row (`DELETE ... WHERE claim_token = ...`), leaving
  // this read empty. The advisory lock does not close this: a pre-I1 binary
  // (ADR 1194) takes no lock. `rows[0]!` then made `r.request_digest` throw a
  // TypeError, and the caller got a 500 for a request that should simply have
  // re-claimed. SQLite is immune — its claim is one transaction.
  //
  // The row vanishing means nobody owns the key any more, so the honest
  // answer is to try the claim again. Bounded to ONE retry: a second empty
  // read means something other than a race is happening, and a loop here
  // would turn a storage anomaly into a hot spin on the request path.
  if (rows.length === 0) {
    const retry = await insert();
    if (retry.rowCount === 1) return { outcome: 'claimed', claimToken: firstToken, claimedAs: insertNs.endpoint };
    const again = await selectRow(insertNs.endpoint);
    if (again.length === 0) {
      throw new Error(
        'idempotent_response row vanished twice between conflict and read — the claim keyspace is not behaving as a keyspace',
      );
    }
    rows.push(again[0]);
  }
  return decideIdempotentRow(client, input, insertNs, rows[0]!, claimExpiresAt);
}

/** Decide a claim against a row that exists in namespace `ns`; never inserts. */
async function decideIdempotentRow(
  client: PoolClient,
  input: IdemClaimInput,
  ns: { endpoint: string; requestDigest: string },
  r: Record<string, unknown>,
  claimExpiresAt: string,
): Promise<IdempotentClaim> {
  if ((r.request_digest as string) !== ns.requestDigest) return { outcome: 'mismatch' };
  if ((r.state as string) === 'completed') {
    return {
      outcome: 'replay',
      responseStatus: (r.response_status as number | null) ?? 200,
      responseBody: (r.response_body as string | null) ?? '',
    };
  }
  // ADR 0549 P1 — pending. An EXPIRED lease means the holder is dead (a
  // live one cannot outlive a lease derived from the request timeout), so
  // reclaim. The `claim_token IS NOT DISTINCT FROM` predicate is the
  // compare-and-set — two callers racing to reclaim the same dead claim
  // cannot both win, and it tolerates a NULL token on legacy rows.
  const reclaimToken = randomUUID();
  const re = await client.query(
    `UPDATE idempotent_response
        SET claim_token = $4, claim_expires_at = $5::timestamptz, updated_at = $6::timestamptz
      WHERE tenant_id = $1 AND endpoint_id = $2 AND idempotency_key = $3
        AND state = 'pending'
        AND claim_expires_at < $6::timestamptz
        AND claim_token IS NOT DISTINCT FROM $7
      RETURNING idempotency_key`,
    [
      input.tenantId, ns.endpoint, input.key,
      reclaimToken, claimExpiresAt, input.createdAt,
      (r.claim_token as string | null),
    ],
  );
  // `reclaimed` distinguishes THIS branch from a first claim for ADR 0556
  // P1's recovery signal — the CAS predicate above is what makes it a fact
  // rather than an assumption. Must match the SQLite adapter exactly; the
  // adapter-parity suite is what holds the two together.
  if (re.rowCount === 1) return { outcome: 'claimed', claimToken: reclaimToken, claimedAs: ns.endpoint, reclaimed: true };
  return { outcome: 'in-flight' };
}

/**
 * ADR 1222 D2 — the gauge's walk: a loose index scan of `table`'s distinct
 * `run_id` values after the cursor, at most `limit` of them, each with whether
 * its run row exists. Every step is `ORDER BY run_id LIMIT 1` on the table's
 * `run_id`-leading index, so the cost is one index probe per distinct run
 * however many rows each run has. The other adapter runs the same text.
 * `table` is a checked `RUN_CHILD_TABLES` constant.
 */
function walkRunChildRunsSql(table: RunChildTable, after: string, limit: string): string {
  return `WITH RECURSIVE w(run_id, n) AS (
      SELECT f.run_id, 1 FROM (SELECT run_id FROM ${table} WHERE run_id > ${after} ORDER BY run_id LIMIT 1) f
      UNION ALL
      SELECT (SELECT c.run_id FROM ${table} c WHERE c.run_id > w.run_id ORDER BY c.run_id LIMIT 1), w.n + 1
        FROM w WHERE w.run_id IS NOT NULL AND w.n < ${limit}
    )
    SELECT w.run_id AS run_id, EXISTS (SELECT 1 FROM runs r WHERE r.run_id = w.run_id) AS live
      FROM w WHERE w.run_id IS NOT NULL ORDER BY w.run_id`;
}

/** One literal statement per run-child table: the `Record` makes a table added
 *  to `RUN_CHILD_TABLES` a compile error until it has its delete, and literal
 *  table names keep the ADR 1185 scope map's SQL scan exact. */
const RUN_CHILD_DELETE_SQL: Readonly<Record<RunChildTable, string>> = {
  events: `DELETE FROM events WHERE run_id = ANY($1::text[])`,
  interrupts: `DELETE FROM interrupts WHERE run_id = ANY($1::text[])`,
  invocation_log: `DELETE FROM invocation_log WHERE run_id = ANY($1::text[])`,
  invocation_claim: `DELETE FROM invocation_claim WHERE run_id = ANY($1::text[])`,
  effect_escape_ledger: `DELETE FROM effect_escape_ledger WHERE run_id = ANY($1::text[])`,
  annotations: `DELETE FROM annotations WHERE run_id = ANY($1::text[])`,
  agent_run_activity: `DELETE FROM agent_run_activity WHERE run_id = ANY($1::text[])`,
  dispatch_outbox: `DELETE FROM dispatch_outbox WHERE run_id = ANY($1::text[])`,
};
/** The same, for one run (`deleteRun`): a plain equality. pg-mem answers
 *  `= ANY($1)` through a single-column index as empty (MEASURED on
 *  `agent_run_activity`, `dispatch_outbox`, `envelope_correlations`,
 *  `invocation_claim`, `host_ext_kv`), and the single-run path is the one its
 *  tests drive; real Postgres treats both forms alike. */
const RUN_CHILD_DELETE_ONE_SQL: Readonly<Record<RunChildTable, string>> = {
  events: `DELETE FROM events WHERE run_id = $1`,
  interrupts: `DELETE FROM interrupts WHERE run_id = $1`,
  invocation_log: `DELETE FROM invocation_log WHERE run_id = $1`,
  invocation_claim: `DELETE FROM invocation_claim WHERE run_id = $1`,
  effect_escape_ledger: `DELETE FROM effect_escape_ledger WHERE run_id = $1`,
  annotations: `DELETE FROM annotations WHERE run_id = $1`,
  agent_run_activity: `DELETE FROM agent_run_activity WHERE run_id = $1`,
  dispatch_outbox: `DELETE FROM dispatch_outbox WHERE run_id = $1`,
};

/**
 * ADR 1222 D1 — delete every child of `runs`: each table of the one list
 * (`RUN_CHILD_TABLES`), then the run-keyed kv rows. Runs inside the caller's
 * transaction. `tenantWide` (tenant teardown only) replaces the per-run
 * tool-boundary patterns with that tenant's two prefixes.
 */
async function deleteRunChildrenPg(
  client: PoolClient,
  runs: ReadonlyArray<{ runId: string; tenantId: string | null }>,
  opts: { tenantWide?: string } = {},
): Promise<Record<RunChildTable | 'kv' | 'analytics', number>> {
  const runIds = runs.map((r) => r.runId);
  const counts = { kv: 0, analytics: 0 } as Record<RunChildTable | 'kv' | 'analytics', number>;
  const one = runIds.length === 1;
  for (const table of RUN_CHILD_TABLES) {
    counts[table] = runIds.length === 0 ? 0
      : (await client.query(one ? RUN_CHILD_DELETE_ONE_SQL[table] : RUN_CHILD_DELETE_SQL[table], [one ? runIds[0] : runIds])).rowCount ?? 0;
  }
  if (one) {
    for (const k of runChildKvKeys(runIds[0]!)) counts.kv += (await client.query(`DELETE FROM host_ext_kv WHERE k = $1`, [k])).rowCount ?? 0;
  } else if (runIds.length > 0) {
    counts.kv += (await client.query(`DELETE FROM host_ext_kv WHERE k = ANY($1::text[])`, [runIds.flatMap(runChildKvKeys)])).rowCount ?? 0;
  }
  // Backslash is Postgres's default LIKE escape (pg-mem cannot parse an ESCAPE clause).
  for (const { runId, tenantId } of runs) {
    const patterns = opts.tenantWide ? runChildKvPatterns(runId) : [...runChildKvPatterns(runId), ...runChildTenantKvPatterns(tenantId, runId)];
    for (const p of patterns) counts.kv += (await client.query(`DELETE FROM host_ext_kv WHERE k LIKE $1`, [p])).rowCount ?? 0;
  }
  if (opts.tenantWide) {
    for (const p of tenantRunKvPatterns(opts.tenantWide)) counts.kv += (await client.query(`DELETE FROM host_ext_kv WHERE k LIKE $1`, [p])).rowCount ?? 0;
  }
  // OUT-2 — a deleted run's PENDING analytics rows go with it, so they never
  // export after the run is gone. Exported rows are already in the object store;
  // a tenant teardown (`tenantWide`) deletes the tenant's whole outbox itself.
  if (!opts.tenantWide) counts.analytics = await deleteRunPendingAnalyticsPg(client, runs);
  return counts;
}

/** OUT-2 — delete the pending outbox rows of `runs`, one statement per tenant
 *  (the `(tenant_id, occurred_at)` index narrows each to its tenant). */
async function deleteRunPendingAnalyticsPg(client: PoolClient, runs: ReadonlyArray<{ runId: string; tenantId: string | null }>): Promise<number> {
  const byTenant = new Map<string | null, string[]>();
  for (const { runId, tenantId } of runs) {
    const refs = byTenant.get(tenantId) ?? [];
    refs.push(runOutboxSubjectRef(runId));
    byTenant.set(tenantId, refs);
  }
  let n = 0;
  for (const [tenantId, refs] of byTenant) {
    const res = tenantId === null
      ? await client.query(`DELETE FROM analytics_event_outbox WHERE tenant_id IS NULL AND exported_at IS NULL AND subject_ref = ANY($1::text[])`, [refs])
      : await client.query(`DELETE FROM analytics_event_outbox WHERE tenant_id = $1 AND exported_at IS NULL AND subject_ref = ANY($2::text[])`, [tenantId, refs]);
    n += res.rowCount ?? 0;
  }
  return n;
}

/** ADR 1222 D3 — a 23503 raised by a run-child foreign key, as the typed error. */
function runChildFkViolation(err: unknown, runId: string): RunChildRunMissingError | null {
  if (typeof err !== 'object' || err === null) return null;
  const e = err as { code?: unknown; constraint?: unknown; detail?: unknown };
  if (e.code !== '23503') return null;
  const table = runChildTableOfFk(e.constraint);
  if (!table) return null;
  // A multi-run batch names the offending run in the detail: `Key (run_id)=(<id>) is not present …`.
  const named = typeof e.detail === 'string' ? /^Key \(run_id\)=\((.*)\) is not present/.exec(e.detail)?.[1] : undefined;
  return new RunChildRunMissingError(table, named ?? runId);
}

/** Run a child write, mapping a run-child 23503 to `RunChildRunMissingError`. */
async function childWrite<T>(runId: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    throw runChildFkViolation(err, runId) ?? err;
  }
}

async function stampDeletedRunRequests(client: PoolClient, tenantId: string, runId: string, at: string = new Date().toISOString()): Promise<number> {
  const res = await client.query(
    `UPDATE notifications
        SET metadata = COALESCE(metadata, '{}'::jsonb) || $3::jsonb,
            read_at = CASE WHEN status = 'unread' THEN COALESCE(read_at, $4::timestamptz) ELSE read_at END,
            status = CASE WHEN status = 'unread' THEN 'read' ELSE status END
      WHERE tenant_id = $1 AND run_id = $2 AND interrupt_id IS NOT NULL
        AND status <> 'archived'
        AND (metadata IS NULL OR metadata->'resolution' IS NULL)`,
    [tenantId, runId, JSON.stringify({ resolution: { state: 'run-deleted', at } }), at],
  );
  return res.rowCount ?? 0;
}

