/**
 * ADR 1305 D3/D4 (Campaign Studio INT-03, INT-06) — saved budget plans and
 * forecasts, and how a finished forecast did.
 *
 * One store, `campaign-intel:prediction`. A row is immutable once written: the
 * server computes it from the client's own records at save time (a caller never
 * sends a result), so a saved plan is exactly what the planner said then. A
 * campaign's CURRENT plan is `MarketingCampaign.budgetPlanId`, written through
 * `mutateCampaign`.
 *
 * Accuracy is computed on READ, never stored: platforms restate past days, so a
 * late sync corrects it. A day missing from the records is `actual: null` with
 * `reason: 'days_missing'` — never read as a zero day, which would score a good
 * forecast as a miss.
 */
import { randomUUID } from 'node:crypto';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { onCampaignDeleted } from '../../host/campaignLifecycle.js';
import { subjectEraserRowGuard } from '../../host/subjectErasure.js';
import { OpenwopError } from '../../types.js';
import { listRecords, resolveKpiCurrency } from '../campaign-connectors/performanceService.js';
import type { CampaignPerformanceRecord } from '../campaign-connectors/types.js';
import { getCampaign, mutateCampaign } from '../campaign-orchestration/campaignService.js';
import { planBudget, type BudgetGoal, type BudgetPlan } from './budgetPlanner.js';
import { forecastCampaigns, RANGE_MIN_DAYS, type AssumptionCode, type CampaignForecast } from './intelligence.js';

export type PredictionKind = 'budget-plan' | 'forecast';

export interface Prediction {
  key: string; // `${tenantId}::${orgId}::${predictionId}`
  predictionId: string;
  tenantId: string;
  orgId: string;
  campaignId?: string;
  kind: PredictionKind;
  inputs: BudgetGoal | { horizonDays: number };
  result: BudgetPlan | CampaignForecast[];
  assumptions: Array<{ code: AssumptionCode; params?: Record<string, number | string> }>;
  /** The single currency of the records used; null when no record names one. */
  currency: string | null;
  historyFrom: string; historyTo: string; // dates of the records used
  windowStart: string; windowEnd: string; // the period it predicts (inclusive)
  createdBy: string;
  createdAt: string;
}

/** How one forecast line did, once its window has passed. */
export interface ForecastOutcome {
  campaignName: string;
  platform: string;
  projectedConversions: number;
  range?: CampaignForecast['range'];
  /** null until the window has passed, or when a day of it has no record. */
  actual: { spend: number; conversions: number } | null;
  reason?: 'not_finished' | 'days_missing';
  /** Only with a range and an actual. */
  inRange?: boolean;
  /** (actual − projected) / projected, in whole percent; absent when nothing was projected. */
  pctDiff?: number;
}

export type PredictionView = Prediction & { outcomes?: ForecastOutcome[] };

const predictions = new DurableCollection<Prediction>('campaign-intel:prediction', (p) => p.key);
declareCollection('campaign-intel:prediction', { // ADR 1305 D3
  owner: 'campaign-intel',
  description: 'A saved budget plan or forecast of an org, optionally for one campaign: the goal or horizon it was asked for, the result the planner computed then, its assumption codes, currency, the history dates read, the window predicted, and the creating user',
  tenantKey: 'id-prefix', pii: ['createdBy'], erasure: 'eraser', eraser: 'eraseCampaignIntelSubject',
  retention: { kind: 'operational', days: 400 },
  references: [{ field: 'campaignId', target: 'campaign-orchestration:campaign', onDelete: 'cascade' }],
  // ADR 1182 P5 — mirrors `Prediction`; `inputs` and `result` are the planner's own
  // types, written only by the server from its own computation.
  schema: {
    type: 'object',
    required: ['key', 'predictionId', 'tenantId', 'orgId', 'kind', 'inputs', 'result', 'assumptions', 'currency', 'historyFrom', 'historyTo', 'windowStart', 'windowEnd', 'createdBy', 'createdAt'],
    additionalProperties: false,
    properties: {
      key: { type: 'string', minLength: 1 },
      predictionId: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      orgId: { type: 'string', minLength: 1 },
      campaignId: { type: 'string', minLength: 1 },
      kind: { enum: ['budget-plan', 'forecast'] },
      inputs: { type: 'object' },
      result: { type: ['object', 'array'] },
      assumptions: { type: 'array', maxItems: 10, items: { type: 'object', required: ['code'], properties: { code: { enum: ['recent_average', 'no_seasonality', 'budget_unchanged', 'platform_reported_conversions', 'too_little_history', 'fatigue_detected'] }, params: { type: 'object' } }, additionalProperties: false } },
      currency: { type: ['string', 'null'] },
      historyFrom: { type: 'string', minLength: 1 },
      historyTo: { type: 'string', minLength: 1 },
      windowStart: { type: 'string', minLength: 1 },
      windowEnd: { type: 'string', minLength: 1 },
      createdBy: { type: 'string', minLength: 1 },
      createdAt: { type: 'string', minLength: 1 },
    },
  },
});

