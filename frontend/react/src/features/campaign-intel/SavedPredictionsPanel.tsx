/**
 * ADR 1305 D3/D4 (Campaign Studio INT-03, INT-06) — saved budget plans and
 * forecasts.
 *
 * `SavedPredictionsPanel` lists a client's saved plans and forecasts on the
 * Campaign Intelligence page. Each forecast says how it did once its period has
 * passed: the actual, whether it fell inside the range, and by how much it
 * missed. A period with a day of no data is "not scored", never a low score. A
 * hit rate is shown only from three scored forecasts.
 *
 * `CampaignBudgetPlanPanel` shows a campaign's current saved plan on the
 * campaign page's Plan step. Both read what the server saved; neither computes.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { Notice } from '../../ui/Notice.js';
import { formatCurrency, formatDate, formatNumber } from '../../i18n/format.js';
import {
  listPredictions, type BudgetGoalInput, type BudgetPlanDto, type CampaignForecast, type PredictionDto, type PredictionListDto,
} from './campaignIntelClient.js';

/** The planner mints minor = major × 100 whatever the currency (CI-SP-5), so the
 *  display divides by the same 100. No currency recorded: a plain number. */
const moneyOf = (currency: string | null) => (major: number): string =>
  (currency ? formatCurrency(major, currency, { maximumFractionDigits: 0 }) : formatNumber(major, { maximumFractionDigits: 0 }));

function Assumptions({ p }: { p: PredictionDto }): JSX.Element | null {
  const { t } = useTranslation('campaign-intel');
  if (p.assumptions.length === 0) return null;
  const list = p.assumptions.map((a) => t(`assumption_${a.code}`, { defaultValue: a.code })).join('; ');
  return <p className="u-label-sm muted u-m-0">{t('assumptionsLabel', { list })}</p>;
}

function PlanBody({ p }: { p: PredictionDto }): JSX.Element {
  const { t } = useTranslation('campaign-intel');
  const plan = p.result as BudgetPlanDto;
  const goal = p.inputs as BudgetGoalInput;
  const money = moneyOf(p.currency);
  return (
    <>
      <p className="u-fs-13 u-m-0">
        <span className={`chip ${plan.verdict === 'feasible' ? 'chip--success' : plan.verdict === 'stretch' ? 'chip--warning' : 'chip--danger'}`}>{t(`verdict_${plan.verdict}`)}</span>{' '}
        {t('savedPlanLine', { budget: money(goal.totalBudgetMinor / 100), days: goal.horizonDays, conv: formatNumber(plan.expectedConversions) })}
      </p>
      {plan.platforms.length > 0 ? (
        <ul className="u-m-0">
          {plan.platforms.map((pl) => <li key={pl.platform} className="u-fs-13">{pl.platform}: {money(pl.allocationMinor / 100)}</li>)}
        </ul>
      ) : null}
      {plan.unallocatedMinor ? <p className="u-label-sm u-m-0">{t('goalUnallocated', { amount: money(plan.unallocatedMinor / 100) })}</p> : null}
    </>
  );
}

