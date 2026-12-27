/**
 * Retention sweep daemon (ADR 0077 Phase 3). Periodically deletes data past its
 * retention window, per (tenant, DataClassification), by fanning out to the
 * `registerRetentionPurger` seam. Time-based + subject-agnostic — distinct from the
 * subject-keyed GDPR erasure (`subjectErasure.ts`).
 *
 * DESTRUCTIVE → default OFF: the START is gated behind `OPENWOP_RETENTION_SWEEP_ENABLED`
 * at the boot call site (index.ts). Mirrors the `scheduleDaemon`/`refreshDaemon` pattern:
 * pure `processRetentionSweep(deps, now)` for deterministic tests; a re-entrancy-guarded
 * `setInterval(...).unref()` loop; a per-(tenant,classification,day) idempotency lease so
 * multiple fleet instances don't double-sweep; the audit row IS the tombstone (no separate
 * tombstone store exists — every purge emits `governance.retention.purged`).
 *
 * @see src/host/scheduleDaemon.ts — the daemon pattern this follows.
 */

import { buildRetentionClassReport, runRetentionClassReportDailyOnce, type RetentionClassReport } from './retentionClassReport.js';
import { runRetentionClassSweepOnce, runRowExpirySweepOnce } from './retentionClassSweep.js';
import { classCoverage } from './retentionClassConfirm.js';
import type { Storage } from '../storage/storage.js';
import { runUnderWorkerContract } from '../storage/eventEraAdapter.js';
import { __runRetentionSweepOnce, __runTransientDefGcOnce } from './runRetentionSweeper.js';
import { sweepExpiredWorkflowProposals } from './workflowComposeTool.js';
import { defaultRetentionDays } from '../storage/runRetentionStamp.js';
import { createLogger } from '../observability/logger.js';
import { getInstanceId } from './instanceId.js';
import { getGovernancePolicy, listGovernedTenants, type GovernancePolicy } from './governanceService.js';
import { countRetained, purgeRetained, runDefaultWindowSweeps, type DryRunCount } from './retentionPurger.js';
import type { DataClassification } from './dataClassification.js';
import { purgeTenantHostExt } from './hostExtPersistence.js';
import { runAnonTeardownHooks } from './accountDeletion.js';
import { purgeTenantOverrides } from './featureToggles/service.js';
import { deletableOwnedWorkflowIds, purgeTenantOwnedWorkflowDefs, workflowOwnerTenants } from './workflowOwnership.js';
import { deleteRegisteredWorkflow } from './workflowsRegistry.js';
import { purgeTenantVectors } from './vector/vectorTenantPurge.js';
import { anonSecretsPersistEnabled, clearTenantSecretCache, purgeExpiredTenantSecrets } from '../byok/secretResolver.js';
import { __runKvAgeOutOnce } from './kvAgeOut.js';
import { reconcileTenantIndexesOnce } from './tenantIndexAdoption.js';
import { runStorageGrowthGaugeOnce } from './storageGrowthGauge.js';
import { registerIntegrityGauge, runIntegrityGaugesOnce } from './integrityGauges.js';
import { runRunChildGauge } from './runChildGauge.js';
import { runTenantIndexAgreement } from './tenantIndexAgreement.js';
import { runRunCostReconcile } from './runCostReconcile.js';
import { runOrphanScanOnce, type OrphanScanWorkflowCatalog } from './orphanScan.js';
import { eraseTenantOwnedUsage } from '../providers/managedProvider.js';
import { getRetentionHold, listHeldTenantsFrom } from './retentionHold.js';
import { countNotificationRetention, pruneNotificationRetention, type NotificationRetentionDryRun } from '../notifications/retention.js';
import { claimTeardownRetry, compareTeardownNow, readTeardownProgress, startTeardownProgress, sweepTeardownProgress, type TeardownProgressRecorder, type TeardownTouched } from './tenantTeardownWalk.js';

const log = createLogger('host.retentionSweep');

const POLL_INTERVAL_MS = 60 * 60_000; // hourly — retention is day-granular
const DAY_MS = 86_400_000;
const CLAIM_KEY_PREFIX = 'retention-sweep:';   // the per-slot START lease (mutual exclusion)
const DONE_KEY_PREFIX = 'retention-swept:';    // the per-slot COMPLETION marker (GOV-3)
const CLAIM_PRUNE_AGE_MS = 2 * DAY_MS;
/** GOV-3 — a START claim older than this with NO completion marker is treated as a CRASHED
 *  holder, and the slot becomes eligible for same-day recovery instead of waiting for the
 *  next calendar day. Generous (2 poll intervals) so a normally-running sweep is never
 *  mistaken for a crash. Safe even if mis-tuned: the purge is idempotent (re-deleting an
 *  already-gone row is a no-op), so the lease is an EFFICIENCY guard, not a correctness one —
 *  a rare double-recovery is harmless redundant work, never data damage. */
const STALE_CLAIM_MS = 2 * POLL_INTERVAL_MS;
/** ADR 0380 §1 — TTL (days) for the Layer-1 HTTP idempotency cache. Default ON
 *  at 7 (generous vs Stripe's 24h window); `0` disables. Read per tick so tests
 *  and a live env update take effect without a restart. */
export function idempotencyTtlDays(): number {
  const raw = process.env.OPENWOP_IDEMPOTENCY_TTL_DAYS;
  if (raw === undefined || raw.trim() === '') return 7;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 7;
}
/** Classifications the sweep considers, with their default window (days) when unset.
 *  BOTH default to `null` (opt-in): retention purge only runs when an admin EXPLICITLY
 *  configures a window (`retention.confidentialPiiDays` / `retention.internalDays`).
 *  ADR 0081 P5 correction: the original `confidential-pii: 365` default meant registering
 *  ANY governance policy (e.g. a provider allowlist) silently armed a 365-day PII purge of
 *  durable, user-authored records (contacts/profiles/comments) once the sweep is enabled —
 *  a latent data-loss footgun. Making it opt-in (matching `internal`) requires deliberate
 *  intent before any personal data is auto-deleted. The PRD's 365 is now the recommended
 *  value an admin SETS, not an implicit default. */
const SWEPT: ReadonlyArray<{ classification: DataClassification; defaultDays: number | null }> = [
  { classification: 'confidential-pii', defaultDays: null },
  { classification: 'internal', defaultDays: null },
];

/** Resolve the retention window (days) for a classification, or null ⇒ never purge. */
export function windowDaysFor(policy: GovernancePolicy | null, classification: DataClassification, defaultDays: number | null): number | null {
  const r = policy?.retention;
  if (classification === 'confidential-pii') return r?.confidentialPiiDays ?? defaultDays;
  if (classification === 'internal') return r?.internalDays ?? defaultDays;
  return null; // 'public' is never retention-swept
}

export interface RetentionSweepDeps {
  storage: Storage;
  /** The runtime workflow catalog, so the ADR 1181 orphan scan resolves a
   *  workflow id the way a run does (host-pinned ids included). */
  workflowCatalog?: OrphanScanWorkflowCatalog;
}

