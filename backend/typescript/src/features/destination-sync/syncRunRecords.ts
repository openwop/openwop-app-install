/**
 * ADR 1268 — destination-sync run records (option C) and the sub-flag that gates them and the
 * per-sync `enabled` switch.
 *
 * One small row per run, written at each point the host runs a sync: the chat run tool, the
 * governed warehouse load, `advance` (route and workflow verb), and the onward workflow
 * (`prepareOnward` plus a terminal-run hook). When a workflow run exists, the row carries its
 * `workflowRunId` and the UI links to the run for per-node detail and replay; the row itself
 * holds only counts, status and codes.
 *
 * What a row never holds:
 *  - a record body or a subject key (ADR 1268 Q5: per-record drill-down is deferred, so the
 *    collection stays not-subject-keyed);
 *  - a `dropped` count. The read route is `workspace:read`, and ADR 1024 / grade-code L2 keep
 *    that count from readers: it would tell them which subjects were erased (the surface
 *    `prepare` drops it for the same reason). This deviates from the ADR's draft row shape and
 *    is recorded in the ADR's decision note;
 *  - a provider's error text. Only a short code survives (`errorCode`).
 *
 * A recorder failure is logged and never fails the sync (the `moveSlotTo` posture).
 *
 * Retention (ADR 1268 Q4): the newest 100 rows per sync, and nothing older than 90 days,
 * enforced on every write; the 90-day bound is also a kv age-out so a sync that stops running
 * does not keep old rows. Deleting a sync deletes its rows (`deleteSyncRuns`).
 */
import { randomUUID } from 'node:crypto';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { registerKvAgeOut } from '../../host/kvAgeOut.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { getRetentionHold } from '../../host/retentionHold.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('destination-sync.run-records');

/** The sub-flag (a dotted sub-toggle, AND-ed with its parent in code, ADR 0941 D5). Default
 *  OFF everywhere: while off, nothing is written, the read route is 404 and a stored
 *  `enabled: false` is not honoured. */
export const RUN_RECORDS_TOGGLE = 'destination-sync.run-records';
const PARENT_TOGGLE = 'destination-sync';

export const RUNS_KEPT_PER_SYNC = 100;
export const RUN_MAX_AGE_DAYS = 90;
const DAY_MS = 86_400_000;

export type SyncRunSource = 'chat' | 'warehouse-load' | 'onward-workflow' | 'advance';
export type SyncRunStatus =
  | 'started' | 'prepared' | 'completed' | 'failed' | 'cancelled'
  | 'advanced' | 'loaded' | 'requires_approval' | 'dry_run' | 'refused' | 'no_connection' | 'not_configured';

export interface SyncRunCounts {
  prepared?: number;
  loaded?: number;
  failed?: number;
}

export interface SyncRunRecord {
  /** `${tenantId}::${syncId}::${key}` — tenant first (id-prefix keying). */
  runRecordId: string;
  tenantId: string;
  syncId: string;
  source: SyncRunSource;
  status: SyncRunStatus;
  startedAt: string;
  finishedAt?: string;
  counts?: SyncRunCounts;
  /** The workflow run this row belongs to or was written from, when there is one. */
  workflowRunId?: string;
  approvalId?: string;
  /** The watermark after an `advance` (a watermark, not subject data). */
  cursor?: string;
  /** A short machine code, never a provider message. */
  errorCode?: string;
}

// `new DurableCollection` + `declareCollection` (not `defineCollection`), like every other
// feature store, so the source-walking erasure and teardown censuses see it.
const store = new DurableCollection<SyncRunRecord>('cdp:destination-sync-run', (r) => r.runRecordId);
declareCollection('cdp:destination-sync-run', { // ADR 1169 P2
  owner: 'destination-sync',
  description: 'One run of a destination sync: source, status, start and finish times, row counts, the linked workflow run or approval id, the cursor after an advance, and an error code',
  tenantKey: 'id-prefix',
  rowKey: { kind: 'tenant-id', separator: '::' },
  pii: [],
  erasure: 'not-subject-keyed',
  retention: { kind: 'operational', days: RUN_MAX_AGE_DAYS },
  references: [{ field: 'syncId', target: 'cdp:destination-sync', onDelete: 'cascade' }],
  // ADR 1182 P5 — mirrors `SyncRunRecord`. Closed: a field outside this list (a record body,
  // a `dropped` count, a provider message) is a schema violation.
  schema: {
    type: 'object',
    required: ['runRecordId', 'tenantId', 'syncId', 'source', 'status', 'startedAt'],
    additionalProperties: false,
    properties: {
      runRecordId: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      syncId: { type: 'string', minLength: 1 },
      source: { enum: ['chat', 'warehouse-load', 'onward-workflow', 'advance'] },
      status: { enum: ['started', 'prepared', 'completed', 'failed', 'cancelled', 'advanced', 'loaded', 'requires_approval', 'dry_run', 'refused', 'no_connection', 'not_configured'] },
      startedAt: { type: 'string', minLength: 1 },
      finishedAt: { type: 'string', minLength: 1 },
      counts: {
        type: 'object',
        additionalProperties: false,
        properties: {
          prepared: { type: 'integer', minimum: 0 },
          loaded: { type: 'integer', minimum: 0 },
          failed: { type: 'integer', minimum: 0 },
        },
      },
      workflowRunId: { type: 'string', minLength: 1 },
      approvalId: { type: 'string', minLength: 1 },
      cursor: { type: 'string' },
      errorCode: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}$' },
    },
  },
});
registerKvAgeOut({ id: 'cdp:destination-sync-run', prefix: 'hostext:cdp:destination-sync-run:', ttlDays: RUN_MAX_AGE_DAYS, timestampField: 'startedAt' });

