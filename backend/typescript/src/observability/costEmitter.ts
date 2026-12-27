/**
 * Cost emitter. Records per-node + per-run cost attributes onto the
 * active OTel span under the `openwop.cost.*` namespace.
 *
 * Sample-grade: stores totals in-process (no metering integration).
 * Real deployers wire to their billing pipeline (Stripe usage records,
 * BigQuery, etc.).
 *
 * Allowlist enforcement (`spec/v1/observability.md §"Cost attribution
 * attributes"`): when a caller passes arbitrary record fields, only
 * attribute names in `OPENWOP_COST_ATTRIBUTE_NAMES` are forwarded to the
 * span. Non-allowlisted keys — including credential-shaped values
 * smuggled under unfamiliar key names — are dropped. The sanitizer is a
 * pure function (`sanitizeCostForOtel`) so it can be unit-tested
 * independent of the OTel runtime, and the conformance suite asserts
 * against it end-to-end via the in-suite OTel collector.
 */

import { trace } from '@opentelemetry/api';
import {
  OPENWOP_COST_ATTRIBUTE_NAMES as SDK_OPENWOP_COST_ATTRIBUTE_NAMES,
  sanitizeCostAttributes,
} from '@openwop/openwop';
import { createLogger } from './logger.js';
import { analyticsOutboxEnabled, noteAnalyticsOutboxInsertFailed, runCostOutboxRows, type AnalyticsOutboxRow } from '../storage/analyticsOutbox.js';

const costLog = createLogger('observability.costEmitter');

/** Canonical allowlist of cost-attribute names per
 *  `spec/v1/observability.md §"Cost attribution attributes"`.
 *  Re-exported from the published SDK (`@openwop/openwop`) so the
 *  host runtime + the conformance suite + downstream packs share one
 *  source of truth. Mutating this list is a wire-shape change — needs
 *  an RFC. */
export const OPENWOP_COST_ATTRIBUTE_NAMES: readonly string[] = SDK_OPENWOP_COST_ATTRIBUTE_NAMES;

/** Pure-function sanitizer. Thin re-export of the SDK helper so host
 *  code keeps its existing import surface stable. */
export const sanitizeCostForOtel = sanitizeCostAttributes;

interface CostRecord {
  promptTokens?: number;
  completionTokens?: number;
  usdCost?: number;
  provider?: string;
  model?: string;
}

/** Back-compat shim for callers that pre-date the allowlist refactor
 *  (`aiProvidersHost.ts` still calls `emitCost` with the typed record).
 *  Maps the legacy field names onto the canonical attribute names and
 *  routes through the sanitizer. */
export function emitCost(record: CostRecord): void {
  const span = trace.getActiveSpan();
  if (!span) return;
  const mapped: Record<string, unknown> = {};
  if (record.promptTokens != null) mapped['openwop.cost.tokens.input'] = record.promptTokens;
  if (record.completionTokens != null) mapped['openwop.cost.tokens.output'] = record.completionTokens;
  if (record.usdCost != null) mapped['openwop.cost.usd'] = record.usdCost;
  if (record.provider) mapped['openwop.cost.provider'] = record.provider;
  if (record.model) {
    // `model` is NOT in the cost allowlist — it's an AI-namespace
    // attribute. Emit it directly under `openwop.ai.model` so existing
    // dashboards keep working; it bypasses the cost sanitizer because
    // the allowlist is scoped to `openwop.cost.*` only.
    span.setAttribute('openwop.ai.model', record.model);
  }
  for (const [k, v] of Object.entries(sanitizeCostForOtel(mapped))) {
    span.setAttribute(k, v);
  }
}

/** Conformance-only entry point. Accepts an open-shape attribute map
 *  (typically driven by a fixture node — see `conformance.cost.emit`
 *  registered in `bootstrap/nodes.ts`) and writes ONLY the
 *  allowlisted, primitive-typed attributes onto the active span.
 *  Non-allowlisted keys are silently dropped per
 *  `spec/v1/observability.md §"Cost attribution attributes"` and the
 *  `cost-attribution-allowlist-redaction` SECURITY invariant. */
export function emitRawCostAttrs(attrs: Record<string, unknown>): void {
  const span = trace.getActiveSpan();
  if (!span) return;
  for (const [k, v] of Object.entries(sanitizeCostForOtel(attrs))) {
    span.setAttribute(k, v);
  }
}

