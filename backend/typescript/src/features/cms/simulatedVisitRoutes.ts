/** ADR 1377 item 20 — reading what simulated visitors did on a page. Runs start and store theirs
 *  through the workflow `cms.try-as-visitors`; there is no route that writes one. */
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { onOrgDeleted } from '../../host/accessControlService.js';
import { requireFeatureEnabled } from '../featureRoute.js';
import { requireCmsScope } from './cmsScope.js';
import { changedSince, deleteSimulatedVisitsWhere, listSimulatedVisits, SIMULATED_VISITORS_TOGGLE } from './simulatedVisitStore.js';
import { pageMark } from './visitorPage.js';

export function registerSimulatedVisitOrgDeletedHook(): void {
  onOrgDeleted('cms.simulated-visits', (d) => deleteSimulatedVisitsWhere(d.tenantId, (v) => v.orgId === d.orgId), { collections: ['cms:simulated-visit'] });
}

export function registerSimulatedVisitRoutes({ app }: RouteDeps): void {
  app.get('/host/openwop-app/cms/orgs/:orgId/pages/:pageId/simulated-visits', async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req, 'workspace:read');
      await requireFeatureEnabled(req, SIMULATED_VISITORS_TOGGLE, 'Simulated visitors');
      const found = await listSimulatedVisits(tenantId, orgId, req.params.pageId);
      const now = new Map<string, string | null>();
      for (const id of new Set(found.flatMap((v) => v.tries.flatMap((x) => x.pages.map((p) => p.pageId))))) now.set(id, await pageMark(tenantId, orgId, id));
      res.json({ simulated: true, visits: found.map(({ visitId, version, task, tries, createdAt }) => ({ visitId, version, task, tries, createdAt, changed: changedSince(tries, now) })) });
    } catch (err) { next(err); }
  });
}
