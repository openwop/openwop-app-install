/**
 * Redirect routes (ADR-1315 P1), org-scoped under the CMS base like their siblings:
 *   list                    → workspace:read
 *   create, change, delete, load a file → host:members:manage (they decide where visitors land)
 * Every id is checked against the authorized tenant and org in the service.
 */
import type { Request } from 'express';
import { OpenwopError } from '../../types.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { planExemptScopeOfRequest } from '../../host/operatorPlanExemption.js';
import { requireCmsScope } from './cmsScope.js';
import { liveEditGateActive } from './contentApproval.js';
import { importRedirects } from './redirectImport.js';
import { siteServing } from './siteServing.js';
import { createRedirect, deleteRedirect, listRedirects, updateRedirect } from './redirectService.js';

/** An unknown field is refused, so a typo never reads as a saved change. */
function bodyOf(req: Request, fields: readonly string[]): Record<string, unknown> {
  const raw: unknown = req.body ?? {};
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new OpenwopError('validation_error', 'The body must be an object.', 400, {});
  const body = raw as Record<string, unknown>;
  for (const k of Object.keys(body)) {
    if (!fields.includes(k)) throw new OpenwopError('validation_error', `Unknown field \`${k}\`. Allowed: ${fields.join(', ')}.`, 400, { field: k, allowed: [...fields] });
  }
  return body;
}

const notFound = (redirectId: string): OpenwopError => new OpenwopError('not_found', 'Redirect not found.', 404, { redirectId });

export function registerRedirectRoutes(deps: RouteDeps): void {
  const { app } = deps;
  const BASE = '/host/openwop-app/cms/orgs/:orgId/redirects';

  app.get(BASE, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req, 'workspace:read');
      const [redirects, site] = await Promise.all([listRedirects(tenantId, orgId), siteServing(tenantId, orgId)]);
      res.json({ redirects, site });
    } catch (err) { next(err); }
  });

  app.post(BASE, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'host:members:manage');
      const body = bodyOf(req, ['fromPath', 'target', 'status']);
      const approvalGateOn = await liveEditGateActive(tenantId, orgId, planExemptScopeOfRequest(req, tenantId));
      res.status(201).json(await createRedirect({
        tenantId, orgId, createdBy: user.userId, approvalGateOn, fromPath: body.fromPath, target: body.target, status: body.status,
      }));
    } catch (err) { next(err); }
  });

  // Without `plan` this only says what the file would do; with the `plan` it answered, it does it.
  app.post(`${BASE}/import`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'host:members:manage');
      const body = bodyOf(req, ['csv', 'plan']);
      const approvalGateOn = await liveEditGateActive(tenantId, orgId, planExemptScopeOfRequest(req, tenantId));
      res.json(await importRedirects({ tenantId, orgId, actor: user.userId, approvalGateOn, csv: body.csv, ...(body.plan !== undefined ? { plan: body.plan } : {}) }));
    } catch (err) { next(err); }
  });

  app.patch(`${BASE}/:redirectId`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'host:members:manage');
      const body = bodyOf(req, ['target', 'status']);
      if (body.target === undefined && body.status === undefined) throw new OpenwopError('validation_error', 'Nothing to change: send `target` or `status`.', 400, {});
      const approvalGateOn = await liveEditGateActive(tenantId, orgId, planExemptScopeOfRequest(req, tenantId));
      const updated = await updateRedirect({
        tenantId, orgId, redirectId: req.params.redirectId, actor: user.userId, approvalGateOn, target: body.target, status: body.status,
      });
      if (!updated) throw notFound(req.params.redirectId);
      res.json(updated);
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/:redirectId`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'host:members:manage');
      if (!(await deleteRedirect(tenantId, orgId, req.params.redirectId, user.userId))) throw notFound(req.params.redirectId);
      res.status(204).end();
    } catch (err) { next(err); }
  });
}