/** Per-run rollup keyed by runId. Process-local; same posture as the
 *  variables runtime (`host/variablesRuntime.ts`). Shape mirrors
 *  `schemas/run-snapshot.schema.json §metrics.openwopCost` — populated
 *  lazily as nodes emit cost attrs. Multi-provider runs report the
 *  LAST contributing call's `provider` / `model` per the schema. */
export interface CostRollup {
  usd?: number;
  tokens?: { input?: number; output?: number };
  model?: string;
  provider?: string;
  duration_ms?: number;
}
const runCostRollups = new Map<string, CostRollup>();

/** Apply a sanitized cost-attr map to the per-run rollup. Accumulates
 *  numeric tokens / usd / duration; overwrites string `provider` /
 *  `model` (last-write-wins per the schema's `description`).
 *
 *  Folds only the SUBSET of allowlisted keys that
 *  `run-snapshot.schema.json §metrics.openwopCost` declares: `usd`,
 *  `tokens.{input,output}`, `provider`, `model`, `duration_ms`.
 *  Deliberate omissions:
 *    - `openwop.cost.tokens.total` — derivable from input+output; the
 *      schema's `tokens` object only carries the two primitives.
 *    - `openwop.cost.currency` / `openwop.cost.estimated` — span-only
 *      attributes; the snapshot rollup omits them (clients that need
 *      them read OTel spans directly per the schema's `description`).
 *
 *  The sanitizer (`sanitizeCostForOtel`) accepts all seven allowlisted
 *  keys for span emission; the rollup folds the documented subset.
 *  The two surfaces are intentionally not 1:1. */
export function applyCostRollup(runId: string, sanitized: Record<string, number | string | boolean>): void {
  if (!runId) return;
  const cur = runCostRollups.get(runId) ?? {};
  for (const [k, v] of Object.entries(sanitized)) {
    if (k === 'openwop.cost.usd' && typeof v === 'number') {
      cur.usd = (cur.usd ?? 0) + v;
    } else if (k === 'openwop.cost.tokens.input' && typeof v === 'number') {
      cur.tokens = cur.tokens ?? {};
      cur.tokens.input = (cur.tokens.input ?? 0) + v;
    } else if (k === 'openwop.cost.tokens.output' && typeof v === 'number') {
      cur.tokens = cur.tokens ?? {};
      cur.tokens.output = (cur.tokens.output ?? 0) + v;
    } else if (k === 'openwop.cost.provider' && typeof v === 'string') {
      cur.provider = v;
    }
    // tokens.total / currency / estimated intentionally not folded —
    // see header docblock for the snapshot-vs-span surface split.
  }
  runCostRollups.set(runId, cur);
}

/** Snapshot for the run-snapshot projection. Returns `null` when no
 *  cost has been recorded — projectRunSnapshot then omits the field
 *  entirely (spec-allowed per `run-snapshot.schema.json §metrics`). */
export function snapshotCostRollup(runId: string): CostRollup | null {
  return runCostRollups.get(runId) ?? null;
}

/** Test seam (ADR 1237 P2, warmReset.ts class 15): the rollups are keyed by run id for
 *  the life of the process, so two test files that both use `r1` add up. */
export function __resetCostRollupsForTests(): void { runCostRollups.clear(); }

