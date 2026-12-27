/**
 * ADR 1100 D3 — the projector finds pictures by FIELD NAME (`CMS_IMAGE_TOKEN_KEYS`),
 * so its coverage is only as good as the claim that every renderer reads a
 * picture from one of those names. This pins that claim against the renderers'
 * own source: the public React renderer, the design sections, and the backend
 * crawler HTML.
 *
 * Red when a renderer reads a picture through a new field name (say
 * `posterToken`) that the projector would not see, so its alt would go
 * unchecked. Add the name to `CMS_IMAGE_TOKEN_KEYS` (and the Reviewer prompt; a
 * backend test pins that) rather than to an allow-list here.
 */
import { createElement } from 'react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Section } from '../cmsClient.js';
import { RenderSections } from '../SectionRenderer.js';
import { CMS_IMAGE_TOKEN_KEYS } from '../cmsA11y.js';

const CMS = join(__dirname, '..');
const BACKEND_HTML = join(__dirname, '..', '..', '..', '..', '..', '..', 'backend', 'typescript', 'src', 'features', 'publishing', 'sectionHtml.ts');

/** Every `<obj>.<field>` a renderer turns into an image URL or a picture. */
function imageFieldsIn(src: string): string[] {
  const out: string[] = [];
  for (const re of [
    /assetUrl\(str\(\w+\.(\w+)\)\)/g, // FE: assetUrl(str(d.imageToken))
    /ColumnShot token=\{str\(\w+\.(\w+)\)\}/g, // FE: <ColumnShot token={str(c.imageToken)} …>
    /assetUrl\([\w.]+,\s*str\(\w+\.(\w+)\)\)/g, // backend: assetUrl(opts.assetBase, str(d.imageToken))
  ]) for (const m of src.matchAll(re)) out.push(m[1]!);
  return out;
}

describe('CMS renderers read pictures only through the projector\'s field names', () => {
  for (const [label, path] of [
    ['SectionRenderer.tsx', join(CMS, 'SectionRenderer.tsx')],
    ['DesignSections.tsx', join(CMS, 'DesignSections.tsx')],
    ['publishing/sectionHtml.ts', BACKEND_HTML],
  ] as const) {
    it(label, () => {
      const fields = imageFieldsIn(readFileSync(path, 'utf8'));
      expect(fields.length, `no picture reads found in ${label}: the scan would be vacuous`).toBeGreaterThan(0);
      const keys: readonly string[] = CMS_IMAGE_TOKEN_KEYS;
      expect([...new Set(fields.filter((f) => !keys.includes(f)))]).toEqual([]);
    });
  }
});

/**
 * ADR 1362 D4 — the page a customer's visitors get says what the app shows.
 * `site-section-parity.json` holds one section per type and per columns layout,
 * with the server's HTML (`backend/typescript/test/adr0384-section-html.test.ts`
 * keeps that true). This draws the same section in the app and compares the words
 * the author wrote, the main headings and the link targets.
 *
 * Every exception below is exact: one that stops being true fails too, so the
 * lists only shrink. Sabotage: drop the FAQ intro or the hero picture in
 * `sectionHtml.ts` and rewrite the fixture.
 */
