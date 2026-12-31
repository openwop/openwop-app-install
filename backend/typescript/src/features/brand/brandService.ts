/**
 * Brand service (ADR 0155). Owns the `Brand` entity — CRUD on the generic
 * `DurableCollection` (no schema migration), tenant + org keyed for CTI-1
 * isolation. Every read/write is tenant-scoped; a foreign-tenant id reads `null`
 * (fail-closed, the route maps that to a uniform 404 — no existence leak).
 *
 * Pure domain logic only — RBAC + toggle gating live in routes.ts; the compliance
 * scorer + voice resolver are pure library fns in scoring.ts (Phase 2).
 *
 * @see docs/adr/0155-campaign-studio-brand-guardrails.md
 */

import { randomUUID } from 'node:crypto';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { getGovernancePolicy } from '../../host/governanceService.js';
import { createLogger } from '../../observability/logger.js';
import { OpenwopError } from '../../types.js';
import { cleanContent, cleanString, contentUrl, optionalCleanContent, optionalCleanString } from '../../host/boundedStrings.js';
import {
  BRAND_CHANNELS,
  BRAND_COLOR_KEYS,
  GENERATOR_OWNED_TOKENS,
  THEMEABLE_TOKENS,
  DEFAULT_GOVERNANCE,
  EMPTY_KEY_PHRASES,
  EMPTY_POSITIONING,
  EMPTY_VOICE_PROFILE,
  type Brand,
  type BrandChannel,
  type BrandColorKey,
  type BrandCreativeLocks,
  type BrandGovernance,
  type BrandIdentity,
  type BrandTheme,
  type BrandKeyPhrases,
  type BrandPositioning,
  type BrandVoiceProfile,
  type ChannelVoiceRule,
  type ToneRegister,
} from './types.js';

import { purgeBrandFonts } from './brandFonts.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { ERASED, freeTextMentionForms, mentionsSubject } from '../../host/subjectErasureRedaction.js';
import { subjectEraserRowGuard } from '../../host/subjectErasure.js';

const brands = new DurableCollection<Brand>('brand:brand', (b) => `${b.tenantId}::${b.id}`);
declareCollection('brand:brand', { // ADR 1169 P2
  owner: 'brand', description: 'One brand of an org: identity, voice profile, positioning, key phrases, channel voice rules, governance (with the allowed editors), creative locks and an optional parent brand', tenantKey: 'id-prefix', rowKey: { kind: 'tenant-id', separator: '::' }, pii: ['createdBy', 'governance.allowedEditors'], erasure: 'eraser', eraser: 'eraseBrandSubject', retention: { kind: 'permanent', reason: 'org configuration, kept until the brand is deleted' }, references: [{ field: 'parentBrandId', target: 'brand:brand', onDelete: 'unlink' }],
});

const log = createLogger('brand.service');

const NAME_MAX = 160;
const TEXT_MAX = 4000;
const PHRASE_MAX = 400;
const LIST_MAX = 100; // max items in any string-list field

/** Caller-supplied brand shape (everything optional except name/orgId on create). */
export interface BrandInput {
  /** R2 BR-SP-5 — optimistic-concurrency guard: reject (409) if the brand's
   *  updatedAt no longer matches. Absent = legacy unconditional write. */
  expectedUpdatedAt?: string;
  name?: unknown;
  description?: unknown;
  parentBrandId?: unknown;
  voiceProfile?: unknown;
  positioning?: unknown;
  keyPhrases?: unknown;
  channelVoiceRules?: unknown;
  governance?: unknown;
  identity?: unknown;
  /** ADR 0946 D4 — `null` clears the locks. */
  creativeLocks?: unknown;
  status?: unknown;
}

const strList = (raw: unknown, max = PHRASE_MAX): string[] => {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, LIST_MAX)
    .map((v) => cleanString(v, max))
    .filter((v) => v.length > 0);
};

const clampFormality = (raw: unknown, fallback = 3): number => {
  const n = Math.round(Number(raw));
  return Number.isFinite(n) && n >= 1 && n <= 5 ? n : fallback;
};

const optFormality = (raw: unknown): number | undefined => {
  if (raw === undefined || raw === null) return undefined;
  const n = Math.round(Number(raw));
  return Number.isFinite(n) && n >= 1 && n <= 5 ? n : undefined;
};

function sanitizeToneRegister(raw: unknown): ToneRegister | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const name = cleanString(r.name, NAME_MAX);
  if (!name) return null;
  return {
    name,
    description: cleanString(r.description, TEXT_MAX),
    formalityLevel: optFormality(r.formalityLevel),
    samplePhrases: strList(r.samplePhrases),
    avoidPhrases: strList(r.avoidPhrases),
  };
}

function sanitizeVoiceProfile(raw: unknown): BrandVoiceProfile {
  if (!raw || typeof raw !== 'object') return { ...EMPTY_VOICE_PROFILE };
  const v = raw as Record<string, unknown>;
  return {
    voice: cleanString(v.voice, TEXT_MAX),
    guidelines: cleanString(v.guidelines, TEXT_MAX),
    formalityLevel: clampFormality(v.formalityLevel),
    samplePhrases: strList(v.samplePhrases),
    avoidPhrases: strList(v.avoidPhrases),
    toneRegisters: Array.isArray(v.toneRegisters)
      ? v.toneRegisters.slice(0, LIST_MAX).map(sanitizeToneRegister).filter((t): t is ToneRegister => t !== null)
      : [],
  };
}

function sanitizePositioning(raw: unknown): BrandPositioning {
  if (!raw || typeof raw !== 'object') return { ...EMPTY_POSITIONING };
  const p = raw as Record<string, unknown>;
  return {
    tagline: cleanString(p.tagline, NAME_MAX),
    elevatorPitch: cleanString(p.elevatorPitch, TEXT_MAX),
    differentiators: strList(p.differentiators),
    competitiveFrame: cleanString(p.competitiveFrame, TEXT_MAX),
  };
}

