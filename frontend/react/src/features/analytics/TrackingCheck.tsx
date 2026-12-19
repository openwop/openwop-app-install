/**
 * Campaign Studio ANL-06 — the tracking check card on the Analytics page: has a page
 * view, a form submission and a purchase each arrived for this client, and when did
 * the last one?
 *
 * It runs when asked, not on every page load: the read scans this workspace's
 * retained events, and a check is something a person runs after a test visit.
 *
 * Three states per signal, each in words: arrived (with when), nothing yet, and
 * nothing since older events were removed (which is not "never"). A failed read is
 * said, with a retry; it is never shown as "nothing arrived". Ad-platform events are
 * not checked here, and the card says so.
 */
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { formatDate, formatNumber, formatRelativeTime } from '../../i18n/format.js';
import { getTrackingCheck, type TrackingCheck as Check } from './analyticsClient.js';

type Load = { kind: 'idle' } | { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; check: Check };

export function TrackingCheck({ orgId }: { orgId: string }): JSX.Element {
  const { t } = useTranslation('analytics');
  const [load, setLoad] = useState<Load>({ kind: 'idle' });
  const seq = useRef(0);
  const run = useCallback(() => {
    const mine = ++seq.current; // a later run owns the card
    setLoad({ kind: 'loading' });
    getTrackingCheck(orgId)
      .then((check) => { if (seq.current === mine) setLoad({ kind: 'ready', check }); })
      .catch(() => { if (seq.current === mine) setLoad({ kind: 'failed' }); });
  }, [orgId]);

  return (
    <section className="surface-card u-flex u-flex-col u-gap-2 u-p-4" aria-labelledby="tracking-check-heading">
      <header className="u-flex u-items-center u-gap-2">
        <h2 id="tracking-check-heading" className="u-label-sm u-m-0">{t('trackingHeading')}</h2>
        <Button variant={load.kind === 'idle' ? 'secondary' : 'quiet'} size="sm" className="u-ml-auto" disabled={load.kind === 'loading'} onClick={run}>{load.kind === 'idle' ? t('trackingRun') : t('trackingRecheck')}</Button>
      </header>
      <p className="u-m-0 u-fs-12 muted">{t('trackingHint')}</p>
      {load.kind === 'idle' ? null : load.kind === 'loading' ? <InlineState kind="loading" message={t('trackingLoading')} /> : load.kind === 'failed' ? (
        <InlineState kind="failed" message={t('trackingFailed')} announce={t('trackingFailed')} announcePolite />
      ) : (
        <ul className="u-list-none u-p-0 u-m-0 u-grid u-gap-1" aria-label={t('trackingHeading')}>
          {load.check.signals.map((s) => (
            <li key={s.signal} className="u-flex u-items-center u-gap-2" data-signal={s.signal} data-arrived={s.lastAt ? 'yes' : 'no'}>
              <span className={s.lastAt ? 'chip chip--success' : 'chip chip--muted'}>{s.lastAt ? t('trackingArrived') : t('trackingNotYet')}</span>
              <strong>{t(`trackingSignal_${s.signal}`)}</strong>
              <span className="muted u-fs-13">
                {s.lastAt
                  ? t('trackingLast', { when: formatRelativeTime(s.lastAt), count: s.count, n: formatNumber(s.count) })
                  : load.check.retainedSince
                    ? t('trackingNoneSince', { since: formatDate(load.check.retainedSince) })
                    : t(`trackingNever_${s.signal}`)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
