/**
 * Retention-purger registry (ADR 0077 Phase 3) — the time-based sibling of
 * `subjectErasure.ts`.
 *
 * The registration PATTERN is reused; the HANDLERS are not. `SubjectEraser` purges
 * ALL of one identified person's data (subject-keyed, age-blind); retention purges
 * rows OLDER than a cutoff for a classification, regardless of subject. Only the
 * feature knows its own age field + tenant key + which rows are which classification,
 * so each feature registers a `RetentionPurger` and the daemon fans out a per-(tenant,
 * classification) cutoff to them. Host owns the seam; features import it; core never
 * imports features (no cycle).
 *
 * Fan-out is best-effort (one feature's failure must not block the others) and the
 * caller (the sweep daemon) is responsible for the audit row — this seam stays pure.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createLogger } from '../observability/logger.js';
import type { DataClassification } from './dataClassification.js';
import { getRetentionHold } from './retentionHold.js';
import { noteTestWipe, restoreArrayUnion } from './testWipes.js';

const log = createLogger('host.retentionPurger');

/** What a purger reports back: rows actually deleted, plus how many MATCHED the cutoff but
 *  failed to delete (a degraded-storage hiccup). A bare `number` is still accepted for
 *  back-compat (interpreted as `{ deleted, failed: 0 }`). */
export interface PurgeOutcome { deleted: number; failed?: number }

export interface RetentionPurger {
  /** Feature name, for audit attribution. */
  feature: string;
  /**
   * Delete this feature's rows of `classification` older than `cutoffIso`, scoped to
   * `tenantId`. Returns the count deleted (or a `PurgeOutcome` to also report rows that
   * matched but could not be deleted). MUST no-op (return 0) on a falsy tenant
   * (fail-closed — never a global/cross-tenant purge).
   */
  purge(tenantId: string, classification: DataClassification, cutoffIso: string): Promise<number | PurgeOutcome>;
  /**
   * `'rows-by-age'` declares that EVERY row this purger removes goes through
   * {@link purgeRowsByAge}'s delete callback, so a retention dry run
   * (`OPENWOP_RETENTION_SWEEP_DRY_RUN`, {@link countRetained}) can run it in
   * count-only mode. A purger that also deletes, redacts or releases anything
   * outside that callback must NOT declare it; the dry run then reports it as
   * not counted instead of running it.
   */
  dryRun?: 'rows-by-age';
}

/** A dry run's count-only scope: {@link purgeRowsByAge} adds matches here and
 *  never calls its delete callback while one is active. */
const dryRunScope = new AsyncLocalStorage<{ matched: number }>();

const purgers: RetentionPurger[] = [];

/** ADR 1203 D5 — the active retention dry run's count, if any. A store that
 *  does not delete through {@link purgeRowsByAge} (a typed table's
 *  `purgeBefore`) adds its matches here and deletes nothing. */
export function retentionDryRunScope(): { matched: number } | undefined {
  return dryRunScope.getStore();
}

/** Register a per-feature retention purger (idempotent by reference). */
export function registerRetentionPurger(p: RetentionPurger): void {
  if (!purgers.includes(p)) purgers.push(p);
}

/**
 * Shared age-based purge for every feature purger (GOV-1 + GOV-6): delete this tenant's
 * rows whose `updatedAt` is STRICTLY older than `cutoffIso`, RESILIENT to a per-row delete
 * failure — a single row that fails to delete is logged + counted, never aborts the loop,
 * so already-deleted progress and the returned count are not lost mid-purge (the prior
 * hand-rolled loops let one throwing `delete()` abort the whole purge, reverting the result
 * to `ok:false, deleted:0` while N rows were in fact already gone). Returns `{ deleted,
 * failed }`. NOTE: the scan itself is still a full-collection read — bounding it to the
 * tenant slice needs the tenant-prefixed-id migration tracked as FEAT-1; the resilience is
 * what THIS seam guarantees today.
 */
