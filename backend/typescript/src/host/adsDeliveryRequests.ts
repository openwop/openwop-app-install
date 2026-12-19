/**
 * ADR 0571 D4 — the app's OWN delivery writes, recorded as facts.
 *
 * The ads adapter is the single writer of a platform campaign's delivery status
 * (`setDeliveryStatus`: Go Live launches, spend caps and operators pause). Each
 * write the platform confirmed is stamped here as the last status THIS APP asked
 * for, by whom (the reason kind) and when. The ledger chip reads it, so a
 * campaign Go Live turned on no longer shows the dispatch-time "Created paused"
 * forever. It holds no platform observation: what the platform says is
 * `campaign-connectors:delivery-state` (D3), read in the sync.
 *
 * Kept out of `ads:dispatch` on purpose: that ledger is the write-once
 * idempotency and money record with a tombstone trim (CO-SP-6). This is a small
 * mutable row beside it, joined on (platform, platformCampaignId).
 *
 * Keyed by tenant AND client org (review fix, PR 7067): two client orgs of one
 * agency can hold the same platform campaign id on different ad accounts, so a
 * stamp written for client A must never answer client B's read.
 *
 * @see docs/adr/0571-ads-readonly-delivery-sync.md
 */
import { DurableCollection } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';
import { createLogger } from '../observability/logger.js';
import type { AdPlatform, DeliveryStatus } from './adsWire.js';

const log = createLogger('ads.delivery-request');

/** Who asked: the `DeliveryStatusReason.kind` of the write. */
export type DeliveryRequestBy = 'launch' | 'cap' | 'pacing' | 'operator' | 'promotion';

export interface DeliveryRequest {
  status: DeliveryStatus;
  by: DeliveryRequestBy;
  at: string;
}

interface DeliveryRequestRow extends DeliveryRequest {
  key: string;
  tenantId: string;
  orgId: string;
  platform: AdPlatform;
  platformCampaignId: string;
}

const requests = new DurableCollection<DeliveryRequestRow>('ads:delivery-request', (r) => r.key);
declareCollection('ads:delivery-request', {
  owner: 'host', description: 'The last delivery status this app asked an ad platform for on one client org\'s platform campaign (paused or active), the reason kind and when, stamped after the platform confirmed the write', tenantKey: 'id-prefix', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'one row per tenant and platform campaign, overwritten by the next confirmed write; kept like the dispatch ledger it annotates' },
  // ADR 1182 P5 — mirrors `DeliveryRequestRow`.
  schema: {
    type: 'object',
    required: ['key', 'tenantId', 'orgId', 'platform', 'platformCampaignId', 'status', 'by', 'at'],
    additionalProperties: false,
    properties: {
      key: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      orgId: { type: 'string', minLength: 1 },
      platform: { enum: ['meta', 'google', 'tiktok', 'linkedin'] },
      platformCampaignId: { type: 'string', minLength: 1 },
      status: { enum: ['paused', 'active'] },
      by: { enum: ['launch', 'cap', 'pacing', 'operator', 'promotion'] },
      at: { type: 'string', minLength: 1 },
    },
  },
});

const keyOf = (tenantId: string, orgId: string, platform: string, platformCampaignId: string): string => `${tenantId}::${orgId}::${platform}::${platformCampaignId}`;

/** Stamp a confirmed write. Best effort: the platform write already happened, so
 *  a lost stamp is logged and never fails the caller. */
export async function stampDeliveryRequest(tenantId: string, orgId: string, platform: AdPlatform, platformCampaignId: string, req: DeliveryRequest): Promise<void> {
  if (!orgId) { log.warn('ads_delivery_request_no_org', { tenantId, platform }); return; }
  try {
    await requests.put({ key: keyOf(tenantId, orgId, platform, platformCampaignId), tenantId, orgId, platform, platformCampaignId, ...req });
  } catch (err) {
    log.warn('ads_delivery_request_stamp_lost', { tenantId, platform, error: err instanceof Error ? err.message : String(err) });
  }
}

/** One client org's stamps of these platform campaigns, by `${platform}:${platformCampaignId}`.
 *  Tenant- and org-checked on read as well as by key. */
export async function getDeliveryRequests(tenantId: string, orgId: string, refs: ReadonlyArray<{ platform: string; platformCampaignId: string }>): Promise<Map<string, DeliveryRequest>> {
  const out = new Map<string, DeliveryRequest>();
  const seen = new Set<string>();
  for (const r of refs) {
    const id = `${r.platform}:${r.platformCampaignId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const row = await requests.get(keyOf(tenantId, orgId, r.platform, r.platformCampaignId)).catch(() => undefined);
    if (row && row.tenantId === tenantId && row.orgId === orgId) out.set(id, { status: row.status, by: row.by, at: row.at });
  }
  return out;
}