function sanitizeKeyPhrases(raw: unknown): BrandKeyPhrases {
  if (!raw || typeof raw !== 'object') return { ...EMPTY_KEY_PHRASES };
  const k = raw as Record<string, unknown>;
  return {
    approvedTaglines: strList(k.approvedTaglines),
    valuePropositions: strList(k.valuePropositions),
    productDescriptors: strList(k.productDescriptors),
    bannedPhrases: strList(k.bannedPhrases),
  };
}

const CHANNEL_SET = new Set<string>(BRAND_CHANNELS);

function sanitizeChannelRules(raw: unknown): ChannelVoiceRule[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ChannelVoiceRule[] = [];
  // ADR 0354 P4 — a channel may now carry PERSONA-bound variants beside its
  // generic rule, so dedupe on (channel, personaId) and size the cap for them.
  for (const item of raw.slice(0, BRAND_CHANNELS.length * 4)) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const channel = cleanString(r.channel, 40);
    const personaId = typeof r.personaId === 'string' && r.personaId.trim() ? cleanString(r.personaId, 120) : undefined;
    const dedupeKey = `${channel}::${personaId ?? ''}`;
    if (!CHANNEL_SET.has(channel) || seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const maxLengthN = Number(r.maxLength);
    out.push({
      ...(personaId ? { personaId } : {}),
      channel: channel as BrandChannel,
      tone: cleanString(r.tone, NAME_MAX),
      formalityOverride: optFormality(r.formalityOverride),
      maxLength: Number.isFinite(maxLengthN) && maxLengthN > 0 ? Math.round(maxLengthN) : undefined,
      samplePhrases: strList(r.samplePhrases),
      avoidPhrases: strList(r.avoidPhrases),
    });
  }
  return out;
}

export function sanitizeGovernance(raw: unknown): BrandGovernance {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_GOVERNANCE };
  const g = raw as Record<string, unknown>;
  const lockLevel = g.lockLevel === 'partial' || g.lockLevel === 'full' ? g.lockLevel : 'none';
  const bp = (g.compliance as Record<string, unknown> | undefined)?.blockPublish;
  const bt = (g.compliance as Record<string, unknown> | undefined)?.blockThreshold;
  return {
    lockLevel,
    allowedEditors: strList(g.allowedEditors, NAME_MAX),
    requireApproval: g.requireApproval === true,
    ...(bp === 'critical' || bp === 'threshold'
      ? { compliance: { blockPublish: bp, ...(typeof bt === 'number' && Number.isFinite(bt) ? { blockThreshold: Math.max(0, Math.min(100, Math.floor(bt))) } : {}) } }
      : {}),
  };
}

// ── Creative locks (ADR 0946 D4) ─────────────────────────────────────────────
// The renderer compares these against its resolved `#hex` tokens and font
// families, so colours are hex only (lowercased) and fonts are family names.

const LOCK_HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const LOCK_LIST_MAX = 24;
const pct = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null);

function lockColours(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((c): c is string => typeof c === 'string' && LOCK_HEX.test(c.trim())).map((c) => c.trim().toLowerCase()))].slice(0, LOCK_LIST_MAX);
}

/** A closed-world creative-locks facet, or undefined when absent/cleared.
 *  Out-of-range numbers fall back to the renderer's own bounds (scale 1.25,
 *  offset 10%), never to "unbounded". */
export function sanitizeCreativeLocks(raw: unknown): BrandCreativeLocks | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const l = raw as Record<string, unknown>;
  const b = (l.overrideBounds && typeof l.overrideBounds === 'object' ? l.overrideBounds : {}) as Record<string, unknown>;
  const maxScale = typeof b.maxScale === 'number' && Number.isFinite(b.maxScale) && b.maxScale >= 1 && b.maxScale <= 1.25 ? b.maxScale : 1.25;
  const maxOffsetPct = typeof b.maxOffsetPct === 'number' && Number.isFinite(b.maxOffsetPct) && b.maxOffsetPct >= 0 && b.maxOffsetPct <= 10 ? b.maxOffsetPct : 10;
  const out: BrandCreativeLocks = {
    textColours: lockColours(l.textColours),
    backgroundColours: lockColours(l.backgroundColours),
    fonts: [...new Set(strList(l.fonts, FONT_MAX).filter((f) => FONT_STACK.test(f)))].slice(0, LOCK_LIST_MAX),
    overrideBounds: { maxScale, maxOffsetPct },
  };
  const logo = l.logo && typeof l.logo === 'object' ? l.logo as Record<string, unknown> : null;
  if (logo) {
    const zones = (Array.isArray(logo.zones) ? logo.zones : []).slice(0, 8).flatMap((z) => {
      if (!z || typeof z !== 'object') return [];
      const r = z as Record<string, unknown>;
      const [x, y, w, h] = [pct(r.x), pct(r.y), pct(r.w), pct(r.h)];
      return x !== null && y !== null && w !== null && h !== null && w > 0 && h > 0 && x + w <= 100 && y + h <= 100 ? [{ x, y, w, h }] : [];
    });
    const minPx = typeof logo.minPx === 'number' && Number.isFinite(logo.minPx) ? Math.max(0, Math.min(2000, Math.round(logo.minPx))) : 0;
    out.logo = { required: logo.required === true, zones, minPx };
  }
  const disclaimer = cleanString(l.requiredDisclaimer, TEXT_MAX);
  if (disclaimer) out.requiredDisclaimer = disclaimer;
  return out;
}

// ── Identity facet (ADR 0170) ────────────────────────────────────────────────
// These values are injected into `:root` AND inlined into a serve-time `<style>`
// block (Phase 5), so the validators below double as CSS-injection controls:
// every accepted value is free of `;{}<>()`-style CSS metacharacters.

