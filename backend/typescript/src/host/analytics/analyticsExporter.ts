/**
 * ADR 1192 (ANA-3) — drain `analytics_event_outbox` (ADR 1186) into Parquet
 * files, one per (day, tenant) partition per batch.
 *
 * THE CONTRACT
 *  - AT LEAST ONCE. Rows are read (not claimed), written, UPLOADED, and only
 *    then stamped `exported_at`. A crash, a failed stamp or a lost lease after
 *    an upload re-exports the same rows in a later batch, into a different part
 *    file. Every row carries its `dedupe_key` (the event's own identity, ADR
 *    1186 D4) and every read deduplicates on it (`analyticsQuery`).
 *  - MARK AFTER UPLOAD, per partition. A partition whose write or upload fails
 *    leaves its rows un-exported for the next batch; the partitions that did
 *    upload are stamped.
 *  - ONE EXPORTER AT A TIME, by a cross-instance lease (a `host_ext_kv` row
 *    taken by compare-and-swap, the ADR 1164 backfill pattern). This resolves
 *    ADR 1186's open question (lease vs `FOR UPDATE SKIP LOCKED`): a lease, so
 *    both adapters behave alike and no row lock is held across an upload.
 *  - NEVER IN THE WRITERS' PATH. It runs on its own unref'd timer, reads with
 *    plain statements, and every failure is logged and retried later. A stalled
 *    exporter only grows the backlog, which ADR 1186 D6's cap bounds.
 *  - BOUNDED. `OPENWOP_ANALYTICS_EXPORT_BATCH` rows per batch (≤ 1000),
 *    `OPENWOP_ANALYTICS_EXPORT_MAX_BATCHES` batches per tick, a pause between
 *    batches, and a tick every `OPENWOP_ANALYTICS_EXPORT_INTERVAL_MS` (so a
 *    trickle is flushed at least that often, a burst at most N rows at a time).
 *  - SWITCH. `OPENWOP_ANALYTICS_EXPORT=off|on`; unset (`auto`) means on when
 *    the engine loads AND the store is durable (review H2: `auto` never writes
 *    to a disk that a restart wipes, because the rows it stamps would be lost
 *    with the files). When off, the files already written are inert.
 *  - POISON ROWS DO NOT BLOCK (review M2). A tick pages through the queue by
 *    keyset, so rows that failed are walked past, not re-read at the head of
 *    every batch. A row-specific failure (an unplaceable timestamp, or a
 *    partition that failed while another partition of the same batch
 *    succeeded) counts an attempt; after `OPENWOP_ANALYTICS_EXPORT_MAX_ATTEMPTS`
 *    (5) the row is dead-lettered (`ANALYTICS_DEAD_LETTER_AT`). A batch in
 *    which EVERY partition failed is systemic (the store or engine is down)
 *    and counts nothing, so an outage never dead-letters the backlog.
 *  - TEARDOWN WINS (review M4). Before a batch is stamped, the tenants that
 *    still own its rows are re-read; a partition whose tenant was torn down
 *    meanwhile has its late file deleted, not stamped. Tenant teardown deletes
 *    the tenant's whole prefix through a registered purge hook.
 *
 * GRADE FIXES (2026-11-29, ADR 1192 correction):
 *  - PQ-1: the anon→user fold (`routes/migrate.ts`) purges the anon tenant's
 *    files, and a daily sweep purges `anon:` prefixes that no longer have an
 *    anchor (`sweepOrphanAnalyticsPrefixes`).
 *  - PQ-2: the interval worker names its job (`analytics-export`).
 *  - PQ-3: one engine slot shared with queries; a tick that cannot take it
 *    waits for the next tick.
 *  - PQ-5: the purge deletes the tenant's outbox rows FIRST, then its prefix in
 *    every store location this install has written to.
 *  - PQ-7: held `anon:` rows alone do not wake the exporter.
 *  - GEN-W3-9: each partition's file is named after its own rows.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Storage } from '../../storage/storage.js';
import type { StoredAnalyticsOutboxRow } from '../../storage/analyticsOutbox.js';
import { ANALYTICS_DEAD_LETTER_AT, ANALYTICS_OUTBOX_LIMITS } from '../../storage/analyticsOutbox.js';
import { createLogger } from '../../observability/logger.js';
import { runUnderWorkerContract } from '../../storage/eventEraAdapter.js';
import { hostExtStorage, registerTenantPurgeHook } from '../hostExtPersistence.js';
import { getRetentionHold, listHeldTenantsFrom } from '../retentionHold.js';
import { declarePurgeHook } from '../dataCatalog.js';
import { registerSubjectEraser, type SubjectEraseReport } from '../subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../subjectExport.js';
import { subjectKeyForms } from '../subjectErasureRedaction.js';
import { loadAnalyticsEngine, tryAcquireAnalyticsEngineSlot, type AnalyticsEngine, type AnalyticsEngineStatus, type AnalyticsParquetRow } from './analyticsEngine.js';
import { createLocalAnalyticsStore, deleteAnalyticsPrefix, makeExportScratchDir, resolveAnalyticsStorePlan, type AnalyticsFileStore } from './analyticsFileStore.js';
import { ANALYTICS_ROOTS, batchIdFor, decodeTenantSegment, newBatchId, partFileDayFor, partFileKey, partitionPrefix, rollupDayPrefix, tenantPrefix, tenantPrefixes, utcDay } from './analyticsLayout.js';
import { analyticsQueryLimits, forgetAnalyticsQueryCache } from './analyticsQuery.js';

const log = createLogger('analytics.exporter');

export const ANALYTICS_EXPORT_STATE_KEY = 'analytics_export_state';
export const ANALYTICS_EXPORT_LEASE_KEY = 'analytics-export-lease';

export type AnalyticsExportSwitch = 'on' | 'off' | 'auto';

/** `OPENWOP_ANALYTICS_EXPORT`: exactly `off` or `on`; anything else is `auto`
 *  (on when the engine loads). Read at call time. */
export function analyticsExportSwitch(env: NodeJS.ProcessEnv = process.env): AnalyticsExportSwitch {
  const v = (env.OPENWOP_ANALYTICS_EXPORT ?? '').trim().toLowerCase();
  return v === 'off' ? 'off' : v === 'on' ? 'on' : 'auto';
}

const envInt = (env: NodeJS.ProcessEnv, name: string, fallback: number, min = 1): number => {
  const n = Number(env[name]);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
};

export interface AnalyticsExportSettings {
  batchSize: number;
  maxBatchesPerTick: number;
  pauseMs: number;
  intervalMs: number;
  leaseMs: number;
  /** Hours an `anon:` tenant's rows wait before export, so the anon→user fold
   *  can re-key them first (ADR 1186 D7). 0 = no hold. */
  anonHoldHours: number;
  /** Days an EXPORTED row stays in the outbox (ADR 1186 D6). */
  retainDays: number;
  /** Row-specific failures before a row is dead-lettered (review M2). */
  maxAttempts: number;
  /** Wall-clock budget for one prune pass (review M7). */
  pruneBudgetMs: number;
}

export function analyticsExportSettings(env: NodeJS.ProcessEnv = process.env): AnalyticsExportSettings {
  return {
    batchSize: Math.min(envInt(env, 'OPENWOP_ANALYTICS_EXPORT_BATCH', 500), ANALYTICS_OUTBOX_LIMITS.maxBatch),
    maxBatchesPerTick: envInt(env, 'OPENWOP_ANALYTICS_EXPORT_MAX_BATCHES', 20),
    pauseMs: envInt(env, 'OPENWOP_ANALYTICS_EXPORT_PAUSE_MS', 500, 0),
    intervalMs: envInt(env, 'OPENWOP_ANALYTICS_EXPORT_INTERVAL_MS', 60_000),
    leaseMs: envInt(env, 'OPENWOP_ANALYTICS_EXPORT_LEASE_MS', 120_000),
    anonHoldHours: envInt(env, 'OPENWOP_ANALYTICS_EXPORT_ANON_HOLD_HOURS', 24, 0),
    retainDays: envInt(env, 'OPENWOP_ANALYTICS_OUTBOX_RETAIN_DAYS', 7),
    maxAttempts: envInt(env, 'OPENWOP_ANALYTICS_EXPORT_MAX_ATTEMPTS', 5),
    pruneBudgetMs: envInt(env, 'OPENWOP_ANALYTICS_PRUNE_BUDGET_MS', 10_000),
  };
}

