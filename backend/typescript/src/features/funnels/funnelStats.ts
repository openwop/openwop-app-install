/**
 * Funnel per-step analytics rollups (ADR 0294 / Funnel A, Phase 3) — a DERIVED
 * cache, never authoritative (the ADR 0211 doctrine): each rebuild fully
 * recomputes a funnel's day rows from the two sources of truth — the CDP
 * event spine (`funnel.step_viewed` / `funnel.step_completed`, Phase 2) and
 * commerce Orders carrying the `funnelRef` provenance stamp (the P3 contract,
 * wired at checkout by ADR 0296). Self-correcting: pruned events / refunded
 * orders simply produce smaller numbers on the next rebuild; stale day rows
 * for the funnel are deleted.
 *
 * Rebuilds run on the reservation/affinity sweep pattern (a feature-owned,
 * bounded, unref'd interval — no new scheduler primitive) and on demand from
 * the authed rebuild route.
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { MIN_SESSIONS_PER_VARIANT } from '../../host/variantAssignment.js';
import type { LegacyResultHealth } from '../../host/experiments/legacyHealth.js';
import { projectLegacyResults, type SignificanceWithheld } from '../../host/experiments/legacyProjection.js';
import { foldDailyCells, readExperimentRollup, totalsByArm, writeExperimentRollup, type UnitObservation } from '../../host/experiments/rollup.js';
import { createLogger } from '../../observability/logger.js';
import { HEAT_SOURCES, type HeatSource } from '../../host/traffic/heatSource.js';
import { STEP_DEVICES, type StepDevice } from './funnelRouting.js';
import { collectedEventsRetainedSince, listCollectedEvents, type CollectedEvent } from '../cdp/collectService.js';
import { listOrders } from '../commerce/commerceService.js';
import { getFunnel, listFunnels, listFunnelScopes, type Funnel, type StepExperiment } from './funnelsService.js';
import { resolveStepExperiment } from './stepExperimentsEngine.js';
import { tenantFeatureCheck } from '../../host/tenantFeatureGate.js';

const log = createLogger('funnels.stats');

export interface FunnelStepDayStat {
  /** ADR 1023 D5 — consented visitors whose FIRST view of the step (within the
   *  event window) fell on this day. Each visitor counts once per step across all
   *  days, so day rows sum to distinct visitors. */
  views: number;
  /** ADR 1023 D5 — of this day's viewers (the cohort above), how many completed
   *  the step, whenever they did. Never exceeds `views`. */
  completions: number;
  /** ADR 1023 D5 — completions with no consented visitor or no recorded view (an
   *  unconsented form submission, a view that aged out of the window), on the day
   *  they happened. Reported beside the rate, never inside it. Absent on rows
   *  written before ADR 1023 (read as 0). */
  unattributed?: number;
  revenue: number;
  orders: number;
  /** VP-R2-4 (the currency doctrine): revenue per ISO code. `revenue` remains
   *  the cross-currency SUM — a bare number the UI must render UNLABELLED with
   *  a note when more than one code appears here (never one code's symbol). */
  revenueByCurrency: Record<string, number>;
  /** ANL-04 — of this day's cohort completions, how long each took from the
   *  visitor's FIRST view of the step to their FIRST completion of it, counted
   *  into `STEP_TIME_BUCKETS_S`. A completion recorded before its view is not
   *  timed, so the counts sum to at most `completions`. Absent on rows written
   *  before this field (read as "not measured", never as zero seconds). */
  timeBuckets?: number[];
  /** ADR 1322 D3 (ANL-04) — the cohort's views and completions by the device class
   *  of each visitor's first view of the step, and by the one source word it arrived
   *  from. Written on every rebuild ({} when no view carried one). A view without a
   *  class or source is counted in `views` and in neither split, so the gap is "not
   *  measured", never a word. Absent on rows written before ADR 1322 (all of their
   *  views read as not measured). Revenue is never split: an order joins by step. */
  byDevice?: Partial<Record<StepDevice, StepSplitCell>>;
  bySource?: Partial<Record<StepSource, StepSplitCell>>;
}

