/**
 * ADR 1289 D4 — Google's tag on a published page, under Consent Mode v2 (basic).
 *
 * Loaded by the site runtime as a lazy chunk, and only after the visitor's stored
 * choice says `advertising: true` with a token the server issued
 * (`advertisingAllowedFor`). Nothing goes to Google before that:
 *
 *  1. the pixel route is asked with the consent token; it answers a Google id only
 *     to a subject the server agrees said yes (ADR 1289 D3);
 *  2. before Google's script is added, `consent default` sets all four signals to
 *     `denied`; `consent update` then sends what the visitor chose
 *     (`advertising` → `ad_storage`, `ad_user_data`, `ad_personalization`; the
 *     analytics decision → `analytics_storage`);
 *  3. every later change of either choice sends another `update`, and withdrawing
 *     advertising sends all four as `denied` (a page cannot unload a script).
 *
 * Only Google ids of a known shape are loaded (D6); Meta and TikTok are not loaded
 * by this module.
 *
 * ADR 1289 D10 — a thank-you page that names the lead it just stored
 * (`data-owp-lead`, put there by the server only for a clean submission) reports it
 * once, as a `conversion` to each Google Ads tag with a lead conversion label, with
 * the lead's event id as `transaction_id`. The server conversion uploads the same
 * id as its order id, so Google counts the lead once.
 */
import { visitorApiBase } from './visitorApi.js';
import { advertisingAllowedFor, consentTokenFor, decisionFor, subscribeVisitorConsent } from './visitorConsent.js';

/** ADR 1289 D6 — the same shape the server enforces on save. */
export const GOOGLE_TAG_ID_RE = /^(AW|G|GT|DC)-[A-Z0-9-]{4,30}$/;
const TAG_SRC = 'https://www.googletagmanager.com/gtag/js';

type Signal = 'granted' | 'denied';
export interface ConsentSignals {
  ad_storage: Signal;
  ad_user_data: Signal;
  ad_personalization: Signal;
  analytics_storage: Signal;
}

/** The four Consent Mode v2 signals for this visitor's current choices. */
export function consentSignalsFor(orgId: string): ConsentSignals {
  const ads: Signal = advertisingAllowedFor(orgId) ? 'granted' : 'denied';
  const analytics: Signal = ads === 'granted' && decisionFor(orgId) === 'allowed' ? 'granted' : 'denied';
  return { ad_storage: ads, ad_user_data: ads, ad_personalization: ads, analytics_storage: analytics };
}

const ALL_DENIED: ConsentSignals = { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied', analytics_storage: 'denied' };

interface GtagWindow { dataLayer?: unknown[]; gtag?: (...args: unknown[]) => void }

/** Google's own snippet: gtag.js reads `arguments` objects from `dataLayer`, and
 *  treats a plain array differently, so the shim must push `arguments`. */
function installGtag(w: GtagWindow): (...args: unknown[]) => void {
  w.dataLayer = w.dataLayer ?? [];
  if (!w.gtag) {
    const layer = w.dataLayer;
    w.gtag = function gtag() {
      // gtag.js requires the Arguments object, not a rest array.
      layer.push(arguments);
    };
  }
  return w.gtag;
}

interface GoogleTag { id: string; leadLabel?: string }
const LABEL_RE = /^[A-Za-z0-9_-]{6,64}$/;
const LEAD_ID_RE = /^form:[A-Za-z0-9:_-]{1,128}$/;

/** The Google tags the server lets this visitor load, or none. Any failure is none. */
async function googleTagsFor(orgId: string): Promise<GoogleTag[]> {
  const ct = consentTokenFor(orgId);
  if (!ct) return [];
  try {
    const r = await fetch(`${visitorApiBase()}/host/openwop-app/public/${encodeURIComponent(orgId)}/pixels?ct=${encodeURIComponent(ct)}`, { credentials: 'omit' });
    if (!r.ok) return [];
    const body = (await r.json()) as { pixels?: Array<{ platform?: unknown; pixelId?: unknown; leadConversionLabel?: unknown }> };
    return (body.pixels ?? [])
      .filter((p) => p.platform === 'google' && typeof p.pixelId === 'string' && GOOGLE_TAG_ID_RE.test(p.pixelId))
      .map((p) => ({
        id: p.pixelId as string,
        ...(typeof p.leadConversionLabel === 'string' && LABEL_RE.test(p.leadConversionLabel) && (p.pixelId as string).startsWith('AW-') ? { leadLabel: p.leadConversionLabel } : {}),
      }));
  } catch {
    return [];
  }
}

/**
 * Start Google's tag for this visitor, if they allowed advertising and the site
 * runs a Google tag. Resolves to a stop function (it stops the updates; the
 * script, once added, stays for the page's life with consent set to what the
 * visitor last chose).
 */
export async function startGoogleTag(orgId: string, doc: Document = document): Promise<() => void> {
  if (!advertisingAllowedFor(orgId)) return () => undefined;
  const tags = await googleTagsFor(orgId);
  const ids = tags.map((g) => g.id);
  // Re-check after the await: the visitor may have withdrawn meanwhile.
  if (ids.length === 0 || !advertisingAllowedFor(orgId)) return () => undefined;
  const w = (doc.defaultView ?? window) as unknown as GtagWindow;
  const gtag = installGtag(w);
  gtag('consent', 'default', { ...ALL_DENIED, wait_for_update: 500 });
  let last = consentSignalsFor(orgId);
  gtag('consent', 'update', last);
  gtag('js', new Date());
  for (const id of ids) gtag('config', id);
  reportLead(doc, tags, gtag);
  const script = doc.createElement('script');
  script.async = true;
  script.src = `${TAG_SRC}?id=${encodeURIComponent(ids[0]!)}`;
  doc.head.appendChild(script);
  return subscribeVisitorConsent(() => {
    const next = consentSignalsFor(orgId);
    if (JSON.stringify(next) === JSON.stringify(last)) return;
    last = next;
    gtag('consent', 'update', next);
  });
}

/** ADR 1289 D10 — the lead this thank-you page names, once per page: the marker is
 *  removed when read, so a later start of the tag on the same page sends nothing. */
function reportLead(doc: Document, tags: GoogleTag[], gtag: (...args: unknown[]) => void): void {
  const marker = doc.querySelector<HTMLElement>('[data-owp-lead]');
  const eventId = marker?.dataset.owpLead;
  marker?.remove();
  if (!eventId || !LEAD_ID_RE.test(eventId)) return;
  for (const tag of tags) {
    if (tag.leadLabel) gtag('event', 'conversion', { send_to: `${tag.id}/${tag.leadLabel}`, transaction_id: eventId });
  }
}
