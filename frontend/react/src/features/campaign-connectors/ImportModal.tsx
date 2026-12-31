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
 *
 * ADR-1304 D1 — a wrong column match is corrected here: each field is a select of the
 * file's own headers. A change runs the same check with the corrected match, and Import
 * sends the match the check used. One column serves one field: choosing a column another
 * field was using moves it, and the other field says so.
 */
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Modal } from '../../ui/Modal.js';
import { Notice } from '../../ui/Notice.js';
import { Field, SelectField, TextareaField } from '../../ui/Field.js';
import { announce } from '../../ui/announce.js';
import { formatNumber } from '../../i18n/format.js';
import { importCsv, previewCsv, AD_PLATFORMS, type AdPlatform, type ImportResult } from './campaignConnectorsClient.js';

/** The server reads the whole file in one request; past this a paste or upload is refused
 *  here with a reason instead of failing as a generic request error. */
export const MAX_IMPORT_BYTES = 1_000_000;
/** The fields a column can be read as, in the order they are listed. */
const FIELDS = ['platform', 'campaignName', 'adSet', 'date', 'spend', 'impressions', 'clicks', 'conversions', 'revenue', 'currency'] as const;
const SHOWN_ISSUES = 8;
type ColumnField = (typeof FIELDS)[number];
/** The file's headers and which one is read as which field, as the last check used them. */
interface Columns { headers: string[]; mapping: NonNullable<ImportResult['mapping']> }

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
  const [columns, setColumns] = useState<Columns | null>(null);
  // The column that was just taken from a field, so that field can say where it went.
  const [moved, setMoved] = useState<{ from: ColumnField; column: string } | null>(null);
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const busy = checking || saving;
  // Only the newest check may answer: an earlier one describes inputs that have changed.
  const checkSeq = useRef(0);

  // Every input change invalidates the check: the preview must describe what Import sends.
  const changed = (): void => { checkSeq.current += 1; setChecking(false); setPreview(null); setCheckFailed(false); };
  // Another file or export format has other columns, so the match starts again too.
  const columnsChanged = (): void => { changed(); setColumns(null); setMoved(null); };
  const tooLarge = new Blob([csv]).size > MAX_IMPORT_BYTES;

  const onFile = async (file: File | undefined): Promise<void> => {
    columnsChanged();
    setFileError('');
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) { setFileName(''); setFileError(t('importFileTooLarge')); return; }
    try {
      const text = await readText(file);
      columnsChanged(); // a check started while the file was being read was for the old text
      setCsv(text); setFileName(file.name);
    }
    catch { setFileName(''); setFileError(t('importFileUnreadable')); }
  };

  const check = async (using = columns): Promise<void> => {
    checkSeq.current += 1;
    const seq = checkSeq.current;
    setChecking(true); setCheckFailed(false);
    try {
      const result = await previewCsv(orgId, csv, platform, preset || undefined, using?.mapping);
      if (seq !== checkSeq.current) return;
      setPreview(result);
      if (result.headers && result.mapping) setColumns({ headers: result.headers, mapping: result.mapping });
    } catch {
      if (seq !== checkSeq.current) return;
      setPreview(null); setCheckFailed(true);
    }
    setChecking(false);
  };
  const matchColumn = (field: ColumnField, column: string): void => {
    if (!columns) return;
    const mapping = { ...columns.mapping };
    const from = column ? FIELDS.find((f) => f !== field && mapping[f] === column) : undefined;
    if (from) { delete mapping[from]; announce(t('importColumnMoved', { column, field: t(`importField_${field}`) })); }
    if (column) mapping[field] = column; else delete mapping[field];
    const next = { ...columns, mapping };
    setMoved(from ? { from, column } : null);
    setColumns(next);
    void check(next);
  };
  const submit = async (): Promise<void> => {
    setSaving(true);
    try { onDone(await importCsv(orgId, csv, platform, preset || undefined, columns?.mapping)); }
    catch (e) { onError(e instanceof Error ? e.message : t('actionFailed')); setSaving(false); }
  };

  const ready = csv.trim() !== '' && !tooLarge;
  const willSave = preview ? preview.imported + preview.deduped : 0;
  const headers = [...new Set(columns?.headers ?? [])].filter((h) => h !== '');
  const usedHeaders = new Set(Object.values(columns?.mapping ?? {}));
  const unused = headers.filter((h) => !usedHeaders.has(h));
  const movedTo = moved ? FIELDS.find((f) => columns?.mapping[f] === moved.column) : undefined;

  return (
    <Modal label={t('importCsv')} onClose={onClose} showClose>
      <h2 className="u-mt-0">{t('importCsv')}</h2>
      <p className="muted">{t('importHint')}</p>
      <form onSubmit={(e) => { e.preventDefault(); if (!ready || busy) return; void (preview && willSave > 0 ? submit() : check()); }}>
        <Field label={t('importFile')} help={fileName ? t('importFileChosen', { name: fileName }) : t('importFileHelp')}>
          {(w) => <input {...w} type="file" accept=".csv,text/csv,text/plain" onChange={(e) => void onFile(e.target.files?.[0])} />}
        </Field>
        {fileError ? <Notice variant="warning" announce={fileError}>{fileError}</Notice> : null}
        <SelectField label={t('importPreset')} help={t('importPresetHelp')} value={preset} onChange={(e) => { columnsChanged(); setPreset(e.target.value as AdPlatform | ''); }}>
          <option value="">{t('importPresetAuto')}</option>
          {AD_PLATFORMS.map((p) => <option key={p} value={p}>{t(`platform_${p}`, { defaultValue: p })}</option>)}
        </SelectField>
        <SelectField label={t('defaultPlatform')} value={platform} onChange={(e) => { changed(); setPlatform(e.target.value as AdPlatform); }}>
          {AD_PLATFORMS.map((p) => <option key={p} value={p}>{t(`platform_${p}`, { defaultValue: p })}</option>)}
        </SelectField>
        <TextareaField label={t('csvLabel')} help={t('csvHelp')} value={csv} rows={6}
          {...(tooLarge ? { error: t('importFileTooLarge') } : {})}
          onChange={(e) => { columnsChanged(); setFileName(''); setCsv(e.target.value); }} required />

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
          </div>
        ) : null}
        {headers.length > 0 ? (
          <fieldset className="u-fieldset-bare u-mt-2" data-testid="import-columns">
            <legend className="u-label-sm u-mb-1">{t('importColumnsTitle')}</legend>
            <p className="u-fs-13 muted u-mt-0">{t('importColumnsHelp')}</p>
            <div className="u-grid-2">
              {FIELDS.map((f) => (
                <SelectField key={f} label={t(`importField_${f}`)} value={columns?.mapping[f] ?? ''} disabled={saving}
                  {...(moved?.from === f && movedTo ? { help: t('importColumnMoved', { column: moved.column, field: t(`importField_${movedTo}`) }) } : {})}
                  onChange={(e) => matchColumn(f, e.target.value)}>
                  <option value="">{t('importColumnNone')}</option>
                  {headers.map((h) => <option key={h} value={h}>{h}</option>)}
                </SelectField>
              ))}
            </div>
            {unused.length > 0 ? <p className="u-fs-13 muted u-mt-1 u-mb-0" data-testid="import-unused">{t('importColumnsUnused', { columns: unused.join(', ') })}</p> : null}
          </fieldset>
        ) : null}

        <div className="action-bar u-flex u-gap-2 u-justify-end">
          <Button variant="secondary" size="sm" onClick={onClose}>{t('common:cancel')}</Button>
          {preview && willSave > 0
            ? <Button type="submit" variant="primary" size="sm" disabled={!ready || busy}>{t(checking ? 'importChecking' : 'import')}</Button>
            : <Button type="submit" variant="primary" size="sm" disabled={!ready || busy}>{t(checking ? 'importChecking' : 'importCheck')}</Button>}
        </div>
      </form>
    </Modal>
  );
}
