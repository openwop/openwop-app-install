/**
 * Campaign Studio ADS-14 (part) — files a person can bulk-upload by hand when no
 * ad account is connected: one for Google Ads Editor, one for Meta Ads Manager.
 *
 * Built from the campaign's newest approved-or-pending ad_variants draft (the
 * same read the channel checks use), plus the two facts the draft does not hold:
 * the landing page address and, optionally, a daily budget.
 *
 * NOT VERIFIED AGAINST A REAL IMPORT (user decision 2026-12-19: build from the
 * public docs and say so). The Google column names are from Google Ads Editor's
 * "CSV file columns" help article (support.google.com/google-ads/editor/answer/57747);
 * "Ad type" is not on that page. The Meta column names could not be read from
 * Meta's help centre and are the names its Ads Manager export uses as far as we
 * know. The screen says both files are unverified.
 *
 * Everything is created PAUSED, so an import spends nothing until a person turns
 * it on in the platform.
 *
 * ADR 1310 D8 (P6) adds, from the public docs again:
 *  - **TikTok and LinkedIn, as sheets to paste from, not import files.** LinkedIn's
 *    bulk actions cannot create ads at all ("Right now, you can't create new ads with
 *    bulk actions", linkedin.com/help/lms/answer/a737843) and have no image column.
 *    TikTok's import refuses any header that differs from its template, and the
 *    template's headers change with its version and with the language of the Ads
 *    Manager screen (ads.tiktok.com/help/article/bulk-import-export-faq). A file
 *    with guessed headers would fail whole, so these two list the campaign, ad
 *    groups, ads and image file names for a person to paste into the template they
 *    download from their own account. `kind` says which a file is.
 *  - **Several ad groups.** The caller passes the groups (from the campaign's
 *    approved variant set: one per concept, at most 5). With none, there is one.
 *  - **Images.** A group's images are named in the sheet, and the same names are
 *    the entries of the zip (`uploadZip`). Each image gets an ad; copy rotates
 *    across them. At most 20 ads.
 */
import { OpenwopError } from '../../types.js';

export type UploadPlatform = 'google' | 'meta' | 'tiktok' | 'linkedin';
export const UPLOAD_PLATFORMS: readonly UploadPlatform[] = ['google', 'meta', 'tiktok', 'linkedin'];
/** `import`: a file for the platform's own bulk import. `copy-sheet`: a list to paste from (see above). */
export type UploadKind = 'import' | 'copy-sheet';
export const KIND_OF: Readonly<Record<UploadPlatform, UploadKind>> = { google: 'import', meta: 'import', tiktok: 'copy-sheet', linkedin: 'copy-sheet' };

export interface UploadWarning {
  code: 'no_daily_budget' | 'cell_neutralised' | 'too_long_left_out' | 'cta_not_mapped' | 'over_limit_left_out'
    | 'ads_left_out' | 'groups_left_out' | 'images_left_out' | 'image_unavailable';
  /** What it is about: a column name, a call to action, a count. */
  detail?: string;
}
/** An image the sheet names. `filename` is its name in the sheet AND in the zip. Never a serve token. */
export interface UploadImage { assetId: string; filename: string; contentType: string; sizeBytes: number }
/** A group the caller passes in: its label and its images, in order. */
export interface UploadGroupInput { label: string; images: Array<Omit<UploadImage, 'filename'>> }
export interface UploadFile {
  platform: UploadPlatform; kind: UploadKind; filename: string; csv: string; rows: number;
  /** Ad groups (ad sets) in the file. */
  groups: number;
  /** Every image the sheet names, once. */
  images: UploadImage[];
  warnings: UploadWarning[];
  /** True only once a person in this workspace reported this platform's file as imported (`adUploadReports.ts`). */
  verified: boolean;
  verifiedAt?: string;
}

export const MAX_GROUPS = 5;
export const MAX_ADS = 20;
export const MAX_IMAGES = 50;
export const MAX_IMAGE_BYTES = 200 * 1024 * 1024;

