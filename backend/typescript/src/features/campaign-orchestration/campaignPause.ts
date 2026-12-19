/**
 * Pausing or archiving a campaign stops its ads (ADR 0942 D3 layer 5, ADR 0952 D1).
 *
 * The live policy overlay only blocks NEW ads, texts and posts. Ads already
 * running on a platform keep spending until something pauses them there, so every
 * status change goes through `setCampaignStatus` below:
 *
 *   1. the status is written FIRST, with every dispatched ad listed as not yet
 *      paused. A refusal, a timeout or a crash after this point can neither keep
 *      the campaign active nor lose the list;
 *   2. each ad is paused through the ONE ads adapter. A pause is never gated
 *      (ADR 0952 D1) and reads first, so repeating it is safe;
 *   3. the ads that were not CONFIRMED paused stay on `campaign.adPause`, with a
 *      reason, until a retry confirms them. Setting the same status again is the
 *      retry.
 *
 * Nothing here turns an ad back on. Setting the campaign to `active` drops the
 * record only: a person launches again, through the ADR 0952 spend gate. Any other
 * status leaves a stopped campaign stopped (`stopOf`) and tries its ads again.
 *
 * Deleting a campaign goes through here too (`deleteCampaignStoppingAds`), and so
 * does a launch that lands after the stop (`pauseLateLaunch`).
 */
import { dispatchBelongsToCampaign, listTenantDispatchRecords, makeAdsAdapter, type AdPlatform, type AdsAdapter, type SetDeliveryStatusResult } from '../../host/adsAdapter.js';
import { createLogger } from '../../observability/logger.js';
import type { Storage } from '../../storage/storage.js';
import { OpenwopError } from '../../types.js';
import { deleteCampaign, getCampaign, listCampaigns, mutateCampaign, updateCampaignStatus } from './campaignService.js';
import { isStoppedStatus, stopOf, type AdPauseReason, type CampaignAdPause, type CampaignStatus, type MarketingCampaign } from './types.js';

const log = createLogger('campaign-orchestration.pause');

/** How many platform calls run at once, and how long the whole pass may take.
 *  The caller is an HTTP request behind a 60 s proxy limit. */
const PAUSE_CONCURRENCY = 5;
const PAUSE_BUDGET_MS = 40_000;

export interface AdPauseResult {
  platform: AdPlatform;
  campaignId: string;
  /** Absent when the dispatch record no longer holds it: that ad cannot be addressed here. */
  adAccountId?: string;
  name?: string;
  outcome: SetDeliveryStatusResult['outcome'];
  error?: string;
}

type AdTarget = Pick<AdPauseResult, 'platform' | 'campaignId' | 'adAccountId' | 'name'>;

/** The platform campaigns this campaign dispatched, once each. A record that still
 *  names its ad account wins over one that lost it. */
async function adTargets(campaign: Pick<MarketingCampaign, 'tenantId' | 'orgId' | 'id' | 'briefId'>): Promise<AdTarget[]> {
  const byKey = new Map<string, AdTarget>();
  for (const r of await listTenantDispatchRecords(campaign.tenantId)) {
    if (!dispatchBelongsToCampaign(r, campaign.orgId, campaign.id, campaign.briefId)) continue;
    const key = `${r.platform}\u0000${r.platformCampaignId}`;
    if (byKey.get(key)?.adAccountId) continue;
    byKey.set(key, {
      platform: r.platform, campaignId: r.platformCampaignId,
      ...(r.adAccountId ? { adAccountId: r.adAccountId } : {}),
      ...(r.campaignName ? { name: r.campaignName } : {}),
    });
  }
  return [...byKey.values()];
}

async function pauseOne(adapter: Pick<AdsAdapter, 'setDeliveryStatus'>, t: AdTarget, ref: string): Promise<AdPauseResult> {
  if (!t.adAccountId) return { ...t, outcome: 'failed', error: 'no_ad_account' };
  try {
    const r = await adapter.setDeliveryStatus({ platform: t.platform, adAccountId: t.adAccountId, campaignId: t.campaignId, status: 'paused', reason: { kind: 'operator', ref } });
    return { ...t, outcome: r.outcome, ...('error' in r ? { error: String(r.error) } : {}) };
  } catch (e) {
    log.warn('campaign_ad_pause_threw', { campaignId: ref, platform: t.platform, error: e instanceof Error ? e.name : 'unknown' });
    return { ...t, outcome: 'failed', error: 'request_failed' };
  }
}