/**
 * ADR 0476 §1 (+ grade-trio correction) — stamp DURABLE run cost at the run's
 * terminal transition (the ONE queryable cost record — fleet stats read run
 * rows, never event logs).
 *
 * TWO disjoint sources, summed:
 *  - the run's `provider.usage` events (RFC 0026) — the DURABLE record every
 *    real AI dispatch emits. This is instance-independent, so a cancel routed
 *    to a non-executor instance now stamps real spend (grade-data M4: the
 *    in-process-only fold silently zeroed cross-instance cancels; it also
 *    missed ALL real AI-node spend, whose only rollup writer was the
 *    conformance fixture node).
 *  - the in-process rollup (`applyCostRollup`) — the conformance
 *    `conformance.cost.emit` lane, which emits no `provider.usage` event.
 *
 * The write is `storage.mergeRunMetadata(..., { ifAbsentKey: 'costUsd' })` —
 * ONE atomic statement (grade-code H2: the previous whole-metadata
 * read-modify-write raced the connectionUse stamp and the retention-pin
 * route, the exact ADR 0024 lost-update class this program fixed twice
 * elsewhere), with never-overwrite folded into the same statement
 * (`workforceHistory` stamps first for workforce runs and stays
 * authoritative). Client-supplied values never survive to here:
 * `costUsd`/`costTokens`/`costByNode` are RESERVED_RUN_METADATA_KEYS.
 * Best-effort — a stamp failure must never affect the terminal transition,
 * but it is LOGGED (grade-code L8), never swallowed silently.
 *
 * ADR 0482 §1 — the SAME fold additionally aggregates per `nodeId` and writes
 * `costByNode: { [nodeId]: usd }` (top 8 nodes by spend + an `__other`
 * remainder, 6-decimal rounding) INSIDE the same atomic merge — the
 * never-overwrite key guards the pair, so a workforce-stamped run never gets
 * an orphan costByNode. Unattributed spend (rollup lane, events without a
 * nodeId) folds into `__other`; the field is written only when at least one
 * event attributed spend to a real node.
 *
 * Returns the run's total computed usd (0 when none) so the ADR 0482 §2
 * spend-day fold at the same terminal seam consumes the SAME figure without
 * a second event scan.
 *
 * ADR 1226 D4 (P1) — the stamp is the run's OWN spend. On a fork, a
 * `provider.usage` event the fork copied or replayed from its source
 * (`isInheritedSpend`) folds into `costInheritedUsd`, never `costUsd`,
 * `costTokens`, `costByNode` or `costByModel`, and the return (the budget
 * counter's input) is the own figure, so a fork no longer charges the daily
 * budget for its parent's spend. A fork that only inherited is stamped
 * `costUsd: 0` so the never-overwrite key still guards it. The fold pages the
 * whole log (it used to stop at 5,000 events and under-stamp a longer run),
 * writes `costStampV: 2` and a per-model split `costByModel`. Stamps written
 * before this (no `costStampV`) are never rewritten.
 */
export const COST_BY_NODE_TOP_N = 8;
/** ADR 1226 D4 — the stamp rule this fold writes (`costStampV`). A stamp
 *  without the key is version 1: on a fork it may include inherited spend. */
export const COST_STAMP_VERSION = 2;
/** ADR 1226 D4 — the fold pages the run's whole log, this many events a read. */
export const COST_FOLD_PAGE_SIZE = 1000;
export const COST_BY_MODEL_TOP_N = 8;

export interface ModelCost { usd: number; in: number; out: number }

/** ADR 1226 D4 — `{ "<provider>/<model>": { usd, in, out } }`, top 8 by spend
 *  plus `__other` (the remainder, the in-process rollup lane, and events that
 *  name no provider and model), usd rounded to 6 decimals. Null when no event
 *  named a model (never a lone `__other`, as `aggregateCostByNode`). */
export function aggregateCostByModel(perModel: ReadonlyMap<string, ModelCost>, unattributed: ModelCost): Record<string, ModelCost> | null {
  if (perModel.size === 0) return null;
  const round6 = (n: number): number => Number(n.toFixed(6));
  const sorted = [...perModel.entries()].sort((a, b) => b[1].usd - a[1].usd);
  const other: ModelCost = { ...unattributed };
  for (const [, v] of sorted.slice(COST_BY_MODEL_TOP_N)) { other.usd += v.usd; other.in += v.in; other.out += v.out; }
  const out: Record<string, ModelCost> = {};
  for (const [key, v] of sorted.slice(0, COST_BY_MODEL_TOP_N)) out[key] = { usd: round6(v.usd), in: v.in, out: v.out };
  if (round6(other.usd) > 0 || other.in > 0 || other.out > 0) out.__other = { usd: round6(other.usd), in: other.in, out: other.out };
  return out;
}

/** The fork provenance the fold reads off the run row. */
export interface CostForkProvenance { parentRunId?: string; parentSeq?: number; forkMode?: 'replay' | 'branch' }