const prefixOf = (tenantId: string, orgId: string): string => `${tenantId}::${orgId}::`;
/** The most rows one list returns (newest first). */
export const PREDICTION_LIST_MAX = 100;
/** ADR 1305 D4 — the page states a hit rate only from this many finished forecasts. */
export const ACCURACY_MIN_FINISHED = 3;

// A campaign's predictions go with it (the declared cascade).
onCampaignDeleted('campaign-intel-predictions', async ({ tenantId, orgId, campaignId }) => {
  for (const p of await predictions.listByPrefix(prefixOf(tenantId, orgId))) {
    if (p.tenantId === tenantId && p.campaignId === campaignId) await predictions.delete(p.key);
  }
});

const isoDay = (d: Date): string => d.toISOString().slice(0, 10);
const addDays = (day: string, n: number): string => isoDay(new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000));

function historyDates(records: CampaignPerformanceRecord[]): { from: string; to: string } {
  let from = '';
  let to = '';
  for (const r of records) {
    if (!from || r.date < from) from = r.date;
    if (!to || r.date > to) to = r.date;
  }
  return { from, to };
}

/** A typed 400 the routes relay; `reason` is what the page translates. */
const refuse = (reason: 'no_history' | 'currency_mixed', message: string): OpenwopError =>
  new OpenwopError('validation_error', message, 400, { reason });

/**
 * The client's campaign, or a 404. A campaign of another client (or tenant) is
 * the same 404, so an id can never be used to write across clients.
 */
async function campaignOfOrg(tenantId: string, orgId: string, campaignId: string): Promise<void> {
  const c = await getCampaign(tenantId, campaignId);
  if (!c || c.tenantId !== tenantId || c.orgId !== orgId) {
    throw new OpenwopError('not_found', 'No such campaign for this client.', 404, { reason: 'campaign_not_found', campaignId });
  }
}

async function currencyOf(tenantId: string, orgId: string, records: CampaignPerformanceRecord[], campaignId?: string): Promise<string | null> {
  const recordCurrencies = new Set(records.map((r) => r.currency).filter((v): v is string => !!v));
  const { currency, mixed, known } = await resolveKpiCurrency(tenantId, recordCurrencies, orgId, campaignId);
  // ADR 1305 — no conversion: a plan across two currencies would add unlike money.
  if (mixed) throw refuse('currency_mixed', 'This client\'s spend is in more than one currency, so it cannot be planned or forecast as one figure.');
  return known ? currency : null;
}

export interface SaveOptions { campaignId?: string; now: Date }

async function write(row: Prediction): Promise<Prediction> {
  if (!(await predictions.putIfAbsent(row))) throw new OpenwopError('conflict', 'A prediction with this id already exists.', 409);
  return row;
}

/**
 * Save the plan the ONE planner computes now for `goal`, from the client's
 * records. With a campaign, it becomes that campaign's current plan.
 */
