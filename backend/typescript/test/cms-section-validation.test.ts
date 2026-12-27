/**
 * CMS section validation (ADR 0027 front-page enrichment) — the new optional
 * fields + the `safeLink` CTA guard. Pure unit test over `validateSection`.
 *
 * Guards: `safeLink` keeps internal paths and explicit http(s)/mailto URLs and
 * drops `javascript:` plus the protocol-relative `//` and `/\` open-redirect
 * shapes (a stored-XSS / open-redirect vector on a public page); a CTA url never
 * survives without its label; hero `visual` and column `layout` are closed sets.
 * Sabotage (grade-tests w16): `isInternalHref(s)` → `s.startsWith('/')` reds the
 * protocol-relative case; returning the raw string reds the `javascript:` case.
 */
import { describe, expect, it } from 'vitest';
import { validateSection } from '../src/features/cms/cmsService.js';

const data = (raw: object): Record<string, unknown> => validateSection(raw).data;

describe('cms section validation — hero CTAs + safeLink', () => {
  const hero = (ctaUrl: string) => data({ type: 'hero', data: { heading: 'H', ctaLabel: 'Go', ctaUrl } });

  it('keeps an internal app path', () => {
    expect(hero('/chat').ctaUrl).toBe('/chat');
  });
  it('strips a javascript: URL (not http(s)/mailto, not an internal path)', () => {
    expect(hero('javascript:alert(1)').ctaUrl).toBe('');
  });
  it('rejects a protocol-relative / backslash open-redirect shape', () => {
    expect(hero('//evil.com').ctaUrl).toBe('');
    expect(hero('/\\evil.com').ctaUrl).toBe('');
  });
  it('keeps a safe external https URL', () => {
    expect(hero('https://openwop.dev').ctaUrl).toBe('https://openwop.dev');
  });
  it('drops a CTA whose label is empty (no orphan url)', () => {
    expect(data({ type: 'hero', data: { heading: 'H', ctaUrl: '/chat' } }).ctaUrl).toBeUndefined();
  });
  it('preserves the hero eyebrow', () => {
    expect(data({ type: 'hero', data: { heading: 'H', eyebrow: 'v1.1' } }).eyebrow).toBe('v1.1');
  });
  it('keeps a closed hero visual and its image alt text, but drops unknown visual modes', () => {
    expect(data({ type: 'hero', data: { heading: 'H', visual: 'journey', imageToken: 'media:hero', alt: 'A winding path' } }))
      .toMatchObject({ visual: 'journey', imageToken: 'media:hero', alt: 'A winding path' });
    expect(data({ type: 'hero', data: { heading: 'H', visual: 'javascript:alert(1)' } }).visual).toBeUndefined();
    expect(data({ type: 'hero', data: { heading: 'H', visual: 'run' } }).visual).toBe('run');
    expect(data({ type: 'hero', data: { heading: 'H', visual: 'film' } }).visual).toBe('film'); // ADR 0762
  });
});

describe('cms section validation — columns layout + titles', () => {
  const cols = (layout?: string) => data({ type: 'columns', data: { ...(layout ? { layout } : {}), eyebrow: 'X', heading: 'Y', columns: [{ title: 'T', text: 'B' }] } });

  it('keeps a valid layout', () => {
    expect(cols('steps').layout).toBe('steps');
    expect(cols('stats').layout).toBe('stats');
    expect(cols('showcase').layout).toBe('showcase');
    expect(cols('rows').layout).toBe('rows');
    // ADR 0762
    expect(cols('prompts').layout).toBe('prompts');
    expect(cols('dives').layout).toBe('dives');
  });
  it('defaults an unknown or missing layout to "cards"', () => {
    expect(cols('bogus').layout).toBe('cards');
    expect(cols(undefined).layout).toBe('cards');
  });
  it('preserves per-column title + body and the section eyebrow/heading', () => {
    const d = cols('cards');
    expect(d.eyebrow).toBe('X');
    expect(d.heading).toBe('Y');
    expect((d.columns as { title?: string; text?: string }[])[0]).toEqual({ title: 'T', text: 'B' });
  });
  it('keeps a safe per-card href + optional flag, and drops an unsafe href', () => {
    const d = data({ type: 'columns', data: { columns: [
      { title: 'A', text: 'a', href: '/agents', optional: true },
      { title: 'B', text: 'b', href: 'javascript:alert(1)' },
      { title: 'C', text: 'c', href: '//evil.example' },
    ] } });
    const c = d.columns as { title?: string; text?: string; href?: string; optional?: boolean }[];
    expect(c[0]).toEqual({ title: 'A', text: 'a', href: '/agents', optional: true });
    expect(c[1].href).toBeUndefined();   // javascript: scheme rejected by safeLink
    expect(c[2].href).toBeUndefined();   // protocol-relative // rejected (open-redirect shape)
  });
});

