/**
 * ADR 0384 Phase 1 — the server-side section→HTML renderer's drift gates
 * (tracker TST-BAA-1).
 *
 * 1. COVERAGE: every entry in the closed SECTION_TYPES vocabulary MUST render
 *    (a new CMS section type without a server branch is a red build — the
 *    prompt-catalog-parity discipline applied to the renderer pair).
 * 2. GOLDEN: a fixture page exercising every type + every safe-markdown token
 *    against an expected-HTML snapshot — a semantic change to either renderer
 *    is reconciled deliberately, never silently.
 * 3. SAFETY: escaping, unsafe-link degradation, unknown-type fallback.
 * 4. PARITY: `headingSlug` here and the SPA's `cms/headingSlug.ts` derive the
 *    same anchor id — both functions are called, so a drift in EITHER is red.
 *
 * Red when (sabotage-witnessed, wave 60): `escapeHtml` drops the `'` escape;
 * `isSafeHref` admits `javascript:`; a `###` line inside a multi-line block
 * becomes `<h3>`; `pageBodyHtml` skips an unrenderable section instead of
 * returning null; the slug cap moves off 64; the `form` branch is removed;
 * prose `<h3>` text bypasses `inlineMarkdownHtml` (raw HTML).
 */
import { describe, expect, it } from 'vitest';
import { SECTION_TYPES, type Section } from '../src/features/cms/cmsService.js';
import { CMS_SECTION_FIELDS, designKeys } from '../src/features/cms/cmsSectionFields.js';
import { escapeHtml, headingSlug, inlineMarkdownHtml, pageBodyHtml, PRESENTATION_KEYS, sectionHtml } from '../src/features/publishing/sectionHtml.js';
import { markedSection } from '../src/features/publishing/fieldMarks.js';
import { headingSlug as spaHeadingSlug } from '../../../frontend/react/src/features/cms/headingSlug.js';
import { readFileSync, writeFileSync } from 'node:fs';
import * as serverDevices from '../src/features/cms/sectionDevices.js';
import * as spaDevices from '../../../frontend/react/src/features/cms/sectionDevices.js';

// R2-D10 — KEEP IN LOCKSTEP with the frontend copy of these cases
// (frontend/react/src/features/cms/__tests__/headingSlug.test.tsx): the SPA and
// this prerender must derive the SAME anchor id from the same heading text.
const SLUG_PARITY_CASES: Array<[string, string]> = [
  ['How is pricing calculated?', 'how-is-pricing-calculated'],
  ['Café Ünïcode — done!', 'cafe-unicode-done'],
  ['***', 'section'],
  ['A'.repeat(80), 'a'.repeat(64)],
  ['  spaced   out  ', 'spaced-out'],
];

describe('ADR 1362 D2 — look choices reach the customer page or say why not', () => {
  const src = readFileSync(new URL('../src/features/cms/cmsService.ts', import.meta.url), 'utf8');
  const accepted = [...new Set([...src.matchAll(/pickEnum\([A-Z_0-9]+, d\.([A-Za-z0-9]+)\)/g)].map((m) => m[1]!))].sort();
  it('every choice the validator accepts on a section is declared', () => {
    expect(accepted.length).toBeGreaterThan(10); // the pattern still finds the validator
    expect(accepted.filter((k) => !(k in PRESENTATION_KEYS))).toEqual([]);
    // ADR 1365 D5 — the design lock covers every one of them.
    const locked = new Set(Object.keys(CMS_SECTION_FIELDS).flatMap(designKeys));
    expect(Object.keys(PRESENTATION_KEYS).filter((k) => !locked.has(k))).toEqual([]);
  });
  it('the list of choices that do nothing yet only shrinks', () => {
    expect(Object.entries(PRESENTATION_KEYS).filter(([, v]) => 'gap' in v).length).toBeLessThanOrEqual(11);
  });
  it('a declared hook is on the section, and an author field of the same name is not', () => {
    const html = pageBodyHtml([
      { sectionId: 'a', type: 'cta', data: { heading: 'Go', label: 'Buy', url: '/p/buy', tone: 'inverse', align: 'split', head: 'split', headSize: 'sm' } } as Section,
      { sectionId: 'b', type: 'fields', data: { tone: 'warm', align: 'left' } } as Section,
    ], { assetBase: '' }) ?? '';
    for (const a of ['data-owp-tone="inverse"', 'data-owp-align="split"', 'data-owp-head="split"', 'data-owp-head-size="sm"']) expect(html).toContain(a);
    expect(html).not.toContain('"warm"');
    expect(html).not.toContain('data-owp-align="left"');
  });
});

