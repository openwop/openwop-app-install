/**
 * ADR 1247 — a `video` section's split layout: the copy (head, a markdown body, one
 * button) beside the film.
 *
 *   - `layout: 'split'` is kept; any other layout value is dropped (stacked is the default).
 *   - `side: 'start'` is kept only with the split layout.
 *   - `text` is markdown copy, kept on the base and on an overlay.
 *   - `ctaLabel` / `ctaUrl` are both or neither on the base (the ADR 1243 D10 rule); an
 *     unsafe link is refused; an overlay translates the label and never carries the link.
 *   - The prerender HTML and markdown carry the body and the button.
 *
 * Red when: the both-or-neither check is dropped; an overlay can change the link; the
 * prerender or markdown omits the body or the button; `side` survives without `layout`.
 */
import { describe, expect, it } from 'vitest';
import { validateSection } from '../src/features/cms/cmsService.js';
import { sectionHtml } from '../src/features/publishing/sectionHtml.js';
import { sectionMarkdown } from '../src/features/publishing/sectionMarkdown.js';

const v = (data: Record<string, unknown>, extra: Record<string, unknown> = {}) => validateSection({ type: 'video', data, ...extra }, 'en', 't1');

const FILM = {
  src: 'https://cdn.example.test/tour.mp4',
  poster: 'https://cdn.example.test/tour.jpg',
  title: 'Site tour',
  description: 'A walk through the warehouse.',
  length: '1:57',
};
const SPLIT = { ...FILM, heading: 'See it run', lede: 'Two minutes.', layout: 'split', text: 'Built for **peak**.\n\nSecond paragraph.', ctaLabel: 'Book a visit', ctaUrl: '/contact' };

describe('video split layout validator (ADR 1247)', () => {
  it('keeps layout, side, text and the button on a base save', () => {
    const d = v({ ...SPLIT, side: 'start' }).data;
    expect(d).toMatchObject({ layout: 'split', side: 'start', text: SPLIT.text, ctaLabel: 'Book a visit', ctaUrl: '/contact' });
  });

  it('drops an unknown layout, and drops side without the split layout', () => {
    const d = v({ ...FILM, layout: 'sideways', side: 'start' }).data;
    expect(d).not.toHaveProperty('layout');
    expect(d).not.toHaveProperty('side');
    expect(v({ ...FILM, layout: 'split', side: 'end' }).data).not.toHaveProperty('side');
  });

  it('a stacked film is unchanged: none of the new keys appear', () => {
    const d = v(FILM).data;
    for (const k of ['layout', 'side', 'text', 'ctaLabel', 'ctaUrl']) expect(d).not.toHaveProperty(k);
  });

  it('is both or neither: a label alone, a link alone or an unsafe link is a 400', () => {
    expect(() => v({ ...FILM, ctaLabel: 'Book a visit' })).toThrow(/video.ctaLabel and video.ctaUrl go together/);
    expect(() => v({ ...FILM, ctaUrl: '/contact' })).toThrow(/go together/);
    expect(() => v({ ...FILM, ctaLabel: 'Go', ctaUrl: 'javascript:alert(1)' })).toThrow(/go together/);
  });

  it('a partial save (an overlay) translates the copy and the label; the link stays the base\'s', () => {
    const s = v(SPLIT, { localizations: { es: { text: 'Hecho para el **pico**.', ctaLabel: 'Reserve una visita', ctaUrl: 'https://evil.example.com/' } } });
    expect(s.localizations?.es).toMatchObject({ text: 'Hecho para el **pico**.', ctaLabel: 'Reserve una visita' });
    expect(s.localizations?.es).not.toHaveProperty('ctaUrl');
    // An overlay with a label alone is not a 400: the link is the base's.
    expect(() => v(SPLIT, { localizations: { fr: { ctaLabel: 'Réserver' } } })).not.toThrow();
  });
});

describe('video split layout prerender (ADR 1247)', () => {
  const section = { sectionId: 's', type: 'video' as const, data: SPLIT };

  it('the HTML carries the body and the button before the film', () => {
    const html = sectionHtml(section, { assetBase: 'https://app.example.test' })!;
    expect(html).toContain('Second paragraph.');
    expect(html).toMatch(/<strong>peak<\/strong>/);
    expect(html).toMatch(/<a href="\/contact"[^>]*>Book a visit<\/a>[\s\S]*<figure>/);
  });

  it('the markdown carries the body and a [label](url) line', () => {
    const md = sectionMarkdown(section, 'https://app.example.test')!;
    expect(md).toContain('Built for **peak**.');
    expect(md).toContain('[Book a visit](/contact)');
  });

  it('a film without the new keys prerenders no button', () => {
    const html = sectionHtml({ sectionId: 's', type: 'video', data: FILM }, { assetBase: 'https://app.example.test' })!;
    expect(html).not.toContain('/contact');
  });
});
