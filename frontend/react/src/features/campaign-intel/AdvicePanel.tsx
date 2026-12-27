/**
 * ADR 1305 D5 (INT-08) — advice per campaign, by rule, with the evidence each rule read.
 *
 * - The advice and every figure are the server's rule (`recommendCampaigns`); this
 *   panel translates codes and formats numbers. No model writes a figure or picks one.
 * - Each advised row says what it rests on (the figures and the dates) and how sure it
 *   is, and links to where it can be acted on. Acting is always a person's step: a
 *   reallocation or a pause opens the existing staged proposal, nothing is applied here.
 * - Campaigns with too little history, or that meet no rule, are counted, not hidden.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { formatDate, formatNumber } from '../../i18n/format.js';
import { Notice } from '../../ui/Notice.js';
import { TableScroll } from '../../ui/DataTable.js';
import { getAdvice, type AdviceEvidenceDto, type AdviceReportDto, type CampaignAdviceDto } from './campaignIntelClient.js';

const CHIP: Record<NonNullable<CampaignAdviceDto['advice']>, string> = {
  scale: 'chip chip--success', reduce: 'chip chip--warning', pause: 'chip chip--danger',
  refresh: 'chip chip--accent', retarget: 'chip chip--accent', reallocate: 'chip chip--muted',
};

/** Where acting on the advice opens, or `null` when the row names no campaign of ours. */
export function adviceHref(orgId: string, item: CampaignAdviceDto): string | null {
  if (!item.campaignId || !item.opens) return null;
  const id = encodeURIComponent(item.campaignId);
  const org = encodeURIComponent(orgId);
  switch (item.opens) {
    case 'reallocation': return `/campaign-intelligence?org=${org}&campaign=${id}&stage=reallocate`;
    case 'staged_pause': return `/campaign-intelligence?org=${org}&campaign=${id}&stage=pause`;
    case 'create_step': return `/campaign-studio/campaigns/${id}/create`;
    case 'audience': return `/campaign-studio/campaigns/${id}/brief`;
  }
}

/** The volume figures are shown only where they are the reason. */
const isVolume = (e: AdviceEvidenceDto): boolean => e.metric === 'days' || e.metric === 'impressions';