/** ADR 1322 D3 — the three device classes (the ones a rule may name, `funnelRouting.ts`)
 *  and eight source words a step splits by. The same closed sets the heat map uses; a
 *  stored event naming anything else is not measured. */
export { STEP_DEVICES, type StepDevice };
export const STEP_SOURCES = HEAT_SOURCES;
export type StepSource = HeatSource;
export interface StepSplitCell { views: number; completions: number }
export type StepSplitBy = 'device' | 'source';
const isDevice = (v: unknown): v is StepDevice => typeof v === 'string' && (STEP_DEVICES as readonly string[]).includes(v);
const isSource = (v: unknown): v is StepSource => typeof v === 'string' && (STEP_SOURCES as readonly string[]).includes(v);

/** ANL-04 — upper bounds, in seconds, of the time-to-complete buckets; the last
 *  bucket is everything longer. Buckets, not a mean: one visitor who returns the
 *  next day would otherwise set the number for everyone. */
export const STEP_TIME_BUCKETS_S = [10, 30, 60, 120, 300, 900, 3600] as const;
/** Fewer timed completions than this is too few to call typical. */
export const STEP_TIME_MIN_SAMPLE = 5;

export function stepTimeBucket(ms: number): number {
  const s = ms / 1000;
  const i = STEP_TIME_BUCKETS_S.findIndex((upper) => s < upper);
  return i === -1 ? STEP_TIME_BUCKETS_S.length : i;
}

/** The typical (median) time to complete a step, as the bucket it falls in. */
export interface StepTypicalTime {
  /** Completions that could be timed. */
  timed: number;
  /** Index into the buckets, or `null` under `STEP_TIME_MIN_SAMPLE`. */
  bucket: number | null;
  /** The bucket's bounds in seconds; `toSeconds` is `null` for the open last bucket. */
  fromSeconds: number | null;
  toSeconds: number | null;
}

export function typicalStepTime(buckets: readonly number[] | undefined): StepTypicalTime {
  const counts = Array.from({ length: STEP_TIME_BUCKETS_S.length + 1 }, (_, i) => Math.max(0, Math.floor(Number(buckets?.[i]) || 0)));
  const timed = counts.reduce((a, b) => a + b, 0);
  if (timed < STEP_TIME_MIN_SAMPLE) return { timed, bucket: null, fromSeconds: null, toSeconds: null };
  // The lower median: the bucket holding the ceil(n/2)-th shortest time.
  const target = Math.ceil(timed / 2);
  let seen = 0;
  let bucket = 0;
  for (let i = 0; i < counts.length; i += 1) { seen += counts[i]!; if (seen >= target) { bucket = i; break; } }
  return { timed, bucket, fromSeconds: bucket === 0 ? 0 : STEP_TIME_BUCKETS_S[bucket - 1]!, toSeconds: STEP_TIME_BUCKETS_S[bucket] ?? null };
}

export interface FunnelDayStat {
  statId: string; // `${tenantId}:${orgId}:${funnelId}:${day}`
  tenantId: string;
  orgId: string;
  funnelId: string;
  /** UTC day, YYYY-MM-DD. */
  day: string;
  steps: Record<string, FunnelStepDayStat>;
  rebuiltAt: string;
}

const stats = new DurableCollection<FunnelDayStat>('funnels:stat', (s) => s.statId, undefined, (s) => s.tenantId);
declareCollection('funnels:stat', { // ADR 1169 P2
  owner: 'funnels', description: 'One funnel day of derived per-step views, completions (also split by device class and source word), unattributed completions, orders and revenue, rebuilt from events and orders', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'derived; rewritten on each rebuild, which drops days that recompute empty; a funnel delete deletes its days' }, references: [{ field: 'funnelId', target: 'funnels:funnel', onDelete: 'cascade' }, { field: 'orgId', target: 'access-orgs', onDelete: 'refuse' }],
});

/** How many recent CDP events one rebuild reads (newest-first). Demo-scale
 *  honest bound — older events age out of the rollup once past this window,
 *  which the analytics route discloses via `eventWindow`. */
const EVENT_WINDOW = 50_000;