describe('ADR 1362 D4 — the customer page and the app say the same', () => {
  const cases: { name: string; section: Section; html: string }[] = JSON.parse(readFileSync(
    join(__dirname, '..', '..', '..', '..', '..', '..', 'backend', 'typescript', 'test', 'fixtures', 'site-section-parity.json'), 'utf8'));
  /** Shown in the app and not on the customer page. */
  const LOST: Record<string, string[]> = {
    // Up to 1,500 decisions: the page lists the milestones, the app is the tool.
    scheduleSim: ['decisions/options/label', 'decisions/title'],
  };
  /** On the customer page and not in the app. For `columns`: an item field that
   *  layout does not draw in the app. ADR 1364's field list stops offering those. */
  const items = ['columns/items/aside', 'columns/items/label', 'columns/items/meta'];
  const whole = ['columns/alt', 'columns/badge', 'columns/eyebrow', ...items];
  const EXTRA: Record<string, string[]> = {
    pricing: ['ctaLabel'], // shown once the live prices have loaded
    decisionTree: ['trees/nodes/options/outcome'], // shown after an answer
    downtimeCalc: ['aboutText', 'industries/label', 'supportLevels/label'], // later steps
    embed: ['title'], // the frame's name in the app, a link on the page
    'columns, full (cards)': whole, 'columns, full (showcase)': whole, 'columns, full (rows)': whole,
    'columns, full (prompts)': whole, 'columns, full (dives)': whole,
    'columns, full (ruled)': ['columns/alt', ...items], 'columns, full (progress)': ['columns/alt', ...items],
    'columns, full (tiles)': ['columns/alt', ...items], 'columns, full (panels)': ['columns/alt', ...items],
    'columns, full (list)': ['columns/alt', 'columns/items/aside'],
    'columns, full (bento)': ['columns/badge'],
    'columns, full (marquee)': ['columns/badge', 'columns/eyebrow', ...items],
    'columns, full (board)': ['columns/alt', 'columns/badge', 'columns/eyebrow', 'columns/items/aside'],
    'columns, full (gallery)': ['columns/badge', 'columns/eyebrow', ...items],
    'columns, full (split)': ['columns/badge', ...items],
  };
  /** The same words in another order: the app plays or switches, the page lists. */
  const REORDERED = ['films', 'partyViews', 'stageChart', 'video', 'video, full (split)'];

  /** Fields that hold a choice, an id or an address, never words to read. */
  const NOT_WORDS = /(^|\/)(layout|visual|tone|state|kind|group|key|id|href|url2?|ctaUrl2?|src|poster|captions|youtubeUrl|imageToken|token|icon|milestone|currency|corner|formId|storeOrgId|tenantId|typeName|titleField|entityId|needDate|frame)$/;
  const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();
  function words(v: unknown, path = ''): [path: string, text: string][] {
    if (typeof v === 'string') {
      return NOT_WORDS.test(path) ? [] : v.split(/\n+/)
        .map((l): [string, string] => [path, squash(l.replace(/^(###|[-*]|>|\d+\.)\s+/, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*|`/g, ''))])
        .filter(([, t]) => t.length > 0);
    }
    if (Array.isArray(v)) return v.flatMap((x) => words(x, path));
    if (v && typeof v === 'object') return Object.entries(v).flatMap(([k, x]) => words(x, path ? `${path}/${k}` : k));
    return [];
  }
  function reader(root: Element): { says: (t: string) => boolean; at: (t: string) => number; headings: string[]; links: (string | null)[] } {
    const el = root.cloneNode(true) as Element;
    el.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
    const headings = [...el.querySelectorAll('h1,h2')].map((h) => `${h.tagName} ${squash(h.textContent ?? '')}`);
    const links = [...el.querySelectorAll('a[href]')].map((a) => a.getAttribute('href'));
    el.querySelectorAll('img').forEach((i) => i.replaceWith(` ${i.getAttribute('alt') ?? ''} `));
    // Once as it runs, for words split over inline tags; once with a gap per tag.
    const run = squash(el.textContent ?? '');
    const gaps = squash(el.innerHTML.replace(/<[^>]*>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    return { says: (t) => run.includes(t) || gaps.includes(t), at: (t) => gaps.indexOf(t), headings, links };
  }

  // Products and forms read their live record. What the author wrote is the subject
  // here, so those reads find nothing.
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }));
  afterEach(cleanup);
  it.each(cases.map((c) => [c.name, c] as const))('%s', async (name, c) => {
    const { container } = render(createElement(MemoryRouter, null, createElement(RenderSections, { sections: [c.section], mode: 'public' })));
    const page = document.createElement('div');
    page.innerHTML = c.html;
    const site = reader(page);
    await waitFor(() => expect(reader(container).headings).toEqual(site.headings));
    const app = reader(container);
    const written = words(c.section.data);
    const fields = (rows: [string, string][]): string[] => [...new Set(rows.map(([p]) => p))].sort();
    expect(fields(written.filter(([, t]) => app.says(t) && !site.says(t))), 'shown in the app, missing on the page').toEqual([...(LOST[name] ?? [])].sort());
    expect(fields(written.filter(([, t]) => site.says(t) && !app.says(t))), 'on the page, not in the app').toEqual([...(EXTRA[name] ?? [])].sort());
    expect(app.links.filter((l) => !site.links.includes(l)), 'links missing on the page').toEqual([]);
    const both = written.filter(([p, t]) => !/(^|\/)alt$/.test(p) && app.at(t) >= 0 && site.at(t) >= 0).map(([, t]) => t);
    const order = (r: typeof app): string[] => [...both].sort((m, n) => r.at(m) - r.at(n));
    expect(JSON.stringify(order(app)) !== JSON.stringify(order(site)), 'the words come in another order').toBe(REORDERED.includes(name));
  });
});
