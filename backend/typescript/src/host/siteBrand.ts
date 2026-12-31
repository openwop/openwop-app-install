/**
 * ADR 1030 P2 — the brand a workspace's custom-domain site is styled with.
 *
 * A workspace chooses ONE of its own brands for its site (`site:brand`, keyed
 * `<tenantId>:<orgId>`); nothing is guessed when it has several. The designed-
 * pages prerender (ADR 1030 D4) then puts that brand's colours, corner radius and
 * public-page motion preset (ADR 1029 D6) on the page as one inline `:root` token
 * block, which `PRERENDER_CSP` already allows (`style-src 'unsafe-inline'`).
 *
 * The tokens are produced by the SAME theme generator the SPA uses (ADR 0171),
 * mirrored byte-for-byte in `features/brand/theme/` and pinned to the frontend
 * copy by `test/adr1030-p2-site-brand.test.ts`, so the contrast-critical tokens
 * are AA-solved here exactly as in the app (ADR 0510 §5: never a raw accent).
 *
 * This is not a second brand system: `brandService` stays the only owner of the
 * brand store (the `host/systemBrand.ts` precedent); this module stores only the
 * pointer and reads brands through it.
 */
import { DurableCollection } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';
import { registerSubjectEraser } from './subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from './subjectExport.js';
import { ERASED, subjectKeyForms } from './subjectErasureRedaction.js';
import { bumpSiteContent, readSiteContentSeq, readSwitchedRelease } from './siteState.js';
import { OpenwopError } from '../types.js';
import { createLogger } from '../observability/logger.js';
import { createBrand, deleteBrand, getBrand, listBrands, sanitizeTheme, updateBrand } from '../features/brand/brandService.js';
import type { Brand, BrandIdentity, BrandTheme } from '../features/brand/types.js';
import { generateTheme, type ThemeInputs } from '../features/brand/theme/generate.js';

const log = createLogger('host.siteBrand');

/** ADR 1363 D1 — the site's own layout choices. Words, not numbers: each one maps to
 *  fixed `--site-*` values below that were chosen together. An absent choice is
 *  today's look. */
/** ADR 1363 D2 — the fonts a site may choose: open licence, shipped with the app
 *  (`frontend/react/src/site-runtime/fonts`), served from the site's own address. */
export const SITE_FONTS = {
  inter: { name: 'Inter', kind: 'sans', weights: '100 900' },
  'source-sans-3': { name: 'Source Sans 3', kind: 'sans', weights: '200 900' },
  'work-sans': { name: 'Work Sans', kind: 'sans', weights: '100 900' },
  manrope: { name: 'Manrope', kind: 'sans', weights: '200 800' },
  'source-serif-4': { name: 'Source Serif 4', kind: 'serif', weights: '200 900' },
  lora: { name: 'Lora', kind: 'serif', weights: '400 700' },
  'playfair-display': { name: 'Playfair Display', kind: 'serif', weights: '400 900' },
  fraunces: { name: 'Fraunces', kind: 'serif', weights: '100 900' },
} as const;
export type SiteFont = keyof typeof SITE_FONTS;
const FONT_IDS = Object.keys(SITE_FONTS) as SiteFont[];

export const SITE_STYLE_CHOICES = {
  headingFont: ['standard', ...FONT_IDS],
  bodyFont: ['standard', ...FONT_IDS],
  typeScale: ['compact', 'standard', 'large'],
  spacing: ['tight', 'standard', 'airy'],
  width: ['narrow', 'standard', 'wide'],
  button: ['square', 'rounded', 'pill'],
  sectionRule: ['none', 'line'],
  /** `device` follows the visitor's light or dark setting; `light` never goes dark. */
  scheme: ['device', 'light'],
} as const;
export type SiteStyle = { -readonly [K in keyof typeof SITE_STYLE_CHOICES]?: (typeof SITE_STYLE_CHOICES)[K][number] };

