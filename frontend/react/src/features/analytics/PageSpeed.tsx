/**
 * ADR 1377 item 7 — how fast each page is on real phones, against the Core Web Vitals
 * limits. Its own section: a site can have speed readings and no other figures.
 *
 * It runs when asked, as the tracking check does: the read goes through every stored
 * event. A page with too few visits says how many it has and gets no rating. A failed
 * read is said, with a retry, and is never shown as "no pages".
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { DataTable, type DataColumn } from '../../ui/DataTable.js';
import { InlineState } from '../../ui/InlineState.js';
import { useFeatureAccess } from '../../featureToggles/FeatureAccessContext.js';
import { useFormat } from '../../i18n/useFormat.js';
import { getPageSpeed, type AnalyticsWindow, type PageSpeedReport, type PageSpeedRow, type SpeedDevice, type SpeedMetric } from './analyticsClient.js';

const METRICS: readonly SpeedMetric[] = ['LCP', 'INP', 'CLS'];
const DEVICES: readonly SpeedDevice[] = ['mobile', 'tablet', 'desktop'];
const CHIP: Record<PageSpeedRow['verdict'], string> = { good: 'chip--success', 'needs-improvement': 'chip--warning', poor: 'chip--danger', too_few: 'chip--muted', unmeasured: 'chip--muted' };
/** Worst first, so the pages that need work are at the top when sorted by result. */
const ORDER: Record<PageSpeedRow['verdict'], number> = { poor: 0, 'needs-improvement': 1, too_few: 2, unmeasured: 2, good: 3 };

type Load = { kind: 'idle' } | { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; report: PageSpeedReport };

