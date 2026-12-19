/**
 * ADR 1244 — a published CMS page with no hero gets an <h1> in the server
 * prerender: its FIRST section heading. Every other heading stays <h2>; a page
 * with a hero keeps the hero's <h1> as its only one; a post (whose title the
 * prerender adds as the <h1>) is unchanged.
 *
 * PARITY: the SPA's `cms/pageTitleRule.ts` picks the same section, so bots and
 * visitors get the same <h1>. Both functions are called here.
 *
 * Red when (sabotage-witnessed): `pageBodyHtml` ignores `pageTitle`; `head()`
 * defaults to level 2 whatever `opts.pageTitle` says; the rule skips the hero
 * check; either half picks a different section than the other.
 */
import { describe, expect, it } from 'vitest';
import type { Section } from '../src/features/cms/cmsService.js';
import { pageBodyHtml, pageTitleSectionIndex } from '../src/features/publishing/sectionHtml.js';
import { pageTitleSectionIndex as spaPageTitleSectionIndex } from '../../../frontend/react/src/features/cms/pageTitleRule.js';

const sec = (sectionId: string, type: string, data: Record<string, unknown>): Section =>
  ({ sectionId, type, data }) as unknown as Section;

const legal = [
  sec('s0', 'richText', { text: 'Last updated in December.' }),
  sec('s1', 'richText', { heading: 'Privacy Policy', text: 'We keep your data safe.' }),
  sec('s2', 'richText', { heading: 'Cookies', text: 'We use a few.' }),
];
const opts = { assetBase: 'https://example.test' };
const h1s = (html: string): string[] => [...html.matchAll(/<h1[^>]*>(.*?)<\/h1>/g)].map((m) => m[1] ?? '');

describe('ADR 1244 — first section heading is the <h1> on a page with no hero', () => {
  it('the first heading renders as <h1>, the rest stay <h2>', () => {
    const html = pageBodyHtml(legal, { ...opts, pageTitle: true }) ?? '';
    expect(h1s(html)).toEqual(['Privacy Policy']);
    expect(html).toContain('<h1 data-owp-title id="privacy-policy">Privacy Policy</h1>');
    expect(html).toContain('<h2 id="cookies">Cookies</h2>');
  });

  it('a page with a hero keeps the hero as its only <h1>', () => {
    const html = pageBodyHtml([sec('h', 'hero', { heading: 'Welcome' }), ...legal], { ...opts, pageTitle: true }) ?? '';
    expect(h1s(html)).toEqual(['Welcome']);
    expect(html).toContain('<h2 id="privacy-policy">');
  });

  it('without pageTitle (a post, whose title is its <h1>) nothing changes', () => {
    const html = pageBodyHtml(legal, opts) ?? '';
    expect(h1s(html)).toEqual([]);
    expect(html).toContain('<h2 id="privacy-policy">');
  });

  it('any section type with a heading can be the title (a cta here)', () => {
    const cta = pageBodyHtml([sec('x', 'cta', { heading: 'Talk to us', label: 'Go', url: '/contact' })], { ...opts, pageTitle: true }) ?? '';
    expect(h1s(cta)).toEqual(['Talk to us']);
  });

  it.each([
    ['no hero, first heading', legal, 1],
    ['hero present', [sec('h', 'hero', { heading: 'Hi' }), ...legal], -1],
    ['blank heading skipped', [sec('a', 'richText', { heading: '  ' }), ...legal], 2],
    ['no headings', [sec('a', 'richText', { text: 'x' })], -1],
    ['empty faq skipped', [sec('f', 'faq', { heading: 'FAQ', items: [{ q: 'Q', a: '' }] }), ...legal], 2],
    ['filled faq counts', [sec('f', 'faq', { heading: 'FAQ', items: [{ q: 'Q', a: 'A' }] }), ...legal], 0],
    ['empty quotes skipped', [sec('q', 'quotes', { heading: 'Said', items: [{ name: 'x' }] }), ...legal], 2],
    ['form with no form skipped', [sec('m', 'form', { heading: 'Write' }), ...legal], 2],
    ['form with a form counts', [sec('m', 'form', { heading: 'Write', formId: 'f1' })], 0],
    ['empty page', [], -1],
  ])('PARITY with the SPA rule: %s', (_name, sections, expected) => {
    expect(pageTitleSectionIndex(sections)).toBe(expected);
    expect(spaPageTitleSectionIndex(sections)).toBe(expected);
  });
});
