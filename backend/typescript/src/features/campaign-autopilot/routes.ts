/**
 * Campaign autopilot routes (ADR 0961) — host extension under
 * /v1/host/openwop-app/campaign-autopilot/*.
 *
 * Gating, fail-closed: the `campaign-autopilot` toggle AND its parent
 * `campaign-orchestration` (both 404 when off), then the campaign's org by the
 * SAME predicate the campaign routes use (`loadCampaignScoped`: a read miss is a
 * uniform 404; launch needs `workspace:write`).
 */
import type { Request } from 'express';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { OpenwopError } from '../../types.js';
import { requireFeatureEnabled, tenantOf } from '../featureRoute.js';
import { resolveEffectiveAccess } from '../../host/accessControlService.js';
import { loadCampaignScoped } from '../campaign-orchestration/routes.js';
import { AUTOPILOT_TOGGLE } from './ids.js';
import { runPreflight } from './preflight.js';
import { launchAutopilot } from './launch.js';
import { goLive, launchPlan } from './golive.js';
import { cancelScheduledLaunch, readScheduledLaunch, scheduleLaunch } from './scheduledLaunch.js';
import { personalTenantOf } from '../../host/requestSubject.js';
import { planExemptStampOf } from '../../host/operatorPlanExemption.js';

const BASE = '/host/openwop-app/campaign-autopilot';

async function requireAutopilot(req: Request): Promise<void> {
  await requireFeatureEnabled(req, 'campaign-orchestration', 'Campaign Studio');
  await requireFeatureEnabled(req, AUTOPILOT_TOGGLE, 'Campaign autopilot');
}

export function registerCampaignAutopilotRoutes(deps: RouteDeps): void {
  const { app } = deps;

  app.get(`${BASE}/campaigns/:campaignId/preflight`, async (req, res, next) => {
    try {
      await requireAutopilot(req);
      const campaign = await loadCampaignScoped(req, 'workspace:read');
      // Whether THIS caller may launch, by the same scope the launch route
      // requires, so the UI can say so before a click. Advisory: launch re-checks.
      const subject = req.userId ?? req.principal?.principalId;
      const canLaunch = subject
        ? (await resolveEffectiveAccess(tenantOf(req), { subject, orgId: campaign.orgId })).scopes.includes('workspace:write')
        : false;
      const isEnabled = (featureId: string): Promise<boolean> => requireFeatureEnabled(req, featureId, featureId).then(() => true, () => false);
      res.json({ preflight: await runPreflight(tenantOf(req), campaign, isEnabled), canLaunch });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/campaigns/:campaignId/launch`, async (req, res, next) => {
    try {
      await requireAutopilot(req);
      // A person first: the org predicate answers OWNER for a missing subject.
      const actingUserId = req.userId ?? req.principal?.principalId;
      if (!actingUserId) throw new OpenwopError('unauthenticated', 'Sign in to launch a campaign.', 401, {});
      const campaign = await loadCampaignScoped(req, 'workspace:write');
      const personal = personalTenantOf(req);
      const out = await launchAutopilot({ storage: deps.storage, hostSuite: deps.hostSuite }, {
        tenantId: tenantOf(req), campaign, actingUserId, ...(req.body?.ai !== undefined ? { ai: req.body.ai } : {}),
        // CC-AUTH-4 / ADR 1108 — stamped like `POST /runs`: decided here, at the request.
        ...(personal ? { personalTenant: personal } : {}),
        ...(planExemptStampOf(req) ? { planExempt: true as const } : {}),
      });
      res.status(out.reused ? 200 : 201).json(out);
    } catch (err) { next(err); }
  });

  // ADR 1154 D8 — the launch plan, and starting the launch run.
  app.get(`${BASE}/campaigns/:campaignId/launch-plan`, async (req, res, next) => {
    try {
      await requireAutopilot(req);
      const campaign = await loadCampaignScoped(req, 'workspace:read');
      // Advisory, by the same scope go-live requires (go-live re-checks).
      const subject = req.userId ?? req.principal?.principalId;
      const canLaunch = subject
        ? (await resolveEffectiveAccess(tenantOf(req), { subject, orgId: campaign.orgId })).scopes.includes('workspace:write')
        : false;
      const isEnabled = (featureId: string): Promise<boolean> => requireFeatureEnabled(req, featureId, featureId).then(() => true, () => false);
      const [plan, scheduled] = await Promise.all([launchPlan(tenantOf(req), campaign, isEnabled), readScheduledLaunch(tenantOf(req), campaign.id)]);
      res.json({ plan, canLaunch, scheduled });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/campaigns/:campaignId/go-live`, async (req, res, next) => {
    try {
      await requireAutopilot(req);
      const actingUserId = req.userId ?? req.principal?.principalId;
      if (!actingUserId) throw new OpenwopError('unauthenticated', 'Sign in to launch a campaign.', 401, {});
      const campaign = await loadCampaignScoped(req, 'workspace:write');
      const personal = personalTenantOf(req);
      const isEnabled = (featureId: string): Promise<boolean> => requireFeatureEnabled(req, featureId, featureId).then(() => true, () => false);
      const out = await goLive({ storage: deps.storage, hostSuite: deps.hostSuite }, {
        tenantId: tenantOf(req), campaign, actingUserId, isEnabled,
        ...(personal ? { personalTenant: personal } : {}),
        ...(planExemptStampOf(req) ? { planExempt: true as const } : {}),
      });
      res.status(out.reused ? 200 : 201).json(out);
    } catch (err) { next(err); }
  });

  // ADR 1246 D5 — set, move or cancel the campaign's launch time. The checks run
  // when it is due (the fire gate), not now; scheduling needs the same scope Go Live does.
  app.put(`${BASE}/campaigns/:campaignId/launch-schedule`, async (req, res, next) => {
    try {
      await requireAutopilot(req);
      const actingUserId = req.userId ?? req.principal?.principalId;
      if (!actingUserId) throw new OpenwopError('unauthenticated', 'Sign in to schedule a launch.', 401, {});
      const campaign = await loadCampaignScoped(req, 'workspace:write');
      const launchAt = req.body?.launchAt;
      if (typeof launchAt !== 'string') throw new OpenwopError('validation_error', 'Field `launchAt` is required.', 400, { field: 'launchAt' });
      const personal = personalTenantOf(req);
      const scheduled = await scheduleLaunch({ tenantId: tenantOf(req), campaign, actingUserId, launchAt, ...(personal ? { personalTenant: personal } : {}) });
      res.json({ scheduled });
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/campaigns/:campaignId/launch-schedule`, async (req, res, next) => {
    try {
      await requireAutopilot(req);
      const campaign = await loadCampaignScoped(req, 'workspace:write');
      res.json({ cancelled: await cancelScheduledLaunch(tenantOf(req), campaign.id) });
    } catch (err) { next(err); }
  });
}