const ASSET_MAX = 8192; // a small `data:` SVG favicon fits; raster logos use a URL (Phase 8 media)
const COLOR_MAX = 64;
const FONT_MAX = 200;
const ASSET_DATA = /^data:image\/(svg\+xml|png|x-icon|vnd\.microsoft\.icon|jpeg|webp)[;,]/i;
// Function-form color: inner charset has NO `(`/`;`/`{`/`}`/`<`/`>`, so nesting/injection is impossible.
const COLOR_FN = /^(rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\([a-z0-9%.,/\s+-]*\)$/i;
const COLOR_HEX = /^#[0-9a-f]{3,8}$/i;
const COLOR_WORD = new Set(['transparent', 'currentcolor', 'inherit']);
const FONT_STACK = /^[a-z0-9 ,"'._-]+$/i; // family names + fallbacks only — no CSS metacharacters

/** A CSS-safe color string, or '' if it isn't one (rejects injection vectors). */
function safeColor(raw: unknown): string {
  const v = cleanString(raw, COLOR_MAX);
  if (!v) return '';
  if (COLOR_HEX.test(v) || COLOR_FN.test(v) || COLOR_WORD.has(v.toLowerCase())) return v;
  return '';
}

/** A CSS-safe font-family stack, or '' (no metacharacters). */
function safeFontStack(raw: unknown): string {
  const v = cleanString(raw, FONT_MAX);
  return v && FONT_STACK.test(v) ? v : '';
}

/** A bounded asset URL: https / root-relative / small `data:image` only. */
function safeBrandAsset(raw: unknown): string {
  const v = cleanContent(raw, ASSET_MAX, 'asset');
  if (!v) return '';
  if (ASSET_DATA.test(v)) return v; // safe image data URI (favicon SVG, etc.)
  return contentUrl(v, ASSET_MAX, 'asset'); // https / mailto / relative; dangerous schemes → ''
}

/** Drop empty-string keys so an identity object never stores blanks. */
function compact<T extends Record<string, unknown>>(obj: T): Partial<T> | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(obj)) {
    if (val === undefined || val === '' || (Array.isArray(val) && val.length === 0)) continue;
    out[k] = val;
  }
  return Object.keys(out).length ? (out as Partial<T>) : undefined;
}

/** Sanitize the visual-identity facet (ADR 0170). Returns `undefined` when absent
 *  so the facet is omitted entirely rather than stored as an empty husk. */
const THEMEABLE = new Set<string>(THEMEABLE_TOKENS);
/** Contrast-bearing tokens are generator-owned (ADR 0510 §5 — see types.ts). */
const CONTRAST_CRITICAL = new Set<string>(GENERATOR_OWNED_TOKENS);
const enumOr = <T extends string>(v: unknown, allowed: readonly T[]): T | undefined =>
  typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : undefined;

/** Advanced-tier override map: ONLY allowlisted tokens, each value CSS-grammar-safe
 *  (these are injected to `:root` at runtime, so this is a security control). */
function sanitizeOverrideMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!THEMEABLE.has(k) || CONTRAST_CRITICAL.has(k)) continue; // closed allowlist; contrast roles remain generator-owned
    const c = safeColor(v);
    if (c) out[k] = c;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Sanitize the generative theme inputs (ADR 0171): seeds via the CSS-grammar color
 *  guard, scalars enum-clamped, the override map allowlisted + value-validated. */
export function sanitizeTheme(raw: unknown): BrandTheme | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const t = raw as Record<string, unknown>;
  const ov = (t.override && typeof t.override === 'object' ? t.override : {}) as Record<string, unknown>;
  const override = compact({ light: sanitizeOverrideMap(ov.light), dark: sanitizeOverrideMap(ov.dark) });
  return compact({
    defaultMode: enumOr(t.defaultMode, ['system', 'light', 'dark'] as const),
    accentSeed: safeColor(t.accentSeed),
    neutralSeed: safeColor(t.neutralSeed),
    secondarySeed: safeColor(t.secondarySeed),
    contrastLevel: enumOr(t.contrastLevel, ['standard', 'medium', 'high'] as const),
    radius: enumOr(t.radius, ['sm', 'md', 'lg'] as const),
    density: enumOr(t.density, ['compact', 'comfortable'] as const),
    motion: enumOr(t.motion, ['calm', 'lively', 'subtle'] as const), // ADR 1029 D6
    override,
  }) as BrandTheme | undefined;
}

function sanitizeIdentity(raw: unknown): BrandIdentity | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;

  const wordmarkRaw = (r.wordmark && typeof r.wordmark === 'object' ? r.wordmark : {}) as Record<string, unknown>;
  const wordmark = compact({
    pre: cleanContent(wordmarkRaw.pre, NAME_MAX, 'wordmark.pre'),
    emphasis: cleanContent(wordmarkRaw.emphasis, NAME_MAX, 'wordmark.emphasis'),
    sub: cleanContent(wordmarkRaw.sub, NAME_MAX, 'wordmark.sub'),
  });

  const logoRaw = (r.logo && typeof r.logo === 'object' ? r.logo : {}) as Record<string, unknown>;
  const logo = compact({
    markSrc: safeBrandAsset(logoRaw.markSrc),
    lockupSrc: safeBrandAsset(logoRaw.lockupSrc),
    faviconSrc: safeBrandAsset(logoRaw.faviconSrc),
    markSrcDark: safeBrandAsset(logoRaw.markSrcDark),
    lockupSrcDark: safeBrandAsset(logoRaw.lockupSrcDark),
  });

  const colorsRaw = (r.colors && typeof r.colors === 'object' ? r.colors : {}) as Record<string, unknown>;
  const colors: Partial<Record<BrandColorKey, string>> = {};
  for (const key of BRAND_COLOR_KEYS) {
    const c = safeColor(colorsRaw[key]);
    if (c) colors[key] = c;
  }

  const typoRaw = (r.typography && typeof r.typography === 'object' ? r.typography : {}) as Record<string, unknown>;
  const typography = compact({
    serif: safeFontStack(typoRaw.serif),
    sans: safeFontStack(typoRaw.sans),
    mono: safeFontStack(typoRaw.mono),
    fontsHref: contentUrl(typoRaw.fontsHref, ASSET_MAX, 'fontsHref'),
  });

  const domainsRaw = (r.domains && typeof r.domains === 'object' ? r.domains : {}) as Record<string, unknown>;
  const domains = compact({
    primaryDomain: cleanString(domainsRaw.primaryDomain, NAME_MAX),
    homeUrl: contentUrl(domainsRaw.homeUrl, TEXT_MAX, 'homeUrl'),
    repoUrl: contentUrl(domainsRaw.repoUrl, TEXT_MAX, 'repoUrl'),
  });

  const policyRaw = (r.chromePolicy && typeof r.chromePolicy === 'object' ? r.chromePolicy : {}) as Record<
    string,
    unknown
  >;
  const chromePolicy = compact({
    showPoweredBy: typeof policyRaw.showPoweredBy === 'boolean' ? policyRaw.showPoweredBy : undefined,
    customFooter: cleanContent(policyRaw.customFooter, TEXT_MAX, 'customFooter'),
    customCopyright: cleanContent(policyRaw.customCopyright, NAME_MAX, 'customCopyright'),
  });

  const identity = compact({
    productName: optionalCleanContent(r.productName, NAME_MAX, 'productName'),
    wordmark,
    tagline: optionalCleanContent(r.tagline, NAME_MAX, 'tagline'),
    footerText: optionalCleanContent(r.footerText, TEXT_MAX, 'footerText'),
    appFooterText: optionalCleanContent(r.appFooterText, TEXT_MAX, 'appFooterText'),
    instanceName: optionalCleanContent(r.instanceName, NAME_MAX, 'instanceName'),
    assistantName: optionalCleanContent(r.assistantName, NAME_MAX, 'assistantName'),
    documentTitle: optionalCleanContent(r.documentTitle, NAME_MAX, 'documentTitle'),
    logo,
    colors: Object.keys(colors).length ? colors : undefined,
    typography,
    theme: sanitizeTheme(r.theme),
    domains,
    chromePolicy,
  });
  // ADR 1107 D4 — a stored '' clears a line the build set, so `compact` may not drop it.
  if (typeof r.appFooterText === 'string' && !r.appFooterText.trim()) return { ...(identity as BrandIdentity | undefined), appFooterText: '' };
  return identity as BrandIdentity | undefined;
}

