/**
 * Publishing & SEO routes (ADR 0012). Two surfaces:
 *   - AUTHED  /v1/host/openwop-app/publishing/orgs/:orgId/pages/:pageId/seo
 *       (requireCmsScope — GET workspace:read, PUT workspace:write; this preserves
 *       normal org RBAC while admitting the superadmin-owned system site)
 *   - AUTHED  /host/openwop-app/publishing/orgs/:orgId/pages/:pageId/checks
 *       (ADR-1316 — GET the kept pre-publish check result, POST runs the checks)
 *   - PUBLIC  /v1/host/openwop-app/public/:orgId/*  (NO auth — org→tenant from URL,
 *       published-only). The `/v1/host/openwop-app/public` prefix is on
 *       PUBLIC_PATH_PREFIXES (auth.ts).
 *
 * ADR 0027: Publishing is always-on — no toggle gate. The authed SEO routes keep
 * their org-scoped RBAC; the public surface is gated only by the CMS `published`
 * status (the per-tenant toggle is gone — Sharing covers private/draft access).
 *
 * @see docs/adr/0012-publishing-seo.md · docs/adr/0027-cms-front-page-and-always-on-content.md
 */

import { renderDynamicText } from './dynamicText.js';
import { spaShellHtml } from '../../host/siteShell.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { createLogger } from '../../observability/logger.js';
import { throttleLog } from '../../observability/logSampler.js';
import { publicBaseUrl } from '../featureRoute.js';
import { callerSubject } from '../../host/requestSubject.js';
import { getOrg } from '../../host/accessControlService.js';
import { consentTokenHeaderOf, visitorConsentContextOf, type VisitorConsentContext } from '../../host/consentSeam.js';
import { requireCmsScope, requireLiveTier } from '../cms/cmsScope.js';
import { expectedStatusOf, getPublishedBySlug, isLiveTierPage, pagesHeldByRelease } from '../cms/cmsService.js';
import { publicDocsTenant } from '../../host/publicDocsLane.js';
import {
  isBotUserAgent,
  prerenderBlogIndex,
  prerenderDisabled,
  prerenderEditedPage,
  prerenderPage,
  prerenderPageCached,
  publicPageCacheControl,
} from './prerenderService.js';
import { cleanSiteLook } from '../../host/siteBrand.js';
import { languageAsked } from './siteLanguage.js';
import type { DrawnFields } from './fieldMarks.js';
import { pageTestVisitorOf, sendPrerenderHtml, serveRuntimeAsset, setPrerenderSecurityHeaders, sitePreviewStyleFor, withStyleTag } from './siteRuntime.js';
import {
  publishedPageAddress,
  blogFeedXml,
  feedRss,
  getSeo,
  listPublicBlog,
  listPublicNav,
  type PageSeo,
  publicPageBySlug,
  pageSeoEtag,
  putSeo,
  robotsTxt,
  siteLlmsTxt,
  rootRobotsTxt,
  siteOriginOf,
  sitemapXml,
  negotiatePublicLocale,
} from './publishingService.js';
import { lastPageChecks, runPageChecks } from './pageChecks.js';
import { pageMarkdown } from './sectionMarkdown.js';
import { sendError } from '../../middleware/errorEnvelope.js';
import { boundSiteOf, boundSiteOrigin } from '../../host/boundSite.js';
import { countAiCrawler, countAtCanonical } from '../../host/traffic/aiCrawlers.js';
import { askedPath, sendSiteRedirect, siteRedirectFor, typedPath } from '../../host/siteRedirects.js';
import { listPagesOf } from '../../host/contentDataSources.js';
import { PUBLIC_FORM_SECTION_PARAM, publicFormPort, type PublicFormOutcome, type PublicFormPlacement } from '../../host/publicFormPort.js';
import { OpenwopError } from '../../types.js';
import { etagHeader, parseIfMatch } from '../../host/entityVersion.js';
import { llmsTxtAnswers } from '../../host/llmsTxtAnswers.js';
import { planExemptScopeOfRequest } from '../../host/operatorPlanExemption.js';