interface Variant { headline: string; description: string; cta: string }

/** Google's own limits for a responsive search ad. */
const GOOGLE = { headlines: 15, descriptions: 4, headlineChars: 30, descriptionChars: 90, minHeadlines: 3, minDescriptions: 2 };
/** TikTok's call-to-action labels (ads.tiktok.com/help/article/ad-set-up). */
const TIKTOK_CTA = ['Download', 'Learn More', 'Visit Store', 'Book Now', 'Shop Now', 'Contact Us', 'Apply Now', 'Play Game', 'Watch Now', 'View Now',
  'Get Quote', 'Interested', 'Install Now', 'Get Showtimes', 'Experience Now', 'Sign Up', 'Subscribe', 'Get Tickets Now', 'Listen Now', 'Read More', 'Pre-Order Now', 'Order Now'];
/** LinkedIn's call-to-action values (linkedin.com/help/lms/answer/a737843). */
const LINKEDIN_CTA = ['Sign Up', 'Join', 'Apply', 'Download', 'View Quote', 'Learn More', 'Subscribe', 'Register', 'Attend', 'Request Demo', 'Apply Now', 'Get Quote'];
/** LinkedIn's limits for the fields the draft fills (the same page; also the channel spec table). */
const LINKEDIN = { headlineChars: 200, descriptionChars: 300 };
const labelOf = (list: readonly string[], cta: string): string => list.find((l) => l.toLowerCase() === cta.trim().toLowerCase()) ?? '';
/** Meta's call-to-action values, from the words a draft uses. */
const META_CTA: Record<string, string> = {
  'learn more': 'LEARN_MORE', 'shop now': 'SHOP_NOW', 'sign up': 'SIGN_UP', 'get offer': 'GET_OFFER', 'book now': 'BOOK_NOW',
  'contact us': 'CONTACT_US', 'download': 'DOWNLOAD', 'subscribe': 'SUBSCRIBE', 'apply now': 'APPLY_NOW', 'get quote': 'GET_QUOTE',
};

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function platformOfSet(raw: unknown): UploadPlatform | null {
  const p = str(raw).toLowerCase();
  if (p.includes('google')) return 'google';
  if (p.includes('meta') || p.includes('facebook') || p.includes('instagram')) return 'meta';
  if (p.includes('tiktok') || p.includes('tik tok')) return 'tiktok';
  if (p.includes('linkedin')) return 'linkedin';
  return null;
}

/** The variants written for one platform. */
export function variantsFor(draft: unknown, platform: UploadPlatform): Variant[] {
  const sets = isObj(draft) && Array.isArray(draft.platformSets) ? draft.platformSets : [];
  const out: Variant[] = [];
  for (const set of sets) {
    if (!isObj(set) || platformOfSet(set.platform) !== platform || !Array.isArray(set.variants)) continue;
    for (const v of set.variants) if (isObj(v) && str(v.headline)) out.push({ headline: str(v.headline), description: str(v.description), cta: str(v.cta) });
  }
  return out;
}

/** The landing page: a full https address with no login in it. */
export function parseFinalUrl(raw: unknown): string {
  const refuse = (): OpenwopError => new OpenwopError('validation_error', 'finalUrl must be a full https:// address with no user name or password.', 400, { field: 'finalUrl' });
  if (typeof raw !== 'string' || raw.length > 2048) throw refuse();
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw refuse(); }
  if (u.protocol !== 'https:' || u.username || u.password) throw refuse();
  return u.href;
}

/** A daily budget in the account's currency, as a person types it: "25" or "25.50". */
export function parseDailyBudget(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !/^\d{1,7}(\.\d{1,2})?$/.test(raw.trim()) || Number(raw) <= 0) {
    throw new OpenwopError('validation_error', 'dailyBudget must be a positive amount with at most two decimals, for example 25 or 25.50.', 400, { field: 'dailyBudget' });
  }
  return raw.trim();
}

