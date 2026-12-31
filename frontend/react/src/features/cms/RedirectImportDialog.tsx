/** ADR 1315 — many redirects from a file. What each line would do is shown before any is saved. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '../../i18n/format.js';
import { Button } from '../../ui/Button.js';
import { DataTable, type DataColumn } from '../../ui/DataTable.js';
import { Field, TextareaField } from '../../ui/Field.js';
import { Modal } from '../../ui/Modal.js';
import { Notice } from '../../ui/Notice.js';
import { decoded, importRedirects, reasonKey, redirectErrorKey, redirectErrorPlace, textOfFile, type RedirectImport, type RedirectImportRow } from './redirectClient.js';
import { CmsApiError } from './cmsClient.js';

const TONE: Record<RedirectImportRow['outcome'], string> = { add: 'chip--success', change: 'chip--warning', same: 'chip--muted', refused: 'chip--danger', failed: 'chip--danger' };
const ORDER: readonly RedirectImportRow['outcome'][] = ['failed', 'refused', 'change', 'add', 'same'];

export function RedirectImportDialog({ orgId, onClose, onLoaded }: { orgId: string; onClose: () => void; onLoaded: () => void }): JSX.Element {
  const { t } = useTranslation('cms');
  const [csv, setCsv] = useState('');
  const [plan, setPlan] = useState<RedirectImport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (agreed?: string): Promise<void> => {
    setBusy(true); setError(null);
    try {
      const out = await importRedirects(orgId, csv, agreed);
      setPlan(out);
      if (out.applied) onLoaded();
    } catch (e) {
      setError(t(redirectErrorKey(e), redirectErrorPlace(e)));
      // The site changed since the preview: show the new one, and load nothing.
      if (e instanceof CmsApiError && e.details?.reason === 'plan_changed') await importRedirects(orgId, csv).then(setPlan, () => setPlan(null));
    } finally { setBusy(false); }
  };
  const read = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    try { setCsv(textOfFile(await file.arrayBuffer())); setError(null); } catch { setError(t('redirectFileUnreadable')); }
  };
  const count = (o: RedirectImportRow['outcome']): number => plan?.rows.filter((r) => r.outcome === o).length ?? 0;
  const work = count('add') + count('change');
  const kind = (status: 301 | 302): string => t(status === 302 ? 'redirectKindNow' : 'redirectKindGood');
  const say = (r: RedirectImportRow): string => [
    r.outcome === 'refused' ? t(reasonKey(r.reason)) : r.outcome === 'failed' ? t('redirectReason_stale') : '',
    r.was ? t('redirectWas', { to: r.was }) : '',
    r.wasStatus ? t('redirectWasKind', { kind: kind(r.wasStatus) }) : '',
    r.straightTo ? t('redirectStraightTo', { to: r.straightTo }) : '',
    r.problem ? t(`redirectProblem_${r.problem}`) : '',
    r.outside ? t('redirectOutsideNote') : '',
  ].filter(Boolean).join(' ');
  const columns: DataColumn<RedirectImportRow>[] = [
    { key: 'line', header: t('redirectLine'), align: 'right', render: (r) => formatNumber(r.line) },
    { key: 'from', header: t('redirectFrom'), rowHeader: true, cellClassName: 'stack-end', render: (r) => (r.savedAs
      ? <span className="u-grid u-break-anywhere">{decoded(r.savedAs)}<span className="muted u-fs-13">{t('redirectInFile', { from: r.from })}</span></span>
      : <span className="u-break-anywhere">{r.from || '—'}</span>) },
    { key: 'to', header: t('redirectTo'), cellClassName: 'stack-end', render: (r) => <span className="u-break-anywhere">{r.to || '—'}</span> },
    { key: 'kind', header: t('redirectKind'), cellClassName: 'stack-end', render: (r) => (r.status ? kind(r.status) : '—') },
    { key: 'outcome', header: t('redirectResult'), cellClassName: 'stack-end', render: (r) => (
      <span className="u-grid u-gap-1">
        <span><span className={`chip ${TONE[r.outcome]}`}>{t(`redirectOutcome_${plan?.applied ? 'done_' : ''}${r.outcome}`)}</span></span>
        {say(r) ? <span className="u-fs-13">{say(r)}</span> : null}
      </span>
    ) },
  ];
  const summary = plan ? ORDER.filter((o) => count(o) > 0).map((o) => t(`redirectCount_${o}`, { count: count(o), n: formatNumber(count(o)) })).join(' · ') : '';
  return (
    <Modal onClose={busy ? () => undefined : onClose} label={t('redirectLoadFile')} className="surface-card hire-modal cms-picker" showClose>
      <div className="u-grid u-gap-3" aria-busy={busy || undefined}>
        <h2 className="u-fs-16 u-m-0">{t('redirectLoadFile')}</h2>
        {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
        {!plan ? (
          <form className="u-grid u-gap-3" onSubmit={(e) => { e.preventDefault(); void run(); }}>
            <p className="u-m-0">{t('redirectFileHow')}</p>
            <Field label={t('redirectFile')} labelPlacement="above">{(w) => <input {...w} type="file" accept=".csv,.tsv,.txt,text/csv,text/plain" onChange={(e) => void read(e.target.files?.[0])} />}</Field>
            <TextareaField label={t('redirectFileText')} rows={8} spellCheck={false} placeholder={'from,to,type\n/old-page,/p/new-page,301\n/summer,/pricing,302'} value={csv} onChange={(e) => setCsv(e.target.value)} />
            <div className="action-bar u-justify-end">
              <Button variant="secondary" disabled={busy} onClick={onClose}>{t('releaseCancel')}</Button>
              <Button type="submit" variant="primary" disabled={busy || !csv.trim()}>{t(busy ? 'redirectChecking' : 'redirectPreview')}</Button>
            </div>
          </form>
        ) : (
          <>
            <p className="u-m-0" role="status">{t(plan.applied ? 'redirectLoaded' : 'redirectPreviewLede')} {summary}</p>
            {plan.skipped ? <p className="muted u-m-0 u-break-anywhere">{t('redirectSkipped', { text: plan.skipped })}</p> : null}
            <DataTable stack density="compact" caption={t('redirectPreviewCaption')} columns={columns} rowKey={(r) => String(r.line)}
              rows={[...plan.rows].sort((a, b) => ORDER.indexOf(a.outcome) - ORDER.indexOf(b.outcome) || a.line - b.line)} />
            <div className="action-bar u-justify-end">
              {plan.applied ? <Button variant="primary" onClick={onClose}>{t('common:close')}</Button> : (
                <>
                  <Button variant="secondary" disabled={busy} onClick={() => setPlan(null)}>{t('redirectBack')}</Button>
                  <Button variant="primary" disabled={busy || work === 0} onClick={() => void run(plan.plan)}>{t('redirectLoadCount', { count: work, n: formatNumber(work) })}</Button>
                </>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
