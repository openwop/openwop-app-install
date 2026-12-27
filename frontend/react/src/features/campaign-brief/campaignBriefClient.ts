/**
 * Campaign Brief API client (ADR 0156). Personas + campaign briefs under
 * /host/openwop-app/campaign-brief/*. Reuses the shared client config; owns
 * the small `orgs` + `brands` reads the forms need (per-feature, not a
 * cross-feature import — the strategy/priority-matrix precedent).
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';

export const BUYER_STAGES = ['unaware', 'problem_aware', 'solution_aware', 'product_aware'] as const;
export type BuyerStage = (typeof BUYER_STAGES)[number];
export const CAMPAIGN_CHANNELS = ['landing_page', 'ad_variants', 'email_sequence', 'creative_briefs', 'social_posts', 'sms'] as const;
export type CampaignChannel = (typeof CAMPAIGN_CHANNELS)[number];

export interface Persona {
  id: string; tenantId: string; orgId: string; name: string; role: string;
  buyerStage: BuyerStage; painPoints: string[]; objections: string[]; goals: string[];
  /** CMP-04 — absent on a persona saved before these fields existed. */
  proofNeeds?: string[]; language?: string[];
  demographics: string; brandId?: string; createdBy: string; createdAt: string; updatedAt: string;
}
export interface PersonaInput {
  orgId?: string; name?: string; role?: string; buyerStage?: BuyerStage;
  painPoints?: string[]; objections?: string[]; goals?: string[]; proofNeeds?: string[]; language?: string[]; demographics?: string; brandId?: string;
}

export interface BriefChannel { type: CampaignChannel; enabled: boolean; config: Record<string, unknown> }
export interface BriefMessaging { primaryValueProp: string; toneOverride: string; proofPoints: string[]; ctaStrategy: string }
export interface BriefBudget { totalMinor?: number; currency?: string; perChannel?: Partial<Record<CampaignChannel, number>> }
export interface BriefUtm { source?: string; medium?: string; campaign?: string; term?: string; content?: string }
export interface MessagingKernel {
  headline: string; supportingStatement: string; proofPoints: string[]; primaryCta: string; secondaryCta: string;
  tone: string; channelTones: Record<string, string>; sourceDocIds: string[]; generatedAt: string;
  /** CMP-06 (ADR 1274) — the objections every channel answers the same way. */
  objections?: Array<{ objection: string; response: string }>;
  /** CMP-06 — who last wrote the core by hand; absent for generated output. */
  editedBy?: string;
}
/** CMP-06 — what a person writes when editing the core (the host sets the rest). */
export type KernelEdit = Pick<MessagingKernel, 'headline' | 'supportingStatement' | 'proofPoints' | 'primaryCta' | 'secondaryCta' | 'tone' | 'objections'>;
export type GroundingPolicy = 'off' | 'best-effort' | 'strict';

/** CMP-05 (ADR 1273) — what the campaign offers. Money is minor units of `price.currency`. */
export interface BriefOffer {
  promise: string;
  price?: { amountMinor: number; currency: string; note?: string };
  bonuses: Array<{ name: string; valueMinor?: number }>;
  guarantee: string;
  /** `deadline` is a calendar date, YYYY-MM-DD. */
  urgency?: { deadline?: string; note: string };
  riskReversal: string;
}

