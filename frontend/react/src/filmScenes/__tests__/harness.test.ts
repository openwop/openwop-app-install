import { describe, expect, it } from 'vitest';
import { filmSceneHarnessIssues, filmTransitionOverlayIssues, type FilmSceneHarnessSurface } from '../../../../../contracts/filmSceneHarness.js';
import { hostFilmTransition, type FilmTransition } from '../../../../../contracts/filmTransitions.js';
import type { FilmSceneContext, FilmSceneRenderer } from '../../../../../contracts/filmSceneRenderer.js';

/** ADR 1208 P2: the conformance harness passes a pure renderer and reds impure ones.
 * jsdom has no canvas, so the surface is a tiny software 2D context. */
class Soft2D {
  data: Uint8ClampedArray; fillStyle = '#000000';
  constructor(readonly width: number, readonly height: number) { this.data = new Uint8ClampedArray(width * height * 4); }
  fillRect(x: number, y: number, w: number, h: number) {
    const v = Number.parseInt(this.fillStyle.slice(1), 16);
    for (let j = Math.max(0, Math.floor(y)); j < Math.min(this.height, Math.floor(y + h)); j++) for (let i = Math.max(0, Math.floor(x)); i < Math.min(this.width, Math.floor(x + w)); i++) {
      const o = (j * this.width + i) * 4; this.data.set([(v >> 16) & 255, (v >> 8) & 255, v & 255, 255], o);
    }
  }
}
const surface = (w: number, h: number): FilmSceneHarnessSurface => {
  const soft = new Soft2D(w, h);
  return { context: soft as unknown as FilmSceneContext, clear: () => soft.data.fill(0), pixels: () => soft.data };
};
const ctx2d = (c: FilmSceneContext) => c as unknown as Soft2D;
const color = (params: unknown) => (params as { color: string }).color;
/** Bars up to `phase`, colour from params; sets all state it uses in each draw. */
const pure: FilmSceneRenderer = {
  context: '2d',
  init: c => ({ draw: f => { const s = ctx2d(c); s.fillStyle = color(f.params); s.fillRect(0, 0, f.width * f.phase, f.height); }, dispose: () => undefined }),
  text: (params, phase) => `${color(params)} at ${Math.round(phase * 100)}%`,
};
const run = (r: FilmSceneRenderer) => filmSceneHarnessIssues(r, { params: { color: '#ff0000' }, otherParams: { color: '#00ff00' }, createSurface: surface });

describe('ADR 1208 P2: film scene conformance harness', () => {
  it('passes a pure, stateless renderer', () => { expect(run(pure)).toEqual([]); });
  it('reds randomness, clocks and network', () => {
    const random: FilmSceneRenderer = { ...pure, init: c => ({ draw: f => { const s = ctx2d(c); s.fillStyle = color(f.params); s.fillRect(0, 0, f.width * Math.random(), f.height); }, dispose: () => undefined }) };
    expect(run(random)).toContain('draw: used Math.random');
    const clock: FilmSceneRenderer = { ...pure, text: () => String(Date.now()) };
    expect(run(clock)).toContain('text: used Date.now');
    const network: FilmSceneRenderer = { ...pure, init: c => { void fetch('/api/secrets'); return pure.init(c, { pixelRatio: 1, colorScheme: 'light' }); } };
    expect(run(network)).toContain('init: used fetch');
    const storage: FilmSceneRenderer = { ...pure, text: () => localStorage.getItem('x') ?? '' };
    expect(run(storage)).toContain('text: used localStorage');
  });
  it('reds hidden state: seek mismatch and shared-context leakage', () => {
    let calls = 0;
    const counting: FilmSceneRenderer = { ...pure, init: c => ({ draw: f => { calls++; const s = ctx2d(c); s.fillStyle = color(f.params); s.fillRect(0, 0, Math.min(f.width, calls), f.height); }, dispose: () => undefined }) };
    expect(run(counting).some(i => i.includes('after stepping differs from drawing after a jump'))).toBe(true);
    const leaky: FilmSceneRenderer = { ...pure, init: (c, _env) => { const s = ctx2d(c); const mine = s.fillStyle === '#000000' ? '#ff0000' : '#00ff00'; s.fillStyle = mine; return { draw: f => { s.fillRect(0, 0, f.width * f.phase, f.height); }, dispose: () => undefined }; } };
    expect(run(leaky)).toContain('draws depend on state another instance on the shared context changed');
  });
  it('reds a non-idempotent dispose, an unbounded text and a renderer that cannot init', () => {
    const once: FilmSceneRenderer = { ...pure, init: c => { let gone = false; const i = pure.init(c, { pixelRatio: 1, colorScheme: 'light' }); return i && { draw: i.draw, dispose: () => { if (gone) throw new Error('already disposed'); gone = true; } }; } };
    expect(run(once)).toContain('dispose is not idempotent: threw: already disposed');
    expect(run({ ...pure, text: () => 'x'.repeat(1001) })).toContain('text must return at most 1000 characters');
    expect(run({ ...pure, init: () => false })).toContain('init returned false on the harness surface');
  });
  it('restores every trapped global afterwards', () => {
    const before = [globalThis.fetch, Math.random, Date.now, performance.now];
    run(pure);
    expect([globalThis.fetch, Math.random, Date.now, performance.now]).toEqual(before);
  });
  it('checks a transition overlay draws nothing at progress 0 and 1', () => {
    const fade = hostFilmTransition('openwop.fade@1')!;
    const overlay = (inside: (p: number) => boolean): FilmTransition => ({ ...fade, id: 'test.sweep@1', overlay: {
      context: '2d', text: () => '',
      init: c => ({ draw: f => { const { phase, width, height } = f as { phase: number; width: number; height: number }; if (inside(phase)) { const s = ctx2d(c as FilmSceneContext); s.fillStyle = '#ffffff'; s.fillRect(0, 0, width, height); } }, dispose: () => undefined }),
    } });
    expect(filmTransitionOverlayIssues(overlay(p => p > 0 && p < 1), { createSurface: surface })).toEqual([]);
    expect(filmTransitionOverlayIssues(overlay(p => p <= 1), { createSurface: surface })).toEqual(['overlay draws at progress 0; it must draw nothing at both ends', 'overlay draws at progress 1; it must draw nothing at both ends']);
    expect(filmTransitionOverlayIssues(fade, { createSurface: surface })).toEqual([]);
  });
});