async function pauseTargets(adapter: Pick<AdsAdapter, 'setDeliveryStatus'>, targets: readonly AdTarget[], ref: string, budgetMs: number): Promise<AdPauseResult[]> {
  // Until a call answers, its ad is not confirmed paused.
  const out: AdPauseResult[] = targets.map((t) => ({ ...t, outcome: 'failed', error: 'timeout' }));
  let next = 0;
  let over = false;
  const worker = async (): Promise<void> => {
    while (!over && next < targets.length) {
      const i = next++;
      const r = await pauseOne(adapter, targets[i]!, ref);
      if (!over) out[i] = r;
    }
  };
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolve) => { timer = setTimeout(() => { over = true; resolve(); }, budgetMs); });
  await Promise.race([Promise.all(Array.from({ length: Math.min(PAUSE_CONCURRENCY, targets.length) }, worker)), deadline]);
  clearTimeout(timer);
  return out;
}

/** Pause every platform campaign dispatched for `campaign`. Never throws for an
 *  ad: each one carries its own outcome. The caller has authorized the write. */
export async function pauseCampaignAds(
  adapter: Pick<AdsAdapter, 'setDeliveryStatus'>, campaign: MarketingCampaign, budgetMs = PAUSE_BUDGET_MS,
): Promise<AdPauseResult[]> {
  return pauseTargets(adapter, await adTargets(campaign), campaign.id, budgetMs);
}

/** Why an ad is not confirmed paused, or null when it is. An ad removed on the
 *  platform cannot run. The platform's own error text is logged, never stored. */
export function unconfirmedReason(r: Pick<AdPauseResult, 'outcome' | 'error'>): AdPauseReason | null {
  if (r.outcome === 'updated' || r.outcome === 'unchanged' || r.error === 'campaign_removed') return null;
  if (r.outcome === 'no_connection') return 'not_connected';
  if (r.outcome === 'unsupported') return 'not_supported';
  if (r.outcome === 'refused') return 'refused';
  if (r.error === 'no_ad_account') return 'no_ad_account';
  if (r.error === 'timeout') return 'timed_out';
  return 'failed';
}

const unconfirmed = (results: readonly AdPauseResult[]): NonNullable<MarketingCampaign['adPause']>['unconfirmed'] =>
  results.flatMap((r) => {
    const reason = unconfirmedReason(r);
    return reason === null ? [] : [{
      platform: r.platform, platformCampaignId: r.campaignId, reason,
      ...(r.adAccountId ? { adAccountId: r.adAccountId } : {}), ...(r.name ? { name: r.name } : {}),
    }];
  });

/**
 * The ONE way a person's status change is applied. `paused` and `archived` also
 * pause the campaign's ads, and so does any status that leaves a stopped campaign
 * stopped; every other status is the plain write. Returns the
 * campaign as it now stands (`adPause` says what could not be confirmed), or null
 * when it does not exist.
 */