const tenantKey = (tenantId: string, id: string): string => `${tenantId}::${id}`;

/** List the tenant's brands (bounded prefix scan — never a cross-tenant `.list()`). */
/**
 * `updatedAt` is the optimistic-concurrency token (`expectedUpdatedAt`, R2
 * BR-SP-5), so every save MUST move it. A millisecond clock does not: two saves
 * in the same millisecond produced the same token, and a stale editor holding
 * the first one passed the check and silently overwrote the second edit (the
 * flaky `brand-route` BR-SP-5 test was this, not test noise). Strictly
 * increasing: now, or one millisecond past the previous value.
 */
export function nextUpdatedAt(previous: string | undefined, now: number = Date.now()): string {
  const prev = previous ? Date.parse(previous) : Number.NaN;
  return new Date(Number.isFinite(prev) && prev >= now ? prev + 1 : now).toISOString();
}

export async function listBrands(tenantId: string, orgId?: string): Promise<Brand[]> {
  const all = await brands.listByPrefix(`${tenantId}::`);
  const scoped = orgId ? all.filter((b) => b.orgId === orgId) : all;
  return scoped.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Get one brand by id, tenant-scoped. Foreign tenant → `null` (no leak). */
export async function getBrand(tenantId: string, brandId: string): Promise<Brand | null> {
  const b = await brands.get(tenantKey(tenantId, brandId));
  return b && b.tenantId === tenantId ? b : null;
}

export async function createBrand(
  tenantId: string,
  orgId: string,
  createdBy: string,
  input: BrandInput,
  /** From a caller that may repeat itself, so that the repeat finds the brand it made. */
  id: string = randomUUID(),
): Promise<Brand> {
  const name = cleanString(input.name, NAME_MAX);
  if (!name) throw new OpenwopError('validation_error', 'A brand name is required.', 400, { field: 'name' });
  const now = new Date().toISOString();
  const identity = sanitizeIdentity(input.identity);
  const creativeLocks = sanitizeCreativeLocks(input.creativeLocks);
  const parentBrandId = optionalCleanString(input.parentBrandId, NAME_MAX);
  if (parentBrandId) await assertParentInOrg(tenantId, orgId, id, parentBrandId);
  const brand: Brand = {
    id,
    tenantId,
    orgId,
    name,
    description: cleanString(input.description, TEXT_MAX),
    status: input.status === 'archived' ? 'archived' : 'active',
    parentBrandId,
    voiceProfile: sanitizeVoiceProfile(input.voiceProfile),
    positioning: sanitizePositioning(input.positioning),
    keyPhrases: sanitizeKeyPhrases(input.keyPhrases),
    channelVoiceRules: sanitizeChannelRules(input.channelVoiceRules),
    governance: sanitizeGovernance(input.governance),
    ...(identity ? { identity } : {}),
    ...(creativeLocks ? { creativeLocks } : {}),
    createdBy,
    createdAt: now,
    updatedAt: now,
  };
  await brands.put(brand);
  // BRAND-CODE-7 — the audit trail is best-effort: an audit-write failure must
  // never 500 a mutation that already applied. Still awaited (happy path stays
  // ordered before the response); a failure logs at warn.
  try { await recordBrandAudit(tenantId, brand.id, createdBy, null, brand); }
  catch (e) { log.warn('brand audit write failed (create) — mutation applied, trail incomplete', { brandId: brand.id, error: e instanceof Error ? e.message : String(e) }); }
  return brand;
}

/** Ensure a brand with a FIXED id exists (idempotent create) — for reserved
 *  host-level brands like the app brand (`brand:host-app`, ADR 0170). Returns the
 *  EXISTING brand unchanged when present, so a super-admin's edits are never
 *  clobbered on a redeploy (the frozen-once-edited guarantee). Shares every
 *  sanitizer with `createBrand`; the brand store stays owned by this service. */
export async function ensureBrand(
  tenantId: string,
  orgId: string,
  brandId: string,
  createdBy: string,
  input: BrandInput,
): Promise<Brand> {
  const existing = await getBrand(tenantId, brandId);
  if (existing) {
    if (existing.orgId !== orgId) throw new OpenwopError('conflict', 'This brand id belongs to another organization.', 409, { brandId });
    return existing;
  }
  const now = new Date().toISOString();
  const identity = sanitizeIdentity(input.identity);
  const brand: Brand = {
    id: brandId,
    tenantId,
    orgId,
    name: cleanString(input.name, NAME_MAX) || 'Brand',
    description: cleanString(input.description, TEXT_MAX),
    status: 'active',
    voiceProfile: sanitizeVoiceProfile(input.voiceProfile),
    positioning: sanitizePositioning(input.positioning),
    keyPhrases: sanitizeKeyPhrases(input.keyPhrases),
    channelVoiceRules: sanitizeChannelRules(input.channelVoiceRules),
    governance: sanitizeGovernance(input.governance),
    ...(identity ? { identity } : {}),
    createdBy,
    createdAt: now,
    updatedAt: now,
  };
  if (!(await brands.putIfAbsent(brand))) {
    const winner = await getBrand(tenantId, brandId);
    if (!winner || winner.orgId !== orgId) throw new OpenwopError('conflict', 'The brand changed while it was being created.', 409, { brandId });
    return winner;
  }
  return brand;
}

/** Patch a brand. Only the provided top-level fields are replaced (whole-field). */
export async function updateBrand(
  tenantId: string,
  brandId: string,
  input: BrandInput,
  actor = 'editor',
): Promise<Brand | null> {
  const existing = await getBrand(tenantId, brandId);
  if (!existing) return null;
  // R2 BR-SP-5 — optimistic-concurrency precondition: the editor seeds from
  // its list-fetch-time row and each facet replaces wholesale, so a stale
  // save silently clobbered a concurrent edit (including its invisible
  // fields). An `expectedUpdatedAt` mismatch is a 409, never a clobber.
  if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== existing.updatedAt) {
    throw new OpenwopError('conflict', 'This brand changed since you opened it — reload and reapply your edits.', 409, { brandId, expected: input.expectedUpdatedAt, actual: existing.updatedAt });
  }
  if (input.parentBrandId !== undefined) {
    const parent = optionalCleanString(input.parentBrandId, NAME_MAX);
    if (parent && parent !== existing.parentBrandId) await assertParentInOrg(tenantId, existing.orgId, existing.id, parent);
  }
  const next: Brand = {
    ...existing,
    name: input.name !== undefined ? cleanString(input.name, NAME_MAX) || existing.name : existing.name,
    description: input.description !== undefined ? cleanString(input.description, TEXT_MAX) : existing.description,
    status: input.status === 'archived' ? 'archived' : input.status === 'active' ? 'active' : existing.status,
    parentBrandId:
      input.parentBrandId !== undefined ? optionalCleanString(input.parentBrandId, NAME_MAX) : existing.parentBrandId,
    voiceProfile: input.voiceProfile !== undefined ? sanitizeVoiceProfile(input.voiceProfile) : existing.voiceProfile,
    positioning: input.positioning !== undefined ? sanitizePositioning(input.positioning) : existing.positioning,
    keyPhrases: input.keyPhrases !== undefined ? sanitizeKeyPhrases(input.keyPhrases) : existing.keyPhrases,
    channelVoiceRules:
      input.channelVoiceRules !== undefined ? sanitizeChannelRules(input.channelVoiceRules) : existing.channelVoiceRules,
    governance: input.governance !== undefined ? sanitizeGovernance(input.governance) : existing.governance,
    updatedAt: nextUpdatedAt(existing.updatedAt),
  };
  // Identity facet (ADR 0170): whole-field replace when provided; a provided value
  // that sanitizes away clears it. `...existing` already carried any prior identity.
  if (input.identity !== undefined) {
    const nextIdentity = sanitizeIdentity(input.identity);
    if (nextIdentity) next.identity = nextIdentity;
    else delete next.identity;
  }
  // ADR 0946 D4 — creative locks: whole-field replace; null or garbage clears.
  if (input.creativeLocks !== undefined) {
    const nextLocks = sanitizeCreativeLocks(input.creativeLocks);
    if (nextLocks) next.creativeLocks = nextLocks;
    else delete next.creativeLocks;
  }
  if (!(await brands.compareAndSwap(existing, next))) {
    throw new OpenwopError('conflict', 'This brand changed while it was being saved. Reload and reapply your edits.', 409, { brandId });
  }
  // BRAND-CODE-7 — best-effort audit (see createBrand).
  try { await recordBrandAudit(tenantId, next.id, actor, existing, next); }
  catch (e) { log.warn('brand audit write failed (update) — mutation applied, trail incomplete', { brandId: next.id, error: e instanceof Error ? e.message : String(e) }); }
  return next;
}