describe('headingSlug parity (R2-D10)', () => {
  it.each(SLUG_PARITY_CASES)('%s → %s', (text, slug) => {
    expect(headingSlug(text)).toBe(slug);
    // The other side of the parity is READ, not copied: the SPA function itself.
    expect(spaHeadingSlug(text)).toBe(slug);
  });
});

const OPTS = { assetBase: 'https://app.example.test' };

/** ADR 1362 D4 — the sections both renderers are held to, with the HTML this one
 *  makes. The frontend half (`features/cms/__tests__/cmsA11yRendererParity.test.ts`)
 *  draws the same sections in the app and compares what a reader gets.
 *  Rewrite the HTML: SECTION_PARITY_WRITE=1, then read the diff. */
const PARITY = new URL('./fixtures/site-section-parity.json', import.meta.url);
type ParityCase = { name: string; section: Section; html: string };
/** Sections the editor cannot take typing on in the customer document; their form does it. */
const UNMARKED: string[] = ['fields', 'component'];
const parity: ParityCase[] = JSON.parse(readFileSync(PARITY, 'utf8'));

/** The minimal renderable section of a type (fields mirror SectionRenderer.tsx). */
function fixture(type: Section['type']): Section {
  const row = parity.find((c) => c.name === type);
  if (!row) throw new Error(`site-section-parity.json needs a case named "${type}"`);
  return row.section;
}

describe('ADR 1362 D4 — the sections both renderers draw', () => {
  const drawn = (c: ParityCase): string | null => pageBodyHtml([c.section], { assetBase: '' });
  it('has a case for every section type and every layout, and its HTML is what this renderer makes', () => {
    if (process.env.SECTION_PARITY_WRITE) writeFileSync(PARITY, `[\n${parity.map((c) => JSON.stringify({ ...c, html: drawn(c) })).join(',\n')}\n]\n`);
    expect(SECTION_TYPES.filter((t) => !parity.some((c) => c.name === t))).toEqual([]);
    const src = readFileSync(new URL('../src/features/cms/cmsService.ts', import.meta.url), 'utf8');
    const layouts = [...(/const COLUMN_LAYOUTS = \[([^\]]*)\]/.exec(src)?.[1] ?? '').matchAll(/'([a-z]+)'/g)].map((m) => m[1]!);
    expect(layouts.length).toBeGreaterThan(20);
    expect(layouts.filter((l) => !parity.some((c) => c.section.type === 'columns' && c.section.data.layout === l))).toEqual([]);
    for (const c of parity) expect(drawn(c), c.name).toBe(c.html);
  });
});

