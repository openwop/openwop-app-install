/** ADR 1207 P2 — cue `delayMs`/`holdMs` and the one timeline function. */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { audienceFilm, blankFilm, evaluateFilm, filmSteps, filmTimeline, validateFilm, FILM_LIMITS, type FilmSpec } from '../../../../../contracts/films.js';
import { compileFilmPerformance, filmTimingHash, performanceEvent, validateFilmPerformance } from '../../../../../contracts/filmPerformance.js';
import { useFilmTransport } from './useFilmTransport.js';
import { fixtureFilms } from './testFilms.js';

function timed(delayMs?: number, holdMs?: number, durationMs = 500): FilmSpec {
  const film = blankFilm('Timed');
  const cue = film.scenes[0]!.cues[0]!;
  cue.durationMs = durationMs;
  if (delayMs !== undefined) cue.delayMs = delayMs;
  if (holdMs !== undefined) cue.holdMs = holdMs;
  film.scenes[0]!.cues.push({ id: 'second', label: 'Second', durationMs: 400, changes: [{ elementId: 'heading', to: { opacity: 0 } }] });
  return film;
}
const opacity = (film: FilmSpec, index: number, progress: number) => evaluateFilm(film, index, progress).poses.message!.opacity;

describe('schema bounds', () => {
  it('admits integer delays to 10 s and holds to 60 s, and refuses anything else', () => {
    expect(FILM_LIMITS).toMatchObject({ delayMs: 10_000, holdMs: 60_000 });
    for (const [delay, hold] of [[0, 0], [10_000, 60_000], [1, undefined], [undefined, 1]] as const) expect(validateFilm(timed(delay, hold))).toEqual([]);
    for (const [delay, hold] of [[10_001, undefined], [undefined, 60_001], [-1, undefined], [undefined, -1], [1.5, undefined], [undefined, 0.5], [Infinity, undefined]] as const)
      expect(validateFilm(timed(delay, hold)).length).toBeGreaterThan(0);
    const film = timed(); Object.assign(film.scenes[0]!.cues[0]!, { delayMs: '100' }); expect(validateFilm(film).length).toBeGreaterThan(0);
  });
});

describe('steps and evaluation', () => {
  it('folds the delay into the step total and adds the fields only when the cue has them', () => {
    expect(filmSteps(timed())[1]).toEqual({ sceneId: 'opening', cueId: 'reveal-message', label: 'Reveal message', durationMs: 500 });
    expect(filmSteps(timed(300, 2000))[1]).toEqual({ sceneId: 'opening', cueId: 'reveal-message', label: 'Reveal message', durationMs: 800, delayMs: 300, holdMs: 2000 });
    expect(Object.keys(filmSteps(timed(undefined, 2000))[1]!)).toEqual(['sceneId', 'cueId', 'label', 'durationMs', 'holdMs']);
    expect(filmSteps(timed(undefined, 2000))[1]!.durationMs).toBe(500);
  });
  it('holds the cue still through its delay, then runs it over the rest of the step', () => {
    const film = timed(500, undefined, 500);
    expect(opacity(film, 1, 0)).toBe(0); expect(opacity(film, 1, 0.25)).toBe(0); expect(opacity(film, 1, 0.5)).toBe(0);
    expect(opacity(film, 1, 0.75)).toBe(0.5); expect(opacity(film, 1, 1)).toBe(1);
    expect(opacity(film, 2, 0)).toBe(1); // a completed delayed cue is fully applied under the next
    const instant = timed(400, undefined, 0);
    expect(opacity(instant, 1, 0.99)).toBe(0); expect(opacity(instant, 1, 1)).toBe(1);
  });
  it('a delay of 0 or a hold alone evaluates exactly like no field at all', () => {
    for (const film of [timed(0), timed(undefined, 5000), timed(0, 0)]) for (const p of [0, 0.1, 1 / 3, 19 / 997, 21 / 997, 0.5, 0.9, 1]) // 19/997 and 21/997: (p·500)/500 ≠ p in floating point
      expect(JSON.stringify(evaluateFilm(film, 1, p).poses)).toBe(JSON.stringify(evaluateFilm(timed(), 1, p).poses));
  });
  it('carries the fields to the audience and into the timing hash', async () => {
    expect(audienceFilm(timed(300, 2000)).scenes[0]!.cues[0]).toMatchObject({ delayMs: 300, holdMs: 2000 });
    expect(await filmTimingHash(timed(300))).not.toBe(await filmTimingHash(timed()));
    expect(await filmTimingHash(timed(undefined, 2000))).not.toBe(await filmTimingHash(timed()));
  });
});

