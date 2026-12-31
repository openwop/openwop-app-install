/**
 * ADR 1377 item 20 — try a page before it goes live: AI plays a few kinds of visitor, each
 * tries one task on the page as it is now, and says where it stopped. Every result says it
 * is simulated; none of it reaches Analytics.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useParams } from 'react-router-dom';
import { useFeatureAccess } from '../../featureToggles/FeatureAccessContext.js';
import { formatDateTime } from '../../i18n/format.js';
import { Button } from '../../ui/Button.js';
import { TextareaField } from '../../ui/Field.js';
import { SparklesIcon } from '../../ui/icons/index.js';
import { Notice } from '../../ui/Notice.js';
import { PageHeader } from '../../ui/PageHeader.js';
import { Skeleton, SkeletonRows } from '../../ui/Skeleton.js';
import { isNotTheirs, SiteNoAccess } from '../../orgs/SiteNoAccess.js';
import { StateCard } from '../../ui/StateCard.js';
import { useOrgSelection } from '../../ui/useOrgSelection.js';
import { getPage, listOrgs, type Org, type Page } from './cmsClient.js';
import { listSimulatedVisits, mayTry, TASK_MAX, TRIES_PER_HOUR, tryAsVisitors, tryFailedKey, tryStoppedKey, VISITOR_TYPES, type SimulatedVisit, type SimulatedTry, type VisitorType } from './simulatedVisitClient.js';
import { SYSTEM_SITE_ORG } from './siteOrg.js';
import { useHereByRight } from './useCmsOrgAccess.js';

type Trying = 'idle' | 'busy' | 'done' | 'still_running' | { failed: string; code?: string };

export function SimulatedVisitorsPage(): JSX.Element {
  const { t, i18n } = useTranslation('cms');
  const { routeOrgId = '', pageId = '' } = useParams();
  const access = useFeatureAccess('cms-simulated-visitors');
  const [may, setMay] = useState<Awaited<ReturnType<typeof mayTry>>>('unknown');
  const [page, setPage] = useState<Page | null>(null);
  // Of this page only: the one read before may still be here after a change of address.
  const tenantId = page?.pageId === pageId ? page.tenantId : undefined;
  useEffect(() => {
    let live = true;
    setMay('unknown');
    if (tenantId) void mayTry(routeOrgId, tenantId).then((m) => { if (live) setMay(m); });
    return () => { live = false; };
  }, [routeOrgId, tenantId]);
  const [visits, setVisits] = useState<SimulatedVisit[] | null>(null);
  const [failed, setFailed] = useState(false);
  const byRight = useHereByRight();
  const [reads, setReads] = useState(0);
  const [task, setTask] = useState('');
  const [chosen, setChosen] = useState<VisitorType[]>(['first_time', 'in_a_hurry']);
  const [trying, setTrying] = useState<Trying>('idle');
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const on = access.enabled && !access.locked;
  const { orgs, orgsFailed, retry: retryOrgs } = useOrgSelection<Org>(listOrgs, on);
  const notTheirs = routeOrgId !== SYSTEM_SITE_ORG && isNotTheirs(routeOrgId, orgs);
  useEffect(() => {
    if (!on || notTheirs) return undefined;
    let live = true;
    setFailed(false);
    Promise.all([getPage(routeOrgId, pageId), listSimulatedVisits(routeOrgId, pageId)])
      .then(([p, v]) => { if (live) { setPage(p); setVisits(v); } }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [on, notTheirs, routeOrgId, pageId, reads]);

  const start = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!task.trim() || chosen.length === 0 || trying === 'busy') return;
    setTrying('busy');
    try {
      const end = await tryAsVisitors({ orgId: routeOrgId, pageId, task: task.trim(), visitors: chosen, language: i18n.language }, () => alive.current, tenantId);
      if (!alive.current) return;
      const known = end.ended === 'refused' ? tryStoppedKey(end.code) : '';
      setTrying(end.ended === 'refused' ? { failed: known } : end.ended === 'failed' ? { failed: tryFailedKey(end.code), code: end.code } : end.ended);
      if (end.ended === 'done') setReads((n) => n + 1);
    } catch { // no answer to the start: it may be running
      if (alive.current) setTrying({ failed: 'visitorsFailed_start' });
    }
  };

  const header = <PageHeader eyebrow={t(byRight ? 'nav:websiteLabel' : 'headerEyebrow')} title={t('visitorsTitle')} lede={page ? t('visitorsLedePage', { title: page.title }) : t('visitorsLede')}
    actions={<Link className="inline-link" to={`/cms/p/${encodeURIComponent(routeOrgId)}/${encodeURIComponent(pageId)}`}>{t('visitorsBack')}</Link>} />;
  if (access.loading) return <section className="u-grid u-gap-4">{header}<Skeleton /></section>;
  if (!on) return <section className="u-grid u-gap-4">{header}<StateCard icon={<SparklesIcon />} title={t('visitorsOffTitle')} body={t('visitorsOffBody')} /></section>;
  if (orgsFailed) return <section className="u-grid u-gap-4">{header}<StateCard announce title={t('visitorsLoadFailed')} body={t('visitorsLoadFailedBody')} action={<Button variant="secondary" size="sm" onClick={retryOrgs}>{t('releaseRetry')}</Button>} /></section>;
  if (notTheirs) return <section className="u-grid u-gap-4">{header}<SiteNoAccess others /></section>;
  return (
    <section className="u-grid u-gap-4">
      {header}
      <Notice variant="info">{t('visitorsSimulatedNote')}</Notice>
      {may === 'no_pages' || may === 'no_workflows' ? <Notice variant="info">{t(may === 'no_pages' ? 'visitorsReadOnly' : 'visitorsReadOnlyWorkspace')}</Notice> : <form className="surface-card u-grid u-gap-3" onSubmit={(e) => { void start(e); }}>
        <TextareaField label={t('visitorsTask')} help={t('visitorsTaskHelp')} rows={2} maxLength={TASK_MAX} required value={task} disabled={trying === 'busy'} onChange={(e) => setTask(e.target.value)} />
        <fieldset className="u-fieldset-bare u-grid u-gap-2" disabled={trying === 'busy'}>
          <legend>{t('visitorsWho')}</legend>
          {VISITOR_TYPES.map((v) => (
            <label key={v} className="field-check-label u-flex u-gap-2 u-items-start">
              <input type="checkbox" checked={chosen.includes(v)} onChange={(e) => setChosen(VISITOR_TYPES.filter((x) => (x === v ? e.target.checked : chosen.includes(x))))} />
              <span className="u-grid">{t(`visitor_${v}`)}<span className="muted u-fs-13">{t(`visitorHelp_${v}`)}</span></span>
            </label>
          ))}
        </fieldset>
        <p className="muted u-fs-13 u-m-0">{t('visitorsCost')} {t('visitorsPerHour', { limit: TRIES_PER_HOUR })}</p>
        <div><Button type="submit" variant="primary" disabled={trying === 'busy' || !task.trim() || chosen.length === 0} aria-busy={trying === 'busy'}><SparklesIcon size={14} /> {t(trying === 'busy' ? 'visitorsTrying' : 'visitorsStart')}</Button></div>
        <p className="u-m-0" role="status">{trying === 'busy' ? t('visitorsWait') : trying === 'done' ? t('visitorsDone') : trying === 'still_running' ? t('visitorsStillRunning') : ''}</p>
        {typeof trying === 'object' ? <Notice variant="error" announce={t(trying.failed, { code: trying.code, limit: TRIES_PER_HOUR })}>{t(trying.failed, { code: trying.code, limit: TRIES_PER_HOUR })}</Notice> : null}
      </form>}
      <h2 className="u-m-0">{t('visitorsResults')}</h2>
      {failed ? (
        <StateCard announce title={t('visitorsLoadFailed')} body={t('visitorsLoadFailedBody')} action={<Button variant="secondary" size="sm" onClick={() => setReads((n) => n + 1)}>{t('releaseRetry')}</Button>} />
      ) : !visits || !page ? <SkeletonRows rows={3} columns={['40%', '60%']} />
        : visits.length === 0 ? <StateCard icon={<SparklesIcon />} title={t('visitorsEmptyTitle')} body={t('visitorsEmptyBody')} />
          : visits.map((v) => <Visit key={v.visitId} orgId={routeOrgId} visit={v} version={page.version} />)}
    </section>
  );
}

function Visit({ orgId, visit, version }: { orgId: string; visit: SimulatedVisit; version: number }): JSX.Element {
  const { t } = useTranslation('cms');
  return (
    <article className="surface-card u-grid u-gap-3">
      <header className="u-grid u-gap-1">
        <span className="u-flex u-gap-2 u-items-center u-wrap"><span className="chip chip--accent">{t('visitorsSimulated')}</span><span className="muted u-fs-13">{formatDateTime(visit.createdAt)}</span></span>
        <h3 className="u-m-0 u-break-anywhere">{visit.task}</h3>
        {visit.changed?.length ? <p className="muted u-fs-13 u-m-0 u-break-anywhere">{t('visitorsPagesChanged', { pages: visit.changed.map((p) => `“${p}”`).join(', ') })}</p>
          : !visit.changed && visit.version !== version ? <p className="muted u-fs-13 u-m-0">{t('visitorsPageChanged')}</p> : null}
      </header>
      {visit.tries.map((v) => <Visitor key={v.played} orgId={orgId} v={v} />)}
    </article>
  );
}

const CHIP = { done: 'chip--success', stopped: 'chip--warning', left: 'chip--warning', limited: 'chip--muted', failed: 'chip--muted' } as const;

/** A visitor with no result: the code says why, and nothing is known about the page. */
const noResultKey = (code: string): string => {
  const key = tryFailedKey(code);
  return key === 'visitorsFailed_invalid_model_output' ? 'visitNoAnswer' : key === 'visitorsFailed_page_not_readable' ? 'visitNextUnreadable' : key;
};

