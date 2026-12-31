/**
 * ADR 1377 item 19 — AI and this site, by page: the people an AI tool sent here, and the AI
 * crawlers that read the pages. Two tables, never one total: a crawler is not a visitor.
 *
 * It runs when asked, like the tracking check. A crawler whose address its operator
 * publishes is "Confirmed"; any other only says who it is, and the table says that.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { DataTable, type DataColumn } from '../../ui/DataTable.js';
import { InlineState } from '../../ui/InlineState.js';
import { useFeatureAccess } from '../../featureToggles/FeatureAccessContext.js';
import { useFormat } from '../../i18n/useFormat.js';
import { getAiVisits, type AiCrawlerRow, type AiVisitRow, type AiVisitsReport, type AnalyticsWindow } from './analyticsClient.js';

type Load = { kind: 'idle' } | { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; report: AiVisitsReport };

export function AiVisits({ orgId, days }: { orgId: string; days: AnalyticsWindow }): JSX.Element {
  const { t } = useTranslation('analytics');
  const f = useFormat();
  const consent = useFeatureAccess('consent'); // off: a site asks nobody, so it measures nobody
  const [asked, setAsked] = useState(false);
  const [load, setLoad] = useState<Load>({ kind: 'idle' });
  const seq = useRef(0);
  const run = useCallback(() => {
    const mine = ++seq.current; // a later read owns the section
    setLoad({ kind: 'loading' });
    getAiVisits(orgId, days)
      .then((report) => { if (seq.current === mine) setLoad({ kind: 'ready', report }); })
      .catch(() => { if (seq.current === mine) setLoad({ kind: 'failed' }); });
  }, [orgId, days]);
  useEffect(() => { if (asked) run(); }, [asked, run]);

  const people = useMemo((): DataColumn<AiVisitRow>[] => [
    { key: 'path', header: t('colPath'), width: '1fr', sortValue: (r) => r.path, render: (r) => <code className="u-break-anywhere">{r.path}</code> },
    { key: 'source', header: t('colAnswerEngine'), width: '200px', sortValue: (r) => r.source, render: (r) => r.source },
    { key: 'visits', header: t('colVisits'), align: 'right', width: '100px', cellClassName: 'u-tabular', sortValue: (r) => r.visits, render: (r) => f.number(r.visits) },
  ], [t, f]);
  const crawlers = useMemo((): DataColumn<AiCrawlerRow>[] => [
    { key: 'path', header: t('colPath'), width: '1fr', sortValue: (r) => r.path ?? '', render: (r) => (r.path === null ? t('aiOtherPages') : <code className="u-break-anywhere">{r.path}</code>) },
    { key: 'crawler', header: t('aiCrawler'), width: '220px', sortValue: (r) => r.crawler, render: (r) => <span>{r.crawler} <span className="muted">· {r.operator}</span></span> },
    { key: 'purpose', header: t('aiPurpose'), width: '190px', sortValue: (r) => r.purpose, render: (r) => t(`aiPurpose_${r.purpose}`) },
    { key: 'hits', header: t('aiReads'), align: 'right', width: '90px', cellClassName: 'u-tabular', sortValue: (r) => r.hits, render: (r) => f.number(r.hits) },
    { key: 'confirmed', header: t('aiIdentity'), width: '190px', sortValue: (r) => r.confirmed / r.hits, render: (r) => (
      r.confirmed === r.hits ? <span className="chip chip--success">{t('aiConfirmed')}</span>
        : r.confirmed === 0 ? <span className="chip chip--muted">{t('aiClaimed')}</span>
          : <span className="chip chip--warning">{t('aiPartly', { n: f.number(r.confirmed), total: f.number(r.hits) })}</span>) },
  ], [t, f]);

  const report = load.kind === 'ready' ? load.report : null;
  return (
    <section className="surface-card u-flex u-flex-col u-gap-2 u-p-4" aria-labelledby="ai-visits-heading">
      <header className="u-flex u-items-center u-gap-2 u-flex-wrap">
        <h2 id="ai-visits-heading" className="u-label-sm u-m-0">{t('aiHeading')}</h2>
        {asked ? null : <Button variant="secondary" size="sm" className="u-ml-auto" onClick={() => setAsked(true)}>{t('aiShow')}</Button>}
      </header>
      <p className="u-m-0 u-fs-12 muted">{t('aiHint')}</p>
      {load.kind === 'loading' ? <InlineState kind="loading" message={t('aiLoading')} /> : null}
      {load.kind === 'failed' ? (
        <>
          <InlineState kind="failed" message={t('aiFailed')} announce={t('aiFailed')} announcePolite />
          <div><Button variant="secondary" size="sm" onClick={run}>{t('speedRetry')}</Button></div>
        </>
      ) : null}
      {report ? (
        <>
          <h3 className="u-m-0 u-fs-14">{t('aiPeople', { n: f.number(report.peopleTotal) })}</h3>
          <p className="u-m-0 u-fs-12 muted">{t('measuredWho')}</p>
          <DataTable stack rows={report.people} rowKey={(r) => `${r.source} ${r.path}`} columns={people} caption={t('aiPeopleCaption')}
            empty={<InlineState kind="empty" message={t(consent.loading || consent.resolutionFailed || consent.enabled ? 'aiPeopleEmpty' : 'measureNeedsConsent')} />} />
          {report.morePeople > 0 ? <p className="u-m-0 u-fs-12 muted">{t('aiMore', { n: f.number(report.morePeople) })}</p> : null}
          <h3 className="u-m-0 u-fs-14">{t('aiCrawlers', { n: f.number(report.crawlerTotal) })}</h3>
          <p className="u-m-0 u-fs-12 muted">{t('aiCrawlersHint')}</p>
          <DataTable stack rows={report.crawlers} rowKey={(r) => `${r.crawler} ${r.path ?? ''}`} columns={crawlers} caption={t('aiCrawlersCaption')}
            empty={<InlineState kind="empty" message={t('aiCrawlersEmpty')} />} />
          {report.moreCrawlers > 0 ? <p className="u-m-0 u-fs-12 muted">{t('aiMoreCrawlers', { n: f.number(report.moreCrawlers) })}</p> : null}
        </>
      ) : null}
    </section>
  );
}
