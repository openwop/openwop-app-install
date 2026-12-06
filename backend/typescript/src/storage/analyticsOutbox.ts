/**
 * ADR 1186 (WS14 ANA-1 / ANA-2) — the ONE analytics event schema, and the
 * `analytics_event_outbox` rows the event streams write it into.
 *
 * Named `analytics_event_outbox`, never "outbox": `dispatch_outbox`
 * (`host/runStarter.ts`, `host/runDispatchSweeper.ts`) is the run-dispatch
 * queue, a different concept with a different reader.
 *
 * EXPAND ONLY. Nothing reads the table yet; the exporter (ANA-3) is the first
 * reader. Writes are off unless `OPENWOP_ANALYTICS_OUTBOX=on`.
 *
 * Both adapters import from here, so the row shape, the run-event mapping and
 * the bounds are one definition.
 */
import type { EventRecord } from '../types.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('storage.analytics-outbox');

/** The four streams the plan names. A new stream is a new member here plus a
 *  row in ADR 1186's dedupe-key table, never a free-form string. */
export const ANALYTICS_SOURCES = ['behavioral', 'cdp-collect', 'run-events', 'email-engagement'] as const;
export type AnalyticsSource = (typeof ANALYTICS_SOURCES)[number];

/**
 * One analytics event (ANA-1). Every stream maps to exactly this.
 *
 *  - `subjectRef` is a REFERENCE (`run:<id>`, `visitor:<hash>`, `contact:<id>`),
 *    never an address, a name or a raw identifier the source marks PII.
 *  - `properties` carries only fields the source does not mark PII. A run
 *    event's payload is user content and is never copied (see
 *    `runEventOutboxRow`).
 *  - `dedupeKey` is globally unique (`<source>:…`), so a retried write is a
 *    no-op rather than a second row.
 */
export interface AnalyticsOutboxRow {
  tenantId: string;
  subjectRef: string;
  eventType: string;
  /** ISO-8601. */
  occurredAt: string;
  source: AnalyticsSource;
  properties: Record<string, string | number | boolean | null>;
  dedupeKey: string;
}

/**
 * ADR 1192 (ANA-3) — an outbox row as the exporter reads it back: the D1 row
 * plus the table's own `id` and `created_at`. `occurredAt` and `createdAt` are
 * ISO-8601 on both adapters.
 */
export interface StoredAnalyticsOutboxRow {
  id: string;
  tenantId: string;
  subjectRef: string;
  eventType: string;
  /** ISO-8601. */
  occurredAt: string;
  /** As stored. Validated against `ANALYTICS_SOURCES` at write time; read back
   *  verbatim rather than re-narrowed, so a reader never rewrites history. */
  source: string;
  /** `properties` as JSON text, exactly as stored (the Parquet column is text). */
  propertiesJson: string;
  dedupeKey: string;
  /** ISO-8601. */
  createdAt: string;
  /** `created_at` exactly as the adapter compares it (Postgres keeps
   *  microseconds that `createdAt` rounds away). Opaque: only ever handed back
   *  as `ListPendingAnalyticsOutboxOptions.after.createdAt` (review M2 keyset). */
  cursorCreatedAt: string;
}

/** ADR 1192 review M2 — a dead-lettered row: `exported_at` holds this
 *  sentinel instead of a real time. It is out of the work queue
 *  (`exported_at IS NOT NULL`), never pruned (the prune deletes `exported_at <
 *  now − retention`), still reached by tenant teardown (its `tenant_id` is
 *  untouched), and counted by Data Health. Re-drive by setting `exported_at`
 *  back to NULL. In-row, so no migration. */
export const ANALYTICS_DEAD_LETTER_AT = '9999-12-31T00:00:00.000Z';
/** Any `exported_at` at or after this is a dead letter, not an export time. */
export const ANALYTICS_DEAD_LETTER_FLOOR = '9999-01-01T00:00:00.000Z';

/** ADR 1192 — what the exporter asks the outbox for. `anonHeldBefore` (ISO):
 *  rows of an `anon:` tenant are returned only once their `created_at` is
 *  before it, so the anon→user fold (ADR 1186 D7) can still re-key them. */
