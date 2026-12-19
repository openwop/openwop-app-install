/**
 * ADR 1243 — the site-port blocks on the page.
 *
 *   D1  a YouTube-only `video` shows a facade: no frame, nothing from YouTube, until
 *       Play; then the youtube-nocookie player, focused.
 *   D2  `films` with `player: 'dialog'`: tiles that open a modal dialog playing the film;
 *       closing it removes the player and returns focus to the tile.
 *   D3  `embed`: a titled, sandboxed, lazy frame; the sandbox never grants top navigation.
 *   D4  `downtimeCalc`: the live site's worked example A, answered through the UI, shows
 *       its figures; a skipped field shows its authored error and stays on the step.
 *   D5  a `cta` film: a muted, looping, decorative video behind the band, with a pause
 *       control; a cross-origin path renders no film.
 *
 * Sabotage witnesses: mounting the iframe before Play (D1); keeping the player after
 * close (D2); adding allow-top-navigation (D3); changing the arithmetic or skipping the
 * per-field check (D4); dropping `isInternal` from the cta film (D5) — each reds a case.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { RenderSection } from '../SectionRenderer.js';
import type { Section } from '../cmsClient.js';

afterEach(cleanup);

const mount = (s: Section): HTMLElement => render(<MemoryRouter><RenderSection section={s} mode="public" /></MemoryRouter>).container;
const YT = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

describe('YouTube facade (ADR 1243 D1)', () => {
  it('loads nothing from YouTube until Play, then the nocookie player takes focus', () => {
    const c = mount({ sectionId: 'v', type: 'video', data: { youtubeUrl: YT, title: 'Site tour', description: 'A tour.' } });
    expect(c.querySelector('iframe')).toBeNull();
    expect(c.innerHTML).not.toMatch(/youtube\.com\/embed|ytimg/);
    fireEvent.click(screen.getByRole('button', { name: /Site tour/ }));
    const frame = c.querySelector('iframe')!;
    expect(frame.getAttribute('src')).toBe('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0&playsinline=1');
    expect(frame.getAttribute('title')).toBe('Site tour');
    expect(document.activeElement).toBe(frame);
  });
});

describe('film dialog gallery (ADR 1243 D2)', () => {
  it('opens the film in a dialog and closes it back to its tile', () => {
    const c = mount({ sectionId: 'f', type: 'films', data: { player: 'dialog', films: [
      { youtubeUrl: YT, title: 'Lifetime services', description: 'Service.' },
      { src: 'https://cdn.example.com/a.mp4', poster: 'https://cdn.example.com/a.jpg', title: 'Shuttle', description: 'A shuttle.', length: '1:10' },
    ] } });
    expect(c.querySelector('iframe, video')).toBeNull();
    const tile = screen.getByRole('button', { name: /Lifetime services/ });
    expect(tile.getAttribute('aria-haspopup')).toBe('dialog');
    fireEvent.click(tile);
    const dialog = c.querySelector('dialog')!;
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(within(dialog).getByTitle('Lifetime services').tagName).toBe('IFRAME');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close the video' }));
    expect(c.querySelector('iframe')).toBeNull();
    expect(document.activeElement).toBe(tile);
    fireEvent.click(screen.getByRole('button', { name: /Shuttle/ }));
    expect(dialog.querySelector('video')?.getAttribute('src')).toBe('https://cdn.example.com/a.mp4');
  });
});

describe('films initialCount: Load more (ADR 1243 D11)', () => {
  const films = Array.from({ length: 6 }, (_, i) => ({ youtubeUrl: YT, title: `Film ${i + 1}`, description: `About ${i + 1}.` }));
  const visible = (c: HTMLElement) => [...c.querySelectorAll('li.fp-film-gallery__item')].filter((li) => !(li as HTMLElement).hidden).length;
  it.each([['dialog'], ['inline']])('shows the first N, then reveals the rest (player %s)', (player) => {
    const c = mount({ sectionId: 'f', type: 'films', data: { ...(player === 'dialog' ? { player } : {}), initialCount: 4, films } });
    expect(c.querySelectorAll('li.fp-film-gallery__item')).toHaveLength(6); // all in the DOM
    expect(visible(c)).toBe(4);
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(visible(c)).toBe(6);
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });
  it('unset, or not smaller than the films, changes nothing', () => {
    for (const data of [{ films }, { initialCount: 6, films }, { initialCount: 24, films }]) {
      const c = mount({ sectionId: 'f', type: 'films', data });
      expect(visible(c)).toBe(6);
      expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
      cleanup();
    }
  });
});

describe('embed (ADR 1243 D3)', () => {
  it('is a titled, lazy, sandboxed frame that cannot navigate the page', () => {
    const c = mount({ sectionId: 'e', type: 'embed', data: { src: 'https://calc.example.com/', title: 'Warehouse story', size: 'tall' } });
    const frame = c.querySelector('iframe')!;
    expect(frame.getAttribute('title')).toBe('Warehouse story');
    expect(frame.getAttribute('loading')).toBe('lazy');
    expect(frame.getAttribute('sandbox')).toContain('allow-scripts');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-top-navigation');
    expect(c.querySelector('.fp-embed--tall')).not.toBeNull();
    // A non-https source renders no frame.
    cleanup();
    expect(mount({ sectionId: 'e', type: 'embed', data: { src: 'javascript:alert(1)', title: 'x' } }).querySelector('iframe')).toBeNull();
  });
});

const MODEL = {
  heading: 'TGW • Warehouse Downtime Calculator',
  introQuestion: 'How much do you think one hour of warehouse downtime costs?',
  guesses: [5000, 10000, 50000, 100000],
  guessError: 'Please select an estimate to continue.',
  sizeError: 'Select warehouse size.',
  industries: [{ label: 'Grocery', ecom: 100, retail: 1000, wholesale: 3000 }, { label: 'Consumer Goods', ecom: 125, retail: 1250, wholesale: 3000 }],
  sizes: [{ label: 'Under 100,000 sq. ft.', points: 1 }, { label: '300,000–750,000 sq. ft.', points: 3 }],
  hoursOptions: [{ label: '8 hours', hours: 8, points: 1 }, { label: '16 hours', hours: 16, points: 2 }],
  durations: [{ label: '15 minutes', hours: 0.25 }, { label: '1 hour', hours: 1 }],
  ordersBands: [{ max: 2499, points: 1 }, { max: 9999, points: 2 }, { max: 29999, points: 3 }, { max: 1e12, points: 4 }],
  laborBands: [{ max: 49, points: 1 }, { max: 149, points: 2 }, { max: 299, points: 3 }, { max: 1e12, points: 4 }],
  ecomBands: [{ max: 24, points: 1 }, { max: 50, points: 2 }, { max: 75, points: 3 }, { max: 100, points: 4 }],
  supportLevels: [{ label: 'Standard Support', min: 5, max: 8 }, { label: 'Enhanced Support', min: 9, max: 13 }],
  laborRate: 35, productivityLoss: 0.7, recoveryMultiplier: 1.5, mixEcom: 22, mixRetail: 15, mixWholesale: 63,
  comparisonText: 'You estimated {guess}. Based on your operation, approximately {revenue} in order revenue could be affected during the selected downtime period.',
  levelText: 'Recommended TGW Support Level: {level}',
};

describe('downtimeCalc (ADR 1243 D4)', () => {
  it('reproduces worked example A through the steps', () => {
    const c = mount({ sectionId: 'd', type: 'downtimeCalc', data: MODEL });
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(screen.getByRole('alert').textContent).toBe('Please select an estimate to continue.');
    fireEvent.click(screen.getByRole('button', { name: '$10,000' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(c.querySelector('.fp-dtc__step')?.textContent).toBe('1 of 2');
    // A skipped field shows its own authored message and stays on the step.
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toContain('Select warehouse size.');
    fireEvent.change(screen.getByLabelText('Facility size'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('Industry'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('Orders per day'), { target: { value: '20,000' } });
    fireEvent.change(screen.getByLabelText('Labor force'), { target: { value: '150' } });
    fireEvent.change(screen.getByLabelText('Operating hours per day'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('Downtime duration'), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(c.querySelector('.fp-dtc__step')?.textContent).toBe('2 of 2');
    expect(c.querySelector('.fp-dtc__aov .fp-calc__v')?.textContent).toBe('$2,105');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(c.querySelector('.fp-dtc__compare')?.textContent).toBe('You estimated $10,000. Based on your operation, approximately $2,631,250 in order revenue could be affected during the selected downtime period.');
    expect(c.querySelector('.fp-dtc__big')?.textContent).toBe('$2,631,250');
    expect([...c.querySelectorAll('.fp-dtc__stats dd')].map((n) => n.textContent)).toEqual(['1,250', '$3,675', '1.50h', '$2,105']);
    expect(c.querySelector('.fp-dtc__level-text')?.textContent).toBe('Recommended TGW Support Level: Enhanced Support');
    fireEvent.click(screen.getByRole('button', { name: 'Start over' }));
    expect(c.querySelector('.fp-dtc__step')?.textContent).toBe('Intro');
  });
});

describe('cta background film (ADR 1243 D5)', () => {
  it('plays a muted, decorative loop behind the band, with a pause control', () => {
    const c = mount({ sectionId: 'c', type: 'cta', data: { heading: 'Talk to us', label: 'Contact', url: '/contact', videoSrc: '/tgw/site/media/band.mp4', posterSrc: '/tgw/site/media/band.jpg' } });
    const video = c.querySelector('video')!;
    expect(video.getAttribute('src')).toBe('/tgw/site/media/band.mp4');
    expect(video.muted).toBe(true);
    expect(video.loop).toBe(true);
    expect(video.getAttribute('aria-hidden')).toBe('true');
    expect(c.querySelector('.fp-cta--film')).not.toBeNull();
    expect(c.querySelector('.fp-cta__video-toggle')).not.toBeNull();
  });
  it('renders no film from another origin', () => {
    const c = mount({ sectionId: 'c', type: 'cta', data: { label: 'Contact', url: '/contact', videoSrc: 'https://cdn.example.com/band.mp4', posterSrc: '/p.jpg' } });
    expect(c.querySelector('video')).toBeNull();
  });
});

describe('logo strip (ADR 1243 D6)', () => {
  it('renders one row of bare marks, linked when authored, grey when monochrome', () => {
    const c = mount({ sectionId: 'l', type: 'columns', data: { heading: 'Trusted by', layout: 'logos', monochrome: true, columns: [
      { imageToken: 'tok1', alt: 'Brand one', href: '/customers' }, { imageToken: 'tok2', alt: 'Brand two' },
    ] } });
    const list = c.querySelector('ul.fp-logos')!;
    expect(list.classList.contains('fp-logos--mono')).toBe(true);
    expect([...list.querySelectorAll('img')].map((i) => i.getAttribute('alt'))).toEqual(['Brand one', 'Brand two']);
    expect(screen.getByRole('link', { name: 'Brand one' }).getAttribute('href')).toBe('/customers');
    expect(c.querySelector('.fp-marquee__item--card, .fp-marquee__shot')).toBeNull();
  });
});

describe('columns section button (ADR 1243 D10)', () => {
  const cols = [{ title: 'One', text: 'a' }, { title: 'Two', text: 'b' }];
  it.each([undefined, 'logos', 'stats', 'rows', 'steps', 'incidents', 'showcase', 'list'])('renders one primary button above the note (layout %s)', (layout) => {
    const columns = layout === 'logos' ? [{ imageToken: 't', alt: 'A' }] : cols;
    const c = mount({ sectionId: 'c', type: 'columns', data: { heading: 'Why', ...(layout ? { layout } : {}), columns, ctaLabel: 'Talk to us', ctaUrl: '/contact', note: 'Fine print' } });
    const wrap = c.querySelectorAll('.fp-cols__cta');
    expect(wrap).toHaveLength(1);
    const btn = within(wrap[0] as HTMLElement).getByRole('link', { name: 'Talk to us' });
    expect(btn.className).toContain('fp-btn--primary');
    expect(btn.getAttribute('href')).toBe('/contact');
    const note = [...c.querySelectorAll('p')].find((p) => p.textContent === 'Fine print');
    if (note) expect((wrap[0] as Element).compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
  it('renders nothing without both fields', () => {
    const c = mount({ sectionId: 'c', type: 'columns', data: { heading: 'Why', columns: cols, ctaLabel: 'Talk to us' } });
    expect(c.querySelector('.fp-cols__cta')).toBeNull();
  });
});

describe('cover hero (ADR 1243 D9)', () => {
  const hero = { heading: 'Automation that lasts', ctaLabel: 'Talk to us', ctaUrl: '/contact' };
  it('a video hero with placement cover sets the copy on the film, in the inverse tone', () => {
    const c = mount({ sectionId: 'h', type: 'hero', data: { ...hero, visual: 'video', placement: 'cover', videoSrc: '/tgw/site/media/hero.mp4', posterSrc: '/tgw/site/media/hero.jpg' } });
    const section = c.querySelector('section')!;
    expect(section.classList.contains('fp-hero--cover')).toBe(true);
    expect(section.classList.contains('fp-tone--inverse')).toBe(true);
    expect(section.querySelector('.fp-hero__cover-media video')?.getAttribute('src')).toBe('/tgw/site/media/hero.mp4');
    expect(section.querySelector('.fp-hero__cover-copy h1')?.textContent).toBe('Automation that lasts');
  });
  it('an image hero with placement cover does the same with its photo', () => {
    const c = mount({ sectionId: 'h', type: 'hero', data: { ...hero, visual: 'image', placement: 'cover', imageToken: 'tok', alt: 'A warehouse' } });
    expect(c.querySelector('.fp-hero--cover .fp-hero__cover-media img')?.getAttribute('alt')).toBe('A warehouse');
  });
  it('without cover, a video hero keeps the ADR 1150 band', () => {
    const c = mount({ sectionId: 'h', type: 'hero', data: { ...hero, visual: 'video', videoSrc: '/tgw/site/media/hero.mp4' } });
    expect(c.querySelector('.fp-hero--band.fp-hero--video')).not.toBeNull();
    expect(c.querySelector('.fp-hero--cover')).toBeNull();
  });
  it('the scrim under the copy never thins below 55% of the inverse background', () => {
    const css = readFileSync(join(__dirname, '..', 'designSections.css'), 'utf8');
    const rule = /\.fp-hero--cover::before \{([^}]*)\}/.exec(css)?.[1] ?? '';
    const stops = [...rule.matchAll(/var\(--tone-inverse-bg\) (\d+)%/g)].map((m) => Number(m[1]));
    expect(stops.length).toBeGreaterThanOrEqual(2);
    expect(Math.min(...stops)).toBeGreaterThanOrEqual(55);
  });
});
