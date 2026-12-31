/**
 * Workforce host-extension service (EP0 §1).
 *
 * Persists the `Workforce` entity in the generic host-ext kv store (the same
 * `DurableCollection` backing roster/kanban/org-chart) — so NO per-backend
 * schema change is needed. Also owns demo seeding:
 *
 *  - `seedWorkforceEntities()` — cheap (one row per workforce). Idempotent.
 *    Safe to run on the silent auto-seed path.
 *  - `seedWorkforceHistory()` — HEAVY (hundreds of runs + event logs). Gated to
 *    the EXPLICIT "Load demo data" action only (never the per-visit auto-seed),
 *    so a cookieless `anon:<sid>` visitor never triggers a 300-run write storm
 *    (architect CTI-1 / fan-out finding). Idempotent per tenant.
 *
 * VENDOR-NEUTRAL: no external-framework branding in names or content.
 */

import { createHash } from 'node:crypto';
import { insertRunWithStartContext } from './runInsert.js';
import { DurableCollection } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';
import { CAS_RETRIES, entityEtag, staleWriteError } from './entityVersion.js';
import { createLogger } from '../observability/logger.js';
import type { Storage } from '../storage/storage.js';
import { runUnderWorkerContract } from '../storage/eventEraAdapter.js';
import { generateWorkforceHistory } from './workforceHistory.js';
import { isV1ForkStamp } from '../observability/costEmitter.js';
import type { AutonomyLevel, Workforce, WorkforceStatus } from './workforce.js';
import workforceSeed from './seed-data/workforces.json';

const log = createLogger('workforce');

/**
 * Cap on how many runs the workforce aggregation scans per tenant. Past this
 * the clear/completeness math silently undercounts (ENG-7), so we both raise
 * the default and WARN when a tenant actually reaches the cap, turning a silent
 * correctness bug into an operational signal. Overridable via
 * OPENWOP_WORKFORCE_RUN_SCAN_LIMIT.
 */
const MAX_WORKFORCE_RUNS = (() => {
  const n = Number(process.env.OPENWOP_WORKFORCE_RUN_SCAN_LIMIT);
  return Number.isFinite(n) && n > 0 ? n : 50_000;
})();

/** List a tenant's runs for workforce aggregation, warning if the scan cap is
 *  reached (beyond it the counts are no longer exhaustive). */
async function listWorkforceRuns(storage: Storage, tenantId: string) {
  const runs = await storage.listRuns({ tenantId, limit: MAX_WORKFORCE_RUNS });
  if (runs.length >= MAX_WORKFORCE_RUNS) {
    log.warn('workforce_run_scan_cap_reached', { tenantId, cap: MAX_WORKFORCE_RUNS });
  }
  return runs;
}

const WEEKS = 6;
const DAY_MS = 24 * 60 * 60 * 1000;

const workforces = new DurableCollection<Workforce>('workforce', (w) => w.workforceId);
declareCollection('workforce', { // ADR 1169 P2
  owner: 'host', description: 'One seeded workforce template shared by every tenant: business function, purpose, autonomy level, agents, workflow catalog and decision boundaries', tenantKey: 'host-global', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'authored seed data reconciled from seed-data/workforces.json' },
});

const seedDefs = workforceSeed as unknown as Workforce[];

/**
 * ADR 0775 D2 — a tenant's cutover decision. The seeded `Workforce` above is
 * GLOBAL authored demo data (reconciled from `seed-data/workforces.json`), so a
 * status written onto it flipped the cutover for EVERY tenant (`ARWF-2`). The
 * one field a tenant decides lives here instead, keyed `${tenantId}:${workforceId}`
 * and tenant-indexed — the `migrationService` shape for the same entity family.
 * Overlay rows carry a JSON `tenantId`, so tenant teardown purges them.
 */
interface WorkforceStatusOverlay {
  tenantId: string;
  workforceId: string;
  status: WorkforceStatus;
  updatedAt: string;
}

const statusOverlays = new DurableCollection<WorkforceStatusOverlay>(
  'workforce-status',
  (o) => `${o.tenantId}:${o.workforceId}`,
  undefined,
  (o) => o.tenantId,
);
declareCollection('workforce-status', { // ADR 1169 P2
  owner: 'host', description: 'One tenant cutover status (shadow, pilot, production) for a shared workforce', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'tenant decision, kept until the workforce demo data is cleared' }, references: [{ field: 'workforceId', target: 'workforce', onDelete: 'keep' }],
});

