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
 */
import { OpenwopError } from '../../types.js';

export type UploadPlatform = 'google' | 'meta';
export const UPLOAD_PLATFORMS: readonly UploadPlatform[] = ['google', 'meta'];

export interface UploadWarning {
  code: 'no_daily_budget' | 'cell_neutralised' | 'too_long_left_out' | 'cta_not_mapped' | 'over_limit_left_out';
  /** What it is about: a column name, a call to action, a count. */
  detail?: string;
}
export interface UploadFile { platform: UploadPlatform; filename: string; csv: string; rows: number; warnings: UploadWarning[]; verified: false }

interface Variant { headline: string; description: string; cta: string }

/** Google's own limits for a responsive search ad. */
const GOOGLE = { headlines: 15, descriptions: 4, headlineChars: 30, descriptionChars: 90, minHeadlines: 3, minDescriptions: 2 };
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

export function buildUploadFile(platform: UploadPlatform, input: { campaignName: string; draft: unknown; finalUrl: string; dailyBudget?: string }): UploadFile {
  const variants = variantsFor(input.draft, platform);
  const warnings: UploadWarning[] = [];
  if (variants.length === 0) {
    throw new OpenwopError('conflict', `The ad copy has no ${platform === 'google' ? 'Google' : 'Meta'} variants.`, 409, { reason: 'no_variants_for_platform', platform });
  }
  if (!input.dailyBudget) warnings.push({ code: 'no_daily_budget' });
  const name = input.campaignName.trim() || 'Campaign';
  const budget = input.dailyBudget ?? '';
  let header: string[]; let rows: string[][];
  if (platform === 'google') {
    // One responsive search ad: Google combines up to 15 headlines and 4 descriptions itself.
    const allHeadlines = unique(variants.map((v) => v.headline));
    const allDescriptions = unique(variants.map((v) => v.description));
    const headlines = allHeadlines.filter((h) => h.length <= GOOGLE.headlineChars);
    const descriptions = allDescriptions.filter((d) => d.length <= GOOGLE.descriptionChars);
    const tooLong = allHeadlines.length - headlines.length + allDescriptions.length - descriptions.length;
    if (tooLong > 0) warnings.push({ code: 'too_long_left_out', detail: String(tooLong) });
    const over = Math.max(0, headlines.length - GOOGLE.headlines) + Math.max(0, descriptions.length - GOOGLE.descriptions);
    if (over > 0) warnings.push({ code: 'over_limit_left_out', detail: String(over) });
    if (headlines.length < GOOGLE.minHeadlines || descriptions.length < GOOGLE.minDescriptions) {
      throw new OpenwopError('conflict', `A responsive search ad needs at least ${GOOGLE.minHeadlines} headlines of up to ${GOOGLE.headlineChars} characters and ${GOOGLE.minDescriptions} descriptions of up to ${GOOGLE.descriptionChars}; the copy has ${headlines.length} and ${descriptions.length}.`, 409,
        { reason: 'too_few_for_google', headlines: headlines.length, descriptions: descriptions.length });
    }
    const h = headlines.slice(0, GOOGLE.headlines); const d = descriptions.slice(0, GOOGLE.descriptions);
    header = ['Campaign', 'Campaign type', 'Campaign status', 'Campaign daily budget', 'Ad group', 'Ad type',
      ...Array.from({ length: GOOGLE.headlines }, (_, i) => `Headline ${i + 1}`), ...Array.from({ length: GOOGLE.descriptions }, (_, i) => `Description ${i + 1}`), 'Final URL', 'Status'];
    rows = [[name, 'Search', 'Paused', budget, `${name} - ad group 1`, 'Responsive search ad',
      ...Array.from({ length: GOOGLE.headlines }, (_, i) => h[i] ?? ''), ...Array.from({ length: GOOGLE.descriptions }, (_, i) => d[i] ?? ''), input.finalUrl, 'Paused']];
  } else {
    header = ['Campaign Name', 'Campaign Status', 'Campaign Objective', 'Ad Set Name', 'Ad Set Daily Budget', 'Ad Name', 'Ad Status', 'Title', 'Body', 'Link', 'Call to Action'];
    rows = variants.map((v, i) => {
      const cta = META_CTA[v.cta.toLowerCase()] ?? '';
      if (v.cta && !cta) warnings.push({ code: 'cta_not_mapped', detail: v.cta });
      return [name, 'PAUSED', 'OUTCOME_TRAFFIC', `${name} - ad set 1`, budget, `${name} - ad ${i + 1}`, 'PAUSED', v.headline, v.description, input.finalUrl, cta];
    });
  }
  const csv = toCsv(header, rows, warnings);
  // One warning per kind and detail.
  const seen = new Set<string>();
  const deduped = warnings.filter((w) => { const k = `${w.code}\u0000${w.detail ?? ''}`; if (seen.has(k)) return false; seen.add(k); return true; });
  return { platform, filename: `${slug(name)}_${platform === 'google' ? 'google-ads-editor' : 'meta-ads-manager'}.csv`, csv, rows: rows.length, warnings: deduped, verified: false };
}
