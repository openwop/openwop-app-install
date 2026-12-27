/**
 * ADR 1366 — the routes of site releases. Building one and sending it for review is an edit
 * (`workspace:write`). Launching, timing, undoing, and stopping a launch that was approved or
 * timed need the right to publish.
 */
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { assertMayDesign } from '../../host/designPolicy.js';
import { brandEditCheckOf } from '../../host/siteLookRelease.js';
import { planExemptScopeOfRequest } from '../../host/operatorPlanExemption.js';
import { OpenwopError } from '../../types.js';
import { optionalString, requireFeatureEnabled, requireString } from '../featureRoute.js';
import { denyIfTranslator, holdsCmsScope, requireCmsScope, type CmsScopeCtx } from './cmsScope.js';
import { liveEditGateActive } from './contentApproval.js';
import { lookWithRelease } from './releasePreview.js';
import { previewContentOf } from './releaseSwitch.js';
import {
  addLookToRelease, addToRelease, createRelease, deleteRelease, publishRelease, readRelease, removeFromRelease, renameRelease, reopenRelease, scheduleRelease, submitRelease, undoRelease,
} from './releaseService.js';
import { getRelease, listReleases, RELEASE_ITEM_KINDS, SITE_STYLE_ITEM, type ReleaseItemKind, type SiteRelease } from './releaseStore.js';

const TOGGLE = 'cms-site-releases';

const summary = ({ tenantId: _t, contentHash: _h, approvedHash: _a, returnTo: _r, look, ...r }: SiteRelease): Omit<SiteRelease, 'tenantId' | 'contentHash' | 'approvedHash' | 'returnTo' | 'look'> & { siteStyles?: true } => ({ ...r, ...(look ? { siteStyles: true } : {}) });

