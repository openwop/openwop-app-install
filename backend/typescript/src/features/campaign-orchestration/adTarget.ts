/**
 * ADR 0167 (addition 2026-12-26) — the ad account a campaign's approved ads go to.
 *
 * The ad channel could always create a paused platform campaign, but only when its
 * run was handed an ad account, and nothing on the campaign held one: every run
 * started from the campaign page wrote a document instead. The choice is a fact of
 * the campaign, so it is stored there and the publish step reads it
 * (`surface.ts` `adTarget`) whichever way the channel run was started.
 *
 * It is a destination, not a permission. Client ownership of the account, the spend
 * gate and "created paused" are all still the ads adapter's, at the moment of writing.
 */
import { OpenwopError } from '../../types.js';
import { strictCurrencyExponent } from '../../host/currencyUnits.js';
import { parseFinalUrl } from './adUploadFiles.js';

export const AD_TARGET_PLATFORMS = ['meta', 'google', 'tiktok', 'linkedin'] as const;
export type AdTargetPlatform = (typeof AD_TARGET_PLATFORMS)[number];

export interface CampaignAdTarget {
  platform: AdTargetPlatform;
  adAccountId: string;
  /** Where the ads send people (https). The publish step adds the brief's UTM tags. */
  landingUrl: string;
  /** The starting daily budget, in minor units of `currency` (the ad account's own). */
  dailyBudgetMinor: number;
  currency: string;
  /** Meta only, required there: the Facebook Page the ads run from. */
  pageId?: string;
  /** TikTok only, required there: the identity the ads run as. */
  identityId?: string;
  /** Google only, required there: a person's declaration. Never filled in for them. */
  euPoliticalAdvertising?: 'contains' | 'does_not_contain';
}

/** The one extra fact each platform needs. LinkedIn needs none. */
const EXTRA: Readonly<Record<AdTargetPlatform, 'pageId' | 'identityId' | 'euPoliticalAdvertising' | null>> = {
  meta: 'pageId', google: 'euPoliticalAdvertising', tiktok: 'identityId', linkedin: null,
};
/** Same form as the live-sync settings accept (`campaign-connectors/syncService.ts`). */
const ACCOUNT_RE = /^(act_)?[0-9]{1,20}$|^[0-9]{3}-[0-9]{3}-[0-9]{4}$/;

const bad = (message: string, field: string): OpenwopError => new OpenwopError('validation_error', message, 400, { field });
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Closed-world parse of an `adTarget` body. `null` clears it. */
export function parseCampaignAdTarget(raw: unknown): CampaignAdTarget | null {
  if (raw === null) return null;
  if (!isObj(raw)) throw bad('adTarget must be an object or null.', 'adTarget');
  const platform = AD_TARGET_PLATFORMS.find((p) => p === raw.platform);
  if (!platform) throw bad(`adTarget.platform must be one of: ${AD_TARGET_PLATFORMS.join(', ')}.`, 'adTarget.platform');
  const extra = EXTRA[platform];
  const allowed = ['platform', 'adAccountId', 'landingUrl', 'dailyBudgetMinor', 'currency', ...(extra ? [extra] : [])];
  const unknown = Object.keys(raw).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) throw bad(`adTarget has field(s) ${platform} does not take: ${unknown.join(', ')}.`, 'adTarget');

  const adAccountId = typeof raw.adAccountId === 'string' ? raw.adAccountId.trim() : '';
  if (!ACCOUNT_RE.test(adAccountId)) throw bad('adTarget.adAccountId is not an ad account id (Meta act_<digits>, Google 123-456-7890).', 'adTarget.adAccountId');
  let landingUrl: string;
  try { landingUrl = parseFinalUrl(raw.landingUrl); } catch { throw bad('adTarget.landingUrl must be a full https:// address with no user name or password.', 'adTarget.landingUrl'); }
  const { dailyBudgetMinor, currency } = raw;
  if (typeof dailyBudgetMinor !== 'number' || !Number.isSafeInteger(dailyBudgetMinor) || dailyBudgetMinor <= 0) throw bad('adTarget.dailyBudgetMinor must be a positive whole number of minor units.', 'adTarget.dailyBudgetMinor');
  if (typeof currency !== 'string' || strictCurrencyExponent(currency) === null) throw bad('adTarget.currency must be an ISO 4217 code, for example USD.', 'adTarget.currency');

  const out: CampaignAdTarget = { platform, adAccountId, landingUrl, dailyBudgetMinor, currency };
  if (extra === 'euPoliticalAdvertising') {
    const v = raw.euPoliticalAdvertising;
    if (v !== 'contains' && v !== 'does_not_contain') throw bad("Google needs adTarget.euPoliticalAdvertising: 'contains' or 'does_not_contain'.", 'adTarget.euPoliticalAdvertising');
    out.euPoliticalAdvertising = v;
  } else if (extra) {
    const given = raw[extra];
    const v = typeof given === 'string' ? given.trim() : '';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(v)) throw bad(`adTarget.${extra} is required for ${platform}.`, `adTarget.${extra}`);
    out[extra] = v;
  }
  return out;
}

export function sameAdTarget(a: CampaignAdTarget | undefined, b: CampaignAdTarget | null): boolean {
  if (!a || !b) return !a && !b;
  return a.platform === b.platform && a.adAccountId === b.adAccountId && a.landingUrl === b.landingUrl
    && a.dailyBudgetMinor === b.dailyBudgetMinor && a.currency === b.currency && a.pageId === b.pageId
    && a.identityId === b.identityId && a.euPoliticalAdvertising === b.euPoliticalAdvertising;
}