export async function setCampaignStatus(
  deps: { storage: Storage; adapter?: Pick<AdsAdapter, 'setDeliveryStatus'>; budgetMs?: number },
  args: { tenantId: string; campaignId: string; status: CampaignStatus; actor?: string },
): Promise<MarketingCampaign | null> {
  const { tenantId, campaignId, status } = args;
  const actor = args.actor ?? 'unknown';
  const campaign = await getCampaign(tenantId, campaignId);
  if (!campaign) return null;
  if (!isStoppedStatus(status) && (status === 'active' || stopOf(campaign) === null)) return updateCampaignStatus(tenantId, campaignId, status, actor);
  // An unreadable ledger must not keep the campaign active: stop it, then say so.
  let targets: AdTarget[] = [];
  let ledgerRead = true;
  try { targets = await adTargets(campaign); } catch (e) {
    ledgerRead = false;
    log.error('campaign_pause_ledger_unreadable', { tenantId, campaignId, error: e instanceof Error ? e.message : String(e) });
  }
  const at = new Date().toISOString();
  const stopped = await updateCampaignStatus(tenantId, campaignId, status, actor, !ledgerRead ? {} : {
    adPause: { at, unconfirmed: targets.map(({ campaignId: platformCampaignId, ...t }) => ({ ...t, platformCampaignId, reason: 'not_attempted' as const })) },
  });
  if (!stopped) return null;
  if (!ledgerRead) {
    throw new OpenwopError('internal_error', `The campaign is ${status}, but its ads could not be read, so they may still be running. Try again.`, 503, { reason: 'campaign_ads_unreadable', campaignId, status });
  }
  if (targets.length === 0) return stopped;

  const adapter = deps.adapter ?? makeAdsAdapter({
    storage: deps.storage, tenantId, runId: `hostext:campaign-pause:${campaignId}`, orgId: campaign.orgId,
    ...(args.actor ? { actingUserId: args.actor } : {}),
  });
  const results = await pauseTargets(adapter, targets, campaignId, deps.budgetMs ?? PAUSE_BUDGET_MS);
  const left = unconfirmed(results);
  if (left.length > 0) log.warn('campaign_ads_not_confirmed_paused', { tenantId, campaignId, total: targets.length, unconfirmed: left.map((u) => `${u.platform}:${u.reason}`) });
  // Only while the campaign is still stopped, and by this pass: someone may have resumed
  // it meanwhile, or a newer pass may have written its own list.
  // An ad a late launch put on the list during this pass stays: this pass did not see it start.
  const written = await mutateCampaign(tenantId, campaignId, (c) => {
    if (stopOf(c) === null || c.adPause?.at !== at) return null;
    const late = (c.adPause?.unconfirmed ?? []).filter((u) => u.reason === 'activated_late');
    return { ...c, adPause: { at, unconfirmed: [...left.filter((u) => !late.some((l) => adKey(l) === adKey(u))), ...late] } };
  });
  return written?.after ?? null;
}

type UnconfirmedAd = CampaignAdPause['unconfirmed'][number];

/** How a person names an ad when they accept that it keeps running: `meta:1202`. */
export const adKey = (a: Pick<UnconfirmedAd, 'platform' | 'platformCampaignId'>): string => `${a.platform}:${a.platformCampaignId}`;

/**
 * The ONE way a campaign is deleted: its ads are paused first. While an ad is not
 * confirmed paused the delete is refused (409 `campaign_ads_running`, naming each ad)
 * and the campaign stays, stopped, with its list. `keepRunning` is the person's
 * acknowledgement, ad by ad, so an ad that joined the list since they looked is asked
 * about again. `bestEffort` is for clean-up nobody can answer for: it tries, then deletes.
 */
export async function deleteCampaignStoppingAds(
  deps: { storage: Storage; adapter?: Pick<AdsAdapter, 'setDeliveryStatus'>; budgetMs?: number },
  args: { tenantId: string; campaignId: string; actor?: string; keepRunning?: readonly string[]; bestEffort?: boolean },
): Promise<{ deleted: boolean; adsMayBeRunning: UnconfirmedAd[] }> {
  const { tenantId, campaignId } = args;
  const campaign = await getCampaign(tenantId, campaignId);
  let left: UnconfirmedAd[] = [];
  if (campaign) {
    try {
      // An unreadable ledger is not "no ads": the stop below reads it again and refuses.
      if (await adTargets(campaign).then((t) => t.length > 0, () => true)) {
        const stopped = await setCampaignStatus(deps, {
          tenantId, campaignId, status: campaign.status === 'completed' || campaign.status === 'archived' ? 'archived' : 'paused',
          ...(args.actor ? { actor: args.actor } : {}),
        });
        if (stopped && !isStoppedStatus(stopped.status)) {
          throw new OpenwopError('conflict', 'Someone resumed the campaign while it was being deleted, so it was not deleted. Try again.', 409, { reason: 'campaign_resumed', campaignId });
        }
        left = stopped?.adPause?.unconfirmed ?? [];
      }
      const accepted = new Set(args.keepRunning ?? []);
      if (!args.bestEffort && left.some((a) => !accepted.has(adKey(a)))) {
        throw new OpenwopError('conflict', `The campaign was not deleted. These ads may still be running: ${left.map((a) => `${a.platform} ${a.name ?? a.platformCampaignId}`).join(', ')}.`, 409, { reason: 'campaign_ads_running', campaignId, ads: left });
      }
    } catch (e) {
      if (!args.bestEffort) throw e;
      log.warn('campaign_delete_ads_not_paused', { tenantId, campaignId, error: e instanceof Error ? e.message : String(e) });
    }
  }
  const deleted = await deleteCampaign(tenantId, campaignId, args.actor ?? 'unknown');
  if (deleted && left.length > 0) {
    // The list went with the campaign, so the audit trail keeps it.
    const at = new Date().toISOString();
    await deps.storage.appendAudit({
      timestamp: at, principalId: args.actor ?? 'system', action: 'campaign.campaign.deleted-with-ads-running', resource: campaignId, outcome: 'success',
      payload: { tenantId, ...(campaign ? { orgId: campaign.orgId } : {}), campaignId, at, acknowledged: args.bestEffort !== true, ads: left.map((a) => ({ ad: adKey(a), reason: a.reason })) },
    }).catch((e) => log.warn('campaign_delete_audit_failed', { tenantId, campaignId, error: e instanceof Error ? e.message : String(e) }));
  }
  return { deleted, adsMayBeRunning: deleted ? left : [] };
}

