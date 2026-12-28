/**
 * ADR 0961 D7 — the autopilot preflight: a typed, read-only checklist of what a
 * campaign still needs before the autopilot can run it. Never a silent skip:
 * every item names its status, and a blocking item stops the launch run at the
 * preflight stage instead of failing late.
 *
 * Each item reads its owner (the brief's validator and setup check, the
 * campaign's goal, the client's ad account). Items for owners that have not shipped yet (spend caps,
 * sending domains, consent topics, product images, eval status) are NOT
 * invented here; they join the closed id set when their owner lands.
 *
 * ADR 1154 D6 — the checks live here, in the campaign's owner, so the guided
 * flow's Launch step can read them when `campaign-autopilot` is off. The
 * autopilot imports them (`campaign-autopilot/preflight.ts` re-exports).
 *
 * @see docs/adr/0961-brief-to-launch-autopilot.md
 * @see docs/adr/1154-campaign-studio-guided-flow.md
 */
import { getBrief, validateBrief } from '../campaign-brief/briefService.js';
import { setupOf } from './agentTools.js';
import type { MarketingCampaign } from './types.js';
import { adAccountsForOrg } from '../../host/adsAdapter.js';
import { NODE_FEATURE_REQUIREMENTS } from '../../host/nodeFeatureRequirements.js';
import { getToggleDefault } from '../../host/featureToggles/registry.js';
import type { CampaignChannel } from '../campaign-brief/types.js';
import { runRegisteredPreflightChecks, type PreflightSourceStep, type RegisteredPreflightItem } from '../../host/campaignPreflight.js';

/** The closed set of checklist item ids (P0; `ad-account` P1). */
export const PREFLIGHT_ITEM_IDS = ['brief', 'brief-complete', 'brief-setup', 'ad-account', 'channel-features', 'goal'] as const;
export type PreflightItemId = (typeof PREFLIGHT_ITEM_IDS)[number];

export interface PreflightItem {
  id: PreflightItemId;
  status: 'ok' | 'missing' | 'warn';
  /** A blocking item that is not `ok` stops the launch run. */
  blocking: boolean;
  /** Machine codes naming what is missing (brief field names, setup slots). */
  missing?: string[];
  /** ADR 1246 D5 — the guided-flow step where this item is set (the Launch screen
   *  tags each passed item with it and links each failing one to it). */
  source?: PreflightSourceStep;
}

export interface PreflightResult {
  campaignId: string;
  /** True when no blocking item is outstanding. Decided by `items` only. */
  ready: boolean;
  items: PreflightItem[];
  /** ADR 1246 D5 — advisory checks sibling features register (pixel, spend cap,
   *  tracking tags): never blocking, each with its step and a fix link. Absent
   *  when none applies. */
  checks?: RegisteredPreflightItem[];
}

/** ADR 1246 D5 — the step each built-in item is set in. */
const ITEM_SOURCE: Readonly<Record<PreflightItemId, PreflightSourceStep>> = {
  'brief': 'brief', 'brief-complete': 'brief', 'brief-setup': 'brief',
  'ad-account': 'launch', 'channel-features': 'create', 'goal': 'plan',
};

/**
 * ISS-060 (setup leg) — the node each channel chain runs AFTER its approval gate
 * (`examples/workflow-chain-packs/campaign-channels`, `approve → <node>`; pinned
 * by `test/preflight-channel-features.test.ts`). The features that node reads
 * come from the one per-node table, `NODE_FEATURE_REQUIREMENTS`, never a copy.
 */
export const CHANNEL_POST_APPROVAL_NODE: Readonly<Record<CampaignChannel, string>> = {
  landing_page: 'feature.campaign-channels.nodes.publish-landing-page',
  ad_variants: 'feature.campaign-channels.nodes.publish-ad-variants',
  email_sequence: 'feature.campaign-channels.nodes.publish-email-sequence',
  creative_briefs: 'feature.campaign-channels.nodes.create-creative-briefs',
  social_posts: 'feature.campaign-channels.nodes.publish-social-posts',
  sms: 'feature.campaign-channels.nodes.publish-sms',
};

/**
 * Optional reads the checklist does not ask about: `campaign-brief` (every
 * channel already has its brief, the `brief` item), and ad variants' Documents,
 * which is only the fallback when there is no ad account (the `ad-account` item
 * already covers that case) and Campaign orchestration, which is on for any campaign.
 */
const NOT_ASKED: Readonly<Record<string, readonly string[]>> = {
  '*': ['campaign-brief'],
  'feature.campaign-channels.nodes.publish-ad-variants': ['documents', 'campaign-orchestration'],
};

/** What one enabled channel needs after approval: `required` reads fail the
 *  step when off; `optional` ones make it skip (no output for the spend). */
export function channelFeatureNeeds(channel: CampaignChannel): { required: string[]; optional: string[] } {
  const node = CHANNEL_POST_APPROVAL_NODE[channel];
  const entry = node ? NODE_FEATURE_REQUIREMENTS[node] : undefined;
  const skip = new Set([...(NOT_ASKED['*'] ?? []), ...(NOT_ASKED[node] ?? [])]);
  return {
    required: (entry?.required ?? []).filter((f) => !skip.has(f)),
    optional: (entry?.optional ?? []).filter((f) => !skip.has(f)),
  };
}

