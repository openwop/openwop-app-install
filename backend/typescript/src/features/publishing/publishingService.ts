/**
 * Publishing & SEO (ADR 0012). COMPOSES the CMS (ADR 0009) — it never modifies
 * CMS data. It owns per-page SEO metadata + the PUBLIC distribution surface
 * (published-page read, sitemap, robots, RSS). A public visitor is
 * unauthenticated: the org comes from the URL, its tenant from `getOrg`, and the
 * surface is gated on the org-tenant's `publishing` toggle + served published-only.
 *
 * @see docs/adr/0012-publishing-seo.md
 */

import { schedulePublicAssetResync } from '../../host/assetGrants.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { entityEtag, staleWriteError } from '../../host/entityVersion.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import type { DraftPageSeoField, DraftPageSeoInput, DraftPageSeoResult } from '../../host/draftPageDescription.js';
import { OpenwopError } from '../../types.js';
import { contentUrl, optionalCleanContent, escapeXml } from '../../host/boundedStrings.js';
import { getOrg } from '../../host/accessControlService.js';
import { resolveMediaAsset } from '../../host/inMemorySurfaces.js';
import { createLogger } from '../../observability/logger.js';
import { stripSourceMarkersDeep } from '../../host/contentRules/sourceMarkers.js';
import { assertReadablePicks } from '../media/mediaService.js';
import { assertExpectedStatus, auditCms, getContentLanguageSettings, getPage, getPublishedBySlug, getVersion, listLivePages, localizePage, pagesHeldByRelease, resolveSharedRefs, validateSections, withheldLocales, type Page, type PageListFilter, type PageSiteNav, type PageStatus, type Section, type SiteNavFeatured } from '../cms/cmsService.js';
import { asStored } from '../cms/cmsText.js';
// ADR 0593 D1 — the ONE approval-gate predicate (see the class-enumeration note
// in `putSeo`). Publishing already depends on cms for its page reads.
import { liveEditRefusal, refuseLiveEdit } from '../cms/contentApproval.js';
import { sitePathOfPage } from '../cms/pagePath.js';
import type { PlanExemptScope } from '../../host/operatorPlanExemption.js';
import { negotiateLocale } from '../../host/i18n/index.js';
import { resolveOperatorDisplayNames, resolveSubjectDisplays } from '../../host/subjectDisplay.js';
import { SYSTEM_SITE_ORG, SYSTEM_SITE_TENANT } from '../../host/systemSite.js';
import { publicDocsTenant } from '../../host/publicDocsLane.js';
import { userRef } from '../../host/conversationStore.js';
// ADR 0236 (campaign gap D1) — the visitor-scoped experiment assignment seam.
// Publishing COMPOSES the CMS experiment config (read-only) and the ONE consent
// rule (ADR 0020, the analytics beacon's gate) — it never stores anything.
import { assignVisitorArm, findRunningExperiment } from '../cms/pageExperimentsService.js';
import { visitorAnalyticsAllowed, type VisitorConsentContext } from '../../host/consentSeam.js';
import { TtlLruCache, publicListTtlMs } from './publicReadCache.js';
import { bumpSiteContent, readSiteContentSeq } from '../../host/siteState.js';
import { vendorPublicBase } from '../featureRoute.js';
import { stripHeadingEmphasis } from './headingEmphasis.js';
import { protocolVersions } from '../../middleware/protocolVersion.js';
import { registerSubjectEraser, type SubjectEraseReport } from '../../host/subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { subjectKeyForms } from '../../host/subjectErasureRedaction.js';
import { reattributeSubjectActors, exportRowsNamingSubject } from '../../host/subjectActorReattribution.js';
import { llmsTxtAnswers } from '../../host/llmsTxtAnswers.js';
import { servingDefaults } from '../../host/experiments/serveDefaults.js';
import { liveCustomHostOf, pagesHostOrigin, pagesHostTenantFor } from '../../host/pagesHost.js';

const log = createLogger('features.publishing');

// ── RTE-08 — a time limit on the public page's experiment assignment ──
const EXPERIMENT_TIMED_OUT = Symbol('experiment-timed-out');
/** How long the public page read waits for an experiment assignment before it
 *  serves the published page instead. `OPENWOP_PAGE_EXPERIMENT_TIMEOUT_MS`,
 *  default 800, held to 50–5000 (an unparsable value is the default). */
export function experimentTimeLimitMs(): number {
  const n = Number(process.env.OPENWOP_PAGE_EXPERIMENT_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.min(5000, Math.max(50, Math.floor(n))) : 800;
}
/** Run `work` under the limit. A late result is discarded and a late failure is
 *  swallowed (it has nobody left to tell), so neither becomes an unhandled rejection. */
async function withinExperimentTimeLimit<T>(work: () => Promise<T>): Promise<T | typeof EXPERIMENT_TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<typeof EXPERIMENT_TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(EXPERIMENT_TIMED_OUT), experimentTimeLimitMs()); });
  const running = work();
  running.catch(() => { /* reported by the caller when it wins the race */ });
  try { return await Promise.race([running, limit]); } finally { if (timer) clearTimeout(timer); }
}

const MAX = {
  metaTitle: 200,
  metaDescription: 320,
  ogTitle: 200,
  ogDescription: 320,
  url: 2048,
  token: 512,
  /** Cap on URLs emitted in sitemap.xml / feed.rss — these are PUBLIC,
   *  unauthenticated endpoints, so the response size must be bounded (the
   *  sitemaps spec caps a single file at 50k URLs). */
  publicListUrls: 5000,
} as const;

export interface PageSeo {
  tenantId: string;
  orgId: string;
  pageId: string;
  metaTitle?: string;
  metaDescription?: string;
  ogTitle?: string;
  ogDescription?: string;
  /** An opaque Media-asset serve token (ADR 0007); intended-public (social cards). */
  ogImageToken?: string;
  canonicalUrl?: string;
  noindex: boolean;
  updatedBy: string;
  updatedAt: string;
}

const seoStore = new DurableCollection<PageSeo>('publishing:seo', (s) => `${s.tenantId}:${s.orgId}:${s.pageId}`);
declareCollection('publishing:seo', { // ADR 1169 P2
  owner: 'publishing', description: 'The SEO settings of one CMS page: meta and Open Graph title and description, Open Graph image serve token, canonical URL, noindex and the last editing user', tenantKey: 'id-prefix', pii: ['updatedBy'], erasure: 'eraser', eraser: 'erasePublishingSeoSubject', retention: { kind: 'permanent', reason: 'kept until its page is deleted (the cms page-lifecycle seam deletes it)' },
  references: [{ field: 'pageId', target: 'cms:page', onDelete: 'cascade' }, { field: 'ogImageToken', target: 'media:asset', onDelete: 'keep' }],
});
// Census wave G — `updatedBy` is the member who last saved the page's SEO; erasePublishingSeoSubject re-attributes it.
declarePiiFields('publishing:seo', ['updatedBy'], { maskGloballyByFieldName: false });

/**
 * RI-13 — a deleted page's SEO row goes with it. It carries `orgId`, so a row
 * left behind kept `deleteOrg` refusing the org for good once any page that had
 * SEO settings was deleted, and nothing could reach it (every read goes through
 * the page). Fired from the cms page-lifecycle seam's `deleted` event. Idempotent.
 */
export async function deleteSeoForPage(tenantId: string, orgId: string, pageId: string): Promise<boolean> {
  return seoStore.delete(`${tenantId}:${orgId}:${pageId}`);
}

/** Content version of a page's SEO record, echoed as `If-Match` on a save built from it. */
export const pageSeoEtag = (seo: PageSeo): string => entityEtag(seo);

// ─── authed SEO CRUD (composes cmsService for the page-ownership check) ───────

export async function getSeo(tenantId: string, orgId: string, pageId: string): Promise<PageSeo | null> {
  const page = await getPage(tenantId, orgId, pageId);
  if (!page) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId });
  return seoStore.get(`${tenantId}:${orgId}:${pageId}`);
}

