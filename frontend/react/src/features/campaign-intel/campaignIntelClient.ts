/**
 * Campaign Intelligence API client (ADR 0160). Budget recommendations + forecast
 * under /host/openwop-app/campaign-intel/*.
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';

export interface BudgetReallocation { platform: string; currentSpend: number; suggestedSpend: number; changeAmount: number; changePercent: number; roas: number; reason: string }
export interface BudgetRecommendation {
  totalSpend: number; reallocations: BudgetReallocation[]; projectedRoasGain: number;
  /** R2 CI-SP-3 — structured note (localized client-side; `note` is the
   *  older-backend prose fallback, which no longer mints a `$`). */
  noteCode?: 'concentrated' | 'shift' | 'not_enough_platforms';
  noteParams?: { shift: number; from: string; to: string };
  note: string;
}
export interface CampaignForecast {
  campaignName: string; platform: string;
  creativeFatigue: { detected: boolean; firstHalfCtr: number; secondHalfCtr: number; dropPercent: number };
  projection: { days: number; projectedSpend: number; projectedConversions: number };
  /** ADR 1305 D4 — 10th to 90th percentile of the campaign's own rolling 7-day
   *  averages × the horizon. Absent with too little history, and from an older backend. */
  range?: { spend: { low: number; high: number }; conversions: { low: number; high: number } };
  historyDays?: number;
  assumptions?: AssumptionCode[];
}
/** ADR 1305 D4 — the closed list the UI translates (`assumption_<code>`). */
export type AssumptionCode = 'recent_average' | 'no_seasonality' | 'budget_unchanged' | 'platform_reported_conversions' | 'too_little_history' | 'fatigue_detected';
/** `tenantId` comes with every org from `/orgs`; a root has orgId === tenantId. */
export interface OrgRef { orgId: string; name: string; tenantId?: string }

export class FeatureDisabledError extends Error {}

/** A refused request, with the server's status and typed `details`, so a screen can
 *  tell "you may not" (403) from "someone else changed it" (409) without reading prose. */
export class CampaignIntelError extends Error {
  constructor(message: string, readonly status: number, readonly reason?: string | undefined, readonly field?: string | undefined, readonly details?: Record<string, unknown> | undefined) { super(message); }
}

const base = `${config.baseUrl}/host/openwop-app/campaign-intel`;

async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) {
    let detail = '';
    let reason: string | undefined;
    let field: string | undefined;
    let details: Record<string, unknown> | undefined;
    try {
      const body = (await res.json()) as { message?: string; details?: { reason?: string; field?: string } & Record<string, unknown> } | null;
      detail = body?.message ?? '';
      reason = body?.details?.reason;
      field = body?.details?.field;
      details = body?.details ?? undefined;
    } catch { /* non-JSON */ }
    if (res.status === 404 && /not enabled/i.test(detail)) throw new FeatureDisabledError(detail);
    throw new CampaignIntelError(detail || `${ctx} returned ${res.status}`, res.status, reason, field, details);
  }
  return (await res.json()) as T;
}

