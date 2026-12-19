import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FilmSpec } from '../../../../../contracts/films.js';
import { filmPlaybackHash, type FilmAppearance } from '../../../../../contracts/filmPlayback.js';
import { authedHeaders, fetchOpts } from '../../client/config.js';
import { Button } from '../../ui/Button.js';
import { formatDateTime, formatDurationMs } from '../../i18n/format.js';

export function FilmTakeApproval({ film, appearance, endpoint, takeId, active, href }: {
  film: FilmSpec; appearance: FilmAppearance | null; endpoint: string; takeId: string;
  active: boolean; href: (id: string) => string;
}): JSX.Element {
  const { t } = useTranslation('films');
  const [reviewed, setReviewed] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const [reviewHash, setReviewHash] = useState(''), [id, setId] = useState('');
  const [requestId] = useState(() => crypto.randomUUID());
  useEffect(() => {
    let live = true; setReviewHash(''); setReviewed(false);
    void filmPlaybackHash(film, appearance).then(hash => { if (live) setReviewHash(hash); }).catch(() => { if (live) setError(true); });
    return () => { live = false; };
  }, [film, appearance]);
  useEffect(() => { if (!active) setReviewed(false); }, [active]);
  const approve = async () => {
    if (!active || !reviewed || !reviewHash || busy) return;
    setBusy(true); setError(false);
    try {
      const u = new URL(endpoint, window.location.origin); u.pathname += '/playbacks';
      const r = await fetch(u.href, fetchOpts({ method: 'POST', headers: authedHeaders({ 'content-type': 'application/json' }), body: JSON.stringify({ takeId, requestId, reviewHash, reviewed: true }) }));
      if (!r.ok) throw new Error('Approval refused');
      const data = await r.json() as { id: string };
      if (!/^film-playback:[a-f0-9]{64}$/.test(data.id)) throw new Error('Invalid playback');
      setId(data.id);
    } catch { setError(true); } finally { setBusy(false); }
  };
  return <section aria-label={t('approveTiming')}>
    <h3>{t('approveTiming')}</h3><p>{t('approveTimingHelp')}</p>
    <label><input type="checkbox" checked={reviewed} disabled={!active || busy || !!id || !reviewHash} onChange={e => setReviewed(e.target.checked)} />{t('timingReviewed')}</label>
    <Button disabled={!active || !reviewed || !reviewHash || busy || !!id} onClick={() => void approve()}>{t(busy ? 'approvingTiming' : 'approveTiming')}</Button>
    {error && <p role="alert">{t('approvalError')}</p>}
    {id && <p role="status">{t('timingApproved')} <a href={href(id)}>{t('openPlayback')}</a></p>}
  </section>;
}

/** Private discovery survives reload; explicit playback links still require source access. */
export function FilmPlaybackLinks({ endpoint, href }: { endpoint: string; href: (id: string) => string }): JSX.Element {
  const { t } = useTranslation('films');
  const [items, setItems] = useState<Array<{ id: string; createdAt: string; durationMs: number }>>([]);
  const [error, setError] = useState(false), [loading, setLoading] = useState(false), [next, setNext] = useState<string | null>(null);
  const load = async (after?: string) => {
    setLoading(true); setError(false);
    try {
      const u = new URL(endpoint, window.location.origin); u.pathname += '/playbacks';
      if (after) u.searchParams.set('after', after);
      const r = await fetch(u.href, fetchOpts({ headers: authedHeaders() }));
      if (!r.ok) throw new Error('Playback list refused');
      const data = await r.json() as { playbacks: typeof items; next: string | null };
      setItems(old => after ? [...old, ...data.playbacks] : data.playbacks); setNext(data.next);
    } catch { setError(true); } finally { setLoading(false); }
  };
  // Open explicitly, so normal live presentation performs no approval requests.
  return <details onToggle={e => { if (e.currentTarget.open && !items.length && !loading) void load(); }}>
    <summary>{t('approvedPlaybacks')}</summary>
    {loading && <p role="status">{t('loading')}</p>}
    {error && <p role="alert">{t('playbackLoadError')}</p>}
    {!loading && !error && !items.length && <p>{t('noApprovedPlaybacks')}</p>}
    <ul>{items.map((p, i) => <li key={p.id}><a href={href(p.id)}>{t('approvedPlaybackNumber', { n: i + 1 })}</a> · {formatDateTime(p.createdAt)} · {formatDurationMs(p.durationMs, 0)}</li>)}</ul>
    {(error || next) && <Button disabled={loading} onClick={() => void load(error ? undefined : next ?? undefined)}>{t(error ? 'retry' : 'moreTakes')}</Button>}
  </details>;
}
