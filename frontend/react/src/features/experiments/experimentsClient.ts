/**
 * Experiments feature client (ADR 0949 P2b). Wraps
 * /host/openwop-app/experiments/orgs/:orgId/*. 404s when the toggle is off.
 * The target pickers read pages and funnels through those features' own
 * clients (one page model, one funnel model).
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';
import type { GateReport } from './GateChecklist.js';

const base = (orgId: string): string => `${config.baseUrl}/host/openwop-app/experiments/orgs/${encodeURIComponent(orgId)}`;
const jsonHeaders = (): Record<string, string> => authedHeaders({ 'content-type': 'application/json' });

/** A refused request: the server's message and its typed reason (`plan_locked`, …). */
export class ExperimentsRequestError extends Error {
  constructor(
    message: string, readonly status: number, readonly reason?: string,
    /** `unsupported_metric`: the guardrail metrics this page or step cannot count. */
    readonly metrics: readonly string[] = [],
  ) { super(message); }
}

async function parse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let message = '';
    let reason: string | undefined;
    let metrics: string[] = [];
    try {
      const body = (await res.json()) as { message?: string; details?: { reason?: string; metrics?: unknown } };
      message = body?.message ?? '';
      reason = body?.details?.reason;
      if (Array.isArray(body?.details?.metrics)) metrics = body.details.metrics.filter((m): m is string => typeof m === 'string');
    } catch { /* not JSON */ }
    throw new ExperimentsRequestError(message || `Request failed (${res.status})`, res.status, reason, metrics);
  }
  return (await res.json()) as T;
}

export type SurfaceKind = 'cms.page' | 'funnel.step';
export type ExperimentStatus = 'proposed' | 'draft' | 'running' | 'stopped' | 'concluded' | 'promoting' | 'promoted' | 'rolled_back' | 'abandoned';
export interface Arm { key: string; ref: string | null; weight: number }
/** A second metric that must not get worse (at most 5 per plan). Mirrors the server's `PreRegistration['guardrails']`. */
export interface PlanGuardrail { metric: { kind: string; name: string }; direction: 'up_is_bad' | 'down_is_bad'; niMargin: number }
export interface PlanInput {
  primaryMetric: { kind: 'conversion'; name: string };
  guardrails: PlanGuardrail[];
  baselineRate: number; mde: number; alpha: number; power: number; fdrQ: number;
  minDays: number; maxDays: number;
}
export interface LockedPlan extends PlanInput { minSamplePerArm: number; lockedAt: string; planHash: string }
/** EXP-01 — why the test is run. The server requires evidence, change and audience (and the hypothesis) before a plan locks. */
export interface ExperimentRationale { evidence: string; change: string; audience: string; expectedEffect?: string }
/** ADR 0949 D14 (EXP-20) — how an ended Decide test came out, as the server stored it. */
export interface ExperimentOutcome {
  kind: 'won' | 'lost' | 'no_clear_difference' | 'invalid' | 'not_enough_data';
  arm?: string; metric?: string; reason?: string;
  delta?: number; range?: [number, number];
  planIntact: boolean; at: string;
  /** False while late conversions can still change it. */
  final: boolean;
}
export interface Experiment {
  experimentId: string; orgId: string; name: string; hypothesis: string;
  rationale?: ExperimentRationale;
  surface: { kind: string; ref: string };
  arms: Arm[];
  mode: 'decide' | 'optimize';
  status: ExperimentStatus;
  plan?: LockedPlan;
  planDraft?: PlanInput;
  /** ADR 0949 P4 — an Optimize experiment's config. */
  optimize?: OptimizeConfig;
  stickinessCapped?: boolean;
  epochs: Array<{ epoch: number; weights: Record<string, number>; at: string; reason: string }>;
  /** EXP-09 — set when the split watch stopped this test because its traffic
   *  split no longer matched the plan, with the visitor counts it saw. */
  autoStop?: { reason: 'sample_ratio_mismatch'; at: string; chiSquare: number; pValue: number; units: Record<string, number> };
  /** EXP-09 — the split was found broken, the client chose notice only, so the test runs on. */
  splitNotice?: { reason: 'sample_ratio_mismatch'; at: string; chiSquare: number; pValue: number; units: Record<string, number> };
  outcome?: ExperimentOutcome;
  /** There is an outcome, but this person has no Analytics, where page results come from. */
  outcomeHidden?: true;
  /** ADR 1377 — rolled back, but the page has a draft with other changes (`pageId`), so it still shows the version that lost; or (`changed`) the page itself was changed since. */
  promotion?: { rollbackHeld?: { at: string; pageId: string; changed?: boolean } };
  /** A pre-engine CMS page or funnel step test: read-only here. */
  legacy?: true;
  createdAt: string; updatedAt: string; startedAt?: string; stoppedAt?: string;
}