export async function getBudget(orgId: string): Promise<BudgetRecommendation> {
  return asJson<BudgetRecommendation>(await fetch(`${base}/budget?orgId=${encodeURIComponent(orgId)}`, fetchOpts({ headers: authedHeaders() })), 'getBudget');
}
export interface AttributionRow {
  campaignId: string; name: string; joinKey: string; currency: string; spend: number; revenue: number | null;
  /** ANL-17 — `null` is "not reported" / "nothing to divide", never a 0. Older hosts send numbers. */
  platformConversions: number | null; webConversions: number; attributedCpa: number | null; reportedRoas: number | null;
  /** ADR 0956 D1 — conversions whose touch path's last touch maps to this
   *  campaign (the visitor landed from it and converted later). Absent on an
   *  older backend. Shown beside `webConversions`, never summed with it. */
  sessionLastClick?: number;
  lineage: { spendRows: number; latestSpendDate: string | null; conversionEvents: number; latestConversionAt: string | null };
  /** ADR 0246: owned-channel (email) engagement rolled up to this campaign via
   *  the `sourceBriefId` provenance — present only when the brief owns ≥1
   *  channel-published email campaign (additive, never synthesised). */
  emailEngagement?: { briefId: string; emailCampaigns: number; opens: number; uniqueOpens: number; clicks: number; uniqueClicks: number; unsubscribes: number };
}
export interface AttributionReport {
  rows: AttributionRow[];
  email: Array<{ emailCampaignId: string; clicks: number; uniqueClicks: number; unsubscribes: number }>;
  unattributedConversions: number;
  /** ADR 0956 D5 — the most frequent utm_campaign values that match no campaign
   *  (null = the conversion carried none). Absent on an older backend. */
  unattributedByCampaign?: Array<{ utmCampaign: string | null; count: number }>;
  /** ADR 0956 D1 — how the touch paths were built (absent on an older backend). */
  pathCoverage?: PathCoverage;
  lookbackDays?: number;
  /** CMPUX-15: report-level display currency (per-row `currency` is authoritative). */
  currency: string;
  /** CI-G1 — the org's campaigns span MORE THAN ONE budget currency, so
   *  `currency` is a neutral default, not a fact. Org-wide figures are then
   *  unlabelled (there is no FX, so they are not in any single currency). */
  currencyMixed?: boolean;
  computedAt: string;
}
export interface PathCoverage { conversions: number; contactPaths: number; sessionPaths: number; noTouch: number }

/** ADR 0956 D2 — the multi-touch model report. */
export const ATTRIBUTION_MODELS = ['last_click', 'first_touch', 'linear', 'time_decay', 'position_based'] as const;
export type AttributionModel = (typeof ATTRIBUTION_MODELS)[number];
export interface ModelCreditRow { campaignId: string | null; name: string | null; units: number; conversions: number; value: Array<{ currency: string; minor: number }> }
export interface AttributionSettings { lookbackDays: number; halfLifeDays: number; defaultModel: AttributionModel }
export interface AttributionModelReport {
  model: AttributionModel;
  settings: AttributionSettings;
  settingsVersion: number;
  rows: ModelCreditRow[];
  unmapped: ModelCreditRow;
  comparison: Array<{ campaignId: string | null; name: string | null; byModel: Record<AttributionModel, number> }>;
  creditedPaths: number;
  coverage: PathCoverage;
  computedAt: string;
}
/** Throws `FeatureDisabledError` while the `campaign-intel.multi-touch`
 *  sub-toggle is off — the caller hides the section. */
export async function getAttributionModels(orgId: string, model?: AttributionModel): Promise<AttributionModelReport> {
  const q = model ? `?model=${encodeURIComponent(model)}` : '';
  return asJson<AttributionModelReport>(await fetch(`${base}/orgs/${encodeURIComponent(orgId)}/attribution/models${q}`, fetchOpts({ headers: authedHeaders() })), 'attributionModels');
}
/** ADR 1296 (CRM-13) — deals credited to the campaigns that brought their contact. */
export type DealLossReason = 'price' | 'timing' | 'competitor' | 'no_budget' | 'no_response' | 'not_a_fit' | 'other';
/** `amounts` empty with `withoutAmount > 0` is "not reported", never 0. */
export interface DealCredit { deals: number; amounts: Array<{ currency: string; minor: number }>; withoutAmount: number }
export interface CampaignDealRow {
  campaignId: string | null; name: string | null;
  won: DealCredit; open: DealCredit;
  lost: DealCredit & { reasons: Array<{ reason: DealLossReason | null; deals: number }> };
}
export interface CampaignRevenueReport {
  model: AttributionModel;
  lookbackDays: number;
  deals:
    | { status: 'ok'; rows: CampaignDealRow[]; unmapped: CampaignDealRow; coverage: { deals: number; credited: number; noContact: number; noTouch: number; fromOrders: number } }
    | { status: 'unavailable'; reason: 'feature_off' | 'no_viewer' };
  computedAt: string;
}
export async function getCampaignRevenue(orgId: string): Promise<CampaignRevenueReport> {
  return asJson<CampaignRevenueReport>(await fetch(`${base}/orgs/${encodeURIComponent(orgId)}/revenue`, fetchOpts({ headers: authedHeaders() })), 'campaignRevenue');
}
/** ADR 1343 D3/D4 (ANL-12) — customer cohorts and observed lifetime value. Money is
 *  in minor units per currency, never converted; an average is `null` below
 *  `minCustomersForAverage`. */