export interface CampaignBrief {
  id: string; tenantId: string; orgId: string; name: string; objective: string;
  brandId?: string; personaIds: string[]; kbCollectionId?: string;
  /** ADR 0351 P2 — off | best-effort | strict (strict fails generation closed). */
  groundingPolicy?: GroundingPolicy;
  /** ADR 0355 P5 — names to differentiate against in generation. */
  competitors?: string[];
  productName: string; productDescription: string; industryVertical: string;
  /** CMP-02 — the buying stage this campaign speaks to; absent = each persona's own. */
  buyerStage?: BuyerStage;
  channels: BriefChannel[]; messaging: BriefMessaging; budget?: BriefBudget; utm?: BriefUtm; status: 'draft' | 'validated' | 'confirmed';
  /** CMP-05 (ADR 1273) — the offer; absent until someone sets one. */
  offer?: BriefOffer;
  kernel?: MessagingKernel; kernelStale: boolean; version?: number; createdBy: string; createdAt: string; updatedAt: string;
  /** ADR 1154 — a generated kernel waiting for its approval gate. */
  kernelReview?: { runId: string; requestedAt: string };
  /** ADR 1246 D7 — the editor's autosaved working copy. Never the brief itself. */
  draft?: BriefDraft;
}
type BriefDraftKey = 'name' | 'objective' | 'brandId' | 'personaIds' | 'kbCollectionId' | 'groundingPolicy' | 'competitors'
  | 'productName' | 'productDescription' | 'industryVertical' | 'buyerStage' | 'channels' | 'messaging' | 'budget' | 'utm' | 'offer';
export type BriefDraftFields = BriefDraft['fields'];
/** ADR 1246 D7 — an autosaved working copy, written beside the brief. */
export interface BriefDraft {
  /** Every content field; one the editor cleared is null. */
  fields: { [K in BriefDraftKey]?: CampaignBrief[K] | null };
  /** The brief version the draft was written against. */
  baseVersion: number;
  savedAt: string;
}
export interface BriefInput {
  orgId?: string; name?: string; objective?: string; brandId?: string; personaIds?: string[]; kbCollectionId?: string;
  groundingPolicy?: GroundingPolicy;
  competitors?: string[];
  productName?: string; productDescription?: string; industryVertical?: string;
  /** CMP-02 — null clears it. */
  buyerStage?: BuyerStage | null;
  channels?: BriefChannel[]; messaging?: Partial<BriefMessaging>; budget?: BriefBudget | null; utm?: BriefUtm | null; status?: 'draft' | 'validated' | 'confirmed';
  /** CMP-05 — null clears the offer. */
  offer?: BriefOffer | null;
  /** ADR 1246 D7 — null clears the autosaved draft in the same write (Save). */
  draft?: null;
}
export interface ValidationResult {
  valid: boolean; issues: Array<{ field: string; message: string }>; enabledChannels: CampaignChannel[];
  /** CMP-02 — non-blocking findings (a claim with no source); absent when there are none. */
  warnings?: Array<{ field: string; message: string }>;
}

export interface OrgRef { orgId: string; name: string }
export interface BrandRef { id: string; name: string; orgId: string }

export class FeatureDisabledError extends Error {}

const base = `${config.baseUrl}/host/openwop-app/campaign-brief`;
const jsonHeaders = (): Record<string, string> => authedHeaders({ 'content-type': 'application/json' });

async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) {
    let detail = '';
    try { detail = ((await res.json()) as { message?: string })?.message ?? ''; } catch { /* non-JSON */ }
    if (res.status === 404 && /not enabled/i.test(detail)) throw new FeatureDisabledError(detail);
    throw new Error(detail || `${ctx} returned ${res.status}`);
  }
  return (await res.json()) as T;
}