// ADR 1364 D7. Sabotage: return the marked drawing without comparing it; mark by place on
// the page instead of by field number; put the marks on a visitor's page.
describe('ADR 1364 D7 — the editor marks each field of the customer document', () => {
  const draw = (x: Section): string | null => sectionHtml(x, { assetBase: '' });
  const bare = (html: string): string => html.replace(/ data-cms-(field|section)="[^"]*"/g, '').replace(/<\/?(div|span)>/g, '').replace(/\s+/g, '');
  const shownAt = (html: string, path: string): string => {
    const at = html.indexOf(`data-cms-field="${path}"`);
    return at < 0 ? '' : html.slice(html.indexOf('>', at) + 1);
  };
  it('changes nothing a reader gets, in any section and layout, and leaves no trace of how', () => {
    const unmarked: string[] = [];
    for (const c of parity) {
      const plain = draw(c.section)!;
      const m = markedSection(c.section, draw);
      if (!m || Object.keys(m.fields).length === 0) { unmarked.push(c.name); continue; }
      expect(bare(m.html), c.name).toBe(bare(plain));
      expect(m.html, c.name).not.toMatch(/[\uE000-\uF8FF]/);
      expect((m.html.match(/data-cms-field=/g) ?? []).length, c.name).toBeGreaterThanOrEqual(Object.keys(m.fields).length);
      expect(m.html.startsWith('<') && m.html.includes(`data-cms-section="${c.section.sectionId}"`), c.name).toBe(true);
    }
    expect(unmarked).toEqual(UNMARKED);
    for (const c of parity) expect(c.html, c.name).not.toContain('data-cms-');
  });
  it('a mark is on the words of its own field', () => {
    const cols = { sectionId: 'c', type: 'columns', data: { heading: 'Same', columns: [{ title: 'Same', text: 'First' }, { title: '', text: '' }, { title: 'Same', text: 'Third' }] } } as unknown as Section;
    const { html, fields } = markedSection(cols, draw)!;
    expect(fields).toEqual({ heading: 'Same', 'columns/0/title': 'Same', 'columns/0/text': 'First', 'columns/2/title': 'Same', 'columns/2/text': 'Third' });
    expect(shownAt(html, 'columns/0/text')).toMatch(/^First</);
    expect(shownAt(html, 'columns/2/text')).toMatch(/^Third</);
    expect(html).toContain('<h2 id="same" data-cms-field="heading">Same</h2>');
    const rich = markedSection({ sectionId: 'r', type: 'richText', data: { text: '### Title\n\nOne **bold**\n\n- a\n- b' } } as unknown as Section, draw)!;
    expect(rich.html).toMatch(/<div data-cms-field="text"><h3>Title<\/h3>[\s\S]*<\/ul><\/div>/);
    const two = markedSection({ sectionId: 'i', type: 'image', data: { token: 'tok1', alt: 'A <b> "c"' } } as unknown as Section, draw)!;
    expect(two.html).toContain('<img data-cms-field="token" src="');
    expect(two.html).toContain('alt="A &lt;b&gt; &quot;c&quot;"');
    // Words that hold the characters used for marking are never marked.
    expect(markedSection({ sectionId: 'r', type: 'richText', data: { heading: 'x\uE000', text: 'y' } } as unknown as Section, draw)).toBeNull();
  });
});

describe('ADR 0384 sectionHtml — coverage', () => {
  it('renders EVERY SECTION_TYPES entry (drift gate: add a server branch with the CMS type)', () => {
    for (const type of SECTION_TYPES) {
      const html = sectionHtml(fixture(type), OPTS);
      expect(html, `sectionHtml must handle section type "${type}"`).not.toBeNull();
    }
  });

  it('returns null for an unknown/future type → page-level SPA fallback', () => {
    // A type outside the closed union cannot be written as a typed literal; it
    // arrives the way a future row does — parsed from storage.
    const bogus: Section = JSON.parse('{"sectionId":"s","type":"holo-deck","data":{}}');
    expect(sectionHtml(bogus, OPTS)).toBeNull();
    expect(pageBodyHtml([fixture('hero'), bogus], OPTS)).toBeNull();
  });
});

