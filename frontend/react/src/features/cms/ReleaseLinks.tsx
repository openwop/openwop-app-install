/**
 * ADR 1366 D4 — links that show a release before it goes live, to someone without an account.
 * A link can be copied only when it is made: the server keeps no copy of it.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '../../i18n/format.js';
import { Button } from '../../ui/Button.js';
import { copyToClipboard } from '../../ui/copyToClipboard.js';
import { SelectField } from '../../ui/Field.js';
import { LinkIcon } from '../../ui/icons/index.js';
import { Notice } from '../../ui/Notice.js';
import { createLink, isLinkLive, listLinks, revokeLink, sharedPageUrl, type ShareLink } from '../sharing/sharingClient.js';

const DAYS = [7, 14, 30] as const;

export function ReleaseLinks({ orgId, releaseId, name }: { orgId: string; releaseId: string; name: string }): JSX.Element {
  const { t } = useTranslation('cms');
  const [links, setLinks] = useState<ShareLink[] | null>(null);
  const [unread, setUnread] = useState(false);
  const [days, setDays] = useState<number>(DAYS[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<{ url: string; tokenHash: string } | null>(null);
  const load = useCallback(async (): Promise<void> => {
    try {
      const all = await listLinks(orgId);
      setLinks(all.filter((l) => l.resourceType === 'cms_release' && l.resourceId === releaseId && isLinkLive(l)));
      setUnread(false);
    } catch { setUnread(true); }
  }, [orgId, releaseId]);
  useEffect(() => { void load(); }, [load]);
  const run = async (work: () => Promise<void>, failed: string): Promise<void> => {
    setBusy(true); setError(null);
    try { await work(); await load(); } catch { setError(failed); } finally { setBusy(false); }
  };
  const make = (): Promise<void> => run(async () => {
    const link = await createLink(orgId, { resourceType: 'cms_release', resourceId: releaseId, label: name.slice(0, 120), expiresInDays: days });
    setMade({ url: sharedPageUrl(link.token), tokenHash: link.tokenHash });
  }, t('releaseLinkFailed'));
  return (
    <section className="surface-card u-grid u-gap-2" aria-labelledby="release-links">
      <h3 id="release-links" className="u-fs-14 u-m-0"><LinkIcon size={13} /> {t('releaseLinksTitle')}</h3>
      <p className="muted u-m-0 u-label-sm">{t('releaseLinksLede')}</p>
      <div className="action-bar">
        <SelectField label={t('releaseLinkDays')} value={String(days)} onChange={(e) => setDays(Number(e.target.value))}>
          {DAYS.map((d) => <option key={d} value={d}>{t('releaseLinkDaysOption', { count: d })}</option>)}
        </SelectField>
        <Button variant="secondary" disabled={busy} aria-busy={busy} onClick={() => void make()}>{t('releaseLinkMake')}</Button>
      </div>
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
      {made ? (
        <Notice variant="success" announce={t('releaseLinkMade')}>
          {t('releaseLinkMade')} <code className="u-break-anywhere">{made.url}</code>{' '}
          <Button variant="quiet" size="sm" onClick={() => void copyToClipboard(made.url, t('releaseLinkCopied'))}>{t('releaseLinkCopy')}</Button>
        </Notice>
      ) : null}
      {unread ? <Notice variant="warning" announce={t('releaseLinksUnread')}>{t('releaseLinksUnread')}</Notice> : null}
      {links && links.length > 0 ? (
        <ul role="list" className="u-list-none u-m-0 u-p-0 u-grid u-gap-1" aria-label={t('releaseLinksTitle')}>
          {links.map((l) => {
            const at = formatDateTime(l.createdAt);
            return (
              <li key={l.tokenHash} className="u-flex u-gap-2 u-items-center u-wrap u-label-sm">
                <span>{t('releaseLinkRow', { at })}{l.expiresAt ? ` · ${t('releaseLinkUntil', { at: formatDateTime(l.expiresAt) })}` : ''}{` · ${t('releaseLinkViews', { count: l.viewCount ?? 0 })}`}</span>
                <Button variant="quiet" size="sm" disabled={busy} aria-label={t('releaseLinkStopOne', { at })} onClick={() => void run(async () => {
                  await revokeLink(orgId, l.tokenHash);
                  setMade((m) => (m?.tokenHash === l.tokenHash ? null : m));
                }, t('releaseLinkStopFailed'))}>{t('releaseLinkStop')}</Button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