export function registerPublishingRoutes(deps: RouteDeps): void {
  const { app } = deps;

  // Rate-limited observability for the new crawler-facing HTML routes (SEO-3):
  // a bounded outcome key set + suppressed count, so the bot/human split, the
  // 404 rate, and the SPA-shell fallback rate stay visible without one line per
  // hit on a crawler-hammered path.
  const logDoc = (outcome: string): void => {
    const t = throttleLog(`publishing_doc_${outcome}`);
    if (t.emit) log.info('publishing_doc_serve', { outcome, suppressed: t.suppressed });
  };

  // ── authed: per-page SEO metadata ──
  const SEO = '/host/openwop-app/publishing/orgs/:orgId/pages/:pageId/seo';

  /** The record with its version, as an `ETag` and an `etag` field (host/entityVersion.ts). */
  const sendSeo = (res: Response, seo: PageSeo, more: { address?: string | null } = {}): void => {
    const etag = pageSeoEtag(seo);
    res.setHeader('ETag', etagHeader(etag));
    res.json({ seo: { ...seo, etag }, ...more });
  };

  app.get(SEO, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req, 'workspace:read');
      const seo = await getSeo(tenantId, orgId, req.params.pageId);
      // ADR 1349 — where a visitor can open this page (null: connect a domain).
      const address = await publishedPageAddress(tenantId, orgId, req.params.pageId);
      if (seo) sendSeo(res, seo, { address }); else res.json({ seo: null, address });
    } catch (err) { next(err); }
  });

  // ADR 1362 D3 — what a visitor would get for the page as it is being edited. Nothing
  // is stored. `available: false` when the organisation has no address of its own:
  // then no visitor gets this document, and the editor keeps its own preview.
  app.post('/host/openwop-app/publishing/orgs/:orgId/pages/:pageId/render', async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req, 'workspace:write');
      res.setHeader('Cache-Control', 'private, no-store');
      const body = (req.body ?? {}) as { title?: unknown; sections?: unknown; locale?: unknown; look?: unknown; marked?: unknown };
      if (!Array.isArray(body.sections)) throw new OpenwopError('validation_error', '`sections` must be an array.', 400, { field: 'sections' });
      // ADR 1363 D3 — a look being chosen: shown here, stored nowhere.
      const look = body.look === undefined ? undefined : await cleanSiteLook(tenantId, orgId, body.look);
      const origin = prerenderDisabled() ? null : await siteOriginOf(tenantId, orgId);
      if (!origin) { res.json({ available: false }); return; }
      const drawn: DrawnFields | undefined = body.marked === true ? {} : undefined; // ADR 1364 D7
      const out = await prerenderEditedPage(tenantId, orgId, req.params.pageId, {
        sections: body.sections,
        ...(drawn ? { drawn } : {}),
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(typeof body.locale === 'string' && body.locale ? { locale: body.locale.slice(0, 35) } : {}),
      }, publicBaseUrl(req), origin, process.env.OPENWOP_PUBLIC_SITE_NAME);
      if (!out) { res.json({ available: false }); return; }
      res.json({ available: true, locale: out.locale, ...(drawn ? { fields: drawn } : {}), html: withStyleTag(renderDynamicText(out.html), await sitePreviewStyleFor(tenantId, orgId, out.html, look)) });
    } catch (err) { next(err); }
  });

  app.put(SEO, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      // ADR 0836 D6 — a live (or scheduled) page's title, description, og image,
      // `noindex` and canonical URL are what its readers and crawlers get: the
      // admin tier, as for the page body, whatever the approval-gate setting.
      sendSeo(res, await putSeo(tenantId, orgId, req.params.pageId, user.userId, body, {
        authorize: async (page) => { if (isLiveTierPage({ ...page, heldBy: (await pagesHeldByRelease(tenantId, orgId)).get(page.pageId) })) await requireLiveTier(req); },
        exemption: planExemptScopeOfRequest(req, tenantId),
        subject: callerSubject(req),
        ifMatch: parseIfMatch(req.header('If-Match')),
        createOnly: req.header('If-None-Match')?.trim() === '*',
        expectedStatus: expectedStatusOf(body.expectedStatus),
      }));
    } catch (err) { next(err); }
  });

  // ── authed: the pre-publish checks (ADR-1316 P1) ──
  // GET is the kept result (`checks: null` = not run on this version); POST runs them.
  const CHECKS = '/host/openwop-app/publishing/orgs/:orgId/pages/:pageId/checks';

  app.get(CHECKS, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req, 'workspace:read');
      res.json({ checks: await lastPageChecks(tenantId, orgId, req.params.pageId) });
    } catch (err) { next(err); }
  });

  app.post(CHECKS, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'workspace:write');
      const { pageId } = req.params;
      const checks = await runPageChecks({ tenantId, orgId, pageId, subject: user.userId });
      if (!checks) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId });
      res.json({ checks });
    } catch (err) { next(err); }
  });

  // ── public: the published site (NO auth; org→tenant; toggle-gated) ──
  const PUB = '/host/openwop-app/public/:orgId';

  // A not-found on a public slug read must never sit in a shared or browser
  // cache. The error envelope sets no Cache-Control, and MEASURED 2026-11-10 the
  // hosting CDN then serves the 404 with `cache-control: max-age=600` (Cloud Run's
  // own answer carries none). So a page published a minute after a visitor (or
  // its author) hit the slug stayed a 404 for them. The page read itself is not
  // memoized, so `no-store` on the 404 alone makes a publish visible at once.
  const notFoundNoStore = (res: Response, err: unknown): void => {
    if (err instanceof OpenwopError && err.httpStatus === 404) res.setHeader('Cache-Control', 'no-store');
  };

  // ADR 1015 D6 — the tenant site visitor runtime, served from the image by
  // manifest. Reachable on a bound custom domain only for that domain's org
  // (the guard's org pin); anything the manifest does not name is a 404.
  app.get(`${PUB}/_rt/:file`, (req, res, next) => { serveRuntimeAsset(req, res).catch(next); });

  // ADR 0486 — the public-site NAV list (published pages, slug + title) so the
  // public shell menu can reach EVERY published page. Registered before
  // `/pages/:slug` (distinct exact path; the `:slug` route needs a segment).
  app.get(`${PUB}/pages`, async (req, res, next) => {
    try {
      const { pages, featured } = await listPublicNav(req.params.orgId); // ADR 1062 D2 — + the featured card
      res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
      res.json({ pages, ...(featured ? { featured } : {}) });
    } catch (err) { next(err); }
  });

  // R2-D12 (UX_UPGRADE-docs) — the `.md` door: the whole published page as one
  // markdown document (the Vercel/Stripe append-`.md` convention; agents are
  // the majority docs consumer). Registered BEFORE `/pages/:slug` — `:slug`
  // matches dots, so the generic route would swallow `x.md` (the
  // feed.xml-before-/blog ordering lesson). Same negotiation as the JSON read;
  // an unrenderable section ⇒ 404, never a partial document.
  app.get(`${PUB}/pages/:slug.md`, async (req, res, next) => {
    try {
      const { page, locale } = await publicPageBySlug(req.params.orgId, req.params.slug, publicBaseUrl(req), req.headers['accept-language'], undefined);
      const md = pageMarkdown(page, publicBaseUrl(req));
      if (md === null) { res.setHeader('Cache-Control', 'no-store'); sendError(res, 404, 'not_found', 'That page has no Markdown rendering.'); return; }
      res.setHeader('Content-Language', locale);
      res.vary('Accept-Language, Accept-Encoding');
      // R2R-3 — authored text verbatim on a public boundary: declare + pin the
      // type (the ui-plugins nosniff precedent; markdown renders inert anyway).
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.type('text/markdown').send(md);
    } catch (err) { notFoundNoStore(res, err); next(err); }
  });

  app.get(`${PUB}/pages/:slug`, async (req, res, next) => {
    try {
      // ADR 0236 (D1) — optional `?vk=` visitor key (the analytics beacon
      // sessionKey) opts this read into consent-gated experiment assignment.
      // Absent/oversized ⇒ exactly the plain published page.
      let vk = typeof req.query.vk === 'string' ? req.query.vk : undefined;
      // ADR 0860 D3 — the visitor's consent token (a header, never the query: a
      // URL lands in request logs) and region, for the experiment decision. A
      // public PAGE never fails on a bad token: it serves without an experiment,
      // exactly what a visitor without consent gets (the ADR 0849 D4 posture).
      const token = consentTokenHeaderOf(req);
      const org = vk ? await getOrg(req.params.orgId) : null;
      let visitorConsent: VisitorConsentContext | undefined;
      if (org) {
        try { visitorConsent = visitorConsentContextOf(req, org.tenantId, token); }
        catch { vk = undefined; }
      }
      const { page, locale } = await publicPageBySlug(req.params.orgId, req.params.slug, publicBaseUrl(req), req.headers['accept-language'], vk, visitorConsent);
      // Architect L3 — a per-visitor answer must never be stored by a shared cache.
      if (vk || token !== undefined) res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Language', locale);
      res.vary('Accept-Language, Accept-Encoding');
      res.json(page);
    } catch (err) { notFoundNoStore(res, err); next(err); }
  });

  app.get(`${PUB}/sitemap.xml`, async (req, res, next) => {
    try {
      const xml = await sitemapXml(req.params.orgId, publicBaseUrl(req), boundSiteOrigin(res));
      res.type('application/xml').send(xml);
    } catch (err) { next(err); }
  });

  app.get(`${PUB}/robots.txt`, async (req, res, next) => {
    try {
      const txt = await robotsTxt(req.params.orgId, publicBaseUrl(req), boundSiteOrigin(res));
      res.type('text/plain').send(txt);
    } catch (err) { next(err); }
  });

  // A customer site's own index for AI tools. Off a customer address this path is the docs
  // feature's (`docs/routes.ts`, registered later), so the request goes on to it.
  app.get(`${PUB}/llms.txt`, async (req, res, next) => {
    try {
      const origin = boundSiteOrigin(res);
      if (!origin) { next(); return; }
      const txt = await siteLlmsTxt(req.params.orgId, origin);
      // Authored text on a public boundary: declare the type and pin it.
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.type('text/plain').send(txt);
    } catch (err) { next(err); }
  });

  app.get(`${PUB}/feed.rss`, async (req, res, next) => {
    try {
      const rss = await feedRss(req.params.orgId, publicBaseUrl(req));
      res.type('application/rss+xml').send(rss);
    } catch (err) { next(err); }
  });

  // ── ADR 0391 (a) — the public blog surface (published posts only) ──
  const qstr = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 && v.length <= 120 ? v : undefined);

  // The blog-scoped, author-enriched RSS (registered BEFORE `/blog` so the exact
  // path wins). Content-type + cache posture match the generic `feed.rss` route.
  app.get(`${PUB}/blog/feed.xml`, async (req, res, next) => {
    try {
      const rss = await blogFeedXml(req.params.orgId, publicBaseUrl(req));
      res.type('application/rss+xml').send(rss);
    } catch (err) { next(err); }
  });

  app.get(`${PUB}/blog`, async (req, res, next) => {
    try {
      const filter = {
        ...(qstr(req.query.tag) ? { tag: qstr(req.query.tag)! } : {}),
        ...(qstr(req.query.category) ? { category: qstr(req.query.category)! } : {}),
        ...(qstr(req.query.author) ? { author: qstr(req.query.author)! } : {}),
      };
      // R2-BLOG-3 — forward the reader's locale preference so excerpts/reading
      // estimates localize like the page view does (the client has sent
      // Accept-Language since the A1 gap fix; the server dropped it here).
      // ADR 0668 D3 (CMSLWF-14) — this response varies by `Accept-Language` (the excerpt
      // and the reading estimate are localized per post), and declared neither `Vary` nor
      // `Content-Language` — alone among the siblings in this file. `Content-Language` is
      // the locale actually USED, never an echo of the request.
      const { posts, locale } = await listPublicBlog(req.params.orgId, filter, req.headers['accept-language'] ?? null);
      res.setHeader('Content-Language', locale);
      res.vary('Accept-Language, Accept-Encoding');
      res.json({ posts });
    } catch (err) { next(err); }
  });

  // ── ADR 0384 — crawler prerender ──────────────────────────────────────────
  //
  // Two doors, one renderer:
  //   1. `${PUB}/prerender/:slug` — the CUSTOM-DOMAIN door (customDomain.ts
  //      rewrites `/` and `/p/:slug` on a bound host here). Serves prerendered
  //      semantic HTML to ALL clients: no SPA shell exists on customer
  //      hostnames, so bots AND humans get the semantic document (strictly
  //      better than the pre-0384 uniform 404). Kill-switched → 404 (reverts
  //      to the pre-0384 behavior).
  //   2. `/` + `/p/:slug` — the PLATFORM-ORIGIN door (reached only once the
  //      Firebase Hosting document-rewrite is flipped at deploy time; see
  //      DEPLOY.md). UA-branched: bots get the prerender; humans get the SPA
  //      shell (OPENWOP_SPA_SHELL_FILE) — with `Vary: User-Agent` so no cache
  //      can serve one audience's document to the other.

  app.get(`${PUB}/prerender/:slug`, async (req, res, next) => {
    try {
      if (prerenderDisabled()) {
        sendError(res, 404, 'not_found', 'Prerendering is disabled on this host.');
        return;
      }
      const site = boundSiteOf(res);
      const language = await languageAsked(res, req.params.slug);
      if (language === null) { logDoc(await noSuchLanguage(req, res)); return; }
      const forms = publicFormPort();
      // ADR 1362 D6 — a visitor who may be in a page test gets a document of their own.
      const visitor = pageTestVisitorOf(req, res);
      const args = [
        req.params.orgId, req.params.slug, publicBaseUrl(req),
        language ?? req.headers['accept-language'], process.env.OPENWOP_PUBLIC_SITE_NAME,
        boundSiteOrigin(res),
        // ADR 0295 correction 2026-12-15 — no SPA runs on a customer hostname, so
        // the page carries its form. Elsewhere the SPA has it, as before.
        site && forms ? (at: PublicFormPlacement) => forms.render(req, site, at) : undefined,
      ] as const;
      const listPages = listPagesOf(req.originalUrl);
      const out = visitor ? await prerenderPage(...args, visitor, listPages) : await prerenderPageCached(...args, listPages);
      if (out === null) {
        // Unrenderable (unknown future section type): honest-off. On a custom
        // domain there is no SPA to fall back to — uniform 404 over a broken page.
        logDoc('prerender_unrenderable_404');
        sendError(res, 404, 'not_found', 'That page cannot be prerendered.');
        return;
      }
      // ADR 1315 D3 — on a customer site a renamed page has one address, the new one.
      if (site && out.movedTo) { logDoc('site_page_moved'); sendSiteRedirect(req, res, site, { status: 301, to: out.movedTo }); return; }
      logDoc('prerender_served');
      res.setHeader('Content-Language', out.locale);
      res.vary(language ? 'Accept-Encoding' : 'Accept-Language, Accept-Encoding');
      res.setHeader('Cache-Control', visitor ? 'private, no-store' : out.hasForm ? 'private, no-cache' : publicPageCacheControl());
      // ADR 1015 — CSP always; the visitor runtime only on a bound host whose
      // workspace turned it on.
      const origin = boundSiteOrigin(res);
      if (origin) countAtCanonical(res, out.html, origin); // ADR 1377 item 19
      await sendPrerenderHtml(res, out.html, out.experiment);
    } catch (err) {
      // ADR 1315 D3 — no page here: the site may have a redirect saved for the address.
      const site = err instanceof OpenwopError && err.code === 'not_found' ? boundSiteOf(res) : null;
      const saved = site ? await siteRedirectFor(site, typedPath(req, site)) ?? await siteRedirectFor(site, askedPath(req, site)) : null;
      if (site && saved) { logDoc('site_redirect_served'); sendSiteRedirect(req, res, site, saved); return; }
      notFoundNoStore(res, err); next(err);
    }
  });

  // ADR 0295 correction 2026-12-15 — a visitor posts a form to the page it is on
  // (`middleware/customDomain.ts` rewrites the POST here, as it does the GET). The
  // answer is that same page with the thank-you, or the form with what to fix. The
  // form is the one the named SECTION of this page holds, never one the request
  // names. Only on a bound custom domain; everywhere else this is a 404.
  const formBody = express.urlencoded({ extended: false, limit: '256kb', parameterLimit: 200 });
  app.post(`${PUB}/prerender/:slug`, (req, res, next) => {
    const site = boundSiteOf(res);
    const forms = publicFormPort();
    res.setHeader('Cache-Control', 'no-store');
    if (!site || !forms || prerenderDisabled()) {
      sendError(res, 404, 'not_found', 'There is no form to send here.');
      return;
    }
    const wanted = new URLSearchParams(req.originalUrl.split('?')[1] ?? '').get(PUBLIC_FORM_SECTION_PARAM);
    const answer = async (bodyStatus?: number): Promise<void> => {
      const language = await languageAsked(res, req.params.slug);
      if (language === null) { logDoc(await noSuchLanguage(req, res)); return; }
      let outcome: PublicFormOutcome | null = null;
      const out = await prerenderPage(
        req.params.orgId, req.params.slug, publicBaseUrl(req),
        language ?? req.headers['accept-language'], process.env.OPENWOP_PUBLIC_SITE_NAME, boundSiteOrigin(res),
        async (at) => {
          if (outcome !== null || at.sectionId !== wanted) return forms.render(req, site, at);
          outcome = await forms.submit(req, site, at, bodyStatus);
          return outcome.html;
        },
      );
      const taken = outcome as PublicFormOutcome | null; // assigned in the callback, which the compiler does not follow
      if (out === null || taken === null) {
        sendError(res, 404, 'not_found', 'That form is no longer on this page, so nothing was sent.');
        return;
      }
      logDoc('form_posted');
      // FRM-03 — an ending that sends the visitor on (to this client's own live
      // domain only; `redirectTarget` decided). The thank-you page is not sent.
      if (taken.redirect) { res.redirect(303, taken.redirect); return; }
      res.status(taken.status);
      res.setHeader('Content-Language', out.locale);
      res.vary('Accept-Language, Accept-Encoding');
      await sendPrerenderHtml(res, out.html);
    };
    formBody(req, res, (err?: unknown) => {
      const status = err === undefined || err === null ? undefined : (err as { status?: unknown }).status === 413 ? 413 : 400;
      answer(status).catch(next);
    });
  });

  // The blog-INDEX prerender (ADR 0391 / custom-domain `/blog`): a semantic list
  // over `listPublicBlog` (title / date / byline / excerpt links). Same
  // cache/Vary/kill-switch posture as the page prerender. Registered before
  // `/blog/:slug`-style routes are irrelevant here (this is a distinct literal
  // `/blog/prerender` under the public prefix; the page prerender owns `:slug`).
  app.get(`${PUB}/blog/prerender`, async (req, res, next) => {
    try {
      if (prerenderDisabled()) {
        sendError(res, 404, 'not_found', 'Prerendering is disabled on this host.');
        return;
      }
      const language = await languageAsked(res);
      if (language === null) { logDoc(await noSuchLanguage(req, res)); return; }
      // PUB2-B2 — this response has always advertised `Vary: Accept-Language`
      // (below), while the renderer never received the header and stamped a
      // hardcoded `lang="en"`. The claim came first; now it is true.
      const html = await prerenderBlogIndex(
        req.params.orgId,
        publicBaseUrl(req),
        process.env.OPENWOP_PUBLIC_SITE_NAME,
        language ?? req.headers['accept-language'],
        boundSiteOrigin(res),
      );
      logDoc('blog_index_prerender');
      // ADR 0668 D3 — this route has advertised `Vary: Accept-Language` since PUB2-B2 and
      // never declared WHICH language it returned. `prerenderBlogIndex` stamps `<html lang>`
      // from the same negotiation, so the header and the document now agree.
      const blogLocale = language ?? await negotiatePublicLocale(req.params.orgId, req.headers['accept-language'] ?? null);
      if (blogLocale) res.setHeader('Content-Language', blogLocale);
      res.vary(language ? 'Accept-Encoding' : 'Accept-Language, Accept-Encoding');
      res.setHeader('Cache-Control', publicPageCacheControl());
      await sendPrerenderHtml(res, html);
    } catch (err) { next(err); }
  });

  app.get('/', platformDocumentDoor(() => 'home'));

  // ADR 0812 P3b — the shared-root SPA shell moved to `registerSharedRootShell`
  // below, which `registerAllRoutes` mounts BEFORE every route module.
  // ADR 1057 D1 (M3) — a docs-collection page is not a marketing page: its one
  // crawlable home is `/docs/<slug>`. Before this, `/p/<docs slug>` served crawlers
  // a second copy whose canonical named `/docs/<slug>`, and kept serving it with
  // docs OFF, when that canonical 404s.
  app.get('/p/:slug', platformDocumentDoor((req) => req.params.slug as string, { admit: admitPublicPage }));

  // ADR 0391 (b) — `/pricing` is the SPA's pricing route, and it renders the
  // `pricing` CMS page. It had no door, so Hosting answered a crawler with the bare
  // shell: no title, description or og:* tags (MEASURED on casavoga.com, 2026-11-16,
  // ISS-061), while `/p/pricing` rendered them all. Never a 301 to `/p/pricing`: sign-in
  // returns to `/pricing` to continue checkout (`auth/signInReturn.ts`). A bound
  // custom domain already prerenders `/pricing` (`middleware/customDomain.ts`).
  // An unpublished `pricing` page is the shell, not a 404 (`admitPricingPage`).
  app.get('/pricing', platformDocumentDoor(() => 'pricing', { admit: admitPricingPage }));

  // ADR 0391 (a) — `/blog` and `/blog/:slug` are the SPA's blog routes, and had no
  // door: Hosting answered a crawler there with the bare shell (no title,
  // description or og:* tags), MEASURED on myndhyve.ai 2026-12-01 for both
  // published posts, while the org prerender routes rendered them in full. The
  // index renders the blog-index prerender; a post renders only when the slug is a
  // published `kind:'post'` page (any other slug is the shell, which the SPA
  // resolves, so `/blog/<page>` never shows a marketing page under the blog). A
  // bound custom domain already prerenders both (`middleware/customDomain.ts`).
  app.get('/blog', platformDocumentDoor(() => 'blog', { admit: admitBlogIndex }));
  app.get('/blog/:slug', platformDocumentDoor((req) => req.params.slug as string, { admit: admitBlogPost }));

  // ── ADR 0824 D4 — the ROOT robots.txt + sitemap.xml doors ──
  // Crawlers only ever ask the origin root. Hosting used to fall these through
  // to the SPA catch-all (`index.html` as text/html), so the real generators
  // above were unreachable at the paths anyone reads. Same configured site org
  // as the `/` + `/p/:slug` doors and the `/llms.txt` door.
  app.get('/robots.txt', async (req, res, next) => {
    try {
      const siteOrg = process.env.OPENWOP_PUBLIC_SITE_ORG_ID?.trim();
      // Issue 6236 — advertise /llms.txt only when its door would answer.
      const withLlms = siteOrg ? await llmsTxtAnswers(siteOrg) : false;
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.type('text/plain').send(rootRobotsTxt(publicBaseUrl(req), Boolean(siteOrg), withLlms));
    } catch (err) { next(err); }
  });

  app.get('/sitemap.xml', async (req, res, next) => {
    try {
      const siteOrg = process.env.OPENWOP_PUBLIC_SITE_ORG_ID?.trim();
      if (!siteOrg) { sendError(res, 404, 'not_found', 'No public site is configured on this host.'); return; }
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.type('application/xml').send(await sitemapXml(siteOrg, publicBaseUrl(req)));
    } catch (err) { next(err); }
  });
}

