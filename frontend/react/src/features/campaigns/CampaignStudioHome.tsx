/**
 * ADR 1154 D9 (P4), ADR 1246 D7 (P4) — the Campaign Studio home.
 *
 * One read (`GET …/campaign-orchestration/home`) drawn three ways:
 *
 *   - **Needs you**: campaigns with something waiting on a person, counted in
 *     the heading. Each item names its step (a chip), what to do and why, and
 *     opens that step. Only a waiting decision opens Review (ADR 1154 D5: a
 *     filtered view of the one inbox, never a second queue). Then the client
 *     requests that wait on the agency (ADR 1154 P6: a question to answer, a
 *     change to send for review), each opening the request in Operations.
 *     A waiting decision and every other item differ in tint, icon and words.
 *   - **Campaigns**: filtered All / In progress / Live / Archived, with the
 *     server's count in each. A row shows the campaign and its goal ("Goal not
 *     set yet" when none is recorded), where it is ("<Step>, step N of 6"),
 *     its next step, and when it was last updated.
 *   - **Briefs with no campaign yet**: they sit at the Brief step.
 *
 * Then the Library: five described cards for what is set up once per client
 * (ADR 1246 D7). The old hub pages are not repeated here; each keeps its path.
 *
 * The start card names the campaign and opens the "New campaign" dialog with that
 * name filled in, beside "Ask the Strategist" (a deep link to the one chat, scoped
 * to the strategist agent; CLAUDE.md "no second chat"). It asks for a name, not a
 * goal: nothing drafts a campaign from a sentence today (ADR 1246 P9).
 *
 * ADR 1154 D3 — the flow starts here, not on the briefs page. "New campaign"
 * creates the brief and its draft campaign together and opens the campaign's
 * Brief step; a brief with no campaign gets one when it is opened.
 *
 * Nothing here derives a step. A section the server could not read is said to
 * be unknown, never drawn as empty. A filter re-reads only the list: "Needs
 * you" and the counts stay on the unfiltered read.
 *
 * @see docs/adr/1154-campaign-studio-guided-flow.md
 * @see docs/adr/1246-campaign-studio-design-gaps.md
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { StateCard } from '../../ui/index.js';
import { Modal } from '../../ui/Modal.js';
import { RefusalNotice } from '../../ui/Refusal.js';
import { refusalOf, type Refusal } from '../../client/planLimit.js';
import { SelectField, TextField } from '../../ui/Field.js';
import { ArrowRightIcon, FlagIcon, InboxIcon, PlusIcon, SparklesIcon, UsersIcon } from '../../ui/icons/index.js';
import { useOrgSelection } from '../../ui/useOrgSelection.js';
import { formatRelativeTime } from '../../i18n/format.js';
import { CAMPAIGN_STRATEGIST_AGENT, campaignForBrief, createCampaignWithBrief, listOrgs } from '../campaign-orchestration/campaignStudioClient.js';
import {
  CAMPAIGN_STEPS, HOME_VIEWS, campaignStepPath, clientRequestPath, getCampaignHome,
  type CampaignHome, type CampaignStep, type HomeCampaign, type HomeView,
} from '../campaign-orchestration/progressClient.js';
import { useStepWhy } from '../campaign-orchestration/stepReason.js';

/** A Library card. The hub page decides which are shown (each by its feature). */
export interface HomeLibraryLink { to: string; label: string; description?: string; icon?: ReactNode }

/** i18n key suffixes for the server's machine codes. */
const camel = (code: string): string => code.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

/** A waiting decision is cleared on Review, wherever the campaign otherwise stands. */
const nextStepOf = (c: HomeCampaign): CampaignStep => (c.next === 'review-waiting' ? 'review' : c.current);

/** The step a "Needs you" item opens: Review for a waiting decision, else the
 *  first step the server marks needs-you. */
const needsStepOf = (c: HomeCampaign): CampaignStep =>
  (c.waiting ?? 0) > 0 ? 'review' : c.steps.find((s) => s.state === 'needs-you')?.step ?? nextStepOf(c);

