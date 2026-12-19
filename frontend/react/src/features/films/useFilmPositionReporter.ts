import { useEffect, useLayoutEffect, useRef } from 'react';
import { FILM_POSITION_REPORT_INTERVAL_MS, type FilmPositionReport } from './playback.js';

/** ADR 1207 D1 cadence: a report after every discrete change (step, settle,
 * direction, blank, mode), at most one per interval while motion runs, and none
 * while idle. A throwing callback is caught and logged once; playback goes on. */
export function useFilmPositionReporter(report: FilmPositionReport, onPosition?: (report: FilmPositionReport) => void): void {
  const callback = useRef(onPosition);
  useLayoutEffect(() => { callback.current = onPosition; }, [onPosition]);
  const last = useRef<{ key: string; at: number } | null>(null);
  const warned = useRef(false);
  const { sceneId, cueId, stepIndex, stepCount, positionMs, playing, direction, mode, blank } = report;
  useEffect(() => {
    const send = callback.current;
    if (!send) return;
    const key = JSON.stringify([sceneId, cueId, stepIndex, stepCount, playing, direction, mode, blank]);
    const now = performance.now(), previous = last.current;
    if (previous && previous.key === key && now - previous.at < FILM_POSITION_REPORT_INTERVAL_MS) return;
    last.current = { key, at: now };
    try {
      send({ sceneId, cueId, stepIndex, stepCount, positionMs, playing, direction, mode, blank });
    } catch (error) {
      if (!warned.current) { warned.current = true; console.warn('Film onPosition callback threw; later errors are not logged.', error); }
    }
    // Primitive deps: an idle presenter (or a replay paused on a held step) re-renders
    // with equal values and reports nothing.
  }, [sceneId, cueId, stepIndex, stepCount, positionMs, playing, direction, mode, blank]);
}