// ── personas ──
export async function listPersonas(orgId?: string): Promise<Persona[]> {
  const suffix = orgId ? `/personas?orgId=${encodeURIComponent(orgId)}` : '/personas';
  return (await asJson<{ personas: Persona[] }>(await fetch(`${base}${suffix}`, fetchOpts({ headers: authedHeaders() })), 'listPersonas')).personas;
}
export async function createPersona(input: PersonaInput): Promise<Persona> {
  return (await asJson<{ persona: Persona }>(await fetch(`${base}/personas`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) })), 'createPersona')).persona;
}
export async function updatePersona(id: string, patch: PersonaInput): Promise<Persona> {
  return (await asJson<{ persona: Persona }>(await fetch(`${base}/personas/${encodeURIComponent(id)}`, fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify(patch) })), 'updatePersona')).persona;
}
export async function deletePersona(id: string): Promise<void> {
  await asJson<{ deleted: boolean }>(await fetch(`${base}/personas/${encodeURIComponent(id)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() })), 'deletePersona');
}

// ── briefs ──
export async function listBriefs(orgId?: string): Promise<CampaignBrief[]> {
  const suffix = orgId ? `/briefs?orgId=${encodeURIComponent(orgId)}` : '/briefs';
  return (await asJson<{ briefs: CampaignBrief[] }>(await fetch(`${base}${suffix}`, fetchOpts({ headers: authedHeaders() })), 'listBriefs')).briefs;
}
/** ADR 1020 D8 — the run whose generated kernel waits for approval, or null. The
 *  kernel is saved to the brief only when it is approved, so while it waits the
 *  brief itself has no (new) kernel to show. */
export async function getPendingKernelRun(briefId: string): Promise<string | null> {
  const body = await asJson<{ pendingKernelRunId?: string }>(await fetch(`${base}/briefs/${encodeURIComponent(briefId)}`, fetchOpts({ headers: authedHeaders() })), 'getBrief');
  return typeof body.pendingKernelRunId === 'string' && body.pendingKernelRunId ? body.pendingKernelRunId : null;
}
/** ADR 1246 P6 — one brief by id (the campaign's Brief step). */
export async function getBrief(id: string): Promise<CampaignBrief> {
  return (await asJson<{ brief: CampaignBrief }>(await fetch(`${base}/briefs/${encodeURIComponent(id)}`, fetchOpts({ headers: authedHeaders() })), 'getBrief')).brief;
}
export async function createBrief(input: BriefInput): Promise<CampaignBrief> {
  return (await asJson<{ brief: CampaignBrief }>(await fetch(`${base}/briefs`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) })), 'createBrief')).brief;
}
export async function updateBrief(id: string, patch: BriefInput): Promise<CampaignBrief> {
  return (await asJson<{ brief: CampaignBrief }>(await fetch(`${base}/briefs/${encodeURIComponent(id)}`, fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify(patch) })), 'updateBrief')).brief;
}
/** CMP-06 — the brief or its core changed since the edit began (a 409). */
export class KernelConflictError extends Error {}
/** CMP-06 (ADR 1274 D2) — write the core message by hand. Holds only while the brief is
 *  still `expectedVersion` and its core still the one edited (`expectedKernelAt`). */
export async function putKernel(id: string, body: { kernel: KernelEdit; expectedVersion: number; expectedKernelAt: string | null }): Promise<CampaignBrief> {
  const res = await fetch(`${base}/briefs/${encodeURIComponent(id)}/kernel`, fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify(body) }));
  if (res.status === 409) throw new KernelConflictError('conflict');
  return (await asJson<{ brief: CampaignBrief }>(res, 'putKernel')).brief;
}
/** ADR 1246 D7 — autosave: write the editor's working copy beside the brief.
 *  The brief itself (content, status, version, kernel) is never changed by this. */
export async function saveBriefDraft(id: string, fields: BriefInput): Promise<CampaignBrief> {
  return (await asJson<{ brief: CampaignBrief }>(await fetch(`${base}/briefs/${encodeURIComponent(id)}/draft`, fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify(fields) })), 'saveBriefDraft')).brief;
}
/** ADR 1246 D7 — drop the autosaved draft; the brief is untouched. */
export async function discardBriefDraft(id: string): Promise<CampaignBrief> {
  return (await asJson<{ brief: CampaignBrief }>(await fetch(`${base}/briefs/${encodeURIComponent(id)}/draft`, fetchOpts({ method: 'DELETE', headers: authedHeaders() })), 'discardBriefDraft')).brief;
}
export async function duplicateBrief(id: string, name?: string): Promise<CampaignBrief> {
  return (await asJson<{ brief: CampaignBrief }>(await fetch(`${base}/briefs/${encodeURIComponent(id)}/duplicate`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(name ? { name } : {}) })), 'duplicateBrief')).brief;
}
export async function deleteBrief(id: string): Promise<void> {
  await asJson<{ deleted: boolean }>(await fetch(`${base}/briefs/${encodeURIComponent(id)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() })), 'deleteBrief');
}
export async function validateBriefById(id: string): Promise<ValidationResult> {
  return asJson<ValidationResult>(await fetch(`${base}/briefs/${encodeURIComponent(id)}/validate`, fetchOpts({ method: 'POST', headers: jsonHeaders() })), 'validateBrief');
}

