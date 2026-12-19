/**
 * Campaign Studio INT-01 — import historical results from a file, with a check before
 * anything is saved.
 *
 * The dialog used to take pasted text and save it in one step, so a wrong column match
 * or a file of bad dates was found only afterwards, in the totals. Now: choose a file
 * (or paste), optionally name the platform's export format, CHECK it, read what would
 * happen (new rows, rows that replace stored ones, rows skipped and why, and which
 * column was read as which field), then import.
 *
 * The check is the server's own import run with `dryRun` (`performanceService.importCsv`),
 * not a second parser here, so the preview cannot disagree with the import. Any change
 * to the file, the platform or the format clears the check.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Modal } from '../../ui/Modal.js';
import { Notice } from '../../ui/Notice.js';
import { Field, SelectField, TextareaField } from '../../ui/Field.js';
import { formatNumber } from '../../i18n/format.js';
import { importCsv, previewCsv, AD_PLATFORMS, type AdPlatform, type ImportResult } from './campaignConnectorsClient.js';

/** The server reads the whole file in one request; past this a paste or upload is refused
 *  here with a reason instead of failing as a generic request error. */
export const MAX_IMPORT_BYTES = 1_000_000;
/** The fields a column can be read as, in the order they are listed. */
const FIELDS = ['platform', 'campaignName', 'adSet', 'date', 'spend', 'impressions', 'clicks', 'conversions', 'revenue', 'currency'] as const;
const SHOWN_ISSUES = 8;

/** `File.text()` where the browser has it, `FileReader` where it does not. */
function readText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsText(file);
  });
}