export const COHORT_BASES = ['purchase', 'signup'] as const;
export type CohortBasis = (typeof COHORT_BASES)[number];
export interface CohortMoneyCell { currency: string; totalMinor: number; perCustomerMinor: number | null; customers: number }
export interface CohortRetentionCell { month: number; active: number; share: number; open: boolean }
export interface CohortRow { cohort: string; size: number; buyers?: number; retention: CohortRetentionCell[]; value: CohortMoneyCell[] }
export interface CohortLtvCell { months: 3 | 6 | 12; eligible: number; value: Array<{ currency: string; avgMinor: number | null }> }
export interface CohortSourceRow { source: string; customers: number; ltv: CohortLtvCell[] }
export interface CustomerCohortsReport {
  status: 'ok';
  basis: CohortBasis; timeZone: string; openMonth: string; source: string | null;
  cohorts: CohortRow[]; sources: CohortSourceRow[];
  coverage: { ordersWithoutContact: number; customers: number; customersWithTouch: number };
  minCustomersForAverage: number;
  note: 'computed_from_data_held_today';
}
export type CustomerCohortsResult = CustomerCohortsReport | { status: 'unavailable'; reason: string };
export async function getCustomerCohorts(orgId: string, q: { basis?: CohortBasis; source?: string; tz?: string } = {}): Promise<CustomerCohortsResult> {
  const params = new URLSearchParams();
  if (q.basis) params.set('basis', q.basis);
  if (q.source) params.set('source', q.source);
  if (q.tz) params.set('tz', q.tz);
  const qs = params.toString();
  return asJson<CustomerCohortsResult>(await fetch(`${base}/orgs/${encodeURIComponent(orgId)}/cohorts${qs ? `?${qs}` : ''}`, fetchOpts({ headers: authedHeaders() })), 'customerCohorts');
}
/** ADR 0956 D6 — platform claims beside measured credit. */
export interface InflationVerdict { ratio: number | null; measuredZero: boolean; flagged: boolean; daysAbove: number }
export interface ReconciliationRow {
  campaignId: string; campaignName: string; platform: string; currency: string; spend: number;
  reportedConversions: number; reportedRevenue: number | null; reportedRoas: number | null;
  measuredConversions: number; measuredRevenue: number; measuredValueOther: Array<{ currency: string; minor: number }>; measuredRoas: number | null;
  inflation: InflationVerdict;
}
export interface ReconciliationReport {
  model: AttributionModel;
  rows: ReconciliationRow[];
  overlap: Array<{ campaignId: string; campaignName: string; platformClaims: number; measured: number; overlap: number }>;
  threshold: number; sustainDays: number;
  calibration: null; calibrationReason: string;
  lineage: { spendRows: number; latestSpendDate: string | null; creditedPaths: number; asOf: string };
  computedAt: string;
}
export async function getReconciliation(orgId: string): Promise<ReconciliationReport> {
  return asJson<ReconciliationReport>(await fetch(`${base}/orgs/${encodeURIComponent(orgId)}/reconciliation`, fetchOpts({ headers: authedHeaders() })), 'reconciliation');
}
export type LandingResolution =
  | { kind: 'cms_page'; pageId: string; slug: string; title: string; funnelSteps: Array<{ funnelId: string; funnelName: string; stepId: string }> }
  | { kind: 'external'; host: string }
  | { kind: 'unresolved'; reason: 'no_landing_url' | 'invalid_url' | 'page_not_found' | 'other_org' | 'feature_off' };