export async function putSeo(
  tenantId: string,
  orgId: string,
  pageId: string,
  actor: string,
  input: Record<string, unknown>,
  // ADR 0836 D6 — the caller's status-dependent authority, decided on THIS read.
  // Optional because the boot seeds (`systemSiteSeo.ts`, `systemSiteBlog.ts`)
  // write with host authority and no request; every HTTP caller passes it.
  // CC-GATE-3 (#7180 review) — `exemption`: the request's ADR 1108 scope for the gate.
  // ADR 1211 D5.1 — `subject`: the person choosing the image.
  // `ifMatch` / `createOnly` — a save replaces the whole record, so an editor says which
  // version it read (or that it read none). Without either, the save is unconditional.
  opts?: { authorize?: (page: Page) => Promise<void>; exemption?: PlanExemptScope; ifMatch?: string | undefined; createOnly?: boolean; subject?: string | undefined; expectedStatus?: PageStatus | undefined },
): Promise<PageSeo> {
  // The page MUST exist in THIS org (cross-page/org id fails closed).
  const page = await getPage(tenantId, orgId, pageId);
  if (!page) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId });
  assertExpectedStatus(page, opts?.expectedStatus);
  const guarded = opts?.createOnly === true || opts?.ifMatch !== undefined;
  const prior = guarded ? await seoStore.get(`${tenantId}:${orgId}:${pageId}`) : null;
  if (opts?.authorize) await opts.authorize(page);

  // ADR 0593 D1, class enumeration — SEO metadata is the SECOND read-time
  // indirection into a published page, found by enumerating the class the
  // shared-section Blocker (`CMSA-1`) belongs to rather than fixing only the
  // instance. It is read at DELIVERY (`publicPageBySlug` → `projectPublic`), it
  // is never covered by the approval's `page.version` pin, and it is
  // `workspace:write` — so on a gated org an editor could rewrite a live page's
  // `<title>`, description, og image and canonical URL with the Approvals inbox
  // empty, which is exactly the promise `cms-approval-gate` makes to the org.
  //
  // Same remedy and same exemption as the CMS lanes: unpublish first; the
  // reserved system-site org has no members and no approvers, so gating it there
  // would make the marketing site unrecoverable (the CMS2-B1 correction).
  //
  // CORRECTED (adversarial review F1): this refused only on `published`, while
  // its sibling shared-section gate refused on `published` OR `in_review`. The
  // pin blindness is identical — `putSeo` never moves `page.version` — so with
  // the gate ON a `workspace:write` editor could rewrite the canonical URL,
  // title, og image or `noindex` of a page ALREADY UNDER REVIEW, and the approve
  // shipped them: the reviewer signed off a body while the head changed
  // underneath. Both arms now come from the ONE shared rule.
  // ADR 1366 D5 — and a page that a release in review, approved or timed will put live.
  const blocked = await refuseLiveEdit(tenantId, orgId, page, opts?.exemption);
  if (blocked) {
    throw liveEditRefusal(
      'this page’s SEO metadata',
      [blocked],
      { pageId, status: page.status },
    );
  }

  const priorEtag = prior ? pageSeoEtag(prior) : undefined;
  if (guarded && (opts?.createOnly ? prior !== null : priorEtag !== opts?.ifMatch)) throw staleWriteError('page’s SEO', priorEtag);

  const ogImageToken = await validateOgImageToken(input.ogImageToken, tenantId);
  if (ogImageToken) {
    const stored = (await seoStore.get(`${tenantId}:${orgId}:${pageId}`))?.ogImageToken;
    await assertReadablePicks(tenantId, orgId, [ogImageToken], stored ? [stored] : [], opts?.subject);
  }
  const canonical = input.canonicalUrl == null || input.canonicalUrl === ''
    ? undefined
    : contentUrl(String(input.canonicalUrl), MAX.url, 'canonicalUrl');
  if (input.canonicalUrl && !canonical) {
    throw new OpenwopError('validation_error', '`canonicalUrl` must be a safe http(s) URL.', 400, { field: 'canonicalUrl' });
  }

  const next: PageSeo = {
    tenantId,
    orgId,
    pageId,
    ...defined('metaTitle', optionalCleanContent(input.metaTitle, MAX.metaTitle, 'metaTitle')),
    ...defined('metaDescription', optionalCleanContent(input.metaDescription, MAX.metaDescription, 'metaDescription')),
    ...defined('ogTitle', optionalCleanContent(input.ogTitle, MAX.ogTitle, 'ogTitle')),
    ...defined('ogDescription', optionalCleanContent(input.ogDescription, MAX.ogDescription, 'ogDescription')),
    ...defined('ogImageToken', ogImageToken),
    ...defined('canonicalUrl', canonical),
    noindex: input.noindex === true,
    updatedBy: actor,
    updatedAt: new Date().toISOString(),
  };
  // The swap also refuses a save that landed between the read above and this write.
  if (!guarded) await seoStore.put(next);
  else if (!(await seoStore.compareAndSwap(prior, next))) throw staleWriteError('page’s SEO', undefined);
  auditCms('page-seo-edited', next, pageId, actor); // ADR 1366 D7
  if (page.status === 'published') await bumpSiteContent(tenantId, orgId, 'seo'); // ADR 1370
  // ADR 1122 P1 — the og:image of a published page is public; resync its grant.
  schedulePublicAssetResync('seo-page', tenantId, `${orgId}|${pageId}`);
  return next;
}

/**
 * Campaign Studio GEN-02 — store a generated search description on a page a
 * workflow has just created as a DRAFT (the `host/draftPageDescription` writer).
 *
 * It only ever fills an empty slot: a page that is past draft, or that already has
 * a search-settings row (a person's edit, a cleared form, or an earlier run's
 * write), is left exactly as it is. So a replay or fork of the same run cannot
 * overwrite what a person changed afterwards, and nothing here can touch a page
 * that is in review or live. Goes through `putSeo`, so the same cleaning, length
 * cap and credential refusal apply as on the settings form.
 */
export async function seedDraftPageDescription(tenantId: string, orgId: string, pageId: string, actor: string, description: string): Promise<'set' | 'kept' | 'none'> {
  const text = typeof description === 'string' ? description.replace(/\s+/g, ' ').trim() : '';
  if (!text) return 'none';
  const page = await getPage(tenantId, orgId, pageId);
  if (!page) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId });
  if (page.status !== 'draft' || (await pagesHeldByRelease(tenantId, orgId)).has(pageId)) return 'kept';
  if (await seoStore.get(`${tenantId}:${orgId}:${pageId}`)) return 'kept';
  // Create-only: settings saved since that read are kept too.
  try {
    await putSeo(tenantId, orgId, pageId, actor, { metaDescription: text }, { createOnly: true });
    return 'set';
  } catch (err) {
    if (err instanceof OpenwopError && err.details?.reason === 'stale_write') return 'kept';
    throw err;
  }
}

/** ADR 1369 D1 — the `host/draftPageDescription` writer behind the `set-page-seo` step.
 *  A page past draft is refused: its settings are read when the page is served, so writing
 *  them would change a live page with nobody approving. The draft of a live page is refused
 *  too, because publishing that draft keeps the live page's own settings. */
export async function writeDraftSeoFields(i: DraftPageSeoInput): Promise<DraftPageSeoResult> {
  const clean = (v: string | undefined): string => (v ?? '').replace(/\s+/g, ' ').trim();
  const title = clean(i.title);
  const description = clean(i.description);
  const authorize = async (page: { pageId: string; status: string; draftOf?: string }): Promise<void> => {
    if (page.status !== 'draft') throw new OpenwopError('conflict', `Only a draft's search settings can be set by a workflow (status: \`${page.status}\`).`, 409, { reason: 'not_draft', status: page.status });
    if (page.draftOf) throw new OpenwopError('conflict', 'This is a draft of a live page. The live page keeps its own search settings; change them there.', 409, { reason: 'draft_of_live', draftOf: page.draftOf });
    const heldBy = (await pagesHeldByRelease(i.tenantId, i.orgId)).get(page.pageId);
    if (heldBy !== undefined) throw new OpenwopError('conflict', `This page is part of the release “${heldBy}”, which was sent for review or is waiting to go live. Change the release again first.`, 409, { reason: 'in_release', releaseName: heldBy });
  };
  const page = await getPage(i.tenantId, i.orgId, i.pageId);
  if (!page) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: i.pageId });
  await authorize(page);
  const now = await seoStore.get(`${i.tenantId}:${i.orgId}:${i.pageId}`);
  const outcome = (next: string, prior: string | undefined): DraftPageSeoField => (!next ? 'none' : prior && prior !== next && !i.replace ? 'kept' : 'set');
  const result: DraftPageSeoResult = { title: outcome(title, now?.metaTitle), description: outcome(description, now?.metaDescription) };
  if (result.title !== 'set' && result.description !== 'set') return result;
  await putSeo(i.tenantId, i.orgId, i.pageId, i.actor, {
    ...(now ?? {}),
    ...(result.title === 'set' ? { metaTitle: title } : {}),
    ...(result.description === 'set' ? { metaDescription: description } : {}),
  }, { authorize, ...(now ? { ifMatch: pageSeoEtag(now) } : { createOnly: true }) });
  return result;
}