/** The colour choices of the look. They belong to the BRAND (emails and pages agree). */
export type SiteTheme = Pick<BrandTheme, 'accentSeed' | 'neutralSeed' | 'contrastLevel' | 'radius' | 'motion'>;

/** A look as chosen on screen. `theme` with no `brandId` starts a brand on publish. */
export interface SiteLook { brandId: string | null; theme?: SiteTheme; style: SiteStyle }
export interface SiteLookDraft extends SiteLook { baseVersion: number; updatedAt: string; updatedBy: string }
interface SiteLookHistoryEntry extends SiteLook { at: string; updatedBy: string }

export interface SiteBrandSetting {
  tenantId: string;
  orgId: string;
  brandId: string | null;
  updatedAt: string;
  updatedBy: string;
  /** ADR 1363 D4. Absent on rows written before it. */
  style?: SiteStyle;
  draft?: SiteLookDraft;
  version?: number;
  /** The looks this one replaced, newest first. */
  history?: SiteLookHistoryEntry[];
  /** ADR 1366 — the release that puts the draft live. `going` is there while it does: the
   *  look visitors get from the one write that names that release on the site's row. */
  release?: { releaseId: string; going?: SiteLook };
}
/** How many replaced looks are kept for undo. */
const HISTORY_MAX = 20;

const siteBrand = new DurableCollection<SiteBrandSetting>('site:brand', (s) => `${s.tenantId}:${s.orgId}`);
declareCollection('site:brand', { // ADR 1169 P2
  owner: 'host', description: 'The look of a workspace public site: its brand, layout choices, unpublished draft and the last 20 looks, and who set each', tenantKey: 'id-prefix', pii: ['updatedBy', 'draft.updatedBy', 'history'], erasure: 'eraser', eraser: 'eraseSubjectSiteBrand', retention: { kind: 'permanent', reason: 'workspace configuration, removed with its organisation' }, references: [{ field: 'orgId', target: 'access-orgs', onDelete: 'cascade' }, { field: 'brandId', target: 'brand:brand', onDelete: 'keep' }],
});

/** The brand this workspace's site uses, or null when it chose none. */
export async function getSiteBrandId(tenantId: string, orgId: string): Promise<string | null> {
  const row = await siteBrand.get(`${tenantId}:${orgId}`);
  return row && row.tenantId === tenantId && row.orgId === orgId ? row.brandId : null;
}

/** The workspace's brands a site may use: its own, with an identity facet. */
export async function listSiteBrandChoices(tenantId: string, orgId: string): Promise<Array<{ id: string; name: string }>> {
  const brands = await listBrands(tenantId, orgId);
  return brands.filter((b) => b.orgId === orgId && b.identity).map((b) => ({ id: b.id, name: b.name }));
}

/** Set (or clear, with null) the site's brand. The brand must be this
 *  workspace's own and carry an identity; anything else is a 400, never a silent
 *  pointer into another org. */
export async function setSiteBrandId(tenantId: string, orgId: string, brandId: unknown, updatedBy: string): Promise<string | null> {
  const key = `${tenantId}:${orgId}`;
  await assertNotInRelease(await rowOf(tenantId, orgId));
  if (brandId === null || brandId === '') {
    const row = await rowOf(tenantId, orgId);
    // Only the brand is cleared; the layout choices and the draft are kept (ADR 1363).
    if (row && (row.style || row.draft || row.history?.length)) await swap(row, { ...row, brandId: null, updatedAt: new Date().toISOString(), updatedBy, version: (row.version ?? 0) + 1 });
    else await siteBrand.delete(key);
    tokensCache.delete(key);
    await bumpSiteContent(tenantId, orgId, 'site-look');
    return null;
  }
  if (typeof brandId !== 'string' || brandId.length > 200) {
    throw new OpenwopError('validation_error', 'brandId must be a brand id or null.', 400, {});
  }
  const brand = await getBrand(tenantId, brandId);
  if (!brand || brand.orgId !== orgId || !brand.identity) {
    throw new OpenwopError('validation_error', 'Choose one of this workspace\'s brands that has an app identity.', 400, {});
  }
  const row = await rowOf(tenantId, orgId);
  await swap(row, { ...row, tenantId, orgId, brandId, updatedAt: new Date().toISOString(), updatedBy, version: (row?.version ?? 0) + 1 });
  await bumpSiteContent(tenantId, orgId, 'site-look');
  return brandId;
}