export interface AdMapRow {
  platform: string; platformAdId: string; platformCampaignId: string; adRef: string | null;
  campaignId: string | null; campaignName: string | null; landingUrl: string | null; landing: LandingResolution;
  variantKey: string | null; landingSessions: number | null; conversions: number | null;
  messageMatch: { status: 'owed'; reason: string }; dispatchedAt: string;
}
export interface AdMapReport { model: AttributionModel; rows: AdMapRow[]; unplacedLegacyRows: number; ledgerCapped: boolean; computedAt: string }
export async function getAdMap(orgId: string): Promise<AdMapReport> {
  return asJson<AdMapReport>(await fetch(`${base}/orgs/${encodeURIComponent(orgId)}/admap`, fetchOpts({ headers: authedHeaders() })), 'admap');
}

/** Save the org's attribution settings; `expectedVersion` is the version read. */
export async function saveAttributionSettings(orgId: string, settings: AttributionSettings, expectedVersion: number): Promise<{ settings: AttributionSettings; version: number }> {
  return asJson(await fetch(`${base}/orgs/${encodeURIComponent(orgId)}/attribution-settings`, fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ ...settings, expectedVersion }) })), 'saveAttributionSettings');
}

/** ADR 1154 D7 / ADR 1246 P1b — the optional `&campaignId=` of a per-campaign
 *  read. The backend has filtered by it since D7; the client never sent it. */
const campaignQ = (campaignId?: string): string => (campaignId ? `&campaignId=${encodeURIComponent(campaignId)}` : '');

export async function getAttribution(orgId: string, campaignId?: string): Promise<AttributionReport> {
  return asJson<AttributionReport>(await fetch(`${base}/attribution?orgId=${encodeURIComponent(orgId)}${campaignQ(campaignId)}`, fetchOpts({ headers: authedHeaders() })), 'attribution');
}
export interface PacingRow {
  campaignId: string; name: string; budget: number; currency: string; spend: number;
  spentPct: number; band: 'ok' | 'warning' | 'over'; projectedMonthlySpend: number | null;
}
export interface PacingReport { rows: PacingRow[]; unplanned: number; computedAt: string }
export async function getPacing(orgId: string): Promise<PacingReport> {
  return asJson<PacingReport>(await fetch(`${base}/pacing?orgId=${encodeURIComponent(orgId)}`, fetchOpts({ headers: authedHeaders() })), 'pacing');
}

export async function getForecast(orgId: string): Promise<CampaignForecast[]> {
  return (await asJson<{ forecasts: CampaignForecast[] }>(await fetch(`${base}/forecast?orgId=${encodeURIComponent(orgId)}`, fetchOpts({ headers: authedHeaders() })), 'getForecast')).forecasts;
}
/** R3 CI-SP-8 remainder — the ADR 0357 P2 anomaly detector gets a reader. */
export interface Anomaly {
  platform: string; campaignName: string; metric: 'spend' | 'ctr' | 'cpa';
  date: string; value: number; mean: number; z: number; direction: 'spike' | 'drop';
}
export async function getAnomalies(orgId: string, campaignId?: string): Promise<Anomaly[]> {
  const res = await fetch(`${base}/anomalies?orgId=${encodeURIComponent(orgId)}${campaignQ(campaignId)}`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ anomalies: Anomaly[] }>(res, 'getAnomalies')).anomalies;
}

export async function listOrgs(): Promise<OrgRef[]> {
  return (await asJson<{ orgs: OrgRef[] }>(await fetch(`${config.baseUrl}/host/openwop-app/orgs`, fetchOpts({ headers: authedHeaders() })), 'listOrgs')).orgs;
}

/** The Analyst agent the chat deep-link scopes to (ADR 0058). */
export const INTELLIGENCE_ANALYST_AGENT = 'vendor.openwop-app.campaign-intel.agents.intelligence-analyst';

const jsonHeaders = (): Record<string, string> => authedHeaders({ 'content-type': 'application/json' });

/** Mirrors the backend `BudgetPlanNoteCode` union — the UI localizes from this
 *  (CS-UX-16/POLISH-1); `note` is the English back-compat mirror. */
export type BudgetPlanNoteCode = 'no_history';