// ─── public surface (unauthed — org→tenant from URL, toggle-gated) ────────────

/** Resolve the org's tenant for the public surface. ADR 0027: Publishing is
 *  always-on, so there is NO per-tenant toggle gate here — the CMS editorial
 *  `published` status is the sole public gate (`getPublishedBySlug` is
 *  published-only; Sharing covers private/draft access). 404 only for an
 *  unknown org. */
async function resolvePublicOrg(orgId: string): Promise<string> {
  const org = await getOrg(orgId);
  if (!org) throw new OpenwopError('not_found', 'Site not found.', 404, { orgId });
  return org.tenantId;
}

export interface PublicPage {
  slug: string;
  title: string;
  sections: Section[];
  publishedVersion?: number;
  updatedAt: string;
  redirectedFrom?: string;
  /** ADR 0236 (D1) — ADDITIVE experiment stamp: present only when a running
   *  experiment assigned this (consented) visitor a variant. The renderer
   *  echoes it onto its analytics beacon events (`experiment: {id, variant}`). */
  experiment?: { experimentId: string; variant: string };
  /** ADR 1279 (BEH-09) — ADDITIVE: the page version whose sections this response
   *  carries — an experiment variant's stored version when one was served, else the
   *  live page's version. The site reports it with heat so a map is drawn on the layout
   *  the visitor saw. Absent when neither is known. */
  layoutVersion?: number;
  /** ADR 0813 — ADDITIVE, posts only: lets the crawler render (prerender) give a
   *  post its `<h1>` and Article semantics, which the SPA adds as post chrome. */
  kind?: 'post';
  publishedAt?: string;
  seo: {
    title: string;
    description: string;
    canonicalUrl: string;
    ogTitle: string;
    ogDescription: string;
    ogImageUrl?: string;
    noindex: boolean;
  };
}

export async function publicPageBySlug(
  orgId: string,
  slug: string,
  baseUrl: string,
  acceptLanguage?: string | null,
  vk?: string | null,
  /** ADR 0860 D3 — the visitor's token subject + region. Absent ⇒ unknown region
   *  and no token (the opt-in default). */
  visitorConsent?: VisitorConsentContext,
): Promise<{ page: PublicPage; locale: string; served: string[] }> {
  const tenantId = await resolvePublicOrg(orgId);
  const hit = await getPublishedBySlug(tenantId, orgId, slug);
  if (!hit) throw new OpenwopError('not_found', 'Page not found.', 404, { slug });

  // ADR 0236 (D1) — visitor-scoped experiment assignment. ONLY when the caller
  // sent a bounded visitor key (`vk` = the analytics beacon sessionKey) AND a
  // RUNNING experiment covers this page AND the visitor's analytics consent
  // passes (the SAME `isAllowed` gate the beacon uses — no key/consent ⇒
  // exactly today's published page, no experiment exposure). A variant with a
  // versionId serves THAT PageVersion's snapshot (title/sections — the
  // restoreVersion read); the null-versionId HOLDOUT serves the published
  // content but is still stamped/tracked.
  let servedPage = hit.page;
  let experimentStamp: { experimentId: string; variant: string } | undefined;
  // ADR 1279 — the stored version a variant served; the published one otherwise.
  let variantVersion: number | undefined;
  const visitorKey = typeof vk === 'string' && vk.length > 0 && vk.length <= MAX.token ? vk : '';
  if (visitorKey) {
    // ADR 0849 D4 — an unreadable consent (or experiment) store never takes a PUBLIC page
    // down: it serves the published page with no experiment exposure, which is exactly
    // what a visitor without analytics consent gets.
    try {
      // RTE-08 — the whole assignment (experiment, consent, arm and snapshot reads)
      // runs under one time limit. A slow store must not hold a PUBLIC page: past
      // the limit the visitor gets the published page with no experiment exposure.
      const resolved = await withinExperimentTimeLimit(async (): Promise<{ page: Page; stamp?: { experimentId: string; variant: string }; version?: number } | null> => {
        const experiment = await findRunningExperiment(tenantId, orgId, hit.page.pageId);
        // RTE-07 — an org on defaults serves the published page: no variant, no stamp.
        if (!experiment || (await servingDefaults(tenantId, orgId)) || !(await visitorAnalyticsAllowed(tenantId, visitorKey, visitorConsent ?? { tokenSubject: undefined, region: null }))) return null;
        const variant = await assignVisitorArm(experiment, visitorKey);
        if (!variant) return null;
        if (variant.versionId === null) return { page: hit.page, stamp: { experimentId: experiment.experimentId, variant: variant.key } };
        const version = await getVersion(tenantId, orgId, hit.page.pageId, variant.versionId);
        if (!version) {
          // Snapshot aged out mid-experiment — degrade to the published page
          // WITHOUT a stamp (never attribute content the visitor didn't see).
          log.warn('experiment_variant_version_missing', { orgId, pageId: hit.page.pageId, experimentId: experiment.experimentId, variant: variant.key });
          return null;
        }
        // The snapshot read mirrors restoreVersion (title + sections; the
        // LIVE slug/status stay). Shared refs resolve like any delivery.
        return {
          page: stripSourceMarkersDeep(await resolveSharedRefs({ ...hit.page, title: version.snapshot.title, sections: version.snapshot.sections })),
          stamp: { experimentId: experiment.experimentId, variant: variant.key },
          version: version.version,
        };
      });
      if (resolved === EXPERIMENT_TIMED_OUT) {
        log.warn('page_experiment_degraded', { orgId, pageId: hit.page.pageId, error: 'timeout', limitMs: experimentTimeLimitMs() });
      } else if (resolved) {
        servedPage = resolved.page;
        experimentStamp = resolved.stamp;
        variantVersion = resolved.version;
      }
    } catch (err) {
      servedPage = hit.page;
      experimentStamp = undefined;
      variantVersion = undefined;
      // grade-code CN2CD-7/13 — a neutral name (the catch also covers the experiment +
      // snapshot reads) and the error CLASS only: a storage message can embed a row key.
      log.warn('page_experiment_degraded', { orgId, pageId: hit.page.pageId, error: err instanceof Error ? err.name : 'unknown' });
    }
  }

  // ADR 0064 — resolve sections for the locale negotiated from Accept-Language
  // (anonymous browsers send it automatically). No authored locales ⇒ base
  // verbatim. The negotiated locale is a response concern (Content-Language).
  const settings = await getContentLanguageSettings(tenantId, orgId);
  const { page: localized, locale, served } = localizePage(servedPage, acceptLanguage, settings);
  const seo = await seoStore.get(`${tenantId}:${orgId}:${hit.page.pageId}`);
  // `served` (ADR 0861 D5) — the locales THIS page serves, withheld ones excluded.
  // The projection carries no `localePublishState`, so hreflang must take it from here.
  const projected = projectPublic(localized as Page, seo, orgId, baseUrl, hit.redirectedFrom, experimentStamp);
  // The live page's OWN version, not `publishedVersion`: a live edit (approval gate
  // off) raises `version` and serves new sections without moving `publishedVersion`
  // or storing a snapshot, so the older number would pin these visits to a layout
  // they did not see. The current number has no stored layout until the next
  // publish, so the heat intake keeps such visits without a version (ADR 1279 D2).
  const layoutVersion = variantVersion ?? (hit.page.status === 'published' ? hit.page.version : undefined);
  return { page: layoutVersion !== undefined ? { ...projected, layoutVersion } : projected, locale, served };
}

