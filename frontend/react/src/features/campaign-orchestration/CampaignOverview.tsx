/**
 * ADR 1246 D6 — the campaign overview: it reads, it never stores.
 *
 *   - Next step: the step the server names (a waiting decision is cleared on
 *     Review), why it stands there (the step's reason code, through `t()`), and
 *     "Continue in <step>". On Launch it adds how many checks still fail, from
 *     the progress read's detail.
 *   - Decided so far: what the brief, the goal and the plan already settle, from
 *     the one workspace read (`GET …/campaigns/:id/workspace`). Only what is
 *     recorded is listed; a failed read says so.
 *   - Still ahead: the steps after the next one that are not done, each with its
 *     reason.
 *   - Everything in this campaign: the linked work (moved here from Plan, ADR 1246
 *     D1), with its counts and an Open link on every row.
 *
 * A step whose reason the server did not send (an older server) shows its state
 * instead; nothing here is derived from the campaign row.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { formatCurrencyMinor, formatNumber } from '../../i18n/format.js';
import { GOAL_ANCHOR, GOAL_METRIC_KEYS } from './CampaignGoalSection.js';
import { getCampaignWorkspace, type CampaignLinks, type CampaignWorkspace, type LinkSection, type MarketingCampaign } from './campaignStudioClient.js';
import { CAMPAIGN_STEPS, campaignStepPath, type CampaignProgress, type CampaignStep } from './progressClient.js';
import { whyOf } from './stepReason.js';

/** The step "Next" leads to: Review while a decision waits, else the current step. */
export const nextStepOf = (p: CampaignProgress): CampaignStep => (p.next === 'review-waiting' ? 'review' : p.current);

export function NextStepCard({ campaignId, progress }: { campaignId: string; progress: CampaignProgress }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const step = nextStepOf(progress);
  const s = progress.steps.find((x) => x.step === step);
  const preflight = progress.detail.preflight;
  const failing = step === 'launch' && preflight.status === 'ok' ? preflight.value.items.filter((i) => i.blocking && i.status !== 'ok').length : 0;
  const to = `${campaignStepPath(campaignId, step)}${progress.next === 'set-goal' ? `#${GOAL_ANCHOR}` : ''}`;
  return (
    <section className="surface-card u-mb-4" aria-labelledby="overview-next" data-testid="overview-next">
      <h2 id="overview-next" className="u-mt-0 u-fs-16">{t('overviewNextTitle', { step: t(`step_${step}`) })}</h2>
      <p className="u-mt-0">{whyOf(t, s)}</p>
      {failing > 0 ? <p className="muted u-fs-13 u-mt-0">{t('overviewChecksFailing', { count: failing })}</p> : null}
      <Link className="btn" to={to}>{t('overviewContinueIn', { step: t(`step_${step}`) })}</Link>
    </section>
  );
}

