/**
 * Campaign Studio ADS-08 (part) — the change history of ONE campaign's ads.
 *
 * Every ad action already writes a `campaign.ads.<action>` audit row, keyed by
 * the platform campaign id (`recordAdsAction`, host/adsAdapter.ts). Nothing read
 * them back per campaign: a person had to search the workspace audit log by an
 * opaque platform id. This reads the rows for the platform campaigns the
 * campaign's dispatch ledger names, and no others.
 *
 * OLD VALUES. The write path records only the new value. The value before a
 * change is therefore DERIVED here: it is the value the previous recorded change
 * of the same kind left behind (for the first budget change, the budget the ad
 * was published with). When no earlier record is in the window read, `from` is
 * absent and the screen says the earlier value was not recorded. It is never
 * guessed, and it is never read from the platform.
 *
 * A change made on the platform itself is not in the audit log, so it is not
 * here either; the screen says so.
 */

import type { Storage } from '../../storage/storage.js';
import type { DispatchLedgerRow } from '../../host/adsAdapter.js';

export type AdChangeKind = 'published' | 'budget' | 'paused' | 'activated' | 'ceiling' | 'approval-requested' | 'launch-not-undone';

export interface AdChange {
  at: string;
  /** The user id that made it, or `system` for a scheduled or automatic change. */
  actor: string;
  kind: AdChangeKind;
  platform: string;
  platformCampaignId: string;
  campaignName?: string;
  /** Budget changes: minor units of the ad account's currency. */
  budget?: { from?: number; to: number };
  /** Delivery changes: `from` is what the previous recorded change left. */
  delivery?: { from?: 'paused' | 'active'; to: 'paused' | 'active' };
  /** Why a delivery change was made (`manual`, `spend-cap`, …), as recorded. */
  reason?: string;
}

export interface AdChangeHistory {
  changes: AdChange[];
  /** True when a platform campaign had more records than one read returns, so older changes are missing. */
  truncated: boolean;
  /** Platform campaigns beyond the cap that were not read at all. */
  campaignsNotRead: number;
}

const KIND_FOR_ACTION: Record<string, AdChangeKind> = {
  'campaign.ads.dispatched': 'published',
  'campaign.ads.budget-updated': 'budget',
  'campaign.ads.delivery-paused': 'paused',
  'campaign.ads.delivery-activated': 'activated',
  'campaign.ads.ceiling-set': 'ceiling',
  'campaign.ads.approval-required': 'approval-requested',
  'campaign.ads.launch-not-undone': 'launch-not-undone',
};

/** One read per platform campaign; the storage adapters clamp a read at 500. */
export const AD_CHANGE_ROWS_PER_CAMPAIGN = 200;
/** A campaign with more platform campaigns than this reports the rest as not read. */
export const AD_CHANGE_MAX_CAMPAIGNS = 40;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export async function listCampaignAdChanges(
  storage: Pick<Storage, 'listAudit'>,
  tenantId: string,
  orgId: string,
  dispatches: readonly DispatchLedgerRow[],
): Promise<AdChangeHistory> {
  // One entry per platform campaign (several ads may share one).
  const targets = new Map<string, { platform: string; platformCampaignId: string; campaignName?: string }>();
  for (const d of dispatches) {
    const key = `${d.platform}\u0000${d.platformCampaignId}`;
    if (!targets.has(key)) targets.set(key, { platform: d.platform, platformCampaignId: d.platformCampaignId, ...(d.campaignName ? { campaignName: d.campaignName } : {}) });
  }
  const read = [...targets.values()].slice(0, AD_CHANGE_MAX_CAMPAIGNS);
  const changes: AdChange[] = [];
  let truncated = false;
  for (const target of read) {
    const rows = await storage.listAudit({ actionPrefix: 'campaign.ads.', resource: target.platformCampaignId, tenantId, limit: AD_CHANGE_ROWS_PER_CAMPAIGN });
    if (rows.length >= AD_CHANGE_ROWS_PER_CAMPAIGN) truncated = true;
    // Oldest first, so each change can see what the one before it left.
    const mine = rows
      .filter((r) => {
        const p = (r.payload ?? {}) as Record<string, unknown>;
        // Platform ids are only unique per platform; and a row that names another
        // client's org is not this campaign's, whatever its resource says.
        if (p.tenantId !== undefined && p.tenantId !== tenantId) return false;
        if (p.platform !== target.platform) return false;
        return p.orgId === undefined || p.orgId === orgId;
      })
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    let budget: number | undefined;
    let delivery: 'paused' | 'active' | undefined;
    for (const r of mine) {
      const kind = KIND_FOR_ACTION[r.action];
      if (!kind) continue;
      const p = (r.payload ?? {}) as Record<string, unknown>;
      const base: AdChange = { at: r.timestamp, actor: r.principalId ?? 'system', kind, platform: target.platform, platformCampaignId: target.platformCampaignId, ...(target.campaignName ? { campaignName: target.campaignName } : {}) };
      if (kind === 'published') {
        const to = num(p.dailyBudgetMinor);
        if (to !== undefined) { base.budget = { to }; budget = to; }
        // An ad is always created paused.
        base.delivery = { to: 'paused' };
        delivery = 'paused';
      } else if (kind === 'budget') {
        const to = num(p.dailyBudgetMinor);
        if (to === undefined) continue; // a budget change with no amount says nothing
        base.budget = { ...(budget !== undefined ? { from: budget } : {}), to };
        budget = to;
      } else if (kind === 'paused' || kind === 'activated') {
        const to = kind === 'paused' ? 'paused' as const : 'active' as const;
        base.delivery = { ...(delivery !== undefined ? { from: delivery } : {}), to };
        delivery = to;
        const reason = str(p.reason);
        if (reason) base.reason = reason;
      } else if (kind === 'approval-requested') {
        const what = str(p.kind);
        if (what) base.reason = what;
      }
      changes.push(base);
    }
  }
  changes.sort((a, b) => b.at.localeCompare(a.at));
  return { changes, truncated, campaignsNotRead: targets.size - read.length };
}