/** ADR 1226 D4 — is this event's spend copied or replayed from the fork's
 *  source, rather than the run's own? A run with no fork provenance owns all of
 *  it. A `replay` fork owns no `provider.usage` event: its prefix is copied and
 *  its tail serves the source's recorded calls again, re-emitting their payloads
 *  verbatim (RFC 0041 §C). A `branch` fork's copy is the events BELOW
 *  `parentSeq`: the `:fork` copy loop appends the source's first `fromSeq`
 *  events into the empty log before anything else, so they take sequences
 *  `0 … fromSeq-1`, and the row records `parentSeq = fromSeq` (pinned against
 *  the real route by test/adr1226-p1-fork-run-cost.test.ts). The event AT
 *  `parentSeq` is the fork's own first event, so the test is strict `<`. */
export function isInheritedSpend(run: CostForkProvenance | null | undefined, sequence: number | undefined): boolean {
  if (!run || typeof run.parentRunId !== 'string' || run.parentRunId.length === 0 || !run.forkMode) return false;
  if (run.forkMode === 'replay') return true;
  return typeof run.parentSeq === 'number' && typeof sequence === 'number' && sequence < run.parentSeq;
}

/**
 * ADR 1235 D2 (RCOST-2) — a fork whose cost stamp predates ADR 1226 D4 (no
 * `costStampV`). Its `costUsd` includes the parent's spend, and the
 * never-overwrite rule forbids re-folding it, so readers that SUM spend skip
 * it and report how many they skipped (ADR 0482: under-count rather than
 * double-count). A plain v1 stamp is unaffected: it never held anyone else's
 * spend. A budget bound (goals) keeps counting it: there, over-counting is the
 * safe side.
 */
export function isV1ForkStamp(run: CostForkProvenance & { metadata?: unknown }): boolean {
  if (typeof run.parentRunId !== 'string' || run.parentRunId.length === 0 || !run.forkMode) return false;
  const m = (typeof run.metadata === 'object' && run.metadata !== null ? run.metadata : {}) as Record<string, unknown>;
  return typeof m.costUsd === 'number' && m.costStampV === undefined;
}

export function aggregateCostByNode(
  perNode: ReadonlyMap<string, number>,
  unattributedUsd: number,
): Record<string, number> | null {
  if (perNode.size === 0) return null;
  const round6 = (n: number): number => Number(n.toFixed(6));
  const sorted = [...perNode.entries()].sort((a, b) => b[1] - a[1]);
  const top = sorted.slice(0, COST_BY_NODE_TOP_N);
  let other = unattributedUsd;
  for (const [, v] of sorted.slice(COST_BY_NODE_TOP_N)) other += v;
  const out: Record<string, number> = {};
  for (const [nodeId, v] of top) {
    const r = round6(v);
    // Review L1 — a top-8 entry that rounds to ≤0 folds into __other instead
    // of vanishing (sum(costByNode) must track costUsd, not drift under it).
    if (r > 0) out[nodeId] = r;
    else other += v;
  }
  const otherR = round6(other);
  if (otherR > 0) out.__other = otherR;
  return Object.keys(out).length > 0 ? out : null;
}

/** ADR 1226 D5 — the run-row fields the `run.cost` rows read. */
export interface RunCostRowSource { tenantId?: string; workflowId?: string; completedAt?: string; updatedAt?: string }

async function offerRunCostRows(
  storage: { appendAnalyticsOutbox?(rows: readonly AnalyticsOutboxRow[]): Promise<{ inserted: number }> },
  runId: string,
  run: (CostForkProvenance & RunCostRowSource) | null | undefined,
  costByModel: Record<string, ModelCost>,
): Promise<void> {
  if (!storage.appendAnalyticsOutbox || !run?.tenantId || !run.workflowId) return;
  // The run row read before the fold may predate the terminal patch: fall back
  // to its last update, then to now. The dedupe key does not depend on it.
  const terminalAt = run.completedAt ?? run.updatedAt ?? new Date().toISOString();
  const rows = runCostOutboxRows({ runId, tenantId: run.tenantId, workflowId: run.workflowId, forkMode: run.forkMode ?? null, terminalAt }, costByModel, COST_STAMP_VERSION);
  if (rows.length === 0) return;
  try {
    await storage.appendAnalyticsOutbox(rows);
  } catch (err) {
    noteAnalyticsOutboxInsertFailed(rows.length, err);
  }
}

