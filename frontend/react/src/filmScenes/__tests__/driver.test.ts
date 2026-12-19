import { describe, expect, it } from 'vitest';
import { createFilmSceneDriver, FILM_RENDER_SCALES, nextRenderScale } from '../../../../../contracts/filmSceneDriver.js';
import type { FilmSceneRenderer } from '../../../../../contracts/filmSceneRenderer.js';
import { FakeGL, FakeSurface, soft } from './fakeCanvas.js';

/** ADR 1208 D5/D7: the shared-context driver. */
const env = { pixelRatio: 1, colorScheme: 'light' as const };
const frame = { phase: 0.5, pose: { x: 0, y: 0, opacity: 1, scale: 1 }, params: {}, width: 40, height: 20 };
const target = () => { const got: unknown[] = []; return { got, transferFromImageBitmap: (b: ImageBitmap | null) => { got.push(b); } }; };

describe('ADR 1208 P3: shared-context driver', () => {
  it('creates one context per kind, sizes and clears the surface before every draw', () => {
    let leftover = -1;
    const twoD: FilmSceneRenderer = { context: '2d', init: c => ({ draw: () => { leftover = soft(c).data.reduce((a, b) => a + b, 0); soft(c).fillRect(0, 0, 40, 20); }, dispose: () => undefined }), text: () => '' };
    const surfaces: FakeSurface[] = [];
    const driver = createFilmSceneDriver({ createSurface: () => { const s = new FakeSurface(); surfaces.push(s); return s; } });
    const a = driver.mount(twoD, env)!, b = driver.mount(twoD, env)!;
    const t = target();
    expect(a.draw(frame, t)).toBe(true);
    // Same size, so nothing resizes the surface: only the driver's clear empties it.
    expect(b.draw(frame, t)).toBe(true);
    expect(leftover).toBe(0);
    expect(b.draw({ ...frame, width: 10, height: 10 }, t)).toBe(true);
    expect(surfaces).toHaveLength(1);
    expect([surfaces[0]!.width, surfaces[0]!.height]).toEqual([10, 10]);
    expect(t.got).toHaveLength(3);
  });
  it('sets the viewport and clears GL state before each WebGL draw', () => {
    let gl: FakeGL | null = null;
    const r: FilmSceneRenderer = { context: 'webgl2', init: c => { gl = c as unknown as FakeGL; return { draw: () => undefined, dispose: () => undefined }; }, text: () => '' };
    const driver = createFilmSceneDriver({ createSurface: () => new FakeSurface() });
    driver.mount(r, env)!.draw(frame, target());
    expect(gl!.calls).toEqual(['bind', 'viewport 40x20', 'clear']);
  });
  it('returns null when there is no surface, init refuses or throws, or the budget is spent', () => {
    const ok: FilmSceneRenderer = { context: '2d', init: () => ({ draw: () => undefined, dispose: () => undefined }), text: () => '' };
    expect(createFilmSceneDriver({ createSurface: () => null }).mount(ok, env)).toBeNull();
    const driver = createFilmSceneDriver({ createSurface: () => new FakeSurface(), maxInstances: 1 });
    expect(driver.mount({ ...ok, init: () => false }, env)).toBeNull();
    expect(driver.mount({ ...ok, init: () => { throw new Error('no'); } }, env)).toBeNull();
    const one = driver.mount(ok, env)!;
    expect(driver.mount(ok, env)).toBeNull();
    one.dispose(); one.dispose();
    expect(driver.mount(ok, env)).not.toBeNull();
  });
  it('a renderer that throws while drawing makes the frame fail instead of breaking the stage', () => {
    const bad: FilmSceneRenderer = { context: '2d', init: () => ({ draw: () => { throw new Error('boom'); }, dispose: () => undefined }), text: () => '' };
    expect(createFilmSceneDriver({ createSurface: () => new FakeSurface() }).mount(bad, env)!.draw(frame, target())).toBe(false);
  });
  it('walks the shared render-scale ladder from measured draw time', () => {
    expect(FILM_RENDER_SCALES).toEqual([1, 0.84, 0.7, 0.58]);
    expect(nextRenderScale(1, 20)).toBe(0.84);
    expect(nextRenderScale(0.58, 20)).toBe(0.58);
    expect(nextRenderScale(0.7, 2)).toBe(0.84);
    expect(nextRenderScale(0.84, 8)).toBe(0.84);
    let clock = 0;
    const slow: FilmSceneRenderer = { context: '2d', init: () => ({ draw: () => { clock += 30; }, dispose: () => undefined }), text: () => '' };
    const driver = createFilmSceneDriver({ createSurface: () => new FakeSurface(), now: () => clock });
    const m = driver.mount(slow, env)!;
    m.draw(frame, target()); m.draw(frame, target());
    expect(driver.renderScale).toBe(0.7);
  });
});