/** One CSV cell. A cell a spreadsheet would run as a formula is neutralised with a
 *  leading apostrophe, and said, so a person can fix the copy instead. */
function cell(v: string, column: string, warnings: UploadWarning[]): string {
  let out = v.replace(/\r?\n/g, ' ');
  if (/^[=+\-@\t\r]/.test(out)) { out = `'${out}`; warnings.push({ code: 'cell_neutralised', detail: column }); }
  return /[",\n]/.test(out) || out !== out.trim() ? `"${out.replace(/"/g, '""')}"` : out;
}
function toCsv(header: string[], rows: string[][], warnings: UploadWarning[]): string {
  // UTF-8 with a byte-order mark: both tools read it, and accented copy survives.
  return '\uFEFF' + [header.join(','), ...rows.map((r) => r.map((v, i) => cell(v, header[i]!, warnings)).join(','))].join('\r\n') + '\r\n';
}
const unique = (xs: string[]): string[] => [...new Set(xs.filter(Boolean))];
const slug = (s: string): string => s.replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'campaign';

const PLATFORM_LABEL: Readonly<Record<UploadPlatform, string>> = { google: 'Google', meta: 'Meta', tiktok: 'TikTok', linkedin: 'LinkedIn' };
const FILE_SUFFIX: Readonly<Record<UploadPlatform, string>> = {
  google: 'google-ads-editor', meta: 'meta-ads-manager', tiktok: 'tiktok-paste-sheet', linkedin: 'linkedin-paste-sheet',
};
const EXT: Readonly<Record<string, string>> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' };
/** The file extension an image is saved under, or null for a type the platforms do not take. */
export const imageExtension = (contentType: string): string | null => EXT[contentType.split(';')[0]!.trim().toLowerCase()] ?? null;

/** Each group's name in the file, distinct: two groups of one name would be merged by the platform. */
function groupNamesOf(name: string, groups: UploadGroupInput[]): string[] {
  const seen = new Set<string>();
  return groups.map((g, gi) => {
    const base = `${name} - ${g.label.trim() || `ad group ${gi + 1}`}`;
    let out = base;
    for (let n = 2; seen.has(out.toLowerCase()); n++) out = `${base} (${n})`;
    seen.add(out.toLowerCase());
    return out;
  });
}

/** One ad of a group: copy, and the image it shows when the group has any. */
interface PlannedAd { variant: Variant; image?: UploadImage }

/**
 * The groups with their ads. Each image gets an ad and the copy rotates across
 * them; a group with fewer images than variants reuses its images. Capped at
 * MAX_ADS over the whole file. Image file names are unique in the file.
 */
function planGroups(name: string, groups: UploadGroupInput[], variants: Variant[], withImages: boolean, warnings: UploadWarning[]):
  { planned: Array<{ adGroup: string; ads: PlannedAd[] }>; images: UploadImage[] } {
  const used = new Set<string>();
  const images: UploadImage[] = [];
  const byAsset = new Map<string, UploadImage>();
  const planned: Array<{ adGroup: string; ads: PlannedAd[] }> = [];
  const names = groupNamesOf(name, groups);
  let total = 0; let leftOut = 0;
  groups.forEach((g, gi) => {
    const label = g.label.trim() || `ad group ${gi + 1}`;
    const named: UploadImage[] = [];
    if (withImages) {
      g.images.forEach((img, ii) => {
        const ext = imageExtension(img.contentType);
        if (!ext) return;
        let file = byAsset.get(img.assetId);
        if (!file) {
          const stem = `${slug(label)}_${ii + 1}`;
          let filename = `${stem}.${ext}`;
          for (let n = 2; used.has(filename.toLowerCase()); n++) filename = `${stem}-${n}.${ext}`;
          used.add(filename.toLowerCase());
          file = { assetId: img.assetId, filename, contentType: img.contentType, sizeBytes: img.sizeBytes };
          byAsset.set(img.assetId, file);
        }
        named.push(file);
      });
    }
    const count = Math.max(variants.length, named.length);
    const ads: PlannedAd[] = [];
    for (let i = 0; i < count; i++) {
      if (total >= MAX_ADS) { leftOut += 1; continue; }
      const image = named.length ? named[i % named.length] : undefined;
      ads.push({ variant: variants[i % variants.length]!, ...(image ? { image } : {}) });
      if (image && !images.includes(image)) images.push(image);
      total += 1;
    }
    if (ads.length) planned.push({ adGroup: names[gi]!, ads });
  });
  if (leftOut > 0) warnings.push({ code: 'ads_left_out', detail: String(leftOut) });
  return { planned, images };
}

export function buildUploadFile(platform: UploadPlatform, input: { campaignName: string; draft: unknown; finalUrl: string; dailyBudget?: string; groups?: UploadGroupInput[] }): UploadFile {
  const variants = variantsFor(input.draft, platform);
  const warnings: UploadWarning[] = [];
  if (variants.length === 0) {
    throw new OpenwopError('conflict', `The ad copy has no ${PLATFORM_LABEL[platform]} variants.`, 409, { reason: 'no_variants_for_platform', platform });
  }
  if (!input.dailyBudget) warnings.push({ code: 'no_daily_budget' });
  const name = input.campaignName.trim() || 'Campaign';
  const budget = input.dailyBudget ?? '';
  const groupsIn = input.groups && input.groups.length ? input.groups.slice(0, MAX_GROUPS) : [{ label: platform === 'google' ? 'ad group 1' : 'ad set 1', images: [] }];
  if (input.groups && input.groups.length > MAX_GROUPS) warnings.push({ code: 'groups_left_out', detail: String(input.groups.length - MAX_GROUPS) });
  let header: string[]; let rows: string[][]; let images: UploadImage[] = []; let groupCount: number;
  if (platform === 'google') {
    // One responsive search ad per ad group: Google combines up to 15 headlines and 4 descriptions itself.
    // A search ad shows no image, so none is named.
    const allHeadlines = unique(variants.map((v) => v.headline));
    const allDescriptions = unique(variants.map((v) => v.description));
    const headlines = allHeadlines.filter((h) => h.length <= GOOGLE.headlineChars);
    const descriptions = allDescriptions.filter((d) => d.length <= GOOGLE.descriptionChars);
    const tooLong = allHeadlines.length - headlines.length + allDescriptions.length - descriptions.length;
    if (tooLong > 0) warnings.push({ code: 'too_long_left_out', detail: String(tooLong) });
    const over = Math.max(0, headlines.length - GOOGLE.headlines) + Math.max(0, descriptions.length - GOOGLE.descriptions);
    if (over > 0) warnings.push({ code: 'over_limit_left_out', detail: String(over) });
    if (headlines.length < GOOGLE.minHeadlines || descriptions.length < GOOGLE.minDescriptions) {
      throw new OpenwopError('conflict', `A responsive search ad needs at least ${GOOGLE.minHeadlines} headlines of up to ${GOOGLE.headlineChars} characters and ${GOOGLE.minDescriptions} descriptions of up to ${GOOGLE.descriptionChars}.`, 409,
        { reason: 'too_few_for_google', headlines: headlines.length, descriptions: descriptions.length });
    }
    const h = headlines.slice(0, GOOGLE.headlines); const d = descriptions.slice(0, GOOGLE.descriptions);
    header = ['Campaign', 'Campaign type', 'Campaign status', 'Campaign daily budget', 'Ad group', 'Ad type',
      ...Array.from({ length: GOOGLE.headlines }, (_, i) => `Headline ${i + 1}`), ...Array.from({ length: GOOGLE.descriptions }, (_, i) => `Description ${i + 1}`), 'Final URL', 'Status'];
    const groupNames = groupNamesOf(name, groupsIn);
    rows = groupNames.map((adGroup) => [name, 'Search', 'Paused', budget, adGroup, 'Responsive search ad',
      ...Array.from({ length: GOOGLE.headlines }, (_, i) => h[i] ?? ''), ...Array.from({ length: GOOGLE.descriptions }, (_, i) => d[i] ?? ''), input.finalUrl, 'Paused']);
    groupCount = groupNames.length;
  } else {
    const { planned, images: named } = planGroups(name, groupsIn, variants, true, warnings);
    images = named;
    groupCount = planned.length;
    const hasImages = images.length > 0;
    const flat = planned.flatMap((g) => g.ads.map((ad) => ({ adGroup: g.adGroup, ad })));
    if (platform === 'meta') {
      header = ['Campaign Name', 'Campaign Status', 'Campaign Objective', 'Ad Set Name', 'Ad Set Daily Budget', 'Ad Name', 'Ad Status', 'Title', 'Body', 'Link', 'Call to Action', ...(hasImages ? ['Image File Name'] : [])];
      rows = flat.map(({ adGroup, ad }, i) => {
        const cta = META_CTA[ad.variant.cta.toLowerCase()] ?? '';
        if (ad.variant.cta && !cta) warnings.push({ code: 'cta_not_mapped', detail: ad.variant.cta });
        return [name, 'PAUSED', 'OUTCOME_TRAFFIC', adGroup, budget, `${name} - ad ${i + 1}`, 'PAUSED', ad.variant.headline, ad.variant.description, input.finalUrl, cta, ...(hasImages ? [ad.image?.filename ?? ''] : [])];
      });
    } else if (platform === 'tiktok') {
      // Field names as TikTok's help pages name them; a person pastes these into the template from their own account.
      header = ['Campaign Name', 'Ad group Name', 'Ad group Budget', 'Ad Name', 'Ad text', 'Call to action', 'Landing page URL', 'Image file name', 'Status'];
      rows = flat.map(({ adGroup, ad }, i) => {
        const cta = labelOf(TIKTOK_CTA, ad.variant.cta);
        if (ad.variant.cta && !cta) warnings.push({ code: 'cta_not_mapped', detail: ad.variant.cta });
        return [name, adGroup, budget, `${name} - ad ${i + 1}`, ad.variant.description || ad.variant.headline, cta, input.finalUrl, ad.image?.filename ?? '', 'Paused'];
      });
    } else {
      // LinkedIn: campaign, ad sets and ads to create by hand in Campaign Manager; images are added there too.
      header = ['Campaign Name', 'Ad Set Name', 'Ad Set Daily Budget', 'Ad Name', 'Headline', 'Description', 'Destination URL', 'Call to Action', 'Image file name', 'Status'];
      let tooLong = 0;
      rows = flat.map(({ adGroup, ad }, i) => {
        const cta = labelOf(LINKEDIN_CTA, ad.variant.cta);
        if (ad.variant.cta && !cta) warnings.push({ code: 'cta_not_mapped', detail: ad.variant.cta });
        const headline = ad.variant.headline.length <= LINKEDIN.headlineChars ? ad.variant.headline : (tooLong++, '');
        const description = ad.variant.description.length <= LINKEDIN.descriptionChars ? ad.variant.description : (tooLong++, '');
        return [name, adGroup, budget, `${name} - ad ${i + 1}`, headline, description, input.finalUrl, cta, ad.image?.filename ?? '', 'Paused'];
      });
      if (tooLong > 0) warnings.push({ code: 'too_long_left_out', detail: String(tooLong) });
    }
  }
  const csv = toCsv(header, rows, warnings);
  // One warning per kind and detail.
  const seen = new Set<string>();
  const deduped = warnings.filter((w) => { const k = `${w.code}\u0000${w.detail ?? ''}`; if (seen.has(k)) return false; seen.add(k); return true; });
  return {
    platform, kind: KIND_OF[platform], filename: `${slug(name)}_${FILE_SUFFIX[platform]}.csv`, csv, rows: rows.length,
    groups: groupCount, images, warnings: deduped, verified: false,
  };
}
