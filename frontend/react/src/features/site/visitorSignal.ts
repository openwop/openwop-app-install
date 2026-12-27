/**
 * Where a public visitor came from, and who they are to analytics: the ONE reader
 * of campaign tags, referrer and visitor key for everything a visitor does on a
 * public page (page views, form submissions, checkout, the funnel steps).
 *
 * Without it each surface read (or forgot to read) the address bar for itself, so a
 * visit was recorded with no source and a sale could not be traced back to one.
 *
 * CONSENT (ADR 0860 D5). Reading the address bar and `document.referrer` stores
 * nothing, so that is always allowed. KEEPING the tags for a later page is device
 * storage, so `sessionStorage['owp:src:<orgId>']` is written only while the
 * visitor's decision is `allowed`, and removed when it is `denied`. Until then the
 * tags live in this module's memory, which ends with the document.
 *
 * React-free and `client/config`-free: the tenant site runtime (ADR 1015 D2) loads it.
 */
import { readRaw, removeRaw, writeRaw, type StorageKeySpec } from '../../platform/storage.js';
import { consentTokenFor, decisionFor, getVisitorKey, loadPosture, subscribeVisitorConsent } from './visitorConsent.js';
import { sendCtaClick, sendPageview } from './visitorBeacon.js';

/** The analytics ingest spelling (`Utm` in `analyticsService.ts`): no `utm_` prefix. */
export type VisitorUtm = { source?: string; medium?: string; campaign?: string; term?: string; content?: string; id?: string };
export interface VisitSource { utm?: VisitorUtm; referrer?: string }
/** What a conversion sends: the key only under consent, always with its source. */
export interface VisitorSignal extends VisitSource { visitorKey: string; consentToken?: string }

const TAGS = ['source', 'medium', 'campaign', 'term', 'content', 'id'] as const;
const MAX = 256;
const storeSpec = (orgId: string): StorageKeySpec => ({ key: `owp:src:${orgId}`, area: 'session', cls: 'pref', note: 'how this visit arrived (campaign tags, referrer)' });

const landings = new Map<string, VisitSource>();
/** Every org noted in this document, tagged or not: a withdrawal clears its stored copy. */
const noted = new Set<string>();
/** Orgs whose first page view of this document has been sent: a single-page app keeps
 *  one `document.referrer` for every route, so only the first may carry it. */
const arrived = new Set<string>();
let watching = false;

