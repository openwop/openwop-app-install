/**
 * ADR 1366 D4 — `GET /host/openwop-app/shared/:token/site`: one page of a site with a release
 * applied, drawn as visitors of the organisation's own address would get it, menu included.
 *
 * The link is the credential, checked on every read by the sharing feature: revoked, expired
 * and unknown links, and a feature that is off, are one 404. Nothing here is cached, and the
 * page is handed over as data for a frame that runs no scripts.
 */
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { OpenwopError } from '../../types.js';
import { resyncPublicAssetGrantor } from '../../host/assetGrants.js';
import { hashToken } from '../../host/capabilityToken.js';
import { liveSessionSidOf } from '../../middleware/auth.js';
import { publicBaseUrl } from '../featureRoute.js';
import { getRelease } from '../cms/releaseStore.js';
import { isPreviewable, lookWithRelease, siteWithRelease } from '../cms/releasePreview.js';
import { resolveActiveResource } from '../sharing/sharingService.js';
import { renderDynamicText } from './dynamicText.js';
import { prerenderEditedPage } from './prerenderService.js';
import { customDomainPageUrl, siteOriginOf } from './publishingService.js';
import { sitePreviewStyleFor, withStyleTag } from './siteRuntime.js';

export function registerReleasePreviewRoutes({ app }: RouteDeps): void {
  app.get('/host/openwop-app/shared/:token/site', async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      const sid = await liveSessionSidOf(req);
      const { tenantId, orgId, resourceId } = await resolveActiveResource(req.params.token, 'cms_release', { viewer: sid ? { sid } : {} });
      const r = await getRelease(tenantId, orgId, resourceId);
      if (!r) throw new OpenwopError('not_found', 'Shared resource not found.', 404, { reason: 'resource-gone' });
      const base = publicBaseUrl(req);
      // Without an address of its own yet, the site is drawn as it will be on one.
      const origin = (await siteOriginOf(tenantId, orgId)) ?? base;
      if (!isPreviewable(r)) { res.json({ name: r.name, state: r.state, origin, pages: [], page: null }); return; }

      const pages = await siteWithRelease(r);
      const asked = typeof req.query.page === 'string' ? req.query.page : '';
      const shown = asked ? pages.find((x) => x.page.pageId === asked) : pages.find((x) => x.page.slug === 'home') ?? pages[0];
      if (asked && !shown) throw new OpenwopError('not_found', 'Page not found.', 404, {});
      const now = req.query.show === 'now' || shown?.change === 'unpublish';
      let html: string | null = null;
      // A page that does not change has a "now" too: its look may.
      const before = shown?.now ?? (shown?.change ? undefined : shown?.page);
      if (shown && (!now || before)) {
        const source = now ? before! : shown.page;
        const menu = now ? pages.flatMap((x) => (x.now ? [x.now] : x.change ? [] : [x.page])) : pages.filter((x) => x.change !== 'unpublish').map((x) => x.page);
        const out = await prerenderEditedPage(tenantId, orgId, source.pageId, { title: source.title, sections: source.sections }, base, origin, process.env.OPENWOP_PUBLIC_SITE_NAME, menu);
        html = out ? withStyleTag(renderDynamicText(out.html), await sitePreviewStyleFor(tenantId, orgId, out.html, now ? undefined : await lookWithRelease(r))) : null;
        // A picture added since the link was made is opened before the page asks for it.
        await resyncPublicAssetGrantor('share-link', tenantId, hashToken(req.params.token));
      }
      res.json({
        name: r.name, state: r.state, origin, ...(r.look ? { siteStyles: true } : {}),
        pages: pages.map(({ page, change, now: before }) => ({
          pageId: page.pageId, title: page.title, path: new URL(customDomainPageUrl(origin, page)).pathname,
          ...(change ? { change } : {}),
          ...(change ? { comparable: change === 'page' && before !== undefined } : r.look ? { comparable: true } : {}),
        })),
        page: shown ? { pageId: shown.page.pageId, show: now ? 'now' : 'after', html } : null,
      });
    } catch (err) { next(err); }
  });
}
