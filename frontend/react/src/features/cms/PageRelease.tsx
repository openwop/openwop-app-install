/**
 * ADR 1366 — a page's own side of a site release, in the editor: which release holds it, and
 * the dialog that puts it in one. The server refuses to publish a held page on its own; the
 * editor hides those buttons and says where the page goes live instead.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { FormError, SelectField, TextField } from '../../ui/Field.js';
import { Modal } from '../../ui/Modal.js';
import { Notice } from '../../ui/Notice.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { cmsErrorInfo } from './cmsClient.js';
import { addToRelease, createRelease, listReleases, OPEN_RELEASE_STATES, removeFromRelease, type ReleaseItemKind, type SiteReleaseSummary } from './releaseClient.js';
import { ReleaseStateChip, releasesPath } from './releaseParts.js';

export interface PageReleaseState {
  /** The open release that holds the page. Null: none, or not known. */
  held: SiteReleaseSummary | null;
  /** Null while loading or after a failed read. */
  drafts: SiteReleaseSummary[] | null;
  failed: boolean;
  reload: () => void;
}
/** `pageId` is the live page's, also while its draft is being edited. */
export function usePageRelease(orgId: string, pageId: string | undefined, enabled: boolean): PageReleaseState {
  const [state, setState] = useState<{ orgId: string; releases: SiteReleaseSummary[] | null; failed: boolean }>({ orgId: '', releases: null, failed: false });
  const [tries, setTries] = useState(0);
  const wanted = enabled && orgId !== '' && pageId !== undefined;
  useEffect(() => {
    if (!wanted) return undefined;
    let live = true;
    listReleases(orgId)
      .then((r) => { if (live) setState({ orgId, releases: r.releases, failed: false }); })
      .catch((e: unknown) => {
        if (!live) return;
        console.warn('[cms] releases read failed:', e instanceof Error ? e.message : e);
        setState({ orgId, releases: null, failed: true });
      });
    return () => { live = false; };
  }, [orgId, pageId, wanted, tries]);
  const reload = useCallback(() => setTries((n) => n + 1), []);
  const mine = wanted && state.orgId === orgId;
  const open = mine ? state.releases?.filter((r) => OPEN_RELEASE_STATES.has(r.state)) : undefined;
  return {
    held: open?.find((r) => r.items.some((i) => i.pageId === pageId)) ?? null,
    drafts: open?.filter((r) => r.state === 'draft' && !r.undoOf) ?? null,
    failed: mine && state.failed,
    reload,
  };
}

export function PageReleaseNotice({ orgId, pageId, release, mayWrite, onChanged }: { orgId: string; pageId: string; release: SiteReleaseSummary; mayWrite: boolean; onChanged: () => void }): JSX.Element {
  const { t } = useTranslation('cms');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const takeOut = async (): Promise<void> => {
    setBusy(true); setError(null);
    try { await removeFromRelease(orgId, release.releaseId, pageId); onChanged(); } catch (e) {
      const known = cmsErrorInfo(e);
      setError(known ? t(known.key, known.options ?? {}) : t('releaseActionFailed'));
    } finally { setBusy(false); }
  };
  const item = release.items.find((i) => i.pageId === pageId);
  return (
    <Notice variant="info" actions={(
      <>
        <Link className="btn-ghost btn-sm" to={releasesPath(orgId, release.releaseId)}>{t('releaseOpen')}</Link>
        {mayWrite && release.state === 'draft' ? <Button variant="quiet" size="sm" disabled={busy} onClick={() => void takeOut()}>{t('releaseTakeOut')}</Button> : null}
      </>
    )}>
      {item?.kind === 'unpublish' ? t('releaseHoldsUnpublish', { name: release.name }) : t('releaseHoldsPage', { name: release.name })} <ReleaseStateChip state={release.state} />
      {error ? <FormError>{error}</FormError> : null}
    </Notice>
  );
}

const NEW = '\u0000new';

export function AddToReleaseDialog({ orgId, pageId, live, state, onAdded, onClose }: {
  orgId: string;
  pageId: string;
  /** The page is live and its own text is on screen, so it can also come down. */
  live: boolean;
  state: PageReleaseState;
  onAdded: (releaseId: string) => void;
  onClose: () => void;
}): JSX.Element {
  const { t } = useTranslation('cms');
  const [picked, setPicked] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<ReleaseItemKind | ''>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { drafts, failed, reload } = state;
  const target = picked ?? drafts?.[0]?.releaseId ?? NEW;
  const add = async (): Promise<void> => {
    setBusy(true); setError(null);
    let into = target;
    try {
      if (target === NEW) {
        into = (await createRelease(orgId, name.trim())).releaseId;
        // A refusal below leaves the new release behind: keep it chosen, so a second try does not make another.
        reload(); setPicked(into);
      }
      await addToRelease(orgId, into, pageId, kind || undefined);
      onAdded(into);
    } catch (e) {
      const known = cmsErrorInfo(e);
      setError(known ? t(known.key, known.options ?? {}) : t('releaseActionFailed'));
    } finally { setBusy(false); }
  };
  return (
    <Modal onClose={onClose} label={t('releaseAddTitle')} showClose>
      <form className="u-grid u-gap-3" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <h2 className="u-fs-16 u-m-0">{t('releaseAddTitle')}</h2>
        <p className="muted u-fs-13 u-m-0">{t('releaseAddLede')}</p>
        {failed ? (
          <Notice variant="error" announce={t('releasesLoadFailed')}>
            {t('releasesLoadFailed')} <Button variant="quiet" size="sm" onClick={reload}>{t('releaseRetry')}</Button>
          </Notice>
        ) : !drafts ? <Skeleton /> : (
          <>
            {drafts.length > 0 || picked ? (
              <SelectField label={t('releaseWhich')} value={target} onChange={(e) => setPicked(e.target.value)}>
                {drafts.map((r) => <option key={r.releaseId} value={r.releaseId}>{r.name}</option>)}
                <option value={NEW}>{t('releaseNewOption')}</option>
              </SelectField>
            ) : null}
            {target === NEW ? <TextField label={t('releaseName')} value={name} maxLength={120} placeholder={t('releaseNamePlaceholder')} onChange={(e) => setName(e.target.value)} /> : null}
            {live ? (
              <SelectField label={t('releaseWhat')} value={kind} onChange={(e) => setKind(e.target.value as ReleaseItemKind | '')}>
                <option value="">{t('releaseWhatChanges')}</option>
                <option value="unpublish">{t('releaseWhatUnpublish')}</option>
              </SelectField>
            ) : null}
            {error ? <FormError>{error}</FormError> : null}
            <div className="action-bar">
              <Button variant="primary" type="submit" disabled={busy || (target === NEW && !name.trim())} aria-busy={busy}>{t('releaseAddAction')}</Button>
              <Button variant="quiet" disabled={busy} onClick={onClose}>{t('releaseCancel')}</Button>
            </div>
          </>
        )}
      </form>
    </Modal>
  );
}