/** ADR 1370 D5 — an address that names a language the site, or this page, does not serve.
 *  `/faq` and `/our-team` only look like one: a redirect saved for the whole address wins
 *  (ADR 1315 D3). */
async function noSuchLanguage(req: Request, res: Response): Promise<string> {
  const site = req.method === 'GET' || req.method === 'HEAD' ? boundSiteOf(res) : null;
  const saved = site ? await siteRedirectFor(site, typedPath(req, site)) : null;
  if (site && saved) { sendSiteRedirect(req, res, site, saved); return 'site_redirect_served'; }
  res.setHeader('Cache-Control', 'no-store');
  sendError(res, 404, 'not_found', 'Not found.');
  return 'site_language_404';
}

/** The document doors log under the same component as the shell (`host/siteShell.ts`). */
const log = createLogger('publishing.prerender');

/** ADR 1057 D1 — what a crawler request on a platform-origin document door gets,
 *  decided BEFORE the page prerender. */
export type DocumentAdmission =
  | { kind: 'render'; slug: string }
  | { kind: 'redirect'; location: string }
  | { kind: 'notFound' }
  | { kind: 'html'; html: string; locale?: string }
  /** Serve the SPA shell to the crawler too (a route the SPA renders without a page). */
  | { kind: 'shell' };

