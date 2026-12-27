/**
 * Campaign Studio BEH-01 (ADR 1288) — heat capture for an app-served public page
 * that is not a CMS page: the blog, a blog post, pricing, the storefront and a
 * funnel step. FrontPage starts its own (ADR 0951 P1); these pages started none, so
 * their clicks were never mapped.
 *
 * The same rules as FrontPage: nothing loads until the visitor's analytics decision
 * allows it (the key exists only then), `heatCapture` then asks the site whether it
 * collects heat data, and leaving the page stops capture. A visitor who answers the
 * banner after the page opened starts capture then, not on the next page.
 */
import { useEffect } from 'react';
import { getVisitorKey, loadPosture, subscribeVisitorConsent } from './visitorConsent.js';

export { HEAT_PAGE } from './heatPages.js';

export function usePublicHeat(orgId: string | null | undefined, page: string | null | undefined, experimentId?: string): void {
  useEffect(() => {
    if (!orgId || !page) return;
    let live = true;
    let started = false;
    let stop: (() => void) | null = null;
    let unsubscribe: (() => void) | null = null;
    const tryStart = (): void => {
      if (!live || started) return;
      const key = getVisitorKey(orgId);
      if (!key) return;
      started = true;
      if (unsubscribe) { unsubscribe(); unsubscribe = null; }
      void import('./heatCapture.js')
        .then((m) => m.startHeatCapture({ orgId, visitorKey: key, page, ...(experimentId ? { experimentId } : {}) }))
        .then((s) => { if (live) stop = s; else s(); })
        .catch(() => undefined); // measurement never breaks the page
    };
    tryStart();
    if (!started) {
      unsubscribe = subscribeVisitorConsent(tryStart);
      void loadPosture(orgId).then(tryStart).catch(() => undefined);
    }
    return () => { live = false; if (unsubscribe) unsubscribe(); if (stop) stop(); };
  }, [orgId, page, experimentId]);
}
