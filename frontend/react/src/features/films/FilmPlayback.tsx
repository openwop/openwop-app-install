import { useEffect, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { validFilmPlayback, type FilmPlayback as Playback } from '../../../../../contracts/filmPlayback.js';
import { authedHeaders, config, fetchOpts, onAuthChange } from '../../client/config.js';
import { Button } from '../../ui/Button.js';
import { FilmStage } from './FilmStage.js';
import { useFilmTransport } from './useFilmTransport.js';

/** Authenticated, audience-safe automatic playback. No presenter/take API is loaded. */
export function FilmPlayback({ endpoint }: { endpoint: string }): JSX.Element {
  const { t } = useTranslation('films');
  const [loaded, setLoaded] = useState<{ endpoint: string; data: Playback } | null>(null);
  const [error, setError] = useState(false), [attempt, setAttempt] = useState(0), [epoch, setEpoch] = useState(0);
  useEffect(() => onAuthChange(() => { setLoaded(null); setEpoch(n => n + 1); }), []);
  useEffect(() => {
    let live = true; setLoaded(null); setError(false);
    void (async () => {
      const r = await fetch(endpoint, fetchOpts({ headers: authedHeaders() }));
      if (!r.ok) throw new Error('Playback unavailable');
      const data = await r.json() as Playback;
      const requested = new URL(endpoint, window.location.origin);
      if (data.id !== decodeURIComponent(requested.pathname.split('/').at(-1) ?? '') || data.revision !== requested.searchParams.get('revision') || !await validFilmPlayback(data)) throw new Error('Invalid playback');
      const urls = Object.fromEntries(Object.entries(data.assetUrls).map(([id, url]) => [id, url.startsWith('http') ? url : `${config.baseUrl}${url}`]));
      if (live) setLoaded({ endpoint, data: { ...data, assetUrls: urls } });
    })().catch(() => { if (live) setError(true); });
    return () => { live = false; };
  }, [endpoint, attempt, epoch]);
  if (error) return <div><p role="alert">{t('playbackLoadError')}</p><Button onClick={() => setAttempt(n => n + 1)}>{t('retry')}</Button></div>;
  return loaded?.endpoint === endpoint ? <AutomaticPlayback key={`${endpoint}:${epoch}:${attempt}`} data={loaded.data} /> : <p role="status">{t('loading')}</p>;
}
function AutomaticPlayback({ data }: { data: Playback }): JSX.Element {
  const { t } = useTranslation('films');
  const [reduced, setReduced] = useState(() => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
  const tr = useFilmTransport(data.film, reduced), root = useRef<HTMLDivElement>(null);
  const { review, replayTake } = tr;
  const [fullscreenError, setFullscreenError] = useState(false);
  useEffect(() => { if (replayTake !== data.performance) review(data.performance); }, [data.performance, review, replayTake]);
  useEffect(() => {
    const q = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const update = () => setReduced(q?.matches ?? false);
    q?.addEventListener('change', update); return () => q?.removeEventListener('change', update);
  }, []);
  const a = data.appearance;
  const stamp = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
  return <div className="film-playback" ref={root}>
    <h1>{data.film.title}</h1><p>{t('approvedPlaybackHelp')}</p>
    {data.missingMedia > 0 && <p role="status">{t('playbackMissingMedia', { count: data.missingMedia })}</p>}
    <div className="film-playback__stage" style={a ? { ['--paper' as string]: a.paper, ['--ink' as string]: a.ink, ['--clay' as string]: a.accent, fontFamily: a.fontStack } : undefined}>
      <FilmStage film={data.film} position={tr.position} assetUrls={data.assetUrls} />
    </div>
    <div className="film-toolbar">
      <Button disabled={!tr.replayTake} onClick={tr.togglePlay}>{t(tr.playing ? 'pausePlayback' : 'playPlayback')}</Button>
      <Button disabled={!tr.replayTake} onClick={() => tr.seek(0)}>{t('restart')}</Button>
      <label>{t('seekPlayback')}<input type="range" min={0} max={data.performance.durationMs} step={1} value={Math.round(tr.playheadMs)} onChange={e => tr.seek(Number(e.target.value))} aria-valuetext={`${stamp(tr.playheadMs)} / ${stamp(data.performance.durationMs)}`} onKeyDown={e => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); tr.seek(tr.playheadMs + (e.key === 'ArrowRight' ? 1000 : -1000)); }
      }} /></label>
      <span role="timer" aria-live="off">{stamp(tr.playheadMs)} / {stamp(data.performance.durationMs)}</span>
      <Button onClick={() => { setFullscreenError(false); if (!root.current?.requestFullscreen) setFullscreenError(true); else void root.current.requestFullscreen().catch(() => setFullscreenError(true)); }}>{t('fullscreen')}</Button>
    </div>
    {fullscreenError && <p role="status">{t('fullscreenError')}</p>}
  </div>;
}
export function FilmPlaybackPage(): JSX.Element {
  const { canvasId = '', playbackId = '' } = useParams();
  const [params] = useSearchParams();
  const endpoint = `${config.baseUrl}/host/openwop-app/films/orgs/${encodeURIComponent(params.get('org') ?? '')}/canvases/${encodeURIComponent(canvasId)}/performances/playbacks/${encodeURIComponent(playbackId)}?revision=${encodeURIComponent(params.get('revision') ?? '')}`;
  return <FilmPlayback endpoint={endpoint} />;
}