export interface DocumentDoorOptions {
  /** Bot branch only. Absent ⇒ render the request's slug (the `/` + `/p/:slug`
   *  behaviour before ADR 1057). Humans always get the SPA shell. */
  admit?: (siteOrg: string, slug: string, req: Request) => Promise<DocumentAdmission>;
}

const logDocServe = (outcome: string): void => {
  const t = throttleLog(`publishing_doc_${outcome}`);
  if (t.emit) log.info('publishing_doc_serve', { outcome, suppressed: t.suppressed });
};

/** ADR 1377 item 19 — count an AI crawler that gets a PAGE on the app's own address, as the
 *  host guard does on a customer's. Not one that gets the empty app shell. */
function countOnOwnAddress(req: Request, res: Response, siteOrg: string): void {
  countAiCrawler(req, res, () => getOrg(siteOrg), req.path);
}

/**
 * A platform-origin document door (ADR 0384 Phase 4; exported by ADR 1057 D1 so
 * the docs feature's `/docs` doors are the SAME door, not a copy). The org is
 * operator-configured (the same org the SPA's VITE_PUBLIC_SITE_ORG_ID points at).
 * Bots get the prerender (or what `admit` decides); humans get the SPA shell
 * (OPENWOP_SPA_SHELL_URL / _FILE).
 */