/** The locale a public request negotiates for this org, from Accept-Language
 *  alone (settings-based — per-page draft-locale withholding is not consulted).
 *  Used as the crawler-prerender memo KEY (SEO-2): it collapses the unbounded
 *  Accept-Language header space to the org's small authored-locale set, so the
 *  HTML memo keys by `(orgId, slug, negotiated-locale)` without loading the page.
 *  UX_UPGRADE-publishing R2 (PUB2-B1) — this used to `catch { return 'en' }`,
 *  defended by the note that "the render itself still performs the
 *  authoritative negotiation". That mitigation is real and it is exactly what
 *  hid the defect: the render IS correct, so the page the first visitor gets is
 *  right — and is then stored under a key that no longer describes it.
 *
 *  The value is not a per-request answer, it is a shared CACHE KEY. While the
 *  settings read is failing, EVERY visitor's key collapses to `'en'` whatever
 *  their Accept-Language, so the first miss stores a document rendered in the
 *  first visitor's language and every later visitor gets it as a hit. Public,
 *  unauthenticated pages served in the wrong language, silently, for the length
 *  of the TTL.
 *
 *  So a failed read now returns `null` — "cannot determine" — and the caller
 *  declines to cache rather than segmenting on a fabricated key. Availability is
 *  unchanged: the page still renders, correctly, just uncached while degraded.
 *
 *  `null` covers TWO cases that are not the same fact, and this is deliberate:
 *  the settings read failed (genuinely unknown), or there is no such org
 *  (definitively knowable — `resolvePublicOrg` throws `not_found`). They are
 *  merged because the ONLY consumer uses the value as a cache key, and neither
 *  case yields an honest one: an unknown org renders `null` downstream and 404s,
 *  so nothing was ever cached for it either way. If a second consumer appears
 *  that needs to TELL these apart, split them then — do not let this comment
 *  become the reason a caller assumes they are distinguishable. */
