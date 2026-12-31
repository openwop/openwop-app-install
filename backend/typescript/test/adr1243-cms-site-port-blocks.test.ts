/**
 * ADR 1243 — CMS blocks for porting an existing marketing site.
 *
 *   - D1: a `video` section may be a YouTube video with no file (facade + nocookie player);
 *     the URL must name a video; its VideoObject uses `embedUrl` when there is no file.
 *   - D2: a `films` film may be a YouTube video; `player: 'dialog'` is kept on the base.
 *   - D3: an `embed` frames only an https origin in OPENWOP_CMS_EMBED_ORIGINS; a stored row
 *     keeps a URL whose origin has since left the list; the prerender links it.
 *   - D4: `downtimeCalc` — both arithmetic copies reproduce the three live-site worked
 *     examples; the validator is closed (required lists, a mix that totals 100, numbers
 *     only); an overlay changes words, never figures.
 *   - D5: a `cta` background film is two same-origin paths, the poster required.
 *
 * Red when: either math copy changes alone; a worked example drifts by a cent; an
 * off-list origin, an http URL or a non-video YouTube URL is kept; an overlay can change
 * a figure; a cross-origin cta film or a posterless one is kept.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as be from '../src/features/cms/downtimeMath.js';
import * as fe from '../../../frontend/react/src/features/cms/downtimeMath.js';
import { youtubeVideoId as beYt, cmsEmbedOrigins, designSectionHtml, designSectionMarkdown } from '../src/features/cms/designSections.js';
import { youtubeVideoId as feYt } from '../../../frontend/react/src/features/cms/youtube.js';
import { validateSection } from '../src/features/cms/cmsService.js';
import { videoObject } from '../src/features/publishing/prerenderService.js';
import { sectionHtml } from '../src/features/publishing/sectionHtml.js';
import { sectionMarkdown } from '../src/features/publishing/sectionMarkdown.js';

const v = (type: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => validateSection({ type, data, ...extra }, 'en', 't1');
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

/** The live site's model, as transcribed from its page code (calculator.md). */
const TGW: be.DowntimeModel = {
  industries: [
    { ecom: 100, retail: 1000, wholesale: 3000 }, // grocery
    { ecom: 100, retail: 750, wholesale: 2000 }, // fashion
    { ecom: 150, retail: 1000, wholesale: 2500 }, // general
    { ecom: 125, retail: 1250, wholesale: 3000 }, // consumer
    { ecom: 450, retail: 1500, wholesale: 4000 }, // industrial
    { ecom: 200, retail: 1500, wholesale: 5000 }, // healthcare
  ],
  sizes: [{ points: 1 }, { points: 2 }, { points: 3 }, { points: 4 }],
  hoursOptions: [{ hours: 8, points: 1 }, { hours: 16, points: 2 }, { hours: 24, points: 4 }],
  ordersBands: [{ max: 2499, points: 1 }, { max: 9999, points: 2 }, { max: 29999, points: 3 }, { max: 999999999999, points: 4 }],
  laborBands: [{ max: 49, points: 1 }, { max: 149, points: 2 }, { max: 299, points: 3 }, { max: 999999999999, points: 4 }],
  ecomBands: [{ max: 24, points: 1 }, { max: 50, points: 2 }, { max: 75, points: 3 }, { max: 100, points: 4 }],
  supportLevels: [{ min: 5, max: 8 }, { min: 9, max: 13 }, { min: 14, max: 17 }, { min: 18, max: 20 }],
  laborRate: 35, productivityLoss: 0.7, recoveryMultiplier: 1.5,
};

const CASES: { name: string; input: be.DowntimeInput; revenue: number; delayed: number; aov: number; labor: number; disruption: number; points: number; level: number }[] = [
  { name: 'A: consumer goods, 1 hour', input: { size: 2, industry: 3, hoursOption: 1, ordersPerDay: 20000, laborForce: 150, downtimeHours: 1, mix: { ecom: 22, retail: 15, wholesale: 63 } },
    revenue: 2_631_250, delayed: 1250, aov: 2105, labor: 3675, disruption: 1.5, points: 12, level: 1 },
  { name: 'B: healthcare, custom 3 h, slider moved', input: { size: 3, industry: 5, hoursOption: 2, ordersPerDay: 50000, laborForce: 400, downtimeHours: 3, mix: { ecom: 1.13, retail: 19, wholesale: 79.87 } },
    revenue: 26_754_750, delayed: 6250, aov: 4280.76, labor: 29_400, disruption: 4.5, points: 17, level: 2 },
  { name: 'C: fashion, 15 min, custom AOV', input: { size: 0, industry: 1, hoursOption: 0, ordersPerDay: 1800, laborForce: 40, downtimeHours: 0.25, mix: { ecom: 22, retail: 15, wholesale: 63 }, customAov: 485 },
    revenue: 27_281.25, delayed: 56.25, aov: 485, labor: 245, disruption: 0.375, points: 5, level: 0 },
];

