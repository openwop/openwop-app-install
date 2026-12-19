import { describe, expect, it } from 'vitest';
import { blankFilm, evaluateFilm, filmSteps } from '../../../../../contracts/films.js';
import { FILM_REVERSE_RATE, firstFilmPosition, moveFilm, validPosition } from './playback.js';
import { fixtureFilms, multiSceneFilm } from './testFilms.js';
const at = (step: number, progress: number) => ({ step, progress, blank: false });
describe('manual film control', () => {
  it('starts one cue, completes before advancing, holds, clamps and reverses on back', () => {
    const film = blankFilm('Story'); const initial = firstFilmPosition();
    const moving = moveFilm(film, initial, 'next');
    expect(moving).toEqual({ position: at(1, 0), direction: 'forward' });
    const completed = moveFilm(film, moving.position, 'next', false, 'forward');
    expect(completed).toEqual({ position: at(1, 1), direction: null });
    expect(moveFilm(film, completed.position, 'next')).toEqual(completed);
    expect(moveFilm(film, completed.position, 'back')).toEqual({ position: at(1, 1), direction: 'reverse' });
    expect(moveFilm(film, initial, 'back')).toEqual({ position: initial, direction: null });
  });
  it('supports reduced motion and rejects stale or out-of-bounds audience positions', () => {
    const film = blankFilm('Story');
    expect(moveFilm(film, firstFilmPosition(), 'next', true).position.progress).toBe(1);
    expect(validPosition(film, { step: 5, progress: 1, blank: false })).toBe(false);
    expect(validPosition(film, { step: 0, progress: NaN, blank: false })).toBe(false);
    expect(validPosition(film, firstFilmPosition())).toBe(true);
  });
});
describe('ADR 1207 D3 — the reversal table', () => {
  const film = blankFilm('Story'); // step 0 = scene start (0 ms), step 1 = a 500 ms cue
  it.each([
    ['held on an animated step, Next', at(0, 1), null, 'next', { position: at(1, 0), direction: 'forward' }],
    ['held on an animated step, Back', at(1, 1), null, 'back', { position: at(1, 1), direction: 'reverse' }],
    ['held on a 0 ms step, Next', at(0, 1), null, 'next', { position: at(1, 0), direction: 'forward' }],
    ['held on a 0 ms step, Back', at(0, 1), null, 'back', { position: at(0, 1), direction: null }],
    ['moving forward, Next', at(1, 0.4), 'forward', 'next', { position: at(1, 1), direction: null }],
    ['moving forward, Back', at(1, 0.4), 'forward', 'back', { position: at(1, 0.4), direction: 'reverse' }],
    ['moving in reverse, Next', at(1, 0.4), 'reverse', 'next', { position: at(1, 0.4), direction: 'forward' }],
    ['moving in reverse, Back', at(1, 0.4), 'reverse', 'back', { position: at(0, 1), direction: null }],
  ] as const)('%s', (_name, position, motion, command, expected) => {
    expect(moveFilm(film, position, command, false, motion)).toEqual(expected);
  });
  it('a cut to the previous held step from a 0 ms scene start crosses scenes', () => {
    const multi = multiSceneFilm(); // step 5 = outro scene start
    expect(moveFilm(multi, at(5, 1), 'back')).toEqual({ position: at(4, 1), direction: null });
  });
  it.each([
    ['held, Next', at(0, 1), null, 'next', at(1, 1)], ['held, Back', at(1, 1), null, 'back', at(0, 1)],
    ['forward, Next', at(1, 0.4), 'forward', 'next', at(1, 1)], ['forward, Back', at(1, 0.4), 'forward', 'back', at(0, 1)],
    ['reverse, Next', at(1, 0.4), 'reverse', 'next', at(1, 1)], ['reverse, Back', at(1, 0.4), 'reverse', 'back', at(0, 1)],
  ] as const)('reduced motion cuts: %s', (_name, position, motion, command, expected) => {
    expect(moveFilm(film, position, command, true, motion)).toEqual({ position: expected, direction: null });
  });
  it('exports one reverse rate', () => { expect(FILM_REVERSE_RATE).toBe(2.4); });
  // Equal up to float rounding: an active cue at p = 1 computes `from + (to - from) * 1`
  // (e.g. -0.5 + 0.6 = 0.09999999999999998), and making that exactly `to` would change
  // existing films' evaluation, which the golden forbids. See the ADR's P3 correction note.
  it('evaluate(k, 0) equals evaluate(k-1, 1) within a scene, for every step of every fixture film', () => {
    let compared = 0;
    for (const f of Object.values(fixtureFilms())) {
      const steps = filmSteps(f);
      for (let k = 1; k < steps.length; k++) if (steps[k]!.sceneId === steps[k - 1]!.sceneId) {
        const landed = evaluateFilm(f, k - 1, 1), reversed = evaluateFilm(f, k, 0);
        expect(reversed.scene).toBe(landed.scene);
        expect(Object.keys(reversed.poses)).toEqual(Object.keys(landed.poses));
        for (const [id, pose] of Object.entries(reversed.poses)) for (const key of ['x', 'y', 'opacity', 'scale'] as const) {
          expect(Math.abs(pose[key] - landed.poses[id]![key])).toBeLessThan(1e-12); compared++;
        }
      }
    }
    expect(compared).toBeGreaterThan(20);
  });
});
