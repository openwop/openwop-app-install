/**
 * Security panel (ADR 0389 P1) — Firebase-delegated two-factor authentication.
 *
 * The host never sees factor material: enrollment is a client↔Identity-Platform
 * exchange (`TotpMultiFactorGenerator` via `auth/firebase.ts`); the backend only
 * reads the resulting `firebase.sign_in_second_factor` ID-token claim and marks
 * the session (`GET /users/me/security`). SSO-provisioned accounts (saml/scim)
 * manage MFA at their IdP — this panel says so instead of offering enrollment.
 *
 * QR (ADR 0389 § QR correction, superseded): the `otpauth://` URI is encoded to
 * a `data:` PNG IN THE BROWSER by the lazily imported `qrcode` package (already a
 * dependency, CanvasPresentPage) — no QR service, no image URL, no request. The
 * URI carries the TOTP secret, so the QR lives only in component state beside
 * it, is never logged or stored, and is dropped on finish, cancel and unmount.
 * The base32 secret + copy + deep link stay as the manual-entry fallback,
 * collapsed behind "Can't scan?" unless the QR could not be drawn.
 */
import { Button } from '../../ui/Button.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { formatDate } from '../../i18n/format.js';
import { useTranslation } from 'react-i18next';
import { Notice, StateCard } from '../../ui/index.js';
import { toast } from '../../ui/toast.js';
import { confirm } from '../../ui/confirm.js';
import { TextField } from '../../ui/Field.js';
import {
  getCurrentUser,
  listMfaFactors,
  startTotpEnrollment,
  completeTotpEnrollment,
  cancelTotpEnrollment,
  unenrollMfaFactor,
  describeAuthError,
  type MfaFactor,
} from '../../auth/firebase.js';
import { getMySecurity, reportFactorEvent, revokeMySessions, type MySecurity } from '../users/usersClient.js';
import { hardSignOut } from '../../auth/hardSignOut.js';
import { ReauthCancelledError, withRecentLogin } from '../../auth/reauth.js';
import { loadErrorMessage } from '../../client/loadErrorMessage.js';
import { listPrefixed, STORAGE_PREFIXES } from '../../platform/storage.js';

interface PendingEnroll { secretKey: string; otpauthUrl: string }

/** `null` while encoding, `'unavailable'` when the QR library failed to load. */
type EnrollQr = string | 'unavailable' | null;

