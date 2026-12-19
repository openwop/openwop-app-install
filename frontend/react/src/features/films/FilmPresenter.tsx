import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type ForwardedRef } from 'react';
import { useTranslation } from 'react-i18next';
import { audienceFilm, evaluateFilm, filmSteps, filmTimeline, type FilmSpec } from '../../../../../contracts/films.js';
import { filmReadIssues } from './filmValidation.js';
import { Button } from '../../ui/Button.js';
import { ModalPortal } from '../../ui/ModalPortal.js';
import { FilmStage } from './FilmStage.js';
import { filmPositionReport, validPosition, type FilmPosition, type FilmPositionReport } from './playback.js';
import { useFilmPositionReporter } from './useFilmPositionReporter.js';
import { useFilmTransport } from './useFilmTransport.js';
import { FilmRehearsalControls } from './FilmRehearsalControls.js';
import type { FilmAppearance } from '../../../../../contracts/filmPlayback.js';

interface Snapshot { type: 'snapshot'; source: string; film: FilmSpec; position: FilmPosition; assetUrls: Record<string, string> }
const channelName = (id: string) => `owp-film:${id}`;
function validSession(value: string | null): value is string { return !!value && /^[a-zA-Z0-9_-]{1,100}$/.test(value); }
function targetIsInput(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest('input,textarea,select,[contenteditable="true"],[role="menu"],[role="dialog"]');
}

/** Reusable manual presenter, pinned by source (e.g. canvas/version or project/revision).
 * No media capture, speech synthesis, auto narration or provider connection is used.
 */
export type { FilmPositionReport } from './playback.js';
/** ADR 1207 D2 — what a key press can do, nothing more. `null` when the film is
 * invalid (no presenter is mounted); a `source` change remounts and replaces it. */
