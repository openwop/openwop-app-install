/**
 * CMS routes (ADR 0009) — host-extension, best-effort. Org-scoped under
 * /v1/host/openwop-app/cms/orgs/:orgId, gated by the shared `requireOrgScope` (ADR
 * 0027: CMS is always-on, so no toggle gate — the org-scoped RBAC remains):
 *   read (list/get/versions/by-slug)        → workspace:read
 *   content edits (create/patch/delete) + submit → workspace:write
 *   editorial approve/reject/publish/archive/restore → host:members:manage
 * Tenant+org IDOR-guarded throughout.
 *
 * @see docs/adr/0009-cms-page-builder.md
 */

import { listPageTemplates, PAGE_TEMPLATE_GOALS, PAGE_TEMPLATE_INDUSTRIES, type PageTemplateGoal, type PageTemplateIndustry } from './pageTemplates.js';
import type { Request, Response, NextFunction } from 'express';
import { OpenwopError } from '../../types.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { requireFeatureEnabled, requireString, optionalString } from '../featureRoute.js';
import { cmsDeciderOf, denyIfTranslator, holdsCmsScope, requireCmsScope, requireLiveTier } from './cmsScope.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { readDesignPolicy, saveDesignPolicy } from '../../host/designPolicy.js';
import { pageChecksAfterSubmit } from '../../host/pageCheckPort.js';
import { rejectPendingApprovalForPage, findPendingContentApprovalForPage, findLatestContentApprovalForPage } from '../../host/approvalService.js';
import { claimApproval, rejectApproval } from '../../host/approvalDecision.js';
import { isSuperadmin } from '../../host/superadmin.js';
import { planExemptScopeOfRequest, planExemptStampOf } from '../../host/operatorPlanExemption.js';
import { askersOfWaiting } from './pageExperimentsService.js';
import { blockingLiveEditPages, isApprovalGateOn, liveEditRefusal, queueContentApproval, refuseLiveEdit, selfApprovalBlocked } from './contentApproval.js';
import { personSaveRules, refusePublishedEditUnderGate } from './pageSave.js';
import { LOCALE_RE, servedLocalizationTags } from '../../host/i18n/index.js';
import { autoTranslateMissingOverlays, translateSectionData } from './translate.js';
import { REWRITE_ACTIONS, REWRITE_INSTRUCTION_MAX, rewriteSectionData, type RewriteAction } from './rewrite.js';
import { ManagedProviderError } from '../../providers/managedProvider.js';
import {
  withheldLocales,
  isLiveTierPage,
  clearScheduledPublish,
  clearScheduledUnpublish,
  createPage,
  createSharedSection,
  deletePage,
  deliverableSectionsForPage,
  deleteSharedSection,
  getContentLanguageSettings,
  getStoredContentLanguageSettings,
  pageTranslationStatus,
  getLocaleGrant,
  getPage,
  getPublishedBySlug,
  getSharedSection,
  listLocaleGrants,
  listPages,
  listPagesUsingSharedSection,
  listSharedSections,
  localizePage,
  listVersions,
  listVersionSummaries,
  getVersion,
  putLocaleGrant,
  agentRunChangesOf, restoreVersion, rollbackLiveVersion, openLiveDraft, publishLiveDraft, keepLiveDraft,
  setLocalePublishState,
  setScheduledPublish,
  assertLanguagesReady,
  blockersToday,
  setScheduledUnpublish,
  transitionPage,
  updateContentLanguageSettings,
  updatePage,
  updateSharedSection,
  PAGE_STATUSES,
  expectedStatusOf,
  SECTION_TYPES,
  type PageStatus,
  type SectionType,
  type WorkflowAction,
} from './cmsService.js';
import { getRosterEntry } from '../../host/rosterService.js';

/** ADR 0813 — `authorId: "me"` sets the post byline to the CALLER's principal.
 *  The editor cannot know the backend user id (an OIDC bind may rekey it), so
 *  the server resolves the alias; any other value passes through unchanged. */
function resolveAuthorAlias(raw: unknown, callerUserId: string): unknown {
  return raw === 'me' ? callerUserId : raw;
}

/** Issue 5937 — a PATCH names only fields the route edits, and at least one of them.
 *  An unknown field used to be dropped while the row was still written (a new version,
 *  `updatedAt` and `updatedBy`), so a typo read as a successful, empty edit. */
/** What `PATCH /pages/:pageId` edits (`expectedVersion` and `expectedStatus` are preconditions, not edits). */
const PAGE_PATCH_FIELDS = ['title', 'slug', 'sections', 'tags', 'kind', 'authorId', 'category', 'docsNav', 'siteNav'] as const;

function assertPatchFields(body: Record<string, unknown>, editable: readonly string[], meta: readonly string[] = []): void {
  for (const k of Object.keys(body)) {
    if (!editable.includes(k) && !meta.includes(k)) {
      throw new OpenwopError('validation_error', `Unknown field \`${k}\`. Editable fields: ${editable.join(', ')}.`, 400, { field: k, allowed: [...editable, ...meta] });
    }
  }
  if (!editable.some((k) => body[k] !== undefined)) {
    throw new OpenwopError('validation_error', `Nothing to change: send at least one of ${editable.join(', ')}.`, 400, { allowed: [...editable] });
  }
}

/** A string field the route would otherwise drop when it is not a string. */
function assertStringFields(body: Record<string, unknown>, fields: readonly string[]): void {
  for (const k of fields) {
    if (body[k] !== undefined && typeof body[k] !== 'string') {
      throw new OpenwopError('validation_error', `\`${k}\` must be a string.`, 400, { field: k });
    }
  }
}