export function SecurityPanel(): JSX.Element {
  const { t } = useTranslation('settings-shell');
  const [security, setSecurity] = useState<MySecurity | null>(null);
  const [factors, setFactors] = useState<MfaFactor[] | null>(null);
  const [loaded, setLoaded] = useState(false);
  /** UX-SET-1 — a read failed, so we must NOT state this account's MFA posture. */
  const [readFailed, setReadFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingEnroll | null>(null);
  const [code, setCode] = useState('');
  /** The person's own label for this authenticator, so two factors can be told apart. */
  const [factorName, setFactorName] = useState('');
  const [qr, setQr] = useState<EnrollQr>(null);
  /** Bumped on every start/finish/cancel/unmount, so a late QR encode for an
   *  abandoned enrollment can never repaint its secret. */
  const qrGeneration = useRef(0);
  const firebaseUser = getCurrentUser();

  const clearQr = (): void => {
    qrGeneration.current += 1;
    setQr(null);
  };

  const encodeQr = async (otpauthUrl: string, generation: number): Promise<void> => {
    try {
      const qrcode = await import('qrcode');
      const dataUrl = await qrcode.toDataURL(otpauthUrl, { margin: 1, width: 200, errorCorrectionLevel: 'M' });
      if (qrGeneration.current === generation) setQr(dataUrl);
    } catch {
      // Say so rather than degrade silently; the manual key below still works.
      if (qrGeneration.current === generation) setQr('unavailable');
    }
  };

  const refresh = useCallback(async (): Promise<void> => {
    // UX-SET-1 — on a SECURITY surface a swallowed read is not a cosmetic
    // problem: `getMySecurity()` → null renders the "Single-factor session"
    // chip, and `listMfaFactors()` → [] renders "No second factor enrolled
    // yet." Both are FACTUAL CLAIMS about the reader's MFA posture, and a
    // transient 5xx made the app assert them about an account that may have two
    // factors enrolled and a fully 2FA-verified session. It also suppresses the
    // accurate backup-factor guidance below (which keys off factors.length).
    // Erring toward "less secure than reality" is the safer direction, but it is
    // still false, and it drives real bad actions — re-enrolling, or tearing
    // down working factors to "fix" it.
    const [sec, f] = await Promise.allSettled([getMySecurity(), listMfaFactors()]);
    const secOk = sec.status === 'fulfilled';
    const facOk = f.status === 'fulfilled';
    setReadFailed(!secOk || !facOk);
    setSecurity(secOk ? sec.value : null);
    setFactors(facOk ? f.value : null);
  }, []);

  useEffect(() => {
    void refresh().finally(() => setLoaded(true));
    // Drop an un-finalized enrollment secret (and any QR still encoding it)
    // when the panel unmounts.
    return () => { qrGeneration.current += 1; cancelTotpEnrollment(); };
  }, [refresh]);

  const startEnroll = async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      // Firebase may demand a recent sign-in for any factor change; the
      // re-authentication dialog confirms it in place and the call is retried.
      const next = await withRecentLogin(() => startTotpEnrollment());
      clearQr();
      const generation = qrGeneration.current;
      setPending(next);
      setCode('');
      setFactorName('');
      // Not awaited: a slow encode must never hold the panel busy.
      void encodeQr(next.otpauthUrl, generation);
    } catch (e) {
      // The person closed the sign-in prompt: they chose to stop, nothing to report.
      if (e instanceof ReauthCancelledError) return;
      // `auth/operation-not-allowed` = the Firebase project hasn't been upgraded
      // to Identity Platform with TOTP enabled — an operator task, say so.
      const codeStr = (e as { code?: string })?.code ?? '';
      setError(codeStr === 'auth/operation-not-allowed' ? t('mfaNotEnabledHint') : describeAuthError(e));
    } finally { setBusy(false); }
  };

  const finishEnroll = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await withRecentLogin(() => completeTotpEnrollment(code.trim(), factorName.trim() || t('mfaFactorDefaultName')));
      clearQr();
      setPending(null);
      setCode('');
      setFactorName('');
      toast.success(t('mfaEnrolled'));
      await refresh();
      // NIST 800-63B-4 §4.1.2.1 — notify the subscriber on every bind.
      void reportFactorEvent('bound', (factors?.length ?? 0) + 1);
    } catch (err) {
      if (err instanceof ReauthCancelledError) return;
      setError(describeAuthError(err));
    } finally { setBusy(false); }
  };

  const cancelEnroll = (): void => {
    cancelTotpEnrollment();
    clearQr();
    setPending(null);
    setCode('');
    setFactorName('');
    setError(null);
  };

  const removeFactor = async (f: MfaFactor): Promise<void> => {
    // Removing the LAST factor is the lockout-adjacent action: Identity Platform
    // has no built-in second-factor recovery, so say so plainly rather than
    // reusing the generic confirm copy.
    const isLast = (factors?.length ?? 0) <= 1;
    const ok = await confirm({
      title: t('mfaRemoveTitle'),
      body: isLast ? t('mfaRemoveLastBody') : t('mfaRemoveBody'),
      confirmLabel: t('mfaRemoveConfirm'),
      danger: true,
    });
    if (!ok) return;
    setBusy(true); setError(null);
    try {
      await withRecentLogin(() => unenrollMfaFactor(f.uid));
      toast.success(t('mfaRemoved'));
      await refresh();
      void reportFactorEvent('unbound', Math.max(0, (factors?.length ?? 1) - 1));
    } catch (err) {
      if (err instanceof ReauthCancelledError) return;
      setError(describeAuthError(err));
    } finally { setBusy(false); }
  };

  // ADR 0621 D5 / USERS-UX-11 — self-service "Sign out of all other devices".
  // The server bumps the caller's session epoch, which ends THIS session too
  // (its cookie is cleared on the response), so a success is itself a sign-out:
  // the confirm copy says so, and the same hard-sign-out path the mid-session
  // refusal takes runs right after.
  const [revoking, setRevoking] = useState(false);
  // Review NIT-3: `hardSignOut` tears this panel down (the sign-in modal takes
  // over), so the trailing state update must be guarded, and the modal's own
  // announced Notice IS the success announcement — a toast here made two.
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);
  const revokeAllSessions = async (): Promise<void> => {
    // ADR 0873 D14 — this sign-out deletes writes still waiting to be sent, like the account menu's.
    const unsent = listPrefixed(STORAGE_PREFIXES.queuedWrites).length;
    const ok = await confirm({
      title: unsent > 0 ? t('auth:signOutUnsentTitle', { count: unsent }) : t('signOutEverywhereTitle'),
      body: unsent > 0 ? `${t('signOutEverywhereBody')} ${t('auth:signOutUnsentBody')}` : t('signOutEverywhereBody'),
      confirmLabel: t('signOutEverywhereConfirm'),
      danger: true,
    });
    if (!ok) return;
    setRevoking(true); setError(null);
    try {
      await revokeMySessions();
      await hardSignOut('self_revoked');
    } catch (err) {
      if (mountedRef.current) setError(loadErrorMessage(t, err));
    } finally { if (mountedRef.current) setRevoking(false); }
  };

  const copySecret = async (): Promise<void> => {
    if (!pending) return;
    try {
      await navigator.clipboard.writeText(pending.secretKey);
      toast.success(t('mfaSecretCopied'));
    } catch {
      setError(t('mfaSecretCopyFailed'));
    }
  };

  if (!loaded) return <StateCard loading title={t('loading')} />;

  const ssoManaged = security?.source === 'saml' || security?.source === 'scim';
  const hasTotp = factors?.some((f) => f.factorId === 'totp') ?? false;

  return (
    <div className="u-grid u-gap-3">
      <p>{t('securityHint')}</p>
      {error ? <Notice variant="error">{error}</Notice> : null}

      <div className="action-bar">
        <span className="muted">{t('signOutEverywhereHint')}</span>
        <Button variant="secondary" size="sm" loading={revoking} disabled={busy} onClick={() => void revokeAllSessions()}>
          {t('signOutEverywhere')}
        </Button>
      </div>

      {/* This session's posture — labeled chip, never color alone. Suppressed
          for IdP-provisioned accounts: their second factor happens at the IdP
          (SAML AuthnContext), which this Firebase-claim mark can't see — a
          "single-factor" chip there would be a false alarm. */}
      {/* UX-SET-1 — say the status is unknown; never assert it from a failed read. */}
      {readFailed ? (
        <Notice variant="warning" announce={t('securityReadFailed')}>
          {t('securityReadFailed')}{' '}
          <Button variant="quiet" size="sm" disabled={busy}
            onClick={() => { setReadFailed(false); void refresh(); }}>
            {t('common:retry')}
          </Button>
        </Notice>
      ) : null}

      {!ssoManaged && !readFailed ? (
        <div className="action-bar">
          <span className={`chip ${security?.mfaSessionVerified ? 'chip--success' : 'chip--muted'}`}>
            {security?.mfaSessionVerified ? t('mfaSessionOn') : t('mfaSessionOff')}
          </span>
        </div>
      ) : null}

      {ssoManaged ? (
        <Notice variant="info">{t('mfaSsoManaged')}</Notice>
      ) : !firebaseUser ? (
        <Notice variant="info">{t('mfaNeedsFirebaseSignIn')}</Notice>
      ) : (
        <>
          {factors === null ? (
            // UX-SET-1 — unknown, NOT "no second factor enrolled yet".
            <p className="muted">{t('mfaFactorsUnknown')}</p>
          ) : factors.length > 0 ? (
            <ul className="u-grid u-gap-2" aria-label={t('mfaFactorsLabel')}>
              {(factors ?? []).map((f) => (
                <li key={f.uid} className="action-bar">
                  <span>{f.displayName || t('mfaFactorDefaultName')}</span>
                  {f.enrolledAt ? (
                    <span className="muted" title={f.enrolledAt}>{formatDate(f.enrolledAt)}</span>
                  ) : null}
                  <Button variant="quiet" disabled={busy}
                    aria-label={`${t('mfaRemove')} — ${f.displayName || t('mfaFactorDefaultName')}`}
                    onClick={() => void removeFactor(f)}>
                    {t('mfaRemove')}
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{t('mfaNoFactors')}</p>
          )}
          {/* ADR 0389 § Correction 2026-10-24 — Identity Platform ships NO
              second-factor recovery AND holds only one TOTP factor per account,
              so the self-service backup is the same authenticator on a second
              device, captured at enrollment. Never prompt for a second factor
              the platform will refuse. */}
          {/* `factors === null` = we don't know the count, so neither the
              "add a backup" prompt nor the "you're covered" reassurance may
              fire — the second would be an outright false assurance. */}
          {!pending && factors?.length === 1 ? (
            <Notice variant="warning">{t('mfaBackupPrompt')}</Notice>
          ) : null}
          {!pending && (factors?.length ?? 0) >= 2 ? (
            <p className="muted u-fs-12">{t('mfaBackupCovered')}</p>
          ) : null}

          {pending ? (
            <form className="u-grid u-gap-3" onSubmit={(e) => void finishEnroll(e)}>
              <p>{t('mfaEnrollStep1')}</p>
              <Notice variant="info">{t('mfaEnrollBackupTip')}</Notice>
              {/* The alt names the action, never the secret the image encodes. */}
              {qr === 'unavailable' ? (
                <p className="muted">{t('mfaQrUnavailable')}</p>
              ) : qr ? (
                <img src={qr} alt={t('mfaQrAlt')} width={200} height={200} />
              ) : null}
              {/* The key is collapsed by default: with a QR on screen most people
                  never need it, and a visible secret is one screenshot away from
                  leaking. It opens itself when the QR could not be drawn. */}
              <details open={qr === 'unavailable' || undefined}>
                <summary>{t('mfaCantScan')}</summary>
                <p className="muted">{t('mfaManualEntry')}</p>
                <div className="action-bar">
                  {/* Grouped for manual entry (authenticator apps ignore spaces);
                      the Copy button carries the RAW key. */}
                  <code className="u-break-all">{pending.secretKey.replace(/(.{4})/g, '$1 ').trim()}</code>
                  <Button variant="quiet" onClick={() => void copySecret()}>
                    {t('mfaCopySecret')}
                  </Button>
                  <a className="btn-ghost" href={pending.otpauthUrl}>{t('mfaOpenAuthenticator')}</a>
                </div>
              </details>
              <TextField
                label={t('mfaFactorNameLabel')}
                maxLength={40}
                placeholder={t('mfaFactorDefaultName')}
                value={factorName}
                onChange={(e) => setFactorName(e.target.value)}
                help={t('mfaFactorNameHelp')}
              />
              <TextField
                label={t('mfaVerifyCodeLabel')}
                required
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="123456"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                help={t('mfaVerifyCodeHelp')}
              />
              <div className="action-bar">
                <Button variant="primary" type="submit" disabled={busy} aria-busy={busy || undefined}>
                  {busy ? t('saving') : t('mfaConfirmEnroll')}
                </Button>
                <Button variant="quiet" onClick={cancelEnroll}>
                  {t('mfaCancelEnroll')}
                </Button>
              </div>
            </form>
          ) : hasTotp ? (
            // One TOTP per account: a second "Set up" would only fail with
            // auth/maximum-second-factor-count-exceeded. With exactly one factor
            // the backup prompt above already says how to re-enroll.
            factors?.length === 1 ? null : <p className="muted u-fs-12">{t('mfaTotpLimitHint')}</p>
          ) : (
            <div className="action-bar">
              <Button variant="primary" disabled={busy} aria-busy={busy || undefined} onClick={() => void startEnroll()}>
                {t('mfaAddFactor')}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