/** ADR 0357 P1 — the deterministic goal-based budget plan. */
export interface BudgetPlanDto {
  verdict: 'feasible' | 'stretch' | 'infeasible';
  impliedCpaMinor: number;
  expectedConversions: number;
  /** INT-04 — the same split at each platform's worst and best recorded week. Absent
   *  with under two full weeks of history, and from an older backend. */
  expectedRange?: { low: number; high: number };
  confidence: 'high' | 'medium' | 'low';
  /** INT-04 — days of history the confidence rests on, weighted by budget. Absent from an older backend. */
  confidenceDays?: number;
  platforms: Array<{
    platform: string; allocationMinor: number; expectedConversions: number; historicalCpaMinor: number;
    /** ADR 1305 D1 — the limit it was planned under. Absent from an older backend. */
    limit?: { minMinor?: number; maxMinor?: number; atMin: boolean; atMax: boolean };
    /** ADR 1305 D2 — falling returns: measured from 8+ full weeks, or not. */
    returns?: 'measured' | 'not_measured';
    /** Cost of a conversion past the highest recorded week; null = none on record. */
    marginalCpaMinor?: number | null;
    highestWeekMinor?: number;
    beyondHistory?: boolean;
  }>;
  /** ADR 1305 D1 — budget the maximums left over. Absent from an older backend. */
  unallocatedMinor?: number;
  /** `expectedConversions` optional defensively: a mid-deploy older backend omits it. */
  pacing: Array<{ week: number; budgetMinor: number; expectedConversions?: number }>;
  note?: string;
  noteCode?: BudgetPlanNoteCode;
  noteParams?: Record<string, number>;
}

/** ADR 1305 D1 — a per-platform limit for the whole horizon, in minor units. */
export interface BudgetLimitInput { platform: string; minMinor?: number; maxMinor?: number }
export interface BudgetGoalInput { totalBudgetMinor: number; targetConversions: number; horizonDays: number; limits?: BudgetLimitInput[] }
/** INT-05 — "move `pct` (0..1) of `from`'s allocation to `to`". */
export interface BudgetScenarioInput { from: string; to: string; pct: number }
/** ADR 1305 P3 — a split worked out on the plan's own model. `range` is absent when
 *  no platform has two full weeks on record; `limits` are limits the split crosses
 *  (said, never clamped); `beyondHistory` names platforms spent past 1.5× their
 *  highest recorded week. Older backends send only the two figures. */
export interface BudgetScenarioResult {
  expectedConversions: number;
  delta: number;
  range?: { low: number; high: number };
  limits?: Array<{ platform: string; bound: 'min' | 'max'; limitMinor: number; allocationMinor: number }>;
  beyondHistory?: string[];
}

/** ADR 1305 D5 — advice per campaign, by rule. The figures and the choice are the
 *  server's rule; the page only translates the codes. */
export type AdviceKind = 'scale' | 'reduce' | 'pause' | 'refresh' | 'retarget' | 'reallocate';
export type AdviceReason = 'cpa_below_benchmark' | 'cpa_above_benchmark' | 'spend_without_conversions' | 'creative_fatigue' | 'landing_leads_low' | 'platform_pair' | 'not_enough_data' | 'scale_blocked_by_cap' | 'no_rule_met';
export interface AdviceEvidenceDto { metric: string; value: number; compareTo: number | null; from: string; to: string; source: string }
export interface CampaignAdviceDto {
  platform: string; campaignName: string; campaignId?: string;
  advice: AdviceKind | null; reasonCode: AdviceReason;
  opens?: 'reallocation' | 'staged_pause' | 'create_step' | 'audience';
  evidence: AdviceEvidenceDto[]; confidence: 'high' | 'medium' | 'low'; historyDays: number;
}
export interface AdviceReportDto { items: CampaignAdviceDto[]; benchmark: { kind: 'target' | 'median'; cpaMinor: number } | { kind: 'none' } }

