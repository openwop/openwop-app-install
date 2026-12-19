import { useCallback, useEffect, useRef, useState } from 'react';
import { filmSteps, type FilmSpec } from '../../../../../contracts/films.js';
import { compileFilmPerformance, performanceEvent, FILM_REVERSE_RATE, PERFORMANCE_LIMITS, type FilmPerformance } from '../../../../../contracts/filmPerformance.js';
import { firstFilmPosition, moveFilm, type FilmMotionDirection, type FilmMove, type FilmPosition } from './playback.js';
export interface RehearsalDraft { requestId: string; performance: FilmPerformance; interrupted: boolean }
interface Capture { started: number; hash: string; requestId: string; events: FilmPerformance['events'] }
interface Replay { take: FilmPerformance; sample: ReturnType<typeof compileFilmPerformance>; time: number; started: number; playing: boolean }
/** One monotonic clock owns transitions and timed replay. Seeking dispatches no actions. */
const timeAt = (r: Replay, now: number) => Math.min(r.take.durationMs, r.time + (r.playing ? Math.max(0, now - r.started) : 0));
/** A take sample as a presenter move: the `reverse` mark becomes the direction, never a position field. */
function sampleMove(r: Replay, time: number, reducedMotion: boolean): FilmMove {
  const { step, progress, blank, reverse } = r.sample(time, reducedMotion);
  return { position: { step, progress, blank }, direction: reverse ? 'reverse' : progress < 1 ? 'forward' : null };
}
export function useFilmTransport(film: FilmSpec, reducedMotion: boolean) {
  const [position, setPosition] = useState(firstFilmPosition);
  // ADR 1207 D3: the direction lives beside position and clock; positions stay `FilmPosition`.
  const manual = useRef<{ position: FilmPosition; at: number; direction: FilmMotionDirection | null }>({ position: firstFilmPosition(), at: performance.now(), direction: null });
  const [direction, setDirection] = useState<FilmMotionDirection | null>(null);
  const capture = useRef<Capture | null>(null), replay = useRef<Replay | null>(null);
  const [capturing, setCapturing] = useState(false), [draft, setDraft] = useState<RehearsalDraft | null>(null);
  const [replayTake, setReplayTake] = useState<FilmPerformance | null>(null), [playing, setPlaying] = useState(false), [playheadMs, setPlayheadMs] = useState(0);
  const [epoch, setEpoch] = useState(0);
  const notify = useCallback(() => setEpoch(n => n + 1), []);
  const manualAt = useCallback((now: number): FilmMove => {
    const { position: p, at, direction: moving } = manual.current;
    const duration = filmSteps(film)[p.step]!.durationMs;
    if (moving === 'reverse') {
      // Falls at FILM_REVERSE_RATE and lands on the previous step, held (reduced motion: at once).
      const progress = reducedMotion || !duration ? 0 : p.progress - Math.max(0, now - at) * FILM_REVERSE_RATE / duration;
      return progress <= 0 ? { position: { ...p, step: Math.max(0, p.step - 1), progress: 1 }, direction: null } : { position: { ...p, progress }, direction: 'reverse' };
    }
    if (p.progress >= 1) return { position: p, direction: null };
    const progress = reducedMotion || !duration ? 1 : Math.min(1, p.progress + Math.max(0, now - at) / duration);
    return { position: { ...p, progress }, direction: progress < 1 ? 'forward' : null };
  }, [film, reducedMotion]);
  const stopCapture = useCallback((interrupted = false) => {
    const c = capture.current;
    if (!c) return;
    const durationMs = Math.max(1, Math.min(PERFORMANCE_LIMITS.durationMs, Math.round(performance.now() - c.started)));
    capture.current = null; setCapturing(false);
    setDraft({ requestId: c.requestId, interrupted, performance: { version: 1, filmHash: c.hash, durationMs, events: c.events.filter(e => e.atMs <= durationMs).map(e => ({ ...e })) } });
  }, []);
  const change = useCallback((action: (m: FilmMove) => FilmMove) => {
    if (replay.current) return;
    const now = performance.now(), next = action(manualAt(now));
    const c = capture.current;
    if (c) {
      const elapsed = Math.round(now - c.started);
      if (elapsed >= PERFORMANCE_LIMITS.durationMs || c.events.length >= PERFORMANCE_LIMITS.events) stopCapture(true);
      else c.events.push(performanceEvent(film, next.position, elapsed, next.direction === 'reverse'));
    }
    manual.current = { position: next.position, at: now, direction: next.direction }; setPosition(next.position); setDirection(next.direction); notify();
  }, [film, manualAt, notify, stopCapture]);
  const move = useCallback((command: 'next' | 'back') => change(m => moveFilm(film, m.position, command, reducedMotion, m.direction)), [change, film, reducedMotion]);
  const jump = useCallback((step: number) => change(m => ({ position: { ...m.position, step, progress: 1 }, direction: null })), [change]);
  const restart = useCallback(() => change(() => ({ position: firstFilmPosition(), direction: null })), [change]);
  const blank = useCallback(() => change(m => ({ position: { ...m.position, blank: !m.position.blank }, direction: m.direction })), [change]);
  const startCapture = useCallback((hash: string) => {
    if (capture.current || draft) return;
    const now = performance.now(), first = firstFilmPosition();
    replay.current = null; setReplayTake(null); setPlaying(false); setPlayheadMs(0);
    manual.current = { position: first, at: now, direction: null }; setPosition(first); setDirection(null);
    capture.current = { started: now, hash, requestId: crypto.randomUUID(), events: [performanceEvent(film, first, 0)] };
    setCapturing(true); notify();
  }, [draft, film, notify]);
  const review = useCallback((take: FilmPerformance) => {
    if (capture.current) return;
    replay.current = { take, sample: compileFilmPerformance(film, take), time: 0, started: performance.now(), playing: false };
    const at = sampleMove(replay.current, 0, reducedMotion);
    setReplayTake(take); setPlaying(false); setPlayheadMs(0); setPosition(at.position); setDirection(at.direction); notify();
  }, [film, reducedMotion, notify]);
  const seek = useCallback((atMs: number) => {
    const r = replay.current;
    if (!r || !Number.isFinite(atMs)) return;
    r.time = Math.max(0, Math.min(r.take.durationMs, atMs)); r.started = performance.now(); r.playing = false;
    const at = sampleMove(r, r.time, reducedMotion);
    setPlaying(false); setPlayheadMs(r.time); setPosition(at.position); setDirection(at.direction); notify();
  }, [notify, reducedMotion]);
  const togglePlay = useCallback(() => {
    const r = replay.current;
    if (!r) return;
    const now = performance.now(); r.time = timeAt(r, now);
    if (!r.playing && r.time >= r.take.durationMs) r.time = 0;
    r.playing = !r.playing; r.started = now;
    const at = sampleMove(r, r.time, reducedMotion);
    setPlaying(r.playing); setPlayheadMs(r.time); setPosition(at.position); setDirection(at.direction); notify();
  }, [notify, reducedMotion]);
  const returnLive = useCallback(() => {
    const r = replay.current;
    if (!r || r.playing) return;
    // Settle where the take is: a running reversal lands, a forward cue completes.
    const at = sampleMove(r, r.time, reducedMotion);
    const next = at.direction === 'reverse' ? { ...at.position, step: Math.max(0, at.position.step - 1), progress: 1 } : { ...at.position, progress: 1 };
    replay.current = null; setReplayTake(null); setPlaying(false); setPlayheadMs(0);
    manual.current = { position: next, at: performance.now(), direction: null }; setPosition(next); setDirection(null); notify();
  }, [notify, reducedMotion]);
  const discardDraft = useCallback(() => {
    if (replay.current?.playing) return;
    returnLive(); setDraft(null);
  }, [returnLive]);
  useEffect(() => {
    const r = replay.current;
    if (r) { const at = sampleMove(r, timeAt(r, performance.now()), reducedMotion); setPosition(at.position); setDirection(at.direction); }
    else if (reducedMotion) change(m => m); // manualAt already settles any motion under reduced motion
  }, [reducedMotion, change]);
  useEffect(() => {
    let frame = 0;
    const tick = (now: number) => {
      const r = replay.current;
      if (r) {
        const time = timeAt(r, now), at = sampleMove(r, time, reducedMotion); setPlayheadMs(time); setPosition(at.position); setDirection(at.direction);
        if (!r.playing || time >= r.take.durationMs) {
          if (r.playing) { r.playing = false; r.time = time; setPlaying(false); }
          return;
        }
      } else {
        const m = manualAt(now); setPosition(m.position);
        if (!m.direction) { setDirection(null); return; }
      }
      frame = requestAnimationFrame(tick);
    };
    if (replay.current?.playing || (!replay.current && manual.current.direction)) frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [epoch, manualAt, reducedMotion]);
  useEffect(() => {
    if (!capturing) return;
    const timer = window.setTimeout(() => stopCapture(true), PERFORMANCE_LIMITS.durationMs);
    const onVisibility = () => { if (document.visibilityState === 'hidden') stopCapture(true); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', onVisibility); };
  }, [capturing, stopCapture]);
  useEffect(() => {
    if (!capturing && !draft) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn); return () => window.removeEventListener('beforeunload', warn);
  }, [capturing, draft]);
  return { position, direction, move, jump, restart, blank, capturing, draft, startCapture, stopCapture, review, replayTake, playing, playheadMs, seek, togglePlay, returnLive, discardDraft, saved: () => setDraft(null) };
}
export type FilmTransport = ReturnType<typeof useFilmTransport>;
