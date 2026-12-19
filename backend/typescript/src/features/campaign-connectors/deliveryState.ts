/**
 * ADR 0571 (revised 2026-12-19) — delivery and review STATE, read back from the
 * ad platforms inside the existing metrics sync, stored as observations, and
 * read by the campaign page.
 *
 * - D1 ONE sync: `readDeliveryForPlan` runs inside `runMetricsSync` (the route)
 *   and the sync node's `recordAccountRows` surface call, under the same
 *   cooldown claim, plan and attempt record. No second sync or node.
 * - D3 storage owned by the sync owner: `campaign-connectors:delivery-state`,
 *   keyed `tenant::org::platform::platformCampaignId[::adId]`. Observations,
 *   never run inputs, never written into the `ads:dispatch` ledger.
 * - D5 the `delivery` results section (`resultsSections.ts`) reads these rows
 *   plus the app's own request stamps (`host/adsDeliveryRequests.ts`, D4).
 * - D6 a TRANSITION into `rejected` or `limited` flags the campaign
 *   (`flagAdDeliveryIssue`), once.
 *
 * Client orgs stay apart: the plan is already this org's ledger
 * (`dispatchBelongsToOrg`), keys carry tenant and org, and reads re-check both.
 *
 * @see docs/adr/0571-ads-readonly-delivery-sync.md
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { createLogger } from '../../observability/logger.js';
import type { AdsAdapter, DeliveryStateObservation } from '../../host/adsAdapter.js';
import { DELIVERY_READ_MAX_CAMPAIGNS } from '../../host/adsAdapter.js';
import type { AdPlatform, DeliveryState } from '../../host/adsWire.js';

const log = createLogger('campaign-connectors.delivery');

export interface DeliveryStateRow {
  key: string;
  tenantId: string;
  orgId: string;
  platform: string;
  platformCampaignId: string;
  platformAdId?: string;
  state: DeliveryState;
  rawStatus: string;
  reasons: string[];
  observedAt: string;
  /** When `state` last changed (equals `observedAt` on the first observation). */
  changedAt: string;
}

const deliveryStates = new DurableCollection<DeliveryStateRow>('campaign-connectors:delivery-state', (r) => r.key);
declareCollection('campaign-connectors:delivery-state', {
  owner: 'campaign-connectors', description: 'What an ad platform last reported about one dispatched campaign or ad of an org: delivery and review state, the platform literal, sanitized policy or issue text, when it was observed and when it last changed', tenantKey: 'id-prefix', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'one row per tenant, org, platform campaign and ad, overwritten by each sync' },
  // ADR 1182 P5 — mirrors `DeliveryStateRow`.
  schema: {
    type: 'object',
    required: ['key', 'tenantId', 'orgId', 'platform', 'platformCampaignId', 'state', 'rawStatus', 'reasons', 'observedAt', 'changedAt'],
    additionalProperties: false,
    properties: {
      key: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      orgId: { type: 'string', minLength: 1 },
      platform: { enum: ['meta', 'google', 'tiktok', 'linkedin'] },
      platformCampaignId: { type: 'string', minLength: 1 },
      platformAdId: { type: 'string', minLength: 1 },
      state: { enum: ['active', 'paused', 'pending_review', 'rejected', 'limited', 'learning', 'ended', 'unknown'] },
      rawStatus: { type: 'string', maxLength: 60 },
      reasons: { type: 'array', maxItems: 5, items: { type: 'string', maxLength: 200 } },
      observedAt: { type: 'string', minLength: 1 },
      changedAt: { type: 'string', minLength: 1 },
    },
  },
});

const prefixOf = (tenantId: string, orgId: string): string => `${tenantId}::${orgId}::`;
const keyOf = (tenantId: string, orgId: string, platform: string, o: { platformCampaignId: string; platformAdId?: string }): string =>
  `${prefixOf(tenantId, orgId)}${platform}::${o.platformCampaignId}${o.platformAdId ? `::${o.platformAdId}` : ''}`;

/** States that need a person (D6). */
const ATTENTION_STATES: ReadonlySet<DeliveryState> = new Set(['rejected', 'limited']);

/** What the plan's delivery half needs from a `SyncPlan`. */
export interface DeliveryPlan {
  platform: AdPlatform;
  ledger: ReadonlyArray<{ platformCampaignId: string; adAccountId?: string; campaignId?: string; briefId?: string }>;
}

/** D6 — the campaign owner's flag, passed in by `syncService` (which already reads
 *  campaigns), so this module adds no import edge into campaign-orchestration. */
export type FlagDeliveryIssue = (
  tenantId: string, orgId: string, campaignId: string,
  issue: { platform: string; platformCampaignId: string; platformAdId?: string; state: 'rejected' | 'limited' },
) => Promise<boolean>;

export type DeliveryReadOutcome =
  /** The reader is not verified (or the platform has none): nothing was read, nothing written. */
  | { outcome: 'unavailable' }
  /** No dispatched campaign to read. */
  | { outcome: 'nothing_to_read' }
  | { outcome: 'read'; observed: number; flagged: number; failures: Array<{ adAccountId: string; reason: string }> };