export async function getAdvice(orgId: string, targetCpaMinor?: number): Promise<AdviceReportDto> {
  const q = targetCpaMinor !== undefined ? `&targetCpaMinor=${encodeURIComponent(String(targetCpaMinor))}` : '';
  const res = await fetch(`${base}/advice?orgId=${encodeURIComponent(orgId)}${q}`, fetchOpts({ headers: authedHeaders() }));
  return asJson(res, 'getAdvice');
}
/**
 * INT-05 — the plan for a goal plus one what-if shift. `scenario` is ABSENT when
 * the server could not work the shift out (a platform not in the plan, the same
 * platform twice, or a share outside 0..1): never read that as "no change".
 */
export async function planBudgetScenario(orgId: string, goal: BudgetGoalInput, scenario: BudgetScenarioInput): Promise<{ plan: BudgetPlanDto; scenario?: BudgetScenarioResult }> {
  const res = await fetch(`${base}/plan-budget`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ orgId, ...goal, scenario }) }));
  return asJson(res, 'planBudgetScenario');
}

export async function planBudget(orgId: string, goal: BudgetGoalInput): Promise<{ plan: BudgetPlanDto }> {
  const res = await fetch(`${base}/plan-budget`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ orgId, ...goal }) }));
  return asJson(res, 'planBudget');
}

/** ADR 0357 P4 — funnel + top/bottom performers. */
export async function getOverview(orgId: string, campaignId?: string): Promise<{ funnel: Array<{ platform: string; impressions: number; clicks: number; conversions: number; conversionsReported?: boolean }>; performers: { top: Array<{ campaignName: string; platform: string; spend: number; roas: number }>; bottom: Array<{ campaignName: string; platform: string; spend: number; roas: number }> } }> {
  const res = await fetch(`${base}/overview?orgId=${encodeURIComponent(orgId)}${campaignQ(campaignId)}`, fetchOpts({ headers: authedHeaders() }));
  return asJson(res, 'getOverview');
}

/** ADR 0952 D3 — a reallocation plan: per-campaign daily-budget changes under ONE
 *  approval. Amounts are minor units of each ad account's currency (the plan
 *  carries no currency — the platforms report budgets per account). */
export interface ReallocationOpDto { platform: string; adAccountId: string; campaignId: string; campaignName?: string; fromDailyMinor: number | null; toDailyMinor: number }
/** `withdrawn` (ADR 1022 CP71WF-23, 2026-11-20): the person who proposed it took it back. */
export type ReallocationStatus = 'proposed' | 'approved' | 'applying' | 'applied' | 'partial' | 'rejected' | 'withdrawn' | 'expired';
export interface ReallocationPlanDto {
  planId: string;
  source: { kind: 'optimizeBudget' | 'agent' | 'route' };
  ops: ReallocationOpDto[];
  dropped: Array<{ platform: string; campaignId: string; reason: string }>;
  status: ReallocationStatus;
  approvalId?: string;
  results: Array<{ opIx: number; outcome: 'updated' | 'already_applied' | 'failed' | 'skipped'; error?: string }>;
  createdAt: string;
  expiresAt: string;
}
export type ApplyReallocationOutcome = 'applied' | 'partial' | 'rejected' | 'withdrawn' | 'expired' | 'requires_approval' | 'in_progress';
/** `campaignId` (ADR 1154 D7) keeps only the plans made for that one campaign. */
export async function listReallocations(orgId: string, campaignId?: string): Promise<ReallocationPlanDto[]> {
  const q = `orgId=${encodeURIComponent(orgId)}${campaignId ? `&campaignId=${encodeURIComponent(campaignId)}` : ''}`;
  const r = await asJson<{ plans: ReallocationPlanDto[] }>(await fetch(`${base}/reallocations?${q}`, fetchOpts({ headers: authedHeaders() })), 'reallocations');
  return r.plans;
}
export async function applyReallocationPlan(orgId: string, planId: string): Promise<{ outcome: ApplyReallocationOutcome; plan: ReallocationPlanDto }> {
  const res = await fetch(`${base}/reallocations/${encodeURIComponent(planId)}/apply`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ orgId }) }));
  return asJson(res, 'applyReallocation');
}

