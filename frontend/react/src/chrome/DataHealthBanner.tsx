/**
 * ADR 1217 D6 (P9, plan WL-15) — one shell banner for a superadmin when the
 * shallow Data Health report has at least one `attention` check.
 *
 * - Reads the existing report once per page load, for superadmins only; a
 *   non-superadmin makes no request.
 * - `info` and `unknown` never raise it: a running conversion is not an
 *   operator action.
 * - Dismissal lasts for the browser session and for the set of attention codes,
 *   so a new problem shows again.
 * - The backend's `banner: false` (OPENWOP_DATA_HEALTH_BANNER=off) hides it.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { InfoIcon } from '../ui/icons/index.js';
import { Button } from '../ui/Button.js';
import { getDataHealth } from '../client/dataHealthClient.js';
import { useEffectiveAccessState } from '../client/useEffectiveAccess.js';
import { STORAGE_KEYS, readRaw, writeRaw } from '../platform/storage.js';


/** The set of attention codes, order-independent: what a dismissal is keyed to. */
export function attentionKey(checks: ReadonlyArray<{ id: string; code: string; status: string }>): string {
  return checks.filter((c) => c.status === 'attention').map((c) => `${c.id}/${c.code}`).sort().join(',');
}

function readDismissed(): string | null {
  return readRaw(STORAGE_KEYS.dataHealthBannerDismissed);
}

export function DataHealthBanner() {
  const { t } = useTranslation('chrome');
  const { access, resolved } = useEffectiveAccessState();
  const superadmin = resolved && access.superadmin === true;
  const [state, setState] = useState<{ count: number; key: string } | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(() => readDismissed());

  useEffect(() => {
    if (!superadmin) return;
    let live = true;
    getDataHealth(false).then((r) => {
      if (!live || r.banner === false) return;
      const key = attentionKey(r.checks);
      setState(key === '' ? null : { count: r.checks.filter((c) => c.status === 'attention').length, key });
    }).catch(() => { /* the page reports failures; the banner stays quiet */ });
    return () => { live = false; };
  }, [superadmin]);

  if (!superadmin || !state || dismissed === state.key) return null;
  const dismiss = () => {
    writeRaw(STORAGE_KEYS.dataHealthBannerDismissed, state.key); // a failed write still hides it for this render tree
    setDismissed(state.key);
  };
  return (
    <div className="demo-host-banner" role="status" data-testid="data-health-banner">
      <span className="demo-host-banner-icon" aria-hidden><InfoIcon size={16} /></span>
      <span className="demo-host-banner-text">
        <Link to="/data-health">{t('dataHealthBanner', { count: state.count })}</Link>
      </span>
      <Button variant="quiet" size="sm" onClick={dismiss}>{t('dataHealthBannerDismiss')}</Button>
    </div>
  );
}