/**
 * PQ-4 — is the export behind? Lag is measured on the oldest NON-anon pending
 * row against twice the export interval (those rows are never held). `anon:`
 * rows wait out the fold hold on purpose, so for them "behind" means older than
 * the hold plus two intervals. A backlog that does not report the non-anon age
 * falls back to the old rule (oldest row vs the hold plus an hour). One rule for
 * the Data Health check and the ADR 1226 D2 dashboard switch.
 */
export function analyticsExportLag(
  backlog: { pending: number; oldestCreatedAt?: string | null; oldestNonAnonCreatedAt?: string | null },
  settings: Pick<AnalyticsExportSettings, 'intervalMs' | 'anonHoldHours'>,
  now: Date,
): { behind: boolean; waitedMs: number } {
  const ageMs = (iso: string | null | undefined): number => (iso ? now.getTime() - Date.parse(iso) : 0);
  const nonAnonMs = ageMs(backlog.oldestNonAnonCreatedAt);
  const oldestMs = ageMs(backlog.oldestCreatedAt);
  const behind = backlog.oldestNonAnonCreatedAt !== undefined
    ? nonAnonMs > 2 * settings.intervalMs || oldestMs > settings.anonHoldHours * 3_600_000 + 2 * settings.intervalMs
    : oldestMs > (settings.anonHoldHours + 1) * 3_600_000;
  const waitedMs = Math.max(nonAnonMs, backlog.oldestNonAnonCreatedAt !== undefined ? oldestMs - settings.anonHoldHours * 3_600_000 : oldestMs);
  return { behind: backlog.pending > 0 && behind, waitedMs };
}

export interface AnalyticsExportState {
  lastExportAt: string | null;
  lastBatchId: string | null;
  rowsExported: number;
  filesWritten: number;
  lastError: string | null;
  lastErrorAt: string | null;
  lastPruneAt: string | null;
  /** Rows this install has dead-lettered (review M2). */
  rowsDeadLettered: number;
  /** Late files deleted because their tenant was torn down (review M4). */
  lateFilesDeleted: number;
  /** PQ-5 — every LOCAL store directory this install has exported to, so a
   *  purge reaches files written before the store changed. At most
   *  `STORE_LOCATIONS_MAX`. (A blob store is the one the install resolves now;
   *  a switched-away blob backend is logged as unreachable by the purge.) */
  storeLocations: Array<{ kind: 'local' | 'blob'; location: string }>;
  /** PQ-1 — when the orphan-prefix sweep last ran. */
  lastOrphanSweepAt: string | null;
  /** PQ-9 — the tenant segment the last capped sweep stopped after; the next
   *  sweep resumes past it. Null = start from the top. */
  orphanSweepAfter: string | null;
}

const EMPTY_STATE: AnalyticsExportState = { lastExportAt: null, lastBatchId: null, rowsExported: 0, filesWritten: 0, lastError: null, lastErrorAt: null, lastPruneAt: null, rowsDeadLettered: 0, lateFilesDeleted: 0, storeLocations: [], lastOrphanSweepAt: null, orphanSweepAfter: null };
const STORE_LOCATIONS_MAX = 10;

function parseStoreLocations(v: unknown): Array<{ kind: 'local' | 'blob'; location: string }> {
  if (!Array.isArray(v)) return [];
  const out: Array<{ kind: 'local' | 'blob'; location: string }> = [];
  for (const e of v) {
    if (e === null || typeof e !== 'object' || !('kind' in e) || !('location' in e)) continue;
    const { kind, location } = e;
    if ((kind === 'local' || kind === 'blob') && typeof location === 'string' && location.length > 0) out.push({ kind, location });
  }
  return out.slice(-STORE_LOCATIONS_MAX);
}

export async function readAnalyticsExportState(storage: Storage): Promise<AnalyticsExportState> {
  const raw = await storage.getAppMeta(ANALYTICS_EXPORT_STATE_KEY);
  if (!raw) return { ...EMPTY_STATE, storeLocations: [] };
  try {
    const v: unknown = JSON.parse(raw);
    if (v === null || typeof v !== 'object') return { ...EMPTY_STATE, storeLocations: [] };
    const get = (k: keyof AnalyticsExportState): unknown => (k in v ? Object.getOwnPropertyDescriptor(v, k)?.value : undefined);
    const str = (k: keyof AnalyticsExportState): string | null => { const x = get(k); return typeof x === 'string' ? x : null; };
    const num = (k: keyof AnalyticsExportState): number => { const x = get(k); return typeof x === 'number' && Number.isFinite(x) ? x : 0; };
    return {
      lastExportAt: str('lastExportAt'), lastBatchId: str('lastBatchId'),
      rowsExported: num('rowsExported'), filesWritten: num('filesWritten'),
      lastError: str('lastError'), lastErrorAt: str('lastErrorAt'), lastPruneAt: str('lastPruneAt'),
      rowsDeadLettered: num('rowsDeadLettered'), lateFilesDeleted: num('lateFilesDeleted'),
      storeLocations: parseStoreLocations(get('storeLocations')), lastOrphanSweepAt: str('lastOrphanSweepAt'),
      orphanSweepAfter: str('orphanSweepAfter'),
    };
  } catch { return { ...EMPTY_STATE, storeLocations: [] }; }
}

async function writeState(storage: Storage, state: AnalyticsExportState): Promise<void> {
  await storage.setAppMeta(ANALYTICS_EXPORT_STATE_KEY, JSON.stringify(state));
}

// ── lease (the ADR 1164 shape) ──────────────────────────────────────────────

interface Lease { holder: string; expiresAt: number }
const HOLDER = randomUUID();

/** Narrow a stored lease (review L7): anything not exactly `{ holder: string,
 *  expiresAt: finite number }` is no lease, and so takeable. */
export function parseLease(raw: string): Lease | null {
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (v === null || typeof v !== 'object' || !('holder' in v) || !('expiresAt' in v)) return null;
  const { holder, expiresAt } = v;
  return typeof holder === 'string' && typeof expiresAt === 'number' && Number.isFinite(expiresAt) ? { holder, expiresAt } : null;
}

/** ADR 1226 D3 — the same lease shape under another key (the rollup builder's). */
export async function acquireAnalyticsLease(storage: Storage, key: string, leaseMs: number, now: number, holder: string = HOLDER): Promise<string | null> {
  const current = await storage.kvGet(key);
  if (current !== null) {
    const lease = parseLease(current);
    if (lease && lease.holder !== holder && lease.expiresAt > now) return null;
  }
  const next = JSON.stringify({ holder, expiresAt: now + leaseMs } satisfies Lease);
  const { swapped } = await storage.kvCompareAndSwap(key, current, next);
  return swapped ? next : null;
}

async function acquireLease(storage: Storage, leaseMs: number, now: number): Promise<string | null> {
  const current = await storage.kvGet(ANALYTICS_EXPORT_LEASE_KEY);
  if (current !== null) {
    const lease = parseLease(current);
    if (lease && lease.holder !== HOLDER && lease.expiresAt > now) return null;
  }
  const next = JSON.stringify({ holder: HOLDER, expiresAt: now + leaseMs } satisfies Lease);
  const { swapped } = await storage.kvCompareAndSwap(ANALYTICS_EXPORT_LEASE_KEY, current, next);
  return swapped ? next : null;
}

async function renewLease(storage: Storage, held: string, leaseMs: number, now: number): Promise<string | null> {
  const next = JSON.stringify({ holder: HOLDER, expiresAt: now + leaseMs } satisfies Lease);
  const { swapped } = await storage.kvCompareAndSwap(ANALYTICS_EXPORT_LEASE_KEY, held, next);
  return swapped ? next : null;
}

// ── attempts and dead letters (review M2) ───────────────────────────────────

export const ANALYTICS_EXPORT_ATTEMPTS_KEY = 'analytics_export_attempts';
/** The attempts map holds only rows that are failing now; this bounds it. */
const ATTEMPTS_MAX_ENTRIES = 10_000;

async function readAttempts(storage: Storage): Promise<Map<string, number>> {
  const raw = await storage.getAppMeta(ANALYTICS_EXPORT_ATTEMPTS_KEY);
  const out = new Map<string, number>();
  if (!raw) return out;
  try {
    const v: unknown = JSON.parse(raw);
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      for (const [k, n] of Object.entries(v)) if (typeof n === 'number' && Number.isFinite(n) && n > 0) out.set(k, n);
    }
  } catch { /* a corrupt map restarts the count; it never blocks the export */ }
  return out;
}