describe('downtime arithmetic (ADR 1243 D4)', () => {
  it('both halves reproduce the three worked examples from the live site', () => {
    for (const c of CASES) {
      for (const [side, m] of [['backend', be], ['frontend', fe]] as const) {
        const r = m.computeDowntime(TGW, c.input);
        expect(r, `${side} ${c.name}`).not.toBeNull();
        expect(r!.revenue, `${side} ${c.name} revenue`).toBeCloseTo(c.revenue, 2);
        expect(r!.delayedOrders).toBeCloseTo(c.delayed, 6);
        expect(r!.aov).toBeCloseTo(c.aov, 2);
        expect(r!.laborCost).toBeCloseTo(c.labor, 6);
        expect(r!.disruptionHours).toBeCloseTo(c.disruption, 6);
        expect(r!.points).toBe(c.points);
        expect(r!.level).toBe(c.level);
      }
    }
    // The displayed figures the live site showed (whole currency units).
    expect(Math.round(be.computeDowntime(TGW, CASES[2]!.input)!.revenue)).toBe(27_281);
  });

  it('a missing or non-positive answer, an unknown option or a mix off 100 gives no result', () => {
    const base = CASES[0]!.input;
    for (const bad of [{ ordersPerDay: 0 }, { laborForce: -1 }, { downtimeHours: 0 }, { industry: 9 }, { hoursOption: 7 }, { mix: { ecom: 50, retail: 50, wholesale: 1 } }]) {
      expect(be.computeDowntime(TGW, { ...base, ...bad }), JSON.stringify(bad)).toBeNull();
      expect(fe.computeDowntime(TGW, { ...base, ...bad })).toBeNull();
    }
  });

  it('linked sliders keep the total at 100, in proportion, and agree on both halves', () => {
    for (const m of [be, fe]) {
      expect(m.rebalanceMix({ ecom: 22, retail: 15, wholesale: 63 }, 'ecom', 40)).toEqual({ ecom: 40, retail: 12, wholesale: 48 });
      expect(m.rebalanceMix({ ecom: 100, retail: 0, wholesale: 0 }, 'ecom', 50)).toEqual({ ecom: 50, retail: 25, wholesale: 25 });
      expect(m.rebalanceMix({ ecom: 22, retail: 15, wholesale: 63 }, 'retail', 0).retail).toBe(1); // clamped to 1
      expect(m.bandPoints(TGW.ordersBands, 2499)).toBe(1);
      expect(m.bandPoints(TGW.ordersBands, 2500)).toBe(2);
      expect(m.bandPoints(TGW.ordersBands, 1e15)).toBe(4); // past every band: the last
    }
  });
});

const MODEL_DATA = {
  heading: 'Warehouse Downtime Calculator',
  introQuestion: 'How much do you think one hour of warehouse downtime costs?',
  guesses: [5000, 10000, 50000, 100000],
  industries: [{ label: 'Grocery', ecom: 100, retail: 1000, wholesale: 3000 }, { label: 'Fashion & Apparel', ecom: 100, retail: 750, wholesale: 2000 }],
  sizes: [{ label: 'Under 100,000 sq. ft.', points: 1 }, { label: '750,000+ sq. ft.', points: 4 }],
  hoursOptions: [{ label: '8 hours', hours: 8, points: 1 }, { label: '24 hours', hours: 24, points: 4 }],
  durations: [{ label: '15 minutes', hours: 0.25 }, { label: '1 hour', hours: 1 }],
  allowCustomDuration: true,
  ordersBands: TGW.ordersBands, laborBands: TGW.laborBands, ecomBands: TGW.ecomBands,
  supportLevels: [{ label: 'Standard Support', min: 5, max: 8 }, { label: 'Enhanced Support', min: 9, max: 13 }],
  laborRate: 35, productivityLoss: 0.7, recoveryMultiplier: 1.5,
  mixEcom: 22, mixRetail: 15, mixWholesale: 63,
  ctaLabel: 'Talk to Lifetime Services Expert', ctaUrl: '/lifetime-services',
  aboutText: 'Results are estimates.',
};