export async function deleteSiteBrandForOrg(tenantId: string, orgId: string): Promise<number> {
  tokensCache.delete(`${tenantId}:${orgId}`);
  return (await siteBrand.delete(`${tenantId}:${orgId}`)) ? 1 : 0;
}

export async function rowOf(tenantId: string, orgId: string): Promise<SiteBrandSetting | null> {
  const row = await siteBrand.get(`${tenantId}:${orgId}`);
  return row && row.tenantId === tenantId && row.orgId === orgId ? row : null;
}

/** Somebody saved other choices after this person looked at the waiting ones (ADR 1377 item 8). */
const draftMoved = (): OpenwopError => new OpenwopError('conflict', 'The waiting styles changed since you opened them. Look at the new ones, then publish.', 409, { reason: 'draft_moved' });
function moved(row: SiteBrandSetting | null, baseVersion: unknown): OpenwopError {
  return new OpenwopError('conflict', 'The site\'s look changed since you started. Look at the current one, then publish again.', 409, { reason: 'live_moved', baseVersion, liveVersion: row?.version ?? 0 });
}

/** Who can say whether a release still holds the look. The release feature, at boot. */
export type SiteLookHolder = (tenantId: string, orgId: string, releaseId: string) => Promise<{ releaseId: string; name: string } | null>;
let holder: SiteLookHolder = async () => null;
export function registerSiteLookHolder(fn: SiteLookHolder): void { holder = fn; }
/** The open release that puts this look live, or null. A mark left by one that ended holds nothing. */
export const lookReleaseOf = async (row: SiteBrandSetting | null): Promise<{ releaseId: string; name: string } | null> =>
  (row?.release ? holder(row.tenantId, row.orgId, row.release.releaseId) : null);
async function assertNotInRelease(row: SiteBrandSetting | null): Promise<void> {
  const r = await lookReleaseOf(row);
  if (r) throw new OpenwopError('conflict', `The site's look is part of the release “${r.name}” and goes live with it. Take it out of the release to publish it alone.`, 409, { reason: 'in_release', releaseId: r.releaseId, releaseName: r.name });
}

export async function swap(from: SiteBrandSetting | null, to: SiteBrandSetting): Promise<void> {
  if (!(await siteBrand.compareAndSwap(from, to))) throw moved(await rowOf(to.tenantId, to.orgId), from?.version ?? 0);
  tokensCache.delete(`${to.tenantId}:${to.orgId}`);
}

const THEME_KEYS = new Set(['accentSeed', 'neutralSeed', 'contrastLevel', 'radius', 'motion']);
export const themeOf = (identity: BrandIdentity | undefined): SiteTheme => (identity ? inputsOf(identity) : {});

/** Only the known choices, each from its closed list; anything else is a 400. */
export function cleanSiteStyle(raw: unknown): SiteStyle {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new OpenwopError('validation_error', '`style` must be an object.', 400, { field: 'style' });
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const allowed: readonly string[] | undefined = Object.hasOwn(SITE_STYLE_CHOICES, k) ? SITE_STYLE_CHOICES[k as keyof typeof SITE_STYLE_CHOICES] : undefined;
    if (!allowed || typeof v !== 'string' || !allowed.includes(v)) throw new OpenwopError('validation_error', `\`style.${k.slice(0, 40)}\` is not one of the choices.`, 400, { field: `style.${k.slice(0, 40)}` });
    out[k] = v;
  }
  return out as SiteStyle;
}

/** Validate a look: the brand must be this workspace's own; colours pass the brand
 *  service's own colour guard, and one it refuses is a 400, never dropped. */
