/**
 * Campaign Studio EXP-09 — what the hourly split watch does for this client when a
 * running test's traffic split is broken (user decision 2026-12-19):
 *
 *   - stop the test and tell its owner (the default), or
 *   - only tell its owner, and leave the test running.
 *
 * States: loading, a failed read (said, with a retry; never shown as the
 * default), the current choice, and a refused change (the server's message, the
 * choice unchanged).
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Notice } from '../../ui/Notice.js';
import { getSplitWatch, setSplitWatch, type SplitWatch, type SplitWatchMode } from './experimentsClient.js';

export function SplitWatchChoice({ orgId }: { orgId: string }): JSX.Element | null {
  const { t } = useTranslation('experiments');
  const { t: tc } = useTranslation('common');
  const [state, setState] = useState<SplitWatch | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    let live = true;
    setState(null); setFailed(false); setError('');
    getSplitWatch(orgId).then((s) => { if (live) setState(s); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [orgId]);
  useEffect(() => (orgId ? load() : undefined), [orgId, load]);

  if (!orgId) return null;
  if (failed) {
    return (
      <Notice variant="error" announce={t('splitWatchLoadFailed')}>
        {t('splitWatchLoadFailed')} <Button type="button" variant="quiet" size="sm" onClick={() => { load(); }}>{tc('retry')}</Button>
      </Notice>
    );
  }
  if (state === null) return <p className="u-fs-13 muted u-m-0" role="status">{t('splitWatchLoading')}</p>;

  const choose = async (mode: SplitWatchMode): Promise<void> => {
    if (mode === state.mode || busy) return;
    setBusy(true); setError('');
    try { setState(await setSplitWatch(orgId, mode)); } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t('splitWatchChangeFailed'));
    } finally { setBusy(false); }
  };

  return (
    <fieldset className="surface-card u-p-4 u-grid u-gap-2" data-testid="split-watch">
      <legend className="u-fw-600">{t('splitWatchTitle')}</legend>
      <p className="u-fs-13 muted u-m-0">{t('splitWatchBody')}</p>
      {(['stop', 'notify'] as const).map((m) => (
        <label key={m} className="u-flex u-items-center u-gap-2">
          <input type="radio" name={`split-watch-${orgId}`} value={m} checked={state.mode === m} disabled={busy} onChange={() => { void choose(m); }} />
          <span>{t(`splitWatch_${m}`)}</span>
        </label>
      ))}
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
    </fieldset>
  );
}