export async function negotiatePublicLocale(orgId: string, acceptLanguage?: string | null): Promise<string | null> {
  return (await publicLanguages(orgId, acceptLanguage))?.locale ?? null;
}
/** The same answer with every language of the site, the base one first. */
export async function publicLanguages(orgId: string, acceptLanguage?: string | null): Promise<{ locale: string; all: string[] } | null> {
  try {
    const tenantId = await resolvePublicOrg(orgId);
    const settings = await getContentLanguageSettings(tenantId, orgId);
    const supported = [settings.baseLocale, ...settings.supportedLocales].filter(Boolean);
    return { locale: supported.length > 1 ? negotiateLocale(acceptLanguage, supported, settings.baseLocale) : settings.baseLocale, all: supported };
  } catch (err) {
    log.warn('public_locale_negotiation_failed', { orgId, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** Published pages for an org's public surface (sitemap/feed/blog), excluding
 *  `noindex` pages from indexable outputs (the caller filters per output). Reads
 *  the org's SEO rows in ONE store scan + a map, NOT a get() per page — this is
 *  a public, unauthenticated path that must not fan out N storage reads/request.
 *  `filter` NARROWS the set (e.g. `kind:'post'` for the blog) — it is applied by
 *  `listPages` (the IDOR-safe narrow-never-widen contract). Returns the resolved
 *  tenant so an enriched caller (the blog feed) can resolve author names. */
interface PublishedWithSeo { tenantId: string; rows: Array<{ page: Page; seo: PageSeo | null }> }

// SEO-2 / BLOG-1 — per (orgId, filter-kind) TTL memo over the global page scan +
// SEO scan (documented in publicReadCache.ts: keyed by the site's change number, LRU-bounded,
// TTL=0 disables). Downstream callers filter/sort into NEW arrays and never
// mutate the cached rows, so sharing the reference is safe.
const publishedListCache = new TtlLruCache<PublishedWithSeo>(publicListTtlMs, 500);
/** Stable key over the NARROWING filter fields (bounded values — the route caps
 *  each query param at 120 chars). `status` is always `published` here. The
 *  separator is a NUL (written as the backslash-u escape, never a raw NUL byte
 *  per the source-hygiene gate): it can't occur in any bounded field value, so
 *  it disambiguates a tag containing a space from an adjacent field. */
function listCacheKey(orgId: string, filter?: PageListFilter): string {
  const f = filter ?? {};
  return [orgId, f.kind ?? '', f.tag ?? '', f.category ?? '', f.authorId ?? '', f.q ?? '', f.collection ?? ''].join('\u0000');
}

async function listPublishedWithSeo(orgId: string, filter?: PageListFilter, opts: { includeDocs?: boolean; pages?: Page[] } = {}): Promise<PublishedWithSeo> {
  // ADR 1370 — the site's number is in the key, so a publish is in the next list. An
  // unreadable number means no honest key: read fresh, store nothing.
  // ADR 1366 D4 — `pages` is a site that is not live (a release preview): never stored.
  const seq = opts.pages ? null : await readSiteContentSeq(orgId).catch(() => null);
  const cacheKey = `${listCacheKey(orgId, filter)}${opts.includeDocs ? '\u0000+docs' : ''}\u0000${seq ?? ''}`;
  const cached = seq === null ? undefined : publishedListCache.get(cacheKey);
  if (cached) return cached;
  const tenantId = await resolvePublicOrg(orgId);
  // ADR 0392 — docs-collection pages are public but are NOT marketing pages:
  // they are excluded from the marketing sitemap/RSS (and marketing nav) and
  // enumerated by the docs feature's own nav tree instead. This is the single
  // choke point for sitemap.xml, feed.rss, AND the blog surface (ADR 0391's
  // `filter` narrows further, e.g. kind:'post').
  // ADR 1057 D2 — the SITEMAP alone asks for them back (`includeDocs`), and only
  // for the site org with the docs lane open (`sitemapXml` decides); RSS, the
  // nav and the blog never do.
  const published = (opts.pages ?? (await listLivePages(tenantId, orgId, filter)))
    .filter((p) => opts.includeDocs || p.collection !== 'docs');
  const seoByPage = new Map<string, PageSeo>();
  for (const s of await seoStore.list()) {
    if (s.tenantId === tenantId && s.orgId === orgId) seoByPage.set(s.pageId, s);
  }
  const result: PublishedWithSeo = { tenantId, rows: published.map((page) => ({ page: stripSourceMarkersDeep(page), seo: seoByPage.get(page.pageId) ?? null })) };
  if (seq !== null) publishedListCache.set(cacheKey, result);
  return result;
}

/** Test-only: drop the published-list memo so a freshly-seeded page is visible. */
export function __resetPublicReadCaches(): void {
  publishedListCache.clear();
}

/** Resolve each post's byline principal (its `authorId`, else `createdBy`) to a
 *  display name via the ONE subject-display seam (ADR 0192 D2) — never a second
 *  name store. Keyed by `pageId`; an unresolvable principal degrades inside the
 *  seam to a humanized id, never a raw ref. */
async function resolveAuthorNames(tenantId: string, orgId: string, posts: readonly Page[]): Promise<Map<string, { id: string; name: string }>> {
  const refs = posts.map((p) => userRef(p.authorId ?? p.createdBy));
  const displays = await resolveSubjectDisplays(tenantId, refs);
  // The system site is the host operator's own site and only superadmins
  // author there, but their user records live in their personal tenants, so
  // the tenant-scoped lookup above never finds them. Name the author when
  // they are an allowlisted operator; anyone else keeps no byline.
  const operatorNames = tenantId === SYSTEM_SITE_TENANT && orgId === SYSTEM_SITE_ORG
    ? await resolveOperatorDisplayNames([...new Set(posts.map((p) => p.authorId ?? p.createdBy))])
    : new Map<string, string>();
  const out = new Map<string, { id: string; name: string }>();
  posts.forEach((p, i) => {
    const id = p.authorId ?? p.createdBy;
    // ADR 0593 §C9 (review F5) — NEVER `?? id`. The seam's contract is "absent
    // resolvers degrade to fallbacks — never a raw ref"; a caller-side fallback
    // to the principal silently revokes that on the one surface where it is
    // read by anyone on the internet. If the seam somehow returns nothing, emit
    // no byline at all rather than an identifier.
    // The seam's humanized fallback (an 8-char hash) is fine in an in-app
    // roster but means nothing on a public page, so an unresolved author gets
    // no byline either. It happens whenever the author's user record lives in
    // another tenant: a superadmin publishing on the system site is resolved
    // in `host:site`, where they have no record, and the post read
    // "By 0b39f331".
    const display = displays.get(refs[i]!);
    const name = display && !display.fallback ? display.displayName : (operatorNames.get(id) ?? '');
    out.set(p.pageId, { id, name });
  });
  return out;
}

/** Cap a public list to `MAX.publicListUrls` (bounded response on an unauthed
 *  endpoint), logging when it truncates so the drop isn't silent. */
function capPublic<T>(rows: T[], orgId: string, surface: string): T[] {
  if (rows.length <= MAX.publicListUrls) return rows;
  log.warn('public_list_truncated', { orgId, surface, total: rows.length, cap: MAX.publicListUrls });
  return rows.slice(0, MAX.publicListUrls);
}

/** `siteOrigin` (Campaign Studio PAG-09): the custom domain this sitemap is served
 *  on (`https://<host>`). Every `<loc>` is then the page's address ON that domain, at
 *  the paths the domain serves (`customDomainPageUrl`), and docs pages are left out:
 *  a custom domain has no `/docs/<slug>` door, so listing one would list a 404. */
export async function sitemapXml(orgId: string, baseUrl: string, siteOrigin?: string | null): Promise<string> {
  // ADR 1057 D2 — docs pages are in the sitemap only where they have a crawlable
  // home: the configured site org's `/docs/<slug>` door, and only while the docs
  // lane is open (the door's own predicate, so this never lists a URL it 404s).
  // Any other org's docs have no door here (`publicPageUrl` gives them a JSON read).
  const siteOrg = process.env.OPENWOP_PUBLIC_SITE_ORG_ID?.trim();
  const includeDocs = Boolean(!siteOrigin && siteOrg && siteOrg === orgId && (await publicDocsTenant(orgId)));
  const rows = capPublic(
    (await listPublishedWithSeo(orgId, undefined, { includeDocs })).rows.filter(({ seo }) => !seo?.noindex).sort((a, b) => (a.page.slug < b.page.slug ? -1 : 1)),
    orgId, 'sitemap',
  );
  // ADR 1370 D5 — on the site's own address, one entry for each language of a page.
  const settings = siteOrigin && rows.length > 0 ? await getContentLanguageSettings(rows[0]!.page.tenantId, orgId) : null;
  const addresses = (page: Page): string[] => (siteOrigin
    ? [undefined, ...(settings?.supportedLocales ?? []).filter((l) => l !== settings?.baseLocale && !withheldLocales(page).includes(l))].map((l) => customDomainPageUrl(siteOrigin, page, l))
    : [publicPageUrl(baseUrl, orgId, page)]);
  const urls = rows
    .flatMap(({ page }) => addresses(page).map((loc) => ({ page, loc })))
    .map(({ page, loc }) => `  <url>\n    <loc>${escapeXml(loc)}</loc>\n    <lastmod>${escapeXml(page.updatedAt)}</lastmod>\n  </url>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

/** `/llms.txt` of a customer site: what the site is and its public pages, each with its own
 *  description, for AI tools that read a site by its index. The sitemap's pages (published,
 *  not `noindex`), in the base language. The platform's own file is the docs feature's. */
export async function siteLlmsTxt(orgId: string, siteOrigin: string): Promise<string> {
  const rows = capPublic(
    (await listPublishedWithSeo(orgId)).rows.filter(({ seo }) => !seo?.noindex).sort((a, b) => (a.page.slug < b.page.slug ? -1 : 1)),
    orgId, 'llms',
  );
  const line = (s: string): string => s.replace(/\s+/g, ' ').trim();
  const about = ({ page, seo }: (typeof rows)[number]): string => line(seo?.metaDescription ?? descriptionFrom(page));
  const list = (heading: string, of: typeof rows): string[] => (of.length === 0 ? [] : ['', `## ${heading}`,
    ...of.map((r) => `- [${line(r.page.title).replace(/[[\]]/g, '')}](${customDomainPageUrl(siteOrigin, r.page)}): ${about(r)}`)]);
  const home = rows.find(({ page }) => page.slug === 'home');
  return `${[
    `# ${line((await getOrg(orgId))?.name ?? '') || new URL(siteOrigin).hostname}`,
    ...(home ? ['', `> ${about(home)}`] : []),
    ...list('Pages', rows.filter(({ page }) => page.kind !== 'post')),
    ...list('Blog', rows.filter(({ page }) => page.kind === 'post')),
  ].join('\n')}\n`;
}

/** ADR 1370 D5 — where a non-base language's addresses start (`/pt-br`). */
export const languagePrefix = (locale: string): string => `/${locale.toLowerCase()}`;

/** ADR 1370 D5 — the paths of this site that a visitor can read in `locale` (written
 *  without the language): every live page that does not hold it back, and the blog. */
export async function sitePathsIn(orgId: string, locale: string, site?: Page[]): Promise<Set<string>> {
  const { rows } = await listPublishedWithSeo(orgId, undefined, site ? { pages: site } : {});
  return new Set(['/blog', ...rows.filter(({ page }) => !withheldLocales(page).includes(locale)).map(({ page }) => customDomainPageUrl('', page))]);
}

/** One row of the public-site nav list (ADR 0486; `nav` per ADR 1049). */
export interface PublicNavPage { slug: string; title: string; nav?: Omit<PageSiteNav, 'featured' | 'frame'> }

/** ADR 1062 D2 — the mega menu's featured card: the `siteNav.featured` of the
 *  first published, indexable, non-post page that sets one, HOME FIRST (home is
 *  the usual owner and is not itself a nav row), then by title. `slug` lets the
 *  shell resolve a `#fragment` href against the owning page. */
export interface PublicNavFeatured extends SiteNavFeatured { slug: string }

/** ADR 0486 — the public-site NAV list: published marketing pages (slug + title)
 *  for the public shell's menu, so EVERY published page is reachable from the
 *  home page without a stale hard-coded list. Rides the SAME published-only +
 *  toggle-gated choke as the sitemap (`listPublishedWithSeo` already drops docs
 *  pages). Excludes the `home` page (it is the brand link) and blog posts
 *  (`kind:'post'` — they live under the /blog surface) and `noindex` pages (an
 *  author who kept a page out of the sitemap MUST NOT find it promoted into the
 *  PRIMARY visible menu — the same `!seo?.noindex` exclusion sitemap.xml applies).
 *  Sorted by title; bounded by `capPublic`. Draft/unpublished pages never appear
 *  (no dishonest 404 link).
 *
 *  ADR 1049 — each row also carries the page's `siteNav` placement as `nav`
 *  (group / label / description / order / primary), OMITTED when the page has
 *  none, so a site that never sets it reads byte-identically to ADR 0486. Still
 *  sorted by title here; the shell orders by `nav.order` within each group.
 *
 *  ADR 1062 — the list ships with the featured card, from the SAME read. Each
 *  row's `nav` omits `featured` (it travels once, at the top level), so a site
 *  that never sets it reads byte-identically. */
export async function listPublicNav(orgId: string, site?: Page[]): Promise<{ pages: PublicNavPage[]; featured?: PublicNavFeatured; unframed: string[] }> {
  const { rows } = await listPublishedWithSeo(orgId, undefined, site ? { pages: site } : {});
  const eligible = rows.filter(({ page, seo }) => page.kind !== 'post' && !seo?.noindex);
  const byTitle = (a: (typeof rows)[number], b: (typeof rows)[number]): number => (a.page.title.toLowerCase() < b.page.title.toLowerCase() ? -1 : 1);
  const pages = capPublic(
    eligible.filter(({ page }) => page.slug !== 'home').sort(byTitle),
    orgId, 'nav',
  ).map(({ page }) => {
    const { featured: _featured, frame: _frame, ...nav } = page.siteNav ?? {};
    return { slug: page.slug, title: page.title, ...(Object.keys(nav).length > 0 ? { nav } : {}) };
  });
  const owner = [...eligible].sort((a, b) => (a.page.slug === 'home' ? -1 : b.page.slug === 'home' ? 1 : byTitle(a, b)))
    .find(({ page }) => page.siteNav?.featured);
  const featured = owner?.page.siteNav?.featured;
  // ADR 1362 — pages drawn without the site menu. Read from every published row: a
  // campaign landing page is often kept out of search engines, and so out of `pages`.
  const unframed = rows.filter(({ page }) => page.siteNav?.frame === 'none').map(({ page }) => page.slug);
  return { pages, unframed, ...(owner && featured ? { featured: { slug: owner.page.slug, ...featured } } : {}) };
}

/** ADR 1015 — whether the org has a published, non-post page at `slug` (the
 *  site runtime links the consent banner to the workspace's own privacy page
 *  only when one exists). */
export async function hasPublishedPage(orgId: string, slug: string): Promise<boolean> {
  const { rows } = await listPublishedWithSeo(orgId);
  return rows.some(({ page }) => page.slug === slug && page.kind !== 'post');
}

/**
 * ADR 0824 D4 — what the platform origin's `/robots.txt` tells crawlers.
 *
 * Everything public is open to every crawler, AI crawlers by name included (a
 * crawler that matches a named group ignores `*`, so the named agents share the
 * ONE group rather than getting a looser or stricter copy of it). What is
 * closed is the signed-in app — pages that render nothing but the SPA shell to
 * a crawler and would only dilute the index — and the API, EXCEPT its public
 * read surface and media, which the SPA's public pages fetch while rendering
 * (longest match wins, RFC 9309 §2.2.2). Capability-token pages are NOT listed:
 * they carry `noindex`, which a crawler can only obey if it may fetch them.
 */
export const ROBOTS_NAMED_CRAWLERS = [
  'GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-User', 'Claude-SearchBot',
  'PerplexityBot', 'Perplexity-User', 'Google-Extended', 'Applebot-Extended',
] as const;
/** The versioned API roots (`/v<major>`), DERIVED from the majors this host
 *  serves, so the next major is covered with no edit here (ADR 0642). */
const versionedRoots = (): string[] => [...new Set(protocolVersions().map((v) => `/v${v.split('.')[0]}`))];
export function robotsDisallow(): string[] {
  return [...versionedRoots().map((r) => `${r}/`), '/api/', '/host/', '/chat', '/admin', '/settings', '/builder', '/runs', '/inbox'];
}
export function robotsAllow(): string[] {
  const vendor = ['/host/openwop-app/public', '/host/openwop-app/assets/'];
  return ['/', ...vendor, ...versionedRoots().flatMap((r) => vendor.map((p) => `${r}${p}`))];
}

/** The platform-origin `/robots.txt`. `withSitemap` ⇔ a public site org is
 *  configured (else there is no sitemap to advertise — honest omission).
 *  `withLlms` ⇔ that org's `/llms.txt` door would answer (issue 6236: robots
 *  advertised a door that answered 404 on a site with no docs). */
export function rootRobotsTxt(baseUrl: string, withSitemap: boolean, withLlms: boolean): string {
  const origin = baseUrl.replace(/\/+$/, '');
  const lines = [
    'User-agent: *',
    ...ROBOTS_NAMED_CRAWLERS.map((ua) => `User-agent: ${ua}`),
    ...robotsAllow().map((p) => `Allow: ${p}`),
    ...robotsDisallow().map((p) => `Disallow: ${p}`),
    '',
    ...(withSitemap ? [`Sitemap: ${origin}/sitemap.xml`] : []),
    // R2-D11 — llms.txt has no robots directive; a comment advertises the root door.
    ...(withLlms ? [`# llms.txt: ${origin}/llms.txt`] : []),
  ];
  return `${lines.join('\n')}\n`;
}

export async function robotsTxt(orgId: string, baseUrl: string, siteOrigin?: string | null): Promise<string> {
  // Touch the toggle gate so robots.txt for a publishing-off org 404s too.
  await resolvePublicOrg(orgId);
  // PAG-09 — on a custom domain the robots file is that domain's own: it names the
  // domain's sitemap, never an app URL (a crawler ignores a Sitemap on another host's
  // internal path, and it leaks the platform behind a white-label site). Its llms.txt is
  // the site's own (`siteLlmsTxt`).
  if (siteOrigin) return `User-agent: *\nAllow: /\nSitemap: ${siteOrigin.replace(/\/+$/, '')}/sitemap.xml\n# llms.txt: ${siteOrigin.replace(/\/+$/, '')}/llms.txt\n`;
  // ADR 0824 D4 — the platform site org's robots IS the origin's robots.
  if (process.env.OPENWOP_PUBLIC_SITE_ORG_ID?.trim() === orgId) return rootRobotsTxt(baseUrl, true, await llmsTxtAnswers(orgId));
  const sitemap = `${vendorPublicBase(baseUrl)}/public/${encodeURIComponent(orgId)}/sitemap.xml`;
  // R2-D11 — advertise the docs' llms.txt to the agents that read robots first.
  // A comment line (llms.txt has no robots directive); the real door is the
  // root path the hosting rewrite serves.
  // Issue 6236 — only when that door would answer (docs or a preamble).
  const llms = `${vendorPublicBase(baseUrl)}/public/${encodeURIComponent(orgId)}/llms.txt`;
  const llmsLine = (await llmsTxtAnswers(orgId)) ? `# llms.txt: ${llms}\n` : '';
  return `User-agent: *\nAllow: /\nSitemap: ${sitemap}\n${llmsLine}`;
}

/** The generic published-pages RSS feed (ADR 0012). */
export async function feedRss(orgId: string, baseUrl: string): Promise<string> {
  return buildFeed(orgId, baseUrl, { selfSuffix: '/feed.rss', channelTitle: orgId, channelDescription: 'Published pages', surface: 'feed', enriched: false });
}

/** ADR 0391 (a) — the BLOG-scoped, author-enriched RSS feed: the SAME generator
 *  as `feedRss` narrowed to `kind:'post'`, declaring `xmlns:dc` and emitting
 *  `<dc:creator>` (author display name) + a `<category>` per tag and the primary
 *  category. Content-type `application/rss+xml`; NOT a second RSS path. */
export async function blogFeedXml(orgId: string, baseUrl: string): Promise<string> {
  return buildFeed(orgId, baseUrl, { selfSuffix: '/blog/feed.xml', channelTitle: `${orgId} blog`, channelDescription: 'Published blog posts', surface: 'blog-feed', enriched: true, filter: { kind: 'post' } });
}

interface FeedOptions {
  selfSuffix: string;
  channelTitle: string;
  channelDescription: string;
  surface: string;
  /** Enriched = declare `xmlns:dc` + emit `<dc:creator>`/`<category>` per item. */
  enriched: boolean;
  filter?: PageListFilter;
}

/** The ONE RSS generator (ADR 0012 + 0391): newest-first published items sharing
 *  `capPublic`/`escapeXml`/`pageUrl`/`descriptionFrom`. `enriched` adds the blog
 *  Dublin-Core author + category elements; the non-enriched path is byte-identical
 *  to the original `feedRss` (pinned by publishing-route.test.ts). */
async function buildFeed(orgId: string, baseUrl: string, opts: FeedOptions): Promise<string> {
  const { tenantId, rows: all } = await listPublishedWithSeo(orgId, opts.filter);
  // The enriched (blog) feed orders + dates by the PUBLISH instant so editing a
  // published post doesn't re-float it or reset its <pubDate> (ADR 0391 a).
  // The generic feed stays on `updatedAt` — byte-identical to the original
  // `feedRss` (pinned by publishing-route.test.ts).
  const feedTs = (page: Page): string => (opts.enriched ? page.publishedAt ?? page.updatedAt : page.updatedAt);
  const rows = capPublic(
    all.filter(({ seo }) => !seo?.noindex).sort((a, b) => (feedTs(a.page) < feedTs(b.page) ? 1 : -1)),
    orgId, opts.surface,
  );
  const authors = opts.enriched ? await resolveAuthorNames(tenantId, orgId, rows.map((r) => r.page)) : undefined;
  const items = rows
    .map(({ page, seo }) => {
      const link = publicPageUrl(baseUrl, orgId, page);
      const title = seo?.metaTitle ?? page.title;
      const desc = seo?.metaDescription ?? descriptionFrom(page);
      let extra = '';
      if (opts.enriched) {
        const creator = authors?.get(page.pageId);
        if (creator?.name) extra += `\n      <dc:creator>${escapeXml(creator.name)}</dc:creator>`;
        for (const cat of [page.category, ...(page.tags ?? [])].filter((c): c is string => !!c)) {
          extra += `\n      <category>${escapeXml(cat)}</category>`;
        }
      }
      return `    <item>\n      <title>${escapeXml(title)}</title>\n      <link>${escapeXml(link)}</link>\n      <guid isPermaLink="true">${escapeXml(link)}</guid>\n      <pubDate>${escapeXml(new Date(feedTs(page)).toUTCString())}</pubDate>\n      <description>${escapeXml(desc)}</description>${extra}\n    </item>`;
    })
    .join('\n');
  const self = `${vendorPublicBase(baseUrl)}/public/${encodeURIComponent(orgId)}${opts.selfSuffix}`;
  const rssOpen = opts.enriched
    ? '<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">'
    : '<rss version="2.0">';
  return `<?xml version="1.0" encoding="UTF-8"?>\n${rssOpen}\n  <channel>\n    <title>${escapeXml(opts.channelTitle)}</title>\n    <link>${escapeXml(`${vendorPublicBase(baseUrl)}/public/${encodeURIComponent(orgId)}`)}</link>\n    <description>${escapeXml(opts.channelDescription)}</description>\n    <atom:link xmlns:atom="http://www.w3.org/2005/Atom" href="${escapeXml(self)}" rel="self" type="application/rss+xml" />\n${items}\n  </channel>\n</rss>\n`;
}

// ─── ADR 0391 (a) — the public blog list read ────────────────────────────────

export interface PublicBlogPost {
  pageId: string;
  slug: string;
  title: string;
  authorId: string;
  authorName?: string;
  category?: string;
  tags: string[];
  excerpt: string;
  publishedAt: string;
  /** Whole minutes to read the published body, floored at 1 (see {@link readingMinutesFor}). */
  readingMinutes: number;
  /** The post's OG image token, reused as the index card's cover. Present only
   *  when the author set one — never synthesized. */
  coverImageToken?: string;
}

/** Section-data keys that carry human PROSE. An allowlist (not a deep walk of
 *  every string) so URLs, asset tokens, icon slugs, layout names and entity/type
 *  ids never inflate a reading estimate. Mirrors the text the public
 *  `SectionRenderer` actually draws. */
const PROSE_KEYS = new Set([
  'heading', 'subheading', 'eyebrow', 'text', 'lede', 'blurb', 'caption',
  'title', 'label', 'alt', 'ctaLabel', 'ctaLabel2',
  'body', // ADR 1066 D2 — the hero's second paragraph
]);

/** Stop counting past this many words (~2h of reading). The blog list is an
 *  UNAUTHENTICATED read over up to `MAX.publicListUrls` posts, so per-post work
 *  must be bounded — and a reading estimate is meaningless at that length
 *  anyway. Reaching the cap yields `≥ WORD_CAP/225` minutes, never a wrong
 *  *small* number. */
const READING_WORD_CAP = 30_000;
const READING_WPM = 225;

/** Accumulate prose words in one section-data value (recursing into `columns[]`
 *  etc.), short-circuiting once the budget is spent. Returns the running total. */
function proseWords(value: unknown, acc: number): number {
  if (acc >= READING_WORD_CAP) return acc;
  if (Array.isArray(value)) {
    let n = acc;
    for (const v of value) { n = proseWords(v, n); if (n >= READING_WORD_CAP) break; }
    return n;
  }
  if (value === null || typeof value !== 'object') return acc;
  let n = acc;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string') { if (PROSE_KEYS.has(k)) n += v.trim().split(/\s+/).filter(Boolean).length; }
    else n = proseWords(v, n);
    if (n >= READING_WORD_CAP) break;
  }
  return n;
}

/** Whole minutes to read a page's published body at 225 wpm (the widely used
 *  adult silent-reading rate), floored at 1 so a short post never reads "0 min"
 *  and capped by {@link READING_WORD_CAP} so one enormous page can't make an
 *  unauthenticated list read expensive. Computed from the SAME sections the
 *  public renderer draws, so the estimate can't drift from what a visitor
 *  actually sees. Deterministic — no clock, no random. */
export function readingMinutesFor(page: Pick<Page, 'sections'>): number {
  let words = 0;
  for (const s of page.sections) {
    words = proseWords(s.data, words);
    if (words >= READING_WORD_CAP) break;
  }
  return Math.max(1, Math.round(words / READING_WPM));
}

/** Published blog posts (`kind:'post'`) for an org's public surface, newest-first
 *  by the PUBLISH instant (`publishedAt ?? updatedAt` — legacy rows fall back), so
 *  editing a published post never re-floats it. `filter` narrows by tag / category
 *  / author (the IDOR-safe narrow-never-widen `listPages` contract). A projection
 *  only — NEVER draft section bodies. Excerpt via the shared `descriptionFrom`;
 *  author via the ONE subject-display seam. `capPublic`-bounded. */
/**
 * ADR 0668 D3 (CMSLWF-14) — returns the NEGOTIATED LOCALE alongside the posts.
 *
 * This route localizes `excerpt` and `readingMinutes` per post, and set neither `Vary`
 * nor `Content-Language` — alone among its siblings in `routes.ts`, every one of which
 * sets both. The locale forwarding was added without the headers (see the R2-BLOG-3 note
 * below), so the response varied on a header it never declared.
 *
 * The route cannot honestly echo the REQUEST's `Accept-Language` back as
 * `Content-Language`; it must state the locale actually used. On the `localizable ===
 * false` short-circuit no negotiation runs at all, so the truthful answer there is the
 * org's base locale, computed rather than guessed.
 */
export async function listPublicBlog(orgId: string, filter?: { tag?: string; category?: string; author?: string }, acceptLanguage?: string | null): Promise<{ posts: PublicBlogPost[]; locale: string }> {
  const listFilter: PageListFilter = {
    kind: 'post',
    ...(filter?.tag ? { tag: filter.tag } : {}),
    ...(filter?.category ? { category: filter.category } : {}),
    ...(filter?.author ? { authorId: filter.author } : {}),
  };
  const { tenantId, rows } = await listPublishedWithSeo(orgId, listFilter);
  const postDate = (p: Page): string => p.publishedAt ?? p.updatedAt;
  // Keep the {page, seo} pair — the card cover reuses the post's OG image token,
  // which lives on the SEO row, not the page.
  const paired = capPublic(
    [...rows].sort((a, b) => (postDate(a.page) < postDate(b.page) ? 1 : -1)),
    orgId, 'blog',
  );
  const authors = await resolveAuthorNames(tenantId, orgId, paired.map(({ page }) => page));
  // R2-BLOG-3 — the excerpt (and the reading estimate derived from the same
  // sections) honors Accept-Language through the SAME RFC 0103 negotiation the
  // page view uses, so a localized site's cards match the localized body a
  // click away. Note `title` stays base — `localizePage` never localizes the
  // title field, on the page view either, so cards and pages stay consistent.
  // Projection cost only: the row cache above is locale-independent.
  const settings = await getContentLanguageSettings(tenantId, orgId);
  const localizable = settings.supportedLocales.length > 0;
  let negotiated = settings.baseLocale;
  const posts = paired.map(({ page, seo }) => {
    const author = authors.get(page.pageId);
    // No authored locales (the common case) ⇒ resolution is the identity; skip
    // the per-post section rebuild on this unauthenticated hot path.
    let localized = page;
    if (localizable) {
      const r = localizePage(page, acceptLanguage ?? undefined, settings);
      localized = r.page as Page;
      negotiated = r.locale;
    }
    return {
      pageId: page.pageId,
      slug: page.slug,
      title: page.title,
      authorId: author?.id ?? page.createdBy,
      ...(author?.name ? { authorName: author.name } : {}),
      ...(page.category ? { category: page.category } : {}),
      tags: page.tags ?? [],
      excerpt: descriptionFrom(localized),
      publishedAt: postDate(page),
      readingMinutes: readingMinutesFor(localized),
      ...(seo?.ogImageToken ? { coverImageToken: seo.ogImageToken } : {}),
    };
  });
  return { posts, locale: negotiated };
}

// ─── helpers ─────────────────────────────────────────────────────────────────

function projectPublic(
  page: Page,
  seo: PageSeo | null,
  orgId: string,
  baseUrl: string,
  redirectedFrom?: string,
  experiment?: { experimentId: string; variant: string },
): PublicPage {
  const description = seo?.metaDescription ?? descriptionFrom(page);
  const out: PublicPage = {
    slug: page.slug,
    title: page.title,
    sections: page.sections,
    ...(page.publishedVersion !== undefined ? { publishedVersion: page.publishedVersion } : {}),
    updatedAt: page.updatedAt,
    ...(redirectedFrom ? { redirectedFrom } : {}),
    ...(experiment ? { experiment } : {}),
    ...(page.kind === 'post' ? { kind: 'post' as const, ...(page.publishedAt ? { publishedAt: page.publishedAt } : {}) } : {}),
    seo: {
      title: seo?.metaTitle ?? page.title,
      description,
      canonicalUrl: seo?.canonicalUrl ?? publicPageUrl(baseUrl, orgId, page),
      ogTitle: seo?.ogTitle ?? seo?.metaTitle ?? page.title,
      ogDescription: seo?.ogDescription ?? description,
      noindex: seo?.noindex ?? false,
      ...(seo?.ogImageToken ? { ogImageUrl: `${vendorPublicBase(baseUrl)}/assets/${encodeURIComponent(seo.ogImageToken)}` } : {}),
    },
  };
  return out;
}

/** A description fallback from the first hero/richText section text, bounded. */
function descriptionFrom(page: Page): string {
  for (const s of page.sections) {
    const d = s.data as Record<string, unknown>;
    const text = typeof d.subheading === 'string' ? d.subheading
      : typeof d.text === 'string' ? d.text
        : typeof d.heading === 'string' ? stripHeadingEmphasis(d.heading) : '';
    const trimmed = text.trim();
    if (trimmed.length > 0) return trimmed.slice(0, MAX.metaDescription);
  }
  return page.title;
}

/**
 * ADR 0824 D1 — the URL of a page AS PEOPLE OPEN IT, which is what a canonical
 * link, a sitemap `<loc>` and a feed `<link>` must name.
 *
 * For the operator-configured platform site org (`OPENWOP_PUBLIC_SITE_ORG_ID`,
 * the org the `/` + `/p/:slug` document doors serve) that is the document path:
 * `/` for `home`, `/blog/<slug>` for a post, `/docs/<slug>` for a docs page,
 * `/p/<slug>` otherwise. It used to be the JSON read
 * (`/host/openwop-app/public/<org>/pages/<slug>`) for every org, so the live
 * crawler document declared an `application/json` endpoint as its canonical
 * and the sitemap listed nothing but JSON.
 *
 * Any OTHER org keeps the vendor path: it has no platform-origin document door,
 * so there is no truer URL to name (a bound custom domain is ADR 0391's job).
 */
/** A page's address on its workspace's custom domain: the paths the custom-domain
 *  guard maps back to the page prerender (`middleware/customDomain.ts`
 *  `documentRewrite`): `/` for home, `/pricing`, `/blog/:slug` for a post,
 *  `/p/:slug` for everything else. */
export function customDomainPageUrl(siteOrigin: string, page: { slug: string; kind?: string }, /** ADR 1370 D5: a non-base language */ language?: string): string {
  const origin = `${siteOrigin.replace(/\/+$/, '')}${language ? languagePrefix(language) : ''}`;
  const path = sitePathOfPage(page);
  return language && path === '/' ? origin : `${origin}${path}`;
}

/**
 * ADR 1349 (Campaign Studio PAG-07) — the address a visitor can open for a
 * PUBLISHED page, or null: the workspace's live custom domain when it has one,
 * else the pages host when that is on and the workspace may use it (never an
 * anonymous trial), else null — the app then says to connect a domain. Never the
 * JSON read `publicPageUrl` returns for an ordinary workspace.
 */
export async function publishedPageAddress(tenantId: string, orgId: string, pageId: string): Promise<string | null> {
  const page = await getPage(tenantId, orgId, pageId);
  if (!page || page.status !== 'published') return null;
  const origin = await siteOriginOf(tenantId, orgId);
  return origin ? customDomainPageUrl(origin, page) : null;
}

/** Where the organisation's pages are served to visitors (its live domain, else the
 *  pages host when it may use it), or null when it has no address of its own. */
export async function siteOriginOf(tenantId: string, orgId: string): Promise<string | null> {
  const own = await liveCustomHostOf(tenantId, orgId);
  if (own) return `https://${own}`;
  const origin = pagesHostOrigin(orgId);
  return origin && (await pagesHostTenantFor(orgId)) === tenantId ? origin : null;
}

/**
 * ADR 1362 D3 — the public projection of a page AS IT IS BEING EDITED, for the
 * editor's preview: the same steps as `publicPageBySlug` (shared sections, review
 * markers, locale, SEO), over the caller's unsaved title and sections. Stores
 * nothing. The caller has checked access; a foreign id is the uniform 404.
 */
export async function editedPageProjection(
  tenantId: string, orgId: string, pageId: string,
  edited: { title?: string; sections: unknown; locale?: string }, baseUrl: string,
): Promise<{ page: PublicPage; locale: string; served: string[]; unframed: boolean }> {
  const stored = await getPage(tenantId, orgId, pageId);
  if (!stored) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId });
  // A draft of a live page is previewed at the live page's address, menu place and SEO.
  const live = stored.draftOf ? await getPage(tenantId, orgId, stored.draftOf) : null;
  const at = live ?? stored;
  const settings = await getContentLanguageSettings(tenantId, orgId);
  const sections = asStored(() => validateSections(edited.sections, settings.baseLocale, tenantId)); // a preview shows a long text; the save refuses it
  const page = stripSourceMarkersDeep(await resolveSharedRefs({ ...at, title: edited.title ?? stored.title, sections }));
  const { page: localized, locale, served } = localizePage(page, edited.locale ?? settings.baseLocale, settings);
  const seo = await seoStore.get(`${tenantId}:${orgId}:${at.pageId}`);
  return { page: projectPublic(localized as Page, seo, orgId, baseUrl), locale, served, unframed: at.siteNav?.frame === 'none' };
}

