/**
 * Campaign Studio LIF-07 — connect the email provider's bounce and complaint
 * webhook (the ADR 0241 routes, which had no screen).
 *
 * Until a webhook is connected, hard bounces and spam complaints never reach this
 * workspace, so nobody is suppressed for them and sending health reads zero. The
 * card says so, shows the address to give the provider, and takes the value the
 * provider's deliveries are verified with. That value is stored encrypted and is
 * never returned: the list shows the provider and the address only.
 *
 * It mounts, and reads, only when its disclosure on the Email page is opened.
 */
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { confirm } from '../../ui/confirm.js';
import { toast } from '../../ui/toast.js';
import { Notice } from '../../ui/Notice.js';
import { config } from '../../client/config.js';
import {
  BOUNCE_PROVIDERS, listBounceWebhooks, removeBounceWebhook, saveBounceWebhook,
  type BounceProvider, type BounceWebhook,
} from './emailClient.js';
import { EmailApiError } from './emailErrors.js';

/** The full address a provider must be given. The API base may be relative. */
export function ingestUrl(ingestPath: string): string {
  return new URL(`${config.baseUrl}${ingestPath}`, window.location.origin).toString();
}

export function EmailBounceWebhookCard({ orgId, id }: { orgId: string; id: string }): JSX.Element {
  const { t } = useTranslation('email');
  const [rows, setRows] = useState<BounceWebhook[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [adminOnly, setAdminOnly] = useState(false);
  const [provider, setProvider] = useState<BounceProvider>('sendgrid');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  const load = useCallback(() => {
    const mine = ++seq.current;
    setFailed(false); setAdminOnly(false);
    listBounceWebhooks(orgId).then(
      (next) => { if (seq.current === mine) setRows(next); },
      (e: unknown) => {
        if (seq.current !== mine) return;
        // Webhooks take the admin tier (ADR 0755): trying again does not help an editor.
        if (e instanceof EmailApiError && e.status === 403) setAdminOnly(true);
        else setFailed(true);
      },
    );
  }, [orgId]);
  useEffect(() => {
    setRows(null); setSecret(''); setBusy(false);
    load();
    return () => { seq.current += 1; };
  }, [orgId, load]);

  const add = async (): Promise<void> => {
    if (busy || !secret.trim()) return;
    setBusy(true);
    try {
      await saveBounceWebhook(orgId, { provider, verificationSecret: secret.trim() });
      setSecret(''); // never kept on the page once sent
      toast.success(t('bounceSaved'));
      load();
    } catch (e) { toast.error(e instanceof Error ? e.message : t('bounceSaveFailed')); }
    finally { setBusy(false); }
  };
  const remove = async (row: BounceWebhook): Promise<void> => {
    if (!(await confirm({ title: t('bounceRemoveConfirm', { provider: t(`bounceProvider_${row.provider}`) }), body: t('bounceRemoveBody'), danger: true, confirmLabel: t('bounceRemove') }))) return;
    try { await removeBounceWebhook(orgId, row.webhookId); load(); }
    catch (e) { toast.error(e instanceof Error ? e.message : t('bounceRemoveFailed')); }
  };
  const copy = async (url: string): Promise<void> => {
    try { await navigator.clipboard.writeText(url); toast.success(t('bounceCopied')); }
    catch { toast.error(t('bounceCopyFailed')); }
  };

  if (adminOnly) return (
    <div id={id} className="u-grid u-gap-2">
      <p className="muted u-fs-13 u-m-0">{t('bounceLede')}</p>
      <Notice variant="info">{t('bounceAdminOnly')}</Notice>
    </div>
  );

  return (
    <div id={id} className="u-grid u-gap-2">
      <p className="muted u-fs-13 u-m-0">{t('bounceLede')}</p>
      {failed ? (
        <Notice variant="error" announce={t('bounceLoadFailed')}>
          {t('bounceLoadFailed')} <Button variant="quiet" size="sm" onClick={load}>{t('healthRetry')}</Button>
        </Notice>
      ) : rows === null ? <p className="muted u-fs-13 u-m-0">{t('bounceLoading')}</p> : rows.length === 0 ? (
        <div data-testid="bounce-none"><Notice variant="warning">{t('bounceNone')}</Notice></div>
      ) : (
        <ul className="u-grid u-gap-2 u-m-0 u-p-0 u-list-none">
          {rows.map((row) => {
            const url = ingestUrl(row.ingestPath);
            return (
              <li key={row.webhookId} className="u-grid u-gap-1" data-testid="bounce-row" data-provider={row.provider}>
                <div className="u-flex u-items-center u-gap-2 u-wrap">
                  <strong className="u-fs-13">{t(`bounceProvider_${row.provider}`)}</strong>
                  <span className={row.enabled ? 'chip chip--success' : 'chip chip--muted'}>{row.enabled ? t('bounceOn') : t('bounceOff')}</span>
                  <Button variant="quiet" size="sm" className="u-ml-auto" onClick={() => void copy(url)}>{t('bounceCopy')}</Button>
                  <Button variant="quiet" size="sm" aria-label={t('bounceRemoveAria', { provider: t(`bounceProvider_${row.provider}`) })} onClick={() => void remove(row)}>{t('bounceRemove')}</Button>
                </div>
                <code className="u-fs-12 u-break-all" data-testid="bounce-url">{url}</code>
                <p className="muted u-fs-12 u-m-0">{t(`bounceWhere_${row.provider}`)}</p>
              </li>
            );
          })}
        </ul>
      )}
      <div className="u-flex u-gap-2 u-items-end u-wrap">
        <label className="u-grid u-gap-1"><span className="u-label-sm">{t('bounceProviderLabel')}</span>
          <select value={provider} onChange={(e) => { setProvider(e.target.value as BounceProvider); setSecret(''); }}>
            {BOUNCE_PROVIDERS.map((p) => <option key={p} value={p}>{t(`bounceProvider_${p}`)}</option>)}
          </select>
        </label>
        <label className="u-grid u-gap-1 u-flex-1"><span className="u-label-sm">{t(`bounceSecretLabel_${provider}`)}</span>
          <input type={provider === 'ses' ? 'text' : 'password'} autoComplete="off" value={secret} maxLength={2000} onChange={(e) => setSecret(e.target.value)} />
        </label>
        <Button variant="secondary" disabled={busy || !secret.trim()} onClick={() => void add()}>{t('bounceAdd')}</Button>
      </div>
      <p className="muted u-fs-12 u-m-0">{t(`bounceSecretHelp_${provider}`)}</p>
    </div>
  );
}
