/**
 * ADR 0957 P1 — the internal review view for client reports: the client's
 * definitions, local draft computation and the workflow-backed review action.
 * Each frozen draft shows its figures' sources. Publication follows the
 * workflow's scoped approval; portal delivery remains P2.
 *
 * Lazy (own chunk). Renders nothing when client reports are off for the
 * workspace. A failed read is said with a retry, never shown as "no reports".
 * A figure with no value reads "Not available", never 0, and every source's
 * window is stated: the sources are not filtered to the report period.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { copyToClipboard } from '../../ui/copyToClipboard.js';
import { InlineState } from '../../ui/InlineState.js';
import { Notice } from '../../ui/Notice.js';
import { SelectField, TextField } from '../../ui/Field.js';
import { formatDateTime } from '../../i18n/format.js';
import { ReportFiguresTable } from './reportFigures.js';
import { CampaignOpsError } from './campaignOpsClient.js';
import {
  computeReport, createDefinition, deleteDefinition, listDefinitions, listReports, sendReportForReview, sendReportLinks, withdrawReport,
  type ClientReport, type ReportDefinition, type ReportPeriodKind, type SentReportLink,
} from './reportsClient.js';

type Load = { kind: 'loading' } | { kind: 'off' } | { kind: 'failed' } | { kind: 'ready'; definitions: ReportDefinition[]; reports: ClientReport[] };
type TFn = ReturnType<typeof useTranslation>['t'];

function isOff(e: unknown): boolean {
  return e instanceof CampaignOpsError && e.status === 404 && /not enabled/i.test(e.message);
}

function ReportView({ report, t, orgId, onChanged }: { report: ClientReport; t: TFn; orgId: string; onChanged: () => Promise<void> }): JSX.Element {
  return (
    <div className="u-mt-3">
      <p className="u-fs-13 u-mt-0">
        <span className="chip chip--muted">{t(`reportsStatus_${report.status}`)}</span>{' '}
        {t('reportsPeriodRange', { start: report.periodStart, end: report.periodEnd })} · {t('reportsFingerprint')} <code title={report.snapshotHash}>{report.snapshotHash.slice(0, 10)}</code>
      </p>
      <ReportFiguresTable metrics={report.snapshot.metrics} title={report.title} />
      {report.status === 'published' ? <PublishedReportActions orgId={orgId} report={report} t={t} onChanged={onChanged} /> : null}
    </div>
  );
}

/** The reasons the server gives for refusing to send; anything else is a plain failure. */
const SEND_REASONS = ['portal_off', 'client_inactive', 'report_not_published', 'no_client_contact'];

/**
 * ANL-14 — what can be done with a PUBLISHED report: send it to the client's
 * contacts, or withdraw it. The server built both in ADR 0957 P2; no screen
 * called them. A link is returned once, so a contact who was not emailed keeps a
 * "Copy link" button until the section is closed.
 */
