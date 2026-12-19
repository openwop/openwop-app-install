/**
 * Campaign Studio PLT-03 (part) — review a playbook's draft and publish it as a new
 * version, from the playbooks screen.
 *
 * Publishing was API-only: the route has frozen drafts into versions since ADR
 * 0959, and the screen could only roll out versions that already existed.
 *
 * - The draft is read when "Review draft" is pressed, not when the page opens.
 * - It shows what a person needs to decide: the title, the change note, when it
 *   was last saved, and how much it holds. The chains are not edited here.
 * - Publishing asks first and says what it does and does not do: the version is
 *   frozen for good, and no client changes until a rollout is requested and approved.
 * - The server's refusals are said in words.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '../../i18n/format.js';
import { Button } from '../../ui/Button.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { TextField } from '../../ui/Field.js';
import { InlineState } from '../../ui/InlineState.js';
import { Notice } from '../../ui/Notice.js';
import { getDraft, publishVersion, PlaybooksError, type PlaybookDraft } from './playbooksClient.js';

type Load = { kind: 'idle' } | { kind: 'loading' } | { kind: 'failed' } | { kind: 'none' } | { kind: 'ready'; draft: PlaybookDraft };
const SEMVER = /^\d+\.\d+\.\d+$/;
const REASONS = ['playbook_version_exists', 'playbook_version_not_newer', 'sub_chain_unresolved'];

/** The next patch after `latest` ("1.2.3" gives "1.2.4"); "1.0.0" when there is none. */
export function nextVersion(latest: string | undefined): string {
  const m = latest ? /^(\d+)\.(\d+)\.(\d+)$/.exec(latest) : null;
  return m ? `${m[1]}.${m[2]}.${Number(m[3]) + 1}` : '1.0.0';
}

export function DraftSection({ playbookId, latestVersion, onPublished }: {
  playbookId: string; latestVersion: string | undefined;
  /** A version was published: the parent re-reads its lists and shows the notice. */
  onPublished: (version: string) => void;
}): JSX.Element {
  const { t } = useTranslation('campaign-playbooks');
  const [load, setLoad] = useState<Load>({ kind: 'idle' });
  const [version, setVersion] = useState(() => nextVersion(latestVersion));
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const read = async (): Promise<void> => {
    setLoad({ kind: 'loading' });
    try {
      const draft = await getDraft(playbookId);
      if (alive.current) setLoad(draft ? { kind: 'ready', draft } : { kind: 'none' });
    } catch { if (alive.current) setLoad({ kind: 'failed' }); }
  };

  const ask = (): void => {
    if (!SEMVER.test(version.trim())) { setFieldError(t('draftVersionInvalid')); return; }
    setFieldError(null); setPublishError(null); setConfirming(true);
  };

  const publish = async (): Promise<void> => {
    setBusy(true); setPublishError(null);
    try {
      const v = await publishVersion(playbookId, version.trim());
      if (!alive.current) return;
      setConfirming(false);
      onPublished(v.version);
    } catch (e) {
      if (!alive.current) return;
      const reason = e instanceof PlaybooksError ? e.reason : undefined;
      setPublishError(reason && REASONS.includes(reason) ? t(`draftRefused_${reason}`, { version: version.trim(), latest: latestVersion ?? '' })
        : e instanceof PlaybooksError && e.status === 403 ? t('draftRefused_forbidden')
        : e instanceof PlaybooksError && e.status === 404 ? t('draftRefused_gone')
        : t('draftPublishFailed'));
    } finally { if (alive.current) setBusy(false); }
  };

  return (
    <section className="surface-card u-grid u-gap-2" aria-labelledby="pb-draft" data-testid="pb-draft-section">
      <h2 id="pb-draft">{t('draftHeading')}</h2>
      {load.kind === 'idle' ? (
        <>
          <p className="muted u-m-0">{t('draftIntro')}</p>
          <div><Button variant="secondary" onClick={() => void read()}>{t('draftReview')}</Button></div>
        </>
      ) : null}
      {load.kind === 'loading' ? <InlineState kind="loading" message={t('draftLoading')} /> : null}
      {load.kind === 'failed' ? (
        <InlineState kind="failed" announce={t('draftLoadFailed')} message={t('draftLoadFailed')}
          action={<Button variant="secondary" size="sm" onClick={() => void read()}>{t('retry')}</Button>} />
      ) : null}
      {load.kind === 'none' ? <p className="u-m-0" data-testid="pb-draft-none">{t('draftNone')}</p> : null}
      {load.kind === 'ready' ? (
        <>
          <dl className="u-grid u-gap-1 u-m-0" data-testid="pb-draft-facts">
            <div className="u-flex u-gap-2 u-flex-wrap"><dt className="u-fw-600">{t('draftTitleLabel')}</dt><dd className="u-m-0">{load.draft.title}</dd></div>
            <div className="u-flex u-gap-2 u-flex-wrap"><dt className="u-fw-600">{t('draftChangelogLabel')}</dt><dd className="u-m-0">{load.draft.changelog.trim() || t('draftNoChangelog')}</dd></div>
            <div className="u-flex u-gap-2 u-flex-wrap"><dt className="u-fw-600">{t('draftSavedLabel')}</dt><dd className="u-m-0">{formatDateTime(load.draft.updatedAt)}</dd></div>
            <div className="u-flex u-gap-2 u-flex-wrap"><dt className="u-fw-600">{t('draftHoldsLabel')}</dt>
              <dd className="u-m-0">{t('draftHolds', { chains: load.draft.chains.length, slots: load.draft.slots.length, content: (load.draft.content ?? []).length })}</dd></div>
            <div className="u-flex u-gap-2 u-flex-wrap"><dt className="u-fw-600">{t('draftLatestLabel')}</dt><dd className="u-m-0">{latestVersion ?? t('draftNoLatest')}</dd></div>
          </dl>
          {!load.draft.changelog.trim() ? <Notice variant="warning">{t('draftChangelogMissing')}</Notice> : null}
          <div className="action-bar u-flex u-items-center u-gap-2">
            <TextField label={t('draftVersionLabel')} help={t('draftVersionHelp')} value={version} onChange={(e) => setVersion(e.target.value)}
              {...(fieldError ? { error: fieldError } : {})} className="u-mb-0" />
            <Button variant="primary" disabled={busy} onClick={ask}>{t('draftPublish')}</Button>
          </div>
        </>
      ) : null}
      {confirming ? (
        <ConfirmDialog
          title={t('draftConfirmTitle', { version: version.trim() })}
          body={t('draftConfirmBody')}
          confirmLabel={t('draftPublish')}
          busy={busy}
          {...(publishError ? { error: publishError } : {})}
          onConfirm={() => void publish()}
          onCancel={() => setConfirming(false)}
        />
      ) : null}
    </section>
  );
}