export function PageSpeed({ orgId, days }: { orgId: string; days: AnalyticsWindow }): JSX.Element {
  const { t } = useTranslation('analytics');
  const f = useFormat();
  const consent = useFeatureAccess('consent'); // off: a site asks nobody, so it measures nobody
  const [device, setDevice] = useState<SpeedDevice>('mobile');
  const [asked, setAsked] = useState(false);
  const [load, setLoad] = useState<Load>({ kind: 'idle' });
  const seq = useRef(0);
  const run = useCallback(() => {
    const mine = ++seq.current; // a later read owns the section
    setLoad({ kind: 'loading' });
    getPageSpeed(orgId, device, days)
      .then((report) => { if (seq.current === mine) setLoad({ kind: 'ready', report }); })
      .catch(() => { if (seq.current === mine) setLoad({ kind: 'failed' }); });
  }, [orgId, device, days]);
  useEffect(() => { if (asked) run(); }, [asked, run]);

  const report = load.kind === 'ready' ? load.report : null;
  const amount = useCallback((m: SpeedMetric, v: number): string => (
    m === 'LCP' ? t('speedSeconds', { n: f.number(Math.round(v / 100) / 10) }) : m === 'INP' ? t('vitalMs', { n: f.number(Math.round(v)) }) : f.number(Math.round(v * 100) / 100)), [t, f]);
  const columns = useMemo((): DataColumn<PageSpeedRow>[] => {
    if (!report) return [];
    return [
      { key: 'path', header: t('colPath'), width: '24%', sortValue: (r) => r.path, render: (r) => <code className="u-break-anywhere">{r.path}</code> },
      { key: 'verdict', header: t('speedResult'), width: '16%', cellClassName: 'stack-end', sortValue: (r) => ORDER[r.verdict], render: (r) => {
        const missing = r.verdict === 'too_few' || r.verdict === 'unmeasured' ? [] : METRICS.filter((m) => m !== 'INP' && r.metrics[m].unmeasured);
        return (
          <span>
            <span className={`chip ${CHIP[r.verdict]}`}>{t(`speedVerdict_${r.verdict}`)}</span>
            {missing.length > 0 ? <span className="u-block u-fs-12 muted">{t('speedWithout', { name: missing.map((m) => t(`vitalName_${m}`)).join(', ') })}</span> : null}
            {METRICS.filter((m) => r.metrics[m].rating === 'poor').map((m) => <span key={m} className="u-block u-fs-12">{t(`speedCause_${m}`)}</span>)}
            {r.pageId ? <Link className="inline-link u-block u-fs-12" to={`/cms/p/${encodeURIComponent(orgId)}/${encodeURIComponent(r.pageId)}`}>{t('speedOpenPage')}</Link> : null}
          </span>
        );
      } },
      ...METRICS.map((m): DataColumn<PageSpeedRow> => ({
        key: m, header: t(`vitalName_${m}`), width: '17%', cellClassName: 'stack-end',
        sortValue: (r) => r.metrics[m].p75 ?? -1,
        render: (r) => {
          const v = r.metrics[m];
          if (v.unmeasured) return <span className="muted">{t(m === 'INP' ? 'speedNoTaps' : 'speedUnmeasured', { n: f.number(v.count), of: f.number(r.measured) })}</span>;
          if (v.p75 === undefined || !v.rating) return <span className="muted">{t('speedTooFew', { n: f.number(v.count), min: f.number(report.minVisits) })}</span>;
          return <span>{amount(m, v.p75)} <span className="muted">· {t(`rating_${v.rating}`)}</span>{v.early ? <span className="u-block u-fs-12 muted">{t('speedEarly', { n: f.number(v.count) })}</span> : null}</span>;
        },
      })),
      { key: 'views', header: t('colViews'), align: 'right', width: '9%', cellClassName: 'u-tabular', sortValue: (r) => r.views, render: (r) => f.number(r.views) },
    ];
  }, [report, amount, t, f, orgId]);

  return (
    <section className="surface-card u-flex u-flex-col u-gap-2 u-p-4" aria-labelledby="page-speed-heading">
      <header className="u-flex u-items-center u-gap-2 u-flex-wrap">
        <h2 id="page-speed-heading" className="u-label-sm u-m-0">{t('speedHeading')}</h2>
        {asked ? (
          <select className="u-w-auto u-ml-auto" value={device} aria-label={t('vitalDevice')} onChange={(e) => setDevice(DEVICES.find((d) => d === e.target.value) ?? 'mobile')}>
            {DEVICES.map((d) => <option key={d} value={d}>{t(`vitalDevice_${d}`)}</option>)}
          </select>
        ) : <Button variant="secondary" size="sm" className="u-ml-auto" onClick={() => setAsked(true)}>{t('speedShow')}</Button>}
      </header>
      <p className="u-m-0 u-fs-12 muted">{t('speedHint')}</p>
      <p className="u-m-0 u-fs-12 muted">{t('measuredWho')} {t('speedSince')}</p>
      {load.kind === 'loading' ? <InlineState kind="loading" message={t('speedLoading')} /> : null}
      {load.kind === 'failed' ? (
        <>
          <InlineState kind="failed" message={t('speedFailed')} announce={t('speedFailed')} announcePolite />
          <div><Button variant="secondary" size="sm" onClick={run}>{t('speedRetry')}</Button></div>
        </>
      ) : null}
      {report ? (
        <>
          <p className="u-m-0 u-fs-12">{METRICS.map((m) => t('speedLimitHeader', { name: t(`vitalName_${m}`), limit: amount(m, report.limits[m]) })).join(' · ')}</p>
          <DataTable stack rows={report.pages} rowKey={(r) => r.path} columns={columns} caption={t('captionPageVitals')}
            empty={<InlineState kind="empty" message={t(consent.loading || consent.resolutionFailed || consent.enabled ? 'speedEmpty' : 'measureNeedsConsent')} />} />
          {report.morePages > 0 ? <p className="u-m-0 u-fs-12 muted">{t('speedMore', { n: f.number(report.morePages) })}</p> : null}
        </>
      ) : null}
    </section>
  );
}
