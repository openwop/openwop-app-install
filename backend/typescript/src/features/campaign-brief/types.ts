/**
 * Personas & Campaign Brief entity types (ADR 0156) — the second layer of the
 * Campaign Studio cluster (docs/campaign-studio-prd.md). A `Persona` is a
 * content-targeting archetype (buyer stage, pain points, objections) — DISTINCT
 * from a CRM contact (a real person). A `CampaignBrief` gathers product + persona
 * + brand + channels into one workspace and holds the generated messaging kernel.
 *
 * @see docs/adr/0156-campaign-studio-personas-brief.md
 */

/** Buyer awareness stage (MyndHyve parity) — calibrates content depth + CTA. */
export const BUYER_STAGES = ['unaware', 'problem_aware', 'solution_aware', 'product_aware'] as const;
export type BuyerStage = (typeof BUYER_STAGES)[number];

/** The Campaign Studio channels (aligned with ADR 0155/0157). ADR 1347 D9 (GEN-02)
 *  added `sms`, the sixth: texts saved as SMS templates, never sent by the channel. */
export const CAMPAIGN_CHANNELS = [
  'landing_page', 'ad_variants', 'email_sequence', 'creative_briefs', 'social_posts', 'sms',
] as const;
export type CampaignChannel = (typeof CAMPAIGN_CHANNELS)[number];