/** Delete a brand. Returns false when the id is absent/foreign-tenant. */
export async function deleteBrand(tenantId: string, brandId: string): Promise<boolean> {
  const existing = await getBrand(tenantId, brandId);
  if (!existing) return false;
  // ADR 1169 — unlink child brands first (a failure leaves the parent, retryable).
  for (const child of await brands.listByPrefix(`${tenantId}::`)) {
    if (child.tenantId !== tenantId || child.parentBrandId !== brandId) continue;
    const { parentBrandId: _parent, ...rest } = child;
    await brands.put({ ...rest, updatedAt: new Date().toISOString() });
  }
  const deleted = await brands.delete(tenantKey(tenantId, brandId));
  // CS-DATA-7 — purge the brand's audit trail with it (tenant-erasure-friendly:
  // no orphaned `brand:audit` rows outliving the entity they describe). Best-effort.
  try {
    for (const row of await brandAudit.listByPrefix(`${tenantId}:${brandId}:`)) {
      await brandAudit.delete(`${row.tenantId}:${row.brandId}:${row.auditId}`);
    }
  } catch (e) {
    log.warn('brand audit purge on delete failed — orphaned audit rows may remain', { brandId, error: e instanceof Error ? e.message : String(e) });
  }
  // ADR 1291 — the brand's imported rule proposals go with it. Lazy: that module imports this one.
  try { await (await import('./ruleImport.js')).deleteBrandRuleProposals(tenantId, brandId); }
  catch (e) { log.warn('brand rule proposal purge on delete failed — orphaned proposal rows may remain', { brandId, error: e instanceof Error ? e.message : String(e) }); }
  // ADR 0399 OQ-1 (C1) — the brand's custom fonts die with it (no orphan rows).
  try { await purgeBrandFonts(tenantId, brandId); }
  catch (e) { log.warn('brand font purge on delete failed — orphaned font rows may remain', { brandId, error: e instanceof Error ? e.message : String(e) }); }
  // ADR 1193 — a workspace pointing at this brand falls back to the app brand (the
  // read already fails closed; this removes the orphan pointer). Lazy: the pointer
  // module imports this one.
  try {
    const { clearWorkspaceIdentityFor } = await import('./workspaceIdentity.js');
    await clearWorkspaceIdentityFor(tenantId, brandId);
  } catch (e) { log.warn('workspace identity clear on brand delete failed — the read still fails closed', { brandId, error: e instanceof Error ? e.message : String(e) }); }
  return deleted;
}

