/**
 * ADR 0571 (revised 2026-12-19) — a dispatched ad campaign's delivery, on the
 * Launch ledger row. Two facts, each labelled for what it is:
 *
 * - D4 what THIS APP asked for (`dispatch.requested`: Go Live turned it on, a
 *   spend cap or a person paused it). Without one, the row still says what it was
 *   at dispatch: created paused. This replaces the chip that said "Created paused"
 *   forever, even after Go Live (ORCH-G3).
 * - D5 what the PLATFORM last said (campaign-connectors' `delivery` results
 *   section), with its age. Old, or with a failed sync since, it reads stale. A
 *   failed read is a failed read, never "paused"; a platform with no verified
 *   reader says so rather than showing a guessed state.
 *
 * @see docs/adr/0571-ads-readonly-delivery-sync.md
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime, formatRelativeTime } from '../../i18n/format.js';
import type { AdDispatch } from './campaignStudioClient.js';
import { getCampaignResults, type DeliveryItem, type DeliveryObservation, type DeliverySection, type DeliveryState } from './resultsClient.js';

export type DeliveryRead = { kind: 'loading' } | { kind: 'ok'; data: DeliverySection } | { kind: 'unavailable' } | { kind: 'failed' };

/** The campaign's `delivery` section, read once the ledger has rows (`enabled`). */
export function useDeliverySection(campaignId: string, enabled: boolean): DeliveryRead {
  const [read, setRead] = useState<DeliveryRead>({ kind: 'loading' });
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    setRead({ kind: 'loading' });
    void getCampaignResults(campaignId).then((r) => {
      if (!live) return;
      const s = r.sections.delivery;
      setRead(!s ? { kind: 'unavailable' } : s.status === 'ok' ? { kind: 'ok', data: s.data } : s.status === 'unavailable' ? { kind: 'unavailable' } : { kind: 'failed' });
    }).catch(() => { if (live) setRead({ kind: 'failed' }); });
    return () => { live = false; };
  }, [campaignId, enabled]);
  return read;
}

const STATE_TONE: Record<DeliveryState, string> = {
  active: 'chip--success', paused: 'chip--muted', pending_review: 'chip--accent', rejected: 'chip--danger',
  limited: 'chip--warning', learning: 'chip--accent', ended: 'chip--muted', unknown: 'chip--muted',
};

/** This ad's observation (Meta reports per ad), else the campaign's (Google). */
function observationFor(item: DeliveryItem, d: AdDispatch): DeliveryObservation | undefined {
  return item.observed.find((o) => o.platformAdId === d.platformAdId) ?? item.observed.find((o) => o.platformAdId === undefined);
}

/** Stale: older than the section's bound, or a sync of this platform failed
 *  since, or its delivery read failed since. The last is the case a sync's own
 *  outcome hides: the metrics half landed, so the sync reads `partial`
 *  (review fix, PR 7067). */
export function isStale(o: DeliveryObservation, section: DeliverySection, platform: string, now = Date.now()): boolean {
  if (now - Date.parse(o.observedAt) > section.staleAfterMs) return true;
  const failedSince = (a: { at: string; outcome: string } | undefined): boolean => a?.outcome === 'failed' && a.at > o.observedAt;
  return failedSince(section.lastAttempt[platform]) || failedSince(section.lastDeliveryAttempt?.[platform]);
}

export function DispatchDeliveryChips({ dispatch, delivery }: { dispatch: AdDispatch; delivery: DeliveryRead }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const req = dispatch.requested;
  const item = delivery.kind === 'ok' ? delivery.data.items.find((i) => i.platform === dispatch.platform && i.platformCampaignId === dispatch.platformCampaignId) : undefined;
  const obs = item ? observationFor(item, dispatch) : undefined;
  const stale = obs && delivery.kind === 'ok' ? isStale(obs, delivery.data, dispatch.platform) : false;
  return (
    <>
      {req ? (
        <span className={`chip ${req.status === 'active' ? 'chip--success' : 'chip--warning'}`} title={formatDateTime(req.at)}>
          {t(req.status === 'active' ? 'deliveryRequestedActive' : 'deliveryRequestedPaused', { by: t(`deliveryBy_${req.by}`), when: formatDateTime(req.at) })}
        </span>
      ) : <span className="chip chip--warning">{t('dispatchPaused')}</span>}
      {delivery.kind === 'failed' ? <span className="u-fs-13 u-text-warning">{t('deliveryReadFailed')}</span> : null}
      {obs ? (
        <>
          <span className={`chip ${STATE_TONE[obs.state]}`} title={obs.rawStatus || undefined}>{t('deliveryPlatformState', { state: t(`deliveryState_${obs.state}`) })}</span>
          <span className={`u-fs-13 ${stale ? 'u-text-warning' : 'muted'}`}>
            {stale ? t('deliveryAsOfStale', { when: formatRelativeTime(obs.observedAt) }) : t('deliveryAsOf', { when: formatRelativeTime(obs.observedAt) })}
          </span>
          {obs.reasons[0] ? <span className="u-fs-13 muted">{obs.reasons[0]}</span> : null}
        </>
      ) : item?.reader === 'unavailable' ? <span className="u-fs-13 muted">{t('deliveryNoReader')}</span>
        : item ? <span className="u-fs-13 muted">{t('deliveryNotYetRead')}</span> : null}
    </>
  );
}
