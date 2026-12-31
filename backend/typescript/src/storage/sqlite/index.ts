/**
 * sqlite-backed Storage implementation. Default for the sample.
 *
 * Uses better-sqlite3 (synchronous API). The synchronous boundary is
 * fine here because the executor is single-process and the sample
 * doesn't claim multi-instance — production deployers swap for
 * Postgres / Firestore behind the same `Storage` interface.
 */

import Database from 'better-sqlite3';
import { HOSTEXT_INDEX_NAME_RE, hostExtIndexDropDdl, sqliteHostExtIndexDdl, sqliteHostExtIndexRead, sqliteHostExtProjectionSql } from '../hostExtIndexDdl.js';
import { aggregateHostExtTenantActivity, HOSTEXT_ACTIVITY_ROW_CAP } from '../hostExtActivity.js';
import { kvGroupOf, kvNamespaceOf, kvPrefixRegistry, sortKvPrefixStats } from '../kvNamespaceStats.js';
import { withRemovalStamp } from '../runRetentionStamp.js';
import { planHostExtRekey, rekeyTenantSegment, runBudgetBucketBelongsTo, runBudgetBucketTenant, tenantFoldNeedles, TENANT_FOLD_SUM_COLUMNS, quoteIdent } from '../tenantMigration.js';
import { TERMINAL_RUN_STATUSES } from '@openwop/openwop';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { NotificationRetentionCandidate, UsageLikeMatcher, WebhookClaimOptions } from '../storage.js';
import type {
  ChatMessageRecord,
  ChatSessionRecord,
  DispatchOutboxRecord,
  EventRecord,
  IdempotencyRecord,
  InterruptRecord,
  NotificationRecord,
  NotificationStatus,
  PushSubscriptionRecord,
  RunRecord,
  UserAgentRecord,
  WebhookDeliveryRecord,
  WebhookSubscriptionRecord,
} from '../../types.js';
import type { IdempotentClaim } from '../../host/idempotentResponse.js';
import type { WorkspaceFileRow } from '../../host/workspaceStore.js';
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
} from '../../messaging/types.js';
import { egressExtraJson, applyEgressExtra } from '../../messaging/types.js';
import { ACTIVE_RUN_GROUPS_CAP, ADMISSION_HOLDING_STATUSES, AdmissionRefusedError, IdempotentCommitRejectedError, PAYLOAD_KEY_RE, RUN_FINAL_STATUSES, kvMetaParams, kvExpiryClear, type KvFencedResult, type KvWriteMeta, type Storage } from '../storage.js';
import { applyMigrations } from './schema.js';
import { decodeRecord, foldConflictError, pageOf, planFoldCollisions, typedTableFoldPolicy, typedTableReferenceError, planCount, planDelete, planGet, planInsert, planDeleteIds, planPurgeSelect, planQuery, planSwap, planUpsert, SQLITE_TABLE_SEQ_BUMP, type TableDef } from '../typedTable.js';
import { resolveTxScope } from '../tenantTxContext.js';
import { installSqliteRowShadow } from '../tenantRowShadow.js';
import { auditTenantOf, RUN_CHILD_TENANT_TABLES, PARENT_TENANT_TABLES, PARENT_TENANT_SOURCE, isTenantBulkTable } from '../auditTenant.js';
import { isForwardExecutionEvent, RunLogClosedError, TERMINAL_RUN_EVENT_TYPES } from '../runLogClosure.js';
import { nextChatMessageCreatedAt } from '../chatMessageOrder.js';
import { TENANT_COUNT_CHILDREN, RUN_CHILD_TABLES, RunChildRunMissingError, isRunChildTable, readRunChildFkMode, runChildKeyedTables, runChildKvKeys, runChildKvPatterns, runChildTenantKvPatterns, tenantRunKvPatterns, type RunChildTable, RUN_CHILD_CLEAN_MAX_IDS } from '../runChildren.js';
import { analyticsOutboxEnabled, noteAnalyticsOutboxInsertFailed, runAnalyticsOutboxFault, runEventOutboxRow, runOutboxSubjectRef, admitRunEventOutboxRow, validateAnalyticsOutboxRow, AnalyticsOutboxBudget, ANALYTICS_OUTBOX_LIMITS, ANALYTICS_DEAD_LETTER_FLOOR, type AnalyticsOutboxRow, type StoredAnalyticsOutboxRow, type AppendEventOptions } from '../analyticsOutbox.js';

/** Every table with a `tenant_id` column, read from the live schema (memoized
 *  per Database). The single source of truth for tenant-scoped bulk ops
 *  (ADR 0003 Phase 4c) — see `../tenantMigration.ts`. Introspection means a new
 *  tenant table is covered automatically; nothing to register, nothing to forget. */
/** ADR 1124 D1 — the ADR 1114 stamp, for a run that is being DELETED: every
 *  still-open request about it reads `run-deleted` and unread → read. Called
 *  inside the delete's own transaction, so the two never disagree. Rows that
 *  name no interrupt, archived rows and already-stamped rows are untouched. */
function stampDeletedRunRequests(db: Database.Database, tenantId: string, runId: string, at: string = new Date().toISOString()): number {
  const res = db.prepare(
    `UPDATE notifications
        SET metadata = json_set(COALESCE(metadata, '{}'), '$.resolution', json(?)),
            read_at = CASE WHEN status = 'unread' THEN COALESCE(read_at, ?) ELSE read_at END,
            status = CASE WHEN status = 'unread' THEN 'read' ELSE status END
      WHERE tenant_id = ? AND run_id = ? AND interrupt_id IS NOT NULL
        AND status <> 'archived'
        AND json_extract(COALESCE(metadata, '{}'), '$.resolution') IS NULL`,
  ).run(JSON.stringify({ state: 'run-deleted', at }), at, tenantId, runId);
  return Number(res.changes ?? 0);
}

/**
 * ADR 0287 + ADR 1172 correction (grade-workflows) — the ONE selection of runs
 * the engine-table prune may delete (mirrors `prunableRunWhere` in
 * postgres/index.ts; shared with the dry-run count). Aliased `r`. Kept: non-
 * terminal, fresh, a held tenant's, pinned (`metadata.pinned` true / "true";
 * an unparseable `metadata` is KEPT — keep when unsure), and the
 * `parent_run_id` of any NON-terminal run (a live fork's source). Bind with
 * `prunableRunParams`.
 */
function prunableRunWhere(): string {
  const t = TERMINAL_RUN_STATUSES.map(() => '?').join(',');
  return `WHERE r.status IN (${t}) AND r.updated_at < ?
    AND r.tenant_id NOT IN (SELECT value FROM json_each(?))
    AND NOT (CASE WHEN r.metadata IS NULL THEN 0
                  WHEN json_valid(r.metadata) THEN COALESCE(json_extract(r.metadata, '$.pinned') IN (1, 'true'), 0)
                  ELSE 1 END)
    AND NOT EXISTS (SELECT 1 FROM runs f WHERE f.parent_run_id = r.run_id AND f.status NOT IN (${t}))`;
}
/**
 * ADR 1221 D4 — the ONE selection the class sweep's page and its count share
 * (mirrors `pgKvExpiredWhere` in postgres/index.ts). Binds: ns, beforeIso, the
 * held tenants as a JSON array. A row with no `tenant_id` stays in the selection
 * (`NULL NOT IN (...)` is NULL); the caller resolves it.
 */
function sqliteKvExpiredWhere(untenanted: 'include' | 'only' = 'include'): string {
  return `ns = ? AND expires_at IS NOT NULL AND expires_at < ?
    AND (tenant_id IS NULL OR tenant_id NOT IN (SELECT value FROM json_each(?)))${untenanted === 'only' ? ' AND tenant_id IS NULL' : ''}`;
}
function prunableRunParams(cutoffIso: string, heldTenantIdsJson: string): unknown[] {
  return [...TERMINAL_RUN_STATUSES, cutoffIso, heldTenantIdsJson, ...TERMINAL_RUN_STATUSES];
}

const tenantTablesCache = new WeakMap<Database.Database, string[]>();
/** ADR 1175 — per tenant table, the OTHER columns of each unique key (primary
 *  key or unique index) that includes `tenant_id`. Partial indexes are skipped.
 *  The Postgres adapter's `tenantUniqueKeysPg` is its lockstep twin. */
const tenantUniqueKeysCache = new WeakMap<Database.Database, Map<string, string[][]>>();
function tenantUniqueKeys(db: Database.Database): Map<string, string[][]> {
  const cached = tenantUniqueKeysCache.get(db);
  if (cached) return cached;
  const out = new Map<string, string[][]>();
  for (const t of tenantScopedTables(db)) {
    const idx = db.prepare(`SELECT name, "unique" AS u, partial FROM pragma_index_list(?)`).all(t) as Array<{ name: string; u: number; partial: number }>;
    for (const i of idx) {
      if (!i.u || i.partial) continue;
      const cols = (db.prepare(`SELECT name FROM pragma_index_info(?) ORDER BY seqno`).all(i.name) as Array<{ name: string | null }>).map((c) => c.name);
      if (cols.some((c) => c === null) || !cols.includes('tenant_id')) continue; // expression column, or not tenant-keyed
      const list = out.get(t) ?? [];
      list.push((cols as string[]).filter((c) => c !== 'tenant_id'));
      out.set(t, list);
    }
  }
  tenantUniqueKeysCache.set(db, out);
  return out;
}

function tenantScopedTables(db: Database.Database): string[] {
  const cached = tenantTablesCache.get(db);
  if (cached) return cached;
  const rows = db
    .prepare(
      `SELECT m.name AS name FROM sqlite_master m
       WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%'
         AND EXISTS (SELECT 1 FROM pragma_table_info(m.name) p WHERE p.name = 'tenant_id')
       ORDER BY m.name`,
    )
    .all() as Array<{ name: string }>;
  // ADR 1165 — `audit_log` carries `tenant_id` but is exempt from teardown and
  // the fold: security events persist past deletion by design. STO-1: the run's
  // child tables are never addressed by `tenant_id` either (`isTenantBulkTable`).
  const names = rows.map((r) => r.name).filter(isTenantBulkTable);
  tenantTablesCache.set(db, names);
  return names;
}

/** better-sqlite3's in-memory sentinel. A `Database` opened on it is private to
 *  that instance — two opens are two independent databases. */
const SQLITE_MEMORY = ':memory:';

/**
 * ADR 0868 — the smallest string greater (in UTF-8 byte order) than every key
 * that starts with `prefix`: the prefix with its last code point incremented.
 * UTF-8 preserves code-point order, so this is an exact exclusive upper bound.
 * `null` = unbounded (empty prefix, or every code point already at U+10FFFF).
 */
export function prefixUpperBound(prefix: string): string | null {
  const cps = [...prefix];
  while (cps.length > 0) {
    const cp = cps.pop()!.codePointAt(0)!;
    if (cp >= 0x10ffff) continue;
    const next = cp + 1 === 0xd800 ? 0xe000 : cp + 1; // skip the surrogate block
    return cps.join('') + String.fromCodePoint(next);
  }
  return null;
}

/**
 * Resolve a caller's argument to something `new Database(...)` should be handed
 * (H18).
 *
 * WHY THIS EXISTS. `openSqliteStorage` treated its argument as a bare filesystem
 * path, unconditionally. `openStorage()` in `../index.ts` maps `memory://` to
 * `:memory:` before calling here, so the app path was fine — but a DIRECT caller
 * passing the DSN went through `resolve('memory://')`, which normalises to
 * `<cwd>/memory:`, and the process quietly created a real sqlite FILE literally
 * named `memory:`. `test/egress-policy.unit.test.ts` was doing exactly that, so
 * `backend/typescript/memory:` appeared on developer machines (hence the
 * `.gitignore` entries).
 *
 * That is not merely untidy. ADR 0551 P1 found the compound failure: a stale
 * on-disk `memory:` DB stamped at a migration number that a later renumber
 * REUSED then SKIPPED the real migration at that number and reported itself
 * fully migrated. An in-memory database cannot be stale, so removing the file's
 * ability to exist removes the whole class.
 *
 * The rule: understood in-memory spellings become the sentinel; an unrecognised
 * `scheme://` argument THROWS rather than being silently turned into a filename.
 * Anything else is a path, exactly as before.
 */
