/**
 * ADR 1154 bug 6 (2026-12-05 browser pass) — the campaign goal on the Plan step.
 *
 * The guided flow's Plan step finishes only when the campaign has a goal
 * (`planStep` in `campaign-orchestration/progress.ts`), and its "Set the goal"
 * link landed on a Plan step with no way to set one: the backend accepted
 * `goal` on the campaign PATCH (ADR 0941 D2b) and no screen sent it. This panel
 * sends it through the same `updateCampaign` call the products picker uses.
 *
 * An edit replaces only the outcome. A media budget or guardrails the goal
 * already carries are sent back unchanged, so editing the target never drops
 * them. "Clear" sends `null`, which the server records as no goal.
 */
import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { SelectField, TextField } from '../../ui/Field.js';
import { scrollBehavior } from '../../ui/motion.js';
import { formatDate, formatNumber } from '../../i18n/format.js';
import {
  CAMPAIGN_GOAL_METRICS, updateCampaign,
  type CampaignGoalInput, type CampaignGoalMetric, type MarketingCampaign,
} from './campaignStudioClient.js';

/** The hash the guided flow's "Set the goal" link carries. */
export const GOAL_ANCHOR = 'goal';

/** i18n key of each goal metric's name (also read by the overview's "Decided so far"). */
export const GOAL_METRIC_KEYS: Record<CampaignGoalMetric, string> = {
  conversions: 'goalMetric_conversions', purchases: 'goalMetric_purchases', revenue: 'goalMetric_revenue',
  leads: 'goalMetric_leads', qualified_leads: 'goalMetric_qualifiedLeads', roas: 'goalMetric_roas',
  cpa: 'goalMetric_cpa', cpl: 'goalMetric_cpl',
};

export function CampaignGoalSection({ campaign, onSaved }: { campaign: MarketingCampaign; onSaved: (c: MarketingCampaign) => void }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const goal = campaign.goal;
  const [metric, setMetric] = useState<CampaignGoalMetric>(goal?.outcome.metric ?? 'conversions');
  const [target, setTarget] = useState(goal ? String(goal.outcome.target) : '');
  const [by, setBy] = useState(goal?.outcome.by?.slice(0, 10) ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  // The "Set the goal" link names this panel in the hash: carry the reader here.
  const { hash } = useLocation();
  useEffect(() => {
    if (hash !== `#${GOAL_ANCHOR}`) return;
    const el = heading.current;
    if (!el) return;
    el.focus();
    el.scrollIntoView?.({ block: 'start', behavior: scrollBehavior() });
  }, [hash]);

  const targetNumber = Number(target);
  const targetValid = target.trim() !== '' && Number.isFinite(targetNumber) && targetNumber > 0;

  const send = async (next: CampaignGoalInput): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      onSaved(await updateCampaign(campaign.id, { goal: next }));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('goalSaveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const save = (): void => {
    if (!targetValid) { setError(t('goalTargetInvalid')); return; }
    void send({
      outcome: { metric, target: targetNumber, ...(by ? { by } : {}) },
      ...(goal?.mediaBudget ? { mediaBudget: goal.mediaBudget } : {}),
      ...(goal?.guardrails ? { guardrails: goal.guardrails } : {}),
    });
  };

  return (
    <section id={GOAL_ANCHOR} className="surface-card u-mb-4" aria-labelledby="campaign-goal-title">
      <h2 id="campaign-goal-title" ref={heading} tabIndex={-1} className="u-mt-0 u-fs-16">{t('goalTitle')}</h2>
      <p className="muted u-mt-0">{t('goalIntro')}</p>
      {goal ? (
        <p className="u-mt-0" data-testid="campaign-goal-current">
          {t('goalCurrent', { metric: t(GOAL_METRIC_KEYS[goal.outcome.metric]), target: formatNumber(goal.outcome.target) })}
          {goal.outcome.by ? <> {t('goalCurrentBy', { date: formatDate(goal.outcome.by) })}</> : null}
        </p>
      ) : (
        <InlineState kind="empty" message={t('goalNone')} />
      )}
      <div className="u-flex u-gap-2 u-flex-wrap u-items-end">
        <SelectField label={t('goalMetric')} value={metric} onChange={(e) => setMetric(e.target.value as CampaignGoalMetric)}>
          {CAMPAIGN_GOAL_METRICS.map((m) => <option key={m} value={m}>{t(GOAL_METRIC_KEYS[m])}</option>)}
        </SelectField>
        <TextField label={t('goalTarget')} type="number" min="0" step="any" inputMode="decimal" value={target}
          onChange={(e) => setTarget(e.target.value)} required />
        <TextField label={t('goalBy')} type="date" value={by} onChange={(e) => setBy(e.target.value)} />
      </div>
      {error ? <InlineState kind="failed" message={error} /> : null}
      <div className="u-flex u-gap-2 u-mt-2">
        <Button onClick={save} disabled={busy}>{goal ? t('goalUpdate') : t('goalSet')}</Button>
        {goal ? <Button variant="secondary" onClick={() => void send(null)} disabled={busy}>{t('goalClear')}</Button> : null}
      </div>
    </section>
  );
}
