/**
 * ADR 0949 D14 (EXP-20) — how an ended test came out, in the experiment list. The word
 * is the server's stored outcome; nothing is worked out here. A loss is shown as plainly
 * as a win, and a result that can still change, or whose plan changed, says so.
 */
import { useTranslation } from 'react-i18next';
import { useFormat } from '../../i18n/useFormat.js';
import type { Experiment } from './experimentsClient.js';

const TONE: Record<NonNullable<Experiment['outcome']>['kind'], string> = {
  won: 'chip chip--success',
  lost: 'chip chip--danger',
  no_clear_difference: 'chip chip--muted',
  invalid: 'chip chip--warning',
  not_enough_data: 'chip chip--muted',
};

export function ExperimentOutcomeCell({ experiment }: { experiment: Pick<Experiment, 'outcome' | 'outcomeHidden' | 'status'> }): JSX.Element {
  const { t } = useTranslation('experiments');
  const fmt = useFormat();
  const o = experiment.outcome;
  if (!o) return <span className="muted">{t(experiment.outcomeHidden ? 'outcomeHidden' : 'outcome_none')}</span>;
  const notes = [
    o.delta !== undefined ? t('outcomeDelta', { arm: o.arm ?? '', points: `${o.delta >= 0 ? '+' : ''}${fmt.number(o.delta * 100, { maximumFractionDigits: 2 })}` }) : null,
    o.metric ? t('outcomeMetric', { metric: o.metric }) : null,
    o.kind === 'won' && experiment.status === 'rolled_back' ? t('outcomeRolledBack') : null,
    o.planIntact ? null : t('outcomePlanChanged'),
    o.final ? null : t('outcomeNotFinal'),
  ].filter((x): x is string => x !== null);
  return (
    <span className="u-grid u-gap-1">
      <span className="action-bar"><span className={TONE[o.kind]}>{t(`outcome_${o.kind}`)}</span></span>
      {notes.map((n) => <span key={n} className="u-fs-12 muted">{n}</span>)}
    </span>
  );
}
