/**
 * Campaign Studio CMP-08 — what this launch will create, before it runs: one line
 * per channel (what it produces and how many AI steps draft it) and a floor for
 * the AI cost. The figures come with the campaign's progress read; this component
 * makes no request.
 *
 * The cost is a floor, and the panel says so and shows the assumption. An unknown
 * figure reads "unknown", never $0, and an unknown channel makes the total unknown.
 */
import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { InlineState } from '../../ui/InlineState.js';
import { formatNumber, formatUsd } from '../../i18n/format.js';
import type { CampaignProgress } from './progressClient.js';

const keyOf = (channel: string): string => channel.replace(/[^a-z0-9_]/gi, '_');

export function LaunchEstimatePanel({ progress }: { progress: CampaignProgress }): JSX.Element | null {
  const { t } = useTranslation('campaign-orchestration');
  const estimate = progress.detail.estimate;
  if (!estimate) return null; // a server that predates the read
  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-estimate-title" data-testid="launch-estimate">
      <h2 id="campaign-estimate-title" className="u-mt-0 u-fs-16">{t('estimateTitle')}</h2>
      {estimate.status !== 'ok' ? <InlineState kind="failed" message={t('estimateUnknown')} /> : estimate.value.channels.length === 0 ? (
        <p className="muted u-fs-13 u-m-0">{t('estimateNoChannels')}</p>
      ) : (
        <>
          <ul className="u-list-none u-p-0 u-m-0 u-mb-2" aria-label={t('estimateTitle')}>
            {estimate.value.channels.map((row) => (
              <li key={row.channel} className="u-flex u-items-baseline u-gap-2 u-mb-2 u-flex-wrap" data-testid={`estimate-row-${row.channel}`}>
                <strong className="u-fs-13">{t(`channel_${keyOf(row.channel)}`, { defaultValue: row.channel })}</strong>
                <span className="u-fs-13">{t(`estimateCreates_${keyOf(row.channel)}`, { defaultValue: '' })}</span>
                <span className="muted u-fs-13 u-ml-auto" data-testid={`estimate-cost-${row.channel}`}>
                  {row.aiSteps === null ? t('estimateStepsUnknown') : t('estimateSteps', { count: row.aiSteps })}
                  {' · '}
                  {row.floorUsd === null ? t('estimateCostUnknown') : t('estimateFrom', { amount: formatUsd(row.floorUsd) })}
                </span>
              </li>
            ))}
          </ul>
          <p className="u-fs-13 u-m-0" data-testid="estimate-total">
            {estimate.value.floorUsd === null ? t('estimateTotalUnknown') : t('estimateTotal', { amount: formatUsd(estimate.value.floorUsd) })}
          </p>
          <p className="muted u-fs-12 u-m-0 u-mt-1">
            {estimate.value.model
              ? t('estimateAssumption', { model: estimate.value.model, input: formatNumber(estimate.value.tokensPerStep.input), output: formatNumber(estimate.value.tokensPerStep.output) })
              : t('estimateNoModel')}
          </p>
        </>
      )}
    </section>
  );
}
