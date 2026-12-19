/** Host-local, silent cue performances. Film source, narration and notes are never copied. */
import { audienceFilm, filmSteps, validateFilm, type FilmIssue, type FilmSpec } from './films.js';
/** A take belongs to a film its caller already read through the install registry
 * (route or player); here the read rule is a structural guard, so no registry is
 * needed and the contract stays free of install state (ADR 1208 D4). */
const invalidFilm = (film: FilmSpec) => validateFilm(film, undefined, 'read').length > 0;
/** `reverse` is present (true) only while a reversal runs; it is never part of a presenter position. */
export interface PerformancePosition { step: number; progress: number; blank: boolean; reverse?: true }
export interface FilmPerformanceEvent {
  atMs: number; sceneId: string; cueId: string | null; progress: number; animate: boolean; blank: boolean;
  /** ADR 1207 D5 — present only on events captured during a reversal. */
  reverse?: true;
}
/** ADR 1207 D3 — a reversal runs at this multiple of the step's forward rate.
 * One number for the host transport, take replay and the adopter's runtime. */
export const FILM_REVERSE_RATE = 2.4;
export interface FilmPerformance { version: 1; filmHash: string; durationMs: number; events: FilmPerformanceEvent[] }
export const PERFORMANCE_LIMITS = { durationMs: 3_600_000, events: 4096 } as const;
const keysOnly = (x: Record<string, unknown>, keys: string[]) => Object.keys(x).every(k => keys.includes(k)) && keys.every(k => k in x);
const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const canonical = (x: unknown): unknown => Array.isArray(x) ? x.map(canonical) : record(x) ? Object.fromEntries(Object.keys(x).sort().map(k => [k, canonical(x[k])])) : x;
/** Hash only the audience-safe visual model; private notes cannot become a hash oracle. */
export async function filmTimingHash(film: FilmSpec): Promise<string> {
  if (invalidFilm(film)) throw new Error('Invalid film');
  const data = new TextEncoder().encode(JSON.stringify(canonical(audienceFilm(film))));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
export function validateFilmPerformance(film: FilmSpec, value: unknown, expectedHash: string): FilmIssue[] {
  const bad = (message: string): FilmIssue[] => [{ path: 'performance', message }];
  if (invalidFilm(film)) return bad('Invalid source film.');
  if (!record(value) || !keysOnly(value, ['version', 'filmHash', 'durationMs', 'events']) || value.version !== 1 ||
    typeof value.filmHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.filmHash) || value.filmHash !== expectedHash) return bad('The timing take belongs to a different film.');
  if (typeof value.durationMs !== 'number' || !Number.isSafeInteger(value.durationMs) || value.durationMs < 1 || value.durationMs > PERFORMANCE_LIMITS.durationMs ||
    !Array.isArray(value.events) || value.events.length < 1 || value.events.length > PERFORMANCE_LIMITS.events) return bad('Timing take exceeds its duration or event limits.');
  const steps = filmSteps(film); let previous = -1;
  for (const event of value.events) {
    const reverse = record(event) && 'reverse' in event;
    if (!record(event) || !keysOnly(event, ['atMs', 'sceneId', 'cueId', 'progress', 'animate', 'blank', ...(reverse ? ['reverse'] : [])]) || (reverse && event.reverse !== true) || typeof event.atMs !== 'number' || !Number.isSafeInteger(event.atMs) ||
      event.atMs < previous || event.atMs > value.durationMs || typeof event.progress !== 'number' || !Number.isFinite(event.progress) || event.progress < 0 || event.progress > 1 ||
      typeof event.animate !== 'boolean' || typeof event.blank !== 'boolean') return bad('Invalid or unordered timing event.');
    const step = steps.find(s => s.sceneId === event.sceneId && s.cueId === event.cueId);
    if (!step || (event.animate && (!step.durationMs || (reverse ? event.progress <= 0 : event.progress >= 1))) || (reverse && !event.animate)) return bad('Timing events must reference valid animation cues.');
    previous = event.atMs;
  }
  const first = value.events[0] as FilmPerformanceEvent;
  if (first.atMs !== 0 || first.sceneId !== steps[0]!.sceneId || first.cueId !== null || first.progress !== 1 || first.blank || first.animate) return bad('A rehearsal must begin at the first held cue.');
  return [];
}
export function performanceEvent(film: FilmSpec, position: PerformancePosition, atMs: number, reverse = false): FilmPerformanceEvent {
  const step = filmSteps(film)[position.step]!;
  const event: FilmPerformanceEvent = { atMs: Math.max(0, Math.round(atMs)), sceneId: step.sceneId, cueId: step.cueId, progress: position.progress, animate: step.durationMs > 0 && (reverse ? position.progress > 0 : position.progress < 1), blank: position.blank };
  if (reverse && event.animate) event.reverse = true;
  return event;
}
/** Compile once. Seeking is reconstruction, never a replay of controller commands or effects. */
export function compileFilmPerformance(film: FilmSpec, take: FilmPerformance): (atMs: number, reducedMotion?: boolean) => PerformancePosition {
  if (validateFilmPerformance(film, take, take.filmHash).length) throw new Error('Invalid film performance');
  const steps = filmSteps(film);
  const entries = take.events.map(event => ({ event, step: steps.findIndex(s => s.sceneId === event.sceneId && s.cueId === event.cueId) }));
  return (atMs, reducedMotion = false) => {
    const time = Math.max(0, Math.min(take.durationMs, Number.isFinite(atMs) ? atMs : 0));
    let low = 0, high = entries.length;
    while (low < high) { const mid = (low + high) >>> 1; if (entries[mid]!.event.atMs <= time) low = mid + 1; else high = mid; }
    const { event, step } = entries[Math.max(0, low - 1)]!;
    if (event.reverse) {
      // A reversal falls at FILM_REVERSE_RATE and lands on the previous step, held.
      const progress = event.progress - (time - event.atMs) * FILM_REVERSE_RATE / steps[step]!.durationMs;
      return reducedMotion || progress <= 0 ? { step: step - 1, progress: 1, blank: event.blank } : { step, progress, blank: event.blank, reverse: true };
    }
    const progress = event.animate ? Math.min(1, event.progress + (time - event.atMs) / steps[step]!.durationMs) : event.progress;
    return { step, progress: reducedMotion && event.animate ? 1 : progress, blank: event.blank };
  };
}