function Visitor({ orgId, v }: { orgId: string; v: SimulatedTry }): JSX.Element {
  const { t } = useTranslation('cms');
  const last = v.pages.at(-1);
  const wouldSend = v.outcome === 'done' && v.sendsForm === true;
  return (
    <section className="u-grid u-gap-1">
      <h4 className="u-m-0 u-flex u-gap-2 u-items-center u-wrap">{t(`visitor_${v.played}`)} <span className={`chip ${CHIP[v.outcome]}`}>{t(wouldSend ? 'visitOutcome_would_send' : `visitOutcome_${v.outcome}`)}</span></h4>
      {v.cut ? <p className="u-m-0">{t('visitCut')}</p> : null}
      {v.pageLimit ? <p className="u-m-0">{t('visitPageLimit')}</p> : null}
      {v.linkLimit ? <p className="u-m-0">{t('visitLinkLimit')}</p> : null}
      {v.deadLink ? <p className="u-m-0 u-break-anywhere">{t('visitDeadLink', { label: v.wouldUse })}</p> : null}
      {v.leavesTo ? <p className="u-m-0 u-break-anywhere">{t('visitLeavesTo', { host: v.leavesTo })}</p> : null}
      {v.pages.filter((p, i, all) => p.unpublished && all.findIndex((x) => x.pageId === p.pageId) === i).map((p) => <p key={p.pageId} className="u-m-0 u-break-anywhere">{t('visitUnpublished', { title: p.title })}</p>)}
      {v.outcome !== 'failed' && v.at && last ? (
        <p className="u-m-0 u-break-anywhere">{t(v.outcome === 'stopped' ? 'visitStoppedAt' : 'visitEndedAt')}{' '}
          {v.at.sectionId
            ? <Link className="inline-link" to={`/cms/p/${encodeURIComponent(orgId)}/${encodeURIComponent(last.pageId)}?section=${encodeURIComponent(v.at.sectionId)}`}>{v.at.heading || t('visitSectionNumber', { n: v.at.n })}</Link>
            : t('visitOutsideSections')}
          {v.pages.length > 1 ? <span className="muted"> · {last.title}</span> : null}
        </p>
      ) : null}
      <p className="u-m-0">{v.outcome === 'failed' ? t(noResultKey(v.reason), { code: v.reason }) : <><span className="muted">{t('visitGuess')}</span> {v.reason}</>}</p>
      {v.quote ? <p className="u-m-0 muted">{t('visitDecidedBy')} <q>{v.quote}</q></p> : null}
      {v.wouldUse ? <p className="u-m-0 muted">{t(v.sendsForm ? 'visitWouldSend' : 'visitWouldUse', { label: v.wouldUse })}</p> : null}
      {v.pages.length > 0 ? (
        <details>
          <summary>{t('visitLooked')}</summary>
          {v.pages.map((p, i) => (
            <div key={`${p.pageId}-${i}`}>
              <p className="u-m-0"><strong>{p.title}</strong></p>
              <ol className="u-m-0">{p.looked.map((l, n) => <li key={n}>{l.thought}</li>)}</ol>
              {p.opened ? <p className="u-m-0 muted">{t('visitOpened', { label: p.opened })}</p> : null}
            </div>
          ))}
        </details>
      ) : null}
    </section>
  );
}