describe('downtimeCalc validator (ADR 1243 D4)', () => {
  it('keeps a full model, its copy and the cta link', () => {
    const d = v('downtimeCalc', MODEL_DATA).data;
    expect(d.industries).toEqual(MODEL_DATA.industries);
    expect(d.guesses).toEqual([5000, 10000, 50000, 100000]);
    expect(d).toMatchObject({ introQuestion: MODEL_DATA.introQuestion, ctaUrl: '/lifetime-services', allowCustomDuration: true, mixEcom: 22 });
  });

  it('requires every list and the three rates, and a mix that totals 100', () => {
    for (const k of ['industries', 'sizes', 'hoursOptions', 'durations', 'supportLevels', 'ordersBands', 'laborBands', 'ecomBands', 'laborRate']) {
      const { [k]: _drop, ...rest } = MODEL_DATA as Record<string, unknown>;
      expect(() => v('downtimeCalc', rest), k).toThrow(/downtimeCalc\./);
    }
    expect(() => v('downtimeCalc', { ...MODEL_DATA, mixEcom: 30 })).toThrow(/total 100/);
  });

  // ADR 1243 review: a base save answers what it cannot keep with a 400, never a silent drop.
  // Sabotage, restored, red: set `strict` to false in the downtimeCalc case of designSections.ts.
  it.each([
    ['a string in a list figure', { industries: [...MODEL_DATA.industries, { label: 'Bad', ecom: '100', retail: 1, wholesale: 1 }] }, /industries\[2\]/],
    ['an item without its label', { sizes: [{ points: 1 }] }, /sizes\[0\]/],
    ['an unknown key on an item', { sizes: [{ label: 'S', points: 1, colour: 'red' }] }, /sizes\[0\] has unknown field/],
    ['a band out of range', { ordersBands: [{ max: 1e13, points: 1 }] }, /ordersBands\[0\]/],
    ['a string guess', { guesses: [5000, '10000'] }, /guesses\[1\]/],
    ['a negative guess', { guesses: [-1] }, /guesses\[0\]/],
    ['too many guesses', { guesses: [1, 2, 3, 4, 5, 6, 7] }, /guesses holds at most/],
    ['a javascript: link', { ctaUrl: 'javascript:alert(1)' }, /ctaUrl/],
    ['an unknown key', { html: '<b>x</b>' }, /unknown field\(s\): html/],
    ['an out-of-range rate', { productivityLoss: 7 }, /productivityLoss/],
    ['a bad currency', { currency: 'dollars' }, /currency/],
    ['a non-boolean switch', { allowCustomDuration: 'yes' }, /allowCustomDuration/],
  ])('a base save refuses %s', (_what, patch, re) => {
    expect(() => v('downtimeCalc', { ...MODEL_DATA, ...patch })).toThrow(re);
  });

  it('an overlay drops what it cannot keep, and never carries its own link', () => {
    const s = v('downtimeCalc', MODEL_DATA, { localizations: { es: {
      introQuestion: '¿Cuánto?', ctaUrl: 'https://evil.example.com/', html: '<b>x</b>', guesses: ['x'],
    } } });
    expect(s.localizations?.es).toMatchObject({ introQuestion: '¿Cuánto?' });
    expect(s.localizations?.es).not.toHaveProperty('ctaUrl');
    expect(s.localizations?.es).not.toHaveProperty('html');
  });

  it('an overlay translates words; the figures stay the base\'s', () => {
    const s = v('downtimeCalc', MODEL_DATA, { localizations: { es: {
      introQuestion: '¿Cuánto cuesta una hora?', laborRate: 1, guesses: [1],
      industries: [{ label: 'Comestibles', ecom: 1, retail: 1, wholesale: 1 }, { label: 'Moda', ecom: 9, retail: 9, wholesale: 9 }],
    } } });
    expect(s.localizations?.es).toEqual({
      introQuestion: '¿Cuánto cuesta una hora?',
      industries: [{ label: 'Comestibles', ecom: 100, retail: 1000, wholesale: 3000 }, { label: 'Moda', ecom: 100, retail: 750, wholesale: 2000 }],
    });
  });

  it('a translated list of another length is the base\'s own copy, never the translation\'s figures', () => {
    const s = v('downtimeCalc', MODEL_DATA, { localizations: { es: {
      industries: [{ label: 'Comestibles', ecom: 1, retail: 1, wholesale: 1 }, { label: 'Moda', ecom: 9, retail: 9, wholesale: 9 }, { label: 'Extra', ecom: 5, retail: 5, wholesale: 5 }],
    } } });
    expect(s.localizations?.es).toEqual({ industries: MODEL_DATA.industries });
  });

  it('the prerender and markdown describe the estimator', () => {
    const d = v('downtimeCalc', MODEL_DATA).data;
    const html = designSectionHtml('downtimeCalc', d, '<h2>H</h2>\n', esc)!;
    expect(html).toContain(MODEL_DATA.introQuestion);
    expect(html).toContain('Industries: Grocery, Fashion &amp; Apparel.');
    expect(html).toContain('$35');
    expect(designSectionMarkdown('downtimeCalc', d, '## H\n\n')).toContain('Support levels: Standard Support, Enhanced Support.');
  });
});

