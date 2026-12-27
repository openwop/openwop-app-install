/**
 * ADR 1275 (Campaign Studio CRM-03) — campaign-intel's reader of a contact's
 * touches, registered on the `host/contactTouches.ts` seam.
 *
 * A touch is what attribution counts as one (`touchPaths.ts` `isTouch`: UTMs, an
 * ad click id, or an email-click token), mapped by the SAME resolver attribution
 * credits (`orgCampaignResolver`), so the contact page and the attribution report
 * can never name different campaigns for one visit. Consecutive identical touches
 * from one session collapse to the first, as in the touch paths: a site that
 * re-sends its UTMs on every page view is one visit, not many.
 */
import { registerContactTouchReader, type ContactTouch } from '../../host/contactTouches.js';
import { listTouchEventsForSessions } from '../analytics/analyticsService.js';
import { orgCampaignResolver } from './attribution.js';
import { isTouch, sameTouch, toTouch, type Touch } from './touchPaths.js';

const byTime = (a: { ts: string; eventId: string }, b: { ts: string; eventId: string }): number =>
  a.ts.localeCompare(b.ts) || a.eventId.localeCompare(b.eventId);

export async function readTouches(tenantId: string, sessions: ReadonlySet<string>, orgAllowed: (orgId: string) => boolean): Promise<ContactTouch[]> {
  const events = (await listTouchEventsForSessions(tenantId, sessions))
    .filter((e) => isTouch(e) && orgAllowed(e.orgId))
    .sort(byTime);
  const resolvers = new Map<string, Awaited<ReturnType<typeof orgCampaignResolver>>>();
  const resolverOf = async (orgId: string) => {
    let r = resolvers.get(orgId);
    if (!r) { r = await orgCampaignResolver(tenantId, orgId); resolvers.set(orgId, r); }
    return r;
  };
  const out: ContactTouch[] = [];
  const lastBySession = new Map<string, Touch>();
  for (const e of events) {
    const r = await resolverOf(e.orgId);
    const t = toTouch(e, r.resolve);
    if (t.sessionKey) {
      const prev = lastBySession.get(t.sessionKey);
      lastBySession.set(t.sessionKey, t);
      if (prev && sameTouch(prev, t)) continue;
    }
    out.push({
      at: t.at,
      orgId: e.orgId,
      channel: t.channel,
      campaignId: t.campaignId,
      campaignName: t.campaignId ? r.nameOf(t.campaignId) : null,
      ...(t.utmCampaign ? { utmCampaign: t.utmCampaign } : {}),
      ...(t.source ? { source: t.source } : {}),
      ...(t.medium ? { medium: t.medium } : {}),
      ...(t.content ? { content: t.content } : {}),
      ...(t.utmId ? { adRef: t.utmId } : {}),
      ...(t.clickIdKind ? { clickIdKind: t.clickIdKind } : {}),
      ...(e.path ? { path: e.path } : {}),
    });
  }
  return out;
}

export function registerCampaignIntelContactTouches(): void {
  registerContactTouchReader({ read: readTouches });
}
