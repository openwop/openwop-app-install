import { filmSteps, type FilmSpec, type FilmStep, type FilmTimelineEntry } from '../../../../../contracts/films.js';

export interface FilmPosition { step: number; progress: number; blank: boolean }
export const firstFilmPosition = (): FilmPosition => ({ step: 0, progress: 1, blank: false });
export { FILM_REVERSE_RATE } from '../../../../../contracts/filmPerformance.js';
export type FilmMotionDirection = 'forward' | 'reverse';
/** A position plus the direction it is moving in; `null` = held (settled). */
export interface FilmMove { position: FilmPosition; direction: FilmMotionDirection | null }
/** ADR 1207 D3 — a press in the direction of motion completes it; a press against
 * it reverses from where it is. Held Back on an animated step reverses that step
 * to its start and rests on the previous step; reduced motion always cuts.
 * (ADR 1075's completion-first rule is the forward half of this.) */
export function moveFilm(film: FilmSpec, position: FilmPosition, command: 'next' | 'back', reducedMotion = false, motion: FilmMotionDirection | null = position.progress < 1 ? 'forward' : null): FilmMove {
  const steps = filmSteps(film);
  const held = (step: number): FilmMove => ({ position: { ...position, step: Math.max(0, Math.min(steps.length - 1, step)), progress: 1 }, direction: null });
  const moving = motion === 'reverse' || (motion === 'forward' && position.progress < 1);
  if (reducedMotion) return command === 'back' ? held(position.step - 1) : held(moving ? position.step : position.step + 1);
  if (motion === 'reverse') return command === 'back' ? held(position.step - 1) : position.progress < 1 ? { position, direction: 'forward' } : held(position.step);
  if (moving) return command === 'next' ? held(position.step) : { position, direction: 'reverse' };
  if (command === 'back') return steps[position.step]!.durationMs > 0 ? { position: { ...position, progress: 1 }, direction: 'reverse' } : held(position.step - 1);
  const step = Math.min(steps.length - 1, position.step + 1);
  return step !== position.step && steps[step]!.durationMs > 0 ? { position: { ...position, step, progress: 0 }, direction: 'forward' } : held(step);
}
export function validPosition(film: FilmSpec, value: unknown): value is FilmPosition {
  if (!value || typeof value !== 'object') return false;
  const p = value as FilmPosition;
  return Number.isInteger(p.step) && p.step >= 0 && p.step < filmSteps(film).length && Number.isFinite(p.progress) && p.progress >= 0 && p.progress <= 1 && typeof p.blank === 'boolean';
}

/** ADR 1207 D1 — the one outward position report. Derived, never stored: a closed
 * set of ids, numbers and enums, built from `filmSteps`/`filmTimeline` and the
 * transport position, so it cannot carry notes, labels, titles or element text. */
export type FilmPresenterMode = 'live' | 'rehearsal' | 'replay';
export interface FilmPositionReport {
  sceneId: string;
  cueId: string | null;
  stepIndex: number;
  stepCount: number;
  positionMs: number;
  playing: boolean;
  direction: FilmMotionDirection | null;
  mode: FilmPresenterMode;
  blank: boolean;
}
export interface FilmMotionState { playing: boolean; direction: FilmMotionDirection | null; mode: FilmPresenterMode }
export function filmPositionReport(steps: readonly FilmStep[], timeline: readonly FilmTimelineEntry[], position: FilmPosition, motion: FilmMotionState): FilmPositionReport {
  const stepIndex = Math.max(0, Math.min(steps.length - 1, position.step));
  const step = steps[stepIndex]!, span = timeline[stepIndex]!;
  return {
    sceneId: step.sceneId, cueId: step.cueId, stepIndex, stepCount: steps.length,
    positionMs: Math.round(span.startMs + (span.endMs - span.startMs) * Math.max(0, Math.min(1, position.progress))),
    playing: motion.playing, direction: motion.direction, mode: motion.mode, blank: position.blank,
  };
}
/** Reports while motion runs are throttled to this interval (≤ 4 Hz). */
export const FILM_POSITION_REPORT_INTERVAL_MS = 250;
