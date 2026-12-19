/**
 * Campaign Studio RTE-07 — the client's "serve default versions" switch.
 *
 * One control for the whole client: while it is on, every public page and
 * funnel shows its default version (tests and link-tag rules do not apply),
 * from the next visit. The tests themselves stay as they are and pick up again
 * when it is switched off. Both directions ask first, and say what will happen.
 *
 * States: loading, a failed read (said, with a retry; never shown as "off"),
 * off, on, and a refused change (the server's message, the switch unchanged).
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Notice } from '../../ui/Notice.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { formatDateTime } from '../../i18n/format.js';
import { getServeDefaults, setServeDefaults, type ServeDefaults } from './experimentsClient.js';

export function ServeDefaultsSwitch({ orgId }: { orgId: string }): JSX.Element | null {
  const { t } = useTranslation('experiments');
  const { t: tc } = useTranslation('common');
  const [state, setState] = useState<ServeDefaults | null>(null);
  const [failed, setFailed] = useState(false);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    let live = true;
    setState(null); setFailed(false); setError('');
    getServeDefaults(orgId).then((s) => { if (live) setState(s); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [orgId]);
  useEffect(() => (orgId ? load() : undefined), [orgId, load]);

  if (!orgId) return null;
  if (failed) {
    return (
      <Notice variant="error" announce={t('defaultsLoadFailed')}>
        {t('defaultsLoadFailed')} <Button type="button" variant="quiet" size="sm" onClick={() => { load(); }}>{tc('retry')}</Button>
      </Notice>
    );
  }
  if (state === null) return <p className="u-fs-13 muted u-m-0" role="status">{t('defaultsLoading')}</p>;

  const next = !state.on;
  const change = async (): Promise<void> => {
    setBusy(true); setError('');
    try {
      setState(await setServeDefaults(orgId, next));
      setAsking(false);
    } catch (err) {
      // The switch did not move: keep the dialog open and say why.
      setError(err instanceof Error && err.message ? err.message : t('defaultsChangeFailed'));
    } finally { setBusy(false); }
  };

  return (
    <div className="surface-card u-p-4 u-grid u-gap-2" data-testid="serve-defaults">
      {state.on ? (
        <Notice variant="warning" announce={t('defaultsOnTitle')}>
          <strong>{t('defaultsOnTitle')}</strong> {t('defaultsOnBody')}
          {state.changedAt ? <> {t('defaultsSince', { when: formatDateTime(state.changedAt) })}</> : null}
        </Notice>
      ) : (
        <p className="u-fs-13 muted u-m-0">{t('defaultsOffBody')}</p>
      )}
      <div>
        <Button type="button" variant="secondary" size="sm" onClick={() => { setError(''); setAsking(true); }}>
          {state.on ? t('defaultsTurnOff') : t('defaultsTurnOn')}
        </Button>
      </div>
      {asking ? (
        <ConfirmDialog
          title={next ? t('defaultsConfirmOnTitle') : t('defaultsConfirmOffTitle')}
          body={next ? t('defaultsConfirmOnBody') : t('defaultsConfirmOffBody')}
          confirmLabel={next ? t('defaultsTurnOn') : t('defaultsTurnOff')}
          busy={busy}
          error={error || undefined}
          onConfirm={() => { void change(); }}
          onCancel={() => { setAsking(false); setError(''); }}
        />
      ) : null}
    </div>
  );
}