export function registerCmsRoutes(deps: RouteDeps): void {
  const { app } = deps;
  // chat-first-port C1 — the shared decision core needs the storage/hostSuite pair.
  const decisionDeps = { storage: deps.storage, hostSuite: deps.hostSuite };
  const BASE = '/host/openwop-app/cms/orgs/:orgId';

  // ── Reads ──
  // `?q=&tag=&status=` only NARROW the tenant+org-scoped set (ADR 0206 B3).
  // Campaign Studio PAG-06 — ready page templates, filtered by goal and industry.
  // Static content, the same for every org; scoped like the page list because it is
  // part of the editor. An unknown filter value is refused, never read as "all".
  app.get(`${BASE}/page-templates`, async (req, res, next) => {
    try {
      await requireCmsScope(req, 'workspace:read');
      const goal = optionalString(req.query.goal);
      if (goal !== undefined && !(PAGE_TEMPLATE_GOALS as readonly string[]).includes(goal)) {
        throw new OpenwopError('validation_error', `goal must be one of: ${PAGE_TEMPLATE_GOALS.join(', ')}`, 400, { field: 'goal' });
      }
      const industry = optionalString(req.query.industry);
      if (industry !== undefined && !(PAGE_TEMPLATE_INDUSTRIES as readonly string[]).includes(industry)) {
        throw new OpenwopError('validation_error', `industry must be one of: ${PAGE_TEMPLATE_INDUSTRIES.join(', ')}`, 400, { field: 'industry' });
      }
      res.json({
        goals: PAGE_TEMPLATE_GOALS, industries: PAGE_TEMPLATE_INDUSTRIES,
        templates: listPageTemplates({ ...(goal ? { goal: goal as PageTemplateGoal } : {}), ...(industry ? { industry: industry as PageTemplateIndustry } : {}) }),
      });
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/pages`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req,'workspace:read');
      const status = optionalString(req.query.status);
      if (status !== undefined && !PAGE_STATUSES.includes(status as PageStatus)) {
        throw new OpenwopError('validation_error', `status must be one of: ${PAGE_STATUSES.join(', ')}`, 400, { status });
      }
      const kind = optionalString(req.query.kind);
      if (kind !== undefined && kind !== 'page' && kind !== 'post') {
        throw new OpenwopError('validation_error', "kind must be 'page' or 'post'.", 400, { kind });
      }
      const collection = optionalString(req.query.collection);
      if (collection !== undefined && collection !== 'docs' && collection !== 'site') {
        throw new OpenwopError('validation_error', "collection must be 'docs' or 'site'", 400, { collection });
      }
      const filter = {
        ...(optionalString(req.query.q) ? { q: String(req.query.q) } : {}),
        ...(optionalString(req.query.tag) ? { tag: String(req.query.tag) } : {}),
        ...(status ? { status: status as PageStatus } : {}),
        ...(kind ? { kind: kind as 'page' | 'post' } : {}),
        ...(optionalString(req.query.category) ? { category: String(req.query.category) } : {}),
        ...(optionalString(req.query.author) ? { authorId: String(req.query.author) } : {}),
        ...(collection ? { collection: collection as 'docs' | 'site' } : {}),
      };
      res.json({ pages: await listPages(tenantId, orgId, filter) });
    } catch (err) {
      next(err);
    }
  });

  // by-slug MUST precede /pages/:pageId (else 'by-slug' is captured as :pageId).
  app.get(`${BASE}/pages/by-slug/:slug`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req,'workspace:read');
      const hit = await getPublishedBySlug(tenantId, orgId, req.params.slug);
      if (!hit) throw new OpenwopError('not_found', 'No published page at that slug.', 404, { slug: req.params.slug });
      // ADR 0064 — resolve sections for the locale negotiated from Accept-Language
      // (published-only is already enforced upstream). When the org has authored
      // no locales this returns base `data` verbatim (byte-identical). The
      // negotiated locale is a RESPONSE concern only — set on Content-Language,
      // never written to any log/event (RFC 0103 §F).
      const settings = await getContentLanguageSettings(tenantId, orgId);
      const { page, locale } = localizePage(hit.page, req.headers['accept-language'], settings);
      res.setHeader('Content-Language', locale);
      res.vary('Accept-Language, Accept-Encoding');
      // Cookie-authed, org-scoped, delivery-SHAPED — the one read a shared cache
      // could plausibly mis-cache because it looks public. Freshness matters in
      // the editor; nothing here benefits from caching (Phase-A review A5).
      res.setHeader('Cache-Control', 'private, no-store');
      res.json({ ...hit, page });
    } catch (err) {
      next(err);
    }
  });

  app.get(`${BASE}/pages/:pageId/versions`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req,'workspace:read');
      // UXG-1112-14 — `?summary=1` leaves the sections out (a snapshot is up to
      // ~975 kB). Full stays the default so an SPA from before this deploy still works.
      res.json({ versions: req.query.summary === '1'
        ? await listVersionSummaries(tenantId, orgId, req.params.pageId)
        : await listVersions(tenantId, orgId, req.params.pageId) });
    } catch (err) {
      next(err);
    }
  });

  app.get(`${BASE}/pages/:pageId/versions/:versionId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req,'workspace:read');
      const v = await getVersion(tenantId, orgId, req.params.pageId, req.params.versionId);
      if (!v || v.promotionBaseline) throw new OpenwopError('not_found', 'Version not found.', 404, { versionId: req.params.versionId });
      res.json(v);
    } catch (err) {
      next(err);
    }
  });

  // ADR 1368 D5 — what undoing one run's work would change. It writes nothing: the editor
  // puts the chosen fields back and saves the page like any other edit.
  app.get(`${BASE}/pages/:pageId/agent-runs/:runId/changes`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req,'workspace:read');
      const found = await agentRunChangesOf(tenantId, orgId, req.params.pageId, req.params.runId);
      if (!found) throw new OpenwopError('not_found', 'Nothing was kept from before this run.', 404, {});
      const agent = found.agentId ? await getRosterEntry(tenantId, found.agentId) : null;
      res.json({ at: found.at, changes: found.changes, ...(agent ? { agentName: agent.persona } : {}) });
    } catch (err) {
      next(err);
    }
  });

  app.get(`${BASE}/pages/:pageId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req,'workspace:read');
      const page = await getPage(tenantId, orgId, req.params.pageId);
      if (!page) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      res.json(page);
    } catch (err) {
      next(err);
    }
  });

  // ADR 0861 D6 (CMSL2WF-6) — translation status: which overlays are missing,
  // current, OUTDATED (the base text they translate changed since) or unknown
  // (legacy, never stamped). Read tier, like the page itself; verdicts only.
  app.get(`${BASE}/pages/:pageId/translation-status`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req, 'workspace:read');
      const page = await getPage(tenantId, orgId, req.params.pageId);
      if (!page) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      const settings = await getContentLanguageSettings(tenantId, orgId);
      res.json({ locales: settings.supportedLocales, ...(await pageTranslationStatus(page, settings.supportedLocales)) });
    } catch (err) {
      next(err);
    }
  });

  // ADR 0861 D6 — "still accurate": re-stamp one overlay's source without changing
  // it. A page write like any other (bumps `version`, so an approval pin sees it),
  // decided on the CAS row with the PATCH lane's authority spelled out: the live
  // tier off-draft, the gate refusal on a live page, and a translator's grant.
  app.post(`${BASE}/pages/:pageId/sections/:sectionId/locales/:locale/confirm-source`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, 'cms-localization', 'Content localization');
      const { user, orgId, tenantId } = await requireCmsScope(req, 'workspace:write');
      const { sectionId, locale } = req.params;
      let adminProbe: Promise<boolean> | null = null;
      const isAdmin = (): Promise<boolean> => (adminProbe ??= holdsCmsScope(req, 'host:content:publish'));
      const grant = await getLocaleGrant(tenantId, orgId, user.userId);
      if (grant && !grant.locales.includes(locale)) {
        throw new OpenwopError('forbidden_scope', `Your translator grant does not cover \`${locale}\`.`, 403, { grantedLocales: grant.locales });
      }
      const page = await getPage(tenantId, orgId, req.params.pageId);
      if (!page) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      const section = page.sections.find((s) => s.sectionId === sectionId);
      if (!section?.localizations?.[locale]) {
        throw new OpenwopError('not_found', 'That section has no translation in this locale.', 404, { sectionId, locale });
      }
      // grade-ux CMSL2UX-1 — the pin is the version the EDITOR holds, not the one this
      // route just read. Pinning to the fresh read let a confirm land on top of a save
      // the editor never saw; the SPA then adopted the new version over its stale copy
      // and its next autosave silently overwrote the other editor's save.
      const rawExpected = (req.body as { expectedVersion?: unknown } | undefined)?.expectedVersion;
      if (rawExpected !== undefined && (typeof rawExpected !== 'number' || !Number.isInteger(rawExpected))) {
        throw new OpenwopError('validation_error', '`expectedVersion` must be an integer page version.', 400, { expectedVersion: rawExpected });
      }
      const settings = await getContentLanguageSettings(tenantId, orgId);
      const updated = await updatePage(tenantId, orgId, page.pageId, { sections: page.sections, baseLocale: settings.baseLocale }, user.userId, {
        expectedVersion: typeof rawExpected === 'number' ? rawExpected : page.version,
        confirmSource: { sectionId, locale },
        keepSchedule: () => isAdmin(),
        authorize: async (current) => {
          if (current.status !== 'draft' && !(await isAdmin())) await requireLiveTier(req);
          await refusePublishedEditUnderGate(tenantId, orgId, current, planExemptScopeOfRequest(req, tenantId));
        },
      });
      if (!updated) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // ── Content edits (workspace:write) ──
  app.post(`${BASE}/pages`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req,'workspace:write');
      await denyIfTranslator(tenantId, orgId, user.userId); // ADR 0205 D1
      const body = (req.body ?? {}) as { title?: unknown; slug?: unknown; sections?: unknown; tags?: unknown; kind?: unknown; authorId?: unknown; category?: unknown; collection?: unknown; docsNav?: unknown; siteNav?: unknown };
      const settings = await getContentLanguageSettings(tenantId, orgId);
      const page = await createPage({
        tenantId,
        orgId,
        title: requireString(body.title, 'title'),
        ...(optionalString(body.slug) ? { slug: String(body.slug) } : {}),
        sections: body.sections,
        ...(body.tags !== undefined ? { tags: body.tags } : {}),
        ...(body.kind !== undefined ? { kind: body.kind } : {}),
        ...(body.authorId !== undefined ? { authorId: resolveAuthorAlias(body.authorId, user.userId) } : {}),
        ...(body.category !== undefined ? { category: body.category } : {}),
        // ADR 0392 — a docs page is authored in the docs collection.
        ...(body.collection === 'docs' ? { collection: 'docs' as const } : {}),
        ...(body.collection === 'docs' && optionalString(body.docsNav) ? { docsNav: String(body.docsNav) } : {}),
        // ADR 1049 — public-site nav placement (validated by the service).
        ...(body.siteNav !== undefined ? { siteNav: body.siteNav } : {}),
        createdBy: user.userId,
        baseLocale: settings.baseLocale,
        mayDesign: () => holdsCmsScope(req, 'host:content:design'), // ADR 1365 D5
      });
      res.status(201).json(page);
    } catch (err) {
      next(err);
    }
  });

  app.patch(`${BASE}/pages/:pageId`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req,'workspace:write');
      // Editorial gate (code-review #1): editors may only edit DRAFTS. Editing a
      // page that is live/under-review/archived changes content outside the
      // review flow, so it requires the admin tier — editors must `unpublish`
      // (→ draft) first. Re-authorize for the admin scope when not a draft.
      //
      // ADR 0836 D2 — every status-dependent decision below (this tier, the
      // gate refusal, the translator diff) runs inside `personSaveRules` (`pageSave.ts`), on the row
      // `updatePage` compares-and-swaps. It used to run on a read here, and a
      // publish landing before `updatePage`'s own read let an editor edit live
      // content: `transitionPage` does not bump `version`, so no pin saw it.
      // UX_UPGRADE-content R2 (CMS2-B1) — the THIRD path to live content, and
      // the only one that was not gated. `publish` (:387) and `schedule` (:411)
      // both 409 when `cms-approval-gate` is ON; PATCH did not, and it edits a
      // PUBLISHED page's body in place: `updatePage` re-fires the `published`
      // lifecycle and `snapshotPage` never runs (it fires only on submit and on
      // transitions INTO published). So an admin could rewrite live copy and
      // outbound CTA URLs with the Approvals inbox empty and version history
      // showing no "before" — under a toggle whose whole promise to the org is
      // that publishing is gated on human review.
      //
      // The remedy is `unpublish` → edit → `submit`, which is what "gated"
      // means: the page comes down while it is being changed, rather than
      // changing underneath its readers. `in_review` stays editable at admin
      // tier (that is how a reviewer's requested change gets made) and is made
      // safe instead by the version pin on the approval — see CMS2-M1.
      // …EXCEPT on the reserved system-site org, which has no members, no
      // approvers, and no route to one. Gating it made the public marketing
      // site UNRECOVERABLE: the prescribed remedy takes `/` and every docs page
      // offline, and the resubmit then dead-ends because `decideContentPublish`
      // demands `host:members:manage` IN THE PAGE'S ORG — authority a superadmin
      // does not hold in a reserved org nobody is a member of. Boot cannot heal
      // it either: `systemSite.ts` only re-publishes while `updatedBy` is still
      // the system actor, which the operator's own edit had already replaced.
      // An ORG-review gate is structurally inapplicable where there is no org to
      // review within; host-level authority is the control here.
      // ADR 0672 D7 — this used to hand-write BOTH halves of the owner: the system-site
      // exemption below (`liveEditGateActive`'s body, verbatim) and the gate read. ADR 0593
      // §C1 created that owner precisely because the rule had shipped as three hand-written
      // copies, two of them half-right — and this was the fourth, in the one file the §C9
      // sweep did not visit. Equivalent today; it would drift the moment the owner gains a
      // dimension.
      //
      // The `published`-only STATE arm is deliberately NOT `isGatedLiveEditState` here, and
      // the reasoning is at `:196-199`: this lane bumps `page.version`, so an `in_review`
      // page is caught by the approval's version pin rather than by this refusal.
      const body = (req.body ?? {}) as { title?: unknown; slug?: unknown; sections?: unknown; tags?: unknown; kind?: unknown; authorId?: unknown; category?: unknown; siteNav?: unknown; expectedVersion?: unknown; expectedStatus?: unknown };
      assertPatchFields(body, PAGE_PATCH_FIELDS, ['expectedVersion', 'expectedStatus']);
      assertStringFields(body, ['title', 'slug', 'docsNav']);
      // ADR 0592 §1 (CMSL-1) — optional optimistic-concurrency pin. When sent
      // it must be a number; the mismatch 409 itself is thrown by `updatePage`
      // (the service read is the authoritative one).
      let expectedVersion: number | undefined;
      if (body.expectedVersion !== undefined) {
        if (typeof body.expectedVersion !== 'number' || !Number.isInteger(body.expectedVersion)) {
          throw new OpenwopError('validation_error', '`expectedVersion` must be an integer page version.', 400, { expectedVersion: body.expectedVersion });
        }
        expectedVersion = body.expectedVersion;
      }
      const expectedStatus = expectedStatusOf(body.expectedStatus);
      const settings = await getContentLanguageSettings(tenantId, orgId);
      // ADR 0205 D1 — a translator grant NARROWS this member's write to the
      // granted locales' overlays: page chrome, structure, base data, and
      // foreign locales are immutable (server-side diff, fail-closed).
      const grant = await getLocaleGrant(tenantId, orgId, user.userId);
      if (grant) {
        if (body.title !== undefined || body.slug !== undefined || body.tags !== undefined || body.kind !== undefined || body.authorId !== undefined || body.category !== undefined || (body as { docsNav?: unknown }).docsNav !== undefined || body.siteNav !== undefined) {
          throw new OpenwopError('forbidden_scope', 'Your translator grant covers locale overlays only — title/slug/tags are immutable.', 403, { grantedLocales: grant.locales });
        }
      }
      const patch: { title?: string; slug?: string; sections?: unknown; tags?: unknown; baseLocale?: string; kind?: unknown; authorId?: unknown; category?: unknown; docsNav?: string; siteNav?: unknown } = { baseLocale: settings.baseLocale };
      if (typeof body.title === 'string') patch.title = body.title;
      if (typeof body.slug === 'string') patch.slug = body.slug;
      if (body.sections !== undefined) patch.sections = body.sections;
      if (body.tags !== undefined) patch.tags = body.tags;
      if (body.kind !== undefined) patch.kind = body.kind;
      if (body.authorId !== undefined) patch.authorId = resolveAuthorAlias(body.authorId, user.userId);
      if (body.category !== undefined) patch.category = body.category;
      if (typeof (body as { docsNav?: unknown }).docsNav === 'string') patch.docsNav = String((body as { docsNav?: unknown }).docsNav);
      // ADR 1049 — `null` clears; the service validates (400 on a bad group/order).
      if (body.siteNav !== undefined) patch.siteNav = body.siteNav;
      // ADR 0836 D3 — an admin's edit keeps (re-pins) a pending scheduled
      // publish; anyone else's cancels it, visibly, in this same write.
      const updated = await updatePage(tenantId, orgId, req.params.pageId, patch, user.userId, {
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        expectedStatus,
        ...personSaveRules(req, { tenantId, orgId }, grant, body.sections, settings.baseLocale),
      });
      if (!updated) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  app.delete(`${BASE}/pages/:pageId`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req,'workspace:write');
      await denyIfTranslator(tenantId, orgId, user.userId); // ADR 0205 D1
      // ADR 0748 correction (2026-09-27) — deleting a page that is not a draft
      // takes live (or under-review / archived) content down, which is at least an
      // unpublish: admin tier, exactly as PATCH re-authorizes a non-draft edit and
      // as the protocol `deleteContentPage` does. It used to be `workspace:write`
      // for ANY status — an editor could delete what they could not unpublish.
      // No approval-gate 409: removal is the fail-safe direction (unpublish,
      // archive and schedule-unpublish are ungated too). Decided on the row being
      // deleted (`deletePage`'s own read).
      const ok = await deletePage(tenantId, orgId, req.params.pageId, {
        actor: user.userId,
        expectedStatus: expectedStatusOf(req.query.expectedStatus),
        authorize: async (page) => {
          if (page.status !== 'draft') await requireCmsScope(req, 'host:content:publish');
        },
      });
      if (!ok) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  // ── Editorial workflow (Phase 2) ──
  // submit is an editor action; approve/reject/publish/archive are the
  // admin/owner tier (host:members:manage). The service validates the legal
  // status transition (409 otherwise).
  // chat-first-port C1 — `submit` ALWAYS queues a shared content-publish approval
  // (regardless of the toggle); `approve`/`reject` resolve THAT row through the
  // shared decision core. The `cms-approval-gate` toggle now gates only the direct
  // `publish` bypass (ON ⇒ publish must go through the review).
  // ADR 0593 (CMSA-D1) — ONE gate predicate, shared with the sweep, the
  // experiment promote lane and the shared-section gate below. This used to be a
  // local copy; four independent read sites is how `CMSA-4` drifted.
  const approvalGateOn = isApprovalGateOn;
  // ADR 0205 D1 — the translator narrowing must cover EVERY base-content write
  // a `workspace:write` member can reach, or the grant is decorative: page
  // create/delete and the shared-section writes are 403 for a grant-holder
  // (review finding — PATCH-only narrowing left create/delete/shared as
  // arbitrary-base-content side doors). `denyIfTranslator` (cmsScope.ts) is that check.

  // `cms-localization` toggle check as a boolean (the submit path must not 404
  // like `requireFeatureEnabled` — auto-translate is a conditional side-effect,
  // not a gated surface).
  const localizationOn = async (tenantId: string): Promise<boolean> => {
    const a = await resolveOne('cms-localization', { tenantId });
    return !!a?.enabled;
  };
  app.post(`${BASE}/pages/:pageId/submit`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'workspace:write');
      // ADR 0205 D1 — translators cannot transition status (the grant is
      // overlay-only). Reviewed conservatively: submit included.
      if (await getLocaleGrant(tenantId, orgId, user.userId)) {
        throw new OpenwopError('forbidden_scope', 'Your translator grant covers locale overlays only — an editor submits the page.', 403, {});
      }
      let updated = await transitionPage(tenantId, orgId, req.params.pageId, 'submit', user.userId);
      if (!updated) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      const causedBy = await askersOfWaiting(updated, true); // read before a translation below gives the page a new version
      // ADR 0064 amendment — honor `autoTranslateOnPublish` at SUBMIT time (so
      // the approval gate reviews AI output BEFORE publish), missing-only,
      // best-effort (a provider failure never fails the submit), capped. Runs
      // only when the tenant's `cms-localization` toggle is ON — the flag can
      // outlive the toggle; toggle OFF stays byte-identical.
      let autoTranslated: Record<string, number> | undefined;
      let autoTranslateDegraded: { capped?: boolean; errored?: boolean; timedOut?: boolean; invalid?: number; conflict?: boolean } | undefined;
      if (await localizationOn(tenantId)) {
        const settings = await getContentLanguageSettings(tenantId, orgId);
        if (settings.autoTranslateOnPublish && settings.supportedLocales.length > 0) {
          // Best-effort END TO END (code-review HIGH-1): the sweep is already
          // failure-tolerant, but the merge-save can throw too (e.g. a page
          // carrying a pre-existing overlay keyed at a since-changed base
          // locale fails validateLocalizations). Translation must NEVER fail a
          // submit that already transitioned — so the whole block degrades to
          // an untranslated submit, and `autoTranslated` is only reported for
          // overlays that actually persisted.
          try {
            const sweep = await autoTranslateMissingOverlays(tenantId, updated.sections, settings.supportedLocales);
            if (sweep.capped || sweep.errored || sweep.timedOut || sweep.invalid > 0) {
              autoTranslateDegraded = {
                ...(sweep.capped ? { capped: true } : {}),
                ...(sweep.errored ? { errored: true } : {}),
                ...(sweep.timedOut ? { timedOut: true } : {}),
                ...(sweep.invalid > 0 ? { invalid: sweep.invalid } : {}),
              };
            }
            if (sweep.overlays.size > 0) {
              // ADR 0592 §1 (CMSL-1) — this merge is the feature's OWN machine
              // writer racing human editors, so it is VERSION-CHECKED like any
              // editor save, with ONE bounded re-read-and-re-merge on conflict.
              // The merge is missing-only against the sections it writes ONTO:
              // an overlay a human wrote inside the window wins over the AI
              // draft (the sweep's own missing-only rule, re-applied at merge
              // time), and a draft for a section that vanished is dropped.
              // Persistence rides the EXISTING validated write path
              // (updatePage → validateSections → validateLocalizations).
              type Sections = NonNullable<typeof updated>['sections'];
              // ADR 0861 D3 (review M1) — the base each draft was translated FROM. A
              // re-merge onto a fresh read drops the drafts of a section whose base
              // moved in the window: the missing-only rule extended to its source,
              // so translation status never stamps an old-base translation current.
              const translatedFrom = new Map(updated.sections.map((s) => [s.sectionId, JSON.stringify(s.data)] as const));
              const submittedCycle = updated.reviewCycle;
              const applyMerge = (sections: Sections): { merged: Sections; applied: Record<string, number> } => {
                const applied: Record<string, number> = {};
                const draftedAt = new Date().toISOString();
                const merged = sections.map((s) => {
                  const drafted = sweep.overlays.get(s.sectionId);
                  if (!drafted) return s;
                  if (translatedFrom.get(s.sectionId) !== JSON.stringify(s.data)) return s;
                  const loc = { ...(s.localizations ?? {}) };
                  const ai = { ...(s.aiDrafted ?? {}) };
                  let changed = false;
                  for (const [locale, overlay] of Object.entries(drafted)) {
                    if (loc[locale]) continue; // human overlay landed in the window — it wins
                    loc[locale] = overlay;
                    // ADR 0592 §3 — durable machine-origin stamp at the writer.
                    ai[locale] = draftedAt;
                    applied[locale] = (applied[locale] ?? 0) + 1;
                    changed = true;
                  }
                  return changed ? { ...s, localizations: loc, aiDrafted: ai } : s;
                });
                return { merged, applied };
              };
              let base = updated;
              for (let attempt = 0; attempt < 2; attempt += 1) {
                const { merged, applied } = applyMerge(base.sections);
                if (Object.keys(applied).length === 0) break; // everything drafted already exists — nothing to persist
                try {
                  // ADR 0836 D3 — keepSchedule: this merge only ADDS missing locale
                  // overlays under the org's own auto-translate policy (stamped
                  // `aiDrafted`); the base content the schedule was set against is
                  // unchanged, so it re-pins rather than cancelling an admin's launch.
                  const saved = await updatePage(tenantId, orgId, updated.pageId, { sections: merged, baseLocale: settings.baseLocale }, user.userId, {
                    expectedVersion: base.version,
                    keepSchedule: true,
                    // ADR 0861 D3 (CMSL2WF-3) — the drafts land only on the review they
                    // belong to. The sweep runs with the page `in_review` and no approval
                    // row yet; an approve in that window (lazy backfill) publishes without
                    // bumping `version`, so the version pin alone let N+1 — AI overlays,
                    // unreviewed — go live. `authorize` refuses only by THROWING; a
                    // `conflict` keeps the degrade flag (any other code would vanish into
                    // the outer catch, the ADR 0592 §9 F6 failure).
                    authorize: async (cur) => {
                      if (cur.status !== 'in_review' || cur.reviewCycle !== submittedCycle) {
                        throw new OpenwopError('conflict', 'The page left review while it was being translated.', 409, { reason: 'review-moved', pageId: cur.pageId });
                      }
                    },
                  });
                  if (saved) {
                    updated = saved;
                    autoTranslated = applied;
                  }
                  break;
                } catch (err) {
                  if (err instanceof OpenwopError && err.code === 'conflict') {
                    // A moved review cannot come back on a re-read — no retry.
                    const reviewMoved = (err.details as { reason?: unknown } | undefined)?.reason === 'review-moved';
                    if (attempt === 0 && !reviewMoved) {
                      const fresh = await getPage(tenantId, orgId, updated.pageId);
                      if (!fresh) break;
                      base = fresh; // re-merge onto the state the winner left
                      continue;
                    }
                    // ADR 0592 §9 correction (review F6) — a SECOND conflict
                    // discards the AI drafts (correct: humans are actively
                    // editing; the sweep must not fight them) but must be
                    // DISCLOSED, not swallowed: without this flag the
                    // response/toast/proposal read as a clean untranslated
                    // submit while up to 20 provider calls' output was dropped.
                    autoTranslateDegraded = { ...(autoTranslateDegraded ?? {}), conflict: true };
                    break;
                  }
                  throw err;
                }
              }
            }
          } catch {
            // Degrade to an untranslated submit — the editor can translate
            // manually; the page is already in_review.
          }
        }
      }
      // chat-first-port C1 — ALWAYS queue the shared approval row on submit
      // (regardless of the toggle), so the in_review decision is the ONE shared
      // path. Shared with the node surface (ADR 0204 C6) — ONE owner.
      const aiNote = autoTranslated
        ? ` — includes ${Object.entries(autoTranslated).map(([l, n]) => `${n} AI-drafted ${l} overlay${n === 1 ? '' : 's'}`).join(', ')} pending review`
        : '';
      // ADR 0592 §9 (CMSL-5/CMSLU-14) — a capped/errored/invalid sweep is no
      // longer indistinguishable from a complete one: the degrade rides the
      // response (FE toast) AND the approval proposal (the reviewer's view).
      const degradeParts: string[] = [];
      if (autoTranslateDegraded?.capped) degradeParts.push('call cap hit — some sections were skipped');
      if (autoTranslateDegraded?.errored) degradeParts.push('provider failed mid-sweep');
      if (autoTranslateDegraded?.timedOut) degradeParts.push('the time limit was reached — some sections were skipped');
      if (autoTranslateDegraded?.invalid) degradeParts.push(`${autoTranslateDegraded.invalid} translation(s) returned unusable output`);
      if (autoTranslateDegraded?.conflict) degradeParts.push('concurrent edits — the AI drafts were discarded');
      const degradeNote = degradeParts.length > 0 ? ` — auto-translate incomplete: ${degradeParts.join('; ')}` : '';
      // ADR 0861 D3 (review H6) — queue on a FRESH read. After a sweep an approve may
      // already have decided this cycle (lazy backfill); queueing on the stale
      // `updated` would open a new pending row for a page that is live.
      const current = await getPage(tenantId, orgId, updated.pageId);
      if (!current || current.status !== 'in_review' || current.reviewCycle !== updated.reviewCycle) {
        res.json({ ...(current ?? updated), ...(autoTranslateDegraded ? { autoTranslateDegraded } : {}) });
        return;
      }
      await queueContentApproval(tenantId, orgId, updated, `Publish CMS page "${updated.title}"${aiNote}${degradeNote}`, { submittedBy: user.userId, causedBy, notify: true });
      res.json({
        ...updated,
        checks: await pageChecksAfterSubmit({ tenantId, orgId, pageId: updated.pageId, subject: user.userId }), // ADR-1316 P1
        ...(autoTranslated ? { autoTranslated } : {}),
        ...(autoTranslateDegraded ? { autoTranslateDegraded } : {}),
      });
    } catch (err) {
      next(err);
    }
  });
  // chat-first-port C1 — `approve`/`reject` are the header buttons' decision. They
  // resolve the page's SHARED `content-publish` approval row through the SHARED
  // decision core (host/approvalDecision → decideContentPublish), so page-decide ≡
  // inbox-decide — NOT a bespoke page transition. The row always exists (submit
  // queues it regardless of the toggle); publishing fires from the decision
  // handler. `host:members:manage` at the route mirrors the prior authority bar
  // (an editor 403s before the lookup); the handler re-enforces org RBAC + IDOR.
  const decidePageReview = (verb: 'approve' | 'reject') =>
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const { orgId, tenantId } = await requireCmsScope(req, 'host:content:publish');
        let appr = await findPendingContentApprovalForPage(tenantId, req.params.pageId);
        if (!appr) {
          // Migration edge (Phase-4 review LOW): a page that entered in_review
          // BEFORE the unconditional submit-queues-a-row change has no shared
          // row — lazily backfill one so it stays decidable instead of 409ing.
          const page = await getPage(tenantId, orgId, req.params.pageId);
          if (page && page.status === 'in_review') {
            // ADR 0859 D3 (review H3) — no submitter, no notice: this runs INSIDE a decide,
            // and the deciding manager is not the person who submitted the page. A promotion or a
            // rollback that stopped before its review was filed knows who asked, and they are named.
            const [submittedBy, ...causedBy] = await askersOfWaiting(page);
            await queueContentApproval(tenantId, orgId, page, `Review "${page.title ?? page.slug}"`, { ...(submittedBy ? { submittedBy } : {}), causedBy, notify: false });
            appr = await findPendingContentApprovalForPage(tenantId, req.params.pageId);
          }
        }
        if (!appr) {
          throw new OpenwopError('conflict', 'This page has no pending review to decide.', 409, { pageId: req.params.pageId });
        }
        // ADR 0593 (CMSA-9) — read the reviewer's NOTE. "page-decide ≡
        // inbox-decide" is the C1 contract, and the inbox lane has always
        // persisted a note (`routes/approvals.ts` → `resolveApproval`) while
        // this lane never read the body: a reason typed into the CMS header
        // vanished silently. It is also what makes a rejection actionable
        // (CMSAU-5) — a decision with no reason is a dead end for the submitter.
        const decideBody = (req.body ?? {}) as { note?: unknown };
        const note = typeof decideBody.note === 'string' ? decideBody.note.slice(0, 2000) : undefined;
        const decideCtx = {
          tenantId,
          decider: await cmsDeciderOf(req),
          ...(note !== undefined ? { note } : {}),
          ...(isSuperadmin(req) ? { decidedBySuperadmin: true } : {}),
          ...(planExemptStampOf(req) ? { decidedByPlanExemption: planExemptScopeOfRequest(req, tenantId) } : {}),
        };
        // ADR 1356 — approving a draft of a live page removes the draft once its
        // changes are live; the answer is then the live page it was for.
        const before = await getPage(tenantId, orgId, req.params.pageId);
        if (verb === 'approve') await claimApproval(decisionDeps, decideCtx, appr.approvalId);
        else await rejectApproval(decisionDeps, decideCtx, appr.approvalId);
        // The handler transitioned the page; return its current shape (the prior
        // route's response contract — status/publishedVersion/version).
        const page = (await getPage(tenantId, orgId, req.params.pageId))
          ?? (before?.draftOf ? await getPage(tenantId, orgId, before.draftOf) : null);
        if (!page) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
        res.json(page);
      } catch (err) {
        next(err);
      }
    };
  // ADR 0593 D4 (CMSAU-5) — the SUBMITTER's half of the loop. A rejection used
  // to notify nobody, collect no reason and render none: the page silently read
  // `draft`, indistinguishable from never-submitted, while `note` / `decidedBy`
  // / `resolvedAt` sat on the resolved row with ZERO readers.
  //
  // Deliberately `workspace:write` (page-authorship tier), NOT the manage bar
  // the inbox LIST uses: the list hides a content-publish row's existence from
  // non-managers, but this is scoped to ONE page the caller can already read and
  // edit, so it leaks nothing new — and withholding it from the one person who
  // must act on it is what made the gate a dead end. Projected narrowly: the
  // outcome, its reason, its author and its time; never the whole row.
  //
  // Whoever may DECIDE the review reads it too: a reviewer's role can approve a page it
  // cannot edit, and the page offers Approve only once it has read the review.
  app.get(`${BASE}/pages/:pageId/review`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, (await holdsCmsScope(req, 'host:content:publish')) ? 'host:content:publish' : 'workspace:write');
      const page = await getPage(tenantId, orgId, req.params.pageId);
      if (!page) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      const latest = await findLatestContentApprovalForPage(tenantId, req.params.pageId);
      // ADR 0859 D6 (code grade CMSA2CD-2) — retention now keeps a page's newest
      // review, so a page re-created at a reused id must not show the previous
      // page's decision: a review older than the page is not about it.
      const a = latest && latest.createdAt >= page.createdAt ? latest : null;
      // ADR 0859 D4 — the SAME predicate the decide handler refuses on, so the editor
      // shows "waiting for another approver" rather than an Approve button that 403s.
      // Asked only of someone who could approve at all (code grade CMSA2CD-6: the
      // distinct-holder probe is a member scan, and for an editor the answer is moot).
      const viewer = a && a.orgId === orgId && a.status === 'pending' && user.userId
        && (await holdsCmsScope(req, 'host:content:publish'))
        ? await cmsDeciderOf(req)
        : undefined;
      const awaitingAnotherApprover = a && viewer
        ? await selfApprovalBlocked(tenantId, orgId, viewer, a, planExemptScopeOfRequest(req, tenantId))
        : false;
      res.json({
        review: a && a.orgId === orgId
          ? {
              approvalId: a.approvalId,
              status: a.status,
              // ADR 0672 D3 — a SUPERSEDED review resolved `rejected` (the only terminal
              // non-approved status) but was overtaken, not declined. Without this the
              // submitter surface reads `rejected` for a page that went LIVE, and the
              // chain's honest `superseded` outcome is unreachable from here.
              ...(a.superseded ? { superseded: true } : {}),
              createdAt: a.createdAt,
              ...(a.resolvedAt ? { resolvedAt: a.resolvedAt } : {}),
              ...(a.decidedBy ? { decidedBy: a.decidedBy } : {}),
              ...(a.note !== undefined ? { note: a.note } : {}),
              ...(typeof a.pageVersion === 'number' ? { pageVersion: a.pageVersion } : {}),
              ...(a.aiDraftedLocales ? { aiDraftedLocales: a.aiDraftedLocales } : {}),
              ...(a.liveReferenceSections ? { liveReferenceSections: a.liveReferenceSections } : {}),
              ...(a.outdatedTranslationLocales ? { outdatedTranslationLocales: a.outdatedTranslationLocales } : {}),
              ...(awaitingAnotherApprover ? { awaitingAnotherApprover: true } : {}),
            }
          : null,
      });
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/pages/:pageId/approve`, decidePageReview('approve'));
  app.post(`${BASE}/pages/:pageId/reject`, decidePageReview('reject'));
  // `unpublish`/`archive` are admin STATE controls (not review decisions). They
  // move a page out of `published`/`in_review` and ALSO resolve any pending
  // content-publish approval so the inbox row doesn't orphan (the page status is
  // the single source of truth). Cleanup is unconditional — the row can exist
  // regardless of the toggle now (chat-first-port C1).
  const transitionWithApprovalCleanup = (action: WorkflowAction) =>
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const { user, orgId, tenantId } = await requireCmsScope(req, 'host:content:publish');
        const updated = await transitionPage(tenantId, orgId, req.params.pageId, action, user.userId);
        if (!updated) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
        await rejectPendingApprovalForPage(tenantId, updated.pageId, `Superseded by direct ${action}.`, true);
        res.json(updated);
      } catch (err) {
        next(err);
      }
    };
  app.post(`${BASE}/pages/:pageId/unpublish`, transitionWithApprovalCleanup('unpublish'));
  app.post(`${BASE}/pages/:pageId/archive`, transitionWithApprovalCleanup('archive'));
  // `publish` is the direct admin-publish path (from draft or in_review). When the
  // gate is ON it is a publish bypass, so it 409s — the review is the only publish
  // path for a gated org. When OFF it proceeds and resolves any pending approval.
  app.post(`${BASE}/pages/:pageId/publish`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'host:content:publish');
      if (await approvalGateOn(tenantId, orgId, planExemptScopeOfRequest(req, tenantId))) {
        throw new OpenwopError(
          'conflict',
          'Publishing is gated on approval — publish this page from the Approvals inbox.',
          409,
          { pageId: req.params.pageId, gate: 'cms-approval-gate' },
        );
      }
      const updated = await transitionPage(tenantId, orgId, req.params.pageId, 'publish', user.userId);
      if (!updated) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      await rejectPendingApprovalForPage(tenantId, updated.pageId, 'Superseded by direct publish.', true);
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // ── Scheduled publishing (ADR 0204 C2) ──
  // Admin-tier, and 409 when the approval gate is ON — a scheduled publish is
  // a publish bypass exactly like the direct publish route; the inbox stays
  // the only publish path for a gated org. The sweep re-checks at fire time.
  app.post(`${BASE}/pages/:pageId/schedule`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'host:content:publish');
      if (await approvalGateOn(tenantId, orgId, planExemptScopeOfRequest(req, tenantId))) {
        throw new OpenwopError(
          'conflict',
          'Publishing is gated on approval — a scheduled publish would bypass the inbox.',
          409,
          { pageId: req.params.pageId, gate: 'cms-approval-gate' },
        );
      }
      const body = (req.body ?? {}) as { at?: unknown };
      const at = requireString(body.at, 'at');
      const updated = await setScheduledPublish(tenantId, orgId, req.params.pageId, at, user.userId);
      if (!updated) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      // ADR 1377 — the time is set either way; what would stop the page is said now, not only when it comes.
      const blockers = await blockersToday(updated);
      res.json({ ...updated, ...(blockers.length > 0 ? { blockers } : {}) });
    } catch (err) {
      next(err);
    }
  });
  app.delete(`${BASE}/pages/:pageId/schedule`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'host:content:publish');
      const updated = await clearScheduledPublish(tenantId, orgId, req.params.pageId, user.userId);
      if (!updated) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // ── Scheduled unpublish (ADR 0204 C2b — embargo end) ──
  // Same admin scope as a manual unpublish. DELIBERATELY NOT gated on
  // cms-approval-gate: the gate protects the publish direction; removing
  // content is the fail-safe direction (Contentful/Sanity leave it ungated
  // too). Do not add the gate here by symmetry with the schedule route above.
  app.post(`${BASE}/pages/:pageId/schedule-unpublish`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'host:content:publish');
      const body = (req.body ?? {}) as { at?: unknown };
      const at = requireString(body.at, 'at');
      const updated = await setScheduledUnpublish(tenantId, orgId, req.params.pageId, at, user.userId);
      if (!updated) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });
  app.delete(`${BASE}/pages/:pageId/schedule-unpublish`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'host:content:publish');
      const updated = await clearScheduledUnpublish(tenantId, orgId, req.params.pageId, user.userId);
      if (!updated) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // Restore a past version into the draft (admin/owner).
  app.post(`${BASE}/pages/:pageId/restore/:versionId`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req,'host:content:publish');
      // ADR 0836 D8 — optional pin: restore over the content the editor was
      // looking at, or 409 (the PATCH pin's shape).
      const ev = ((req.body ?? {}) as { expectedVersion?: unknown }).expectedVersion;
      if (ev !== undefined && (typeof ev !== 'number' || !Number.isInteger(ev))) {
        throw new OpenwopError('validation_error', '`expectedVersion` must be an integer page version.', 400, { expectedVersion: ev });
      }
      const restored = await restoreVersion(tenantId, orgId, req.params.pageId, req.params.versionId, user.userId, undefined, {
        ...(ev !== undefined ? { expectedVersion: ev } : {}),
        mayDesign: () => holdsCmsScope(req, 'host:content:design'),
      });
      if (!restored) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      res.json(restored);
    } catch (err) {
      next(err);
    }
  });

  // ADR 1356 (PAG-07) — draft changes beside the live page. Opening a draft is an
  // edit (workspace:write): it copies the live page's title and sections into a
  // draft page that visitors never see. Publishing it is admin-tier, like a direct
  // publish, and 409 under the approval gate: there the draft is submitted for
  // review (the ordinary submit route), and approving it publishes the changes.
  app.post(`${BASE}/pages/:pageId/draft`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'workspace:write');
      const { draft, created } = await openLiveDraft(tenantId, orgId, req.params.pageId, user.userId);
      res.status(created ? 201 : 200).json(draft);
    } catch (err) {
      next(err);
    }
  });

  // ADR 1356 correction — the live page changed under this draft, and its author keeps
  // the draft. An edit of the draft (workspace:write): nothing reaches readers here.
  app.post(`${BASE}/pages/:pageId/keep-draft`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'workspace:write');
      await denyIfTranslator(tenantId, orgId, user.userId); // ADR 0205 D1
      const lv = ((req.body ?? {}) as { liveVersion?: unknown }).liveVersion;
      if (typeof lv !== 'number' || !Number.isInteger(lv)) {
        throw new OpenwopError('validation_error', '`liveVersion` must be the live page version you compared with.', 400, { liveVersion: lv });
      }
      const kept = await keepLiveDraft(tenantId, orgId, req.params.pageId, user.userId, { liveVersion: lv });
      if (!kept) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      res.json(kept);
    } catch (err) {
      next(err);
    }
  });

  app.post(`${BASE}/pages/:pageId/publish-draft`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'host:content:publish');
      const ev = ((req.body ?? {}) as { expectedVersion?: unknown }).expectedVersion;
      if (ev !== undefined && (typeof ev !== 'number' || !Number.isInteger(ev))) {
        throw new OpenwopError('validation_error', '`expectedVersion` must be an integer page version.', 400, { expectedVersion: ev });
      }
      if (await approvalGateOn(tenantId, orgId, planExemptScopeOfRequest(req, tenantId))) {
        throw new OpenwopError(
          'conflict',
          'Changes to live pages need approval here — submit this draft for review; approving it publishes the changes.',
          409,
          { pageId: req.params.pageId, gate: 'cms-approval-gate' },
        );
      }
      const live = await publishLiveDraft(tenantId, orgId, req.params.pageId, user.userId, ev !== undefined ? { expectedVersion: ev } : undefined);
      if (!live) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      res.json(live);
    } catch (err) {
      next(err);
    }
  });

  // ADR 1280 D2 (PAG-07) — roll a LIVE page back to a stored version and keep it live,
  // in one write. Admin-tier like publish, and 409 when the approval gate is ON for
  // the same reason a direct publish is: it puts content in front of readers without
  // a review. (Restore into the draft, then submit, is the gated path.)
  app.post(`${BASE}/pages/:pageId/rollback/:versionId`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'host:content:publish');
      const ev = ((req.body ?? {}) as { expectedVersion?: unknown }).expectedVersion;
      if (ev !== undefined && (typeof ev !== 'number' || !Number.isInteger(ev))) {
        throw new OpenwopError('validation_error', '`expectedVersion` must be an integer page version.', 400, { expectedVersion: ev });
      }
      if (await approvalGateOn(tenantId, orgId, planExemptScopeOfRequest(req, tenantId))) {
        throw new OpenwopError(
          'conflict',
          'Changes to live pages need approval here — restore this version into the draft and submit it for review.',
          409,
          { pageId: req.params.pageId, gate: 'cms-approval-gate' },
        );
      }
      const rolled = await rollbackLiveVersion(tenantId, orgId, req.params.pageId, req.params.versionId, user.userId, ev !== undefined ? { expectedVersion: ev } : undefined);
      if (!rolled) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      res.json(rolled);
    } catch (err) {
      next(err);
    }
  });

  // ── Shared sections (ADR 0204 C4) ──
  // Reusable org-owned sections pages inherit by reference. Reads are
  // workspace:read; writes workspace:write (content edits) — the IMPACT list
  // (`GET /:id/pages`) is how the editor shows "these pages change" before a
  // shared edit (the research-doc acceptance criterion). Delete 409s while
  // referenced (service-enforced).
  // ADR 0593 D1 (CMSA-1) — the FOURTH path to live content.
  //
  // CMS2-B1 gated the published-page PATCH and called it "the THIRD path to live
  // content, and the only one that was not gated". It missed REFERENCE
  // INDIRECTION: a shared-section edit needs only `workspace:write` (a tier BELOW
  // the admin bar that gate enforces) and delivery resolves `section.ref` to this
  // row's CURRENT `data`/`localizations` at READ time (`resolveSharedRefs`,
  // reached from the public page, the share-link lane and the experiment lane).
  // So on a gated org an editor rewrote LIVE published content instantly with the
  // Approvals inbox empty. And because `page.version` never moves when a shared
  // row changes, the approve-what-you-saw pin was BLIND to it: edit the shared
  // section while a page is `in_review` and the `stale_review` 409 cannot fire,
  // so the reviewer's name goes on content they never read.
  //
  // Gating the WRITE closes both halves structurally, and covers the share-link
  // delivery surface too — where there is no approval row to pin against, so a
  // pin-based cure could not have reached it.
  //
  // The refusal NAMES the blocking pages: a gate whose 409 does not say what to
  // unpublish is the gate-with-no-exit shape this same batch closes elsewhere.
  // (`GET /shared-sections/:id/pages` is the same list, read before you try.)
  //
  // …EXCEPT on the reserved system-site org, for the reason recorded at the PATCH
  // gate above: it has no members, no approvers and no route to one, and nav and
  // footer are exactly what a marketing site shares — gating them would reproduce
  // the outage CMS2-B1 had to be corrected for.
  const assertSharedSectionEditable = async (
    req: Request,
    tenantId: string,
    orgId: string,
    sharedSectionId: string,
    // ADR 0593 CORRECTION (review F9) — WHICH fields are being written. Delivery
    // resolves a ref to the shared row's `type`/`data`/`localizations` only
    // (`resolveSharedRefs`), so a `name`-only rename reaches no reader and the
    // first version refused it anyway. A gate that refuses writes it does not
    // govern trains people to route around it.
    touchesDeliveredContent: boolean,
  ): Promise<void> => {
    if (!touchesDeliveredContent) return;
    const using = await listPagesUsingSharedSection(tenantId, orgId, sharedSectionId);
    // ADR 0836 D6 — the live TIER first (gate ON or OFF): an editor rewriting a
    // section a live or scheduled page renders is editing that page's live copy.
    if (using.some(isLiveTierPage)) await requireLiveTier(req);
    const blocking = await blockingLiveEditPages(tenantId, orgId, using, planExemptScopeOfRequest(req, tenantId));
    if (blocking.length === 0) return;
    throw liveEditRefusal('this shared section', blocking, {
      sharedSectionId,
      pages: blocking,
    });
  };

  app.get(`${BASE}/shared-sections`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req, 'workspace:read');
      res.json({ sharedSections: await listSharedSections(tenantId, orgId) });
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/shared-sections`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'workspace:write');
      await denyIfTranslator(tenantId, orgId, user.userId); // ADR 0205 D1 — shared content is base content
      const body = (req.body ?? {}) as { name?: unknown; type?: unknown; data?: unknown; localizations?: unknown };
      const settings = await getContentLanguageSettings(tenantId, orgId);
      const row = await createSharedSection(
        tenantId,
        orgId,
        { name: requireString(body.name, 'name'), type: body.type, data: body.data, ...(body.localizations !== undefined ? { localizations: body.localizations } : {}) },
        user.userId,
        settings.baseLocale,
        () => holdsCmsScope(req, 'host:content:design'),
      );
      res.status(201).json(row);
    } catch (err) { next(err); }
  });
  app.get(`${BASE}/shared-sections/:sharedSectionId/pages`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req, 'workspace:read');
      if (!(await getSharedSection(tenantId, orgId, req.params.sharedSectionId))) {
        throw new OpenwopError('not_found', 'Shared section not found.', 404, { sharedSectionId: req.params.sharedSectionId });
      }
      res.json({ pages: await listPagesUsingSharedSection(tenantId, orgId, req.params.sharedSectionId) });
    } catch (err) { next(err); }
  });
  app.patch(`${BASE}/shared-sections/:sharedSectionId`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'workspace:write');
      await denyIfTranslator(tenantId, orgId, user.userId); // ADR 0205 D1 — shared content is base content
      const body = (req.body ?? {}) as { name?: unknown; data?: unknown; localizations?: unknown };
      assertPatchFields(body, ['name', 'data', 'localizations']);
      assertStringFields(body, ['name']);
      await assertSharedSectionEditable(
        req, tenantId, orgId, req.params.sharedSectionId,
        body.data !== undefined || body.localizations !== undefined,
      );
      const settings = await getContentLanguageSettings(tenantId, orgId);
      const patch: { name?: string; data?: unknown; localizations?: unknown } = {};
      if (typeof body.name === 'string') patch.name = body.name;
      if (body.data !== undefined) patch.data = body.data;
      if (body.localizations !== undefined) patch.localizations = body.localizations;
      const row = await updateSharedSection(tenantId, orgId, req.params.sharedSectionId, patch, user.userId, settings.baseLocale, () => holdsCmsScope(req, 'host:content:design'));
      if (!row) throw new OpenwopError('not_found', 'Shared section not found.', 404, { sharedSectionId: req.params.sharedSectionId });
      res.json(row);
    } catch (err) { next(err); }
  });
  app.delete(`${BASE}/shared-sections/:sharedSectionId`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'workspace:write');
      await denyIfTranslator(tenantId, orgId, user.userId); // ADR 0205 D1
      const ok = await deleteSharedSection(tenantId, orgId, req.params.sharedSectionId, user.userId);
      if (!ok) throw new OpenwopError('not_found', 'Shared section not found.', 404, { sharedSectionId: req.params.sharedSectionId });
      res.status(204).end();
    } catch (err) { next(err); }
  });

  // ── Translator locale grants (ADR 0205 D1) ──
  // Admin-managed narrowing filters over members' CMS writes. Toggle-gated on
  // `cms-localization` (grants are meaningless without authored locales).
  app.get(`${BASE}/locale-grants`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req, 'host:members:manage');
      res.json({ grants: await listLocaleGrants(tenantId, orgId) });
    } catch (err) { next(err); }
  });
  // ADR 0592 §2 (CMSLU-1) — the CALLER's own grant. `workspace:read`, self-
  // scoped (no subject param — no enumeration surface; the list stays admin-
  // tier above). Deliberately NOT toggle-gated: enforcement is unconditional
  // (denyIfTranslator + the PATCH narrowing run regardless of the toggle), so
  // a member's view of their own narrowing must be unconditional too — a
  // translator being 403'd under a disabled toggle deserves to see why.
  app.get(`${BASE}/locale-grants/mine`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'workspace:read');
      res.json({ grant: await getLocaleGrant(tenantId, orgId, user.userId) });
    } catch (err) { next(err); }
  });
  app.put(`${BASE}/locale-grants`, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as { subject?: unknown; locales?: unknown };
      // ADR 0592 §9 (CMSL-3) — grant REMOVAL (empty `locales`) is EXEMPT from
      // the toggle gate: enforcement is unconditional (denyIfTranslator + the
      // PATCH narrowing run regardless of the toggle), so disabling the toggle
      // with grants outstanding used to strand those members narrowed with NO
      // admin path to free them. Fail-closed enforcement is the right default;
      // the CLOSABLE lane is the removal, which must always be reachable.
      const isRemoval = Array.isArray(body.locales) && body.locales.length === 0;
      if (!isRemoval) await requireFeatureEnabled(req, 'cms-localization', 'Content localization');
      const { user, orgId, tenantId } = await requireCmsScope(req, 'host:members:manage');
      const grant = await putLocaleGrant(tenantId, orgId, requireString(body.subject, 'subject'), body.locales, user.userId);
      res.json({ grant });
    } catch (err) { next(err); }
  });

  // ── Per-locale publish state (ADR 0205 D2) ──
  // Admin flips one translation locale live/withheld; delivery falls through
  // the RFC 0103 chain for withheld locales (no wire-shape change).
  app.post(`${BASE}/pages/:pageId/locales/:locale/publish`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, 'cms-localization', 'Content localization');
      const { user, orgId, tenantId } = await requireCmsScope(req, 'host:content:publish');
      // ADR 0593 CORRECTION (review F2) — RELEASING a withheld locale on a live
      // page IS a publish. Delivery reads `localePublishState` at request time
      // (`localizePage`), so flipping `draft`→`published` instantly serves
      // overlays that were being held back — typically machine drafts — with no
      // approval row anywhere. The CMSA-8 version bump addressed only the
      // in-review pin half of this; the live half was ungated.
      //
      // The REVERSE direction stays open: withholding removes content, which is
      // the fail-safe direction the `unpublish` / `schedule-unpublish` routes
      // are deliberately ungated for. Do not add the gate there by symmetry.
      // ADR 1377 — nor is it refused for a note in the language its readers get instead: that
      // language is withheld with it, and the answer says so (`alsoWithheld`).
      // ADR 0861 D2 (CMSL2WF-2) — the gate runs on the row the CAS compares. It
      // ran on this route's own read while the service re-read and swapped
      // against ITS read; `transitionPage` never bumps `version`, so an approve
      // landing between the two left the swap valid and released the withheld
      // overlay onto a now-live page with the inbox empty.
      const updated = await setLocalePublishState(tenantId, orgId, req.params.pageId, req.params.locale, 'published', user.userId, {
        authorize: async (target) => {
          const blocked = await refuseLiveEdit(tenantId, orgId, target, planExemptScopeOfRequest(req, tenantId));
          if (blocked) {
            throw liveEditRefusal(
              `the ${req.params.locale} translation of this page`,
              [blocked],
              { pageId: target.pageId, locale: req.params.locale, status: target.status },
            );
          }
        },
      });
      if (!updated) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      res.json(updated);
    } catch (err) { next(err); }
  });
  app.post(`${BASE}/pages/:pageId/locales/:locale/unpublish`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, 'cms-localization', 'Content localization');
      const { user, orgId, tenantId } = await requireCmsScope(req, 'host:content:publish');
      const updated = await setLocalePublishState(tenantId, orgId, req.params.pageId, req.params.locale, 'draft', user.userId);
      if (!updated) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId: req.params.pageId });
      res.json(updated);
    } catch (err) { next(err); }
  });

  // ── "Only designers change design" (ADR 1365 D5) ──
  // The service holds the rule; these say whether it is on and whether it binds the caller.
  app.get(`${BASE}/design-policy`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req, 'workspace:read');
      const policy = await readDesignPolicy(tenantId, orgId);
      res.json({
        designersOnly: policy !== null, lockStructure: policy?.lockStructure ?? false,
        mayDesign: policy === null || (await holdsCmsScope(req, 'host:content:design')),
        mayManage: await holdsCmsScope(req, 'host:members:manage'),
      });
    } catch (err) { next(err); }
  });

  app.put(`${BASE}/design-policy`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await requireCmsScope(req, 'host:members:manage');
      const { designersOnly, lockStructure } = await saveDesignPolicy(tenantId, orgId, (req.body ?? {}) as Record<string, unknown>, user.userId);
      res.json({ designersOnly, lockStructure, mayDesign: true, mayManage: true });
    } catch (err) { next(err); }
  });

  // ── Content language settings (ADR 0064) ──
  // Read is workspace:read (the editor needs the locale set). Write is the
  // admin tier AND gated on the `cms-localization` toggle (default OFF) — so an
  // org can't author locales unless localization is enabled for it; with no
  // authored locales, delivery stays byte-identical to the non-localized CMS.
  app.get(`${BASE}/language-settings`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await requireCmsScope(req,'workspace:read');
      res.json(await getContentLanguageSettings(tenantId, orgId));
    } catch (err) {
      next(err);
    }
  });

  app.put(`${BASE}/language-settings`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, 'cms-localization', 'Content localization');
      const { user, orgId, tenantId } = await requireCmsScope(req,'host:members:manage');
      const body = (req.body ?? {}) as { baseLocale?: unknown; supportedLocales?: unknown; autoTranslateOnPublish?: unknown };
      // ADR 0592 §9 (CMSL-8) — a baseLocale CHANGE is refused while any page or
      // shared section holds an overlay keyed at the NEW base: after the change
      // every full-sections save of such a page 400s (validateLocalizations
      // forbids an overlay keyed at base) until an editor hand-removes the key,
      // and the old base data would be silently reinterpreted as the new base.
      // 409 names the offenders so the operator can migrate deliberately. The
      // guard lives HERE (feature layer): host/contentLocales must not import
      // features (core-purity), and only cms can see the content.
      // ADR 0861 D4 (CMSL2WF-4) — every gate below decides on THIS row, and the write
      // is a CAS against it (`null` = never configured → insert-if-absent).
      const stored = await getStoredContentLanguageSettings(tenantId, orgId);
      const cur = stored ?? await getContentLanguageSettings(tenantId, orgId);
      if (body.baseLocale !== undefined) {
        const nextBase = String(body.baseLocale);
        if (nextBase !== cur.baseLocale) {
          const offenders: Array<{ kind: 'page' | 'sharedSection'; id: string; title: string }> = [];
          for (const p of await listPages(tenantId, orgId)) {
            // ADR 0593 §C9 (review F1) — the DELIVERABLE sections. A bound
            // snapshot can hold an overlay keyed at the new base that the live
            // page no longer has; this scan exists to stop such an overlay
            // being silently reinterpreted as base content.
            const secs = await deliverableSectionsForPage(p);
            if (secs.some((sec) => sec.localizations?.[nextBase])) {
              offenders.push({ kind: 'page', id: p.pageId, title: p.title });
            }
          }
          for (const sh of await listSharedSections(tenantId, orgId)) {
            if (sh.localizations?.[nextBase]) {
              offenders.push({ kind: 'sharedSection', id: sh.sharedSectionId, title: sh.name });
            }
          }
          if (offenders.length > 0) {
            throw new OpenwopError(
              'conflict',
              `Cannot change the base locale to \`${nextBase}\` while ${offenders.length} item(s) hold overlays keyed at it — remove or migrate those overlays first.`,
              409,
              { baseLocale: nextBase, offenders: offenders.slice(0, 20) },
            );
          }
        }
      }
      // ADR 0593 §C2 (CMSA-10) — the FOURTH live-edit lane, and the one the
      // batch's own class table had written off as "NOT a member — negotiation,
      // not page content". That is the SAME reasoning the adversarial review
      // had already demolished for `localePublishState` ("delivery state, not
      // content"), and it is wrong for the same reason: `localizePage` computes
      // the set it will serve as
      //   `settings.supportedLocales.filter((l) => state[l] !== 'draft')`
      // so `supportedLocales` is the STRICT SUPERSET control over the very map
      // this batch gated two branches up — read live at delivery, at the same
      // `host:members:manage` tier, and it was ungated.
      //
      // Reachable, not theoretical: `validateLocalizations` checks an overlay
      // key against BCP-47 and the base locale but NEVER against
      // `supportedLocales`, so overlays for unconfigured locales are storable
      // (the auto-translate sweep and translate-from-base both write them); an
      // ABSENT `localePublishState` entry MEANS published, so a newly added
      // locale is live by DEFAULT with no withheld-by-default arm; and
      // `resolveSharedRefs` splices a shared row's `localizations` into the
      // delivered page, so the overlay need not even live on the page. One
      // settings write therefore put never-reviewed, typically machine-drafted
      // content in front of the public with the Approvals inbox empty and
      // `page.version` unmoved — so the approve-what-you-saw pin was blind.
      //
      // WIDENING ONLY. Removing a locale takes content OFF the public page:
      // that is the fail-safe direction `unpublish`, `schedule-unpublish` and
      // the locale WITHHOLD arm are all deliberately ungated for. Do not add
      // the gate to the narrowing branch by symmetry — it would rebuild the
      // gate-with-no-exit shape this batch closed elsewhere.
      //
      // A baseLocale CHANGE is deliberately NOT in this scan: it relabels which
      // locale the base `data` answers to rather than releasing an overlay, and
      // the only way it could surface an overlay — a page holding one keyed at
      // the NEW base — is already refused by the ADR 0592 §9 guard above.
      if (Array.isArray(body.supportedLocales)) {
        const nextSupported = [...new Set(body.supportedLocales.map((l) => String(l)))];
        // ADR 0861 D1 (CMSL2WF-1) — the diff runs on EVERY change, not only a
        // widening. It used to assume a narrowing could only remove content, and
        // that was true only of the old model: with a withheld set derived from
        // `supportedLocales`, dropping `pt` RELEASED a withheld `pt` overlay to
        // `pt-BR` readers. With the page-derived set a genuine narrowing diffs
        // empty by construction, so the fail-safe direction stays open.
        const changed = nextSupported.length !== cur.supportedLocales.length
          || nextSupported.some((l) => !cur.supportedLocales.includes(l));
        if (changed) {
          const shared = new Map(
            (await listSharedSections(tenantId, orgId)).map((s) => [s.sharedSectionId, s] as const),
          );
          /**
           * ADR 0593 §C9 (review F2) — WHICH OVERLAY KEYS CAN REACH A READER,
           * modelled on `localizePage` + `resolveSection` rather than guessed.
           *
           * The §C8 version asked "is an added tag matched by some overlay",
           * and that over-refused in two ways the §C7 note had explicitly
           * rejected Prescription 1 for: a family locale ALREADY supported
           * (delivery is byte-identical before and after — `pt` was reachable
           * via `pt-BR` negotiation all along), and a family locale WITHHELD on
           * the page (`localizePage` strips it before resolution, so the reader
           * still gets base). A gate that refuses a change with no observable
           * effect is a gate with no reason, and it is the exact shape this ADR
           * keeps having to correct.
           *
           * So the predicate is a genuine BEFORE/AFTER diff over the same
           * algorithm delivery runs. Two consequences worth stating: the
           * widening/narrowing split falls out for free (a narrowing's `after`
           * is a subset of its `before`, so the diff is empty by construction,
           * and the fail-safe direction stays open without a special case);
           * and the keys reported are the MATCHED ones, so the refusal never
           * again names a locale that holds no content (F2b).
           *
           * CORRECTED by ADR 0861 D1 (it overturns this note's ruling): the
           * withheld set is the PAGE's — every `draft` key, configured or not —
           * exactly as `localizePage` now derives it (`withheldLocales`). The
           * old note said withholding an unconfigured locale "has no delivery
           * effect, so it must not be credited with one". It described the code
           * accurately and the code was wrong about the admin's intent: that
           * no-op is how a withheld `pt` reached `pt-BR` readers.
           */
          // ADR 1377 — the chain itself now lives beside `resolveSection` (`servedLocalizationTags`),
          // with its script step, and is asked per section, as delivery does.
          const candidates: Array<{ pageId: string; title: string; status: string; locales: string[] }> = [];
          for (const p of await listPages(tenantId, orgId)) {
            const released = new Set<string>();
            // §C9 F1 — the DELIVERABLE sections, not merely the live ones: a
            // snapshot bound to a running experiment is served verbatim, and a
            // scan over `page.sections` cannot see it.
            for (const sec of await deliverableSectionsForPage(p)) {
              const overlays = sec.ref
                ? shared.get(sec.ref.sharedSectionId)?.localizations
                : sec.localizations;
              const served = (offered: readonly string[]): ReadonlySet<string> => servedLocalizationTags(overlays, offered, withheldLocales(p), cur.baseLocale);
              const before = served(cur.supportedLocales);
              // An EMPTY overlay resolves to `{...base, ...{}}` — i.e. base —
              // so it changes nothing for a reader and must not block (§C8 F9:
              // the presence check is a key COUNT, so `{}` is storable).
              for (const tag of served(nextSupported)) if (!before.has(tag) && Object.keys(overlays![tag]!).length > 0) released.add(tag);
            }
            const releasing = [...released];
            if (releasing.length > 0) {
              candidates.push({ pageId: p.pageId, title: p.title, status: p.status, locales: releasing });
            }
          }
          const blocking = await blockingLiveEditPages(tenantId, orgId, candidates, planExemptScopeOfRequest(req, tenantId));
          if (blocking.length > 0) {
            const matched = [...new Set(blocking.flatMap((b) => b.locales))];
            const addedNow = nextSupported.filter((l) => !cur.supportedLocales.includes(l));
            // ADR 0593 §C8 (review F3) + §C9 (F2b) — the refusal names the CHEAP
            // exit, and names it over the locale the operator can actually act
            // on. `liveEditRefusal` only knows how to say "unpublish", which for
            // a mature localized site means taking the whole site offline to
            // change one setting. Withholding the ADDED locale is the real
            // remedy and it works for a family match too: a withheld locale
            // leaves `deliverable` entirely, so nothing negotiates to it and the
            // family overlay becomes unreachable.
            const err = liveEditRefusal(
              `the ${matched.map((l) => `\`${l}\``).join(', ')} translation content this change would publish`,
              blocking,
              { addedLocales: addedNow, matchedOverlayLocales: matched, pages: blocking, remedy: 'withhold-then-add' },
            );
            err.message += ` Withhold ${addedNow.length === 1 ? `\`${addedNow[0]}\`` : 'each new locale'} on those pages first (POST …/pages/:pageId/locales/:locale/unpublish), then add the locale and release each page through review.`;
            throw err;
          }
        }
      }
      // ADR 1377 — the approval gate above asks who may release these words; this asks, gate or no
      // gate, whether they are finished.
      if (Array.isArray(body.supportedLocales) || body.baseLocale !== undefined) {
        await assertLanguagesReady(tenantId, orgId, cur, {
          supportedLocales: Array.isArray(body.supportedLocales) ? body.supportedLocales.map(String) : cur.supportedLocales,
          baseLocale: body.baseLocale === undefined ? cur.baseLocale : String(body.baseLocale),
        });
      }
      res.json(await updateContentLanguageSettings(tenantId, orgId, body, user.userId, { expected: stored }));
    } catch (err) {
      next(err);
    }
  });

  // ── AI section rewrite (ADR 0828 phase 3) ──
  // Rewrite one section's text (improve / shorten / expand / tone / fix, or
  // the author's own instruction). Write-gated like any edit; the response is
  // a PROPOSAL the editor shows before applying. Provider unavailable → 503.
  app.post(`${BASE}/rewrite-section`, async (req, res, next) => {
    try {
      const { tenantId } = await requireCmsScope(req, 'workspace:write');
      const b = (req.body ?? {}) as { sectionType?: unknown; data?: unknown; action?: unknown; instruction?: unknown };
      const sectionType = String(b.sectionType ?? '');
      if (!SECTION_TYPES.includes(sectionType as SectionType)) {
        throw new OpenwopError('validation_error', `sectionType must be one of: ${SECTION_TYPES.join(', ')}`, 400, { sectionType: b.sectionType });
      }
      const action = String(b.action ?? '') as RewriteAction;
      if (action !== 'custom' && !(REWRITE_ACTIONS as readonly string[]).includes(action)) {
        throw new OpenwopError('validation_error', `action must be one of: ${[...REWRITE_ACTIONS, 'custom'].join(', ')}`, 400, { action: b.action });
      }
      const instruction = typeof b.instruction === 'string' ? b.instruction.trim() : '';
      if (action === 'custom' && !instruction) {
        throw new OpenwopError('validation_error', 'A custom rewrite needs an instruction.', 400, { field: 'instruction' });
      }
      if (instruction.length > REWRITE_INSTRUCTION_MAX) {
        throw new OpenwopError('validation_error', `The instruction is limited to ${REWRITE_INSTRUCTION_MAX} characters.`, 400, { field: 'instruction', max: REWRITE_INSTRUCTION_MAX });
      }
      const data = (typeof b.data === 'object' && b.data !== null && !Array.isArray(b.data) ? b.data : {}) as Record<string, unknown>;
      try {
        res.json({ data: await rewriteSectionData(tenantId, sectionType as SectionType, data, action, instruction || undefined) });
      } catch (err) {
        if (err instanceof ManagedProviderError) {
          throw new OpenwopError('host_capability_missing', 'AI rewriting is unavailable right now. Edit the text yourself, or try again later.', 503, { reason: err.message });
        }
        throw err;
      }
    } catch (err) {
      next(err);
    }
  });

  // ── AI translate-from-base (ADR 0064 Phase 3) ──
  // Translate a section's base `data` into a target locale via the managed
  // (free-tier) provider; the output is sanitized like a stored overlay. Toggle-
  // + write-gated. Managed-provider unavailable → 503 (the editor degrades to
  // copy-from-base + manual editing). The returned overlay is a DRAFT the editor
  // reviews before saving.
  app.post(`${BASE}/translate-section`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, 'cms-localization', 'Content localization');
      const { user, tenantId } = await requireCmsScope(req,'workspace:write');
      const b = (req.body ?? {}) as { sectionType?: unknown; data?: unknown; targetLocale?: unknown };
      const sectionType = String(b.sectionType ?? '');
      if (!SECTION_TYPES.includes(sectionType as SectionType)) {
        throw new OpenwopError('validation_error', `sectionType must be one of: ${SECTION_TYPES.join(', ')}`, 400, { sectionType: b.sectionType });
      }
      const targetLocale = String(b.targetLocale ?? '');
      if (!LOCALE_RE.test(targetLocale)) {
        throw new OpenwopError('validation_error', 'Invalid targetLocale (expected BCP-47, e.g. "es", "pt-BR").', 400, { targetLocale });
      }
      // ADR 0205 D1 — a translator may only AI-draft into granted locales.
      {
        const { orgId } = await requireCmsScope(req, 'workspace:read');
        const grant = await getLocaleGrant(tenantId, orgId, user.userId);
        if (grant && !grant.locales.includes(targetLocale)) {
          throw new OpenwopError('forbidden_scope', `Your translator grant is limited to [${grant.locales.join(', ')}].`, 403, { targetLocale, grantedLocales: grant.locales });
        }
      }
      const data = (typeof b.data === 'object' && b.data !== null ? b.data : {}) as Record<string, unknown>;
      try {
        const overlay = await translateSectionData(tenantId, sectionType as SectionType, data, targetLocale);
        res.json({ overlay });
      } catch (err) {
        // ONLY a managed-provider failure (not configured / capped / sign-in) is
        // a graceful 503 the editor degrades from. An unexpected internal error
        // must NOT be masked as "translation unavailable" — let it 500.
        if (err instanceof ManagedProviderError) {
          throw new OpenwopError('host_capability_missing', 'Automatic translation is unavailable right now — edit the translation manually.', 503, { reason: err.message });
        }
        throw err;
      }
    } catch (err) {
      next(err);
    }
  });
}
