/**
 * ADR 1289 — ad tags on a published page, and the visitor's `advertising` choice.
 *
 *  - D2: the banner asks about advertising only on a site that runs an ad tag:
 *    this feature on for the tenant, the owner's public runtime not lapsed, and an
 *    active pixel on the site's org. Registered on the consent feature's
 *    visitor-choice seam (ADR 0951 D1), which lists it in the posture `choices`.
 *  - D3: the public pixel route answers only a visitor whose CONSENT TOKEN's
 *    subject recorded `advertising: true` (strict, ADR 1289 D1). Any doubt answers
 *    "no" — an absent or invalid token, an unreadable record.
 *  - D7: the conversions relay judges the same token subject for the same
 *    category, at intake and again at send, and stores that subject on the row,
 *    so erasure by consent subject finds it.
 *  - D5: a site whose active pixel is Google's admits Google's tag origins in its
 *    prerender CSP, and no other site does.
 *
 * Host-extension only; no wire change.
 */
import type { Request } from 'express';
import { resolveToggle } from '../../host/featureToggles/service.js';
import { ownerPublicRuntimeLapsed } from '../../host/publicLapse.js';
import { isAllowed, visitorConsentContextOf } from '../../host/consentSeam.js';
import { registerSiteScriptOrigins, type SiteScriptOrigins } from '../../host/siteScriptOrigins.js';
import { registerVisitorChoiceProvider } from '../consent/consentService.js';
import { createLogger } from '../../observability/logger.js';
import { listPixels, GOOGLE_TAG_ID_RE } from './pixelService.js';

const log = createLogger('features.campaign-connectors.ad-tags');
const TOGGLE_ID = 'campaign-connectors';


/** D5 — Google's documented origins for Google Ads and GA4 through gtag.js. Fixed
 *  literals, never tenant input. `img-src` and `frame-src` already admit `https:`. */
export const GOOGLE_TAG_ORIGINS: SiteScriptOrigins = {
  script: ['https://www.googletagmanager.com', 'https://www.googleadservices.com', 'https://www.google.com', 'https://googleads.g.doubleclick.net'],
  connect: [
    'https://www.googletagmanager.com', 'https://*.google-analytics.com', 'https://*.analytics.google.com',
    'https://googleads.g.doubleclick.net', 'https://*.g.doubleclick.net', 'https://www.google.com', 'https://pagead2.googlesyndication.com',
  ],
};

/** The active ad tags of one site's org, when the site may run any at all. A read
 *  that fails answers "none": the banner then asks nothing and the CSP stays shut. */
export async function siteAdTags(tenantId: string, orgId: string): Promise<{ any: boolean; google: boolean }> {
  try {
    if (!(await resolveToggle(TOGGLE_ID, { tenantId }))?.enabled) return { any: false, google: false };
    if (await ownerPublicRuntimeLapsed(TOGGLE_ID, tenantId)) return { any: false, google: false };
    const active = (await listPixels(tenantId, orgId)).filter((p) => p.active);
    return { any: active.length > 0, google: active.some((p) => p.platform === 'google' && GOOGLE_TAG_ID_RE.test(p.pixelId)) };
  } catch (err) {
    log.warn('site_ad_tags_unreadable', { tenantId, error: err instanceof Error ? err.name : 'unknown' });
    return { any: false, google: false };
  }
}

/** D7 — may this consent subject's data go to the ad platforms? Strict
 *  `advertising` (D1). A store that cannot be read is `'unreadable'`, never "yes":
 *  the relay intake refuses on it, the send-time check holds the row. */
export async function advertisingAllowedForSubject(tenantId: string, subject: string, lane: 'pixels' | 'conversions' | 'conversions-send'): Promise<boolean | 'unreadable'> {
  try {
    return await isAllowed(tenantId, subject, 'advertising');
  } catch (err) {
    log.warn('advertising_consent_unreadable', { tenantId, lane, error: err instanceof Error ? err.name : 'unknown' });
    return 'unreadable';
  }
}

/** D3, D7 — the subject behind a consent token and its `advertising` answer.
 *  `null` when the token is absent or invalid, or names no subject. */
export async function advertisingDecisionFor(req: Request, tenantId: string, consentToken: unknown, lane: 'pixels' | 'conversions'): Promise<{ subject: string; allowed: boolean | 'unreadable' } | null> {
  if (typeof consentToken !== 'string' || consentToken.length === 0 || consentToken.length > 512) return null;
  let subject: string | undefined;
  try {
    subject = visitorConsentContextOf(req, tenantId, consentToken).tokenSubject;
  } catch (err) {
    log.warn('advertising_consent_token_unreadable', { tenantId, lane, error: err instanceof Error ? err.name : 'unknown' });
    return null;
  }
  return subject ? { subject, allowed: await advertisingAllowedForSubject(tenantId, subject, lane) } : null;
}

/** D3 — did the visitor behind this consent token say yes to advertising?
 *  Never throws: an invalid token or an unreadable record is "no". */
export async function advertisingAllowedFor(req: Request, tenantId: string, consentToken: unknown): Promise<boolean> {
  return (await advertisingDecisionFor(req, tenantId, consentToken, 'pixels'))?.allowed === true;
}

// D2 — a provider that needs the org offers nothing without it (the seam's rule).
registerVisitorChoiceProvider('advertising', async (tenantId, orgId) => (orgId ? (await siteAdTags(tenantId, orgId)).any : false));
// D5
registerSiteScriptOrigins('campaign-connectors:google-tag', async (tenantId, orgId) => ((await siteAdTags(tenantId, orgId)).google ? GOOGLE_TAG_ORIGINS : null));
