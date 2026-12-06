/**
 * Host OAuth client config — superadmin admin panel (ADR 0024 § host-managed
 * OAuth client config). Lets an operator configure each OAuth provider's app
 * (client id + secret) through the UI instead of `OPENWOP_OAUTH_*` env vars, so
 * enabling Google / Slack is self-service with no redeploy.
 *
 * Gating: the backend is the authority. We call `listOAuthClientsWithRedirects()`; a 403
 * (ForbiddenError) means the caller isn't a superadmin, so the whole panel
 * renders nothing — it never appears for a non-operator. The client SECRET is
 * write-only (sealed server-side, never read back), mirroring the `/keys` BYOK UX.
 */
import { Button } from '../../ui/Button.js';
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Notice } from '../../ui/Notice.js';

import { confirm } from '../../ui/confirm.js';import { toast } from '../../ui/toast.js';
import { KeyIcon } from '../../ui/icons/index.js';
import { copyToClipboard } from '../../ui/copyToClipboard.js';
import {
  listProviders,
  listOAuthClientsWithRedirects,
  setOAuthClient,
  deleteOAuthClient,
  ForbiddenError,
  type Provider,
  type OAuthClientConfig,
} from './connectionsClient.js';

/** ADR 1204 — providers signed in through Meta, which take Login for Business configuration ids. */
const META_LOGIN_PROVIDERS: ReadonlySet<string> = new Set(['meta-ads']);
type Draft = { clientId: string; clientSecret: string; loginConfigRead: string; loginConfigWrite: string };
const EMPTY_DRAFT: Draft = { clientId: '', clientSecret: '', loginConfigRead: '', loginConfigWrite: '' };

