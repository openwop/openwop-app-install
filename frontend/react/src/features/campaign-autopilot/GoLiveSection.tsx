/**
 * ADR 1154 D8 — "Go live" on the campaign's Launch step: the launch plan and the
 * button that starts the launch run.
 *
 * The run turns on the campaign's paused ads through the spend approval, submits
 * each drafted landing page and email for review (approving a page publishes it,
 * approving an email sends it), then marks the campaign active. This section
 * says that before the click, names what blocks a launch, and says what each
 * channel becomes. The server decides readiness and access; the button only
 * reflects them. A failed read is said, never shown as ready.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { onAuthChange } from '../../client/config.js';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { Notice } from '../../ui/Notice.js';
import { formatNumber } from '../../i18n/format.js';
import { AutopilotError, getLaunchPlan, goLive, type LaunchBlocker, type LaunchPlan } from './autopilotClient.js';

type Load = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; plan: LaunchPlan; canLaunch: boolean };
type Start = { kind: 'idle' } | { kind: 'busy' } | { kind: 'started'; reused: boolean } | { kind: 'failed'; why: 'forbidden' | 'not-ready' | 'other' };

function blockerText(t: TFunction<'campaign-autopilot'>, b: LaunchBlocker): string {
  return b.reason === 'campaign-closed'
    ? t('goLiveBlockClosed', { status: t(`goLiveStatus_${b.status}`, { defaultValue: b.status }) })
    : t('goLiveBlockChannel', { channel: t(`goLiveChannel_${b.channel}`, { defaultValue: b.channel }), state: t(`goLiveState_${b.state}`, { defaultValue: b.state }) });
}

export function GoLiveSection({ campaignId, onStarted }: { campaignId: string; onStarted?: () => void }): JSX.Element {
  const { t } = useTranslation('campaign-autopilot');
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [start, setStart] = useState<Start>({ kind: 'idle' });
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    const epoch = ++generation.current;
    setLoad({ kind: 'loading' });
    try {
      const out = await getLaunchPlan(campaignId);
      if (epoch === generation.current) setLoad({ kind: 'ready', ...out });
    } catch {
      if (epoch === generation.current) setLoad({ kind: 'failed' });
    }
  }, [campaignId]);
  useEffect(() => {
    setStart({ kind: 'idle' });
    void refresh();
    const unsubscribe = onAuthChange(() => { setStart({ kind: 'idle' }); void refresh(); });
    return () => { generation.current += 1; unsubscribe(); };
  }, [refresh]);

  const ready = load.kind === 'ready' && load.plan.ready;
  const viewOnly = load.kind === 'ready' && !load.canLaunch;
  const onGoLive = async (): Promise<void> => {
    if (!ready || viewOnly || start.kind === 'busy') return;
    const epoch = generation.current;
    setStart({ kind: 'busy' });
    try {
      const out = await goLive(campaignId);
      if (epoch !== generation.current) return;
      setStart({ kind: 'started', reused: out.reused });
      onStarted?.();
    } catch (e) {
      if (epoch !== generation.current) return;
      const why = e instanceof AutopilotError && e.status === 403 ? 'forbidden' : e instanceof AutopilotError && e.reason === 'launch_not_ready' ? 'not-ready' : 'other';
      setStart({ kind: 'failed', why });
      if (why === 'not-ready') void refresh();
    }
  };

  const failedKey = start.kind === 'failed' ? (start.why === 'forbidden' ? 'goLiveForbidden' : start.why === 'not-ready' ? 'goLiveNotReady' : 'goLiveFailed') : '';
  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-go-live">
      <h3 id="campaign-go-live" className="u-mt-0">{t('goLiveTitle')}</h3>
      <p className="muted u-mt-0">{t('goLiveLede')}</p>
      {load.kind === 'loading' ? <InlineState kind="loading" message={t('goLiveLoading')} /> : null}
      {load.kind === 'failed' ? (
        <InlineState kind="failed" announce={t('goLiveLoadFailed')} announcePolite message={t('goLiveLoadFailed')}
          action={<Button variant="secondary" size="sm" onClick={() => void refresh()}>{t('retry')}</Button>} />
      ) : null}
      {load.kind === 'ready' ? (
        <>
          {load.plan.blockers.length > 0 ? (
            <div className="u-mb-3">
              <p className="u-mb-1 u-fw-600">{t('goLiveBlockedTitle')}</p>
              <ul className="u-m-0" aria-label={t('goLiveBlockedTitle')}>
                {load.plan.blockers.map((b, i) => <li key={i}>{blockerText(t, b)}</li>)}
              </ul>
            </div>
          ) : null}
          <ul className="u-list-none u-p-0 u-m-0 u-mb-3" aria-label={t('goLivePlanLabel')}>
            <li className="u-flex u-gap-2 u-items-center u-mb-2">
              <span className={load.plan.ads.length > 0 ? 'chip chip--warning' : 'chip chip--muted'}>{t('goLiveChannel_ad_variants')}</span>
              <span>{load.plan.ads.length > 0 ? t('goLiveAds', { count: load.plan.ads.length, n: formatNumber(load.plan.ads.length) }) : t('goLiveNoAds')}</span>
            </li>
            {load.plan.adsWithoutAccount > 0 ? <li className="muted u-fs-13 u-mb-2">{t('goLiveAdsNoAccount', { count: load.plan.adsWithoutAccount, n: formatNumber(load.plan.adsWithoutAccount) })}</li> : null}
            {load.plan.handoffs.map((h) => (
              <li key={h.channel} className="u-flex u-gap-2 u-items-center u-mb-2">
                <span className="chip chip--muted">{t(`goLiveChannel_${h.channel}`, { defaultValue: h.channel })}</span>
                <span>{t(`goLiveDoes_${h.channel}`, { defaultValue: '' })}</span>
                {h.state === 'unknown' ? <span className="muted u-fs-13">· {t('goLiveStateUnknown')}</span> : null}
              </li>
            ))}
          </ul>
          <p className="muted u-fs-13">{t('goLiveApprovals')} <Link className="btn-link" to="/inbox">{t('goLiveOpenInbox')}</Link></p>
        </>
      ) : null}
      {viewOnly ? <p className="muted u-fs-13">{t('goLiveViewOnly')}</p> : null}
      {start.kind === 'started' ? <Notice variant="success" announce={t(start.reused ? 'goLiveStartedReused' : 'goLiveStarted')}>{t(start.reused ? 'goLiveStartedReused' : 'goLiveStarted')}</Notice> : null}
      {start.kind === 'failed' ? <Notice variant="error" announce={t(failedKey)}>{t(failedKey)}</Notice> : null}
      <div className="u-flex u-gap-2">
        <Button variant="primary" size="sm" disabled={!ready || viewOnly || start.kind === 'busy'} onClick={() => void onGoLive()}>
          {start.kind === 'busy' ? t('goLiveBusy') : t('goLive')}
        </Button>
        <Button variant="secondary" size="sm" disabled={load.kind === 'loading'} onClick={() => void refresh()}>{t('recheck')}</Button>
      </div>
    </section>
  );
}