describe('ADR 0384 sectionHtml — golden fixture', () => {
  it('full-page golden (reconcile deliberately on any semantic change)', () => {
    // ADR 1030 D1 — each section's root carries its stable `data-owp-*` hooks
    // (the designed-pages stylesheet keys on them); nested figures do not. ADR 0951 P1
    // — then its stored id, which the heat map measures it by.
    const body = pageBodyHtml(SECTION_TYPES.map((t) => fixture(t)), OPTS);
    expect(body).toBe(`<main>
<header data-owp-section="hero" data-owx-section="sec-hero">
<p>Eyebrow</p>
<h1>Hero heading</h1>
<p>Sub with <strong>bold</strong></p>
<p><a href="/p/next">Go</a> <a href="https://example.com/d" rel="noopener noreferrer">Docs</a></p>
</header>
<section data-owp-section="richText" data-owx-section="sec-richText">
<h2 id="rich">Rich</h2>
<p>Para one with <em>em</em> and <code>code</code>.</p>
<p>Para two with <a href="https://example.com" rel="noopener noreferrer">link</a>.</p>
</section>
<figure data-owp-section="image" data-owx-section="sec-image">
<img src="https://app.example.test/host/openwop-app/assets/tok-abc" alt="An alt">
<figcaption>A caption</figcaption>
</figure>
<section data-owp-section="cta" data-owx-section="sec-cta">
<h2 id="act-now">Act now</h2>
<p>Because</p>
<p><a href="https://example.com/start" rel="noopener noreferrer">Start</a></p>
</section>
<section data-owp-section="columns" data-owp-layout="cards" data-owx-section="sec-columns">
<h2 id="cols">Cols</h2>
<ul>
<li><a href="/p/one"><h3>C1</h3><p>T1</p></a></li>
<li><h3>C2</h3><p>T2</p></li>
</ul>
</section>
<section data-owp-section="productGrid" data-owx-section="sec-productGrid">
<h2 id="shop">Shop</h2>
<p><a href="/store/org-1">Shop</a></p>
</section>
<section data-owp-section="form" data-owx-section="sec-form">
<h2 id="contact">Contact</h2>
</section>
<section data-owp-section="pricing" data-owx-section="sec-pricing">
<h2 id="plans">Plans</h2>
<p>All the <strong>essentials</strong></p>
<p><a href="/pricing">See pricing</a></p>
</section>
<section data-owp-section="entityList" data-owx-section="sec-entityList">
<h2 id="team">Team</h2>
</section>
<section data-owp-section="entityDetail" data-owx-section="sec-entityDetail">
<h2 id="spotlight">Spotlight</h2>
</section>
<section data-owp-section="comparison" data-owx-section="sec-comparison">
<h2 id="compare">Compare</h2>
<table>
<thead><tr><td></td><th scope="col">OpenWOP</th><th scope="col">n8n</th></tr></thead>
<tbody>
<tr><th scope="row">Replay + fork</th><td>Y</td><td>N</td></tr>
</tbody>
</table>
<p>Y ships, N no</p>
<p>As of mid-2026.</p>
</section>
<section data-owp-section="faq" data-owx-section="sec-faq">
<h2 id="faq">FAQ</h2>
<details><summary>How is pricing calculated?</summary><p>Per workspace, flat.</p></details>
</section>
<section data-owp-section="quotes" data-owx-section="sec-quotes">
<h2 id="loved-by-teams">Loved by teams</h2>
<figure><blockquote><p>It shipped our launch.</p></blockquote><figcaption>Ana, CTO at Acme</figcaption></figure>
</section>
<section data-owp-section="fields" data-owx-section="sec-fields">
<dl><dt>heading</dt><dd>&lt;b&gt;Plain&lt;/b&gt;</dd><dt>seats</dt><dd>3</dd></dl>
</section>
<section data-owp-section="video" data-owx-section="sec-video">
<h2 id="watch">Watch</h2>
<figure>
<img src="https://media.example.test/f.jpg" alt="The film" width="1920" height="1080">
<figcaption>
<p><strong>The film</strong></p>
<p>What it shows.</p>
<p><a href="https://media.example.test/f.mp4" rel="noopener noreferrer">Watch the video (1:57)</a> <a href="https://www.youtube.com/watch?v=abc123XYZ" rel="noopener noreferrer">Watch on YouTube</a> <a href="https://media.example.test/f.vtt" rel="noopener noreferrer">Captions (WebVTT)</a></p>
</figcaption>
</figure>
</section>
<section data-owp-section="component" data-owx-section="sec-component">
<p>Our people</p>
<h2 id="the-team">The team</h2>
<p>Who you <strong>work</strong> with.</p>
<div data-cp-list="" data-cp-columns="2">
<article>
<div data-cp="box" data-cp-edge="line">
<img data-cp="image" data-cp-shape="square" src="https://app.example.test/host/openwop-app/assets/tok-ana" alt="Ana smiling" loading="lazy">
<h3 data-cp="heading">Ana &lt;Lee&gt;</h3>
<p data-cp="text" data-cp-tone="quiet">Leads <em>design</em></p>
<div data-cp="text"><p>First part.</p>
<ul><li>One point</li></ul></div>
<div data-cp="stack" data-cp-direction="row">
<ul data-cp="list" data-cp-style="checks"><li>Ten years</li><li>Three awards</li></ul>
<a data-cp="button" href="/p/ana">Meet Ana</a>
</div>
</div>
</article>
<article>
<div data-cp="box" data-cp-tone="inverse">
<h3 data-cp="heading">Bo</h3>
<div data-cp="stack" data-cp-direction="row">
<a data-cp="button" data-cp-style="outline" href="mailto:bo@example.com" rel="noopener noreferrer">Write to Bo</a>
</div>
</div>
</article>
</div>
</section>
<section data-owp-section="statusTable" data-owx-section="sec-statusTable">
<h2 id="orders">Orders</h2>
<table><thead><tr><th>Tag</th><th>Item</th><th>Status</th></tr></thead><tbody>
<tr><td>UP-07</td><td>Sofa</td><td>CFA overdue</td></tr>
</tbody></table>
</section>
<section data-owp-section="dateCalc" data-owx-section="sec-dateCalc">
<h2 id="work-back">Work back</h2>
<p>Lead times are estimates.</p>
</section>
<section data-owp-section="conversation" data-owx-section="sec-conversation">
<h2 id="ask">Ask</h2>
<h3>Why late?</h3>
<p>The CFA is overdue.</p>
</section>
<section data-owp-section="featureIndex" data-owx-section="sec-featureIndex">
<h2 id="index">Index</h2>
<h3>Leads</h3>
<ul><li>Inquiry capture</li></ul>
</section>
<section data-owp-section="decisionTree" data-owx-section="sec-decisionTree">
<h2 id="decide">Decide</h2>
<h3>Go</h3>
<ol><li>In scope?<ul><li>No: Refer out.</li></ul></li></ol>
</section>
<section data-owp-section="scheduleSim" data-owx-section="sec-scheduleSim">
<h2 id="timeline">Timeline</h2>
<ol><li>Plumbing rough (if late: Open tile)</li></ol>
</section>
<section data-owp-section="films" data-owx-section="sec-films">
<h2 id="examples">Examples</h2>
<ul><li><figure><img src="https://cdn.example.com/a.jpg" alt="Onboard"><figcaption><strong>Onboard</strong> (0:45). A first run. <a href="https://cdn.example.com/a.mp4">Onboard</a></figcaption></figure></li></ul>
</section>
<section data-owp-section="marginCalc" data-owx-section="sec-marginCalc">
<h2 id="price-it">Price it</h2>
<dl><dt>Cost</dt><dd>$4,000.00</dd><dt>Markup</dt><dd>25%</dd><dt>Client price</dt><dd>$5,000.00</dd><dt>Gross margin</dt><dd>20%</dd><dt>Target margin</dt><dd>30%</dd><dt>Markup for the target</dt><dd>42.9%</dd></dl>
</section>
<section data-owp-section="allowanceGap" data-owx-section="sec-allowanceGap">
<h2 id="allowances">Allowances</h2>
<table><thead><tr><th>Line</th><th>Allowance</th><th>Expected</th><th>Over by</th></tr></thead><tbody>
<tr><td>Tile</td><td>$8,000.00</td><td>$9,500.00</td><td>$1,500.00</td></tr>
<tr><td>Lighting</td><td>$6,000.00</td><td>$5,200.00</td><td>Within</td></tr>
<tr><td>Plumbing fixtures</td><td>$4,000.00</td><td>No figure</td><td>No figure</td></tr>
</tbody></table>
<p>Over the allowance: $1,500.00 on 1 of 3 lines (1 without a figure). Lines under their allowance are not netted.</p>
</section>
<section data-owp-section="partyViews" data-owx-section="sec-partyViews">
<h2 id="who-sees-what">Who sees what</h2>
<h3>Builder</h3>
<ul><li>Dates that hold</li></ul>
<p>Builder view</p>
<ul><li>Tile order (Late)</li></ul>
<h3>Client</h3>
<ul><li>Fewer surprises</li></ul>
</section>
<section data-owp-section="stageChart" data-owx-section="sec-stageChart">
<h2 id="when-decisions-lock">When decisions lock</h2>
<ol><li>Rough-in: 120 decisions</li><li>Finishes: 30 decisions</li></ol>
<ul><li>Before walls: 120 decisions</li></ul>
</section>
<section data-owp-section="downtimeCalc" data-owx-section="sec-downtimeCalc">
<h2 id="downtime">Downtime</h2>
<p>What does an hour cost?</p>
<p>Industries: Grocery.</p>
<p>Labor is costed at $35.00 an hour with 70% productivity lost; disruption runs 1.5× the downtime.</p>
<p>Support levels: Standard.</p>
<p>Estimates only.</p>
</section>
<section data-owp-section="embed" data-owx-section="sec-embed">
<h2 id="try-it">Try it</h2>
<p><a href="https://calc.example.com/" rel="noopener noreferrer">Calculator</a></p>
</section>
</main>`);
  });

  it('columns layouts: steps → <ol>, stats → <dl>', () => {
    const stepsSection: Section = { sectionId: 's', type: 'columns', data: { heading: 'How', layout: 'steps', columns: [{ title: 'A', text: 'a' }] } };
    const steps = sectionHtml(stepsSection, OPTS);
    expect(steps).toContain('<ol>');
    expect(steps).toContain('01. <h3>A</h3>');
    const statsSection: Section = { sectionId: 's', type: 'columns', data: { layout: 'stats', columns: [{ title: '42', text: 'answers' }] } };
    const stats = sectionHtml(statsSection, OPTS);
    expect(stats).toContain('<dl>');
    expect(stats).toContain('<dt>42</dt><dd>answers</dd>');
  });
});

