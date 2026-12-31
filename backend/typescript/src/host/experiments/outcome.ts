/**
 * ADR 0949 D14 (EXP-20) — every ended Decide test keeps its outcome on its own row,
 * so a loss or an unclear result is found later as easily as a win.
 *
 * Nothing here makes a call of its own: `decideVerdict` stays the only judge, and
 * this maps its verdict to a stored word. The figures are aggregates (no visitor key).
 *
 *   - Conversions arrive late, so the outcome is refreshed until
 *     `OUTCOME_SETTLE_DAYS` after the stop, then marked `final` and never rewritten.
 *   - A later look that can no longer judge (the events were purged, or the test was
 *     abandoned) never replaces a call already on record: abandoning a test after
 *     seeing that it lost does not hide the loss. A look that finds no visitors at all
 *     keeps the call too, but stays open to later ones: the source may be back tomorrow.
 *   - A test that entered a promotion was judged BEFORE its traffic was moved to the
 *     winner. Judging it again would read the moved traffic as a broken split, so its
 *     outcome comes from the promotion's own gate record.
 */
import { planIsIntact, type DecideResult } from './decide.js';
import { cellsHash } from './gates.js';
import { observeExperiment, verdictFromCells } from './observe.js';
import { getExperimentRow, mutateExperimentRow } from './store.js';
import type { Experiment, ExperimentOutcome } from './types.js';

const DAY_MS = 86_400_000;
/** A conversion counts for this long after a visitor's first exposure. A test pins it
 *  to the CMS surface's `CONVERSION_WINDOW_DAYS` (the engine imports no feature). */
export const OUTCOME_SETTLE_DAYS = 30;
/** An outcome that is not final is worked out again at most this often: each look
 *  re-reads the test's events, so an hourly one would repeat that 24 times a day. */
const REFRESH_MS = DAY_MS;

const ENDED: ReadonlySet<Experiment['status']> = new Set(['stopped', 'concluded', 'promoted', 'rolled_back', 'abandoned']);

/** An ended, launched Decide test with a plan: the only kind that has a verdict to keep.
 *  A finished promotion counts as ended although the row stays `running` for its holdout. */
export function keepsOutcome(e: Experiment): boolean {
  return e.mode === 'decide' && e.legacy !== true && !!e.plan && !!e.startedAt && (ENDED.has(e.status) || !!e.promotion?.finalizedAt);
}

/** Should the hourly pass work this test's outcome out now? */
export function outcomeDue(e: Experiment, nowMs: number): boolean {
  if (!keepsOutcome(e) || e.outcome?.final) return false;
  return !e.outcome || nowMs - Date.parse(e.outcome.at) >= REFRESH_MS;
}

const finite = (r: [number, number] | undefined): r is [number, number] => !!r && Number.isFinite(r[0]) && Number.isFinite(r[1]);

/** The verdict as a stored word. Pure. */
export function outcomeFromVerdict(controlKey: string, decided: Pick<DecideResult, 'verdict' | 'arms' | 'gates'>): Pick<ExperimentOutcome, 'kind' | 'arm' | 'metric' | 'reason' | 'delta' | 'range'> {
  const v = decided.verdict;
  const figures = (key: string | undefined): Pick<ExperimentOutcome, 'arm' | 'delta' | 'range'> => {
    const a = decided.arms.find((x) => x.key === key);
    if (!a) return {};
    return { arm: a.key, ...(a.delta !== undefined && Number.isFinite(a.delta) ? { delta: a.delta } : {}), ...(finite(a.confidenceSequence) ? { range: a.confidenceSequence } : {}) };
  };
  // The variant that came closest to beating the original (the only one, in an A/B).
  const best = decided.arms.filter((a) => a.key !== controlKey && a.delta !== undefined).sort((a, b) => b.delta! - a.delta!)[0]?.key;
  switch (v.kind) {
    case 'winner': return v.arm === controlKey ? { kind: 'lost', ...figures(best) } : { kind: 'won', ...figures(v.arm) };
    // A protected metric got worse beyond its margin: a called difference for the original.
    case 'guardrail_breach': return { kind: 'lost', ...figures(v.arm), ...(v.metric ? { metric: v.metric } : {}) };
    case 'srm_halt': return { kind: 'invalid' };
    case 'no_difference':
    case 'inconclusive_at_max': return { kind: 'no_clear_difference', ...figures(best) };
    default:
      // Enough days and visitors for the plan, and still no call: unclear, not short of data.
      return decided.gates.met
        ? { kind: 'no_clear_difference', ...figures(best) }
        : { kind: 'not_enough_data', ...(v.reason ? { reason: v.reason } : {}) };
  }
}

/** Which outcome stays when a test is judged again. Pure. */
export function settleOutcome(previous: ExperimentOutcome | undefined, fresh: ExperimentOutcome): ExperimentOutcome {
  if (previous?.final) return previous;
  // Nobody left to count: a source whose rows are gone, or one failed read. `at` moves on,
  // so the next look is a day away; the call settles only when the window has passed.
  if (previous && fresh.reason === 'no_units' && previous.reason !== 'no_units') return { ...previous, at: fresh.at, final: fresh.final };
  const cannotJudge = fresh.reason === 'coverage' || fresh.reason === 'abandoned';
  if (previous && cannotJudge && previous.reason !== fresh.reason) return { ...previous, final: true };
  return fresh;
}

/** Work out and store the outcome. Null when the test has none to keep. Idempotent:
 *  a final outcome is returned as it is, without reading an event. */
export async function recordOutcome(tenantId: string, orgId: string, experimentId: string, now: string): Promise<Experiment | null> {
  const exp = await getExperimentRow(tenantId, orgId, experimentId);
  if (!exp || !keepsOutcome(exp)) return null;
  if (exp.outcome?.final) return exp;
  const planIntact = planIsIntact(exp.plan!, exp.arms);
  let fresh: ExperimentOutcome;
  if (exp.promotion) {
    fresh = { kind: 'won', arm: exp.promotion.winner, cellsHash: exp.promotionGate?.cellsHash ?? null, planIntact, at: now, final: true };
  } else {
    const { cells, coverage } = await observeExperiment(exp, now);
    const settled = Date.parse(now) - Date.parse(exp.stoppedAt ?? exp.updatedAt) >= OUTCOME_SETTLE_DAYS * DAY_MS;
    fresh = { ...outcomeFromVerdict(exp.arms[0]!.key, verdictFromCells(exp, cells, coverage, now)), cellsHash: cellsHash(cells), planIntact, at: now, final: settled };
  }
  return mutateExperimentRow(tenantId, orgId, experimentId, (row) => {
    const next = settleOutcome(row.outcome, fresh);
    return next === row.outcome ? null : { ...row, outcome: next };
  });
}