export function StillAhead({ campaignId, progress }: { campaignId: string; progress: CampaignProgress }): JSX.Element | null {
  const { t } = useTranslation('campaign-orchestration');
  const from = CAMPAIGN_STEPS.indexOf(nextStepOf(progress));
  const ahead = progress.steps.filter((s) => CAMPAIGN_STEPS.indexOf(s.step) > from && s.state !== 'done');
  if (ahead.length === 0) return null;
  return (
    <section className="surface-card u-mb-4" aria-labelledby="overview-ahead">
      <h2 id="overview-ahead" className="u-mt-0 u-fs-16">{t('overviewAheadTitle')}</h2>
      <ul className="u-list-none u-m-0 u-p-0">
        {ahead.map((s) => (
          <li key={s.step} className="list-row">
            <Link className="list-row-name u-fw-600" to={campaignStepPath(campaignId, s.step)}>{t(`step_${s.step}`)}</Link>
            <span className="muted u-fs-13">{whyOf(t, s)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

type WorkspaceLoad = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; ws: CampaignWorkspace };

export function DecidedSoFar({ campaign }: { campaign: MarketingCampaign }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const [load, setLoad] = useState<WorkspaceLoad>({ kind: 'loading' });
  const read = useCallback(async () => {
    setLoad({ kind: 'loading' });
    try { setLoad({ kind: 'ready', ws: await getCampaignWorkspace(campaign.id) }); } catch { setLoad({ kind: 'failed' }); }
  }, [campaign.id]);
  // Re-read when the campaign row changes (a goal saved on Plan, a status change).
  useEffect(() => { void read(); }, [read, campaign.updatedAt]);

  const rows: Array<{ key: string; label: string; value: string }> = [];
  if (load.kind === 'ready') {
    const { brief, productionPlan } = load.ws;
    const c = load.ws.campaign;
    if (brief?.productName) rows.push({ key: 'product', label: t('decidedProduct'), value: brief.productName });
    if (brief?.messaging?.primaryValueProp) rows.push({ key: 'value', label: t('decidedValueProp'), value: brief.messaging.primaryValueProp });
    const kernel = brief?.kernel && !brief.kernelStale ? brief.kernel : c.kernel;
    if (kernel?.headline) rows.push({ key: 'message', label: t('decidedMessage'), value: kernel.headline });
    if (brief?.personaIds?.length) rows.push({ key: 'audience', label: t('decidedAudience'), value: t('decidedPersonas', { count: brief.personaIds.length }) });
    if (c.channels.length) rows.push({ key: 'channels', label: t('decidedChannels'), value: c.channels.map((ch) => t(`channel_${ch}`, { defaultValue: ch })).join(', ') });
    if (c.goal) rows.push({ key: 'goal', label: t('decidedGoal'), value: t('decidedGoalValue', { target: formatNumber(c.goal.outcome.target), metric: t(GOAL_METRIC_KEYS[c.goal.outcome.metric]) }) });
    if (c.budget?.totalMinor !== undefined) {
      rows.push({ key: 'budget', label: t('decidedBudget'), value: c.budget.currency ? formatCurrencyMinor(c.budget.totalMinor, c.budget.currency) : formatNumber(c.budget.totalMinor) });
    }
    if (c.schedule?.startDate || c.schedule?.endDate) {
      rows.push({ key: 'dates', label: t('decidedDates'), value: t('decidedDatesValue', { start: c.schedule.startDate ?? '—', end: c.schedule.endDate ?? '—' }) });
    }
    if (productionPlan) rows.push({ key: 'plan', label: t('decidedPlan'), value: productionPlan.name ?? t('decidedPlanMade') });
  }
  return (
    <section className="surface-card u-mb-4" aria-labelledby="overview-decided">
      <h2 id="overview-decided" className="u-mt-0 u-fs-16">{t('overviewDecidedTitle')}</h2>
      {load.kind === 'loading' ? <InlineState kind="loading" /> : null}
      {load.kind === 'failed' ? (
        <InlineState kind="failed" message={t('overviewDecidedFailed')} announce={t('overviewDecidedFailed')} announcePolite
          action={<Button variant="link" size="sm" onClick={() => void read()}>{t('retry')}</Button>} />
      ) : null}
      {load.kind === 'ready' && rows.length === 0 ? <p className="muted u-m-0">{t('overviewDecidedNone')}</p> : null}
      {rows.length ? (
        <dl className="u-m-0">
          {rows.map((r) => (
            <div key={r.key} className="list-row">
              <dt className="list-row-name u-fw-600">{r.label}</dt>
              <dd className="u-m-0">{r.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </section>
  );
}

/** ADR 0941 D1/P2 — the records that point up at this campaign, read through
 *  each owner. Each row says linked, off, or failed; never a silent empty. ADR
 *  1246 D1/D6: on the overview ("Everything in this campaign"), with an Open
 *  link on every row. */
export function LinkedWork({ campaignId, links, linksFailed, onRetry }: { campaignId: string; links: CampaignLinks | null; linksFailed: boolean; onRetry: () => void }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  type Row = { key: string; label: string; section: LinkSection<unknown> | undefined; names: () => string[]; open: string };
  const rows: Row[] = links ? [
    // The funnels section arrives with ADR 0948 (the funnel owns the edge); no row until the host sends it.
    ...(links.funnels ? [{ key: 'funnels', label: t('linksFunnels'), section: links.funnels, open: '/funnels', names: () => links.funnels?.status === 'ok' ? links.funnels.items.map((f) => f.state === 'linked' ? (f.name ?? f.funnelId) : t('linkMissingNamed', { id: f.funnelId })) : [] }] : []),
    { key: 'plans', label: t('linksPlans'), section: links.plans, open: campaignStepPath(campaignId, 'plan'), names: () => [] },
    { key: 'emailSends', label: t('linksEmailSends'), section: links.emailSends, open: '/email', names: () => [] },
    { key: 'adDispatches', label: t('linksAdDispatches'), section: links.adDispatches, open: campaignStepPath(campaignId, 'launch'), names: () => [] },
    { key: 'opsAssets', label: t('linksOpsAssets'), section: links.opsAssets, open: '/campaign-ops', names: () => links.opsAssets.status === 'ok' ? links.opsAssets.items.map((a) => a.label) : [] },
    { key: 'runs', label: t('linksRuns'), section: links.runs, open: campaignStepPath(campaignId, 'create'), names: () => [] },
  ] : [];
  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-links-title">
      <h2 id="campaign-links-title" className="u-mt-0 u-fs-16">{t('linksTitle')}</h2>
      {linksFailed ? <InlineState kind="failed" message={t('linksFailed')} action={<Button variant="link" onClick={onRetry}>{t('retry')}</Button>} />
        : !links ? <InlineState kind="loading" />
        : (
          <ul className="u-list-none u-m-0 u-p-0">
            {rows.map((r) => (
              <li key={r.key} className="list-row">
                <span className="list-row-name u-fw-600">{r.label}</span>
                <span className="list-row-name-line u-fs-13">
                  {r.section?.status === 'ok' ? (
                    <>
                      <span className="chip chip--muted">{t('linksCount', { count: r.section.items.length })}</span>
                      {r.names().slice(0, 3).map((n) => <span key={n} className="muted">{n}</span>)}
                      {r.key === 'plans' && links.plans.status === 'ok' ? links.plans.items.slice(0, 3).map((p) => (
                        <Link key={p.canvasId} className="btn-link" to={`/campaign-studio/plans/${encodeURIComponent(p.canvasId)}`}>{t('linksOpenPlan')}</Link>
                      )) : null}
                      <Link className="btn-link" to={r.open} aria-label={t('linksOpenNamed', { name: r.label })}>{t('linksOpen')}</Link>
                    </>
                  ) : r.section?.status === 'unavailable' ? <span className="muted">{t('linksFeatureOff')}</span>
                    : <span className="chip chip--danger">{t('linksSectionFailed')}</span>}
                </span>
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}