/** Same-millisecond rows still sort in write order (a per-process sequence in the key). */
let seq = 0;
const newestFirst = (a: SyncRunRecord, b: SyncRunRecord): number => b.startedAt.localeCompare(a.startedAt) || b.runRecordId.localeCompare(a.runRecordId);

const slicePrefix = (tenantId: string, syncId: string): string => `${tenantId}::${syncId}::`;

/** Both the parent toggle and the sub-flag, resolved per tenant (plan included). Fails
 *  closed: a resolver error reads as off. */
export async function runRecordsEnabled(tenantId: string): Promise<boolean> {
  try {
    const [parent, sub] = await Promise.all([resolveOne(PARENT_TOGGLE, { tenantId }), resolveOne(RUN_RECORDS_TOGGLE, { tenantId })]);
    return parent?.enabled === true && sub?.enabled === true;
  } catch {
    return false;
  }
}

/** ADR 1268 — a sync is refused only when it is stored `enabled: false` AND the sub-flag is
 *  on, so a stored `false` never surprises a tenant that cannot see the switch. */
export async function isSyncDisabled(sync: { tenantId: string; enabled?: boolean }): Promise<boolean> {
  if (sync.enabled !== false) return false;
  return runRecordsEnabled(sync.tenantId);
}

const TERMINAL: ReadonlySet<SyncRunStatus> = new Set(['completed', 'failed', 'cancelled']);
/** A short code only: anything that is not a plain identifier (a provider message) collapses. */
export function safeErrorCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  return /^[a-z][a-z0-9_]{0,63}$/.test(raw) ? raw : 'provider_error';
}

export interface SyncRunEntry {
  source: SyncRunSource;
  status: SyncRunStatus;
  counts?: SyncRunCounts;
  workflowRunId?: string;
  approvalId?: string;
  cursor?: string;
  errorCode?: string;
  finished?: boolean;
  /** Rows written for one workflow run share a key, so the chat tool, `prepareOnward` and the
   *  terminal hook update ONE row. Absent: a new row per call. */
  upsertKey?: string;
}

const rank = (s: SyncRunStatus): number => (TERMINAL.has(s) ? 2 : s === 'prepared' ? 1 : 0);

function merge(prev: SyncRunRecord | null, base: SyncRunRecord): SyncRunRecord {
  if (!prev) return base;
  // Writers of one run's row can land in any order (the run starts before the chat tool
  // writes), so a status never walks back: started < prepared < terminal.
  const status = rank(base.status) >= rank(prev.status) ? base.status : prev.status;
  const counts = { ...(prev.counts ?? {}), ...(base.counts ?? {}) };
  return {
    ...prev,
    ...base,
    // A run the chat started stays a chat run, whichever writer got there first.
    source: base.source === 'chat' ? 'chat' : prev.source,
    startedAt: prev.startedAt,
    status,
    ...(Object.keys(counts).length ? { counts } : {}),
  };
}

async function prune(tenantId: string, syncId: string, now: number): Promise<void> {
  // A tenant under a legal hold keeps every row (the kv age-out honours the hold too).
  if (await getRetentionHold(tenantId)) return;
  const { items } = await store.listByPrefixUpTo(slicePrefix(tenantId, syncId), RUNS_KEPT_PER_SYNC * 3);
  const cutoff = new Date(now - RUN_MAX_AGE_DAYS * DAY_MS).toISOString();
  const sorted = items.filter((r) => r.tenantId === tenantId).sort(newestFirst);
  for (const [i, r] of sorted.entries()) {
    if (i >= RUNS_KEPT_PER_SYNC || r.startedAt < cutoff) await store.delete(r.runRecordId);
  }
}

/**
 * Record one run (or update the run's row, with `upsertKey`). A no-op while the sub-flag is
 * off. Never throws: a recorder failure is logged and the sync goes on.
 */