describe('embed (ADR 1243 D3)', () => {
  const prior = process.env.OPENWOP_CMS_EMBED_ORIGINS;
  afterEach(() => { if (prior === undefined) delete process.env.OPENWOP_CMS_EMBED_ORIGINS; else process.env.OPENWOP_CMS_EMBED_ORIGINS = prior; });

  it('frames nothing while the allowlist is unset', () => {
    delete process.env.OPENWOP_CMS_EMBED_ORIGINS;
    expect(cmsEmbedOrigins().size).toBe(0);
    expect(() => v('embed', { src: 'https://calc.example.com/', title: 'Calc' })).toThrow(/allowlisted origin/);
  });

  it('keeps an allowlisted https URL and refuses another origin, http, credentials and a missing title', () => {
    process.env.OPENWOP_CMS_EMBED_ORIGINS = 'https://calc.example.com, https://other.example.org/ignored-path http://plain.example.com';
    expect([...cmsEmbedOrigins()]).toEqual(['https://calc.example.com', 'https://other.example.org']);
    expect(v('embed', { src: 'https://calc.example.com/app?x=1', title: 'Calc', size: 'tall' }).data).toMatchObject({ src: 'https://calc.example.com/app?x=1', title: 'Calc', size: 'tall' });
    expect(() => v('embed', { src: 'https://evil.example.net/', title: 'Calc' })).toThrow(/allowlisted/);
    expect(() => v('embed', { src: 'http://calc.example.com/', title: 'Calc' })).toThrow(/https/);
    expect(() => v('embed', { src: 'http://plain.example.com/', title: 'Calc' })).toThrow();
    expect(() => v('embed', { src: 'https://u:p@calc.example.com/', title: 'Calc' })).toThrow(/credentials/);
    expect(() => v('embed', { src: 'javascript:alert(1)', title: 'Calc' })).toThrow();
    expect(() => v('embed', { src: 'https://calc.example.com/' })).toThrow(/title/);
  });

  it('a stored row keeps an https URL whose origin left the list (ADR 1112 D8), never a non-https one', () => {
    delete process.env.OPENWOP_CMS_EMBED_ORIGINS;
    expect(validateSection({ type: 'embed', data: { src: 'https://calc.example.com/', title: 'Calc' } }, '', 't1').data.src).toBe('https://calc.example.com/');
    expect(() => validateSection({ type: 'embed', data: { src: 'http://calc.example.com/', title: 'Calc' } }, '', 't1')).toThrow();
  });

  it('the prerender links the framed page', () => {
    expect(designSectionHtml('embed', { src: 'https://calc.example.com/', title: 'Calc' }, '', esc)).toContain('<a href="https://calc.example.com/" rel="noopener noreferrer">Calc</a>');
  });
});

