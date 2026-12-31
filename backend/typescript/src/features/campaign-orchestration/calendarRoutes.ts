/**
 * ADR-1302 D5 (CMP-11) — `GET …/campaign-orchestration/calendar?from&to&orgId&campaignId`:
 * the dates of the caller's campaigns in one ordered list, each read from its owner
 * through `host/campaignCalendar.ts`. Site releases (ADR 1366) are not a source yet. Read-only: a date is moved by its owner's route.
 *
 * Gated like the other Campaign Studio reads: the toggle, then `workspace:read` on each
 * row's client, decided by the row's owner. A campaign the caller may not read is the
 * same 404 as one that does not exist.
 */
import type { Request } from 'express';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { OpenwopError } from '../../types.js';
import { CALENDAR_MAX_DAYS, calendarDays, isCalendarDate, readCampaignCalendar, type CalendarItem, type CampaignCalendarReader } from '../../host/campaignCalendar.js';
import { checkEntitlement } from '../../host/entitlementSeam.js';
import { planExemptScopeOfRequest } from '../../host/operatorPlanExemption.js';
import { callerSubject, isDurableCaller, personalTenantOf } from '../../host/requestSubject.js';
import { requireFeatureEnabled, tenantOf } from '../featureRoute.js';
import { resolveCallerUser } from '../users/usersGuards.js';
import { campaignReaderOf, campaignScopeChecker, readableCampaign } from './autonomyAccess.js';
import { registerCampaignDatesCalendar } from './calendarSource.js';
import { listCampaigns } from './campaignService.js';

const bad = (message: string, field: string): OpenwopError => new OpenwopError('validation_error', message, 400, { field });
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);

const refusedWith = (err: unknown, ...statuses: number[]): boolean => err instanceof OpenwopError && statuses.includes(err.httpStatus);

/** The request's person as plain facts; the sources never see the request. */
async function calendarReaderOf(req: Request): Promise<CampaignCalendarReader | null> {
  const subject = callerSubject(req);
  if (!subject) return null;
  const user = await resolveCallerUser(req).catch((err: unknown) => {
    if (refusedWith(err, 401, 403, 404)) return null; // no account: an anonymous sandbox
    throw err;
  });
  const personalTenant = personalTenantOf(req);
  return { subject, ...(user ? { userId: user.userId } : {}), ...(personalTenant ? { personalTenant } : {}), durable: isDurableCaller(req) };
}

export function registerCampaignCalendarFeature(deps: RouteDeps): void {
  registerCampaignDatesCalendar();

  deps.app.get('/host/openwop-app/campaign-orchestration/calendar', async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, 'campaign-orchestration', 'Campaign Studio');
      const { from, to } = req.query;
      if (!isCalendarDate(from)) throw bad('from must be a calendar date written YYYY-MM-DD.', 'from');
      if (!isCalendarDate(to)) throw bad('to must be a calendar date written YYYY-MM-DD.', 'to');
      const days = calendarDays(from, to);
      if (days < 1) throw bad('to must be on or after from.', 'to');
      if (days > CALENDAR_MAX_DAYS) throw bad(`The calendar shows at most ${CALENDAR_MAX_DAYS} days at a time.`, 'to');

      const tenantId = tenantOf(req);
      let orgId = text(req.query.orgId);
      const campaignId = text(req.query.campaignId);
      if (campaignId) {
        const campaign = await readableCampaign(tenantId, campaignReaderOf(req), campaignId);
        if (!campaign || (orgId && orgId !== campaign.orgId)) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId });
        orgId = campaign.orgId;
      }
      // Off, or not in the plan, is `false`; a settings store that cannot be read is not
      // "off", so it throws and that source reads `failed`.
      const allowed = (check: Promise<unknown>): Promise<boolean> => check.then(() => true, (err: unknown) => {
        if (refusedWith(err, 403, 404)) return false;
        throw err;
      });
      const access = {
        isEnabled: (featureId: string) => allowed(requireFeatureEnabled(req, featureId, featureId)),
        planIncludes: (featureId: string) => allowed(checkEntitlement(req, featureId)),
        planExemption: planExemptScopeOfRequest(req, tenantId),
      };
      const reader = await calendarReaderOf(req);
      const { items, sources } = await readCampaignCalendar({ reader, tenantId, from, to, ...(orgId ? { orgId } : {}), ...(campaignId ? { campaignId } : {}) }, access);

      // Names once, not per item. A row can outlive its campaign: it keeps its date and
      // loses the link, so nothing points at a campaign that is gone. It also loses the link
      // when the caller may not read that campaign: a source follows its OWNER's rule, and a
      // project's members can include someone without `workspace:read` on the client.
      const known = new Map((await listCampaigns(tenantId, orgId)).map((c) => [c.id, c]));
      const mayRead = campaignScopeChecker(tenantId, campaignReaderOf(req));
      const named = new Map<string, string>();
      const linked: CalendarItem[] = [];
      for (const item of items) {
        const campaign = item.campaignId ? known.get(item.campaignId) : undefined;
        if (campaign && campaign.orgId === item.orgId && (await mayRead(campaign.orgId, 'workspace:read'))) {
          named.set(campaign.id, campaign.name);
          linked.push(item);
          continue;
        }
        const { campaignId: _unlinked, ...rest } = item;
        linked.push(rest);
      }
      res.json({ calendar: { from, to, items: linked, campaigns: [...named].map(([id, name]) => ({ id, name })), sources } });
    } catch (err) { next(err); }
  });
}