async function writeAttempts(storage: Storage, attempts: Map<string, number>): Promise<void> {
  while (attempts.size > ATTEMPTS_MAX_ENTRIES) {
    const oldest = attempts.keys().next().value;
    if (oldest === undefined) break;
    attempts.delete(oldest);
  }
  await storage.setAppMeta(ANALYTICS_EXPORT_ATTEMPTS_KEY, JSON.stringify(Object.fromEntries(attempts)));
}

/** Count one attempt for each of `ids`; dead-letter those that reach the
 *  limit. Returns how many were dead-lettered. Never throws. */
async function recordRowFailures(storage: Storage, ids: readonly string[], maxAttempts: number): Promise<number> {
  if (ids.length === 0) return 0;
  try {
    const attempts = await readAttempts(storage);
    const dead: string[] = [];
    for (const id of ids) {
      const n = (attempts.get(id) ?? 0) + 1;
      attempts.delete(id); // re-insert: the map's order is "most recently failed last"
      if (n >= maxAttempts) dead.push(id); else attempts.set(id, n);
    }
    let deadLettered = 0;
    if (dead.length > 0) {
      deadLettered = (await storage.markAnalyticsOutboxExported(dead, ANALYTICS_DEAD_LETTER_AT)).updated;
      log.error('analytics_export_dead_lettered', { rows: deadLettered, ids: dead.slice(0, 5), maxAttempts });
    }
    await writeAttempts(storage, attempts);
    return deadLettered;
  } catch (err) {
    log.warn('analytics_export_attempts_failed', { error: err instanceof Error ? err.message : String(err) });
    return 0;
  }
}

/** Forget the attempts of rows that have now exported. Never throws. */
async function clearAttempts(storage: Storage, ids: readonly string[]): Promise<void> {
  try {
    const attempts = await readAttempts(storage);
    if (attempts.size === 0) return;
    let changed = false;
    for (const id of ids) if (attempts.delete(id)) changed = true;
    if (changed) await writeAttempts(storage, attempts);
  } catch { /* best effort: a stale entry only makes a later failure count one more */ }
}

// ── one batch ────────────────────────────────────────────────────────────────

export interface ExportBatchResult {
  batchId: string;
  rowsRead: number;
  /** Rows whose partition uploaded AND whose `exported_at` was stamped. */
  rowsMarked: number;
  filesWritten: number;
  /** Partitions (`day/tenant`) whose write or upload failed; their rows stay
   *  un-exported. */
  failedPartitions: string[];
  /** True when every partition of a non-empty batch failed (store or engine
   *  down): no attempt was counted. */
  systemicFailure: boolean;
  /** Rows dead-lettered by this batch. */
  rowsDeadLettered: number;
  /** Uploaded files deleted because their tenant was torn down meanwhile. */
  lateFilesDeleted: number;
  /** The keyset position after the last row read; the next batch starts here. */
  cursor: { createdAt: string; id: string } | null;
  /** The lease was lost mid-batch; the remaining partitions were not uploaded. */
  lostLease: boolean;
  /** PQ-8 — the engine slot was taken (a query held it): nothing was written,
   *  marked or counted; the rows stay pending for the next batch. */
  engineBusy?: boolean;
}

export interface AnalyticsExportDeps {
  storage: Storage;
  engine: AnalyticsEngine;
  store: AnalyticsFileStore;
  /** PQ-8 / PQ-N4 — take the shared engine slot for the Parquet writes only
   *  (released before the uploads). Null = busy. Absent = no slot (tests). */
  acquireEngineSlot?: () => (() => void) | null;
  now?: () => Date;
  /** Where Parquet is written before upload (default: the OS temp dir). */
  scratchRoot?: string;
}

export interface ExportBatchOptions {
  /** Keyset position to read after (review M2). */
  after?: { createdAt: string; id: string };
  /** Called before each partition's upload (review L1). False = the lease is
   *  lost: stop uploading. */
  renewLease?: () => Promise<boolean>;
}

function toParquetRow(r: StoredAnalyticsOutboxRow, batchId: string): AnalyticsParquetRow {
  return {
    eventId: r.id, dedupeKey: r.dedupeKey, tenantId: r.tenantId, subjectRef: r.subjectRef,
    eventType: r.eventType, source: r.source, occurredAt: r.occurredAt, propertiesJson: r.propertiesJson,
    batchId, outboxCreatedAt: r.createdAt,
  };
}

/** Group rows by (UTC day of `occurredAt`, tenant). A row whose timestamp does
 *  not parse cannot be placed; it is reported, never silently dropped. */
export function partitionRows(rows: readonly StoredAnalyticsOutboxRow[]): { partitions: Map<string, { day: string; tenantId: string; rows: StoredAnalyticsOutboxRow[] }>; unplaceable: StoredAnalyticsOutboxRow[] } {
  const partitions = new Map<string, { day: string; tenantId: string; rows: StoredAnalyticsOutboxRow[] }>();
  const unplaceable: StoredAnalyticsOutboxRow[] = [];
  for (const r of rows) {
    let day: string;
    try { day = utcDay(r.occurredAt); } catch { unplaceable.push(r); continue; }
    const k = `${day}\u0000${r.tenantId}`;
    const p = partitions.get(k);
    if (p) p.rows.push(r); else partitions.set(k, { day, tenantId: r.tenantId, rows: [r] });
  }
  return { partitions, unplaceable };
}

/**
 * Export ONE batch: read up to `batchSize` pending rows after `opts.after`,
 * write every (day, tenant) partition's Parquet file in ONE engine call (one
 * call per partition only if that fails, to find the bad one), upload each
 * (renewing the lease before each), re-check that each partition's tenant
 * still exists, then stamp the rows of the partitions that uploaded. Throws
 * only if the READ or the STAMP fails; a failed partition is reported in
 * `failedPartitions` and its rows stay pending.
 */