export async function cleanSiteLook(tenantId: string, orgId: string, raw: unknown): Promise<SiteLook> {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const brandId = r.brandId === null || r.brandId === undefined || r.brandId === '' ? null : String(r.brandId).slice(0, 200);
  if (brandId && (await getBrand(tenantId, brandId))?.orgId !== orgId) throw new OpenwopError('validation_error', 'Choose one of this workspace\'s brands.', 400, { field: 'brandId' });
  const style = cleanSiteStyle(r.style);
  if (r.theme === undefined || r.theme === null) return { brandId, style };
  if (typeof r.theme !== 'object') throw new OpenwopError('validation_error', '`theme` must be an object.', 400, { field: 'theme' });
  const theme = pickTheme(sanitizeTheme(r.theme));
  for (const k of Object.keys(r.theme)) {
    if (!(k in theme)) throw new OpenwopError('validation_error', `\`theme.${k.slice(0, 40)}\` is not a value we can use.`, 400, { field: `theme.${k.slice(0, 40)}` });
  }
  return { brandId, theme, style };
}

function pickTheme(t: BrandTheme | undefined): SiteTheme {
  return {
    ...(t?.accentSeed ? { accentSeed: t.accentSeed } : {}),
    ...(t?.neutralSeed ? { neutralSeed: t.neutralSeed } : {}),
    ...(t?.contrastLevel ? { contrastLevel: t.contrastLevel } : {}),
    ...(t?.radius ? { radius: t.radius } : {}),
    ...(t?.motion ? { motion: t.motion } : {}),
  };
}

export interface SiteLookView {
  version: number;
  live: { brandId: string | null; style: SiteStyle };
  /** `savedAt` names this very draft: a publish sends it back (`draftSavedAt`). */
  draft: SiteLook & { baseVersion: number; savedAt: string } | null;
  canUndo: boolean;
  /** The release that will put the draft live. Until then it cannot go live alone. */
  release?: { releaseId: string; name: string };
  /** The workspace's brands. `otherSites` counts the tenant's other sites on the same one. */
  brands: Array<{ id: string; name: string; theme: SiteTheme; otherSites: number }>;
}

export async function readSiteLook(tenantId: string, orgId: string): Promise<SiteLookView> {
  const [row, brands, sites] = await Promise.all([rowOf(tenantId, orgId), listBrands(tenantId, orgId), siteBrand.listByPrefix(`${tenantId}:`)]);
  const own = brands.filter((b) => b.orgId === orgId && b.status !== 'archived');
  // A brand that was since deleted reads as none, as the page already treats it.
  const known = (id: string | null | undefined): string | null => (id && own.some((b) => b.id === id) ? id : null);
  const d = row?.draft;
  const release = await lookReleaseOf(row);
  return {
    ...(release ? { release } : {}),
    version: row?.version ?? 0,
    live: { brandId: known(row?.brandId), style: row?.style ?? {} },
    draft: d ? { brandId: known(d.brandId), ...(d.theme ? { theme: d.theme } : {}), style: d.style, baseVersion: d.baseVersion, savedAt: d.updatedAt } : null,
    canUndo: Boolean(row?.history?.length),
    brands: own.map((b) => ({ id: b.id, name: b.name, theme: themeOf(b.identity), otherSites: sites.filter((s) => s.tenantId === tenantId && s.orgId !== orgId && s.brandId === b.id).length })),
  };
}

/** `now`, or just after `last`: two saves in one millisecond are still two drafts. */
const after = (last: string | undefined, now: string): string => (last !== undefined && last >= now ? new Date(Date.parse(last) + 1).toISOString() : now);

/** The waiting draft is the one the person saw. Checked on the row the swap compares. A caller
 *  that says nothing is served as before. */
function assertDraftSeen(row: SiteBrandSetting | null, savedAt: unknown): void {
  if (savedAt !== undefined && savedAt !== (row?.draft?.updatedAt ?? null)) throw draftMoved();
}