/** ADR 1226 D4/D6 — what one pass over a run's `provider.usage` events adds up
 *  to: own spend (per node and per model) and inherited spend. The stamp and the
 *  daily reconcile both call this, so they cannot fold differently. `usageEvents`
 *  counts every `provider.usage` event seen, own or inherited. */
export interface RunUsageFold {
  usd: number; inheritedUsd: number; tokensIn: number; tokensOut: number; sawTokens: boolean;
  perNode: Map<string, number>; unattributedUsd: number;
  perModel: Map<string, ModelCost>; unattributedModel: ModelCost;
  usageEvents: number;
}

export async function foldRunUsageEvents(
  storage: { listEvents(runId: string, opts?: { fromSeq?: number; limit?: number }): Promise<readonly { type: string; sequence?: number; nodeId?: string; payload?: unknown }[]> },
  runId: string,
  fork: CostForkProvenance | null | undefined,
): Promise<RunUsageFold> {
  let usd = 0;
  let inheritedUsd = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let sawTokens = false;
  let usageEvents = 0;
  // ADR 0482 §1 — per-node attribution rides the same single event scan.
  const perNode = new Map<string, number>();
  let unattributedUsd = 0;
  // ADR 1226 D4 — per-model attribution, own spend only.
  const perModel = new Map<string, ModelCost>();
  const unattributedModel: ModelCost = { usd: 0, in: 0, out: 0 };
  // The WHOLE log, a page at a time (ADR 1226 D4: a single 5,000-event read
  // under-stamped a longer run and nothing reported it). The cursor is exclusive.
  let cursor = -1;
  for (;;) {
    const page = await storage.listEvents(runId, { fromSeq: cursor, limit: COST_FOLD_PAGE_SIZE });
    for (const ev of page) {
      if (ev.type !== 'provider.usage') continue;
      usageEvents += 1;
      const p = (ev.payload ?? {}) as { costEstimateUsd?: unknown; inputTokens?: unknown; outputTokens?: unknown; provider?: unknown; model?: unknown };
      const cost = typeof p.costEstimateUsd === 'number' && Number.isFinite(p.costEstimateUsd) ? p.costEstimateUsd : null;
      if (isInheritedSpend(fork, ev.sequence)) {
        if (cost !== null) inheritedUsd += cost;
        continue;
      }
      const inTok = typeof p.inputTokens === 'number' && Number.isFinite(p.inputTokens) ? p.inputTokens : null;
      const outTok = typeof p.outputTokens === 'number' && Number.isFinite(p.outputTokens) ? p.outputTokens : null;
      if (cost !== null) {
        usd += cost;
        if (typeof ev.nodeId === 'string' && ev.nodeId.length > 0) {
          perNode.set(ev.nodeId, (perNode.get(ev.nodeId) ?? 0) + cost);
        } else {
          unattributedUsd += cost;
        }
      }
      if (inTok !== null) { tokensIn += inTok; sawTokens = true; }
      if (outTok !== null) { tokensOut += outTok; sawTokens = true; }
      const bucket = typeof p.provider === 'string' && p.provider.length > 0 && typeof p.model === 'string' && p.model.length > 0
        ? (perModel.get(`${p.provider}/${p.model}`) ?? { usd: 0, in: 0, out: 0 })
        : unattributedModel;
      bucket.usd += cost ?? 0; bucket.in += inTok ?? 0; bucket.out += outTok ?? 0;
      if (bucket !== unattributedModel) perModel.set(`${p.provider as string}/${p.model as string}`, bucket);
    }
    // A short page is the end. So is a page without a numeric sequence to
    // advance the cursor from (a reader that ignores paging) — never loop.
    const last = page.length > 0 ? page[page.length - 1]!.sequence : undefined;
    if (page.length < COST_FOLD_PAGE_SIZE || typeof last !== 'number' || last <= cursor) break;
    cursor = last;
  }
  return { usd, inheritedUsd, tokensIn, tokensOut, sawTokens, perNode, unattributedUsd, perModel, unattributedModel, usageEvents };
}