export async function exportAnalyticsBatch(deps: AnalyticsExportDeps, settings: AnalyticsExportSettings, opts: ExportBatchOptions = {}): Promise<ExportBatchResult> {
  const now = deps.now ?? (() => new Date());
  const t = now();
  const anonHeldBefore = settings.anonHoldHours > 0 ? new Date(t.getTime() - settings.anonHoldHours * 3_600_000).toISOString() : undefined;
  const rows = await deps.storage.listPendingAnalyticsOutbox({ limit: settings.batchSize, ...(anonHeldBefore ? { anonHeldBefore } : {}), ...(opts.after ? { after: opts.after } : {}) });
  // GEN-W3-9 — deterministic: the batch's own rows name it (and each partition's
  // file is named after that partition's rows, below).
  const batchId = batchIdFor(rows, t);
  const last = rows.at(-1);
  const result: ExportBatchResult = {
    batchId, rowsRead: rows.length, rowsMarked: 0, filesWritten: 0, failedPartitions: [], systemicFailure: false,
    rowsDeadLettered: 0, lateFilesDeleted: 0, cursor: last ? { createdAt: last.cursorCreatedAt, id: last.id } : null, lostLease: false,
  };
  if (rows.length === 0) return result;

  const { partitions, unplaceable } = partitionRows(rows);
  if (unplaceable.length > 0) {
    // `occurredAt` is validated at write time (ADR 1186 D1), so this is
    // corruption. Row-specific by definition: each read counts an attempt,
    // and the row is dead-lettered after `maxAttempts`.
    log.error('analytics_export_unplaceable_rows', { count: unplaceable.length, ids: unplaceable.slice(0, 5).map((r) => r.id) });
  }

  const parts = [...partitions.values()].map((p, n) => {
    const partId = batchIdFor(p.rows, t);
    return { ...p, partId, key: partFileKey(p.day, p.tenantId, partId), local: '', n, written: false };
  });
  // PQ-8 / PQ-N4 — the engine slot is held for the writes alone, never for the
  // uploads, the pauses or the rest of the tick: a query is refused only while
  // the engine is actually in use.
  const releaseSlot = deps.acquireEngineSlot ? deps.acquireEngineSlot() : (): void => {};
  if (releaseSlot === null) { result.engineBusy = true; return result; }
  let scratch: Awaited<ReturnType<typeof makeExportScratchDir>>;
  try {
    scratch = await makeExportScratchDir(deps.scratchRoot);
  } catch (err) {
    releaseSlot();
    throw err;
  }
  const uploaded: typeof parts = [];
  const failedRowIds: string[] = [];
  try {
    for (const p of parts) p.local = path.join(scratch.dir, `part-${p.n}.parquet`);
    // L1 — one engine call for the whole batch. If it fails, retry each
    // partition alone so one bad partition does not fail the others.
    try {
      await deps.engine.writeParquet(parts.map((p) => ({ path: p.local, rows: p.rows.map((r) => toParquetRow(r, p.partId)) })));
      for (const p of parts) p.written = true;
    } catch (err) {
      log.warn('analytics_export_batch_write_failed', { batchId, partitions: parts.length, error: err instanceof Error ? err.message : String(err) });
      for (const p of parts) {
        try {
          await deps.engine.writeParquet([{ path: p.local, rows: p.rows.map((r) => toParquetRow(r, p.partId)) }]);
          p.written = true;
        } catch (perr) {
          log.warn('analytics_export_partition_failed', { day: p.day, rows: p.rows.length, batchId, stage: 'write', error: perr instanceof Error ? perr.message : String(perr) });
        }
      }
    }
    releaseSlot();
    for (const p of parts) {
      if (!p.written) { result.failedPartitions.push(`${p.day}/${p.tenantId}`); continue; }
      if (opts.renewLease && !(await opts.renewLease())) { result.lostLease = true; break; }
      try {
        await deps.store.put(p.key, await readFile(p.local));
      } catch (err) {
        result.failedPartitions.push(`${p.day}/${p.tenantId}`);
        log.warn('analytics_export_partition_failed', { day: p.day, rows: p.rows.length, batchId, stage: 'upload', error: err instanceof Error ? err.message : String(err) });
        continue;
      }
      uploaded.push(p);
    }
  } finally {
    releaseSlot(); // idempotent: a throw before the uploads still frees it
    await scratch.dispose().catch(() => { /* temp dir; the OS reclaims it */ });
  }

  // M4 — a tenant torn down between the read and now owns none of its rows any
  // more (teardown deletes them by `tenant_id`). Its file is late: delete it.
  const exportedIds: string[] = [];
  if (uploaded.length > 0) {
    const present = new Set(await deps.storage.analyticsOutboxTenantsPresent(uploaded.flatMap((p) => p.rows.map((r) => r.id))));
    for (const p of uploaded) {
      if (present.has(p.tenantId)) {
        result.filesWritten += 1;
        for (const r of p.rows) exportedIds.push(r.id);
        continue;
      }
      const gone = await deps.store.delete(p.key).catch((err: unknown) => {
        log.error('analytics_export_late_file_delete_failed', { batchId, error: err instanceof Error ? err.message : String(err) });
        return false;
      });
      if (gone) result.lateFilesDeleted += 1;
      log.info('analytics_export_tenant_gone', { batchId, day: p.day, deleted: gone });
    }
  }

  // MARK AFTER UPLOAD. If this throws, the files exist and the rows stay
  // pending: they are exported again, and reads deduplicate.
  if (exportedIds.length > 0) {
    const { updated } = await deps.storage.markAnalyticsOutboxExported(exportedIds, now().toISOString());
    result.rowsMarked = updated;
    await clearAttempts(deps.storage, exportedIds);
  }

  // M2 — attempts. A partition failure is row-specific only when another
  // partition of this batch got through; a batch where EVERY partition failed
  // is the store or engine, and counts nothing.
  const failedSet = new Set(result.failedPartitions);
  result.systemicFailure = parts.length > 0 && uploaded.length === 0 && !result.lostLease && failedSet.size === parts.length;
  if (!result.systemicFailure && uploaded.length > 0) {
    for (const p of parts) if (failedSet.has(`${p.day}/${p.tenantId}`)) for (const r of p.rows) failedRowIds.push(r.id);
  }
  for (const r of unplaceable) failedRowIds.push(r.id);
  result.rowsDeadLettered = await recordRowFailures(deps.storage, failedRowIds, settings.maxAttempts);
  return result;
}

// ── a tick ───────────────────────────────────────────────────────────────────

export interface AnalyticsExportTickOutcome {
  outcome: 'off' | 'unavailable' | 'no-durable-store' | 'idle' | 'skipped' | 'engine-busy' | 'exported' | 'errored' | 'lost-lease';
  batches: number;
  rowsMarked: number;
  filesWritten: number;
  failedPartitions: number;
  rowsDeadLettered: number;
  reason?: string;
}

export interface AnalyticsExportTickDeps {
  storage: Storage;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** Defaults: the lazily loaded engine and the install's resolved store. An
   *  injected store is the caller's choice and is treated as durable. */
  engine?: AnalyticsEngine;
  store?: AnalyticsFileStore;
  scratchRoot?: string;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });

/** One exporter tick: switch → anything pending → durable store → engine →
 *  lease → up to N keyset-paged batches. */
export async function runAnalyticsExportTick(deps: AnalyticsExportTickDeps): Promise<AnalyticsExportTickOutcome> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const settings = analyticsExportSettings(env);
  const out: AnalyticsExportTickOutcome = { outcome: 'idle', batches: 0, rowsMarked: 0, filesWritten: 0, failedPartitions: 0, rowsDeadLettered: 0 };
  const sw = analyticsExportSwitch(env);
  if (sw === 'off') return { ...out, outcome: 'off' };

  // L5 — "anything to do?" is `SELECT 1 … LIMIT 1`, never a COUNT. Nothing
  // pending ⇒ do not even load the engine (installs with the outbox off never
  // pay for the native library).
  // PQ-7 — with the anon hold applied, so held rows alone stay idle.
  const anonHeldBefore = settings.anonHoldHours > 0 ? new Date(now().getTime() - settings.anonHoldHours * 3_600_000).toISOString() : undefined;
  if (!(await deps.storage.hasPendingAnalyticsOutbox(anonHeldBefore ? { anonHeldBefore } : {}))) {
    await maybePrune(deps.storage, settings, now());
    await maybeSweepOrphanPrefixes(deps.storage, env, now(), deps.store);
    return out;
  }

  // H2 — in `auto`, never export to a store a restart wipes: the rows would be
  // stamped exported and the files lost. Nothing is marked or pruned; the rows
  // wait in the outbox (bounded by ADR 1186 D6) and Data Health says why.
  let store = deps.store;
  if (!store) {
    const plan = resolveAnalyticsStorePlan(env);
    if (!plan.durable && sw === 'auto') {
      return { ...out, outcome: 'no-durable-store', reason: `${plan.store.kind}:${plan.store.location} does not survive a restart; set OPENWOP_SURFACE_BLOB or OPENWOP_ANALYTICS_DIR, or OPENWOP_ANALYTICS_EXPORT=on to export anyway` };
    }
    store = plan.store;
  }

  let engine = deps.engine;
  if (!engine) {
    const status = await loadAnalyticsEngine();
    if (!status.available) {
      // PQ-1 — the orphan sweep needs no engine (list and delete only), and an
      // unavailable engine stops the timer: sweep once on the way out.
      await maybeSweepOrphanPrefixes(deps.storage, env, now(), store);
      return { ...out, outcome: 'unavailable', reason: status.reason };
    }
    engine = status.engine;
  }

  // PQ-3 — one engine at a time across the process, shared with queries. A
  // busy slot is not an error: the next batch or tick tries again. PQ-8 /
  // PQ-N4 — the slot is taken per batch, around `writeParquet` only, so a
  // backlog drain no longer refuses every query for the whole tick.
  const concurrency = analyticsQueryLimits(env).concurrency;
  const acquireEngineSlot = (): (() => void) | null => tryAcquireAnalyticsEngineSlot(concurrency);
  let lease: string | null = await acquireLease(deps.storage, settings.leaseMs, now().getTime());
  if (lease === null) return { ...out, outcome: 'skipped' };
  let state: AnalyticsExportState;
  try {
    state = await readAnalyticsExportState(deps.storage);
  } catch (err) {
    const held = lease;
    await deps.storage.kvCompareAndDelete(ANALYTICS_EXPORT_LEASE_KEY, held).catch(() => { /* it expires */ });
    throw err;
  }
  // L1 — the lease is renewed before every partition's upload, not only
  // between batches, so a slow upload cannot outlive it unnoticed.
  const renew = async (): Promise<boolean> => {
    if (lease === null) return false;
    const renewed = await renewLease(deps.storage, lease, settings.leaseMs, now().getTime());
    if (renewed === null) return false;
    lease = renewed;
    return true;
  };
  let after: { createdAt: string; id: string } | undefined;
  try {
    for (let i = 0; i < settings.maxBatchesPerTick; i++) {
      let r: ExportBatchResult;
      try {
        r = await exportAnalyticsBatch({ storage: deps.storage, engine, store, now, acquireEngineSlot, ...(deps.scratchRoot ? { scratchRoot: deps.scratchRoot } : {}) }, settings, { ...(after ? { after } : {}), renewLease: renew });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error('analytics_export_batch_failed', { error: msg });
        Object.assign(state, { lastError: msg, lastErrorAt: now().toISOString() });
        out.outcome = 'errored';
        break;
      }
      // PQ-8 — a query holds the engine: stop here, the rows stay pending.
      if (r.engineBusy === true) { if (out.batches === 0) out.outcome = 'engine-busy'; break; }
      if (r.rowsRead === 0) break;
      out.batches += 1;
      out.rowsMarked += r.rowsMarked;
      out.filesWritten += r.filesWritten;
      out.failedPartitions += r.failedPartitions.length;
      out.rowsDeadLettered += r.rowsDeadLettered;
      if (out.outcome !== 'errored') out.outcome = 'exported';
      if (r.filesWritten > 0) {
        Object.assign(state, { lastExportAt: now().toISOString(), lastBatchId: r.batchId });
        state.storeLocations = rememberStoreLocation(state.storeLocations, store);
      }
      state.rowsExported += r.rowsMarked;
      state.filesWritten += r.filesWritten;
      state.rowsDeadLettered += r.rowsDeadLettered;
      state.lateFilesDeleted += r.lateFilesDeleted;
      if (r.lostLease) { out.outcome = 'lost-lease'; lease = null; log.warn('analytics_export_lease_lost', {}); break; }
      if (r.failedPartitions.length > 0) {
        Object.assign(state, { lastError: `batch ${r.batchId}: ${r.failedPartitions.length} partition(s) failed`, lastErrorAt: now().toISOString() });
        out.outcome = 'errored';
        // Systemic (nothing got through): stop and retry on the next tick
        // rather than walk the whole queue into a dead store.
        if (r.systemicFailure) break;
      }
      if (r.rowsRead < settings.batchSize || r.cursor === null) break; // drained
      after = r.cursor; // M2 — walk past this batch's rows, failed ones included
      if (!(await renew())) { out.outcome = 'lost-lease'; lease = null; log.warn('analytics_export_lease_lost', {}); break; }
      if (settings.pauseMs > 0) await (deps.sleep ?? realSleep)(settings.pauseMs);
    }
    await writeState(deps.storage, state).catch((err: unknown) => log.warn('analytics_export_state_write_failed', { error: err instanceof Error ? err.message : String(err) }));
    if (out.batches > 0) log.info('analytics_export_tick', { ...out });
  } finally {
    if (lease !== null) await deps.storage.kvCompareAndDelete(ANALYTICS_EXPORT_LEASE_KEY, lease).catch(() => { /* it expires */ });
  }
  await maybePrune(deps.storage, settings, now());
  await maybeSweepOrphanPrefixes(deps.storage, env, now(), store);
  return out;
}

