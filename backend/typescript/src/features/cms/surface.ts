/**
 * CMS workflow surface (ADR 0014 / ADR 0064 Phase 3) — `ctx.features.cms`, the
 * typed surface a workflow node calls to READ localized content. Tenant comes
 * from the run scope; reads are org-scoped + published-only (the §F public-
 * delivery guard), so a workflow can fetch a page resolved for a target locale
 * exactly as the public delivery surface does.
 *
 * Reads are read-only by design (AI translation stays in the `feature.cms.nodes`
 * translate node — provider is run-scoped, the "generate in-run" rule, ADR 0064).
 * The ONE write — `createDraftPage` (ADR 0162) — delegates to `cmsService.createPage`,
 * which hard-codes `status:'draft'`; the surface never publishes, so a generated page
 * always passes a human gate before going live. Tenant comes from the run scope (never
 * args) — the cross-tenant isolation guard; org is node-supplied (the service enforces
 * the tenant+org key, the same posture as every other write surface).
 */

import type { BundleScope } from '../../host/inMemorySurfaces.js';
import { surfaceStr as str, surfaceOptStr as optStr, type FeatureSurface } from '../../host/featureSurfaces.js';
import { OpenwopError } from '../../types.js';
import { getContentLanguageSettings, getLocaleGrant, getPage as getStoredPage, getPublishedBySlug, listPages, liveDraftIdFor, longTextsIn, createPage, localizePage, openLiveDraft, pageTranslationStatus, restoreItemStates, sanitizeSectionOverlay, transitionPage, updatePage, validateSection, type Page, type Section, type SectionType, MAX_PAGE_SECTIONS, PAGE_STATUSES, SECTION_TYPES } from './cmsService.js';
import { askersOfWaiting } from './pageExperimentsService.js';
import { analyticsEventsRetainedSince, pathVisitorsInWindows } from '../analytics/analyticsService.js';
import { pageSlugOfPath } from './pagePath.js';
import { queueContentApproval } from './contentApproval.js';
import { addToRelease, createRelease, readRelease, submitRelease } from './releaseService.js';
import { CMS_SECTION_FIELDS, fieldAt } from './cmsSectionFields.js';
import { sampleItem } from './componentDesign.js';
import { listComponents, listComponentVersions } from './componentStore.js';
import { getRelease, MAX_RELEASE_ITEMS, RELEASE_ITEM_KINDS, type ReleaseAbout, type SiteRelease } from './releaseStore.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { runOrgScopeSubject } from '../../host/accessControlService.js';
import { actingPersonOnce } from '../../host/actingRun.js';
import { assertEffectAllowed, currentEffectContext } from '../../host/runEffectContext.js';
import { currentPageChecks, pageChecksAfterSubmit } from '../../host/pageCheckPort.js';
import { readPageAsVisitor } from './visitorPage.js';
import { cleanTries, keepSimulatedVisit, MAX_PAGES_EACH, MAX_VISITORS, onlyWordsOnPage, SCREENS, SIMULATED_VISITORS_TOGGLE, takeTry, TASK_MAX, TRIES_PER_HOUR, VISITOR_TYPES } from './simulatedVisitStore.js';
import { writeDraftPageDescription, writeDraftPageSeo } from '../../host/draftPageDescription.js';

/** ADR 1369 D1 — how many pages one search returns at most. */
const FIND_PAGES_MAX = 200;
/** ADR 1369 — "falling visits": these many days against the same number before, on a page
 *  that had enough visitors for the difference to mean something. */
const VISIT_WINDOW_DAYS = 28;
const VISITS_BEFORE_MIN = 100;

/** Visitors of each page by its slug, before and now. Null when part of the time was not
 *  kept: a purge would read as a fall. */
async function visitsBySlug(tenantId: string, orgId: string): Promise<Map<string, { before: number; now: number }> | null> {
  const at = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();
  const from = at(2 * VISIT_WINDOW_DAYS);
  const kept = await analyticsEventsRetainedSince(tenantId);
  if (kept && kept > from) return null;
  const mid = at(VISIT_WINDOW_DAYS);
  const [before, now] = await pathVisitorsInWindows(tenantId, orgId, [[from, mid], [mid, at(0)]]);
  const out = new Map<string, { before: number; now: number }>();
  for (const [key, paths] of [['before', before!], ['now', now!]] as const) {
    for (const [path, n] of paths) {
      const slug = pageSlugOfPath(path);
      if (slug) (out.get(slug) ?? out.set(slug, { before: 0, now: 0 }).get(slug)!)[key] += n;
    }
  }
  return out;
}

const rowsOf = (v: unknown, max = MAX_RELEASE_ITEMS): Record<string, unknown>[] => (Array.isArray(v) ? v : []).filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null).slice(0, max);
/** What a run says about its release: text cut to size, codes kept as codes. */
function aboutOf(changes: unknown, leftOut: unknown, checks: unknown): ReleaseAbout | undefined {
  const text = (v: unknown, max: number): string => str(v).replace(/\s+/g, ' ').trim().slice(0, max);
  const checked = new Map(rowsOf(checks).map((c) => [str(c.pageId), c]));
  const about: ReleaseAbout = {
    changes: rowsOf(changes).map((c) => {
      const found = checked.get(str(c.draftId));
      const n = (k: string): Record<string, number> => (typeof found?.[k] === 'number' ? { [k]: found[k] } : {});
      return { pageId: text(c.pageId, 200), title: text(c.title, 200), reason: text(c.reason, 400), ...n('toFix'), ...n('warnings'), ...n('unknown') };
    }),
    leftOut: rowsOf(leftOut).map((c) => ({ pageId: text(c.pageId, 200), title: text(c.title, 200), reason: text(c.reason, 60).replace(/[^a-z_]/g, '') })),
  };
  return about.changes.length + about.leftOut.length > 0 ? about : undefined;
}