/** Save the look as a draft. Visitors see nothing. The first save records the live
 *  version it started from; later saves keep it, so a publish over a look somebody
 *  else published meanwhile is refused. */
export async function saveSiteLookDraft(tenantId: string, orgId: string, raw: unknown, by: string): Promise<void> {
  const look = await cleanSiteLook(tenantId, orgId, raw);
  const row = await rowOf(tenantId, orgId);
  // The look the person was looking at. Another one published since is a 409, so
  // starting a draft now cannot count as having seen it.
  const seen = (raw as { baseVersion?: unknown } | null)?.baseVersion;
  if (seen !== undefined && seen !== (row?.version ?? 0)) throw moved(row, seen);
  const now = new Date().toISOString();
  const draft: SiteLookDraft = { ...look, baseVersion: row?.draft?.baseVersion ?? row?.version ?? 0, updatedAt: after(row?.draft?.updatedAt, now), updatedBy: by };
  await swap(row, row ? { ...row, draft } : { tenantId, orgId, brandId: null, updatedAt: now, updatedBy: by, draft });
}

export async function discardSiteLookDraft(tenantId: string, orgId: string, draftSavedAt?: unknown): Promise<void> {
  const row = await rowOf(tenantId, orgId);
  if (!row?.draft) return;
  assertDraftSeen(row, draftSavedAt);
  const { draft: _gone, ...rest } = row;
  await swap(row, rest);
}

/** Who may change this brand: its own lock rules, checked by the caller's request. */
export type BrandEditCheck = (brand: Brand) => Promise<void>;

/** Make the draft (or, with `undo`, the look before this one) the live look. The
 *  brand's colours change with it; when the row then turns out to have moved, they
 *  are put back, so a refused publish leaves the old look whole. */
export async function publishSiteLook(tenantId: string, orgId: string, opts: { baseVersion: unknown; draftSavedAt?: unknown; by: string; undo?: boolean; siteName: string; mayEditBrand: BrandEditCheck }): Promise<void> {
  const row = await rowOf(tenantId, orgId);
  const next: SiteLook | undefined = opts.undo ? row?.history?.[0] : row?.draft;
  if (!row || !next) throw new OpenwopError('validation_error', opts.undo ? 'There is no earlier look to go back to.' : 'There are no changes to publish.', 400, {});
  await assertNotInRelease(row);
  const version = row.version ?? 0;
  // A draft from before the live look changed (a brand chosen elsewhere keeps it) is refused, unless
  // the caller names it. That is safe because the panel, wherever `draft.baseVersion` is behind
  // `version`, says before Publish that the live styles changed and which brand is live.
  const unseen = !opts.undo && opts.draftSavedAt === undefined && row.draft && row.draft.baseVersion !== version;
  if (opts.baseVersion !== version || unseen) throw moved(row, opts.baseVersion);
  // The draft the person saw, on the row the swap below compares. A client that names none is as before.
  if (!opts.undo && opts.draftSavedAt !== undefined && opts.draftSavedAt !== row.draft?.updatedAt) throw draftMoved();

  const before = row.brandId ? await getBrand(tenantId, row.brandId) : null;
  let brandId = next.brandId;
  let restore: (() => Promise<unknown>) | null = null;
  const replacedTheme: SiteTheme | undefined = before?.orgId === orgId ? themeOf(before.identity) : undefined;
  const target = brandId ? await getBrand(tenantId, brandId) : null;
  if (brandId && target?.orgId !== orgId) throw new OpenwopError('validation_error', 'That brand is no longer in this workspace. Choose another.', 400, { field: 'brandId' });
  if (target && changesColours(target, next)) {
    await opts.mayEditBrand(target);
    const old = target.identity ?? {};
    const saved = await recolour(target, next.theme ?? {}, opts.by);
    restore = async () => updateBrand(tenantId, target.id, { identity: old, ...(saved ? { expectedUpdatedAt: saved.updatedAt } : {}) }, opts.by);
  } else if (!target && next.theme && Object.keys(next.theme).length > 0) {
    const made = await createBrand(tenantId, orgId, opts.by, { name: opts.siteName, identity: { theme: next.theme } });
    brandId = made.id;
    restore = async () => deleteBrand(tenantId, made.id);
  }
  const now = new Date().toISOString();
  const { draft, history = [], ...rest } = row;
  const was: SiteLookHistoryEntry = { brandId: row.brandId, ...(replacedTheme ? { theme: replacedTheme } : {}), style: row.style ?? {}, at: row.updatedAt, updatedBy: row.updatedBy };
  try {
    await swap(row, {
      ...rest, brandId, style: next.style, version: version + 1, updatedAt: now, updatedBy: opts.by,
      history: opts.undo ? history.slice(1) : [was, ...history].slice(0, HISTORY_MAX),
      // An undo keeps the draft, now measured against the look it returned to.
      ...(opts.undo && draft ? { draft: { ...draft, baseVersion: version + 1 } } : {}),
    });
  } catch (err) {
    await restore?.().catch((e: unknown) => log.warn('site_look_brand_not_restored', { error: e instanceof Error ? e.message : String(e) }));
    throw err;
  }
  await bumpSiteContent(tenantId, orgId, 'site-look');
}

