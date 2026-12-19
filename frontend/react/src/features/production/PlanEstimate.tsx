/**
 * Campaign Studio PRO-04 (part) — the whole estimate of a production plan: total
 * cost range, delivery date, milestones, what the estimate rests on, and how far
 * to trust it.
 *
 * The plan has carried a total, a timeline and the model's own confidence since it
 * was first saved; the plan view showed none of them, only a cost per item.
 *
 * Confidence rule (the PRO-04 acceptance test): an estimate with a missing cost
 * is LOW confidence, whatever the model said. "Missing" is read from the plan
 * itself: an item whose range is 0 to 0, or a plan with no usable total. The
 * reason is stated beside the level, and the model's own figure stays visible.
 */
import { useTranslation } from 'react-i18next';
import { formatCurrency, formatNumber } from '../../i18n/format.js';
import { Notice } from '../../ui/Notice.js';
import type { ProductionPlan } from './productionClient.js';

export type ConfidenceLevel = 'low' | 'medium' | 'high';
export interface PlanConfidence {
  level: ConfidenceLevel;
  /** The model's figure (0..1), or null when the plan carries none. */
  stated: number | null;
  /** Items with a 0-to-0 range. */
  uncosted: number;
  hasTotal: boolean;
  /** Why the level is not simply the model's: null when it is. */
  loweredBy: 'uncosted' | 'no_total' | 'not_stated' | null;
}

const usable = (b: { min: number; max: number; currency: string } | undefined): boolean =>
  !!b && Number.isFinite(b.min) && Number.isFinite(b.max) && b.max > 0 && b.max >= b.min && !!b.currency;

const levelOf = (n: number): ConfidenceLevel => (n >= 0.75 ? 'high' : n >= 0.4 ? 'medium' : 'low');

export function planConfidence(plan: Pick<ProductionPlan, 'recommendations' | 'totalBudget' | 'capabilityAssessment'>): PlanConfidence {
  const raw = plan.capabilityAssessment?.confidence;
  const stated = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : null;
  const uncosted = (plan.recommendations ?? []).filter((r) => !usable(r.budget)).length;
  const hasTotal = usable(plan.totalBudget);
  const loweredBy = uncosted > 0 ? 'uncosted' : !hasTotal ? 'no_total' : stated === null ? 'not_stated' : null;
  return { level: loweredBy ? 'low' : levelOf(stated ?? 0), stated, uncosted, hasTotal, loweredBy };
}

const CHIP: Record<ConfidenceLevel, string> = { low: 'chip chip--danger', medium: 'chip chip--warning', high: 'chip chip--success' };

export function PlanEstimate({ plan }: { plan: ProductionPlan }): JSX.Element {
  const { t } = useTranslation('production');
  const c = planConfidence(plan);
  const milestones = plan.timeline?.milestones ?? [];
  const delivery = plan.timeline?.estimatedDeliveryDate?.trim();
  const strengths = plan.capabilityAssessment?.strengths ?? [];
  const advice = plan.capabilityAssessment?.overallRecommendation?.trim();
  return (
    <section className="surface-card u-p-3 u-grid u-gap-2" aria-labelledby="plan-estimate-heading" data-testid="plan-estimate">
      <h3 id="plan-estimate-heading" className="u-m-0 u-text-sm muted">{t('estimateHeading')}</h3>
      <dl className="u-grid u-gap-1 u-m-0">
        <div className="u-flex u-gap-2 u-flex-wrap">
          <dt className="u-fw-600">{t('estimateTotal')}</dt>
          <dd className="u-m-0" data-testid="plan-total">
            {c.hasTotal
              ? t('estimateTotalRange', { min: formatCurrency(plan.totalBudget.min, plan.totalBudget.currency), max: formatCurrency(plan.totalBudget.max, plan.totalBudget.currency) })
              : t('estimateNoTotal')}
          </dd>
        </div>
        <div className="u-flex u-gap-2 u-flex-wrap">
          <dt className="u-fw-600">{t('estimateDelivery')}</dt>
          <dd className="u-m-0" data-testid="plan-delivery">{delivery || t('estimateNoDelivery')}</dd>
        </div>
        <div className="u-flex u-gap-2 u-flex-wrap u-items-center">
          <dt className="u-fw-600">{t('estimateConfidence')}</dt>
          <dd className="u-m-0" data-testid="plan-confidence">
            <span className={CHIP[c.level]}>{t(`confidence_${c.level}`)}</span>{' '}
            <span className="u-text-sm muted">
              {c.stated === null ? t('confidenceNotStated') : t('confidenceStated', { percent: formatNumber(Math.round(c.stated * 100)) })}
            </span>
          </dd>
        </div>
      </dl>
      {c.loweredBy === 'uncosted' ? <Notice variant="warning">{t('confidenceLowUncosted', { count: c.uncosted })}</Notice> : null}
      {c.loweredBy === 'no_total' ? <Notice variant="warning">{t('confidenceLowNoTotal')}</Notice> : null}

      <div>
        <h4 className="u-m-0 u-text-sm">{t('estimateMilestones')}</h4>
        {milestones.length === 0 ? <p className="u-m-0 u-text-sm muted">{t('estimateNoMilestones')}</p> : (
          <ol className="u-m-0 u-text-sm" data-testid="plan-milestones">
            {milestones.map((m, i) => <li key={i}><strong>{m.date}</strong> · {m.deliverable}</li>)}
          </ol>
        )}
      </div>

      <div>
        <h4 className="u-m-0 u-text-sm">{t('estimateBasis')}</h4>
        <ul className="u-m-0 u-text-sm" data-testid="plan-basis">
          <li>{t('basisModel')}</li>
          <li>{t('basisDates')}</li>
          {strengths.length > 0 ? <li>{t('basisStrengths', { list: strengths.join(', ') })}</li> : null}
          {advice ? <li>{advice}</li> : null}
        </ul>
      </div>
    </section>
  );
}