function PublishedReportActions({ orgId, report, t, onChanged }: { orgId: string; report: ClientReport; t: TFn; onChanged: () => Promise<void> }): JSX.Element {
  const [busy, setBusy] = useState<'send' | 'withdraw' | null>(null);
  const [links, setLinks] = useState<SentReportLink[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [withdrawError, setWithdrawError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const send = async (): Promise<void> => {
    setBusy('send'); setError(null);
    try {
      const sent = await sendReportLinks(orgId, report.reportId);
      if (alive.current) setLinks(sent);
    } catch (e) {
      if (!alive.current) return;
      const reason = e instanceof CampaignOpsError ? e.reason : undefined;
      setError(reason && SEND_REASONS.includes(reason) ? t(`reportsSendRefused_${reason}`) : e instanceof CampaignOpsError && e.status === 403 ? t('reportsSendForbidden') : t('reportsSendLinksFailed'));
    } finally { if (alive.current) setBusy(null); }
  };
  const withdraw = async (): Promise<void> => {
    setBusy('withdraw'); setWithdrawError(null);
    try {
      await withdrawReport(orgId, report.reportId);
      if (!alive.current) return;
      setConfirming(false); setLinks(null);
      await onChanged();
    } catch (e) {
      if (alive.current) setWithdrawError(e instanceof CampaignOpsError && e.status === 403 ? t('reportsWithdrawForbidden') : t('reportsWithdrawFailed'));
    } finally { if (alive.current) setBusy(null); }
  };

  return (
    <div className="u-mt-2" data-testid="report-actions">
      <div className="action-bar u-flex u-gap-2">
        <Button variant="secondary" size="sm" disabled={busy !== null} onClick={() => void send()}>{t(links ? 'reportsSendAgain' : 'reportsSendToClient')}</Button>
        <Button variant="quiet" size="sm" disabled={busy !== null} onClick={() => { setWithdrawError(null); setConfirming(true); }}>{t('reportsWithdraw')}</Button>
      </div>
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
      {links ? (
        <div className="u-mt-2">
          <Notice variant="success" announce={t('reportsLinksSent', { count: links.length })}>{t('reportsLinksSent', { count: links.length })}</Notice>
          <ul className="u-m-0 u-fs-13" aria-label={t('reportsLinksListLabel')}>
            {links.map((l) => (
              <li key={l.collaboratorId} data-testid="report-link">
                {l.displayName} ({l.email}) · {l.emailed ? t('reportsLinkEmailed') : t('reportsLinkNotEmailed')}
                {l.expiresAt ? <> · {t('reportsLinkExpires', { when: formatDateTime(l.expiresAt) })}</> : null}{' '}
                <Button variant="link" aria-label={t('reportsCopyLinkAria', { name: l.displayName })} onClick={() => void copyToClipboard(l.url, t('reportsLinkCopied'))}>{t('reportsCopyLink')}</Button>
              </li>
            ))}
          </ul>
          <p className="muted u-fs-12 u-mb-0">{t('reportsLinksOnce')}</p>
        </div>
      ) : null}
      {confirming ? (
        <ConfirmDialog
          title={t('reportsWithdrawTitle')}
          body={t('reportsWithdrawBody')}
          confirmLabel={t('reportsWithdraw')}
          danger
          busy={busy === 'withdraw'}
          {...(withdrawError ? { error: withdrawError } : {})}
          onConfirm={() => void withdraw()}
          onCancel={() => setConfirming(false)}
        />
      ) : null}
    </div>
  );
}

export function ClientReportsSection({ orgId }: { orgId: string }): JSX.Element | null {
  return <ClientReportsForOrg key={orgId} orgId={orgId} />;
}

function ClientReportsForOrg({ orgId }: { orgId: string }): JSX.Element | null {
  const { t } = useTranslation('campaign-ops');
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [title, setTitle] = useState('');
  const [period, setPeriod] = useState<ReportPeriodKind>('month');

  const refresh = useCallback(async () => {
    try {
      const [definitions, reports] = await Promise.all([listDefinitions(orgId), listReports(orgId)]);
      setLoad({ kind: 'ready', definitions, reports });
    } catch (e) { setLoad(isOff(e) ? { kind: 'off' } : { kind: 'failed' }); }
  }, [orgId]);
  useEffect(() => { setLoad({ kind: 'loading' }); void refresh(); }, [refresh]);

  const create = async (): Promise<void> => {
    if (!title.trim()) { setError(t('reportsTitleRequired')); return; }
    setBusy('create'); setError(null);
    try {
      await createDefinition(orgId, { title: title.trim(), sections: [{ kind: 'kpi' }, { kind: 'attribution' }], period: { kind: period, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } });
      setTitle(''); await refresh();
    } catch (e) { setError(e instanceof Error && e.message ? e.message : t('reportsCreateFailed')); } finally { setBusy(null); }
  };
  const compute = async (definitionId: string): Promise<void> => {
    setBusy(definitionId); setError(null);
    try { const r = await computeReport(orgId, definitionId); setOpen(r.reportId); await refresh(); }
    catch (e) { setError(e instanceof Error && e.message ? e.message : t('reportsComputeFailed')); } finally { setBusy(null); }
  };

  // ADR 0957 D2 — the gated path: the report waits in the approvals inbox under
  // the client's review policy and publishes once approved.
  const sendForReview = async (definitionId: string): Promise<void> => {
    setBusy(definitionId); setError(null); setSent(null);
    try {
      await sendReportForReview(orgId, definitionId);
      if (!mounted.current) return;
      setSent(definitionId); await refresh();
    } catch (e) { if (mounted.current) setError(e instanceof Error && e.message ? e.message : t('reportsSendFailed')); }
    finally { if (mounted.current) setBusy(null); }
  };

  const [deleting, setDeleting] = useState<ReportDefinition | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const remove = async (d: ReportDefinition): Promise<void> => {
    setBusy(d.definitionId); setDeleteError(null);
    try {
      await deleteDefinition(orgId, d.definitionId);
      if (!mounted.current) return;
      setDeleting(null); await refresh();
    } catch (e) {
      if (mounted.current) setDeleteError(e instanceof CampaignOpsError && e.status === 403 ? t('reportsDeleteForbidden') : t('reportsDeleteFailed'));
    } finally { if (mounted.current) setBusy(null); }
  };

  const reportList = (reports: ClientReport[], titled = false): JSX.Element => (
    <ul className="u-m-0">
      {reports.map((r) => (
        <li key={r.reportId} className="u-fs-13">
          {titled ? <>{r.title} · </> : null}
          <Button variant="link" aria-expanded={open === r.reportId} onClick={() => setOpen(open === r.reportId ? null : r.reportId)}>
            {t('reportsComputedAt', { when: formatDateTime(r.generatedAt) })}
          </Button>
          {open === r.reportId ? <ReportView report={r} t={t} orgId={orgId} onChanged={refresh} /> : null}
        </li>
      ))}
    </ul>
  );
  // Issued reports outlive their definition, so they need a place of their own.
  const kept = load.kind === 'ready' ? load.reports.filter((r) => !load.definitions.some((d) => d.definitionId === r.definitionId)) : [];

  if (load.kind === 'off') return null;
  return (
    <section className="surface-card" aria-labelledby="campaign-ops-reports">
      <h3 id="campaign-ops-reports" className="u-mt-0 u-fs-15">{t('reportsHeading')}</h3>
      <p className="muted u-fs-13 u-mt-0">{t('reportsIntro')}</p>
      {load.kind === 'loading' ? <InlineState kind="loading" message={t('reportsLoading')} /> : null}
      {load.kind === 'failed' ? (
        <InlineState kind="failed" announce={t('reportsLoadFailed')} announcePolite message={t('reportsLoadFailed')}
          action={<Button variant="secondary" size="sm" onClick={() => void refresh()}>{t('reportsRetry')}</Button>} />
      ) : null}
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
      {sent ? <Notice variant="success" announce={t('reportsSentForReview')}>{t('reportsSentForReview')}</Notice> : null}
      {load.kind === 'ready' ? (
        <>
          <div className="action-bar u-flex u-items-center u-gap-2 u-mb-2">
            <TextField label={t('reportsNewTitle')} value={title} onChange={(e) => setTitle(e.target.value)} className="u-mb-0" />
            <SelectField label={t('reportsPeriodLabel')} value={period} onChange={(e) => setPeriod(e.target.value as ReportPeriodKind)} className="u-mb-0">
              <option value="month">{t('reportsPeriod_month')}</option>
              <option value="week">{t('reportsPeriod_week')}</option>
            </SelectField>
            <Button variant="secondary" size="sm" disabled={busy !== null} onClick={() => void create()}>{t('reportsCreate')}</Button>
          </div>
          {load.definitions.length === 0 ? <p className="muted u-mb-0">{t('reportsEmpty')}</p> : (
            <ul className="u-m-0">
              {load.definitions.map((d) => {
                const reports = load.reports.filter((r) => r.definitionId === d.definitionId);
                return (
                  <li key={d.definitionId} className="u-mb-3">
                    <span className="u-fw-600">{d.title}</span>{' '}
                    <span className="chip chip--muted">{t('reportsVersion', { version: d.version })}</span>{' '}
                    <Button variant="link" disabled={busy !== null} onClick={() => void compute(d.definitionId)}>{t('reportsCompute')}</Button>{' '}
                    <Button variant="link" disabled={busy !== null} onClick={() => void sendForReview(d.definitionId)}>{t('reportsSendForReview')}</Button>{' '}
                    <Button variant="link" disabled={busy !== null} aria-label={t('reportsDeleteAria', { title: d.title })} onClick={() => { setDeleteError(null); setDeleting(d); }}>{t('reportsDelete')}</Button>
                    {reports.length > 0 ? reportList(reports) : null}
                  </li>
                );
              })}
            </ul>
          )}
          {kept.length > 0 ? (
            <div className="u-mt-3" role="group" aria-labelledby="campaign-ops-reports-kept">
              <h4 id="campaign-ops-reports-kept" className="u-m-0 u-fs-13">{t('reportsKeptHeading')}</h4>
              {reportList(kept, true)}
            </div>
          ) : null}
        </>
      ) : null}
      {deleting ? (
        <ConfirmDialog
          title={t('reportsDeleteTitle', { title: deleting.title })}
          body={t('reportsDeleteBody')}
          confirmLabel={t('reportsDelete')}
          danger
          busy={busy === deleting.definitionId}
          {...(deleteError ? { error: deleteError } : {})}
          onConfirm={() => void remove(deleting)}
          onCancel={() => setDeleting(null)}
        />
      ) : null}
    </section>
  );
}
