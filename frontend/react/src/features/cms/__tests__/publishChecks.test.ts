/**
 * ADR 0828 phase 3 — the checks before Publish: a to-do marker blocks, missing
 * search and social settings and untranslated sections warn, and each finding
 * points at where it is fixed.
 *
 * Sabotage-witnessed (/grade-tests w17): breaking the TODO regex, scanning the
 * whole page instead of each section, emitting the "no to-dos" ok always (or as
 * a warn), flipping the author/description/social warns to ok, dropping the
 * null-search-record guard, the withheld-locale skip, the per-locale count, or
 * the title trim each turn a case red.
 *
 * ADR 1100 D3: the accessibility check reads the RESOLVED sections (a shared
 * reference carries `data: {}`), points a picture ref `<id>#<n>` at its section,
 * and a shared section that could not be read makes the check incomplete, never
 * "passed". Re-probed wave 119 (`w119g4-pc-*`): ignoring `resolvedSections`, the
 * `#<n>` split, either `sharedUnread` branch and the a11y ok line each red a case.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { publishChecks, type PublishCheck } from '../publishChecks.js';
import i18n from '../../../i18n/index.js';
import { starterSection } from '../sectionStarters.js';
import { isUnfinished } from '../sectionNeeds.js';
import type { Page } from '../cmsClient.js';
import type { FormSectionState } from '../useFormSectionStates.js';

const page = (over: Partial<Page> = {}): Page => ({
  pageId: 'p1', title: 'Launch post', slug: 'launch', status: 'draft', version: 1, updatedAt: '2026-10-05T00:00:00Z',
  sections: [
    { sectionId: 'sec:a', type: 'richText', data: { heading: 'Intro', text: 'Hello' } },
    { sectionId: 'sec:b', type: 'richText', data: { heading: 'Examples', text: '[TODO: one concrete example.]' } },
  ],
  ...over,
});
const opts = { baseLocale: 'en', locales: ['en'] };
const byId = (checks: ReturnType<typeof publishChecks>, id: string) => checks.find((c) => c.id === id);

describe('publishChecks', () => {
  it('a [TODO] marker anywhere in a section blocks, and points at that section', () => {
    const checks = publishChecks(page(), { noindex: false, metaDescription: 'Fine.' }, opts);
    expect(byId(checks, 'todo:sec:b')).toMatchObject({ level: 'block', sectionId: 'sec:b', fixOn: 'section' });
    expect(byId(checks, 'todo:sec:a')).toBeUndefined();
    expect(byId(checks, 'todo')).toBeUndefined();
  });

  // Sabotage: a starter without its marker, or one the server would refuse, reds this.
  it('a section added from the picker starts complete in shape, and cannot go live unedited', () => {
    for (const locale of ['en', 'es', 'fr', 'pt-BR']) {
      const t = i18n.getFixedT(locale, 'cms') as Parameters<typeof starterSection>[1];
      for (const type of ['hero', 'richText', 'cta', 'columns', 'faq', 'quotes'] as const) {
        const made = starterSection(type, t);
        expect(isUnfinished(made), `${locale} ${type}`).toBe(false);
        expect(byId(publishChecks(page({ sections: [made] }), null, opts), `todo:${made.sectionId}`), `${locale} ${type}`).toMatchObject({ level: 'block' });
        const words = JSON.stringify(made.data).match(/"(?:heading|subheading|text|label|ctaLabel|title|q|a|quote|name|role)":"[^"]*"/g) ?? [];
        for (const w of words) expect(w, `${locale} ${type}`).toContain('"[TODO: ');
        expect(words.length, `${locale} ${type}`).toBeGreaterThanOrEqual(2);
      }
      expect((starterSection('columns', t).data as { columns: unknown[] }).columns).toHaveLength(3);
    }
  });

  it('no to-dos is a passed check, not silence', () => {
    const p = page({ sections: [{ sectionId: 'sec:a', type: 'richText', data: { text: 'Done.' } }] });
    expect(byId(publishChecks(p, null, opts), 'todo')).toMatchObject({ level: 'ok' });
  });

  it('a post without an author, description or social image warns about each, on the Page tab', () => {
    const checks = publishChecks(page({ kind: 'post' }), { noindex: false }, opts);
    expect(byId(checks, 'author')).toMatchObject({ level: 'warn', fixOn: 'page' });
    expect(byId(checks, 'description')).toMatchObject({ level: 'warn', fixOn: 'page' });
    expect(byId(checks, 'social')).toMatchObject({ level: 'warn', fixOn: 'page' });
  });

  it('an unread search record makes no claim about it', () => {
    const checks = publishChecks(page({ kind: 'post' }), null, opts);
    expect(byId(checks, 'description')).toBeUndefined();
    expect(byId(checks, 'social')).toBeUndefined();
  });

  it('counts untranslated sections per locale, and skips a withheld locale', () => {
    // sec:a is translated to es and sec:b is not, so `count` (1) and `total` (2)
    // differ: with both untranslated, counting every section read the same.
    const base = page();
    const sections = base.sections.map((s) => (s.sectionId === 'sec:a' ? { ...s, localizations: { es: { text: 'Hola' } } } : s));
    const p = page({ sections, localePublishState: { fr: 'draft' } });
    const checks = publishChecks(p, null, { baseLocale: 'en', locales: ['en', 'es', 'fr'] });
    expect(byId(checks, 'locale:es')).toMatchObject({ level: 'warn', values: { locale: 'es', count: 1, total: 2 } });
    expect(byId(checks, 'locale:fr')).toBeUndefined();
  });

  it('an empty title blocks', () => {
    expect(byId(publishChecks(page({ title: '  ' }), null, opts), 'title')).toMatchObject({ level: 'block', fixOn: 'page' });
  });

  // ADR 1100 D3 — a shared-section reference carries `data: {}`, so the raw list
  // hid its pictures; the check reads the resolved sections. Sabotage: ignore
  // `resolvedSections` → the first expectation goes red.
  it('the accessibility check reads the RESOLVED sections, so a shared section\'s pictures count', () => {
    const p = page({ sections: [{ sectionId: 'sec:ref', type: 'image', data: {}, ref: { sharedSectionId: 'sh1' } }] });
    const resolvedSections = [{ sectionId: 'sec:ref', type: 'image' as const, data: { token: 'tok:x', alt: '' } }];
    expect(byId(publishChecks(p, null, { ...opts, resolvedSections }), 'a11y')).toMatchObject({ level: 'warn', sectionId: 'sec:ref' });
    expect(byId(publishChecks(p, null, opts), 'a11y')).toMatchObject({ level: 'ok' });
  });

  it('a picture ref inside a section (`<id>#<n>`) points the fix at the section', () => {
    const p = page({ sections: [{ sectionId: 'c1', type: 'columns', data: { columns: [{ imageToken: 't1', alt: 'ok' }, { imageToken: 't2', alt: '' }] } }] });
    // One finding, for the second picture only (`c1#2`); the first has its alt.
    expect(byId(publishChecks(p, null, opts), 'a11y')).toMatchObject({ level: 'warn', sectionId: 'c1', values: { count: 1 } });
  });

  it('an unread shared section makes the check incomplete, never passed', () => {
    const p = page({ sections: [{ sectionId: 'sec:ref', type: 'image', data: {}, ref: { sharedSectionId: 'sh1' } }] });
    expect(byId(publishChecks(p, null, { ...opts, sharedUnread: true }), 'a11y')).toMatchObject({ level: 'warn', key: 'checkA11yIncomplete' });
  });

  it('issues found while a shared section is unread are flagged as not all there are', () => {
    const p = page({ sections: [{ sectionId: 'i1', type: 'image', data: { token: 't', alt: '' } }, { sectionId: 'r1', type: 'image', data: {}, ref: { sharedSectionId: 'sh' } }] });
    const checks = publishChecks(p, null, { ...opts, sharedUnread: true });
    expect(byId(checks, 'a11y')).toMatchObject({ level: 'warn', key: 'checkA11y' });
    expect(byId(checks, 'a11y-incomplete')).toMatchObject({ level: 'warn', key: 'checkA11yIncomplete' });
  });

  // ── PAG-12 — buttons that lead nowhere, and whether visits are counted ──
  const withButtons = (sections: Page['sections']): Page => page({ sections });

  it('a button with words and no link warns, and points at its section', () => {
    const checks = publishChecks(withButtons([
      { sectionId: 'sec:cta', type: 'cta', data: { label: 'Start now', url: '' } },
      { sectionId: 'sec:ok', type: 'cta', data: { label: 'Read more', url: '/docs' } },
    ]), null, opts);
    expect(byId(checks, 'deadbutton:sec:cta')).toEqual({ id: 'deadbutton:sec:cta', level: 'warn', key: 'checkDeadButton', values: { count: 1 }, sectionId: 'sec:cta', fixOn: 'section' });
    expect(byId(checks, 'deadbutton:sec:ok')).toBeUndefined();
    expect(byId(checks, 'buttons'), 'one dead button: no "all buttons have a link"').toBeUndefined();
  });

  it('a hero counts each of its two buttons; a link that is only spaces is no link', () => {
    const checks = publishChecks(withButtons([
      { sectionId: 'sec:hero', type: 'hero', data: { heading: 'Hi', ctaLabel: 'Buy', ctaUrl: '   ', ctaLabel2: 'Tour' } },
    ]), null, opts);
    expect(byId(checks, 'deadbutton:sec:hero')).toMatchObject({ level: 'warn', values: { count: 2 } });
  });

  it('a hero whose picture is a form is not a link, and a button with no words is not a button', () => {
    const checks = publishChecks(withButtons([
      { sectionId: 'sec:form', type: 'hero', data: { heading: 'Hi', visual: 'form', ctaLabel: 'Send' } },
      { sectionId: 'sec:plain', type: 'hero', data: { heading: 'Hi', ctaUrl: '/x' } },
      { sectionId: 'sec:text', type: 'richText', data: { label: 'Not a button', text: 'x' } },
    ]), null, opts);
    expect(checks.filter((c) => c.id.startsWith('deadbutton:'))).toEqual([]);
    expect(byId(checks, 'buttons'), 'no buttons at all: nothing to confirm').toBeUndefined();
  });

  it('every button linked is a passed check with the count', () => {
    const checks = publishChecks(withButtons([
      { sectionId: 'sec:hero', type: 'hero', data: { heading: 'Hi', ctaLabel: 'Buy', ctaUrl: 'https://shop.example/x', ctaLabel2: 'Tour', ctaUrl2: '#tour' } },
      { sectionId: 'sec:cta', type: 'cta', data: { label: 'Start', url: '/start' } },
    ]), null, opts);
    expect(byId(checks, 'buttons')).toEqual({ id: 'buttons', level: 'ok', key: 'checkButtonsOk', values: { count: 3 } });
  });

  it('a shared section is read through its resolved content; its finding names no section it cannot open', () => {
    const p = withButtons([{ sectionId: 'sec:shared', type: 'cta', data: {}, ref: { sharedSectionId: 'sh1' } }]);
    expect(publishChecks(p, null, opts).filter((c) => c.id.startsWith('deadbutton:')), 'a reference carries no data of its own').toEqual([]);
    const resolved = publishChecks(p, null, { ...opts, resolvedSections: [{ sectionId: 'sec:shared', type: 'cta', data: { label: 'Start', url: '' } }] });
    expect(byId(resolved, 'deadbutton:sec:shared')).toMatchObject({ level: 'warn', sectionId: 'sec:shared', fixOn: 'section' });
    const foreign = publishChecks(p, null, { ...opts, resolvedSections: [{ sectionId: 'sec:elsewhere', type: 'cta', data: { label: 'Start', url: '' } }] });
    expect(byId(foreign, 'deadbutton:sec:elsewhere')).toEqual({ id: 'deadbutton:sec:elsewhere', level: 'warn', key: 'checkDeadButton', values: { count: 1 } });
  });

  it('says whether visits are counted only when that is known', () => {
    expect(byId(publishChecks(page(), null, { ...opts, measured: false }), 'measured')).toEqual({ id: 'measured', level: 'warn', key: 'checkNotMeasured' });
    expect(byId(publishChecks(page(), null, { ...opts, measured: true }), 'measured')).toEqual({ id: 'measured', level: 'ok', key: 'checkMeasuredOk' });
    expect(byId(publishChecks(page(), null, opts), 'measured')).toBeUndefined();
  });

  // ── PAG-12 — a form section whose form is not published ──
  it('a draft or missing form warns at its section; an unreadable one says it could not be checked', () => {
    const p = page({ sections: [
      { sectionId: 'sec:a', type: 'form', data: { formId: 'f1' } },
      { sectionId: 'sec:b', type: 'form', data: { formId: 'f2' } },
      { sectionId: 'sec:c', type: 'hero', data: { heading: 'Hi', visual: 'form', formId: 'f3' } },
      { sectionId: 'sec:d', type: 'form', data: { formId: 'f4' } },
    ] });
    const checks = publishChecks(p, null, { ...opts, formStates: new Map([['sec:a', 'draft'], ['sec:b', 'missing'], ['sec:c', 'unknown'], ['sec:d', 'published']]) });
    expect(byId(checks, 'form:sec:a')).toEqual({ id: 'form:sec:a', level: 'warn', key: 'checkFormDraft', sectionId: 'sec:a', fixOn: 'section' });
    expect(byId(checks, 'form:sec:b')).toMatchObject({ level: 'warn', key: 'checkFormMissing' });
    expect(byId(checks, 'form:sec:c')).toMatchObject({ level: 'warn', key: 'checkFormUnchecked' });
    expect(byId(checks, 'form:sec:d')).toBeUndefined();
    expect(byId(checks, 'forms'), 'not every form is sound').toBeUndefined();
  });

  it('every form published is a passed check; no forms, or states still loading, say nothing', () => {
    const p = page({ sections: [{ sectionId: 'sec:a', type: 'form', data: { formId: 'f1' } }] });
    expect(byId(publishChecks(p, null, { ...opts, formStates: new Map([['sec:a', 'published']]) }), 'forms')).toEqual({ id: 'forms', level: 'ok', key: 'checkFormsOk' });
    expect(publishChecks(p, null, opts).filter((c) => c.id.startsWith('form')), 'still loading').toEqual([]);
    expect(publishChecks(page(), null, { ...opts, formStates: new Map() }).filter((c) => c.id.startsWith('form')), 'no form sections').toEqual([]);
    // A state for a section this page does not have is not this page's finding.
    expect(publishChecks(page(), null, { ...opts, formStates: new Map([['sec:gone', 'draft']]) }).filter((c) => c.id.startsWith('form'))).toEqual([]);
  });

  // ── PAG-12 — a button that leads to a page visitors cannot open ──
  const SITE = [
    { slug: 'pricing', status: 'published' as const, title: 'Pricing' },
    { slug: 'beta', status: 'draft' as const, title: 'Beta programme' },
    { slug: 'old', status: 'archived' as const, title: '  ' },
    { slug: 'launch', status: 'draft' as const, title: 'Launch post' },
  ];
  const linking = (...urls: string[]): Page => page({ sections: urls.map((url, i) => ({ sectionId: `sec:${i}`, type: 'cta' as const, data: { label: 'Go', url } })) });
  const links = (p: Page, extra: object = {}) => publishChecks(p, null, { ...opts, sitePages: SITE, ...extra }).filter((c) => c.id.startsWith('link:'));

  it('a link to an unpublished page of this site warns with the page\'s title, at its section', () => {
    expect(links(linking('/p/beta'))).toEqual([{ id: 'link:sec:0:beta', level: 'warn', key: 'checkLinkUnpublished', values: { target: 'Beta programme' }, sectionId: 'sec:0', fixOn: 'section' }]);
    // A page with no title is named by its address; a query or fragment does not hide the page.
    expect(links(linking('/p/old?ref=nav#top'))).toMatchObject([{ key: 'checkLinkUnpublished', values: { target: 'old' } }]);
  });

  it('a link to a page this site does not have warns with the address', () => {
    expect(links(linking('/p/nowhere/'))).toEqual([{ id: 'link:sec:0:nowhere', level: 'warn', key: 'checkLinkNoPage', values: { target: 'nowhere' }, sectionId: 'sec:0', fixOn: 'section' }]);
    expect(links(linking('/p/caf%C3%A9'))).toMatchObject([{ values: { target: 'café' } }]);
  });

  it('says nothing about a published page, the page itself, other addresses, or when the pages are not loaded', () => {
    expect(links(linking('/p/pricing', '/p/launch', '/', '/docs/start', '/p/pricing/extra', 'https://other.example/p/beta', '#beta', '/p/%E0%A4%A'))).toEqual([]);
    expect(publishChecks(linking('/p/beta'), null, opts).filter((c) => c.id.startsWith('link:')), 'no page list: no claim').toEqual([]);
  });

  it('a hero\'s two buttons to the same page are one finding; a form hero\'s button is not a link', () => {
    const hero = page({ sections: [
      { sectionId: 'sec:h', type: 'hero', data: { heading: 'Hi', ctaLabel: 'A', ctaUrl: '/p/beta', ctaLabel2: 'B', ctaUrl2: '/p/beta#x' } },
      { sectionId: 'sec:f', type: 'hero', data: { heading: 'Hi', visual: 'form', ctaLabel: 'Send', ctaUrl: '/p/beta' } },
    ] });
    expect(links(hero).map((c) => c.id)).toEqual(['link:sec:h:beta']);
  });

  it('reads a shared section\'s button through its resolved content', () => {
    const p = page({ sections: [{ sectionId: 'sec:s', type: 'cta', data: {}, ref: { sharedSectionId: 'sh1' } }] });
    expect(links(p)).toEqual([]);
    expect(links(p, { resolvedSections: [{ sectionId: 'sec:s', type: 'cta', data: { label: 'Go', url: '/p/beta' } }] }).map((c) => c.id)).toEqual(['link:sec:s:beta']);
  });
});

// ── ADR-1316 P1 — the server runs the same checks (`publishing/pageChecks.ts`) for a
// page submitted by an agent or through the API. Both sides answer ONE case table.
interface SharedCase {
  name: string; page: Pick<Page, 'title' | 'slug' | 'sections'>; resolvedSections: Page['sections']; seo: { metaDescription?: string };
  baseLocale: string; locales: string[]; formStates: Record<string, FormSectionState>; sitePages: Pick<Page, 'slug' | 'status' | 'title'>[]; redirectsFrom?: string[]; measured: boolean; livePictures?: string[];
  expected: Record<string, unknown>[];
}
const SHARED = (JSON.parse(readFileSync(join(process.cwd(), '../../backend/typescript/test/fixtures/page-check-cases.json'), 'utf8')) as { cases: SharedCase[] }).cases;
/** The server's words for a level: `block` is `fix`, and "could not be checked" is `unknown`. */
const serverLevel = (c: PublishCheck): string => (c.level === 'block' ? 'fix' : c.key === 'checkFormUnchecked' ? 'unknown' : c.level);