// ── composed reads the forms need ──
export async function listOrgs(): Promise<OrgRef[]> {
  return (await asJson<{ orgs: OrgRef[] }>(await fetch(`${config.baseUrl}/host/openwop-app/orgs`, fetchOpts({ headers: authedHeaders() })), 'listOrgs')).orgs;
}
export async function listBrands(orgId?: string): Promise<BrandRef[]> {
  const suffix = orgId ? `/brands?orgId=${encodeURIComponent(orgId)}` : '/brands';
  // R2 CB-SP-6 — only feature-OFF reads as "no brands" (optional association);
  // a 500/network failure THROWS like every other read here. The old catch-all
  // made a blip render "No brand — voice/guardrails off" as fact.
  try {
    return (await asJson<{ brands: BrandRef[] }>(await fetch(`${config.baseUrl}/host/openwop-app/brand${suffix}`, fetchOpts({ headers: authedHeaders() })), 'listBrands')).brands;
  } catch (e) {
    if (e instanceof FeatureDisabledError) return [];
    throw e;
  }
}

/** R2 CB-SP-1/CB-R2-2 — the tiny cross-feature read the delete confirm and the
 *  handoff chip need: which campaign (if any) was finalized from a brief. The
 *  per-feature-read precedent (listOrgs/listBrands above), never an import from
 *  the orchestration feature. */
/** The campaign a brief is linked to. Since ADR 0941 every brief gets a DRAFT
 *  campaign at ignition, so `finalized` is what says whether it was finalized. */
export async function findCampaignForBrief(orgId: string, briefId: string): Promise<{ id: string; name: string; finalized: boolean } | null> {
  const res = await asJson<{ campaigns: Array<{ id: string; name: string; briefId: string; finalizedAt?: string }> }>(
    await fetch(`${config.baseUrl}/host/openwop-app/campaign-orchestration/campaigns?orgId=${encodeURIComponent(orgId)}`, fetchOpts({ headers: authedHeaders() })), 'findCampaignForBrief');
  const hit = res.campaigns.find((c) => c.briefId === briefId);
  return hit ? { id: hit.id, name: hit.name, finalized: typeof hit.finalizedAt === 'string' && hit.finalizedAt.length > 0 } : null;
}

/** The Brief Strategist agent id the chat deep-link scopes to (ADR 0058). */
export const BRIEF_STRATEGIST_AGENT = 'vendor.openwop-app.campaign-brief.agents.brief-strategist';

// ── ADR 0403 — market intel (VOC evidence · angles · hook bank · targeting) ──

export const VOC_SENTIMENTS = ['pain', 'desire', 'objection', 'praise'] as const;
export type VocSentiment = (typeof VOC_SENTIMENTS)[number];

export interface VocEvidence {
  id: string; briefId: string; orgId: string;
  quote: string;
  sourceRef: { documentId: string; sourceKind: 'kb' | 'notebook' | 'web' | 'manual'; locator: string; contentHash: string };
  theme: string; sentiment: VocSentiment; personaHint?: string;
  createdBy: string; createdAt: string;
}

export interface AdAngle {
  id: string; briefId: string; orgId: string;
  claim: string; positioningLens: string; proofRefs: string[];
  hookVariants: Array<{ text: string; format: string }>;
  createdBy: string; createdAt: string;
}