/** ADR 0952 D2 — hard spend caps (per campaign or per client org). */
export type CapStatus = 'ok' | 'near' | 'breached' | 'stale';
export interface SpendCapDto {
  capId: string;
  scope: { kind: 'campaign'; campaignId: string } | { kind: 'client' };
  limitMinor: number;
  currency: string;
  period: 'lifetime' | 'calendar-month';
  maxStaleMinutes: number;
  version: number;
  state: { status: CapStatus; spentMinor: number | null; readAt: string | null; readError?: string; pausedTargets: unknown[] } | null;
}
export async function listSpendCaps(orgId: string): Promise<SpendCapDto[]> {
  return (await asJson<{ caps: SpendCapDto[] }>(await fetch(`${base}/caps?orgId=${encodeURIComponent(orgId)}`, fetchOpts({ headers: authedHeaders() })), 'caps')).caps;
}
export async function createSpendCap(orgId: string, cap: { scope: SpendCapDto['scope']; limitMinor: number; currency: string; period: SpendCapDto['period'] }): Promise<SpendCapDto> {
  return asJson(await fetch(`${base}/caps`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ orgId, ...cap }) })), 'createCap');
}
export async function setSpendCapLimit(orgId: string, capId: string, limitMinor: number, version: number): Promise<SpendCapDto> {
  return asJson(await fetch(`${base}/caps/${encodeURIComponent(capId)}`, fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify({ orgId, limitMinor, version }) })), 'setCapLimit');
}
export async function deleteSpendCap(orgId: string, capId: string): Promise<void> {
  const res = await fetch(`${base}/caps/${encodeURIComponent(capId)}?orgId=${encodeURIComponent(orgId)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok) await asJson(res, 'deleteCap');
}

/** ADR 0952 D4 — the staged alert actions. */
export async function proposeReallocationPlan(orgId: string): Promise<{ outcome: 'proposed'; plan: ReallocationPlanDto } | { outcome: 'no_change'; dropped: Array<{ platform: string; campaignId: string; reason: string }> }> {
  return asJson(await fetch(`${base}/reallocations/propose`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ orgId }) })), 'proposeReallocation');
}
export async function pauseCampaign(orgId: string, campaignId: string): Promise<{ results: Array<{ platform: string; campaignId: string; outcome: string; error?: string }> }> {
  return asJson(await fetch(`${base}/pause`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ orgId, campaignId }) })), 'pauseCampaign');
}

/** ADR 0956 D5 — tagged links: the org's naming rules, the server's checker, aliases. */
export const UTM_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'utm_id'] as const;
export type UtmParam = (typeof UTM_PARAMS)[number];
export interface UtmPolicy { sources: string[]; mediums: string[]; required: UtmParam[]; case: 'lower' | 'any' }
/** `canEdit` is the server's answer for this caller; absent on an older backend,
 *  where the screen offers the edit and the write's own 403 decides. */
export interface UtmPolicyView { policy: UtmPolicy; version: number; isDefault: boolean; canEdit?: boolean }
export interface UtmViolation { param: UtmParam | 'url'; rule: 'missing' | 'not_allowed' | 'case' | 'invalid_url'; message: string }
export interface UtmLintResult { url: string; violations: UtmViolation[] }
export interface UtmLintReport { policyVersion: number; results: UtmLintResult[] }
/** The checker route's own bounds: one call takes 1–100 links of at most 4096 characters. */
export const UTM_LINT_MAX_LINKS = 100;
export const UTM_LINT_MAX_LENGTH = 4096;
export interface UtmAlias { utmCampaign: string; campaignId: string; createdAt: string }

const orgPath = (orgId: string): string => `${base}/orgs/${encodeURIComponent(orgId)}`;

export async function getUtmPolicy(orgId: string): Promise<UtmPolicyView> {
  return asJson<UtmPolicyView>(await fetch(`${orgPath(orgId)}/utm-policy`, fetchOpts({ headers: authedHeaders() })), 'utmPolicy');
}
/** Save every rule; the server fills an omitted one with its default, so all are sent. */
export async function saveUtmPolicy(orgId: string, policy: UtmPolicy, expectedVersion: number): Promise<UtmPolicyView> {
  return asJson<UtmPolicyView>(await fetch(`${orgPath(orgId)}/utm-policy`, fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ ...policy, expectedVersion }) })), 'saveUtmPolicy');
}
/** The server's verdict on each link, in the order sent. A report that does not
 *  answer for every link is a failed read, never "no problems". */
export async function lintUtmLinks(orgId: string, urls: string[]): Promise<UtmLintReport> {
  const report = await asJson<UtmLintReport>(await fetch(`${orgPath(orgId)}/utm-lint`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ urls }) })), 'utmLint');
  if (!Array.isArray(report.results) || report.results.length !== urls.length) throw new Error('utmLint returned an incomplete report');
  return report;
}
export async function listUtmAliases(orgId: string): Promise<{ aliases: UtmAlias[]; canEdit?: boolean }> {
  return asJson<{ aliases: UtmAlias[]; canEdit?: boolean }>(await fetch(`${orgPath(orgId)}/utm-aliases`, fetchOpts({ headers: authedHeaders() })), 'utmAliases');
}
export async function setUtmAlias(orgId: string, utmCampaign: string, campaignId: string): Promise<void> {
  await asJson<unknown>(await fetch(`${orgPath(orgId)}/utm-aliases`, fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ utmCampaign, campaignId }) })), 'setUtmAlias');
}
export async function deleteUtmAlias(orgId: string, utmCampaign: string): Promise<void> {
  await asJson<unknown>(await fetch(`${orgPath(orgId)}/utm-aliases/${encodeURIComponent(utmCampaign)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() })), 'deleteUtmAlias');
}

