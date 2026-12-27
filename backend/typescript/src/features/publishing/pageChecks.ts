/**
 * The pre-publish checks, on the server (ADR-1316 P1, Campaign Studio PAG-12).
 *
 * The editor's checklist runs in the browser (`frontend/react/src/features/cms/
 * publishChecks.ts` + `cmsA11y.ts`), so a page submitted by an agent or through the
 * API was never checked. `pageCheckResults` is the same rules over the same page:
 * same ids, same text keys, same values. Both sides run ONE case table,
 * `backend/typescript/test/fixtures/page-check-cases.json`
 * (`publishing-route.test.ts` here, `publishChecks.test.ts` there), so a rule
 * changed on one side only turns a test red.
 *
 * Three findings are the server's alone: a [TODO] inside a shared section (the editor
 * reads only the page's own text), a shared section that was deleted, and a page over
 * the size limit once its shared sections are in it. `publishing-route.test.ts` has them.
 *
 * Levels: the browser's `block` is `fix` here; a finding that says "this could not
 * be checked" is `unknown` here and a warning there. The browser also has states
 * for data still loading. The server has none: a read that fails throws, and the
 * caller reports "not checked".
 *
 * Nothing here blocks a publish. The hard stops stay `publishBlockers` and
 * `assertResolvedPageFits` in cms.
 */
import { isDeepStrictEqual } from 'node:util';
import { assertOrgScope } from '../../host/accessControlService.js';
import { checkContentA11y, type ContentA11yModel } from '../../host/contentA11y.js';
import { resolveToggle } from '../../host/featureToggles/service.js';
import type { PageCheckRequest, PageCheckResult, PageChecks } from '../../host/pageCheckPort.js';
import { publicFormPort, type FormPublishState } from '../../host/publicFormPort.js';
import { OpenwopError } from '../../types.js';
import {
  getContentLanguageSettings, getPage, HERO_VISUALS, listPages, PAGE_SECTIONS_MAX_BYTES, recordPageChecks,
  resolvedPageOversize, resolveSharedRefs, TODO_MARKER,
  type Page, type Section,
} from '../cms/cmsService.js';
import { getSeo, type PageSeo } from './publishingService.js';

type Data = Record<string, unknown>;
/** The parts of a page the rules read (the shared case table supplies exactly these). */
export type CheckedPage = Pick<Page, 'title' | 'slug' | 'kind' | 'authorId' | 'localePublishState'> & { sections: readonly Section[] };

export interface PageCheckInputs {
  /** The page's sections with shared-section references replaced by their content. */
  resolvedSections: readonly Section[];
  seo: Partial<Pick<PageSeo, 'metaDescription' | 'ogImageToken'>>;
  baseLocale: string;
  /** The base locale and the others the org publishes in. */
  locales: readonly string[];
  /** Per section that shows a form: whether that form is published. */
  formStates: ReadonlyMap<string, FormPublishState>;
  /** Every page of the org. */
  sitePages: ReadonlyArray<Pick<Page, 'slug' | 'status' | 'title'>>;
  /** Visits to this workspace's public pages are counted. */
  measured: boolean;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const text = (v: unknown): string => str(v).trim();
const isRecord = (v: unknown): v is Data => v !== null && typeof v === 'object' && !Array.isArray(v);

function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (isRecord(v)) Object.values(v).forEach((x) => strings(x, out));
  return out;
}

function isEmptySection(s: Section): boolean {
  if (s.ref) return false;
  if (s.type === 'richText') return !text(s.data.text) && !text(s.data.heading);
  if (s.type === 'image') return !text(s.data.token);
  if (s.type === 'hero') return !text(s.data.heading);
  return false;
}

/** A section's buttons that have words, with where each leads ('' = nowhere). A hero
 *  whose picture is a form uses its button to send that form, so it is not a link. */
function buttonsOf(s: Section): string[] {
  const d = s.data;
  const pairs: Array<[unknown, unknown]> = s.type === 'cta' ? [[d.label, d.url]]
    : s.type === 'hero' && d.visual !== 'form' ? [[d.ctaLabel, d.ctaUrl], [d.ctaLabel2, d.ctaUrl2]] : [];
  return pairs.filter(([label]) => text(label) !== '').map(([, url]) => text(url));
}

