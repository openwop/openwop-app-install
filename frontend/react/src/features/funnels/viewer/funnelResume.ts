/**
 * Campaign Studio FUN-03 — a returning visitor's place in a funnel.
 *
 * The place is the step index only. It stays on the visitor's device (it is never
 * sent anywhere) and is written only once the visitor's consent decision allows
 * device storage: the same rule as the visitor key (ADR 0860). A refusal removes it.
 *
 * It is an OFFER, never a redirect: the entry link still opens the entry step, with
 * a way to go on from the saved step. The server serves that step like any deep
 * link, so a place that no longer exists falls back to the entry.
 */

/** A saved place is forgotten after this long. */
export const PLACE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface FunnelPlace {
  /** Zero-based step index, always past the entry. */
  ix: number;
  /** The funnel's step count when the place was saved: a funnel that has since
   *  gained or lost steps does not offer the old place. */
  stepCount: number;
}

const KEY = (orgId: string, slug: string): string => `funnel-place:${orgId}:${slug}`;

function store(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage; } catch { return null; }
}

/** Remember the step the visitor is on. A place at the entry, or outside the funnel,
 *  is not a place: nothing is written. */
export function savePlace(orgId: string, slug: string, place: FunnelPlace, now: number): void {
  if (!orgId || !slug) return;
  if (!Number.isInteger(place.ix) || !Number.isInteger(place.stepCount) || place.ix < 1 || place.ix >= place.stepCount) return;
  try { store()?.setItem(KEY(orgId, slug), JSON.stringify({ ix: place.ix, stepCount: place.stepCount, at: now })); } catch { /* private mode: no place kept */ }
}

/** The saved place, or null when there is none, it is malformed, or it is older than
 *  `PLACE_MAX_AGE_MS`. A stale or malformed entry is removed. */
export function readPlace(orgId: string, slug: string, now: number): FunnelPlace | null {
  const s = store();
  if (!s || !orgId || !slug) return null;
  let raw: string | null = null;
  try { raw = s.getItem(KEY(orgId, slug)); } catch { return null; }
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as { ix?: unknown; stepCount?: unknown; at?: unknown };
    const ok = typeof v.ix === 'number' && Number.isInteger(v.ix) && typeof v.stepCount === 'number' && Number.isInteger(v.stepCount)
      && v.ix >= 1 && v.ix < v.stepCount && typeof v.at === 'number' && Number.isFinite(v.at)
      && now - v.at <= PLACE_MAX_AGE_MS && v.at <= now;
    if (ok) return { ix: v.ix as number, stepCount: v.stepCount as number };
  } catch { /* malformed: removed below */ }
  clearPlace(orgId, slug);
  return null;
}

export function clearPlace(orgId: string, slug: string): void {
  try { store()?.removeItem(KEY(orgId, slug)); } catch { /* nothing stored */ }
}

/**
 * ADR 0559 (A1) — the link a visitor copies to continue on another device: the
 * funnel's own page path with `?step=N` and nothing else. It is the same public
 * step link the viewer already puts in the address bar, so it carries no token and
 * does not expire. Every other query parameter (campaign tags, a registration
 * or payment return) is dropped, and nothing the visitor typed is ever in it.
 */
export function resumeLinkUrl(origin: string, pathname: string, ix: number): string {
  const url = new URL(pathname, origin);
  url.search = '';
  url.hash = '';
  url.searchParams.set('step', String(Math.max(0, Math.trunc(ix))));
  return url.toString();
}