/** ADR 1369 P4 — the sections a workflow may write from a brief, and the fields it fills.
 *  Only words. Left out: pictures, records and links, which a brief does not hold, and
 *  quotes and prices, which must never be made up. Kinds and limits come from
 *  `cmsSectionFields.ts`. `items` names a list and the fields of one entry. */
const DRAFTABLE: Partial<Record<SectionType, { use: string; words: string[]; items?: [string, string[]] }>> = {
  hero: { use: 'the first thing on the page', words: ['heading', 'subheading', 'ctaLabel'] },
  richText: { use: 'a passage of text', words: ['heading', 'lede', 'text'] },
  columns: { use: 'two to six short points side by side', words: ['heading', 'lede'], items: ['columns', ['title', 'text']] },
  faq: { use: 'questions and answers', words: ['heading', 'lede'], items: ['items', ['q', 'a']] },
  cta: { use: 'a closing invitation with one button', words: ['heading', 'subheading', 'label'] },
};
/** The field a button's address goes in. */
const BUTTON_LINK: Partial<Record<SectionType, { label: string; url: string }>> = { hero: { label: 'ctaLabel', url: 'ctaUrl' }, cta: { label: 'label', url: 'url' } };
interface GuideWords { max: number; needed?: true; marks?: true }
function draftGuide(): Record<string, unknown> {
  const word = (type: string, path: string): GuideWords => {
    const f = fieldAt(type, path);
    if (!f || (f.kind !== 'text' && f.kind !== 'rich')) throw new Error(`${type}.${path} is not a text field`);
    return { max: f.max, ...('needed' in f && f.needed ? { needed: true } : {}), ...(f.kind === 'rich' ? { marks: true } : {}) };
  };
  return Object.fromEntries(Object.entries(DRAFTABLE).map(([type, d]) => {
    const [list, names] = d.items ?? [];
    const held = list ? (CMS_SECTION_FIELDS as Record<string, Record<string, { kind: string; cap?: number }>>)[type]?.[list] : undefined;
    return [type, {
      use: d.use,
      words: Object.fromEntries(d.words.map((w) => [w, word(type, w)])),
      ...(list && names ? { list: { name: list, cap: held?.cap, words: Object.fromEntries(names.map((n) => [n, word(type, `${list}/0/${n}`)])) } } : {}),
      ...(BUTTON_LINK[type as SectionType] ? { button: BUTTON_LINK[type as SectionType] } : {}),
    }];
  }));
}

