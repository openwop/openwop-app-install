/**
 * FP-5 (docs/steward/CODEBASE-ASSESSMENT.md): the CMS markdown renderer's open-redirect /
 * unsafe-scheme guard had no test. SectionRenderer's `isSafeHref` / `isInternal`
 * are internal, so this exercises them through the RENDERED output: a public
 * `richText` section whose body carries `[label](url)` markdown links. The
 * content-safety posture (ADR 0009) is: http(s)/mailto → an external <a>; an
 * internal `/path` → a router <Link>; anything else (javascript:, a
 * protocol-relative `//evil`, a `/\` backslash escape) DEGRADES to plain text.
 *
 * Sabotage-witnessed (w17): dropping `rel` on the inline <a>; `https?:` → `https:`;
 * dropping `mailto:` or admitting `javascript:` in `isSafeHref` (CtaLink.tsx);
 * dropping the `isInternal` <Link> arm; `(?![/\\])` → `(?![\\])` / `(?![/])` in
 * `lib/internalHref.ts`. The predicate's full vector table is
 * `backend/typescript/test/adr0836-internal-href.test.ts`; this file owns the
 * rendered-markdown wiring.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { RenderSection, RenderSections } from '../SectionRenderer.js';
import { fillDynamicDeep, safeDynamicValue, scanDynamicText } from '../dynamicText.js';
import type { Section } from '../cmsClient.js';

/** A public `richText` section whose prose is the given markdown string. */
function richTextSection(text: string): Section {
  return { sectionId: 's1', type: 'richText', data: { text } };
}

function renderMarkdown(text: string) {
  return render(
    <MemoryRouter>
      <RenderSection section={richTextSection(text)} mode="public" />
    </MemoryRouter>,
  );
}

afterEach(cleanup);

describe('SectionRenderer markdown safe-href guard (ADR 0009 / FP-5)', () => {
  it('renders an https: link as an external anchor (href + noopener rel)', () => {
    renderMarkdown('Visit [the docs](https://openwop.dev/docs) today.');
    const a = screen.getByRole('link', { name: 'the docs' });
    expect(a.tagName).toBe('A');
    expect(a.getAttribute('href')).toBe('https://openwop.dev/docs');
    expect(a.getAttribute('rel')).toContain('noopener');
  });

  it('renders an http: link as an external anchor', () => {
    renderMarkdown('See [legacy](http://example.com/old).');
    const a = screen.getByRole('link', { name: 'legacy' });
    expect(a.tagName).toBe('A');
    expect(a.getAttribute('href')).toBe('http://example.com/old');
  });

  it('renders a mailto: link as an anchor', () => {
    renderMarkdown('Email [us](mailto:hi@openwop.dev).');
    const a = screen.getByRole('link', { name: 'us' });
    expect(a.tagName).toBe('A');
    expect(a.getAttribute('href')).toBe('mailto:hi@openwop.dev');
  });

  it('renders an internal /path link as a router Link anchor (relative href, no scheme)', () => {
    renderMarkdown('Go to [agents](/agents) now.');
    const a = screen.getByRole('link', { name: 'agents' });
    expect(a.tagName).toBe('A');
    // react-router renders an in-app <Link> as an anchor with the bare path.
    expect(a.getAttribute('href')).toBe('/agents');
  });

  it('degrades a javascript: scheme to plain text — NO anchor', () => {
    renderMarkdown('Danger [click me](javascript:alert(1)) here.');
    // The label survives as text, but it is NOT rendered as a link.
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText(/click me/)).toBeTruthy();
  });

  it('degrades a protocol-relative //evil URL to plain text (open-redirect shape)', () => {
    renderMarkdown('Bad [go](//evil.example.com) link.');
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText(/go/)).toBeTruthy();
  });

  it('degrades a /\\ backslash-escaped path to plain text (normalizes to external)', () => {
    renderMarkdown('Bad [home](/\\evil.example.com) link.');
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText(/home/)).toBeTruthy();
  });

  it('renders the safe and unsafe links side-by-side correctly', () => {
    const { container } = renderMarkdown(
      'A [safe](https://ok.example) and an [unsafe](javascript:void(0)) link.',
    );
    // Exactly one anchor (the safe one); the unsafe label is inert text.
    const links = within(container).getAllByRole('link');
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute('href')).toBe('https://ok.example');
    expect(screen.getByText(/unsafe/)).toBeTruthy();
  });
});