/** Would putting this look live write new colours into its brand? */
export const changesColours = (brand: Brand, look: SiteLook): boolean => look.theme !== undefined && JSON.stringify(themeOf(brand.identity)) !== JSON.stringify(look.theme);
/** The rest of the identity (logo, wordmark, fonts) and of the theme is kept. */
export function recolour(brand: Brand, theme: SiteTheme, by: string): Promise<Brand | null> {
  const old = brand.identity ?? {};
  const kept = Object.fromEntries(Object.entries(old.theme ?? {}).filter(([k]) => !THEME_KEYS.has(k)));
  return updateBrand(brand.tenantId, brand.id, { identity: { ...old, theme: { ...kept, ...theme } }, expectedUpdatedAt: brand.updatedAt }, by);
}
/** The row after a look went live, with the one it replaced on top of its history. */
export function lookGoesLive(row: SiteBrandSetting, next: SiteLook, was: SiteLook, by: string): SiteBrandSetting {
  const { draft: _draft, release: _release, history = [], ...rest } = row;
  return {
    ...rest, brandId: next.brandId, style: next.style, version: (row.version ?? 0) + 1, updatedAt: new Date().toISOString(), updatedBy: by,
    history: [{ ...was, at: row.updatedAt, updatedBy: row.updatedBy }, ...history].slice(0, HISTORY_MAX),
  };
}

/** The generator's inputs from a brand identity: the theme inputs, with the
 *  identity's accent colour as the seed when the theme names none. */
function inputsOf(identity: BrandIdentity): ThemeInputs {
  const t = identity.theme ?? {};
  const accent = t.accentSeed ?? identity.colors?.accent;
  return {
    ...(accent ? { accentSeed: accent } : {}),
    ...(t.neutralSeed ? { neutralSeed: t.neutralSeed } : {}),
    ...(t.contrastLevel ? { contrastLevel: t.contrastLevel } : {}),
    ...(t.radius ? { radius: t.radius } : {}),
    ...(t.motion ? { motion: t.motion } : {}),
  };
}

/** The same value grammar the SPA's injector enforces (`applyBrand.ts`). */
const SAFE_TOKEN_VALUE = /^[^;{}<>]+$/;
const block = (sel: string, map: Record<string, string>): string => {
  const decls = Object.entries(map)
    .filter(([k, v]) => /^--[a-z0-9-]+$/.test(k) && SAFE_TOKEN_VALUE.test(v))
    .map(([k, v]) => `${k}:${v}`).join(';');
  return decls ? `${sel}{${decls}}` : '';
};

/** The inline token CSS for one brand identity: light on `:root`, dark under the
 *  OS dark preference (a custom-domain page has no app theme switch). '' when the
 *  identity changes nothing. Pure: same identity, same CSS. */