/** The slug a link to one of this site's pages names (`/p/<slug>`), else null. */
function sitePageSlugOf(href: string): string | null {
  const m = /^\/p\/([^/?#]+)\/?(?:[?#].*)?$/.exec(href);
  if (!m) return null;
  try { return decodeURIComponent(m[1]!); } catch { return null; }
}

// ── pictures and links for the accessibility rules (twin of `cmsA11y.ts`) ──

const A11Y_MAX_DEPTH = 4;
const pictureOf = (o: Data): string => str(o.token) || str(o.imageToken);

function nestedAlts(value: unknown, out: string[], depth: number): void {
  if (depth > A11Y_MAX_DEPTH) return;
  const visit = (child: unknown): void => {
    if (isRecord(child) && pictureOf(child)) out.push(str(child.alt));
    nestedAlts(child, out, depth + 1);
  };
  if (Array.isArray(value)) value.forEach(visit);
  else if (isRecord(value)) Object.values(value).forEach(visit);
}

/** The description of every picture a section shows, in document order. */
function pictureAlts(s: Section): string[] {
  const d = s.data;
  const out: string[] = [];
  if (s.type === 'hero') {
    // Only the chosen visual is shown; with none chosen, a picture means `image`.
    const visual = (HERO_VISUALS as readonly string[]).includes(str(d.visual)) ? str(d.visual) : '';
    if ((visual === '' || visual === 'image') && str(d.imageToken)) out.push(str(d.alt));
    const shown = visual && visual !== 'image' ? d[visual] : undefined;
    if (isRecord(shown)) {
      if (pictureOf(shown)) out.push(str(shown.alt));
      nestedAlts(shown, out, 1);
    }
    return out;
  }
  if (s.type === 'richText' ? d.visual === 'image' && str(d.imageToken) : pictureOf(d)) out.push(str(d.alt));
  nestedAlts(d, out, 0);
  return out;
}

/** Issue refs are plain section ids: the result names a section, not a picture. */
function a11yModel(sections: readonly Section[]): ContentA11yModel {
  const images: ContentA11yModel['images'] = [];
  const links: ContentA11yModel['links'] = [];
  for (const s of sections) {
    const ref = s.sectionId;
    for (const alt of pictureAlts(s)) images.push({ alt, ref });
    if (s.type === 'hero') {
      if (str(s.data.ctaUrl)) links.push({ text: str(s.data.ctaLabel), ref });
      if (str(s.data.ctaUrl2)) links.push({ text: str(s.data.ctaLabel2), ref });
    } else if (s.type === 'cta' && str(s.data.url)) {
      links.push({ text: str(s.data.label), ref });
    }
  }
  return { images, headings: [], links };
}

// ── the rules ───────────────────────────────────────────────────────────────

/** Pure. Order is the checklist's order. */
export function pageCheckResults(page: CheckedPage, input: PageCheckInputs): PageCheckResult[] {
  const out: PageCheckResult[] = [];
  const at = (sectionId: string): Pick<PageCheckResult, 'sectionId' | 'fixOn'> => ({ sectionId, fixOn: 'section' });

  if (!page.title.trim()) out.push({ id: 'title', level: 'fix', key: 'checkNoTitle', fixOn: 'page' });
  // The resolved sections: a shared section's text reaches readers like the page's own.
  const todo = input.resolvedSections.filter((s) => strings(s.data).some((x) => TODO_MARKER.test(x)));
  for (const s of todo) out.push({ id: `todo:${s.sectionId}`, level: 'fix', key: 'checkTodo', ...at(s.sectionId) });
  if (todo.length === 0) out.push({ id: 'todo', level: 'ok', key: 'checkTodoOk' });

  for (const s of page.sections.filter(isEmptySection)) out.push({ id: `empty:${s.sectionId}`, level: 'warn', key: 'checkEmptySection', ...at(s.sectionId) });
  if (page.sections.length === 0) out.push({ id: 'nosections', level: 'warn', key: 'checkNoSections' });
  // Delivery drops a shared section that no longer exists, so readers see nothing there.
  const resolvedIds = new Set(input.resolvedSections.map((s) => s.sectionId));
  for (const s of page.sections) {
    if (s.ref && !resolvedIds.has(s.sectionId)) out.push({ id: `shared:${s.sectionId}`, level: 'warn', key: 'checkSharedMissing', ...at(s.sectionId) });
  }
  const bytes = resolvedPageOversize(page, input.resolvedSections);
  if (bytes !== null) out.push({ id: 'size', level: 'fix', key: 'checkTooLarge', values: { kb: Math.ceil(bytes / 1000), limit: PAGE_SECTIONS_MAX_BYTES / 1000 } });

  // Buttons are read from the resolved sections, so a shared section's count too.
  let buttons = 0;
  let deadTotal = 0;
  for (const s of input.resolvedSections) {
    const urls = buttonsOf(s);
    const dead = urls.filter((u) => u === '').length;
    buttons += urls.length;
    deadTotal += dead;
    if (dead > 0) out.push({ id: `deadbutton:${s.sectionId}`, level: 'warn', key: 'checkDeadButton', values: { count: dead }, ...at(s.sectionId) });
  }
  if (buttons > 0 && deadTotal === 0) out.push({ id: 'buttons', level: 'ok', key: 'checkButtonsOk', values: { count: buttons } });

  const bySlug = new Map(input.sitePages.map((p) => [p.slug, p]));
  for (const s of input.resolvedSections) {
    const slugs = new Set(buttonsOf(s).map(sitePageSlugOf));
    for (const slug of slugs) {
      if (slug === null || slug === page.slug) continue;
      const target = bySlug.get(slug);
      if (target?.status === 'published') continue;
      out.push({
        id: `link:${s.sectionId}:${slug}`, level: 'warn', key: target ? 'checkLinkUnpublished' : 'checkLinkNoPage',
        values: { target: target?.title.trim() || slug }, ...at(s.sectionId),
      });
    }
  }

  // A section whose form is not published shows nothing on the public page.
  const forms = page.sections.flatMap((s) => { const state = input.formStates.get(s.sectionId); return state ? [{ sectionId: s.sectionId, state }] : []; });
  for (const { sectionId, state } of forms) {
    if (state === 'published') continue;
    out.push({
      id: `form:${sectionId}`, level: state === 'unknown' ? 'unknown' : 'warn',
      key: state === 'draft' ? 'checkFormDraft' : state === 'missing' ? 'checkFormMissing' : 'checkFormUnchecked', ...at(sectionId),
    });
  }
  if (forms.length > 0 && forms.every((f) => f.state === 'published')) out.push({ id: 'forms', level: 'ok', key: 'checkFormsOk' });

  out.push(input.measured ? { id: 'measured', level: 'ok', key: 'checkMeasuredOk' } : { id: 'measured', level: 'warn', key: 'checkNotMeasured' });

  const post = page.kind === 'post';
  if (post) out.push(page.authorId ? { id: 'author', level: 'ok', key: 'checkAuthorOk' } : { id: 'author', level: 'warn', key: 'checkNoAuthor', fixOn: 'page' });

  const count = text(input.seo.metaDescription).length;
  if (count === 0) out.push({ id: 'description', level: 'warn', key: 'checkNoDescription', fixOn: 'page' });
  else if (count > 160) out.push({ id: 'description', level: 'warn', key: 'checkLongDescription', values: { count }, fixOn: 'page' });
  else out.push({ id: 'description', level: 'ok', key: 'checkDescriptionOk', values: { count } });
  if (post) out.push(input.seo.ogImageToken ? { id: 'social', level: 'ok', key: 'checkSocialOk' } : { id: 'social', level: 'warn', key: 'checkNoSocial', fixOn: 'page' });

  const issues = checkContentA11y(a11yModel(input.resolvedSections));
  const first = issues[0]?.nodeRef;
  if (issues.length === 0) out.push({ id: 'a11y', level: 'ok', key: 'checkA11yOk' });
  else out.push({ id: 'a11y', level: 'warn', key: 'checkA11y', values: { count: issues.length }, fixOn: 'section', ...(first ? { sectionId: first } : {}) });

  // A shared section is translated where it is kept, so it does not count here. A
  // withheld locale does not either: its visitors get the base text.
  const own = page.sections.filter((s) => !s.ref);
  for (const locale of input.locales) {
    if (locale === input.baseLocale || page.localePublishState?.[locale] === 'draft') continue;
    const missing = own.filter((s) => !s.localizations?.[locale]).length;
    if (missing > 0) out.push({ id: `locale:${locale}`, level: 'warn', key: 'checkUntranslated', values: { locale, count: missing, total: own.length } });
  }
  return out;
}

// ── reading what the rules need ─────────────────────────────────────────────

/** Another org's form is looked up only for someone who may read that org. */
async function mayReadOrg(tenantId: string, orgId: string, subject: string | undefined): Promise<boolean> {
  if (!subject) return false;
  try {
    await assertOrgScope(tenantId, subject, orgId, 'workspace:read');
    return true;
  } catch (err) {
    if (err instanceof OpenwopError && (err.httpStatus === 403 || err.httpStatus === 404)) return false;
    throw err;
  }
}

async function formStatesOf(sections: readonly Section[], who: PageCheckRequest): Promise<Map<string, FormPublishState>> {
  const states = new Map<string, FormPublishState>();
  for (const s of sections) {
    const formId = text(s.data.formId);
    if (!formId || (s.type !== 'form' && !(s.type === 'hero' && s.data.visual === 'form'))) continue;
    const orgId = text(s.data.orgId) || who.orgId;
    const port = publicFormPort();
    const readable = port && (orgId === who.orgId || await mayReadOrg(who.tenantId, orgId, who.subject));
    states.set(s.sectionId, port && readable ? await port.state(who.tenantId, orgId, formId) : 'unknown');
  }
  return states;
}

/** What the rules need about `page`, except its forms: those depend on who asks. */
async function readInputs(page: Page): Promise<Omit<PageCheckInputs, 'formStates'>> {
  const { tenantId, orgId, pageId } = page;
  const [resolved, seo, settings, sitePages, analytics] = await Promise.all([
    resolveSharedRefs(page), getSeo(tenantId, orgId, pageId), getContentLanguageSettings(tenantId, orgId), listPages(tenantId, orgId),
    // The workspace's toggle, not the asker's: a visit is counted for the workspace, and
    // a kept result must not read as out of date to one reader only. A plan limits the
    // reports, not the counting, so the toggle is all there is to read.
    resolveToggle('analytics', { tenantId }),
  ]);
  return {
    resolvedSections: resolved.sections,
    seo: seo ?? {},
    baseLocale: settings.baseLocale,
    locales: [settings.baseLocale, ...settings.supportedLocales],
    sitePages,
    measured: analytics?.enabled === true,
  };
}

/** The results any reader of the page may see: asked by nobody in particular, so a form
 *  of another org is `unknown`. This is what is kept on the page. */
async function sharedResults(page: Page, inputs: Omit<PageCheckInputs, 'formStates'>): Promise<PageCheckResult[]> {
  const { tenantId, orgId, pageId } = page;
  return pageCheckResults(page, { ...inputs, formStates: await formStatesOf(inputs.resolvedSections, { tenantId, orgId, pageId }) });
}

/** Run the checks on the stored page. The asker gets what they may see; the page keeps
 *  what every reader of it may see. Null: no such page. */
export async function runPageChecks(who: PageCheckRequest): Promise<PageChecks | null> {
  const page = await getPage(who.tenantId, who.orgId, who.pageId);
  if (!page) return null;
  const inputs = await readInputs(page);
  const run = { version: page.version, at: new Date().toISOString() };
  const results = pageCheckResults(page, { ...inputs, formStates: await formStatesOf(inputs.resolvedSections, who) });
  if (who.keep !== false) await recordPageChecks(page, { ...run, results: await sharedResults(page, inputs) });
  return { ...run, results };
}

/** The kept result, or null when it no longer holds (or the page was never checked). A
 *  page's checks also depend on things outside it (its search settings, its forms, the
 *  pages it links to), and none of those moves the page version, so the rules run again
 *  and the kept result is served only if they still say the same. */
export async function lastPageChecks(tenantId: string, orgId: string, pageId: string): Promise<PageChecks | null> {
  const page = await getPage(tenantId, orgId, pageId);
  if (!page) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId });
  const { checks } = page;
  if (!checks || checks.version !== page.version) return null;
  return isDeepStrictEqual(checks.results, await sharedResults(page, await readInputs(page))) ? checks : null;
}