function withTenantStatus(wf: Workforce, overlay: WorkforceStatusOverlay | null | undefined): Workforce {
  return overlay ? { ...wf, status: overlay.status } : wf;
}

/** One workforce as `tenantId` sees it: the seed with the tenant's own cutover status. */
export async function getWorkforce(tenantId: string, workforceId: string): Promise<Workforce | null> {
  const wf = await workforces.get(workforceId);
  if (!wf) return null;
  return withTenantStatus(wf, await statusOverlays.get(`${tenantId}:${workforceId}`));
}

/** Every workforce as `tenantId` sees it. */
export async function listWorkforces(tenantId: string): Promise<Workforce[]> {
  const [all, overlays] = await Promise.all([workforces.list(), statusOverlays.listForTenantIndexed(tenantId)]);
  const byId = new Map(overlays.filter((o) => o.tenantId === tenantId).map((o) => [o.workforceId, o] as const));
  return all.map((wf) => withTenantStatus(wf, byId.get(wf.workforceId)));
}

export async function putWorkforce(workforce: Workforce): Promise<void> {
  await workforces.put(workforce);
}

/** Update `tenantId`'s cutover status for a workforce (MG-6). Returns the
 *  workforce as that tenant now sees it, or null if it doesn't exist. Writes
 *  ONLY the tenant overlay — never the shared seed (ADR 0775 D2). The
 *  PRODUCTION gate (only promote once the agent has graduated to
 *  bounded-autonomous) is enforced at the route, which has the run history.
 *
 *  ADR 0775 P4 follow-up (`ARWF-11`, workforce PATCH) — the overlay write is a
 *  compare-and-swap against the overlay that was read, and `ifMatch` names the
 *  version of the workforce the caller decided from: a cut-over chosen against
 *  `shadow` is refused once another editor has moved it to `production`. */
export async function setWorkforceStatus(
  tenantId: string,
  workforceId: string,
  status: WorkforceStatus,
  opts: { ifMatch?: string } = {},
): Promise<Workforce | null> {
  for (let attempt = 0; attempt < CAS_RETRIES; attempt += 1) {
    const wf = await workforces.get(workforceId);
    if (!wf) return null;
    const current = await statusOverlays.get(`${tenantId}:${workforceId}`);
    if (opts.ifMatch !== undefined) {
      const seen = workforceEtag(withTenantStatus(wf, current));
      if (seen !== opts.ifMatch) throw staleWriteError('workforce', seen);
    }
    const overlay: WorkforceStatusOverlay = { tenantId, workforceId, status, updatedAt: new Date().toISOString() };
    if (await statusOverlays.compareAndSwap(current ?? null, overlay)) return withTenantStatus(wf, overlay);
  }
  throw staleWriteError('workforce', undefined);
}

/** A workforce's content version as one tenant sees it (ADR 0775 P4). */
export function workforceEtag(wf: Workforce): string {
  return entityEtag(wf);
}

/** ADR 0775 D2 (architect M4) — drop every cutover decision `tenantId` made, so
 *  clearing the workforce demo data does not leave a tenant reading
 *  `production` with no graduation evidence behind it. Returns the count. */
export async function clearWorkforceStatuses(tenantId: string): Promise<number> {
  let n = 0;
  for (const o of await statusOverlays.listForTenantIndexed(tenantId)) {
    if (o.tenantId !== tenantId) continue;
    if (await statusOverlays.delete(`${o.tenantId}:${o.workforceId}`)) n++;
  }
  return n;
}

/**
 * Read-only synthetic demo tenant seeded once at boot. The workforce dashboards
 * fall back to it when the caller's own tenant has no runs, so every visitor sees
 * populated telemetry without a per-visitor history seed (which would be a write
 * storm + accumulate per anon tenant). NOT a real tenant — only ever read.
 */
export const SHOWCASE_TENANT = '__showcase__';

/** Idempotent: create any seed Workforce that doesn't already exist. Cheap. */
export async function seedWorkforceEntities(): Promise<number> {
  let created = 0;
  for (const def of seedDefs) {
    const existing = await workforces.get(def.workforceId);
    if (!existing) {
      await workforces.put(def);
      created++;
    } else if (JSON.stringify(existing) !== JSON.stringify(def)) {
      // Reconcile: workforces.json is the source of truth for these read-only
      // demo workforces, so authored edits (status spread, copy, agent specs)
      // propagate to an already-persisted store instead of drifting. (Cut-over
      // writes the same global entity; in a demo, reset-to-authored on reseed is
      // intended.) Not counted as `created`.
      await workforces.put(def);
    }
  }
  return created;
}

