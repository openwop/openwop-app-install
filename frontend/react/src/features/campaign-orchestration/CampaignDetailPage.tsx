/**
 * The campaign detail page (ADR 0941 D5): deep-linkable at
 * `/campaign-studio/campaigns/:campaignId`, the shell the program's per-campaign
 * surfaces (the ADR 0960 cockpit) grow into. It moved here from an in-page view on
 * the campaigns list (ADR 0158 Phase 3), keeping every fact that view showed, and
 * adds the ADR 0941 P1/P2 reads: the linked catalog products (with a picker over
 * the campaign org's commerce catalog), the attention flags, and the links read.
 *
 * Honest states throughout (DESIGN.md §4.6): a failed read is a failure, a
 * feature that is off says so, and neither is ever drawn as "nothing linked".
 *
 * @see docs/adr/0941-campaign-studio-program-and-canonical-campaign.md
 */
import { UnconfirmedAdsList } from './UnconfirmedAdsList.js';
import { DispatchDeliveryChips, useDeliverySection } from './DispatchDelivery.js';
import { lazy, Suspense, useCallback, useEffect, useState, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { Notice } from '../../ui/Notice.js';
import { StateCard } from '../../ui/StateCard.js';
import { InlineState } from '../../ui/InlineState.js';
import { Modal } from '../../ui/Modal.js';
import { SelectField, TextField } from '../../ui/Field.js';
import { RefusalNotice } from '../../ui/Refusal.js';
import { refusalOf, type Refusal } from '../../client/planLimit.js';
import { PageHeader } from '../../ui/PageHeader.js';
import { StepRail, type StepRailState } from '../../ui/StepRail.js';
import { useFeatureVisible } from '../../featureToggles/FeatureAccessContext.js';
import { useOrgSelection } from '../../ui/useOrgSelection.js';
import { formatCurrencyMinor, formatDateTime, formatNumber } from '../../i18n/format.js';
import { AdChangeHistory } from './AdChangeHistory.js';
import { ArrowLeftIcon, MegaphoneIcon, PackageIcon, SparklesIcon } from '../../ui/icons/index.js';
import { getProductsByIds, listProductsPage, type Product } from '../commerce/commerceClient.js';
import { stageComposerDraft } from '../../chat/composerSeed.js';
import { CampaignLedgerSection } from './CampaignLedgerSection.js';
import { CampaignResultsPanel } from './CampaignResultsPanel.js';
import { FollowUpCard } from './CampaignNextMoves.js';
import { DecidedSoFar, LinkedWork, NextStepCard, nextStepOf, StillAhead } from './CampaignOverview.js';
import { CampaignPlansSection } from './CampaignPlansSection.js';
import { StatusChip } from './CampaignStatusChip.js';
import {
  getCampaign, getCampaignLinks, getCampaignWorkspace, updateCampaign, listOrgs, listDispatches,
  FeatureDisabledError, CAMPAIGN_STATUSES, CAMPAIGN_STRATEGIST_AGENT,
  type MarketingCampaign, type CampaignStatus, type AdDispatch, type CampaignLinks, type CampaignProductRef, type WorkspaceBrief,
} from './campaignStudioClient.js';
import { StudioActionBar } from './StudioActionBar.js';
import { BriefStepLinks, CreateBoard, PreflightChecklist } from './CampaignStepPanels.js';
import { LaunchEstimatePanel } from './LaunchEstimatePanel.js';
import { CampaignGoalSection, GOAL_ANCHOR } from './CampaignGoalSection.js';
import { CampaignScheduleSection } from './CampaignScheduleSection.js';
import { CampaignAdTargetSection } from './CampaignAdTargetSection.js';
import { CampaignOwnerSection } from './CampaignOwnerSection.js';
import { CAMPAIGN_STEPS, campaignStepPath, getCampaignProgress, isCampaignStep, listCampaignLabelOptions, type CampaignLabelOptions, type CampaignProgress, type CampaignStep } from './progressClient.js';

const CommandSection = lazy(() => import('./CommandSection.js').then((m) => ({ default: m.CommandSection })));
const CampaignVariantsSection = lazy(() => import('./CampaignVariantsSection.js').then((m) => ({ default: m.CampaignVariantsSection })));
const AutopilotSection = lazy(() => import('../campaign-autopilot/AutopilotSection.js').then((m) => ({ default: m.AutopilotSection })));
// ADR 1154 D8 — "Go live": the launch run's plan and button, on the Launch step.
const GoLiveSection = lazy(() => import('../campaign-autopilot/GoLiveSection.js').then((m) => ({ default: m.GoLiveSection })));
const AutonomyPolicyPanel = lazy(() => import('./autonomy/AutonomyPolicyPanel.js'));
const VetoWindowsSection = lazy(() => import('./autonomy/VetoWindowsSection.js'));
// ADR 1154 P5 — step depth. Each is lazy: a step's panel loads with its step.
const CampaignReviewsSection = lazy(() => import('./CampaignReviewsSection.js').then((m) => ({ default: m.CampaignReviewsSection })));
const ClientRequestsSection = lazy(() => import('./ClientRequestsSection.js').then((m) => ({ default: m.ClientRequestsSection })));
// ADR 1246 D7 — the Brief step edits the brief with the SAME editor as /campaign-brief.
// Mounted only while campaign-brief is visible (a build without it never runs it).
const BriefStepEditor = lazy(() => import('../campaign-brief/BriefStepEditor.js').then((m) => ({ default: m.BriefStepEditor })));
const ReallocationPlansPanel = lazy(() => import('../campaign-intel/ReallocationPlansPanel.js').then((m) => ({ default: m.ReallocationPlansPanel })));
// ADR 1305 D8 — the Plan step shows the campaign's saved budget plan (made on /campaign-intelligence).
const CampaignBudgetPlanPanel = lazy(() => import('../campaign-intel/SavedPredictionsPanel.js').then((m) => ({ default: m.CampaignBudgetPlanPanel })));

type TFn = ReturnType<typeof useTranslation>['t'];

/** How often, and for how long (40 × 3 s = 2 min), the Launch step re-reads progress after a launch starts. */
/** ADR 1246 D7 — where back leads on the guided flow. */
const STUDIO_HOME = '/campaign-studio';
const LAUNCH_WATCH_INTERVAL_MS = 3000;
const LAUNCH_WATCH_MAX_POLLS = 40;

export function CampaignDetailPage(): JSX.Element {
  const { campaignId = '', step } = useParams();
  return <CampaignDetail key={campaignId} campaignId={campaignId} step={isCampaignStep(step) ? step : undefined} />;
}

/** i18n key suffixes for the server's machine codes (keys cannot carry a hyphen cleanly). */
const camel = (code: string): string => code.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

// A new route gets a new state owner. Late responses from the previous
// campaign can only settle its unmounted instance, never the current page.
function CampaignDetail({ campaignId, step }: { campaignId: string; step?: CampaignStep | undefined }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const { t: tc } = useTranslation('common');
  const navigate = useNavigate();
  const featureVisible = useFeatureVisible();
  const [campaign, setCampaign] = useState<MarketingCampaign | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'missing' | 'failed' | 'disabled'>('loading');
  const { orgs, orgsFailed, retry: retryOrgs } = useOrgSelection(listOrgs, state === 'ready');
  const orgName = orgs?.find((org) => org.orgId === campaign?.orgId)?.name;
  const [parentName, setParentName] = useState<string | undefined>(undefined);
  const [links, setLinks] = useState<CampaignLinks | null>(null);
  const [linksFailed, setLinksFailed] = useState(false);
  const [error, setError] = useState<Refusal | null>(null);
  // ADR 1154 D9 (correction 2026-12-22) — this page is ALWAYS the guided flow.
  // The `campaigns` toggle now chooses only the menu layout; it decides where
  // the way back leads (the Studio home, or the campaigns list when each page
  // has its own menu entry).
  const studioOn = featureVisible('campaigns');
  const backTo = studioOn ? STUDIO_HOME : '/campaigns';
  const [progress, setProgress] = useState<CampaignProgress | null>(null);
  const [progressFailed, setProgressFailed] = useState(false);
  const loadProgress = useCallback(async () => {
    setProgressFailed(false);
    try { setProgress(await getCampaignProgress(campaignId)); } catch { setProgress(null); setProgressFailed(true); }
  }, [campaignId]);
  useEffect(() => { void loadProgress(); }, [loadProgress]);
  // GEN-04 / ADR 1347 D4 — what a channel draft can be written for (the retry dialog).
  const [labelOptions, setLabelOptions] = useState<CampaignLabelOptions | 'failed' | null>(null);
  useEffect(() => {
    let live = true;
    listCampaignLabelOptions(campaignId).then((o) => { if (live) setLabelOptions(o); }, () => { if (live) setLabelOptions('failed'); });
    return () => { live = false; };
  }, [campaignId]);
  // ADR 1246 D7 (P5) — the Create step's core-message banner reads the brief
  // through the one workspace read; only on that step.
  const [workspaceBrief, setWorkspaceBrief] = useState<WorkspaceBrief | null | 'failed' | undefined>(undefined);
  useEffect(() => {
    if (step !== 'create') return;
    let live = true;
    getCampaignWorkspace(campaignId).then((w) => { if (live) setWorkspaceBrief(w.brief); }, () => { if (live) setWorkspaceBrief('failed'); });
    return () => { live = false; };
  }, [step, campaignId]);
  // ADR 1154 P6 — the launch run finishes after the click. Re-read progress until
  // the Launch step settles (done, or waiting on a person), so the rail and the
  // status catch up without a reload. Bounded: the run may wait days on approvals.
  const [watchingLaunch, setWatchingLaunch] = useState(false);
  const launchState = progress?.steps.find((s) => s.step === 'launch')?.state;
  const launchSettled = launchState === 'done' || launchState === 'needs-you';
  useEffect(() => {
    if (!watchingLaunch || launchSettled) return undefined;
    let polls = 0;
    const timer = setInterval(() => {
      polls += 1;
      if (polls > LAUNCH_WATCH_MAX_POLLS) { setWatchingLaunch(false); return; }
      void loadProgress();
    }, LAUNCH_WATCH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [watchingLaunch, launchSettled, loadProgress]);
  /** Which sections show: one step's, or the overview's. */
  const on = (where: CampaignStep | 'overview'): boolean => (step ?? 'overview') === where;

  const loadLinks = useCallback(async (id: string) => {
    setLinksFailed(false);
    try { setLinks(await getCampaignLinks(id)); } catch { setLinks(null); setLinksFailed(true); }
  }, []);

  const load = useCallback(async () => {
    setError(null);
    try {
      const c = await getCampaign(campaignId);
      setCampaign(c); setState('ready');
      void loadLinks(c.id);
      if (c.parentCampaignId) void getCampaign(c.parentCampaignId).then((p) => setParentName(p.name)).catch(() => setParentName(undefined));
    } catch (e) {
      if (e instanceof FeatureDisabledError) { setState('disabled'); return; }
      // The route answers a missing campaign and one the caller cannot read with
      // the same 404; this page says "not found" for both and "failed" for the rest.
      setState(e instanceof Error && /not found/i.test(e.message) ? 'missing' : 'failed');
    }
  }, [campaignId, loadLinks]);
  useEffect(() => { void load(); }, [load]);
  // The progress read carries the server's status. When it differs from the row
  // this page holds (a launch run set the campaign active, or another tab changed
  // it), re-read the row, so the header never keeps a stale "Draft" beside a rail
  // that already reads "launched" (local walk, 2026-12-05).
  const progressStatus = progress?.status;
  const heldStatus = campaign?.status;
  useEffect(() => {
    if (!progressStatus || !heldStatus || progressStatus === heldStatus) return;
    let live = true;
    void getCampaign(campaignId).then((c) => { if (live) setCampaign(c); }).catch(() => undefined);
    return () => { live = false; };
  }, [progressStatus, heldStatus, campaignId]);

  // ADR 1246 D7 (P4) — back goes to the Studio home (the old /campaigns list is
  // not part of the flow), shown as a breadcrumb; to the list only when the
  // `campaigns` menu layout is off (ADR 1154 D9 correction).
  const back = (): void => { void navigate(backTo); };
  // CC-HUB-2 — the Strategist used to open on an empty composer, so the person had
  // to say which campaign they meant. Stage a one-shot draft naming it (the CC-UX-2
  // / ADR 0334 5b precedent). It asks for readiness first and never starts the run:
  // the person still sends it, and the agent confirms before it ignites anything.
  const run = (): void => {
    if (campaign) stageComposerDraft(t('strategistRunDraft', { name: campaign.name, campaignId: campaign.id, briefId: campaign.briefId, orgId: campaign.orgId }));
    void navigate(`/?agent=${encodeURIComponent(CAMPAIGN_STRATEGIST_AGENT)}`);
  };

  if (state === 'loading') return <StateCard icon={<MegaphoneIcon size={20} />} title={t('loadingCampaign')} loading />;
  if (state === 'disabled') return <StateCard icon={<MegaphoneIcon size={22} />} title={t('notEnabledTitle')} body={t('notEnabledBody')} />;
  if (state === 'missing' || state === 'failed' || !campaign) {
    return (
      <StateCard announce={state === 'failed'} icon={<MegaphoneIcon size={22} />}
        title={state === 'missing' ? t('campaignNotFoundTitle') : tc('loadFailedTitle')}
        body={state === 'missing' ? t('campaignNotFoundBody') : tc('loadFailedBody')}
        action={<Button variant="secondary" size="sm" onClick={back}><ArrowLeftIcon size={14} /> {t('backToCampaigns')}</Button>} />
    );
  }

  return (
    <div>
      {error ? <RefusalNotice refusal={error} /> : null}
      <CampaignHeader t={t} campaign={campaign} step={step} backTo={backTo} backLabel={studioOn ? t('breadcrumbStudio') : t('backToCampaigns')} onRun={run} onChanged={(c) => setCampaign(c)} onError={setError} />
      <AdPauseNotice t={t} campaign={campaign} onChanged={(c) => setCampaign(c)} onError={setError} />
      {/* R2 CO-SP-8 — facts the payload already carried and the detail threw
          away: objective, org, dates, the (cycle-checked!) parent reference.
          CO-SP-7 — the planned budget, WITH its ISO currency when recorded
          (formatCurrencyMinor derives the currency's own decimals, so JPY-class
          amounts don't misrender 100×); labeled bare when currency is absent. */}
      <StudioTrack t={t} campaignId={campaign.id} step={step} progress={progress} failed={progressFailed} onRetry={() => void loadProgress()} retryLabel={tc('retry')} />
      {on('overview') ? <>
      {orgsFailed ? <InlineState kind="failed" message={t('orgNameFailed')} announce={t('orgNameFailed')} announcePolite
        action={<Button variant="link" size="sm" onClick={retryOrgs}>{tc('retry')}</Button>} /> : null}
      <p className="u-fs-13 muted u-mt-0">
        {orgName ? <span>{t('factOrg', { org: orgName })} · </span> : null}
        {campaign.createdAt ? <span>{t('factCreated', { when: formatDateTime(campaign.createdAt) })}</span> : null}
        {campaign.updatedAt ? <span> · {t('factUpdated', { when: formatDateTime(campaign.updatedAt) })}</span> : null}
        {parentName ? <span> · {t('factParent', { name: parentName })}</span> : null}
        {campaign.budget?.totalMinor !== undefined ? (
          <span> · {campaign.budget.currency
            ? t('plannedBudget', { amount: formatCurrencyMinor(campaign.budget.totalMinor, campaign.budget.currency) })
            : t('plannedBudgetNoCurrency', { amount: formatNumber(campaign.budget.totalMinor) })}</span>
        ) : null}
      </p>
      </> : null}

      {step === 'brief' && progress ? <BriefStepLinks briefId={campaign.briefId} step={progress.steps.find((s) => s.step === 'brief')} next={progress.next} /> : null}
      {step === 'brief' && campaign.briefId && featureVisible('campaign-brief') ? (
        <Suspense fallback={<InlineState kind="loading" message={tc('loading')} />}>
          <BriefStepEditor briefId={campaign.briefId} onChanged={() => void loadProgress()} />
        </Suspense>
      ) : null}
      {/* ADR 1154 correction (2026-12-04) — "Approve the message" led here and
          the step had no approve control: the kernel's approval lived only in
          the inbox and the chat. While the step needs a decision, the same
          review cards the Review step draws are shown here too. */}
      {step === 'brief' && progress?.steps.find((s) => s.step === 'brief')?.state === 'needs-you' ? (
        <Suspense fallback={<InlineState kind="loading" message={tc('loading')} />}>
          <CampaignReviewsSection campaignId={campaign.id} onDecided={() => void loadProgress()} />
        </Suspense>
      ) : null}

      {!on('brief') ? null : campaign.kernel ? (
        <section className="surface-card u-mb-4">
          <div className="u-flex u-items-center u-gap-2 u-mb-2"><SparklesIcon size={16} aria-hidden /> <h2 className="u-m-0 u-fs-16">{t('kernelTitle')}</h2></div>
          <p className="u-fw-600 u-mb-1">{campaign.kernel.headline}</p>
          <p className="muted u-mt-0">{campaign.kernel.supportingStatement}</p>
          {campaign.kernel.proofPoints.length ? <ul>{campaign.kernel.proofPoints.map((p, i) => <li key={i}>{p}</li>)}</ul> : null}
          <p className="u-fs-13"><strong>{t('kernelCta')}:</strong> {campaign.kernel.primaryCta} · <strong>{t('kernelTone')}:</strong> {campaign.kernel.tone}</p>
        </section>
      ) : (
        <Notice variant="info">{t('noKernel')} <Button variant="link" onClick={run}>{t('runWithStrategist')}</Button></Notice>
      )}

      {step === 'create' && progress ? (
        <CreateBoard progress={progress} reviewPath={campaignStepPath(campaign.id, 'review')} campaignId={campaign.id} orgId={campaign.orgId} onRetried={() => void loadProgress()} {...(labelOptions ? { labelOptions } : {})}
          {...(workspaceBrief !== undefined ? { brief: workspaceBrief } : {})} briefPath={campaignStepPath(campaign.id, 'brief')} />
      ) : on('create') ? (
      <section className="surface-card u-mb-4">
        <h2 className="u-mt-0 u-fs-16">{t('channelsTitle')}</h2>
        {campaign.channels.length === 0 ? <p className="muted">{t('noChannels')}</p> : (
          <div className="list-row-name-line">{campaign.channels.map((c) => <span key={c} className="chip chip--muted">{t(`channel_${c}`, { defaultValue: c })}</span>)}</div>
        )}
      </section>
      ) : null}

      {on('overview') ? <AttentionNotice t={t} campaign={campaign} onChanged={(c) => setCampaign(c)} onError={setError} /> : null}

      {/* ADR 1246 D6 — the overview reads, never stores: what to do next and why,
          what is decided, what is still ahead, everything linked, and recent
          activity. The first three need the progress read. */}
      {!step ? (
        <div className="studio-overview">
          {progress ? <NextStepCard campaignId={campaign.id} progress={progress} /> : null}
          <div className="studio-columns">
            <LinkedWork campaignId={campaign.id} links={links} linksFailed={linksFailed} onRetry={() => void loadLinks(campaign.id)} />
            <div>
              <DecidedSoFar campaign={campaign} />
              {progress ? <StillAhead campaignId={campaign.id} progress={progress} /> : null}
              {featureVisible('team-intent-ledger') ? <CampaignLedgerSection campaignId={campaign.id} /> : null}
            </div>
          </div>
        </div>
      ) : null}

      {on('plan') ? <CampaignGoalSection campaign={campaign} onSaved={(c) => { setCampaign(c); void loadProgress(); }} /> : null}

      {on('plan') ? <CampaignScheduleSection campaign={campaign} onSaved={(c) => setCampaign(c)} /> : null}

      {on('plan') && campaign.channels.includes('ad_variants') ? <CampaignAdTargetSection campaign={campaign} onSaved={(c) => { setCampaign(c); void loadProgress(); }} /> : null}

      {on('plan') ? <CampaignOwnerSection campaign={campaign} onSaved={(c) => setCampaign(c)} /> : null}

      {on('plan') ? <ProductsSection t={t} campaign={campaign} links={links} linksFailed={linksFailed}
        onSaved={(c) => { setCampaign(c); void loadLinks(c.id); }} onRetry={() => void loadLinks(campaign.id)} /> : null}

      {/* The ADR 0570 follow-up (ADR 1246 P3) — the campaign's plans: Open, Unlink, "Link a plan". */}
      {on('plan') ? <CampaignPlansSection campaign={campaign} links={links} linksFailed={linksFailed}
        onChanged={() => void loadLinks(campaign.id)} onRetry={() => void loadLinks(campaign.id)} /> : null}

      {on('plan') && featureVisible('campaign-intel') ? (
        <Suspense fallback={null}><CampaignBudgetPlanPanel orgId={campaign.orgId} campaignId={campaign.id} /></Suspense>
      ) : null}

      {on('review') ? (
      <Suspense fallback={<InlineState kind="loading" message={tc('loading')} />}>
        {step === 'review' ? <CampaignReviewsSection campaignId={campaign.id} onDecided={() => void loadProgress()}
          threads={featureVisible('comments') ? { orgId: campaign.orgId, channels: campaign.channels } : undefined} /> : null}
        {/* ADR 1154 P6 — client requests of this campaign that wait on the agency. */}
        {step === 'review' ? <ClientRequestsSection attention={progress?.attention} /> : null}
        <VetoWindowsSection campaignId={campaign.id} />
        <AutonomyPolicyPanel scope={{ kind: 'campaign', campaignId: campaign.id }} />
      </Suspense>
      ) : null}

      {/* ADR 1246 D5 (user decision 2026-12-17) — the guided Launch step is ONE
          checklist and ONE launch button: the checklist (built-in items + the
          advisory checks, failing first, each with its step and a fix link) and
          Go Live. Autopilot (draft everything AND launch) is an alternative path,
          not a step of this one, so it leaves the guided Launch step. ADR 1154 D9
          (correction 2026-12-22): the page is always guided now, so Autopilot
          lives on the campaign overview. */}
      {step === 'launch' && progress ? <PreflightChecklist progress={progress} campaignId={campaign.id} /> : null}
      {step === 'launch' && progress ? <LaunchEstimatePanel progress={progress} /> : null}
      {on('overview') && featureVisible('campaign-autopilot') ? <Suspense fallback={null}><AutopilotSection key={campaign.id} campaignId={campaign.id} /></Suspense> : null}
      {on('launch') && featureVisible('campaign-autopilot') ? <Suspense fallback={null}><GoLiveSection key={campaign.id} campaignId={campaign.id} onStarted={() => { void loadProgress(); setWatchingLaunch(true); }} /></Suspense> : null}
      {on('create') ? <Suspense fallback={null}><CommandSection key={campaign.id} campaignId={campaign.id} /></Suspense> : null}
      {on('create') && featureVisible('campaign-orchestration.variant-factory') ? <Suspense fallback={null}><CampaignVariantsSection key={campaign.id} campaignId={campaign.id} /></Suspense> : null}
      {step === 'measure' ? <CampaignResultsPanel campaign={campaign} intelVisible={featureVisible('campaign-intel')} /> : null}
      {/* ADR 1246 D8 / P7 — "When this campaign ends": a follow-up from what worked here. */}
      {step === 'measure' && featureVisible('campaign-brief') ? <FollowUpCard campaign={campaign} /> : null}
      {step === 'measure' && featureVisible('campaign-intel') ? (
        <Suspense fallback={null}><ReallocationPlansPanel orgId={campaign.orgId} campaignId={campaign.id} /></Suspense>
      ) : null}
      {/* ADR 1246 D6 — recent activity on Measure too (the overview draws its own, above). */}
      {on('measure') && featureVisible('team-intent-ledger') ? <CampaignLedgerSection campaignId={campaign.id} /> : null}

      {on('launch') ? <LaunchState t={t} campaign={campaign} creativeBriefsOn={featureVisible('creative-briefs')} /> : null}

      <StudioNextBar t={t} campaignId={campaign.id} step={step} progress={progress} />
    </div>
  );
}

/**
 * ADR 1154 D9 — the step track, from the server's progress read. A failed read is
 * a failure with a retry; the track is never drawn from a guess, and an `unknown`
 * step says unknown.
 */
function StudioTrack({ t, campaignId, step, progress, failed, onRetry, retryLabel }: {
  t: TFn; campaignId: string; step?: CampaignStep | undefined; progress: CampaignProgress | null; failed: boolean; onRetry: () => void; retryLabel: string;
}): JSX.Element {
  if (failed) {
    return <InlineState kind="failed" message={t('progressFailed')} announce={t('progressFailed')}
      action={<Button variant="link" size="sm" onClick={onRetry}>{retryLabel}</Button>} />;
  }
  if (!progress) return <InlineState kind="loading" message={t('progressLoading')} />;
  const stateOf = new Map(progress.steps.map((s) => [s.step, s] as const));
  const items = CAMPAIGN_STEPS.map((id) => {
    const state: StepRailState = stateOf.get(id)?.state ?? 'unknown';
    return { id, label: t(`step_${id}`), to: campaignStepPath(campaignId, id), state, stateLabel: t(`stepState_${camel(state)}`) };
  });
  return <StepRail label={t('stepsLabel')} items={items} {...(step ? { currentId: step } : {})} />;
}

/**
 * ADR 1246 P9 — the bar that closes every guided page: the server's one "next"
 * action, and on a step the steps either side of it and the overview. Without a
 * progress read it names no next action; the ways out stay.
 */
function StudioNextBar({ t, campaignId, step, progress }: { t: TFn; campaignId: string; step?: CampaignStep | undefined; progress: CampaignProgress | null }): JSX.Element | null {
  if (!step && !progress) return null;
  const at = step ? CAMPAIGN_STEPS.indexOf(step) : -1;
  const before = step ? CAMPAIGN_STEPS[at - 1] : undefined;
  const after = step ? CAMPAIGN_STEPS[at + 1] : undefined;
  const waiting = progress?.steps.find((s) => s.step === 'review')?.waiting ?? 0;
  const hint = progress ? (
    <>
      <strong>{t('nextLabel')}</strong>{' '}
      <Link to={`${campaignStepPath(campaignId, nextStepOf(progress))}${progress.next === 'set-goal' ? `#${GOAL_ANCHOR}` : ''}`}>{t(`next_${camel(progress.next)}`)}</Link>
      {waiting > 0 ? <span className="muted"> · {t('reviewWaiting', { count: waiting })}</span> : null}
    </>
  ) : null;
  return (
    <StudioActionBar label={t('actionBarLabel')} hint={hint}>
      {step ? (
        <>
          {before ? <Link className="btn-ghost" to={campaignStepPath(campaignId, before)}>{t('stepBackTo', { step: t(`step_${before}`) })}</Link> : null}
          <Link className="btn-ghost" to={campaignStepPath(campaignId)}>{t('overviewLink')}</Link>
          {after ? <Link className="btn-accent" to={campaignStepPath(campaignId, after)}>{t('stepGoTo', { step: t(`step_${after}`) })}</Link> : null}
        </>
      ) : null}
    </StudioActionBar>
  );
}

/** The page header. On a step the title is the step and the campaign is named
 *  under it and in the breadcrumb; otherwise the title is the campaign. */
function CampaignHeader({ t, campaign, step, backTo, backLabel, onRun, onChanged, onError }: { t: TFn; campaign: MarketingCampaign; step?: CampaignStep | undefined; backTo: string; backLabel: string; onRun: () => void; onChanged: (c: MarketingCampaign) => void; onError: (m: Refusal) => void }): JSX.Element {
  const [statusBusy, setStatusBusy] = useState(false);
  const setStatus = async (status: CampaignStatus): Promise<void> => {
    if (statusBusy) return;
    setStatusBusy(true);
    try { onChanged(await updateCampaign(campaign.id, { status })); }
    catch (e) { onError(refusalOf(e, e instanceof Error ? e.message : t('actionFailed'))); }
    finally { setStatusBusy(false); }
  };
  const breadcrumb = (
    <nav aria-label={t('breadcrumbLabel')} data-testid="campaign-breadcrumb">
      <Link to={backTo}>{backLabel}</Link> <span aria-hidden="true">/</span>{' '}
      {step ? (
        <><Link to={campaignStepPath(campaign.id)}>{campaign.name}</Link> <span aria-hidden="true">/</span> <span aria-current="page">{t(`step_${step}`)}</span></>
      ) : <span aria-current="page">{campaign.name}</span>}
    </nav>
  );
  const actions = (
    <>
      <StatusChip status={campaign.status} t={t} />
      <SelectField label={t('statusLabel')} disabled={statusBusy} value={campaign.status} onChange={(e) => void setStatus(e.target.value as CampaignStatus)} className="u-mb-0">
        {CAMPAIGN_STATUSES.map((s) => <option key={s} value={s}>{t(`status_${s}`)}</option>)}
      </SelectField>
      <Button variant="accent" onClick={onRun}><SparklesIcon size={16} aria-hidden /> {t('runWithStrategist')}</Button>
    </>
  );
  return <PageHeader breadcrumb={breadcrumb} title={step ? t(`step_${step}`) : campaign.name} lede={step ? campaign.name : campaign.objective} actions={actions} />;
}

/** A paused or archived campaign: which of its ads may still be running, with a
 *  retry, and what resuming does and does not do. Never says an ad is paused that
 *  the server did not confirm. Retrying sets the same status again. */
function AdPauseNotice({ t, campaign, onChanged, onError }: { t: TFn; campaign: MarketingCampaign; onChanged: (c: MarketingCampaign) => void; onError: (m: string) => void }): JSX.Element | null {
  const [busy, setBusy] = useState(false);
  const { status, adPause } = campaign;
  // Only Active resumes a stopped campaign, so one moved on to another status still shows this.
  if (status !== 'paused' && status !== 'archived' && (status === 'active' || !campaign.stoppedFrom)) return null;
  const retry = async (): Promise<void> => {
    setBusy(true);
    try { onChanged(await updateCampaign(campaign.id, { status })); }
    catch (e) { onError(e instanceof Error ? e.message : t('actionFailed')); }
    finally { setBusy(false); }
  };
  const left = adPause?.unconfirmed ?? [];
  const open = !adPause || left.length > 0;
  return (
    <Notice variant={open ? 'warning' : 'info'}>
      {!adPause ? <p className="u-m-0 u-fw-600">{t('adPauseUnknown')}</p> : null}
      {left.length > 0 ? (
        <>
          <p className="u-m-0 u-fw-600">{t('adPauseTitle', { count: left.length })}</p>
          <UnconfirmedAdsList ads={left} />
        </>
      ) : null}
      <p className={open ? 'u-mt-1 u-mb-2' : 'u-m-0'}>{t(status === 'paused' ? 'adPauseResumeNote' : status === 'archived' ? 'adPauseArchivedNote' : 'adPauseStillStoppedNote')}</p>
      {open ? <Button variant="secondary" size="sm" disabled={busy} onClick={() => void retry()}>{busy ? t('adPauseRetrying') : t('adPauseRetry')}</Button> : null}
    </Notice>
  );
}

/** ADR 0941 D3 — the flags the system raised (a linked product was deleted). */
function AttentionNotice({ t, campaign, onChanged, onError }: { t: TFn; campaign: MarketingCampaign; onChanged: (c: MarketingCampaign) => void; onError: (m: string) => void }): JSX.Element | null {
  const [busy, setBusy] = useState(false);
  const flags = campaign.attention ?? [];
  if (flags.length === 0) return null;
  const dismiss = async (): Promise<void> => {
    setBusy(true);
    try { onChanged(await updateCampaign(campaign.id, { attention: [] })); }
    catch (e) { onError(e instanceof Error ? e.message : t('actionFailed')); }
    finally { setBusy(false); }
  };
  return (
    <Notice variant="warning">
      <p className="u-m-0 u-fw-600">{t('attentionTitle', { count: flags.length })}</p>
      <ul className="u-mt-1 u-mb-2">
        {flags.map((f) => f.reason === 'product_deleted'
          ? <li key={`${f.reason}:${f.productId}`}>{t('attention_product_deleted', { productId: f.productId, when: formatDateTime(f.at) })}</li>
          // ADR 0571 D6 — the platform rejected or limited one of the campaign's ads.
          : <li key={`${f.reason}:${f.platform}:${f.platformCampaignId}:${f.platformAdId ?? ''}`}>{t(`attention_ad_${f.state}`, { platform: t(`platform_${f.platform}`, { defaultValue: f.platform }), id: f.platformAdId ?? f.platformCampaignId, when: formatDateTime(f.at) })}</li>)}
      </ul>
      <Button variant="secondary" size="sm" disabled={busy} onClick={() => void dismiss()}>{t('attentionDismiss')}</Button>
    </Notice>
  );
}

/** ADR 0941 D3 — the catalog products this campaign sells, with a picker over
 *  the campaign org's commerce catalog. The server re-checks every ref. */
function ProductsSection({ t, campaign, links, linksFailed, onSaved, onRetry }: { t: TFn; campaign: MarketingCampaign; links: CampaignLinks | null; linksFailed: boolean; onSaved: (c: MarketingCampaign) => void; onRetry: () => void }): JSX.Element {
  const [pickerOpen, setPickerOpen] = useState(false);
  const section = links?.products;
  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-products-title">
      <div className="u-flex u-items-center u-gap-2 u-mb-2">
        <PackageIcon size={16} aria-hidden />
        <h2 id="campaign-products-title" className="u-m-0 u-flex-1 u-fs-16">{t('productsTitle')}</h2>
        {section?.status !== 'unavailable' ? <Button variant="secondary" size="sm" onClick={() => setPickerOpen(true)}>{t('productsEdit')}</Button> : null}
      </div>
      {linksFailed || section?.status === 'failed' ? (
        <InlineState kind="failed" message={t('productsFailed')} action={<Button variant="link" onClick={onRetry}>{t('retry')}</Button>} />
      ) : !section ? (
        <InlineState kind="loading" />
      ) : section.status === 'unavailable' ? (
        <p className="muted u-m-0">{t('productsCommerceOff')}</p>
      ) : section.items.length === 0 ? (
        <InlineState kind="empty" message={t('productsEmpty')} />
      ) : (
        <ul className="u-list-none u-m-0 u-p-0">
          {section.items.map((p) => (
            <li key={p.productId} className="list-row">
              <span className="list-row-name u-fw-600">{p.state === 'linked' ? p.name : p.productId}</span>
              <span className="list-row-name-line">
                <span className={`chip ${p.role === 'primary' ? 'chip--accent' : 'chip--muted'}`}>{t(`productRole_${p.role}`)}</span>
                {p.state === 'missing' ? <span className="chip chip--warning">{t('linkMissing')}</span> : null}
              </span>
            </li>
          ))}
        </ul>
      )}
      {pickerOpen ? <ProductPicker t={t} campaign={campaign} onClose={() => setPickerOpen(false)} onSaved={(c) => { setPickerOpen(false); onSaved(c); }} /> : null}
    </section>
  );
}

type RoleChoice = '' | CampaignProductRef['role'];

function ProductPicker({ t, campaign, onClose, onSaved }: { t: TFn; campaign: MarketingCampaign; onClose: () => void; onSaved: (c: MarketingCampaign) => void }): JSX.Element {
  const [found, setFound] = useState<Product[] | null>(null);
  const [linked, setLinked] = useState<Product[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  // The search a page belongs to: a newer search retires an older page's answer.
  const searchSeq = useRef(0);
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [choice, setChoice] = useState<Record<string, RoleChoice>>(() =>
    Object.fromEntries((campaign.productRefs ?? []).map((r) => [r.productId, r.role])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { const timer = setTimeout(() => setDebounced(query.trim()), 250); return () => clearTimeout(timer); }, [query]);
  // The products already linked lead the list, whatever the search (ADR 1110 P2: they
  // are read by id, not found by scanning the catalog).
  useEffect(() => {
    let live = true;
    const ids = (campaign.productRefs ?? []).map((r) => r.productId);
    void getProductsByIds(campaign.orgId, ids).then((p) => { if (live) setLinked(p); }).catch(() => { /* still listed by search */ });
    return () => { live = false; };
  }, [campaign.orgId, campaign.productRefs]);
  // The catalog of the CAMPAIGN's org, a page at a time: a product of another client
  // cannot be linked, and a large catalog is searched, never loaded whole.
  useEffect(() => {
    let live = true;
    searchSeq.current += 1;
    setFound(null); setLoadError(null);
    void listProductsPage(campaign.orgId, { ...(debounced ? { q: debounced } : {}), limit: 20 })
      .then((page) => { if (live) { setFound(page.products); setNextCursor(page.nextCursor); } })
      .catch(() => { if (live) { setFound([]); setNextCursor(undefined); setLoadError(t('productsCatalogFailed')); } });
    return () => { live = false; };
  }, [campaign.orgId, debounced, t]);
  const more = (): void => {
    if (!nextCursor || loadingMore) return;
    const mine = searchSeq.current;
    setLoadingMore(true);
    void listProductsPage(campaign.orgId, { ...(debounced ? { q: debounced } : {}), limit: 20, cursor: nextCursor })
      .then((page) => {
        if (mine !== searchSeq.current) return; // a newer search replaced this one
        setFound((cur) => [...(cur ?? []), ...page.products.filter((p) => !(cur ?? []).some((c) => c.productId === p.productId))]);
        setNextCursor(page.nextCursor);
      })
      .catch(() => { if (mine === searchSeq.current) setLoadError(t('productsCatalogFailed')); })
      .finally(() => setLoadingMore(false));
  };
  const products = found === null ? null : [...linked, ...found.filter((p) => !linked.some((l) => l.productId === p.productId))];
  const refs: CampaignProductRef[] = Object.entries(choice)
    .filter((e): e is [string, CampaignProductRef['role']] => e[1] === 'primary' || e[1] === 'secondary')
    .map(([productId, role]) => ({ productId, role }));
  const primaries = refs.filter((r) => r.role === 'primary').length;
  const save = async (): Promise<void> => {
    if (primaries > 1) { setError(t('productsOnePrimary')); return; }
    setBusy(true); setError(null);
    try { onSaved(await updateCampaign(campaign.id, { productRefs: refs })); }
    catch (e) { setError(e instanceof Error ? e.message : t('actionFailed')); setBusy(false); }
  };
  return (
    <Modal label={t('productsPickerTitle')} onClose={() => { if (!busy) onClose(); }} showClose error={error ?? loadError}>
      <h2 className="u-mt-0">{t('productsPickerTitle')}</h2>
      <p className="muted">{t('productsPickerHint')}</p>
      <form onSubmit={(e) => { e.preventDefault(); if (!busy) void save(); }}>
        <TextField type="search" label={t('productsSearchLabel')} value={query} onChange={(e) => setQuery(e.target.value)}
          placeholder={t('productsSearchPlaceholder')} />
        {products === null ? <InlineState kind="loading" />
          : products.length === 0 && !loadError ? <InlineState kind="empty" message={debounced ? t('productsSearchEmpty') : t('productsCatalogEmpty')} />
          : (
            <ul className="u-list-none u-m-0 u-p-0">
              {products.map((p) => (
                <li key={p.productId} className="list-row">
                  <span className="list-row-name">{p.name}{linked.some((l) => l.productId === p.productId) ? <> <span className="chip">{t('productsLinkedChip')}</span></> : null}</span>
                  <SelectField label={t('productsRoleFor', { name: p.name })} value={choice[p.productId] ?? ''} className="u-mb-0"
                    onChange={(e) => setChoice((cur) => ({ ...cur, [p.productId]: e.target.value as RoleChoice }))}>
                    <option value="">{t('productRole_none')}</option>
                    <option value="primary">{t('productRole_primary')}</option>
                    <option value="secondary">{t('productRole_secondary')}</option>
                  </SelectField>
                </li>
              ))}
            </ul>
          )}
        {nextCursor ? <Button variant="secondary" size="sm" disabled={loadingMore} onClick={more}>{t('productsLoadMore')}</Button> : null}
        {primaries > 1 ? <p className="u-fs-13" role="alert">{t('productsOnePrimary')}</p> : null}
        <div className="action-bar u-flex u-gap-2 u-justify-end">
          <Button variant="secondary" size="sm" disabled={busy} onClick={onClose}>{t('common:cancel')}</Button>
          <Button type="submit" variant="primary" size="sm" disabled={busy || products === null || primaries > 1}>{t('productsSave')}</Button>
        </div>
      </form>
    </Modal>
  );
}

/** Launch state (campaign gap plan §5B B5): where each enabled channel's output
 *  lands (drafts in the owning surface — this posture is deliberate, a human
 *  publishes there) + the REAL ads dispatch ledger (PAUSED platform campaigns). */
function LaunchState({ t, campaign, creativeBriefsOn }: { t: TFn; campaign: MarketingCampaign; creativeBriefsOn: boolean }): JSX.Element {
  const [dispatches, setDispatches] = useState<AdDispatch[] | null>(null);
  // ADR 0571 D5 — the platform's delivery state for the ledger rows (own read).
  const delivery = useDeliverySection(campaign.id, (dispatches?.length ?? 0) > 0);
  // R2 CO-SP-1 (Blocker) — a failed ledger read used to render "No live ad
  // dispatches yet", making real paused platform campaigns WITH BUDGETS
  // invisible while the empty copy asserted the false thing. A failure is a
  // failure; the round-1 comment at the top of this file names this exact
  // pattern for the campaigns list.
  const [dispatchesFailed, setDispatchesFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setDispatchesFailed(false);
    void listDispatches(campaign.id).then((d) => { if (live) setDispatches(d); }).catch(() => { if (live) { setDispatches(null); setDispatchesFailed(true); } });
    return () => { live = false; };
  }, [campaign.id]);

  const TARGETS: Record<string, { to: string; label: string } | undefined> = {
    landing_page: { to: '/cms', label: t('openCms') },
    email_sequence: { to: '/email', label: t('openEmail') },
    // ADR 1154 P4 — an approved creative_briefs draft becomes managed briefs on the
    // Creative Briefs page (ADR 1020 D14), not a document. With that feature off
    // there is no page to open, so the row carries no link.
    creative_briefs: creativeBriefsOn ? { to: '/creative-briefs', label: t('openCreativeBriefs') } : undefined,
    social_posts: { to: '/documents', label: t('openDocuments') },
    // ADR 1347 D9 — the approved texts are SMS templates on the Email page.
    sms: { to: '/email', label: t('openEmail') },
  };

  return (
    <section className="surface-card u-mb-4">
      <div className="u-flex u-items-center u-gap-2 u-mb-1">
        <h2 className="u-m-0 u-flex-1 u-fs-16">{t('launchTitle')}</h2>
        {campaign.version !== undefined ? <span className="chip chip--muted">{t('revisionLabel', { version: campaign.version })}</span> : null}
      </div>
      <p className="muted u-mt-0 u-fs-13">{t('launchHint')}</p>
      <ul className="u-list-none u-m-0 u-p-0">
        {campaign.channels.map((c) => {
          const target = TARGETS[c];
          return (
            <li key={c} className="list-row">
              <span className="list-row-name u-fw-600">{t(`channel_${c}`, { defaultValue: c })}</span>
              {c === 'ad_variants' ? (
                dispatchesFailed ? <Notice variant="error" announce={t('dispatchesFailed')}>{t('dispatchesFailed')}</Notice>
                : dispatches === null ? <span className="muted u-fs-13">{t('loadingDispatches')}</span>
                : dispatches.length === 0 ? <span className="muted u-fs-13">{t('noDispatches')}</span>
                : (
                  <ul className="u-list-none u-m-0 u-p-0" aria-label={t('dispatchListLabel')}>
                    {/* ADR 0571 — what this app asked for and what the platform
                        last said are two facts; say which is which once. */}
                    <li className="u-fs-13 muted u-py-1">{t('ledgerStatusHint')}</li>
                    {dispatches.map((d) => (
                      // ORCH-G2 — the ledger row carries the platform-side name,
                      // the DAILY BUDGET, the ad account and when it was
                      // dispatched. All four were dropped, leaving an opaque
                      // platform id as the only fact about a real, live (paused)
                      // ad campaign. The budget is money and the account is where
                      // to go act on it.
                      <li key={`${d.platform}:${d.platformCampaignId}`} className="u-py-1">
                        <span className="list-row-name-line">
                          <span className="chip chip--muted">{t(`platform_${d.platform}`, { defaultValue: d.platform })}</span>
                          <DispatchDeliveryChips dispatch={d} delivery={delivery} />
                          {d.campaignName ? <span className="u-fs-13 u-fw-600">{d.campaignName}</span> : null}
                        </span>
                        <span className="list-row-name-line u-fs-13 muted">
                          {/* No currency rides the dispatch ledger, so the amount
                              renders as RAW MINOR UNITS and says so — a `/100`
                              here assumed 2-decimal currencies, so a JPY-class
                              account's budget showed 100× low under a label
                              vouching for the account's currency (review R2). */}
                          {d.dailyBudgetMinor !== undefined
                            ? <span>{t('dispatchDailyBudget', { amount: formatNumber(d.dailyBudgetMinor) })}</span>
                            : null}
                          <span>{t('dispatchCreated', { when: formatDateTime(d.createdAt) })}</span>
                          {d.adAccountId ? <span>{t('dispatchAccount', { account: d.adAccountId })}</span> : null}
                          {/* R2 CO-SP-8 — the ad-set and ad ids are the other
                              two-thirds of the platform address an operator
                              needs to act on this object. */}
                          <code>{d.platformCampaignId}</code>
                          {d.platformAdSetId ? <code>{d.platformAdSetId}</code> : null}
                          {d.platformAdId ? <code>{d.platformAdId}</code> : null}
                        </span>
                      </li>
                    ))}
                    <li><AdChangeHistory campaignId={campaign.id} /></li>
                  </ul>
                )
              ) : target ? (
                <span className="list-row-name-line">
                  <span className="chip chip--muted">{t('draftTarget')}</span>
                  <Link className="btn-link u-fs-13" to={target.to}>{target.label}</Link>
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
