/**
 * Campaign Studio CRV-04 — share a creative brief from the brief itself.
 *
 * Until now a brief could only be shared from the Sharing page. This is the same
 * link (the sharing feature's own mint call, no second share system), offered where
 * the brief is read, and it EXPIRES BY DEFAULT: the expiry choice opens on 30 days,
 * and "no expiry" has to be picked on purpose.
 *
 * - Only an approved brief can be shared (the server refuses the rest and darkens
 *   a link when the brief is demoted), so anything else gets the reason, not a button.
 * - The address is shown once, after the link is made: the server keeps only a
 *   hash of the token, so it cannot be shown again later.
 * - Nothing is read on mount. Existing links are managed on the Sharing page.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { SelectField } from '../../ui/Field.js';
import { Notice } from '../../ui/Notice.js';
import { copyToClipboard } from '../../ui/copyToClipboard.js';
import { useFormat } from '../../i18n/useFormat.js';
import { createLink, sharedPageUrl } from '../sharing/sharingClient.js';

/** The expiry choices, in days. `0` is "no expiry" and is never the default. */
export const SHARE_EXPIRY_DAYS = [7, 30, 90, 0] as const;
export const DEFAULT_SHARE_EXPIRY_DAYS = 30;

export function BriefSharePanel({ orgId, briefId, title, approved, dirty }: {
  orgId: string; briefId: string; title: string; approved: boolean;
  /** Unsaved edits: saving them demotes the brief and the server removes its links. */
  dirty: boolean;
}): JSX.Element {
  const { t } = useTranslation('creative-briefs');
  const fmt = useFormat();
  const [days, setDays] = useState<number>(DEFAULT_SHARE_EXPIRY_DAYS);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [made, setMade] = useState<{ url: string; expiresAt?: string } | null>(null);

  const make = async (): Promise<void> => {
    setBusy(true); setFailed(false);
    try {
      const link = await createLink(orgId, { resourceType: 'creative_brief', resourceId: briefId, label: title.slice(0, 120), ...(days > 0 ? { expiresInDays: days } : {}) });
      setMade({ url: sharedPageUrl(link.token), ...(link.expiresAt ? { expiresAt: link.expiresAt } : {}) });
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="surface-card u-grid u-gap-2" aria-labelledby="brief-share-title" data-testid="brief-share">
      <h3 id="brief-share-title" className="u-m-0">{t('shareTitle')}</h3>
      {!approved ? <p className="muted u-m-0">{t('shareNeedsApproval')}</p> : (
        <>
          <p className="muted u-m-0 u-fs-12">{t('shareLede')}</p>
          {dirty ? <Notice variant="warning">{t('shareDirtyWarning')}</Notice> : null}
          <div className="u-flex u-flex-wrap u-items-end u-gap-3">
            <SelectField label={t('shareExpiryLabel')} className="u-mb-0" value={String(days)} onChange={(e) => setDays(Number(e.target.value))}>
              {SHARE_EXPIRY_DAYS.map((d) => <option key={d} value={d}>{d === 0 ? t('shareExpiryNever') : t('shareExpiryDays', { count: d })}</option>)}
            </SelectField>
            <Button variant="secondary" disabled={busy} aria-busy={busy} onClick={() => void make()}>{busy ? t('shareMaking') : t('shareMake')}</Button>
          </div>
          {days === 0 ? <p className="muted u-m-0 u-fs-12">{t('shareNeverWarning')}</p> : null}
          {failed ? <div data-testid="brief-share-failed"><Notice variant="error">{t('shareFailed')}</Notice></div> : null}
          {made ? (
            <div className="u-grid u-gap-2" data-testid="brief-share-made">
              {(() => {
                const madeText = made.expiresAt ? t('shareMadeExpires', { date: fmt.date(made.expiresAt) }) : t('shareMadeNoExpiry');
                return <Notice variant="success" announce={madeText}>{madeText}</Notice>;
              })()}
              <div className="u-flex u-flex-wrap u-items-center u-gap-2">
                <code className="u-flex-1 u-truncate">{made.url}</code>
                <Button size="sm" variant="secondary" onClick={() => void copyToClipboard(made.url, t('shareCopied'))}>{t('shareCopy')}</Button>
              </div>
              <p className="muted u-m-0 u-fs-12">{t('shareOnce')}</p>
            </div>
          ) : null}
          <p className="u-m-0 u-fs-12"><Link to="/sharing">{t('shareManage')}</Link></p>
        </>
      )}
    </section>
  );
}