export async function purgeRowsByAge<T>(
  feature: string,
  rows: readonly T[],
  tenantId: string,
  cutoffIso: string,
  rowOf: (row: T) => { tenantId: string; updatedAt: string; id: string },
  del: (id: string) => Promise<unknown>,
): Promise<PurgeOutcome> {
  if (!tenantId) return { deleted: 0, failed: 0 }; // fail-closed (defense in depth)
  const dry = dryRunScope.getStore();
  if (dry) {
    for (const row of rows) {
      const { tenantId: rowTenant, updatedAt } = rowOf(row);
      if (rowTenant === tenantId && updatedAt < cutoffIso) dry.matched += 1;
    }
    return { deleted: 0, failed: 0 };
  }
  let deleted = 0;
  let failed = 0;
  for (const row of rows) {
    const { tenantId: rowTenant, updatedAt, id } = rowOf(row);
    if (rowTenant !== tenantId || !(updatedAt < cutoffIso)) continue; // strict `<` — equal is retained
    try {
      await del(id);
      deleted += 1;
    } catch (err) {
      failed += 1;
      log.error('retention_row_delete_failed', {
        feature, tenantId, id, error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (failed > 0) log.warn('retention_purge_partial', { feature, tenantId, deleted, failed });
  return { deleted, failed };
}

export interface PurgeResult { feature: string; deleted: number; failed: number; ok: boolean; error?: string }

/** Fan out a retention purge to every registered feature for one (tenant, classification,
 *  cutoff). Best-effort: a thrown purger is logged + reported `ok:false` (with its error),
 *  never blocks the rest; a purger that completes but could not delete some matched rows is
 *  reported `ok:true` with `failed>0`. Returns per-feature results for the daemon to audit.
 *
 *  CONS-4 / WF-CONS-1 — SKIPS entirely for a tenant under LEGAL HOLD. Unlike
 *  `eraseSubject` this lane is a background TIME sweep with no operator waiting on
 *  it, so the honest shape is skip-and-COUNT rather than throw (the run-retention
 *  sweeper made the same call — `skippedHold` is one of its counters, and its
 *  docblock says why: "a hold that silently disables retention is itself an audit
 *  finding"). The skip is therefore LOGGED at warn and returns a single
 *  attributed result, never a bare empty array that would read as "no purgers
 *  registered". */
export async function purgeRetained(
  tenantId: string,
  classification: DataClassification,
  cutoffIso: string,
): Promise<PurgeResult[]> {
  if (!tenantId) return []; // fail-closed — no ambiguous-tenant sweep
  const hold = await getRetentionHold(tenantId);
  if (hold) {
    log.warn('retention_purge_skipped_legal_hold', { tenantId, classification, reason: hold.reason, since: hold.createdAt });
    return [{ feature: 'legal-hold', deleted: 0, failed: 0, ok: false, error: `legal_hold:${hold.reason}` }];
  }
  const results: PurgeResult[] = [];
  for (const p of purgers) {
    try {
      const out = await p.purge(tenantId, classification, cutoffIso);
      const deleted = typeof out === 'number' ? out : out.deleted;
      const failed = typeof out === 'number' ? 0 : (out.failed ?? 0);
      results.push({ feature: p.feature, deleted, failed, ok: true });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.error('retention_purger_failed', { tenantId, classification, feature: p.feature, error });
      results.push({ feature: p.feature, deleted: 0, failed: 0, ok: false, error });
    }
  }
  return results;
}

/** One purger's dry-run line: `wouldDelete` when it can be counted, else
 *  `counted: false` (it does not declare `dryRun: 'rows-by-age'`). */
export interface DryRunCount { feature: string; counted: boolean; wouldDelete?: number; error?: string }

/** The dry-run twin of {@link purgeRetained}: what each purger WOULD delete for
 *  one (tenant, classification, cutoff), deleting nothing. A purger that does
 *  not declare `dryRun: 'rows-by-age'` is NOT run. A tenant under legal hold is
 *  reported as held, as the real sweep would skip it. */
export async function countRetained(
  tenantId: string,
  classification: DataClassification,
  cutoffIso: string,
): Promise<DryRunCount[]> {
  if (!tenantId) return [];
  const hold = await getRetentionHold(tenantId);
  if (hold) return [{ feature: 'legal-hold', counted: false, error: `legal_hold:${hold.reason}` }];
  const out: DryRunCount[] = [];
  for (const p of purgers) {
    if (p.dryRun !== 'rows-by-age') { out.push({ feature: p.feature, counted: false }); continue; }
    const scope = { matched: 0 };
    try {
      await dryRunScope.run(scope, () => p.purge(tenantId, classification, cutoffIso));
      out.push({ feature: p.feature, counted: true, wouldDelete: scope.matched });
    } catch (err) {
      out.push({ feature: p.feature, counted: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

/** Test-only: clear registered purgers (mirrors `__resetSubjectErasers`). */
export function __resetRetentionPurgers(): void {
  const saved = [...purgers];
  noteTestWipe('retentionPurgers', () => restoreArrayUnion(purgers, saved, (p) => p));
  purgers.length = 0;
}

/**
 * ADR 0951 D3/D4 — a store whose retention window is a property of the DATA, not
 * of tenant governance policy. The governance fan-out above runs only for governed
 * tenants with a configured window, behind `OPENWOP_RETENTION_SWEEP_ENABLED`; a
 * session recording must still age out at its own default (30 days) on a host
 * that never configured either. The retention daemon runs these on its DEFAULT-ON
 * half (beside the ADR 0380 size TTLs), so the window holds on every posture.
 *
 * Contract: idempotent; strictly per-row; MUST skip a tenant under legal hold
 * (the daemon passes no tenant — the sweep resolves each row's); returns what it
 * deleted and what matched but failed. Never run under a retention dry run.
 */
export interface DefaultWindowSweep {
  feature: string;
  sweep(nowMs: number): Promise<PurgeOutcome>;
}
const defaultWindowSweeps = new Map<string, DefaultWindowSweep>();
/** Register by feature (a repeated boot overwrites its own slot). */
export function registerDefaultWindowSweep(s: DefaultWindowSweep): void {
  defaultWindowSweeps.set(s.feature, s);
}
/** Run every registered default-window sweep once. Best-effort per feature: one
 *  failure is logged and never blocks the rest. */
export async function runDefaultWindowSweeps(nowMs: number = Date.now()): Promise<PurgeResult[]> {
  const out: PurgeResult[] = [];
  for (const s of defaultWindowSweeps.values()) {
    try {
      const r = await s.sweep(nowMs);
      out.push({ feature: s.feature, deleted: r.deleted, failed: r.failed ?? 0, ok: true });
      if (r.deleted > 0 || (r.failed ?? 0) > 0) log.info('default_window_swept', { feature: s.feature, deleted: r.deleted, failed: r.failed ?? 0 });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.error('default_window_sweep_failed', { feature: s.feature, error });
      out.push({ feature: s.feature, deleted: 0, failed: 0, ok: false, error });
    }
  }
  return out;
}
