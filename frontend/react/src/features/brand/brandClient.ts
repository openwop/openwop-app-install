/**
 * Brand API client (ADR 0155). The Brand & Guardrails surface under
 * /host/openwop-app/brand/*. Reuses the shared client config
 * (`authedHeaders`/`fetchOpts`) — no bespoke fetch. Owns the small `orgs` read
 * the create form needs (per-feature, not a cross-feature import — the
 * priorityMatrixClient precedent).
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';

export const BRAND_CHANNELS = [
  'landing_page', 'ad_variants', 'email_sequence', 'creative_briefs', 'social_posts', 'sms',
] as const;
export type BrandChannel = (typeof BRAND_CHANNELS)[number];

export type BrandLockLevel = 'none' | 'partial' | 'full';

export interface BrandVoiceProfile {
  voice: string;
  guidelines: string;
  formalityLevel: number;
  samplePhrases: string[];
  avoidPhrases: string[];
  toneRegisters: Array<{ name: string; description: string; formalityLevel?: number; samplePhrases: string[]; avoidPhrases: string[] }>;
}
export interface BrandPositioning { tagline: string; elevatorPitch: string; differentiators: string[]; competitiveFrame: string }
export interface BrandKeyPhrases { approvedTaglines: string[]; valuePropositions: string[]; productDescriptors: string[]; bannedPhrases: string[] }
export interface ChannelVoiceRule { channel: BrandChannel; tone: string; formalityOverride?: number; maxLength?: number; samplePhrases: string[]; avoidPhrases: string[]   /** R2 review F6 — persona-scoped rule variants (survive edits via spread). */
  personaId?: string;
}
export interface BrandGovernance { lockLevel: BrandLockLevel; allowedEditors: string[]; requireApproval: boolean   /** R2 review F6 — typed so a future payload refactor can't silently drop it. */
  compliance?: { blockPublish: 'off' | 'critical' | 'threshold'; blockThreshold?: number };
}

/** ADR 0946 D4 — the server's `CreativeLocks`. Zones are percentages of the canvas;
 *  colours are `#hex`; an empty list means that facet is not locked. */
export interface BrandCreativeLocks {
  logo?: { required: boolean; zones: Array<{ x: number; y: number; w: number; h: number }>; minPx: number };
  textColours: string[];
  backgroundColours: string[];
  fonts: string[];
  overrideBounds: { maxScale: number; maxOffsetPct: number };
  requiredDisclaimer?: string;
}

