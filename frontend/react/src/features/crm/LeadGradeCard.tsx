/**
 * ADR 0954 D10 — why one lead has its grade, and how it reached its owner: band,
 * score, what each signal added, the criteria, the model version and the routing
 * record, with "Grade again".
 *
 * A grade is a result of a past run. When the lead's facts have changed since, the
 * card says so and keeps the recorded grade: it never shows the live figure as if it
 * were the grade.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { Notice } from '../../ui/Notice.js';
import { TableScroll } from '../../ui/DataTable.js';
import { toast } from '../../ui/toast.js';
import { formatDateTime, formatNumber } from '../../i18n/format.js';
import { explainLeadGrade, getLeadRouting, gradeLeadAgain, type Lead, type LeadGradeExplanation, type LeadRoutingRecord } from './leadClient.js';
import { crmActionError } from './crmUiHelpers.js';

/** How long the card watches a grading run before it stops and says so. */
const GRADE_POLL_MS = 3_000;
const GRADE_POLLS = 10;

export function LeadGradeCard({ orgId, lead, nameOf, canWrite, onGraded, onClose }: {
  orgId: string;
  lead: Lead;
  /** A person's display name from their subject id. */
  nameOf: (subject: string) => string;
  canWrite: boolean;
  onGraded: () => void;
  onClose: () => void;
}): JSX.Element {
  const { t } = useTranslation('crm');
  const { t: tc } = useTranslation('common');
  const { contactId, assignedRoutingEpoch: epoch } = lead;
  const [explained, setExplained] = useState<LeadGradeExplanation | 'loading' | 'failed'>('loading');
  const [routing, setRouting] = useState<LeadRoutingRecord | 'none' | 'loading' | 'failed'>('loading');
  const [run, setRun] = useState<{ runId: string; before: string | undefined; ended: boolean } | null>(null);
  const [starting, setStarting] = useState(false);
  const [reload, setReload] = useState(0);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // Opening a lead, from the list or from a notice, puts the reader on it. One tick
  // late: App.tsx moves focus to <main> on a path change in an effect that runs after.
  useEffect(() => {
    const id = window.setTimeout(() => headingRef.current?.focus(), 0);
    return () => window.clearTimeout(id);
  }, []);

  useEffect(() => {
    let live = true;
    setExplained('loading');
    explainLeadGrade(orgId, contactId)
      .then((r) => { if (live) setExplained(r); })
      .catch(() => { if (live) setExplained('failed'); });
    return () => { live = false; };
  }, [orgId, contactId, reload]);

  useEffect(() => {
    if (!epoch) { setRouting('none'); return; }
    let live = true;
    setRouting('loading');
    getLeadRouting(orgId, contactId, epoch)
      .then((r) => { if (live) setRouting(r); })
      .catch(() => { if (live) setRouting('failed'); });
    return () => { live = false; };
  }, [orgId, contactId, epoch, reload]);

  const onGradedRef = useRef(onGraded);
  useEffect(() => { onGradedRef.current = onGraded; });
  const watching = run !== null && !run.ended ? run : null;
  useEffect(() => {
    if (!watching) return;
    let live = true;
    let polls = 0;
    let timer = 0;
    const tick = async (): Promise<void> => {
      polls += 1;
      const next = await explainLeadGrade(orgId, contactId).catch(() => null);
      if (!live) return;
      if (next?.projection?.computedAt && next.projection.computedAt !== watching.before) {
        setExplained(next); setRun(null); toast.success(t('leadGraded')); onGradedRef.current();
      } else if (polls >= GRADE_POLLS) setRun({ ...watching, ended: true });
      else timer = window.setTimeout(() => void tick(), GRADE_POLL_MS);
    };
    timer = window.setTimeout(() => void tick(), GRADE_POLL_MS);
    return () => { live = false; window.clearTimeout(timer); };
  }, [watching, orgId, contactId, t]);

  const gradeAgain = useCallback(async () => {
    setStarting(true);
    try {
      const before = typeof explained === 'object' ? explained.projection?.computedAt : undefined;
      const { runId } = await gradeLeadAgain(orgId, contactId);
      setRun({ runId, before, ended: false });
    } catch (e) { toast.error(crmActionError(e, 'leadGradeFailed')); } finally { setStarting(false); }
  }, [orgId, contactId, explained]);

  const retry = <Button variant="secondary" onClick={() => setReload((n) => n + 1)}>{tc('retry')}</Button>;
  const name = lead.contact?.name ?? t('leadNameHidden');
  const grade = typeof explained === 'object' ? explained.projection : null;
  const graded = grade?.band !== undefined && grade.score !== undefined;

  return (
    <section className="surface-card u-p-4 u-grid u-gap-4" aria-labelledby="lead-card-title" data-testid="lead-grade-card">
      <div className="u-flex u-wrap u-justify-between u-items-start u-gap-3">
        <div className="u-grid u-gap-1">
          <h2 id="lead-card-title" ref={headingRef} tabIndex={-1} className="u-m-0 u-fs-18">{name}</h2>
          <p className="u-m-0 u-fs-13 muted">
            {[lead.contact?.company, t(`leadSource_${lead.source}`, { defaultValue: lead.source }), lead.owner ? t('leadOwnedBy', { name: nameOf(lead.owner) }) : t('leadUnassigned')].filter(Boolean).join(' · ')}
          </p>
        </div>
        <span className="action-bar">
          {canWrite ? <Button variant="primary" loading={starting} disabled={watching !== null} onClick={() => void gradeAgain()}>{t('leadGradeAgain')}</Button> : null}
          <Button variant="secondary" onClick={onClose}>{t('leadClose')}</Button>
        </span>
      </div>

      {run ? (
        <Notice variant="info">
          {t(run.ended ? 'leadGradeSlow' : 'leadGrading')}{' '}
          <Link to={`/runs/${encodeURIComponent(run.runId)}`}>{t('viewRun')}</Link>
        </Notice>
      ) : null}

      {explained === 'loading' ? <InlineState kind="loading" message={t('leadGradeLoading')} />
        : explained === 'failed' ? <InlineState kind="failed" message={t('leadGradeLoadFailed')} announce={t('leadGradeLoadFailed')} announcePolite action={retry} />
        : !graded ? <InlineState kind="empty" message={t('leadNotGradedBody')} />
        : (
          <div className="u-grid u-gap-3">
            <p className="u-m-0">
              <strong className="u-fs-18">{t('leadBandScore', { band: grade.band, score: formatNumber(grade.score ?? 0) })}</strong>{' '}
              <span className="u-fs-13 muted">
                {[
                  grade.modelId === 'v0' ? t('leadModelBuiltIn') : t('leadModel', { model: grade.modelId, version: grade.modelVersion }),
                  grade.computedAt ? t('leadGradedAt', { when: formatDateTime(grade.computedAt) }) : '',
                ].filter(Boolean).join(' · ')}
              </span>
            </p>
            {explained.stale ? <Notice variant="info" announce={t('leadGradeStale')}>{t('leadGradeStale')}</Notice> : null}
            {grade.truncated ? <p className="u-m-0 u-fs-13 muted">{t('leadGradeTruncated')}</p> : null}
            <TableScroll label={t('leadSignalsCaption')}>
              <table className="data-table">
                <caption className="visually-hidden">{t('leadSignalsCaption')}</caption>
                <thead><tr><th scope="col">{t('leadColSignal')}</th><th scope="col">{t('leadColCount')}</th><th scope="col">{t('leadColPoints')}</th></tr></thead>
                <tbody>
                  {explained.signals.map((s) => {
                    const part = grade.parts?.[s.signalId];
                    return (
                      <tr key={s.signalId}>
                        <th scope="row">{t(`leadSignal_${s.signalId.replace(/[.-]/g, '_')}`, { defaultValue: s.label })}</th>
                        <td>{part ? formatNumber(part.raw) : t('leadNotReported')}</td>
                        <td>{part ? formatNumber(part.weighted) : t('leadNotReported')}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </TableScroll>
          </div>
        )}

      {typeof explained === 'object' && explained.criteria.length > 0 ? (
        <div className="u-grid u-gap-1">
          <h3 className="u-m-0 u-fs-15">{t('leadCriteria')}</h3>
          <ul className="u-list-plain u-grid u-gap-1">
            {explained.criteria.map((c) => (
              <li key={c.criterionId}>
                <span className="u-fw-500">{c.label}</span>{' '}
                <span className="muted">
                  {c.answer === null ? t('leadCriterionNoAnswer')
                    : [typeof c.answer === 'number' ? formatNumber(c.answer) : c.answer, t(c.met === null ? 'leadCriterionNotScored' : c.met ? 'leadCriterionMet' : 'leadCriterionNotMet')].join(' · ')}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="u-grid u-gap-1">
        <h3 className="u-m-0 u-fs-15">{t('leadRouting')}</h3>
        {routing === 'loading' ? <InlineState kind="loading" message={t('leadRoutingLoading')} />
          : routing === 'failed' ? <InlineState kind="failed" message={t('leadRoutingFailed')} announce={t('leadRoutingFailed')} announcePolite action={retry} />
          : routing === 'none' ? <p className="u-m-0 muted">{t('leadRoutingNone')}</p>
          : (
            <>
              <p className="u-m-0">
                {routing.chosen
                  ? t('leadRoutedTo', { name: nameOf(routing.chosen), when: formatDateTime(routing.decidedAt), how: t(`leadStrategy_${(routing.strategy ?? '').replace('-', '_')}`, { defaultValue: routing.strategy ?? '' }) })
                  : t('leadRoutedNobody', { when: formatDateTime(routing.decidedAt) })}
                {routing.policyVersion !== null ? <span className="muted"> {t('leadPolicyVersion', { version: routing.policyVersion })}</span> : null}
              </p>
              {routing.skipped.length > 0 ? (
                <ul className="u-list-plain u-fs-13 muted">
                  {routing.skipped.map((s, i) => <li key={`${s.subject}-${i}`}>{t(`leadSkipped_${s.reason}`, { name: nameOf(s.subject) })}</li>)}
                </ul>
              ) : null}
            </>
          )}
      </div>
    </section>
  );
}