export function publicPageUrl(baseUrl: string, orgId: string, page: { slug: string; kind?: string; collection?: string }): string {
  const siteOrg = process.env.OPENWOP_PUBLIC_SITE_ORG_ID?.trim();
  if (siteOrg && siteOrg === orgId) {
    const origin = baseUrl.replace(/\/+$/, '');
    if (page.slug === 'home' && page.kind !== 'post' && page.collection !== 'docs') return `${origin}/`;
    const slug = encodeURIComponent(page.slug);
    if (page.kind === 'post') return `${origin}/blog/${slug}`;
    if (page.collection === 'docs') return `${origin}/docs/${slug}`;
    return `${origin}/p/${slug}`;
  }
  return `${vendorPublicBase(baseUrl)}/public/${encodeURIComponent(orgId)}/pages/${encodeURIComponent(page.slug)}`;
}

/** A media token is a base64url capability + an intended-public OG image — NOT
 *  cleanString (which would secret-scrub it). Validate charset/length, and that
 *  it resolves to an asset in the caller's tenant (no dangling/foreign refs). */
async function validateOgImageToken(raw: unknown, tenantId: string): Promise<string | undefined> {
  if (raw == null) return undefined;
  const token = String(raw).trim();
  if (token === '') return undefined; // trim BEFORE the empty check — whitespace clears, doesn't 400
  if (token.length > MAX.token || !/^[A-Za-z0-9_-]+$/.test(token)) {
    throw new OpenwopError('validation_error', 'Invalid `ogImageToken`.', 400, { field: 'ogImageToken' });
  }
  const asset = await resolveMediaAsset(token);
  if (!asset || asset.tenantId !== tenantId) {
    throw new OpenwopError('not_found', 'OG image asset not found.', 404, { field: 'ogImageToken' });
  }
  return token;
}