/** Test-only: drop every brand (mirrors strategy's `__clearStrategies`). */
export async function __clearBrands(): Promise<void> {
  await brands.__clear();
}

// ── ADR 0354 P3 — parent-brand cascade ───────────────────────────────────────

const PARENT_DEPTH_MAX = 5;

/**
 * ADR 0891 D3 (BR2WF-3) — a parent brand must be a brand in the SAME org, not the
 * brand itself, and must not close a cycle. The cascade hands a parent's bans to
 * every reader of the child, so a parent in another org would publish that org's
 * rules to people who cannot read them.
 */
async function assertParentInOrg(tenantId: string, orgId: string, brandId: string, parentBrandId: string): Promise<void> {
  const refuse = (message: string): never => {
    throw new OpenwopError('validation_error', message, 400, { field: 'parentBrandId' });
  };
  if (parentBrandId === brandId) refuse('A brand cannot be its own parent.');
  const parent = await getBrand(tenantId, parentBrandId);
  if (!parent || parent.orgId !== orgId) refuse('The parent brand must be a brand in the same organization.');
  let cur: string | undefined = parent!.parentBrandId;
  for (let depth = 0; cur && depth < PARENT_DEPTH_MAX; depth += 1) {
    if (cur === brandId) refuse('That parent would make a cycle.');
    cur = (await getBrand(tenantId, cur))?.parentBrandId;
  }
}

/** Effective guardrail rules for a brand: banned phrases and avoid-lists are
 *  ADDITIVE down the parentBrandId chain (a child extends, never removes);
 *  voice/tone stay nearest-wins (the child brand object itself). Cycle-guarded,
 *  depth ≤ 5, and never past the brand's own org (ADR 0891 D3). Pure aggregation
 *  over stored rows. */
export async function resolveEffectiveBrandRules(tenantId: string, brandId: string): Promise<{ bannedPhrases: string[]; avoidPhrases: string[] } | null> {
  const seen = new Set<string>();
  const banned = new Set<string>();
  const avoid = new Set<string>();
  let cur: string | undefined = brandId;
  let depth = 0;
  let found = false;
  let orgId: string | undefined;
  while (cur && depth < PARENT_DEPTH_MAX && !seen.has(cur)) {
    seen.add(cur);
    const b = await getBrand(tenantId, cur);
    if (!b) break;
    // ADR 0891 D3 — the cascade stops at an org boundary (a row written before the
    // write-time check). Logged so an operator can see whether any exist.
    if (orgId !== undefined && b.orgId !== orgId) {
      log.warn('brand_parent_cross_org_skipped', { tenantId, brandId, parentBrandId: b.id });
      break;
    }
    orgId = b.orgId;
    found = true;
    for (const ph of b.keyPhrases.bannedPhrases) banned.add(ph);
    for (const rule of b.channelVoiceRules) for (const ph of rule.avoidPhrases ?? []) avoid.add(ph);
    cur = b.parentBrandId;
    depth += 1;
  }
  return found ? { bannedPhrases: [...banned], avoidPhrases: [...avoid] } : null;
}

// ── ADR 0354 P5 — append-only rule-change audit ─────────────────────────────

export interface BrandAuditRow {
  auditId: string;
  tenantId: string;
  brandId: string;
  actor: string;
  changedAt: string;
  /** Field-level before → after for guardrail-relevant fields only. */
  changes: Array<{ field: string; from: unknown; to: unknown }>;
}
const brandAudit = new DurableCollection<BrandAuditRow>('brand:audit', (r) => `${r.tenantId}:${r.brandId}:${r.auditId}`);
declareCollection('brand:audit', { // ADR 1169 P2
  owner: 'brand', description: 'One guardrail-relevant change to a brand: who changed it, when, and the field-level before and after', tenantKey: 'id-prefix', pii: ['actor', 'changes'], erasure: 'eraser', eraser: 'eraseBrandSubject', retention: { kind: 'permanent', reason: 'append-only audit trail, capped at the newest 500 rows per brand' }, references: [{ field: 'brandId', target: 'brand:brand', onDelete: 'cascade' }],
});
const AUDIT_CAP = 500;
// ADR 0891 (grade BR2CD-2): `name` and `identity` too — the app brand's super-admin
// edits are identity edits, and without them D9's attributed actor was never written.
const AUDIT_FIELDS = ['name', 'keyPhrases', 'channelVoiceRules', 'governance', 'positioning', 'voiceProfile', 'identity', 'creativeLocks', 'parentBrandId'] as const; // BRD-12: a parent change alters the inherited bans // ADR 0946 D4 — lock changes are guardrail changes