export async function stampRunCostOnTerminal(
  storage: {
    listEvents(runId: string, opts?: { fromSeq?: number; limit?: number }): Promise<readonly { type: string; sequence?: number; nodeId?: string; payload?: unknown }[]>;
    mergeRunMetadata(runId: string, patch: Record<string, unknown>, opts?: { ifAbsentKey?: string }): Promise<boolean>;
    /** ADR 1226 D4 — the fork provenance (`parentRunId`, `parentSeq`,
     *  `forkMode`) that splits own from inherited spend; D5 also reads the
     *  tenant, the workflow and the terminal time for the `run.cost` rows. */
    getRun(runId: string): Promise<(CostForkProvenance & RunCostRowSource) | null | undefined>;
    /** ADR 1226 D5 — the analytics outbox. Optional: a caller without it
     *  (a test double) stamps exactly as before and offers no rows. */
    appendAnalyticsOutbox?(rows: readonly AnalyticsOutboxRow[]): Promise<{ inserted: number }>;
  },
  runId: string,
): Promise<number> {
  try {
    const fork = await storage.getRun(runId);
    // Durable lane: the run's provider.usage events, the whole log (ADR 1226 D4).
    const f = await foldRunUsageEvents(storage, runId, fork);
    let { usd, tokensIn, tokensOut, sawTokens, unattributedUsd } = f;
    const { inheritedUsd, perNode, perModel, unattributedModel } = f;
    // In-process lane (conformance fixture node — no provider.usage event).
    // It is never copied (keyed by this run's id, in this process), so it is
    // always the run's own.
    const rollup = runCostRollups.get(runId);
    if (rollup) {
      usd += rollup.usd ?? 0;
      unattributedUsd += rollup.usd ?? 0;
      unattributedModel.usd += rollup.usd ?? 0;
      if (rollup.tokens) {
        tokensIn += rollup.tokens.input ?? 0;
        tokensOut += rollup.tokens.output ?? 0;
        unattributedModel.in += rollup.tokens.input ?? 0;
        unattributedModel.out += rollup.tokens.output ?? 0;
        sawTokens = true;
      }
    }
    const inheritedR = Number(inheritedUsd.toFixed(6));
    if (usd <= 0 && !sawTokens && !(inheritedR > 0)) return 0;
    const costByNode = aggregateCostByNode(perNode, unattributedUsd);
    const costByModel = aggregateCostByModel(perModel, unattributedModel);
    const wrote = await storage.mergeRunMetadata(runId, {
      // A fork that only inherited still writes `costUsd: 0`, so the
      // never-overwrite key below guards its stamp like any other.
      ...(usd > 0 ? { costUsd: Number(usd.toFixed(6)) } : inheritedR > 0 ? { costUsd: 0 } : {}),
      ...(sawTokens ? { costTokens: { input: tokensIn, output: tokensOut } } : {}),
      ...(costByNode ? { costByNode } : {}),
      ...(costByModel ? { costByModel } : {}),
      ...(inheritedR > 0 ? { costInheritedUsd: inheritedR } : {}),
      costStampV: COST_STAMP_VERSION,
    }, { ifAbsentKey: 'costUsd' });
    // ADR 1226 D5 — the stamp that wrote offers its per-model rows. Only a
    // write offers (a retried stamp is skipped above, and the dedupe key would
    // drop it anyway). A failure here never touches the stamp or the ticket.
    if (wrote && costByModel && analyticsOutboxEnabled()) await offerRunCostRows(storage, runId, fork, costByModel);
    // ADR 0482 review C1 — the return is the FOLD TICKET: the budget counter
    // consumes only spend this call actually WROTE. A skipped merge (an
    // earlier writer stamped — a raced cancel, a crash-retry re-dispatch, the
    // workforce demo lane) returns 0, so one run can never fold twice. The
    // counter therefore mirrors the WRITTEN stamp exactly (a cancel-time
    // partial figure stays the counted truth — under-counting the post-cancel
    // remainder is the disclosed trade against double-counting).
    // Return the ROUNDED figure (data-grade LOW-2) so the spend counter is a
    // byte-exact projection of Σ costUsd stamps, not a sub-µ$-drifting sum.
    return wrote && usd > 0 ? Number(usd.toFixed(6)) : 0;
  } catch (err) {
    costLog.warn('run_cost_stamp_failed', { runId, error: err instanceof Error ? err.message : String(err) });
    return 0;
  }
}
