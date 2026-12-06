/**
 * ADR 1154 D9 (P4) — the Campaign Studio home.
 *
 * One read (`GET …/campaign-orchestration/home`) drawn three ways:
 *
 *   - **Needs you**: campaigns with a decision waiting. A filtered view of the
 *     one inbox (ADR 1154 D5), never a second queue: each row links to that
 *     campaign's Review step, and the section links to `/inbox`.
 *   - **Campaigns**: every campaign on its six steps, with the next thing to do.
 *   - **Briefs with no campaign yet**: they sit at the Brief step.
 *
 * Then the Library: links to the pages that are per client, not per campaign.
 *
 * Nothing here derives a step. A section the server could not read is said to
 * be unknown, never drawn as empty.
 *
 * @see docs/adr/1154-campaign-studio-guided-flow.md
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { StateCard, StepRail, type StepRailState } from '../../ui/index.js';
import {
  CAMPAIGN_STEPS, campaignStepPath, getCampaignHome,
  type CampaignHome, type CampaignStep, type HomeCampaign,
} from '../campaign-orchestration/progressClient.js';

/** A Library link. The hub page projects these from the feature manifest. */
export interface HomeLibraryLink { to: string; label: string }

/** i18n key suffixes for the server's machine codes. */
const camel = (code: string): string => code.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

/** A waiting decision is cleared on Review, wherever the campaign otherwise stands. */
const nextStepOf = (c: HomeCampaign): CampaignStep => (c.next === 'review-waiting' ? 'review' : c.current);

export function CampaignStudioHome({ library }: { library: readonly HomeLibraryLink[] }): JSX.Element {
  const { t } = useTranslation('campaigns');
  const { t: tc } = useTranslation('common');
  const [home, setHome] = useState<CampaignHome | null>(null);
  const [failed, setFailed] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const mine = ++seq.current;
    setFailed(false);
    try {
      const h = await getCampaignHome();
      if (mine === seq.current) setHome(h);
    } catch {
      if (mine === seq.current) { setHome(null); setFailed(true); }
    }
  }, []);
  useEffect(() => { void load(); return () => { seq.current += 1; }; }, [load]);

  if (failed) {
    return <StateCard announce title={t('homeFailedTitle')} body={t('homeFailedBody')}
      action={<Button variant="secondary" size="sm" onClick={() => void load()}>{tc('retry')}</Button>} />;
  }
  if (!home) return <StateCard loading title={tc('loading')} />;

  const needsYou = home.campaigns.filter((c) => (c.waiting ?? 0) > 0 || c.steps.some((s) => s.state === 'needs-you'));
  const nothingYet = home.campaigns.length === 0 && home.briefsWithoutCampaign.length === 0 && home.sections.briefs === 'ok';

  return (
    <div className="u-grid u-gap-4">
      <section className="surface-card" aria-labelledby="cs-home-needs">
        <div className="action-bar u-mb-2">
          <h2 id="cs-home-needs" className="u-m-0 u-fs-16">{t('homeNeedsYou')}</h2>
          <Link to="/inbox">{t('homeOpenInbox')}</Link>
        </div>
        {home.sections.waiting === 'unknown' ? (
          <InlineState kind="failed" message={t('homeWaitingUnknown')} announce={t('homeWaitingUnknown')} announcePolite
            action={<Button variant="link" size="sm" onClick={() => void load()}>{tc('retry')}</Button>} />
        ) : null}
        {needsYou.length === 0 ? (
          home.sections.waiting === 'unknown' ? null : <p className="muted u-m-0">{t('homeNeedsNone')}</p>
        ) : (
          <ul className="list-view u-list-none u-m-0">
            {needsYou.map((c) => (
              <li key={c.id} className="list-row">
                <span className="list-row-name-wrap">
                  <Link className="list-row-name u-fw-600" to={campaignStepPath(c.id, nextStepOf(c))}>{c.name}</Link>
                  <span className="u-fs-13 muted">{t(`next_${camel(c.next)}`)}</span>
                </span>
                {(c.waiting ?? 0) > 0 ? <span className="chip chip--warning">{t('reviewWaiting', { count: c.waiting ?? 0 })}</span> : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="surface-card" aria-labelledby="cs-home-campaigns" data-walkthrough="home-campaigns">
        <div className="action-bar u-mb-2">
          <h2 id="cs-home-campaigns" className="u-m-0 u-fs-16">{t('homeCampaigns')}</h2>
          <Link to="/campaign-brief">{t('homeStartBrief')}</Link>
        </div>
        {nothingYet ? <p className="muted u-m-0">{t('homeCampaignsNone')}</p> : null}
        {home.campaigns.length > 0 ? (
          <ul className="list-view u-list-none u-m-0">
            {home.campaigns.map((c) => {
              const stateOf = new Map(c.steps.map((s) => [s.step, s.state] as const));
              const items = CAMPAIGN_STEPS.map((id) => {
                const state: StepRailState = stateOf.get(id) ?? 'unknown';
                return { id, label: t(`step_${id}`), to: campaignStepPath(c.id, id), state, stateLabel: t(`stepState_${camel(state)}`) };
              });
              return (
                <li key={c.id} className="list-row u-grid u-gap-2">
                  <span className="list-row-name-wrap">
                    <Link className="list-row-name u-fw-600" to={campaignStepPath(c.id)}>{c.name}</Link>
                    {c.objective ? <span className="u-fs-13 muted">{c.objective}</span> : null}
                  </span>
                  <StepRail label={t('homeStepsOf', { name: c.name })} items={items} />
                  <p className="u-fs-13 u-m-0">
                    <strong>{t('nextLabel')}</strong>{' '}
                    <Link to={campaignStepPath(c.id, nextStepOf(c))}>{t(`next_${camel(c.next)}`)}</Link>
                  </p>
                </li>
              );
            })}
          </ul>
        ) : null}

        {home.sections.briefs === 'unknown' ? (
          <InlineState kind="failed" message={t('homeBriefsUnknown')} announce={t('homeBriefsUnknown')} announcePolite
            action={<Button variant="link" size="sm" onClick={() => void load()}>{tc('retry')}</Button>} />
        ) : home.briefsWithoutCampaign.length > 0 ? (
          <>
            <h3 className="u-fs-13 muted u-mb-1">{t('homeBriefsOnly')}</h3>
            <ul className="list-view u-list-none u-m-0">
              {home.briefsWithoutCampaign.map((b) => (
                <li key={b.briefId} className="list-row">
                  <span className="list-row-name-wrap">
                    <Link className="list-row-name u-fw-600" to={`/campaign-brief?brief=${encodeURIComponent(b.briefId)}`}>{b.name}</Link>
                    <span className="u-fs-13 muted">{t('homeBriefAtStep')}</span>
                  </span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </section>

      {library.length > 0 ? (
        <nav className="surface-card" aria-labelledby="cs-home-library">
          <h2 id="cs-home-library" className="u-mt-0 u-fs-16">{t('homeLibrary')}</h2>
          <p className="muted u-fs-13 u-mt-0">{t('homeLibraryLede')}</p>
          <ul className="list-row-name-line u-list-none u-m-0">
            {library.map((l) => <li key={l.to}><Link to={l.to}>{l.label}</Link></li>)}
          </ul>
        </nav>
      ) : null}
    </div>
  );
}