// ── ADR 1305 D3/D4 — saved budget plans and forecasts ──

export type PredictionKind = 'budget-plan' | 'forecast';
export interface ForecastOutcomeDto {
  campaignName: string; platform: string; projectedConversions: number;
  range?: CampaignForecast['range'];
  /** null until the window has passed, or when a day of it has no record. */
  actual: { spend: number; conversions: number } | null;
  reason?: 'not_finished' | 'days_missing';
  inRange?: boolean;
  pctDiff?: number;
}
export interface PredictionDto {
  predictionId: string; orgId: string; campaignId?: string; kind: PredictionKind;
  inputs: BudgetGoalInput | { horizonDays: number };
  result: BudgetPlanDto | CampaignForecast[];
  assumptions: Array<{ code: AssumptionCode; params?: Record<string, number | string> }>;
  currency: string | null;
  historyFrom: string; historyTo: string; windowStart: string; windowEnd: string;
  createdBy: string; createdAt: string;
  outcomes?: ForecastOutcomeDto[];
}
export interface PredictionListDto {
  predictions: PredictionDto[];
  currentPlanId?: string;
  accuracy?: { finished: number; inside: number };
}

/** Save the plan the server computes now for `goal` (optionally as a campaign's current plan). */
export async function saveBudgetPlan(orgId: string, goal: BudgetGoalInput, campaignId?: string): Promise<{ prediction: PredictionDto }> {
  const res = await fetch(`${base}/predictions`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ orgId, kind: 'budget-plan', goal, ...(campaignId ? { campaignId } : {}) }) }));
  return asJson(res, 'saveBudgetPlan');
}

/** Save the forecast the server computes now over `horizonDays`. */
export async function saveForecast(orgId: string, horizonDays: number, campaignId?: string): Promise<{ prediction: PredictionDto }> {
  const res = await fetch(`${base}/predictions`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ orgId, kind: 'forecast', horizonDays, ...(campaignId ? { campaignId } : {}) }) }));
  return asJson(res, 'saveForecast');
}

export async function listPredictions(orgId: string, opts: { campaignId?: string; kind?: PredictionKind } = {}): Promise<PredictionListDto> {
  const q = `orgId=${encodeURIComponent(orgId)}${opts.campaignId ? `&campaignId=${encodeURIComponent(opts.campaignId)}` : ''}${opts.kind ? `&kind=${opts.kind}` : ''}`;
  const res = await fetch(`${base}/predictions?${q}`, fetchOpts({ headers: authedHeaders() }));
  return asJson(res, 'listPredictions');
}

