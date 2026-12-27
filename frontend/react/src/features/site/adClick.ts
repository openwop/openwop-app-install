/**
 * ADR 1289 D9 — the ad click a visitor arrived with, kept so a form lead can name it.
 *
 * An ad platform matches a server conversion to the ad that was clicked by the click
 * id it put on the landing address (Google `gclid`, or `gbraid`/`wbraid` from iOS
 * apps; Meta `fbclid`). Without it, a lead matches only by its hashed email.
 *
 * The rule is the visitor's advertising choice, and nothing else:
 *  - a click id is read from the address bar and kept only while the visitor has said
 *    yes to advertising (`advertisingAllowedFor`), so a yes given on the landing page
 *    keeps the id that page carried;
 *  - a withdrawal or a refusal deletes what was kept, at once, and so does a site
 *    that no longer asks about advertising. While the site's settings are still
 *    loading nothing is decided: what was kept stays, and nothing new is kept;
 *  - what is kept expires after 90 days, Meta's window for a click;
 *  - it is kept per site (`owp:adclick:<orgId>`), so one site's click never reaches
 *    another's leads.
 *
 * The analytics beacon never sends these values (`visitorSignal.ts` sends a marker
 * only). Storage can throw (private mode): then nothing is kept.
 */
import { advertisingAllowedFor, advertisingOfferedFor, regimeFor, storedChoice } from './visitorConsent.js';
import { readRaw, removeRaw, writeRaw, prefixedSpec, STORAGE_PREFIXES, type StorageKeySpec } from '../../platform/storage.js';

export interface AdClick { gclid?: string; gbraid?: string; wbraid?: string; fbclid?: string; fbclidAt?: number }
interface Kept extends AdClick { at: number }

const KEYS = ['gclid', 'gbraid', 'wbraid', 'fbclid'] as const;
/** The server's shape (`publicSubmit.ts` `adClickOf`): anything else is not kept. */
const CLICK_ID_RE = /^[A-Za-z0-9._~-]{1,256}$/;
export const AD_CLICK_MAX_AGE_MS = 90 * 86_400_000;
const specOf = (orgId: string): StorageKeySpec => prefixedSpec(STORAGE_PREFIXES.adClick, orgId);

/** A decision against advertising that is KNOWN: a stored choice without a yes, or a
 *  site whose settings loaded and no longer ask. Unknown (still loading, or a failed
 *  read) is not a refusal. */
function refused(orgId: string): boolean {
  const c = storedChoice(orgId);
  if (c && c.advertising !== true) return true;
  const regime = regimeFor(orgId);
  return (regime === 'opt-in' || regime === 'opt-out') && !advertisingOfferedFor(orgId);
}

function clicksIn(search: string, nowMs: number): AdClick | undefined {
  const q = new URLSearchParams(search);
  const out: AdClick = {};
  for (const k of KEYS) {
    const v = q.get(k)?.trim();
    if (v && CLICK_ID_RE.test(v)) out[k] = v;
  }
  if (out.fbclid) out.fbclidAt = nowMs;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Apply the visitor's current choice for this site: under an advertising yes, keep a
 * click id the address carries (a newer click replaces the old one); otherwise delete
 * whatever was kept. Call it at start and on every change of the choice.
 */
export function syncAdClick(orgId: string, search: string = typeof window === 'undefined' ? '' : window.location.search, nowMs = Date.now()): void {
  if (refused(orgId)) { removeRaw(specOf(orgId)); return; }
  if (!advertisingAllowedFor(orgId)) return;
  const click = clicksIn(search, nowMs);
  if (click) writeRaw(specOf(orgId), JSON.stringify({ ...click, at: nowMs } satisfies Kept));
}

/** The click to send with a lead: only under an advertising yes, and only inside its
 *  90 days. Anything unreadable, expired or refused is none (and is deleted). */
export function adClickFor(orgId: string, nowMs = Date.now()): AdClick | undefined {
  try {
    const raw = readRaw(specOf(orgId));
    if (!raw) return undefined;
    const kept = JSON.parse(raw) as Partial<Kept>;
    if (refused(orgId) || typeof kept.at !== 'number' || kept.at > nowMs || nowMs - kept.at > AD_CLICK_MAX_AGE_MS) {
      removeRaw(specOf(orgId));
      return undefined;
    }
    if (!advertisingAllowedFor(orgId)) return undefined;
    const out: AdClick = {};
    for (const k of KEYS) { const v = kept[k]; if (typeof v === 'string' && CLICK_ID_RE.test(v)) out[k] = v; }
    if (out.fbclid && typeof kept.fbclidAt === 'number') out.fbclidAt = kept.fbclidAt;
    else delete out.fbclid;
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}
