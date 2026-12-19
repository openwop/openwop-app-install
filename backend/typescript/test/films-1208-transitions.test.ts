import { describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import { audienceFilm, evaluateFilm, FILM_SCHEMA, filmSteps, validateFilm, type FilmSpec } from '../../../contracts/films.js';
import { filmTransitionIssues, HOST_FILM_TRANSITIONS, hostFilmTransition, type FilmTransition } from '../../../contracts/filmTransitions.js';
import { compileFilmPerformance, filmTimingHash, validateFilmPerformance } from '../../../contracts/filmPerformance.js';
import { storyFilm } from './support/filmIdentityFixtures.js';

/** ADR 1208 T1: scene transitions with host built-ins. */
const withEnter = (transition = 'openwop.fade@1', durationMs = 800): FilmSpec => {
  const film = storyFilm(); film.scenes[1]!.enter = { transition, durationMs }; return film;
};

describe('ADR 1208 T1: scene enter transitions in the contract', () => {
  it('validates enter with a host built-in and refuses the rest on write', () => {
    expect(validateFilm(withEnter())).toEqual([]);
    expect(validateFilm(withEnter('openwop.slide@1'))).toEqual([]);
    expect(validateFilm(withEnter('vendor.sparkle@1'))).toEqual([{ path: 'two', message: 'Unknown scene transition.' }]);
    expect(validateFilm(withEnter('fade'))).toEqual([{ path: 'film.scenes[1].enter.transition', message: 'Use a stable alphanumeric ID.' }]);
    expect(validateFilm(withEnter('openwop.fade@1', 10_001))).toEqual([{ path: 'film.scenes[1].enter.durationMs', message: 'Number is outside film limits.' }]);
    const first = storyFilm(); first.scenes[0]!.enter = { transition: 'openwop.fade@1', durationMs: 500 };
    expect(validateFilm(first)).toEqual([{ path: 'one', message: 'The first scene has no scene to transition from.' }]);
    const extra = withEnter(); (extra.scenes[1]!.enter as unknown as Record<string, unknown>).params = {};
    expect(validateFilm(extra).length).toBeGreaterThan(0);
  });

  it('the advertised canvas.film schema still compiles under Ajv 2020-12 and agrees on enter', () => {
    // Same dialect and options as host/artifactTypes.ts, which serves this schema.
    const validate = new Ajv2020({ allErrors: true, strict: false }).compile(FILM_SCHEMA);
    expect(validate(storyFilm())).toBe(true);
    expect(validate(withEnter())).toBe(true);
    expect(validate(withEnter('Fade'))).toBe(false);
    expect(validate(withEnter('openwop.fade@1', 10_001))).toBe(false);
  });

  it('rides the existing scene-start step: no step index moves', () => {
    const plain = filmSteps(storyFilm()), steps = filmSteps(withEnter());
    expect(steps.map(s => [s.sceneId, s.cueId])).toEqual(plain.map(s => [s.sceneId, s.cueId]));
    const k = steps.findIndex(s => s.sceneId === 'two' && s.cueId === null);
    expect(steps[k]).toEqual({ sceneId: 'two', cueId: null, label: 'Two', durationMs: 800, transition: 'openwop.fade@1' });
    expect(steps.filter((_, i) => i !== k)).toEqual(plain.filter((_, i) => i !== k));
  });

  it('returns the previous scene settled at its last step while the transition runs, and nothing extra otherwise', () => {
    const film = withEnter();
    const k = filmSteps(film).findIndex(s => s.sceneId === 'two' && s.cueId === null);
    const mid = evaluateFilm(film, k, 0.4);
    expect(mid.transition).toEqual({ id: 'openwop.fade@1', progress: 0.4 });
    const settledPrevious = evaluateFilm(film, k - 1, 1);
    expect(mid.previous).toEqual({ scene: settledPrevious.scene, poses: settledPrevious.poses });
    expect(Object.keys(evaluateFilm(film, k, 1))).toEqual(['scene', 'poses']);
    expect(Object.keys(evaluateFilm(film, k + 1, 0.4))).toEqual(['scene', 'poses']);
    const instant = withEnter('openwop.fade@1', 0);
    expect(Object.keys(evaluateFilm(instant, k, 0.4))).toEqual(['scene', 'poses']);
  });

  it('is continuous at both ends: progress 0 shows only the settled previous scene, 1 only the new one', () => {
    for (const t of HOST_FILM_TRANSITIONS) {
      const film = withEnter(t.id);
      const k = filmSteps(film).findIndex(s => s.sceneId === 'two' && s.cueId === null);
      const start = evaluateFilm(film, k, 0), end = evaluateFilm(film, k, 1), held = evaluateFilm(film, k - 1, 1);
      const c0 = t.composite(start.transition!.progress, undefined);
      expect(start.previous).toEqual({ scene: held.scene, poses: held.poses });
      expect(c0.outgoing).toEqual({ opacity: 1, x: 0, y: 0, scale: 1 });
      expect(c0.incoming.opacity).toBe(0);
      expect(end.transition).toBeUndefined();
      expect(t.composite(1, undefined).incoming).toEqual({ opacity: 1, x: 0, y: 0, scale: 1 });
    }
  });

  it('host built-ins pass the continuity and purity check; a broken transition does not', () => {
    expect(HOST_FILM_TRANSITIONS.map(t => t.id)).toEqual(['openwop.fade@1', 'openwop.slide@1']);
    for (const t of HOST_FILM_TRANSITIONS) expect(filmTransitionIssues(t), t.id).toEqual([]);
    expect(hostFilmTransition('openwop.wipe@1')).toBeUndefined();
    const jumpy: FilmTransition = { id: 'test.jumpy@1', composite: p => ({ outgoing: { opacity: 1 - p, x: 0, y: 0, scale: 1 }, incoming: { opacity: 0.5 + p / 2, x: 0, y: 0, scale: 1 }, order: 'incoming-over' }) };
    expect(filmTransitionIssues(jumpy)).toEqual(['composite(0) must show only the unchanged outgoing layer']);
    let n = 0;
    const impure: FilmTransition = { id: 'test.impure@1', composite: p => ({ outgoing: { opacity: p < 1 ? 1 : 0, x: 0, y: 0, scale: 1 }, incoming: { opacity: p, x: p > 0 && p < 1 ? (n++ % 2) : 0, y: 0, scale: 1 }, order: 'incoming-over' }) };
    expect(filmTransitionIssues(impure)).toEqual(['composite(0.05) is not pure']);
  });

  it('keeps enter for the audience as a copy and still strips notes', () => {
    const film = withEnter(); film.scenes[1]!.notes = 'PRIVATE-CANARY';
    const audience = audienceFilm(film);
    expect(audience.scenes[1]!.enter).toEqual({ transition: 'openwop.fade@1', durationMs: 800 });
    expect(JSON.stringify(audience)).not.toContain('PRIVATE-CANARY');
    audience.scenes[1]!.enter!.durationMs = 1;
    expect(film.scenes[1]!.enter!.durationMs).toBe(800);
  });

  it('a rehearsal take can capture and replay a transition step', async () => {
    const film = withEnter(), k = filmSteps(film).findIndex(s => s.sceneId === 'two' && s.cueId === null);
    const filmHash = await filmTimingHash(film);
    const take = { version: 1 as const, filmHash, durationMs: 2000, events: [
      { atMs: 0, sceneId: 'one', cueId: null, progress: 1, animate: false, blank: false },
      { atMs: 1000, sceneId: 'two', cueId: null, progress: 0, animate: true, blank: false },
    ] };
    expect(validateFilmPerformance(film, take, filmHash)).toEqual([]);
    const sample = compileFilmPerformance(film, take);
    expect(sample(1400)).toEqual({ step: k, progress: 0.5, blank: false });
    expect(sample(1400, true)).toEqual({ step: k, progress: 1, blank: false });
    expect(await filmTimingHash(film)).not.toBe(await filmTimingHash(storyFilm()));
  });
});