export function platformDocumentDoor(slugOf: (req: Request) => string, opts: DocumentDoorOptions = {}) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      // Bot vs human differ at the same URL — Vary is mandatory (a shared
      // cache must never serve the bot document to a human or vice versa).
      res.vary('User-Agent, Accept-Language, Accept-Encoding');
      const siteOrg = process.env.OPENWOP_PUBLIC_SITE_ORG_ID?.trim();
      const wantBot = !prerenderDisabled() && siteOrg && isBotUserAgent(req.headers['user-agent']);
      if (wantBot) {
        const admission: DocumentAdmission = opts.admit ? await opts.admit(siteOrg, slugOf(req), req) : { kind: 'render', slug: slugOf(req) };
        // no-store, NOT public: the Firebase Hosting CDN in front of this
        // route STRIPS Vary (observed: `vary: x-fh-requested-host,
        // accept-encoding`), so a public-cached response at this UA-branched
        // URL would be served across audiences — a bot document to humans
        // (or the shell to crawlers) for up to the TTL. The backend's own
        // prerender LRU (prerenderPageCached) absorbs the recompute cost;
        // the custom-domain door (no Firebase CDN, no UA branch) keeps its
        // public caching.
        res.setHeader('Cache-Control', 'no-store');
        if (admission.kind === 'notFound') {
          logDocServe('bot_not_found');
          sendError(res, 404, 'not_found', 'Page not found.');
          return;
        }
        if (admission.kind === 'redirect') {
          logDocServe('bot_redirect');
          res.redirect(301, admission.location);
          return;
        }
        if (admission.kind === 'shell') {
          const shell = await spaShellHtml();
          if (shell !== null) {
            logDocServe('bot_shell_admitted');
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.type('html').send(shell);
            return;
          }
          logDocServe('no_shell_404');
          sendError(res, 404, 'not_found', 'No SPA shell is configured on this host.');
          return;
        }
        if (admission.kind === 'html') {
          logDocServe('bot_prerender');
          if (admission.locale) res.setHeader('Content-Language', admission.locale);
          setPrerenderSecurityHeaders(res);
          countOnOwnAddress(req, res, siteOrg);
          res.type('html').send(renderDynamicText(admission.html)); // ADR 1351: defaults only, no runtime here
          return;
        }
        const out = await prerenderPageCached(siteOrg, admission.slug, publicBaseUrl(req), req.headers['accept-language'], process.env.OPENWOP_PUBLIC_SITE_NAME, undefined, undefined, listPagesOf(req.originalUrl));
        if (out !== null) {
          logDocServe('bot_prerender');
          res.setHeader('Content-Language', out.locale);
          setPrerenderSecurityHeaders(res); // ADR 1015 D7 (no runtime: not a bound host)
          countOnOwnAddress(req, res, siteOrg);
          countAtCanonical(res, out.html, publicBaseUrl(req).replace(/\/+$/, ''));
          res.type('html').send(renderDynamicText(out.html)); // ADR 1351
          return;
        }
        // fall through: unrenderable → serve the shell (the SPA can render it)
      }
      const shell = await spaShellHtml();
      if (shell !== null) {
        logDocServe(wantBot ? 'bot_shell_fallback' : 'human_shell');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.type('html').send(shell);
        return;
      }
      // No shell configured: this route is only reachable once the hosting
      // rewrite is flipped, which DEPLOY.md gates on configuring the shell.
      logDocServe('no_shell_404');
      sendError(res, 404, 'not_found', 'No SPA shell is configured on this host.');
    } catch (err) { next(err); }
  };
}