describe('filmTimeline', () => {
  it('the motion timeline sums step totals for every fixture film', () => {
    for (const film of [...Object.values(fixtureFilms()), timed(300, 2000)]) {
      const steps = filmSteps(film), line = filmTimeline(film, { holds: false });
      expect(line.at(-1)!.endMs).toBe(steps.reduce((sum, s) => sum + s.durationMs, 0));
      line.forEach((entry, i) => { expect(entry.endMs - entry.startMs).toBe(steps[i]!.durationMs); if (i) expect(entry.startMs).toBe(line[i - 1]!.endMs); });
      expect(filmTimeline(film)).toEqual(line);
    }
  });
  it('the unattended schedule waits each hold before the next step, and only there', () => {
    const film = timed(300, 2000);
    expect(filmTimeline(film, { holds: false })).toEqual([{ startMs: 0, endMs: 0 }, { startMs: 0, endMs: 800 }, { startMs: 800, endMs: 1200 }]);
    expect(filmTimeline(film, { holds: true })).toEqual([{ startMs: 0, endMs: 0 }, { startMs: 0, endMs: 800 }, { startMs: 2800, endMs: 3200 }]);
    for (const f of Object.values(fixtureFilms())) expect(filmTimeline(f, { holds: true })).toEqual(filmTimeline(f, { holds: false }));
  });
});

describe('transport', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { cleanup(); vi.useRealTimers(); });
  it('plays the delay as part of the cue live, and never waits on a hold', () => {
    const film = timed(400, 60_000, 400);
    const { result } = renderHook(() => useFilmTransport(film, false));
    act(() => result.current.move('next'));
    act(() => vi.advanceTimersByTime(200));
    expect(opacity(film, 1, result.current.position.progress)).toBe(0);
    act(() => vi.advanceTimersByTime(400));
    expect(opacity(film, 1, result.current.position.progress)).toBeGreaterThan(0);
    act(() => vi.advanceTimersByTime(300));
    expect(result.current.position).toEqual({ step: 1, progress: 1, blank: false });
    act(() => result.current.move('next')); // a 60 s hold does not hold a live speaker
    expect(result.current.position).toEqual({ step: 2, progress: 0, blank: false });
  });
  it('cuts through a delay under reduced motion', () => {
    const film = timed(5000, undefined, 500);
    const { result } = renderHook(() => useFilmTransport(film, true));
    act(() => result.current.move('next'));
    expect(result.current.position).toEqual({ step: 1, progress: 1, blank: false });
    expect(opacity(film, 1, result.current.position.progress)).toBe(1);
  });
  it('a rehearsal take of a delayed cue validates and reconstructs mid-delay', async () => {
    const film = timed(500, 3000, 500), hash = await filmTimingHash(film);
    const take = { version: 1 as const, filmHash: hash, durationMs: 3000, events: [
      performanceEvent(film, { step: 0, progress: 1, blank: false }, 0),
      performanceEvent(film, { step: 1, progress: 0, blank: false }, 1000),
    ] };
    expect(validateFilmPerformance(film, take, hash)).toEqual([]);
    const at = compileFilmPerformance(film, take);
    expect(opacity(film, 1, at(1250).progress)).toBe(0);
    expect(opacity(film, 1, at(1750).progress)).toBe(0.5);
    expect(at(2500)).toEqual({ step: 1, progress: 1, blank: false });
  });
});
