/**
 * Campaign Studio MED-02 — upload several files to the media library at once, with
 * each file's own outcome.
 *
 * The library took one file per click and answered with a toast. The server has had
 * a bulk route since ADR 0352 P2 (duplicate detection by content, tags read from
 * the file name); no screen called it.
 *
 * - Up to `MAX_FILES_PER_BATCH` files per selection (the route's own limit). A
 *   larger selection is refused whole, with the reason, never silently cut short.
 * - Files go up one at a time: each is a write, and a burst would meet the rate
 *   limit and fail files that were fine.
 * - Each file ends as added, already in the library, or failed with the server's
 *   reason. A failed file can be retried on its own.
 * - The parent keys this component by workspace and collection, so switching
 *   either drops the list and a late answer lands nowhere.
 * - ADR 0352 D7 (MED-01): MP4 and WebM video can be chosen (the server checks
 *   their bytes), and an SVG logo is converted to a PNG here first; the SVG
 *   itself is never sent.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Notice } from '../../ui/Notice.js';
import { ImageIcon } from '../../ui/icons/index.js';
import { announce } from '../../ui/announce.js';
import { withSizes } from './imageSizes.js';
import { uploadAssetItem } from './mediaClient.js';
import { isSvgFile, svgToPng } from './svgToPng.js';

export const MAX_FILES_PER_BATCH = 20;
export const MEDIA_UPLOAD_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp,image/svg+xml,.svg,video/mp4,video/webm,application/pdf,application/json,.txt,.md,.csv';

export type MediaUploadStatus = 'waiting' | 'uploading' | 'added' | 'duplicate' | 'failed';
export interface MediaUploadItem {
  id: number; name: string; status: MediaUploadStatus; reason?: string | undefined;
  /** ADR 0352 D7 — the SVG was sent as this PNG. */
  convertedTo?: string | undefined;
}

const CHIP: Record<MediaUploadStatus, string> = {
  waiting: 'chip chip--muted', uploading: 'chip chip--accent', added: 'chip chip--success', duplicate: 'chip chip--muted', failed: 'chip chip--danger',
};

export function MediaUploadQueue({ orgId, collectionId, disabled, onAdded }: {
  orgId: string; collectionId?: string | undefined; disabled?: boolean | undefined;
  /** At least one file was stored: the parent re-reads its list. Called once per run. */
  onAdded: () => void;
}): JSX.Element {
  const { t } = useTranslation('media');
  const [items, setItems] = useState<MediaUploadItem[]>([]);
  const [refused, setRefused] = useState('');
  const [running, setRunning] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const files = useRef(new Map<number, File>());
  const nextId = useRef(1);
  const queue = useRef<number[]>([]);
  const active = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const patch = (id: number, next: Partial<MediaUploadItem>): void => {
    if (mounted.current) setItems((cur) => cur.map((i) => (i.id === id ? { ...i, ...next } : i)));
  };

  const drain = useCallback(async (): Promise<void> => {
    if (active.current) return;
    active.current = true;
    setRunning(true);
    let added = 0; let duplicate = 0; let failed = 0;
    try {
      for (let id = queue.current.shift(); id !== undefined; id = queue.current.shift()) {
        let file = files.current.get(id);
        if (!file) continue;
        patch(id, { status: 'uploading', reason: undefined });
        if (isSvgFile(file)) {
          try {
            file = await svgToPng(file);
            files.current.set(id, file); // a retry sends the PNG, not the SVG again
            patch(id, { convertedTo: file.name });
          } catch {
            failed += 1;
            files.current.delete(id); // the same file would fail the same way
            patch(id, { status: 'failed', reason: t('uploadSvgFailed') });
            if (!mounted.current) return;
            continue;
          }
        }
        try {
          const outcome = await uploadAssetItem(orgId, file, collectionId);
          if (outcome.status === 'error') {
            failed += 1;
            patch(id, { status: 'failed', reason: outcome.message || t('uploadFailed') });
          } else {
            files.current.delete(id); // nothing left to retry
            await withSizes(orgId, outcome.asset, file); // ADR 1370 D2: never fails the upload
            if (outcome.status === 'created') added += 1; else duplicate += 1;
            patch(id, { status: outcome.status === 'created' ? 'added' : 'duplicate' });
          }
        } catch (e) {
          failed += 1;
          patch(id, { status: 'failed', reason: e instanceof Error && e.message ? e.message : t('uploadFailed') });
        }
        if (!mounted.current) return;
      }
    } finally {
      active.current = false;
      if (mounted.current) {
        setRunning(false);
        if (added > 0) onAdded();
        announce(t('uploadQueueDone', { added, duplicate, failed }));
      }
    }
  }, [orgId, collectionId, onAdded, t]);

  const choose = (list: FileList | null): void => {
    const picked = list ? Array.from(list) : [];
    if (picked.length === 0) return;
    if (picked.length > MAX_FILES_PER_BATCH) { setRefused(t('uploadQueueTooMany', { max: MAX_FILES_PER_BATCH, count: picked.length })); return; }
    setRefused('');
    const fresh: MediaUploadItem[] = picked.map((file) => {
      const id = nextId.current++;
      files.current.set(id, file);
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

  const count = (s: MediaUploadStatus): number => items.filter((i) => i.status === s).length;

  return (
    <div className="u-grid u-gap-2" data-testid="media-upload-queue">
      <div className="action-bar">
        <input ref={inputRef} type="file" multiple accept={MEDIA_UPLOAD_ACCEPT} className="u-hidden" aria-label={t('uploadFilesLabel')}
          onChange={(e) => { choose(e.target.files); e.target.value = ''; }} />
        <Button variant="primary" disabled={disabled || running} onClick={() => inputRef.current?.click()}>
          <ImageIcon /> {t('upload')}
        </Button>
        <span className="u-fs-12 muted">{t('uploadFilesHint', { max: MAX_FILES_PER_BATCH })}</span>
      </div>
      {refused ? <Notice variant="error" announce={refused}>{refused}</Notice> : null}
      {items.length > 0 ? (
        <>
          <p className="u-m-0 u-fs-12 muted" data-testid="media-upload-summary">{t('uploadQueueSummary', { added: count('added'), duplicate: count('duplicate'), failed: count('failed'), total: items.length })}</p>
          <ul className="u-grid u-gap-1 u-m-0 u-p-0 u-list-none" role="list" aria-label={t('uploadQueueListLabel')}>
            {items.map((i) => (
              <li key={i.id} className="u-flex u-flex-wrap u-items-center u-gap-2" data-testid={`media-upload-${i.status}`}>
                <span className={CHIP[i.status]}>{t(`uploadStatus_${i.status}`)}</span>
                <span className="u-flex-1 u-truncate">{i.convertedTo ? t('uploadSvgConverted', { name: i.name, png: i.convertedTo }) : i.name}</span>
                {i.status === 'failed' && i.reason ? <span className="u-fs-12">{i.reason}</span> : null}
                {i.status === 'failed' && files.current.has(i.id) ? (
                  <Button variant="link" disabled={running} aria-label={t('uploadRetryAria', { name: i.name })} onClick={() => retry(i.id)}>{t('uploadRetry')}</Button>
                ) : null}
              </li>
            ))}
          </ul>
          {!running ? <div><Button variant="quiet" size="sm" onClick={clearFinished}>{t('uploadQueueClear')}</Button></div> : null}
        </>
      ) : null}
    </div>
  );
}
