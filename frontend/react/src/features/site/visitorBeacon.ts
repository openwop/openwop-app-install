/**
 * Experiment beacon for the PUBLIC front page (ADR 0236 — campaign gap D1).
 *
 * The SPA had no analytics beacon (ingest is the backend's public
 * `/public-analytics/:orgId/collect`, normally embedded by externally-served
 * published sites). For experiment measurement the front page carries the SAME
 * anonymous `sessionKey` the beacon contract defines, sent as `vk` on the public
 * page read. CONSENT IS ENFORCED SERVER-SIDE (the one ADR 0020 gate): without
 * analytics consent the read returns the plain published page (no assignment)
 * and the collect endpoint records nothing (202).
 *
 * > CORRECTED 2026-12-15: a page view used to be sent only when the response carried
 * > an experiment stamp, and never with the visit's campaign tags or referrer. So a
 * > page without a test was never measured and no visit had a source. Every allowed
 * > visit now sends one (`trackPageview` in `visitorSignal.ts`), stamped when there
 * > is an experiment.
 *
 * > CORRECTED 2026-10-07 (ADR 0860 D5): the key used to be minted and stored on
 * > every page load, before any consent check — the device write is itself the
 * > non-essential storage, so a server-side refusal did not cure it. The key now
 * > lives in `visitorConsent.ts` and exists only once the visitor's decision
 * > allows it; the beacon sends the visitor's consent-lane token beside it.
 */
import { visitorApiBase, visitorPath } from './visitorApi.js';
import { consentTokenFor, repairConsentTokenFrom } from './visitorConsent.js';

export { getVisitorKey } from './visitorConsent.js';

/** Fire-and-forget: record one pageview on the public analytics beacon,
 *  stamped with the experiment arm when there is one and carrying the visit's
 *  campaign tags and referrer. Failures are silent — measurement never breaks the
 *  page. Callers use `trackPageview` (`visitorSignal.ts`), which sends it once. */
export function sendPageview(
  orgId: string,
  visitorKey: string,
  experiment?: { experimentId: string; variant: string },
  source: { utm?: Record<string, string | undefined>; referrer?: string; clickIds?: Record<string, string | undefined> } = {},
): void {
  postEvent(orgId, visitorKey, { type: 'pageview', ...source }, experiment);
}

/** Fire-and-forget: a click on the page's main button, for a page test whose goal is
 *  that click. An `event`, never a `conversion`: a click is not a result, and counting
 *  it as one would inflate campaign and attribution totals. */
export function sendCtaClick(orgId: string, visitorKey: string, experiment: { experimentId: string; variant: string }): void {
  postEvent(orgId, visitorKey, { type: 'event', name: 'cta.clicked' }, experiment);
}

/** The one POST to the collect route; `path`, key, token and stamp are always set here. */
export function postEvent(
  orgId: string,
  visitorKey: string,
  event: Record<string, unknown>,
  experiment?: { experimentId: string; variant: string },
): void {
  try {
    const url = `${visitorApiBase()}/host/openwop-app/public-analytics/${encodeURIComponent(orgId)}/collect`;
    void fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      keepalive: true,
      body: JSON.stringify({
        ...event,
        path: visitorPath(),
        sessionKey: visitorKey,
        ...(consentTokenFor(orgId) ? { consentToken: consentTokenFor(orgId) } : {}),
        ...(experiment ? { experiment: { id: experiment.experimentId, variant: experiment.variant } } : {}),
      }),
    }).then((res) => repairConsentTokenFrom(orgId, res)).catch(() => undefined); // grade-code M4
  } catch { /* never break the page for measurement */ }
}