/** The campaign tags in an address, in the ingest spelling. */
export function utmFrom(search: string): VisitorUtm | undefined {
  const q = new URLSearchParams(search);
  const out: VisitorUtm = {};
  for (const k of TAGS) { const v = q.get(`utm_${k}`)?.trim(); if (v) out[k] = v.slice(0, MAX); }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** ADR 1276 D2 (ANL-03) — the ad click ids the intake knows (`ClickIds`). */
const CLICK_IDS = ['gclid', 'fbclid', 'ttclid', 'li_fat_id'] as const;
export type VisitorClickIds = Partial<Record<(typeof CLICK_IDS)[number], '1'>>;

/**
 * ADR 1276 D2 — which ad platforms' click ids the address carries, as a marker only:
 * the identifier itself is never sent. Analytics needs only that the visit came from an
 * ad click (attribution reads the kind, `touchPaths.ts`); the value is an ad platform's
 * identifier, which the conversion upload takes under MARKETING consent through its own
 * pixel lane, never under analytics consent through this beacon.
 */
export function clickIdsFrom(search: string): VisitorClickIds | undefined {
  const q = new URLSearchParams(search);
  const out: VisitorClickIds = {};
  for (const k of CLICK_IDS) if (q.get(k)?.trim()) out[k] = '1';
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The page that sent the visitor here, without its query. A page of this same site
 *  is not a source. */
export function externalReferrer(): string | undefined {
  try {
    const u = new URL(document.referrer);
    return u.origin === window.location.origin ? undefined : `${u.origin}${u.pathname}`;
  } catch { return undefined; }
}

/** Keep or drop the stored copy as the decision says. `unknown` touches nothing. */
function applyDecision(orgId: string): void {
  const decision = decisionFor(orgId);
  if (decision === 'denied') removeRaw(storeSpec(orgId));
  const landing = arrival(orgId);
  // With storage blocked this writes nothing and the in-memory copy serves this document.
  if (decision === 'allowed' && landing) writeRaw(storeSpec(orgId), JSON.stringify(landing));
}

/**
 * Remember how the visitor arrived, so a step or page later in the visit can still
 * say it. New tags replace older ones (the latest campaign click is the touch); an
 * untagged page changes nothing. Call it when a public page opens.
 */
export function noteLanding(orgId: string): void {
  if (!orgId || typeof window === 'undefined') return;
  const utm = utmFrom(window.location.search);
  const referrer = externalReferrer();
  if (utm) landings.set(orgId, { utm, ...(referrer ? { referrer } : {}) });
  else if (referrer && !landings.has(orgId)) landings.set(orgId, { referrer });
  noted.add(orgId);
  if (!watching) {
    watching = true;
    subscribeVisitorConsent(() => { for (const id of noted) applyDecision(id); });
  }
  applyDecision(orgId);
}

/** How the visitor arrived: tags seen in this document, else what an earlier page of
 *  the visit kept, else a bare referrer. That order is what stops a trip to a payment
 *  page and back (an untagged arrival from another site) replacing the campaign. */
function arrival(orgId: string): VisitSource | undefined {
  const here = landings.get(orgId);
  return here?.utm ? here : stored(orgId) ?? here;
}

function stored(orgId: string): VisitSource | undefined {
  if (decisionFor(orgId) !== 'allowed') return undefined;
  try {
    const v: unknown = JSON.parse(readRaw(storeSpec(orgId)) ?? 'null');
    if (!v || typeof v !== 'object') return undefined;
    const { utm, referrer } = v as { utm?: unknown; referrer?: unknown };
    const tags: VisitorUtm = {};
    if (utm && typeof utm === 'object') for (const k of TAGS) { const s = (utm as Record<string, unknown>)[k]; if (typeof s === 'string' && s) tags[k] = s; }
    return { ...(Object.keys(tags).length > 0 ? { utm: tags } : {}), ...(typeof referrer === 'string' && referrer ? { referrer } : {}) };
  } catch { return undefined; }
}

/** The source of THIS VISIT: the address bar, else how the visitor arrived. */
export function visitSource(orgId: string): VisitSource {
  const utm = utmFrom(window.location.search);
  const kept = arrival(orgId) ?? {};
  const referrer = kept.referrer ?? externalReferrer();
  const tags = utm ?? kept.utm;
  return { ...(tags ? { utm: tags } : {}), ...(referrer ? { referrer } : {}) };
}

/** Who and where from, for a conversion. Null while the decision does not allow a
 *  visitor key; the conversion itself still goes ahead without it. */
export function visitorSignal(orgId: string): VisitorSignal | null {
  const visitorKey = getVisitorKey(orgId);
  if (!visitorKey) return null;
  const consentToken = consentTokenFor(orgId);
  return { visitorKey, ...(consentToken ? { consentToken } : {}), ...visitSource(orgId) };
}

/** The same source in the `utm_*` spelling the form and funnel APIs take. */
export function utmParams(utm: VisitorUtm | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of TAGS) { const v = utm?.[k]; if (v) out[`utm_${k}`] = v; }
  return out;
}

/**
 * Send ONE page view for the page that is open now: at once when the decision
 * already allows it, else as soon as the posture or the visitor's answer does. The
 * caller stops it when the page goes away, so a later answer is never counted
 * against a page the visitor has left.
 *
 * The first page view of the document says how the visitor arrived; later ones carry
 * only tags in their own address, so one arrival is never counted as several.
 */
export function trackPageview(orgId: string, experiment?: { experimentId: string; variant: string }): () => void {
  noteLanding(orgId);
  const openedWith = clickIdsFrom(window.location.search);
  let sent = false;
  const attempt = (): void => {
    if (sent) return;
    const vk = getVisitorKey(orgId);
    if (!vk) return;
    sent = true;
    const first = !arrived.has(orgId);
    arrived.add(orgId);
    const utm = utmFrom(window.location.search) ?? (first ? landings.get(orgId)?.utm : undefined);
    const referrer = first ? externalReferrer() : undefined;
    // ADR 1276 D2 — an ad click is named on the arrival only, like the referrer, and
    // read from the address the page opened at (a late consent answer sends later).
    const clickIds = first ? openedWith : undefined;
    sendPageview(orgId, vk, experiment, { ...(utm ? { utm } : {}), ...(referrer ? { referrer } : {}), ...(clickIds ? { clickIds } : {}) });
  };
  const stop = subscribeVisitorConsent(attempt);
  attempt();
  if (!sent) void loadPosture(orgId); // emits when it settles, which re-runs `attempt`
  return stop;
}

/**
 * Send the first click on a main button of a tested page, once per page opened.
 * Nothing is listened for without an experiment: that click has no other reader.
 * Delegated, so it covers a button that renders later; it never delays the link.
 */
export function trackCtaClick(orgId: string, experiment?: { experimentId: string; variant: string }): () => void {
  if (!experiment) return () => undefined;
  const onClick = (e: MouseEvent): void => {
    if (!(e.target instanceof Element) || !e.target.closest('.cms-public-page a.fp-btn--primary')) return;
    const vk = getVisitorKey(orgId);
    if (!vk) return;
    stop();
    sendCtaClick(orgId, vk, experiment);
  };
  // Capture phase: a router link's own handler cannot swallow it.
  const stop = (): void => document.removeEventListener('click', onClick, true);
  document.addEventListener('click', onClick, true);
  return stop;
}

/** Test seam: module state is per document. */
export function __resetVisitorSignalForTests(): void { landings.clear(); noted.clear(); arrived.clear(); }