/** Sweep every governed tenant × classification once. Returns the total rows purged by
 *  THIS instance. Exported pure for deterministic tests (pass `now`). */
export async function processRetentionSweep(deps: RetentionSweepDeps, now: number = Date.now()): Promise<number> {
  const tenants = await listGovernedTenants(); // explicit enumeration — never a wildcard
  const slot = Math.floor(now / DAY_MS); // one sweep per (tenant,classification) per day
  let purgedTotal = 0;
  let failedTotal = 0; // rows that matched the cutoff but could not be deleted (GOV-6 metrics)
  let claimedSlots = 0; // (tenant,classification) slots THIS instance owned + swept this tick
  let recoveredSlots = 0; // slots re-swept after a crashed holder (GOV-3)
  const nowIso = new Date(now).toISOString();
  for (const tenantId of tenants) {
    if (!tenantId) continue;
    const policy = await getGovernancePolicy(tenantId);
    for (const { classification, defaultDays } of SWEPT) {
      const days = windowDaysFor(policy, classification, defaultDays);
      if (days == null) continue; // no window ⇒ never purge this classification
      const slotKey = `${CLAIM_KEY_PREFIX}${tenantId}:${classification}:${slot}`;
      const doneKey = `${DONE_KEY_PREFIX}${tenantId}:${classification}:${slot}`;
      // GOV-3 — acquire the slot. The START claim gives mutual exclusion for the common
      // case; if it's already held, recover ONLY when that claim is STALE (its holder
      // crashed) AND the slot was never completed. We decide "completed?" by atomically
      // claiming the COMPLETION marker: winning it ⇒ not completed ⇒ recover; losing it ⇒
      // already done ⇒ skip. A normally-finished sweep writes the marker (below), so a
      // stale-but-completed slot is correctly skipped (no hourly re-scan regression).
      const start = await deps.storage.claimOnce(slotKey, nowIso);
      let sweep = start.claimed;
      let recovered = false;
      if (!sweep) {
        const ageMs = now - Date.parse(start.existing?.createdAt ?? nowIso);
        if (ageMs >= STALE_CLAIM_MS) {
          const done = await deps.storage.claimOnce(doneKey, nowIso);
          if (done.claimed) { sweep = true; recovered = true; } // marker absent ⇒ holder crashed
        }
      }
      if (!sweep) continue; // another instance owns this slot, or it's already completed
      claimedSlots += 1;
      if (recovered) { recoveredSlots += 1; log.warn('retention_slot_recovered', { tenantId, classification, slot }); }
      const cutoffIso = new Date(now - days * DAY_MS).toISOString();
      const results = await purgeRetained(tenantId, classification, cutoffIso);
      for (const r of results) {
        purgedTotal += r.deleted;
        failedTotal += r.failed;
        // The audit row IS the tombstone — never a silent cascade. Best-effort: an
        // audit-store failure must not abort the remaining tenants/classifications nor
        // suppress sibling tombstones (the delete already happened); log instead.
        // A purger that threw (`ok:false`) OR completed but could not delete some matched
        // rows (`failed>0`) is a partial_failure — the audit row carries the count + reason
        // so an operator can tell a clean no-op from a degraded purge (GOV-4).
        const outcome = !r.ok || r.failed > 0 ? 'partial_failure' : r.deleted > 0 ? 'success' : 'noop';
        await deps.storage.appendAudit({
          timestamp: new Date(now).toISOString(),
          action: 'governance.retention.purged',
          resource: `governance:${tenantId}`,
          outcome,
          payload: {
            tenantId, classification, feature: r.feature, cutoffIso, deleted: r.deleted,
            ...(r.failed > 0 ? { failed: r.failed } : {}),
            ...(r.error ? { error: r.error } : {}),
          },
        }).catch((err) => log.error('retention_audit_failed', {
          tenantId, classification, feature: r.feature, deleted: r.deleted,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
      // GOV-3 — mark the slot COMPLETED so a later stale-claim recovery tick knows this
      // slot finished and skips it (the marker reaching us via `done.claimed` in the
      // recovery path means it's already present; this overwrite is harmless). Best-effort:
      // if the write fails the slot may be redundantly re-swept later — idempotent, so safe.
      await deps.storage.putOnce({ key: doneKey, responseBody: 'done', responseStatus: 200, createdAt: nowIso })
        .catch((err) => log.error('retention_done_mark_failed', { tenantId, classification, error: err instanceof Error ? err.message : String(err) }));
    }
  }
  // Sweep-completion metric (GOV-6): one structured line an operator/SRE can alert on —
  // how many slots this instance owned, how much it deleted, and whether any rows failed.
  if (claimedSlots > 0 || purgedTotal > 0) {
    log.info('retention_sweep_completed', { tenantsConsidered: tenants.length, claimedSlots, recoveredSlots, purged: purgedTotal, failed: failedTotal });
  }
  return purgedTotal;
}

export interface RetentionSweepDaemon {
  stop(): void;
  /** Run one tick immediately (grade-code C1 test seam — pins that the
   *  DEFAULT-posture tick, run retention disabled, still runs the
   *  proposal-hygiene sweep). Same body the interval runs. */
  tickNow(): Promise<void>;
}

/** WHROT-3 — batch size and per-tick batch cap for the delivery-secret backfill. */
const SECRET_BLANK_BATCH = 5_000;
const SECRET_BLANK_MAX_BATCHES = 20;

/** Drain up to `SECRET_BLANK_MAX_BATCHES` batches of the WHROT-3 backlog. Exported for tests. */
export async function blankTerminalDeliverySecretBacklog(storage: Storage): Promise<number> {
  let total = 0;
  for (let i = 0; i < SECRET_BLANK_MAX_BATCHES; i++) {
    const n = await storage.blankTerminalDeliverySecrets(SECRET_BLANK_BATCH);
    total += n;
    if (n < SECRET_BLANK_BATCH) break;
  }
  return total;
}

/** ADR 0287 — per-tick batch cap so engine pruning can't stall a sweep tick. */
const RUN_PRUNE_BATCH = 500;

/** Read a day-count env gate: unset/0/invalid = DISABLED (fail-closed for a
 *  destructive sweep — a reference host must never silently destroy run history). */
function retentionDaysEnv(name: string): number {
  const n = Number(process.env[name] ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/**
 * ADR 0287 — engine-table retention (grade-data RUN-2), operator OPT-IN:
 *  - `OPENWOP_RUN_RETENTION_DAYS` > 0 ⇒ prune TERMINAL runs older than that,
 *    WITH all children (whole-run only — event-thinning would be replay-
 *    dishonest), batched per tick.
 *  - `OPENWOP_WEBHOOK_DELIVERY_RETENTION_DAYS` > 0 ⇒ prune delivered/dead
 *    delivery rows older than that.
 *  - ADR 0566: `OPENWOP_NOTIFICATIONS_RETENTION_DAYS` > 0 ⇒ delete inbox rows
 *    older than that; `OPENWOP_NOTIFICATIONS_MAX_PER_RECIPIENT` > 0 ⇒ cap each
 *    recipient's rows (archived, then read; never unread). A row linked to an
 *    OPEN approval or interrupt is never deleted. Both unset ⇒ off.
 * Every purge emits the standard `governance.retention.purged` audit row (the
 * audit row IS the tombstone — the daemon's doctrine). Exported for tests.
 */
export async function pruneEngineTables(deps: RetentionSweepDeps, now: number = Date.now()): Promise<{ runs: number; childRows: number; deliveries: number; notifications: number }> {
  let runs = 0;
  let childRows = 0;
  let deliveries = 0;
  const runDays = Math.trunc(defaultRetentionDays()); // ADR 1172 — env, else the new-install default
  // ADR 1172 correction (grade-workflows, closes CNWF-16) — this prune now
  // honours legal holds like the run-retention sweeper does (and, inside the
  // adapter, pinned runs and live forks' sources). A hold read that throws
  // skips the run prune for this tick: pruning under a hold is the defect,
  // a day's delay is not.
  let heldTenantIds: string[] | null = null;
  if (runDays > 0) {
    try {
      heldTenantIds = [...(await listHeldTenantsFrom(deps.storage))];
    } catch (err) {
      log.error('engine_prune_hold_read_failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (runDays > 0 && heldTenantIds !== null) {
    const cutoffIso = new Date(now - runDays * 86_400_000).toISOString();
    const res = await deps.storage.pruneTerminalRuns(cutoffIso, RUN_PRUNE_BATCH, { heldTenantIds });
    runs = res.runs;
    childRows = res.childRows;
    if (res.runs > 0) {
      await deps.storage.appendAudit({
        timestamp: new Date(now).toISOString(),
        action: 'governance.retention.purged',
        resource: 'governance:engine',
        outcome: 'success',
        payload: { feature: 'engine-runs', cutoffIso, deleted: res.runs, childRows: res.childRows },
      }).catch((err) => log.error('retention_audit_failed', { error: err instanceof Error ? err.message : String(err) }));
    }
  }
  const whDays = retentionDaysEnv('OPENWOP_WEBHOOK_DELIVERY_RETENTION_DAYS');
  if (whDays > 0) {
    deliveries = await deps.storage.pruneWebhookDeliveries(now - whDays * 86_400_000);
    if (deliveries > 0) {
      await deps.storage.appendAudit({
        timestamp: new Date(now).toISOString(),
        action: 'governance.retention.purged',
        resource: 'governance:engine',
        outcome: 'success',
        payload: { feature: 'webhook-deliveries', cutoffMs: now - whDays * 86_400_000, deleted: deliveries },
      }).catch((err) => log.error('retention_audit_failed', { error: err instanceof Error ? err.message : String(err) }));
    }
  }
  // ADR 0566 — notification retention. Its own legal-hold read and audit rows
  // live in the leg; a failure there must not undo the legs above.
  const notifications = await pruneNotificationRetention({ storage: deps.storage }, now).catch((err) => {
    log.warn('notification retention tick error', { error: err instanceof Error ? err.message : String(err) });
    return 0;
  });
  return { runs, childRows, deliveries, notifications };
}


/** ADR 0372 — the abandoned `anon:*` tenants at this instant, or null when the
 *  lifecycle is off (`OPENWOP_ANON_TENANT_RETENTION_DAYS` unset/0). Read-only:
 *  shared by the teardown below and the retention dry run. */
async function findAbandonedAnonTenants(
  deps: RetentionSweepDeps,
  now: number,
): Promise<{ cutoffIso: string; abandoned: Array<{ tenantId: string; anchor: 'runs' | 'hostext' }> } | null> {
  const days = retentionDaysEnv('OPENWOP_ANON_TENANT_RETENTION_DAYS');
  if (days <= 0) return null;
  const cutoffIso = new Date(now - days * 86_400_000).toISOString();
  const activity = await deps.storage.listTenantActivity('anon:', 500);
  // Grade-pass DATA-1 — the RUNLESS leg: tenants with hostext rows but zero
  // runs (e.g. Studio provisioning on first touch) were permanently invisible
  // to the run-anchored enumerator above. A runless tenant is abandoned only
  // when BOTH its newest hostext write AND its newest chat touch predate the
  // cutoff — an active chat-only tenant is never torn down.
  const runAnchored = new Set(activity.map((t) => t.tenantId));
  const hostextOnly = (await deps.storage.listHostExtTenantActivity('anon:', 500))
    .filter((t) => !runAnchored.has(t.tenantId));
  const abandoned: Array<{ tenantId: string; anchor: 'runs' | 'hostext' }> = [
    ...activity
      .filter((t) => {
        const human = [t.lastHumanRunAt, t.lastChatAt].filter((x): x is string => x !== null)
          .sort((a, b) => (Date.parse(a) || 0) - (Date.parse(b) || 0)).pop() ?? null;
        return human !== null ? isEarlierThan(human, cutoffIso) : t.firstRunAt !== null && isEarlierThan(t.firstRunAt, cutoffIso);
      })
      .map((t) => ({ tenantId: t.tenantId, anchor: 'runs' as const })),
    ...hostextOnly
      .filter((t) => isEarlierThan(t.lastHostExtAt, cutoffIso) && (t.lastChatAt === null || isEarlierThan(t.lastChatAt, cutoffIso)))
      .map((t) => ({ tenantId: t.tenantId, anchor: 'hostext' as const })),
  ];
  return { cutoffIso, abandoned };
}

/** Teardown steps that a test can substitute (the two run-INDEPENDENT purges).
 *  Defaults to the real module functions. */
export interface AnonTeardownHooks {
  /** ADR 1191 review — `onPurged` reports each namespace (and tenant purge hook)
   *  the purge deleted from, for the compare's `undeclared` diff and the
   *  progress heartbeat. `purgeTenantHostExt` honours it; a substitute may ignore it. */
  purgeHostExt: (tenantId: string, opts?: { onPurged?: (namespace: string, rows: number) => void }) => Promise<unknown>;
  purgeToggleOverrides: (tenantId: string) => Promise<unknown>;
  /** ADR 0595 — the `wfreg:` half. Defaulted, so an existing caller passing a
   *  partial hook object is a COMPILE error rather than a silently-skipped
   *  purge (the absence-is-a-claim shape). */
  purgeOwnedWorkflowDefs: (tenantId: string) => Promise<unknown>;
}

/** `purgeTenantHostExt`'s ghost-row count, when the purge returned one. */
function ghostRowsOf(result: unknown): number {
  if (typeof result !== 'object' || result === null || !('ghostRows' in result)) return 0;
  const n = result.ghostRows;
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
}

/**
 * The anon lane's teardown steps for one tenant, each recorded on `progress`.
 * Throws on the first failing step (the caller marks the record `failed`).
 * Every step is idempotent (ADR 1191 D4), which is what lets the sweep re-run a
 * failed or stalled teardown from its progress record alone.
 *
 * RE-ENTRANT ORDERING (grade-pass RETENTION-DATA-1, extended by DATA-1's
 * runless leg): purge the ANCHOR-independent, idempotent stores FIRST; delete
 * the tenant's ANCHOR — the store its enumerator leg reads — LAST. So a crash
 * mid-teardown leaves the tenant re-surfaceable next tick and the retry
 * finishes the job, instead of stranding orphans the enumerator can never
 * reach again (the ADR 0287 lesson). For a run-anchored tenant that's
 * runs-last; for a hostext-anchored (runless) tenant it is HOSTEXT-last —
 * purging hostext first would deanchor it with toggle rows still standing.
 * (Since ADR 1191 review H2 the progress record is a second anchor: a teardown
 * that fails or stalls is retried from it even when the enumerator can no
 * longer see the tenant.)
 *
 * ADR 0595 (`WFAWF-8`) — the tenant's authored workflow DEFINITIONS go FIRST.
 * `wfreg:` rows carry no JSON tenantId and sit outside the `hostext:` walk by
 * construction, and the purge reads the ownership rows the hostext purge
 * deletes (the same reason `routes/account.ts` states). It is also
 * anchor-independent and idempotent, so the anchor-last rule holds either way.
 */
async function runAnonTeardownSteps(
  deps: RetentionSweepDeps,
  tenantId: string,
  anchor: 'runs' | 'hostext',
  hooks: AnonTeardownHooks,
  progress: TeardownProgressRecorder,
): Promise<TeardownTouched> {
  const hostextNamespaces: string[] = [];
  let ghostRows = 0;
  // ADR 1191 grade fix W3WF-3 — the definitions the purge below will delete,
  // read before it runs, so the compare can probe their `wfreg:` rows.
  const ownedWorkflowIds = await deletableOwnedWorkflowIds(tenantId).catch(() => undefined);
  const purgeHostExt = async (): Promise<void> => {
    // Review M3 — each purged namespace is also a (throttled) heartbeat.
    const result = await hooks.purgeHostExt(tenantId, { onPurged: (ns) => { hostextNamespaces.push(ns); progress.heartbeat(); } });
    ghostRows = ghostRowsOf(result);
  };
  // ADR 0697 follow-up — the per-subject usage buckets this tenant owns are
  // keyed by a hash, so the exact-match introspection inside
  // `deleteAllTenantData` cannot reach them. Swept before the SQL half: if
  // teardown fails midway the orphans are already gone, which fails safe.
  const usageThenSql = async (): Promise<void> => {
    await eraseTenantOwnedUsage(deps.storage, tenantId);
    await progress.step('usage-buckets');
    await deps.storage.deleteAllTenantData(tenantId);
    await progress.step('sql-tables');
  };
  await runAnonTeardownHooks(tenantId); // before any row or credential goes; never throws
  await hooks.purgeOwnedWorkflowDefs(tenantId);
  await progress.step('owned-workflow-defs');
  if (anchor === 'runs') {
    await purgeHostExt();
    await progress.step('hostext');
    await hooks.purgeToggleOverrides(tenantId);
    await progress.step('toggle-overrides');
    await usageThenSql();
  } else {
    await hooks.purgeToggleOverrides(tenantId);
    await progress.step('toggle-overrides');
    await usageThenSql();
    await purgeHostExt();
    await progress.step('hostext');
  }
  await purgeTenantVectors(tenantId); // KB-2 — see the account-delete note
  await progress.step('vectors');
  clearTenantSecretCache(tenantId);
  await progress.step('secret-cache');
  return { lane: 'anon', steps: [...progress.ran], hostextNamespaces, ghostRows, ...(ownedWorkflowIds ? { ownedWorkflowIds } : {}) };
}

/** ADR 0372 — anon-tenant lifecycle (operator OPT-IN, default OFF):
 *  `OPENWOP_ANON_TENANT_RETENTION_DAYS` > 0 ⇒ tear down `anon:*` tenants with
 *  no HUMAN activity for that many days, via the SAME teardown steps the
 *  account-delete route uses (host-ext registry walk → per-tenant toggle
 *  overrides → SQL cascade → secret cache). Human activity = a NON-scheduler
 *  run (`metadata.schedule` absent) or a chat-session update — scheduler-fired
 *  runs never count (the 2026-07-15 lesson: 61 flood tenants looked "active"
 *  purely from their own runaway crons). A tenant with no human signal at all
 *  is abandoned once its FIRST run predates the cutoff. Anon tenants cannot
 *  hold shared-workspace memberships (sign-in required), so the route's
 *  membership cascade is deliberately not replicated. Batched — teardown
 *  walks ~180 host-ext collections per tenant. One audit tombstone each.
 *  Exported for tests. */
const ANON_TEARDOWN_BATCH = 5;

/** TDW-8 — `at` is later than `since`, compared as instants, never as
 *  strings. Adapters render timestamps differently (Postgres `::text` is
 *  `2026-11-30 14:00:00+00`, with a space that sorts below an ISO `T`), so a
 *  string compare read a same-day return as older than the teardown. A value
 *  that does not parse counts as later: the caller treats "later" as "active",
 *  and a retry is skipped rather than run on a guess. Exported for tests. */
export function isLaterThan(at: string, since: string): boolean {
  const a = Date.parse(at);
  const b = Date.parse(since);
  if (Number.isNaN(a) || Number.isNaN(b)) return true;
  return a > b;
}

/** TDW-8 — `at` is before `cutoffIso`, as instants. A value that does not
 *  parse is NOT before the cutoff, so it never makes a tenant look abandoned. */
function isEarlierThan(at: string, cutoffIso: string): boolean {
  const a = Date.parse(at);
  const b = Date.parse(cutoffIso);
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  return a < b;
}

/** TDW-6 — whether `tenantId` shows human activity (a non-scheduler run, a chat
 *  touch, a hostext write) after its unfinished teardown record started. A read
 *  that fails says "active": a retry is skipped rather than run on a guess. */
async function activeSinceTeardownStarted(storage: Storage, tenantId: string): Promise<boolean> {
  try {
    const rec = await readTeardownProgress(storage, tenantId, 'anon');
    if (!rec) return false;
    const since = rec.startedAt;
    const runs = (await storage.listTenantActivity(tenantId, 50)).find((t) => t.tenantId === tenantId);
    const hostext = (await storage.listHostExtTenantActivity(tenantId, 50)).find((t) => t.tenantId === tenantId);
    const seen = [runs?.lastHumanRunAt ?? null, runs?.lastChatAt ?? null, hostext?.lastHostExtAt ?? null, hostext?.lastChatAt ?? null]
      .filter((x): x is string => x !== null);
    return seen.some((at) => isLaterThan(at, since));
  } catch {
    return true;
  }
}

export async function pruneAbandonedAnonTenants(
  deps: RetentionSweepDeps,
  now: number = Date.now(),
  hooks: AnonTeardownHooks = {
    purgeHostExt: purgeTenantHostExt,
    purgeToggleOverrides: purgeTenantOverrides,
    purgeOwnedWorkflowDefs: (tenantId) => purgeTenantOwnedWorkflowDefs(tenantId, deleteRegisteredWorkflow),
  },
): Promise<number> {
  let torn = 0;
  let heldSkipped = 0;
  // ADR 1191 review H2 — first the progress records: expired and malformed
  // ones are deleted, and every anon teardown that failed or stalled is run
  // again (each step is idempotent). This is what keeps a failed record from
  // living forever, and what finishes a tenant the enumerator below can no
  // longer see (its anchor already deleted). It runs even with the lifecycle
  // turned off since: those tenants are already partly deleted.
  const retried = new Set<string>();
  // ADR 1191 grade fix TDW-1 — every retry ATTEMPT spends a batch slot, failed
  // or not: up to 100 failing teardowns no longer run per tick.
  let attempted = 0;
  let retryTorn = 0;
  const sweep = await sweepTeardownProgress(deps.storage, now);
  if (sweep.expired > 0) log.info('teardown_progress_expired', { count: sweep.expired });
  for (const tenantId of sweep.retry) {
    if (attempted >= ANON_TEARDOWN_BATCH) break;
    if (!tenantId.startsWith('anon:')) continue; // the anon lane only ever tears down anon tenants
    let progress: TeardownProgressRecorder | null = null;
    try {
      if (await getRetentionHold(tenantId)) { heldSkipped += 1; continue; }
      // TDW-6 — an anon tenant active again since its teardown started is not
      // torn down from a stale record (the record expires on its own).
      if (await activeSinceTeardownStarted(deps.storage, tenantId)) {
        log.info('anon_teardown_retry_skipped_active', { tenantId });
        continue;
      }
      // TDW-6 — claim it (CAS lease) so two instances never run the same retry.
      if (!(await claimTeardownRetry(deps.storage, tenantId, now))) continue;
      retried.add(tenantId);
      attempted += 1;
      progress = await startTeardownProgress(deps.storage, tenantId, 'anon', Date.now, { claimed: true });
      const touched = await runAnonTeardownSteps(deps, tenantId, 'runs', hooks, progress);
      await progress.done();
      progress = null;
      await compareTeardownNow(deps.storage, tenantId, touched);
      torn += 1;
      retryTorn += 1;
      await deps.storage.appendAudit({
        timestamp: new Date(now).toISOString(),
        action: 'governance.retention.purged',
        resource: 'governance:engine',
        outcome: 'success',
        payload: { feature: 'anon-tenant-lifecycle', tenantId, retried: true },
      }).catch((err) => log.error('retention_audit_failed', { error: err instanceof Error ? err.message : String(err) }));
    } catch (err) {
      if (progress) await progress.failed();
      log.warn('anon tenant teardown retry failed', { tenantId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (retried.size > 0) log.info('anon_teardown_retried', { count: retried.size });

  const found = await findAbandonedAnonTenants(deps, now);
  if (!found) return torn;
  const { cutoffIso, abandoned } = found;
  for (const t of abandoned) {
    if (retried.has(t.tenantId)) continue; // already run again above, this tick
    // ADR 1191 — this tenant's teardown progress record (never fails the teardown).
    let progress: TeardownProgressRecorder | null = null;
    // Grade-pass F-3: the batch counts TEARDOWNS, not candidates — an M2 skip
    // (runless entry that turns out to own runs) must not consume a slot, or
    // deterministic-order skips could starve real abandoned tenants forever.
    // TDW-1: a retry that FAILED above still spent its slot.
    if (torn + (attempted - retryTorn) >= ANON_TEARDOWN_BATCH) break;
    try {
      // CONS-4 / review F2 — the LEGAL HOLD gate. This lane destroys a WHOLE
      // TENANT and had zero hold references, while ADR 0586 D2 claimed to gate
      // "every destructive lane". It is a background sweep with nobody waiting,
      // so the posture is SKIP-AND-REPORT, matching `purgeRetained` and
      // `runRetentionSweeper`'s `skippedHold` — not a throw, which would abort
      // the whole batch and starve the unheld tenants behind this one.
      //
      // Read per candidate rather than once per tick: the candidate list is
      // capped at 500 + 500 and the loop is capped at 5 teardowns, so this is
      // at most a handful of reads, and a hold placed mid-tick is honoured.
      // The same spoliation argument as the account lane applies with more
      // force here — nobody is watching, so an ungated teardown would delete a
      // held tenant AND its hold row with no operator in the loop at all.
      if (await getRetentionHold(t.tenantId)) {
        heldSkipped += 1;
        continue;
      }
      // RE-ENTRANT ORDERING (grade-pass RETENTION-DATA-1, extended by DATA-1's
      // runless leg): purge the ANCHOR-independent, idempotent stores FIRST;
      // delete the tenant's ANCHOR — the store its enumerator leg reads —
      // LAST. So a crash mid-teardown leaves the tenant re-surfaceable next
      // tick and the retry finishes the job, instead of stranding orphans the
      // enumerator can never reach again (the ADR 0287 lesson). For a
      // run-anchored tenant that's runs-last; for a hostext-anchored (runless)
      // tenant it is HOSTEXT-last — purging hostext first would deanchor it
      // with toggle rows still standing.
      // ADR 0595 (`WFAWF-8`) — the tenant's authored workflow DEFINITIONS.
      // `wfreg:` rows carry no JSON tenantId and sit outside the `hostext:`
      // walk by construction, so NONE of the purges below reach them: every
      // workflow an anon tenant authored was orphaned permanently, forever.
      // The account-delete route has called this since ADR 0473 D1; this leg
      // never did — the same purge, one lane short. Reachability is proved PER
      // LANE, and a shared helper with one caller is a helper with one lane.
      //
      // Placed FIRST in both legs, for the same reason `routes/account.ts`
      // states: it reads the ownership rows the hostext purge deletes. It is
      // also anchor-independent and idempotent, so the re-entrant ordering
      // rule above (anchor LAST) is preserved either way.
      //
      // The runless leg's run-EXISTS probe is HOISTED above this call. It was
      // a `continue` INSIDE the else-branch, so purging first would have
      // destroyed an active tenant's workflows and then declined to tear the
      // tenant down — a fix that is worse than the bug it closes. Hoisting
      // keeps ONE call site and leaves the probe's semantics identical.
      if (t.anchor !== 'runs') {
        // Review M2 — the dedupe set is built from a 500-capped run-anchored
        // list; past the cap an ACTIVE tenant could reach this leg on stale
        // hostext evidence alone. A run-EXISTS probe is the last line: any
        // runs ⇒ this tenant belongs to the run leg's evidence — skip, it
        // re-surfaces there next tick.
        const anyRun = await deps.storage.listRuns({ tenantId: t.tenantId, limit: 1 });
        if (anyRun.length > 0) continue;
      }
      progress = await startTeardownProgress(deps.storage, t.tenantId, 'anon');
      const touched = await runAnonTeardownSteps(deps, t.tenantId, t.anchor, hooks, progress);
      // Review H1: closed and cleared, so nothing below can re-mark it `failed`.
      await progress.done();
      progress = null;
      // ADR 1191 — compare what is left against the catalog walk. Awaited (review
      // LOW): nobody waits on this lane, so the compare is never skipped here.
      await compareTeardownNow(deps.storage, t.tenantId, touched);
      torn += 1;
      await deps.storage.appendAudit({
        timestamp: new Date(now).toISOString(),
        action: 'governance.retention.purged',
        resource: 'governance:engine',
        outcome: 'success',
        payload: { feature: 'anon-tenant-lifecycle', tenantId: t.tenantId, cutoffIso },
      }).catch((err) => log.error('retention_audit_failed', { error: err instanceof Error ? err.message : String(err) }));
    } catch (err) {
      if (progress) await progress.failed();
      log.warn('anon tenant teardown failed', { tenantId: t.tenantId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  // A hold that BLOCKED a teardown is an audit finding, not a footnote: it is
  // the evidence that the hold did its job. Logged even when nothing was torn
  // down, because "held everything" and "found nothing" must not read alike.
  if (heldSkipped > 0) log.info('anon_teardown_skipped_hold', { heldSkipped, cutoffIso });
  if (torn > 0) log.info('anon_tenants_torn_down', { count: torn, cutoffIso, batch: ANON_TEARDOWN_BATCH });
  return torn;
}

/** MyndHyve R7 — `OPENWOP_RETENTION_SWEEP_DRY_RUN=true`: every user-data leg of
 *  the tick REPORTS what it would delete instead of deleting. Read per tick.
 *  The key-hygiene legs still delete under a dry run, on purpose, because they
 *  remove only what no read can use: retired webhook secrets (WHROT-1), secret
 *  copies on terminal deliveries (WHROT-3) and expired anonymous BYOK secret
 *  rows (ADR 1202 D4). The last logs `dryRun: true` beside its count (FIWF-4). */
export function retentionDryRun(): boolean {
  return process.env.OPENWOP_RETENTION_SWEEP_DRY_RUN === 'true';
}

/** How many ADR 0371 run-retention candidates a dry run reads at most. */
const DRY_RUN_RUN_SCAN = 1000;

export interface RetentionDryRunReport {
  /** ADR 0077 governance purge, per (tenant, classification) with a window. */
  governance: Array<{ tenantId: string; classification: DataClassification; cutoffIso: string; purgers: DryRunCount[] }>;
  /** ADR 0287 engine tables; null where the knob is off. */
  engine: { terminalRuns: number | null; webhookDeliveries: number | null };
  /** ADR 0371 run retention: runs past their stamped removal time, BEFORE the
   *  sweeper's pin / legal-hold / override checks (so an upper bound). */
  runRetention: { candidates: number; capped: boolean } | null;
  /** ADR 0372 anon-tenant teardown candidates, and how many a hold would skip. */
  anonTenants: { candidates: number; held: number } | null;
  /** ADR 0566 notification retention: would-delete counts per leg (null where
   *  that knob is off), rows an open link keeps, and whether the scan stopped at
   *  its bound. Null when both knobs are off. */
  notifications: NotificationRetentionDryRun | null;
  /** ADR 1177 — rows past their DECLARED retention class window (ADR 1169), per
   *  declared non-permanent collection. Report only: no class sweep deletes yet. */
  classes?: RetentionClassReport;
}

/**
 * MyndHyve R7 — the retention dry run. Computes what the destructive legs of
 * the tick would delete right now, and deletes NOTHING: no row, no lease, no
 * completion marker, no audit row (the audit row is the tombstone of a purge,
 * and nothing was purged). Each leg reports only when its own knob would run
 * it, exactly as the real tick gates it. Exported pure for tests.
 *
 * A governance purger is counted only if it declares `dryRun: 'rows-by-age'`
 * (every row it deletes goes through `purgeRowsByAge`); any other purger is
 * listed with `counted: false`, never run.
 */
export async function reportRetentionDryRun(deps: RetentionSweepDeps, now: number = Date.now()): Promise<RetentionDryRunReport> {
  const report: RetentionDryRunReport = { governance: [], engine: { terminalRuns: null, webhookDeliveries: null }, runRetention: null, anonTenants: null, notifications: null };
  report.classes = await buildRetentionClassReport(deps.storage, now).catch((err: unknown) => {
    // grade-code RET-1 — the dry run still answers without the class section, but
    // a failure is logged rather than reading as "no declared classes".
    log.warn('retention_class_report_failed', { error: err instanceof Error ? err.message : String(err) });
    return undefined;
  });
  for (const tenantId of await listGovernedTenants()) {
    if (!tenantId) continue;
    const policy = await getGovernancePolicy(tenantId);
    for (const { classification, defaultDays } of SWEPT) {
      const days = windowDaysFor(policy, classification, defaultDays);
      if (days == null) continue;
      const cutoffIso = new Date(now - days * DAY_MS).toISOString();
      report.governance.push({ tenantId, classification, cutoffIso, purgers: await countRetained(tenantId, classification, cutoffIso) });
    }
  }
  const runDays = Math.trunc(defaultRetentionDays()); // ADR 1172 — env, else the new-install default
  const whDays = retentionDaysEnv('OPENWOP_WEBHOOK_DELIVERY_RETENTION_DAYS');
  if (runDays > 0 || whDays > 0) {
    const counts = await deps.storage.countPrunableEngineRows(
      new Date(now - (runDays || 1) * DAY_MS).toISOString(), now - (whDays || 1) * DAY_MS,
      { heldTenantIds: [...(await listHeldTenantsFrom(deps.storage))] });
    report.engine = { terminalRuns: runDays > 0 ? counts.terminalRuns : null, webhookDeliveries: whDays > 0 ? counts.webhookDeliveries : null };
  }
  if (defaultRetentionDays() > 0) {
    const candidates = await deps.storage.listRunsPastRemoval(new Date(now).toISOString(), DRY_RUN_RUN_SCAN);
    report.runRetention = { candidates: candidates.length, capped: candidates.length >= DRY_RUN_RUN_SCAN };
  }
  const anon = await findAbandonedAnonTenants(deps, now);
  if (anon) {
    let held = 0;
    for (const t of anon.abandoned) if (await getRetentionHold(t.tenantId)) held += 1;
    report.anonTenants = { candidates: anon.abandoned.length, held };
  }
  report.notifications = await countNotificationRetention({ storage: deps.storage }, now);
  return report;
}

/** One log line per dry run: totals per store, plus each slot that would delete. */
function logRetentionDryRun(r: RetentionDryRunReport): void {
  // ADR 1177 — one line per declared class collection with rows past its window.
  // ADR 1221 P2 — `expired` / `heldKept` ride the same line (hold-aware).
  if (r.classes?.holdsUnreadable) log.warn('retention_class_holds_unreadable', {});
  for (const row of r.classes?.rows ?? []) {
    if ((row.pastWindow ?? 0) > 0 || row.pastWindow === null || (row.expired ?? 0) > 0 || (row.heldKept ?? 0) > 0 || (row.unresolved ?? 0) > 0) {
      log.info('retention_class_dry_run', { namespace: row.namespace, owner: row.owner, retention: row.retention, cutoffIso: row.cutoffIso, pastWindow: row.pastWindow, total: row.total, expired: row.expired, heldKept: row.heldKept, unresolved: row.unresolved });
    }
  }
  const wouldDelete: Record<string, number> = {};
  const uncounted = new Set<string>();
  for (const slot of r.governance) {
    let slotTotal = 0;
    for (const p of slot.purgers) {
      if (p.counted) { wouldDelete[p.feature] = (wouldDelete[p.feature] ?? 0) + (p.wouldDelete ?? 0); slotTotal += p.wouldDelete ?? 0; } else uncounted.add(p.feature);
    }
    if (slotTotal > 0) {
      log.info('retention_dry_run_slot', { tenantId: slot.tenantId, classification: slot.classification, cutoffIso: slot.cutoffIso, wouldDelete: slotTotal });
    }
  }
  log.info('retention_dry_run', {
    governanceSlots: r.governance.length,
    wouldDeleteByStore: wouldDelete,
    notCounted: [...uncounted].sort(),
    engine: r.engine,
    runRetention: r.runRetention,
    anonTenants: r.anonTenants,
    notifications: r.notifications,
  });
}

/** Start the polling retention sweep for the running server. The ONE retention
 *  loop (ADR 0077 + ADR 0371 — no parallel daemons): each half self-gates
 *  inside the tick — governance fan-out behind `OPENWOP_RETENTION_SWEEP_ENABLED`,
 *  the ADR 0371 RUN sweep behind `OPENWOP_RUN_RETENTION_DAYS > 0`. The boot
 *  call site starts the loop when EITHER gate is on. */
/**
 * Whether boot starts the ONE retention loop (ADR 0077 governance + ADR 0371
 * runs + ADR 0380 size hygiene): when ANY half is enabled; each self-gates
 * inside the tick. The 0380 idempotency TTL defaults ON, so in practice the
 * loop always starts unless explicitly disabled. ADR 1202 — the anonymous
 * persisted BYOK lane relies on this loop to purge its expired rows, so it
 * starts the loop too. Read at boot by `index.ts` (FIWF-1: pinned by
 * `adr1202-anon-secret-purge-tick.test.ts`).
 */
export function shouldStartRetentionSweep(): boolean {
  return process.env.OPENWOP_RETENTION_SWEEP_ENABLED === 'true'
    || process.env.OPENWOP_RETENTION_SWEEP_DRY_RUN === 'true'
    || defaultRetentionDays() > 0
    || idempotencyTtlDays() > 0
    || anonSecretsPersistEnabled();
}

export function startRetentionSweepDaemon(deps: RetentionSweepDeps): RetentionSweepDaemon {
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      // MyndHyve R7 — under a dry run, every user-data leg below reports instead.
      const dryRun = retentionDryRun();
      // ADR 0371 — run retention (self-idempotent: deleteRun races are
      // harmless; no lease). Its own quiet-window check lives inside.
      if (defaultRetentionDays() > 0 && !dryRun) {
        await __runRetentionSweepOnce(deps.storage).catch((err) =>
          log.warn('run retention tick error', { error: err instanceof Error ? err.message : String(err) }));
        // ADR 0371 P4 / ADR 0369 GC — archived transient defs whose runs all
        // aged out (retention is exactly what makes hasRunForWorkflow false).
        await __runTransientDefGcOnce(deps.storage).catch((err) =>
          log.warn('transient gc tick error', { error: err instanceof Error ? err.message : String(err) }));
      }
      // ADR 0473 (grade-code C1) — expired composed-workflow proposals resolve
      // (rejected, note `expired`) + their drafts archive. Deliberately OUTSIDE
      // the run-retention gate: this is HOLD HYGIENE (the ADR 0380 class, not
      // user-data retention) — on a default-posture host (`OPENWOP_RUN_
      // RETENTION_DAYS` unset) ignored proposals would otherwise pin the
      // transient cap forever and eventually brick the propose lane.
      await sweepExpiredWorkflowProposals().catch((err) =>
        log.warn('workflow proposal sweep tick error', { error: err instanceof Error ? err.message : String(err) }));
      // ADR 0380 — size-hygiene TTLs. Default ON (unlike the halves above):
      // these sweep CACHES and append-only ledgers, not user data — a cache
      // without expiry is a defect, not a policy choice. Both run BEFORE the
      // governance opt-in gate below.
      const idemDays = idempotencyTtlDays();
      if (idemDays > 0) {
        // '' prefix = EVERY row of the fire-once MUTEX table (ADR 0380 §1).
        // The scheduler claim/done slices above prune sooner at their own 2d
        // age; this is the backstop for daemon keys nobody prunes by prefix.
        // Post-TTL retry re-executes: acceptable for a fire-once slot (the
        // run-layer invocation_log rides deleteRun, untouched here).
        //
        // ADR 0549 — this line USED TO BE the HTTP dedupe cache's only cleaner
        // (the probe-confirmed ~5.8k rows/day). The HTTP lane has since moved
        // to its own `idempotent_response` table, so this call no longer
        // reaches it and the ledger needs its own sweep — immediately below.
        // Splitting the lanes without splitting their retention would have
        // left the new table growing unbounded, which is the same defect ADR
        // 0380 §1 was written to close.
        const idemBefore = new Date(Date.now() - idemDays * DAY_MS).toISOString();
        await deps.storage.pruneOnceByPrefix('', idemBefore)
          .then((n) => { if (n > 0) log.info('idempotency_ttl_pruned', { deleted: n, ttlDays: idemDays }); })
          .catch((err) => log.warn('idempotency ttl tick error', { error: err instanceof Error ? err.message : String(err) }));
        await deps.storage.pruneIdempotentResponses(idemBefore)
          .then((n) => { if (n > 0) log.info('idempotent_response_ttl_pruned', { deleted: n, ttlDays: idemDays }); })
          .catch((err) => log.warn('idempotent response ttl tick error', { error: err instanceof Error ? err.message : String(err) }));
      }
      // WHROT-1 (`/grade-data` 2026-09-26) — a rotated-out webhook secret leaves
      // the row once its RFC 0201 §E overlap ends. Default ON, like the TTLs
      // above: this is key hygiene, not user-data retention, and it deletes no
      // row — the worker already stopped signing with it at that instant.
      await deps.storage.retireExpiredWebhookSecrets(Date.now())
        .then((n) => { if (n > 0) log.info('webhook_previous_secrets_retired', { cleared: n }); })
        .catch((err) => log.warn('webhook secret retire tick error', { error: err instanceof Error ? err.message : String(err) }));
      // WHROT-3 — and the enqueue-time copies on terminal delivery rows written
      // before those rows started being blanked. Bounded batches, bounded per tick.
      await blankTerminalDeliverySecretBacklog(deps.storage)
        .then((n) => { if (n > 0) log.info('webhook_delivery_secret_copies_blanked', { cleared: n }); })
        .catch((err) => log.warn('webhook delivery secret blank tick error', { error: err instanceof Error ? err.message : String(err) }));
      // ADR 1202 D4 — expired anonymous BYOK secret rows. Default ON like
      // WHROT-1: key hygiene, and it deletes only rows no read can return (the
      // adapters already hide them). Runs whether or not the lane is enabled,
      // so a flip to off still cleans up; finds nothing on an install that
      // never enabled it.
      await purgeExpiredTenantSecrets(deps.storage)
        .then((n) => { if (n > 0) log.info('byok_expired_secrets_purged', { deleted: n, ...(dryRun ? { dryRun: true } : {}) }); })
        .catch((err) => log.warn('byok expired secret purge tick error', { error: err instanceof Error ? err.message : String(err) }));
      // ADR 0951 D3 — stores whose window is a property of the data (session
      // recordings: 30 days). Default ON like the TTLs: an unconfigured host must
      // not keep a recording forever. Skipped under a dry run (it deletes blobs).
      if (!dryRun) {
        await runDefaultWindowSweeps().catch((err) =>
          log.warn('default window sweep tick error', { error: err instanceof Error ? err.message : String(err) }));
      }
      // ADR 0380 §3 — registered append-only kv stores (fail-open per store inside).
      await __runKvAgeOutOnce(deps.storage).catch((err) =>
        log.warn('kv age-out tick error', { error: err instanceof Error ? err.message : String(err) }));
      // ADR 0866 — deploy-safe tenant-index adoption (fail-open per collection inside).
      // Default ON: it only ever ADDS index markers, and reads trust an index only
      // once a pass here has verified it.
      await reconcileTenantIndexesOnce(deps.storage).catch((err) =>
        log.warn('tenant index adoption tick error', { error: err instanceof Error ? err.message : String(err) }));
      // ADR 0871 — storage growth, once per UTC hour across instances (read-only).
      await runStorageGrowthGaugeOnce(deps.storage).catch((err) =>
        log.warn('storage growth gauge tick error', { error: err instanceof Error ? err.message : String(err) }));
      // ADR 1104 — feature-registered integrity probes, once per UTC day (read-only).
      // ADR 1222 D2 — the host's own run-child orphan gauge rides the same lease
      // (registration is idempotent, so re-registering each tick is a no-op).
      registerIntegrityGauge('run-children', () => runRunChildGauge(deps.storage));
      // ADR 1226 D6 (P5b) — yesterday's run-cost stamps against their events, and
      // the idempotent run.cost re-offer. Data Health reads the stored summary.
      registerIntegrityGauge('run-cost', () => runRunCostReconcile(deps.storage));
      // ADR 1220 D5 / P10 — tenant-index markers against the rows' own tenant_id.
      registerIntegrityGauge('tenant-index-agreement', () => runTenantIndexAgreement(deps.storage));
      await runIntegrityGaugesOnce(deps.storage).catch((err) =>
        log.warn('integrity gauge tick error', { error: err instanceof Error ? err.message : String(err) }));
      // ADR 1191 grade fix TDW-2 — expire teardown progress records on EVERY
      // install. They used to be swept only behind the opt-in gate below, so on
      // a default install "expires after 30 days" was false and an account
      // record (a hash of the person's tenant) stayed for good. Record hygiene,
      // not user-data retention, so it runs before both the dry-run and the
      // opt-in returns; the anon RETRY stays behind the gate (it deletes data).
      await sweepTeardownProgress(deps.storage)
        .then((r) => { if (r.expired > 0) log.info('teardown_progress_expired', { count: r.expired }); })
        .catch((err) => log.warn('teardown progress sweep tick error', { error: err instanceof Error ? err.message : String(err) }));
      // ADR 1221 P2b — the class report, once a UTC day, outside every gate: it
      // counts and deletes nothing, and Data Health reads the stored copy.
      await runRetentionClassReportDailyOnce(deps.storage)
        .then((r) => { if (r) log.info('retention_class_report_stored', { namespaces: r.rows.length, holdsUnreadable: r.holdsUnreadable === true }); })
        .catch((err) => log.warn('retention_class_report_failed', { error: err instanceof Error ? err.message : String(err) }));
      // ADR 1221 P3/P4 — the class sweep. Its own mode (OPENWOP_RETENTION_CLASS_SWEEP;
      // the dry-run flag forces `report`) and its own hour lease. It deletes only
      // where a confirmation or a system cover holds the (namespace, window).
      await classCoverage(deps.storage)
        .then((covered) => runRetentionClassSweepOnce({ storage: deps.storage, covered }))
        .catch((err) => log.warn('retention class sweep tick error', { error: err instanceof Error ? err.message : String(err) }));
      // ADR 1219 P6 — row-declared expiry with an owner's handler (media bytes).
      // Default-on, like the list sweep it replaces; its own mode
      // (OPENWOP_ROW_EXPIRY_SWEEP), and the dry-run flag forces `report`.
      await runRowExpirySweepOnce({ storage: deps.storage })
        .catch((err) => log.warn('row expiry sweep tick error', { error: err instanceof Error ? err.message : String(err) }));
      if (dryRun) {
        // Wins over OPENWOP_RETENTION_SWEEP_ENABLED: report, delete nothing.
        logRetentionDryRun(await reportRetentionDryRun(deps));
        return;
      }
      if (process.env.OPENWOP_RETENTION_SWEEP_ENABLED !== 'true') return;
      await processRetentionSweep(deps);
      const pruneBefore = new Date(Date.now() - CLAIM_PRUNE_AGE_MS).toISOString();
      await deps.storage.pruneOnceByPrefix(CLAIM_KEY_PREFIX, pruneBefore).catch(() => undefined);
      await deps.storage.pruneOnceByPrefix(DONE_KEY_PREFIX, pruneBefore).catch(() => undefined); // GOV-3 completion markers
      await pruneEngineTables(deps).catch((err) => log.warn('engine retention tick error', { error: err instanceof Error ? err.message : String(err) }));
      await pruneAbandonedAnonTenants(deps).catch((err) => log.warn('anon lifecycle tick error', { error: err instanceof Error ? err.message : String(err) }));
      // RUNDATA-3 — audit_log growth gauge (unbounded BY DESIGN; measure first).
      await deps.storage.countAuditRows()
        .then((rows) => log.info('audit_log_gauge', { rows }))
        .catch(() => undefined);
    } catch (err) {
      log.warn('retention sweep tick error', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      // ADR 1181 — report-only orphan scan over the catalog's declared references,
      // once per UTC day across instances. Deletes nothing (REF-2/REF-8 are later).
      // It runs LAST, after the sweep on every path out of the tick (the dry-run and
      // sweep-disabled returns included), so it can never delay the sweep; it is
      // time- and read-budgeted inside (ADR 1181 review).
      try {
        await runOrphanScanOnce(deps.storage, Date.now(), { workflowOwners: workflowOwnerTenants, ...(deps.workflowCatalog ? { workflowCatalog: deps.workflowCatalog } : {}) }).catch((err) =>
          log.warn('orphan scan tick error', { error: err instanceof Error ? err.message : String(err) }));
      } finally {
        running = false;
      }
    }
  };
  const timer = setInterval(() => void runUnderWorkerContract(tick, { job: 'retention-sweep' }), POLL_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  log.info('retention sweep daemon started', { pollIntervalMs: POLL_INTERVAL_MS, instanceId: getInstanceId() });
  return { stop: () => clearInterval(timer), tickNow: tick };
}