/** ADR 1057 D1 (M3) — `/p/:slug` for a crawler: a docs page is sent to its `/docs`
 *  home while the docs lane is open, and is not served at all while it is closed.
 *  Every other page renders exactly as before.
 *
 *  A failed PAGE read renders as before, deliberately (grade-code PB-2): at that
 *  point nothing says the slug is a docs page, and `docs` is OFF by default, so
 *  answering 404 there would take down every `/p` page of every docs-off site on a
 *  transient read error. The prerender re-reads the same store and answers for
 *  the page itself. Once the page IS known to be a docs page, a failed lane read
 *  is a 404 (fail closed, PB-3). */
async function admitPublicPage(siteOrg: string, slug: string): Promise<DocumentAdmission> {
  let hit: Awaited<ReturnType<typeof getPublishedBySlug>> = null;
  try {
    const org = await getOrg(siteOrg);
    hit = org ? await getPublishedBySlug(org.tenantId, siteOrg, slug) : null;
  } catch (err) {
    const t = throttleLog('publishing_p_docs_admission_failed');
    if (t.emit) log.warn('publishing_p_docs_admission_failed', { slug, error: err instanceof Error ? err.message : String(err), suppressed: t.suppressed });
    return { kind: 'render', slug };
  }
  if (!hit || hit.page.collection !== 'docs') return { kind: 'render', slug };
  let open: string | null = null;
  try {
    open = await publicDocsTenant(siteOrg);
  } catch (err) {
    const t = throttleLog('publishing_p_docs_lane_failed');
    if (t.emit) log.warn('publishing_p_docs_lane_failed', { slug, error: err instanceof Error ? err.message : String(err), suppressed: t.suppressed });
    return { kind: 'notFound' };
  }
  return open
    ? { kind: 'redirect', location: `/docs/${encodeURIComponent(hit.page.slug)}` }
    : { kind: 'notFound' };
}

