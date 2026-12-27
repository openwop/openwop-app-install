/**
 * ADR 1246 D8 / P7 — the Measure step's next moves beside the results: the
 * suggested experiment and "Start a follow-up campaign".
 *
 * - The experiment card reads the results read's `experiment` section (the
 *   experiments engine × the campaign's funnels). It suggests only what the
 *   records show: the first page of the campaign's published funnel. Setting it
 *   up opens the Experiments page's own create form, prefilled; an experiment
 *   already set up is shown instead of a second suggestion. A section that is
 *   `unavailable` (Experiments or Funnels off) draws nothing; a `failed` one is
 *   named by the results panel's failure notice, never drawn as "nothing to test".
 * - The follow-up card copies the brief (audience, messaging and approved
 *   message) into a new draft campaign linked under this one, then opens its
 *   Brief step. Nothing is generated or spent. A refusal says why.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { planLimitOf, type Refusal } from '../../client/planLimit.js';
import { Button } from '../../ui/Button.js';
import { RefusalNotice } from '../../ui/Refusal.js';
import { FlaskIcon } from '../../ui/icons/index.js';
import { FollowUpError, startFollowUp, type MarketingCampaign } from './campaignStudioClient.js';
import type { ExperimentSuggestion, ExperimentTarget, ResultsSection } from './resultsClient.js';

type TFn = ReturnType<typeof useTranslation>['t'];

const stepLabel = (t: TFn, target: ExperimentTarget): string =>
  target.stepName || t(`experimentStepKind_${target.stepKind}`, { defaultValue: target.stepKind });

/** The engine's create form, prefilled with this step (ExperimentsPage reads `kind` and `target`). */
export function experimentSetupHref(orgId: string, target: ExperimentTarget): string {
  return `/experiments?org=${encodeURIComponent(orgId)}&kind=funnel.step&target=${encodeURIComponent(target.ref)}`;
}

export function ExperimentSuggestionCard({ campaign, section }: { campaign: MarketingCampaign; section: ResultsSection<ExperimentSuggestion> | undefined }): JSX.Element | null {
  const { t } = useTranslation('campaign-orchestration');
  const navigate = useNavigate();
  if (!section || section.status !== 'ok') return null;
  const s = section.data;
  return (
    <article className="surface-card u-mt-3" aria-labelledby="campaign-experiment-title" data-testid="campaign-experiment">
      <div className="u-flex u-items-center u-gap-2 muted u-fs-13"><FlaskIcon size={14} aria-hidden /> {t('experimentEyebrow')}</div>
      {s.state === 'suggest' ? (
        <>
          <h3 id="campaign-experiment-title" className="u-fs-16 u-mt-1 u-mb-1">{t('experimentSuggestTitle')}</h3>
          <p className="u-m-0 u-mb-2">{t('experimentSuggestBody', { step: stepLabel(t, s.target), funnel: s.target.funnelName })}</p>
          <Button variant="secondary" size="sm" onClick={() => navigate(experimentSetupHref(campaign.orgId, s.target))}>{t('experimentSetUp')}</Button>
        </>
      ) : s.state === 'active' ? (
        <>
          <h3 id="campaign-experiment-title" className="u-fs-16 u-mt-1 u-mb-1">{t('experimentActiveTitle')}</h3>
          <p className="u-m-0 u-mb-2">
            {s.experiment
              ? t('experimentActiveBody', { name: s.experiment.name, status: t(`experimentStatus_${s.experiment.status}`, { defaultValue: s.experiment.status }) })
              : t('experimentActiveLegacy', { step: s.target ? stepLabel(t, s.target) : t('experimentStepUnknown') })}
          </p>
          {s.experiment ? (
            <Button variant="secondary" size="sm" onClick={() => navigate(`/experiments/${encodeURIComponent(s.experiment!.experimentId)}?org=${encodeURIComponent(campaign.orgId)}`)}>{t('experimentOpen')}</Button>
          ) : s.target ? (
            <Button variant="secondary" size="sm" onClick={() => navigate(`/funnels/${encodeURIComponent(s.target!.funnelId)}`)}>{t('experimentOpenFunnel')}</Button>
          ) : null}
        </>
      ) : (
        <>
          <h3 id="campaign-experiment-title" className="u-fs-16 u-mt-1 u-mb-1">{t('experimentNoneTitle')}</h3>
          <p className="u-m-0 muted">{t(s.reason === 'not_published' ? 'experimentNotPublished' : 'experimentNoFunnel')}</p>
        </>
      )}
    </article>
  );
}

function followUpRefusal(t: TFn, e: unknown): Refusal {
  const limit = planLimitOf(e);
  if (limit) return limit;
  if (e instanceof FollowUpError) {
    if (e.status === 403) return t('followUpNoWrite');
    if (e.reason === 'brief_missing') return t('followUpBriefMissing');
    if (e.status === 404) return t('followUpGone');
  }
  return t('followUpFailed');
}

export function FollowUpCard({ campaign }: { campaign: MarketingCampaign }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Refusal | null>(null);
  const start = async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      const out = await startFollowUp(campaign.id, t('followUpName', { name: campaign.name }));
      navigate(`/campaign-studio/campaigns/${encodeURIComponent(out.campaignId)}/brief`);
    } catch (e) {
      setError(followUpRefusal(t, e));
      setBusy(false);
    }
  };
  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-follow-up-title" data-testid="campaign-follow-up">
      <h2 id="campaign-follow-up-title" className="u-mt-0 u-mb-1 u-fs-16">{t('followUpTitle')}</h2>
      <p className="u-m-0 u-mb-2 muted">{t('followUpBody')}</p>
      <Button variant="secondary" size="sm" loading={busy} onClick={() => void start()}>{t('followUpStart')}</Button>
      {error ? <div className="u-mt-2"><RefusalNotice refusal={error} /></div> : null}
    </section>
  );
}