// ADR 0813 — KEEP IN LOCKSTEP with frontend/react/src/features/cms/__tests__/proseBlocks.test.tsx.
describe('ADR 0813 sectionHtml — prose blocks', () => {
  const rich = (text: string): string => {
    const s: Section = { sectionId: 's', type: 'richText', data: { text } };
    return sectionHtml(s, OPTS) ?? '';
  };

  it('renders subheadings, both list kinds and quotes; paragraphs are unchanged', () => {
    const html = rich('Intro with **bold**.\n\n### A subheading\n\n- one [link](https://example.com)\n- two\n\n1. first\n2. second\n\n> quoted *line*\n> continues\n\nA closing paragraph.');
    expect(html).toBe('<section>\n<p>Intro with <strong>bold</strong>.</p>\n<h3>A subheading</h3>\n'
      + '<ul><li>one <a href="https://example.com" rel="noopener noreferrer">link</a></li><li>two</li></ul>\n'
      + '<ol><li>first</li><li>second</li></ol>\n<blockquote>quoted <em>line</em> continues</blockquote>\n'
      + '<p>A closing paragraph.</p>\n</section>');
  });

  it('a block is a list only when EVERY line is an item; a `###` only when it stands alone', () => {
    expect(rich('- item\nnot an item')).toBe('<section>\n<p>- item\nnot an item</p>\n</section>');
    expect(rich('### head\nand more')).toBe('<section>\n<p>### head\nand more</p>\n</section>');
    expect(rich('*emphasis* opens a paragraph')).toBe('<section>\n<p><em>emphasis</em> opens a paragraph</p>\n</section>');
  });

  it('escapes HTML inside every new block (no raw pass-through)', () => {
    const html = rich('### <script>x</script>\n\n- <img src=x onerror=y>\n\n> <b>q</b>');
    expect(html).not.toMatch(/<script|<img|<b>/);
    expect(html).toContain('<h3>&lt;script&gt;x&lt;/script&gt;</h3>');
  });
});