export async function recordSyncRun(tenantId: string, syncId: string, entry: SyncRunEntry): Promise<void> {
  try {
    if (!syncId || !(await runRecordsEnabled(tenantId))) return;
    const now = Date.now();
    const iso = new Date(now).toISOString();
    const key = entry.upsertKey ?? `${iso}:${String(seq++ % 1_000_000).padStart(6, '0')}:${randomUUID().slice(0, 4)}`;
    const runRecordId = `${slicePrefix(tenantId, syncId)}${key}`;
    const base: SyncRunRecord = {
      runRecordId,
      tenantId,
      syncId,
      source: entry.source,
      status: entry.status,
      startedAt: iso,
      ...(entry.finished || TERMINAL.has(entry.status) ? { finishedAt: iso } : {}),
      ...(entry.counts ? { counts: entry.counts } : {}),
      ...(entry.workflowRunId ? { workflowRunId: entry.workflowRunId } : {}),
      ...(entry.approvalId ? { approvalId: entry.approvalId } : {}),
      ...(entry.cursor !== undefined ? { cursor: entry.cursor } : {}),
      ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
    };
    const prev = entry.upsertKey ? await store.get(runRecordId) : null;
    await store.put(merge(prev && prev.tenantId === tenantId ? prev : null, base));
    await prune(tenantId, syncId, now);
  } catch (err) {
    log.warn('destination_sync_run_record_failed', { tenantId, error: err instanceof Error ? err.message : String(err) });
  }
}

/** The row a workflow run writes to, if one exists (the terminal hook reads it). */
export async function getWorkflowSyncRun(tenantId: string, syncId: string, workflowRunId: string): Promise<SyncRunRecord | null> {
  const row = await store.get(`${slicePrefix(tenantId, syncId)}${workflowRunKey(workflowRunId)}`);
  return row && row.tenantId === tenantId ? row : null;
}

export const workflowRunKey = (workflowRunId: string): string => `wf:${workflowRunId}`;

/** A sync's runs, newest first. Reads only the tenant's own slice; a row naming another
 *  tenant (impossible by key, checked anyway) is dropped. */
export async function listSyncRuns(tenantId: string, syncId: string, limit = 20): Promise<SyncRunRecord[]> {
  const n = Math.min(Math.max(1, Math.floor(limit) || 20), RUNS_KEPT_PER_SYNC);
  const { items } = await store.listByPrefixUpTo(slicePrefix(tenantId, syncId), RUNS_KEPT_PER_SYNC * 3);
  return items
    .filter((r) => r.tenantId === tenantId && r.syncId === syncId)
    .sort(newestFirst)
    .slice(0, n);
}

/** Delete every run row of a sync (the sync was deleted). Runs whatever the sub-flag says. */
export async function deleteSyncRuns(tenantId: string, syncId: string): Promise<number> {
  let removed = 0;
  for (;;) {
    const { items, truncated } = await store.listByPrefixUpTo(slicePrefix(tenantId, syncId), 500);
    let pass = 0;
    for (const r of items) if (await store.delete(r.runRecordId)) pass++;
    removed += pass;
    if (!truncated || pass === 0) return removed;
  }
}

/**
 * ADR 1268 Q3 — the onward workflow's terminal write, as a host terminal-run hook. It keys on
 * the run's own `inputs.syncId` under the run's own tenant, so a run started directly
 * (`POST /runs`) needs no metadata tag: the onward workflow is always started with `syncId` in
 * its inputs (the chain declares it). It writes only:
 *  - into a row that already exists for this run (the chat tool or prepare-onward wrote it),
 *    whatever the workflow (a tenant's own copy of the chain included); or
 *  - a new row for the stock onward workflow id, so a run that failed before prepare-onward
 *    still shows up.
 * A sync id that is not the run tenant's own sync writes nothing.
 */
export interface TerminalRunReader {
  getRun(runId: string): Promise<{ tenantId: string; workflowId: string; inputs: unknown } | null>;
}
export async function recordTerminalSyncRun(
  storage: TerminalRunReader,
  onwardWorkflowId: string,
  syncExists: (tenantId: string, syncId: string) => Promise<boolean>,
  runId: string,
  status: 'completed' | 'failed' | 'cancelled',
): Promise<void> {
  try {
    const run = await storage.getRun(runId);
    if (!run) return;
    const inputs = (run.inputs ?? {}) as { syncId?: unknown };
    const syncId = typeof inputs.syncId === 'string' ? inputs.syncId : '';
    if (!syncId) return;
    const existing = await getWorkflowSyncRun(run.tenantId, syncId, runId);
    if (!existing && run.workflowId !== onwardWorkflowId) return;
    if (!(await syncExists(run.tenantId, syncId))) return;
    await recordSyncRun(run.tenantId, syncId, {
      source: 'onward-workflow', status, finished: true, workflowRunId: runId, upsertKey: workflowRunKey(runId),
    });
  } catch (err) {
    log.warn('destination_sync_terminal_record_failed', { error: err instanceof Error ? err.message : String(err) });
  }
}
