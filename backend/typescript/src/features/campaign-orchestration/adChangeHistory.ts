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
 *
 * ADR 0952 D10 (correction to the above): since then, each budget or delivery
 * write first logs a `campaign.ads.intent` row with the value the platform
 * answered before it, and the result row carries the same `changeId`. A change
 * with its intent takes `from` from that record; the derived value is kept only
 * for older rows. An intent with no result is listed as not confirmed, never as
 * done.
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
  /** ADR 0952 D10 — `from` is the value the platform answered before the change (else derived). */
  fromRecorded?: true;
  /** ADR 0952 D10 — the change was logged as intended, but no result was recorded. */
  unconfirmed?: true;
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
    // ADR 0952 D10 — intents by change id; each is consumed by its result row.
    const intents = new Map<string, { at: string; actor: string; p: Record<string, unknown> }>();
    for (const r of mine) {
      if (r.action !== 'campaign.ads.intent') continue;
      const p = (r.payload ?? {}) as Record<string, unknown>;
      const id = str(p.changeId);
      if (id) intents.set(id, { at: r.timestamp, actor: r.principalId ?? 'system', p });
    }
    const resolved = new Set<string>();
    for (const r of mine) {
      const kind = KIND_FOR_ACTION[r.action];
      if (!kind) continue;
      const p = (r.payload ?? {}) as Record<string, unknown>;
      const changeId = str(p.changeId);
      const intent = changeId ? intents.get(changeId) : undefined;
      if (changeId && intent) resolved.add(changeId);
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
        const recorded = intent ? num(intent.p.from) : undefined;
        const from = recorded ?? budget;
        base.budget = { ...(from !== undefined ? { from } : {}), to };
        if (recorded !== undefined) base.fromRecorded = true;
        budget = to;
      } else if (kind === 'paused' || kind === 'activated') {
        const to = kind === 'paused' ? 'paused' as const : 'active' as const;
        const recorded = intent && (intent.p.from === 'paused' || intent.p.from === 'active') ? intent.p.from : undefined;
        const from = recorded ?? delivery;
        base.delivery = { ...(from !== undefined ? { from } : {}), to };
        if (recorded !== undefined) base.fromRecorded = true;
        delivery = to;
        const reason = str(p.reason);
        if (reason) base.reason = reason;
      } else if (kind === 'approval-requested') {
        const what = str(p.kind);
        if (what) base.reason = what;
      }
      changes.push(base);
    }
    // An intent with no result: the write may or may not have happened. Listed, never as done.
    for (const [id, intent] of intents) {
      if (resolved.has(id)) continue;
      const p = intent.p;
      const base: AdChange = { at: intent.at, actor: intent.actor, kind: 'budget', platform: target.platform, platformCampaignId: target.platformCampaignId, ...(target.campaignName ? { campaignName: target.campaignName } : {}), unconfirmed: true, fromRecorded: true };
      if (p.action === 'budget-updated') {
        const to = num(p.to);
        if (to === undefined) continue;
        const from = num(p.from);
        base.budget = { ...(from !== undefined ? { from } : {}), to };
      } else if (p.action === 'delivery-paused' || p.action === 'delivery-activated') {
        base.kind = p.action === 'delivery-paused' ? 'paused' : 'activated';
        const from = p.from === 'paused' || p.from === 'active' ? p.from : undefined;
        base.delivery = { ...(from ? { from } : {}), to: p.action === 'delivery-paused' ? 'paused' : 'active' };
      } else continue;
      changes.push(base);
    }
  }
  changes.sort((a, b) => b.at.localeCompare(a.at));
  return { changes, truncated, campaignsNotRead: targets.size - read.length };
}