/** ADR 0391 (b) — `/pricing` for a crawler. Unlike `/p/<slug>`, the route exists
 *  whether or not a `pricing` CMS page is published: the SPA's `PricingPage` renders
 *  a built-in tier grid + FAQ when none is authored. So an UNPUBLISHED page is the
 *  shell (200, what crawlers got before this door), never a 404. MEASURED on
 *  app.openwop.dev after #6026 deployed (13a73a2057): no published `pricing` page ⇒
 *  a crawler got `404 application/json` while a browser got the 200 pricing page.
 *  A failed read keeps `admitPublicPage`'s posture (render; the prerender re-reads). */
async function admitPricingPage(siteOrg: string, slug: string): Promise<DocumentAdmission> {
  try {
    const org = await getOrg(siteOrg);
    const hit = org ? await getPublishedBySlug(org.tenantId, siteOrg, slug) : null;
    if (!hit) return { kind: 'shell' };
  } catch (err) {
    const t = throttleLog('publishing_pricing_admission_failed');
    if (t.emit) log.warn('publishing_pricing_admission_failed', { slug, error: err instanceof Error ? err.message : String(err), suppressed: t.suppressed });
    return { kind: 'render', slug };
  }
  return admitPublicPage(siteOrg, slug);
}

/** ADR 0391 (a) — the `/blog` door: the blog-index prerender for the site org.
 *  A failure is the shell (the SPA renders the index), never a 5xx to a crawler. */