export function AdvicePanel({ orgId, money }: { orgId: string; money: (minor: number) => string }): JSX.Element | null {
  const { t } = useTranslation('campaign-intel');
  const [state, setState] = useState<{ kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; report: AdviceReportDto }>({ kind: 'loading' });

  useEffect(() => {
    let alive = true;
    setState({ kind: 'loading' });
    getAdvice(orgId).then((report) => { if (alive) setState({ kind: 'ready', report }); }, () => { if (alive) setState({ kind: 'error' }); });
    return () => { alive = false; };
  }, [orgId]);

  if (state.kind === 'loading') return null;
  if (state.kind === 'error') return <section className="surface-card u-mb-4"><h2 className="u-mt-0 u-fs-15">{t('adviceTitle')}</h2><Notice variant="error">{t('adviceFailed')}</Notice></section>;
  const { items, benchmark } = state.report;
  if (items.length === 0) return null;

  const shown = items.filter((i) => i.advice !== null || i.reasonCode === 'scale_blocked_by_cap');
  const thin = items.filter((i) => i.reasonCode === 'not_enough_data').length;
  const none = items.filter((i) => i.reasonCode === 'no_rule_met').length;

  const evidence = (e: AdviceEvidenceDto): string => {
    switch (e.metric) {
      case 'cpa_minor': return t('adviceEv_cpa', { value: money(e.value), compareTo: e.compareTo !== null ? money(e.compareTo) : '' });
      case 'spend_minor': return t('adviceEv_spend', { value: money(e.value), compareTo: e.compareTo !== null ? money(e.compareTo) : '' });
      case 'conversions': return t('adviceEv_conversions', { count: e.value, value: formatNumber(e.value) });
      case 'ctr_drop_percent': return t('adviceEv_ctrDrop', { value: formatNumber(e.value) });
      case 'landing_visits': return t('adviceEv_visits', { count: e.value, value: formatNumber(e.value) });
      case 'lead_rate': return t('adviceEv_leadRate', { value: formatNumber(e.value), compareTo: formatNumber(e.compareTo ?? 0) });
      case 'roas': return t('adviceEv_roas', { value: formatNumber(e.value), compareTo: formatNumber(e.compareTo ?? 0) });
      case 'spend_cap': return t('adviceEv_cap');
      case 'days': return t('adviceEv_days', { count: e.value, value: formatNumber(e.value), needed: formatNumber(e.compareTo ?? 0) });
      default: return t('adviceEv_impressions', { value: formatNumber(e.value), needed: formatNumber(e.compareTo ?? 0) });
    }
  };

  return (
    <section className="surface-card u-mb-4" data-testid="advice">
      <h2 className="u-mt-0 u-fs-15">{t('adviceTitle')}</h2>
      <p className="muted u-fs-13 u-mt-0">{t('adviceIntro')}</p>
      <p className="muted u-fs-13 u-mt-0" data-testid="advice-benchmark">
        {benchmark.kind === 'none' ? t('adviceBenchmarkNone') : t(`adviceBenchmark_${benchmark.kind}`, { value: money(benchmark.cpaMinor) })}
      </p>
      {shown.length === 0 ? <p className="muted u-fs-13">{t('adviceNone')}</p> : (
        <TableScroll className="table--stack" label={t('adviceTitle')}>
          <table className="u-w-full">
            <thead><tr className="muted u-fs-13">
              <th scope="col" className="u-text-left u-py-2">{t('adviceColCampaign')}</th>
              <th scope="col" className="u-text-left u-py-2">{t('adviceColAdvice')}</th>
              <th scope="col" className="u-text-left u-py-2">{t('adviceColEvidence')}</th>
              <th scope="col" className="u-py-2"><span className="sr-only">{t('adviceColAction')}</span></th>
            </tr></thead>
            <tbody>
              {shown.map((i) => {
                const href = adviceHref(orgId, i);
                const first = i.evidence[0];
                return (
                  <tr key={`${i.platform}:${i.campaignName}`} className="u-fs-13" data-testid="advice-row">
                    <th scope="row" className="u-text-left u-py-2 u-fw-400">
                      {i.campaignName} <span className="chip chip--muted">{t(`platform_${i.platform}`, { defaultValue: i.platform })}</span>
                    </th>
                    <td className="u-py-2">
                      <span className="data-stack-label">{t('adviceColAdvice')}</span>
                      {i.advice ? <span className={CHIP[i.advice]}>{t(`advice_${i.advice}`)}</span> : null}
                      {' '}{t(`adviceReason_${i.reasonCode}`)}
                      <div className="muted">{t('adviceConfidence', { level: t(`confidence_${i.confidence}`), count: i.historyDays, days: formatNumber(i.historyDays) })}</div>
                    </td>
                    <td className="u-py-2">
                      <span className="data-stack-label">{t('adviceColEvidence')}</span>
                      <ul className="u-m-0 u-pl-3">{i.evidence.filter((e) => !isVolume(e)).map((e) => <li key={e.metric}>{evidence(e)}</li>)}</ul>
                      {first ? <div className="muted">{t('adviceDates', { from: formatDate(first.from), to: formatDate(first.to) })}</div> : null}
                    </td>
                    <td className="u-text-right u-py-2">
                      {href ? <Link to={href}>{t(`adviceOpen_${i.opens}`)}</Link> : i.advice ? <span className="muted">{t('adviceNoCampaign')}</span> : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableScroll>
      )}
      {thin > 0 ? <p className="muted u-fs-13 u-m-0" data-testid="advice-thin">{t('adviceThin', { count: thin, value: formatNumber(thin) })}</p> : null}
      {none > 0 ? <p className="muted u-fs-13 u-m-0">{t('adviceNoRule', { count: none, value: formatNumber(none) })}</p> : null}
    </section>
  );
}
