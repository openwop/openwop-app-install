import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { blankFilm, filmSteps, type FilmSpec } from '../../../../../contracts/films.js';
import { FilmStage } from './FilmStage.js';
import { FilmAudience } from './FilmPresenter.js';
import { moveFilm } from './playback.js';

/** ADR 1208 T1: DOM compositing of scene enter transitions. */
function twoScenes(transition = 'openwop.slide@1'): FilmSpec {
  const film = blankFilm('Story');
  film.scenes.push({ id: 'second', title: 'Second', enter: { transition, durationMs: 600 }, elements: [
    { id: 'body', kind: 'text', text: 'Second scene text', width: 0.5, height: 0.2, initial: { x: 0.1, y: 0.1, opacity: 1, scale: 1 } },
  ], cues: [] });
  return film;
}
const k = (film: FilmSpec) => filmSteps(film).findIndex(s => s.sceneId === 'second');
const layers = (root: ParentNode) => Array.from(root.querySelectorAll<HTMLElement>('.film-layer')).map(l => ({ layer: l.dataset.layer, style: l.getAttribute('style') }));

class Channel {
  static opened: Channel[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(readonly name: string) { Channel.opened.push(this); }
  postMessage() { /* receive-only in these tests */ }
  close() { /* nothing to release */ }
}
function preferReducedMotion(reduce: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: reduce && query.includes('reduce'), addEventListener: () => undefined, removeEventListener: () => undefined }));
}
beforeEach(() => { Channel.opened = []; vi.stubGlobal('BroadcastChannel', Channel); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

describe('ADR 1208 T1: scene transitions on the stage', () => {
  it('renders a film without enter with no layers (unchanged DOM)', () => {
    const film = blankFilm('Story');
    const html = renderToStaticMarkup(<FilmStage film={film} position={{ step: 1, progress: 0.5, blank: false }} />);
    expect(html).not.toContain('film-layer');
    expect(html.startsWith('<div class="film-stage" role="img"')).toBe(true);
  });

  it('composites the outgoing and incoming scenes mid-transition', () => {
    const film = twoScenes();
    const { container } = render(<FilmStage film={film} position={{ step: k(film), progress: 0.5, blank: false }} />);
    expect(layers(container)).toEqual([
      { layer: 'outgoing', style: 'opacity: 1; z-index: 0; transform: translate(-50%, 0%) scale(1);' },
      { layer: 'incoming', style: 'opacity: 1; z-index: 1; transform: translate(50%, 0%) scale(1);' },
    ]);
    expect(container.querySelector('[data-layer="outgoing"]')!.textContent).toContain('One visual story');
    expect(container.querySelector('[data-layer="outgoing"]')!.getAttribute('aria-hidden')).toBe('true');
    expect(container.querySelector('[data-layer="incoming"]')!.textContent).toContain('Second scene text');
    expect(screen.getByRole('img').getAttribute('aria-label')).toBe('Second. Second scene text');
  });

  it('settles to the incoming scene alone, and cuts under reduced motion', () => {
    const film = twoScenes('openwop.fade@1');
    const done = render(<FilmStage film={film} position={{ step: k(film), progress: 1, blank: false }} />);
    expect(layers(done.container)).toEqual([]);
    done.unmount();
    const reduced = render(<FilmStage film={film} position={{ step: k(film), progress: 0.3, blank: false }} reducedMotion />);
    expect(layers(reduced.container)).toEqual([]);
    expect(reduced.container.textContent).toContain('Second scene text');
    expect(reduced.container.textContent).not.toContain('One visual story');
  });

  it('starts, completes and cuts transitions through the existing transport rules', () => {
    const film = twoScenes(), before = { step: k(film) - 1, progress: 1, blank: false };
    const moving = moveFilm(film, before, 'next');
    expect(moving).toEqual({ position: { step: k(film), progress: 0, blank: false }, direction: 'forward' });
    const mid = { ...moving.position, progress: 0.4 };
    expect(moveFilm(film, mid, 'next')).toEqual({ position: { step: k(film), progress: 1, blank: false }, direction: null });
    expect(moveFilm(film, before, 'next', true)).toEqual({ position: { step: k(film), progress: 1, blank: false }, direction: null });
    // Back mid-transition reverses from where it is (ADR 1207 P3), with no
    // transition-specific code, because the transition is an ordinary timed step.
    expect(moveFilm(film, mid, 'back')).toEqual({ position: mid, direction: 'reverse' });
  });

  it('the audience window draws a transition from the snapshot alone, and cuts it for a reduced-motion viewer', () => {
    for (const reduce of [false, true]) {
      preferReducedMotion(reduce);
      window.history.replaceState(null, '', '/films/audience#channel=test-session&source=canvas%3A1%3A7');
      const view = render(<FilmAudience />);
      const film = twoScenes();
      act(() => Channel.opened.at(-1)!.onmessage?.({ data: { type: 'snapshot', source: 'canvas:1:7', film, position: { step: k(film), progress: 0.5, blank: false }, assetUrls: {} } }));
      expect(layers(document.body).map(l => l.layer)).toEqual(reduce ? [] : ['outgoing', 'incoming']);
      view.unmount();
    }
  });
});