export function OAuthClientAdminPanel(): JSX.Element | null {
  const { t } = useTranslation('connections');
  const [hidden, setHidden] = useState(false); // true ⇒ not a superadmin
  const [loading, setLoading] = useState(true);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [configs, setConfigs] = useState<OAuthClientConfig[]>([]);
  // The redirect URI each provider must register: the SERVER's own
  // `redirectUri()`, never a client-side guess (a guessed one failed at the
  // provider on an adopter's production).
  // `null` = an older server that reports none (show nothing, never a guess).
  const [redirectUris, setRedirectUris] = useState<Record<string, string> | null>(null);
  // ADR 1194 O0 — the unversioned URI to register NEXT, beside the current one.
  const [nextRedirectUris, setNextRedirectUris] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    void Promise.all([listProviders(), listOAuthClientsWithRedirects()])
      .then(([provs, { clients, redirectUris: uris, nextRedirectUris: next }]) => {
        setProviders(provs);
        setConfigs(clients);
        setRedirectUris(uris);
        setNextRedirectUris(next);
      })
      .catch((err) => {
        if (err instanceof ForbiddenError) { setHidden(true); return; }
        setError(err instanceof Error ? err.message : t('loadOAuthClientFailed'));
      })
      .finally(() => setLoading(false));
  }, [t]);

  useEffect(() => { load(); }, [load]);

  const oauthProviders = useMemo(() => providers.filter((p) => p.kind === 'oauth2'), [providers]);
  const configFor = useCallback((id: string) => configs.find((c) => c.provider === id) ?? null, [configs]);

  const save = useCallback(async (provider: string) => {
    const d = draft[provider];
    if (!d?.clientId.trim() || !d?.clientSecret.trim()) return;
    setBusy(provider);
    try {
      const read = d.loginConfigRead.trim();
      const write = d.loginConfigWrite.trim();
      if (META_LOGIN_PROVIDERS.has(provider) && (read || write)) {
        await setOAuthClient(provider, d.clientId.trim(), d.clientSecret.trim(), { ...(read ? { read } : {}), ...(write ? { write } : {}) });
      } else {
        await setOAuthClient(provider, d.clientId.trim(), d.clientSecret.trim());
      }
      setDraft((prev) => ({ ...prev, [provider]: EMPTY_DRAFT }));
      toast.success(t('oauthClientSaved', { provider }));
      load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('saveFailed'));
    } finally {
      setBusy(null);
    }
  }, [draft, load, t]);

  const remove = useCallback(async (provider: string) => {
    if (!(await confirm({ title: t('removeClientConfirm', { provider }), danger: true, confirmLabel: t('common:remove') }))) return;
    setBusy(provider);
    try {
      await deleteOAuthClient(provider);
      toast.success(t('oauthClientRemoved', { provider }));
      load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('removeFailed'));
    } finally {
      setBusy(null);
    }
  }, [load, t]);

  // Non-superadmin (or still resolving the gate): render nothing.
  if (hidden) return null;
  if (loading) return null;
  // OAUTHADMIN-ERR-1 — a failed read leaves `providers` empty, and this line used
  // to return null for it too, so the error Notice below was dead code: a
  // superadmin whose read failed saw exactly what a non-superadmin sees (the
  // GOV-3/UX-3 family, already fixed in GovernancePanel and VaultAdminPanel).
  // Only a 403 hides the panel; any other failure is shown, with Retry.
  if (oauthProviders.length === 0 && !error) return null;

  return (
    <div className="surface-card u-p-4 u-grid u-gap-3">
      <div className="u-grid u-gap-1">
        <span className="u-label-sm"><KeyIcon /> {t('oauthClientSetup')}</span>
        <p className="muted">{t('oauthClientBlurb')}</p>
      </div>

      {error ? (
        <Notice variant="error">
          {error}{' '}
          <Button variant="link" onClick={load}>{t('common:retry')}</Button>
        </Notice>
      ) : null}

      <div className="u-grid u-gap-3">
        {oauthProviders.map((p) => {
          const cfg = configFor(p.id);
          const d = draft[p.id] ?? EMPTY_DRAFT;
          const setField = (field: keyof Draft, value: string) =>
            setDraft((prev) => ({ ...prev, [p.id]: { ...d, [field]: value } }));
          return (
            <div key={p.id} className="surface-card u-p-3 u-grid u-gap-2">
              <div className="action-bar u-justify-between">
                <span className="u-label-sm">{p.label}</span>
                <span className={`chip ${cfg?.configured ? 'chip--success' : 'chip--muted'}`}>
                  {cfg?.configured ? t('configured') : t('notConfigured')}
                </span>
              </div>
              <RedirectUris
                label={p.label}
                current={redirectUris === null ? undefined : (redirectUris[p.id] ?? null)}
                next={nextRedirectUris[p.id]}
              />
              <label className="u-grid u-gap-1">
                <span className="u-label-sm">{cfg ? t('clientIdLabelCurrent', { clientId: cfg.clientId }) : t('clientIdLabel')}</span>
                <input
                  type="text"
                  value={d.clientId}
                  onChange={(e) => setField('clientId', e.target.value)}
                  placeholder={cfg ? t('clientIdPlaceholderReplace') : t('clientIdPlaceholder')}
                  autoComplete="off"
                />
              </label>
              <label className="u-grid u-gap-1">
                <span className="u-label-sm">{t('clientSecretLabel')}</span>
                <input
                  type="password"
                  value={d.clientSecret}
                  onChange={(e) => setField('clientSecret', e.target.value)}
                  placeholder={t('clientSecretPlaceholder')}
                  autoComplete="off"
                />
              </label>
              {META_LOGIN_PROVIDERS.has(p.id) ? (
                <>
                  {(['read', 'write'] as const).map((k) => {
                    const field = k === 'read' ? 'loginConfigRead' : 'loginConfigWrite';
                    const current = cfg?.loginConfig?.[k];
                    return (
                      <label key={k} className="u-grid u-gap-1">
                        <span className="u-label-sm">
                          {t(k === 'read' ? 'loginConfigReadLabel' : 'loginConfigWriteLabel')}
                          {current ? ` · ${t('loginConfigCurrent', { id: current })}` : ''}
                        </span>
                        <input
                          type="text"
                          inputMode="numeric"
                          value={d[field]}
                          onChange={(e) => setField(field, e.target.value)}
                          placeholder={t('loginConfigPlaceholder')}
                          autoComplete="off"
                        />
                      </label>
                    );
                  })}
                </>
              ) : null}
              <div className="action-bar">
                <Button variant="primary"
                  disabled={busy !== null || !d.clientId.trim() || !d.clientSecret.trim()}
                  onClick={() => void save(p.id)}
                >
                  {cfg ? t('replace') : t('common:save')}
                </Button>
                {cfg ? (
                  <Button variant="quiet" disabled={busy !== null} onClick={() => void remove(p.id)} aria-label={t('removeOAuthClientLabel', { label: p.label })}>
                    {t('common:remove')}
                  </Button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * The redirect URI(s) one provider must register (ADR 1194 O0). While the host
 * still sends the `/v1` twin, the server also reports the NEXT (unversioned)
 * URI; both are shown, each copyable, with the instruction to add the next one
 * BESIDE the current one (never replace it yet). Once the host sends the
 * unversioned URI, there is one URI and the original single-field label.
 *
 * `current`: the URI, `null` when the server reported URIs but could not build
 * this one (no callback base), `undefined` for an older server (show nothing).
 */
function RedirectUris({ label, current, next }: { label: string; current: string | null | undefined; next: string | undefined }): JSX.Element | null {
  const { t } = useTranslation('connections');
  if (current === undefined) return null;
  if (current === null) {
    return <Notice variant="warning">{t('redirectUriUnavailable', { label })}</Notice>;
  }
  if (!next) return <UriField provider={label} label={t('redirectUriLabel', { label })} value={current} />;
  return (
    <div className="u-grid u-gap-2">
      <UriField provider={label} label={t('redirectUriCurrentLabel')} value={current} />
      <UriField provider={label} label={t('redirectUriNextLabel')} value={next} />
      <p className="muted">{t('redirectUriNextHint', { label })}</p>
    </div>
  );
}

function UriField({ provider, label, value }: { provider: string; label: string; value: string }): JSX.Element {
  const { t } = useTranslation('connections');
  const id = useId();
  return (
    <div className="u-grid u-gap-1">
      <label className="u-label-sm" htmlFor={id}>{label}</label>
      <div className="action-bar">
        <input id={id} className="u-flex-1" type="text" readOnly value={value} onFocus={(e) => e.currentTarget.select()} />
        <Button size="sm" variant="secondary" aria-label={t('redirectUriCopyLabel', { label: provider, field: label })} onClick={() => void copyToClipboard(value, t('redirectUriCopied'))}>
          {t('redirectUriCopy')}
        </Button>
      </div>
    </div>
  );
}