/** How many distinct workforces have run history in this tenant (the dashboard's
 *  live "N present" count for the workforces step). */
export async function countWorkforceRuns(
  storage: Storage,
  tenantId: string,
): Promise<{ workforces: number; runs: number }> {
  const runs = await listWorkforceRuns(storage, tenantId);
  const mine = runs.filter((r) => (r.metadata as { workforceId?: string } | undefined)?.workforceId);
  const ids = new Set(mine.map((r) => (r.metadata as { workforceId?: string }).workforceId));
  return { workforces: ids.size, runs: mine.length };
}

/** Delete this tenant's synthetic workforce run history (every run carrying a
 *  `workforceId`). Tenant-scoped; never touches the `__showcase__` data or a
 *  user's non-workforce runs. Powers the dashboard's "Clear demo data". */
export async function clearWorkforceHistory(
  storage: Storage,
  tenantId: string,
): Promise<{ runs: number }> {
  const runs = await listWorkforceRuns(storage, tenantId);
  const mine = runs.filter((r) => (r.metadata as { workforceId?: string } | undefined)?.workforceId);
  for (const r of mine) await storage.deleteRun(r.runId);
  return { runs: mine.length };
}

/** The id a workforce's synthetic history is stamped with (ARWF-15): the
 *  declared historical id, never a catalog entry. The synthetic event log
 *  records fixed demo nodes, so naming a real workflow would claim the run
 *  executed a graph it never touched. */
function historyWorkflowId(w: Workforce): string {
  if (!w.historyWorkflowId) throw new Error(`workforce '${w.workforceId}' has history but no historyWorkflowId`);
  return w.historyWorkflowId;
}

export interface WorkforceHistorySeedOptions {
  /** Total runs per workforce. Default 300. */
  runCount?: number;
  /** Wall-clock now in ms — read at the HOST boundary (not in the generator,
   *  which stays pure). The seeded window ends near `nowMs`. */
  nowMs: number;
}

/**
 * Generate + persist multi-week history for every seed workforce, into the
 * given tenant. Idempotent: skips a workforce that already has runs in the
 * tenant. HEAVY — call only from the explicit seed path.
 */
