/**
 * ADR 0951 P1 — one page, what visitors do on it, and what the heat map shows.
 * Shared by the two halves of the path, which no single test environment can run
 * together, so neither half can drift from the other:
 *  - `heatCapture.markup.test.tsx` renders `HEAT_SECTIONS` with the app's own page
 *    renderer, and loads `HEAT_SERVER_HTML`, then checks that real clicks and section
 *    visibility on EACH post exactly `HEAT_EVENTS`;
 *  - `backend/typescript/test/adr0951-heat-capture-markup.test.ts` checks that the
 *    server renderer emits exactly `HEAT_SERVER_HTML` for the published page, posts
 *    `HEAT_EVENTS`, and reads back `HEAT_VIEW`;
 *  - `heatmapPanel.test.tsx` draws `HEAT_VIEW`.
 *
 * Plain data, no imports: the backend type-checks it too.
 */
const HERO = 'sec:11111111-1111-4111-8111-111111111111';
const INTRO = 'sec:proto.intro_1'; // an id a content-API author chose; no heading
const FAQ = 'sec:33333333-3333-4333-8333-333333333333';

export const HEAT_PAGE = 'spring';
export const HEAT_SECTION_IDS = { hero: HERO, intro: INTRO, faq: FAQ };

export const HEAT_SECTIONS = [
  { sectionId: HERO, type: 'hero' as const, data: { heading: 'Ship the release', ctaLabel: 'Start the trial', ctaUrl: '/p/next' } },
  { sectionId: INTRO, type: 'richText' as const, data: { text: 'Plain words about the offer.' } },
  { sectionId: FAQ, type: 'faq' as const, data: { heading: 'Common questions', items: [{ q: 'Is it quick?', a: 'Yes.' }] } },
];

export const HEAT_SERVER_HTML = `<main>
<header data-owp-section="hero" data-owx-section="${HERO}">
<h1>Ship the release</h1>
<p><a href="/p/next">Start the trial</a></p>
</header>
<section data-owp-section="richText" data-owx-section="${INTRO}">
<p>Plain words about the offer.</p>
</section>
<section data-owp-section="faq" data-owx-section="${FAQ}">
<h2 id="common-questions">Common questions</h2>
<details><summary>Is it quick?</summary><p>Yes.</p></details>
</section>
</main>`;

/** The page is 1000 × 2000 in an 800 high window. `text` is what is clicked; null is
 *  the page's own wrapper, between sections. */
export const HEAT_PAGE_SIZE = { width: 1000, height: 2000, window: 800 };
export const HEAT_CLICKS = [
  { text: 'Plain words about the offer.', x: 250, y: 1000 },
  { text: 'Start the trial', x: 500, y: 200 },
  { text: 'Common questions', x: 750, y: 1800 },
  { text: null, x: 20, y: 1960 },
];
/** How much of each section is seen, and for how long. The FAQ is taller than two
 *  windows, so half of it is never on screen at once; the hero is only glimpsed. */
export const HEAT_VISITS = [
  { section: HERO, ratio: 0.1, height: 60, ms: 4000 },
  { section: INTRO, ratio: 0.6, height: 120, ms: 4000 },
  { section: FAQ, ratio: 0.3, height: 600, ms: 6000 },
];

export const HEAT_EVENTS = [
  { t: 'click', x: 0.25, y: 0.5, sel: INTRO },
  { t: 'click', x: 0.5, y: 0.1, sel: HERO },
  { t: 'click', x: 0.75, y: 0.9, sel: 'common-questions' },
  { t: 'click', x: 0.02, y: 0.98 },
  // The 800 high window is the first 40% of the 2000 high page; the visit never scrolled.
  { t: 'scroll', depth: 0.4, fold: 0.4 },
  { t: 'attn', section: INTRO, ms: 4000 },
  { t: 'attn', section: FAQ, ms: 6000 },
];

export const HEAT_VIEW = {
  pageKey: HEAT_PAGE,
  device: 'all' as const,
  days: 30,
  views: 1,
  bots: 0,
  clicks: [
    { cell: 'g12.25', count: 1 },
    { cell: 'g25.5', count: 1 },
    { cell: 'g37.45', count: 1 },
    { cell: 'g1.49', count: 1 },
    { cell: `s:${INTRO}`, count: 1 },
    { cell: `s:${HERO}`, count: 1 },
    { cell: 's:common-questions', count: 1 },
  ],
  totalClicks: 4,
  scrollReach: Array.from({ length: 21 }, (_, i) => (i <= 8 ? 1 : 0)),
  fold: { avg: 0.4, views: 1, past: 0 },
  foldByDevice: [{ device: 'desktop' as const, avg: 0.4, views: 1, past: 0 }],
  attention: [
    { section: FAQ, avgMs: 6000, views: 1 },
    { section: INTRO, avgMs: 4000, views: 1 },
  ],
  arms: [] as Array<{ arm: string; views: number; suppressed: boolean }>,
  // BEH-01 (ADR 1288) — the fixture's visit sends no source (a tab from before it).
  // Left untyped (`never[]`): a `source: string` here is not a `HeatSource`, and this
  // file has no imports (the backend type-checks it too).
  sources: [],
  sections: [
    { id: HERO, type: 'hero', heading: 'Ship the release', position: 1 },
    { id: INTRO, type: 'richText', heading: '', position: 2 },
    { id: FAQ, type: 'faq', heading: 'Common questions', position: 3 },
  ],
};
