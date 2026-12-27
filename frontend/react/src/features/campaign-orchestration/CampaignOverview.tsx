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
 * Layout (P9): the next step is the full-width lead card; below it the linked
 * work sits beside what is decided and what is ahead (`CampaignDetailPage`).
 *
 * A step whose reason the server did not send (an older server) shows its state
 * instead; nothing here is derived from the campaign row.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { ActivityIcon, ArrowRightIcon, FileTextIcon, FilterIcon, LayoutGridIcon, MailIcon, MegaphoneIcon } from '../../ui/icons/index.js';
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
    <section className="studio-hero" aria-labelledby="overview-next" data-testid="overview-next">
      <div className="studio-hero__text">
        <h2 id="overview-next" className="studio-title">{t('overviewNextTitle', { step: t(`step_${step}`) })}</h2>
        <p>{whyOf(t, s)}</p>
        {failing > 0 ? <p>{t('overviewChecksFailing', { count: failing })}</p> : null}
      </div>
      <Link className="btn" to={to}>{t('overviewContinueIn', { step: t(`step_${step}`) })}<ArrowRightIcon size={16} aria-hidden /></Link>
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
      <h2 id="overview-ahead" className="studio-title">{t('overviewAheadTitle')}</h2>
      <ul className="studio-rows">
        {ahead.map((s) => (
          <li key={s.step} className="studio-row">
            <Link className="studio-row__name" to={campaignStepPath(campaignId, s.step)}>{t(`step_${s.step}`)}</Link>
            <span className="studio-row__detail muted">{whyOf(t, s)}</span>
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

  // Each row links to the step that settles it (the budget is the brief's).
  const toBrief = campaignStepPath(campaign.id, 'brief');
  const toPlan = campaignStepPath(campaign.id, 'plan');
  const rows: Array<{ key: string; label: string; value: string; to: string }> = [];
  if (load.kind === 'ready') {
    const { brief, productionPlan } = load.ws;
    const c = load.ws.campaign;
    if (brief?.productName) rows.push({ key: 'product', label: t('decidedProduct'), value: brief.productName, to: toBrief });
    if (brief?.messaging?.primaryValueProp) rows.push({ key: 'value', label: t('decidedValueProp'), value: brief.messaging.primaryValueProp, to: toBrief });
    const kernel = brief?.kernel && !brief.kernelStale ? brief.kernel : c.kernel;
    if (kernel?.headline) rows.push({ key: 'message', label: t('decidedMessage'), value: kernel.headline, to: toBrief });
    if (brief?.personaIds?.length) rows.push({ key: 'audience', label: t('decidedAudience'), value: t('decidedPersonas', { count: brief.personaIds.length }), to: toBrief });
    if (c.channels.length) rows.push({ key: 'channels', label: t('decidedChannels'), value: c.channels.map((ch) => t(`channel_${ch}`, { defaultValue: ch })).join(', '), to: toBrief });
    if (c.goal) rows.push({ key: 'goal', label: t('decidedGoal'), value: t('decidedGoalValue', { target: formatNumber(c.goal.outcome.target), metric: t(GOAL_METRIC_KEYS[c.goal.outcome.metric]) }), to: `${toPlan}#${GOAL_ANCHOR}` });
    if (c.budget?.totalMinor !== undefined) {
      rows.push({ key: 'budget', label: t('decidedBudget'), value: c.budget.currency ? formatCurrencyMinor(c.budget.totalMinor, c.budget.currency) : formatNumber(c.budget.totalMinor), to: toBrief });
    }
    if (c.schedule?.startDate || c.schedule?.endDate) {
      rows.push({ key: 'dates', label: t('decidedDates'), value: t('decidedDatesValue', { start: c.schedule.startDate ?? '—', end: c.schedule.endDate ?? '—' }), to: toPlan });
    }
    if (productionPlan) rows.push({ key: 'plan', label: t('decidedPlan'), value: productionPlan.name ?? t('decidedPlanMade'), to: toPlan });
  }
  return (
    <section className="surface-card u-mb-4" aria-labelledby="overview-decided">
      <h2 id="overview-decided" className="studio-title">{t('overviewDecidedTitle')}</h2>
      {load.kind === 'loading' ? <InlineState kind="loading" /> : null}
      {load.kind === 'failed' ? (
        <InlineState kind="failed" message={t('overviewDecidedFailed')} announce={t('overviewDecidedFailed')} announcePolite
          action={<Button variant="link" size="sm" onClick={() => void read()}>{t('retry')}</Button>} />
      ) : null}
      {load.kind === 'ready' && rows.length === 0 ? <p className="muted u-m-0">{t('overviewDecidedNone')}</p> : null}
      {rows.length ? (
        <dl className="studio-facts">
          {rows.map((r) => (
            <div key={r.key}>
              <dt>{r.label}</dt>
              <dd>{r.value}</dd>
              <dd><Link to={r.to} aria-label={t('decidedChangeNamed', { name: r.label })}>{t('decidedChange')}</Link></dd>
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
  type Row = { key: string; icon: JSX.Element; label: string; section: LinkSection<unknown> | undefined; names: () => string[]; open: string };
  const rows: Row[] = links ? [
    // The funnels section arrives with ADR 0948 (the funnel owns the edge); no row until the host sends it.
    ...(links.funnels ? [{ key: 'funnels', icon: <FilterIcon size={20} aria-hidden />, label: t('linksFunnels'), section: links.funnels, open: '/funnels', names: () => links.funnels?.status === 'ok' ? links.funnels.items.map((f) => f.state === 'linked' ? (f.name ?? f.funnelId) : t('linkMissingNamed', { id: f.funnelId })) : [] }] : []),
    { key: 'plans', icon: <LayoutGridIcon size={20} aria-hidden />, label: t('linksPlans'), section: links.plans, open: campaignStepPath(campaignId, 'plan'), names: () => [] },
    { key: 'emailSends', icon: <MailIcon size={20} aria-hidden />, label: t('linksEmailSends'), section: links.emailSends, open: '/email', names: () => [] },
    { key: 'adDispatches', icon: <MegaphoneIcon size={20} aria-hidden />, label: t('linksAdDispatches'), section: links.adDispatches, open: campaignStepPath(campaignId, 'launch'), names: () => [] },
    { key: 'opsAssets', icon: <FileTextIcon size={20} aria-hidden />, label: t('linksOpsAssets'), section: links.opsAssets, open: '/campaign-ops', names: () => links.opsAssets.status === 'ok' ? links.opsAssets.items.map((a) => a.label) : [] },
    { key: 'runs', icon: <ActivityIcon size={20} aria-hidden />, label: t('linksRuns'), section: links.runs, open: campaignStepPath(campaignId, 'create'), names: () => [] },
  ] : [];
  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-links-title">
      <h2 id="campaign-links-title" className="studio-title">{t('linksTitle')}</h2>
      {linksFailed ? <InlineState kind="failed" message={t('linksFailed')} action={<Button variant="link" onClick={onRetry}>{t('retry')}</Button>} />
        : !links ? <InlineState kind="loading" />
        : (
          <ul className="studio-rows">
            {rows.map((r) => (
              <li key={r.key} className="studio-row">
                <span className="studio-row__icon">{r.icon}</span>
                <span className="studio-row__name">{r.label}</span>
                <span className="studio-row__detail">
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