// ADR 1351 (PAG-10) — dynamic text is visitor-supplied, so it belongs to the same
// content-safety posture: plain words only, rendered as text, default otherwise.
describe('dynamic text from the link (ADR 1351 / PAG-10)', () => {
  const hero = (heading: string): Section[] => [{ sectionId: 'h1', type: 'hero', data: { heading } }];
  const show = (sections: Section[], mode: 'public' | 'editor' = 'public', dynamicValues?: Record<string, string>) => render(
    <MemoryRouter><RenderSections sections={sections} mode={mode} {...(dynamicValues ? { dynamicValues } : {})} /></MemoryRouter>,
  );
  afterEach(() => { window.history.replaceState(null, '', '/'); });

  it('fills a token from a plain-words link value, and shows the default otherwise', () => {
    window.history.replaceState(null, '', '/?utm_term=Trail+shoes');
    show(hero('{{utm_term|Running shoes}} for every run'));
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Trail shoes for every run');
    cleanup();
    window.history.replaceState(null, '', '/');
    show(hero('{{utm_term|Running shoes}} for every run'));
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Running shoes for every run');
  });

  it('never shows markup, an address or a long value: the default stands, and markup stays text', () => {
    for (const bad of ['<b>x</b>', 'https://evil.example', 'evil.example', 'paypal.c0m', '10.0.0.1', 'www.evil', 'me@evil.example', 'a'.repeat(41), 'Free {{x}}', 'Call 555|now', 'x\u202Eyz', 'zero\u200Bwidth']) {
      expect(safeDynamicValue(bad), bad).toBeNull();
    }
    expect(safeDynamicValue("  Men's  trail & road, St. Louis ")).toBe("Men's trail & road, St. Louis");
    window.history.replaceState(null, '', `/?utm_term=${encodeURIComponent('<img src=x onerror=alert(1)>')}`);
    const { container } = show(hero('{{utm_term|Running shoes}}'));
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Running shoes');
  });

  // Security review F1: only display text is filled; a link can never choose a
  // video, an image, a link target or an id.
  it('fills display text only: addresses, ids and settings keep their token as written', () => {
    const values = { utm_term: 'Trail shoes', utm_content: 'dQw4w9WgXcQ' };
    const filled = fillDynamicDeep([{ sectionId: 'a', type: 'hero', data: {
      heading: '{{utm_term|A}}', youtubeUrl: 'https://youtu.be/{{utm_content|abc}}', imageToken: '{{utm_term|tok}}', target: '{{utm_term|_self}}',
      items: ['{{utm_term|B}}', { text: '{{utm_term|C}}', href: '/{{utm_term|/evil.com}}' }],
    } }], values);
    expect(filled[0]!.data).toEqual({
      heading: 'Trail shoes', youtubeUrl: 'https://youtu.be/{{utm_content|abc}}', imageToken: '{{utm_term|tok}}', target: '{{utm_term|_self}}',
      items: ['Trail shoes', { text: 'Trail shoes', href: '/{{utm_term|/evil.com}}' }],
    });
    expect(scanDynamicText({ title: '{{utm_term|T}}', sections: [{ youtubeUrl: 'x{{utm_content|y}}', heading: '{{utm_source|S}}' }] }))
      .toEqual({ used: ['utm_source', 'utm_term'], invalid: ['{{utm_content|y}}'] });
  });

  it('the editor canvas shows the token as written; the preview takes its own values', () => {
    window.history.replaceState(null, '', '/?utm_term=Trail+shoes');
    show(hero('{{utm_term|Running shoes}}'), 'editor');
    expect(screen.getByText('{{utm_term|Running shoes}}')).toBeTruthy();
    expect(screen.queryByText('Trail shoes')).toBeNull();
    cleanup();
    show(hero('{{utm_term|Running shoes}}'), 'public', { utm_term: 'Walking shoes' });
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Walking shoes');
  });
});