export interface ListPendingAnalyticsOutboxOptions {
  limit: number;
  anonHeldBefore?: string;
  /** Keyset paging (review M2): only rows strictly after this
   *  (`created_at`, `id`) position, so a tick walks PAST rows that failed
   *  instead of re-reading them at the head of every batch. */
  after?: { createdAt: string; id: string };
}

/** ADR 1192 — the un-exported backlog, for Data Health. */
export interface AnalyticsOutboxBacklog {
  pending: number;
  /** ISO-8601 `created_at` of the oldest un-exported row; null when none. */
  oldestCreatedAt: string | null;
  /** Rows dead-lettered after repeated export failures (review M2). */
  deadLettered: number;
  /** PQ-4 — `created_at` of the oldest un-exported row of a NON-`anon:` tenant
   *  (those are never held back, so their age is the exporter's real lag).
   *  Absent from an adapter that does not report it. */
  oldestNonAnonCreatedAt?: string | null;
}

/** Bounds on a row. `properties` is a summary, never a payload carrier. */
export const ANALYTICS_OUTBOX_LIMITS = {
  maxPropertiesChars: 4096,
  maxKeyChars: 512,
  maxBatch: 1000,
} as const;

/** Off unless exactly `on`. Read at call time so an env update needs no rebuild
 *  and a test can flip it. */
export function analyticsOutboxEnabled(): boolean {
  return process.env.OPENWOP_ANALYTICS_OUTBOX === 'on';
}

export class AnalyticsOutboxRowError extends Error {
  constructor(readonly field: string, reason: string) {
    super(`analytics_event_outbox: ${field} ${reason}`);
    this.name = 'AnalyticsOutboxRowError';
  }
}