/**
 * D1 — read the delivery state of this org's dispatched campaigns on the plan's
 * platform, one query per ad account, and record it. Under the caller's cooldown
 * claim. Never throws: a failure is per account and goes into the attempt.
 */
export async function readDeliveryForPlan(
  adapter: Pick<AdsAdapter, 'readDeliveryStates'>, tenantId: string, orgId: string, plan: DeliveryPlan,
  resolveCampaign: (row: { campaignId?: string; briefId?: string }) => Promise<string | null>,
  flagAdDeliveryIssue: FlagDeliveryIssue,
): Promise<DeliveryReadOutcome> {
  if (!adapter.readDeliveryStates) return { outcome: 'unavailable' };
  const byAccount = new Map<string, string[]>();
  for (const d of plan.ledger) {
    if (!d.adAccountId) continue;
    const list = byAccount.get(d.adAccountId) ?? [];
    if (!list.includes(d.platformCampaignId)) list.push(d.platformCampaignId);
    byAccount.set(d.adAccountId, list);
  }
  if (byAccount.size === 0) return { outcome: 'nothing_to_read' };
  const observations: DeliveryStateObservation[] = [];
  const failures: Array<{ adAccountId: string; reason: string }> = [];
  for (const [adAccountId, ids] of byAccount) {
    for (let i = 0; i < ids.length; i += DELIVERY_READ_MAX_CAMPAIGNS) {
      let r;
      try {
        r = await adapter.readDeliveryStates({ platform: plan.platform, adAccountId, platformCampaignIds: ids.slice(i, i + DELIVERY_READ_MAX_CAMPAIGNS) });
      } catch (err) {
        failures.push({ adAccountId, reason: `delivery:${err instanceof Error ? err.message.slice(0, 80) : 'error'}` });
        continue;
      }
      if (r.outcome === 'unsupported') return { outcome: 'unavailable' };
      if (r.outcome !== 'ok') { failures.push({ adAccountId, reason: `delivery:${r.outcome === 'failed' ? r.error.slice(0, 80) : r.outcome}` }); continue; }
      observations.push(...r.observations);
    }
  }
  const allowed = new Set(plan.ledger.map((d) => d.platformCampaignId));
  const ledgerOf = new Map(plan.ledger.map((d) => [d.platformCampaignId, d]));
  let flagged = 0;
  for (const o of observations) {
    if (!allowed.has(o.platformCampaignId)) continue;
    const transitioned = await recordObservation(tenantId, orgId, plan.platform, o);
    if (!transitioned || !ATTENTION_STATES.has(o.state)) continue;
    const ledgered = ledgerOf.get(o.platformCampaignId);
    const campaignId = ledgered ? await resolveCampaign(ledgered).catch(() => null) : null;
    if (!campaignId) continue;
    try {
      if (await flagAdDeliveryIssue(tenantId, orgId, campaignId, {
        platform: plan.platform, platformCampaignId: o.platformCampaignId,
        ...(o.platformAdId ? { platformAdId: o.platformAdId } : {}), state: o.state as 'rejected' | 'limited',
      })) flagged += 1;
    } catch (err) {
      log.warn('campaign_delivery_flag_failed', { tenantId, orgId, campaignId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { outcome: 'read', observed: observations.length, flagged, failures };
}

/** Upsert one observation. True when the state CHANGED (or is new). */
async function recordObservation(tenantId: string, orgId: string, platform: string, o: DeliveryStateObservation): Promise<boolean> {
  const key = keyOf(tenantId, orgId, platform, o);
  const prev = await deliveryStates.get(key).catch(() => undefined);
  const mine = prev && prev.tenantId === tenantId && prev.orgId === orgId ? prev : undefined;
  const changed = !mine || mine.state !== o.state;
  await deliveryStates.put({
    key, tenantId, orgId, platform, platformCampaignId: o.platformCampaignId, ...(o.platformAdId ? { platformAdId: o.platformAdId } : {}),
    state: o.state, rawStatus: o.rawStatus, reasons: o.reasons, observedAt: o.observedAt,
    changedAt: mine && !changed ? mine.changedAt : o.observedAt,
  });
  return changed;
}

/** D5 — the stored observations of this org's campaigns, tenant and org re-checked. */
export async function listDeliveryStates(tenantId: string, orgId: string, refs: ReadonlyArray<{ platform: string; platformCampaignId: string }>): Promise<DeliveryStateRow[]> {
  if (refs.length === 0) return [];
  const wanted = new Set(refs.map((r) => `${r.platform}::${r.platformCampaignId}`));
  const rows = await deliveryStates.listByPrefix(prefixOf(tenantId, orgId));
  return rows.filter((r) => r.tenantId === tenantId && r.orgId === orgId && wanted.has(`${r.platform}::${r.platformCampaignId}`));
}