/** PQ-5 — add `store` to the remembered locations (most recent last, capped). */
function rememberStoreLocation(list: AnalyticsExportState['storeLocations'], store: AnalyticsFileStore): AnalyticsExportState['storeLocations'] {
  const rest = list.filter((e) => !(e.kind === store.kind && e.location === store.location));
  return [...rest, { kind: store.kind, location: store.location }].slice(-STORE_LOCATIONS_MAX);
}

const PRUNE_EVERY_MS = 3_600_000;
const PRUNE_LIMIT = 5_000;

/**
 * ADR 1186 D6 — at most once an hour, delete exported rows past retention.
 * M7: pages of `PRUNE_LIMIT` while a page comes back full, inside
 * `pruneBudgetMs`, so a backlog of expired rows drains in one pass instead of
 * 5,000 an hour. Dead letters (`ANALYTICS_DEAD_LETTER_AT`) are never pruned.
 * Exported for tests.
 */
export async function maybePrune(storage: Storage, settings: AnalyticsExportSettings, now: Date, clock: () => number = Date.now): Promise<{ pruned: boolean; deleted: number }> {
  try {
    const state = await readAnalyticsExportState(storage);
    if (state.lastPruneAt && now.getTime() - Date.parse(state.lastPruneAt) < PRUNE_EVERY_MS) return { pruned: false, deleted: 0 };
    const before = new Date(now.getTime() - settings.retainDays * 86_400_000).toISOString();
    const started = clock();
    let total = 0;
    for (;;) {
      const { deleted } = await storage.pruneExportedAnalyticsOutbox(before, PRUNE_LIMIT);
      total += deleted;
      if (deleted < PRUNE_LIMIT || clock() - started >= settings.pruneBudgetMs) break;
    }
    await writeState(storage, { ...state, lastPruneAt: now.toISOString() });
    if (total > 0) log.info('analytics_outbox_pruned', { deleted: total, before });
    return { pruned: true, deleted: total };
  } catch (err) {
    log.warn('analytics_outbox_prune_failed', { error: err instanceof Error ? err.message : String(err) });
    return { pruned: false, deleted: 0 };
  }
}

// ── tenant teardown (review M4, grade fixes PQ-1 / PQ-5) ─────────────────────

/** The storage the purge hook uses to delete outbox rows and read the
 *  remembered store locations. Bound by `startAnalyticsExporter` (the hook is
 *  registered at module load, before any storage exists). */
let boundStorage: Storage | null = null;

export interface PurgeAnalyticsOptions {
  /** Default: the storage `startAnalyticsExporter` bound. */
  storage?: Storage;
  /** PQ-5 — delete the tenant's outbox rows first (default true). The fold
   *  passes false: its rows were already re-keyed to the user. */
  outbox?: boolean;
  env?: NodeJS.ProcessEnv;
}

/** PQ-5 — every store a purge must reach: the install's store now, plus each
 *  remembered LOCAL directory. A remembered blob location other than the one
 *  resolved now cannot be reached from here, and is logged. */
async function purgeStores(storage: Storage | null, env: NodeJS.ProcessEnv): Promise<AnalyticsFileStore[]> {
  // PQ-N2 — a misconfigured store (OPENWOP_ANALYTICS_DIR with `*`, `?` or `[`)
  // throws when resolved. This runs inside the tenant purge hook, so a throw
  // here failed every account delete: log it and purge what can be reached.
  let current: AnalyticsFileStore | null = null;
  try {
    current = resolveAnalyticsStorePlan(env).store;
  } catch (err) {
    log.error('analytics_purge_store_unresolvable', { error: err instanceof Error ? err.message : String(err) });
  }
  const stores: AnalyticsFileStore[] = current ? [current] : [];
  if (!storage) return stores;
  let remembered: AnalyticsExportState['storeLocations'] = [];
  try { remembered = (await readAnalyticsExportState(storage)).storeLocations; } catch { /* the current store is still purged */ }
  for (const loc of remembered) {
    if (current && loc.kind === current.kind && loc.location === current.location) continue;
    if (loc.kind === 'local') stores.push(createLocalAnalyticsStore(loc.location));
    else log.warn('analytics_purge_location_unreachable', { kind: loc.kind, location: loc.location });
  }
  return stores;
}

/**
 * Delete every analytics file of `tenantId`: one prefix under the tenant-first
 * layout (M3). Registered as a tenant purge hook, so every teardown lane
 * (account delete, the anon retention sweep) reaches it; the anon→user fold
 * calls it too (PQ-1).
 *
 * PQ-5 — the tenant's OUTBOX ROWS go first, then the prefix. An exporter that
 * read the rows before the purge then finds the tenant gone at its M4 re-check
 * and deletes its late file instead of stamping it; one that already uploaded
 * has its file removed by the prefix delete that follows. With an explicit
 * `store` only that store is purged (tests, callers that know); otherwise
 * every location this install has exported to.
 */