export async function seedWorkforceHistory(
  storage: Storage,
  tenantId: string,
  opts: WorkforceHistorySeedOptions,
): Promise<{ workforces: number; runs: number }> {
  const windowMs = WEEKS * 7 * DAY_MS;
  let seededWorkforces = 0;
  let seededRuns = 0;

  // One read of the tenant's runs to gate idempotency for all workforces.
  const existing = await listWorkforceRuns(storage, tenantId);
  const seenWorkforce = new Set(
    existing.map((r) => (r.metadata as { workforceId?: string } | undefined)?.workforceId).filter(Boolean),
  );

  for (const w of seedDefs) {
    if (seenWorkforce.has(w.workforceId)) continue;
    // Only INSTRUMENTED workforces (historyRunCount > 0) get history; the
    // others ship as stand-up templates (the gallery still lists them). The
    // per-call `opts.runCount` overrides the count for the instrumented ones
    // (used by tests); it does NOT promote a template into an instrumented one.
    const gate = w.historyRunCount ?? 0;
    if (gate <= 0) continue;
    const runCount = opts.runCount ?? gate;
    const history = generateWorkforceHistory({
      workforceId: w.workforceId,
      tenantId,
      workflowId: historyWorkflowId(w),
      // deterministic per (tenant, workforce); placement/ids vary by tenant.
      seed: `${tenantId}:${w.workforceId}`,
      // window ends ~now; the generator never reads the wall clock itself.
      epochMs: opts.nowMs - windowMs,
      runCount,
      weeks: WEEKS,
    });
    // The showcase spans WEEKS (42 days). A host that prunes finished runs sooner
    // (`OPENWOP_RUN_RETENTION_DAYS`, 30 on the demo) deleted its oldest runs within
    // the hour, and the next boot rebuilt all of them while requests waited. Pinned
    // runs are never pruned. A caller's own demo history still ages out.
    const pin = tenantId === SHOWCASE_TENANT;
    let annotationStoreUnavailable = false;
    for (const gr of history.runs) {
      // ADR 0987 D3 — a seeded historical record; it executes nothing (ADR 0823).
      await insertRunWithStartContext(storage, pin ? { ...gr.record, metadata: { ...gr.record.metadata, pinned: true } } : gr.record, { admission: { plan: 'exempt:historical-record' } });
      // Annotations (RFC 0056 flavor) are BEST-EFFORT: the workforce surface
      // reads `metadata.outcome`, never annotation records, so a backend without
      // an annotations store (e.g. a Postgres deploy whose schema omits the
      // table) must not abort the demo seed. Skip on first failure, don't retry.
      if (!annotationStoreUnavailable) {
        for (const ann of gr.annotations) {
          try {
            await storage.insertAnnotation(ann);
          } catch (err) {
            annotationStoreUnavailable = true;
            log.warn('workforce_seed_annotations_skipped', {
              tenantId,
              workforceId: w.workforceId,
              reason: err instanceof Error ? err.message : String(err),
            });
            break;
          }
        }
      }
    }
    // Bulk-append every run's events in ONE round-trip (was N per-event appends —
    // ~3000 sequential Cloud SQL writes, the dominant reseed cost). appendEventsBatch
    // assigns the same monotonic per-run sequence, so the result is identical.
    // OUT-1 (ADR 1186, grade-data): the history is fabricated demo data, so it
    // writes no analytics outbox rows — they would read as real run outcomes.
    await storage.appendEventsBatch(history.runs.flatMap((gr) => gr.events), { analytics: 'skip' });
    seededWorkforces++;
    seededRuns += history.runs.length;
    log.info('workforce_history_seeded', {
      tenantId,
      workforceId: w.workforceId,
      runs: history.runs.length,
      open: history.stats.openApprovals,
    });
  }

  return { workforces: seededWorkforces, runs: seededRuns };
}

/**
 * Self-healing boot seed of the read-only {@link SHOWCASE_TENANT} (architect
 * Option B). The workforce dashboards' showcase fallback reads only workforce
 * runs, so this seeds only those. Idempotent on COMPLETENESS: if the showcase
 * already holds the full expected history it's a cheap no-op (one `listRuns`);
 * otherwise it clears any partial and reseeds fresh, so an interrupted seed
 * self-heals on the next boot. Runs at server startup (see index.ts `main()`),
 * OUTSIDE the request/proxy budget — the ~60s Firebase proxy ceiling is why an
 * in-request showcase seed (alongside the caller's already-~50s full reseed) is
 * unreliable. Persisted in shared storage, so once complete every later boot is
 * a fast skip.
 */
export function seedShowcaseWorkforces(
  storage: Storage,
  nowMs: number,
): Promise<{ runs: number; healed: boolean }> {
  // ADR 1185 / 1189 — boot calls this outside any request, so its run-table
  // work had no tenant scope: insertRun names its tenant and passed, but
  // deleteRun and appendEventsBatch (ambient) would be refused under enforced
  // row-level security, leaving runs with no events that the next boot never
  // repairs (it counts runs, not events). Run it as the showcase tenant.
  return runUnderWorkerContract(() => seedShowcaseWorkforcesInner(storage, nowMs), { tenantId: SHOWCASE_TENANT });
}

async function seedShowcaseWorkforcesInner(
  storage: Storage,
  nowMs: number,
): Promise<{ runs: number; healed: boolean }> {
  await seedWorkforceEntities();
  const expected = seedDefs.reduce((n, w) => n + (w.historyRunCount ?? 0), 0);
  const existing = await listWorkforceRuns(storage, SHOWCASE_TENANT);
  const have = existing.filter(
    (r) => (r.metadata as { workforceId?: string }).workforceId,
  ).length;
  if (expected > 0 && have === expected) return { runs: have, healed: false };
  // Empty or partial → clear any stale runs and reseed to the full history.
  for (const r of existing) await storage.deleteRun(r.runId);
  const res = await seedWorkforceHistory(storage, SHOWCASE_TENANT, { nowMs });
  return { runs: res.runs, healed: true };
}

/** Test-only: drop the persisted workforce collection. */
export async function __clearWorkforces(): Promise<void> {
  await workforces.__clear();
}

// ---- telemetry aggregation (EP0 §3) ---------------------------------------