export async function saveBudgetPlan(tenantId: string, orgId: string, createdBy: string, goal: BudgetGoal, opts: SaveOptions): Promise<Prediction> {
  if (opts.campaignId) await campaignOfOrg(tenantId, orgId, opts.campaignId);
  const records = await listRecords(tenantId, orgId);
  if (records.length === 0) throw refuse('no_history', 'This client has no performance records to plan from.');
  const currency = await currencyOf(tenantId, orgId, records);
  const plan = planBudget(records, goal);
  if (plan.platforms.length === 0) throw refuse('no_history', 'No platform has conversion history to plan from.');
  const { from, to } = historyDates(records);
  const start = isoDay(opts.now);
  const assumptions: Prediction['assumptions'] = [{ code: 'recent_average' }, { code: 'no_seasonality' }, { code: 'platform_reported_conversions' }];
  if (plan.confidenceDays < RANGE_MIN_DAYS) assumptions.push({ code: 'too_little_history', params: { days: plan.confidenceDays } });
  const predictionId = `pred_${randomUUID()}`;
  const row = await write({
    key: `${prefixOf(tenantId, orgId)}${predictionId}`, predictionId, tenantId, orgId,
    ...(opts.campaignId ? { campaignId: opts.campaignId } : {}),
    kind: 'budget-plan', inputs: goal, result: plan, assumptions, currency,
    historyFrom: from, historyTo: to, windowStart: start, windowEnd: addDays(start, goal.horizonDays - 1),
    createdBy, createdAt: opts.now.toISOString(),
  });
  if (opts.campaignId) {
    const campaignId = opts.campaignId;
    const moved = await mutateCampaign(tenantId, campaignId, (c) => (c.orgId === orgId ? { ...c, budgetPlanId: predictionId } : null));
    if (!moved || moved.after.budgetPlanId !== predictionId) {
      throw new OpenwopError('not_found', 'No such campaign for this client.', 404, { reason: 'campaign_not_found', campaignId });
    }
  }
  return row;
}

/** Save the forecast computed now over `horizonDays`, for the client or one campaign. */
export async function saveForecast(tenantId: string, orgId: string, createdBy: string, horizonDays: number, opts: SaveOptions): Promise<Prediction> {
  if (opts.campaignId) await campaignOfOrg(tenantId, orgId, opts.campaignId);
  const records = await listRecords(tenantId, orgId, opts.campaignId);
  if (records.length === 0) throw refuse('no_history', 'There are no performance records to forecast from.');
  const currency = await currencyOf(tenantId, orgId, records, opts.campaignId);
  const forecasts = forecastCampaigns(records, { horizonDays });
  const codes = new Set<AssumptionCode>(forecasts.flatMap((f) => f.assumptions));
  const { from, to } = historyDates(records);
  const start = isoDay(opts.now);
  const predictionId = `pred_${randomUUID()}`;
  return write({
    key: `${prefixOf(tenantId, orgId)}${predictionId}`, predictionId, tenantId, orgId,
    ...(opts.campaignId ? { campaignId: opts.campaignId } : {}),
    kind: 'forecast', inputs: { horizonDays }, result: forecasts,
    assumptions: [...codes].sort().map((code) => ({ code })), currency,
    historyFrom: from, historyTo: to, windowStart: start, windowEnd: addDays(start, horizonDays - 1),
    createdBy, createdAt: opts.now.toISOString(),
  });
}

/**
 * ADR 1305 D4 — how each line of a saved forecast did. Read fresh from the
 * records each time. Every day of the window must have a record for that line;
 * otherwise `actual` is null with `days_missing`.
 */
export function forecastOutcomes(p: Prediction, records: CampaignPerformanceRecord[], now: Date): ForecastOutcome[] {
  if (p.kind !== 'forecast') return [];
  const finished = isoDay(now) > p.windowEnd;
  const windowDays = Math.round((Date.parse(`${p.windowEnd}T00:00:00Z`) - Date.parse(`${p.windowStart}T00:00:00Z`)) / 86_400_000) + 1;
  return (p.result as CampaignForecast[]).map((f) => {
    const base = { campaignName: f.campaignName, platform: f.platform, projectedConversions: f.projection.projectedConversions, ...(f.range ? { range: f.range } : {}) };
    if (!finished) return { ...base, actual: null, reason: 'not_finished' as const };
    const days = new Set<string>();
    let spend = 0;
    let conversions = 0;
    for (const r of records) {
      if (r.platform !== f.platform || r.campaignName !== f.campaignName || r.date < p.windowStart || r.date > p.windowEnd) continue;
      if (p.campaignId !== undefined && r.campaignId !== p.campaignId) continue;
      days.add(r.date);
      spend += r.spend;
      conversions += r.conversions ?? 0;
    }
    if (days.size < windowDays) return { ...base, actual: null, reason: 'days_missing' as const };
    const actual = { spend: Math.round(spend * 100) / 100, conversions: Math.round(conversions * 100) / 100 };
    return {
      ...base, actual,
      ...(f.range ? { inRange: actual.conversions >= f.range.conversions.low && actual.conversions <= f.range.conversions.high } : {}),
      ...(f.projection.projectedConversions > 0 ? { pctDiff: Math.round(((actual.conversions - f.projection.projectedConversions) / f.projection.projectedConversions) * 100) } : {}),
    };
  });
}