/** Whether a feature is on for the person asking (the route's or the run's subject). */
export type FeatureEnabled = (featureId: string) => Promise<boolean>;

/**
 * Run the checklist for one campaign. Pure read. `isEnabled` answers for the
 * caller's own subject, so the checklist names a channel whose feature is off
 * for THIS person before any run spends on it.
 */
export async function runPreflight(tenantId: string, campaign: MarketingCampaign, isEnabled: FeatureEnabled): Promise<PreflightResult> {
  const items: PreflightItem[] = [];
  const brief = campaign.briefId ? await getBrief(tenantId, campaign.briefId) : null;
  // A brief of another client is no brief for this campaign.
  const own = brief && brief.orgId === campaign.orgId ? brief : null;
  items.push(own ? { id: 'brief', status: 'ok', blocking: true } : { id: 'brief', status: 'missing', blocking: true });
  if (own) {
    const v = validateBrief(own);
    items.push(v.valid
      ? { id: 'brief-complete', status: 'ok', blocking: true }
      : { id: 'brief-complete', status: 'missing', blocking: true, missing: v.issues.map((i) => i.field) });
    const setup = setupOf(own);
    items.push(setup.ready
      ? { id: 'brief-setup', status: 'ok', blocking: false }
      : { id: 'brief-setup', status: 'warn', blocking: false, missing: setup.missing.map((m) => m.slot) });
    // P1 — a campaign with paid ads needs the CLIENT's own ad account (ADR 0921
    // D4: never a workspace or personal fallback). Only asked when the brief
    // enables ads; a connection that needs reconsent is named, not counted.
    if (own.channels.some((c) => c.enabled && c.type === 'ad_variants')) {
      const ads = await adAccountsForOrg(tenantId, campaign.orgId);
      // ADR 0167 (addition 2026-12-26) — connected is not chosen: without an account
      // on the campaign, approved ads become a document. True, and allowed, so it warns.
      const target = campaign.adTarget;
      items.push(ads.active.length > 0
        ? target && ads.active.includes(target.platform)
          ? { id: 'ad-account', status: 'ok', blocking: true }
          : { id: 'ad-account', status: 'warn', blocking: false, missing: [target ? `reconnect:${target.platform}` : 'choose_ad_account'] }
        : { id: 'ad-account', status: 'missing', blocking: true, ...(ads.inactive.length ? { missing: ads.inactive.map((p) => `reconnect:${p}`) } : {}) });
    }
    // ISS-060 — each enabled channel's post-approval feature. Without this, a
    // channel whose feature is off drafts (at the person's AI spend), raises an
    // approval card, and is skipped or refused only after the approval. A
    // required feature blocks the launch; an optional one (the channel would
    // skip) is a warning. Codes are `<channel>:<featureId>`.
    const required: string[] = [];
    const optional: string[] = [];
    const asked = new Map<string, Promise<boolean>>();
    const on = (f: string): Promise<boolean> => {
      let p = asked.get(f);
      // A feature with no toggle is always on (CMS, ADR 0027): the run
      // admission preflight drops it the same way (runInsert.ts).
      if (!p) { p = getToggleDefault(f) ? isEnabled(f).catch(() => false) : Promise.resolve(true); asked.set(f, p); }
      return p;
    };
    let any = false;
    for (const ch of own.channels) {
      if (!ch.enabled) continue;
      const needs = channelFeatureNeeds(ch.type);
      if (needs.required.length + needs.optional.length > 0) any = true;
      for (const f of needs.required) if (!(await on(f))) required.push(`${ch.type}:${f}`);
      for (const f of needs.optional) if (!(await on(f))) optional.push(`${ch.type}:${f}`);
    }
    if (any) {
      items.push(required.length > 0
        ? { id: 'channel-features', status: 'missing', blocking: true, missing: [...required, ...optional] }
        : optional.length > 0
          ? { id: 'channel-features', status: 'warn', blocking: false, missing: optional }
          : { id: 'channel-features', status: 'ok', blocking: true });
    }
  }
  items.push(campaign.goal ? { id: 'goal', status: 'ok', blocking: false } : { id: 'goal', status: 'warn', blocking: false });
  // The ad account is chosen on Plan; a missing connection is still the Launch step's.
  for (const i of items) i.source = i.missing?.includes('choose_ad_account') ? 'plan' : ITEM_SOURCE[i.id];
  // ADR 1246 D5 — the registered advisory checks. Non-blocking by contract, so they
  // never change `ready` (which gates the launch run).
  const checks = await runRegisteredPreflightChecks({ tenantId, orgId: campaign.orgId, campaignId: campaign.id, channels: campaign.channels ?? [] }, isEnabled);
  return {
    campaignId: campaign.id,
    ready: items.every((i) => !i.blocking || i.status === 'ok'),
    items,
    ...(checks.length > 0 ? { checks } : {}),
  };
}
