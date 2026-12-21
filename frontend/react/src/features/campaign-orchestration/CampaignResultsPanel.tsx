/**
 * ADR 1246 D2 / P1b — the Measure step's results: four figures, the by-channel
 * table, tracking health with Sync now, and "Ask the Analyst".
 *
 * One read (`getCampaignResults`). The base layer (performance, tracking) comes
 * from campaign-connectors and shows whether or not campaign-intel is on; the
 * intel layer (pacing, anomalies) adds to it. A section that is `unavailable` or
 * `failed` says so; it is never drawn as zero. Unreported conversions/revenue
 * read "Not reported", never 0 (ADR 0907 D3). Money is labelled with a currency
 * only when the server knows one (CC-G2 / CC-SP-2).
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MeasureLinks } from './MeasureLinks.js';
import type { TFunction } from 'i18next';
import { useNavigate } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { KeyFigureBand, type KeyFigureItem } from '../../ui/KeyFigure.js';
import { Notice } from '../../ui/Notice.js';
import { TableScroll } from '../../ui/DataTable.js';
import { SparklesIcon } from '../../ui/icons/index.js';
import { formatCurrency, formatCurrencyMinor, formatNumber, formatRelativeTime } from '../../i18n/format.js';
import type { MarketingCampaign } from './campaignStudioClient.js';
import {
  getCampaignResults, syncPlatformNow, LIVE_SYNC_PLATFORMS,
  type CampaignResults, type LiveSyncPlatform, type PacingSection, type PerformanceSection, type ResultsSection, type TrackingSection,
} from './resultsClient.js';
import { ExperimentSuggestionCard } from './CampaignNextMoves.js';

export const CAMPAIGN_ANALYST_AGENT = 'vendor.openwop-app.campaign-intel.agents.intelligence-analyst';
const isLiveSync = (p: string): p is LiveSyncPlatform => (LIVE_SYNC_PLATFORMS as readonly string[]).includes(p);

type GoalKind = 'count' | 'revenue' | 'roas' | 'cost';
const GOAL_KIND: Record<string, GoalKind> = {
  conversions: 'count', purchases: 'count', leads: 'count', qualified_leads: 'count',
  revenue: 'revenue', roas: 'roas', cpa: 'cost', cpl: 'cost',
};

const okOf = <T,>(s: ResultsSection<T> | undefined): T | null => (s && s.status === 'ok' ? s.data : null);

export function CampaignResultsPanel({ campaign, intelVisible }: { campaign: MarketingCampaign; intelVisible: boolean }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const navigate = useNavigate();
  const [results, setResults] = useState<CampaignResults | null>(null);
  const [failed, setFailed] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setFailed(false);
    try { setResults(await getCampaignResults(campaign.id)); } catch { setFailed(true); }
  }, [campaign.id]);
  useEffect(() => { void load(); }, [load]);

  if (failed) {
    return (
      <section className="surface-card u-mb-4" aria-labelledby="campaign-results-title">
        <h2 id="campaign-results-title" className="u-mt-0 u-fs-16">{t('resultsTitle')}</h2>
        <InlineState kind="failed" message={t('resultsFailed')} announce={t('resultsFailed')}
          action={<Button variant="secondary" size="sm" onClick={() => void load()}>{t('resultsRetry')}</Button>} />
      </section>
    );
  }
  if (!results) {
    return (
      <section className="surface-card u-mb-4" aria-labelledby="campaign-results-title">
        <h2 id="campaign-results-title" className="u-mt-0 u-fs-16">{t('resultsTitle')}</h2>
        <InlineState kind="loading" message={t('resultsLoading')} />
      </section>
    );
  }

  const s = results.sections;
  const perf = okOf(s.performance);
  const tracking = okOf(s.tracking);
  const pacing = okOf(s.pacing);
  const anomalies = okOf(s.anomalies);
  const syncable = (tracking?.sync ?? []).map((x) => x.platform).filter(isLiveSync);
  const intelOff = (['pacing', 'anomalies'] as const).some((k) => s[k]?.status === 'unavailable');
  const failedKeys = (Object.keys(s) as Array<keyof CampaignResults['sections']>).filter((k) => s[k]?.status === 'failed');

  const onSync = async (): Promise<void> => {
    setSyncing(true); setSyncError(null);
    try {
      for (const p of syncable) await syncPlatformNow(campaign.orgId, p);
      await load();
    } catch (err) {
      setSyncError(err instanceof Error && err.message ? err.message : t('resultsSyncFailed'));
    } finally { setSyncing(false); }
  };

  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-results-title">
      <div className="u-flex u-items-center u-gap-2 u-mb-2">
        <h2 id="campaign-results-title" className="u-m-0 u-flex-1 u-fs-16">{t('resultsTitle')}</h2>
        {intelVisible ? (
          <Button variant="secondary" size="sm" onClick={() => navigate(`/?agent=${encodeURIComponent(CAMPAIGN_ANALYST_AGENT)}`)}>
            <SparklesIcon size={13} /> {t('resultsAskAnalyst')}
          </Button>
        ) : null}
      </div>
      {/* ADR 1154 P6 — Performance (import, live sync) and Intelligence (every
          campaign's budget) for this client: the pages Measure is fed from. */}
      <MeasureLinks orgId={campaign.orgId} />

      {s.performance?.status === 'unavailable' ? <Notice variant="info">{t('resultsConnectorsOff')}</Notice> : null}
      {perf && perf.recordCount === 0 ? <InlineState kind="empty" message={t('resultsEmpty')} /> : null}
      {perf && perf.recordCount > 0 ? <ResultsFigures t={t} perf={perf} campaign={campaign} pacing={pacing?.row ?? null} /> : null}
      {perf && perf.recordCount > 0 ? <ChannelTable t={t} perf={perf} /> : null}

      {tracking ? (
        <div className="u-flex u-items-center u-gap-2 u-mt-3 u-fs-13" data-testid="results-tracking">
          <span className="u-flex-1 muted">{trackingLine(t, tracking)}</span>
          {syncable.length > 0 ? (
            <Button variant="secondary" size="sm" disabled={syncing} onClick={() => void onSync()}>{syncing ? t('resultsSyncing') : t('resultsSyncNow')}</Button>
          ) : null}
        </div>
      ) : null}
      {syncError ? <Notice variant="error" announce={syncError}>{syncError}</Notice> : null}

      {anomalies && anomalies.anomalies.length > 0 ? (
        <div className="u-mt-3">
          <h3 className="u-fs-14 u-mb-1">{t('resultsAnomaliesTitle')}</h3>
          <ul className="u-m-0 u-fs-13">
            {anomalies.anomalies.map((a) => (
              <li key={`${a.platform}:${a.campaignName}:${a.metric}:${a.date}`}>
                {t(`resultsAnomaly_${a.direction}`, { metric: t(`resultsMetric_${a.metric}`), platform: t(`platform_${a.platform}`, { defaultValue: a.platform }), date: a.date })}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* ADR 1246 D8 / P7 — the suggested experiment, from the same read. */}
      <ExperimentSuggestionCard campaign={campaign} section={s.experiment} />

      {intelOff ? <div className="u-mt-3"><Notice variant="info">{t('resultsIntelOff')}</Notice></div> : null}
      {failedKeys.length > 0 ? (
        <div className="u-mt-3">{(() => {
          const text = t('resultsSectionsFailed', { sections: failedKeys.map((k) => t(`resultsSection_${k}`)).join(', ') });
          return <Notice variant="warning" announce={text}>{text}</Notice>;
        })()}</div>
      ) : null}
    </section>
  );
}

type TFn = TFunction<'campaign-orchestration'>;

function moneyFor(perf: PerformanceSection): (n: number) => string {
  const labelled = perf.currencyKnown !== false && !perf.currencyMixed;
  return (n) => (labelled ? formatCurrency(n, perf.currency, { maximumFractionDigits: 0 }) : formatNumber(n, { maximumFractionDigits: 0 }));
}

function ResultsFigures({ t, perf, campaign, pacing }: { t: TFn; perf: PerformanceSection; campaign: MarketingCampaign; pacing: PacingSection['row'] }): JSX.Element {
  const money = moneyFor(perf);
  const tot = perf.totals;
  const convReported = tot.reportedConversionRecordCount !== 0;
  const revReported = tot.reportedRevenueRecordCount !== 0;
  const roas = (n: number): string => `${formatNumber(n, { maximumFractionDigits: 2 })}×`;

  // Spent vs budget: intel's pacing row when present, else the campaign's own plan.
  const budgetMinor = campaign.goal?.mediaBudget?.totalMinor ?? campaign.budget?.totalMinor;
  const budgetCurrency = campaign.goal?.mediaBudget?.currency ?? campaign.budget?.currency ?? perf.currency;
  const budgetText = pacing ? money(pacing.budget) : budgetMinor !== undefined ? formatCurrencyMinor(budgetMinor, budgetCurrency) : null;
  const spendSub = budgetText
    ? (pacing ? t('resultsSpendOfBudgetPace', { budget: budgetText, pct: Math.round(pacing.spentPct), band: t(`resultsPace_${pacing.band}`) }) : t('resultsSpendOfBudget', { budget: budgetText }))
    : t('resultsNoBudget');

  const goal = campaign.goal;
  const kind = goal ? GOAL_KIND[goal.outcome.metric] : undefined;
  const goalFigure: KeyFigureItem = !goal || !kind
    ? { key: 'goal', label: t('resultsGoalLabel'), value: '—', sub: t('resultsGoalNotSet'), subTone: 'attention' }
    : {
      key: 'goal',
      label: t(`resultsGoal_${goal.outcome.metric}`),
      value: kind === 'count' ? (convReported ? formatNumber(tot.conversions) : t('resultsNotReported'))
        : kind === 'revenue' ? (revReported ? money(tot.revenue) : t('resultsNotReported'))
          : kind === 'roas' ? (revReported ? roas(tot.roas) : t('resultsNotReported'))
            : (convReported ? money(tot.cpa) : t('resultsNotReported')),
      sub: t('resultsGoalTarget', { target: kind === 'revenue' || kind === 'cost' ? money(goal.outcome.target) : kind === 'roas' ? roas(goal.outcome.target) : formatNumber(goal.outcome.target) }),
    };

  const figures: KeyFigureItem[] = [
    { key: 'spend', label: t('resultsSpend'), value: money(tot.spend), sub: spendSub, ...(pacing && pacing.band !== 'ok' ? { subTone: 'attention' as const } : {}) },
    goalFigure,
    { key: 'cpa', label: t('resultsCpa'), value: convReported ? money(tot.cpa) : t('resultsNotReported') },
    { key: 'roas', label: t('resultsRoas'), value: revReported ? roas(tot.roas) : t('resultsNotReported') },
  ];
  return (
    <>
      <KeyFigureBand figures={figures} ariaLabel={t('resultsTitle')} />
      {perf.unreported ? <p className="muted u-fs-13 u-mt-2">{t('resultsUnreported', { conversions: perf.unreported.conversions, revenue: perf.unreported.revenue })}</p> : null}
      {perf.currencyMixed ? <p className="muted u-fs-13 u-mt-1">{t('resultsCurrencyMixed')}</p> : null}
    </>
  );
}

function ChannelTable({ t, perf }: { t: TFn; perf: PerformanceSection }): JSX.Element {
  const money = moneyFor(perf);
  return (
    <div className="u-mt-3">
      <h3 className="u-fs-14 u-mb-1">{t('resultsByChannel')}</h3>
      <TableScroll className="table--stack" label={t('resultsByChannel')}>
        <table className="u-w-full">
          <thead>
            <tr className="muted u-fs-13">
              <th scope="col" className="u-text-left u-py-2">{t('resultsColChannel')}</th>
              <th scope="col" className="u-text-right u-py-2">{t('resultsSpend')}</th>
              <th scope="col" className="u-text-right u-py-2">{t('resultsColConversions')}</th>
              <th scope="col" className="u-text-right u-py-2">{t('resultsColRevenue')}</th>
              <th scope="col" className="u-text-right u-py-2">{t('resultsRoas')}</th>
            </tr>
          </thead>
          <tbody>
            {perf.byPlatform.map((p) => (
              <tr key={p.platform}>
                <td className="u-py-2"><span className="data-stack-label">{t('resultsColChannel')}</span><span className="chip chip--muted">{t(`platform_${p.platform}`, { defaultValue: p.platform })}</span></td>
                <td className="u-text-right u-py-2"><span className="data-stack-label">{t('resultsSpend')}</span>{money(p.spend)}</td>
                <td className="u-text-right u-py-2"><span className="data-stack-label">{t('resultsColConversions')}</span>{p.reportedConversionRecordCount === 0 ? t('resultsNotReported') : formatNumber(p.conversions)}</td>
                <td className="u-text-right u-py-2"><span className="data-stack-label">{t('resultsColRevenue')}</span>{p.reportedRevenueRecordCount === 0 ? t('resultsNotReported') : money(p.revenue)}</td>
                <td className="u-text-right u-py-2"><span className="data-stack-label">{t('resultsRoas')}</span>{p.reportedRevenueRecordCount === 0 ? t('resultsNotReported') : `${formatNumber(p.roas, { maximumFractionDigits: 2 })}×`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
    </div>
  );
}

function trackingLine(t: TFn, tracking: TrackingSection): string {
  const configured = tracking.conversions.platforms.filter((p) => p.configured);
  const live = configured.filter((p) => p.live).length;
  const erroring = tracking.conversions.platforms.filter((p) => p.lastError).length;
  const lastSuccess = tracking.sync.map((x) => x.lastSuccessAt).filter((v): v is string => !!v).sort().at(-1);
  const parts = [
    configured.length === 0 ? t('resultsTrackingNone') : t('resultsTrackingLive', { live, total: configured.length }),
    lastSuccess ? t('resultsLastSync', { when: formatRelativeTime(lastSuccess) }) : t('resultsNeverSynced'),
  ];
  if (erroring > 0) parts.push(t('resultsTrackingErrors', { count: erroring }));
  return parts.join(' · ');
}
