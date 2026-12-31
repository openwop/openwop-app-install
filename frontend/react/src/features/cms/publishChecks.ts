/**
 * The checks run before a page is published or sent for review (ADR 0828
 * phase 3). Pure: the page, its search record and the locale settings in, a
 * list of findings out. A `block` finding stops Publish; a `warn` is shown and
 * can be published past; an `ok` confirms a check passed.
 *
 * Each finding names where to fix it: a section (selected in the workspace)
 * or the Page tab. The labels are i18n keys the dialog resolves.
 */
import { checkContentA11y } from '../../a11y/contentA11y.js';
import { cmsPageToA11yModel, picturesOf, splitA11yRef, undescribedPictures, withoutWords } from './cmsA11y.js';
import { heldTexts, isOverLong } from './cmsSectionFields.js';
import { PAGE_TITLE_MAX } from './TextLimits.js';
import { servedOverlayTags } from './resolvePreviewLocale.js';
import type { Page, Section } from './cmsClient.js';
import type { PageSeo } from '../publishing/publishingClient.js';
import type { FormSectionState } from './useFormSectionStates.js';

export type CheckLevel = 'block' | 'warn' | 'ok';
export interface PublishCheck {
  id: string;
  level: CheckLevel;
  /** i18n key in the `cms` namespace. */
  key: string;
  values?: Record<string, string | number>;
  /** Where to fix it. */
  sectionId?: string;
  fixOn?: 'section' | 'page';
  /** The stored language it is in, when that is not the base text. */
  locale?: string;
  /** The shared section it is written in, which is where it is fixed. */
  sharedSectionId?: string;
}

/** A `[TODO …]` marker left in content, the seed's convention for "the author
 *  still owes this". Matched in any string field, any depth. */
const TODO = /\[TODO\b/i;

function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach((x) => strings(x, out));
  return out;
}

function isEmptySection(s: Section): boolean {
  if (s.ref) return false;
  const d = (s.data ?? {}) as Record<string, unknown>;
  if (s.type === 'richText') return !String(d.text ?? '').trim() && !String(d.heading ?? '').trim();
  if (s.type === 'image') return !String(d.token ?? '').trim();
  if (s.type === 'hero') return !String(d.heading ?? '').trim();
  return false;
}

/** PAG-12 — a button that has its words and no destination: the reader can press it
 *  and nothing happens. The server stores `''` for a link it refused (`safeLink`), so
 *  an empty value is exactly "no working link". A hero whose picture is a form uses
 *  its button to send that form, so it is not a link and is not counted. */
function deadButtons(s: Section): number {
  const d = (s.data ?? {}) as Record<string, unknown>;
  const dead = (label: unknown, url: unknown): boolean => typeof label === 'string' && label.trim() !== '' && !(typeof url === 'string' && url.trim() !== '');
  if (s.type === 'cta') return dead(d.label, d.url) ? 1 : 0;
  if (s.type === 'hero' && d.visual !== 'form') return (dead(d.ctaLabel, d.ctaUrl) ? 1 : 0) + (dead(d.ctaLabel2, d.ctaUrl2) ? 1 : 0);
  return 0;
}

/** PAG-12 — the links a section's buttons carry (non-empty ones). */
function buttonLinks(s: Section): string[] {
  const d = (s.data ?? {}) as Record<string, unknown>;
  const link = (label: unknown, url: unknown): string[] => (typeof label === 'string' && label.trim() && typeof url === 'string' && url.trim() ? [url.trim()] : []);
  if (s.type === 'cta') return link(d.label, d.url);
  if (s.type === 'hero' && d.visual !== 'form') return [...link(d.ctaLabel, d.ctaUrl), ...link(d.ctaLabel2, d.ctaUrl2)];
  return [];
}

/** The slug a link to one of this site's pages names: `/p/<slug>`, with any query or
 *  fragment after it. Null for every other link (another site, a file, the home page). */