const needsYouOf = (c: HomeCampaign): boolean => (c.waiting ?? 0) > 0 || c.steps.some((s) => s.state === 'needs-you');

type ListLoad = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; home: CampaignHome };

export function CampaignStudioHome({ library }: { library: readonly HomeLibraryLink[] }): JSX.Element {
  const { t } = useTranslation('campaigns');
  const { t: tc } = useTranslation('common');
  // ADR 1246 D6 — why the step needs you, in the workspace's own words.
  const stepWhy = useStepWhy();
  const [home, setHome] = useState<CampaignHome | null>(null);
  const [failed, setFailed] = useState(false);
  const [view, setView] = useState<HomeView>('all');
  const [list, setList] = useState<ListLoad>({ kind: 'loading' });
  const [creating, setCreating] = useState(false);
  const [startName, setStartName] = useState('');
  const [opening, setOpening] = useState<string | null>(null);
  const [actionError, setActionError] = useState<Refusal | null>(null);
  const navigate = useNavigate();
  const seq = useRef(0);
  const listSeq = useRef(0);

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

  // The list: the unfiltered read for "All", its own read for any other view.
  const loadList = useCallback(async (v: HomeView): Promise<void> => {
    const mine = ++listSeq.current;
    setList({ kind: 'loading' });
    try {
      const h = await getCampaignHome({ view: v });
      if (mine === listSeq.current) setList({ kind: 'ready', home: h });
    } catch {
      if (mine === listSeq.current) setList({ kind: 'failed' });
    }
  }, []);
  useEffect(() => {
    if (view !== 'all') { void loadList(view); return () => { listSeq.current += 1; }; }
    listSeq.current += 1;
    return undefined;
  }, [view, loadList]);

  if (failed) {
    return <StateCard announce title={t('homeFailedTitle')} body={t('homeFailedBody')}
      action={<Button variant="secondary" size="sm" onClick={() => void load()}>{tc('retry')}</Button>} />;
  }
  if (!home) return <StateCard loading title={tc('loading')} />;

  /** A brief with no campaign opens on its campaign's Brief step (ADR 1154 D3: created when opened). */
  const openBrief = async (briefId: string): Promise<void> => {
    setOpening(briefId); setActionError(null);
    try { void navigate(campaignStepPath((await campaignForBrief(briefId)).id, 'brief')); }
    catch (e) { setActionError(refusalOf(e, t('homeOpenBriefFailed'))); setOpening(null); }
  };

  const needsYou = home.campaigns.filter(needsYouOf);
  // ADR 1154 P6 — absent from an older server, unavailable with campaign-ops off.
  const clientSource = home.attention?.clientRequests;
  const clientItems = clientSource?.status === 'ok' ? clientSource.items : [];
  const needsCount = needsYou.length + clientItems.length;
  const shown: ListLoad = view === 'all' ? { kind: 'ready', home } : list;
  const nothingYet = view === 'all' && home.campaigns.length === 0 && home.briefsWithoutCampaign.length === 0 && home.sections.briefs === 'ok';

  return (
    <div className="studio-home">
    <div className="studio-home__stack">
      {actionError ? <RefusalNotice refusal={actionError} /> : null}
      <div className="studio-home__top">
      <section className="studio-start" aria-labelledby="cs-home-start">
        <h2 id="cs-home-start" className="studio-title">{t('homeStartTitle')}</h2>
        <p>{t('homeNewCampaignLede')}</p>
        <form onSubmit={(e) => { e.preventDefault(); setActionError(null); setCreating(true); }}>
          <TextField label={t('homeFieldName')} value={startName} onChange={(e) => setStartName(e.target.value)} />
          <div className="studio-start__actions">
            <Button type="submit" variant="primary"><PlusIcon size={16} aria-hidden /> {t('homeNewCampaignTitle')}</Button>
            <Link className="btn-ghost" to={`/?agent=${encodeURIComponent(CAMPAIGN_STRATEGIST_AGENT)}`}><SparklesIcon size={16} aria-hidden /> {t('homeAskStrategist')}</Link>
          </div>
        </form>
      </section>

      <section aria-labelledby="cs-home-needs">
        <div className="studio-section-head">
          <h2 id="cs-home-needs" className="studio-title">
            {t('homeNeedsYou')}{needsCount > 0 ? <> <span className="muted u-fw-400" data-testid="needs-count">{needsCount}</span></> : null}
          </h2>
          <Link to="/inbox">{t('homeOpenInbox')}</Link>
        </div>
        {home.sections.waiting === 'unknown' ? (
          <InlineState kind="failed" message={t('homeWaitingUnknown')} announce={t('homeWaitingUnknown')} announcePolite
            action={<Button variant="link" size="sm" onClick={() => void load()}>{tc('retry')}</Button>} />
        ) : null}
        {clientSource?.status === 'failed' ? (
          <InlineState kind="failed" message={t('homeClientRequestsFailed')} announce={t('homeClientRequestsFailed')} announcePolite
            action={<Button variant="link" size="sm" onClick={() => void load()}>{tc('retry')}</Button>} />
        ) : null}
        {needsCount === 0 ? (
          home.sections.waiting === 'unknown' || clientSource?.status === 'failed' ? null : <p className="muted u-m-0">{t('homeNeedsNone')}</p>
        ) : needsYou.length === 0 ? null : (
          <ul className="studio-needs">
            {needsYou.map((c) => {
              const step = needsStepOf(c);
              const waiting = c.waiting ?? 0;
              return (
                <li key={c.id} className="studio-needs__card" data-tone={waiting > 0 ? 'decision' : 'step'} data-testid="needs-item">
                  <span className="studio-needs__step">{waiting > 0 ? <InboxIcon size={16} aria-hidden /> : <FlagIcon size={16} aria-hidden />}<span>{t(`step_${step}`)}</span></span>
                  <span className="studio-needs__what">{waiting > 0 ? t('reviewWaiting', { count: waiting }) : t(`next_${camel(c.next)}`)}</span>
                  <span className="studio-needs__why">{t('homeNeedsWhy', { name: c.name, why: stepWhy(c.steps.find((s) => s.step === step)) })}</span>
                  <Link to={campaignStepPath(c.id, step)}
                    aria-label={`${t('homeOpenStep', { step: t(`step_${step}`) })}: ${c.name}`}>
                    {t('homeOpenStep', { step: t(`step_${step}`) })}<ArrowRightIcon size={16} aria-hidden />
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
        {clientItems.length > 0 ? (
          <>
            <h3 className="u-fs-14 u-mt-3 u-mb-0">{t('homeClientRequests')}</h3>
            <ul className="studio-needs">
              {clientItems.map((i) => (
                <li key={`${i.orgId}:${i.requestId}`} className="studio-needs__card" data-tone="client" data-testid="needs-client-request">
                  <span className="studio-needs__step"><UsersIcon size={16} aria-hidden /><span>{t(`homeClientReason_${i.reason}`)}</span></span>
                  <span className="studio-needs__what">{i.text}</span>
                  <span className="studio-needs__why">{i.clientName}</span>
                  <Link to={clientRequestPath(i)} aria-label={`${t('homeOpenRequest')}: ${i.text}`}>
                    {t('homeOpenRequest')}<ArrowRightIcon size={16} aria-hidden />
                  </Link>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </section>
      </div>

      <section aria-labelledby="cs-home-campaigns" data-walkthrough="home-campaigns">
        <div className="studio-section-head">
          <h2 id="cs-home-campaigns" className="studio-title">{t('homeCampaigns')}</h2>
          <div className="segmented" role="group" aria-label={t('homeFilterLabel')}>
            {HOME_VIEWS.map((v) => {
              const count = home.counts?.[v];
              return (
                <Button key={v} variant="primary" aria-pressed={view === v} onClick={() => setView(v)}>
                  {t(`view_${camel(v)}`)}{count !== undefined && count > 0 ? <> <span className="muted">{count}</span></> : null}
                </Button>
              );
            })}
          </div>
        </div>
        {nothingYet ? <p className="muted u-m-0">{t('homeCampaignsNone')}</p> : null}
        {shown.kind === 'loading' ? <InlineState kind="loading" /> : null}
        {shown.kind === 'failed' ? (
          <InlineState kind="failed" message={t('homeViewFailed')} announce={t('homeViewFailed')} announcePolite
            action={<Button variant="link" size="sm" onClick={() => void loadList(view)}>{tc('retry')}</Button>} />
        ) : null}
        {shown.kind === 'ready' && shown.home.campaigns.length === 0 && !nothingYet && view !== 'all' ? (
          <p className="muted u-m-0">{t('homeViewNone')}</p>
        ) : null}
        {shown.kind === 'ready' && shown.home.campaigns.length > 0 ? (
          <ul className="studio-campaigns" aria-label={t('homeCampaigns')}>
            {shown.home.campaigns.map((c) => <CampaignRow key={c.id} c={c} />)}
          </ul>
        ) : null}

        {view === 'all' || view === 'in-progress' ? (
          home.sections.briefs === 'unknown' ? (
            <InlineState kind="failed" message={t('homeBriefsUnknown')} announce={t('homeBriefsUnknown')} announcePolite
              action={<Button variant="link" size="sm" onClick={() => void load()}>{tc('retry')}</Button>} />
          ) : home.briefsWithoutCampaign.length > 0 ? (
            <>
              <h3 className="u-fs-14 u-mt-4 u-mb-0">{t('homeBriefsOnly')}</h3>
              <ul className="studio-campaigns">
                {home.briefsWithoutCampaign.map((b) => (
                  <li key={b.briefId} className="studio-campaign">
                    <span>
                      <Button variant="link" className="studio-campaign__name" disabled={opening !== null}
                        aria-busy={opening === b.briefId || undefined} onClick={() => void openBrief(b.briefId)}>{b.name}</Button>
                    </span>
                    <span className="u-fs-13 muted">{t('homeBriefAtStep')}</span>
                  </li>
                ))}
              </ul>
            </>
          ) : null
        ) : null}
      </section>

      <HomeLibrary library={library} />
      {creating ? (
        <NewCampaignModal initialName={startName} onClose={() => setCreating(false)}
          onCreated={(campaignId) => { setCreating(false); void navigate(campaignStepPath(campaignId, 'brief')); }} />
      ) : null}
    </div>
    </div>
  );
}

/** The Library: what is set up once per client. Also drawn on its own when the
 *  home's read is not available (ADR 1154 P6 step 3, `CampaignStudioHubPage`). */
export function HomeLibrary({ library }: { library: readonly HomeLibraryLink[] }): JSX.Element | null {
  const { t } = useTranslation('campaigns');
  if (library.length === 0) return null;
  return (
    <nav aria-labelledby="cs-home-library">
      <h2 id="cs-home-library" className="studio-title">{t('homeLibrary')}</h2>
      <p className="muted u-m-0">{t('homeLibraryLede')}</p>
      <ul className="studio-library">
        {library.map((l) => (
          <li key={l.to}>
            <Link to={l.to}>
              {l.icon ? <span className="studio-library__icon">{l.icon}</span> : null}
              <span className="studio-library__text">
                <span className="u-fw-600">{l.label}</span>
                {l.description ? <span className="muted u-fs-13">{l.description}</span> : null}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** One campaign row: name and goal, where it is on the six steps, its next step, when it was updated. */
function CampaignRow({ c }: { c: HomeCampaign }): JSX.Element {
  const { t } = useTranslation('campaigns');
  const at = CAMPAIGN_STEPS.indexOf(c.current);
  const n = at + 1;
  const stepName = t(`step_${c.current}`);
  const stepOfLabel = t('homeStepOfLabel', { step: stepName, n, total: CAMPAIGN_STEPS.length });
  // `goalSet` is absent from an older server: then the objective is all that can be said.
  const goalLine = c.goalSet === false ? t('homeGoalNotSet') : c.objective;
  const nameId = `cs-home-campaign-${c.id}`;
  return (
    <li className="studio-campaign">
      <div>
        <Link id={nameId} className="studio-campaign__name" to={campaignStepPath(c.id)}>{c.name}</Link>
        {goalLine ? <div className="muted u-fs-13">{goalLine}</div> : null}
      </div>
      <div>
        <div className="step-bar" role="img" aria-label={stepOfLabel}>
          {/* Each segment is the server's state for that step, never its position:
              an earlier step back at needs-you is not drawn as done (ADR 1154 D9). */}
          {CAMPAIGN_STEPS.map((s) => {
            const state = c.steps.find((x) => x.step === s)?.state;
            const mark = state === 'done' ? ' step-bar__seg--done' : s === c.current ? ' step-bar__seg--now' : '';
            return <span key={s} className={`step-bar__seg${mark}`} data-step={s} />;
          })}
        </div>
        <div className="u-fs-13 u-mt-1" aria-hidden="true">
          <span className="u-fw-600">{stepName}</span> <span className="muted">{t('homeStepOf', { n, total: CAMPAIGN_STEPS.length })}</span>
        </div>
      </div>
      <div className="muted u-fs-13" data-testid="campaign-updated">{t('homeColUpdated')} {formatRelativeTime(c.updatedAt)}</div>
      {/* Many rows share one next step, so the link is described by its campaign's name. */}
      <Link className="btn-accent" aria-describedby={nameId} to={campaignStepPath(c.id, nextStepOf(c))}>{t(`next_${camel(c.next)}`)}</Link>
    </li>
  );
}

/** ADR 1154 D3 — "New campaign": a brief and its draft campaign in one step. */
function NewCampaignModal({ initialName, onClose, onCreated }: { initialName: string; onClose: () => void; onCreated: (campaignId: string) => void }): JSX.Element {
  const { t } = useTranslation('campaigns');
  const { t: tc } = useTranslation('common');
  const { orgs, orgId, setOrgId, orgsFailed, retry: retryOrgs } = useOrgSelection(listOrgs);
  const [name, setName] = useState(initialName);
  const [productName, setProductName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Refusal | null>(null);
  const submit = async (): Promise<void> => {
    setBusy(true); setError(null);
    try { onCreated((await createCampaignWithBrief({ orgId, name: name.trim(), ...(productName.trim() ? { productName: productName.trim() } : {}) })).id); }
    catch (e) { setError(refusalOf(e, e instanceof Error && e.message ? e.message : t('homeNewCampaignFailed'))); setBusy(false); }
  };
  return (
    <Modal label={t('homeNewCampaignTitle')} onClose={onClose} showClose>
      <h2 className="u-mt-0">{t('homeNewCampaignTitle')}</h2>
      <p className="muted u-fs-13 u-mt-0">{t('homeNewCampaignLede')}</p>
      {error ? <RefusalNotice refusal={error} /> : null}
      {orgsFailed ? (
        <InlineState kind="failed" message={t('homeOrgsFailed')} announce={t('homeOrgsFailed')} announcePolite
          action={<Button variant="link" size="sm" onClick={retryOrgs}>{tc('retry')}</Button>} />
      ) : !orgs ? <StateCard loading title={tc('loading')} /> : (
        <form onSubmit={(e) => { e.preventDefault(); if (name.trim() && orgId && !busy) void submit(); }}>
          <SelectField label={t('homeFieldOrg')} value={orgId} onChange={(e) => setOrgId(e.target.value)} required>
            {orgs.map((o) => <option key={o.orgId} value={o.orgId}>{o.name}</option>)}
          </SelectField>
          <TextField label={t('homeFieldName')} value={name} onChange={(e) => setName(e.target.value)} required />
          <TextField label={t('homeFieldProduct')} value={productName} onChange={(e) => setProductName(e.target.value)} />
          <div className="action-bar u-flex u-gap-2 u-justify-end">
            <Button variant="secondary" size="sm" onClick={onClose}>{tc('cancel')}</Button>
            <Button type="submit" variant="primary" size="sm" disabled={!name.trim() || !orgId || busy}>{t('homeNewCampaignCreate')}</Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