/** A content-targeting persona. Tenant+org scoped; optionally tied to a brand. */
export interface Persona {
  id: string;
  tenantId: string;
  orgId: string;
  name: string;
  /** Job title / role (e.g. "Operations Director"). */
  role: string;
  buyerStage: BuyerStage;
  painPoints: string[];
  objections: string[];
  goals: string[];
  /** CMP-04 — what this persona needs to see before believing a claim (a case study
   *  in their industry, a number from an independent source, a named customer).
   *  Absent on a persona saved before the field existed: read it as none. */
  proofNeeds?: string[];
  /** CMP-04 — words and phrases this persona uses for the problem, so copy can
   *  speak in them. Absent on an older persona: read it as none. */
  language?: string[];
  /** Free-form audience notes (industry, seniority, context). */
  demographics: string;
  /** Optional association to a Brand (ADR 0155). */
  brandId?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** One channel slot on a brief — enabled flag + open per-channel config. */
export interface BriefChannel {
  type: CampaignChannel;
  enabled: boolean;
  /** Open per-channel config (ad platforms, email sequence type…); typed in 0157. */
  config: Record<string, unknown>;
}

/** A campaign spend plan (campaign gap plan §5C C8). Minor currency units,
 *  mirroring the ads adapter's `dailyBudgetMinor`. Advisory — enforcement is
 *  the adapter's spend gate (§5B B3) + the pacing chain (C7). */
export interface BriefBudget {
  /** Total plan for the campaign, minor units. */
  totalMinor?: number;
  /** ISO-4217, display-only (the store never converts). */
  currency?: string;
  /** Per-channel plan lines, minor units, keyed by channel type. */
  perChannel?: Partial<Record<CampaignChannel, number>>;
}

/** The UTM schema stamped onto outbound URLs at publish time (feeds the C5
 *  attribution join — utm_campaign is the deterministic key). */
export interface BriefUtm {
  source?: string;
  medium?: string;
  campaign?: string;
  term?: string;
  content?: string;
}

/** Messaging parameters the user sets (steer generation). */
export interface BriefMessaging {
  primaryValueProp: string;
  toneOverride: string;
  proofPoints: string[];
  ctaStrategy: string;
}

/** CMP-06 (ADR 1274) — a buyer's objection and the answer every channel gives. */
export interface KernelObjection {
  objection: string;
  response: string;
}

/** The messaging kernel — the shared strategic foundation every channel echoes. */
export interface MessagingKernel {
  headline: string;
  supportingStatement: string;
  proofPoints: string[];
  primaryCta: string;
  secondaryCta: string;
  tone: string;
  /** Optional per-channel tone overrides keyed by channel type. */
  channelTones: Partial<Record<CampaignChannel, string>>;
  /** CMP-06 (ADR 1274) — the objections every channel answers the same way. Absent
   *  on a kernel made before they existed. */
  objections?: KernelObjection[];
  /** CMP-06 — who last wrote this kernel by hand (absent: it is generated output). */
  editedBy?: string;
  /** KB document ids the kernel was grounded in (citation tracing). */
  sourceDocIds: string[];
  generatedAt: string;
}

/** CMP-05 (ADR 1273) — what the campaign offers, in the brief's own words. Every
 *  generator reads it through the campaign context and may state only these terms. */
export interface BriefOffer {
  /** The promise: the result the buyer gets. */
  promise: string;
  /** The price, minor units of `currency` (ISO 4217). Absent: no price is stated. */
  price?: { amountMinor: number; currency: string; note?: string };
  /** Bonuses that come with the offer; a value is in the price's currency. */
  bonuses: Array<{ name: string; valueMinor?: number }>;
  guarantee: string;
  /** Why act now. A deadline is a calendar date (YYYY-MM-DD) the person set. */
  urgency?: { deadline?: string; note: string };
  /** What removes the buyer's risk (a free trial, pay later, cancel any time). */
  riskReversal: string;
}

export type BriefStatus = 'draft' | 'validated' | 'confirmed';

/** A campaign brief — the workspace that holds all generated assets' context. */
export interface CampaignBrief {
  id: string;
  tenantId: string;
  orgId: string;
  name: string;
  objective: string;
  brandId?: string;
  personaIds: string[];
  kbCollectionId?: string;
  /** ADR 0355 P5 — competitor names to differentiate against in generation
   *  (prompt block + a QA guard that drafts never parrot their claims). */
  competitors?: string[];
  /** ADR 0351 Phase 2 — how generation treats KB grounding. `off` = skip
   *  retrieval; `best-effort` (default) = ground when possible, proceed
   *  otherwise; `strict` = FAIL CLOSED when retrieval is unavailable or
   *  coverage is `none` (never a silently ungrounded draft). */
  groundingPolicy?: 'off' | 'best-effort' | 'strict';
  /** Product the campaign is about. */
  productName: string;
  productDescription: string;
  industryVertical: string;
  /** CMP-02 — the buying stage THIS campaign speaks to. When set it is the stage
   *  the copy is written for, whatever stage each persona carries (a persona is
   *  reused across campaigns; a campaign targets one stage). Absent: each
   *  persona's own stage applies, as before the field existed. */
  buyerStage?: BuyerStage;
  /** CMP-05 (ADR 1273) — the offer; absent until a person sets one. */
  offer?: BriefOffer;
  channels: BriefChannel[];
  messaging: BriefMessaging;
  /** Spend plan (C8). */
  budget?: BriefBudget;
  /** UTM schema for outbound URLs (C8 — feeds C5's attribution join). */
  utm?: BriefUtm;
  status: BriefStatus;
  kernel?: MessagingKernel;
  /** True when the brief changed after a kernel was generated (regen needed). */
  kernelStale: boolean;
  /** ADR 1020 D8 — the run whose generated kernel is waiting for approval (set when
   *  generate-kernel stages one, cleared when a kernel is saved). Bookkeeping only:
   *  the kernel itself is never written before its approval. The brief GET route
   *  reports it as `pendingKernelRunId` only while that run still waits. */
  kernelReview?: { runId: string; requestedAt: string };
  /** Monotonic content revision (campaign gap plan §5B B4). Rows written before
   *  versioning read back as 1. */
  version?: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** ADR 1246 D7 — the editor's autosaved working copy. It is NOT the brief:
   *  writing it never changes the brief's content, status, version or kernel,
   *  so it cannot demote a confirmed brief or mark its core message stale.
   *  Saving it is a separate, explicit update that also clears it. */
  draft?: BriefDraft;
}

type BriefDraftKey = 'name' | 'objective' | 'brandId' | 'personaIds' | 'kbCollectionId' | 'groundingPolicy' | 'competitors'
  | 'productName' | 'productDescription' | 'industryVertical' | 'buyerStage' | 'channels' | 'messaging' | 'budget' | 'utm' | 'offer';
/** The content fields an autosaved draft holds (the brief's editable content);
 *  a field the editor cleared is null. */
export type BriefDraftFields = { [K in BriefDraftKey]?: CampaignBrief[K] | null };

/** ADR 1246 D7 — an autosaved working copy of a brief, written beside it. */
export interface BriefDraft {
  fields: BriefDraftFields;
  /** The brief `version` the draft was written against: a later version means
   *  the brief changed under it (another editor, or the Strategist). */
  baseVersion: number;
  savedAt: string;
}

/** An immutable brief revision snapshot (the CMS `PageVersion` precedent). */
export interface BriefVersion {
  versionId: string;
  tenantId: string;
  orgId: string;
  briefId: string;
  /** The brief `version` this snapshot captured. */
  version: number;
  snapshot: {
    name: string;
    objective: string;
    brandId?: string;
    personaIds: string[];
    /** Evidence context; absent from revisions captured before this was recorded. */
    kbCollectionId?: string;
    groundingPolicy?: CampaignBrief['groundingPolicy'];
    competitors?: string[];
    productName: string;
    productDescription: string;
    industryVertical: string;
    /** CMP-02; absent from revisions captured before the field existed. */
    buyerStage?: BuyerStage;
    channels: BriefChannel[];
    messaging: BriefMessaging;
    budget?: BriefBudget;
    utm?: BriefUtm;
    status: BriefStatus;
    kernel?: MessagingKernel;
  };
  actor: string;
  at: string;
  /** Monotonic tiebreaker for same-millisecond snapshots. */
  seq: number;
}

/** A validation finding from `brief.validate`. */
export interface BriefValidationIssue {
  field: string;
  message: string;
}

export interface BriefValidationResult {
  valid: boolean;
  issues: BriefValidationIssue[];
  /** The enabled channel types (drives the orchestration fan-out in 0158). */
  enabledChannels: CampaignChannel[];
  /** CMP-02 — things worth fixing that do not stop the brief (a claim with no
   *  source to check it against). Present only when there is at least one;
   *  never affects `valid`. */
  warnings?: BriefValidationIssue[];
}

export const EMPTY_MESSAGING: BriefMessaging = {
  primaryValueProp: '', toneOverride: '', proofPoints: [], ctaStrategy: '',
};

/** A brief seeds one slot per channel, all disabled until the user enables them. */
export function defaultChannels(): BriefChannel[] {
  return CAMPAIGN_CHANNELS.map((type) => ({ type, enabled: false, config: {} }));
}