/** Spread-helper: include a key only when its value is defined (exactOptionalPropertyTypes). */
function defined<K extends string, V>(key: K, value: V | undefined): Record<K, V> | Record<string, never> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, V>);
}

// ── CAT-11 (ADR 1169/1170) — subject erasure and access export ──────────────
// A page's SEO settings are published site configuration: erasure
// RE-ATTRIBUTES `updatedBy` to `ERASED_USER_REF` and keeps the row.
const SEO_ACTOR_FIELDS = ['updatedBy'] as const;
const seoIdOf = (s: PageSeo): string => `${s.tenantId}:${s.orgId}:${s.pageId}`;

export async function erasePublishingSeoSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 };
  const rows = (await seoStore.listByPrefix(`${tenantId}:`)).filter((s) => s.tenantId === tenantId);
  return { rowsTouched: await reattributeSubjectActors(seoStore, seoIdOf, rows, SEO_ACTOR_FIELDS, subjectKeyForms(subjectKey).forms, 'publishing:seo') };
}
registerSubjectEraser(erasePublishingSeoSubject);

/** ADR 1170 — the mirror of `erasePublishingSeoSubject`: the pages whose SEO
 *  settings the person last saved (org, page, when). Read only. */
export async function exportPublishingSeoSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const rows = (await seoStore.listByPrefix(`${tenantId}:`)).filter((s) => s.tenantId === tenantId);
  const out = exportRowsNamingSubject(rows, SEO_ACTOR_FIELDS, subjectKeyForms(subjectKey).forms,
    (s) => ({ orgId: s.orgId, pageId: s.pageId, updatedBy: s.updatedBy, updatedAt: s.updatedAt }));
  return out.length ? { pageSeo: out } : {};
}
registerSubjectExporter(exportPublishingSeoSubject, { mirrors: ['erasePublishingSeoSubject'] });

/** ADR 1227 P5 (PRV-7) — the publishing business export: the SEO settings of each
 *  page. Keys begin with the tenant id and tenant ids can contain colons, so each
 *  row's tenant is re-checked. Read only. */
export async function exportPublishingData(tenantId: string): Promise<{ seo: PageSeo[] }> {
  if (!tenantId) return { seo: [] };
  return { seo: (await seoStore.listByPrefix(`${tenantId}:`)).filter((s) => s.tenantId === tenantId) };
}