/** Record a guardrail-relevant diff (no-op when nothing relevant changed). */
export async function recordBrandAudit(tenantId: string, brandId: string, actor: string, before: Partial<Brand> | null, after: Partial<Brand>): Promise<void> {
  const changes: BrandAuditRow['changes'] = [];
  for (const f of AUDIT_FIELDS) {
    const b = before ? (before as Record<string, unknown>)[f] : undefined;
    const a = (after as Record<string, unknown>)[f];
    if (JSON.stringify(b) !== JSON.stringify(a)) changes.push({ field: f, from: b, to: a });
  }
  if (changes.length === 0) return;
  await brandAudit.put({ auditId: `ba:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`, tenantId, brandId, actor, changedAt: new Date().toISOString(), changes });
  // BRAND-CODE-7 — the cap trim is best-effort: a trim failure must not lose
  // the audit row that just landed (cap enforcement simply defers to the next write).
  try {
    const rows = (await brandAudit.listByPrefix(`${tenantId}:${brandId}:`)).sort((x, y) => x.changedAt.localeCompare(y.changedAt));
    for (const stale of rows.slice(0, Math.max(0, rows.length - AUDIT_CAP))) await brandAudit.delete(`${stale.tenantId}:${stale.brandId}:${stale.auditId}`);
  } catch (e) {
    log.warn('brand audit trim failed — cap enforcement deferred', { brandId, error: e instanceof Error ? e.message : String(e) });
  }
}

/** ADR 1193 D3 — the workspace-identity pointer moved onto (`to: true`) or off
 *  (`to: false`) this brand. Not a Brand-field diff, so it bypasses AUDIT_FIELDS;
 *  the row is the same shape and trail (actor named; erased by the brand eraser). */
export async function recordWorkspaceIdentityAudit(tenantId: string, brandId: string, actor: string, from: boolean, to: boolean): Promise<void> {
  if (from === to) return;
  await brandAudit.put({ auditId: `ba:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`, tenantId, brandId, actor, changedAt: new Date().toISOString(), changes: [{ field: 'workspaceIdentity', from, to }] });
}

export async function listBrandAudit(tenantId: string, brandId: string): Promise<BrandAuditRow[]> {
  return (await brandAudit.listByPrefix(`${tenantId}:${brandId}:`)).sort((x, y) => y.changedAt.localeCompare(x.changedAt) || y.auditId.localeCompare(x.auditId));
}

// ── ADR 0354 P1 — the ads-dispatch compliance checker ────────────────────────

/**
 * Build the checker the brand feature registers on the adsAdapter seam. Policy
 * lives on the BRAND the campaign brief binds; content is scored with the
 * deterministic scorer over EFFECTIVE (cascaded) rules. FAIL-CLOSED: under a
 * non-off policy, a policy/scoring failure returns requires-approval — a
 * governance error must never open the dispatch edge.
 */
type ComplianceVerdict = { verdict: 'allow' | 'requires-approval'; reason?: string; score?: number };

/** The compliance ENFORCEMENT policy shape shared by a brand's own
 *  `governance.compliance` (briefed path) and the tenant-default
 *  `GovernancePolicy.brandCompliance` (BRAND-CODE-6 unbriefed path). */
type CompliancePolicy = { blockPublish: 'off' | 'critical' | 'threshold'; blockThreshold?: number };

/**
 * The ONE deterministic scorer both dispatch legs share (BRAND-CODE-6): score
 * `content` against `brand`'s EFFECTIVE (parent-cascaded) rules under
 * `compliancePolicy`. Caller guarantees `blockPublish !== 'off'`. FAIL-CLOSED:
 * any brand-load/scoring crash returns requires-approval — a policy MAY exist we
 * could not evaluate, so we never silently open the dispatch edge.
 */
async function scoreBrandCompliance(
  tenantId: string,
  brand: Brand,
  compliancePolicy: CompliancePolicy,
  content: string,
): Promise<ComplianceVerdict> {
  try {
    const effective = await resolveEffectiveBrandRules(tenantId, brand.id);
    const { scoreComplianceDeterministic } = await import('./scoring.js');
    const report = scoreComplianceDeterministic(content, brand, {
      ...(effective ? { extraBannedPhrases: effective.bannedPhrases.filter((p) => !brand.keyPhrases.bannedPhrases.includes(p)) } : {}),
    });
    const banned = report.issues.some((i) => i.category === 'banned-phrase');
    if (compliancePolicy.blockPublish === 'critical' && banned) {
      return { verdict: 'requires-approval', reason: 'banned phrase in ad content', score: report.deterministicScore };
    }
    if (compliancePolicy.blockPublish === 'threshold' && report.deterministicScore < (compliancePolicy.blockThreshold ?? 60)) {
      return { verdict: 'requires-approval', reason: `compliance score below threshold (${compliancePolicy.blockThreshold ?? 60})`, score: report.deterministicScore };
    }
    return { verdict: 'allow', score: report.deterministicScore };
  } catch (e) {
    return { verdict: 'requires-approval', reason: `compliance evaluation failed (${e instanceof Error ? e.message : 'error'}) — failing closed` };
  }
}

