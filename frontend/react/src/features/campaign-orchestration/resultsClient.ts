/**
 * ADR 1246 D2 — the Measure step's ONE read: `GET …/campaigns/:id/results`.
 *
 * Every section is `ok`, `unavailable` (its feature is off) or `failed`. A
 * section that is not `ok` is never drawn as an empty result. The shapes MIRROR
 * the backend owners: `performance` = campaign-connectors `KpiSummary`,
 * `tracking` = conversion health + sync freshness (org-level), the rest from
 * campaign-intel.
 */
import { config, authedHeaders, fetchOpts } from '../../client/config.js';
import { FeatureDisabledError, type DeliveryRequest } from './campaignStudioClient.js';

export type ResultsSection<T> =
  | { status: 'ok'; data: T }
  | { status: 'unavailable'; reason: 'feature_off' }
  | { status: 'failed'; error: 'read_failed' | 'timeout' };

export interface PerformanceTotals {
  spend: number; impressions: number; clicks: number; conversions: number; revenue: number;
  ctr: number; cpc: number; cvr: number; cpa: number; roas: number;
  reportedRevenueRecordCount?: number; reportedConversionRecordCount?: number;
}
export interface PerformanceSection {
  totals: PerformanceTotals;
  byPlatform: Array<{ platform: string; spend: number; impressions: number; clicks: number; conversions: number; revenue: number; roas: number; reportedRevenueRecordCount?: number; reportedConversionRecordCount?: number }>;
  recordCount: number;
  dateRange: { start: string; end: string } | null;
  currency: string;
  currencyMixed?: boolean;
  currencyKnown?: boolean;
  unreported?: { conversions: number; revenue: number };
}
export interface TrackingSection {
  scope: 'org';
  conversions: {
    queued: number; sent: number; expired: number; capped: boolean;
    platforms: Array<{ platform: string; configured: boolean; live: boolean; delivered: number; pending: number; lastError?: { error: string; at: string } }>;
  };
  sync: Array<{ platform: string; lastSyncAt: string; lastSuccessAt?: string; lastAttempt?: { at: string; outcome: 'ok' | 'partial' | 'failed'; reason?: string } }>;
}
export interface PacingSection {
  row: { campaignId: string; budget: number; currency: string; spend: number; spentPct: number; band: 'ok' | 'warning' | 'over'; projectedMonthlySpend: number | null } | null;
  computedAt: string;
}
export interface AnomaliesSection {
  anomalies: Array<{ platform: string; campaignName: string; metric: 'spend' | 'ctr' | 'cpa'; date: string; value: number; mean: number; z: number; direction: 'spike' | 'drop' }>;
}

/** ADR 0571 D5 — campaign-connectors' `delivery` section: per dispatched platform
 *  campaign, what this app asked for and what the platform last said. */
export type DeliveryState = 'active' | 'paused' | 'pending_review' | 'rejected' | 'limited' | 'learning' | 'ended' | 'unknown';
export interface DeliveryObservation { platformAdId?: string; state: DeliveryState; rawStatus: string; reasons: string[]; observedAt: string; changedAt: string }
export interface DeliveryItem {
  platform: string;
  platformCampaignId: string;
  requested?: DeliveryRequest;
  reader: 'available' | 'unavailable';
  observed: DeliveryObservation[];
}
export interface DeliverySection {
  items: DeliveryItem[];
  staleAfterMs: number;
  lastAttempt: Record<string, { at: string; outcome: 'ok' | 'partial' | 'failed' }>;
  /** How the last DELIVERY read went, per platform. A sync whose metrics half
   *  landed is `partial` above even when this failed. Absent from an older backend. */
  lastDeliveryAttempt?: Record<string, { at: string; outcome: 'ok' | 'failed' }>;
}

/** ADR 1246 D8 / P7 — the suggested experiment (funnels × the experiments engine). */
export interface ExperimentTarget { funnelId: string; funnelName: string; stepId: string; stepName: string | null; stepKind: string; ref: string }
export type ExperimentSuggestion =
  | { state: 'suggest'; target: ExperimentTarget }
  | { state: 'active'; target: ExperimentTarget | null; experiment: { experimentId: string; name: string; status: string } | null }
  | { state: 'none'; reason: 'no_funnel' | 'not_published' };

export interface CampaignResults {
  campaignId: string;
  sections: {
    performance?: ResultsSection<PerformanceSection>;
    tracking?: ResultsSection<TrackingSection>;
    pacing?: ResultsSection<PacingSection>;
    anomalies?: ResultsSection<AnomaliesSection>;
    reallocations?: ResultsSection<{ plans: unknown[] }>;
    delivery?: ResultsSection<DeliverySection>;
    funnel?: ResultsSection<{ funnel: Array<{ platform: string; impressions: number; clicks: number; conversions: number }> }>;
    experiment?: ResultsSection<ExperimentSuggestion>;
  };
}

const base = `${config.baseUrl}/host/openwop-app/campaign-orchestration`;

/** The platforms with a live metrics reader (campaign-connectors `LIVE_SYNC_PLATFORMS`). */
export const LIVE_SYNC_PLATFORMS = ['meta', 'google', 'tiktok', 'linkedin'] as const;
export type LiveSyncPlatform = (typeof LIVE_SYNC_PLATFORMS)[number];

/** "Sync now" on the Measure step: campaign-connectors' own sync route
 *  (`POST …/campaign-connectors/sync`, workspace:write). Called over HTTP, not by
 *  importing that feature's client (ADR 1106 D4 import closure). It is reached
 *  only when the results read returned the connectors `tracking` section `ok`,
 *  i.e. when campaign-connectors is present and on. A 429 is the sync cooldown. */
export async function syncPlatformNow(orgId: string, platform: LiveSyncPlatform): Promise<void> {
  const res = await fetch(`${config.baseUrl}/host/openwop-app/campaign-connectors/sync`, fetchOpts({
    method: 'POST', headers: authedHeaders({ 'content-type': 'application/json' }), body: JSON.stringify({ orgId, platform }),
  }));
  if (!res.ok) {
    let detail = '';
    try { detail = ((await res.json()) as { message?: string })?.message ?? ''; } catch { /* non-JSON */ }
    throw new Error(detail || `sync returned ${res.status}`);
  }
}

export async function getCampaignResults(campaignId: string): Promise<CampaignResults> {
  const res = await fetch(`${base}/campaigns/${encodeURIComponent(campaignId)}/results`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) {
    let detail = '';
    try { detail = ((await res.json()) as { message?: string })?.message ?? ''; } catch { /* non-JSON */ }
    if (res.status === 404 && /not enabled/i.test(detail)) throw new FeatureDisabledError(detail);
    throw new Error(detail || `getCampaignResults returned ${res.status}`);
  }
  return (await res.json()) as CampaignResults;
}