export function buildCmsSurface(scope: BundleScope): FeatureSurface {
  const tenantId = scope.tenantId;
  // ADR 0205 CMSGAP-1 — whose translator grant applies: the person this run acts for,
  // or the run that started this sub-workflow. Nobody behind it: no grant to look up.
  const behind = actingPersonOnce(scope);
  const translatorGrant = async (orgId: string) => {
    const who = await behind();
    return who ? getLocaleGrant(tenantId, orgId, who.subject) : null;
  };
  // ADR 1368 D4 — everything written through this surface is a run's or an agent's work.
  const agent = { ...(scope.runId ? { runId: scope.runId } : {}), ...(scope.agentProfileId ? { agentId: scope.agentProfileId } : {}) };
  /** Persist through the validated write path (validateSections enforces locale ≠ base and
   *  re-sanitizes), same as an editor save. Pinned to the version that was read. */
  const saveDraftSections = (page: Page, sections: unknown[], baseLocale: string): Promise<Page | null> =>
    updatePage(tenantId, page.orgId, page.pageId, { sections, baseLocale }, scope.runId ?? 'workflow', {
      expectedVersion: page.version,
      agent,
      // ADR 0836 D2 — draft-only, decided on the row the CAS swaps (a
      // publish does not bump `version`, so the pin cannot see it).
      authorize: async (current) => assertDraft(current),
    });
  const assertDraft = (page: Page): void => {
    if (page.status !== 'draft') {
      throw new OpenwopError('validation_error', `Only DRAFT pages are node-editable (status: \`${page.status}\`).`, 409, { status: page.status });
    }
  };
  /** ADR 0205 CMSGAP-1 — a translator grant covers locale overlays and nothing else. */
  const refuseTranslator = async (orgId: string): Promise<void> => {
    if (await translatorGrant(orgId)) {
      throw new OpenwopError('forbidden_scope', 'Your translator grant covers locale overlays only.', 403, {});
    }
  };

  // ADR 1366 — a run may prepare a release and send it for review. It never publishes one.
  const needFeature = async (feature: string): Promise<void> => {
    const on = await resolveOne(feature, { tenantId, ...(scope.actingUserId ? { userId: scope.actingUserId } : {}) });
    if (!on?.enabled) throw Object.assign(new Error(`feature '${feature}' is not enabled for this tenant`), { code: 'host_capability_disabled', capability: `host.sample.${feature}` });
  };
  const needReleases = (): Promise<void> => needFeature('cms-site-releases');
  const actor = scope.actingUserId ?? scope.runId ?? 'workflow';
  const releaseView = async (r: SiteRelease): Promise<Record<string, unknown>> => {
    const { problems } = await readRelease(r);
    return {
      releaseId: r.releaseId, name: r.name, state: r.state, items: r.items, problems, ...(r.look ? { siteStyles: true } : {}), ...(r.about ? { about: r.about } : {}),
      ...(r.scheduledAt ? { scheduledAt: r.scheduledAt } : {}), ...(r.liveAt ? { liveAt: r.liveAt } : {}), ...(r.note ? { note: r.note } : {}),
    };
  };

  const placeable = async (orgId: string): Promise<Record<string, unknown>[]> => {
    const [rows, versions] = await Promise.all([listComponents(tenantId, orgId), listComponentVersions(tenantId, orgId)]);
    return rows.flatMap((c) => {
      // What is published, not what someone is still editing.
      const design = c.retired ? undefined : versions.find((v) => v.componentId === c.componentId && v.version === c.version)?.design;
      return design ? [{ ref: c.componentId, version: c.version, name: c.name, fields: design.fields, variants: design.variants.map(({ id, label }) => ({ id, label })), data: { ref: c.componentId, version: c.version, items: [sampleItem(design)] } }] : [];
    });
  };

  return {
    // ── ADR 1366 P6 ─────────────────────────────────────────────────────────
    // `releaseId` comes from the caller's run, so a second delivery finds the release it made.
    createRelease: async (args) => {
      const orgId = str(args.orgId);
      await needReleases();
      await refuseTranslator(orgId);
      assertEffectAllowed('cms-write', 'cms.create-release');
      const releaseId = optStr(args.releaseId);
      if (releaseId && !/^rel-[A-Za-z0-9._:-]{1,200}$/.test(releaseId)) throw new OpenwopError('validation_error', '`releaseId` must start with `rel-`.', 400, { field: 'releaseId' });
      const about = aboutOf(args.changes, args.leftOut, args.checks);
      return releaseView(await createRelease(tenantId, orgId, { name: str(args.name), ...(releaseId ? { releaseId } : {}), ...(about ? { about } : {}) }, actor));
    },
    addToRelease: async (args) => {
      const orgId = str(args.orgId);
      await needReleases();
      await refuseTranslator(orgId);
      assertEffectAllowed('cms-write', 'cms.add-to-release');
      const kind = RELEASE_ITEM_KINDS.find((k) => k === args.kind);
      if (args.kind !== undefined && !kind) throw new OpenwopError('validation_error', `\`kind\` must be one of: ${RELEASE_ITEM_KINDS.join(', ')}.`, 400, { field: 'kind' });
      return releaseView(await addToRelease(tenantId, orgId, str(args.releaseId), { pageId: str(args.pageId), ...(kind ? { kind } : {}) }, actor));
    },
    getRelease: async (args) => {
      await needReleases();
      const r = await getRelease(tenantId, str(args.orgId), str(args.releaseId));
      return { release: r ? await releaseView(r) : null };
    },
    // One approval for all of it. A release this run already sent comes back as it is.
    submitRelease: async (args) => {
      const orgId = str(args.orgId);
      await needReleases();
      await refuseTranslator(orgId);
      assertEffectAllowed('cms-write', 'cms.submit-release');
      const at = optStr(args.at);
      const known = await getRelease(tenantId, orgId, str(args.releaseId));
      if (known?.state === 'in_review' && known.submittedBy === actor) return releaseView(known);
      const cause = scope.actingUserId ? undefined : runOrgScopeSubject(scope);
      return releaseView(await submitRelease(tenantId, orgId, str(args.releaseId), actor, {
        ...(at ? { at } : {}), ...(scope.actingUserId ? {} : { byRun: cause ? { causedBy: cause } : {} }),
      }));
    },

    // ADR 1365 — the components a run may place. `data` is one of each, ready for
    // `addSection` with type `component`. Making a component stays with people.
    // ADR 1369 P4 — what a workflow may put on a page it drafts from a brief.
    draftGuide: async () => ({ sections: draftGuide(), maxSections: MAX_PAGE_SECTIONS }),
    listComponents: async (args) => {
      await needFeature('cms-components');
      return { components: await placeable(str(args.orgId)) };
    },

    // ADR 1369 D1 — ADR-1316's checks on a page as it is now. `clear` needs every check to
    // have been made and none to need a fix: "could not check" is never a pass. No `subject`,
    // for the reason `submitPage` gives.
    checkPage: async (args) => {
      const orgId = str(args.orgId);
      const pageId = str(args.pageId);
      if (!(await getStoredPage(tenantId, orgId, pageId))) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId });
      const checks = await currentPageChecks({ tenantId, orgId, pageId });
      const results = checks?.results ?? [];
      const at = (level: string): number => results.filter((r) => r.level === level).length;
      const [toFix, warnings, unknown] = [at('fix'), at('warn'), at('unknown')];
      return {
        pageId, checked: checks !== null, clear: checks !== null && toFix === 0 && unknown === 0,
        toFix, warnings, unknown, results, ...(checks ? { version: checks.version } : {}),
      };
    },

    // ── ADR 1377 item 20 — simulated visitors ───────────────────────────────
    // Who can be played and how far a run may go, a page as a visitor reads it, and the
    // result. Reading a page changes nothing; no form is ever sent.
    // All ask for `workspace:write` in this organisation (`feature.ts`): a run that may
    // not keep its result is refused here, before any AI is paid for.
    // The floor on who may (`orgPolicy`) looks at the organisation a call names, and lets a
    // call that names none through: so these two do not run without one.
    visitorGuide: async (args) => {
      if (!str(args.orgId)) throw new OpenwopError('validation_error', '`orgId` is required.', 400, { field: 'orgId' });
      await needFeature(SIMULATED_VISITORS_TOGGLE);
      return { visitors: VISITOR_TYPES, screens: SCREENS, maxVisitors: MAX_VISITORS, maxPages: MAX_PAGES_EACH, taskMax: TASK_MAX };
    },
    // Asked once a run, before the AI is. It counts the try, whatever comes of it. A replay
    // is given the whole recorded step and does not get here; were it to, it may not ask the
    // AI anything new, so it does not count. A branch asks again, so that one counts.
    startSimulatedVisit: async (args) => {
      if (!str(args.orgId)) throw new OpenwopError('validation_error', '`orgId` is required.', 400, { field: 'orgId' });
      await needFeature(SIMULATED_VISITORS_TOGGLE);
      const allowed = currentEffectContext()?.replaying === true || (await takeTry(tenantId));
      return { allowed, perHour: TRIES_PER_HOUR };
    },
    readAsVisitor: async (args) => {
      await needFeature(SIMULATED_VISITORS_TOGGLE);
      return { reading: await readPageAsVisitor({ tenantId, orgId: str(args.orgId), pageId: str(args.pageId), screen: args.screen === 'mobile' ? 'mobile' : 'desktop' }) };
    },
    keepSimulatedVisit: async (args) => {
      const orgId = str(args.orgId);
      const pageId = str(args.pageId);
      await needFeature(SIMULATED_VISITORS_TOGGLE);
      assertEffectAllowed('cms-write', 'cms.keep-simulated-visit');
      if (!(await getStoredPage(tenantId, orgId, pageId))) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId });
      const visitId = str(args.visitId);
      if (!/^sim-[A-Za-z0-9._:-]{1,200}$/.test(visitId)) throw new OpenwopError('validation_error', '`visitId` must start with `sim-`.', 400, { field: 'visitId' });
      const task = str(args.task).trim().slice(0, TASK_MAX);
      if (!task) throw new OpenwopError('validation_error', '`task` is required.', 400, { field: 'task' });
      const tries = await onlyWordsOnPage(cleanTries(args.tries), (id, screen) => readPageAsVisitor({ tenantId, orgId, pageId: id, screen }));
      const kept = await keepSimulatedVisit({ visitId, tenantId, orgId, pageId, version: Math.trunc(Number(args.version) || 0), task, tries });
      return { stored: true, visitId: kept.visitId };
    },

    // ── ADR 1369 D1 ─────────────────────────────────────────────────────────
    // Pages of any status by status, tag, age and translation state. Titles and
    // states, never section bodies. `truncated` says when more pages matched.
    findPages: async (args) => {
      const orgId = str(args.orgId);
      const status = optStr(args.status);
      if (status && !PAGE_STATUSES.some((s) => s === status)) throw new OpenwopError('validation_error', `\`status\` must be one of: ${PAGE_STATUSES.join(', ')}.`, 400, { field: 'status' });
      const locale = optStr(args.locale);
      const localeState = optStr(args.localeState);
      const states = ['missing', 'current', 'outdated', 'unknown'] as const;
      const wanted = states.find((s) => s === localeState);
      if (localeState && (!wanted || !locale)) throw new OpenwopError('validation_error', '`localeState` must be missing, current, outdated or unknown, and needs `locale`.', 400, { field: 'localeState' });
      const days = typeof args.notEditedInDays === 'number' && args.notEditedInDays > 0 ? args.notEditedInDays : undefined;
      const before = days === undefined ? undefined : new Date(Date.now() - days * 86_400_000).toISOString();
      const drop = typeof args.visitsDownByPercent === 'number' && args.visitsDownByPercent > 0 ? Math.min(args.visitsDownByPercent, 100) : undefined;
      const visits = drop === undefined ? null : await visitsBySlug(tenantId, orgId);
      if (drop !== undefined && !visits && !before) throw new OpenwopError('conflict', `Visits are not kept for ${2 * VISIT_WINDOW_DAYS} days here, so a fall cannot be measured.`, 409, { reason: 'visits_not_kept' });
      const falls = (page: Page): boolean => {
        const v = page.status === 'published' ? visits?.get(page.slug) : undefined;
        return drop !== undefined && v !== undefined && v.before >= VISITS_BEFORE_MIN && v.now <= v.before * (1 - drop / 100);
      };
      const tag = optStr(args.tag)?.toLowerCase();
      const limit = typeof args.limit === 'number' && args.limit >= 1 ? Math.min(Math.floor(args.limit), FIND_PAGES_MAX) : FIND_PAGES_MAX;
      const matches: Page[] = [];
      for (const page of await listPages(tenantId, orgId)) {
        if (status && page.status !== status) continue;
        if (tag && !(page.tags ?? []).some((x) => x.toLowerCase() === tag)) continue;
        // Old, or losing visitors: either is enough when both are asked for.
        if ((before || drop !== undefined) && !(before && page.updatedAt < before) && !falls(page)) continue;
        if (wanted && locale && !((await pageTranslationStatus(page, [locale])).counts[locale]?.[wanted] ?? 0)) continue;
        matches.push(page);
      }
      matches.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.pageId.localeCompare(b.pageId)); // oldest edit first
      return {
        pages: matches.slice(0, limit).map((p) => ({
          pageId: p.pageId, slug: p.slug, title: p.title, status: p.status, updatedAt: p.updatedAt, tags: p.tags ?? [],
          ...(p.draftOf ? { draftOf: p.draftOf } : {}),
          ...(visits?.has(p.slug) ? { visits: visits.get(p.slug) } : {}),
        })),
        found: matches.length,
        truncated: matches.length > limit,
        ...(drop !== undefined ? { visitsKnown: visits !== null } : {}),
      };
    },

    // The separate draft of a live page (ADR 1356). One per page: the same one comes back
    // on a second call, and on a replay.
    openLiveDraft: async (args) => {
      const orgId = str(args.orgId);
      await refuseTranslator(orgId);
      assertEffectAllowed('cms-write', 'cms.open-live-draft');
      const { draft, created } = await openLiveDraft(tenantId, orgId, str(args.pageId), scope.runId ?? 'workflow');
      return { pageId: draft.pageId, draftOf: draft.draftOf, title: draft.title, status: draft.status, created };
    },

    // ADR 1369 P3 — one page's changes from a run, into the page's draft. `version` is the
    // live page the changes were written for. A draft that somebody else opened is theirs:
    // the page is left out, so their unfinished words never go live with a run's.
    applyPageEdit: async (args) => {
      const orgId = str(args.orgId);
      const pageId = str(args.pageId);
      await refuseTranslator(orgId);
      assertEffectAllowed('cms-write', 'cms.apply-page-edit');
      const live = await getStoredPage(tenantId, orgId, pageId);
      if (!live || live.draftOf) return { applied: false, reason: 'not_found' };
      if (live.status !== 'published') return { applied: false, reason: 'not_live' };
      const maker = scope.runId ?? 'workflow';
      const prior = await getStoredPage(tenantId, orgId, liveDraftIdFor(pageId));
      if (prior && prior.createdBy !== maker) return { applied: false, reason: 'draft_open' };
      if (live.release) return { applied: false, reason: 'in_release' };
      if (!prior && live.version !== args.version) return { applied: false, reason: 'changed_since' };
      const wanted = new Map(rowsOf(args.sections, MAX_PAGE_SECTIONS).map((s) => [str(s.sectionId), s.data]));
      const { baseLocale } = await getContentLanguageSettings(tenantId, orgId);
      let changed = 0;
      const edit = (page: Page): Section[] => page.sections.map((s) => {
        const data = wanted.get(s.sectionId);
        if (s.ref || typeof data !== 'object' || data === null || !SECTION_TYPES.includes(s.type as SectionType)) return s;
        const next = { ...s.data, ...sanitizeSectionOverlay(s.type, data as Record<string, unknown>, { stored: s.data }) };
        if (JSON.stringify(next) === JSON.stringify(s.data)) return s;
        changed += 1;
        return { ...s, data: next };
      });
      // Tried before a draft is opened, so a page with nothing to change gets none.
      edit(live);
      if (changed === 0) return { applied: false, reason: 'no_change' };
      const { draft } = await openLiveDraft(tenantId, orgId, pageId, maker);
      if (draft.createdBy !== maker) return { applied: false, reason: 'draft_open' };
      const saved = await saveDraftSections(draft, edit(draft), baseLocale);
      return saved ? { applied: true, draftId: draft.pageId } : { applied: false, reason: 'not_found' };
    },

    // Add one validated section to a draft. `sectionId` comes from the caller's run, so a
    // second delivery finds the section it already added.
    addSection: async (args) => {
      const orgId = str(args.orgId);
      const pageId = str(args.pageId);
      await refuseTranslator(orgId);
      assertEffectAllowed('cms-write', 'cms.add-section');
      const sectionId = str(args.sectionId);
      if (!/^sec:[A-Za-z0-9._:-]{1,200}$/.test(sectionId)) throw new OpenwopError('validation_error', '`sectionId` must start with `sec:`.', 400, { field: 'sectionId' });
      const after = optStr(args.afterSectionId);
      const { baseLocale } = await getContentLanguageSettings(tenantId, orgId);
      const section: Section = { ...validateSection({ type: args.type, data: args.data }, baseLocale, tenantId), sectionId };
      for (let attempt = 0; ; attempt += 1) {
        const page = await getStoredPage(tenantId, orgId, pageId);
        if (!page) return { added: false, reason: 'not_found' };
        if (page.sections.some((s) => s.sectionId === sectionId)) return { added: true, sectionId, pageId };
        assertDraft(page);
        if (page.sections.length >= MAX_PAGE_SECTIONS) return { added: false, reason: 'page_full' };
        const at = after ? page.sections.findIndex((s) => s.sectionId === after) : page.sections.length - 1;
        if (after && at < 0) return { added: false, reason: 'section_not_found' };
        try {
          const saved = await saveDraftSections(page, [...page.sections.slice(0, at + 1), section, ...page.sections.slice(at + 1)], baseLocale);
          return saved ? { added: true, sectionId, pageId } : { added: false, reason: 'not_found' };
        } catch (err) {
          if (attempt === 0 && err instanceof OpenwopError && err.code === 'conflict') continue;
          throw err;
        }
      }
    },

    // The search title and description of a draft. What happened to each is returned.
    setPageSeo: async (args) => {
      const orgId = str(args.orgId);
      await refuseTranslator(orgId);
      assertEffectAllowed('cms-write', 'cms.set-page-seo');
      const title = optStr(args.title);
      const description = optStr(args.description);
      const done = await writeDraftPageSeo({
        tenantId, orgId, pageId: str(args.pageId), actor: scope.runId ?? 'workflow', replace: args.replace === true,
        ...(title ? { title } : {}), ...(description ? { description } : {}),
      });
      if (!done) throw Object.assign(new Error('this host has no search settings for pages (the publishing feature is absent)'), { code: 'host_capability_missing', capability: 'host.sample.publishing' });
      return done;
    },

    // Create a DRAFT page (ADR 0162) from a Campaign Studio landing-page draft. The
    // service sanitizes every section + enforces slug uniqueness; status is 'draft'
    // (never published here). A deterministic pageId deduplicates one run/node;
    // replay serving belongs to the executor, with this write seam as backstop.
    createDraftPage: async (args) => {
      // ADR 0205 CMSGAP-1 — a translator grant is overlay-only on every path;
      // page creation authors base content.
      if (await translatorGrant(str(args.orgId))) {
        throw new OpenwopError('forbidden_scope', 'Your translator grant covers locale overlays only.', 403, {});
      }
      // Coupled with the publisher's manifest classification (ADR 0162 correction).
      // After the existing translator refusal, before the first durable write.
      assertEffectAllowed('cms-write', 'cms.create-draft-page');
      const slug = optStr(args.slug);
      const pageId = optStr(args.pageId);
      const page = await createPage({
        tenantId,
        orgId: str(args.orgId),
        title: str(args.title) || 'Untitled campaign page',
        sections: args.sections,
        createdBy: scope.runId ?? 'workflow',
        agent,
        longText: 'keep', // one long text must not lose the whole page: `longTexts` below names it
        ...(slug ? { slug } : {}),
        ...(pageId ? { pageId } : {}),
      });
      // GEN-02 — a generated search description. It fills an empty slot on a DRAFT
      // only (see `seedDraftPageDescription`), and what happened is returned so the
      // caller can say it: `set`, `kept`, `none`, `unavailable`, or `failed` when the
      // store refused it. The page exists either way; a refused description never
      // fails or undoes the page. Absent from the result when none was given.
      const description = optStr(args.metaDescription);
      let metaDescription: string | undefined;
      if (description) {
        try {
          metaDescription = await writeDraftPageDescription({ tenantId, orgId: page.orgId, pageId: page.pageId, actor: scope.runId ?? 'workflow', description });
        } catch {
          metaDescription = 'failed';
        }
      }
      const long = longTextsIn(page);
      return { pageId: page.pageId, slug: page.slug, status: page.status, title: page.title, ...(metaDescription ? { metaDescription } : {}), ...(long.length > 0 ? { longTexts: long } : {}), ...(page.leftOut ? { leftOut: page.leftOut } : {}) };
    },

    // A DRAFT/in-review page's RAW sections (base data + overlay locales) so a
    // workflow can edit-then-submit (ADR 0204 C6). A tenant-scoped run reads
    // like an org member with `workspace:read` — members already see drafts;
    // the §F guard protects ANONYMOUS delivery, which stays published-only.
    getDraftPage: async (args) => {
      const page = await getStoredPage(tenantId, str(args.orgId), str(args.pageId));
      if (!page) return { page: null };
      // ADR 0861 D6 — per-section translation status over the org's locales, so a
      // localizer can target OUTDATED overlays (base text changed since), not only
      // missing ones. Read-only; the published read (`getPage`) stays data-only.
      const settings = await getContentLanguageSettings(tenantId, page.orgId);
      const status = await pageTranslationStatus(page, settings.supportedLocales);
      return {
        page: {
          pageId: page.pageId,
          slug: page.slug,
          title: page.title,
          status: page.status,
          version: page.version,
          ...(page.draftOf ? { draftOf: page.draftOf } : {}),
          sections: page.sections.map((s) => ({
            sectionId: s.sectionId,
            sectionType: s.type,
            data: s.data,
            locales: Object.keys(s.localizations ?? {}),
            // ADR 1100 — a shared-section reference carries `data: {}`; say so, so a
            // reader (the Accessibility Reviewer) never mistakes it for empty content.
            ...(s.ref ? { shared: true } : {}),
            ...(status.sections[s.sectionId] ? { translationStatus: status.sections[s.sectionId] } : {}),
          })),
        },
      };
    },

    // ── Governed write verbs (ADR 0204 C6) ──────────────────────────────────
    // Draft-only + submit-only, per the uniform write-surface policy (commerce
    // createOrder, documents createDraftDocument, email createDraftCampaign):
    // a node can DRAFT and SUBMIT; it can NEVER publish — publish stays a human
    // action (route or ApprovalsInbox). `publish-page` was explicitly REJECTED
    // by the Phase-C architecture review.

    // Overlay a DRAFT page's section with a per-locale translation (or patch
    // its base data). Draft-only — mirrors the route-level "editors edit
    // drafts" gate; sanitized through the SAME overlay cleaner as any save.
    updateSectionDraft: async (args) => {
      const orgId = str(args.orgId);
      const pageId = str(args.pageId);
      const sectionId = str(args.sectionId);
      const locale = optStr(args.locale);
      // ADR 0205 CMSGAP-1 — the run owner's translator grant applies HERE too:
      // a granted member driving this verb through a workflow is narrowed to
      // their locales' overlays, exactly as on the HTTP editor path. A run with
      // nobody behind it carries no member identity ⇒ no grant ⇒ unchanged.
      const grant = await translatorGrant(orgId);
      if (grant && (!locale || !grant.locales.includes(locale))) {
        throw new OpenwopError('forbidden_scope', `Your translator grant is limited to [${grant.locales.join(', ')}] locale overlays.`, 403, { grantedLocales: grant.locales });
      }
      // ADR 0836 D10 (`CMS2WF-5`) — a locale overlay written through a run is the
      // tail of machine translation, which the route (`translate-section`) and the
      // chat tool both refuse while `cms-localization` is OFF. The seam's own
      // toggle gate skips always-on `cms`, so the check lives here, at the store.
      if (locale) {
        const loc = await resolveOne('cms-localization', { tenantId, ...(scope.actingUserId ? { userId: scope.actingUserId } : {}) });
        if (!loc?.enabled) {
          // The seam's own refusal shape (`host/featureSurfaces.ts` gate), so a
          // node sees the same `host_capability_disabled` it gets for any OFF feature.
          throw Object.assign(
            new Error("feature 'cms-localization' is not enabled for this tenant — locale overlays cannot be written"),
            { code: 'host_capability_disabled', capability: 'host.sample.cms-localization' },
          );
        }
      }
      // ADR 0592 §1 (CMSL-1) — this verb is a read-modify-write over the FULL
      // sections array, so it is version-PINNED like an editor save: without
      // the pin, an overlay a human wrote inside the read→write window was
      // silently clobbered. On a conflict the whole read+checks+apply runs
      // ONCE more against the fresh page (bounded retry); a second conflict
      // propagates as the typed 409 (fail honest, never fail silent).
      for (let attempt = 0; ; attempt += 1) {
        const page = await getStoredPage(tenantId, orgId, pageId);
        if (!page) return { updated: false, reason: 'not_found' };
        if (page.status !== 'draft') {
          throw new OpenwopError('validation_error', `Only DRAFT pages are node-editable (status: \`${page.status}\`).`, 409, { status: page.status });
        }
        const section = page.sections.find((s) => s.sectionId === sectionId);
        if (!section || !SECTION_TYPES.includes(section.type as SectionType)) return { updated: false, reason: 'section_not_found' };
        // ADR 0836 D10 (`CMS2WF-4`) — a shared-section reference renders the
        // SHARED content, so a write into its own `data` was kept by nothing and
        // reported `updated:true`. Refuse with the protocol lane's typed 409.
        if (section.ref) {
          throw new OpenwopError('conflict', 'This section inherits a shared section; detach it in the editor before writing its content.', 409, { sectionId, sharedSectionId: section.ref.sharedSectionId });
        }
        const raw = (typeof args.data === 'object' && args.data !== null ? args.data : {}) as Record<string, unknown>;
        // ADR 1038 D8 — a locale overlay's list-item states come from the base
        // (a drafted translation turns "waiting" into prose, which the cleaner drops).
        const cleaned = sanitizeSectionOverlay(section.type, locale ? restoreItemStates(section.data, raw, section.type) : raw,
          locale ? { stored: section.localizations?.[locale], source: section.data } : { stored: section.data });
        if (Object.keys(cleaned).length === 0) return { updated: false, reason: 'empty' };
        const settings = await getContentLanguageSettings(tenantId, orgId);
        const sections = page.sections.map((s) => {
          if (s.sectionId !== sectionId) return s;
          // ADR 0592 §3 — a run/agent-written locale overlay is MACHINE-drafted
          // (no human typed it): stamp durable provenance at the writer so the
          // reviewer can tell it from a human translation. Base-data patches
          // carry no per-locale stamp (the stamp is overlay provenance).
          if (locale) {
            return {
              ...s,
              localizations: { ...(s.localizations ?? {}), [locale]: cleaned },
              aiDrafted: { ...(s.aiDrafted ?? {}), [locale]: new Date().toISOString() },
            };
          }
          return { ...s, data: { ...s.data, ...cleaned } };
        });
        try {
          const saved = await saveDraftSections(page, sections, settings.baseLocale);
          return { updated: !!saved, ...(locale ? { locale } : {}) };
        } catch (err) {
          if (attempt === 0 && err instanceof OpenwopError && err.code === 'conflict') continue;
          throw err;
        }
      }
    },

    // Submit a DRAFT for review — the SAME owner as the submit route
    // (queueContentApproval): the shared `content-publish` approval row is queued
    // UNCONDITIONALLY (chat-first-port C1 — ONE decision path); the node NEVER
    // bypasses the human gate. No auto-translate sweep here (a chain translates
    // explicitly).
    submitPage: async (args) => {
      const orgId = str(args.orgId);
      const pageId = str(args.pageId);
      // ADR 0205 CMSGAP-1 — translators cannot transition status, on any path.
      if (await translatorGrant(orgId)) {
        throw new OpenwopError('forbidden_scope', 'Your translator grant covers locale overlays only — an editor submits the page.', 403, {});
      }
      const updated = await transitionPage(tenantId, orgId, pageId, 'submit', scope.runId ?? 'workflow');
      if (!updated) return { submitted: false, reason: 'not_found' };
      // ADR 0859 D3/D4 — the run's ACTOR is the submitter (told of the decision). A
      // member who merely CAUSED an actorless run is recorded apart, as a cause: it
      // only NARROWS (separation of duties refuses on it), which is all
      // `runOrgScopeSubject` permits — it is never a notice recipient (code grade
      // CMSA2CD-1). Without it a manager could launder a self-approval through a run.
      const cause = scope.actingUserId ? undefined : runOrgScopeSubject(scope);
      await queueContentApproval(tenantId, orgId, updated, `Publish CMS page "${updated.title}" (submitted by a workflow)`, {
        ...(scope.actingUserId ? { submittedBy: scope.actingUserId } : {}),
        causedBy: [...(cause ? [cause] : []), ...(await askersOfWaiting(updated, true))],
        notify: true,
      });
      // ADR-1316 P1 — the pre-publish check results. Null: not checked. No `subject`: this
      // output is recorded in the run, which others can read, so a form of another org
      // stays `unknown` here even when the run's person could read it.
      const checks = await pageChecksAfterSubmit({ tenantId, orgId, pageId });
      return { submitted: true, status: updated.status, pageId: updated.pageId, checks };
    },

    // ADR 1154 D8 — the org's pages created by the given runs (ids, titles and
    // status only), so the campaign launch run finds the landing pages its channel
    // runs drafted (a draft page records its run as `createdBy`). Read-only; drafts
    // are already visible to members.
    listPagesCreatedBy: async (args) => {
      const runIds = new Set((Array.isArray(args.runIds) ? args.runIds : []).filter((r): r is string => typeof r === 'string' && r.length > 0));
      if (runIds.size === 0) return { pages: [] };
      const pages = await listPages(tenantId, str(args.orgId));
      return {
        pages: pages
          .filter((p) => runIds.has(p.createdBy))
          .map((p) => ({ pageId: p.pageId, slug: p.slug, title: p.title, status: p.status })),
      };
    },

    // Published pages for an org (titles/slugs/status — not section bodies).
    listPages: async (args) => {
      const pages = await listPages(tenantId, str(args.orgId));
      return {
        pages: pages
          .filter((p) => p.status === 'published')
          .map((p) => ({ pageId: p.pageId, slug: p.slug, title: p.title, status: p.status })),
      };
    },

    // A published page resolved for the requested locale (exact → language-family
    // → base, RFC 0103 §C). `locale` defaults to the org's baseLocale. Published-
    // only; sections carry resolved `data` with NO `localizations` leaked.
    //
    // UX_UPGRADE-content R2 (CMS2-B2) — this used to hand-roll the resolution
    // with a bare `resolveSection`, which broke it in two ways at once. It is
    // the ONE delivery path that skipped `localizePage`; every HTTP lane
    // (`routes.ts`, `contentProtocolRoutes.ts`, `publishingService.ts` ×2) goes
    // through it.
    //
    //  - It bypassed the ADR 0205 D2 locale-WITHHOLDING gate. `setLocalePublish
    //    State(…, 'draft')` tells an admin the locale is held back from
    //    delivery — and it was, from anonymous visitors, while models and
    //    chains were served the unreviewed machine translation as the site's
    //    copy. The AI lane was the only consumer reading withheld content.
    //  - It echoed the REQUESTED locale back as the RESOLVED one.
    //    `resolveSection` is total (no match → base payload), and nothing
    //    checked the tag against `supportedLocales`, so asking for `de` on a
    //    page with no German returned `{ locale: 'de', … }` carrying English.
    //    A model reads that as "this page is already translated."
    //
    // `localizePage` does both correctly and returns the locale actually
    // negotiated. Never reintroduce a second resolution path here.
    getPage: async (args) => {
      const orgId = str(args.orgId);
      const slug = str(args.slug);
      const hit = await getPublishedBySlug(tenantId, orgId, slug);
      if (!hit) return { page: null, locale: null };
      const settings = await getContentLanguageSettings(tenantId, orgId);
      const { page, locale } = localizePage(hit.page, optStr(args.locale) ?? null, settings);
      return {
        locale,
        page: {
          slug: page.slug,
          title: page.title,
          sections: page.sections.map((s) => ({
            sectionId: s.sectionId,
            sectionType: s.type,
            data: s.data,
          })),
        },
      };
    },
  };
}