export function buildAdsComplianceChecker(
  resolveBrandIdForBrief: (tenantId: string, briefId: string) => Promise<string | undefined>,
): (tenantId: string, args: { briefId?: string; platform: string; content: string }) => Promise<ComplianceVerdict> {
  return async (tenantId, args) => {
    // Resolver leg — fails OPEN: a missing/unresolvable brand BINDING must not
    // block unbranded dispatch (the pre-0354 behavior).
    let brandId: string | undefined;
    try {
      brandId = args.briefId ? await resolveBrandIdForBrief(tenantId, args.briefId) : undefined;
    } catch {
      return { verdict: 'allow' };
    }
    if (!brandId) {
      // BRAND-CODE-6 — unbriefed dispatch (no brand bound). Instead of an
      // unconditional allow, consult the tenant-DEFAULT brand compliance policy:
      // when one names a `defaultBrandId` under a non-off posture, score against
      // that brand's rules through the SAME scorer the briefed path uses. Fail
      // OPEN (allow) when no policy / off / no default / the default brand row is
      // gone — matching the resolver-leg posture.
      let policy: CompliancePolicy;
      let defaultBrandId: string;
      try {
        const gov = (await getGovernancePolicy(tenantId))?.brandCompliance;
        if (!gov || gov.blockPublish === 'off' || !gov.defaultBrandId) return { verdict: 'allow' };
        policy = { blockPublish: gov.blockPublish, ...(gov.blockThreshold !== undefined ? { blockThreshold: gov.blockThreshold } : {}) };
        defaultBrandId = gov.defaultBrandId;
      } catch {
        // A governance-store read failure on the UNBRIEFED path leaves us unable
        // to know a default even exists — preserve the pre-0354 open posture.
        return { verdict: 'allow' };
      }
      const defaultBrand = await getBrand(tenantId, defaultBrandId).catch(() => null);
      if (!defaultBrand) {
        // A configured default that doesn't resolve is a real misconfig signal —
        // log it, but fail OPEN (an unbriefed dispatch was ungoverned before).
        log.warn('brand compliance: tenant defaultBrandId does not resolve — allowing (fail-open)', { tenantId, defaultBrandId });
        return { verdict: 'allow' };
      }
      return scoreBrandCompliance(tenantId, defaultBrand, policy, args.content);
    }
    // Policy leg — fails CLOSED (BRAND-CODE-2 grade fix): once a brandId IS
    // known, a brand-load/scoring crash means a policy MAY exist that we could
    // not evaluate — requires-approval, never a silent allow.
    let brand: Brand | null;
    try {
      brand = await getBrand(tenantId, brandId);
    } catch (e) {
      return { verdict: 'requires-approval', reason: `compliance evaluation failed (${e instanceof Error ? e.message : 'error'}) — failing closed` };
    }
    const policy = brand?.governance?.compliance;
    if (!brand || !policy || policy.blockPublish === 'off') return { verdict: 'allow' };
    return scoreBrandCompliance(tenantId, brand, policy, args.content);
  };
}

// ── ADR 0891 D8 — subject erasure over the brand + audit stores ─────────────

/** Remove every `forms` id from an `allowedEditors` list nested anywhere in an
 *  audit diff value (the `governance` before/after images). */
function scrubEditors(value: unknown, forms: ReadonlySet<string>): unknown {
  if (!value || typeof value !== 'object') return value;
  const g = value as { allowedEditors?: unknown };
  if (!Array.isArray(g.allowedEditors)) return value;
  return { ...g, allowedEditors: g.allowedEditors.filter((id) => !(typeof id === 'string' && forms.has(id))) };
}

/**
 * Erase a person from one tenant's brands and their audit trail, keeping every
 * brand (org config): `createdBy` and an audit `actor` become `tombstone`, and the
 * person leaves `governance.allowedEditors` and every editor list inside an audit
 * diff. Returns the rows touched. Called by `erasure.ts`, which owns the rules.
 */
export async function eraseBrandStoreSubject(tenantId: string, forms: ReadonlySet<string>, tombstone: string): Promise<number> {
  // ADR 1237 P5 — one malformed row is a failed row, never the end of this erasure.
  const guard = subjectEraserRowGuard('eraseBrandStoreSubject');
  let touched = 0;
  for (const b of await brands.listByPrefix(`${tenantId}::`)) {
    await guard.row(async () => {
      if (b.tenantId !== tenantId) return;
      const editors = b.governance.allowedEditors.filter((id) => !forms.has(id));
      const creator = forms.has(b.createdBy);
      if (!creator && editors.length === b.governance.allowedEditors.length) return;
      // `updatedAt` MOVES (grade BR2CD-1): it is the editor's CAS token, and a Brand
      // page opened before the erasure would otherwise save the erased editor straight
      // back. A stale save now gets the existing 409 and reloads.
      await brands.put({ ...b, ...(creator ? { createdBy: tombstone } : {}), governance: { ...b.governance, allowedEditors: editors }, updatedAt: nextUpdatedAt(b.updatedAt) });
      touched += 1;
    }, b.id);
  }
  // ADR 1169/1170 CAT-9 — a non-governance diff value (name, key phrases, voice,
  // positioning, identity, …) is a copy of brand text, and the person can appear
  // in it (an email in a voice example, a name in a phrase). A before/after value
  // that MENTIONS the subject is replaced whole with the erased sentinel; a value
  // that does not is kept, so the audit still says which field changed.
  const mention = freeTextMentionForms(forms);
  const scrubValue = (v: unknown): unknown => (mentionsSubject(v, mention) ? ERASED : v);
  for (const row of await brandAudit.listByPrefix(`${tenantId}:`)) {
    await guard.row(async () => {
      if (row.tenantId !== tenantId) return;
      const changes = row.changes.map((c) => (c.field === 'governance'
        ? { ...c, from: scrubValue(scrubEditors(c.from, forms)), to: scrubValue(scrubEditors(c.to, forms)) }
        : { ...c, from: scrubValue(c.from), to: scrubValue(c.to) }));
      const actor = forms.has(row.actor) ? tombstone : row.actor;
      if (actor === row.actor && JSON.stringify(changes) === JSON.stringify(row.changes)) return;
      await brandAudit.put({ ...row, actor, changes });
      touched += 1;
    }, row.auditId);
  }
  guard.done();
  return touched;
}

/** ADR 1170 P2 — the read twin of `eraseBrandStoreSubject`: the tenant's brands and
 *  audit rows, over the same prefixes and tenant check. Read only. */
export async function listBrandRowsForSubjectExport(tenantId: string): Promise<{ brands: Brand[]; audit: BrandAuditRow[] }> {
  return {
    brands: (await brands.listByPrefix(`${tenantId}::`)).filter((b) => b.tenantId === tenantId),
    audit: (await brandAudit.listByPrefix(`${tenantId}:`)).filter((r) => r.tenantId === tenantId),
  };
}

/** ADR 1227 P5 — the workspace's brands and their change history. Keys begin with the
 *  tenant id, and tenant ids contain colons, so each row's tenant is re-checked. */
export async function exportBrandRows(tenantId: string): Promise<{ brands: Brand[]; brandAudit: BrandAuditRow[] }> {
  return {
    brands: (await brands.listByPrefix(`${tenantId}::`)).filter((b) => b.tenantId === tenantId),
    brandAudit: (await brandAudit.listByPrefix(`${tenantId}:`)).filter((r) => r.tenantId === tenantId),
  };
}