export function sitePageSlugOf(href: string): string | null {
  const m = /^\/p\/([^/?#]+)\/?(?:[?#].*)?$/.exec(href);
  if (!m) return null;
  try { return decodeURIComponent(m[1]!); } catch { return null; }
}

/** What the host answers at every site. LOCKSTEP with `isReserved` in the backend's `redirectService.ts`. */
const HOST_ANSWERS = new Set(['/blog', '/robots.txt', '/sitemap.xml', '/llms.txt', '/host', '/v1', '/.well-known', '/assets', '/pod']);
/** An address of one part, `/contact`, that nothing on this site answers: pages are under `/p/`. Null for
 *  every other link, and for what the host, another language of the site or a redirect answers.
 *  LOCKSTEP with the same in the backend's `pageChecks.ts`. */
function emptyAddressOf(href: string, redirectsFrom: readonly string[], locales: readonly string[], pricing: boolean): string | null {
  const m = /^\/([^/?#]+)\/?(?:[?#].*)?$/.exec(href);
  if (!m) return null;
  let part: string;
  try { part = decodeURIComponent(m[1]!); } catch { return null; }
  const at = `/${part}`.toLowerCase();
  const answered = HOST_ANSWERS.has(at) || (at === '/pricing' && pricing) || locales.some((l) => at === `/${l.toLowerCase()}`)
    || redirectsFrom.some((from) => { try { return decodeURIComponent(from).toLowerCase() === at; } catch { return false; } });
  return answered ? null : `/${part}`;
}

/** `resolvedSections` — the page's sections with shared-section references
 *  replaced by their content (`resolveSharedRefs`). The accessibility check reads
 *  them, because a reference carries `data: {}` and its pictures would otherwise
 *  go unchecked (ADR 1100 D3). Absent ⇒ the raw sections. `sharedUnread` — the
 *  shared-section read failed while the page has references, so the check is
 *  incomplete and must not say "passed". `measured` (PAG-12) — whether visits to
 *  this workspace's public pages are counted (the analytics feature is on). Absent
 *  ⇒ not known yet, and then nothing is said either way. `formStates` (PAG-12) —
 *  per section, whether the form it points at is published
 *  (`useFormSectionStates`). Absent ⇒ still loading: nothing is said. `sitePages`
 *  (PAG-12) — this workspace's pages (slug, status, title), to see where a button's
 *  `/p/<slug>` link leads. Absent ⇒ the list is not loaded: nothing is said.
 *  `livePictures` — the undescribed pictures that readers of this page see already. Such a
 *  picture is a suggestion; any other one stops the page. Absent ⇒ not known yet, and then
 *  it is a suggestion and the server decides; so is a note in a translation, which could go
 *  live before the gate read translations. A stored language that no reader is served is not read (`servedOverlayTags`). */
export function publishChecks(page: Page, seo: PageSeo | null, opts: { baseLocale: string; locales: readonly string[]; resolvedSections?: readonly Section[]; sharedUnread?: boolean; measured?: boolean; livePictures?: ReadonlySet<string>; formStates?: ReadonlyMap<string, FormSectionState>; sitePages?: ReadonlyArray<Pick<Page, 'slug' | 'status' | 'title'>>; /** Old addresses whose redirect works. Absent ⇒ not loaded: `/contact` and the like are not judged. */ redirectsFrom?: readonly string[] }): PublishCheck[] {
  const out: PublishCheck[] = [];

  // ── Blockers ──
  if (!page.title.trim()) out.push({ id: 'title', level: 'block', key: 'checkNoTitle', fixOn: 'page' });
  // What readers get: shared sections in place, in every stored language that is served. The server's twin is
  // `publishBlockers` in `cmsService.ts`.
  const withheld = Object.entries(page.localePublishState ?? {}).filter(([, v]) => v === 'draft').map(([l]) => l);
  let notes = 0;
  for (const s of opts.resolvedSections ?? page.sections) {
    const shared = page.sections.find((own) => own.sectionId === s.sectionId)?.ref?.sharedSectionId;
    // A component's design holds no words readers see: its samples are for whoever arranges it.
    const { design: _design, ...data } = s.data ?? {};
    const served = servedOverlayTags(s.localizations, opts.locales, withheld, opts.baseLocale);
    for (const [locale, words] of [[undefined, s.type === 'component' ? data : s.data] as const, ...Object.entries(s.localizations ?? {}).filter(([l]) => served.has(l))]) {
      if (!strings(words).some((x) => TODO.test(x))) continue;
      notes += 1;
      out.push({
        id: `todo:${s.sectionId}${locale ? `:${locale}` : ''}`, level: locale && !opts.livePictures ? 'warn' : 'block', key: 'checkTodo', sectionId: s.sectionId, fixOn: 'section',
        ...(locale ? { locale } : {}), ...(shared ? { sharedSectionId: shared } : {}),
      });
    }
    if (opts.livePictures && picturesOf(s).some((p) => withoutWords(p) && !opts.livePictures!.has(p.token))) {
      notes += 1;
      out.push({ id: `words:${s.sectionId}`, level: 'block', key: 'checkPictureWords', sectionId: s.sectionId, fixOn: 'section', ...(shared ? { sharedSectionId: shared } : {}) });
    }
  }
  if (notes === 0) out.push({ id: 'todo', level: 'ok', key: 'checkTodoOk' });

  // ── Suggestions ──
  const empty = page.sections.filter(isEmptySection);
  for (const s of empty) out.push({ id: `empty:${s.sectionId}`, level: 'warn', key: 'checkEmptySection', sectionId: s.sectionId, fixOn: 'section' });
  // ADR 1377 item 27 — kept whole, or left out for want of room, when nobody was there to ask.
  if (page.title.trim().length > PAGE_TITLE_MAX) out.push({ id: 'long:title', level: 'warn', key: 'checkLongTitle', values: { limit: PAGE_TITLE_MAX }, fixOn: 'page' });
  for (const s of opts.resolvedSections ?? page.sections) {
    const count = [s.data, ...Object.values(s.localizations ?? {})].flatMap((d) => heldTexts(s.type, d)).filter(isOverLong).length;
    if (count > 0) out.push({ id: `long:${s.sectionId}`, level: 'warn', key: 'checkLongText', values: { count }, sectionId: s.sectionId, fixOn: 'section' });
  }
  for (const x of page.leftOut ?? []) {
    out.push({ id: `leftout:${x.sectionId ?? 'page'}:${x.field}`, level: 'warn', key: x.sectionId ? 'checkLeftOut' : 'checkSectionsLeftOut', values: { count: x.count - x.max, limit: x.max }, ...(x.sectionId ? { sectionId: x.sectionId, fixOn: 'section' as const } : {}) });
  }
  if (page.sections.length === 0) out.push({ id: 'nosections', level: 'warn', key: 'checkNoSections' });

  // PAG-12 — buttons that lead nowhere. Read from the resolved sections, so a shared
  // section's button is checked too; the finding points at the section on this page.
  const withButtons = opts.resolvedSections ?? page.sections;
  let buttons = 0; let deadTotal = 0;
  for (const s of withButtons) {
    const d = (s.data ?? {}) as Record<string, unknown>;
    if (s.type === 'cta' && typeof d.label === 'string' && d.label.trim()) buttons += 1;
    if (s.type === 'hero' && d.visual !== 'form') buttons += [d.ctaLabel, d.ctaLabel2].filter((l) => typeof l === 'string' && l.trim()).length;
    const n = deadButtons(s);
    if (n === 0) continue;
    deadTotal += n;
    const onPage = page.sections.some((own) => own.sectionId === s.sectionId);
    out.push({ id: `deadbutton:${s.sectionId}`, level: 'warn', key: 'checkDeadButton', values: { count: n }, ...(onPage ? { sectionId: s.sectionId, fixOn: 'section' as const } : {}) });
  }
  if (buttons > 0 && deadTotal === 0) out.push({ id: 'buttons', level: 'ok', key: 'checkButtonsOk', values: { count: buttons } });

  // PAG-12 — a button that leads to a page of this site that visitors cannot open.
  // The page being published is not counted against itself.
  if (opts.sitePages) {
    const bySlug = new Map(opts.sitePages.map((p) => [p.slug, p]));
    for (const s of withButtons) {
      const onPage = page.sections.some((own) => own.sectionId === s.sectionId);
      const where = onPage ? { sectionId: s.sectionId, fixOn: 'section' as const } : {};
      const seen = new Set<string>();
      for (const href of buttonLinks(s)) {
        const slug = sitePageSlugOf(href);
        if (slug === null || slug === page.slug || seen.has(slug)) continue;
        seen.add(slug);
        const target = bySlug.get(slug);
        if (!target) out.push({ id: `link:${s.sectionId}:${slug}`, level: 'warn', key: 'checkLinkNoPage', values: { target: slug }, ...where });
        else if (target.status !== 'published') out.push({ id: `link:${s.sectionId}:${slug}`, level: 'warn', key: 'checkLinkUnpublished', values: { target: target.title.trim() || slug }, ...where });
      }
      const { redirectsFrom } = opts;
      if (!redirectsFrom) continue;
      const others = opts.locales.filter((l) => l !== opts.baseLocale);
      const pricing = bySlug.get('pricing')?.status === 'published' || page.slug === 'pricing';
      for (const target of new Set(buttonLinks(s).map((href) => emptyAddressOf(href, redirectsFrom, others, pricing)))) {
        if (target !== null) out.push({ id: `link:${s.sectionId}:${target}`, level: 'warn', key: 'checkLinkNoAddress', values: { target }, ...where });
      }
    }
  }

  // PAG-12 — a form section whose form is not published renders NOTHING on the public
  // page, so the page would go live with its lead capture missing.
  if (opts.formStates) {
    let checked = 0; let sound = 0;
    for (const s of page.sections) {
      const state = opts.formStates.get(s.sectionId);
      if (!state) continue;
      checked += 1;
      if (state === 'published') { sound += 1; continue; }
      const key = state === 'draft' ? 'checkFormDraft' : state === 'missing' ? 'checkFormMissing' : 'checkFormUnchecked';
      out.push({ id: `form:${s.sectionId}`, level: 'warn', key, sectionId: s.sectionId, fixOn: 'section' });
    }
    if (checked > 0 && sound === checked) out.push({ id: 'forms', level: 'ok', key: 'checkFormsOk' });
  }

  // PAG-12 — a page nobody is counting visits to cannot show whether it worked.
  if (opts.measured === false) out.push({ id: 'measured', level: 'warn', key: 'checkNotMeasured' });
  else if (opts.measured === true) out.push({ id: 'measured', level: 'ok', key: 'checkMeasuredOk' });

  if (page.kind === 'post') {
    out.push(page.authorId
      ? { id: 'author', level: 'ok', key: 'checkAuthorOk' }
      : { id: 'author', level: 'warn', key: 'checkNoAuthor', fixOn: 'page' });
  }

  if (seo) {
    const desc = (seo.metaDescription ?? '').trim();
    if (!desc) out.push({ id: 'description', level: 'warn', key: 'checkNoDescription', fixOn: 'page' });
    else if (desc.length > 160) out.push({ id: 'description', level: 'warn', key: 'checkLongDescription', values: { count: desc.length }, fixOn: 'page' });
    else out.push({ id: 'description', level: 'ok', key: 'checkDescriptionOk', values: { count: desc.length } });
    if (page.kind === 'post') {
      out.push(seo.ogImageToken
        ? { id: 'social', level: 'ok', key: 'checkSocialOk' }
        : { id: 'social', level: 'warn', key: 'checkNoSocial', fixOn: 'page' });
    }
  }

  // A picture that keeps the page from going live is said by itself.
  const blocked = new Set(opts.livePictures ? [...undescribedPictures(opts.resolvedSections ?? page.sections)].filter((t) => !opts.livePictures!.has(t)) : []);
  const a11y = checkContentA11y(cmsPageToA11yModel(opts.resolvedSections ?? page.sections, blocked));
  // ADR 1100 D3 — a shared section whose content could not be read was not
  // checked, so "passed" would be a claim about pictures nobody looked at.
  if (a11y.length === 0 && opts.sharedUnread) out.push({ id: 'a11y', level: 'warn', key: 'checkA11yIncomplete' });
  else if (a11y.length === 0) out.push({ id: 'a11y', level: 'ok', key: 'checkA11yOk' });
  else {
    const sectionOf = (i: { nodeRef?: string }): string | undefined => (i.nodeRef === undefined ? undefined : splitA11yRef(i.nodeRef).sectionId);
    const firstSection = a11y.map(sectionOf).find((id) => id !== undefined && page.sections.some((s) => s.sectionId === id));
    out.push({
      id: 'a11y', level: 'warn', key: 'checkA11y', values: { count: a11y.length }, fixOn: 'section',
      ...(firstSection ? { sectionId: firstSection } : {}),
    });
    // The issues found are not all there are when a shared section went unread.
    if (opts.sharedUnread) out.push({ id: 'a11y-incomplete', level: 'warn', key: 'checkA11yIncomplete' });
  }

  // Untranslated sections per supported locale (shared refs translate in the
  // shared section, so they do not count here).
  const own = page.sections.filter((s) => !s.ref);
  for (const loc of opts.locales.filter((l) => l !== opts.baseLocale)) {
    if ((page.localePublishState ?? {})[loc] === 'draft') continue; // withheld: visitors get base
    const missing = own.filter((s) => !s.localizations?.[loc]).length;
    if (missing > 0) out.push({ id: `locale:${loc}`, level: 'warn', key: 'checkUntranslated', values: { locale: loc, count: missing, total: own.length } });
  }

  return out;
}