describe('base saves refuse, overlays drop (ADR 1243 review)', () => {
  const origins = process.env.OPENWOP_CMS_EMBED_ORIGINS;
  afterEach(() => { if (origins === undefined) delete process.env.OPENWOP_CMS_EMBED_ORIGINS; else process.env.OPENWOP_CMS_EMBED_ORIGINS = origins; });
  const film = { youtubeUrl: 'https://youtu.be/dQw4w9WgXcQ', title: 'T', description: 'D' };
  it('embed: a bad size or an unknown key is a 400; a translation cannot change the framed page', () => {
    process.env.OPENWOP_CMS_EMBED_ORIGINS = 'https://calc.example.com';
    const ok = { src: 'https://calc.example.com/', title: 'Calculator' };
    expect(() => v('embed', { ...ok, size: 'huge' })).toThrow(/embed\.size must be one of/);
    expect(() => v('embed', { ...ok, height: 900 })).toThrow(/unknown field\(s\): height/);
    const s = v('embed', ok, { localizations: { es: { title: 'Calculadora', src: 'https://calc.example.com/es', size: 'huge' } } });
    expect(s.localizations?.es).toEqual({ title: 'Calculadora' });
  });
  it('films: a player other than dialog is a 400 on the base', () => {
    expect(() => v('films', { player: 'carousel', films: [film] })).toThrow(/films\.player must be 'dialog'/);
  });
});