describe('cms section validation — cta band + richText head', () => {
  it('cta keeps eyebrow/heading/subheading + safeLink url', () => {
    const d = data({ type: 'cta', data: { eyebrow: 'Go', heading: 'See it', subheading: 'now', label: 'Open', url: '/chat' } });
    expect(d).toMatchObject({ eyebrow: 'Go', heading: 'See it', subheading: 'now', label: 'Open', url: '/chat' });
  });
  it('richText keeps optional eyebrow + heading', () => {
    const d = data({ type: 'richText', data: { eyebrow: 'The protocol', heading: 'Open wire', text: 'body' } });
    expect(d).toMatchObject({ eyebrow: 'The protocol', heading: 'Open wire', text: 'body' });
  });
});

// Campaign Studio PAG-04 (ADR 1287) — a section's settings per kind of screen.
// Red when: `buildSectionData` stops keeping `responsive` (the save drops it, the
// gap the requirement named); `cleanResponsive` keeps an unknown device or choice,
// or an order outside 1–20; a locale overlay carries its own `responsive`.
describe('cms section validation — per-device settings (PAG-04)', () => {
  it('keeps a mobile-only change and leaves desktop and tablet without settings', () => {
    const d = data({ type: 'cta', data: { heading: 'Go', label: 'Start', url: '/start', responsive: { mobile: { hidden: true, spacing: 'compact' } } } });
    expect(d.responsive).toEqual({ mobile: { hidden: true, spacing: 'compact' } });
  });
  it('keeps every closed choice on every device', () => {
    const all = { hidden: true, order: 3, spacing: 'roomy', align: 'center', size: 'smaller', oneColumn: true };
    const d = data({ type: 'columns', data: { heading: 'H', responsive: { desktop: all, tablet: { ...all, spacing: 'none', align: 'end', size: 'larger' }, mobile: { ...all, order: 20, align: 'start' } } } });
    expect(d.responsive).toEqual({ desktop: all, tablet: { ...all, spacing: 'none', align: 'end', size: 'larger' }, mobile: { ...all, order: 20, align: 'start' } });
  });
  it('drops unknown devices, unknown choices, bad orders and non-true flags', () => {
    const d = data({ type: 'cta', data: { heading: 'Go', label: 'Start', url: '/start', responsive: {
      watch: { hidden: true },
      mobile: { hidden: 'yes', order: 21, spacing: 'huge', align: 'justify', size: 'tiny', oneColumn: 1, color: 'red' },
      tablet: { order: 0 },
      desktop: { order: 2.5, align: 'end' },
    } } });
    expect(d.responsive).toEqual({ desktop: { align: 'end' } });
    expect(data({ type: 'cta', data: { heading: 'Go', label: 'Start', url: '/start', responsive: { mobile: { order: 21 } } } }).responsive).toBeUndefined();
    expect(data({ type: 'cta', data: { heading: 'Go', label: 'Start', url: '/start', responsive: ['mobile'] } }).responsive).toBeUndefined();
  });
  it('is kept on the base layer only: an overlay never carries it', () => {
    const s = validateSection({ type: 'cta', data: { heading: 'Go', label: 'Start', url: '/start', responsive: { mobile: { hidden: true } } }, localizations: { fr: { heading: 'Allez', responsive: { mobile: { spacing: 'none', hidden: true } } } } });
    expect(s.data.responsive).toEqual({ mobile: { hidden: true } });
    expect(s.localizations?.fr).toEqual({ heading: 'Allez' });
  });
  it('is never read out of a fields section, whose keys are the author\'s own', () => {
    const s = validateSection({ type: 'fields', data: { responsive: 'mobile' } });
    expect(s.data.responsive).toBe('mobile');
  });
});