describe('ADR 0384 sectionHtml — safety', () => {
  it('escapes HTML in every text position (no raw pass-through)', () => {
    const hero: Section = { sectionId: 's', type: 'hero', data: { heading: '<script>alert(1)</script>', subheading: 'x' } };
    const html = sectionHtml(hero, OPTS);
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('unsafe link degrades to plain text (same predicate as the SPA)', () => {
    // The shared regex ends the URL at the first `)`, so the outer paren stays
    // as literal text — byte-identical to the SPA grammar (parity, not a bug).
    expect(inlineMarkdownHtml('[x](javascript:alert(1))')).toBe('x)');
    expect(inlineMarkdownHtml('[x](vbscript:evil)')).toBe('x');
    expect(inlineMarkdownHtml('[x](//evil.example)')).toBe('x');
    expect(inlineMarkdownHtml('[x](/ok)')).toBe('<a href="/ok">x</a>');
    expect(inlineMarkdownHtml('[x](https://ok.example)')).toBe('<a href="https://ok.example" rel="noopener noreferrer">x</a>');
  });

  it('escapeHtml covers the five metacharacters', () => {
    expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
  });

  it('CTA with unusable URL degrades to the escaped label', () => {
    const cta: Section = { sectionId: 's', type: 'cta', data: { label: 'Click <b>me</b>', url: 'javascript:x' } };
    const html = sectionHtml(cta, OPTS);
    expect(html).not.toContain('<a ');
    expect(html).toContain('Click &lt;b&gt;me&lt;/b&gt;');
  });
});

// Campaign Studio PAG-04 (ADR 1287) — settings per kind of screen reach the
// prerendered page as the same `data-owp-*` attributes the SPA stamps, and both
// stylesheets carry the one generated block that applies them.
// Red when: `withSectionHooks` stops stamping the device attributes; `pageBodyHtml`
// drops the reorderable container; the two module copies accept or emit differently;
// either stylesheet's block is edited by hand or left stale.
describe('per-device settings (PAG-04)', () => {
  const cta = (responsive: unknown, sectionId = 'sec:a'): Section => ({ sectionId, type: 'cta', data: { heading: 'Go', label: 'Start', url: '/start', responsive } });
  it('a mobile-only change stamps mobile attributes only', () => {
    const body = pageBodyHtml([cta({ mobile: { hidden: true, spacing: 'compact', align: 'center', size: 'smaller', oneColumn: true } })], OPTS) ?? '';
    expect(body).toContain('data-owp-hide="mobile"');
    expect(body).toContain('data-owp-pad-m="compact"');
    expect(body).toContain('data-owp-align-m="center"');
    expect(body).toContain('data-owp-size-m="smaller"');
    expect(body).toContain('data-owp-cols-m="one"');
    expect(body).not.toMatch(/data-owp-[a-z]+-[dt]=/);
    expect(body.startsWith('<main>')).toBe(true);
  });
  it('a section placed on a screen makes the page reorderable there', () => {
    const body = pageBodyHtml([cta(undefined, 'sec:a'), cta({ mobile: { order: 1 } }, 'sec:b')], OPTS) ?? '';
    expect(body.startsWith('<main data-owp-ordered="">')).toBe(true);
    expect(body).toContain('data-owp-order-m="1"');
  });
  it('a fields section never takes its own "responsive" key as settings', () => {
    const body = pageBodyHtml([{ sectionId: 'sec:f', type: 'fields', data: { responsive: { mobile: { hidden: true, order: 1 } } } } as Section], OPTS) ?? '';
    expect(body.startsWith('<main>')).toBe(true);
    expect(body).not.toContain('data-owp-hide');
  });
  it('the server and SPA copies accept and emit the same', () => {
    const inputs: unknown[] = [
      { mobile: { hidden: true, order: 2, spacing: 'none', align: 'end', size: 'larger', oneColumn: true } },
      { desktop: { order: 20 }, tablet: { hidden: true }, watch: { hidden: true } },
      { mobile: { order: 21, spacing: 'huge', hidden: 'yes' } },
      'mobile', null, [],
    ];
    for (const raw of inputs) {
      expect(serverDevices.cleanResponsive(raw)).toEqual(spaDevices.cleanResponsive(raw));
      expect(serverDevices.deviceAttrs(raw)).toEqual(spaDevices.deviceAttrs(raw));
    }
    expect(serverDevices.DEVICE_MEDIA).toEqual(spaDevices.DEVICE_MEDIA);
    expect(serverDevices.deviceCss()).toBe(spaDevices.deviceCss());
  });
  it('both stylesheets carry exactly the generated block', () => {
    const block = `${spaDevices.DEVICE_CSS_BEGIN}\n${spaDevices.deviceCss()}\n${spaDevices.DEVICE_CSS_END}`;
    for (const f of ['styles/global.css', 'site-runtime/site.css']) {
      const css = readFileSync(new URL(`../../../frontend/react/src/${f}`, import.meta.url), 'utf8');
      expect(css.split(spaDevices.DEVICE_CSS_BEGIN).length, f).toBe(2);
      expect(css, f).toContain(block);
    }
  });
});