export interface WorkforceMetrics {
  workforceId: string;
  totalRuns: number;
  terminalRuns: number;
  openApprovals: number;
  cycleTimeP50Ms: number | null;
  costPerClearedUsd: number | null;
  escalationRate: number;
  overrideRate: number;
  falsePositiveRate: number;
  recoveryRate: number;
  policyViolations: number;
  weekly: { week: number; runs: number; overrideRate: number; avgCostUsd: number }[];
  /** ADR 1235 D2 — forks whose cost stamp predates ADR 1226 D4 (it includes the
   *  parent's spend), left out of the cost figures: their cost AND their count. */
  excludedV1Forks: number;
}

interface RunMeta {
  workforceId?: string;
  outcome?: string;
  costUsd?: number;
  cycleMs?: number;
  correlationId?: string;
  batchId?: string;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const hi = s[mid] ?? 0;
  return s.length % 2 ? hi : Math.round(((s[mid - 1] ?? 0) + hi) / 2);
}

const APPROVAL_OUTCOMES = new Set(['escalated', 'overridden', 'open']);
const CLEARED_OUTCOMES = new Set(['clean', 'escalated', 'false-positive']);

/**
 * Aggregate the 8 telemetry metrics for one workforce purely from RunRecords
 * (cost + cycle time are stashed in `metadata` by the generator, so this is a
 * single `listRuns` read — no per-run event fan-out / N+1, per architect A-4).
 */
export function aggregateWorkforceMetrics(
  runs: readonly { metadata: Record<string, unknown>; status: string; createdAt: string; parentRunId?: string; forkMode?: 'replay' | 'branch' }[],
  workforceId: string,
): WorkforceMetrics {
  const mine = runs.filter((r) => (r.metadata as RunMeta).workforceId === workforceId);
  const meta = (r: (typeof mine)[number]): RunMeta => r.metadata as RunMeta;
  // ADR 1235 D2 — a v1 fork stamp holds its parent's spend: it is left out of
  // the cost figures entirely (sum and divisor), so averages are not dragged down.
  const costOf = (r: (typeof mine)[number]): number => meta(r).costUsd ?? 0;
  const costed = (r: (typeof mine)[number]): boolean => !isV1ForkStamp(r);

  const total = mine.length;
  const open = mine.filter((r) => r.status === 'waiting-approval').length;
  const terminal = mine.filter((r) => r.status === 'completed' || r.status === 'failed').length;

  const count = (pred: (o: string) => boolean): number =>
    mine.filter((r) => pred(meta(r).outcome ?? '')).length;

  const approvalRequested = count((o) => APPROVAL_OUTCOMES.has(o));
  const overridden = count((o) => o === 'overridden');
  const falsePositive = count((o) => o === 'false-positive');
  const failedRecovered = count((o) => o === 'failed-recovered');

  const cleared = mine.filter((r) => CLEARED_OUTCOMES.has(meta(r).outcome ?? ''));
  const clearedCosted = cleared.filter(costed);
  const clearedCost = clearedCosted.reduce((s, r) => s + costOf(r), 0);
  const cycleSamples = mine
    .filter((r) => r.status === 'completed')
    .map((r) => meta(r).cycleMs ?? 0)
    .filter((n) => n > 0);

  // weekly buckets keyed off the earliest createdAt
  const times = mine.map((r) => Date.parse(r.createdAt)).filter((n) => !Number.isNaN(n));
  const t0 = times.length ? Math.min(...times) : 0;
  const WEEK = 7 * 24 * 60 * 60 * 1000;
  const byWeek = new Map<number, { runs: number; overridden: number; approval: number; cost: number; costRuns: number }>();
  for (const r of mine) {
    const w = Math.floor((Date.parse(r.createdAt) - t0) / WEEK);
    const b = byWeek.get(w) ?? { runs: 0, overridden: 0, approval: 0, cost: 0, costRuns: 0 };
    const o = meta(r).outcome ?? '';
    b.runs++;
    if (APPROVAL_OUTCOMES.has(o)) b.approval++;
    if (o === 'overridden') b.overridden++;
    if (costed(r)) { b.cost += costOf(r); b.costRuns++; }
    byWeek.set(w, b);
  }
  const weekly = [...byWeek.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([week, b]) => ({
      week,
      runs: b.runs,
      overrideRate: b.approval ? Number((b.overridden / b.approval).toFixed(4)) : 0,
      avgCostUsd: b.costRuns ? Number((b.cost / b.costRuns).toFixed(6)) : 0,
    }));

  return {
    workforceId,
    totalRuns: total,
    terminalRuns: terminal,
    openApprovals: open,
    cycleTimeP50Ms: median(cycleSamples),
    costPerClearedUsd: clearedCosted.length ? Number((clearedCost / clearedCosted.length).toFixed(6)) : null,
    escalationRate: total ? Number((approvalRequested / total).toFixed(4)) : 0,
    overrideRate: approvalRequested ? Number((overridden / approvalRequested).toFixed(4)) : 0,
    falsePositiveRate: total ? Number((falsePositive / total).toFixed(4)) : 0,
    recoveryRate: total ? Number((failedRecovered / total).toFixed(4)) : 0,
    policyViolations: overridden,
    weekly,
    excludedV1Forks: mine.filter((r) => !costed(r)).length,
  };
}

