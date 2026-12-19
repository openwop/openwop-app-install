/** ADR 1207 P3 — reversible cues in the transport, the presenter, the audience and rehearsal takes. */
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { blankFilm, evaluateFilm, filmSteps, validateFilm, type FilmSceneEnter, type FilmSpec } from '../../../../../contracts/films.js';
import { compileFilmPerformance, FILM_REVERSE_RATE, performanceEvent, validateFilmPerformance, type FilmPerformance } from '../../../../../contracts/filmPerformance.js';
import { FilmPresenter, type FilmPositionReport } from './FilmPresenter.js';
import { moveFilm } from './playback.js';
import { useFilmTransport } from './useFilmTransport.js';

class Channel {
  static opened: Channel[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  sent: { position?: { step: number; progress: number } }[] = [];
  constructor(readonly name: string) { Channel.opened.push(this); }
  postMessage(data: unknown) { this.sent.push(structuredClone(data) as Channel['sent'][number]); }
  close() { /* test double */ }
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const film = () => blankFilm('Reverse'); // step 1: a 500 ms cue

describe('transport', () => {
  it('Back from a held cue plays it backwards at the reverse rate, then rests on the previous step', () => {
    const { result } = renderHook(({ f }) => useFilmTransport(f, false), { initialProps: { f: film() } });
    act(() => result.current.move('next')); act(() => vi.advanceTimersByTime(600));
    expect(result.current).toMatchObject({ position: { step: 1, progress: 1 }, direction: null });
    act(() => result.current.move('back'));
    expect(result.current).toMatchObject({ position: { step: 1, progress: 1 }, direction: 'reverse' });
    act(() => vi.advanceTimersByTime(100));
    const p = result.current.position.progress;
    // Rendered positions follow animation frames, so allow two 16 ms frames of lag.
    expect(p).toBeLessThan(1 - 68 * FILM_REVERSE_RATE / 500); expect(p).toBeGreaterThan(1 - 100 * FILM_REVERSE_RATE / 500);
    act(() => vi.advanceTimersByTime(150)); // 500 / 2.4 ≈ 208 ms in all
    expect(result.current).toMatchObject({ position: { step: 0, progress: 1, blank: false }, direction: null });
  });
  it('a press against the motion reverses from the current t; a press with it completes', () => {
    const { result } = renderHook(({ f }) => useFilmTransport(f, false), { initialProps: { f: film() } });
    act(() => result.current.move('next')); act(() => vi.advanceTimersByTime(250));
    const forwardAt = result.current.position.progress;
    act(() => result.current.move('back'));
    expect(result.current.direction).toBe('reverse'); expect(Math.abs(result.current.position.progress - forwardAt)).toBeLessThan(0.1);
    act(() => vi.advanceTimersByTime(50));
    const reversedAt = result.current.position.progress;
    expect(reversedAt).toBeLessThan(forwardAt);
    act(() => result.current.move('next')); // resume forward from where it is
    expect(result.current.direction).toBe('forward'); expect(Math.abs(result.current.position.progress - reversedAt)).toBeLessThan(0.1);
    act(() => vi.advanceTimersByTime(50)); expect(result.current.position.progress).toBeGreaterThan(reversedAt);
    act(() => result.current.move('back')); act(() => result.current.move('back')); // second Back completes the reversal
    expect(result.current).toMatchObject({ position: { step: 0, progress: 1 }, direction: null });
  });
  it('reduced motion never animates in either direction', () => {
    const { result } = renderHook(({ f }) => useFilmTransport(f, true), { initialProps: { f: film() } });
    const seen: number[] = [];
    act(() => result.current.move('next')); seen.push(result.current.position.progress);
    act(() => vi.advanceTimersByTime(100)); seen.push(result.current.position.progress);
    act(() => result.current.move('back')); seen.push(result.current.position.progress);
    act(() => vi.advanceTimersByTime(100)); seen.push(result.current.position.progress);
    expect(seen).toEqual([1, 1, 1, 1]);
    expect(result.current).toMatchObject({ position: { step: 0 }, direction: null });
  });
  it('turning reduced motion on mid-reversal lands at once', () => {
    const f = film(); const { result, rerender } = renderHook(({ reduced }) => useFilmTransport(f, reduced), { initialProps: { reduced: false } });
    act(() => result.current.move('next')); act(() => result.current.move('next')); act(() => result.current.move('back'));
    act(() => vi.advanceTimersByTime(50)); expect(result.current.direction).toBe('reverse');
    rerender({ reduced: true });
    expect(result.current).toMatchObject({ position: { step: 0, progress: 1 }, direction: null });
  });
});

/** Two scenes; the second enters with a 600 ms ADR 1208 transition, or has none. */
function twoScenes(enter?: FilmSceneEnter): FilmSpec {
  const f = film();
  f.scenes.push({ id: 'second', title: 'Second', ...(enter ? { enter } : {}), elements: [
    { id: 'body', kind: 'text', text: 'Second scene', width: 0.5, height: 0.2, initial: { x: 0.1, y: 0.1, opacity: 1, scale: 1 } },
  ], cues: [] });
  return f;
}
/** Hold on the second scene's start step: Next to the cue, let it settle, Next again, let it settle. */
function heldOnSecondScene(f: FilmSpec) {
  const hook = renderHook(({ x }) => useFilmTransport(x, false), { initialProps: { x: f } });
  act(() => hook.result.current.move('next')); act(() => vi.advanceTimersByTime(600));
  act(() => hook.result.current.move('next')); act(() => vi.advanceTimersByTime(700));
  return hook;
}

// CORRECTED 2026-12-12 (ADR 1207 D3 table): since ADR 1208, a scene start with an enter
// transition has a non-zero step duration, so Back reverses it like any animated step.
// A scene start with no transition is still a 0 ms step and still cuts.
describe('scene starts after ADR 1208', () => {
  const withEnter = () => twoScenes({ transition: 'openwop.fade@1', durationMs: 600 });
  it('the fixtures are valid films with the expected scene-start durations', () => {
    expect(validateFilm(withEnter())).toEqual([]); expect(validateFilm(twoScenes())).toEqual([]);
    expect(filmSteps(withEnter())[2]).toMatchObject({ sceneId: 'second', cueId: null, durationMs: 600, transition: 'openwop.fade@1' });
    expect(filmSteps(twoScenes())[2]).toMatchObject({ sceneId: 'second', cueId: null, durationMs: 0 });
  });
  it('moveFilm: Back held on an enter-transition scene start reverses it; a plain scene start cuts', () => {
    const held = { step: 2, progress: 1, blank: false };
    expect(moveFilm(withEnter(), held, 'back')).toEqual({ position: held, direction: 'reverse' });
    expect(moveFilm(twoScenes(), held, 'back')).toEqual({ position: { step: 1, progress: 1, blank: false }, direction: null });
    // Reduced motion still cuts the transition.
    expect(moveFilm(withEnter(), held, 'back', true)).toEqual({ position: { step: 1, progress: 1, blank: false }, direction: null });
  });
  it('transport: Back on an enter-transition scene start plays the transition backwards, then rests on the previous scene', () => {
    const f = withEnter();
    const { result } = heldOnSecondScene(f);
    expect(result.current).toMatchObject({ position: { step: 2, progress: 1 }, direction: null });
    act(() => result.current.move('back'));
    expect(result.current.direction).toBe('reverse');
    act(() => vi.advanceTimersByTime(100));
    const mid = result.current.position;
    expect(mid.step).toBe(2); expect(mid.progress).toBeGreaterThan(0); expect(mid.progress).toBeLessThan(1);
    // Mid-reversal the stage composites both scenes with the transition running backwards.
    const evaluated = evaluateFilm(f, mid.step, mid.progress);
    expect(evaluated.scene.id).toBe('second'); expect(evaluated.previous?.scene.id).toBe('opening');
    expect(evaluated.transition).toEqual({ id: 'openwop.fade@1', progress: mid.progress });
    act(() => vi.advanceTimersByTime(50));
    expect(result.current.position.progress).toBeLessThan(mid.progress);
    act(() => vi.advanceTimersByTime(200)); // 600 / 2.4 = 250 ms in all
    expect(result.current).toMatchObject({ position: { step: 1, progress: 1 }, direction: null });
  });
  it('transport: Back on a scene start with no transition still cuts to the previous step', () => {
    const { result } = heldOnSecondScene(twoScenes());
    expect(result.current).toMatchObject({ position: { step: 2, progress: 1 }, direction: null });
    act(() => result.current.move('back'));
    expect(result.current).toMatchObject({ position: { step: 1, progress: 1 }, direction: null });
  });
});

describe('rehearsal takes', () => {
  it('a reversal round-trips through capture and replay', () => {
    const f = film(), hash = 'b'.repeat(64);
    const { result } = renderHook(() => useFilmTransport(f, false));
    act(() => result.current.startCapture(hash));
    act(() => result.current.move('next')); act(() => vi.advanceTimersByTime(600));
    act(() => result.current.move('back')); act(() => vi.advanceTimersByTime(100));
    const live = result.current.position.progress;
    act(() => vi.advanceTimersByTime(400)); act(() => result.current.stopCapture());
    const take = result.current.draft!.performance;
    expect(take.events.map(e => e.reverse)).toEqual([undefined, undefined, true]);
    expect(validateFilmPerformance(f, take, hash)).toEqual([]);
    const sample = compileFilmPerformance(f, take);
    expect(Math.abs(sample(700).progress - live)).toBeLessThan(0.1); expect(sample(700).reverse).toBe(true);
    expect(sample(1000)).toEqual({ step: 0, progress: 1, blank: false });
    act(() => result.current.review(take)); act(() => result.current.seek(700));
    expect(result.current.direction).toBe('reverse'); expect(result.current.position).toEqual({ step: 1, progress: sample(700).progress, blank: false });
    act(() => result.current.seek(1000)); expect(result.current.position).toEqual({ step: 0, progress: 1, blank: false });
  });
  it('existing forward-only v1 takes validate and replay exactly as before', () => {
    const f = film();
    const take: FilmPerformance = { version: 1, filmHash: 'c'.repeat(64), durationMs: 3000, events: [
      performanceEvent(f, { step: 0, progress: 1, blank: false }, 0), performanceEvent(f, { step: 1, progress: 0, blank: false }, 1000),
      performanceEvent(f, { step: 0, progress: 1, blank: false }, 2000),
    ] };
    expect(JSON.stringify(take.events)).not.toContain('reverse');
    expect(validateFilmPerformance(f, take, take.filmHash)).toEqual([]);
    const sample = compileFilmPerformance(f, take);
    expect([sample(1250), sample(1999), sample(2500)]).toEqual([{ step: 1, progress: 0.5, blank: false }, { step: 1, progress: 1, blank: false }, { step: 0, progress: 1, blank: false }]);
  });
  it('refuses a malformed reverse mark', () => {
    const f = film(), hash = 'd'.repeat(64);
    const base = (reverse: unknown, progress = 0.5, step = 1): FilmPerformance => ({ version: 1, filmHash: hash, durationMs: 2000, events: [
      performanceEvent(f, { step: 0, progress: 1, blank: false }, 0), { ...performanceEvent(f, { step, progress, blank: false }, 100), animate: step === 1, reverse } as FilmPerformance['events'][number],
    ] });
    expect(validateFilmPerformance(f, base(true), hash)).toEqual([]);
    for (const bad of [base(false), base('yes'), base(true, 0), base(true, 0.5, 0)]) expect(validateFilmPerformance(f, bad, hash).length).toBeGreaterThan(0);
  });
});

describe('presenter and audience', () => {
  it('reports the reversal, says so in the step status, and mirrors it frame by frame', () => {
    vi.stubGlobal('BroadcastChannel', Channel); Channel.opened = [];
    vi.spyOn(window, 'open').mockReturnValue({ closed: false, opener: window } as Window);
    const reports: FilmPositionReport[] = [];
    const stable = film();
    render(<FilmPresenter film={stable} source="canvas:r:1" onPosition={r => reports.push(r)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open audience window' }));
    fireEvent.keyDown(window, { key: 'ArrowRight' }); act(() => vi.advanceTimersByTime(600));
    const channel = Channel.opened[0]!; channel.sent = [];
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(screen.getByText(/Cue 2 of 2 · Reversing/)).toBeTruthy();
    expect(reports.at(-1)).toMatchObject({ stepIndex: 1, playing: true, direction: 'reverse', positionMs: 500 });
    for (let t = 0; t < 300; t += 16) act(() => vi.advanceTimersByTime(16));
    expect(screen.getByText(/Cue 1 of 2 · Holding/)).toBeTruthy();
    expect(reports.at(-1)).toMatchObject({ stepIndex: 0, playing: false, direction: null });
    const mid = channel.sent.filter(m => m.position?.step === 1 && m.position.progress > 0 && m.position.progress < 1);
    expect(mid.length).toBeGreaterThan(5);
    expect(mid.every((m, i) => i === 0 || m.position!.progress <= mid[i - 1]!.position!.progress)).toBe(true);
    expect(channel.sent.every(m => !m.position || Object.keys(m.position).sort().join() === 'blank,progress,step')).toBe(true);
  });
});