const day = (iso: string): string => iso.slice(0, 10);
const blank = (): FunnelStepDayStat => ({ views: 0, completions: 0, unattributed: 0, revenue: 0, orders: 0, revenueByCurrency: {}, byDevice: {}, bySource: {} });

/** ADR 1023 D4 — the order statuses in which money was received (net of refunds). */
const REVENUE_STATUSES: ReadonlySet<string> = new Set(['paid', 'fulfilled', 'refunding', 'partially_refunded']);

/** Recompute every day row for ONE org's funnels (all of them, published or
 *  not — drafts with history keep their numbers). Returns rows written. */
export async function rebuildFunnelStats(tenantId: string, orgId: string): Promise<number> {
  const funnels = await listFunnels(tenantId, orgId);
  // NO empty early-return: an org whose LAST funnel was deleted still needs
  // the stale-row sweep below (GC-FN-1) — the derivation loops no-op naturally.
  const byId = new Map<string, Funnel>(funnels.map((f) => [f.funnelId, f]));

  // views/completions from the event spine
  const rows = new Map<string, FunnelDayStat>(); // statId → row
  const touch = (funnelId: string, d: string, stepId: string): FunnelStepDayStat => {
    const statId = `${tenantId}:${orgId}:${funnelId}:${d}`;
    let row = rows.get(statId);
    if (!row) {
      row = { statId, tenantId, orgId, funnelId, day: d, steps: {}, rebuiltAt: new Date().toISOString() };
      rows.set(statId, row);
    }
    return (row.steps[stepId] ??= blank());
  };
  // ADR 0949 P1b — one read of the tenant's events serves both rollups: the day
  // stats keep their disclosed window; experiment rollups use every event (E-2).
  const allEvents = await listCollectedEvents(tenantId, Number.MAX_SAFE_INTEGER);

  // ADR 1023 D5 — VISITOR-COHORT counting (FN72WF-11/-12). Before this, views were
  // distinct per (step, DAY) and summed into "distinct" totals, and completions
  // also counted unconsented form submissions and `/next` hits with no view, so a
  // step's conversion could exceed 100%. Now, over the newest EVENT_WINDOW events:
  //  - pass 1: each consented visitor's EARLIEST view of a (funnel, step) is one
  //    view, on that day;
  //  - pass 2: a completion counts only for a visitor with such a view, once, on
  //    the VIEW's day (a cohort), so for any set of days completions ≤ views;
  //  - every other completion (no consented visitor, or a view that aged out of
  //    the window) is `unattributed`: counted once (per visitor, else per form
  //    submission — the GC-FRM-2 key — else per event) on its own day, and never
  //    part of a conversion rate.
  // Two passes, so the result never depends on event order or equal timestamps.
  interface StepEvt { type: 'view' | 'complete'; funnelId: string; stepId: string; visitor: string; submissionId: string; eventId: string; day: string; atMs: number; device?: StepDevice; source?: StepSource }
  const evs: StepEvt[] = [];
  for (const evt of allEvents.slice(0, EVENT_WINDOW)) {
    if (evt.eventType !== 'funnel.step_viewed' && evt.eventType !== 'funnel.step_completed') continue;
    const p = evt.payload as { orgId?: unknown; funnelId?: unknown; stepId?: unknown; submissionId?: unknown; visitor?: unknown; device?: unknown; source?: unknown };
    if (p.orgId !== orgId || typeof p.funnelId !== 'string' || typeof p.stepId !== 'string') continue;
    if (!byId.has(p.funnelId)) continue; // deleted funnel — tolerate, no row
    evs.push({
      type: evt.eventType === 'funnel.step_viewed' ? 'view' : 'complete',
      funnelId: p.funnelId, stepId: p.stepId,
      visitor: typeof p.visitor === 'string' ? p.visitor : '',
      submissionId: typeof p.submissionId === 'string' ? p.submissionId : '',
      eventId: evt.eventId, day: day(evt.at), atMs: Date.parse(evt.at),
      ...(isDevice(p.device) ? { device: p.device } : {}),
      ...(isSource(p.source) ? { source: p.source } : {}),
    });
  }
  const earliest = (m: Map<string, { funnelId: string; stepId: string; day: string }>, key: string, e: StepEvt): void => {
    const prev = m.get(key);
    if (!prev || e.day < prev.day) m.set(key, { funnelId: e.funnelId, stepId: e.stepId, day: e.day });
  };
  const firstView = new Map<string, { funnelId: string; stepId: string; day: string }>();
  for (const e of evs) if (e.type === 'view' && e.visitor) earliest(firstView, `${e.funnelId}|${e.stepId}|${e.visitor}`, e);
  for (const v of firstView.values()) touch(v.funnelId, v.day, v.stepId).views += 1;
  // ADR 1322 D3 — the device and source of each visitor's first view, by the earliest
  // instant then the event id, so the split never depends on event order.
  const firstViewTag = new Map<string, { atMs: number; eventId: string; device?: StepDevice; source?: StepSource }>();
  for (const e of evs) {
    if (e.type !== 'view' || !e.visitor) continue;
    const k = `${e.funnelId}|${e.stepId}|${e.visitor}`;
    const at = Number.isFinite(e.atMs) ? e.atMs : Number.MAX_SAFE_INTEGER;
    const prev = firstViewTag.get(k);
    if (!prev || at < prev.atMs || (at === prev.atMs && e.eventId < prev.eventId)) {
      firstViewTag.set(k, { atMs: at, eventId: e.eventId, ...(e.device ? { device: e.device } : {}), ...(e.source ? { source: e.source } : {}) });
    }
  }
  const split = (cell: FunnelStepDayStat, k: string, field: keyof StepSplitCell): void => {
    const tag = firstViewTag.get(k);
    if (tag?.device) { const m = (cell.byDevice ??= {}); (m[tag.device] ??= { views: 0, completions: 0 })[field] += 1; }
    if (tag?.source) { const m = (cell.bySource ??= {}); (m[tag.source] ??= { views: 0, completions: 0 })[field] += 1; }
  };
  for (const [k, v] of firstView) split(touch(v.funnelId, v.day, v.stepId), k, 'views');
  // ANL-04 — each visitor's earliest view and earliest completion INSTANT per step.
  // Kept apart from the day cohort above so the timing never depends on event order.
  const firstViewAt = new Map<string, number>();
  const firstDoneAt = new Map<string, number>();
  for (const e of evs) {
    if (!e.visitor || !Number.isFinite(e.atMs)) continue;
    const m = e.type === 'view' ? firstViewAt : firstDoneAt;
    const k = `${e.funnelId}|${e.stepId}|${e.visitor}`;
    const prev = m.get(k);
    if (prev === undefined || e.atMs < prev) m.set(k, e.atMs);
  }
  const completed = new Set<string>();
  const unattributed = new Map<string, { funnelId: string; stepId: string; day: string }>();
  for (const e of evs) {
    if (e.type !== 'complete') continue;
    const vkey = `${e.funnelId}|${e.stepId}|${e.visitor}`;
    const view = e.visitor ? firstView.get(vkey) : undefined;
    if (view) {
      if (completed.has(vkey)) continue;
      completed.add(vkey);
      const cell = touch(view.funnelId, view.day, view.stepId);
      cell.completions += 1;
      split(cell, vkey, 'completions');
      const viewedAt = firstViewAt.get(vkey);
      const doneAt = firstDoneAt.get(vkey);
      // A completion stamped before its view (clock skew, a view that arrived
      // late) has no honest duration: it is counted, not timed.
      if (viewedAt !== undefined && doneAt !== undefined && doneAt >= viewedAt) {
        const buckets = (cell.timeBuckets ??= Array.from({ length: STEP_TIME_BUCKETS_S.length + 1 }, () => 0));
        buckets[stepTimeBucket(doneAt - viewedAt)]! += 1;
      }
      continue;
    }
    earliest(unattributed, e.visitor ? `v|${vkey}` : e.submissionId ? `s|${e.submissionId}` : `e|${e.eventId}`, e);
  }
  for (const u of unattributed.values()) {
    const cell = touch(u.funnelId, u.day, u.stepId);
    cell.unattributed = (cell.unattributed ?? 0) + 1;
  }

  // ADR 1023 D4 (FN72WF-10) — revenue is money RECEIVED. The public checkout
  // creates a `pending` order (with `funnelRef`) before any payment, so counting
  // every non-canceled order showed abandoned checkouts as revenue. A demo
  // checkout also stays `pending`: no money moved, so it counts nothing.
  const orders = await listOrders(tenantId, orgId);
  for (const order of orders) {
    const ref = order.funnelRef;
    if (!ref || !REVENUE_STATUSES.has(order.status) || !byId.has(ref.funnelId)) continue;
    const cell = touch(ref.funnelId, day(order.createdAt), ref.stepId);
    cell.orders += 1;
    const net = Math.max(0, order.total - (order.refundedAmount ?? 0));
    cell.revenue += net;
    const code = order.currency || 'USD';
    cell.revenueByCurrency[code] = (cell.revenueByCurrency[code] ?? 0) + net;
  }

  // write the recomputed set; drop stale day rows — BOTH a live funnel's days
  // that recomputed empty AND every row of a DELETED funnel (grade-data GC-FN-1:
  // the old byId.has() guard made deleted-funnel rows permanent orphans).
  const fresh = new Set(rows.keys());
  for (const existing of await stats.listForTenantIndexed(tenantId)) {
    if (existing.orgId === orgId && (!byId.has(existing.funnelId) || !fresh.has(existing.statId))) {
      await stats.delete(existing.statId);
    }
  }
  for (const row of rows.values()) await stats.put(row);
  // RI-13 review — a funnel deleted while this rebuild ran: `deleteFunnel` deletes
  // the funnel row, then its day rows, and a put above may land after that. Re-read
  // each written funnel AFTER its puts and drop its rows if it is gone. Put-then-
  // check means either `deleteFunnelStats` or this check sees every row, so no day
  // row outlives its funnel (one would carry `orgId` and keep `deleteOrg` refusing).
  for (const funnelId of new Set([...rows.values()].map((r) => r.funnelId))) {
    if (!(await getFunnel(tenantId, orgId, funnelId))) await deleteFunnelStats(tenantId, orgId, funnelId);
  }
  // ADR 0949 P1b — the step experiments' daily rollups, from the same read.
  const retainedSince = await collectedEventsRetainedSince(tenantId);
  for (const f of funnels) {
    for (const step of f.steps) {
      const exp = await resolveStepExperiment(tenantId, orgId, f.funnelId, step.stepId, step.experiment);
      if (exp) await rebuildStepExperimentRollup(tenantId, orgId, step.stepId, exp, allEvents, retainedSince, stepOrdersOf(orders, f.funnelId, step.stepId));
    }
  }
  return rows.size;
}