export interface FilmPresenterHandle { next(): void; back(): void }
interface PresenterProps {
  film: FilmSpec; source: string; assetUrls?: Record<string, string>; performanceEndpoint?: string; onUnsavedChange?: (dirty: boolean) => void;
  appearance?: FilmAppearance | null; playbackHref?: (id: string) => string;
  /** ADR 1207 D1 — the one outward position seam; see `FilmPositionReport`. */
  onPosition?: (report: FilmPositionReport) => void;
}
export const FilmPresenter = forwardRef<FilmPresenterHandle, PresenterProps>(function FilmPresenter(props, ref): JSX.Element {
  const { t } = useTranslation('films');
  if (filmReadIssues(props.film).length) return <p role="alert">{t('invalid')}</p>;
  return <ManualFilmPresenter key={props.source} {...props} handle={ref} />;
});
function ManualFilmPresenter({ film, source, assetUrls = {}, performanceEndpoint, onUnsavedChange, appearance, playbackHref, onPosition, handle }: PresenterProps & { handle: ForwardedRef<FilmPresenterHandle> }): JSX.Element {
  const { t } = useTranslation('films');
  const [elapsed, setElapsed] = useState(0);
  const [audience, setAudience] = useState<'closed' | 'waiting' | 'connected' | 'blocked' | 'unsupported'>('closed');
  const [fullscreenError, setFullscreenError] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(() => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
  const transport = useFilmTransport(film, reducedMotion);
  const { position, move, blank: toggleBlank, restart, replayTake } = transport;
  useEffect(() => {
    onUnsavedChange?.(transport.capturing || !!transport.draft);
    return () => onUnsavedChange?.(false);
  }, [onUnsavedChange, transport.capturing, transport.draft]);
  const root = useRef<HTMLDivElement>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const audienceWindow = useRef<Window | null>(null);
  const latest = useRef<Snapshot>({ type: 'snapshot', source, film: audienceFilm(film), position, assetUrls });
  const safeFilm = useMemo(() => audienceFilm(film), [film]);
  const steps = useMemo(() => filmSteps(film), [film]);
  const timeline = useMemo(() => filmTimeline(film, { holds: false }), [film]);
  const motion = transport.replayTake && !transport.playing ? null : transport.direction;
  useFilmPositionReporter(filmPositionReport(steps, timeline, position, {
    playing: transport.replayTake ? transport.playing : motion !== null,
    direction: motion,
    mode: transport.replayTake ? 'replay' : transport.capturing ? 'rehearsal' : 'live',
  }), onPosition);
  // Routed through the same `move` the buttons and keys use, so rehearsal capture,
  // the audience snapshot and completion-first apply identically; a loaded replay
  // take refuses it in the transport, as it does the disabled buttons.
  useImperativeHandle(handle, () => ({ next: () => move('next'), back: () => move('back') }), [move]);
  const current = evaluateFilm(film, position.step, position.progress).scene;
  latest.current = { type: 'snapshot', source, film: safeFilm, position, assetUrls };

  useEffect(() => {
    const query = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (!query) return;
    const update = () => setReducedMotion(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    const started = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [source]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (replayTake || event.repeat || event.altKey || event.ctrlKey || event.metaKey || targetIsInput(event.target)) return;
      // Space activates a focused button/link natively; arrows remain film
      // controls after a mouse click has focused one of the presenter buttons.
      if (event.key === ' ' && event.target instanceof Element && event.target.closest('button,a')) return;
      if (['ArrowRight', 'ArrowDown', ' ', 'PageDown'].includes(event.key)) { event.preventDefault(); move('next'); }
      else if (['ArrowLeft', 'ArrowUp', 'PageUp'].includes(event.key)) { event.preventDefault(); move('back'); }
      else if (event.key.toLowerCase() === 'b') toggleBlank();
      else if (event.key === 'Home') { event.preventDefault(); restart(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [move, toggleBlank, restart, replayTake]);
  useEffect(() => { channel.current?.postMessage(latest.current); }, [position, safeFilm, source, assetUrls]);
  useEffect(() => () => { channel.current?.close(); }, []);
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (audienceWindow.current?.closed) { setAudience('closed'); channel.current?.close(); channel.current = null; audienceWindow.current = null; }
      else channel.current?.postMessage(latest.current);
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);
  const openAudience = () => {
    if (typeof BroadcastChannel === 'undefined') { setAudience('unsupported'); return; }
    channel.current?.close();
    const id = crypto.randomUUID();
    const next = new BroadcastChannel(channelName(id));
    channel.current = next;
    next.onmessage = event => { if (event.data?.type === 'hello' && event.data.source === source) { setAudience('connected'); next.postMessage(latest.current); } };
    const url = new URL('/films/audience', window.location.origin);
    url.hash = new URLSearchParams({ channel: id, source }).toString();
    // No opener access: the audience is a notes-free, receive-only surface.
    audienceWindow.current = window.open(url, `film-${id}`, 'popup,width=1280,height=800');
    if (audienceWindow.current) { audienceWindow.current.opener = null; setAudience('waiting'); }
    else { next.close(); channel.current = null; setAudience('blocked'); }
  };
  return <div className="film-presenter" ref={root}>
    <header className="film-toolbar"><h1>{film.title}</h1><span>{t(transport.replayTake ? 'silentReplay' : 'live')}</span><span role="timer" aria-live="off" aria-label={t('elapsed')}>{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}</span>
      <Button onClick={openAudience}>{t('openAudience')}</Button>
      <Button onClick={() => { setFullscreenError(false); if (!root.current?.requestFullscreen) setFullscreenError(true); else void root.current.requestFullscreen().catch(() => setFullscreenError(true)); }}>{t('fullscreen')}</Button>
    </header>
    <p className="muted">{t('instructions')}</p>
    <p role="status">{t(`audience_${audience}`)} {fullscreenError ? t('fullscreenError') : ''}</p>
    {performanceEndpoint && <FilmRehearsalControls film={film} endpoint={performanceEndpoint} transport={transport} appearance={appearance ?? null} {...(playbackHref ? { playbackHref } : {})} />}
    <main className="film-presenter__main">
      <section aria-label={t('current')}><FilmStage film={safeFilm} position={position} assetUrls={assetUrls} reducedMotion={reducedMotion} />
        <div className="film-toolbar">
          <Button disabled={!!transport.replayTake || position.step === 0} onClick={() => move('back')}>{t('back')}</Button>
          <Button variant="primary" disabled={!!transport.replayTake || (position.step === steps.length - 1 && position.progress === 1 && !transport.direction)} onClick={() => move('next')}>{transport.direction === 'forward' ? t('complete') : t('next')}</Button>
          <Button disabled={!!transport.replayTake} aria-pressed={position.blank} onClick={() => transport.blank()}>{position.blank ? t('show') : t('blank')}</Button>
          <Button disabled={!!transport.replayTake} onClick={() => transport.restart()}>{t('restart')}</Button>
          <span role="status">{t('position', { current: position.step + 1, total: steps.length })} · {transport.replayTake ? t(transport.playing ? 'replayRunning' : 'replayPaused') : transport.direction === 'reverse' ? t('reversing') : transport.direction ? t('animating') : t('holding')}</span>
        </div>
      </section>
      <aside><h2>{t('notes')}</h2><p className="film-notes">{current.notes || t('noNotes')}</p>
        <h2>{t('upNext')}</h2>{position.step + 1 < steps.length ? <><p>{steps[position.step + 1]!.label}</p><FilmStage film={safeFilm} position={{ ...position, blank: false, step: position.step + 1, progress: 1 }} assetUrls={assetUrls} /></> : <p>{t('end')}</p>}
      </aside>
    </main>
    <nav className="film-timeline" aria-label={t('timeline')}>{steps.map((step, i) => <Button key={`${step.sceneId}:${step.cueId ?? 'start'}`} size="sm" aria-current={i === position.step ? 'step' : undefined}
      disabled={!!transport.replayTake} onClick={() => transport.jump(i)}>{i + 1}. {step.label}</Button>)}</nav>
  </div>;
}

/** Audience never loads the private canvas/project. Only sanitized presenter
 * snapshots arrive over a per-opening, same-origin channel. No notes/controls. */
export function FilmAudience(): JSX.Element {
  const { t } = useTranslation('films');
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [disconnected, setDisconnected] = useState(false);
  const [fullscreenError, setFullscreenError] = useState(false);
  // ADR 1208: a viewer who prefers reduced motion sees a scene transition as a cut,
  // even when the presenter's own window animates it.
  const [reducedMotion, setReducedMotion] = useState(() => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const query = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (!query) return;
    const update = () => setReducedMotion(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    // The authenticated app shell stays mounted for its authority lifecycle,
    // but it must not appear or receive focus on the shared audience screen.
    const shell = document.getElementById('root');
    const wasInert = shell?.inert ?? false;
    if (shell) shell.inert = true;
    root.current?.querySelector('button')?.focus();
    return () => { if (shell) shell.inert = wasInert; };
  }, []);
  useEffect(() => {
    const params = new URLSearchParams(window.location.hash.slice(1));
    const id = params.get('channel'), source = params.get('source');
    if (!validSession(id) || !source || source.length > 300 || typeof BroadcastChannel === 'undefined') { setDisconnected(true); return; }
    const channel = new BroadcastChannel(channelName(id));
    let last = Date.now();
    channel.onmessage = event => {
      const data = event.data as Snapshot;
      if (data?.type !== 'snapshot' || data.source !== source || filmReadIssues(data.film).length || !validPosition(data.film, data.position)) return;
      // Only bounded asset entries for known image elements, never arbitrary fields.
      const urls: Record<string, string> = {};
      for (const scene of data.film.scenes) for (const e of scene.elements) if (e.kind === 'image' && e.assetId) {
        const raw = data.assetUrls?.[e.assetId];
        if (typeof raw === 'string' && raw.length < 4096) { try { const url = new URL(raw, window.location.origin); if (['https:', 'http:'].includes(url.protocol)) urls[e.assetId] = url.href; } catch { /* malformed media omitted */ } }
      }
      last = Date.now(); setDisconnected(false);
      setSnapshot({ type: 'snapshot', source, film: audienceFilm(data.film), position: { step: data.position.step, progress: data.position.progress, blank: data.position.blank }, assetUrls: urls });
    };
    channel.postMessage({ type: 'hello', source });
    const timer = window.setInterval(() => { setDisconnected(Date.now() - last > 4000); channel.postMessage({ type: 'hello', source }); }, 1000);
    return () => { window.clearInterval(timer); channel.close(); };
  }, []);
  return <ModalPortal><div className="film-audience" ref={root}>
    {snapshot && !disconnected ? <FilmStage film={snapshot.film} position={snapshot.position} assetUrls={snapshot.assetUrls} reducedMotion={reducedMotion} /> : <p role="status">{t(disconnected ? 'disconnected' : 'waiting')}</p>}
    <Button className="film-audience__fullscreen" onClick={() => { if (!root.current?.requestFullscreen) setFullscreenError(true); else void root.current.requestFullscreen().catch(() => setFullscreenError(true)); }}>{t('fullscreen')}</Button>
    {fullscreenError && <p role="status">{t('fullscreenError')}</p>}
  </div></ModalPortal>;
}