export interface PredictionList {
  predictions: PredictionView[];
  /** The campaign's current plan, when a campaign was named. */
  currentPlanId?: string;
  /** "The last N forecasts: M were inside the range" — only from ACCURACY_MIN_FINISHED finished lines with a range. */
  accuracy?: { finished: number; inside: number };
}

/** The client's saved plans and forecasts, newest first, with outcomes computed now. */
export async function listPredictions(
  tenantId: string, orgId: string,
  opts: { campaignId?: string; kind?: PredictionKind; now: Date },
): Promise<PredictionList> {
  const rows = (await predictions.listByPrefix(prefixOf(tenantId, orgId)))
    .filter((p) => p.tenantId === tenantId && p.orgId === orgId
      && (opts.campaignId === undefined || p.campaignId === opts.campaignId)
      && (opts.kind === undefined || p.kind === opts.kind))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.predictionId.localeCompare(a.predictionId))
    .slice(0, PREDICTION_LIST_MAX);
  const records = rows.some((p) => p.kind === 'forecast') ? await listRecords(tenantId, orgId) : [];
  const views: PredictionView[] = rows.map((p) => (p.kind === 'forecast' ? { ...p, outcomes: forecastOutcomes(p, records, opts.now) } : p));
  let finished = 0;
  let inside = 0;
  for (const v of views) for (const o of v.outcomes ?? []) if (o.inRange !== undefined) { finished += 1; if (o.inRange) inside += 1; }
  let currentPlanId: string | undefined;
  if (opts.campaignId) {
    const c = await getCampaign(tenantId, opts.campaignId);
    if (c && c.tenantId === tenantId && c.orgId === orgId && c.budgetPlanId) currentPlanId = c.budgetPlanId;
  }
  return { predictions: views, ...(currentPlanId ? { currentPlanId } : {}), ...(finished >= ACCURACY_MIN_FINISHED ? { accuracy: { finished, inside } } : {}) };
}

// ── Erasure and export (ADR 1305; the package's existing eraser and exporter) ──

/** The predictions a person created (read half of `erasePredictionCreators`). */
export async function predictionsCreatedBy(tenantId: string, forms: ReadonlySet<string>): Promise<Array<Record<string, unknown>>> {
  return (await predictions.listByPrefix(`${tenantId}::`))
    .filter((p) => p.tenantId === tenantId && forms.has(p.createdBy))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.predictionId.localeCompare(b.predictionId))
    .map((p) => ({ predictionId: p.predictionId, orgId: p.orgId, ...(p.campaignId ? { campaignId: p.campaignId } : {}), kind: p.kind, createdAt: p.createdAt, createdBy: p.createdBy }));
}

/** Tombstone the creator; the prediction is the client's record and is kept. */
export async function erasePredictionCreators(tenantId: string, forms: ReadonlySet<string>, tombstone: string): Promise<number> {
  const guard = subjectEraserRowGuard('erasePredictionCreators');
  let touched = 0;
  for (const p of await predictions.listByPrefix(`${tenantId}::`)) {
    await guard.row(async () => {
      if (p.tenantId !== tenantId || !forms.has(p.createdBy)) return;
      let done = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        const current = await predictions.get(p.key);
        if (!current || !forms.has(current.createdBy)) { done = true; break; }
        if (await predictions.compareAndSwap(current, { ...current, createdBy: tombstone })) { touched += 1; done = true; break; }
      }
      if (!done) throw new OpenwopError('conflict', 'Prediction creator erasure lost concurrent updates; retry.', 409);
    }, p.predictionId);
  }
  guard.done();
  return touched;
}

/** ADR 1227 P5 (PRV-7) — the saved budget plans and forecasts. Keys begin with `${tenantId}::` and each row's
 *  tenant is re-checked. Read only. */
export async function exportPredictions(tenantId: string): Promise<Prediction[]> {
  if (!tenantId) return [];
  return (await predictions.listByPrefix(`${tenantId}::`)).filter((r) => r.tenantId === tenantId);
}