/** Closed-world check of a row before it is written. Throws, never repairs. */
export function validateAnalyticsOutboxRow(row: AnalyticsOutboxRow): void {
  const nonEmpty = (field: string, v: unknown): void => {
    if (typeof v !== 'string' || v.length === 0) throw new AnalyticsOutboxRowError(field, 'must be a non-empty string');
    if (v.length > ANALYTICS_OUTBOX_LIMITS.maxKeyChars) throw new AnalyticsOutboxRowError(field, `exceeds ${ANALYTICS_OUTBOX_LIMITS.maxKeyChars} chars`);
  };
  nonEmpty('tenantId', row.tenantId);
  nonEmpty('subjectRef', row.subjectRef);
  nonEmpty('eventType', row.eventType);
  nonEmpty('dedupeKey', row.dedupeKey);
  if (!(ANALYTICS_SOURCES as readonly string[]).includes(row.source)) throw new AnalyticsOutboxRowError('source', `is not one of ${ANALYTICS_SOURCES.join(', ')}`);
  if (!row.dedupeKey.startsWith(`${row.source}:`)) throw new AnalyticsOutboxRowError('dedupeKey', `must start with "${row.source}:"`);
  if (typeof row.occurredAt !== 'string' || Number.isNaN(Date.parse(row.occurredAt))) throw new AnalyticsOutboxRowError('occurredAt', 'must be an ISO-8601 timestamp');
  if (row.properties === null || typeof row.properties !== 'object' || Array.isArray(row.properties)) throw new AnalyticsOutboxRowError('properties', 'must be an object');
  for (const [k, v] of Object.entries(row.properties)) {
    if (v !== null && typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') throw new AnalyticsOutboxRowError(`properties.${k}`, 'must be a scalar');
  }
  if (JSON.stringify(row.properties).length > ANALYTICS_OUTBOX_LIMITS.maxPropertiesChars) throw new AnalyticsOutboxRowError('properties', `exceeds ${ANALYTICS_OUTBOX_LIMITS.maxPropertiesChars} chars`);
}

/**
 * ADR 1186 D3a — the run-event types that are analytics events. Everything
 * else (`output.chunk` stream deltas, `reasoning.delta`, cost ticks,
 * `node.started`, host messages, …) is execution telemetry: it stays in the
 * event log and writes NO outbox row. That keeps the hot streaming path (one
 * append per delta, inside the per-run advisory lock) free of a second insert.
 *
 * The set is the run/node/interrupt LIFECYCLE: outcomes a funnel or a
 * success-rate report counts. Both era spellings are listed where they differ
 * (`schemas/v2/event-codemap.json`), because the row carries the STORED
 * spelling and an era-2 log stores v1 names. A new member is an ADR 1186 edit.
 */
export const RUN_EVENT_ANALYTICS_TYPES: ReadonlySet<string> = new Set([
  'run.started',
  'run.completed',
  'run.failed',
  'run.cancelled',
  'run.dead_lettered', 'run.dead-lettered',
  'node.completed',
  'node.failed',
  'interrupt.requested',
  'interrupt.resolved',
]);

/**
 * ADR 1186 D3b — per-append options. `analytics: 'skip'` marks an append that
 * is not a new business event: the `:fork` prefix copy (`routes/runs.ts`),
 * which re-appends the source run's events under fresh event ids. Without it
 * every fork wrote a second analytics row for each copied event, and the
 * dedupe key could not catch it (the copy's `eventId` is new).
 */
export interface AppendEventOptions {
  analytics?: 'skip';
}

/**
 * The run-event mapping, or `null` when the event is not an analytics event
 * (`RUN_EVENT_ANALYTICS_TYPES`). The tenant is NOT taken from the caller: both
 * adapters read it from the run row inside the append's transaction, the same
 * way the `events.tenant_id` stamp is read (ADR 1165), so an outbox row can
 * never disagree with its run. An event whose run row is missing, or whose run
 * is a `replay` fork (a deterministic re-execution of events the source run
 * already recorded), writes no outbox row; both rules live in the adapters'
 * SQL because they read the run row.
 *
 * The payload is deliberately absent: it holds prompts, model output and form
 * input, and the event log already keeps it under the run's own lifecycle.
 */
export function runEventOutboxRow(e: Pick<EventRecord, 'eventId' | 'runId' | 'sequence' | 'type' | 'nodeId' | 'timestamp'>): Omit<AnalyticsOutboxRow, 'tenantId'> | null {
  if (!RUN_EVENT_ANALYTICS_TYPES.has(e.type)) return null;
  return {
    subjectRef: `run:${e.runId}`,
    eventType: e.type,
    occurredAt: e.timestamp,
    source: 'run-events',
    properties: { runId: e.runId, sequence: e.sequence, eventId: e.eventId, ...(e.nodeId ? { nodeId: e.nodeId } : {}) },
    dedupeKey: `run-events:${e.eventId}`,
  };
}

// ── D6 — the pending-row cap ─────────────────────────────────────────────

export const ANALYTICS_OUTBOX_DEFAULT_MAX_PENDING = 1_000_000;
/** How stale the cached pending count may get before a writer re-reads it. */
export const ANALYTICS_OUTBOX_COUNT_TTL_MS = 60_000;
const LOG_EVERY_MS = 60_000;

/** `OPENWOP_ANALYTICS_OUTBOX_MAX_PENDING`, a positive integer; anything else
 *  reads as the default. Read at call time. */
export function analyticsOutboxMaxPending(): number {
  const raw = process.env.OPENWOP_ANALYTICS_OUTBOX_MAX_PENDING;
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : ANALYTICS_OUTBOX_DEFAULT_MAX_PENDING;
}

/** Process-wide counters of rows NOT written. Never reset in production. */
const dropped = { full: 0, error: 0, invalid: 0 };
export function analyticsOutboxDropStats(): { full: number; error: number; invalid: number } {
  return { ...dropped };
}

/** The tenant a run-event row is validated with before the adapters' SQL reads
 *  the real one from the run row (it is never written). */
const RUN_ROW_TENANT_PLACEHOLDER = 'tenant-from-run-row';

/**
 * grade-code ANA-A — validate ONE run-event row before it joins a write. A row
 * that fails `validateAnalyticsOutboxRow` (a bad timestamp, an oversized key) is
 * skipped, counted (`invalid`) and logged, so one bad event never drops the rows
 * of the rest of its batch (the whole insert used to fail at the database and
 * roll back to its savepoint). Never throws.
 */
export function admitRunEventOutboxRow(row: Omit<AnalyticsOutboxRow, 'tenantId'>): boolean {
  try {
    validateAnalyticsOutboxRow({ ...row, tenantId: RUN_ROW_TENANT_PLACEHOLDER });
    return true;
  } catch (err) {
    dropped.invalid += 1;
    log.warn('analytics_outbox_row_invalid', {
      eventType: row.eventType,
      field: err instanceof AnalyticsOutboxRowError ? err.field : undefined,
      invalidTotal: dropped.invalid,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** Bumped by the test seam so every budget re-reads its count. */
let budgetGeneration = 0;

/**
 * One per storage instance. Holds a CACHED count of un-exported rows, re-read
 * at most once a minute (`ANALYTICS_OUTBOX_COUNT_TTL_MS`) and advanced by each
 * insert in between, so the cap costs one indexed `COUNT(*)` a minute, never
 * one per append. Over the cap a write is skipped, counted, and logged
 * `analytics_outbox_full` at most once a minute; at 80 % it logs
 * `analytics_outbox_backlog` at most once a minute. The check is per call, so
 * one call may overshoot the cap by at most its own rows (≤ `maxBatch`).
 */
export class AnalyticsOutboxBudget {
  private pending = 0;
  private refreshedAt = -Infinity;
  private generation = budgetGeneration;
  private inflight: Promise<void> | null = null;
  private lastFullLog = -Infinity;
  private lastBacklogLog = -Infinity;

  constructor(private readonly now: () => number = Date.now) {}

  private stale(): boolean {
    return this.generation !== budgetGeneration || this.now() - this.refreshedAt >= ANALYTICS_OUTBOX_COUNT_TTL_MS;
  }

  private set(count: number): void {
    this.pending = count;
    this.refreshedAt = this.now();
    this.generation = budgetGeneration;
  }

  /** Re-read the count if it is stale. A failed read keeps the old value and
   *  retries on the next call; it never fails the caller's write. */
  async refresh(count: () => Promise<number>): Promise<void> {
    if (!this.stale()) return;
    if (!this.inflight) {
      this.inflight = count()
        .then((c) => this.set(c))
        .catch((err: unknown) => log.warn('analytics_outbox_count_failed', { error: err instanceof Error ? err.message : String(err) }))
        .finally(() => { this.inflight = null; });
    }
    await this.inflight;
  }

  /** SQLite: the same, synchronously. */
  refreshSync(count: () => number): void {
    if (!this.stale()) return;
    try { this.set(count()); } catch (err) {
      log.warn('analytics_outbox_count_failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** May `rows` new rows be written? Skips (and counts) when at the cap. */
  admit(rows: number): boolean {
    const cap = analyticsOutboxMaxPending();
    const t = this.now();
    if (this.pending >= cap) {
      dropped.full += rows;
      if (t - this.lastFullLog >= LOG_EVERY_MS) {
        this.lastFullLog = t;
        log.warn('analytics_outbox_full', { pending: this.pending, cap, droppedTotal: dropped.full });
      }
      return false;
    }
    if (this.pending >= cap * 0.8 && t - this.lastBacklogLog >= LOG_EVERY_MS) {
      this.lastBacklogLog = t;
      log.warn('analytics_outbox_backlog', { pending: this.pending, cap });
    }
    return true;
  }

  /** Advance the cached count by rows actually inserted. */
  record(inserted: number): void {
    this.pending += inserted;
  }
}

/** L2 — an outbox insert that failed was rolled back to its savepoint; the
 *  event it describes still commits. Counted and logged, never thrown. */
export function noteAnalyticsOutboxInsertFailed(rows: number, err: unknown): void {
  dropped.error += rows;
  log.error('analytics_outbox_insert_failed', { rows, droppedTotal: dropped.error, error: err instanceof Error ? err.message : String(err) });
}

/** Test seam: every budget re-reads its count on its next write. */
export function __refreshAnalyticsOutboxBudgetsForTests(): void {
  budgetGeneration++;
}

/** Test seam, two phases, both INSIDE the append transaction:
 *   - `insert` runs inside the outbox SAVEPOINT, after the insert: a throw
 *     there is an outbox failure (the row is dropped, the event commits).
 *   - `after` runs after the savepoint is released: a throw there fails the
 *     append, so the event AND its outbox row roll back together.
 *  Never set in production code. */
export type AnalyticsOutboxFaultPhase = 'insert' | 'after';
let fault: ((phase: AnalyticsOutboxFaultPhase) => void) | null = null;
export function __setAnalyticsOutboxFaultForTests(fn: ((phase: AnalyticsOutboxFaultPhase) => void) | null): void {
  fault = fn;
}
export function runAnalyticsOutboxFault(phase: AnalyticsOutboxFaultPhase): void {
  fault?.(phase);
}
