/** ADR 1207 P1 — the outward position seam (`onPosition`) and the imperative handle. */
import { webcrypto } from 'node:crypto';
import { TextEncoder } from 'node:util';
import { createRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { blankFilm, filmSteps, filmTimeline } from '../../../../../contracts/films.js';
import { FilmPresenter, type FilmPositionReport, type FilmPresenterHandle } from './FilmPresenter.js';
import { filmPositionReport } from './playback.js';
import { multiSceneFilm } from './testFilms.js';

const REPORT_KEYS = ['blank', 'cueId', 'direction', 'mode', 'playing', 'positionMs', 'sceneId', 'stepCount', 'stepIndex'];
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('ADR 1207 D1 — onPosition', () => {
  beforeEach(() => vi.useFakeTimers());
  it('builds the report from steps, timeline and position only', () => {
    const film = multiSceneFilm(), steps = filmSteps(film), timeline = filmTimeline(film);
    for (let step = 0; step < steps.length; step++) {
      const report = filmPositionReport(steps, timeline, { step, progress: 0.5, blank: false }, { playing: true, direction: 'forward', mode: 'live' });
      expect(Object.keys(report).sort()).toEqual(REPORT_KEYS);
      expect(report.positionMs).toBe(Math.round(timeline[step]!.startMs + (timeline[step]!.endMs - timeline[step]!.startMs) / 2));
    }
  });
  it('reports a closed set of ids and numbers, never notes, titles, labels or element text', () => {
    const film = multiSceneFilm();
    const reports: FilmPositionReport[] = [];
    const ref = createRef<FilmPresenterHandle>();
    render(<FilmPresenter ref={ref} film={film} source="canvas:p:1" onPosition={r => reports.push(r)} />);
    for (let i = 0; i < 8; i++) { act(() => ref.current!.next()); act(() => vi.advanceTimersByTime(400)); }
    act(() => ref.current!.back()); fireEvent.keyDown(window, { key: 'b' });
    expect(reports.length).toBeGreaterThan(8);
    const wire = JSON.stringify(reports);
    for (const secret of ['PRIVATE-INTRO-NOTES', 'Fixture story', 'Intro', 'Outro', 'Show title', 'Slide bar', 'Hello film', 'Thanks', 'A photo', 'asset-1'])
      expect(wire).not.toContain(secret);
    for (const report of reports) expect(Object.keys(report).sort()).toEqual(REPORT_KEYS);
    expect(reports.at(-1)).toMatchObject({ blank: true, mode: 'live' });
  });
  it('derives positionMs from the motion timeline and names the step', () => {
    const film = multiSceneFilm(), timeline = filmTimeline(film, { holds: false });
    expect(timeline.at(-1)!.endMs).toBe(filmSteps(film).reduce((sum, s) => sum + s.durationMs, 0));
    const reports: FilmPositionReport[] = [];
    render(<FilmPresenter film={film} source="canvas:p:2" onPosition={r => reports.push(r)} />);
    expect(reports).toEqual([{ sceneId: 'intro', cueId: null, stepIndex: 0, stepCount: 8, positionMs: 0, playing: false, direction: null, mode: 'live', blank: false }]);
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(reports.at(-1)).toMatchObject({ cueId: 'show-title', stepIndex: 1, positionMs: 0, playing: true, direction: 'forward' });
    act(() => vi.advanceTimersByTime(1000));
    expect(reports.at(-1)).toMatchObject({ cueId: 'show-title', positionMs: 800, playing: false, direction: null });
    fireEvent.keyDown(window, { key: 'ArrowRight' }); fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(reports.at(-1)).toMatchObject({ cueId: 'slide-bar', positionMs: 2000, playing: false });
  });
  it('reports at most every 250 ms while motion runs, on settle, and never while idle', () => {
    const film = multiSceneFilm(), calls: { at: number; report: FilmPositionReport }[] = [];
    render(<FilmPresenter film={film} source="canvas:p:3" onPosition={report => calls.push({ at: performance.now(), report })} />);
    for (let i = 0; i < 8; i++) fireEvent.keyDown(window, { key: 'ArrowRight' }); // starts + completes each intro cue; ends held on the outro scene start
    fireEvent.keyDown(window, { key: 'ArrowRight' }); // thanks-in: 10 000 ms of motion
    const started = calls.length;
    expect(calls.at(-1)!.report).toMatchObject({ cueId: 'thanks-in', playing: true });
    for (let t = 0; t < 10_200; t += 16) act(() => vi.advanceTimersByTime(16));
    const during = calls.slice(started);
    const moving = during.filter(c => c.report.playing);
    expect(moving.length).toBeGreaterThanOrEqual(30);
    expect(moving.length).toBeLessThanOrEqual(41);
    for (let i = 1; i < moving.length; i++) expect(moving[i]!.at - moving[i - 1]!.at).toBeGreaterThanOrEqual(250);
    expect(calls.at(-1)!.report).toMatchObject({ playing: false, positionMs: filmTimeline(film).at(-2)!.endMs });
    const settled = calls.length;
    act(() => vi.advanceTimersByTime(30_000));
    expect(calls.length).toBe(settled);
  });
  it('catches a throwing callback, logs it once, and keeps presenting', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    render(<FilmPresenter film={blankFilm('Story')} source="canvas:p:4" onPosition={() => { throw new Error('adopter bug'); }} />);
    fireEvent.keyDown(window, { key: 'ArrowRight' }); act(() => vi.advanceTimersByTime(1000)); fireEvent.keyDown(window, { key: 'b' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Cue 2 of 2/)).toBeTruthy();
  });
});

