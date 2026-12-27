/**
 * ADR 1278 (PLT-01) — the client setup "tracking" check, owned here. Tracking is
 * proven by what arrived, not by what was installed: done when a page view from the
 * client's own pages was recorded in the last 7 days (the ANL-06 tracking check's
 * signals). Seen before but not lately is a warning, never seen is missing. The
 * events ARE the live state, so `live` changes nothing here.
 */
import { registerClientSetupCheck } from '../../host/clientSetup.js';
import { trackingCheck } from './analyticsService.js';

const FRESH_MS = 7 * 24 * 3600_000;

export function registerAnalyticsClientSetupCheck(now: () => number = Date.now): void {
  registerClientSetupCheck('tracking', {
    featureId: 'analytics',
    fixPath: '/analytics',
    run: async ({ tenantId, orgId }) => {
      const check = await trackingCheck(tenantId, orgId);
      const views = check.signals.find((s) => s.signal === 'pageview');
      const forms = check.signals.find((s) => s.signal === 'form');
      const facts: Record<string, string | number> = {};
      if (views?.lastAt) facts.lastPageviewAt = views.lastAt;
      if (forms?.lastAt) facts.lastFormAt = forms.lastAt;
      if (!views?.lastAt) return { status: 'missing', codes: ['no_pageview'], facts };
      const fresh = now() - Date.parse(views.lastAt) <= FRESH_MS;
      return fresh ? { status: 'ok', facts } : { status: 'warn', codes: ['pageview_stale'], facts };
    },
  });
}