describe('YouTube films (ADR 1243 D1/D2)', () => {
  it('both halves read the same video ids', () => {
    const cases: [string, string | null][] = [
      ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
      ['https://youtu.be/dQw4w9WgXcQ?t=3', 'dQw4w9WgXcQ'],
      ['https://www.youtube.com/embed/dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
      ['https://www.youtube.com/shorts/dQw4w9WgXcQ', 'dQw4w9WgXcQ'],
      ['https://www.youtube.com/@tgw', null],
      ['https://www.youtube.com/watch?v=short', null],
      ['https://evil.example.com/watch?v=dQw4w9WgXcQ', null],
    ];
    for (const [url, id] of cases) { expect(beYt(url), url).toBe(id); expect(feYt(url), url).toBe(id); }
  });

  it('a video section may be a YouTube video alone; a channel URL or no source is refused', () => {
    const d = v('video', { youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Tour', description: 'A site tour.' }).data;
    expect(d).toMatchObject({ youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Tour' });
    expect(d).not.toHaveProperty('src');
    expect(() => v('video', { youtubeUrl: 'https://www.youtube.com/@tgw', title: 'T', description: 'D' })).toThrow(/YouTube video URL/);
    expect(() => v('video', { title: 'T', description: 'D', length: '1:00' })).toThrow(/video\.src is required/);
    // A file film still needs its poster and length.
    expect(() => v('video', { src: 'https://cdn.example.com/a.mp4', title: 'T', description: 'D', length: '1:00' })).toThrow(/poster/);
  });

  it('a films film may be a YouTube video; the dialog player is kept', () => {
    const d = v('films', { player: 'dialog', films: [{ youtubeUrl: 'https://youtu.be/dQw4w9WgXcQ', title: 'Tour', description: 'A tour.' }] }).data;
    expect(d).toMatchObject({ player: 'dialog', films: [{ youtubeUrl: 'https://youtu.be/dQw4w9WgXcQ', title: 'Tour' }] });
    expect(() => v('films', { films: [{ youtubeUrl: 'https://www.youtube.com/@tgw', title: 'T', description: 'D' }] })).toThrow(/YouTube video URL/);
    expect(designSectionHtml('films', d, '', esc)).toContain('Watch on YouTube');
  });

  it('VideoObject uses embedUrl for a YouTube-only film with a poster, and nothing without one', () => {
    const base = { title: 'Tour', description: 'A tour.', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' };
    const o = videoObject({ ...base, poster: 'https://cdn.example.com/p.jpg' }) as Record<string, unknown>;
    expect(o).toMatchObject({ '@type': 'VideoObject', thumbnailUrl: 'https://cdn.example.com/p.jpg', url: base.youtubeUrl });
    expect(o).toHaveProperty('embedUrl');
    expect(o).not.toHaveProperty('contentUrl');
    expect(videoObject(base)).toBeNull();
  });
});

describe('films initialCount (ADR 1243 D11)', () => {
  const yt = (n: number) => ({ youtubeUrl: 'https://youtu.be/dQw4w9WgXcQ', title: `Film ${n}`, description: `About ${n}.` });
  const six = Array.from({ length: 6 }, (_, i) => yt(i + 1));
  it('keeps a whole number 1..24 and round-trips it through the stored shape', () => {
    const d = v('films', { player: 'dialog', initialCount: 4, films: six }).data;
    expect(d).toMatchObject({ player: 'dialog', initialCount: 4 });
    expect(v('films', d).data).toEqual(d);
    expect(v('films', { films: six }).data).not.toHaveProperty('initialCount');
  });
  it('refuses anything else on the base', () => {
    for (const bad of [0, 25, 2.5, '4', -1]) expect(() => v('films', { initialCount: bad, films: six }), String(bad)).toThrow(/initialCount must be a whole number from 1 to 24/);
  });
  it('is a layout setting: an overlay never carries it', () => {
    const s = v('films', { initialCount: 4, films: six }, { localizations: { es: { initialCount: 1, films: six.map((f) => ({ ...f, title: `${f.title} (es)` })) } } });
    expect(s.localizations?.es).not.toHaveProperty('initialCount');
  });
  it('the prerender and markdown still list every film', () => {
    const d = v('films', { initialCount: 2, films: six }).data;
    const html = designSectionHtml('films', d, '', esc);
    for (const f of six) expect(html).toContain(f.title);
    const md = designSectionMarkdown('films', d, '');
    for (const f of six) expect(md).toContain(f.title);
  });
});

describe('cta background film (ADR 1243 D5)', () => {
  const cta = { label: 'Contact', url: '/contact' };
  it('keeps two same-origin paths', () => {
    expect(v('cta', { ...cta, videoSrc: '/tgw/site/media/band.mp4', posterSrc: '/tgw/site/media/band.jpg' }).data)
      .toMatchObject({ videoSrc: '/tgw/site/media/band.mp4', posterSrc: '/tgw/site/media/band.jpg' });
  });
  it('refuses another origin and a film without its poster', () => {
    expect(() => v('cta', { ...cta, videoSrc: 'https://cdn.example.com/band.mp4', posterSrc: '/p.jpg' })).toThrow(/cta\.videoSrc must be a path on this site/);
    expect(() => v('cta', { ...cta, videoSrc: '/band.mp4' })).toThrow(/cta\.posterSrc is required/);
    expect(v('cta', cta).data).not.toHaveProperty('videoSrc');
  });
});

describe('logo strip: columns layout `logos` (ADR 1243 D6)', () => {
  const mark = (i: number, extra: Record<string, unknown> = {}) => ({ imageToken: `tok${i}`, alt: `Brand ${i}`, ...extra });
  it('keeps up to 24 marks with their alt text and links, and monochrome only on a logos strip', () => {
    const strip = (n: number): Record<string, unknown> => ({ layout: 'logos', monochrome: true, columns: Array.from({ length: n }, (_, i) => mark(i, i === 0 ? { href: '/customers' } : {})) });
    const d = v('columns', strip(24)).data;
    expect(() => v('columns', strip(25))).toThrow(/`columns` has 25 items and holds at most 24/);
    // A translation names no layout, so its limit is the base's: all 24 marks stay. Sabotage: drop `{ base: baseData }`.
    const es = v('columns', strip(24), { localizations: { es: { columns: strip(24).columns } } }).localizations?.es;
    expect(es?.columns).toHaveLength(24);
    expect((d.columns as unknown[]).length).toBe(24);
    expect(d).toMatchObject({ layout: 'logos', monochrome: true });
    expect((d.columns as unknown[])[0]).toMatchObject({ imageToken: 'tok0', alt: 'Brand 0', href: '/customers' });
    expect(v('columns', { layout: 'cards', monochrome: true, columns: [{ title: 'A' }] }).data).not.toHaveProperty('monochrome');
    const cards = (n: number): Record<string, unknown> => ({ layout: 'cards', columns: Array.from({ length: n }, (_, i) => ({ title: `T${i}` })) });
    expect((v('columns', cards(16)).data.columns as unknown[]).length).toBe(16);
    expect(() => v('columns', cards(17))).toThrow(/`columns` has 17 items and holds at most 16/);
  });
  it('refuses a mark without a picture or without alt text', () => {
    expect(() => v('columns', { layout: 'logos', columns: [mark(1), { title: 'No picture' }] })).toThrow(/logos strip needs an imageToken/);
    expect(() => v('columns', { layout: 'logos', columns: [{ imageToken: 'tok' }] })).toThrow(/alt is required/);
  });
  it('the prerender shows the marks as pictures; markdown lists their alt text', () => {
    const section = { sectionId: 's', type: 'columns' as const, data: { heading: 'Trusted by', layout: 'logos', columns: [mark(1, { href: 'https://brand.example.com/' }), mark(2)] } };
    const html = sectionHtml(section, { assetBase: 'https://app.example.test' })!;
    expect(html).toContain('<ul><li><a href="https://brand.example.com/" rel="noopener noreferrer"><img src="https://app.example.test/host/openwop-app/assets/tok1" alt="Brand 1" loading="lazy"></a></li><li><img src="https://app.example.test/host/openwop-app/assets/tok2" alt="Brand 2" loading="lazy"></li></ul>');
    expect(sectionMarkdown(section, 'https://app.example.test')).toContain('- Brand 1\n- Brand 2');
  });
});

describe('columns section button (ADR 1243 D10)', () => {
  const cols = [{ title: 'One', text: 'a' }, { title: 'Two', text: 'b' }];
  it('keeps a label and a safe link together, in any layout', () => {
    for (const layout of [undefined, 'logos', 'stats', 'rows', 'steps']) {
      const columns = layout === 'logos' ? [{ imageToken: 't', alt: 'A' }] : layout === 'stats' ? [{ title: '9', text: 'x' }] : cols;
      const d = v('columns', { ...(layout ? { layout } : {}), columns, ctaLabel: 'Talk to us', ctaUrl: '/contact' }).data;
      expect(d).toMatchObject({ ctaLabel: 'Talk to us', ctaUrl: '/contact' });
    }
  });
  it('is both or neither: one without the other, or an unsafe link, is refused', () => {
    expect(() => v('columns', { columns: cols, ctaLabel: 'Talk to us' })).toThrow(/ctaLabel and columns.ctaUrl go together/);
    expect(() => v('columns', { columns: cols, ctaUrl: '/contact' })).toThrow(/go together/);
    expect(() => v('columns', { columns: cols, ctaLabel: 'Go', ctaUrl: 'javascript:alert(1)' })).toThrow();
    expect(v('columns', { columns: cols }).data).not.toHaveProperty('ctaLabel');
  });
  it('does not touch an item\'s own ctaLabel/ctaUrl', () => {
    const d = v('columns', { columns: [{ title: 'One', text: 'a', ctaLabel: 'Item', ctaUrl: '/item' }], ctaLabel: 'Section', ctaUrl: '/section' }).data;
    expect(d).toMatchObject({ ctaLabel: 'Section', ctaUrl: '/section', columns: [{ ctaLabel: 'Item', ctaUrl: '/item' }] });
  });
  it('an overlay translates the label; the link stays the base\'s', () => {
    const s = v('columns', { columns: cols, ctaLabel: 'Talk to us', ctaUrl: '/contact' }, { localizations: { es: { ctaLabel: 'Hablemos', ctaUrl: 'https://evil.example.com/' } } });
    expect(s.localizations?.es).toMatchObject({ ctaLabel: 'Hablemos' });
    expect(s.localizations?.es).not.toHaveProperty('ctaUrl');
  });
  it('the prerender and markdown emit it as a link above the note', () => {
    const section = { sectionId: 's', type: 'columns' as const, data: { heading: 'Why', columns: cols, ctaLabel: 'Talk to us', ctaUrl: '/contact', note: 'Fine print' } };
    const html = sectionHtml(section, { assetBase: 'https://app.example.test' })!;
    expect(html).toMatch(/<a href="\/contact"[^>]*>Talk to us<\/a>[\s\S]*Fine print/);
    expect(sectionMarkdown(section, 'https://app.example.test')).toMatch(/\[Talk to us\]\(\/contact\)\n\nFine print/);
  });
});

describe('cover hero (ADR 1243 D9)', () => {
  it('keeps placement cover on a hero, and refuses nothing else new', () => {
    expect(v('hero', { heading: 'H', visual: 'video', placement: 'cover', videoSrc: '/m/hero.mp4', posterSrc: '/m/hero.jpg' }).data).toMatchObject({ placement: 'cover' });
    expect(v('hero', { heading: 'H', placement: 'floating' }).data).not.toHaveProperty('placement');
  });
});