// ---- graduated autonomy + governance posture (EP1: WG-5 + GA-5) -----------

/** Tier order + the override-incidence ceiling that unlocks ENTRY to each
 *  higher tier. "Override incidence" here = overrides ÷ runs in the trailing
 *  window (the clean, monotone graduation signal — distinct from the headline
 *  conditional `overrideRate` = overrides ÷ approvals). Thresholds chosen
 *  consistent with the seeded curve (review ~8% → guided ~4% → auto ~2%). */
const TIER_ORDER: readonly AutonomyLevel[] = ['review', 'guided', 'auto'];
const UNLOCK_OVERRIDE_INCIDENCE: Record<Exclude<AutonomyLevel, 'review'>, number> = {
  guided: 0.1,
  auto: 0.05,
};

export interface PromotionMilestone {
  fromTier: AutonomyLevel | null;
  toTier: AutonomyLevel;
  atIso: string;
  runIndex: number;
  /** Override incidence over the prior tier's window (null for the initial tier). */
  overrideIncidenceBefore: number | null;
  /** The ceiling that unlocked this tier (null for the initial tier). */
  unlockThreshold: number | null;
}

export interface AutonomyGraduation {
  workforceId: string;
  currentTier: AutonomyLevel | null;
  milestones: PromotionMilestone[];
  nextTier: AutonomyLevel | null;
  nextThreshold: number | null;
  /** Override incidence over the most recent window. */
  recentOverrideIncidence: number;
  eligibleForNext: boolean;
}

function overrideIncidence(slice: readonly { metadata: Record<string, unknown> }[]): number {
  if (slice.length === 0) return 0;
  const overrides = slice.filter((r) => (r.metadata as RunMeta).outcome === 'overridden').length;
  return Number((overrides / slice.length).toFixed(4));
}

/**
 * Derive the evidence-based promotion timeline from a workforce's run history:
 * each autonomy-tier transition becomes a milestone stamped with the override
 * incidence that earned it. Turns the graduation curve into an auditable
 * "promoted because the evidence cleared the bar" contract (WG-5).
 */
export function aggregateAutonomyGraduation(
  runs: readonly { metadata: Record<string, unknown>; createdAt: string }[],
  workforceId: string,
): AutonomyGraduation {
  const mine = runs
    .filter((r) => (r.metadata as RunMeta).workforceId === workforceId)
    .slice()
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

  const milestones: PromotionMilestone[] = [];
  let phaseStart = 0;
  let prevTier: AutonomyLevel | null = null;

  mine.forEach((run, i) => {
    const tier = ((run.metadata as { autonomyPhase?: AutonomyLevel }).autonomyPhase) ?? null;
    if (tier && tier !== prevTier) {
      const before = prevTier === null ? null : overrideIncidence(mine.slice(phaseStart, i));
      const threshold = tier === 'review' ? null : UNLOCK_OVERRIDE_INCIDENCE[tier];
      milestones.push({
        fromTier: prevTier,
        toTier: tier,
        atIso: run.createdAt,
        runIndex: i,
        overrideIncidenceBefore: before,
        unlockThreshold: prevTier === null ? null : threshold,
      });
      phaseStart = i;
      prevTier = tier;
    }
  });

  const currentTier = prevTier;
  const curIdx = currentTier ? TIER_ORDER.indexOf(currentTier) : -1;
  const nextTier = curIdx >= 0 && curIdx < TIER_ORDER.length - 1 ? TIER_ORDER[curIdx + 1]! : null;
  const nextThreshold = nextTier && nextTier !== 'review' ? UNLOCK_OVERRIDE_INCIDENCE[nextTier] : null;
  // recent window = the current tier's runs (the live evidence).
  const recent = overrideIncidence(mine.slice(phaseStart));

  return {
    workforceId,
    currentTier,
    milestones,
    nextTier,
    nextThreshold,
    recentOverrideIncidence: recent,
    eligibleForNext: nextThreshold !== null && recent <= nextThreshold,
  };
}