describe('the server and the editor give the same answers', () => {
  it.each(SHARED.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const checks = publishChecks({ ...page(), ...c.page }, { noindex: false, ...c.seo }, { ...c, livePictures: new Set(c.livePictures), formStates: new Map(Object.entries(c.formStates)) });
    expect(checks.map((x) => ({ ...x, level: serverLevel(x) }))).toEqual(c.expected);
  });

  // Sabotage: block on such a note whatever the editor knows of the live page.
  it('on a page that is or was live, a note in a translation is a suggestion: the server knows whether readers see it', () => {
    const c = SHARED.find((x) => x.name.includes('a note in a stored language says which'))!;
    const { livePictures: _known, ...rest } = c;
    const level = (extra: object): string | undefined => publishChecks({ ...page(), ...c.page }, c.seo as never, { ...rest, ...extra, formStates: new Map() }).find((x) => x.id === 'todo:c:es')?.level;
    expect([level({}), level({ livePictures: new Set() })]).toEqual(['warn', 'block']);
  });

  it('every check the editor makes has a case in the shared table', () => {
    const src = readFileSync(join(process.cwd(), 'src/features/cms/publishChecks.ts'), 'utf8');
    const keys = new Set([...src.matchAll(/'(check[A-Z]\w+)'/g)].map((m) => m[1]!));
    // Only the browser can hold a page whose shared sections it has not read: the server's read either lands or throws.
    expect(keys.delete('checkA11yIncomplete')).toBe(true);
    expect([...keys].sort()).toEqual([...new Set(SHARED.flatMap((c) => c.expected.map((r) => String(r.key))))].sort());
  });
});
