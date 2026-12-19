/**
 * The two dialogs that change folders and tags after a document was added (ADR 1250): one
 * document, and many at once. Both keep what was typed when a save fails, and say what was
 * and was not saved.
 *
 * Each takes a SNAPSHOT of the documents it was opened for. The list behind it can reload,
 * and a partly successful bulk save changes it, without moving the selection being edited.
 */
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { CheckboxField, SelectField } from '../../ui/Field.js';
import { Modal } from '../../ui/Modal.js';
import { FolderField, TagFields } from './DocumentLabelFields.js';
import { DateFields } from './DocumentDates.js';
import { datesChangeFrom, datesDraftHasProblem, draftDates } from './documentDateRules.js';
import type { BulkLabelChange, BulkLabelFailure, BulkLabelResult, KbDocument } from './kbClient.js';
import { labelActionError } from './kbUiHelpers.js';
import {
  TAG_GROUPS, changeFrom, draftHasProblem, draftOf, labelsFrom, optionsIn,
  type DocumentTags, type LabelChange, type LabelOptions,
} from './documentLabels.js';

function Actions({ saving, disabled, retry, onClose }: { saving: boolean; disabled: boolean; retry: boolean; onClose: () => void }): JSX.Element {
  const { t } = useTranslation('kb');
  return (
    <div className="action-bar u-justify-end">
      <Button variant="secondary" disabled={saving} onClick={onClose}>{t('common:cancel')}</Button>
      <Button variant="primary" type="submit" loading={saving} disabled={disabled}>{saving ? t('common:saving') : retry ? t('common:retry') : t('common:save')}</Button>
    </div>
  );
}

export function EditLabelsDialog({ document: doc, options, onSave, onClose }: {
  document: KbDocument;
  options: LabelOptions;
  /** Resolves once saved. The page applies the result and closes this dialog. */
  onSave: (change: LabelChange) => Promise<void>;
  onClose: () => void;
}): JSX.Element {
  const { t } = useTranslation('kb');
  const [draft, setDraft] = useState(() => draftOf(doc));
  // KNO-10 — the review and expiry dates are part of the same save.
  const [dates, setDates] = useState(() => draftDates(doc));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const labelChange = changeFrom(doc, draft);
  const datesChange = datesChangeFrom(doc, dates);
  const change: LabelChange | null = labelChange || datesChange ? { ...labelChange, ...datesChange } : null;
  const problem = draftHasProblem(draft) || datesDraftHasProblem(dates);
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!change || saving || problem) return;
    setSaving(true); setError(null);
    try { await onSave(change); }
    catch (err) { setError(labelActionError(err)); }
    finally { setSaving(false); }
  };
  return (
    <Modal label={t('editLabelsTitle', { title: doc.title })} onClose={() => { if (!saving) onClose(); }} error={error ?? undefined} errorAnnounce={error ?? undefined}>
      <form className="u-grid u-gap-3" onSubmit={(e) => void submit(e)}>
        <h2 className="u-fs-16 u-m-0">{t('editLabelsTitle', { title: doc.title })}</h2>
        <FolderField draft={draft} onChange={setDraft} options={options} disabled={saving} />
        <TagFields draft={draft} onChange={setDraft} options={options} disabled={saving} />
        <DateFields draft={dates} onChange={setDates} disabled={saving} />
        <Actions saving={saving} disabled={!change || problem} retry={error !== null} onClose={onClose} />
      </form>
    </Modal>
  );
}

type FolderAction = 'keep' | 'set' | 'clear';

