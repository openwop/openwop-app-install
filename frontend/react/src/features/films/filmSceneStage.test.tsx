import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { blankFilm, filmSteps, type FilmElement, type FilmSpec } from '../../../../../contracts/films.js';
import { composeFilmRegistry } from '../../../../../contracts/filmSceneRegistry.js';
import type { FilmSceneDriver } from '../../../../../contracts/filmSceneDriver.js';
import type { FilmSceneContext, FilmSceneRenderer } from '../../../../../contracts/filmSceneRenderer.js';
import { hostFilmTransition, type FilmTransition } from '../../../../../contracts/filmTransitions.js';
import { composeFilmModules, filmDescriptorEntries } from '../../filmScenes/registry.js';
import { FilmScenesContext } from '../../filmScenes/context.js';
import { fakeDriver, FakeSurface, installBitmapRenderer, lastBitmap, soft } from '../../filmScenes/__tests__/fakeCanvas.js';
import { FilmStage } from './FilmStage.js';
import { FilmAudience, FilmPresenter } from './FilmPresenter.js';

/** ADR 1208 P3: scene elements drawn on the stage through the shared-context driver. */
const schema = { type: 'object', additionalProperties: false, properties: { color: { type: 'string', maxLength: 7 } } };
const desc = (name: string) => ({ [`x/contracts/adopter/film-scenes/test/${name}.ts`]: { filmSceneDescriptor: { id: `test.${name}@1`, paramsSchema: schema, maxParamsBytes: 512, sourceSha256: 'a'.repeat(64) } } });
const registry = composeFilmRegistry(filmDescriptorEntries({ ...desc('bars'), ...desc('gl'), ...desc('broken'), ...desc('refuses'),
  'x/contracts/adopter/film-scenes/test/sweep.ts': { filmTransitionDescriptor: { id: 'test.sweep@1', sourceSha256: 'a'.repeat(64) } } }), ['test']);

const frozen: boolean[] = [];
/** Fills the left `phase` fraction with the params colour: a pure function of its frame. */
const bars: FilmSceneRenderer = {
  context: '2d',
  init: c => ({ draw: f => { frozen.push(Object.isFrozen(f.params)); const s = soft(c); s.fillStyle = (f.params as { color?: string }).color ?? '#336699'; s.fillRect(0, 0, f.width * f.phase, f.height); }, dispose: () => undefined }),
  text: (_p, phase) => `${Math.round(phase * 3)} of 3 rungs`,
};
const gl: FilmSceneRenderer = { context: 'webgl2', init: () => ({ draw: () => undefined, dispose: () => undefined }), text: () => 'GPU scene' };
/** A fade with a light-sweep overlay that draws only strictly inside the transition. */
const sweep: FilmTransition = { id: 'test.sweep@1', composite: hostFilmTransition('openwop.fade@1')!.composite, overlay: {
  context: '2d', text: () => '',
  init: c => ({ draw: f => { const { phase, width, height } = f as { phase: number; width: number; height: number }; if (phase > 0 && phase < 1) { const s = soft(c as FilmSceneContext); s.fillStyle = '#ffffff'; s.fillRect(width * phase, 0, 4, height); } }, dispose: () => undefined }),
} };
const modules = composeFilmModules(registry, [{ id: 'test', routes: [], filmTransitions: [{ id: 'test.sweep@1', load: async () => sweep }], filmScenes: [
  { id: 'test.bars@1', load: async () => bars },
  { id: 'test.gl@1', load: async () => gl },
  { id: 'test.broken@1', load: () => Promise.reject(new Error('chunk 404')) },
  { id: 'test.refuses@1', load: async () => ({ ...bars, init: () => false }) },
] }]);

