/**
 * Campaign Studio KNO-01 — add many files to a collection at once, with each
 * file's own outcome.
 *
 * The picker took one file and reported through a toast, so twenty files meant
 * twenty rounds and a failure left no record of which file it was. Here a
 * selection becomes a list: every file shows waiting, uploading, added, or failed
 * WITH its reason, and a failed file can be retried on its own.
 *
 * - Files go up one at a time (each is a write; a burst would meet the rate limit
 *   and fail files that were fine).
 * - A file over the size cap is refused in the list before it is read.
 * - A selection past `MAX_FILES_PER_BATCH` is refused whole with the reason, never
 *   silently cut short.
 * - The parent keys this component by collection, so switching collection drops the
 *   list; a late answer for the old collection lands nowhere.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Notice } from '../../ui/Notice.js';
import { PaperclipIcon } from '../../ui/icons/index.js';
import { fileToBase64, inferContentType, KB_UPLOAD_ACCEPT, withinUploadCap, MAX_UPLOAD_MB } from '../../client/fileToBase64.js';
import { announce } from '../../ui/announce.js';
import { ingestFile } from './kbClient.js';
import { kbActionError } from './kbUiHelpers.js';

export const MAX_FILES_PER_BATCH = 50;

export type UploadStatus = 'waiting' | 'uploading' | 'added' | 'failed';
export interface UploadItem { id: number; name: string; status: UploadStatus; reason?: string | undefined }

const CHIP: Record<UploadStatus, string> = {
  waiting: 'chip chip--muted', uploading: 'chip chip--accent', added: 'chip chip--success', failed: 'chip chip--danger',
};

export function KbUploadQueue({ orgId, collectionId, disabled, lockReason, onAdded, onBusy, takeLabels }: {
  orgId: string; collectionId: string; disabled: boolean; lockReason?: string | undefined;
  /** A file was added: the parent refreshes its document list. Called once per drained run. */
  onAdded: () => void;
  onBusy?: (busy: boolean) => void;
  /** ADR 1250 — the folder and tags for the files picked now, read once per pick; `null`
   *  refuses the pick (the parent has said why). Each file keeps the labels it was picked with. */
  takeLabels?: () => { labels?: object } | null;
}): JSX.Element {
  const { t } = useTranslation('kb');
  const [items, setItems] = useState<UploadItem[]>([]);
  const [refused, setRefused] = useState('');
  const [running, setRunning] = useState(false);
  const files = useRef(new Map<number, File>());
  const labelsOf = useRef(new Map<number, object | undefined>());
  const nextId = useRef(1);
  const queue = useRef<number[]>([]);
  const active = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const patch = (id: number, next: Partial<UploadItem>): void => {
    if (mounted.current) setItems((cur) => cur.map((i) => (i.id === id ? { ...i, ...next } : i)));
  };

  const drain = useCallback(async (): Promise<void> => {
    if (active.current) return;
    active.current = true;
    setRunning(true); onBusy?.(true);
    let added = 0; let failed = 0;
    try {
      for (let id = queue.current.shift(); id !== undefined; id = queue.current.shift()) {
        const file = files.current.get(id);
        if (!file) continue;
        patch(id, { status: 'uploading', reason: undefined });
        try {
          const contentBase64 = await fileToBase64(file);
          await ingestFile(orgId, collectionId, { title: file.name, contentBase64, contentType: inferContentType(file), ...labelsOf.current.get(id) });
          files.current.delete(id); labelsOf.current.delete(id); // nothing left to retry
          added += 1;
          patch(id, { status: 'added' });
        } catch (e) {
          failed += 1;
          patch(id, { status: 'failed', reason: kbActionError(e, 'ingestFailed') });
        }
        if (!mounted.current) return;
      }
    } finally {
      active.current = false;
      if (mounted.current) {
        setRunning(false); onBusy?.(false);
        if (added > 0) onAdded();
        announce(failed > 0 ? t('uploadQueueDoneSomeFailed', { added, failed }) : t('uploadQueueDone', { count: added }));
      }
    }
  }, [orgId, collectionId, onAdded, onBusy, t]);

  const choose = (list: FileList | null): void => {
    const picked = list ? Array.from(list) : [];
    if (picked.length === 0) return;
    if (picked.length > MAX_FILES_PER_BATCH) { setRefused(t('uploadQueueTooMany', { max: MAX_FILES_PER_BATCH, count: picked.length })); return; }
    const given = takeLabels ? takeLabels() : {};
    if (!given) return;
    setRefused('');
    const fresh: UploadItem[] = picked.map((file) => {
      const id = nextId.current++;
      if (!withinUploadCap(file)) return { id, name: file.name, status: 'failed', reason: t('fileTooLarge', { max: MAX_UPLOAD_MB }) };
      files.current.set(id, file);
      labelsOf.current.set(id, given.labels);
      queue.current.push(id);
      return { id, name: file.name, status: 'waiting' };
    });
    setItems((cur) => [...cur, ...fresh]);
    void drain();
  };

  const retry = (id: number): void => {
    if (!files.current.has(id)) return;
    patch(id, { status: 'waiting', reason: undefined });
    queue.current.push(id);
    void drain();
  };

  const clearFinished = (): void => {
    setItems((cur) => cur.filter((i) => {
      const keep = i.status === 'waiting' || i.status === 'uploading';
      if (!keep) files.current.delete(i.id);
      return keep;
    }));
  };

  const counts = { added: items.filter((i) => i.status === 'added').length, failed: items.filter((i) => i.status === 'failed').length };

  return (
    <div className="u-grid u-gap-2" data-testid="kb-upload-queue">
      <label className="field">
        <span className="field-label"><PaperclipIcon size={14} /> {t('uploadFilesLabel')}</span>
        <input type="file" multiple accept={KB_UPLOAD_ACCEPT} disabled={disabled}
          onChange={(e) => { choose(e.target.files); e.target.value = ''; }} />
        <span className="field-help">{disabled && lockReason ? lockReason : t('uploadFilesHint', { max: MAX_FILES_PER_BATCH })}</span>
      </label>
      {refused ? <Notice variant="error" announce={refused}>{refused}</Notice> : null}
      {items.length > 0 ? (
        <>
          <p className="u-m-0 u-fs-12 muted" data-testid="kb-upload-summary">{t('uploadQueueSummary', { added: counts.added, total: items.length, failed: counts.failed })}</p>
          <ul className="u-grid u-gap-1 u-m-0 u-p-0 u-list-none" role="list" aria-label={t('uploadQueueListLabel')}>
            {items.map((i) => (
              <li key={i.id} className="u-flex u-flex-wrap u-items-center u-gap-2" data-testid={`kb-upload-${i.status}`}>
                <span className={CHIP[i.status]}>{t(`uploadStatus_${i.status}`)}</span>
                <span className="u-flex-1 u-truncate">{i.name}</span>
                {i.status === 'failed' && i.reason ? <span className="u-fs-12">{i.reason}</span> : null}
                {i.status === 'failed' && files.current.has(i.id) ? (
                  <Button size="sm" variant="quiet" disabled={disabled} aria-label={t('uploadRetryAria', { name: i.name })} onClick={() => retry(i.id)}>{t('uploadRetry')}</Button>
                ) : null}
              </li>
            ))}
          </ul>
          {!running && (counts.added > 0 || counts.failed > 0) ? (
            <div><Button size="sm" variant="quiet" onClick={clearFinished}>{t('uploadQueueClear')}</Button></div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