export interface OptimizeConfig { rewardMetric: { kind: 'conversion'; name: string }; floorPct: number; epochMinutes: number }

/** ADR 0949 P4 — an Optimize result is a MODEL ESTIMATE, never a verdict. */
export interface OptimizeResults {
  experimentId: string; status: ExperimentStatus; mode: 'optimize';
  epoch: number; weights: Record<string, number>;
  arms: Array<{ key: string; units: number; conversions: number; rate: number; probabilityBest: number; expectedLoss: number }>;
  floorPct: number; stickinessCapped: boolean;
  coverage: { status: 'complete' | 'partial'; retainedSince: string | null };
  computedAt: string;
}

export type VerdictKind = 'insufficient_data' | 'running' | 'srm_halt' | 'winner' | 'no_difference' | 'guardrail_breach' | 'inconclusive_at_max';
export interface Verdict { kind: VerdictKind; arm?: string; metric?: string; reason?: 'no_plan' | 'not_launched' | 'abandoned' | 'no_units' | 'coverage' | 'min_days' | 'min_sample' }
export interface ArmInference { key: string; units: number; conversions: number; rate: number; delta?: number; confidenceSequence?: [number, number]; pValue?: number; qValue?: number }
export interface DecideResults {
  experimentId: string; status: ExperimentStatus; mode: 'decide'; planHash: string | null;
  /** EXP-06 — `changed`: the stored plan or split no longer matches the fingerprint
   *  taken at lock. Absent from an older backend. */
  planIntegrity?: 'intact' | 'changed' | 'unlocked';
  verdict: Verdict;
  arms: ArmInference[];
  srm: { chiSquare: number; pValue: number; mismatch: boolean; alpha: number } | null;
  gates: { minDays: number; daysElapsed: number; minSamplePerArm: number; smallestArm: number; met: boolean };
  coverage: { status: 'complete' | 'partial'; retainedSince: string | null };
  computedAt: string;
}

/** RTE-07 — whether this client is serving the default version of every public
 *  page and funnel (its tests and tag rules switched off), and when that changed. */
/** EXP-09 — what the hourly split watch does for this client. */
export type SplitWatchMode = 'stop' | 'notify';
export interface SplitWatch { mode: SplitWatchMode; changedAt?: string }
const splitWatchOf = (v: { splitWatch?: SplitWatch }): SplitWatch => {
  const w = v.splitWatch;
  if (!w || (w.mode !== 'stop' && w.mode !== 'notify')) throw new Error('split watch: unreadable answer');
  return w;
};
export async function getSplitWatch(orgId: string): Promise<SplitWatch> {
  const res = await fetch(`${base(orgId)}/split-watch`, { headers: authedHeaders(), ...fetchOpts() });
  return splitWatchOf(await parse<{ splitWatch?: SplitWatch }>(res));
}
export async function setSplitWatch(orgId: string, mode: SplitWatchMode): Promise<SplitWatch> {
  const res = await fetch(`${base(orgId)}/split-watch`, { method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ mode }), ...fetchOpts() });
  return splitWatchOf(await parse<{ splitWatch?: SplitWatch }>(res));
}

export interface ServeDefaults { on: boolean; changedAt?: string }

export async function getServeDefaults(orgId: string): Promise<ServeDefaults> {
  const res = await fetch(`${base(orgId)}/serve-defaults`, { headers: authedHeaders(), ...fetchOpts() });
  return (await parse<{ serveDefaults: ServeDefaults }>(res)).serveDefaults;
}

export async function setServeDefaults(orgId: string, on: boolean): Promise<ServeDefaults> {
  const res = await fetch(`${base(orgId)}/serve-defaults`, { method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ on }), ...fetchOpts() });
  return (await parse<{ serveDefaults: ServeDefaults }>(res)).serveDefaults;
}

export async function listExperiments(orgId: string): Promise<Experiment[]> {
  const res = await fetch(`${base(orgId)}/experiments`, { headers: authedHeaders(), ...fetchOpts() });
  return (await parse<{ experiments: Experiment[] }>(res)).experiments;
}

export async function getExperiment(orgId: string, experimentId: string): Promise<Experiment> {
  const res = await fetch(`${base(orgId)}/experiments/${encodeURIComponent(experimentId)}`, { headers: authedHeaders(), ...fetchOpts() });
  return (await parse<{ experiment: Experiment }>(res)).experiment;
}

export async function createExperiment(orgId: string, body: { name: string; hypothesis?: string; rationale?: ExperimentRationale; surface: { kind: SurfaceKind; ref: string }; arms: Arm[]; mode?: 'decide' | 'optimize'; optimize?: OptimizeConfig }): Promise<Experiment> {
  const res = await fetch(`${base(orgId)}/experiments`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body), ...fetchOpts() });
  return (await parse<{ experiment: Experiment }>(res)).experiment;
}