export function siteBrandTokenCss(identity: BrandIdentity): string {
  return themeCss(inputsOf(identity), false);
}

function themeCss(inputs: ThemeInputs, lightOnly: boolean): string {
  if (Object.keys(inputs).length === 0) return '';
  const { light, dark } = generateTheme(inputs);
  const l = block('[data-owp-site]', light);
  const d = lightOnly ? '' : block('[data-owp-site]', dark);
  return [l, d ? `@media (prefers-color-scheme: dark){${d}}` : ''].filter(Boolean).join('\n');
}

/** Every layout choice as the tokens `site.css` reads. A choice that IS today's look
 *  sets nothing. */
const STYLE_TOKENS: { [K in keyof Required<SiteStyle>]: Partial<Record<NonNullable<SiteStyle[K]>, Record<string, string>>> } = {
  typeScale: { compact: { '--site-type-scale': '0.86' }, large: { '--site-type-scale': '1.16' } },
  spacing: {
    tight: { '--site-section-pad': 'calc(var(--space-6) * 0.9)' },
    airy: { '--site-section-pad': 'clamp(calc(var(--space-6) * 1.4), 8vw, calc(var(--space-6) * 2.4))' },
  },
  width: { narrow: { '--site-shell-max': '880px' }, wide: { '--site-shell-max': '1320px' } },
  button: { square: { '--site-button-radius': '0' }, pill: { '--site-button-radius': 'var(--radius-pill)' } },
  sectionRule: { none: { '--site-section-rule': '0' } },
  scheme: {},
  headingFont: fontTokens('--serif'),
  bodyFont: fontTokens('--sans'),
};
function fontTokens(token: string): Partial<Record<SiteFont, Record<string, string>>> {
  return Object.fromEntries(FONT_IDS.map((id) => [id, { [token]: `'${SITE_FONTS[id].name}', ${SITE_FONTS[id].kind === 'serif' ? 'ui-serif, Georgia, serif' : 'ui-sans-serif, system-ui, sans-serif'}` }]));
}
/** The fonts a style names: at most two, one when both choices agree. */
export function siteFontsOf(style: SiteStyle): SiteFont[] {
  return FONT_IDS.filter((id) => style.headingFont === id || style.bodyFont === id);
}

export function siteStyleCss(style: SiteStyle): string {
  const out: Record<string, string> = {};
  for (const k of Object.keys(STYLE_TOKENS) as Array<keyof typeof STYLE_TOKENS>) {
    const choice = style[k];
    const row: Partial<Record<string, Record<string, string>>> = STYLE_TOKENS[k];
    if (choice) Object.assign(out, row[choice]);
  }
  return block('[data-owp-site]', out);
}

/** What the page needs for a look: its token CSS, whether it stays light, and its fonts. */
export interface SiteLookCss { css: string; lightOnly: boolean; fonts: SiteFont[] }

/** The CSS of a look that is not live yet (the editor's preview). */
export async function siteLookCssOf(tenantId: string, orgId: string, look: SiteLook): Promise<SiteLookCss> {
  const brand = look.brandId ? await getBrand(tenantId, look.brandId) : null;
  const theme = look.theme ?? themeOf(brand?.orgId === orgId ? brand.identity : undefined);
  const lightOnly = look.style.scheme === 'light';
  return { css: [themeCss(theme, lightOnly), siteStyleCss(look.style)].filter(Boolean).join('\n'), lightOnly, fonts: siteFontsOf(look.style) };
}

const TTL_MS = 60_000;
const tokensCache = new Map<string, { at: number; seq: number } & SiteLookCss>();

/** The live look's CSS, '' when the site chose nothing or its brand is gone.
 *  Cached a minute per workspace (a page view must not re-run the generator), and only
 *  for the site's current number (ADR 1370), so every server drops it when a look or a
 *  release goes live. A read failure is '' (the page keeps
 *  the distribution's look) and is logged, never thrown into the page. */