/** How long a tenant's deletion waits for its ads, over all its campaigns. */
const TENANT_PAUSE_BUDGET_MS = 20_000;

/** A whole tenant is about to be erased: try to pause every ad it is running, while
 *  its ad connections still exist. Never throws and never blocks the erasure. */
export async function pauseTenantCampaignAds(storage: Storage, tenantId: string, actor?: string, budgetMs = TENANT_PAUSE_BUDGET_MS): Promise<void> {
  try {
    const rows = await listTenantDispatchRecords(tenantId);
    if (rows.length === 0) return;
    const deadline = Date.now() + budgetMs;
    for (const c of await listCampaigns(tenantId)) {
      if (!rows.some((r) => dispatchBelongsToCampaign(r, c.orgId, c.id, c.briefId))) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) { log.warn('tenant_delete_ads_pause_out_of_time', { tenantId, campaignId: c.id }); return; }
      await setCampaignStatus({ storage, budgetMs: remaining }, { tenantId, campaignId: c.id, status: c.status === 'completed' || c.status === 'archived' ? 'archived' : 'paused', ...(actor ? { actor } : {}) })
        .catch((e) => log.warn('tenant_delete_ads_not_paused', { tenantId, campaignId: c.id, error: e instanceof Error ? e.message : String(e) }));
    }
  } catch (e) {
    log.warn('tenant_delete_ads_not_paused', { tenantId, error: e instanceof Error ? e.message : String(e) });
  }
}

/** The ads adapter turned an ad on and then found its campaign stopped. Pause that ad;
 *  true when the platform confirmed it. `unanswered`: the platform never answered the
 *  activation, so it can still apply it after this pause reads "paused"; the ad is paused
 *  but never called confirmed. An ad not confirmed joins the campaign's list, so the
 *  page names it and offers the retry. */
export async function pauseLateLaunch(
  adapter: Pick<AdsAdapter, 'setDeliveryStatus'>,
  ad: { tenantId: string; campaignId: string; platform: AdPlatform; adAccountId: string; platformCampaignId: string; name?: string; unanswered?: boolean },
): Promise<boolean> {
  const r = await pauseOne(adapter, { platform: ad.platform, campaignId: ad.platformCampaignId, adAccountId: ad.adAccountId, ...(ad.name ? { name: ad.name } : {}) }, ad.campaignId);
  if (unconfirmedReason(r) === null && ad.unanswered !== true) return true;
  const entry: UnconfirmedAd = { platform: ad.platform, platformCampaignId: ad.platformCampaignId, adAccountId: ad.adAccountId, ...(ad.name ? { name: ad.name } : {}), reason: 'activated_late' };
  // With no record yet the page already says the ads may be running; a list of one would claim less.
  await mutateCampaign(ad.tenantId, ad.campaignId, (c) => (stopOf(c) !== null && c.adPause
    ? { ...c, adPause: { ...c.adPause, unconfirmed: [...c.adPause.unconfirmed.filter((u) => adKey(u) !== adKey(entry)), entry] } } : null))
    .catch((e) => log.error('campaign_late_launch_not_recorded', { tenantId: ad.tenantId, campaignId: ad.campaignId, ad: adKey(entry), error: e instanceof Error ? e.message : String(e) }));
  return false;
}