async function admitBlogIndex(siteOrg: string, _slug: string, req: Request): Promise<DocumentAdmission> {
  try {
    const acceptLanguage = req.headers['accept-language'] ?? null;
    const html = await prerenderBlogIndex(siteOrg, publicBaseUrl(req), process.env.OPENWOP_PUBLIC_SITE_NAME, acceptLanguage, null);
    const locale = await negotiatePublicLocale(siteOrg, acceptLanguage);
    return { kind: 'html', html, ...(locale ? { locale } : {}) };
  } catch (err) {
    const t = throttleLog('publishing_blog_index_admission_failed');
    if (t.emit) log.warn('publishing_blog_index_admission_failed', { error: err instanceof Error ? err.message : String(err), suppressed: t.suppressed });
    return { kind: 'shell' };
  }
}

/** ADR 0391 (a) — the `/blog/:slug` door renders only a published post. Not a
 *  post, not published, or a failed lookup ⇒ the shell (the SPA decides). */
async function admitBlogPost(siteOrg: string, slug: string): Promise<DocumentAdmission> {
  try {
    const org = await getOrg(siteOrg);
    const hit = org ? await getPublishedBySlug(org.tenantId, siteOrg, slug) : null;
    return hit?.page.kind === 'post' ? { kind: 'render', slug } : { kind: 'shell' };
  } catch (err) {
    const t = throttleLog('publishing_blog_post_admission_failed');
    if (t.emit) log.warn('publishing_blog_post_admission_failed', { slug, error: err instanceof Error ? err.message : String(err), suppressed: t.suppressed });
    return { kind: 'shell' };
  }
}