export function registerReleaseRoutes({ app }: RouteDeps): void {
  const BASE = '/host/openwop-app/cms/orgs/:orgId/releases';
  type Req = Parameters<typeof requireCmsScope>[0];
  const scoped = async (req: Req, scope: Parameters<typeof requireCmsScope>[1]): Promise<CmsScopeCtx> => {
    const ctx = await requireCmsScope(req, scope);
    await requireFeatureEnabled(req, TOGGLE, 'Site releases');
    // ADR 0205 D1 — a release moves whole pages, so no part of building or sending one is a translator's.
    if (scope !== 'workspace:read') await denyIfTranslator(ctx.tenantId, ctx.orgId, ctx.user.userId);
    return ctx;
  };
  const detail = async (r: SiteRelease): Promise<object> => ({ ...summary(r), ...(await readRelease(r)) });

  app.get(BASE, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await scoped(req, 'workspace:read');
      res.json({ releases: (await listReleases(tenantId, orgId)).map(summary), approvalRequired: await liveEditGateActive(tenantId, orgId, planExemptScopeOfRequest(req, tenantId)) });
    } catch (err) { next(err); }
  });
  app.post(BASE, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await scoped(req, 'workspace:write');
      res.status(201).json(await detail(await createRelease(tenantId, orgId, { name: requireString((req.body as { name?: unknown } | undefined)?.name, 'name') }, user.userId)));
    } catch (err) { next(err); }
  });
  app.get(`${BASE}/:releaseId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await scoped(req, 'workspace:read');
      const r = await getRelease(tenantId, orgId, req.params.releaseId);
      if (!r) throw new OpenwopError('not_found', 'Release not found.', 404, { releaseId: req.params.releaseId });
      res.json(await detail(r));
    } catch (err) { next(err); }
  });
  // What one page will show, for the editor's own preview. Frozen words when there are any.
  app.get(`${BASE}/:releaseId/items/:pageId/content`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await scoped(req, 'workspace:read');
      const r = await getRelease(tenantId, orgId, req.params.releaseId);
      const content = r ? await previewContentOf(r, req.params.pageId) : null;
      if (!content) throw new OpenwopError('not_found', 'Not in this release.', 404, { releaseId: req.params.releaseId, pageId: req.params.pageId });
      const look = await lookWithRelease(r!);
      res.json({ ...content, ...(look ? { look } : {}) });
    } catch (err) { next(err); }
  });
  app.patch(`${BASE}/:releaseId`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await scoped(req, 'workspace:write');
      res.json(await detail(await renameRelease(tenantId, orgId, req.params.releaseId, requireString((req.body as { name?: unknown } | undefined)?.name, 'name'), user.userId)));
    } catch (err) { next(err); }
  });
  app.delete(`${BASE}/:releaseId`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await scoped(req, 'workspace:write');
      await deleteRelease(tenantId, orgId, req.params.releaseId, user.userId, () => scoped(req, 'host:content:publish'));
      res.status(204).end();
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/:releaseId/items`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await scoped(req, 'workspace:write');
      const body = (req.body ?? {}) as { pageId?: unknown; kind?: unknown };
      if (body.kind === SITE_STYLE_ITEM) {
        await assertMayDesign(tenantId, orgId, () => holdsCmsScope(req, 'host:content:design'), 'site-style'); // ADR 1365 D5
        res.json(await detail(await addLookToRelease(tenantId, orgId, req.params.releaseId, user.userId, brandEditCheckOf(req))));
        return;
      }
      if (body.kind !== undefined && !RELEASE_ITEM_KINDS.includes(body.kind as ReleaseItemKind)) throw new OpenwopError('validation_error', `kind must be one of: ${[...RELEASE_ITEM_KINDS, SITE_STYLE_ITEM].join(', ')}`, 400, { field: 'kind' });
      res.json(await detail(await addToRelease(tenantId, orgId, req.params.releaseId, { pageId: requireString(body.pageId, 'pageId'), ...(body.kind ? { kind: body.kind as ReleaseItemKind } : {}) }, user.userId)));
    } catch (err) { next(err); }
  });
  app.delete(`${BASE}/:releaseId/items/:pageId`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await scoped(req, 'workspace:write');
      res.json(await detail(await removeFromRelease(tenantId, orgId, req.params.releaseId, req.params.pageId, user.userId)));
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/:releaseId/submit`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await scoped(req, 'workspace:write');
      const at = optionalString((req.body as { at?: unknown } | undefined)?.at);
      res.json(await detail(await submitRelease(tenantId, orgId, req.params.releaseId, user.userId, { ...(at ? { at } : {}), mayEditBrand: brandEditCheckOf(req) })));
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/:releaseId/reopen`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await scoped(req, 'workspace:write');
      res.json(await detail(await reopenRelease(tenantId, orgId, req.params.releaseId, user.userId, () => scoped(req, 'host:content:publish'))));
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/:releaseId/publish`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await scoped(req, 'host:content:publish');
      res.json(await detail(await publishRelease(tenantId, orgId, req.params.releaseId, user.userId, planExemptScopeOfRequest(req, tenantId), brandEditCheckOf(req))));
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/:releaseId/schedule`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await scoped(req, 'host:content:publish');
      res.json(await detail(await scheduleRelease(tenantId, orgId, req.params.releaseId, requireString((req.body as { at?: unknown } | undefined)?.at, 'at'), user.userId, planExemptScopeOfRequest(req, tenantId), brandEditCheckOf(req))));
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/:releaseId/undo`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await scoped(req, 'host:content:publish');
      const edited = (req.body as { edited?: unknown } | undefined)?.edited;
      if (edited !== undefined && edited !== 'leave' && edited !== 'replace') throw new OpenwopError('validation_error', "edited must be 'leave' or 'replace'.", 400, { field: 'edited' });
      const exemption = planExemptScopeOfRequest(req, tenantId);
      res.json(await detail(await undoRelease(tenantId, orgId, req.params.releaseId, user.userId, { mayEditBrand: brandEditCheckOf(req), ...(edited ? { edited } : {}), ...(exemption ? { exemption } : {}) })));
    } catch (err) { next(err); }
  });
}
