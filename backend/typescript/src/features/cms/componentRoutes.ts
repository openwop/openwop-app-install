/**
 * ADR 1365 — the routes of components. Changing one is an edit (`workspace:write`), and a
 * design edit where the organisation keeps design to its designers. Publishing a version
 * changes no page, so it asks for no more than that.
 */
import type { Request } from 'express';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { OpenwopError } from '../../types.js';
import { requireFeatureEnabled } from '../featureRoute.js';
import { denyIfTranslator, holdsCmsScope, requireCmsScope, type CmsScopeCtx } from './cmsScope.js';
import { componentUses, createComponent, deleteComponent, publishComponent, updateComponent, updateUses, type Designer } from './componentService.js';
import { getComponent, getComponentVersion, listComponents, listComponentVersions, versionIdOf, type ComponentRow } from './componentStore.js';

const TOGGLE = 'cms-components';
const view = ({ tenantId: _t, ...c }: ComponentRow): Omit<ComponentRow, 'tenantId'> => c;

export function registerComponentRoutes({ app }: RouteDeps): void {
  const BASE = '/host/openwop-app/cms/orgs/:orgId/components';
  const scoped = async (req: Request, scope: Parameters<typeof requireCmsScope>[1]): Promise<CmsScopeCtx & { by: Designer; body: Record<string, unknown> }> => {
    const ctx = await requireCmsScope(req, scope);
    await requireFeatureEnabled(req, TOGGLE, 'Page components');
    if (scope !== 'workspace:read') await denyIfTranslator(ctx.tenantId, ctx.orgId, ctx.user.userId);
    return { ...ctx, by: { userId: ctx.user.userId, mayDesign: () => holdsCmsScope(req, 'host:content:design') }, body: (req.body ?? {}) as Record<string, unknown> };
  };
  const revision = (body: Record<string, unknown>): number => {
    if (!Number.isInteger(body.expectedRevision)) throw new OpenwopError('validation_error', '`expectedRevision` is required.', 400, { field: 'expectedRevision' });
    return body.expectedRevision as number;
  };

  // `designs`: every published version, so the editor can draw a page's sections as they are.
  // Open while the feature is off: pages keep the components they have.
  app.get(BASE, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req, 'workspace:read');
      const [rows, versions] = await Promise.all([listComponents(tenantId, orgId), listComponentVersions(tenantId, orgId)]);
      res.json({ components: rows.map(view), designs: Object.fromEntries(versions.filter((v) => v.version <= (rows.find((c) => c.componentId === v.componentId)?.version ?? 0)).map((v) => [versionIdOf(v.componentId, v.version), v.design])) });
    } catch (err) { next(err); }
  });
  app.post(BASE, async (req, res, next) => {
    try {
      const { orgId, tenantId, by, body } = await scoped(req, 'workspace:write');
      res.status(201).json(view(await createComponent(tenantId, orgId, { name: body.name, design: body.design }, by)));
    } catch (err) { next(err); }
  });
  app.get(`${BASE}/:componentId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await scoped(req, 'workspace:read');
      const c = await getComponent(tenantId, orgId, req.params.componentId);
      if (!c) throw new OpenwopError('not_found', 'Component not found.', 404, { componentId: req.params.componentId });
      const live = c.version > 0 ? await getComponentVersion(tenantId, orgId, c.componentId, c.version) : null;
      res.json({ ...view(c), uses: await componentUses(tenantId, orgId, c.componentId), changedSincePublish: JSON.stringify(live?.design) !== JSON.stringify(c.design) });
    } catch (err) { next(err); }
  });
  app.patch(`${BASE}/:componentId`, async (req, res, next) => {
    try {
      const { orgId, tenantId, by, body } = await scoped(req, 'workspace:write');
      res.json(view(await updateComponent(tenantId, orgId, req.params.componentId, body, revision(body), by)));
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/:componentId/publish`, async (req, res, next) => {
    try {
      const { orgId, tenantId, by, body } = await scoped(req, 'workspace:write');
      res.json(view(await publishComponent(tenantId, orgId, req.params.componentId, revision(body), by)));
    } catch (err) { next(err); }
  });
  // Bring the named pages to the newest version: a live page in its draft.
  app.post(`${BASE}/:componentId/update-pages`, async (req, res, next) => {
    try {
      const { orgId, tenantId, by, body } = await scoped(req, 'workspace:write');
      const ids = Array.isArray(body.pageIds) ? body.pageIds.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
      if (ids.length === 0 || ids.length > 100) throw new OpenwopError('validation_error', '`pageIds` must hold 1 to 100 pages.', 400, { field: 'pageIds' });
      res.json(await updateUses(tenantId, orgId, req.params.componentId, ids, by));
    } catch (err) { next(err); }
  });
  app.delete(`${BASE}/:componentId`, async (req, res, next) => {
    try {
      const { orgId, tenantId, by } = await scoped(req, 'workspace:write');
      await deleteComponent(tenantId, orgId, req.params.componentId, by);
      res.status(204).end();
    } catch (err) { next(err); }
  });
}
