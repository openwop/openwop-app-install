/**
 * ADR 1244 — a published CMS page with no hero has an <h1>: its FIRST section
 * heading. Every other section heading stays <h2>, the class (so the look) is
 * unchanged, a page with a hero keeps the hero's <h1>, and a page that owns its
 * own <h1> (a post, Pricing) omits `pageTitle` and is unchanged.
 *
 * Sabotage: `SectionTitle` ignoring `PageTitleContext` reds the first case;
 * `RenderSections` ignoring `pageTitle` reds it too; the rule dropping its hero
 * check reds the hero case; removing the `.fp-h2` rule, or the
 * `h1[data-owp-title]` half of any site.css `h2` rule, reds the look cases.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { RenderSections } from '../SectionRenderer.js';
import type { Section } from '../cmsClient.js';

afterEach(() => { cleanup(); });

const sec = (sectionId: string, type: Section['type'], data: Record<string, unknown>): Section => ({ sectionId, type, data });
const legal: Section[] = [
  sec('a', 'richText', { heading: 'Privacy Policy', text: 'We keep your data safe.' }),
  sec('b', 'richText', { heading: 'Cookies', text: 'We use a few.' }),
  sec('c', 'cta', { heading: 'Questions?', label: 'Contact us', url: '/contact' }),
];

function view(sections: Section[], pageTitle = false) {
  return render(<MemoryRouter><RenderSections sections={sections} mode="public" pageTitle={pageTitle} /></MemoryRouter>);
}
const headings = (c: HTMLElement, tag: string) => [...c.querySelectorAll(tag)].map((h) => h.textContent);

describe('ADR 1244 — the first section heading is the page <h1> when there is no hero', () => {
  it('the first heading is an <h1> with the same class; the rest stay <h2>', () => {
    const { container } = view(legal, true);
    expect(headings(container, 'h1')).toEqual(['Privacy Policy']);
    expect(container.querySelector('h1')?.className).toBe('fp-head__title');
    expect(container.querySelector('h1')?.id).toBe('privacy-policy');
    expect(headings(container, 'h2')).toEqual(['Cookies', 'Questions?']);
  });

  it('a page with a hero keeps the hero as its only <h1>', () => {
    const { container } = view([sec('h', 'hero', { heading: 'Welcome' }), ...legal], true);
    expect(headings(container, 'h1')).toEqual(['Welcome']);
    expect(headings(container, 'h2')).toContain('Privacy Policy');
  });

  it('without pageTitle (a page that owns its own <h1>) every section heading stays <h2>', () => {
    const { container } = view(legal);
    expect(headings(container, 'h1')).toEqual([]);
    expect(headings(container, 'h2')).toEqual(['Privacy Policy', 'Cookies', 'Questions?']);
  });

  it('a cta heading can be the title, keeping its own class', () => {
    const { container } = view([legal[2] as Section], true);
    expect(container.querySelector('h1')?.className).toBe('fp-cta__title');
  });
});

const src = join(__dirname, '..', '..', '..');
const globalCss = readFileSync(join(src, 'styles', 'global.css'), 'utf8');
const siteCss = readFileSync(join(src, 'site-runtime', 'site.css'), 'utf8');
/** Top-level rules as [selectors, body]; comments stripped. */
const rules = (css: string): [string[], string][] =>
  css.replace(/\/\*[\s\S]*?\*\//g, '').split('}').map((r) => r.split('{'))
    .filter((p): p is [string, string] => p.length === 2)
    .map(([sel, body]) => [sel.split(',').map((x) => x.trim().replace(/\s+/g, ' ')), body]);

describe('ADR 1244 — a promoted <h1> keeps the look of the <h2> it replaces', () => {
  it('SPA: every section-title class sets its own size and margin', () => {
    for (const cls of ['.fp-head__title', '.fp-cta__title', '.fp-h2']) {
      const own = rules(globalCss).filter(([sel]) => sel.includes(cls)).map(([, body]) => body).join(';');
      expect(own, cls).toMatch(/font-size:/);
      expect(own, cls).toMatch(/margin(-block)?:/);
    }
  });

  it('custom domain (site.css): every rule for h2 also covers h1[data-owp-title]', () => {
    const h2Rules = rules(siteCss).filter(([sel]) => sel.some((x) => /\bh2\b/.test(x)));
    expect(h2Rules.length).toBeGreaterThan(0);
    for (const [sel] of h2Rules) {
      for (const x of sel.filter((y) => /\bh2\b/.test(y))) {
        const promoted = x.replace(/\bh2\b/, 'h1[data-owp-title]');
        const plain = x.replace(/\bh2\b/, 'h1');
        expect(sel.includes(promoted) || sel.includes(plain), x).toBe(true);
      }
    }
  });
});
