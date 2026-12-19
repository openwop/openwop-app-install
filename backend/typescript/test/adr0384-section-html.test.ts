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
import { escapeHtml, headingSlug, inlineMarkdownHtml, pageBodyHtml, sectionHtml } from '../src/features/publishing/sectionHtml.js';
import { headingSlug as spaHeadingSlug } from '../../../frontend/react/src/features/cms/headingSlug.js';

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

describe('headingSlug parity (R2-D10)', () => {
  it.each(SLUG_PARITY_CASES)('%s → %s', (text, slug) => {
    expect(headingSlug(text)).toBe(slug);
    // The other side of the parity is READ, not copied: the SPA function itself.
    expect(spaHeadingSlug(text)).toBe(slug);
  });
});

const OPTS = { assetBase: 'https://app.example.test' };

/** A minimal renderable section per type (fields mirror SectionRenderer.tsx). */
function fixture(type: Section['type']): Section {
  const base = { sectionId: `sec-${type}`, type } as const;
  switch (type) {
    case 'statusTable': return { ...base, data: { heading: 'Orders', columns: ['Tag', 'Item'], rows: [{ cells: ['UP-07', 'Sofa'], status: 'CFA overdue', tone: 'bad' }] } };
    case 'dateCalc': return { ...base, data: { heading: 'Work back', note: 'Lead times are estimates.', needDate: '2027-03-12', leadWeeks: 10, floatDays: 10, approveDays: 5 } };
    case 'conversation': return { ...base, data: { heading: 'Ask', exchanges: [{ q: 'Why late?', a: 'The CFA is overdue.' }] } };
    case 'featureIndex': return { ...base, data: { heading: 'Index', groups: [{ name: 'Leads', items: [{ label: 'Inquiry capture' }] }] } };
    case 'decisionTree': return { ...base, data: { heading: 'Decide', trees: [{ title: 'Go', nodes: [{ id: 'a', text: 'In scope?', options: [{ label: 'No', outcome: 'Refer out.' }] }] }] } };
    case 'scheduleSim': return { ...base, data: { heading: 'Timeline', milestones: [{ id: 'm', label: 'Plumbing rough', startWeek: 0, weeks: 2, floatDays: 3, rework: 'Open tile' }], decisions: [{ title: 'Valve', milestone: 'm', kind: 'selection', options: [{ label: 'On time', delayDays: 0 }] }] } };
    case 'films': return { ...base, data: { heading: 'Examples', films: [{ src: 'https://cdn.example.com/a.mp4', poster: 'https://cdn.example.com/a.jpg', title: 'Onboard', description: 'A first run.', length: '0:45' }] } };
    case 'marginCalc': return { ...base, data: { heading: 'Price it', cost: 4000, markup: 25, target: 30, currency: 'USD' } };
    case 'allowanceGap': return { ...base, data: { heading: 'Allowances', currency: 'USD', lines: [{ name: 'Tile', allowance: 8000, specified: 9500 }, { name: 'Lighting', allowance: 6000, specified: 5200 }, { name: 'Plumbing fixtures', allowance: 4000 }] } };
    case 'partyViews': return { ...base, data: { heading: 'Who sees what', parties: [{ label: 'Builder', needs: ['Dates that hold'], viewTitle: 'Builder view', rows: [{ title: 'Tile order', status: 'Late', tone: 'bad' }] }, { label: 'Client', needs: ['Fewer surprises'] }] } };
    case 'stageChart': return { ...base, data: { heading: 'When decisions lock', unit: 'decisions', groups: [{ key: 'early', label: 'Before walls' }], stages: [{ label: 'Rough-in', count: 120, group: 'early' }, { label: 'Finishes', count: 30 }] } };
    case 'embed': return { ...base, data: { heading: 'Try it', title: 'Calculator', src: 'https://calc.example.com/' } };
    case 'downtimeCalc': return { ...base, data: { heading: 'Downtime', introQuestion: 'What does an hour cost?', industries: [{ label: 'Grocery', ecom: 100, retail: 1000, wholesale: 3000 }], laborRate: 35, productivityLoss: 0.7, recoveryMultiplier: 1.5, supportLevels: [{ label: 'Standard', min: 5, max: 8 }], aboutText: 'Estimates only.' } };
    case 'hero':
      return { ...base, data: { eyebrow: 'Eyebrow', heading: 'Hero heading', subheading: 'Sub with **bold**', ctaLabel: 'Go', ctaUrl: '/p/next', ctaLabel2: 'Docs', ctaUrl2: 'https://example.com/d' } };
    case 'richText':
      return { ...base, data: { heading: 'Rich', text: 'Para one with *em* and `code`.\n\nPara two with [link](https://example.com).' } };
    case 'image':
      return { ...base, data: { token: 'tok-abc', alt: 'An alt', caption: 'A caption' } };
    case 'cta':
      return { ...base, data: { heading: 'Act now', subheading: 'Because', label: 'Start', url: 'https://example.com/start' } };
    case 'columns':
      return { ...base, data: { heading: 'Cols', layout: 'cards', columns: [{ title: 'C1', text: 'T1', href: '/p/one' }, { title: 'C2', text: 'T2' }] } };
    case 'productGrid':
      return { ...base, data: { heading: 'Shop', storeOrgId: 'org-1', productIds: ['p1'] } };
    case 'form':
      return { ...base, data: { heading: 'Contact', formId: 'form-1' } };
    case 'pricing':
      return { ...base, data: { heading: 'Plans', blurb: 'All the **essentials**', tiers: ['free', 'pro'], ctaLabel: 'See pricing', ctaUrl: '/pricing' } };
    // ADR 0407 — entity-backed sections degrade to their own chrome (the
    // productGrid/form class); rows resolve client-side only.
    case 'entityList':
      return { ...base, data: { heading: 'Team', tenantId: 'tenant-1', typeName: 'team-member', titleField: 'name', limit: 6 } };
    case 'entityDetail':
      return { ...base, data: { heading: 'Spotlight', tenantId: 'tenant-1', typeName: 'team-member', entityId: 'e1', titleField: 'name' } };
    // ADR 0485 — a capability comparison matrix renders as a semantic <table>.
    case 'comparison':
      return { ...base, data: { heading: 'Compare', columns: ['OpenWOP', 'n8n'], rows: [{ label: 'Replay + fork', cells: ['Y', 'N'] }], highlightColumn: 0, legend: 'Y ships, N no', note: 'As of mid-2026.' } };
    // R2-G10 — authored Q/A (native disclosure; FAQPage JSON-LD rides jsonLdBlocks).
    case 'faq':
      return { ...base, data: { heading: 'FAQ', items: [{ q: 'How is pricing calculated?', a: 'Per workspace, flat.' }] } };
    // R2-G10 — attributed social proof.
    case 'quotes':
      return { ...base, data: { heading: 'Loved by teams', items: [{ quote: 'It shipped our launch.', name: 'Ana', role: 'CTO at Acme' }] } };
    // ADR 0748 — protocol-authored flat fields: a definition list, all text escaped.
    case 'fields':
      return { ...base, data: { heading: '<b>Plain</b>', seats: 3 } };
    // ADR 0843 — a narrated film: poster <img>, title, description, followable links.
    case 'video':
      return { ...base, data: { heading: 'Watch', title: 'The film', description: 'What it shows.', length: '1:57', src: 'https://media.example.test/f.mp4', poster: 'https://media.example.test/f.jpg', captions: 'https://media.example.test/f.vtt', youtubeUrl: 'https://www.youtube.com/watch?v=abc123XYZ' } };
  }
}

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