/**
 * RI-13 — delete one funnel's day rows, called when the funnel is deleted. The
 * rebuild sweep drops a deleted funnel's rows only for an org that still has a
 * funnel (`sweepFunnelStats` visits `listFunnelScopes`), so the days of an
 * org's LAST funnel were never removed, and because they carry `orgId` they
 * kept `deleteOrg` refusing that org for good. A key-prefix read, exact-filtered.
 */
export async function deleteFunnelStats(tenantId: string, orgId: string, funnelId: string): Promise<number> {
  let n = 0;
  for (const s of await stats.listByPrefix(`${tenantId}:${orgId}:${funnelId}:`)) {
    if (s.tenantId === tenantId && s.orgId === orgId && s.funnelId === funnelId && (await stats.delete(s.statId))) n += 1;
  }
  return n;
}

/** All day rows for one funnel (oldest day first). */
export async function getFunnelStats(tenantId: string, orgId: string, funnelId: string): Promise<FunnelDayStat[]> {
  return (await stats.listForTenantIndexed(tenantId))
    .filter((s) => s.orgId === orgId && s.funnelId === funnelId)
    .sort((a, b) => a.day.localeCompare(b.day));
}

export const FUNNEL_STATS_EVENT_WINDOW = EVENT_WINDOW;

/** Campaign Studio FUN-07 — the periods the stats read can be narrowed to. */
export const FUNNEL_STATS_PERIOD_DAYS = [7, 30, 90] as const;
export type FunnelStatsPeriodDays = (typeof FUNNEL_STATS_PERIOD_DAYS)[number];