export const HOOK_STATUSES = ['candidate', 'tested', 'rejected', 'retired'] as const;
export type HookStatus = (typeof HOOK_STATUSES)[number];

export interface Hook {
  id: string; orgId: string; text: string; format: string; angleId?: string;
  /** ADR 1270 — the brief whose copy bank wrote this line (a copy-bank line has no angle). */
  briefId?: string;
  status: HookStatus; metricRef?: string; createdBy: string; createdAt: string; updatedAt: string;
  /** ADR-1347 — set while the line is `rejected`: why, and the reviewer's note. */
  verdict?: { reasonCode: string; note?: string; decidedAt: string };
}

export const TARGETING_PLATFORMS = ['meta', 'google', 'linkedin', 'tiktok'] as const;
export type TargetingPlatform = (typeof TARGETING_PLATFORMS)[number];

export interface TargetingPack {
  id: string; briefId: string; orgId: string; platform: TargetingPlatform;
  audiences: string[]; interests: string[]; keywords: string[];
  rationale: string; evidenceRefs: string[]; createdBy: string; createdAt: string; updatedAt: string;
}

export async function listVocEvidence(briefId: string, filter?: { sentiment?: VocSentiment; theme?: string }): Promise<VocEvidence[]> {
  const params = new URLSearchParams();
  if (filter?.sentiment) params.set('sentiment', filter.sentiment);
  if (filter?.theme) params.set('theme', filter.theme);
  const qs = params.toString();
  return (await asJson<{ evidence: VocEvidence[] }>(await fetch(`${base}/briefs/${encodeURIComponent(briefId)}/voc${qs ? `?${qs}` : ''}`, fetchOpts({ headers: authedHeaders() })), 'listVocEvidence')).evidence;
}
export async function deleteVocEvidence(briefId: string, evidenceId: string): Promise<void> {
  const res = await fetch(`${base}/briefs/${encodeURIComponent(briefId)}/voc/${encodeURIComponent(evidenceId)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok) {
    let detail = '';
    try { detail = ((await res.json()) as { message?: string })?.message ?? ''; } catch { /* non-JSON */ }
    throw new Error(detail || `deleteVocEvidence returned ${res.status}`);
  }
}

export async function listAngles(briefId: string): Promise<AdAngle[]> {
  return (await asJson<{ angles: AdAngle[] }>(await fetch(`${base}/briefs/${encodeURIComponent(briefId)}/angles`, fetchOpts({ headers: authedHeaders() })), 'listAngles')).angles;
}
export async function deleteAngle(briefId: string, angleId: string): Promise<void> {
  const res = await fetch(`${base}/briefs/${encodeURIComponent(briefId)}/angles/${encodeURIComponent(angleId)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok) throw new Error(`deleteAngle returned ${res.status}`);
}

export async function listHooks(orgId: string, status?: HookStatus): Promise<Hook[]> {
  const params = new URLSearchParams({ orgId });
  if (status) params.set('status', status);
  return (await asJson<{ hooks: Hook[] }>(await fetch(`${base}/hooks?${params.toString()}`, fetchOpts({ headers: authedHeaders() })), 'listHooks')).hooks;
}
export async function promoteHook(hookId: string, orgId: string, status: HookStatus, metricRef?: string): Promise<Hook> {
  return (await asJson<{ hook: Hook }>(await fetch(`${base}/hooks/${encodeURIComponent(hookId)}/promote`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ orgId, status, ...(metricRef ? { metricRef } : {}) }) })), 'promoteHook')).hook;
}