let driver: FilmSceneDriver;
const wrap = (node: ReactNode, d: FilmSceneDriver = driver) => <FilmScenesContext.Provider value={{ registry, modules, driver: d }}>{node}</FilmScenesContext.Provider>;
const scene = (id: string, renderer: string, extra: Partial<FilmElement> = {}): FilmElement => ({ id, kind: 'scene', renderer, params: { color: '#ff0000' }, alt: `Alt of ${id}`, width: 0.25, height: 0.25, initial: { x: 0.1, y: 0.1, opacity: 1, scale: 1 }, ...extra });
function film(elements: FilmElement[]): FilmSpec {
  const f = blankFilm('Story');
  f.scenes[0]!.elements.push(...elements);
  f.scenes[0]!.cues.push({ id: 'climb', label: 'Climb', durationMs: 900, changes: elements.map(e => ({ elementId: e.id, to: { phase: 1 } })) });
  return f;
}
const climb = (f: FilmSpec) => filmSteps(f).findIndex(s => s.cueId === 'climb');
const canvasOf = (container: HTMLElement) => container.querySelector<HTMLCanvasElement>('canvas.film-scene-canvas');

beforeEach(() => { installBitmapRenderer(); driver = fakeDriver(); frozen.length = 0; vi.spyOn(console, 'warn').mockImplementation(() => undefined); vi.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('ADR 1208 P3: scene elements on the stage', () => {
  it('draws the evaluated phase, with the same pixels after a jump and after stepping', async () => {
    const f = film([scene('ladder', 'test.bars@1')]), k = climb(f);
    const jump = render(wrap(<FilmStage film={f} position={{ step: k, progress: 0.5, blank: false }} />));
    await waitFor(() => expect(canvasOf(jump.container)).not.toBeNull());
    const jumped = lastBitmap.get(canvasOf(jump.container)!)!;
    expect(jumped.pixels.some(v => v > 0)).toBe(true);
    jump.unmount();
    const step = render(wrap(<FilmStage film={f} position={{ step: k, progress: 0, blank: false }} />));
    await waitFor(() => expect(canvasOf(step.container)).not.toBeNull());
    for (const progress of [0.1, 0.3, 0.45, 0.5]) step.rerender(wrap(<FilmStage film={f} position={{ step: k, progress, blank: false }} />));
    expect(lastBitmap.get(canvasOf(step.container)!)!.pixels).toEqual(jumped.pixels);
    step.rerender(wrap(<FilmStage film={f} position={{ step: k, progress: 1, blank: false }} />));
    expect(lastBitmap.get(canvasOf(step.container)!)!.pixels).not.toEqual(jumped.pixels);
    expect(frozen.length).toBeGreaterThan(0);
    expect(frozen.every(Boolean)).toBe(true);
  });

  it('names the scene by its renderer text(), or its alt before the module loads', async () => {
    const f = film([scene('ladder', 'test.bars@1')]);
    // A fresh module set, so nothing is cached from earlier cases.
    const fresh = composeFilmModules(registry, [{ id: 'test', routes: [], filmScenes: [...modules.scenes].map(([id, load]) => ({ id, load })), filmTransitions: [...modules.transitions].map(([id, load]) => ({ id, load })) }]);
    render(<FilmScenesContext.Provider value={{ registry, modules: fresh, driver }}><FilmStage film={f} position={{ step: 0, progress: 1, blank: false }} /></FilmScenesContext.Provider>);
    expect(screen.getByRole('img').getAttribute('aria-label')).toBe('Story. Alt of ladder');
    await waitFor(() => expect(screen.getByRole('img').getAttribute('aria-label')).toBe('Story. 0 of 3 rungs'));
  });

  it('shows alt on a load failure, on init() === false, and an unknown id with a visible note', async () => {
    const f = film([scene('broken', 'test.broken@1'), scene('refuses', 'test.refuses@1'), scene('gone', 'test.removed@1')]);
    const { container } = render(wrap(<FilmStage film={f} position={{ step: 0, progress: 1, blank: false }} />));
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(canvasOf(container)).toBeNull();
    expect(container.textContent).toContain('Alt of broken');
    expect(container.textContent).toContain('Alt of refuses');
    expect(container.textContent).toContain('Alt of gone');
    expect(container.textContent?.match(/This scene can’t be drawn here\./g)).toHaveLength(1);
  });

  it('shows alt when the WebGL context is lost, and draws again when it is restored', async () => {
    const f = film([scene('gpu', 'test.gl@1')]);
    const { container } = render(wrap(<FilmStage film={f} position={{ step: 0, progress: 1, blank: false }} />));
    await waitFor(() => expect(canvasOf(container)).not.toBeNull());
    const surface = FakeSurface.all.at(-1)!;
    act(() => surface.fire('webglcontextlost'));
    expect(canvasOf(container)).toBeNull();
    expect(container.textContent).toContain('Alt of gpu');
    act(() => surface.fire('webglcontextrestored'));
    await waitFor(() => expect(canvasOf(container)).not.toBeNull());
    expect(lastBitmap.get(canvasOf(container)!)!.label).toContain('viewport');
  });

  it('uses ONE WebGL context for four scene elements across the presenter\'s two stages', async () => {
    const f = film(['a', 'b', 'c', 'd'].map(id => scene(id, 'test.gl@1')));
    f.scenes.push({ ...structuredClone(f.scenes[0]!), id: 'second' });
    for (const c of f.scenes[1]!.cues) c.id = `${c.id}-2`;
    const { container } = render(wrap(<FilmPresenter film={f} source="canvas:1:1" />));
    await waitFor(() => expect(container.querySelectorAll('canvas.film-scene-canvas').length).toBe(8));
    expect(FakeSurface.contexts).toEqual({ webgl2: 1 });
    expect(driver.live).toBe(8);
  });

  it('bounds live instances per document, falling back to alt past the budget', async () => {
    const small = fakeDriver(2);
    const f = film(['a', 'b', 'c'].map(id => scene(id, 'test.bars@1')));
    const { container } = render(wrap(<FilmStage film={f} position={{ step: 0, progress: 1, blank: false }} />, small));
    await waitFor(() => expect(container.querySelectorAll('canvas.film-scene-canvas').length).toBe(2));
    expect(container.textContent).toContain('Alt of c');
    expect(small.live).toBe(2);
  });

  it('draws a registered transition\'s overlay above both layers only while it runs', async () => {
    const f = film([]); f.scenes.push({ id: 'next', title: 'Next', enter: { transition: 'test.sweep@1', durationMs: 600 }, elements: [{ id: 't', kind: 'text', text: 'Next', width: 0.5, height: 0.2, initial: { x: 0, y: 0, opacity: 1, scale: 1 } }], cues: [] });
    const k = filmSteps(f).findIndex(s => s.sceneId === 'next');
    const view = render(wrap(<FilmStage film={f} position={{ step: k, progress: 0.5, blank: false }} />));
    await waitFor(() => expect(view.container.querySelector('[data-layer="overlay"] canvas')).not.toBeNull());
    expect([...view.container.querySelectorAll<HTMLElement>('.film-layer')].map(l => l.dataset.layer)).toEqual(['outgoing', 'incoming', 'overlay']);
    expect(lastBitmap.get(view.container.querySelector<HTMLCanvasElement>('[data-layer="overlay"] canvas')!)!.pixels.some(v => v > 0)).toBe(true);
    view.rerender(wrap(<FilmStage film={f} position={{ step: k, progress: 1, blank: false }} />));
    expect(view.container.querySelector('[data-layer="overlay"]')).toBeNull();
    view.rerender(wrap(<FilmStage film={f} position={{ step: k, progress: 0.5, blank: false }} reducedMotion />));
    expect(view.container.querySelector('.film-layer')).toBeNull();
  });

  it('the audience window draws scene elements from the snapshot alone', async () => {
    class Channel { static opened: Channel[] = []; onmessage: ((e: { data: unknown }) => void) | null = null; constructor() { Channel.opened.push(this); } postMessage() { /* receive-only */ } close() { /* none */ } }
    vi.stubGlobal('BroadcastChannel', Channel);
    window.history.replaceState(null, '', '/films/audience#channel=test-session&source=canvas%3A1%3A7');
    render(wrap(<FilmAudience />));
    const f = film([scene('ladder', 'test.bars@1')]);
    act(() => Channel.opened[0]!.onmessage?.({ data: { type: 'snapshot', source: 'canvas:1:7', film: f, position: { step: climb(f), progress: 0.5, blank: false }, assetUrls: {} } }));
    await waitFor(() => expect(document.querySelector('canvas.film-scene-canvas')).not.toBeNull());
    expect(lastBitmap.get(document.querySelector<HTMLCanvasElement>('canvas.film-scene-canvas')!)!.pixels.some(v => v > 0)).toBe(true);
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });
});