/** The first UTC day of a period that ends today: 7 days is today and the six before. */
/**
 * ADR 1322 D3 — one step's views and completions for one device class or source
 * word, over the given days, and how many views carried no such tag (rows from
 * before ADR 1322, or a view with no user agent). Never a rate of the gap.
 */
export function stepSplitTotals(days: readonly FunnelDayStat[], by: StepSplitBy, value: string): { steps: Record<string, StepSplitCell>; notMeasuredViews: number } {
  const steps: Record<string, StepSplitCell> = {};
  let notMeasuredViews = 0;
  for (const row of days) {
    for (const [stepId, cell] of Object.entries(row.steps)) {
      const m = (by === 'device' ? cell.byDevice : cell.bySource) as Record<string, StepSplitCell> | undefined;
      const t = (steps[stepId] ??= { views: 0, completions: 0 });
      const hit = m?.[value];
      if (hit) { t.views += hit.views; t.completions += hit.completions; }
      const tagged = m ? Object.values(m).reduce((n, c) => n + c.views, 0) : 0;
      notMeasuredViews += Math.max(0, cell.views - tagged);
    }
  }
  return { steps, notMeasuredViews };
}

export function funnelStatsSince(days: FunnelStatsPeriodDays, now: number = Date.now()): string {
  return new Date(now - (days - 1) * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Day rows on or after `since`. A day row counts visitors by the day of their FIRST
 * view of a step (ADR 1023 D5), so a period holds the visitors who first reached each
 * step in it, with their completions whenever those happened. Orders and revenue are
 * the ones placed in it. Pure.
 */
export function funnelStatsInPeriod(days: readonly FunnelDayStat[], since: string | null): FunnelDayStat[] {
  return since === null ? [...days] : days.filter((d) => d.day >= since);
}

/** One step's totals as a planning agent reads them (the `step-stats` tool and the
 *  `ctx.features.funnels.stepStats` surface share this — ONE projection). */
export interface StepTotals {
  views: number;
  completions: number;
  /** ADR 1023 D5 — completions outside the visitor cohort; not in any rate. */
  unattributed: number;
  orders: number;
  /** ADR 1023 D9 — `null` when more than one currency is present: a cross-currency
   *  sum is not an amount (the VP-R2-4 doctrine the UI already honours). */
  revenue: number | null;
  revenueByCurrency: Record<string, number>;
}

/** Sum day rows into per-step totals (ADR 1023 D9). */
export function projectStepTotals(days: readonly FunnelDayStat[]): { steps: Record<string, StepTotals>; days: number } {
  const steps: Record<string, StepTotals> = {};
  const sums: Record<string, number> = {};
  for (const row of days) {
    for (const [stepId, cell] of Object.entries(row.steps)) {
      const t = (steps[stepId] ??= { views: 0, completions: 0, unattributed: 0, orders: 0, revenue: 0, revenueByCurrency: {} });
      t.views += cell.views; t.completions += cell.completions; t.unattributed += cell.unattributed ?? 0; t.orders += cell.orders;
      sums[stepId] = (sums[stepId] ?? 0) + cell.revenue;
      for (const [code, amt] of Object.entries(cell.revenueByCurrency ?? {})) t.revenueByCurrency[code] = (t.revenueByCurrency[code] ?? 0) + amt;
    }
  }
  for (const [stepId, t] of Object.entries(steps)) t.revenue = Object.keys(t.revenueByCurrency).length > 1 ? null : sums[stepId] ?? 0;
  return { steps, days: days.length };
}

// ── the rebuild sweep (reservation/affinity clone) ───────────────────────────
const POLL_MS = (() => {
  const raw = Number(process.env.OPENWOP_FUNNEL_STATS_REBUILD_MS);
  return Number.isFinite(raw) && raw >= 60_000 ? raw : 15 * 60 * 1000; // default 15m
})();

/** ADR 0820 §7 / G10 — the toggle the stats sweep's compute belongs to. */
export const FUNNEL_STATS_FEATURE_ID = 'funnels';

/**
 * One rebuild pass per (tenant, org) that has at least one funnel — derived from
 * the funnels the tenant index already knows. ADR 0820 §7 / G10: only tenants
 * that may use `funnels` (toggle + plan); a lapsed tenant is skipped silently
 * (the stats READS were already gated, so this stops the compute). Returns the
 * number of scopes rebuilt.
 */
export async function sweepFunnelStats(): Promise<number> {
  const mayUse = tenantFeatureCheck(FUNNEL_STATS_FEATURE_ID);
  let rebuilt = 0;
  for (const scope of await listFunnelScopes()) {
    if (!(await mayUse(scope.tenantId))) continue;
    await rebuildFunnelStats(scope.tenantId, scope.orgId);
    rebuilt += 1;
  }
  return rebuilt;
}

let started = false;
export function startFunnelStatsSweep(): { stop: () => void } | null {
  if (started) return null;
  started = true;
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await sweepFunnelStats();
    } catch (err) {
      log.warn('funnel stats rebuild failed', { error: err instanceof Error ? err.message : String(err) });
    } finally { running = false; }
  };
  const timer = setInterval(() => void tick(), POLL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  log.info('funnel stats sweep started', { pollMs: POLL_MS });
  return { stop: () => { clearInterval(timer); started = false; } };
}

// ── Step-experiment results (Phase 4; ADR 0949 P1b — over the daily rollup,
//    through the shared projection) ──────────────────────────────────────────

/** ADR 1290 (EXP-02) — a paid order placed from one step: whose visit, and when it was paid. */
export interface StepOrder { visitorKey: string; at: string }

/** The paid orders (money received, as revenue counts it) placed from one funnel
 *  step whose checkout carried the visitor's key, i.e. the visitor had allowed it. */
export function stepOrdersOf(orders: ReadonlyArray<{ funnelRef?: { funnelId: string; stepId: string }; status: string; source?: { visitorKey: string }; paidAt?: string; createdAt: string }>, funnelId: string, stepId: string): StepOrder[] {
  const out: StepOrder[] = [];
  for (const o of orders) {
    if (o.funnelRef?.funnelId !== funnelId || o.funnelRef.stepId !== stepId || !REVENUE_STATUSES.has(o.status) || !o.source?.visitorKey) continue;
    out.push({ visitorKey: o.source.visitorKey, at: o.paidAt ?? o.createdAt });
  }
  return out;
}

/** Per-unit observations for one step experiment: a unit is a consented visitor
 *  stamped with this experiment. Its arm and cohort day come from its FIRST
 *  stamped view; it converts if a stamped completion exists, or (ADR 1290) if it
 *  paid for an order placed from this step after that view: an offer step is
 *  completed by buying, which emits no completion event. A completion with no
 *  stamped view is not counted (the legacy projection counted it, which could
 *  report more conversions than sessions), and neither is an order. */
export function stepExperimentUnits(events: readonly CollectedEvent[], stepId: string, experimentId: string, paidOrders: readonly StepOrder[] = []): UnitObservation[] {
  const exposures = new Map<string, { arm: string; at: string }>();
  const converted = new Set<string>();
  for (const evt of events) {
    if (evt.eventType !== 'funnel.step_viewed' && evt.eventType !== 'funnel.step_completed') continue;
    const pl = evt.payload as { stepId?: unknown; visitor?: unknown; experiment?: { experimentId?: unknown; variant?: unknown } };
    if (pl.stepId !== stepId || pl.experiment?.experimentId !== experimentId) continue;
    if (typeof pl.visitor !== 'string' || !pl.visitor || typeof pl.experiment?.variant !== 'string') continue;
    if (evt.eventType === 'funnel.step_completed') { converted.add(pl.visitor); continue; }
    const seen = exposures.get(pl.visitor);
    if (!seen || evt.at < seen.at) exposures.set(pl.visitor, { arm: pl.experiment.variant, at: evt.at });
  }
  for (const o of paidOrders) {
    const seen = exposures.get(o.visitorKey);
    if (seen && o.at >= seen.at) converted.add(o.visitorKey);
  }
  return [...exposures].map(([unit, e]) => ({ arm: e.arm, firstExposureAt: e.at, converted: converted.has(unit) }));
}

/** Coverage is complete unless the source purged events from the experiment's life. */
export function stepExperimentCoverage(exp: StepExperiment, retainedSince: string | null): 'complete' | 'partial' {
  return retainedSince && retainedSince > exp.createdAt ? 'partial' : 'complete';
}

export async function rebuildStepExperimentRollup(
  tenantId: string, orgId: string, stepId: string, exp: StepExperiment,
  events: readonly CollectedEvent[], retainedSince: string | null, paidOrders: readonly StepOrder[] = [],
): Promise<void> {
  const cells = foldDailyCells(tenantId, orgId, exp.experimentId, stepExperimentUnits(events, stepId, exp.experimentId, paidOrders));
  await writeExperimentRollup(tenantId, orgId, exp.experimentId, cells,
    { coverage: stepExperimentCoverage(exp, retainedSince), sourceRetainedSince: retainedSince }, new Date().toISOString());
}

export interface StepVariantResult {
  key: string;
  pageId: string | null;
  weight: number;
  /** Distinct consented visitors served this variant (first stamped view). */
  sessions: number;
  /** Distinct visitors served this variant who completed the step. */
  conversions: number;
  conversionRate: number;
  zScore: number | null;
  significant: boolean | null;
  insufficientSample: boolean;
}

export interface StepExperimentResultsOut {
  experimentId: string;
  status: 'running' | 'stopped';
  baselineKey: string;
  minSessionsPerVariant: number;
  variants: StepVariantResult[];
  /** ADR 0949 P1b (E-2) — the result reads every retained event, and says
   *  whether the source purged any from the experiment's life. */
  coverage: { status: 'complete' | 'partial'; retainedSince: string | null; rebuiltAt: string | null };
  /** ADR 0949 P0 — the split check and the fixed-horizon notice. */
  health: LegacyResultHealth;
  /** ADR 0949 P0/P1b — set when `significant` is withheld for every variant:
   *  a broken split (`srm`) or a source that lost events (`coverage`). */
  significanceWithheld?: SignificanceWithheld;
}

export async function stepExperimentResults(tenantId: string, orgId: string, funnelId: string, stepId: string): Promise<StepExperimentResultsOut | null> {
  const funnel = await getFunnel(tenantId, orgId, funnelId);
  const step = funnel?.steps.find((st) => st.stepId === stepId);
  if (!funnel || !step) return null;
  const exp = await resolveStepExperiment(tenantId, orgId, funnelId, stepId, step.experiment);
  if (!exp) return null;
  // A read rebuilds this experiment's rollup (idempotent; the sweep keeps it warm).
  await rebuildStepExperimentRollup(tenantId, orgId, stepId, exp,
    await listCollectedEvents(tenantId, Number.MAX_SAFE_INTEGER), await collectedEventsRetainedSince(tenantId),
    stepOrdersOf(await listOrders(tenantId, orgId), funnelId, stepId));
  const { cells, header } = await readExperimentRollup(tenantId, orgId, exp.experimentId);
  const totals = totalsByArm(cells);
  const projection = projectLegacyResults(
    exp.variants.map((v) => ({ key: v.key, weight: v.weight, sessions: totals.get(v.key)?.n ?? 0, conversions: totals.get(v.key)?.sum ?? 0 })),
    { coverageComplete: header?.coverage !== 'partial' },
  );
  return {
    experimentId: exp.experimentId, status: exp.status, baselineKey: exp.variants[0]!.key, minSessionsPerVariant: MIN_SESSIONS_PER_VARIANT,
    variants: projection.arms.map((a, i) => ({ ...a, pageId: exp.variants[i]!.pageId })),
    coverage: { status: header?.coverage ?? 'complete', retainedSince: header?.sourceRetainedSince ?? null, rebuiltAt: header?.rebuiltAt ?? null },
    health: projection.health,
    ...(projection.significanceWithheld ? { significanceWithheld: projection.significanceWithheld } : {}),
  };
}
