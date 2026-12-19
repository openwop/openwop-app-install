/**
 * ADR 1247 — a `video` section's split layout on the page.
 *
 *   - `layout: 'split'` renders the copy (head, markdown body, one primary button) in
 *     one column and the film in the other; `side: 'start'` adds the film-first modifier.
 *   - Without both button fields, no button renders.
 *   - A split section with `film2` keeps the stacked two-film layout.
 *   - D7: the body, button and footnote show in every layout, so a reader sees what
 *     the prerender gives a crawler.
 *
 * Sabotage witnesses: dropping the split branch, the `!second` guard, the stacked
 * copy, or the split footnote reds a case.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { RenderSection } from '../SectionRenderer.js';
import type { Section } from '../cmsClient.js';

afterEach(cleanup);

const mount = (s: Section): HTMLElement => render(<MemoryRouter><RenderSection section={s} mode="public" /></MemoryRouter>).container;
const FILM = { src: 'https://cdn.example.test/tour.mp4', poster: 'https://cdn.example.test/tour.jpg', title: 'Site tour', description: 'A tour.', length: '1:57' };
const SPLIT = { ...FILM, heading: 'See it run', lede: 'Two minutes.', layout: 'split', text: 'Built for **peak**.', ctaLabel: 'Book a visit', ctaUrl: '/contact' };

describe('video split layout (ADR 1247)', () => {
  it('puts the head, body and one primary button beside the film', () => {
    const c = mount({ sectionId: 'v', type: 'video', data: SPLIT });
    const section = c.querySelector('section')!;
    expect(section.classList.contains('fp-video-split')).toBe(true);
    const grid = section.querySelector('.fp-video-split__grid')!;
    expect(grid.classList.contains('fp-video-split__grid--start')).toBe(false);
    const copy = grid.querySelector('.fp-video-split__copy') as HTMLElement;
    expect(copy.querySelector('h2')?.textContent).toBe('See it run');
    expect(copy.querySelector('.fp-video-split__body strong')?.textContent).toBe('peak');
    const btn = within(copy).getByRole('link', { name: 'Book a visit' });
    expect(btn.getAttribute('href')).toBe('/contact');
    expect(btn.className).toContain('fp-btn--primary');
    expect(c.querySelectorAll('.fp-video-split__cta')).toHaveLength(1);
    expect(grid.querySelector('.fp-video-split__media')).not.toBeNull();
    expect(copy.querySelector('.fp-video-split__media')).toBeNull();
  });

  it('side start marks the film-first grid', () => {
    const c = mount({ sectionId: 'v', type: 'video', data: { ...SPLIT, side: 'start' } });
    expect(c.querySelector('.fp-video-split__grid')?.classList.contains('fp-video-split__grid--start')).toBe(true);
  });

  it('renders no button without both fields', () => {
    const c = mount({ sectionId: 'v', type: 'video', data: { ...SPLIT, ctaUrl: undefined } });
    expect(c.querySelector('.fp-video-split__cta')).toBeNull();
  });

  it('a second film keeps the stacked layout', () => {
    const c = mount({ sectionId: 'v', type: 'video', data: { ...SPLIT, film2: { ...FILM, title: 'Second' } } });
    expect(c.querySelector('.fp-video-split')).toBeNull();
    expect(c.querySelector('section')?.classList.contains('fp-films')).toBe(true);
  });

  it('a section without layout renders as before', () => {
    const c = mount({ sectionId: 'v', type: 'video', data: FILM });
    expect(c.querySelector('.fp-video-split')).toBeNull();
    expect(c.querySelector('.fp-video-copy')).toBeNull();
  });

  it.each([
    ['stacked', { layout: undefined }],
    ['two-film', { film2: { ...FILM, title: 'Second' } }],
  ])('the %s layout shows the body and button too (D7)', (_name, over) => {
    const c = mount({ sectionId: 'v', type: 'video', data: { ...SPLIT, ...over } });
    const copy = c.querySelector('.fp-video-copy') as HTMLElement;
    expect(copy.querySelector('strong')?.textContent).toBe('peak');
    expect(within(copy).getByRole('link', { name: 'Book a visit' }).getAttribute('href')).toBe('/contact');
  });

  it('the split layout keeps the footnote, under the film (D7)', () => {
    const c = mount({ sectionId: 'v', type: 'video', data: { ...SPLIT, note: 'Filmed on site.' } });
    expect(c.querySelector('.fp-video-split__media .fp-films__note')?.textContent).toBe('Filmed on site.');
  });
});