export function ImportModal({ orgId, onClose, onDone, onError }: { orgId: string; onClose: () => void; onDone: (r: ImportResult) => void; onError: (m: string) => void }): JSX.Element {
  const { t } = useTranslation('campaign-connectors');
  const [csv, setCsv] = useState('');
  const [fileName, setFileName] = useState('');
  const [fileError, setFileError] = useState('');
  const [platform, setPlatform] = useState<AdPlatform>('google');
  const [preset, setPreset] = useState<AdPlatform | ''>('');
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [checkFailed, setCheckFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  // Every input change invalidates the check: the preview must describe what Import sends.
  const changed = (): void => { setPreview(null); setCheckFailed(false); };
  const tooLarge = new Blob([csv]).size > MAX_IMPORT_BYTES;

  const onFile = async (file: File | undefined): Promise<void> => {
    changed();
    setFileError('');
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) { setFileName(''); setFileError(t('importFileTooLarge')); return; }
    try { setCsv(await readText(file)); setFileName(file.name); }
    catch { setFileName(''); setFileError(t('importFileUnreadable')); }
  };

  const check = async (): Promise<void> => {
    setBusy(true); setCheckFailed(false);
    try { setPreview(await previewCsv(orgId, csv, platform, preset || undefined)); }
    catch { setPreview(null); setCheckFailed(true); }
    finally { setBusy(false); }
  };
  const submit = async (): Promise<void> => {
    setBusy(true);
    try { onDone(await importCsv(orgId, csv, platform, preset || undefined)); }
    catch (e) { onError(e instanceof Error ? e.message : t('actionFailed')); setBusy(false); }
  };

  const ready = csv.trim() !== '' && !tooLarge;
  const willSave = preview ? preview.imported + preview.deduped : 0;
  const mapped = preview?.mapping ? FIELDS.filter((f) => preview.mapping?.[f]) : [];
  const usedHeaders = new Set(mapped.map((f) => preview?.mapping?.[f]));
  const unused = (preview?.headers ?? []).filter((h) => !usedHeaders.has(h));

  return (
    <Modal label={t('importCsv')} onClose={onClose} showClose>
      <h2 className="u-mt-0">{t('importCsv')}</h2>
      <p className="muted">{t('importHint')}</p>
      <form onSubmit={(e) => { e.preventDefault(); if (!ready || busy) return; void (preview && willSave > 0 ? submit() : check()); }}>
        <Field label={t('importFile')} help={fileName ? t('importFileChosen', { name: fileName }) : t('importFileHelp')}>
          {(w) => <input {...w} type="file" accept=".csv,text/csv,text/plain" onChange={(e) => void onFile(e.target.files?.[0])} />}
        </Field>
        {fileError ? <Notice variant="warning" announce={fileError}>{fileError}</Notice> : null}
        <SelectField label={t('importPreset')} help={t('importPresetHelp')} value={preset} onChange={(e) => { changed(); setPreset(e.target.value as AdPlatform | ''); }}>
          <option value="">{t('importPresetAuto')}</option>
          {AD_PLATFORMS.map((p) => <option key={p} value={p}>{t(`platform_${p}`, { defaultValue: p })}</option>)}
        </SelectField>
        <SelectField label={t('defaultPlatform')} value={platform} onChange={(e) => { changed(); setPlatform(e.target.value as AdPlatform); }}>
          {AD_PLATFORMS.map((p) => <option key={p} value={p}>{t(`platform_${p}`, { defaultValue: p })}</option>)}
        </SelectField>
        <TextareaField label={t('csvLabel')} help={t('csvHelp')} value={csv} rows={6}
          {...(tooLarge ? { error: t('importFileTooLarge') } : {})}
          onChange={(e) => { changed(); setFileName(''); setCsv(e.target.value); }} required />

        {checkFailed ? <Notice variant="error" announce={t('importCheckFailed')}>{t('importCheckFailed')}</Notice> : null}
        {preview ? (
          <div data-testid="import-preview">
            <Notice variant={willSave === 0 || preview.invalid > 0 ? 'warning' : 'info'}>
              {willSave === 0
                ? t('importPreviewNothing', { invalid: formatNumber(preview.invalid) })
                : t('importPreviewSummary', { imported: formatNumber(preview.imported), deduped: formatNumber(preview.deduped), invalid: formatNumber(preview.invalid) })}
              {preview.issues.length > 0 ? (
                <ul className="u-m-0 u-mt-1 u-fs-13">
                  {preview.issues.slice(0, SHOWN_ISSUES).map((i, idx) => (
                    <li key={idx}>{i.row > 0 ? `${t(i.severity === 'error' ? 'importIssueError' : 'importIssueWarning', { row: i.row })} ` : ''}{i.message}</li>
                  ))}
                  {preview.issues.length > SHOWN_ISSUES ? <li>{t('importMoreIssues', { count: preview.issues.length - SHOWN_ISSUES })}</li> : null}
                </ul>
              ) : null}
            </Notice>
            {mapped.length > 0 ? (
              <>
                <p className="u-label-sm u-mb-1 u-mt-2">{t('importColumnsTitle')}</p>
                <ul className="u-m-0 u-fs-13" data-testid="import-columns">
                  {mapped.map((f) => <li key={f}>{t('importColumnRow', { field: t(`importField_${f}`), column: preview.mapping?.[f] ?? '' })}</li>)}
                </ul>
                {unused.length > 0 ? <p className="u-fs-13 muted u-mt-1 u-mb-0" data-testid="import-unused">{t('importColumnsUnused', { columns: unused.join(', ') })}</p> : null}
              </>
            ) : null}
          </div>
        ) : null}

        <div className="action-bar u-flex u-gap-2 u-justify-end">
          <Button variant="secondary" size="sm" onClick={onClose}>{t('common:cancel')}</Button>
          {preview && willSave > 0
            ? <Button type="submit" variant="primary" size="sm" disabled={!ready || busy}>{t('import')}</Button>
            : <Button type="submit" variant="primary" size="sm" disabled={!ready || busy}>{t('importCheck')}</Button>}
        </div>
      </form>
    </Modal>
  );
}