export async function purgeTenantAnalyticsFiles(tenantId: string, store?: AnalyticsFileStore, opts: PurgeAnalyticsOptions = {}): Promise<number> {
  const storage = opts.storage ?? boundStorage;
  // ADR 0657 D8 / ADR 0586 D2 — the legal hold. The teardown lanes that reach this
  // through `purgeTenantHostExt` already assert it, but two callers are doors of
  // their own: the anon→user fold (`routes/migrate.ts`) and the orphan-prefix sweep
  // below. Nobody waits on either, so the posture is SKIP-AND-REPORT (the retention
  // sweeps' `skippedHold`), never a throw. Read through the explicit storage when
  // there is one (`listHeldTenantsFrom` never depends on the ambient host-ext handle).
  const held = storage ? (await listHeldTenantsFrom(storage)).has(tenantId) : (await getRetentionHold(tenantId)) !== null;
  if (held) {
    log.warn('analytics_purge_skipped_hold', { note: 'tenant under legal hold; its analytics files and outbox rows were kept' });
    return 0;
  }
  if (opts.outbox !== false && storage?.deleteAnalyticsOutboxForTenant) {
    const { deleted } = await storage.deleteAnalyticsOutboxForTenant(tenantId);
    if (deleted > 0) log.info('analytics_outbox_rows_purged', { rows: deleted });
  }
  const stores = store ? [store] : await purgeStores(storage, opts.env ?? process.env);
  let n = 0;
  // ADR 1226 D3 — every analytics root (events and rollups); the roots ratchet
  // in test/adr1192-analytics-parquet.test.ts holds this list complete.
  for (const s of stores) for (const prefix of tenantPrefixes(tenantId)) n += await deleteAnalyticsPrefix(s, prefix);
  forgetAnalyticsQueryCache(tenantId);
  if (n > 0) log.info('analytics_files_purged', { files: n, stores: stores.length });
  return n;
}
registerTenantPurgeHook('analytics:parquet-files', (tenantId) => purgeTenantAnalyticsFiles(tenantId));
declarePurgeHook({ id: 'analytics:parquet-files', owner: 'analytics', covers: ['external:analytics-files', 'sql:analytics_event_outbox'],
  description: "The tenant's analytics outbox rows, then its Parquet files under analytics/events/tenant=<tenant>/ and its daily rollups under analytics/rollups/tenant=<tenant>/ in every store this install exported to (ADR 1192, ADR 1226 D3)" });

/**
 * ADR 1186 D7 / ANA-7a — the `subject_ref` values a subject key can match. A
 * ref is always `<kind>:<id>` (`run:`, `visitor:`, `contact:`, `user:`), so only
 * the key's prefixed forms are candidates: a bare id is never a ref, and
 * matching it would be a guess. Exact match only, never a prefix or substring.
 */
export function analyticsSubjectRefs(subjectKey: string): string[] {
  return [...subjectKeyForms(subjectKey).forms].filter((f) => /^[a-z][a-z0-9-]*:.+/.test(f));
}

/**
 * ADR 1186 D7 / ANA-7a — the outbox subject eraser: deletes this tenant's
 * outbox rows whose `subject_ref` is one of the key's forms, exported or not.
 * Run-event rows (`run:<id>`) are only matched by a `run:` key. The exported
 * Parquet files are NOT rewritten here: that is ANA-7b (ADR 1192 D8).
 */
export async function eraseAnalyticsOutboxSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 };
  const storage = boundStorage ?? hostExtStorage();
  if (!storage?.deleteAnalyticsOutboxForSubject) return { rowsTouched: 0 };
  const refs = analyticsSubjectRefs(subjectKey);
  if (refs.length === 0) return { rowsTouched: 0 };
  const { deleted } = await storage.deleteAnalyticsOutboxForSubject(tenantId, refs);
  if (deleted > 0) log.info('analytics_outbox_subject_erased', { rows: deleted });
  return { rowsTouched: deleted };
}

/** Rows one export reads; `analyticsOutboxEventsCapped` says when it was reached. */
export const ANALYTICS_SUBJECT_EXPORT_LIMIT = 1000;

/**
 * ADR 1186 ANA-7a — the access-export mirror of `eraseAnalyticsOutboxSubject`,
 * matched the same way. Event type, when, source, subject ref and the stored
 * properties (never PII by construction, ADR 1186 D1). Read only.
 */
export async function exportAnalyticsOutboxSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const storage = boundStorage ?? hostExtStorage();
  if (!storage?.listAnalyticsOutboxForSubject) return {};
  const refs = analyticsSubjectRefs(subjectKey);
  if (refs.length === 0) return {};
  const rows = await storage.listAnalyticsOutboxForSubject(tenantId, refs, ANALYTICS_SUBJECT_EXPORT_LIMIT);
  const out = rows.map((r) => ({ eventType: r.eventType, occurredAt: r.occurredAt, source: r.source, subjectRef: r.subjectRef, properties: r.propertiesJson }));
  return {
    ...(out.length ? { analyticsOutboxEvents: out } : {}),
    ...(rows.length >= ANALYTICS_SUBJECT_EXPORT_LIMIT ? { analyticsOutboxEventsCapped: [{ limit: ANALYTICS_SUBJECT_EXPORT_LIMIT }] } : {}),
  };
}
registerSubjectEraser(eraseAnalyticsOutboxSubject);
registerSubjectExporter(exportAnalyticsOutboxSubject, { mirrors: ['eraseAnalyticsOutboxSubject'] });

// ── ANA-7b (ADR 1192 D8): the subject's rows in the exported Parquet files ──

/** How long the file eraser waits for the export lease and an engine slot
 *  before it fails (a failed eraser is reported by name and can be re-run). */
export const ANALYTICS_FILE_ERASE_WAIT_MS = 30_000;
const ERASE_POLL_MS = 250;

export interface AnalyticsFileEraseDeps {
  /** The lease store. Null only when no durable store is bound, and then no
   *  exporter runs either, so there is no upload to race. */
  storage: Storage | null;
  stores: readonly AnalyticsFileStore[];
  /** Loaded only when a file of the tenant exists. */
  loadEngine: () => Promise<AnalyticsEngineStatus>;
  env: NodeJS.ProcessEnv;
  waitMs?: number;
  now?: () => number;
}