describe('ADR 1207 D2 — FilmPresenterHandle', () => {
  beforeEach(() => { vi.stubGlobal('crypto', webcrypto); vi.stubGlobal('TextEncoder', TextEncoder); });
  it('moves like the keys, is null on an invalid film, and does nothing while a replay take is loaded', async () => {
    const invalid = createRef<FilmPresenterHandle>();
    const broken = blankFilm('Broken'); broken.scenes[0]!.cues[0]!.durationMs = -1;
    render(<FilmPresenter ref={invalid} film={broken} source="canvas:bad:1" />);
    expect(screen.getByRole('alert')).toBeTruthy(); expect(invalid.current).toBeNull();
    cleanup();

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ takes: [], next: null, canSave: false }));
    const ref = createRef<FilmPresenterHandle>(), reports: FilmPositionReport[] = [];
    render(<FilmPresenter ref={ref} film={blankFilm('Handle')} source="canvas:h:1" performanceEndpoint="/api/p?revision=1" onPosition={r => reports.push(r)} />);
    act(() => ref.current!.next()); expect(screen.getByRole('button', { name: 'Complete animation' })).toBeTruthy();
    act(() => ref.current!.next()); expect(screen.getByText(/Cue 2 of 2 · Holding/)).toBeTruthy();
    act(() => ref.current!.back()); act(() => ref.current!.back()); expect(screen.getByText(/Cue 1 of 2/)).toBeTruthy(); // second Back completes the reversal
    fireEvent.click(screen.getByRole('button', { name: 'Rehearse and replay' }));
    const start = screen.getByRole('button', { name: 'Start timing rehearsal' }); await waitFor(() => expect(start.hasAttribute('disabled')).toBe(false));
    fireEvent.click(start); expect(reports.at(-1)!.mode).toBe('rehearsal');
    act(() => ref.current!.next()); act(() => ref.current!.next());
    fireEvent.click(screen.getByRole('button', { name: 'Stop and review timing' }));
    fireEvent.click(screen.getByRole('button', { name: 'Preview timing' }));
    expect(reports.at(-1)).toMatchObject({ mode: 'replay', stepIndex: 0 });
    const before = reports.length;
    act(() => ref.current!.next()); act(() => ref.current!.back());
    expect(screen.getByText(/Cue 1 of 2/)).toBeTruthy(); expect(reports.length).toBe(before);
  });
});