export function resolveSqliteTarget(dbPath: string): string {
  if (dbPath === SQLITE_MEMORY) return SQLITE_MEMORY;
  // `memory://`, `memory://anything` — mirrors `openStorage`'s `startsWith`
  // test so the two entry points cannot disagree about what a DSN means.
  if (dbPath.startsWith('memory://')) return SQLITE_MEMORY;
  if (dbPath === 'sqlite://:memory:') return SQLITE_MEMORY;
  // A `sqlite://` DSN handed straight here is unambiguous; take the path half.
  // (`openStorage` normally strips it first — accepting it costs nothing and
  // means the two callers agree.)
  if (dbPath.startsWith('sqlite://')) {
    const path = dbPath.slice('sqlite://'.length);
    return path === SQLITE_MEMORY ? SQLITE_MEMORY : resolve(path);
  }
  // Fail LOUD on any other URL-shaped argument. Silently creating a file named
  // after the DSN is the defect above; a `postgres://` DSN reaching here would
  // otherwise produce an empty sqlite file called `postgres:` and a host that
  // looked like it had started.
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(dbPath);
  if (scheme) {
    throw new Error(
      `openSqliteStorage: unsupported DSN scheme "${scheme[1]}://" (${dbPath}). `
        + 'This function takes a filesystem PATH, `:memory:`, `memory://`, or `sqlite://<path>`. '
        + 'Use openStorage() from ../index.js for full DSN routing — passing a DSN here used to '
        + 'create a file literally named after it.',
    );
  }
  return resolve(dbPath);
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

export function openSqliteStorage(dbPath: string): Storage {
  const resolvedPath = resolveSqliteTarget(dbPath);
  if (resolvedPath !== SQLITE_MEMORY) {
    const dir = dirname(resolvedPath);
    if (isAbsolute(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }

  const db = new Database(resolvedPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  applyMigrations(db);
  // ADR 1185 ISO-6a — the result-row tenant shadow, in lockstep with the
  // Postgres adapter's pool.query hook: wrap `prepare` once, after migrations and
  // before every statement below, so `.get` / `.all` results returned to a
  // tenant are checked for another tenant's rows. Off by default
  // (OPENWOP_TENANT_SHADOW=log); off, `prepare` is not touched.
  installSqliteRowShadow(db, () => resolveTxScope({}, { countMismatch: false }));

  // ADR 1222 D4 — SQLite gets no foreign key on the existing run-child tables
  // (adding one rebuilds the table). Instead each append to a keyed table checks
  // the run row in the same transaction and refuses with the error Postgres's
  // 23503 maps to. The keyed set follows `OPENWOP_PG_RUN_CHILD_FK` (default
  // `cold`; `off` turns the check off); an unknown value refuses the boot.
  const runChildChecked: ReadonlySet<RunChildTable> = new Set(runChildKeyedTables(readRunChildFkMode()));
  const runRowExistsStmt = db.prepare(`SELECT 1 AS one FROM runs WHERE run_id = ?`);
  const assertRunRow = (table: RunChildTable, runId: string): void => {
    if (runChildChecked.has(table) && runRowExistsStmt.get(runId) === undefined) throw new RunChildRunMissingError(table, runId);
  };
  /** Check-then-write as ONE transaction (a savepoint when already inside one). */
  const guardedChildWrite = <T>(table: RunChildTable, runId: string, write: () => T): T => {
    if (!runChildChecked.has(table)) return write();
    return db.transaction((): T => { assertRunRow(table, runId); return write(); })();
  };

  /**
   * ADR 1222 D1 — delete every child of `runs`: each table of the one list,
   * then the run-keyed kv rows. Call inside the caller's transaction.
   * `tenantWide` (tenant teardown only) replaces the per-run tool-boundary
   * patterns with that tenant's two prefixes.
   */
  const deleteRunChildren = (runs: ReadonlyArray<{ runId: string; tenantId: string | null }>, opts: { tenantWide?: string } = {}): Record<RunChildTable | 'kv' | 'analytics', number> => {
    const counts = { kv: 0, analytics: 0 } as Record<RunChildTable | 'kv' | 'analytics', number>;
    for (const table of RUN_CHILD_TABLES) counts[table] = 0;
    const kvLike = db.prepare(`DELETE FROM host_ext_kv WHERE k LIKE ? ESCAPE '\\'`);
    const kvKey = db.prepare(`DELETE FROM host_ext_kv WHERE k = ?`);
    for (const { runId, tenantId } of runs) {
      // `table` is a compile-time constant from RUN_CHILD_TABLES.
      for (const table of RUN_CHILD_TABLES) counts[table] += Number(db.prepare(`DELETE FROM ${table} WHERE run_id = ?`).run(runId).changes ?? 0);
      for (const k of runChildKvKeys(runId)) counts.kv += Number(kvKey.run(k).changes ?? 0);
      const patterns = opts.tenantWide ? runChildKvPatterns(runId) : [...runChildKvPatterns(runId), ...runChildTenantKvPatterns(tenantId, runId)];
      for (const pattern of patterns) counts.kv += Number(kvLike.run(pattern).changes ?? 0);
    }
    if (opts.tenantWide) for (const pattern of tenantRunKvPatterns(opts.tenantWide)) counts.kv += Number(kvLike.run(pattern).changes ?? 0);
    // OUT-2 — a deleted run's PENDING analytics rows go with it (mirrors postgres);
    // a tenant teardown deletes the tenant's whole outbox itself.
    if (!opts.tenantWide) {
      const pendingOutbox = db.prepare(`DELETE FROM analytics_event_outbox WHERE tenant_id IS ? AND exported_at IS NULL AND subject_ref = ?`);
      for (const { runId, tenantId } of runs) counts.analytics += Number(pendingOutbox.run(tenantId, runOutboxSubjectRef(runId)).changes ?? 0);
    }
    return counts;
  };
  // ADR 1163 — tail of the in-process app-migration lock queue (see `withMigrationLock`).
  let migrationLockTail: Promise<void> = Promise.resolve();

  // Cross-instance pub/sub is in-process here: sqlite is single-node, so an
  // EventEmitter delivers a publish to every subscriber in the one process.
  // (The Postgres adapter uses LISTEN/NOTIFY for true cross-instance fan-out.)
  const pubsub = new EventEmitter();
  pubsub.setMaxListeners(0); // many concurrent SSE subscribers

  /** ADR 1203 D6 — the next version of a typed table, from its one-row counter.
   *  Call only inside the write's transaction. */
  const sqliteNextTableVersion = (def: TableDef): number =>
    Number((db.prepare(SQLITE_TABLE_SEQ_BUMP).get(def.name) as { last_version: number }).last_version);

  // ── statements (prepared once for reuse) ──

  const insertRunStmt = db.prepare(`
    INSERT INTO runs (
      run_id, workflow_id, tenant_id, scope_id, status,
      inputs, metadata, configurable, callback_url,
      idempotency_key, parent_run_id, parent_seq, fork_mode,
      created_at, updated_at, completed_at, error_code, error_message,
      current_node_id, scheduler_snapshot, event_log_schema_version
    ) VALUES (
      @runId, @workflowId, @tenantId, @scopeId, @status,
      @inputs, @metadata, @configurable, @callbackUrl,
      @idempotencyKey, @parentRunId, @parentSeq, @forkMode,
      @createdAt, @updatedAt, @completedAt, @errorCode, @errorMessage,
      @currentNodeId, @schedulerSnapshot, @eventLogSchemaVersion
    )
  `);

  const getRunStmt = db.prepare(`SELECT * FROM runs WHERE run_id = ?`);
  const runMetadataFlagStmt = db.prepare(
    `SELECT 1 FROM runs, json_each(COALESCE(runs.metadata, '{}')) AS j WHERE runs.run_id = ? AND j.key = ? AND j.type = 'true'`,
  );

  // ADR 1180 P2 — the one host_ext_kv upsert (kvSet + a successful CAS). The
  // database bumps `version` on every write; an omitted meta field binds NULL,
  // which COALESCE reads as "keep the stored stamp". ADR 1220 D4: the last
  // parameter is the clear flag (`kvExpiryClear`), 1 = set `expires_at` NULL.
  const kvUpsert = db.prepare(`
    INSERT INTO host_ext_kv (k, v, updated_at, ns, tenant_id, expires_at, version)
    VALUES (?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at,
      ns = COALESCE(excluded.ns, host_ext_kv.ns),
      tenant_id = COALESCE(excluded.tenant_id, host_ext_kv.tenant_id),
      expires_at = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(excluded.expires_at, host_ext_kv.expires_at) END,
      version = host_ext_kv.version + 1
  `);
  // ADR 1223 — the kv write statements, shared by the unfenced methods and
  // `kvFenced` so both run the same SQL. Synchronous: a caller composes them
  // inside a `db.transaction`.
  function kvDeleteSync(key: string): boolean {
    return db.prepare(`DELETE FROM host_ext_kv WHERE k = ?`).run(key).changes > 0;
  }
  function kvCompareAndDeleteSync(key: string, expected: string, expectedVersion: number | undefined): boolean {
    // ADR 1180 P5 — a version, when given, is checked IN ADDITION to the text.
    const info = expectedVersion === undefined
      ? db.prepare('DELETE FROM host_ext_kv WHERE k = ? AND v = ?').run(key, expected)
      : db.prepare('DELETE FROM host_ext_kv WHERE k = ? AND v = ? AND version = ?').run(key, expected, expectedVersion);
    return info.changes > 0;
  }
  /** Compare-then-set; the caller holds a transaction. The write goes through
   *  the same upsert as kvSet, so it bumps `version` (ADR 1180 P2). ADR 1180
   *  P5: with `expectedVersion` (and a non-null `expected`) the row's version
   *  must match too; without it the compare is text only, as before. */
  function kvCompareAndSwapSync(key: string, expected: string | null, next: string, meta: KvWriteMeta | undefined, expectedVersion: number | undefined): { swapped: boolean; actual: string | null } {
    const row = db.prepare(`SELECT v, version FROM host_ext_kv WHERE k = ?`).get(key) as { v: string; version: number } | undefined;
    const actual = row?.v ?? null;
    if (actual !== expected) return { swapped: false, actual };
    if (expected !== null && expectedVersion !== undefined && Number(row?.version) !== expectedVersion) return { swapped: false, actual };
    kvUpsert.run(key, next, new Date().toISOString(), ...kvMetaParams(meta), kvExpiryClear(meta) ? 1 : 0);
    return { swapped: true, actual: next };
  }

  // ADR 1226 P5a — every tenant's runs completed in [from, to), newest first.
  // ISO text compares in time order; `idx_runs_completed` serves it.
  const listRunsCompletedBetweenStmt = db.prepare(`
    SELECT * FROM runs
    WHERE completed_at >= @fromIso AND completed_at < @toIso
      AND (@beforeCompletedAt IS NULL
           OR completed_at < @beforeCompletedAt
           OR (completed_at = @beforeCompletedAt AND run_id < @beforeRunId))
    ORDER BY completed_at DESC, run_id DESC
    LIMIT @limit
  `);

  const listRunsStmt = db.prepare(`
    SELECT * FROM runs
    WHERE (@tenantId IS NULL OR tenant_id = @tenantId)
      AND (@status IS NULL OR status = @status)
      AND (@workflowId IS NULL OR workflow_id = @workflowId)
      AND (@beforeCreatedAt IS NULL
           OR created_at < @beforeCreatedAt
           OR (created_at = @beforeCreatedAt AND run_id < @beforeRunId))
    ORDER BY created_at DESC, run_id DESC
    LIMIT @limit
  `);

  // #4531 — inner LIMIT on the tenant index FIRST, the owner predicate outside it.
  const listRunSummariesStmt = db.prepare(`
    SELECT run_id, workflow_id, status, created_at, completed_at, md FROM (
      SELECT run_id, workflow_id, status, created_at, completed_at,
             json_object(
               'owner', json(json_extract(metadata, '$.owner')), 'anonPrincipal', json_extract(metadata, '$.anonPrincipal'),
               'principalKind', json_extract(metadata, '$.principalKind'), 'actingUserId', json_extract(metadata, '$.actingUserId')) AS md,
             json_extract(metadata, '$.owner.principal') AS owner_principal,
             json_extract(metadata, '$.anonPrincipal') AS anon_principal,
             json_extract(metadata, '$.actingUserId') AS acting_user_id
        FROM runs WHERE tenant_id = @tenantId
       ORDER BY created_at DESC, run_id DESC
       LIMIT @scanCap
    )
    WHERE @principal IS NULL
       OR owner_principal = @principal
       OR anon_principal = @principal
       OR acting_user_id = @subject
    ORDER BY created_at DESC, run_id DESC
    LIMIT @limit
  `);
  const runsBeyondStmt = db.prepare(`
    SELECT 1 FROM runs WHERE tenant_id = ? ORDER BY created_at DESC, run_id DESC LIMIT 1 OFFSET ?
  `);

  const listRunsByParentStmt = db.prepare(`
    SELECT * FROM runs WHERE parent_run_id = ? ORDER BY created_at ASC
  `);

  // ── run dispatch lease (multi-instance crash recovery, schema v20) ──
  const setRunDispatchLeaseStmt = db.prepare(`
    UPDATE runs
    SET dispatch_owner = @owner, dispatch_lease_expires_at = @lease
    WHERE run_id = @runId
  `);
  // ADR 0585 P0b — the RENEWAL form. Identical except for `AND dispatch_owner
  // = @owner`, and that predicate is the whole point: a renewal must never be
  // able to take a run back from a new owner. See `Storage.
  // renewRunDispatchLeaseIfOwner` for why the unconditional form above is
  // correct at dispatch and wrong as a heartbeat.
  // ADR 0740 — the EXECUTION CLAIM. One conditional UPDATE, so the predicate and
  // the write are a single atomic step even across processes sharing the file
  // (unlike `claimRunDispatchStmt` below, whose safety rests on better-sqlite3
  // serialising write transactions process-wide). Keep the predicate IDENTICAL
  // to the Postgres arm — `test/adr0740-run-execution-claim.test.ts` runs the
  // same table against whichever backend the suite boots.
  const claimRunExecutionStmt = db.prepare(`
    UPDATE runs
    SET dispatch_owner = @owner, dispatch_lease_expires_at = @lease,
        status = CASE WHEN @seenStatus IS NULL THEN status ELSE 'running' END
    WHERE run_id = @runId
      AND (@seenStatus IS NULL OR (status = @seenStatus AND scheduler_snapshot IS @seenSnapshot))
      AND status NOT IN ('completed', 'failed', 'cancelled')
      AND (
        dispatch_owner IS NULL
        OR dispatch_lease_expires_at IS NULL
        OR dispatch_lease_expires_at < @nowMs
        OR status IN ('paused', 'waiting-approval', 'waiting-input', 'waiting-external')
      )
  `);
  const runStatusForClaimStmt = db.prepare(`SELECT status FROM runs WHERE run_id = ?`);
  const renewRunDispatchLeaseIfOwnerStmt = db.prepare(`
    UPDATE runs
    SET dispatch_lease_expires_at = @lease
    WHERE run_id = @runId AND dispatch_owner = @owner
  `);
  // Select up-to-`limit` ORPHAN run ids: pending/running, past the grace
  // window (createdAt < staleBeforeIso — created_at is ISO-8601 TEXT, so
  // lexicographic compare is chronological), and the lease absent/expired.
  const selectOrphanedRunIdsStmt = db.prepare(`
    SELECT run_id FROM runs
    WHERE status IN ('pending', 'running')
      AND created_at < @staleBeforeIso
      AND (dispatch_lease_expires_at IS NULL OR dispatch_lease_expires_at < @nowMs)
    ORDER BY created_at ASC
    LIMIT @limit
  `);
  const claimRunDispatchStmt = db.prepare(`
    UPDATE runs
    SET dispatch_owner = @workerId, dispatch_lease_expires_at = @leaseExpiresAt
    WHERE run_id = @runId
  `);

  const appendEventStmt = db.prepare(`
    INSERT INTO events (event_id, run_id, sequence, type, node_id, payload, timestamp, causation_id, tenant_id)
    VALUES (@eventId, @runId, @sequence, @type, @nodeId, @payload, @timestamp, @causationId,
            (SELECT tenant_id FROM runs WHERE run_id = @runId))
  `);

  // RFC 0171 §A.3 / `events.md` §Shape + `schemas/run-event.schema.json`: the FIRST
  // event of a run is sequence 0, so the empty-log sentinel is -1 and `max + 1`
  // assigns 0 to the first append. `COALESCE(..., 0)` numbered from 1 and made an
  // empty log indistinguishable from a log holding only event 0.
  const getMaxSeqStmt = db.prepare(`SELECT COALESCE(MAX(sequence), -1) AS max FROM events WHERE run_id = ?`);

  // ADR 0754 — one indexed read replaces paging the log (see storage.ts).
  const findFirstEventByPayloadStmt = db.prepare(`
    SELECT * FROM events
    WHERE run_id = @runId AND type = @type AND json_extract(payload, @path) = @value
    ORDER BY sequence ASC
    LIMIT 1
  `);
  const findLastEventByPayloadStmt = db.prepare(`
    SELECT * FROM events
    WHERE run_id = @runId AND type = @type AND json_extract(payload, @path) = @value
      AND (@nodeId IS NULL OR node_id = @nodeId)
    ORDER BY sequence DESC LIMIT 1
  `);
  const findFirstNodeEventByPayloadStmt = db.prepare(`
    SELECT * FROM events
    WHERE run_id = @runId AND type = @type AND node_id = @nodeId AND json_extract(payload, @path) = @value
    ORDER BY sequence ASC LIMIT 1
  `);
  const listEventsStmt = db.prepare(`
    SELECT * FROM events
    WHERE run_id = @runId AND sequence > @fromSeq
    ORDER BY sequence ASC
    LIMIT @limit
  `);

  const insertInterruptStmt = db.prepare(`
    INSERT INTO interrupts (
      interrupt_id, run_id, node_id, kind, token, data, resume_schema, created_at, expires_at, resolved_at, resolved_value, tenant_id
    ) VALUES (
      @interruptId, @runId, @nodeId, @kind, @token, @data, @resumeSchema, @createdAt, @expiresAt, @resolvedAt, @resolvedValue,
      (SELECT tenant_id FROM runs WHERE run_id = @runId)
    )
  `);

  const getInterruptStmt = db.prepare(`SELECT * FROM interrupts WHERE interrupt_id = ?`);
  const getInterruptByTokenStmt = db.prepare(`SELECT * FROM interrupts WHERE token = ?`);
  const getInterruptByNodeStmt = db.prepare(`
    SELECT * FROM interrupts
    WHERE run_id = ? AND node_id = ? AND resolved_at IS NULL
    ORDER BY created_at DESC, interrupt_id DESC LIMIT 1
  `);
  const getAnyInterruptByNodeStmt = db.prepare(`
    SELECT * FROM interrupts
    WHERE run_id = ? AND node_id = ?
    ORDER BY created_at DESC, interrupt_id DESC LIMIT 1
  `);
  const getResolvedInterruptByKeyStmt = db.prepare(`
    SELECT * FROM interrupts
    WHERE run_id = ? AND node_id = ? AND resolved_at IS NOT NULL
      AND json_extract(data, '$.__resumeKey') = ?
    ORDER BY resolved_at DESC LIMIT 1
  `);
  const resolveInterruptStmt = db.prepare(`
    UPDATE interrupts SET resolved_at = ?, resolved_value = ?
    WHERE interrupt_id = ? AND resolved_at IS NULL
  `);
  const listOpenInterruptsForTenantStmt = db.prepare(`
    SELECT i.* FROM interrupts i JOIN runs r ON r.run_id = i.run_id
    WHERE r.tenant_id = ? AND i.resolved_at IS NULL
      AND r.status NOT IN ('completed', 'failed', 'cancelled')
    ORDER BY i.created_at ASC, i.interrupt_id ASC LIMIT ?
  `);
  const listOpenInterruptsAllStmt = db.prepare(`
    SELECT * FROM interrupts WHERE resolved_at IS NULL ORDER BY created_at ASC, interrupt_id ASC LIMIT ?
  `);
  // `created_at` is ISO-8601 TEXT here, so lexical order is chronological order.
  const listOpenInterruptsAfterStmt = db.prepare(`
    SELECT * FROM interrupts WHERE resolved_at IS NULL
      AND (created_at > ? OR (created_at = ? AND interrupt_id > ?))
      ORDER BY created_at ASC, interrupt_id ASC LIMIT ?
  `);
  const listOpenInterruptsNewestStmt = db.prepare(`
    SELECT * FROM interrupts WHERE resolved_at IS NULL ORDER BY created_at DESC, interrupt_id DESC LIMIT ?
  `);
  const listOpenInterruptsStmt = db.prepare(`
    SELECT * FROM interrupts WHERE run_id = ? AND resolved_at IS NULL
  `);

  const insertWebhookStmt = db.prepare(`
    INSERT INTO webhooks (subscription_id, tenant_id, url, events, tags, secret, created_at, protocol_major, signature_algorithms, created_by)
    VALUES (@subscriptionId, @tenantId, @url, @events, @tags, @secret, @createdAt, @protocolMajor, @signatureAlgorithms, @createdBy)
  `);
  // ADR 0747 — one statement; see the postgres adapter for why.
  const rotateWebhookSecretStmt = db.prepare(`
    UPDATE webhooks
       SET previous_secret = secret, secret = @secret, previous_secret_expires_at = @previousSecretExpiresAt, rotated_at = @rotatedAt
     WHERE subscription_id = @subscriptionId
  `);
  const getWebhookStmt = db.prepare(`SELECT * FROM webhooks WHERE subscription_id = ?`);
  const deleteWebhookStmt = db.prepare(`DELETE FROM webhooks WHERE subscription_id = ?`);
  // WHD-16 — unregistering stops delivery: pending rows go with the subscription.
  const deletePendingDeliveriesStmt = db.prepare(
    `DELETE FROM webhook_deliveries WHERE subscription_id = ? AND status = 'pending'`,
  );
  const deleteWebhookTxn = db.transaction((subscriptionId: string) => {
    deletePendingDeliveriesStmt.run(subscriptionId);
    deleteWebhookStmt.run(subscriptionId);
  });
  const listWebhooksStmt = db.prepare(`SELECT * FROM webhooks`);

  // ── webhook deliveries (durable retry queue) ──
  const enqueueWebhookDeliveryStmt = db.prepare(`
    INSERT INTO webhook_deliveries (
      delivery_id, subscription_id, wire_subscription_id, url, secret, event_type, payload,
      status, attempts, max_attempts, next_attempt_at,
      claimed_by, claim_expires_at, last_error, created_at, updated_at, tenant_id
    ) VALUES (
      @deliveryId, @subscriptionId, @wireSubscriptionId, @url, @secret, @eventType, @payload,
      @status, @attempts, @maxAttempts, @nextAttemptAt,
      @claimedBy, @claimExpiresAt, @lastError, @createdAt, @updatedAt, @tenantId
    )
  `);
  // RFC 0215 §B (ADR 0752) — the fan-out's insert, only while the subscription
  // exists. better-sqlite3 serializes writes, so this cannot interleave with
  // `deleteWebhookTxn`: an enqueue either lands before the delete (and the delete
  // removes it) or finds no subscription and inserts nothing.
  const enqueueWebhookDeliveryIfSubscribedStmt = db.prepare(`
    INSERT INTO webhook_deliveries (
      delivery_id, subscription_id, wire_subscription_id, url, secret, event_type, payload,
      status, attempts, max_attempts, next_attempt_at,
      claimed_by, claim_expires_at, last_error, created_at, updated_at, tenant_id
    ) SELECT
      @deliveryId, @subscriptionId, @wireSubscriptionId, @url, @secret, @eventType, @payload,
      @status, @attempts, @maxAttempts, @nextAttemptAt,
      @claimedBy, @claimExpiresAt, @lastError, @createdAt, @updatedAt, @tenantId
    WHERE EXISTS (SELECT 1 FROM webhooks WHERE subscription_id = @subscriptionId)
  `);
  // RFC 0215 §A lanes: every due row's id + subscription, oldest first. The
  // one-per-subscription / exclusion narrowing happens in the claim txn below,
  // which is atomic, so no other claimer can observe a half-applied pick.
  const selectDueWebhookDeliveryLaneRowsStmt = db.prepare(`
    SELECT delivery_id, subscription_id, tenant_id FROM webhook_deliveries
    WHERE status = 'pending'
      AND next_attempt_at <= @now
      AND (claim_expires_at IS NULL OR claim_expires_at < @now)
    ORDER BY next_attempt_at ASC, delivery_id ASC
  `);
  // Select the ids of up-to-`limit` DUE deliveries, oldest schedule first.
  const selectDueWebhookDeliveryIdsStmt = db.prepare(`
    SELECT delivery_id FROM webhook_deliveries
    WHERE status = 'pending'
      AND next_attempt_at <= @now
      AND (claim_expires_at IS NULL OR claim_expires_at < @now)
    ORDER BY next_attempt_at ASC
    LIMIT @limit
  `);
  const claimWebhookDeliveryStmt = db.prepare(`
    UPDATE webhook_deliveries
    SET claimed_by = @workerId, claim_expires_at = @claimExpiresAt, updated_at = @now
    WHERE delivery_id = @deliveryId
  `);
  const getWebhookDeliveryStmt = db.prepare(`SELECT * FROM webhook_deliveries WHERE delivery_id = ?`);
  const markWebhookDeliveryDeliveredStmt = db.prepare(`
    UPDATE webhook_deliveries
    SET status = 'delivered', updated_at = @now, claimed_by = NULL, claim_expires_at = NULL, secret = ''
    WHERE delivery_id = @deliveryId
  `);
  const rescheduleWebhookDeliveryStmt = db.prepare(`
    UPDATE webhook_deliveries
    SET attempts = attempts + 1,
        status = @status,
        secret = CASE WHEN @status = 'dead' THEN '' ELSE secret END,
        next_attempt_at = @nextAttemptAt,
        last_error = @error,
        claimed_by = NULL,
        claim_expires_at = NULL,
        updated_at = @now
    WHERE delivery_id = @deliveryId AND status != 'delivered'
  `);

  // Atomic claim: SELECT due ids + UPDATE the lease + re-SELECT the claimed
  // rows, all under one better-sqlite3 write transaction. better-sqlite3
  // serializes write txns process-wide, so two concurrent claimers cannot
  // grab the same row — the second sees the lease already set and its own
  // due-scan excludes those ids.
  const claimDueWebhookDeliveriesTxn = db.transaction(
    (workerId: string, now: number, leaseMs: number, limit: number, opts?: WebhookClaimOptions): WebhookDeliveryRecord[] => {
      let idRows: Array<{ delivery_id: string }>;
      const exclude = new Set(opts?.excludeSubscriptionIds ?? []);
      const excludeTenants = new Set(opts?.excludeTenantIds ?? []);
      if (opts?.onePerSubscription || exclude.size > 0 || excludeTenants.size > 0) {
        // Oldest-first scan; take a subscription's first due row, skip its rest
        // and any subscription already in flight here (RFC 0215 §A, ADR 0752).
        idRows = [];
        const taken = new Set<string>();
        for (const r of selectDueWebhookDeliveryLaneRowsStmt.iterate({ now }) as Iterable<{ delivery_id: string; subscription_id: string; tenant_id: string | null }>) {
          if (idRows.length >= limit) break;
          if (exclude.has(r.subscription_id)) continue;
          // §A.3 (ADR 0752 P2): a tenant at its in-flight cap. A NULL-tenant row
          // predates the column and is never excluded.
          if (r.tenant_id !== null && excludeTenants.has(r.tenant_id)) continue;
          if (opts?.onePerSubscription) {
            if (taken.has(r.subscription_id)) continue;
            taken.add(r.subscription_id);
          }
          idRows.push({ delivery_id: r.delivery_id });
        }
      } else {
        idRows = selectDueWebhookDeliveryIdsStmt.all({ now, limit }) as Array<{ delivery_id: string }>;
      }
      const claimExpiresAt = now + leaseMs;
      const claimed: WebhookDeliveryRecord[] = [];
      for (const { delivery_id } of idRows) {
        claimWebhookDeliveryStmt.run({ deliveryId: delivery_id, workerId, claimExpiresAt, now });
        const row = getWebhookDeliveryStmt.get(delivery_id);
        if (row) claimed.push(rowToWebhookDelivery(row));
      }
      return claimed;
    },
  );

  // Atomic orphan-run claim: SELECT due ids + UPDATE the lease + re-SELECT
  // the claimed rows, all under one better-sqlite3 write transaction — same
  // shape as claimDueWebhookDeliveriesTxn above. better-sqlite3 serializes
  // write txns process-wide, so two concurrent reapers can't grab the same
  // run: the second's due-scan excludes ids whose lease the first just set.
  const claimOrphanedRunsTxn = db.transaction(
    (
      workerId: string,
      nowMs: number,
      staleBeforeIso: string,
      leaseMs: number,
      limit: number,
    ): RunRecord[] => {
      const idRows = selectOrphanedRunIdsStmt.all({ staleBeforeIso, nowMs, limit }) as Array<{
        run_id: string;
      }>;
      const leaseExpiresAt = nowMs + leaseMs;
      const claimed: RunRecord[] = [];
      for (const { run_id } of idRows) {
        claimRunDispatchStmt.run({ runId: run_id, workerId, leaseExpiresAt });
        const row = getRunStmt.get(run_id);
        if (row) claimed.push(rowToRun(row));
      }
      return claimed;
    },
  );

  const getIdempotencyStmt = db.prepare(`SELECT * FROM idempotency WHERE key = ?`);
  const upsertIdempotencyStmt = db.prepare(`
    INSERT OR REPLACE INTO idempotency (key, response_body, response_status, created_at)
    VALUES (@key, @responseBody, @responseStatus, @createdAt)
  `);

  // ADR 0549 — HTTP idempotency ledger, keyed (tenant, endpoint, key).
  const getIdemResponseStmt = db.prepare(`
    SELECT request_digest, state, response_status, response_body,
           claim_token, claim_expires_at
      FROM idempotent_response
     WHERE tenant_id = @tenantId AND endpoint_id = @endpoint AND idempotency_key = @key
  `);
  const insertIdemResponseStmt = db.prepare(`
    INSERT INTO idempotent_response
      (tenant_id, endpoint_id, idempotency_key, request_digest, state,
       claim_token, claim_expires_at, created_at, updated_at)
    VALUES (@tenantId, @endpoint, @key, @requestDigest, 'pending',
            @claimToken, @claimExpiresAt, @createdAt, @createdAt)
  `);
  // ADR 0549 P1 — reclaim an EXPIRED pending claim. The `claim_token = @prevToken`
  // predicate is the compare-and-set: two callers racing to reclaim the same
  // dead claim cannot both win.
  const reclaimIdemResponseStmt = db.prepare(`
    UPDATE idempotent_response
       SET claim_token = @claimToken, claim_expires_at = @claimExpiresAt, updated_at = @now
     WHERE tenant_id = @tenantId AND endpoint_id = @endpoint AND idempotency_key = @key
       AND state = 'pending' AND claim_expires_at < @now AND claim_token IS @prevToken
  `);
  const completeIdemResponseStmt = db.prepare(`
    UPDATE idempotent_response
       SET state = 'completed', response_status = @responseStatus,
           response_body = @responseBody, run_id = @runId, updated_at = @updatedAt
     WHERE tenant_id = @tenantId AND endpoint_id = @endpoint AND idempotency_key = @key
       AND state != 'completed' AND claim_token = @claimToken
  `);
  const releaseIdemResponseStmt = db.prepare(`
    DELETE FROM idempotent_response
     WHERE tenant_id = @tenantId AND endpoint_id = @endpoint AND idempotency_key = @key
       AND claim_token = @claimToken AND state != 'completed'
  `);

  const upsertSecretStmt = db.prepare(`
    INSERT INTO byok_secrets (credential_ref, encrypted_record, created_at, updated_at)
    VALUES (@ref, @rec, @now, @now)
    ON CONFLICT(credential_ref) DO UPDATE SET
      encrypted_record = excluded.encrypted_record,
      updated_at       = excluded.updated_at
  `);
  const getSecretStmt = db.prepare(`SELECT encrypted_record FROM byok_secrets WHERE credential_ref = ?`);
  const casSecretStmt = db.prepare(
    `UPDATE byok_secrets SET encrypted_record = @next, updated_at = @now WHERE credential_ref = @ref AND encrypted_record = @expected`,
  );
  const deleteSecretStmt = db.prepare(`DELETE FROM byok_secrets WHERE credential_ref = ?`);
  const listSecretRefsStmt = db.prepare(`SELECT credential_ref FROM byok_secrets ORDER BY credential_ref ASC`);

  // ADR 1202 — `expires_at` (ISO TEXT, NULL = never) marks an anonymous-lane
  // row. Every read hides an expired row; the upsert always writes the column.
  const upsertTenantSecretStmt = db.prepare(`
    INSERT INTO byok_tenant_secrets (tenant_id, credential_ref, encrypted_record, created_at, updated_at, expires_at)
    VALUES (@tenant, @ref, @rec, @now, @now, @expiresAt)
    ON CONFLICT(tenant_id, credential_ref) DO UPDATE SET
      encrypted_record = excluded.encrypted_record,
      updated_at       = excluded.updated_at,
      expires_at       = excluded.expires_at
  `);
  const getTenantSecretStmt = db.prepare(
    `SELECT encrypted_record, expires_at FROM byok_tenant_secrets
      WHERE tenant_id = ? AND credential_ref = ? AND (expires_at IS NULL OR expires_at > ?)`,
  );
  const purgeExpiredTenantSecretsStmt = db.prepare(
    `DELETE FROM byok_tenant_secrets WHERE rowid IN (
       SELECT rowid FROM byok_tenant_secrets WHERE expires_at IS NOT NULL AND expires_at <= ? LIMIT ?)`,
  );
  const deleteTenantSecretStmt = db.prepare(
    `DELETE FROM byok_tenant_secrets WHERE tenant_id = ? AND credential_ref = ?`,
  );
  const listTenantSecretRefsStmt = db.prepare(
    `SELECT credential_ref FROM byok_tenant_secrets
      WHERE tenant_id = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY credential_ref ASC`,
  );
  const deleteAllTenantSecretsStmt = db.prepare(
    `DELETE FROM byok_tenant_secrets WHERE tenant_id = ?`,
  );

  const incrManagedUsageStmt = db.prepare(`
    INSERT INTO managed_provider_usage (tenant_id, date, provider_id, input_tokens, output_tokens)
    VALUES (@tenant, @date, @provider, @inTok, @outTok)
    ON CONFLICT(tenant_id, date, provider_id) DO UPDATE SET
      input_tokens  = input_tokens  + excluded.input_tokens,
      output_tokens = output_tokens + excluded.output_tokens
  `);
  const getManagedUsageStmt = db.prepare(
    `SELECT input_tokens, output_tokens FROM managed_provider_usage
       WHERE tenant_id = ? AND date = ? AND provider_id = ?`,
  );

  const incrMediaUsageStmt = db.prepare(`
    INSERT INTO media_provider_usage (tenant_id, date, tts_chars, stt_bytes)
    VALUES (@tenant, @date, @ttsChars, @sttBytes)
    ON CONFLICT(tenant_id, date) DO UPDATE SET
      tts_chars = tts_chars + excluded.tts_chars,
      stt_bytes = stt_bytes + excluded.stt_bytes
  `);
  const getMediaUsageStmt = db.prepare(
    `SELECT tts_chars, stt_bytes FROM media_provider_usage WHERE tenant_id = ? AND date = ?`,
  );

  const incrByokChatUsageStmt = db.prepare(`
    INSERT INTO byok_chat_usage (tenant_id, provider_id, date_utc, input_tokens, output_tokens)
    VALUES (@tenant, @provider, @date, @inTok, @outTok)
    ON CONFLICT(tenant_id, provider_id, date_utc) DO UPDATE SET
      input_tokens  = input_tokens  + excluded.input_tokens,
      output_tokens = output_tokens + excluded.output_tokens
  `);
  const getByokChatUsageStmt = db.prepare(
    `SELECT input_tokens, output_tokens FROM byok_chat_usage
       WHERE tenant_id = ? AND provider_id = ? AND date_utc = ?`,
  );

  // ── chat sessions (Phase 2C.1) ─────────────────────────────────────
  const listChatSessionsStmt = db.prepare(`
    SELECT session_id, tenant_id, title, title_source, created_at, updated_at, message_count
    FROM chat_sessions
    WHERE tenant_id = ?
    ORDER BY updated_at DESC
    LIMIT ?
  `);
  const createChatSessionStmt = db.prepare(`
    INSERT INTO chat_sessions (session_id, tenant_id, title, title_source, created_at, updated_at, message_count)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const getChatSessionStmt = db.prepare(`
    SELECT session_id, tenant_id, title, title_source, created_at, updated_at, message_count
    FROM chat_sessions
    WHERE tenant_id = ? AND session_id = ?
  `);
  // Patch-update: COALESCE keeps unchanged columns at their existing value
  // so callers don't have to read-then-write to update just one field.
  const updateChatSessionStmt = db.prepare(`
    UPDATE chat_sessions
       SET title = COALESCE(?, title),
           title_source = COALESCE(?, title_source),
           updated_at = COALESCE(?, updated_at),
           message_count = COALESCE(?, message_count)
     WHERE tenant_id = ? AND session_id = ?
  `);
  // ATC-3/4 — atomic compare-and-set of the title, gated on `title_source` so a
  // concurrent manual rename (which flips `title_source` to 'user') is never clobbered.
  // COALESCE so a fresh session (title_source NULL) matches the 'default' precondition,
  // exactly mirroring the binding's `titleSource ?? 'default'` read semantics.
  const casChatSessionTitleStmt = db.prepare(`
    UPDATE chat_sessions
       SET title = ?, title_source = ?, updated_at = ?
     WHERE tenant_id = ? AND session_id = ? AND COALESCE(title_source, 'default') = ?
  `);
  // ADR 1019 D2 — the auto-title claim: title_source only, never title/updated_at.
  const claimChatSessionTitleSourceStmt = db.prepare(`
    UPDATE chat_sessions
       SET title_source = ?
     WHERE tenant_id = ? AND session_id = ? AND COALESCE(title_source, 'default') = ?
  `);
  const deleteChatSessionStmt = db.prepare(`
    DELETE FROM chat_sessions WHERE tenant_id = ? AND session_id = ?
  `);
  const listChatMessagesStmt = db.prepare(`
    SELECT message_id, session_id, role, content, meta, author_subject, created_at
    FROM chat_messages
    WHERE session_id = ?
    ORDER BY created_at ASC, message_id ASC
  `);
  const countChatMessagesStmt = db.prepare(`
    SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = ?
  `);
  // Reverse-pagination variants (ADR 0043 Phase 3b): most-recent-first so a
  // bounded page returns the newest messages; the caller reverses to ASC. The
  // row-value comparison `(created_at, message_id) < (?, ?)` pages strictly
  // older than the cursor, deterministic even when timestamps collide.
  const listChatMessagesRecentStmt = db.prepare(`
    SELECT message_id, session_id, role, content, meta, author_subject, created_at
    FROM chat_messages
    WHERE session_id = ?
    ORDER BY created_at DESC, message_id DESC
    LIMIT ?
  `);
  const listChatMessagesBeforeStmt = db.prepare(`
    SELECT message_id, session_id, role, content, meta, author_subject, created_at
    FROM chat_messages
    WHERE session_id = ? AND (created_at, message_id) < (?, ?)
    ORDER BY created_at DESC, message_id DESC
    LIMIT ?
  `);
  // The session's newest stamp, read inside the append transaction so a new
  // message is stamped strictly after it (`chatMessageOrder.ts`). Served by
  // the (session_id, created_at) index.
  const chatMessageHeadStmt = db.prepare(`
    SELECT MAX(created_at) AS head FROM chat_messages WHERE session_id = ?
  `);
  // ADR 1185 ISO-9 — `tenant_id` is the session's, read in the same statement
  // (the 8th parameter is the session id again).
  const appendChatMessageStmt = db.prepare(`
    INSERT INTO chat_messages (message_id, session_id, role, content, meta, author_subject, created_at, tenant_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT s.tenant_id FROM chat_sessions s WHERE s.session_id = ?))
  `);
  // ADR 0102 Phase 2 — read a single message's author for the edit-authz gate.
  const getChatMessageAuthorStmt = db.prepare(`
    SELECT author_subject FROM chat_messages WHERE session_id = ? AND message_id = ?
  `);
  // ADR 0195 — one full row (role/content/meta) for edit/tombstone semantics.
  const getChatMessageStmt = db.prepare(`
    SELECT message_id, session_id, role, content, meta, author_subject, created_at
      FROM chat_messages WHERE session_id = ? AND message_id = ?
  `);
  // Update an existing message's content/meta in place (ADR 0067 — a run-backed
  // workflow_run message's state grows across its lifecycle and must be re-saved,
  // not re-appended). `created_at` is immutable so the thread order is stable.
  const updateChatMessageStmt = db.prepare(`
    UPDATE chat_messages
       SET content = ?, meta = ?
     WHERE session_id = ? AND message_id = ?
  `);
  // Atomic counter bump — paired with appendChatMessageStmt in a single
  // transaction so concurrent appends don't lose increments. The route
  // previously did read-then-write on `session.messageCount`, which
  // collapsed parallel appends.
  const bumpChatSessionStmt = db.prepare(`
    UPDATE chat_sessions
       SET message_count = message_count + 1,
           updated_at = ?
     WHERE session_id = ?
  `);

  const insertAuditStmt = db.prepare(`
    INSERT INTO audit_log (audit_id, timestamp, principal_id, action, resource, outcome, payload, tenant_id)
    VALUES (@auditId, @timestamp, @principalId, @action, @resource, @outcome, @payload, @tenantId)
  `);

  const getInvocationStmt = db.prepare(`
    SELECT result FROM invocation_log
    WHERE run_id = ? AND node_id = ? AND attempt = ? AND invocation_id = ?
  `);
  // ADR 0549 P3 — the retry-stable read: newest outcome for this logical effect
  // identity regardless of which attempt produced it (RFC 0150 §B).
  const getLatestInvocationStmt = db.prepare(`
    SELECT result FROM invocation_log
    WHERE run_id = ? AND node_id = ? AND invocation_id = ?
    ORDER BY attempt DESC LIMIT 1
  `);
  // ADR 0618 — the Layer-2 atomic claim. ONE statement, so the insert-if-absent
  // and the stale-takeover cannot interleave: better-sqlite3 executes it
  // synchronously on a single connection, and the `WHERE` on the conflict arm is
  // evaluated inside the same statement. `changes > 0` iff THIS caller now holds
  // the claim — either it inserted, or it took over a claim that had gone stale.
  const claimInvocationStmt = db.prepare(`
    INSERT INTO invocation_claim (run_id, node_id, invocation_id, claimed_at, tenant_id)
    VALUES (@runId, @nodeId, @invocationId, @now, (SELECT tenant_id FROM runs WHERE run_id = @runId))
    ON CONFLICT(run_id, node_id, invocation_id) DO UPDATE SET claimed_at = @now
      WHERE invocation_claim.claimed_at < @staleBefore
  `);

  const releaseInvocationClaimStmt = db.prepare(`
    DELETE FROM invocation_claim
    WHERE run_id = @runId AND node_id = @nodeId AND invocation_id = @invocationId
  `);

  // `presented_key` is COALESCEd with the stored value: INSERT OR REPLACE
  // rewrites the whole row, so a later put that carries no key would otherwise
  // erase the one an earlier put recorded for the same attempt.
  const putInvocationStmt = db.prepare(`
    INSERT OR REPLACE INTO invocation_log (run_id, node_id, attempt, invocation_id, result, created_at, presented_key, llm_cache_key, tenant_id)
    VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, (
      SELECT presented_key FROM invocation_log
       WHERE run_id = ? AND node_id = ? AND attempt = ? AND invocation_id = ?)), COALESCE(?, (
      SELECT llm_cache_key FROM invocation_log
       WHERE run_id = ? AND node_id = ? AND attempt = ? AND invocation_id = ?)),
      (SELECT tenant_id FROM runs WHERE run_id = ?))
  `);
  const getInvocationLlmCacheKeyStmt = db.prepare(`
    SELECT llm_cache_key AS k FROM invocation_log
    WHERE run_id = ? AND node_id = ? AND attempt = ? AND invocation_id = ?
  `);

  // ADR 0591 — the escape ledger. Note the verb: plain INSERT, never INSERT OR
  // REPLACE. A repeat escape MUST become a second row; silently overwriting is
  // exactly the defect this table replaces.
  const appendEffectEscapeStmt = db.prepare(`
    INSERT INTO effect_escape_ledger
      (run_id, node_id, invocation_id, effect_kind, created_at, tenant_id)
    VALUES (@runId, @nodeId, @invocationId, @effectKind, @createdAt,
      (SELECT r.tenant_id FROM runs r WHERE r.run_id = @runId))
  `);
  // RFC 0173 §C.2 — the attempt rows behind GET /runs/{runId}/effects.
  // `result IS NOT NULL` distinguishes a recorded outcome from the
  // `__pending__` placeholder the atomic claim inserts, so an in-flight claim is
  // not reported as a completed effect.
  const listRunEffectsStmt = db.prepare(`
    SELECT node_id AS nodeId, attempt, invocation_id AS invocationId,
           presented_key AS presentedKey, llm_cache_key AS llmCacheKey,
           CASE WHEN result IS NOT NULL THEN 1 ELSE 0 END AS completed,
           created_at AS at
      FROM invocation_log
     WHERE run_id = ?
       -- ADR 1002 native lane: a locator row is lane metadata, not an effect.
       AND (result IS NULL OR json_valid(result) = 0
            OR json_extract(result, '$.kind') IS NOT 'openwop-app.google-native-locator')
     ORDER BY created_at, node_id, attempt
  `);

  const listEffectEscapesStmt = db.prepare(`
    SELECT invocation_id AS invocationId, node_id AS nodeId, COUNT(*) AS count
      FROM effect_escape_ledger
     WHERE run_id = ?
     GROUP BY invocation_id, node_id
     ORDER BY invocation_id
  `);

  // Atomic claim: lookup, and if absent insert a `__pending__` placeholder
  // so concurrent same-key requests serialize on the sqlite write lock.
  const PENDING_BODY = '__pending__';
  // ── ADR 0551 P1 — durable dispatch outbox ──
  const insertDispatchOutboxStmt = db.prepare(`
    INSERT INTO dispatch_outbox (
      run_id, tenant_id, workflow_id, status, attempts,
      next_attempt_at, claimed_by, claim_expires_at, last_error,
      created_at, updated_at
    ) VALUES (
      @runId, @tenantId, @workflowId, 'pending', 0,
      @nextAttemptAt, NULL, NULL, NULL,
      @createdAt, @createdAt
    )
  `);
  const getDispatchOutboxStmt = db.prepare(`SELECT * FROM dispatch_outbox WHERE run_id = ?`);
  const selectDueDispatchOutboxIdsStmt = db.prepare(`
    SELECT run_id FROM dispatch_outbox
    WHERE status = 'pending'
      AND next_attempt_at <= @now
      AND (claim_expires_at IS NULL OR claim_expires_at < @now)
    ORDER BY next_attempt_at ASC
    LIMIT @limit
  `);
  const claimDispatchOutboxStmt = db.prepare(`
    UPDATE dispatch_outbox
    SET claimed_by = @workerId, claim_expires_at = @claimExpiresAt, updated_at = @updatedAt
    WHERE run_id = @runId
  `);
  const deleteDispatchOutboxStmt = db.prepare(`DELETE FROM dispatch_outbox WHERE run_id = ?`);
  // ── ADR 0551 P2 — operator projection + redrive ──
  // Aggregates over the WHOLE table, never over a capped listing: a count taken
  // from a page under-reports exactly when the backlog is deep enough to matter.
  const dispatchOutboxCountsStmt = db.prepare(`
    SELECT status, COUNT(*) AS n FROM dispatch_outbox GROUP BY status
  `);
  const dispatchOutboxOldestPendingStmt = db.prepare(`
    SELECT MIN(created_at) AS oldest FROM dispatch_outbox WHERE status = 'pending'
  `);
  const listDispatchOutboxStmt = db.prepare(`
    SELECT * FROM dispatch_outbox WHERE status = @status
    ORDER BY created_at DESC LIMIT @limit
  `);
  // The CAS. `status = 'dead'` is in the WHERE of the statement that writes, so
  // two concurrent redrives of one row cannot both succeed — `changes` is 1 for
  // exactly one of them. Attempts reset to 0 because a redrive is an operator
  // saying "try again", and re-queueing a row with its budget already spent
  // would have it die on the next claim.
  const redriveDispatchOutboxStmt = db.prepare(`
    UPDATE dispatch_outbox
    SET status = 'pending',
        attempts = 0,
        next_attempt_at = @nextAttemptAt,
        last_error = @reason,
        claimed_by = NULL,
        claim_expires_at = NULL,
        updated_at = @updatedAt
    WHERE run_id = @runId AND status = 'dead'
  `);
  const rescheduleDispatchOutboxStmt = db.prepare(`
    UPDATE dispatch_outbox
    SET attempts = attempts + 1,
        status = @status,
        next_attempt_at = @nextAttemptAt,
        last_error = @error,
        claimed_by = NULL,
        claim_expires_at = NULL,
        updated_at = @updatedAt
    WHERE run_id = @runId
  `);

  // The atomic half of the outbox pattern: the run row and its dispatch intent
  // land in ONE better-sqlite3 write transaction, so there is no instant at
  // which a reader can see an accepted run with no intent to start it. This is
  // the whole reason the outbox is in `Storage` and not in a route.
  //
  // ADR 0549 H56 extends the same transaction to the HTTP idempotency ledger:
  // when `idemParams` is present the claim is committed `completed` here, so the
  // run row and "the ledger says this run exists" are one fact. The commit is
  // the compare-and-set `completeIdemResponseStmt`; `changes === 0` means the
  // caller's token no longer holds the row (reclaimed) and the THROW rolls the
  // run + outbox rows back with it — better-sqlite3 rolls back a transaction
  // whose function throws.
  // ADR 0987 D2 — admission counted from run state inside the insert. SQLite has
  // one writer, and this runs inside its write transaction, so the count and the
  // insert cannot interleave with another admission. Mirrors the Postgres adapter.
  const countAdmissionHoldingStmt = db.prepare(
    `SELECT count(*) AS n FROM runs WHERE admission_key = ? AND status IN (${ADMISSION_HOLDING_STATUSES.map(() => '?').join(',')})`,
  );
  const setAdmissionKeyStmt = db.prepare(`UPDATE runs SET admission_key = ? WHERE run_id = ?`);
  const insertRunWithOutboxTxn = db.transaction(
    (
      runParams: Record<string, unknown>,
      outboxParams: Record<string, unknown> | null,
      idemParams: (Record<string, unknown> & { key: string }) | null,
      admission: { key: string; cap: number } | null = null,
    ): void => {
      if (admission) {
        const row = countAdmissionHoldingStmt.get(admission.key, ...ADMISSION_HOLDING_STATUSES) as { n: number };
        if (row.n >= admission.cap) throw new AdmissionRefusedError(admission.cap, row.n);
      }
      insertRunStmt.run(runParams);
      if (admission) setAdmissionKeyStmt.run(admission.key, runParams.runId);
      if (outboxParams) insertDispatchOutboxStmt.run(outboxParams);
      if (idemParams) {
        const res = completeIdemResponseStmt.run(idemParams);
        if (res.changes === 0) throw new IdempotentCommitRejectedError(idemParams.key);
      }
    },
  );

  // Atomic outbox claim — same shape as claimDueWebhookDeliveriesTxn: SELECT
  // due ids, stamp the lease, re-SELECT. better-sqlite3 serializes write txns
  // process-wide, so a second claimer's due-scan cannot see rows the first just
  // leased.
  const claimDispatchOutboxTxn = db.transaction(
    (workerId: string, nowMs: number, leaseMs: number, limit: number): DispatchOutboxRecord[] => {
      const idRows = selectDueDispatchOutboxIdsStmt.all({ now: nowMs, limit }) as Array<{ run_id: string }>;
      const claimExpiresAt = nowMs + leaseMs;
      const updatedAt = new Date(nowMs).toISOString();
      const claimed: DispatchOutboxRecord[] = [];
      for (const { run_id } of idRows) {
        claimDispatchOutboxStmt.run({ runId: run_id, workerId, claimExpiresAt, updatedAt });
        const row = getDispatchOutboxStmt.get(run_id);
        if (row) claimed.push(rowToDispatchOutbox(row));
      }
      return claimed;
    },
  );

  const claimIdempotencyTxn = db.transaction(
    (key: string, createdAt: string): { claimed: boolean; existing: IdempotencyRecord | null } => {
      const existing = getIdempotencyStmt.get(key) as
        | { key: string; response_body: string; response_status: number; created_at: string }
        | undefined;
      if (existing) {
        return {
          claimed: false,
          existing: {
            key: existing.key,
            responseBody: existing.response_body,
            responseStatus: existing.response_status,
            createdAt: existing.created_at,
          },
        };
      }
      upsertIdempotencyStmt.run({
        key,
        responseBody: PENDING_BODY,
        responseStatus: 0,
        createdAt,
      });
      return { claimed: true, existing: null };
    },
  );

  /**
   * ADR 0551 P0 — the workspace If-Match compare-and-set, inside ONE txn.
   *
   * Read-then-write across two statements would let another writer land in
   * between, which is exactly the defect the module-`Map` version had in a
   * distributed form: its CAS was instance-local, so two Cloud Run instances
   * could each conclude they had won. better-sqlite3 serializes write
   * transactions process-wide, and the owner triple is the primary key, so the
   * SELECT and the UPSERT are atomic against a concurrent write to the same
   * file.
   */
  const putWorkspaceFileTxn = db.transaction(
    (input: {
      tenantId: string; workspaceId: string; path: string; content: string;
      contentType: string; etagFor: (v: number, c: string) => string;
      ifMatch?: string; updatedAt: string;
    }): { ok: true; row: WorkspaceFileRow } | { ok: false; currentVersion: number } => {
      const existing = db
        .prepare(`SELECT version, etag FROM workspace_files WHERE tenant_id = ? AND workspace_id = ? AND path = ?`)
        .get(input.tenantId, input.workspaceId, input.path) as { version: number; etag: string } | undefined;
      // A supplied If-Match MUST equal the current etag. Absent row + supplied
      // If-Match is also a conflict: the caller believes a version exists.
      if (input.ifMatch !== undefined && (existing === undefined || existing.etag !== input.ifMatch)) {
        return { ok: false, currentVersion: existing?.version ?? 0 };
      }
      const version = (existing?.version ?? 0) + 1;
      const etag = input.etagFor(version, input.content);
      const sizeBytes = Buffer.byteLength(input.content, 'utf8');
      db.prepare(
        `INSERT INTO workspace_files
           (tenant_id, workspace_id, path, content, content_type, version, etag, size_bytes, updated_at)
         VALUES (@tenantId, @workspaceId, @path, @content, @contentType, @version, @etag, @sizeBytes, @updatedAt)
         ON CONFLICT(tenant_id, workspace_id, path) DO UPDATE SET
           content = excluded.content, content_type = excluded.content_type,
           version = excluded.version, etag = excluded.etag,
           size_bytes = excluded.size_bytes, updated_at = excluded.updated_at`,
      ).run({ ...input, version, etag, sizeBytes });
      return {
        ok: true,
        row: {
          path: input.path, content: input.content, contentType: input.contentType,
          version, etag, sizeBytes, updatedAt: input.updatedAt,
        },
      };
    },
  );

  /**
   * ADR 0549 — decide the claim outcome INSIDE the transaction.
   *
   * The route must not read the row and then decide, or two concurrent callers
   * both observing "no row" would both proceed. better-sqlite3 serializes write
   * transactions process-wide, so the SELECT-then-INSERT pair is atomic against
   * another claim for the same composite key.
   *
   * Digest comparison comes FIRST, before the state check: a caller who reused
   * a key with a different body has broken the contract regardless of whether
   * the original is still in flight, and telling them "in flight, retry" would
   * send them into a retry loop that can never succeed.
   */
  type IdemRow = {
    request_digest: string;
    state: string;
    response_status: number | null;
    response_body: string | null;
    claim_token: string | null;
    claim_expires_at: string | null;
  };
  type IdemClaimInput = {
    tenantId: string;
    endpoint: string;
    key: string;
    requestDigest: string;
    createdAt: string;
    leaseMs: number;
    legacy?: { endpoint: string; requestDigest: string; insertHere: boolean };
  };
  /** Decide against a row that exists in namespace `ns` (never inserts). */
  const decideIdemRow = (
    existing: IdemRow,
    ns: { endpoint: string; requestDigest: string },
    input: IdemClaimInput,
    claimExpiresAt: string,
  ): IdempotentClaim => {
    if (existing.request_digest !== ns.requestDigest) return { outcome: 'mismatch' };
    if (existing.state === 'completed') {
      return {
        outcome: 'replay',
        responseStatus: existing.response_status ?? 200,
        responseBody: existing.response_body ?? '',
      };
    }
    // Pending. Expired ⇒ the holder is DEAD (a live one cannot outlive the
    // lease, which is derived from the request timeout), so reclaim it.
    const expired = existing.claim_expires_at !== null && existing.claim_expires_at < input.createdAt;
    if (expired) {
      const claimToken = randomUUID();
      const res = reclaimIdemResponseStmt.run({
        tenantId: input.tenantId,
        endpoint: ns.endpoint,
        key: input.key,
        claimToken,
        claimExpiresAt,
        now: input.createdAt,
        prevToken: existing.claim_token,
      });
      // `reclaimed` distinguishes THIS branch from a first claim for ADR 0556
      // P1's recovery signal. The CAS above is what makes it true rather than
      // hopeful: `changes > 0` means we replaced the dead holder's token.
      if (res.changes > 0) return { outcome: 'claimed', claimToken, claimedAs: ns.endpoint, reclaimed: true };
    }
    return { outcome: 'in-flight' };
  };
  const claimIdempotentResponseTxn = db.transaction(
    (input: IdemClaimInput): IdempotentClaim => {
      const claimExpiresAt = new Date(Date.parse(input.createdAt) + input.leaseMs).toISOString();
      const canonical = { endpoint: input.endpoint, requestDigest: input.requestDigest };
      const legacy = input.legacy ? { endpoint: input.legacy.endpoint, requestDigest: input.legacy.requestDigest } : undefined;
      const insertNs = legacy && input.legacy!.insertHere ? legacy : canonical;
      // ADR 1194 I1 — the namespace a new row is NOT inserted under is read
      // first, inside this same transaction: a row there (the other release's
      // write) decides the outcome against its own digest.
      const otherNs = legacy ? (insertNs === legacy ? canonical : legacy) : undefined;
      if (otherNs) {
        const other = getIdemResponseStmt.get({ tenantId: input.tenantId, endpoint: otherNs.endpoint, key: input.key }) as IdemRow | undefined;
        if (other) return decideIdemRow(other, otherNs, input, claimExpiresAt);
      }
      const existing = getIdemResponseStmt.get({ tenantId: input.tenantId, endpoint: insertNs.endpoint, key: input.key }) as IdemRow | undefined;
      if (!existing) {
        const claimToken = randomUUID();
        insertIdemResponseStmt.run({
          tenantId: input.tenantId, endpoint: insertNs.endpoint, key: input.key,
          requestDigest: insertNs.requestDigest, createdAt: input.createdAt, claimToken, claimExpiresAt,
        });
        return { outcome: 'claimed', claimToken, claimedAs: insertNs.endpoint };
      }
      return decideIdemRow(existing, insertNs, input, claimExpiresAt);
    },
  );

  // Atomic append: read max sequence + insert in a single txn.
  // RFC 0194 §A — the closed-log rule, enforced in the same transaction as
  // the append (parity with Postgres; see storage/runLogClosure.ts).
  const terminalEventStmt = db.prepare(
    `SELECT type FROM events WHERE run_id = ? AND type IN (${TERMINAL_RUN_EVENT_TYPES.map(() => '?').join(',')}) LIMIT 1`,
  );
  // ADR 1186 (WS14 ANA-2) — the analytics event outbox. Run events insert
  // their row INSIDE `appendEventTxn`, tenant read from the run row (no run
  // row, or a `replay` fork's run ⇒ no outbox row, D3b). `OR IGNORE` is scoped
  // by the UNIQUE `dedupe_key`.
  const insertRunEventOutboxStmt = db.prepare(`
    INSERT OR IGNORE INTO analytics_event_outbox
      (id, tenant_id, subject_ref, event_type, occurred_at, source, properties, dedupe_key, created_at)
    SELECT @id, tenant_id, @subjectRef, @eventType, @occurredAt, @source,
           -- ADR 1226 D5: the run's workflow, read from the same row as its tenant.
           json_set(@properties, '$.workflowId', workflow_id), @dedupeKey, @createdAt
    FROM runs WHERE run_id = @runId AND (fork_mode IS NULL OR fork_mode <> 'replay')
  `);
  // D6 — the pending cap's cached count (re-read at most once a minute).
  const outboxBudget = new AnalyticsOutboxBudget();
  const countPendingOutboxStmt = db.prepare(`SELECT COUNT(*) AS n FROM analytics_event_outbox WHERE exported_at IS NULL`);
  const countPendingOutbox = (): number => (countPendingOutboxStmt.get() as { n: number }).n;
  const writableOutboxRunStmt = db.prepare(`SELECT 1 AS one FROM runs WHERE run_id = ? AND (fork_mode IS NULL OR fork_mode <> 'replay')`);
  // L2 — called INSIDE `appendEventTxn`, so better-sqlite3 runs this nested
  // transaction as a SAVEPOINT: a throw rolls back to it, and the catch below
  // keeps the event's own insert.
  const insertRunEventOutboxTxn = db.transaction((row: Record<string, string>): number => {
    const changes = Number(insertRunEventOutboxStmt.run(row).changes);
    runAnalyticsOutboxFault('insert');
    return changes;
  });
  const writeRunEventOutbox = (e: EventRecord): void => {
    const o = runEventOutboxRow(e);
    if (!o) return; // D3a — not a lifecycle event.
    if (!admitRunEventOutboxRow(o)) return; // ANA-A — skipped and counted, never thrown
    outboxBudget.refreshSync(countPendingOutbox);
    // OUT-3 — at the cap, count a drop only for a row the insert would write
    // (not a replay fork's, nor a missing run's).
    if (outboxBudget.isFull()) {
      if (writableOutboxRunStmt.get(e.runId) !== undefined) outboxBudget.dropFull(1);
      return;
    }
    if (!outboxBudget.admit(1)) return;
    try {
      outboxBudget.record(insertRunEventOutboxTxn({
        id: randomUUID(), runId: e.runId, subjectRef: o.subjectRef, eventType: o.eventType,
        occurredAt: o.occurredAt, source: o.source, properties: JSON.stringify(o.properties),
        dedupeKey: o.dedupeKey, createdAt: new Date().toISOString(),
      }));
    } catch (err) {
      noteAnalyticsOutboxInsertFailed(1, err);
    }
    runAnalyticsOutboxFault('after');
  };
  const insertAnalyticsOutboxStmt = db.prepare(`
    INSERT OR IGNORE INTO analytics_event_outbox
      (id, tenant_id, subject_ref, event_type, occurred_at, source, properties, dedupe_key, created_at)
    VALUES (@id, @tenantId, @subjectRef, @eventType, @occurredAt, @source, @properties, @dedupeKey, @createdAt)
  `);
  const appendAnalyticsOutboxTxn = db.transaction((rows: readonly AnalyticsOutboxRow[]): number => {
    const createdAt = new Date().toISOString();
    let inserted = 0;
    for (const r of rows) {
      inserted += insertAnalyticsOutboxStmt.run({
        id: randomUUID(), tenantId: r.tenantId, subjectRef: r.subjectRef, eventType: r.eventType,
        occurredAt: r.occurredAt, source: r.source, properties: JSON.stringify(r.properties),
        dedupeKey: r.dedupeKey, createdAt,
      }).changes;
    }
    return inserted;
  });

  // ADR 1192 (ANA-3) — the exporter's reads and writes on the outbox.
  const listPendingOutboxStmt = db.prepare(`
    SELECT id, tenant_id, subject_ref, event_type, occurred_at, source, properties, dedupe_key, created_at
    FROM analytics_event_outbox
    WHERE exported_at IS NULL AND (@heldBefore IS NULL OR tenant_id NOT LIKE 'anon:%' OR created_at < @heldBefore)
      AND (@afterAt IS NULL OR created_at > @afterAt OR (created_at = @afterAt AND id > @afterId))
    ORDER BY created_at, id
    LIMIT @limit
  `);
  // PQ-7 — the anon hold filter of `listPendingOutboxStmt`.
  const hasPendingOutboxStmt = db.prepare(`SELECT 1 AS one FROM analytics_event_outbox WHERE exported_at IS NULL AND (@heldBefore IS NULL OR tenant_id NOT LIKE 'anon:%' OR created_at < @heldBefore) LIMIT 1`);
  // PQ-5 — every row of one tenant.
  const deleteOutboxForTenantStmt = db.prepare(`DELETE FROM analytics_event_outbox WHERE tenant_id = @tenantId`);
  // PQ-1 review (PR #6455, mirrors postgres) — does the tenant own any row?
  const outboxHasTenantStmt = db.prepare(`SELECT 1 AS one FROM analytics_event_outbox WHERE tenant_id = @tenantId LIMIT 1`);
  // PQ-N3 (mirrors postgres; review, PR #6455) — exported, never dead-lettered,
  // rows reopen INSIDE the fold transaction (`reassignTenant`), before the re-key.
  const reopenOutboxForTenantStmt = db.prepare(`UPDATE analytics_event_outbox SET exported_at = NULL WHERE tenant_id = @tenantId AND exported_at IS NOT NULL AND exported_at < @floor`);
  // PQ-4 — the oldest pending row of a non-anon tenant.
  const outboxOldestNonAnonStmt = db.prepare(`SELECT MIN(created_at) AS oldest FROM analytics_event_outbox WHERE exported_at IS NULL AND tenant_id NOT LIKE 'anon:%'`);
  const outboxDeadLetteredStmt = db.prepare(`SELECT COUNT(*) AS n FROM analytics_event_outbox WHERE exported_at >= @floor`);
  const markOutboxExportedStmt = db.prepare(`UPDATE analytics_event_outbox SET exported_at = @exportedAt WHERE id = @id AND exported_at IS NULL`);
  const markOutboxExportedTxn = db.transaction((ids: readonly string[], exportedAt: string): number => {
    let updated = 0;
    for (const id of ids) updated += Number(markOutboxExportedStmt.run({ id, exportedAt }).changes);
    return updated;
  });
  const outboxBacklogStmt = db.prepare(`SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM analytics_event_outbox WHERE exported_at IS NULL`);
  const outboxTenantsPresentTxn = db.transaction((ids: readonly string[]): string[] => {
    const tenants = new Set<string>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = db.prepare(`SELECT DISTINCT tenant_id FROM analytics_event_outbox WHERE id IN (${chunk.map(() => '?').join(', ')})`).all(...chunk) as Array<{ tenant_id: string }>;
      for (const r of rows) tenants.add(String(r.tenant_id));
    }
    return [...tenants];
  });
  const pruneExportedOutboxStmt = db.prepare(`
    DELETE FROM analytics_event_outbox WHERE id IN (
      SELECT id FROM analytics_event_outbox WHERE exported_at IS NOT NULL AND exported_at < @before LIMIT @limit
    )
  `);
  const rowToStoredOutbox = (r: Record<string, unknown>): StoredAnalyticsOutboxRow => ({
    id: String(r.id),
    tenantId: String(r.tenant_id),
    subjectRef: String(r.subject_ref),
    eventType: String(r.event_type),
    occurredAt: String(r.occurred_at),
    source: String(r.source),
    propertiesJson: String(r.properties),
    dedupeKey: String(r.dedupe_key),
    createdAt: String(r.created_at),
    cursorCreatedAt: String(r.created_at),
  });

  const appendEventTxn = db.transaction((input: Omit<EventRecord, 'sequence'>, opts?: AppendEventOptions): EventRecord => {
    assertRunRow('events', input.runId); // ADR 1222 D4 (keyed only under `all`)
    if (isForwardExecutionEvent(input.type)) {
      const closed = terminalEventStmt.get(input.runId, ...TERMINAL_RUN_EVENT_TYPES) as { type: string } | undefined;
      if (closed) throw new RunLogClosedError(input.runId, input.type, closed.type);
    }
    const row = getMaxSeqStmt.get(input.runId) as { max: number };
    const sequence = row.max + 1;
    appendEventStmt.run({
      ...input,
      sequence,
      payload: JSON.stringify(input.payload ?? null),
      nodeId: input.nodeId ?? null,
      causationId: input.causationId ?? null,
    });
    if (analyticsOutboxEnabled() && opts?.analytics !== 'skip') writeRunEventOutbox({ ...input, sequence });
    return { ...input, sequence };
  });

  function rowToRun(row: any): RunRecord {
    return {
      runId: row.run_id,
      workflowId: row.workflow_id,
      tenantId: row.tenant_id,
      scopeId: row.scope_id ?? undefined,
      status: row.status,
      inputs: row.inputs ? JSON.parse(row.inputs) : null,
      metadata: row.metadata ? JSON.parse(row.metadata) : {},
      configurable: row.configurable ? JSON.parse(row.configurable) : {},
      callbackUrl: row.callback_url ?? undefined,
      idempotencyKey: row.idempotency_key ?? undefined,
      parentRunId: row.parent_run_id ?? undefined,
      parentSeq: row.parent_seq ?? undefined,
      forkMode: row.fork_mode ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at ?? undefined,
      removalAt: row.removal_at ?? undefined,
      currentNodeId: row.current_node_id ?? undefined,
      // Per-run scheduler snapshot for DAG-aware resume — see schema
      // migration v17. Stored as opaque text (JSON-encoded
      // `SerializedSnapshot` from executor.ts) and surfaced raw so
      // the resume path can JSON.parse it without round-tripping
      // through a typed shape.
      schedulerSnapshot: (row.scheduler_snapshot as string | null) ?? undefined,
      // Multi-instance run-dispatch lease (schema migration v20). Both
      // columns are nullable; `dispatch_lease_expires_at` is epoch-ms.
      dispatchOwner: row.dispatch_owner ?? null,
      dispatchLeaseExpiresAt: row.dispatch_lease_expires_at == null ? null : Number(row.dispatch_lease_expires_at),
      // v2 charter P4-C — the era key. `undefined` (not `2`) for a pre-cut row:
      // the ABSENCE is the datum, and `eraOf()` is the single place that turns
      // it into `2`. Materialising a `2` here would make a historical row
      // indistinguishable from one this host deliberately stamped.
      eventLogSchemaVersion: row.event_log_schema_version ?? undefined,
      ...(row.error_code
        ? { error: { code: row.error_code, message: row.error_message ?? '' } }
        : {}),
    };
  }

  function rowToEvent(row: any): EventRecord {
    return {
      eventId: row.event_id,
      runId: row.run_id,
      sequence: row.sequence,
      type: row.type,
      nodeId: row.node_id ?? undefined,
      payload: row.payload ? JSON.parse(row.payload) : null,
      timestamp: row.timestamp,
      causationId: row.causation_id ?? undefined,
    };
  }

  function rowToInterrupt(row: any): InterruptRecord {
    return {
      interruptId: row.interrupt_id,
      runId: row.run_id,
      nodeId: row.node_id,
      kind: row.kind,
      token: row.token,
      data: row.data ? JSON.parse(row.data) : null,
      resumeSchema: row.resume_schema ? JSON.parse(row.resume_schema) : undefined,
      createdAt: row.created_at,
      expiresAt: row.expires_at ?? undefined,
      resolvedAt: row.resolved_at ?? undefined,
      resolvedValue: row.resolved_value ? JSON.parse(row.resolved_value) : undefined,
    };
  }

  function rowToWebhook(row: any): WebhookSubscriptionRecord {
    return {
      subscriptionId: row.subscription_id,
      // Pre-migration rows carry NULL; they belong to the default tenant.
      tenantId: row.tenant_id ?? 'default',
      url: row.url,
      events: row.events ? JSON.parse(row.events) : [],
      tags: row.tags ? JSON.parse(row.tags) : undefined,
      secret: row.secret,
      createdAt: row.created_at,
      ...(typeof row.created_by === 'string' ? { createdBy: row.created_by } : {}),
      // Pre-migration + v1 rows carry NULL, which MEANS major 1 (see the field
      // doc on WebhookSubscriptionRecord): absent must keep bare ids.
      ...(row.protocol_major === 2 ? { protocolMajor: 2 as const } : {}),
      // ADR 0747 — NULL means a non-opted (`["v1"]`) subscription.
      ...(row.signature_algorithms ? { signatureAlgorithms: JSON.parse(row.signature_algorithms) as string[] } : {}),
      ...(typeof row.previous_secret === 'string' ? { previousSecret: row.previous_secret } : {}),
      ...(row.previous_secret_expires_at != null ? { previousSecretExpiresAt: Number(row.previous_secret_expires_at) } : {}),
      ...(row.rotated_at != null ? { rotatedAt: Number(row.rotated_at) } : {}),
    };
  }

  function rowToWebhookDelivery(row: any): WebhookDeliveryRecord {
    return {
      deliveryId: row.delivery_id,
      subscriptionId: row.subscription_id,
      wireSubscriptionId: row.wire_subscription_id ?? null,
      tenantId: row.tenant_id ?? null,
      url: row.url,
      secret: row.secret,
      eventType: row.event_type,
      payload: row.payload,
      status: row.status,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      nextAttemptAt: row.next_attempt_at,
      claimedBy: row.claimed_by ?? null,
      claimExpiresAt: row.claim_expires_at ?? null,
      lastError: row.last_error ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function rowToDispatchOutbox(row: any): DispatchOutboxRecord {
    return {
      runId: row.run_id,
      tenantId: row.tenant_id,
      workflowId: row.workflow_id,
      status: row.status,
      attempts: row.attempts,
      nextAttemptAt: row.next_attempt_at,
      claimedBy: row.claimed_by ?? null,
      claimExpiresAt: row.claim_expires_at ?? null,
      lastError: row.last_error ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function rowToUserAgent(row: any): UserAgentRecord {
    return {
      agentId: row.agent_id,
      tenantId: row.tenant_id,
      persona: row.persona,
      label: row.label ?? undefined,
      description: row.description ?? undefined,
      modelClass: row.model_class,
      systemPrompt: row.system_prompt,
      toolAllowlist: row.tool_allowlist ? JSON.parse(row.tool_allowlist) : [],
      memoryShape: {
        scratchpad: row.memory_scratchpad === 1,
        conversation: row.memory_conversation === 1,
        longTerm: row.memory_long_term === 1,
      },
      confidenceThreshold: row.confidence_threshold ?? undefined,
      createdAt: row.created_at,
    };
  }

  const storage: Storage = {
    async insertRun(run, opts) {
      const runParams = {
        runId: run.runId,
        workflowId: run.workflowId,
        tenantId: run.tenantId,
        scopeId: run.scopeId ?? null,
        status: run.status,
        inputs: JSON.stringify(run.inputs ?? null),
        metadata: JSON.stringify(run.metadata ?? {}),
        configurable: JSON.stringify(run.configurable ?? {}),
        callbackUrl: run.callbackUrl ?? null,
        idempotencyKey: run.idempotencyKey ?? null,
        parentRunId: run.parentRunId ?? null,
        parentSeq: run.parentSeq ?? null,
        forkMode: run.forkMode ?? null,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        completedAt: run.completedAt ?? null,
        errorCode: run.error?.code ?? null,
        errorMessage: run.error?.message ?? null,
        currentNodeId: run.currentNodeId ?? null,
        schedulerSnapshot: run.schedulerSnapshot ?? null,
        // v2 charter P4-C — the era key (schema mig 44). NULL is the v1 era and
        // is never written on purpose here: the storage seat stamps every run
        // this host creates, so a NULL landing in this column means the row came
        // from a path that bypassed `openStorage()`.
        eventLogSchemaVersion: run.eventLogSchemaVersion ?? null,
      };
      // ADR 0551 P1 — one transaction when a dispatch intent rides along, so
      // the run and the intent are visible together or not at all.
      // ADR 0549 H56 — and the HTTP idempotency commit rides in the SAME
      // transaction when present (see `InsertRunOptions.idempotencyCommit`).
      if (opts?.dispatchOutbox || opts?.idempotencyCommit || opts?.admission) {
        insertRunWithOutboxTxn(
          runParams,
          opts.dispatchOutbox
            ? {
                runId: run.runId,
                tenantId: run.tenantId,
                workflowId: run.workflowId,
                nextAttemptAt: opts.dispatchOutbox.nextAttemptAt,
                createdAt: run.createdAt,
              }
            : null,
          opts.idempotencyCommit
            ? {
                tenantId: opts.idempotencyCommit.tenantId,
                endpoint: opts.idempotencyCommit.endpoint,
                key: opts.idempotencyCommit.key,
                responseStatus: opts.idempotencyCommit.responseStatus,
                responseBody: opts.idempotencyCommit.responseBody,
                runId: run.runId,
                updatedAt: opts.idempotencyCommit.updatedAt,
                claimToken: opts.idempotencyCommit.claimToken,
              }
            : null,
          opts.admission ?? null,
        );
        return;
      }
      insertRunStmt.run(runParams);
    },

    async getRun(runId) {
      const row = getRunStmt.get(runId);
      return row ? rowToRun(row) : null;
    },

    async getRunsByIds(runIds) {
      const ids = [...new Set(runIds)];
      const out: RunRecord[] = [];
      // Chunked under SQLite's bound-parameter limit; the inbox passes ≤ 500.
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const rows = db.prepare(`SELECT * FROM runs WHERE run_id IN (${chunk.map(() => '?').join(',')})`).all(...chunk);
        for (const row of rows) out.push(rowToRun(row));
      }
      return out;
    },

    async updateRun(runId, rawPatch) {
      const patch = withRemovalStamp(rawPatch);
      const existing = await this.getRun(runId);
      if (!existing) return;
      const merged: RunRecord = { ...existing, ...patch, updatedAt: new Date().toISOString() };
      // COLUMN-SCOPED write: only the fields present in `patch` (plus
      // updated_at) are SET. The previous full-row rewrite meant two
      // concurrent updateRun callers clobbered each other's DISJOINT fields —
      // e.g. a parallel node's `{currentNodeId}` write racing the ADR 0024
      // Phase D `metadata.connectionUse[]` stamp silently reverted the
      // metadata it had read before the stamp landed.
      const has = (k: keyof RunRecord): boolean => Object.prototype.hasOwnProperty.call(patch, k);
      const sets: string[] = ['updated_at = @updatedAt'];
      const params: Record<string, unknown> = { runId, updatedAt: merged.updatedAt };
      if (has('status')) {
        sets.push('status = @status');
        params.status = merged.status;
      }
      if (has('inputs')) {
        sets.push('inputs = @inputs');
        params.inputs = JSON.stringify(merged.inputs ?? null);
      }
      if (has('metadata')) {
        sets.push('metadata = @metadata');
        params.metadata = JSON.stringify(merged.metadata ?? {});
      }
      if (has('configurable')) {
        sets.push('configurable = @configurable');
        params.configurable = JSON.stringify(merged.configurable ?? {});
      }
      if (has('callbackUrl')) {
        sets.push('callback_url = @callbackUrl');
        params.callbackUrl = merged.callbackUrl ?? null;
      }
      if (has('completedAt')) {
        sets.push('completed_at = @completedAt');
        params.completedAt = merged.completedAt ?? null;
      }
      if (has('removalAt')) {
        sets.push('removal_at = @removalAt');
        params.removalAt = merged.removalAt ?? null;
      }
      if (has('error')) {
        sets.push('error_code = @errorCode', 'error_message = @errorMessage');
        params.errorCode = merged.error?.code ?? null;
        params.errorMessage = merged.error?.message ?? null;
      }
      if (has('currentNodeId')) {
        sets.push('current_node_id = @currentNodeId');
        params.currentNodeId = merged.currentNodeId ?? null;
      }
      if (has('schedulerSnapshot')) {
        sets.push('scheduler_snapshot = @schedulerSnapshot');
        params.schedulerSnapshot = merged.schedulerSnapshot ?? null;
      }
      db.prepare(`UPDATE runs SET ${sets.join(', ')} WHERE run_id = @runId`).run(params);
    },

    async mergeRunMetadata(runId, patch, opts) {
      // ONE atomic statement (better-sqlite3 is synchronous, single-writer) —
      // no read-modify-write window (grade-code H2). `json_patch` is RFC 7396:
      // top-level keys merge; a `null` value DELETES the key (the pg adapter
      // mirrors this with `|| sets - removals`).
      const res = db.prepare(
        `UPDATE runs
            SET metadata = json_patch(COALESCE(metadata, '{}'), @patch),
                updated_at = @updatedAt
          WHERE run_id = @runId
            AND (@absentKey IS NULL OR NOT EXISTS (
              SELECT 1 FROM json_each(COALESCE(metadata, '{}')) WHERE key = @absentKey
            ))`,
      ).run({
        runId,
        patch: JSON.stringify(patch),
        updatedAt: new Date().toISOString(),
        absentKey: opts?.ifAbsentKey ?? null,
      });
      return res.changes > 0;
    },

    async isRunMetadataFlagSet(runId, key) {
      return runMetadataFlagStmt.get(runId, key) !== undefined;
    },

    async listRuns({ tenantId, workflowId, status, limit = 100, before }) {
      const rows = listRunsStmt.all({
        tenantId: tenantId ?? null,
        status: status ?? null,
        workflowId: workflowId ?? null,
        limit,
        beforeCreatedAt: before?.createdAt ?? null,
        beforeRunId: before?.runId ?? null,
      });
      return rows.map(rowToRun);
    },

    async listRunsCompletedBetween({ fromIso, toIso, limit, before }) {
      const rows = listRunsCompletedBetweenStmt.all({
        fromIso, toIso, limit,
        beforeCompletedAt: before?.completedAt ?? null,
        beforeRunId: before?.runId ?? null,
      });
      return rows.map(rowToRun);
    },

    async listRunSummaries({ tenantId, owner, scanCap, limit }) {
      const rows = listRunSummariesStmt.all({
        tenantId, scanCap, limit, principal: owner?.principal ?? null, subject: owner?.subject ?? null,
      }) as Array<{ run_id: string; workflow_id: string; status: string; created_at: string; completed_at: string | null; md: string }>;
      const md = (raw: string): Record<string, unknown> => {
        const o = JSON.parse(raw) as Record<string, unknown>;
        for (const k of Object.keys(o)) if (o[k] === null) delete o[k];
        return o;
      };
      return {
        runs: rows.map((r) => ({
          runId: r.run_id, workflowId: r.workflow_id, status: r.status, tenantId,
          createdAt: r.created_at,
          ...(r.completed_at ? { completedAt: r.completed_at } : {}),
          metadata: md(r.md),
        })),
        scanExhausted: runsBeyondStmt.get(tenantId, scanCap) !== undefined,
      };
    },

    async listTenantActivity(tenantPrefix, limit) {
      // ADR 0372 — mirrors postgres; sqlite stores metadata as JSON TEXT, so
      // json_extract(...,'$.schedule') IS NULL = human/API-initiated.
      const esc = tenantPrefix.replace(/[\\%_]/g, (m) => `\\${m}`);
      const rows = db.prepare(
        `SELECT r.tenant_id AS tenantId,
                min(r.created_at) AS firstRunAt,
                max(CASE WHEN json_extract(r.metadata, '$.schedule') IS NULL THEN r.created_at END) AS lastHumanRunAt,
                (SELECT max(c.updated_at) FROM chat_sessions c WHERE c.tenant_id = r.tenant_id) AS lastChatAt
         FROM runs r
         WHERE r.tenant_id LIKE ? ESCAPE '\\'
         GROUP BY r.tenant_id
         ORDER BY r.tenant_id
         LIMIT ?`,
      ).all(`${esc}%`, limit) as Array<{ tenantId: string; firstRunAt: string | null; lastHumanRunAt: string | null; lastChatAt: string | null }>;
      return rows.map((x) => ({ tenantId: x.tenantId, firstRunAt: x.firstRunAt ?? null, lastHumanRunAt: x.lastHumanRunAt ?? null, lastChatAt: x.lastChatAt ?? null }));
    },

    async listHostExtTenantActivity(tenantPrefix, limit) {
      // Grade-pass DATA-1 (review H1) — mirrors postgres byte-for-byte in
      // SEMANTICS: SQL prefilters (`k LIKE 'hostext:%'` = the purgeable
      // keyspace, on the indexed column; value LIKE narrows), the shared TS
      // aggregator is the authority (top-level tenantId, malformed skipped).
      const esc = tenantPrefix.replace(/[\\%_]/g, (m) => `\\${m}`);
      const rows = db.prepare(
        `SELECT v, updated_at AS updatedAt FROM host_ext_kv
         WHERE k LIKE 'hostext:%' AND v LIKE ? ESCAPE '\\'
         ORDER BY updated_at DESC
         LIMIT ?`,
      ).all(`%"tenantId":"${esc}%`, HOSTEXT_ACTIVITY_ROW_CAP) as Array<{ v: string; updatedAt: string }>;
      const agg = aggregateHostExtTenantActivity(rows, tenantPrefix, limit);
      if (agg.length === 0) return [];
      const chats = db.prepare(
        `SELECT tenant_id AS tenantId, max(updated_at) AS last FROM chat_sessions
         WHERE tenant_id IN (${agg.map(() => '?').join(',')}) GROUP BY tenant_id`,
      ).all(...agg.map((a) => a.tenantId)) as Array<{ tenantId: string; last: string | null }>;
      const chatBy = new Map(chats.map((c) => [c.tenantId, c.last]));
      return agg.map((a) => ({ ...a, lastChatAt: chatBy.get(a.tenantId) ?? null }));
    },

    async listRunsByParent(parentRunId) {
      return listRunsByParentStmt.all(parentRunId).map(rowToRun);
    },

    async listRunsPastRemoval(now, limit) {
      return db.prepare(`SELECT * FROM runs WHERE removal_at IS NOT NULL AND removal_at < ? ORDER BY removal_at ASC LIMIT ?`)
        .all(now, limit).map(rowToRun);
    },

    async clearRunRemoval(runId) {
      db.prepare(`UPDATE runs SET removal_at = NULL WHERE run_id = ?`).run(runId);
    },

    async listRunIdsWithLiveDependents(runIds) {
      // ADR 1172 correction — mirrors postgres/index.ts (the parent_run_id index).
      if (runIds.length === 0) return new Set<string>();
      const terminalPlaceholders = TERMINAL_RUN_STATUSES.map(() => '?').join(',');
      const rows = db.prepare(
        `SELECT DISTINCT parent_run_id FROM runs WHERE parent_run_id IN (SELECT value FROM json_each(?)) AND status NOT IN (${terminalPlaceholders})`,
      ).all(JSON.stringify([...runIds]), ...TERMINAL_RUN_STATUSES) as Array<{ parent_run_id: string }>;
      return new Set(rows.map((r) => r.parent_run_id));
    },

    async hasRunForWorkflow(workflowId, filter) {
      const row = filter?.status
        ? db.prepare(`SELECT 1 AS one FROM runs WHERE workflow_id = ? AND status = ? LIMIT 1`).get(workflowId, filter.status)
        : db.prepare(`SELECT 1 AS one FROM runs WHERE workflow_id = ? LIMIT 1`).get(workflowId);
      return row !== undefined;
    },

    async countActiveRunsByNode({ tenantId, workflowId, readKeys, cap: wanted }) {
      const cap = Math.max(1, Math.min(ACTIVE_RUN_GROUPS_CAP, wanted ?? ACTIVE_RUN_GROUPS_CAP));
      // ADR 1254 §4.1 — the Postgres GROUP BY's semantics. SQLite cannot group on a
      // projected JSON object portably, so the (tenant, workflow, non-terminal) rows
      // are read narrow and grouped here; the key is the canonical projection.
      const final = RUN_FINAL_STATUSES.map(() => '?').join(',');
      const rows = db.prepare(
        `SELECT json_extract(metadata, '$.definitionRevision') AS revision, current_node_id AS node_id, status, metadata
           FROM runs WHERE tenant_id = ? AND workflow_id = ? AND status NOT IN (${final})`,
      ).all(tenantId, workflowId, ...RUN_FINAL_STATUSES) as Array<{ revision: unknown; node_id: string | null; status: string; metadata: string | null }>;
      const groups = new Map<string, { revision: string | null; nodeId: string | null; status: string; readMeta: Record<string, unknown>; count: number }>();
      for (const r of rows) {
        let md: Record<string, unknown> = {};
        try { md = r.metadata ? JSON.parse(r.metadata) as Record<string, unknown> : {}; } catch { md = {}; }
        const readMeta: Record<string, unknown> = {};
        for (const k of [...readKeys].sort()) if (Object.prototype.hasOwnProperty.call(md, k)) readMeta[k] = md[k];
        const revision = typeof r.revision === 'string' ? r.revision : null;
        const key = JSON.stringify([revision, r.node_id ?? null, r.status, readMeta]);
        const g = groups.get(key);
        if (g) g.count += 1;
        else groups.set(key, { revision, nodeId: r.node_id ?? null, status: r.status, readMeta, count: 1 });
      }
      const all = [...groups.values()];
      return { groups: all.slice(0, cap), truncated: all.length > cap };
    },

    async setRunDispatchLease(runId, owner, leaseExpiresAt) {
      // Best-effort: a missing run row is a no-op (zero rows updated).
      setRunDispatchLeaseStmt.run({ runId, owner: owner ?? null, lease: leaseExpiresAt ?? null });
    },

    async claimRunExecution(runId, owner, nowMs, leaseExpiresAt, seen) {
      const res = claimRunExecutionStmt.run({ runId, owner, nowMs, lease: leaseExpiresAt, seenStatus: seen?.status ?? null, seenSnapshot: seen?.schedulerSnapshot ?? null });
      if (res.changes > 0) return 'claimed';
      // Zero rows: classify WHY, because the three reasons demand different
      // things of the caller (abandon / refuse / proceed).
      const row = runStatusForClaimStmt.get(runId) as { status?: string } | undefined;
      if (!row) return 'missing';
      return (RUN_FINAL_STATUSES as readonly string[]).includes(row.status ?? '') ? 'not-runnable' : 'held';
    },

    async renewRunDispatchLeaseIfOwner(runId, owner, leaseExpiresAt) {
      // `changes` is 0 when the run is gone OR when `dispatch_owner` moved on.
      // The caller cannot distinguish those and must not try to: both mean
      // "this instance no longer owns this run", which is the only question.
      const res = renewRunDispatchLeaseIfOwnerStmt.run({ runId, owner, lease: leaseExpiresAt });
      return res.changes > 0;
    },

    async runLogClosedBy(runId) {
      const closed = terminalEventStmt.get(runId, ...TERMINAL_RUN_EVENT_TYPES) as { type: string } | undefined;
      return closed?.type ?? null;
    },

    async claimOrphanedRuns(workerId, nowMs, staleBeforeIso, leaseMs, limit) {
      return claimOrphanedRunsTxn(workerId, nowMs, staleBeforeIso, leaseMs, limit);
    },

    async claimDispatchOutbox(workerId, nowMs, leaseMs, limit) {
      return claimDispatchOutboxTxn(workerId, nowMs, leaseMs, limit);
    },

    async getDispatchOutbox(runId) {
      const row = getDispatchOutboxStmt.get(runId);
      return row ? rowToDispatchOutbox(row) : null;
    },

    async completeDispatchOutbox(runId) {
      deleteDispatchOutboxStmt.run(runId);
    },

    async rescheduleDispatchOutbox(runId, nextAttemptAt, dead, error) {
      rescheduleDispatchOutboxStmt.run({
        runId,
        status: dead ? 'dead' : 'pending',
        nextAttemptAt,
        error,
        updatedAt: new Date().toISOString(),
      });
    },

    async dispatchOutboxStats() {
      const counts = dispatchOutboxCountsStmt.all() as Array<{ status: string; n: number }>;
      const oldest = dispatchOutboxOldestPendingStmt.get() as { oldest: string | null } | undefined;
      return {
        pending: counts.find((c) => c.status === 'pending')?.n ?? 0,
        dead: counts.find((c) => c.status === 'dead')?.n ?? 0,
        oldestPendingCreatedAt: oldest?.oldest ?? null,
      };
    },

    async listDispatchOutbox({ status, limit }) {
      const rows = listDispatchOutboxStmt.all({ status, limit }) as unknown[];
      return rows.map(rowToDispatchOutbox);
    },

    async redriveDispatchOutbox(runId, nextAttemptAt, reason) {
      const result = redriveDispatchOutboxStmt.run({
        runId,
        nextAttemptAt,
        reason,
        updatedAt: new Date().toISOString(),
      });
      return result.changes > 0;
    },

    async appendEvent(input, opts) {
      const eventId = input.eventId || randomUUID();
      const result = appendEventTxn({ ...input, eventId }, opts);
      return result;
    },

    async appendEventsBatch(inputs, opts) {
      if (inputs.length === 0) return [];
      // better-sqlite3 is synchronous + in-process, so one transaction IS the
      // batch — each insert sees prior inserts, so MAX(sequence)+1 stays correct
      // per run. Byte-identical to N appendEvent calls (same `opts`).
      const runBatch = db.transaction((events: readonly Omit<EventRecord, 'sequence'>[]): EventRecord[] =>
        events.map((e) => appendEventTxn({ ...e, eventId: e.eventId || randomUUID() }, opts)),
      );
      return runBatch(inputs);
    },

    async appendAnalyticsOutbox(rows) {
      if (rows.length === 0) return { inserted: 0 };
      if (rows.length > ANALYTICS_OUTBOX_LIMITS.maxBatch) throw new Error(`appendAnalyticsOutbox: batch of ${rows.length} exceeds ${ANALYTICS_OUTBOX_LIMITS.maxBatch}`);
      for (const r of rows) validateAnalyticsOutboxRow(r);
      outboxBudget.refreshSync(countPendingOutbox);
      if (!outboxBudget.admit(rows.length)) return { inserted: 0 };
      const inserted = appendAnalyticsOutboxTxn(rows);
      outboxBudget.record(inserted);
      return { inserted };
    },

    async listPendingAnalyticsOutbox(opts) {
      const limit = Math.max(1, Math.min(Math.floor(opts.limit), ANALYTICS_OUTBOX_LIMITS.maxBatch));
      const rows = listPendingOutboxStmt.all({ limit, heldBefore: opts.anonHeldBefore ?? null, afterAt: opts.after?.createdAt ?? null, afterId: opts.after?.id ?? '' }) as Record<string, unknown>[];
      return rows.map(rowToStoredOutbox);
    },

    async markAnalyticsOutboxExported(ids, exportedAt) {
      if (ids.length === 0) return { updated: 0 };
      return { updated: markOutboxExportedTxn(ids, exportedAt) };
    },

    async analyticsOutboxBacklog() {
      const r = outboxBacklogStmt.get() as { n: number; oldest: string | null };
      const d = outboxDeadLetteredStmt.get({ floor: ANALYTICS_DEAD_LETTER_FLOOR }) as { n: number };
      const na = outboxOldestNonAnonStmt.get() as { oldest: string | null } | undefined;
      return { pending: Number(r.n), oldestCreatedAt: r.oldest ?? null, deadLettered: Number(d.n), oldestNonAnonCreatedAt: na?.oldest ?? null };
    },

    async hasPendingAnalyticsOutbox(opts) {
      return hasPendingOutboxStmt.get({ heldBefore: opts?.anonHeldBefore ?? null }) !== undefined;
    },

    async listAnalyticsOutboxForSubject(tenantId, subjectRefs, limit) {
      if (subjectRefs.length === 0) return [];
      const n = Math.max(1, Math.min(Math.floor(limit), ANALYTICS_OUTBOX_LIMITS.maxBatch));
      const refs = [...new Set(subjectRefs)].slice(0, 500);
      const rows = db.prepare(`SELECT id, tenant_id, subject_ref, event_type, occurred_at, source, properties, dedupe_key, created_at
        FROM analytics_event_outbox WHERE tenant_id = ? AND subject_ref IN (${refs.map(() => '?').join(', ')})
        ORDER BY created_at, id LIMIT ?`).all(tenantId, ...refs, n) as Record<string, unknown>[];
      return rows.map(rowToStoredOutbox);
    },

    async deleteAnalyticsOutboxForSubject(tenantId, subjectRefs) {
      if (subjectRefs.length === 0) return { deleted: 0 };
      const refs = [...new Set(subjectRefs)].slice(0, 500);
      const res = db.prepare(`DELETE FROM analytics_event_outbox WHERE tenant_id = ? AND subject_ref IN (${refs.map(() => '?').join(', ')})`).run(tenantId, ...refs);
      return { deleted: Number(res.changes) };
    },

    async deleteAnalyticsOutboxForTenant(tenantId) {
      return { deleted: Number(deleteOutboxForTenantStmt.run({ tenantId }).changes) };
    },

    async analyticsOutboxTenantsPresent(ids) {
      return ids.length === 0 ? [] : outboxTenantsPresentTxn(ids);
    },

    async analyticsOutboxHasTenant(tenantId) {
      return outboxHasTenantStmt.get({ tenantId }) !== undefined;
    },

    async pruneExportedAnalyticsOutbox(before, limit) {
      const n = Math.max(1, Math.floor(limit));
      return { deleted: Number(pruneExportedOutboxStmt.run({ before, limit: n }).changes) };
    },

    // The cursor is EXCLUSIVE (`sequence > fromSeq`), so with 0-based numbering the
    // "give me everything" cursor is -1; a default of 0 silently dropped event 0.
    async listEvents(runId, { fromSeq = -1, limit = 1000 } = {}) {
      const rows = listEventsStmt.all({ runId, fromSeq, limit });
      return rows.map(rowToEvent);
    },

    async findFirstEventByPayload(runId, type, payloadKey, payloadValue, opts) {
      if (!PAYLOAD_KEY_RE.test(payloadKey)) throw new Error(`findFirstEventByPayload: invalid payload key ${payloadKey}`);
      const base = { runId, type, path: `$.${payloadKey}`, value: payloadValue };
      const row = opts?.newestFirst
        ? findLastEventByPayloadStmt.get({ ...base, nodeId: opts.nodeId ?? null })
        : opts?.nodeId !== undefined ? findFirstNodeEventByPayloadStmt.get({ ...base, nodeId: opts.nodeId })
        : findFirstEventByPayloadStmt.get(base);
      return row ? rowToEvent(row as Parameters<typeof rowToEvent>[0]) : null;
    },

    async getMaxSequence(runId) {
      const row = getMaxSeqStmt.get(runId) as { max: number };
      return row.max;
    },

    async insertInterrupt(record) {
      guardedChildWrite('interrupts', record.runId, () => insertInterruptStmt.run({
        ...record,
        data: JSON.stringify(record.data ?? null),
        resumeSchema: record.resumeSchema ? JSON.stringify(record.resumeSchema) : null,
        expiresAt: record.expiresAt ?? null,
        // A row may be INSERTED already resolved (a replay fork's derived gate —
        // executor/forkReplayResolutions.ts): it is never open, so no human can
        // decide it and nothing surfaces it. Absent ⇒ an ordinary open row.
        resolvedAt: record.resolvedAt ?? null,
        resolvedValue: record.resolvedAt ? JSON.stringify(record.resolvedValue ?? null) : null,
      }));
    },

    async getInterrupt(interruptId) {
      const row = getInterruptStmt.get(interruptId);
      return row ? rowToInterrupt(row) : null;
    },

    async getInterruptByToken(token) {
      const row = getInterruptByTokenStmt.get(token);
      return row ? rowToInterrupt(row) : null;
    },

    async getInterruptByNode(runId, nodeId, opts) {
      const row = (opts?.includeResolved ? getAnyInterruptByNodeStmt : getInterruptByNodeStmt).get(runId, nodeId);
      return row ? rowToInterrupt(row) : null;
    },

    async getResolvedInterruptByKey(runId, nodeId, resumeKey) {
      const row = getResolvedInterruptByKeyStmt.get(runId, nodeId, resumeKey);
      return row ? rowToInterrupt(row) : null;
    },

    async resolveInterrupt(interruptId, resolvedValue, resolvedAt) {
      // CONDITIONAL on resolved_at IS NULL — info.changes is 1 iff this call
      // won the resolve, 0 if it was already resolved (ENG-6).
      const info = resolveInterruptStmt.run(resolvedAt, JSON.stringify(resolvedValue ?? null), interruptId);
      return info.changes > 0;
    },

    async listOpenInterrupts(runId) {
      const rows = listOpenInterruptsStmt.all(runId);
      return rows.map(rowToInterrupt);
    },

    async listOpenInterruptsForTenant(tenantId, limit) {
      return listOpenInterruptsForTenantStmt.all(tenantId, limit).map(rowToInterrupt);
    },

    async listOpenInterruptsAll(limit, opts) {
      const rows = opts?.newestFirst
        ? listOpenInterruptsNewestStmt.all(limit)
        : opts?.after
          ? listOpenInterruptsAfterStmt.all(opts.after.createdAt, opts.after.createdAt, opts.after.interruptId, limit)
          : listOpenInterruptsAllStmt.all(limit);
      return rows.map(rowToInterrupt);
    },

    async insertWebhook(record) {
      insertWebhookStmt.run({
        subscriptionId: record.subscriptionId,
        tenantId: record.tenantId,
        url: record.url,
        events: JSON.stringify(record.events),
        tags: record.tags ? JSON.stringify(record.tags) : null,
        secret: record.secret,
        createdAt: record.createdAt,
        // NULL for a v1 registration — `rowToWebhook` reads NULL as major 1, so
        // an unstamped row keeps the bare-id delivery it has always had.
        protocolMajor: record.protocolMajor ?? null,
        signatureAlgorithms: record.signatureAlgorithms ? JSON.stringify(record.signatureAlgorithms) : null,
        createdBy: record.createdBy ?? null,
      });
    },

    async rotateWebhookSecret(subscriptionId, rotation) {
      const r = rotateWebhookSecretStmt.run({ subscriptionId, ...rotation });
      return r.changes > 0;
    },

    async listTenantsWithUnknownWebhookCreators() {
      const rows = db.prepare(
        `SELECT DISTINCT COALESCE(tenant_id, 'default') AS tenant_id FROM webhooks WHERE created_by IS NULL ORDER BY 1`,
      ).all() as Array<{ tenant_id: string }>;
      return rows.map((r) => r.tenant_id);
    },

    async setWebhookCreator(tenantId, subscriptionId, expected, next) {
      const r = db.prepare(
        `UPDATE webhooks SET created_by = ?
          WHERE subscription_id = ? AND COALESCE(tenant_id, 'default') = ? AND created_by IS ?`,
      ).run(next, subscriptionId, tenantId, expected);
      return r.changes > 0;
    },

    async retireExpiredWebhookSecrets(now) {
      const r = db.prepare(
        `UPDATE webhooks SET previous_secret = NULL
          WHERE previous_secret IS NOT NULL AND previous_secret_expires_at <= ?`,
      ).run(now);
      return Number(r.changes ?? 0);
    },

    async blankTerminalDeliverySecrets(limit) {
      const r = db.prepare(
        `UPDATE webhook_deliveries SET secret = ''
          WHERE delivery_id IN (
            SELECT delivery_id FROM webhook_deliveries
             WHERE status IN ('delivered','dead') AND secret <> '' LIMIT ?)`,
      ).run(limit);
      return Number(r.changes ?? 0);
    },

    async getWebhook(subscriptionId) {
      const row = getWebhookStmt.get(subscriptionId);
      return row ? rowToWebhook(row) : null;
    },

    async deleteWebhook(subscriptionId) {
      deleteWebhookTxn(subscriptionId);
    },

    async listWebhooks({ eventType, tags, tenantId }) {
      const rows = listWebhooksStmt.all().map(rowToWebhook);
      return rows.filter((sub) => {
        // RFC 0093 §A.3 — tenant scope is exact-match; cross-tenant
        // subscriptions never match regardless of filter breadth.
        if (tenantId !== undefined && sub.tenantId !== tenantId) return false;
        if (eventType && !sub.events.includes(eventType) && !sub.events.includes('*')) {
          return false;
        }
        const subTags = sub.tags;
        if (tags && tags.length > 0 && subTags && subTags.length > 0) {
          const hasTag = tags.some((t) => subTags.includes(t));
          if (!hasTag) return false;
        }
        return true;
      });
    },

    async enqueueWebhookDelivery(record, opts) {
      const stmt = opts?.requireSubscription ? enqueueWebhookDeliveryIfSubscribedStmt : enqueueWebhookDeliveryStmt;
      const res = stmt.run({
        deliveryId: record.deliveryId,
        subscriptionId: record.subscriptionId,
        wireSubscriptionId: record.wireSubscriptionId ?? null,
        tenantId: record.tenantId ?? null,
        url: record.url,
        secret: record.secret,
        eventType: record.eventType,
        payload: record.payload,
        status: record.status,
        attempts: record.attempts,
        maxAttempts: record.maxAttempts,
        nextAttemptAt: record.nextAttemptAt,
        claimedBy: record.claimedBy ?? null,
        claimExpiresAt: record.claimExpiresAt ?? null,
        lastError: record.lastError ?? null,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      });
      return res.changes > 0;
    },

    async claimDueWebhookDeliveries(workerId, now, leaseMs, limit, opts) {
      return claimDueWebhookDeliveriesTxn(workerId, now, leaseMs, limit, opts);
    },

    async markWebhookDeliveryDelivered(deliveryId, now) {
      markWebhookDeliveryDeliveredStmt.run({ deliveryId, now });
    },

    async rescheduleWebhookDelivery(deliveryId, now, nextAttemptAt, dead, error) {
      rescheduleWebhookDeliveryStmt.run({
        deliveryId,
        now,
        nextAttemptAt,
        status: dead ? 'dead' : 'pending',
        error,
      });
    },

    async listWebhookDeliveries({ subscriptionIds, status, limit = 200 }) {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (subscriptionIds !== undefined) {
        if (subscriptionIds.length === 0) return [];
        clauses.push(`subscription_id IN (${subscriptionIds.map(() => '?').join(',')})`);
        params.push(...subscriptionIds);
      }
      if (status) { clauses.push('status = ?'); params.push(status); }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db.prepare(
        `SELECT * FROM webhook_deliveries ${where} ORDER BY next_attempt_at DESC LIMIT ?`,
      ).all(...params, limit);
      return rows.map(rowToWebhookDelivery);
    },

    async retryWebhookDelivery(deliveryId, now) {
      // GRADE-CODE 2026-07-17 — never re-arm a row a worker is CURRENTLY
      // delivering (live lease): that would double-deliver and restart the
      // backoff ladder on a healthy in-flight row. Dead rows always re-arm.
      const res = db.prepare(
        `UPDATE webhook_deliveries
         SET status = 'pending', attempts = 0, next_attempt_at = @now,
             claimed_by = NULL, claim_expires_at = NULL, updated_at = @now
         WHERE delivery_id = @deliveryId AND status != 'delivered'
           AND (status = 'dead' OR claim_expires_at IS NULL OR claim_expires_at < @now)`,
      ).run({ deliveryId, now });
      return res.changes > 0;
    },

    async claimOnce(key, createdAt) {
      // Single sqlite txn: SELECT then INSERT under exclusive write lock.
      // better-sqlite3 serializes write txns process-wide, so two concurrent
      // claims for the same key see consistent state.
      return claimIdempotencyTxn(key, createdAt);
    },
    async putOnce(record) {
      upsertIdempotencyStmt.run({
        key: record.key,
        responseBody: record.responseBody,
        responseStatus: record.responseStatus,
        createdAt: record.createdAt,
      });
    },
    async pruneOnceByPrefix(keyPrefix, olderThanIso) {
      // created_at is an ISO-8601 string → lexicographic compare is chronological.
      const info = db
        .prepare(`DELETE FROM idempotency WHERE key LIKE ? ESCAPE '\\' AND created_at < ?`)
        .run(`${keyPrefix.replace(/[%_\\]/g, '\\$&')}%`, olderThanIso);
      return info.changes;
    },

    // ── RFC 0059 workspace (ADR 0551 P0) ──
    async getWorkspaceFile(tenantId, workspaceId, path) {
      const r = db
        .prepare(
          `SELECT path, content, content_type, version, etag, size_bytes, updated_at
             FROM workspace_files
            WHERE tenant_id = ? AND workspace_id = ? AND path = ?`,
        )
        .get(tenantId, workspaceId, path) as
        | { path: string; content: string; content_type: string; version: number; etag: string; size_bytes: number; updated_at: string }
        | undefined;
      return r
        ? {
            path: r.path, content: r.content, contentType: r.content_type,
            version: r.version, etag: r.etag, sizeBytes: r.size_bytes, updatedAt: r.updated_at,
          }
        : null;
    },
    async listWorkspaceFiles(tenantId, workspaceId, prefix) {
      // Prefix filtering happens in SQL, not after a full read: the owner's
      // file set is unbounded and pulling every body to drop it again is the
      // scan this list endpoint exists to avoid.
      const rows = (prefix === undefined
        ? db.prepare(
            `SELECT path, content_type, version, etag, size_bytes, updated_at
               FROM workspace_files WHERE tenant_id = ? AND workspace_id = ? ORDER BY path`,
          ).all(tenantId, workspaceId)
        : db.prepare(
            `SELECT path, content_type, version, etag, size_bytes, updated_at
               FROM workspace_files
              WHERE tenant_id = ? AND workspace_id = ? AND path LIKE ? ESCAPE '\\'
              ORDER BY path`,
          ).all(tenantId, workspaceId, `${prefix.replace(/[%_\\]/g, '\\$&')}%`)
      ) as { path: string; content_type: string; version: number; etag: string; size_bytes: number; updated_at: string }[];
      return rows.map((r) => ({
        path: r.path, contentType: r.content_type, version: r.version,
        etag: r.etag, sizeBytes: r.size_bytes, updatedAt: r.updated_at,
      }));
    },
    async putWorkspaceFile(input) {
      return putWorkspaceFileTxn(input);
    },
    async deleteWorkspaceFile(tenantId, workspaceId, path) {
      const info = db
        .prepare(`DELETE FROM workspace_files WHERE tenant_id = ? AND workspace_id = ? AND path = ?`)
        .run(tenantId, workspaceId, path);
      return info.changes > 0;
    },

    // ADR 1219 D3 — media bytes for installs with no object store.
    async mediaBytesPut(input) {
      db.prepare(
        `INSERT INTO media_bytes (tenant_id, token, content, size_bytes, created_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (tenant_id, token) DO UPDATE SET content = excluded.content, size_bytes = excluded.size_bytes, created_at = excluded.created_at`,
      ).run(input.tenantId, input.token, input.content, input.content.length, input.createdAt);
    },

    async mediaBytesGet(tenantId, token) {
      const r = db.prepare(`SELECT content FROM media_bytes WHERE tenant_id = ? AND token = ?`).get(tenantId, token) as { content: Buffer } | undefined;
      return r ? Buffer.from(r.content) : null;
    },

    async mediaBytesGetRange(tenantId, token, start, length) {
      if (!Number.isInteger(start) || start < 0 || !Number.isInteger(length) || length < 0) throw new RangeError('mediaBytesGetRange: start and length must be non-negative integers');
      // SQLite's substr on a BLOB is 1-based and returns a BLOB.
      const r = db.prepare(`SELECT substr(content, ? + 1, ?) AS part FROM media_bytes WHERE tenant_id = ? AND token = ?`).get(start, length, tenantId, token) as { part: Buffer | null } | undefined;
      return r ? Buffer.from(r.part ?? Buffer.alloc(0)) : null;
    },

    async mediaBytesDelete(tenantId, token) {
      return db.prepare(`DELETE FROM media_bytes WHERE tenant_id = ? AND token = ?`).run(tenantId, token).changes > 0;
    },

    async claimIdempotentResponse(input) {
      return claimIdempotentResponseTxn(input);
    },
    async releaseIdempotentResponse(input) {
      releaseIdemResponseStmt.run(input);
    },
    async pruneIdempotentResponses(olderThanIso) {
      // created_at is an ISO-8601 string → lexicographic compare is chronological.
      const info = db
        .prepare(`DELETE FROM idempotent_response WHERE created_at < ?`)
        .run(olderThanIso);
      return info.changes;
    },
    async completeIdempotentResponse(input) {
      const res = completeIdemResponseStmt.run({
        tenantId: input.tenantId,
        endpoint: input.endpoint,
        key: input.key,
        responseStatus: input.responseStatus,
        responseBody: input.responseBody,
        runId: input.runId ?? null,
        updatedAt: input.updatedAt,
        claimToken: input.claimToken,
      });
      return res.changes > 0;
    },

    async countAdmissionHolding(limit) {
      const row = db.prepare(
        `SELECT count(*) AS n FROM (SELECT 1 FROM runs WHERE status IN (${ADMISSION_HOLDING_STATUSES.map(() => '?').join(',')}) AND admission_key IS NOT NULL LIMIT ?)`,
      ).get(...ADMISSION_HOLDING_STATUSES, limit) as { n: number };
      return Number(row?.n ?? 0);
    },

    async countAuditRows() {
      const row = db.prepare(`SELECT count(*) AS n FROM audit_log`).get() as { n: number };
      return Number(row?.n ?? 0);
    },

    async appendAudit(input) {
      insertAuditStmt.run({
        auditId: randomUUID(),
        timestamp: input.timestamp,
        principalId: input.principalId ?? null,
        action: input.action,
        resource: input.resource ?? null,
        outcome: input.outcome ?? null,
        payload: input.payload != null ? JSON.stringify(input.payload) : null,
        tenantId: auditTenantOf(input),
      });
    },

    // ADR 1165 — background conversions (ADR 1164); mirrors the Postgres adapter.
    async backfillAuditTenant(afterAuditId, limit) {
      const window = db
        .prepare(`SELECT audit_id FROM audit_log WHERE (? IS NULL OR audit_id > ?) ORDER BY audit_id LIMIT ?`)
        .all(afterAuditId, afterAuditId, limit) as Array<{ audit_id: string }>;
      if (window.length === 0) return { cursor: null, updated: 0 };
      const upd = db.prepare(
        `UPDATE audit_log SET tenant_id = json_extract(payload, '$.tenantId')
          WHERE audit_id = ? AND tenant_id IS NULL AND json_valid(payload)
            AND json_type(payload) = 'object' AND json_type(payload, '$.tenantId') = 'text'
            AND json_extract(payload, '$.tenantId') <> ''`,
      );
      let updated = 0;
      db.transaction(() => { for (const r of window) updated += Number(upd.run(r.audit_id).changes ?? 0); })();
      return { cursor: window.length < limit ? null : window[window.length - 1]!.audit_id, updated };
    },
    async backfillRunChildrenTenant(afterRunId, limit) {
      const window = db
        .prepare(`SELECT run_id, tenant_id FROM runs WHERE (? IS NULL OR run_id > ?) ORDER BY run_id LIMIT ?`)
        .all(afterRunId, afterRunId, limit) as Array<{ run_id: string; tenant_id: string }>;
      if (window.length === 0) return { cursor: null, updated: 0 };
      let updated = 0;
      db.transaction(() => {
        for (const table of RUN_CHILD_TENANT_TABLES) {
          // `table` is a compile-time constant from RUN_CHILD_TENANT_TABLES.
          const upd = db.prepare(`UPDATE ${table} SET tenant_id = ? WHERE run_id = ? AND tenant_id IS NULL`);
          for (const r of window) updated += Number(upd.run(r.tenant_id, r.run_id).changes ?? 0);
        }
      })();
      return { cursor: window.length < limit ? null : window[window.length - 1]!.run_id, updated };
    },
    async backfillParentTenant(table, afterKey, limit) {
      // ADR 1185 ISO-9 — mirrors the Postgres adapter.
      if (table === 'run_budget') {
        const window = db
          .prepare(`SELECT bucket FROM run_budget WHERE (? IS NULL OR bucket > ?) ORDER BY bucket LIMIT ?`)
          .all(afterKey, afterKey, limit) as Array<{ bucket: string }>;
        if (window.length === 0) return { cursor: null, updated: 0 };
        const upd = db.prepare(`UPDATE run_budget SET tenant_id = ? WHERE bucket = ? AND tenant_id IS NULL`);
        let updated = 0;
        db.transaction(() => {
          for (const { bucket } of window) {
            const tenant = runBudgetBucketTenant(bucket);
            if (tenant !== null) updated += Number(upd.run(tenant, bucket).changes ?? 0);
          }
        })();
        return { cursor: window.length < limit ? null : window[window.length - 1]!.bucket, updated };
      }
      const parent = PARENT_TENANT_SOURCE[table];
      // `table` and `parent.*` are compile-time constants (PARENT_TENANT_SOURCE).
      const window = db
        .prepare(`SELECT ${parent.key} AS k, tenant_id FROM ${parent.table} WHERE (? IS NULL OR ${parent.key} > ?) ORDER BY ${parent.key} LIMIT ?`)
        .all(afterKey, afterKey, limit) as Array<{ k: string; tenant_id: string | null }>;
      if (window.length === 0) return { cursor: null, updated: 0 };
      const upd = db.prepare(`UPDATE ${table} SET tenant_id = ? WHERE ${parent.key} = ? AND tenant_id IS NULL`);
      let updated = 0;
      db.transaction(() => {
        for (const r of window) {
          if (typeof r.tenant_id !== 'string' || r.tenant_id === '') continue;
          updated += Number(upd.run(r.tenant_id, r.k).changes ?? 0);
        }
      })();
      return { cursor: window.length < limit ? null : window[window.length - 1]!.k, updated };
    },
    async countRowsMissingTenant() {
      const out: Record<string, number> = {};
      const audit = db
        .prepare(
          `SELECT count(*) AS n FROM audit_log
            WHERE tenant_id IS NULL AND json_valid(payload) AND json_type(payload) = 'object'
              AND json_type(payload, '$.tenantId') = 'text' AND json_extract(payload, '$.tenantId') <> ''`,
        )
        .get() as { n: number };
      out.audit_log = Number(audit?.n ?? 0);
      for (const table of RUN_CHILD_TENANT_TABLES) {
        const r = db
          .prepare(`SELECT count(*) AS n FROM ${table} c WHERE c.tenant_id IS NULL AND EXISTS (SELECT 1 FROM runs r WHERE r.run_id = c.run_id)`)
          .get() as { n: number };
        out[table] = Number(r?.n ?? 0);
        // TK-W3-2 — NULL rows whose run is gone: no conversion can fill them.
        const u = db
          .prepare(`SELECT count(*) AS n FROM ${table} c WHERE c.tenant_id IS NULL AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.run_id = c.run_id)`)
          .get() as { n: number };
        out[`${table}.unfillable`] = Number(u?.n ?? 0);
      }
      // ADR 1185 ISO-9 — rows whose parent can still name the tenant.
      for (const table of PARENT_TENANT_TABLES) {
        if (table === 'run_budget') {
          const nulls = db.prepare(`SELECT bucket FROM run_budget WHERE tenant_id IS NULL`).all() as Array<{ bucket: string }>;
          out[table] = nulls.filter((r) => runBudgetBucketTenant(r.bucket) !== null).length;
          out[`${table}.unfillable`] = nulls.length - out[table]!;
          continue;
        }
        const parent = PARENT_TENANT_SOURCE[table];
        const r = db
          .prepare(`SELECT count(*) AS n FROM ${table} c WHERE c.tenant_id IS NULL AND EXISTS (SELECT 1 FROM ${parent.table} p WHERE p.${parent.key} = c.${parent.key} AND p.tenant_id IS NOT NULL AND p.tenant_id <> '')`)
          .get() as { n: number };
        out[table] = Number(r?.n ?? 0);
        // TK-W3-2 — NULL rows whose parent is gone or names no tenant.
        const u = db
          .prepare(`SELECT count(*) AS n FROM ${table} c WHERE c.tenant_id IS NULL AND NOT EXISTS (SELECT 1 FROM ${parent.table} p WHERE p.${parent.key} = c.${parent.key} AND p.tenant_id IS NOT NULL AND p.tenant_id <> '')`)
          .get() as { n: number };
        out[`${table}.unfillable`] = Number(u?.n ?? 0);
      }
      return out;
    },

    async listAudit(filter) {
      const limit = Math.min(Math.max(filter?.limit ?? 100, 1), 500);
      // Exact-match subject pushdown (idx_audit_resource_ts) — see the
      // Storage interface note: per-subject consumers must not window-scan.
      const resourceClause =
        (filter?.resource ? ' AND resource = ?' : '') +
        // ADR 1165 — tenant pushdown; the COALESCE covers rows the conversion
        // has not reached yet (mirrors the Postgres query builder).
        (filter?.tenantId !== undefined ? ` AND COALESCE(tenant_id, CASE WHEN json_valid(payload) AND json_type(payload, '$.tenantId') = 'text' THEN json_extract(payload, '$.tenantId') END) = ?` : '');
      const rows = db
        .prepare(
          `SELECT audit_id, timestamp, principal_id, action, resource, outcome, payload, tenant_id
             FROM audit_log
            WHERE action LIKE ? ESCAPE '\\'${resourceClause} AND timestamp >= ? AND timestamp <= ?
            ORDER BY timestamp DESC
            LIMIT ?`,
        )
        .all(
          `${(filter?.actionPrefix ?? '').replace(/[%_\\]/g, '\\$&')}%`,
          ...(filter?.resource ? [filter.resource] : []),
          ...(filter?.tenantId !== undefined ? [filter.tenantId] : []),
          filter?.sinceIso ?? '',
          filter?.beforeIso ?? '9999-12-31T23:59:59.999Z',
          limit,
        ) as Array<{
        audit_id: string;
        timestamp: string;
        principal_id: string | null;
        action: string;
        resource: string | null;
        outcome: string | null;
        payload: string | null;
        tenant_id: string | null;
      }>;
      return rows.map((r) => ({
        auditId: r.audit_id,
        timestamp: r.timestamp,
        action: r.action,
        ...(r.principal_id !== null ? { principalId: r.principal_id } : {}),
        ...(r.resource !== null ? { resource: r.resource } : {}),
        ...(r.outcome !== null ? { outcome: r.outcome } : {}),
        ...(r.tenant_id !== null && r.tenant_id !== undefined ? { tenantId: r.tenant_id } : {}),
        ...(r.payload !== null ? { payload: JSON.parse(r.payload) as unknown } : {}),
      }));
    },

    async getInvocation({ runId, nodeId, attempt, invocationId }) {
      const row = getInvocationStmt.get(runId, nodeId, attempt, invocationId) as
        | { result: string }
        | undefined;
      return row?.result ? JSON.parse(row.result) : null;
    },

    async getInvocationLlmCacheKey({ runId, nodeId, attempt, invocationId }) {
      const row = getInvocationLlmCacheKeyStmt.get(runId, nodeId, attempt, invocationId) as { k: string | null } | undefined;
      return row?.k ?? null;
    },

    async getLatestInvocation({ runId, nodeId, invocationId }) {
      const row = getLatestInvocationStmt.get(runId, nodeId, invocationId) as
        | { result: string }
        | undefined;
      return row?.result ? JSON.parse(row.result) : null;
    },

    async putInvocation({ runId, nodeId, attempt, invocationId }, result, opts) {
      guardedChildWrite('invocation_log', runId, () => putInvocationStmt.run(
        runId,
        nodeId,
        attempt,
        invocationId,
        JSON.stringify(result ?? null),
        new Date().toISOString(),
        opts?.presentedKey ?? null,
        runId,
        nodeId,
        attempt,
        invocationId,
        opts?.llmCacheKey ?? null,
        runId,
        nodeId,
        attempt,
        invocationId,
        // ADR 1165 — the tenant_id subquery's run_id. INSERT OR REPLACE rewrites
        // the whole row, so it is re-derived on every put.
        runId,
      ));
    },
    async claimInvocation({ runId, nodeId, invocationId }, { nowMs, staleAfterMs }) {
      const res = guardedChildWrite('invocation_claim', runId, () => claimInvocationStmt.run({
        runId,
        nodeId,
        invocationId,
        now: nowMs,
        staleBefore: nowMs - staleAfterMs,
      }));
      return res.changes > 0;
    },
    async releaseInvocationClaim({ runId, nodeId, invocationId }) {
      releaseInvocationClaimStmt.run({ runId, nodeId, invocationId });
    },

    async appendEffectEscape(entry) {
      guardedChildWrite('effect_escape_ledger', entry.runId, () => appendEffectEscapeStmt.run(entry));
    },

    listRunEffects(runId: string) {
      const rows = listRunEffectsStmt.all(runId) as Array<{
        nodeId: string; attempt: number; invocationId: string; presentedKey: string | null; llmCacheKey: string | null; completed: number; at: string;
      }>;
      return Promise.resolve(rows.map((r) => ({
        nodeId: r.nodeId, attempt: r.attempt, invocationId: r.invocationId,
        ...(r.presentedKey ? { presentedKey: r.presentedKey } : {}),
        ...(r.llmCacheKey ? { llmCacheKey: r.llmCacheKey } : {}),
        completed: r.completed === 1, at: r.at,
      })));
    },

    async listEffectEscapes(runId) {
      return listEffectEscapesStmt.all(runId) as Array<{
        invocationId: string;
        nodeId: string;
        count: number;
      }>;
    },

    async upsertEncryptedSecret(credentialRef, encryptedRecordJson, now) {
      upsertSecretStmt.run({ ref: credentialRef, rec: encryptedRecordJson, now });
    },

    async getEncryptedSecret(credentialRef) {
      const row = getSecretStmt.get(credentialRef) as { encrypted_record: string } | undefined;
      return row?.encrypted_record ?? null;
    },

    async compareAndSwapEncryptedSecret(credentialRef, expectedRecordJson, nextRecordJson, now) {
      const r = casSecretStmt.run({ ref: credentialRef, expected: expectedRecordJson, next: nextRecordJson, now });
      return r.changes === 1;
    },

    async deleteSecret(credentialRef) {
      deleteSecretStmt.run(credentialRef);
    },

    async listSecretRefs() {
      const rows = listSecretRefsStmt.all() as Array<{ credential_ref: string }>;
      return rows.map((r) => r.credential_ref);
    },

    async upsertTenantSecret(tenantId, credentialRef, encryptedRecordJson, now, expiresAt) {
      upsertTenantSecretStmt.run({
        tenant: tenantId, ref: credentialRef, rec: encryptedRecordJson, now, expiresAt: expiresAt ?? null,
      });
    },

    async getTenantSecret(tenantId, credentialRef) {
      const row = getTenantSecretStmt.get(tenantId, credentialRef, new Date().toISOString()) as
        | { encrypted_record: string }
        | undefined;
      return row?.encrypted_record ?? null;
    },

    async getTenantSecretWithExpiry(tenantId, credentialRef) {
      const row = getTenantSecretStmt.get(tenantId, credentialRef, new Date().toISOString()) as
        | { encrypted_record: string; expires_at: string | null }
        | undefined;
      return row ? { encryptedRecord: row.encrypted_record, expiresAt: row.expires_at ?? null } : null;
    },

    async purgeExpiredTenantSecrets(nowIso, limit) {
      return Number(purgeExpiredTenantSecretsStmt.run(nowIso, limit).changes ?? 0);
    },

    async deleteTenantSecret(tenantId, credentialRef) {
      deleteTenantSecretStmt.run(tenantId, credentialRef);
    },

    async listTenantSecretRefs(tenantId) {
      const rows = listTenantSecretRefsStmt.all(tenantId, new Date().toISOString()) as Array<{ credential_ref: string }>;
      return rows.map((r) => r.credential_ref);
    },

    async deleteAllTenantSecrets(tenantId) {
      const res = deleteAllTenantSecretsStmt.run(tenantId);
      return Number(res.changes ?? 0);
    },

    async deleteRun(runId) {
      // Single-run cascade — mirrors deleteAllTenantData's explicit delete
      // order (no FK constraints in this schema). Atomic via transaction.
      // Grade-data G3 (2026-07-09): the per-run kv rows (variable bag /
      // channel state / agent stamp write-throughs) were ORPHANED by every
      // run delete — the runtime modules' clear* helpers had no production
      // callers. The cascade now owns them (key = '<prefix><runId>').
      const txn = db.transaction((rid: string) => {
        // ADR 1222 D1 — every child from the one list (SQL tables and the
        // run-keyed kv rows, the ADR 0889 tool-boundary capture included).
        const owner = db.prepare(`SELECT tenant_id FROM runs WHERE run_id = ?`).get(rid) as { tenant_id: string } | undefined;
        // Parity with Postgres (ADR 1222 D1, verification 2026-12-14): a run that is not there deletes nothing.
        if (!owner) return false;
        deleteRunChildren([{ runId: rid, tenantId: owner.tenant_id ?? null }]);
        // ADR 1124 D1 — a deleted run appends no event, so retire its requests here.
        if (owner.tenant_id) stampDeletedRunRequests(db, owner.tenant_id, rid);
        const rr = db.prepare(`DELETE FROM runs WHERE run_id = ?`).run(rid);
        return Number(rr.changes ?? 0) > 0;
      });
      return txn(runId);
    },

    async insertAnnotation(record) {
      guardedChildWrite('annotations', record.runId, () => db.prepare(
        `INSERT INTO annotations (annotation_id, run_id, tenant_id, payload, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(record.annotationId, record.runId, record.tenantId, JSON.stringify(record.payload), record.createdAt));
    },

    async listAnnotations(runId) {
      const rows = db
        .prepare(`SELECT annotation_id, run_id, tenant_id, payload, created_at FROM annotations WHERE run_id = ? ORDER BY created_at ASC`)
        .all(runId) as Array<{ annotation_id: string; run_id: string; tenant_id: string; payload: string; created_at: string }>;
      return rows.map((r) => ({
        annotationId: r.annotation_id,
        runId: r.run_id,
        tenantId: r.tenant_id,
        payload: JSON.parse(r.payload) as unknown,
        createdAt: r.created_at,
      }));
    },

    async pruneTerminalRuns(cutoffIso, limit, opts) {
      // ADR 0287 — whole-run retention (mirrors postgres/index.ts). The terminal
      // set is the SDK's wire constant — placeholders built from it, no drift.
      // ADR 1172 correction — held tenants, pinned runs and live forks' sources
      // are kept by the shared selection (`prunableRunWhere`).
      const held = JSON.stringify([...(opts?.heldTenantIds ?? [])]);
      const txn = db.transaction((cut: string, lim: number) => {
        const picked = db.prepare(
          `SELECT r.run_id FROM runs r ${prunableRunWhere()} ORDER BY r.updated_at ASC LIMIT ?`,
        ).all(...prunableRunParams(cut, held), lim) as Array<{ run_id: string }>;
        if (picked.length === 0) return { runs: 0, childRows: 0 };
        let childRows = 0;
        let runs = 0;
        for (const { run_id } of picked) {
          // ADR 1222 D1 — every child from the one list, SQL and kv (artifacts,
          // clarification checkpoints, the tool-boundary capture included).
          const owner = db.prepare(`SELECT tenant_id FROM runs WHERE run_id = ?`).get(run_id) as { tenant_id: string } | undefined;
          const removed = deleteRunChildren([{ runId: run_id, tenantId: owner?.tenant_id ?? null }]);
          childRows += Object.values(removed).reduce((a, b) => a + b, 0);
          if (owner?.tenant_id) stampDeletedRunRequests(db, owner.tenant_id, run_id); // ADR 1124 D1
          runs += Number(db.prepare(`DELETE FROM runs WHERE run_id = ?`).run(run_id).changes ?? 0);
        }
        return { runs, childRows };
      });
      return txn(cutoffIso, limit);
    },

    async walkRunChildRuns(table, afterRunId, limit) {
      if (!isRunChildTable(table)) throw new Error(`walkRunChildRuns: not a run-child table: ${String(table).slice(0, 60)}`);
      const n = Math.max(1, Math.min(Math.floor(limit), 10_000));
      const rows = db.prepare(walkRunChildRunsSql(table, '?', '?')).all(afterRunId, n) as Array<{ run_id: string; live: number }>;
      return rows.map((r) => ({ runId: r.run_id, live: Number(r.live) === 1 }));
    },

    async cleanRunChildOrphans(table, runIds, opts) {
      if (!isRunChildTable(table)) throw new Error(`cleanRunChildOrphans: not a run-child table: ${String(table).slice(0, 60)}`);
      if (runIds.length === 0) return { rows: 0, held: 0 };
      if (runIds.length > RUN_CHILD_CLEAN_MAX_IDS) throw new Error(`cleanRunChildOrphans: at most ${RUN_CHILD_CLEAN_MAX_IDS} run ids`);
      const holds = opts.heldTenants.length > 0;
      const may = !holds ? '1' : `(${table}.tenant_id IS NOT NULL AND ${table}.tenant_id NOT IN (SELECT value FROM json_each(@held)))`;
      const gone = `${table}.run_id IN (SELECT value FROM json_each(@ids)) AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.run_id = ${table}.run_id)`;
      const params: Record<string, string> = holds ? { ids: JSON.stringify(runIds), held: JSON.stringify(opts.heldTenants) } : { ids: JSON.stringify(runIds) };
      return db.transaction(() => {
        const c = db.prepare(`SELECT COALESCE(SUM(CASE WHEN ${may} THEN 1 ELSE 0 END), 0) AS rows, COALESCE(SUM(CASE WHEN ${may} THEN 0 ELSE 1 END), 0) AS held FROM ${table} WHERE ${gone}`).get(params) as { rows: number; held: number };
        let n = Number(c.rows);
        if (!opts.dryRun && n > 0) n = Number(db.prepare(`DELETE FROM ${table} WHERE ${gone} AND ${may}`).run(params).changes ?? 0);
        return { rows: n, held: Number(c.held) };
      })();
    },

    async pruneWebhookDeliveries(cutoffMs) {
      const r = db.prepare(`DELETE FROM webhook_deliveries WHERE status IN ('delivered','dead') AND updated_at < ?`).run(cutoffMs);
      return Number(r.changes ?? 0);
    },

    async countPrunableEngineRows(cutoffIso, cutoffMs, opts) {
      // The same predicates as the two prunes above, counted.
      const runs = db.prepare(`SELECT COUNT(*) AS n FROM runs r ${prunableRunWhere()}`)
        .get(...prunableRunParams(cutoffIso, JSON.stringify([...(opts?.heldTenantIds ?? [])]))) as { n: number };
      const deliveries = db.prepare(`SELECT COUNT(*) AS n FROM webhook_deliveries WHERE status IN ('delivered','dead') AND updated_at < ?`)
        .get(cutoffMs) as { n: number };
      return { terminalRuns: Number(runs.n), webhookDeliveries: Number(deliveries.n) };
    },

    async countTenantData(tenantId) {
      const out: Record<string, number> = {};
      const count = (table: string, sql: string): void => {
        const { n } = db.prepare(sql).get(tenantId) as { n: number };
        if (Number(n) > 0) out[table] = Number(n);
      };
      // Table names come from the sqlite catalog or a constant (trusted), quoted defensively.
      for (const t of tenantScopedTables(db)) count(t, `SELECT COUNT(*) AS n FROM "${t.replace(/"/g, '""')}" WHERE tenant_id = ?`);
      for (const [t, key, parent] of TENANT_COUNT_CHILDREN) count(t, `SELECT COUNT(*) AS n FROM ${t} WHERE ${key} IN (SELECT ${key} FROM ${parent} WHERE tenant_id = ?)`);
      return { rows: out, unread: [] };
    },

    async deleteAllTenantData(tenantId) {
      // ADR 0284 — introspection-complete teardown, the delete twin of
      // `reassignTenant` (the previous hand-kept 7-table list silently orphaned
      // chat, user_agents, webhooks, messaging, and the usage meters). `audit_log`
      // is exempt from introspection (ADR 1165 `isTenantBulkTable`) — security
      // events persist past deletion BY DESIGN. The run's child tables carry a
      // `tenant_id` too (ADR 1165) but are exempt as well (STO-1: unindexed, a
      // full scan): the run_id-keyed cascade below removes them. Children without `tenant_id`
      // (run-/session-/subscription-keyed) are cascaded explicitly; no FK
      // enforcement is assumed. Mirrors postgres/index.ts.
      const deleteTxn = db.transaction((tid: string) => {
        const runRows = db.prepare(`SELECT run_id FROM runs WHERE tenant_id = ?`).all(tid) as Array<{ run_id: string }>;
        const runIds = runRows.map((r) => r.run_id);
        let events = 0;
        let interrupts = 0;
        let otherRows = 0;
        {
          // ADR 1222 D1 — every child from the one list (mirrors postgres).
          // NOTE: `idempotency` (the L1 HTTP response cache) is key-only BY DESIGN
          // on BOTH backends — no run/tenant linkage to cascade on; rows age out
          // via `pruneIdempotencyByPrefix` retention.
          const removed = deleteRunChildren(runIds.map((runId) => ({ runId, tenantId: tid })), { tenantWide: tid });
          events += removed.events;
          interrupts += removed.interrupts;
          otherRows += Object.entries(removed).reduce((a, [t, n]) => (t === 'events' || t === 'interrupts' ? a : a + n), 0);
        }
        const sessionRows = db.prepare(`SELECT session_id FROM chat_sessions WHERE tenant_id = ?`).all(tid) as Array<{ session_id: string }>;
        for (const s of sessionRows) {
          const mr = db.prepare(`DELETE FROM chat_messages WHERE session_id = ?`).run(s.session_id);
          otherRows += Number(mr.changes ?? 0);
        }
        const hookRows = db.prepare(`SELECT subscription_id FROM webhooks WHERE tenant_id = ?`).all(tid) as Array<{ subscription_id: string }>;
        for (const h of hookRows) {
          const dr = db.prepare(`DELETE FROM webhook_deliveries WHERE subscription_id = ?`).run(h.subscription_id);
          otherRows += Number(dr.changes ?? 0);
        }
        // ADR 1185 ISO-9 — a relay device's egress queue leaves with the device,
        // keyed by relay_id, before the introspected delete removes the devices
        // (mirrors postgres).
        const relayRows = db.prepare(`SELECT relay_id FROM relay_devices WHERE tenant_id = ?`).all(tid) as Array<{ relay_id: string }>;
        for (const d of relayRows) {
          otherRows += Number(db.prepare(`DELETE FROM relay_outbound WHERE relay_id = ?`).run(d.relay_id).changes ?? 0);
        }
        const named: Record<string, number> = {};
        for (const t of tenantScopedTables(db)) {
          // `t` comes from the sqlite catalog (trusted), quoted defensively.
          const r = db.prepare(`DELETE FROM "${t.replace(/"/g, '""')}" WHERE tenant_id = ?`).run(tid);
          named[t] = Number(r.changes ?? 0);
        }
        // GEN-1c: introspection skips run_budget (a PARENT_TENANT_TABLES member: its
        // tenant_id is unindexed and NULL on rows older than ADR 1185 ISO-9), so
        // delete the tenant's buckets by the encoded-tenant predicate. Counts into otherRows.
        for (const { bucket } of db.prepare(`SELECT bucket FROM run_budget`).all() as Array<{ bucket: string }>) {
          if (!runBudgetBucketBelongsTo(bucket, tid)) continue;
          otherRows += Number(db.prepare(`DELETE FROM run_budget WHERE bucket = ?`).run(bucket).changes ?? 0);
        }
        const take = (t: string): number => {
          const n = named[t] ?? 0;
          delete named[t];
          return n;
        };
        return {
          runs: take('runs'),
          events,
          interrupts,
          workflows: take('workflows'),
          secrets: take('byok_tenant_secrets') + take('byok_secrets'),
          notifications: take('notifications'),
          pushSubscriptions: take('push_subscriptions'),
          otherRows: otherRows + Object.values(named).reduce((a, b) => a + b, 0),
          tablesCovered: tenantScopedTables(db).length,
        };
      });
      return deleteTxn(tenantId);
    },

    async reassignTenant(fromTenant, toTenant, opts) {
      // ADR 0003 Phase 4c — adopt-migration. Re-key the ENTIRE source tenant's
      // content into the destination in ONE transaction (atomic; a partial
      // failure rolls back, never splitting data across two tenants). Idempotent:
      // a re-run finds nothing under `from`. Two layers:
      //  (1) every SQL table with a `tenant_id` column — discovered by schema
      //      INTROSPECTION, not a hand-kept list, so a future tenant table is
      //      covered automatically (no silent orphan). Cascade children keyed by
      //      run_id/session_id (events, interrupts, chat_messages, run_budget…)
      //      follow their parent row and need no re-key.
      //  (2) host-ext KV content rows — a read-modify-write of any row whose JSON
      //      carries `tenantId`/`orgId === from`. EXCLUDES the access-control
      //      scaffolding (the personal-workspace org `orgId == tenant` and the
      //      deterministic owner member `mbr-<hash(tenant,subject)>`), whose KEYS
      //      encode the tenant — the destination re-seeds canonical scaffolding
      //      via ensurePersonalWorkspace, so migrating them would collide.
      const tables = tenantScopedTables(db);
      const uniqueKeys = tenantUniqueKeys(db);
      const reassignTxn = db.transaction((from: string, to: string) => {
        const counts: Record<string, number> = {};
        const foldCollisions: Record<string, number> = {};
        let analyticsOutboxReopened = 0;
        // ADR 1165 STO-1 — the runs this fold moves, for the run-child re-stamp
        // below (read inside the transaction, so it is exactly the set UPDATEd).
        const movedRunIds = (db.prepare(`SELECT run_id FROM runs WHERE tenant_id = ?`).all(from) as Array<{ run_id: string }>)
          .map((r) => r.run_id);
        // TK-W3-1 — likewise the sessions and relay devices it moves, for the
        // parent-tenant re-stamp (never every destination session's messages).
        const movedSessionIds = (db.prepare(`SELECT session_id FROM chat_sessions WHERE tenant_id = ?`).all(from) as Array<{ session_id: string }>)
          .map((r) => r.session_id);
        const movedRelayIds = (db.prepare(`SELECT relay_id FROM relay_devices WHERE tenant_id = ?`).all(from) as Array<{ relay_id: string }>)
          .map((r) => r.relay_id);
        for (const t of tables) {
          // ADR 1175 — resolve unique-key collisions first (see the Postgres twin).
          const qt = quoteIdent(t);
          // ADR 1203 D5 (2026-12-01 correction) — a typed table answers a
          // collision by its DECLARED policy (see the Postgres twin).
          const typedFold = typedTableFoldPolicy(t);
          if (typedFold !== undefined) {
            const plan = planFoldCollisions('sqlite', t, from, to, typedFold === 'refuse' ? 'count' : 'delete');
            if (typedFold === 'refuse') {
              const n = Number((db.prepare(plan.sql).get(...plan.params) as { n: number }).n);
              if (n > 0) throw foldConflictError(t, n);
            } else {
              const n = Number(db.prepare(plan.sql).run(...plan.params).changes ?? 0);
              if (n > 0) foldCollisions[t] = (foldCollisions[t] ?? 0) + n;
            }
          }
          for (const others of typedFold !== undefined ? [] : uniqueKeys.get(t) ?? []) {
            const match = others.length ? others.map((col) => `d.${quoteIdent(col)} IS ${qt}.${quoteIdent(col)}`).join(' AND ') : '1';
            const sum = TENANT_FOLD_SUM_COLUMNS[t];
            if (sum) {
              const sets = sum.map((col) => `${quoteIdent(col)} = ${quoteIdent(col)} + (SELECT d.${quoteIdent(col)} FROM ${qt} AS d WHERE d.tenant_id = ? AND ${match})`).join(', ');
              db.prepare(`UPDATE ${qt} SET ${sets} WHERE tenant_id = ? AND EXISTS (SELECT 1 FROM ${qt} AS d WHERE d.tenant_id = ? AND ${match})`)
                .run(...sum.map(() => from), to, from);
            }
            const dropped = db.prepare(`DELETE FROM ${qt} WHERE tenant_id = ? AND EXISTS (SELECT 1 FROM ${qt} AS d WHERE d.tenant_id = ? AND ${match})`).run(from, to);
            const n = Number(dropped.changes ?? 0);
            if (n > 0) foldCollisions[t] = (foldCollisions[t] ?? 0) + n;
          }
          // ADR 1192 PQ-N3 (mirrors postgres) — reopen in the fold transaction, then re-key.
          if (t === 'analytics_event_outbox' && opts?.reopenAnalyticsOutbox) {
            analyticsOutboxReopened = Number(reopenOutboxForTenantStmt.run({ tenantId: from, floor: ANALYTICS_DEAD_LETTER_FLOOR }).changes ?? 0);
          }
          const r = db.prepare(`UPDATE "${t}" SET tenant_id = ? WHERE tenant_id = ?`).run(to, from);
          counts[t] = Number(r.changes ?? 0);
        }
        // GEN-1c: introspection skips run_budget (PARENT_TENANT_TABLES; its tenant_id
        // is NULL on rows older than ADR 1185 ISO-9) — move
        // the tenant's buckets by rewriting the encoded-tenant segment; keep the
        // TARGET on a same-window collision (its own budget wins). Counts into `tables`.
        const budgetMoveIns = db.prepare(`INSERT OR IGNORE INTO run_budget (bucket, window_start, count, tenant_id) VALUES (?, ?, ?, ?)`);
        const budgetMoveDel = db.prepare(`DELETE FROM run_budget WHERE bucket = ?`);
        let runBudgetMoved = 0;
        // Bounded to buckets that contain `from` (tenantFoldNeedles).
        const [fromNeedle, fromJsonNeedle] = tenantFoldNeedles(from);
        for (const r of db.prepare(`SELECT bucket, window_start, count FROM run_budget WHERE instr(bucket, ?) > 0`).all(fromNeedle) as Array<{ bucket: string; window_start: number; count: number }>) {
          const nb = rekeyTenantSegment(r.bucket, from, to);
          if (nb === r.bucket) continue;
          budgetMoveIns.run(nb, r.window_start, r.count, to);
          budgetMoveDel.run(r.bucket);
          runBudgetMoved++;
        }
        if (runBudgetMoved > 0) counts.run_budget = runBudgetMoved;
        // host-ext KV: content re-key IN PLACE (tenantId/orgId value) + GEN-1b
        // tenant-embedded KEY move (primary PK rows + `hostextidx:` markers),
        // excluding access-control scaffolding in BOTH keyspaces (re-seeded at the
        // destination, never moved). `planHostExtRekey` decides each action purely
        // (see ../tenantMigration.ts) so both adapters stay in lockstep.
        const now = new Date().toISOString();
        const rows = db
          .prepare(
            `SELECT k, v, ns, tenant_id, expires_at FROM host_ext_kv
             WHERE k NOT LIKE 'hostext:access-orgs:%'    AND k NOT LIKE 'hostext:access-members:%'
               AND k NOT LIKE 'hostextidx:access-orgs:%' AND k NOT LIKE 'hostextidx:access-members:%'
               AND (instr(k, ?) > 0 OR instr(v, ?) > 0)`,
          )
          .all(fromNeedle, fromJsonNeedle) as Array<{ k: string; v: string; ns: string | null; tenant_id: string | null; expires_at: string | null }>;
        // ADR 1180 P2 — mirrors postgres: a `tenant_id` stamp of `from` follows the
        // fold to `to`; `ns`/`expires_at` carry over on a move; `version` bumps.
        // KV-2 (grade-data): the stamp is computed in SQL from the row as it is at
        // write time, never written back from the read above (which could put NULL
        // over a stamp the backfill set in between).
        const upd = db.prepare(
          `UPDATE host_ext_kv SET v = ?, updated_at = ?,
             tenant_id = CASE WHEN tenant_id = ? THEN ? ELSE tenant_id END,
             version = version + 1
           WHERE k = ?`,
        );
        const insIfAbsent = db.prepare(
          `INSERT OR IGNORE INTO host_ext_kv (k, v, updated_at, ns, tenant_id, expires_at, version)
           SELECT ?, ?, ?, ns, CASE WHEN tenant_id = ? THEN ? ELSE tenant_id END, expires_at, 1
             FROM host_ext_kv WHERE k = ?`,
        );
        const del = db.prepare(`DELETE FROM host_ext_kv WHERE k = ?`);
        let hostExt = 0;
        let hostExtKeysRekeyed = 0;
        let hostExtKeysDeduped = 0;
        for (const row of rows) {
          const action = planHostExtRekey(row.k, row.v, from, to);
          if (action.kind === 'none') continue;
          if (action.kind === 'value') { upd.run(action.v, now, from, to, row.k); hostExt++; continue; }
          // move: keep the destination row on collision (fold dedup), drop the source either way.
          const inserted = Number(insIfAbsent.run(action.k, action.v, now, from, to, row.k).changes ?? 0) > 0;
          del.run(row.k);
          if (inserted) hostExtKeysRekeyed++; else hostExtKeysDeduped++;
        }

        // ADR 1165 STO-1/STO-2 — LAST, after `runs` moved: re-stamp the moved
        // runs' children BY run_id (their leading index column), never by the
        // unindexed `tenant_id`. Mirrors postgres `restampRunChildrenPg`.
        for (const table of RUN_CHILD_TENANT_TABLES) {
          // `table` is a compile-time constant from RUN_CHILD_TENANT_TABLES.
          const restamp = db.prepare(`UPDATE ${table} SET tenant_id = ? WHERE run_id = ? AND tenant_id IS NOT ?`);
          let n = 0;
          for (const rid of movedRunIds) n += Number(restamp.run(to, rid, to).changes ?? 0);
          counts[table] = n;
        }
        // ADR 1185 ISO-9 — the parent-tenant tables, from their parents (all moved
        // by now). Mirrors postgres `restampParentTenantTablesPg`.
        // TK-W3-1 — through the parents this fold moved, by their leading index.
        const restampMessages = db.prepare(`UPDATE chat_messages SET tenant_id = ? WHERE session_id = ? AND tenant_id IS NOT ?`);
        let messages = 0;
        for (const sid of movedSessionIds) messages += Number(restampMessages.run(to, sid, to).changes ?? 0);
        counts.chat_messages = messages;
        const restampEgress = db.prepare(`UPDATE relay_outbound SET tenant_id = ? WHERE relay_id = ? AND tenant_id IS NOT ?`);
        let egress = 0;
        for (const rid of movedRelayIds) egress += Number(restampEgress.run(to, rid, to).changes ?? 0);
        counts.relay_outbound = egress;
        const restampEscape = db.prepare(`UPDATE effect_escape_ledger SET tenant_id = ? WHERE run_id = ? AND tenant_id IS NOT ?`);
        let escapes = 0;
        for (const rid of movedRunIds) escapes += Number(restampEscape.run(to, rid, to).changes ?? 0);
        counts.effect_escape_ledger = escapes;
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
      });
      return reassignTxn(fromTenant, toTenant);
    },

    async incrementManagedUsage(tenantId, providerId, dateUtc, inputTokens, outputTokens) {
      incrManagedUsageStmt.run({
        tenant: tenantId,
        date: dateUtc,
        provider: providerId,
        inTok: inputTokens,
        outTok: outputTokens,
      });
    },

    async deleteManagedUsageForTenant(tenantId: string, alsoLike?: UsageLikeMatcher) {
      // ADR 0693 §4 — subject erasure. Prepared inline rather than hoisted: it
      // runs on a DSAR, not a hot path, and a statement cached for a delete that
      // fires once per erasure buys nothing.
      // `alsoLike` additionally reaches the per-subject buckets this TENANT
      // owns (ADR 0697 follow-up). The pattern is composed and escaped by the
      // caller; sqlite needs the ESCAPE clause spelled out exactly as postgres
      // does, or a `_` in a tenant id silently matches any character.
      const info = alsoLike
        ? db.prepare('DELETE FROM managed_provider_usage WHERE tenant_id = ? OR tenant_id LIKE ? ESCAPE ?')
          .run(tenantId, alsoLike.pattern, alsoLike.escape)
        : db.prepare('DELETE FROM managed_provider_usage WHERE tenant_id = ?').run(tenantId);
      return info.changes ?? 0;
    },

    async sumManagedUsageForTenant(tenantId, providerId, dateUtc, alsoLike) {
      // ADR 0821 D2 — prepared inline: only reached while the operator's tenant
      // ceiling is configured, and only for multi-principal tenants.
      const row = db.prepare(
        `SELECT COALESCE(SUM(input_tokens), 0) AS i, COALESCE(SUM(output_tokens), 0) AS o
           FROM managed_provider_usage
          WHERE date = ? AND provider_id = ? AND (tenant_id = ? OR tenant_id LIKE ? ESCAPE ?)`,
      ).get(dateUtc, providerId, tenantId, alsoLike.pattern, alsoLike.escape) as { i: number; o: number } | undefined;
      return { inputTokens: Number(row?.i ?? 0), outputTokens: Number(row?.o ?? 0) };
    },

    async getManagedUsage(tenantId, providerId, dateUtc) {
      const row = getManagedUsageStmt.get(tenantId, dateUtc, providerId) as
        | { input_tokens: number; output_tokens: number }
        | undefined;
      if (!row) return { inputTokens: 0, outputTokens: 0 };
      return { inputTokens: row.input_tokens, outputTokens: row.output_tokens };
    },

    async deleteMediaUsageForTenant(tenantId: string, alsoLike?: UsageLikeMatcher) {
      // ADR 0693 §4 — subject erasure, media half. Prepared inline: DSAR path,
      // not a hot one.
      // `alsoLike` additionally reaches the per-subject buckets this TENANT
      // owns (ADR 0697 follow-up). The pattern is composed and escaped by the
      // caller; sqlite needs the ESCAPE clause spelled out exactly as postgres
      // does, or a `_` in a tenant id silently matches any character.
      const info = alsoLike
        ? db.prepare('DELETE FROM media_provider_usage WHERE tenant_id = ? OR tenant_id LIKE ? ESCAPE ?')
          .run(tenantId, alsoLike.pattern, alsoLike.escape)
        : db.prepare('DELETE FROM media_provider_usage WHERE tenant_id = ?').run(tenantId);
      return info.changes ?? 0;
    },

    async incrementMediaUsage(tenantId, dateUtc, ttsChars, sttBytes) {
      incrMediaUsageStmt.run({ tenant: tenantId, date: dateUtc, ttsChars, sttBytes });
    },

    async listUsageForBucket(bucket) {
      // ADR 1170 P2 — DSAR export path, not a hot one: prepared inline like the deletes.
      const managed = db.prepare('SELECT provider_id, date, input_tokens, output_tokens FROM managed_provider_usage WHERE tenant_id = ? ORDER BY date, provider_id')
        .all(bucket) as { provider_id: string; date: string; input_tokens: number; output_tokens: number }[];
      const media = db.prepare('SELECT date, tts_chars, stt_bytes FROM media_provider_usage WHERE tenant_id = ? ORDER BY date')
        .all(bucket) as { date: string; tts_chars: number; stt_bytes: number }[];
      return {
        managed: managed.map((r) => ({ providerId: r.provider_id, dateUtc: r.date, inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens) })),
        media: media.map((r) => ({ dateUtc: r.date, ttsChars: Number(r.tts_chars), sttBytes: Number(r.stt_bytes) })),
      };
    },

    async getMediaUsage(tenantId, dateUtc) {
      const row = getMediaUsageStmt.get(tenantId, dateUtc) as
        | { tts_chars: number; stt_bytes: number }
        | undefined;
      if (!row) return { ttsChars: 0, sttBytes: 0 };
      return { ttsChars: row.tts_chars, sttBytes: row.stt_bytes };
    },

    async incrementByokChatUsage(tenantId, providerId, dateUtc, inputTokens, outputTokens) {
      incrByokChatUsageStmt.run({
        tenant: tenantId,
        provider: providerId,
        date: dateUtc,
        inTok: inputTokens,
        outTok: outputTokens,
      });
    },

    async getByokChatUsage(tenantId, providerId, dateUtc) {
      const row = getByokChatUsageStmt.get(tenantId, providerId, dateUtc) as
        | { input_tokens: number; output_tokens: number }
        | undefined;
      if (!row) return { inputTokens: 0, outputTokens: 0 };
      return { inputTokens: row.input_tokens, outputTokens: row.output_tokens };
    },

    // ── chat sessions (Phase 2C.1) ────────────────────────────────────
    async listChatSessions(tenantId, limit) {
      const rows = listChatSessionsStmt.all(tenantId, limit ?? 200) as Array<{
        session_id: string;
        tenant_id: string;
        title: string;
        title_source: string | null;
        created_at: string;
        updated_at: string;
        message_count: number;
      }>;
      return rows.map((r): ChatSessionRecord => ({
        sessionId: r.session_id,
        tenantId: r.tenant_id,
        title: r.title,
        ...(r.title_source ? { titleSource: r.title_source as ChatSessionRecord['titleSource'] } : {}),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        messageCount: r.message_count,
      }));
    },

    async createChatSession(record) {
      createChatSessionStmt.run(
        record.sessionId,
        record.tenantId,
        record.title,
        record.titleSource ?? null,
        record.createdAt,
        record.updatedAt,
        record.messageCount,
      );
    },

    async getChatSession(tenantId, sessionId) {
      const row = getChatSessionStmt.get(tenantId, sessionId) as
        | {
            session_id: string;
            tenant_id: string;
            title: string;
            title_source: string | null;
            created_at: string;
            updated_at: string;
            message_count: number;
          }
        | undefined;
      if (!row) return null;
      return {
        sessionId: row.session_id,
        tenantId: row.tenant_id,
        title: row.title,
        ...(row.title_source ? { titleSource: row.title_source as ChatSessionRecord['titleSource'] } : {}),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        messageCount: row.message_count,
      };
    },

    async updateChatSession(tenantId, sessionId, patch) {
      updateChatSessionStmt.run(
        patch.title ?? null,
        patch.titleSource ?? null,
        patch.updatedAt ?? null,
        patch.messageCount ?? null,
        tenantId,
        sessionId,
      );
    },

    async casChatSessionTitle(tenantId, sessionId, patch, expectTitleSource) {
      const info = casChatSessionTitleStmt.run(
        patch.title,
        patch.titleSource,
        patch.updatedAt,
        tenantId,
        sessionId,
        expectTitleSource,
      );
      return info.changes > 0;
    },

    async claimChatSessionTitleSource(tenantId, sessionId, from, to) {
      return claimChatSessionTitleSourceStmt.run(to, tenantId, sessionId, from).changes > 0;
    },

    async deleteChatSession(tenantId, sessionId) {
      const info = deleteChatSessionStmt.run(tenantId, sessionId);
      return info.changes > 0;
    },

    async countChatSessionMessages(sessionId) {
      const row = countChatMessagesStmt.get(sessionId) as { n: number } | undefined;
      return row?.n ?? 0;
    },
    async searchChatMessages(sessionIds, needles, opts) {
      if (sessionIds.length === 0 || needles.length === 0 || opts.limit <= 0) return [];
      type Row = { message_id: string; session_id: string; role: string; content: string; meta: string | null; author_subject: string | null; created_at: string };
      // ADR 0997 D1 — one `LIKE … ESCAPE '\'` per needle (AND). SQLite's LIKE folds
      // ASCII case only; the caller's re-check is case-insensitive for all scripts.
      const patterns = needles.map((n) => `%${n.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      const likes = patterns.map(() => `AND content LIKE ? ESCAPE '\\'`).join(' ');
      const rows = db.prepare(
        `SELECT message_id, session_id, role, content, meta, author_subject, created_at
         FROM chat_messages
         WHERE session_id IN (SELECT value FROM json_each(?))
           AND content <> '{"deleted":true}'
           ${likes}
         ORDER BY created_at DESC, message_id DESC
         LIMIT ?`,
      ).all(JSON.stringify(sessionIds), ...patterns, opts.limit) as Row[];
      return rows.map((r): ChatMessageRecord => ({
        messageId: r.message_id,
        sessionId: r.session_id,
        role: r.role as ChatMessageRecord['role'],
        content: r.content,
        meta: r.meta,
        authorSubject: r.author_subject,
        createdAt: r.created_at,
      }));
    },
    async listChatSessionMessages(sessionId, opts) {
      type Row = { message_id: string; session_id: string; role: string; content: string; meta: string | null; author_subject: string | null; created_at: string };
      let rows: Row[];
      if (opts?.limit !== undefined) {
        // Bounded page: fetch the most-recent `limit` (optionally before the
        // cursor) DESC, then reverse to ASC so the thread reads top-to-bottom.
        rows = (opts.before
          ? listChatMessagesBeforeStmt.all(sessionId, opts.before.createdAt, opts.before.messageId, opts.limit)
          : listChatMessagesRecentStmt.all(sessionId, opts.limit)) as Row[];
        rows.reverse();
      } else {
        rows = listChatMessagesStmt.all(sessionId) as Row[];
      }
      return rows.map((r): ChatMessageRecord => ({
        messageId: r.message_id,
        sessionId: r.session_id,
        role: r.role as ChatMessageRecord['role'],
        content: r.content,
        meta: r.meta,
        authorSubject: r.author_subject,
        createdAt: r.created_at,
      }));
    },

    async appendChatMessage(record) {
      // Atomic: insert the message AND bump the parent session's
      // message_count + updated_at in one transaction. The previous
      // pattern (route reads session.messageCount, route increments,
      // route writes back) lost increments under concurrent appends.
      // better-sqlite3 transactions are synchronous — wrap into the
      // async signature with a thin Promise resolve.
      // The stamp is made monotonic per session first, so same-millisecond
      // appends list in append order rather than random-UUID order.
      db.transaction(() => {
        const { head } = chatMessageHeadStmt.get(record.sessionId) as { head: string | null };
        const createdAt = nextChatMessageCreatedAt(record.createdAt, head);
        appendChatMessageStmt.run(
          record.messageId,
          record.sessionId,
          record.role,
          record.content,
          record.meta,
          record.authorSubject,
          createdAt,
          record.sessionId,
        );
        bumpChatSessionStmt.run(createdAt, record.sessionId);
      })();
    },

    async updateChatMessageContent(sessionId, messageId, content, meta) {
      const info = updateChatMessageStmt.run(content, meta ?? null, sessionId, messageId);
      return info.changes > 0;
    },

    async redactChatMessagesByAuthor(tenantId, authorRefs, replacementAuthor, at) {
      if (authorRefs.length === 0) return 0;
      const marks = authorRefs.map(() => '?').join(', ');
      const meta = JSON.stringify({ deletedAt: at, erased: true });
      return db.transaction(() => {
        const sessions = (db.prepare(`
          SELECT DISTINCT m.session_id AS session_id FROM chat_messages m
            JOIN chat_sessions s ON s.session_id = m.session_id
           WHERE s.tenant_id = ? AND m.author_subject IN (${marks})
        `).all(tenantId, ...authorRefs) as Array<{ session_id: string }>).map((r) => r.session_id);
        if (sessions.length === 0) return 0;
        const info = db.prepare(`
          UPDATE chat_messages SET content = '{"deleted":true}', meta = ?, author_subject = ?
           WHERE author_subject IN (${marks})
             AND session_id IN (SELECT session_id FROM chat_sessions WHERE tenant_id = ?)
        `).run(meta, replacementAuthor, ...authorRefs, tenantId);
        const bump = db.prepare('UPDATE chat_sessions SET updated_at = ? WHERE tenant_id = ? AND session_id = ?');
        for (const sid of sessions) bump.run(at, tenantId, sid);
        return info.changes;
      })();
    },

    // ADR 1170 P2 — the read mirror of the redact above (same tenant join, same IN).
    async listChatMessagesByAuthor(tenantId, authorRefs, limit = 10_001) {
      if (!tenantId || authorRefs.length === 0) return [];
      const marks = authorRefs.map(() => '?').join(', ');
      const rows = db.prepare(`
        SELECT m.message_id, m.session_id, m.role, m.content, m.meta, m.author_subject, m.created_at
          FROM chat_messages m
          JOIN chat_sessions s ON s.session_id = m.session_id
         WHERE s.tenant_id = ? AND m.author_subject IN (${marks})
         ORDER BY m.created_at ASC, m.message_id ASC LIMIT ?
      `).all(tenantId, ...authorRefs, limit) as Array<{ message_id: string; session_id: string; role: string; content: string; meta: string | null; author_subject: string | null; created_at: string }>;
      return rows.map((row) => ({
        messageId: row.message_id, sessionId: row.session_id,
        role: row.role as 'user' | 'assistant' | 'system' | 'workflow_run',
        content: row.content, meta: row.meta, authorSubject: row.author_subject, createdAt: row.created_at,
      }));
    },

    async getChatMessage(sessionId, messageId) {
      const row = getChatMessageStmt.get(sessionId, messageId) as
        | { message_id: string; session_id: string; role: string; content: string; meta: string | null; author_subject: string | null; created_at: string }
        | undefined;
      if (!row) return undefined;
      return {
        messageId: row.message_id, sessionId: row.session_id,
        role: row.role as 'user' | 'assistant' | 'system' | 'workflow_run',
        content: row.content, meta: row.meta, authorSubject: row.author_subject, createdAt: row.created_at,
      };
    },
    async getChatMessageAuthor(sessionId, messageId) {
      const row = getChatMessageAuthorStmt.get(sessionId, messageId) as { author_subject: string | null } | undefined;
      return row ? { authorSubject: row.author_subject } : undefined;
    },

    async insertNotification(record) {
      db.prepare(
        `INSERT INTO notifications (
          notification_id, tenant_id, recipient_user_id, recipient_role, type, priority, status,
          title, message, run_id, workflow_id, node_id,
          interrupt_id, action_url, metadata,
          created_at, read_at, archived_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        record.notificationId, record.tenantId, record.recipientUserId ?? null, record.recipientRole ?? null,
        record.type, record.priority, record.status,
        record.title, record.message,
        record.runId ?? null, record.workflowId ?? null, record.nodeId ?? null,
        record.interruptId ?? null, record.actionUrl ?? null,
        record.metadata ? JSON.stringify(record.metadata) : null,
        record.createdAt, record.readAt ?? null, record.archivedAt ?? null,
      );
    },

    async listNotifications({ tenantId, recipientUserId, recipientRoles, status, includeArchived, ascending, limit = 100 }) {
      const wantStatuses: readonly string[] | null = status
        ? (Array.isArray(status) ? status : [status as string])
        : null;
      const conditions: string[] = ['tenant_id = ?'];
      const params: unknown[] = [tenantId];
      // ADR 0050 — when a recipient is given, return that user's addressed rows,
      // the tenant's TRUE broadcasts (recipient_user_id IS NULL AND recipient_role
      // IS NULL), and role-addressed rows whose role the caller holds (Phase 3).
      // A role row is NEVER a plain broadcast → default-deny when roles is empty.
      // Omitting recipientUserId returns every tenant row (admin / pre-0050 callers).
      if (recipientUserId) {
        const roles = recipientRoles ?? [];
        let clause = '(recipient_user_id = ? OR (recipient_user_id IS NULL AND (recipient_role IS NULL';
        params.push(recipientUserId);
        if (roles.length > 0) {
          clause += ` OR recipient_role IN (${roles.map(() => '?').join(', ')})`;
          for (const r of roles) params.push(r);
        }
        clause += ')))';
        conditions.push(clause);
      }
      if (wantStatuses && wantStatuses.length > 0) {
        conditions.push(`status IN (${wantStatuses.map(() => '?').join(', ')})`);
        for (const s of wantStatuses) params.push(s);
      } else if (!includeArchived) {
        conditions.push(`status <> 'archived'`);
      }
      params.push(limit);
      const order = ascending ? 'ASC' : 'DESC';
      const rows = db.prepare(
        `SELECT * FROM notifications WHERE ${conditions.join(' AND ')}
          ORDER BY created_at ${order} LIMIT ?`,
      ).all(...params) as Array<Record<string, unknown>>;
      return rows.map(rowToNotificationSqlite);
    },

    async getNotification(notificationId) {
      const row = db.prepare(
        `SELECT * FROM notifications WHERE notification_id = ?`,
      ).get(notificationId) as Record<string, unknown> | undefined;
      return row ? rowToNotificationSqlite(row) : null;
    },

    async updateNotificationStatus(notificationId, status, now) {
      // Mirror the Postgres semantics: read_at / archived_at are set
      // once at first transition and preserved afterward (COALESCE).
      const readAt = status === 'read' ? now : null;
      const archivedAt = status === 'archived' ? now : null;
      db.prepare(
        `UPDATE notifications
            SET status = ?,
                read_at = CASE WHEN ? IS NOT NULL THEN COALESCE(read_at, ?) ELSE read_at END,
                archived_at = CASE WHEN ? IS NOT NULL THEN COALESCE(archived_at, ?) ELSE archived_at END
          WHERE notification_id = ?`,
      ).run(status, readAt, readAt, archivedAt, archivedAt, notificationId);
      const row = db.prepare(
        `SELECT * FROM notifications WHERE notification_id = ?`,
      ).get(notificationId) as Record<string, unknown> | undefined;
      return row ? rowToNotificationSqlite(row) : null;
    },

    async resolveRequestNotifications({ tenantId, runId, interruptId, resolution }) {
      // ADR 1114 (#5868) — mirrors postgres; SET expressions read the old row.
      const res = db.prepare(
        `UPDATE notifications
            SET metadata = json_set(COALESCE(metadata, '{}'), '$.resolution', json(?)),
                read_at = CASE WHEN status = 'unread' THEN COALESCE(read_at, ?) ELSE read_at END,
                status = CASE WHEN status = 'unread' THEN 'read' ELSE status END
          WHERE tenant_id = ? AND run_id = ? AND interrupt_id IS NOT NULL
            AND (? IS NULL OR interrupt_id = ?)
            AND status <> 'archived'
            AND json_extract(COALESCE(metadata, '{}'), '$.resolution') IS NULL`,
      ).run(JSON.stringify(resolution), resolution.at, tenantId, runId, interruptId ?? null, interruptId ?? null);
      return res.changes;
    },

    async listUnstampedRequestRows({ after, limit }) {
      // ADR 1124 D2 — mirrors postgres: keyset on (tenant_id, run_id, notification_id).
      const rows = db.prepare(
        `SELECT notification_id, tenant_id, run_id, interrupt_id FROM notifications
          WHERE interrupt_id IS NOT NULL AND run_id IS NOT NULL
            AND status <> 'archived'
            AND json_extract(COALESCE(metadata, '{}'), '$.resolution') IS NULL
            AND (tenant_id, run_id, notification_id) > (?, ?, ?)
          ORDER BY tenant_id, run_id, notification_id
          LIMIT ?`,
      ).all(after?.tenantId ?? '', after?.runId ?? '', after?.notificationId ?? '', limit) as Array<{ notification_id: string; tenant_id: string; run_id: string; interrupt_id: string }>;
      return rows.map((r) => ({ notificationId: r.notification_id, tenantId: r.tenant_id, runId: r.run_id, interruptId: r.interrupt_id }));
    },

    async resolveRequestNotificationsOfKind(kind, resolution) {
      // #5922 — mirrors postgres.
      const res = db.prepare(
        `UPDATE notifications
            SET metadata = json_set(COALESCE(metadata, '{}'), '$.resolution', json(?)),
                read_at = CASE WHEN status = 'unread' THEN COALESCE(read_at, ?) ELSE read_at END,
                status = CASE WHEN status = 'unread' THEN 'read' ELSE status END
          WHERE interrupt_id IS NOT NULL
            AND json_extract(COALESCE(metadata, '{}'), '$.kind') = ?
            AND status <> 'archived'
            AND json_extract(COALESCE(metadata, '{}'), '$.resolution') IS NULL`,
      ).run(JSON.stringify(resolution), resolution.at, kind);
      return res.changes;
    },

    async markAllNotificationsRead(tenantId, now, recipientUserId, recipientRoles) {
      // ADR 0050 — when scoped to a recipient, clear only the rows that user can
      // see (their addressed rows + true broadcasts + role rows they hold, Phase 3),
      // never another member's addressed or unheld-role items.
      const params: unknown[] = [now, tenantId];
      let recipientClause = '';
      if (recipientUserId) {
        const roles = recipientRoles ?? [];
        recipientClause = 'AND (recipient_user_id = ? OR (recipient_user_id IS NULL AND (recipient_role IS NULL';
        params.push(recipientUserId);
        if (roles.length > 0) {
          recipientClause += ` OR recipient_role IN (${roles.map(() => '?').join(', ')})`;
          for (const r of roles) params.push(r);
        }
        recipientClause += ')))';
      }
      const r = db.prepare(
        `UPDATE notifications
            SET status = 'read',
                read_at = COALESCE(read_at, ?)
          WHERE tenant_id = ?
            AND status = 'unread'
            ${recipientClause}`,
      ).run(...params);
      return r.changes;
    },

    async deleteNotification(notificationId) {
      const r = db.prepare(
        `DELETE FROM notifications WHERE notification_id = ?`,
      ).run(notificationId);
      return r.changes > 0;
    },

    async deleteAllTenantNotifications(tenantId) {
      const r = db.prepare(
        `DELETE FROM notifications WHERE tenant_id = ?`,
      ).run(tenantId);
      return r.changes;
    },

    // CMNT-11 — per-SUBJECT reclamation (the DSAR lane). All three places a
    // subject can be named: the addressed recipient column, and the two
    // metadata keys the emitters write (`actorId` = who caused it,
    // `recipientId` = who it is about, mirrored for the FE presentation map).
    // `json_extract` returns NULL for absent/non-JSON metadata, so a row with
    // no metadata simply does not match. Fail-closed on a falsy tenant/subject.
    async deleteNotificationsForSubject(tenantId, subjectKey) {
      if (!tenantId || !subjectKey) return 0;
      const r = db.prepare(
        `DELETE FROM notifications
          WHERE tenant_id = ?
            AND (recipient_user_id = ?
              OR json_extract(metadata, '$.actorId') = ?
              OR json_extract(metadata, '$.recipientId') = ?)`,
      ).run(tenantId, subjectKey, subjectKey, subjectKey);
      return r.changes;
    },

    // ADR 1170 P2 — the read mirror of the delete above (same WHERE clause).
    async listNotificationsForSubject(tenantId, subjectKey, limit = 10_001) {
      if (!tenantId || !subjectKey) return [];
      const rows = db.prepare(
        `SELECT * FROM notifications
          WHERE tenant_id = ?
            AND (recipient_user_id = ?
              OR json_extract(metadata, '$.actorId') = ?
              OR json_extract(metadata, '$.recipientId') = ?)
          ORDER BY created_at DESC LIMIT ?`,
      ).all(tenantId, subjectKey, subjectKey, subjectKey, limit) as Array<Record<string, unknown>>;
      return rows.map(rowToNotificationSqlite);
    },

    // ADR 0566 — retention candidates; the same selection as the Postgres
    // adapter. `created_at` is the ISO text the store writes, so text order is
    // time order. Host-wide: the sweep names the held tenants to skip.
    async listNotificationRetentionCandidates(query) {
      const params: unknown[] = [];
      const excl = query.excludeTenantIds.length > 0
        ? `tenant_id NOT IN (${query.excludeTenantIds.map(() => '?').join(', ')})`
        : '1 = 1';
      const toCandidate = (r: Record<string, unknown>): NotificationRetentionCandidate => ({
        notificationId: r.notification_id as string,
        tenantId: r.tenant_id as string,
        recipientUserId: (r.recipient_user_id as string | null) ?? null,
        status: r.status as NotificationStatus,
        createdAt: r.created_at as string,
        ...(r.interrupt_id ? { interruptId: r.interrupt_id as string } : {}),
        ...(typeof r.approval_id === 'string' && r.approval_id ? { approvalId: r.approval_id } : {}),
        ...(r.overflow != null ? { overflow: Number(r.overflow) } : {}),
        ...(r.rank != null ? { rank: Number(r.rank) } : {}),
      });
      if (query.mode === 'age') {
        params.push(query.cutoffIso, ...query.excludeTenantIds);
        let where = `created_at < ? AND ${excl}`;
        if (query.after) {
          where += ` AND (created_at > ? OR (created_at = ? AND notification_id > ?))`;
          params.push(query.after.createdAt, query.after.createdAt, query.after.notificationId);
        }
        params.push(query.limit);
        const rows = db.prepare(
          `SELECT notification_id, tenant_id, recipient_user_id, status, created_at, interrupt_id,
                  json_extract(metadata, '$.approvalId') AS approval_id
             FROM notifications WHERE ${where}
            ORDER BY created_at ASC, notification_id ASC
            LIMIT ?`,
        ).all(...params) as Array<Record<string, unknown>>;
        return rows.map(toCandidate);
      }
      params.push(...query.excludeTenantIds, query.maxPerRecipient, query.maxPerRecipient, query.lookahead, query.limit);
      const rows = db.prepare(
        `WITH totals AS (
           SELECT tenant_id, recipient_user_id, COUNT(*) AS n
             FROM notifications WHERE ${excl}
            GROUP BY tenant_id, recipient_user_id
           HAVING COUNT(*) > ?
         ), ranked AS (
           SELECT x.notification_id, x.tenant_id, x.recipient_user_id, x.status, x.created_at, x.interrupt_id,
                  json_extract(x.metadata, '$.approvalId') AS approval_id,
                  t.n - ? AS overflow,
                  ROW_NUMBER() OVER (PARTITION BY x.tenant_id, x.recipient_user_id
                    ORDER BY CASE x.status WHEN 'archived' THEN 0 ELSE 1 END, x.created_at ASC, x.notification_id ASC) AS rank
             FROM notifications x
             JOIN totals t ON t.tenant_id = x.tenant_id AND t.recipient_user_id IS x.recipient_user_id
            WHERE x.status IN ('archived', 'read')
         )
         SELECT * FROM ranked WHERE rank <= overflow + ?
          ORDER BY tenant_id ASC, recipient_user_id ASC, rank ASC
          LIMIT ?`,
      ).all(...params) as Array<Record<string, unknown>>;
      return rows.map(toCandidate);
    },

    async deleteNotificationsForRetention({ notificationIds, createdBefore, statuses }) {
      if (notificationIds.length === 0) return 0;
      if (statuses && statuses.length === 0) return 0;
      const params: unknown[] = [...notificationIds];
      let where = `notification_id IN (${notificationIds.map(() => '?').join(', ')})`;
      if (createdBefore) { where += ' AND created_at < ?'; params.push(createdBefore); }
      if (statuses) { where += ` AND status IN (${statuses.map(() => '?').join(', ')})`; params.push(...statuses); }
      return db.prepare(`DELETE FROM notifications WHERE ${where}`).run(...params).changes;
    },

    async insertPushSubscription(record) {
      // ON CONFLICT(endpoint) — same-browser re-subscribe updates the
      // keys + user-agent without a duplicate row. Mirrors postgres.
      db.prepare(
        `INSERT INTO push_subscriptions (
          subscription_id, tenant_id, user_id, endpoint, p256dh_key, auth_key,
          user_agent, created_at, last_used_at
        ) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(endpoint) DO UPDATE SET
          p256dh_key = excluded.p256dh_key,
          auth_key = excluded.auth_key,
          user_agent = excluded.user_agent,
          tenant_id = excluded.tenant_id,
          user_id = excluded.user_id`,
      ).run(
        record.subscriptionId, record.tenantId, record.userId ?? null, record.endpoint,
        record.p256dhKey, record.authKey,
        record.userAgent ?? null,
        record.createdAt, record.lastUsedAt ?? null,
      );
    },

    async listPushSubscriptions(tenantId) {
      const rows = db.prepare(
        `SELECT * FROM push_subscriptions WHERE tenant_id = ? ORDER BY created_at DESC`,
      ).all(tenantId) as Array<Record<string, unknown>>;
      return rows.map(rowToPushSubscriptionSqlite);
    },

    async getPushSubscriptionByEndpoint(endpoint) {
      const row = db.prepare(
        `SELECT * FROM push_subscriptions WHERE endpoint = ?`,
      ).get(endpoint) as Record<string, unknown> | undefined;
      return row ? rowToPushSubscriptionSqlite(row) : null;
    },

    async deletePushSubscription(subscriptionId) {
      const r = db.prepare(
        `DELETE FROM push_subscriptions WHERE subscription_id = ?`,
      ).run(subscriptionId);
      return r.changes > 0;
    },

    async deleteAllTenantPushSubscriptions(tenantId) {
      const r = db.prepare(
        `DELETE FROM push_subscriptions WHERE tenant_id = ?`,
      ).run(tenantId);
      return r.changes;
    },

    // ── user-authored agents (phase E1, 2026-05-28) ──
    async insertUserAgent(record) {
      db.prepare(
        `INSERT INTO user_agents (
          agent_id, tenant_id, persona, label, description, model_class,
          system_prompt, tool_allowlist,
          memory_scratchpad, memory_conversation, memory_long_term,
          confidence_threshold, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.agentId,
        record.tenantId,
        record.persona,
        record.label ?? null,
        record.description ?? null,
        record.modelClass,
        record.systemPrompt,
        JSON.stringify(record.toolAllowlist),
        record.memoryShape.scratchpad ? 1 : 0,
        record.memoryShape.conversation ? 1 : 0,
        record.memoryShape.longTerm ? 1 : 0,
        record.confidenceThreshold ?? null,
        record.createdAt,
      );
    },

    async listUserAgents(tenantId) {
      const rows = db.prepare(
        `SELECT * FROM user_agents WHERE tenant_id = ? ORDER BY created_at DESC`,
      ).all(tenantId) as Array<Record<string, unknown>>;
      return rows.map(rowToUserAgent);
    },

    async listAllUserAgents() {
      const rows = db.prepare(
        `SELECT * FROM user_agents ORDER BY created_at DESC`,
      ).all() as Array<Record<string, unknown>>;
      return rows.map(rowToUserAgent);
    },

    async getUserAgentAnyTenant(agentId) {
      const row = db.prepare(
        `SELECT * FROM user_agents WHERE agent_id = ?`,
      ).get(agentId) as Record<string, unknown> | undefined;
      return row ? rowToUserAgent(row) : null;
    },

    async getUserAgent(tenantId, agentId) {
      const row = db.prepare(
        `SELECT * FROM user_agents WHERE agent_id = ? AND tenant_id = ?`,
      ).get(agentId, tenantId) as Record<string, unknown> | undefined;
      return row ? rowToUserAgent(row) : null;
    },

    async deleteUserAgent(tenantId, agentId) {
      const r = db.prepare(`DELETE FROM user_agents WHERE agent_id = ? AND tenant_id = ?`).run(agentId, tenantId);
      return r.changes > 0;
    },

    async updateUserAgent(expectedTenantId, record, expected) {
      const cas = expected
        ? ` AND persona = ? AND label IS ? AND description IS ? AND model_class = ? AND system_prompt = ?
            AND COALESCE(tool_allowlist, '[]') = ? AND memory_scratchpad = ? AND memory_conversation = ?
            AND memory_long_term = ? AND confidence_threshold IS ?`
        : '';
      const r = db.prepare(
        `UPDATE user_agents SET
          tenant_id = ?,
          persona = ?, label = ?, description = ?, model_class = ?,
          system_prompt = ?, tool_allowlist = ?,
          memory_scratchpad = ?, memory_conversation = ?, memory_long_term = ?,
          confidence_threshold = ?
        WHERE agent_id = ? AND tenant_id = ?${cas}`,
      ).run(
        record.tenantId,
        record.persona,
        record.label ?? null,
        record.description ?? null,
        record.modelClass,
        record.systemPrompt,
        JSON.stringify(record.toolAllowlist),
        record.memoryShape.scratchpad ? 1 : 0,
        record.memoryShape.conversation ? 1 : 0,
        record.memoryShape.longTerm ? 1 : 0,
        record.confidenceThreshold ?? null,
        record.agentId,
        expectedTenantId,
        ...(expected
          ? [
              expected.persona,
              expected.label ?? null,
              expected.description ?? null,
              expected.modelClass,
              expected.systemPrompt,
              JSON.stringify(expected.toolAllowlist),
              expected.memoryShape.scratchpad ? 1 : 0,
              expected.memoryShape.conversation ? 1 : 0,
              expected.memoryShape.longTerm ? 1 : 0,
              expected.confidenceThreshold ?? null,
            ]
          : []),
      );
      return r.changes > 0;
    },

    // ── messaging relay-gateway (demo host-extension) ──
    async upsertRelayDevice(record) {
      db.prepare(
        `INSERT INTO relay_devices (
          relay_id, tenant_id, channel, device_name, status,
          device_token_hash, token_expires_at, activation_code, activation_expires_at,
          registered_at, last_heartbeat_at, last_reported_status
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(relay_id) DO UPDATE SET
          channel=excluded.channel, device_name=excluded.device_name, status=excluded.status,
          device_token_hash=excluded.device_token_hash, token_expires_at=excluded.token_expires_at,
          activation_code=excluded.activation_code, activation_expires_at=excluded.activation_expires_at,
          last_heartbeat_at=excluded.last_heartbeat_at, last_reported_status=excluded.last_reported_status`,
      ).run(
        record.relayId, record.tenantId, record.channel, record.deviceName ?? null, record.status,
        record.deviceTokenHash ?? null, record.tokenExpiresAt ?? null,
        record.activationCode ?? null, record.activationExpiresAt ?? null,
        record.registeredAt, record.lastHeartbeatAt ?? null, record.lastReportedStatus ?? null,
      );
    },
    async activateRelayDevice(relayId, activationCode, tokenHash, tokenExpiresAt) {
      const res = db.prepare(
        `UPDATE relay_devices SET status = 'active', device_token_hash = ?, token_expires_at = ?,
           activation_code = NULL, activation_expires_at = NULL
         WHERE relay_id = ? AND status = 'registered' AND activation_code = ?`,
      ).run(tokenHash, tokenExpiresAt, relayId, activationCode);
      return res.changes > 0;
    },
    async touchRelayDeviceHeartbeat(relayId, tokenHash, at, reportedStatus) {
      const res = db.prepare(
        `UPDATE relay_devices SET last_heartbeat_at = ?, last_reported_status = COALESCE(?, last_reported_status)
         WHERE relay_id = ? AND status = 'active' AND device_token_hash = ?`,
      ).run(at, reportedStatus ?? null, relayId, tokenHash);
      return res.changes > 0;
    },
    async rotateRelayDeviceToken(relayId, expectedHash, nextHash, tokenExpiresAt) {
      const res = db.prepare(
        `UPDATE relay_devices SET device_token_hash = ?, token_expires_at = ?
         WHERE relay_id = ? AND status = 'active' AND device_token_hash = ?`,
      ).run(nextHash, tokenExpiresAt, relayId, expectedHash);
      return res.changes > 0;
    },
    async revokeRelayDevice(relayId) {
      const res = db.prepare(
        `UPDATE relay_devices SET status = 'revoked', device_token_hash = NULL, token_expires_at = NULL,
           activation_code = NULL, activation_expires_at = NULL
         WHERE relay_id = ?`,
      ).run(relayId);
      return res.changes > 0;
    },
    async getRelayDevice(relayId) {
      const row = db.prepare(`SELECT * FROM relay_devices WHERE relay_id = ?`).get(relayId) as Record<string, unknown> | undefined;
      return row ? rowToRelayDeviceSqlite(row) : null;
    },
    async getRelayDeviceByTokenHash(tokenHash) {
      const row = db.prepare(
        `SELECT * FROM relay_devices WHERE device_token_hash = ? AND status = 'active'`,
      ).get(tokenHash) as Record<string, unknown> | undefined;
      return row ? rowToRelayDeviceSqlite(row) : null;
    },
    async listRelayDevices(tenantId) {
      const rows = db
        .prepare(`SELECT * FROM relay_devices WHERE tenant_id = ? ORDER BY registered_at DESC`)
        .all(tenantId) as Record<string, unknown>[];
      return rows.map(rowToRelayDeviceSqlite);
    },

    async consumeRunBudget(bucket, windowStart, tenantId) {
      // ADR 1185 ISO-9 — mirrors postgres: a stamped row keeps its stamp.
      const row = db
        .prepare(
          `INSERT INTO run_budget (bucket, window_start, count, tenant_id) VALUES (?, ?, 1, ?)
           ON CONFLICT(bucket) DO UPDATE SET count = count + 1,
             tenant_id = COALESCE(run_budget.tenant_id, excluded.tenant_id)
           RETURNING count`,
        )
        .get(bucket, windowStart, tenantId ?? null) as { count: number };
      return row.count;
    },
    async pruneRunBudget(olderThanWindowStart) {
      const info = db.prepare(`DELETE FROM run_budget WHERE window_start < ?`).run(olderThanWindowStart);
      return info.changes;
    },

    async recordAgentRunAttribution(row) {
      guardedChildWrite('agent_run_activity', row.runId, () => db.prepare(
        `INSERT OR IGNORE INTO agent_run_activity (run_id, tenant_id, roster_id, agent_id, source, created_at)
         VALUES (@runId, @tenantId, @rosterId, @agentId, @source, @createdAt)`,
      ).run({
        runId: row.runId,
        tenantId: row.tenantId,
        rosterId: row.rosterId,
        agentId: row.agentId ?? null,
        source: row.source,
        createdAt: row.createdAt,
      }));
    },
    async deleteOrphanAgentRunActivity() {
      const info = db
        .prepare(
          `DELETE FROM agent_run_activity
            WHERE NOT EXISTS (SELECT 1 FROM runs r WHERE r.run_id = agent_run_activity.run_id)`,
        )
        .run();
      return info.changes;
    },
    async listAgentRunActivity({ tenantId, rosterId, status, limit = 50 }) {
      const rows = db
        .prepare(
          `SELECT r.* FROM agent_run_activity a
             JOIN runs r ON r.run_id = a.run_id
            WHERE a.tenant_id = @tenantId
              AND (@rosterId IS NULL OR a.roster_id = @rosterId)
              AND (@status IS NULL OR r.status = @status)
            ORDER BY r.created_at DESC
            LIMIT @limit`,
        )
        .all({ tenantId, rosterId: rosterId ?? null, status: status ?? null, limit });
      return rows.map(rowToRun);
    },
    async enqueueRelayOutbound(record) {
      db.prepare(
        // ADR 1185 ISO-9 — `tenant_id` is the relay device's (mirrors postgres).
        `INSERT INTO relay_outbound (egress_id, relay_id, channel, conversation_id, text, reply_to_message_id, enqueued_at, extra, tenant_id)
         VALUES (?,?,?,?,?,?,?,?,(SELECT d.tenant_id FROM relay_devices d WHERE d.relay_id = ?))`,
      ).run(
        record.egressId, record.relayId, record.channel, record.conversationId,
        record.text, record.replyToMessageId ?? null, record.enqueuedAt, egressExtraJson(record),
        record.relayId,
      );
    },
    async listRelayOutbound(relayId, limit) {
      const rows = db.prepare(
        `SELECT * FROM relay_outbound WHERE relay_id = ? ORDER BY enqueued_at ASC, egress_id ASC LIMIT ?`,
      ).all(relayId, limit) as Array<Record<string, unknown>>;
      return rows.map(rowToEgressSqlite);
    },
    async ackRelayOutbound(relayId, egressIds) {
      if (egressIds.length === 0) return 0;
      const placeholders = egressIds.map(() => '?').join(', ');
      const r = db.prepare(
        `DELETE FROM relay_outbound WHERE relay_id = ? AND egress_id IN (${placeholders})`,
      ).run(relayId, ...egressIds);
      return r.changes;
    },
    async deleteRelayOutbound(relayId) {
      db.prepare(`DELETE FROM relay_outbound WHERE relay_id = ?`).run(relayId);
    },
    async pruneRelayOutbound(cutoffIso, exceptTenants) {
      // ADR 1043 CHAN-F12. Read and delete in one transaction (better-sqlite3 is
      // synchronous, so nothing interleaves).
      const held = exceptTenants.length
        ? ` AND NOT EXISTS (SELECT 1 FROM relay_devices h WHERE h.relay_id = o.relay_id AND h.tenant_id IN (${exceptTenants.map(() => '?').join(',')}))`
        : '';
      const pick = db.prepare(
        `SELECT o.egress_id, o.relay_id, o.channel, d.tenant_id FROM relay_outbound o
           LEFT JOIN relay_devices d ON d.relay_id = o.relay_id
          WHERE o.enqueued_at < ?${held}`,
      );
      const del = db.prepare(`DELETE FROM relay_outbound WHERE egress_id = ?`);
      return db.transaction(() => {
        const rows = pick.all(cutoffIso, ...exceptTenants) as Array<Record<string, unknown>>;
        for (const r of rows) del.run(r.egress_id);
        return rows.map((r) => ({
          egressId: String(r.egress_id), relayId: String(r.relay_id), channel: r.channel as RelayChannel,
          ...(r.tenant_id ? { tenantId: String(r.tenant_id) } : {}),
        }));
      })();
    },
    async upsertMessagingConnector(record) {
      const r = db.prepare(
        `INSERT INTO messaging_connectors (connector_id, tenant_id, channel, display_name, enabled, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(connector_id) DO UPDATE SET
           channel=excluded.channel, display_name=excluded.display_name, enabled=excluded.enabled, updated_at=excluded.updated_at
         WHERE messaging_connectors.tenant_id = excluded.tenant_id`,
      ).run(
        record.connectorId, record.tenantId, record.channel, record.displayName,
        record.enabled ? 1 : 0, record.createdAt, record.updatedAt,
      );
      return r.changes > 0;
    },
    async getMessagingConnector(connectorId) {
      const row = db.prepare(`SELECT * FROM messaging_connectors WHERE connector_id = ?`).get(connectorId) as Record<string, unknown> | undefined;
      return row ? rowToConnectorSqlite(row) : null;
    },
    async listMessagingConnectors(tenantId) {
      const rows = tenantId === undefined
        ? db.prepare(`SELECT * FROM messaging_connectors ORDER BY created_at ASC`).all() as Array<Record<string, unknown>>
        : db.prepare(`SELECT * FROM messaging_connectors WHERE tenant_id = ? ORDER BY created_at ASC`).all(tenantId) as Array<Record<string, unknown>>;
      return rows.map(rowToConnectorSqlite);
    },
    async upsertMessagingSession(record) {
      const r = db.prepare(
        `INSERT INTO messaging_sessions (session_key, tenant_id, channel, conversation_id, peer_id, peer_display, last_inbound_at, message_count, last_run_id)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(session_key) DO UPDATE SET
           peer_id=excluded.peer_id, peer_display=excluded.peer_display,
           last_inbound_at=excluded.last_inbound_at, message_count=excluded.message_count, last_run_id=excluded.last_run_id
         WHERE messaging_sessions.tenant_id = excluded.tenant_id`,
      ).run(
        record.sessionKey, record.tenantId, record.channel, record.conversationId, record.peerId,
        record.peerDisplay ?? null, record.lastInboundAt, record.messageCount, record.lastRunId ?? null,
      );
      return r.changes > 0;
    },
    async getMessagingSession(sessionKey) {
      const row = db.prepare(`SELECT * FROM messaging_sessions WHERE session_key = ?`).get(sessionKey) as Record<string, unknown> | undefined;
      return row ? rowToSessionSqlite(row) : null;
    },
    async listMessagingSessions(tenantId) {
      const rows = tenantId === undefined
        ? db.prepare(`SELECT * FROM messaging_sessions ORDER BY last_inbound_at DESC`).all() as Array<Record<string, unknown>>
        : db.prepare(`SELECT * FROM messaging_sessions WHERE tenant_id = ? ORDER BY last_inbound_at DESC`).all(tenantId) as Array<Record<string, unknown>>;
      return rows.map(rowToSessionSqlite);
    },
    async deleteMessagingSession(sessionKey) {
      const r = db.prepare(`DELETE FROM messaging_sessions WHERE session_key = ?`).run(sessionKey);
      return r.changes > 0;
    },

    async upsertMessagingPolicy(record) {
      const r = db.prepare(
        `INSERT INTO messaging_policies (connector_id, tenant_id, dm_policy, group_policy, require_mention, updated_at)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(connector_id) DO UPDATE SET
           dm_policy=excluded.dm_policy, group_policy=excluded.group_policy,
           require_mention=excluded.require_mention, updated_at=excluded.updated_at
         WHERE messaging_policies.tenant_id = excluded.tenant_id`,
      ).run(record.connectorId, record.tenantId, record.dmPolicy, record.groupPolicy, record.requireMention ? 1 : 0, record.updatedAt);
      return r.changes > 0;
    },
    async getMessagingPolicy(connectorId) {
      const row = db.prepare(`SELECT * FROM messaging_policies WHERE connector_id = ?`).get(connectorId) as Record<string, unknown> | undefined;
      return row ? rowToPolicySqlite(row) : null;
    },
    async upsertMessagingRoutingRule(record) {
      const r = db.prepare(
        `INSERT INTO messaging_routing_rules (rule_id, tenant_id, channel, pattern, workflow_id, agent_id, priority, created_at)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(rule_id) DO UPDATE SET
           channel=excluded.channel, pattern=excluded.pattern,
           workflow_id=excluded.workflow_id, agent_id=excluded.agent_id, priority=excluded.priority
         WHERE messaging_routing_rules.tenant_id = excluded.tenant_id`,
      ).run(
        record.ruleId, record.tenantId, record.channel ?? null, record.pattern,
        record.workflowId ?? null, record.agentId ?? null, record.priority, record.createdAt,
      );
      return r.changes > 0;
    },
    async listMessagingRoutingRules(tenantId) {
      const rows = tenantId === undefined
        ? db.prepare(`SELECT * FROM messaging_routing_rules ORDER BY priority DESC, created_at ASC`).all() as Array<Record<string, unknown>>
        : db.prepare(`SELECT * FROM messaging_routing_rules WHERE tenant_id = ? ORDER BY priority DESC, created_at ASC`).all(tenantId) as Array<Record<string, unknown>>;
      return rows.map(rowToRoutingRuleSqlite);
    },
    async deleteMessagingRoutingRule(ruleId) {
      return db.prepare(`DELETE FROM messaging_routing_rules WHERE rule_id = ?`).run(ruleId).changes > 0;
    },
    async upsertMessagingIdentity(record) {
      const r = db.prepare(
        `INSERT INTO messaging_identities (identity_id, tenant_id, display_name, peers, created_at, updated_at)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(identity_id) DO UPDATE SET
           display_name=excluded.display_name, peers=excluded.peers, updated_at=excluded.updated_at
         WHERE messaging_identities.tenant_id = excluded.tenant_id`,
      ).run(record.identityId, record.tenantId, record.displayName ?? null, JSON.stringify(record.peers ?? []), record.createdAt, record.updatedAt);
      return r.changes > 0;
    },
    async getMessagingIdentity(identityId) {
      const row = db.prepare(`SELECT * FROM messaging_identities WHERE identity_id = ?`).get(identityId) as Record<string, unknown> | undefined;
      return row ? rowToIdentitySqlite(row) : null;
    },
    async listMessagingIdentities(tenantId) {
      const rows = tenantId === undefined
        ? db.prepare(`SELECT * FROM messaging_identities ORDER BY created_at ASC`).all() as Array<Record<string, unknown>>
        : db.prepare(`SELECT * FROM messaging_identities WHERE tenant_id = ? ORDER BY created_at ASC`).all(tenantId) as Array<Record<string, unknown>>;
      return rows.map(rowToIdentitySqlite);
    },
    async deleteMessagingIdentity(identityId) {
      return db.prepare(`DELETE FROM messaging_identities WHERE identity_id = ?`).run(identityId).changes > 0;
    },
    async appendDeliveryLog(record) {
      db.prepare(
        `INSERT INTO messaging_delivery_log (log_id, tenant_id, relay_id, channel, direction, conversation_id, status, detail, at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      ).run(record.logId, record.tenantId, record.relayId ?? null, record.channel, record.direction, record.conversationId, record.status, record.detail ?? null, record.at);
    },
    async listDeliveryLog({ tenantId, channel, direction, status, limit = 100 }) {
      const conds: string[] = [];
      const params: unknown[] = [];
      if (tenantId !== undefined) { conds.push('tenant_id = ?'); params.push(tenantId); }
      if (channel) { conds.push('channel = ?'); params.push(channel); }
      if (direction) { conds.push('direction = ?'); params.push(direction); }
      if (status) { conds.push('status = ?'); params.push(status); }
      const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
      // Clamp to [1, 1000]: SQLite reads a negative LIMIT as "unbounded", so a
      // negative/NaN value must never reach the query.
      const lim = Number.isFinite(limit) && limit >= 1 ? Math.min(Math.floor(limit), 1000) : 100;
      params.push(lim);
      const rows = db.prepare(`SELECT * FROM messaging_delivery_log ${where} ORDER BY at DESC LIMIT ?`).all(...params) as Array<Record<string, unknown>>;
      return rows.map(rowToDeliveryLogSqlite);
    },
    async pruneDeliveryLog(cutoffIso, exceptTenants) {
      // ADR 1043 RELAY-LOG-RETENTION-1. Served by `idx_messaging_delivery_log_at` (mig 52).
      const held = exceptTenants.length ? ` AND tenant_id NOT IN (${exceptTenants.map(() => '?').join(',')})` : '';
      return db.prepare(`DELETE FROM messaging_delivery_log WHERE at < ?${held}`).run(cutoffIso, ...exceptTenants).changes;
    },
    async deleteDeliveryLogForConversation(tenantId, conversationId) {
      return db.prepare(`DELETE FROM messaging_delivery_log WHERE tenant_id = ? AND conversation_id = ?`).run(tenantId, conversationId).changes;
    },
    async deleteDeliveryLogForRelay(tenantId, relayId) {
      return db.prepare(`DELETE FROM messaging_delivery_log WHERE tenant_id = ? AND relay_id = ?`).run(tenantId, relayId).changes;
    },

    async appendMessagingTurn(record) {
      db.prepare(
        `INSERT INTO messaging_turns (turn_id, session_key, tenant_id, role, content, run_id, at)
         VALUES (?,?,?,?,?,?,?)`,
      ).run(
        record.turnId, record.sessionKey, record.tenantId, record.role, record.content,
        record.runId ?? null, record.at,
      );
    },
    async listMessagingTurns(sessionKey, limit, tenantId) {
      // Clamp to [1,1000] (negative LIMIT is unbounded in SQLite).
      const lim = Number.isFinite(limit) && limit >= 1 ? Math.min(Math.floor(limit), 1000) : 100;
      // Get the N MOST RECENT turns, then return them oldest → newest so a
      // caller can append them to messages[] in conversation order. The
      // tenant_id filter is defense-in-depth (sessionKey alone could collide).
      const rows = db.prepare(
        `SELECT * FROM (
           SELECT * FROM messaging_turns
            WHERE session_key = ? AND tenant_id = ?
            ORDER BY at DESC, turn_id DESC LIMIT ?
         ) ORDER BY at ASC, turn_id ASC`,
      ).all(sessionKey, tenantId, lim) as Array<Record<string, unknown>>;
      return rows.map(rowToTurnSqlite);
    },

    async appendMessagingPairing(record) {
      db.prepare(
        `INSERT INTO messaging_pairings (pairing_id, connector_id, tenant_id, channel, peer_id, code, expires_at, created_at)
         VALUES (?,?,?,?,?,?,?,?)`,
      ).run(record.pairingId, record.connectorId, record.tenantId, record.channel, record.peerId, record.code, record.expiresAt, record.createdAt);
    },
    async getMessagingPairingByCode(connectorId, code) {
      const row = db.prepare(`SELECT * FROM messaging_pairings WHERE connector_id = ? AND code = ?`).get(connectorId, code) as Record<string, unknown> | undefined;
      return row ? rowToPairingSqlite(row) : null;
    },
    async listMessagingPairings(connectorId) {
      const rows = connectorId === undefined
        ? db.prepare(`SELECT * FROM messaging_pairings ORDER BY created_at DESC`).all()
        : db.prepare(`SELECT * FROM messaging_pairings WHERE connector_id = ? ORDER BY created_at DESC`).all(connectorId);
      return (rows as Array<Record<string, unknown>>).map(rowToPairingSqlite);
    },
    async deleteMessagingPairing(pairingId) {
      const info = db.prepare(`DELETE FROM messaging_pairings WHERE pairing_id = ?`).run(pairingId);
      return info.changes > 0;
    },
    async addMessagingAllowlist(entry) {
      db.prepare(
        `INSERT OR IGNORE INTO messaging_allowlist (entry_id, connector_id, tenant_id, channel, peer_id, added_at)
         VALUES (?,?,?,?,?,?)`,
      ).run(entry.entryId, entry.connectorId, entry.tenantId, entry.channel, entry.peerId, entry.addedAt);
    },
    async getMessagingAllowlist(connectorId, channel, peerId) {
      const row = db.prepare(`SELECT * FROM messaging_allowlist WHERE connector_id = ? AND channel = ? AND peer_id = ?`).get(connectorId, channel, peerId) as Record<string, unknown> | undefined;
      return row ? rowToAllowlistSqlite(row) : null;
    },
    async listMessagingAllowlist(connectorId) {
      const rows = connectorId === undefined
        ? db.prepare(`SELECT * FROM messaging_allowlist ORDER BY added_at DESC`).all()
        : db.prepare(`SELECT * FROM messaging_allowlist WHERE connector_id = ? ORDER BY added_at DESC`).all(connectorId);
      return (rows as Array<Record<string, unknown>>).map(rowToAllowlistSqlite);
    },
    async deleteMessagingAllowlist(connectorId, channel, peerId) {
      const info = db.prepare(`DELETE FROM messaging_allowlist WHERE connector_id = ? AND channel = ? AND peer_id = ?`).run(connectorId, channel, peerId);
      return info.changes > 0;
    },

    async kvGet(key, onVersion) {
      // ADR 1180 P5 — the version rides the same single-row read (one more column).
      const row = db.prepare(`SELECT v, version FROM host_ext_kv WHERE k = ?`).get(key) as { v: string; version: number } | undefined;
      if (!row) return null;
      onVersion?.(Number(row.version));
      return row.v;
    },
    async kvSet(key, value, meta) {
      kvUpsert.run(key, value, new Date().toISOString(), ...kvMetaParams(meta), kvExpiryClear(meta) ? 1 : 0);
    },
    async kvList(keyPrefix, onVersion) {
      // ADR 1220 P5 follow-up — a byte-order RANGE like kvListPage (ADR 0868), not
      // LIKE. SQLite LIKE is case-insensitive for ASCII, so it matched keys Postgres
      // (case-sensitive LIKE) does not, and it cannot use the primary-key index:
      // every call scanned the whole table.
      const upper = prefixUpperBound(keyPrefix);
      const rows = (upper === null
        ? db.prepare(`SELECT k, v, version FROM host_ext_kv WHERE k >= ? ORDER BY k`).all(keyPrefix)
        : db.prepare(`SELECT k, v, version FROM host_ext_kv WHERE k >= ? AND k < ? ORDER BY k`).all(keyPrefix, upper)
      ) as Array<{ k: string; v: string; version: number }>;
      if (onVersion) for (const r of rows) onVersion(r.k, Number(r.version)); // ADR 1180 P5
      return rows.map((r) => ({ key: r.k, value: r.v }));
    },
    async kvListPage(keyPrefix, { after, limit }) {
      // ADR 0868 — a byte-order RANGE, not LIKE: SQLite LIKE is case-insensitive
      // for ASCII (a superset), and a range is what the primary-key index serves
      // in order, stopping at `limit`. BINARY collation compares UTF-8 bytes.
      // Both bounds are compared by SQLite (bytes), never by JS (UTF-16 units).
      const upper = prefixUpperBound(keyPrefix);
      const lim = Math.max(0, Math.floor(limit));
      const rows = (upper === null
        ? db.prepare(`SELECT k, v FROM host_ext_kv WHERE k >= ? AND k > ? ORDER BY k LIMIT ?`).all(keyPrefix, after ?? '', lim)
        : db.prepare(`SELECT k, v FROM host_ext_kv WHERE k >= ? AND k > ? AND k < ? ORDER BY k LIMIT ?`).all(keyPrefix, after ?? '', upper, lim)
      ) as Array<{ k: string; v: string }>;
      return rows.map((r) => ({ key: r.k, value: r.v }));
    },
    async surfaceRowStats(minTenantRows) {
      // ADR 0871 — the Postgres aggregate, without split_part: `rest` is the key
      // after `hostsurf:`; the family runs to its first ':' and the tenant to the next.
      const rows = db.prepare(
        `WITH r AS (SELECT substr(k, 10) AS rest FROM host_ext_kv WHERE k >= 'hostsurf:' AND k < 'hostsurf;'),
              f AS (SELECT substr(rest, 1, instr(rest, ':') - 1) AS fam,
                           substr(rest, instr(rest, ':') + 1) AS tail FROM r WHERE instr(rest, ':') > 0),
              t AS (SELECT fam, CASE WHEN instr(tail, ':') > 0 THEN substr(tail, 1, instr(tail, ':') - 1) ELSE tail END AS tenant FROM f),
              g AS (SELECT fam, tenant, count(*) AS n FROM t GROUP BY fam, tenant)
         SELECT fam AS family, count(*) AS tenants, max(n) AS max_rows, sum(n) AS total_rows,
                sum(CASE WHEN n >= ? THEN 1 ELSE 0 END) AS over
           FROM g GROUP BY fam ORDER BY fam`,
      ).all(minTenantRows) as Array<{ family: string; tenants: number; max_rows: number; total_rows: number; over: number }>;
      return rows.map((r) => ({
        family: r.family, tenants: r.tenants, maxTenantRows: r.max_rows,
        totalRows: r.total_rows, tenantsAtOrOver: r.over,
      }));
    },
    async dbIsolationPosture() {
      // ADR 1185 ISO-12 — SQLite has no row-level security; isolation here is
      // app-layer only. Kept in lockstep with the Postgres adapter so Data
      // Health reads one method on either backend.
      return { backend: 'sqlite' as const };
    },
    async kvNamespaceStats(collectionPrefixes) {
      // ADR 1180 P1 — one aggregate over the table; only groups come back. The
      // grouping runs IN the query as a function over the key (`kvGroupOf`, the
      // rule Postgres expresses as SQL), so no value reaches JS. better-sqlite3
      // is synchronous, so the function bound here is the one this query sees.
      const reg = kvPrefixRegistry(collectionPrefixes);
      db.function('owp_kv_group', { deterministic: true }, (k: unknown) => {
        const g = kvGroupOf(typeof k === 'string' ? k : String(k), reg);
        return `${g.kind}|${g.keyPrefix}`; // kind holds no '|', so the first one splits
      });
      const rows = db.prepare(
        `SELECT owp_kv_group(k) AS g, count(*) AS n, coalesce(sum(length(CAST(v AS BLOB))), 0) AS bytes,
                coalesce(max(length(CAST(v AS BLOB))), 0) AS max_bytes, min(updated_at) AS oldest
           FROM host_ext_kv GROUP BY 1`,
      ).all() as Array<{ g: string; n: number; bytes: number; max_bytes: number; oldest: string | null }>;
      return {
        groups: sortKvPrefixStats(rows.map((r) => {
          const at = r.g.indexOf('|');
          const tag = r.g.slice(0, at);
          return {
            keyPrefix: r.g.slice(at + 1), kind: tag === 'registered' || tag === 'unregistered' ? tag : 'other',
            rows: r.n, bytes: r.bytes, maxBytes: r.max_bytes, oldestUpdatedAt: r.oldest,
          };
        })),
        tableBytes: null,
      };
    },
    async kvListUnstamped({ after, limit, tenantNamespaces, tenantOnly, maxBytes }) {
      // ADR 1180 P3 — byte order (BINARY), the `kvListPage` order, so the
      // backfill's cursor resumes exactly on the next page. KV-3 (mirrors
      // postgres): also the rows of a tenantOf namespace with `ns` set but
      // `tenant_id` NULL.
      const tns = JSON.stringify([...(tenantNamespaces ?? [])]);
      const tenantMissing = `(tenant_id IS NULL AND ns IN (SELECT value FROM json_each(?)))`;
      const where = tenantOnly ? tenantMissing : `(ns IS NULL OR ${tenantMissing})`;
      // KV-NEW-1 (mirrors postgres): a value over `maxBytes` UTF-8 bytes is not
      // returned. `length(CAST(v AS BLOB))` counts bytes, as `octet_length` does.
      const cap = maxBytes === undefined ? null : Math.max(0, Math.floor(maxBytes));
      const rows = db.prepare(
        `SELECT k, CASE WHEN ? IS NULL OR length(CAST(v AS BLOB)) <= ? THEN v END AS v, version, updated_at, ns
           FROM host_ext_kv WHERE ${where} AND k > ? ORDER BY k LIMIT ?`,
      ).all(cap, cap, tns, after ?? '', Math.max(0, Math.floor(limit))) as Array<{ k: string; v: string | null; version: number; updated_at: string; ns: string | null }>;
      return rows.map((r) => ({ key: r.k, value: r.v ?? '', version: Number(r.version), updatedAt: r.updated_at, ns: r.ns, ...(r.v === null ? { oversize: true } : {}) }));
    },
    async kvStampBatch(stamps) {
      // ADR 1180 P3 — a stamp is not a write: `v`, `updated_at` and `version`
      // are untouched, so no concurrent CAS holder's view goes stale. Only NULL
      // columns are filled; the tenant half also needs the row unchanged since
      // it was read (its value is what the tenant came from).
      const stmt = db.prepare(
        `UPDATE host_ext_kv SET ns = COALESCE(ns, ?),
           tenant_id = CASE WHEN tenant_id IS NULL AND version = ? AND updated_at = ? THEN ? ELSE tenant_id END
         WHERE k = ?`,
      );
      let matched = 0;
      db.transaction(() => {
        for (const s of stamps) {
          if (s.ns.length === 0) continue;
          const tenant = typeof s.tenantId === 'string' && s.tenantId.length > 0 ? s.tenantId : null;
          matched += stmt.run(s.ns, s.expect.version, s.expect.updatedAt, tenant, s.key).changes;
        }
      })();
      return matched;
    },
    async kvCountUnstamped(collectionPrefixes) {
      // ADR 1180 P3 — the backfill's own matching rule (`kvNamespaceOf`), run in
      // the query, so "left to do" and "what a batch stamps" cannot disagree.
      const reg = kvPrefixRegistry(collectionPrefixes);
      db.function('owp_kv_ns', { deterministic: true }, (k: unknown) => kvNamespaceOf(typeof k === 'string' ? k : String(k), reg));
      const row = db.prepare(
        `SELECT count(*) AS n FROM host_ext_kv WHERE ns IS NULL AND k >= 'hostext:' AND k < 'hostext;' AND owp_kv_ns(k) IS NOT NULL`,
      ).get() as { n: number };
      return row.n;
    },
    async kvCountOlderThan(keyPrefix, beforeIso) {
      const upper = prefixUpperBound(keyPrefix);
      const row = (upper === null
        ? db.prepare(`SELECT count(*) AS n FROM host_ext_kv WHERE k >= ? AND updated_at < ?`).get(keyPrefix, beforeIso)
        : db.prepare(`SELECT count(*) AS n FROM host_ext_kv WHERE k >= ? AND k < ? AND updated_at < ?`).get(keyPrefix, upper, beforeIso)
      ) as { n: number };
      return row.n;
    },
    async kvExpiredPage(q) {
      const held = JSON.stringify([...q.excludeTenants]);
      const rows = (q.after
        ? db.prepare(`SELECT k, tenant_id, updated_at, expires_at, version FROM host_ext_kv WHERE ${sqliteKvExpiredWhere(q.untenanted)}
            AND (expires_at > ? OR (expires_at = ? AND k > ?)) ORDER BY expires_at, k LIMIT ?`)
            .all(q.ns, q.beforeIso, held, q.after.expiresAt, q.after.expiresAt, q.after.key, q.limit)
        : db.prepare(`SELECT k, tenant_id, updated_at, expires_at, version FROM host_ext_kv WHERE ${sqliteKvExpiredWhere(q.untenanted)}
            ORDER BY expires_at, k LIMIT ?`)
            .all(q.ns, q.beforeIso, held, q.limit)
      ) as Array<{ k: string; tenant_id: string | null; updated_at: string; expires_at: string; version: number }>;
      return rows.map((r) => ({ key: r.k, tenantId: r.tenant_id, updatedAt: r.updated_at, expiresAt: r.expires_at, version: Number(r.version) }));
    },
    // ADR 1220 D3 — declared indexes. SQLite builds in place (no CONCURRENTLY)
    // and has no invalid state, so every listed index is valid.
    async listHostExtIndexes() {
      const rows = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'host_ext_kv' AND name LIKE 'hek\\_i\\_%' ESCAPE '\\'`).all() as Array<{ name: string }>;
      return rows.filter((r) => HOSTEXT_INDEX_NAME_RE.test(r.name)).map((r) => ({ name: r.name, valid: true }));
    },
    async buildHostExtIndex(spec) {
      db.exec(sqliteHostExtIndexDdl(spec));
    },
    async dropHostExtIndex(name) {
      db.exec(hostExtIndexDropDdl('sqlite', name));
    },
    async kvListByIndex(spec, q, onVersion) {
      // ADR 1220 D3 / P8a — see `sqliteHostExtIndexRead`: a literal namespace and
      // a named index, so SQLite either uses the declared index or refuses.
      const r = sqliteHostExtIndexRead(spec, q);
      // ADR 1220 P9 — a projected read builds the projection in this statement, from the row.
      const value = q.project ? sqliteHostExtProjectionSql(spec) : 'v';
      const rows = db.prepare(`SELECT k, ${value} AS v, version FROM host_ext_kv INDEXED BY ${r.indexName} WHERE ${r.where} ORDER BY k LIMIT ?`)
        .all(...r.params) as Array<{ k: string; v: string; version: number }>;
      if (onVersion) for (const row of rows) onVersion(row.k, Number(row.version));
      return rows.map((row) => ({ key: row.k, value: row.v }));
    },
    async kvCountExpired(q) {
      const row = db.prepare(`SELECT count(*) AS n FROM host_ext_kv WHERE ${sqliteKvExpiredWhere(q.untenanted)}`)
        .get(q.ns, q.beforeIso, JSON.stringify([...q.excludeTenants])) as { n: number };
      return row.n;
    },
    async kvListExpiryUnstamped(q) {
      // ADR 1220 D4 / P4 — see the Postgres adapter; one rule, both backends.
      if (q.namespaces.length === 0) return [];
      const cap = q.maxBytes === undefined ? null : Math.max(0, Math.floor(q.maxBytes));
      const rows = db.prepare(
        `SELECT k, ns, version, updated_at,
                CASE WHEN ns IN (SELECT value FROM json_each(?)) AND (? IS NULL OR length(CAST(v AS BLOB)) <= ?) THEN v END AS v,
                CASE WHEN ns IN (SELECT value FROM json_each(?)) AND ? IS NOT NULL AND length(CAST(v AS BLOB)) > ? THEN 1 ELSE 0 END AS oversize
           FROM host_ext_kv
          WHERE ns IN (SELECT value FROM json_each(?)) AND expires_at IS NULL AND k > ?
          ORDER BY k LIMIT ?`,
      ).all(
        JSON.stringify([...(q.withValue ?? [])]), cap, cap,
        JSON.stringify([...(q.withValue ?? [])]), cap, cap,
        JSON.stringify([...q.namespaces]), q.after ?? '', Math.max(0, Math.floor(q.limit)),
      ) as Array<{ k: string; ns: string; version: number; updated_at: string; v: string | null; oversize: number }>;
      return rows.map((r) => ({
        key: r.k, ns: r.ns, version: Number(r.version), updatedAt: r.updated_at,
        ...(r.v !== null ? { value: r.v } : {}), ...(r.oversize === 1 ? { oversize: true as const } : {}),
      }));
    },
    async kvStampExpiryBatch(stamps) {
      const stmt = db.prepare(
        `UPDATE host_ext_kv SET expires_at = ? WHERE k = ? AND expires_at IS NULL AND version = ? AND updated_at = ?`,
      );
      let stamped = 0;
      db.transaction(() => {
        for (const x of stamps) stamped += stmt.run(x.expiresAt, x.key, x.expect.version, x.expect.updatedAt).changes;
      })();
      return stamped;
    },
    async kvClearExpiryBatch(q) {
      // ADR 1220 D4 / P4b — not a write: only expires_at changes.
      let cleared = 0;
      db.transaction(() => {
        const keys = db.prepare(`SELECT k FROM host_ext_kv WHERE ns = ? AND expires_at IS NOT NULL ORDER BY k LIMIT ?`)
          .all(q.ns, q.limit) as Array<{ k: string }>;
        const stmt = db.prepare(`UPDATE host_ext_kv SET expires_at = NULL WHERE k = ? AND ns = ?`);
        for (const r of keys) cleared += stmt.run(r.k, q.ns).changes;
      })();
      return cleared;
    },
    async kvCountExpiryUnstamped(namespaces) {
      if (namespaces.length === 0) return 0;
      const row = db.prepare(`SELECT count(*) AS n FROM host_ext_kv WHERE ns IN (SELECT value FROM json_each(?)) AND expires_at IS NULL`)
        .get(JSON.stringify([...namespaces])) as { n: number };
      return row.n;
    },
    async kvTenantCounts(ns) {
      const rows = db.prepare(`SELECT tenant_id, count(*) AS n FROM host_ext_kv WHERE ns = ? GROUP BY tenant_id`).all(ns) as Array<{ tenant_id: string | null; n: number }>;
      return rows.map((r) => ({ tenantId: r.tenant_id, n: Number(r.n) }));
    },
    async kvCount(keyPrefix) {
      const upper = prefixUpperBound(keyPrefix);
      const row = (upper === null
        ? db.prepare(`SELECT count(*) AS n FROM host_ext_kv WHERE k >= ?`).get(keyPrefix)
        : db.prepare(`SELECT count(*) AS n FROM host_ext_kv WHERE k >= ? AND k < ?`).get(keyPrefix, upper)
      ) as { n: number };
      return row.n;
    },
    async kvListContaining(keyPrefix, needle, limit) {
      // SQLite LIKE is case-INSENSITIVE for ASCII, which only WIDENS the superset —
      // the caller's exact filter still decides. Never narrower than the text.
      // With a limit, the widening can spend LIMIT slots on rows the exact filter
      // drops; the caller treats a full page as `truncated`, so that only ever
      // makes it more cautious.
      const esc = (s: string): string => s.replace(/[\\%_]/g, '\\$&');
      const bounded = limit !== undefined && Number.isInteger(limit) && limit > 0;
      const sql = `SELECT k, v FROM host_ext_kv WHERE k LIKE ? ESCAPE '\\' AND v LIKE ? ESCAPE '\\' ORDER BY k${bounded ? ' LIMIT ?' : ''}`;
      const params: Array<string | number> = [`${esc(keyPrefix)}%`, `%${esc(needle)}%`];
      if (bounded) params.push(limit);
      const rows = db.prepare(sql).all(...params) as Array<{ k: string; v: string }>;
      return rows.map((r) => ({ key: r.k, value: r.v }));
    },
    async kvScanContaining(keyPrefix, needle, { limit, scanCap, tenantId, excludePrefixes }) {
      // ADR 1191 review H3 — the key RANGE is cut at `scanCap` (the primary-key
      // index, in order), and only that slice is filtered by `needle`. SQLite is
      // synchronous and single-connection, so the cap is the bound; there is no
      // statement timeout to set.
      const esc = (s: string): string => s.replace(/[\\%_]/g, '\\$&');
      const upper = prefixUpperBound(keyPrefix);
      const cap = Math.max(0, Math.floor(scanCap));
      const lim = Math.max(0, Math.floor(limit));
      // DEL-9 / TDW-5 — the tenant stamp (an unstamped row is kept) and the
      // child ranges narrow the RANGE itself, before the cap.
      let range = upper === null ? 'k >= ?' : 'k >= ? AND k < ?';
      const rangeArgs: string[] = upper === null ? [keyPrefix] : [keyPrefix, upper];
      if (tenantId !== undefined) { range += ' AND (tenant_id = ? OR tenant_id IS NULL)'; rangeArgs.push(tenantId); }
      for (const p of excludePrefixes ?? []) {
        const pu = prefixUpperBound(p);
        if (pu === null) { range += ' AND k < ?'; rangeArgs.push(p); } else { range += ' AND NOT (k >= ? AND k < ?)'; rangeArgs.push(p, pu); }
      }
      const rows = db.prepare(
        `SELECT k, v FROM (SELECT k, v FROM host_ext_kv WHERE ${range} ORDER BY k LIMIT ?) WHERE v LIKE ? ESCAPE '\\' ORDER BY k LIMIT ?`,
      ).all(...rangeArgs, cap, `%${esc(needle)}%`, lim) as Array<{ k: string; v: string }>;
      const counted = db.prepare(
        `SELECT count(*) AS n FROM (SELECT 1 FROM host_ext_kv WHERE ${range} ORDER BY k LIMIT ?)`,
      ).get(...rangeArgs, cap + 1) as { n: number };
      return { rows: rows.map((r) => ({ key: r.k, value: r.v })), scanned: counted.n };
    },
    async kvDelete(key) {
      return kvDeleteSync(key);
    },
    async kvCompareAndDelete(key, expected, expectedVersion) {
      return kvCompareAndDeleteSync(key, expected, expectedVersion);
    },
    async kvCompareAndSwap(key, expected, next, meta, expectedVersion) {
      // better-sqlite3 is synchronous + single-connection, so a transaction
      // gives a true atomic compare-then-set (`kvCompareAndSwapSync`).
      return db.transaction(() => kvCompareAndSwapSync(key, expected, next, meta, expectedVersion))();
    },
    async kvFenced(fence, op) {
      // ADR 1223 D2 — one synchronous transaction: read the fence row, then run
      // the same statement the unfenced method runs. SQLite has one writer, so
      // nothing can move the fence row between the read and the write; there is
      // no FOR SHARE to take. A missing fence row is `fenced` (fail closed).
      return db.transaction((): KvFencedResult => {
        const fenceRow = db.prepare(`SELECT v FROM host_ext_kv WHERE k = ?`).get(fence.key) as { v: string } | undefined;
        if (fenceRow?.v !== fence.expected) return { fenced: true };
        switch (op.kind) {
          case 'set':
            kvUpsert.run(op.key, op.value, new Date().toISOString(), ...kvMetaParams(op.meta), kvExpiryClear(op.meta) ? 1 : 0);
            return { fenced: false, result: true };
          case 'delete':
            return { fenced: false, result: kvDeleteSync(op.key) };
          case 'cad':
            return { fenced: false, result: kvCompareAndDeleteSync(op.key, op.expected, op.expectedVersion) };
          case 'cas':
            return { fenced: false, result: kvCompareAndSwapSync(op.key, op.expected, op.next, op.meta, op.expectedVersion) };
        }
      })();
    },

    // ── ADR 1203 — typed tables (the `tables` port) ──
    // SQL comes from the shared planner (`storage/typedTable.ts`), the same one
    // the Postgres adapter runs. A write is ONE synchronous transaction: the
    // id or version check, then the `typed_table_seq` bump (D6), then the
    // statement, so a lost insert or swap writes nothing and takes no version.
    async tableGet(def, tenantId, id) {
      const g = planGet('sqlite', def, tenantId, id);
      const raw = db.prepare(g.sql).get(...g.params) as Record<string, unknown> | undefined;
      return raw ? decodeRecord('sqlite', def, raw) : null;
    },
    async tableInsert(def, row) {
      const now = new Date().toISOString();
      planInsert('sqlite', def, row, now, 0); // validate before the transaction
      return sqliteTableFk(def.name, () => db.transaction(() => {
        const g = planGet('sqlite', def, row.tenantId, row.id, 'version');
        if (db.prepare(g.sql).get(...g.params)) return null;
        const ins = planInsert('sqlite', def, row, now, sqliteNextTableVersion(def));
        return decodeRecord('sqlite', def, db.prepare(ins.sql).get(...ins.params) as Record<string, unknown>);
      })());
    },
    async tablePut(def, row, opts) {
      const now = new Date().toISOString();
      const expected = opts?.expectedVersion;
      if (expected === undefined) planUpsert('sqlite', def, row, now, 0);
      else planSwap('sqlite', def, row, expected, now, 0);
      return sqliteTableFk(def.name, () => db.transaction(() => {
        if (expected !== undefined) {
          const g = planGet('sqlite', def, row.tenantId, row.id, 'version');
          const cur = db.prepare(g.sql).get(...g.params) as { version: number } | undefined;
          if (!cur || Number(cur.version) !== expected) return null;
        }
        const version = sqliteNextTableVersion(def);
        const w = expected === undefined ? planUpsert('sqlite', def, row, now, version) : planSwap('sqlite', def, row, expected, now, version);
        const raw = db.prepare(w.sql).get(...w.params) as Record<string, unknown> | undefined;
        return raw ? decodeRecord('sqlite', def, raw) : null;
      })());
    },
    async tableDelete(def, tenantId, id, opts) {
      const d = planDelete('sqlite', def, tenantId, id, opts?.expectedVersion);
      return sqliteTableFk(def.name, () => db.prepare(d.sql).run(...d.params).changes > 0);
    },
    async tableQuery(def, tenantId, query) {
      const plan = planQuery('sqlite', def, tenantId, query);
      return pageOf(def, plan, db.prepare(plan.sql).all(...plan.params) as Array<Record<string, unknown>>);
    },
    async tableCount(def, tenantId, filter) {
      const c = planCount('sqlite', def, tenantId, filter);
      return Number((db.prepare(c.sql).get(...c.params) as { n: number }).n);
    },
    async tablePurgeBefore(def, tenantId, cutoff, opts) {
      const sel = planPurgeSelect('sqlite', def, tenantId, cutoff, opts.limit);
      return sqliteTableFk(def.name, () => db.transaction(() => {
        const ids = (db.prepare(sel.sql).all(...sel.params) as Array<{ id: string }>).map((r) => r.id);
        if (ids.length === 0) return 0;
        const d = planDeleteIds('sqlite', def, tenantId, ids);
        return db.prepare(d.sql).run(...d.params).changes;
      })());
    },

    async publish(channel, payload) {
      pubsub.emit(channel, payload);
    },
    async subscribe(channel, handler) {
      pubsub.on(channel, handler);
      return async () => {
        pubsub.off(channel, handler);
      };
    },

    // ADR 1163 — the app-migration lock. One process owns a SQLite file, so an
    // in-process queue is the whole of it: a second caller waits for the first.
    async withMigrationLock(fn) {
      const prior = migrationLockTail;
      let release!: () => void;
      migrationLockTail = new Promise<void>((resolve) => { release = resolve; });
      await prior;
      try {
        return await fn();
      } finally {
        release();
      }
    },

    // ── app metadata (ADR 0052) ──
    async getAppMeta(key) {
      const row = db.prepare(`SELECT value FROM __app_meta WHERE key = ?`).get(key) as
        | { value: string } | undefined;
      return row ? row.value : null;
    },
    async setAppMeta(key, value) {
      db.prepare(
        `INSERT INTO __app_meta (key, value, updated_at) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(key, value, new Date().toISOString());
    },

    async close() {
      pubsub.removeAllListeners();
      db.close();
    },
  };
  SQLITE_HANDLES.set(storage, db);
  return storage;
}

/**
 * ADR 1235 A2 (architect review) — the SQLite handle behind a storage this
 * process opened, for the edge-coverage test's SQL effect diff ONLY (a whole
 * table snapshot before and after a bespoke delete). Keyed by the storage
 * object, never put on `Storage`, so nothing reaches it by accident; a static
 * check in that test fails if any file under src/ outside storage/ names it.
 * Read-only use only.
 */
const SQLITE_HANDLES = new WeakMap<object, Database.Database>();
export function __sqliteHandleOf(storage: object): Database.Database | undefined {
  return SQLITE_HANDLES.get(storage);
}
/** `openStorage` wraps the adapter (`withEventEra`); the wrapper answers too. */
export function __aliasSqliteHandle(wrapper: object, inner: object): void {
  const db = SQLITE_HANDLES.get(inner);
  if (db) SQLITE_HANDLES.set(wrapper, db);
}

function rowToRelayDeviceSqlite(r: Record<string, unknown>): RelayDeviceRecord {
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

function rowToEgressSqlite(r: Record<string, unknown>): ChatEgressEnvelope {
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

function rowToConnectorSqlite(r: Record<string, unknown>): MessagingConnectorRecord {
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

function rowToSessionSqlite(r: Record<string, unknown>): MessagingSessionRecord {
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

function rowToPolicySqlite(r: Record<string, unknown>): MessagingPolicyRecord {
  return {
    connectorId: r.connector_id as string,
    tenantId: r.tenant_id as string,
    dmPolicy: r.dm_policy as MessagingPolicyRecord['dmPolicy'],
    groupPolicy: r.group_policy as MessagingPolicyRecord['groupPolicy'],
    requireMention: Boolean(r.require_mention),
    updatedAt: r.updated_at as string,
  };
}

function rowToRoutingRuleSqlite(r: Record<string, unknown>): MessagingRoutingRuleRecord {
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

function rowToIdentitySqlite(r: Record<string, unknown>): MessagingIdentityRecord {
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

function rowToPairingSqlite(r: Record<string, unknown>): MessagingPairingRecord {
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

function rowToAllowlistSqlite(r: Record<string, unknown>): MessagingAllowlistEntry {
  return {
    entryId: r.entry_id as string,
    connectorId: r.connector_id as string,
    tenantId: r.tenant_id as string,
    channel: r.channel as MessagingAllowlistEntry['channel'],
    peerId: r.peer_id as string,
    addedAt: r.added_at as string,
  };
}

function rowToTurnSqlite(r: Record<string, unknown>): MessagingTurnRecord {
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

function rowToDeliveryLogSqlite(r: Record<string, unknown>): DeliveryLogRecord {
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

function rowToPushSubscriptionSqlite(r: Record<string, unknown>): PushSubscriptionRecord {
  return {
    subscriptionId: r.subscription_id as string,
    tenantId: r.tenant_id as string,
    userId: (r.user_id as string | null) ?? undefined,
    endpoint: r.endpoint as string,
    p256dhKey: r.p256dh_key as string,
    authKey: r.auth_key as string,
    userAgent: (r.user_agent as string | null) ?? undefined,
    createdAt: r.created_at as string,
    lastUsedAt: (r.last_used_at as string | null) ?? undefined,
  };
}

function rowToNotificationSqlite(r: Record<string, unknown>): NotificationRecord {
  // sqlite stores metadata as a JSON string; parse opportunistically and
  // fall back to undefined on malformed data rather than crashing the list.
  let metadata: Record<string, unknown> | undefined;
  if (typeof r.metadata === 'string' && r.metadata.length > 0) {
    try { metadata = JSON.parse(r.metadata); } catch { metadata = undefined; }
  }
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
    metadata,
    createdAt: r.created_at as string,
    readAt: (r.read_at as string | null) ?? undefined,
    archivedAt: (r.archived_at as string | null) ?? undefined,
  };
}

/** ADR 1222 D6 — run a typed-table statement, mapping a foreign-key refusal
 *  (a deferred key fails at the transaction's COMMIT) to the typed error. */
function sqliteTableFk<T>(table: string, run: () => T): T {
  try {
    return run();
  } catch (err) {
    throw typedTableReferenceError(err, table) ?? err;
  }
}
