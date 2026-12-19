/**
 * ADR 1246 D2.3 — campaign-connectors' sections of the per-campaign results read
 * (`host/campaignResults.ts`): the BASE layer, shown whenever connectors is on,
 * with or without campaign-intel.
 *
 * - `performance`: `kpiSummary` scoped to the campaign (the one aggregation,
 *   ADR 0907's honest unreported counts, the campaign's own budget currency).
 * - `tracking`: conversion-delivery health and per-platform sync freshness. Both
 *   are facts about the campaign's ORG (pixels and syncs are per org), and the
 *   section says so (`scope: 'org'`) rather than implying a per-campaign figure.
 */
import { registerCampaignResultsSection } from '../../host/campaignResults.js';
import { kpiSummary } from './performanceService.js';
import { conversionHealth, type ConversionHealth } from './conversionDelivery.js';
import { getSyncStatus } from './syncService.js';
import type { KpiSummary } from './types.js';
import { listCampaignDispatchRecords } from '../../host/adsAdapter.js';
import { adsDeliveryReaderEnabled, type DeliveryState } from '../../host/adsWire.js';
import { getDeliveryRequests, type DeliveryRequest } from '../../host/adsDeliveryRequests.js';
import { listDeliveryStates } from './deliveryState.js';

/** ADR 0571 D5 — an observation older than this is stale: twice the daily sync
 *  cadence the campaign-sync chain recommends. */
export const DELIVERY_STALE_AFTER_MS = 48 * 60 * 60 * 1000;

/** ADR 0571 D5 — one dispatched platform campaign's delivery facts. */
export interface CampaignDeliveryItem {
  platform: string;
  platformCampaignId: string;
  /** D4 — the last status this app asked for (absent: never changed since dispatch). */
  requested?: DeliveryRequest;
  /** Whether this platform's delivery reader is on. `unavailable` is never a state. */
  reader: 'available' | 'unavailable';
  /** D3 — what the platform last said, per ad (Meta) or for the campaign (Google). */
  observed: Array<{ platformAdId?: string; state: DeliveryState; rawStatus: string; reasons: string[]; observedAt: string; changedAt: string }>;
}
export interface CampaignDeliverySection {
  items: CampaignDeliveryItem[];
  staleAfterMs: number;
  /** The org's last sync attempt per platform: a failed one after `observedAt` makes it stale. */
  lastAttempt: Record<string, { at: string; outcome: 'ok' | 'partial' | 'failed' }>;
  /** Per platform: how the last delivery read went (review fix, PR 7067). A sync
   *  whose metrics half landed is `partial` in `lastAttempt` even when the
   *  delivery read failed, so the UI reads staleness from this, not that. */
  lastDeliveryAttempt: Record<string, { at: string; outcome: 'ok' | 'failed' }>;
}

export interface CampaignTrackingSection {
  scope: 'org';
  conversions: ConversionHealth;
  sync: Awaited<ReturnType<typeof getSyncStatus>>;
}

declare module '../../host/campaignResults.js' {
  interface CampaignResultsSectionMap {
    performance: KpiSummary;
    tracking: CampaignTrackingSection;
    delivery: CampaignDeliverySection;
  }
}

export function registerCampaignConnectorsResultsSections(): void {
  registerCampaignResultsSection('performance', {
    featureId: 'campaign-connectors',
    read: ({ tenantId, orgId, campaignId }) => kpiSummary(tenantId, orgId, campaignId),
  });
  registerCampaignResultsSection('tracking', {
    featureId: 'campaign-connectors',
    read: async ({ tenantId, orgId }) => {
      const [conversions, sync] = await Promise.all([conversionHealth(tenantId, orgId), getSyncStatus(tenantId, orgId)]);
      return { scope: 'org', conversions, sync };
    },
  });
  // ADR 0571 D5 — the ledger's delivery facts: what this app asked for (D4) and
  // what the platform last said (D3). The caller authorized the campaign in its
  // org; every row here is re-checked against that tenant and org.
  registerCampaignResultsSection('delivery', {
    featureId: 'campaign-connectors',
    read: async ({ tenantId, orgId, campaignId, briefId }) => {
      const dispatches = await listCampaignDispatchRecords(tenantId, orgId, campaignId, briefId);
      const refs = dispatches.map((d) => ({ platform: d.platform, platformCampaignId: d.platformCampaignId }));
      const [requested, observed, sync] = await Promise.all([getDeliveryRequests(tenantId, orgId, refs), listDeliveryStates(tenantId, orgId, refs), getSyncStatus(tenantId, orgId)]);
      const seen = new Set<string>();
      const items: CampaignDeliveryItem[] = [];
      for (const d of dispatches) {
        const id = `${d.platform}:${d.platformCampaignId}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const req = requested.get(id);
        items.push({
          platform: d.platform, platformCampaignId: d.platformCampaignId, ...(req ? { requested: req } : {}),
          reader: adsDeliveryReaderEnabled(d.platform) ? 'available' : 'unavailable',
          observed: observed.filter((o) => o.platform === d.platform && o.platformCampaignId === d.platformCampaignId)
            .map((o) => ({ ...(o.platformAdId ? { platformAdId: o.platformAdId } : {}), state: o.state, rawStatus: o.rawStatus, reasons: o.reasons, observedAt: o.observedAt, changedAt: o.changedAt })),
        });
      }
      const lastAttempt: CampaignDeliverySection['lastAttempt'] = {};
      const lastDeliveryAttempt: CampaignDeliverySection['lastDeliveryAttempt'] = {};
      for (const s of sync) {
        if (s.lastAttempt) lastAttempt[s.platform] = { at: s.lastAttempt.at, outcome: s.lastAttempt.outcome };
        if (s.lastDeliveryAttempt) lastDeliveryAttempt[s.platform] = { at: s.lastDeliveryAttempt.at, outcome: s.lastDeliveryAttempt.outcome };
      }
      return { items, staleAfterMs: DELIVERY_STALE_AFTER_MS, lastAttempt, lastDeliveryAttempt };
    },
  });
}