export interface Brand {
  id: string;
  tenantId: string;
  orgId: string;
  name: string;
  description: string;
  status: 'active' | 'archived';
  parentBrandId?: string;
  voiceProfile: BrandVoiceProfile;
  positioning: BrandPositioning;
  keyPhrases: BrandKeyPhrases;
  channelVoiceRules: ChannelVoiceRule[];
  governance: BrandGovernance;
  /** ADR 0946 D4 — the visual rules the ad renderer enforces (BRD-01 editor). */
  creativeLocks?: BrandCreativeLocks;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface OrgRef { orgId: string; name: string }

/** The editable shape the create/update form posts (server fills the rest). */
export interface BrandInput {
  /** R2 BR-SP-5 — optimistic-concurrency guard (409 on mismatch). */
  expectedUpdatedAt?: string;
  orgId?: string;
  name?: string;
  description?: string;
  status?: 'active' | 'archived';
  /** BRD-09 — the parent brand's id; an empty string clears it. Same org only (server-checked). */
  parentBrandId?: string;
  voiceProfile?: Partial<BrandVoiceProfile>;
  positioning?: Partial<BrandPositioning>;
  keyPhrases?: Partial<BrandKeyPhrases>;
  channelVoiceRules?: ChannelVoiceRule[];
  governance?: Partial<BrandGovernance>;
  /** The whole object; `null` clears the rules. Needs governance-change authority. */
  creativeLocks?: BrandCreativeLocks | null;
}

/** Thrown when the `brand` toggle is OFF (the route 404s with "not enabled"). */
export class FeatureDisabledError extends Error {}

const base = `${config.baseUrl}/host/openwop-app/brand`;
const jsonHeaders = (): Record<string, string> => authedHeaders({ 'content-type': 'application/json' });

async function asJson<T>(res: Response, ctx: string): Promise<T> {
  if (!res.ok) {
    let detail = '';
    try { detail = ((await res.json()) as { message?: string })?.message ?? ''; } catch { /* non-JSON */ }
    if (res.status === 404 && /not enabled/i.test(detail)) throw new FeatureDisabledError(detail);
    const err = new Error(detail || `${ctx} returned ${res.status}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return (await res.json()) as T;
}

/** R3 BR-SP-7 — the guardrail-change audit trail finally gets a UI reader. */
export interface BrandAuditRow {
  auditId: string;
  actor: string;
  changedAt: string;
  changes: Array<{ field: string; from: unknown; to: unknown }>;
}
export async function getBrandAudit(brandId: string): Promise<BrandAuditRow[]> {
  const res = await fetch(`${base}/brands/${encodeURIComponent(brandId)}/audit`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ audit: BrandAuditRow[] }>(res, 'getBrandAudit')).audit;
}

/** Campaign Studio BRD-05 — one piece of text checked against a brand's rules. */
export type BrandCheckRule = 'banned' | 'banned-inherited' | 'avoid' | 'channel-avoid' | 'casual' | 'length';
export interface BrandCheckIssue {
  category: 'banned-phrase' | 'formality' | 'length' | 'voice';
  severity: 'error' | 'warning' | 'info';
  description: string;
  suggestion?: string;
  rule?: BrandCheckRule;
  phrase?: string;
  words?: string[];
  /** `[start, end)` offsets into the text that was sent. */
  spans?: Array<{ start: number; end: number }>;
  /** The brand's own sample phrases, offered in place of an avoided one. */
  alternatives?: string[];
}
export interface BrandCheck {
  report: { deterministicScore: number; issues: BrandCheckIssue[]; hasBannedPhrase: boolean; passesThreshold: boolean; checkedAt: string };
  /** What the score looked at: the channel asked for, whether the brand has a rule for it, and how many bans came from a parent brand. */
  checked: { channel: BrandChannel | null; channelRule: boolean; inheritedBanned: number };
}
export async function checkBrandText(brandId: string, input: { content: string; channel?: BrandChannel }): Promise<BrandCheck> {
  const res = await fetch(`${base}/brands/${encodeURIComponent(brandId)}/check`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) }));
  return asJson<BrandCheck>(res, 'checkBrandText');
}

// ── BRD-02 (ADR 1291) — import rules from a guide or website, for review ──

/** The fields an import may propose (the server's `IMPORT_FIELDS`). */
export const IMPORT_FIELDS = [
  'voiceProfile.voice', 'voiceProfile.guidelines', 'voiceProfile.formalityLevel', 'voiceProfile.samplePhrases', 'voiceProfile.avoidPhrases',
  'positioning.tagline', 'positioning.elevatorPitch', 'positioning.competitiveFrame', 'positioning.differentiators',
  'keyPhrases.approvedTaglines', 'keyPhrases.valuePropositions', 'keyPhrases.productDescriptors', 'keyPhrases.bannedPhrases',
] as const;
export type ImportField = (typeof IMPORT_FIELDS)[number];
/** The file types the server reads (`IMPORT_FILE_TYPES`), and the extensions to offer. */
export const IMPORT_FILE_ACCEPT = '.pdf,.docx,.pptx,.odt,.odp,.txt,.md,application/pdf,text/plain,text/markdown';
export const IMPORT_FILE_MAX_BYTES = 10 * 1024 * 1024;

export interface BrandRuleProposal {
  id: string;
  brandId: string;
  importId: string;
  field: ImportField;
  value: string | number;
  quote: string;
  source: { kind: 'url'; url: string; title?: string } | { kind: 'file'; name: string };
  status: 'pending' | 'deciding' | 'accepted' | 'rejected';
  createdAt: string;
  decidedAt?: string;
  alreadyPresent?: boolean;
}
export interface BrandImportResult {
  importId: string;
  proposals: BrandRuleProposal[];
  dropped: { invalid: number; unquoted: number; duplicate: number; overLimit: number };
  truncated: boolean;
}

/** A picked file as base64, with no data-URL prefix. */
export function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => { const url = String(r.result ?? ''); resolve(url.slice(url.indexOf(',') + 1)); };
    r.onerror = () => reject(r.error ?? new Error('The file could not be read.'));
    r.readAsDataURL(file);
  });
}

export async function importBrandRules(brandId: string, source: { url: string } | { fileName: string; contentType: string; contentBase64: string }): Promise<BrandImportResult> {
  const res = await fetch(`${base}/brands/${encodeURIComponent(brandId)}/import`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(source) }));
  return asJson<BrandImportResult>(res, 'importBrandRules');
}

export async function listBrandRuleProposals(brandId: string, status?: 'pending'): Promise<BrandRuleProposal[]> {
  const q = status ? `?status=${status}` : '';
  const res = await fetch(`${base}/brands/${encodeURIComponent(brandId)}/proposals${q}`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ proposals: BrandRuleProposal[] }>(res, 'listBrandRuleProposals')).proposals;
}

export async function decideBrandRuleProposal(brandId: string, proposalId: string, decision: 'accept' | 'reject'): Promise<{ proposal: BrandRuleProposal; brand?: Brand }> {
  const res = await fetch(`${base}/brands/${encodeURIComponent(brandId)}/proposals/${encodeURIComponent(proposalId)}/${decision}`, fetchOpts({ method: 'POST', headers: jsonHeaders() }));
  return asJson<{ proposal: BrandRuleProposal; brand?: Brand }>(res, 'decideBrandRuleProposal');
}

export async function listBrands(orgId?: string): Promise<Brand[]> {
  const suffix = orgId ? `/brands?orgId=${encodeURIComponent(orgId)}` : '/brands';
  const res = await fetch(`${base}${suffix}`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ brands: Brand[] }>(res, 'listBrands')).brands;
}

export async function getBrand(id: string): Promise<Brand> {
  const res = await fetch(`${base}/brands/${encodeURIComponent(id)}`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ brand: Brand }>(res, 'getBrand')).brand;
}

export async function createBrand(input: BrandInput): Promise<Brand> {
  const res = await fetch(`${base}/brands`, fetchOpts({ method: 'POST', headers: jsonHeaders(), body: JSON.stringify(input) }));
  return (await asJson<{ brand: Brand }>(res, 'createBrand')).brand;
}

export async function updateBrand(id: string, patch: BrandInput): Promise<Brand> {
  const res = await fetch(`${base}/brands/${encodeURIComponent(id)}`, fetchOpts({ method: 'PATCH', headers: jsonHeaders(), body: JSON.stringify(patch) }));
  return (await asJson<{ brand: Brand }>(res, 'updateBrand')).brand;
}

export async function deleteBrand(id: string): Promise<void> {
  const res = await fetch(`${base}/brands/${encodeURIComponent(id)}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  await asJson<{ deleted: boolean }>(res, 'deleteBrand');
}

export async function listOrgs(): Promise<OrgRef[]> {
  const res = await fetch(`${config.baseUrl}/host/openwop-app/orgs`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ orgs: OrgRef[] }>(res, 'listOrgs')).orgs;
}

// ── ADR 0399 OQ-1 — brand custom fonts (ad renderer) ─────────────────────────

export type BrandFontRole = 'sans' | 'serif';
export interface BrandFontMeta { role: BrandFontRole; family: string; sizeBytes: number; licenseAttested: boolean; attestedBy: string; createdAt: string }

export async function listBrandFonts(brandId: string): Promise<BrandFontMeta[]> {
  const res = await fetch(`${base}/brands/${encodeURIComponent(brandId)}/fonts`, fetchOpts({ headers: authedHeaders() }));
  return (await asJson<{ fonts: BrandFontMeta[] }>(res, 'listBrandFonts')).fonts;
}

export async function uploadBrandFont(brandId: string, role: BrandFontRole, contentBase64: string, licenseAttested: boolean): Promise<BrandFontMeta> {
  const res = await fetch(`${base}/brands/${encodeURIComponent(brandId)}/fonts/${role}`, fetchOpts({ method: 'PUT', headers: jsonHeaders(), body: JSON.stringify({ contentBase64, licenseAttested }) }));
  return (await asJson<{ font: BrandFontMeta }>(res, 'uploadBrandFont')).font;
}

export async function deleteBrandFont(brandId: string, role: BrandFontRole): Promise<void> {
  const res = await fetch(`${base}/brands/${encodeURIComponent(brandId)}/fonts/${role}`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok && res.status !== 204) await asJson(res, 'deleteBrandFont');
}