function ForecastBody({ p }: { p: PredictionDto }): JSX.Element {
  const { t } = useTranslation('campaign-intel');
  const forecasts = p.result as CampaignForecast[];
  const outcomeOf = (f: CampaignForecast) => p.outcomes?.find((o) => o.campaignName === f.campaignName && o.platform === f.platform);
  return (
    <ul className="u-m-0">
      {forecasts.map((f) => {
        const o = outcomeOf(f);
        return (
          <li key={`${f.platform}-${f.campaignName}`} className="u-fs-13" data-testid="saved-forecast-line">
            {t('savedForecastLine', { campaign: f.campaignName, platform: t(`platform_${f.platform}`, { defaultValue: f.platform }), conv: formatNumber(f.projection.projectedConversions) })}
            {f.range ? <> · {t('forecastRange', { low: formatNumber(f.range.conversions.low), high: formatNumber(f.range.conversions.high) })}</> : null}
            {o?.reason === 'not_finished' ? <span className="u-label-sm muted u-block">{t('outcomeNotFinished', { date: formatDate(p.windowEnd) })}</span> : null}
            {o?.reason === 'days_missing' ? <span className="u-label-sm muted u-block">{t('outcomeDaysMissing')}</span> : null}
            {o?.actual ? (
              <span className="u-label-sm u-block">
                {t('outcomeActual', { conv: formatNumber(o.actual.conversions) })}
                {typeof o.pctDiff === 'number' ? <> ({t('outcomeDiff', { diff: `${o.pctDiff > 0 ? '+' : ''}${formatNumber(o.pctDiff)}` })})</> : null}
                {o.inRange !== undefined ? <> <span className={`chip ${o.inRange ? 'chip--success' : 'chip--warning'}`}>{t(o.inRange ? 'outcomeInside' : 'outcomeOutside')}</span></> : null}
              </span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

export function SavedPredictionsPanel({ orgId, refreshKey = 0, campaigns }: {
  orgId: string; refreshKey?: number;
  /** Campaign names for the rows that name a campaign. */
  campaigns: ReadonlyArray<{ id: string; name: string }>;
}): JSX.Element | null {
  const { t } = useTranslation('campaign-intel');
  const [list, setList] = useState<PredictionListDto | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    try { setList(await listPredictions(orgId)); setFailed(false); } catch { setList(null); setFailed(true); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load, refreshKey]);

  if (failed) {
    return <Notice variant="error" announce={t('savedLoadFailed')}>{t('savedLoadFailed')} <Button variant="secondary" size="sm" onClick={() => void load()}>{t('common:retry')}</Button></Notice>;
  }
  if (!list || list.predictions.length === 0) return null;
  const name = (id: string): string => campaigns.find((c) => c.id === id)?.name ?? id;
  return (
    <section className="surface-card u-mb-4" aria-labelledby="saved-predictions-title" data-testid="saved-predictions">
      <h2 id="saved-predictions-title" className="u-mt-0 u-fs-15">{t('savedTitle')}</h2>
      {list.accuracy ? <p className="u-fs-13 u-m-0" data-testid="saved-accuracy">{t('savedAccuracy', { finished: list.accuracy.finished, inside: list.accuracy.inside })}</p> : null}
      <ul className="u-list-none u-m-0 u-p-0">
        {list.predictions.map((p) => (
          <li key={p.predictionId} className="u-py-2 u-grid u-gap-1">
            <span className="u-fs-13">
              <span className="u-fw-600">{t(p.kind === 'budget-plan' ? 'savedKindPlan' : 'savedKindForecast')}</span>
              {' · '}{t('savedOn', { date: formatDate(p.createdAt) })}
              {p.campaignId ? <> · {t('savedFor', { campaign: name(p.campaignId) })}</> : null}
              {' · '}{t('savedWindow', { start: formatDate(p.windowStart), end: formatDate(p.windowEnd) })}
            </span>
            {p.kind === 'budget-plan' ? <PlanBody p={p} /> : <ForecastBody p={p} />}
            <Assumptions p={p} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The campaign page's Plan step: this campaign's current saved budget plan. */
export function CampaignBudgetPlanPanel({ orgId, campaignId }: { orgId: string; campaignId: string }): JSX.Element {
  const { t } = useTranslation('campaign-intel');
  const [list, setList] = useState<PredictionListDto | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    try { setList(await listPredictions(orgId, { campaignId, kind: 'budget-plan' })); setFailed(false); } catch { setList(null); setFailed(true); }
  }, [orgId, campaignId]);
  useEffect(() => { void load(); }, [load]);
  const current = list?.currentPlanId ? list.predictions.find((p) => p.predictionId === list.currentPlanId) : undefined;
  const plannerLink = `/campaign-intelligence?org=${encodeURIComponent(orgId)}`;
  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-budget-plan-title" data-testid="campaign-budget-plan">
      <h2 id="campaign-budget-plan-title" className="u-mt-0 u-fs-15">{t('campaignPlanTitle')}</h2>
      {failed ? <Notice variant="error" announce={t('savedLoadFailed')}>{t('savedLoadFailed')} <Button variant="secondary" size="sm" onClick={() => void load()}>{t('common:retry')}</Button></Notice> : null}
      {!failed && list && !current ? <p className="u-fs-13 muted u-m-0">{t('campaignPlanNone')}</p> : null}
      {current ? (
        <div className="u-grid u-gap-1">
          <p className="u-label-sm muted u-m-0">{t('savedOn', { date: formatDate(current.createdAt) })} · {t('savedWindow', { start: formatDate(current.windowStart), end: formatDate(current.windowEnd) })}</p>
          <PlanBody p={current} />
          <Assumptions p={current} />
        </div>
      ) : null}
      <p className="u-m-0 u-mt-2"><Link to={plannerLink}>{t('campaignPlanOpen')}</Link></p>
    </section>
  );
}