export async function siteBrandCssFor(tenantId: string, orgId: string): Promise<SiteLookCss> {
  const key = `${tenantId}:${orgId}`;
  const seq = await readSiteContentSeq(orgId).catch(() => null);
  const hit = tokensCache.get(key);
  if (hit && hit.seq === seq && Date.now() - hit.at < TTL_MS) return hit;
  let out: SiteLookCss;
  try {
    const row = await rowOf(tenantId, orgId);
    const going = row?.release?.going && (await readSwitchedRelease(orgId)) === row.release.releaseId ? row.release.going : null;
    out = row ? await siteLookCssOf(tenantId, orgId, going ?? { brandId: row.brandId, style: row.style ?? {} }) : { css: '', lightOnly: false, fonts: [] };
  } catch (err) {
    log.warn('site_brand_unreadable', { error: err instanceof Error ? err.message : String(err) });
    return { css: '', lightOnly: false, fonts: [] };
  }
  if (seq !== null) tokensCache.set(key, { at: Date.now(), seq, ...out });
  return out;
}

/** ADR 0464 — DSAR subject-eraser: REDACT `updatedBy` on the tenant's site-brand
 *  rows, their draft and their earlier looks. The attribution is the only subject field; which brand a workspace's
 *  site uses is org config and is kept (the workflow:budget precedent). */
export async function eraseSubjectSiteBrand(tenantId: string, subjectKey: string): Promise<void> {
  if (!tenantId || !subjectKey) return;
  const { forms } = subjectKeyForms(subjectKey);
  for (const r of await siteBrand.listByPrefix(`${tenantId}:`)) {
    if (r.tenantId !== tenantId || !namesPerson(r, forms)) continue;
    const scrub = <T extends { updatedBy: string }>(x: T): T => (forms.has(x.updatedBy) ? { ...x, updatedBy: ERASED } : x);
    await siteBrand.put({ ...scrub(r), ...(r.draft ? { draft: scrub(r.draft) } : {}), ...(r.history ? { history: r.history.map(scrub) } : {}) });
  }
}

const namesPerson = (r: SiteBrandSetting, forms: ReadonlySet<string>): boolean =>
  [r, ...(r.draft ? [r.draft] : []), ...(r.history ?? [])].some((x) => Boolean(x.updatedBy) && forms.has(x.updatedBy));

/** ADR 0464 — called from `registerHostSubjectErasers()` (one explicit boot list). */
export function registerSiteBrandErasure(): void {
  registerSubjectEraser(eraseSubjectSiteBrand);
  registerSubjectExporter(exportSubjectSiteBrand, { mirrors: ['eraseSubjectSiteBrand'] }); // ADR 1170 P2
}

/**
 * ADR 1170 P2 — the access-export mirror of `eraseSubjectSiteBrand`, matched the
 * SAME way (this tenant's rows, `subjectKeyForms` on `updatedBy`):
 *  - `siteBrandChoices`: each workspace whose site brand the person last set:
 *    the org, the brand id and when, plus the draft and earlier looks they set.
 * Read only.
 */
export async function exportSubjectSiteBrand(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const out = (await siteBrand.listByPrefix(`${tenantId}:`))
    .filter((r) => r.tenantId === tenantId && namesPerson(r, forms))
    .sort((a, b) => a.orgId.localeCompare(b.orgId))
    .map((r) => ({
      orgId: r.orgId,
      ...(forms.has(r.updatedBy) ? { brandId: r.brandId, updatedBy: r.updatedBy, updatedAt: r.updatedAt } : {}),
      ...(r.draft && forms.has(r.draft.updatedBy) ? { draft: r.draft } : {}),
      ...(r.history?.some((h) => forms.has(h.updatedBy)) ? { earlier: r.history.filter((h) => forms.has(h.updatedBy)) } : {}),
    }));
  return out.length ? { siteBrandChoices: out } : {};
}

export function __resetSiteBrandForTests(): void {
  tokensCache.clear();
}