export interface GovernanceEvent {
  runId: string;
  atIso: string;
  kind: 'override' | 'false-positive' | 'recovery';
  detail: string;
}

export interface GovernancePosture {
  workforceId: string;
  totalRuns: number;
  overrides: number;
  escalations: number;
  falsePositives: number;
  recoveries: number;
  policyViolations: number;
  recentEvents: GovernanceEvent[];
}

const GOVERNANCE_OUTCOME_KIND: Record<string, GovernanceEvent['kind']> = {
  overridden: 'override',
  'false-positive': 'false-positive',
  'failed-recovered': 'recovery',
};
const GOVERNANCE_DETAIL: Record<GovernanceEvent['kind'], string> = {
  override: 'Human overrode the agent (e.g. vendor not on master list).',
  'false-positive': 'Cleared run later flagged wrong by a reviewer.',
  recovery: 'Run failed and recovered via fork-replay.',
};

/**
 * Governance posture for the workforce — runtime-control counts + the most
 * recent notable events, so the demo shows GOVERN/ASSURE as live monitoring
 * rather than after-the-fact audit (GA-5). Derived from run metadata; single
 * read, no event fan-out.
 */
export function aggregateGovernancePosture(
  runs: readonly { runId: string; metadata: Record<string, unknown>; createdAt: string }[],
  workforceId: string,
  recentLimit = 8,
): GovernancePosture {
  const mine = runs.filter((r) => (r.metadata as RunMeta).workforceId === workforceId);
  const outcome = (r: (typeof mine)[number]): string => (r.metadata as RunMeta).outcome ?? '';
  const count = (pred: (o: string) => boolean): number => mine.filter((r) => pred(outcome(r))).length;

  const recentEvents = mine
    .filter((r) => GOVERNANCE_OUTCOME_KIND[outcome(r)] !== undefined)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, recentLimit)
    .map((r): GovernanceEvent => {
      const kind = GOVERNANCE_OUTCOME_KIND[outcome(r)]!;
      return { runId: r.runId, atIso: r.createdAt, kind, detail: GOVERNANCE_DETAIL[kind] };
    });

  return {
    workforceId,
    totalRuns: mine.length,
    overrides: count((o) => o === 'overridden'),
    escalations: count((o) => o === 'escalated' || o === 'overridden' || o === 'open'),
    falsePositives: count((o) => o === 'false-positive'),
    recoveries: count((o) => o === 'failed-recovered'),
    policyViolations: count((o) => o === 'overridden'),
    recentEvents,
  };
}

// ---- cross-run trace search (EP1: GA-2) -----------------------------------

export interface TraceMatch {
  runId: string;
  correlationId: string | null;
  batchId: string | null;
  outcome: string | null;
  status: string;
  startedAt: string;
}

export interface TraceSearchResult {
  query: string;
  matches: TraceMatch[];
  /** Runs scanned (the workforce's runs in the caller's tenant). */
  scanned: number;
  /** True when more matches existed than the returned cap (no silent truncation). */
  capped: boolean;
}

/**
 * Cross-run trace/audit search over a workforce's runs by correlationId,
 * batchId (a day's batch — the cross-run grouping), runId, outcome, or status.
 * Pure over run metadata (single listRuns read, no event fan-out). Returns at
 * most `limit` matches with an explicit `capped` flag rather than silently
 * truncating.
 */