export function BulkLabelsDialog({ documents, options, onSave, onClose }: {
  documents: KbDocument[];
  options: LabelOptions;
  /** Sends the change and applies whatever was updated. Rejects when nothing was sent. */
  onSave: (documentIds: string[], change: BulkLabelChange) => Promise<BulkLabelResult>;
  onClose: () => void;
}): JSX.Element {
  const { t } = useTranslation('kb');
  const [draft, setDraft] = useState(() => draftOf());
  const [folderAction, setFolderAction] = useState<FolderAction>('keep');
  const [remove, setRemove] = useState<DocumentTags>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The documents still to change; after a partial save, only the ones that failed. */
  const [targets, setTargets] = useState(documents);
  const [failed, setFailed] = useState<BulkLabelFailure[]>([]);

  const inUse = optionsIn(documents).tags;
  const added = labelsFrom({ ...draft, folder: '' })?.tags;
  const folder = folderAction === 'set' ? labelsFrom({ ...draftOf(), folder: draft.folder })?.folder : null;
  const change: BulkLabelChange = {
    ...(folderAction !== 'keep' && folder !== undefined ? { folder } : {}),
    ...(added ? { addTags: added } : {}),
    ...(TAG_GROUPS.some((g) => (remove[g]?.length ?? 0) > 0) ? { removeTags: remove } : {}),
  };
  // "Move to a folder" with no name typed is unfinished. It must not read as "clear".
  const unfinished = folderAction === 'set' && folder === undefined;
  const invalid = unfinished || Object.keys(change).length === 0 || draftHasProblem(folderAction === 'set' ? draft : { ...draft, folder: '' });

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (invalid || saving || targets.length === 0) return;
    setSaving(true); setError(null);
    try {
      const result = await onSave(targets.map((d) => d.documentId), change);
      setFailed(result.failed);
      if (result.failed.length > 0) {
        // A document that is gone cannot be retried; it stays listed so its absence is explained.
        const again = new Set(result.failed.filter((f) => f.reason !== 'not_found').map((f) => f.documentId));
        setTargets(targets.filter((d) => again.has(d.documentId)));
        setError(t('bulkLabelsPartial', { updated: result.updated.length, failed: result.failed.length }));
      }
    } catch (err) { setFailed([]); setError(labelActionError(err)); }
    finally { setSaving(false); }
  };
  const titleOf = (id: string): string => documents.find((d) => d.documentId === id)?.title ?? id;

  return (
    <Modal label={t('bulkLabelsTitle', { count: documents.length })} onClose={() => { if (!saving) onClose(); }} error={error ?? undefined} errorAnnounce={error ?? undefined}>
      <form className="u-grid u-gap-3" onSubmit={(e) => void submit(e)}>
        <h2 className="u-fs-16 u-m-0">{t('bulkLabelsTitle', { count: documents.length })}</h2>
        {failed.length > 0 ? (
          <ul className="u-m-0 u-fs-13">
            {failed.map((f) => <li key={f.documentId}>{titleOf(f.documentId)}: {t(`bulkFailed_${f.reason}`)}</li>)}
          </ul>
        ) : null}
        <SelectField label={t('bulkFolderAction')} value={folderAction} disabled={saving}
          onChange={(e) => { const v = e.target.value; setFolderAction(v === 'set' || v === 'clear' ? v : 'keep'); }}>
          <option value="keep">{t('bulkFolderKeep')}</option>
          <option value="set">{t('bulkFolderSet')}</option>
          <option value="clear">{t('bulkFolderClear')}</option>
        </SelectField>
        {folderAction === 'set' ? <FolderField draft={draft} onChange={setDraft} options={options} disabled={saving} /> : null}
        <div className="u-grid u-gap-2" role="group" aria-label={t('bulkAddTags')}>
          <h3 className="u-fs-14 u-m-0">{t('bulkAddTags')}</h3>
          <TagFields draft={draft} onChange={setDraft} options={options} disabled={saving} />
        </div>
        {TAG_GROUPS.some((g) => inUse[g].length > 0) ? (
          <div className="u-grid u-gap-2" role="group" aria-label={t('bulkRemoveTags')}>
            <h3 className="u-fs-14 u-m-0">{t('bulkRemoveTags')}</h3>
            {TAG_GROUPS.flatMap((g) => inUse[g].map((tag) => (
              <CheckboxField key={`${g}:${tag}`} label={t('bulkRemoveTag', { group: t(`tagGroup_${g}`), tag })} disabled={saving}
                checked={remove[g]?.includes(tag) === true}
                onChange={(e) => setRemove({ ...remove, [g]: e.target.checked ? [...(remove[g] ?? []), tag] : (remove[g] ?? []).filter((x) => x !== tag) })} />
            )))}
          </div>
        ) : null}
        <Actions saving={saving} disabled={invalid || targets.length === 0} retry={error !== null} onClose={onClose} />
      </form>
    </Modal>
  );
}