async function defaultFileEraseDeps(): Promise<AnalyticsFileEraseDeps> {
  const storage = boundStorage ?? hostExtStorage();
  return { storage, stores: await purgeStores(storage, process.env), loadEngine: loadAnalyticsEngine, env: process.env };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Poll `take` until it yields, or throw `what` once `waitMs` has passed. */
async function waitFor<T>(take: () => Promise<T | null> | T | null, waitMs: number, now: () => number, what: string): Promise<T> {
  const until = now() + waitMs;
  for (;;) {
    const got = await take();
    if (got !== null) return got;
    if (now() >= until) throw new Error(`analytics: ${what} for ${waitMs} ms; the erasure did not run and can be retried`);
    await sleep(ERASE_POLL_MS);
  }
}

/** Each store's part files of `tenantId` (never rollups, never another tenant's). */
async function tenantPartFilesByStore(stores: readonly AnalyticsFileStore[], tenantId: string): Promise<Array<{ store: AnalyticsFileStore; keys: string[] }>> {
  const out: Array<{ store: AnalyticsFileStore; keys: string[] }> = [];
  for (const store of stores) {
    const keys = (await store.list(tenantPrefix(tenantId))).map((e) => e.key).filter((k) => partFileDayFor(k, tenantId) !== null).sort();
    if (keys.length) out.push({ store, keys });
  }
  return out;
}

async function requireEngine(deps: AnalyticsFileEraseDeps, files: number, method: 'rewriteWithoutSubjects' | 'selectSubjectRows'): Promise<AnalyticsEngine> {
  const status = await deps.loadEngine();
  if (!status.available) throw new Error(`analytics: ${files} exported file(s) of this tenant may hold the subject's rows and the engine is unavailable (${status.reason})`);
  if (!status.engine[method]) throw new Error(`analytics: engine ${status.engine.name} cannot ${method === 'rewriteWithoutSubjects' ? 'rewrite files' : 'read subject rows'}`);
  return status.engine;
}

/**
 * ADR 1192 D8 / ANA-7b — remove a subject's rows from the tenant's exported
 * Parquet files. Matching is ANA-7a's (`analyticsSubjectRefs`, exact refs).
 *
 * Per part file: the engine writes the kept rows to a scratch file; the
 * replacement is uploaded under a NEW batch id, then the original is deleted.
 * A crash between the two leaves both, and the read dedupe on `dedupe_key`
 * hides the overlap; the next run finds the original and finishes it, so the
 * pass is idempotent and safe to retry. A file that held only the subject's
 * rows is deleted with no replacement; a file without them is not touched.
 *
 * It runs under the EXPORT lease with a holder of its own, so no export batch
 * can upload a file the pass has already checked, and it first deletes the
 * subject's pending outbox rows (the same rows ANA-7a deletes; whichever runs
 * second finds none), so no later batch can either. It waits for that lease
 * and for an engine slot at most `waitMs`, then fails.
 * A day left with no part files loses its rollups too (ADR 1226 D3); a day
 * that kept files is rebuilt by the rollup builder, whose fingerprint moved.
 */
export async function eraseAnalyticsFilesSubjectWith(deps: AnalyticsFileEraseDeps, tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 };
  const refs = analyticsSubjectRefs(subjectKey);
  if (refs.length === 0) return { rowsTouched: 0 };
  const now = deps.now ?? Date.now;
  const waitMs = deps.waitMs ?? ANALYTICS_FILE_ERASE_WAIT_MS;
  const { leaseMs } = analyticsExportSettings(deps.env);
  const holder = `erase:${randomUUID()}`;
  const storage = deps.storage;
  let lease: string | null = storage
    ? await waitFor(() => acquireAnalyticsLease(storage, ANALYTICS_EXPORT_LEASE_KEY, leaseMs, now(), holder), waitMs, now, 'the export lease stayed busy')
    : null;
  const renew = async (): Promise<void> => {
    if (!storage || !lease) return;
    const next = JSON.stringify({ holder, expiresAt: now() + leaseMs } satisfies Lease);
    const { swapped } = await storage.kvCompareAndSwap(ANALYTICS_EXPORT_LEASE_KEY, lease, next);
    if (!swapped) throw new Error('analytics: the export lease was lost during the erasure; it did not finish and can be retried');
    lease = next;
  };
  let removed = 0;
  let files = 0;
  let release: (() => void) | null = null;
  try {
    // The subject's PENDING outbox rows go first, under the lease: once they are
    // gone no later export can put the subject back into a file, whichever of
    // this eraser and ANA-7a's runs first.
    if (storage?.deleteAnalyticsOutboxForSubject) removed += (await storage.deleteAnalyticsOutboxForSubject(tenantId, refs)).deleted;
    const byStore = await tenantPartFilesByStore(deps.stores, tenantId);
    const fileCount = byStore.reduce((n, b) => n + b.keys.length, 0);
    if (fileCount > 0) {
      const engine = await requireEngine(deps, fileCount, 'rewriteWithoutSubjects');
      const rewrite = engine.rewriteWithoutSubjects!.bind(engine);
      release = await waitFor(() => tryAcquireAnalyticsEngineSlot(analyticsQueryLimits(deps.env).concurrency), waitMs, now, 'the analytics engine stayed busy');
      for (const { store, keys } of byStore) {
        const touchedDays = new Set<string>();
        for (const key of keys) {
          await renew();
          const day = partFileDayFor(key, tenantId)!;
          const n = await store.withLocalFiles([key], async ([src]) => {
            const scratch = await makeExportScratchDir();
            try {
              const out = path.join(scratch.dir, 'rewrite.parquet');
              const r = await rewrite({ input: src, output: out, tenantId, subjectRefs: refs });
              if (r.removed === 0) return 0;
              if (r.kept > 0) await store.put(partFileKey(day, tenantId, newBatchId(new Date(now()))), await readFile(out));
              await store.delete(key);
              return r.removed;
            } finally {
              await scratch.dispose();
            }
          });
          if (n > 0) { removed += n; files += 1; touchedDays.add(day); }
        }
        for (const day of touchedDays) {
          const left = (await store.list(partitionPrefix(day, tenantId))).filter((e) => partFileDayFor(e.key, tenantId) !== null);
          if (left.length === 0) await deleteAnalyticsPrefix(store, rollupDayPrefix(day, tenantId));
        }
      }
    }
  } finally {
    release?.();
    if (storage && lease) await storage.kvCompareAndDelete(ANALYTICS_EXPORT_LEASE_KEY, lease).catch(() => { /* it expires */ });
  }
  if (files > 0) {
    forgetAnalyticsQueryCache(tenantId);
    log.info('analytics_files_subject_erased', { rows: removed, files });
  }
  return { rowsTouched: removed };
}

export async function eraseAnalyticsFilesSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey || analyticsSubjectRefs(subjectKey).length === 0) return { rowsTouched: 0 };
  return eraseAnalyticsFilesSubjectWith(await defaultFileEraseDeps(), tenantId, subjectKey);
}

/**
 * ADR 1192 D8 / ANA-7b — the access-export mirror of `eraseAnalyticsFilesSubject`:
 * the same rows, read through the engine, at most `ANALYTICS_SUBJECT_EXPORT_LIMIT`.
 * Read only. Files present and no engine is a failure, never an empty export.
 */
export async function exportAnalyticsFilesSubjectWith(deps: AnalyticsFileEraseDeps, tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const refs = analyticsSubjectRefs(subjectKey);
  if (refs.length === 0) return {};
  const byStore = await tenantPartFilesByStore(deps.stores, tenantId);
  const fileCount = byStore.reduce((n, b) => n + b.keys.length, 0);
  if (fileCount === 0) return {};
  const engine = await requireEngine(deps, fileCount, 'selectSubjectRows');
  const select = engine.selectSubjectRows!.bind(engine);
  const now = deps.now ?? Date.now;
  const release = await waitFor(() => tryAcquireAnalyticsEngineSlot(analyticsQueryLimits(deps.env).concurrency), deps.waitMs ?? ANALYTICS_FILE_ERASE_WAIT_MS, now, 'the analytics engine stayed busy');
  const rows: Awaited<ReturnType<typeof select>> = [];
  try {
    for (const { store, keys } of byStore) {
      if (rows.length >= ANALYTICS_SUBJECT_EXPORT_LIMIT) break;
      rows.push(...await store.withLocalFiles(keys, (paths) => select({ files: paths, tenantId, subjectRefs: refs, limit: ANALYTICS_SUBJECT_EXPORT_LIMIT - rows.length })));
    }
  } finally {
    release();
  }
  return {
    ...(rows.length ? { analyticsFileEvents: rows } : {}),
    ...(rows.length >= ANALYTICS_SUBJECT_EXPORT_LIMIT ? { analyticsFileEventsCapped: [{ limit: ANALYTICS_SUBJECT_EXPORT_LIMIT }] } : {}),
  };
}

export async function exportAnalyticsFilesSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey || analyticsSubjectRefs(subjectKey).length === 0) return {};
  return exportAnalyticsFilesSubjectWith(await defaultFileEraseDeps(), tenantId, subjectKey);
}
registerSubjectEraser(eraseAnalyticsFilesSubject);
registerSubjectExporter(exportAnalyticsFilesSubject, { mirrors: ['eraseAnalyticsFilesSubject'] });

const ORPHAN_SWEEP_EVERY_MS = 86_400_000;
/** Most orphan candidates one sweep checks (each costs two indexed reads). */
export const ORPHAN_SWEEP_MAX_TENANTS = 200;

/** PQ-1 — the age floor when `OPENWOP_ANON_TENANT_RETENTION_DAYS` is unset: an
 *  unanchored anon prefix whose newest file is older than this is an orphan. */
export const ORPHAN_SWEEP_DEFAULT_MIN_AGE_DAYS = 7;

export interface OrphanSweepResult {
  /** `off`: turned off with `OPENWOP_ANALYTICS_ORPHAN_SWEEP=off`. */
  outcome: 'swept' | 'off';
  /** `anon:` prefixes older than the retention window that were checked. */
  checked: number;
  /** Of those, prefixes with no anchor, purged. */
  purged: number;
  files: number;
  /** PQ-N5 — candidate prefixes kept because their tenant is under legal hold.
   *  Counted BEFORE the anchor reads (the hold row can itself anchor the tenant),
   *  so a held tenant counts here whether or not it is anchored. Never in `purged`. */
  skippedHold: number;
  /** PQ-9 — where the next sweep resumes (the cap was hit), or null (done). */
  nextAfter: string | null;
}