export function searchWorkforceTrace(
  runs: readonly { runId: string; status: string; createdAt: string; metadata: Record<string, unknown> }[],
  workforceId: string,
  query: string,
  limit = 50,
): TraceSearchResult {
  const q = query.trim().toLowerCase();
  const mine = runs.filter((r) => (r.metadata as RunMeta).workforceId === workforceId);
  const hits = q
    ? mine.filter((r) => {
        const m = r.metadata as RunMeta;
        return [r.runId, m.correlationId, m.batchId, m.outcome, r.status].some(
          (v) => typeof v === 'string' && v.toLowerCase().includes(q),
        );
      })
    : [];
  const matches: TraceMatch[] = hits.slice(0, limit).map((r) => {
    const m = r.metadata as RunMeta;
    return {
      runId: r.runId,
      correlationId: m.correlationId ?? null,
      batchId: m.batchId ?? null,
      outcome: m.outcome ?? null,
      status: r.status,
      startedAt: r.createdAt,
    };
  });
  return { query, matches, scanned: mine.length, capped: hits.length > matches.length };
}

// ---- shadow & prove (EP1 MG-5 — RFC 0081 `live-shadow` eval, host-ext pilot) --
//
// The canonical "prove against a baseline" surface is RFC 0081's `live-shadow`
// eval mode + `EvalSummary` (`spec/v1/agent-evaluation.md`), gated by an RFC 0082
// promotion gate — NOT a bespoke shadow shape. This is a SIMPLIFIED host-ext
// stand-in for RFC 0081's `EvalSummary`, pending the reference-host eval
// projection: it scores
// the workforce's runs against the human-override baseline (the agent's decision
// "passed" when it stood — clean / escalated→approved; "diverged" when overridden
// or later flagged a false positive). Field names mirror RFC 0081 `EvalSummary`
// (`aggregateScore`, `passed`, `mode`). Content-free per RFC 0081 §F: findings
// carry DIGESTS, never raw output values.

export interface ShadowFinding {
  key: string;
  agentDigest: string;
  baselineDigest: string;
}
/** Mirrors the RFC 0081 `EvalSummary` shape (live-shadow), simplified. */
export interface ShadowEvalSummary {
  workforceId: string;
  mode: 'live-shadow';
  /** Agreement with the baseline ∈ [0,1] — RFC 0081 `EvalSummary.aggregateScore`. */
  aggregateScore: number;
  /** RFC 0081 `EvalSummary.passed` — aggregateScore >= the pass bar (0.9 here). */
  passed: boolean;
  status: 'pass' | 'fail' | 'pending';
  overrideRate: number;
  divergenceCount: number;
  findings: ShadowFinding[];
  baseline: { mode: 'external'; runId: string | null };
}

const SHADOW_PASS_SCORE = 0.9;

function shadowDigest(s: string): string {
  return `sha256:${createHash('sha256').update(s).digest('hex').slice(0, 16)}`;
}

const SHADOW_AGREE = new Set(['clean', 'escalated']);
const SHADOW_DIVERGE = new Set(['overridden', 'false-positive']);

export function aggregateShadowEval(
  runs: readonly { runId: string; status: string; metadata: Record<string, unknown> }[],
  workforceId: string,
  limit = 20,
): ShadowEvalSummary {
  const mine = runs.filter((r) => (r.metadata as RunMeta).workforceId === workforceId);
  const outcome = (r: (typeof mine)[number]): string => (r.metadata as RunMeta).outcome ?? '';

  const agree = mine.filter((r) => SHADOW_AGREE.has(outcome(r)));
  const diverge = mine.filter((r) => SHADOW_DIVERGE.has(outcome(r)));
  const decided = agree.length + diverge.length;

  const approvalRequested = mine.filter((r) => APPROVAL_OUTCOMES.has(outcome(r))).length;
  const overridden = mine.filter((r) => outcome(r) === 'overridden').length;

  const findings: ShadowFinding[] = diverge.slice(0, limit).map((r) => ({
    key: r.runId,
    // digests differ — that IS the divergence; raw values never leave the host.
    agentDigest: shadowDigest(`agent:${outcome(r)}:${r.runId}`),
    baselineDigest: shadowDigest(`baseline:${outcome(r)}:${r.runId}`),
  }));

  const aggregateScore = decided ? Number((agree.length / decided).toFixed(4)) : 0;
  return {
    workforceId,
    mode: 'live-shadow',
    aggregateScore,
    passed: decided > 0 && aggregateScore >= SHADOW_PASS_SCORE,
    status: decided === 0 ? 'pending' : aggregateScore >= SHADOW_PASS_SCORE ? 'pass' : 'fail',
    overrideRate: approvalRequested ? Number((overridden / approvalRequested).toFixed(4)) : 0,
    divergenceCount: diverge.length,
    findings,
    baseline: { mode: 'external', runId: null },
  };
}