// ── ADR 1270 P2 — the brief's copy bank ──
/** A copy-bank format (the run asks for `headlines`, `subheads` and `ctas`). */
export const COPY_BANK_FORMATS = ['headline', 'subhead', 'cta'] as const;
export type CopyBankFormat = (typeof COPY_BANK_FORMATS)[number];
export interface CopyBankShortfall { format: string; requested: number; got: number; dropped: Record<string, number> }
export interface CopyBankLastRun {
  runId: string; status: string; createdAt: string;
  requested?: Record<string, number>; complete?: boolean; shortfall?: CopyBankShortfall[];
  error?: { code: string; message: string };
}
export interface CopyBankState {
  lines: Hook[];
  lastRun: CopyBankLastRun | null;
  kernel: { approved: boolean; stale: boolean };
  maxPerFormat: number;
}
export interface CopyBankCounts { headlines: number; subheads: number; ctas: number }

export async function getCopyBank(briefId: string): Promise<CopyBankState> {
  return asJson<CopyBankState>(await fetch(`${base}/briefs/${encodeURIComponent(briefId)}/copy-bank`, fetchOpts({ headers: authedHeaders() })), 'getCopyBank');
}
/** Starts a run, or returns the identical one started moments ago (`reused`). */
export async function startCopyBank(briefId: string, counts: CopyBankCounts): Promise<{ runId: string | null; reused: boolean }> {
  return asJson<{ runId: string | null; reused: boolean }>(await fetch(`${base}/briefs/${encodeURIComponent(briefId)}/copy-bank`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(counts) })), 'startCopyBank');
}

// ── ADR 1272 — start a brief from a web page or a document ─────────────────
export interface SeedPersonaProposal { name: string; role: string; buyerStage: string; painPoints: string[]; objections: string[]; sourceDocIds: string[] }
export interface BriefSeedsProposals { personas: SeedPersonaProposal[]; productSummary: string; competitors: string[]; sources: Array<{ documentId: string; title: string }> }
export interface BriefSeedsLastRun { runId: string; status: string; createdAt: string; proposals?: BriefSeedsProposals; error?: { code: string; message: string; provider?: string } }
export interface BriefSeedsState { lastRun: BriefSeedsLastRun | null; version: number }
export type BriefSeedsSource = { url: string; title?: string } | { contentBase64: string; contentType: string; title: string };
export interface BriefSeedsChoice { runId: string; version: number; personas: number[]; productSummary: boolean; competitors: number[] }

export async function getBriefSeeds(briefId: string): Promise<BriefSeedsState> {
  return asJson<BriefSeedsState>(await fetch(`${base}/briefs/${encodeURIComponent(briefId)}/seeds`, fetchOpts({ headers: authedHeaders() })), 'getBriefSeeds');
}
/** Stores the source and starts the run, or returns the run the same source started moments ago (`reused`). */
export async function startBriefSeeds(briefId: string, source: BriefSeedsSource): Promise<{ runId: string | null; reused: boolean }> {
  return asJson<{ runId: string | null; reused: boolean }>(await fetch(`${base}/briefs/${encodeURIComponent(briefId)}/seeds`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(source) })), 'startBriefSeeds');
}
/** Applies the chosen proposals; the server re-reads them from the run. */
export async function applyBriefSeeds(briefId: string, choice: BriefSeedsChoice): Promise<{ brief: CampaignBrief; personas: Persona[] }> {
  return asJson<{ brief: CampaignBrief; personas: Persona[] }>(await fetch(`${base}/briefs/${encodeURIComponent(briefId)}/seeds/apply`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(choice) })), 'applyBriefSeeds');
}

export async function listTargetingPacks(briefId: string): Promise<TargetingPack[]> {
  return (await asJson<{ packs: TargetingPack[] }>(await fetch(`${base}/briefs/${encodeURIComponent(briefId)}/targeting`, fetchOpts({ headers: authedHeaders() })), 'listTargetingPacks')).packs;
}
export async function deleteTargetingPack(briefId: string, platform: TargetingPlatform): Promise<void> {
  const res = await fetch(`${base}/briefs/${encodeURIComponent(briefId)}/targeting/${encodeURIComponent(platform)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok) throw new Error(`deleteTargetingPack returned ${res.status}`);
}