/**
 * ADR 1192 grade fix PQ-1 — purge `analytics/events/tenant=anon…/` prefixes that
 * no longer have an anchor. Files exported while a visitor was anonymous used to
 * survive the anon→user fold (the fold re-keys SQL and hostext rows only); the
 * anon tenant then had no anchor, so the retention sweep never visited it and
 * the user's later account delete purged only the `user:` prefix.
 *
 * Conservative by construction:
 *  - only `anon:` tenants (a `user:`/`org:` prefix is purged by its own teardown);
 *  - only prefixes whose NEWEST day partition is older than
 *    `OPENWOP_ANON_TENANT_RETENTION_DAYS` when the anon lifecycle is on, or
 *    `ORPHAN_SWEEP_DEFAULT_MIN_AGE_DAYS` when it is not (PQ-1 residual: with the
 *    lifecycle off by default, a failed fold purge and every fold from before
 *    the fix left anon files that outlived the account delete for good);
 *  - only when the tenant has no run and no hostext row
 *    (`listTenantActivity` / `listHostExtTenantActivity` by the tenant's own id,
 *    a prefix match, so a near-miss reads as anchored, never the reverse), no
 *    chat session and no analytics outbox row (review, PR #6455: a visitor who
 *    only chatted, or whose events are still in the outbox, is not an orphan);
 *  - files only: the tenant's outbox rows are never deleted here (PQ-10: an
 *    unanchored tenant with new pending events must not lose them);
 *  - at most `ORPHAN_SWEEP_MAX_TENANTS` checked per sweep, resuming after the
 *    last one checked on the next sweep (PQ-9).
 */
export async function sweepOrphanAnalyticsPrefixes(storage: Storage, opts: { store?: AnalyticsFileStore; env?: NodeJS.ProcessEnv; now?: Date; after?: string | null } = {}): Promise<OrphanSweepResult> {
  const env = opts.env ?? process.env;
  const result: OrphanSweepResult = { outcome: 'swept', checked: 0, purged: 0, files: 0, skippedHold: 0, nextAfter: null };
  if ((env.OPENWOP_ANALYTICS_ORPHAN_SWEEP ?? '').trim().toLowerCase() === 'off') return { ...result, outcome: 'off' };
  const configured = Number(env.OPENWOP_ANON_TENANT_RETENTION_DAYS ?? 0);
  const days = Number.isFinite(configured) && configured > 0 ? Math.trunc(configured) : ORPHAN_SWEEP_DEFAULT_MIN_AGE_DAYS;
  const now = opts.now ?? new Date();
  const cutoffDay = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  // PQ-N5 — every store a purge reaches (the current one and each remembered
  // local directory), not only the current one: an orphan left in an old
  // directory was otherwise never found. An explicit `store` limits it to that one.
  const stores = opts.store ? [opts.store] : await purgeStores(storage, env);
  const newestDay = new Map<string, string>();
  for (const st of stores) {
    // ADR 1226 D3 — every root, not only events: a tenant whose only files left
    // are rollups (a build that raced its purge) is an orphan too.
    for (const e of (await Promise.all(ANALYTICS_ROOTS.map((root) => st.list(root)))).flat()) {
      const m = /^analytics\/[a-z]+\/tenant=([^/]+)\/day=(\d{4}-\d{2}-\d{2})\//.exec(e.key);
      if (!m) continue;
      const prev = newestDay.get(m[1]);
      if (prev === undefined || m[2] > prev) newestDay.set(m[1], m[2]);
    }
  }
  const held = await listHeldTenantsFrom(storage);
  const after = opts.after ?? null;
  for (const segment of [...newestDay.keys()].sort()) {
    if (after !== null && segment <= after) continue;
    const newest = newestDay.get(segment) ?? '';
    const tenantId = decodeTenantSegment(segment);
    if (tenantId === null || !tenantId.startsWith('anon:') || newest >= cutoffDay) continue;
    if (result.checked >= ORPHAN_SWEEP_MAX_TENANTS) break;
    result.checked += 1;
    // PQ-9 — resume past the last candidate checked, so a run of 200 anchored
    // prefixes at the top cannot hide the orphans after them for ever.
    if (result.checked >= ORPHAN_SWEEP_MAX_TENANTS) result.nextAfter = segment;
    // PQ-N5 — a held tenant is kept (the purge would skip it anyway) and counted
    // as held, not as purged. Checked before the anchor reads: the hold row itself
    // can anchor the tenant, which would hide every hold from this count.
    if (held.has(tenantId)) { result.skippedHold += 1; continue; }
    const anchored = (await storage.listTenantActivity(tenantId, 1)).length > 0
      || (await storage.listHostExtTenantActivity(tenantId, 1)).length > 0
      || (await storage.listChatSessions(tenantId, 1)).length > 0
      || (storage.analyticsOutboxHasTenant ? await storage.analyticsOutboxHasTenant(tenantId) : false);
    if (anchored) continue;
    // PQ-10 — files only; the outbox rows stay (they are not orphan files).
    result.files += await purgeTenantAnalyticsFiles(tenantId, opts.store, { storage, env, outbox: false });
    result.purged += 1;
  }
  // Review LOW — the purged event only when something was purged, so an alert on
  // it never fires for a sweep that only found held tenants.
  if (result.purged > 0) log.info('analytics_orphan_prefixes_purged', { ...result });
  else if (result.skippedHold > 0) log.info('analytics_orphan_prefixes_held', { ...result });
  return result;
}

/** At most once a day, from the exporter's tick. Never throws. */
async function maybeSweepOrphanPrefixes(storage: Storage, env: NodeJS.ProcessEnv, now: Date, store?: AnalyticsFileStore): Promise<void> {
  if ((env.OPENWOP_ANALYTICS_ORPHAN_SWEEP ?? '').trim().toLowerCase() === 'off') return;
  try {
    const state = await readAnalyticsExportState(storage);
    if (state.lastOrphanSweepAt && now.getTime() - Date.parse(state.lastOrphanSweepAt) < ORPHAN_SWEEP_EVERY_MS) return;
    const r = await sweepOrphanAnalyticsPrefixes(storage, { env, now, after: state.orphanSweepAfter, ...(store ? { store } : {}) });
    await writeState(storage, { ...(await readAnalyticsExportState(storage)), lastOrphanSweepAt: now.toISOString(), orphanSweepAfter: r.nextAfter });
  } catch (err) {
    log.warn('analytics_orphan_sweep_failed', { error: err instanceof Error ? err.message : String(err) });
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
let ticking: Promise<void> | null = null;

/**
 * Start the exporter. Call AFTER the server is listening. Fire-and-forget,
 * one tick at a time per process, `unref`'d so it never holds the process
 * open. A tick that fails is logged and the next one tries again.
 */
export function startAnalyticsExporter(storage: Storage, env: NodeJS.ProcessEnv = process.env): void {
  // PQ-5 — the purge hook deletes outbox rows and reads the remembered store
  // locations through this storage, even when the exporter itself is off.
  boundStorage = storage;
  if (timer) return;
  if (analyticsExportSwitch(env) === 'off') { log.info('analytics_export_off', {}); return; }
  let warnedEphemeral = false;
  const tick = (): void => {
    if (ticking) return;
    // ADR 0650 — an interval worker enters the worker seat explicitly.
    ticking = runUnderWorkerContract(async () => {
      const r = await runAnalyticsExportTick({ storage, env });
      if (r.outcome === 'unavailable' && timer) {
        // No engine in this image: stop ticking rather than re-trying an
        // import that cannot succeed. Data Health reports it.
        clearInterval(timer); timer = null;
        log.info('analytics_export_stopped_no_engine', { reason: r.reason });
      }
      if (r.outcome === 'no-durable-store' && !warnedEphemeral) {
        // Keep ticking: an env update (OPENWOP_ANALYTICS_EXPORT=on) or a
        // configured blob store takes effect without a restart of the timer.
        warnedEphemeral = true;
        log.warn('analytics_export_no_durable_store', { reason: r.reason });
      }
      // PQ-2 / W3WF-1 — named, so the tenant-context counters attribute this
      // worker's statements to `analytics-export`, not `worker:index`.
    }, { job: 'analytics-export' }).catch((err: unknown) => {
      log.error('analytics_export_tick_failed', { error: err instanceof Error ? err.message : String(err) });
    }).finally(() => { ticking = null; });
  };
  timer = setInterval(tick, analyticsExportSettings(env).intervalMs);
  timer.unref?.();
}