export async function updateExperiment(orgId: string, experimentId: string, patch: { name?: string; hypothesis?: string; rationale?: ExperimentRationale; arms?: Arm[]; plan?: PlanInput; optimize?: OptimizeConfig }): Promise<Experiment> {
  const res = await fetch(`${base(orgId)}/experiments/${encodeURIComponent(experimentId)}`, { method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify(patch), ...fetchOpts() });
  return (await parse<{ experiment: Experiment }>(res)).experiment;
}

export async function deleteExperiment(orgId: string, experimentId: string): Promise<void> {
  const res = await fetch(`${base(orgId)}/experiments/${encodeURIComponent(experimentId)}`, { method: 'DELETE', headers: authedHeaders(), ...fetchOpts() });
  await parse<{ ok: true }>(res);
}

export async function lockPlan(orgId: string, experimentId: string, plan?: PlanInput): Promise<Experiment> {
  const res = await fetch(`${base(orgId)}/experiments/${encodeURIComponent(experimentId)}/lock`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(plan ? { plan } : {}), ...fetchOpts() });
  return (await parse<{ experiment: Experiment }>(res)).experiment;
}

export async function transition(orgId: string, experimentId: string, verb: 'launch' | 'stop' | 'abandon' | 'dismiss-rollback-note'): Promise<Experiment> {
  const res = await fetch(`${base(orgId)}/experiments/${encodeURIComponent(experimentId)}/${verb}`, { method: 'POST', headers: jsonHeaders(), body: '{}', ...fetchOpts() });
  return (await parse<{ experiment: Experiment }>(res)).experiment;
}

export async function getResults(orgId: string, experimentId: string): Promise<DecideResults | OptimizeResults> {
  const res = await fetch(`${base(orgId)}/experiments/${encodeURIComponent(experimentId)}/results`, { headers: authedHeaders(), ...fetchOpts() });
  return parse<DecideResults | OptimizeResults>(res);
}

/** ADR 0949 P4 — reallocate an Optimize experiment now. `too_soon` is an answer. */
export async function reallocate(orgId: string, experimentId: string): Promise<{ outcome: 'appended' | 'existing' | 'too_soon'; epoch: number }> {
  const res = await fetch(`${base(orgId)}/experiments/${encodeURIComponent(experimentId)}/epoch`, { method: 'POST', headers: jsonHeaders(), body: '{}', ...fetchOpts() });
  return parse<{ outcome: 'appended' | 'existing' | 'too_soon'; epoch: number }>(res);
}

/** ADR 0950 P0 — the promotion gate checklist (read-only). */
export async function getGates(orgId: string, experimentId: string): Promise<GateReport> {
  const res = await fetch(`${base(orgId)}/experiments/${encodeURIComponent(experimentId)}/gates`, { headers: authedHeaders(), ...fetchOpts() });
  return parse<GateReport>(res);
}

/** EXP-15 — how long a planned test would take at a stated number of daily visitors. */
export interface Feasibility {
  needed: number; dailyUnits: number; days: number;
  verdict: 'feasible' | 'slow' | 'not_feasible';
  advice: 'run' | 'simplify' | 'research';
}
export async function feasibilityEstimate(orgId: string, q: { baselineRate: number; mde: number; alpha: number; power: number; fdrQ: number; arms: number; dailyUnits: number }): Promise<Feasibility | null> {
  const params = new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)]));
  const res = await fetch(`${base(orgId)}/power?${params.toString()}`, { headers: authedHeaders(), ...fetchOpts() });
  // An older host answers with the sample alone: no estimate, not an error.
  return (await parse<{ samplePerArm: number; feasibility?: Feasibility }>(res)).feasibility ?? null;
}

/** Campaign Studio EXP-05 — the experiment's page, as measured: new visitors a day over
 *  the last whole days (each visitor once). `unsupported` for a target that keeps no
 *  traffic of its own. */
export type MeasuredTraffic =
  | { available: true; units: number; days: number; dailyUnits: number; since: string; until: string }
  | { available: false; reason: 'unsupported' | 'no_visitors' };
export async function measuredTraffic(orgId: string, experimentId: string): Promise<MeasuredTraffic> {
  const res = await fetch(`${base(orgId)}/experiments/${encodeURIComponent(experimentId)}/traffic`, { headers: authedHeaders(), ...fetchOpts() });
  return (await parse<{ traffic: MeasuredTraffic }>(res)).traffic;
}

export async function powerCalc(orgId: string, q: { baselineRate: number; mde: number; alpha: number; power: number; fdrQ: number; arms: number }): Promise<number> {
  const params = new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)]));
  const res = await fetch(`${base(orgId)}/power?${params.toString()}`, { headers: authedHeaders(), ...fetchOpts() });
  return (await parse<{ samplePerArm: number }>(res)).samplePerArm;
}
