/**
 * `/data-retention` (Settings → Deployment → Data retention) — the superadmin
 * page where an operator sees every retention class this install sweeps, how
 * many rows are past their window, and decides (ADR 1221 D6, P5):
 *  - confirm or revoke a class (D2: the confirmation names the count on screen,
 *    and a report that changed since is refused with a 409);
 *  - pause or resume the class sweep;
 *  - keep one store forever.
 * Nothing is deleted until a class is confirmed. Every action is audited by the
 * backend. Confirm stays disabled unless the stored report is under 24 hours
 * old, read its holds, and counted every store of the class; the backend's own
 * refusals (a report history too short on an older install, a changed count)
 * are shown inside the dialog.
 *
 * @see docs/adr/1221-retention-sweep-and-operator-controls.md
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui/Button.js';
import { ConfirmDialog } from '../ui/ConfirmDialog.js';
import { DataTable, type DataColumn } from '../ui/DataTable.js';
import { Notice } from '../ui/Notice.js';
import { PageHeader } from '../ui/PageHeader.js';
import { SkeletonRows } from '../ui/Skeleton.js';
import { StateCard } from '../ui/StateCard.js';
import { formatDateTime, formatNumber } from '../i18n/format.js';
import {
  confirmRetentionClass,
  DataHealthRequestError,
  getRetention,
  revokeRetentionClass,
  setRetentionKeep,
  setRetentionPaused,
  type RetentionClassKind,
  type RetentionNamespaceRow,
  type RetentionView,
} from '../client/dataHealthClient.js';
import { useEffectiveAccessState } from '../client/useEffectiveAccess.js';

type T = (key: string, opts?: Record<string, unknown>) => string;

/** The order the backend sweeps them in (`SWEEP_CLASS_KINDS`). */
export const RETENTION_CLASS_KINDS: readonly RetentionClassKind[] = ['scratch', 'event', 'operational'];
/** `CONFIRM_REPORT_MAX_AGE_MS` on the backend. */
const REPORT_MAX_AGE_MS = 24 * 3600_000;
const DAY_MS = 24 * 3600_000;

interface ClassRow {
  kind: RetentionClassKind;
  stores: number;
  expired: number | null;
  held: number;
  wouldDelete: number | undefined;
  confirmedAt: string | null;
  newSince: number;
}

/** Every key is a literal so the i18n gate verifies it in all four catalogs. */
function classLabel(kind: RetentionClassKind, t: T): string {
  switch (kind) {
    case 'scratch': return t('drClassScratch');
    case 'event': return t('drClassEvent');
    case 'operational': return t('drClassOperational');
  }
}

function windowText(ms: number, t: T): string {
  return ms % DAY_MS === 0 ? t('drWindowDays', { count: ms / DAY_MS }) : t('drWindowHours', { count: Math.round(ms / 3600_000) });
}

function nsStatus(r: RetentionNamespaceRow, t: T): { text: string; chip: string } {
  if (r.keep) return { text: t('drNsKept'), chip: 'chip' };
  if (r.confirmed) return { text: t('drNsConfirmed'), chip: 'chip chip--success' };
  if (r.auto) return { text: t('drNsAuto'), chip: 'chip chip--success' };
  if (r.newSinceConfirmed) return { text: t('drNsNewSince'), chip: 'chip chip--warning' };
  return { text: t('drNsNotConfirmed'), chip: 'chip chip--muted' };
}

/**
 * Why Confirm is disabled for a class, or null when it may be pressed. Mirrors
 * the backend's refusals it can see; the rest come back as a 409.
 */
export function confirmBlockedReason(view: RetentionView, kind: RetentionClassKind, now: number): 'no-report' | 'stale' | 'holds' | 'uncounted' | null {
  if (!view.report) return 'no-report';
  const at = Date.parse(view.report.generatedAt);
  if (!Number.isFinite(at) || now - at > REPORT_MAX_AGE_MS) return 'stale';
  if (view.report.holdsUnreadable) return 'holds';
  if (view.wouldDelete[kind] === undefined || view.namespaces.some((r) => r.class === kind && r.expired === null)) return 'uncounted';
  return null;
}

function blockedText(reason: NonNullable<ReturnType<typeof confirmBlockedReason>>, t: T): string {
  switch (reason) {
    case 'no-report': return t('drBlockedNoReport');
    case 'stale': return t('drBlockedStale');
    case 'holds': return t('drBlockedHolds');
    case 'uncounted': return t('drBlockedUncounted');
  }
}

export function DataRetentionPage(): JSX.Element {
  const { t } = useTranslation('settings');
  const tt: T = (key, opts) => String(t(key, opts ?? {}));
  const { access, resolved } = useEffectiveAccessState();
  const [view, setView] = useState<RetentionView | null>(null);
  const [denied, setDenied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<RetentionClassKind | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    setDenied(false);
    try {
      setView(await getRetention());
    } catch (err) {
      if (err instanceof DataHealthRequestError && (err.status === 401 || err.status === 403)) { setDenied(true); return; }
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    if (!resolved) return;
    void load();
  }, [load, resolved, access.superadmin]);

  const act = useCallback(async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setActionError(null);
    try {
      await fn();
      await load();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [load]);

  const classes: ClassRow[] = useMemo(() => RETENTION_CLASS_KINDS.map((kind) => {
    const rows = (view?.namespaces ?? []).filter((r) => r.class === kind);
    const uncounted = rows.some((r) => r.expired === null);
    return {
      kind,
      stores: rows.length,
      expired: uncounted ? null : rows.reduce((a, r) => a + (r.expired ?? 0), 0),
      held: rows.reduce((a, r) => a + r.heldKept, 0),
      wouldDelete: view?.wouldDelete[kind],
      confirmedAt: view?.confirmations[kind]?.confirmedAt ?? null,
      newSince: rows.filter((r) => r.newSinceConfirmed).length,
    };
  }), [view]);

  const now = Date.now();

  const classColumns: DataColumn<ClassRow>[] = [
    { key: 'class', header: t('drColClass'), rowHeader: true, sortValue: (c) => RETENTION_CLASS_KINDS.indexOf(c.kind), render: (c) => classLabel(c.kind, tt) },
    { key: 'stores', header: t('drColStores'), sortValue: (c) => c.stores, render: (c) => formatNumber(c.stores) },
    { key: 'expired', header: t('drColExpired'), sortValue: (c) => c.expired ?? -1, render: (c) => (c.expired === null ? t('drNotCounted') : formatNumber(c.expired)) },
    { key: 'held', header: t('drColHeld'), sortValue: (c) => c.held, render: (c) => formatNumber(c.held) },
    {
      key: 'status',
      header: t('drColStatus'),
      sortValue: (c) => (c.confirmedAt ? 1 : 0),
      render: (c) => (c.confirmedAt
        ? <span className="chip chip--success">{t('drClassConfirmed', { at: formatDateTime(c.confirmedAt) })}</span>
        : <span className="chip chip--muted">{t('drClassNotConfirmed')}</span>),
    },
    {
      key: 'action',
      header: t('drColAction'),
      render: (c) => {
        if (!view) return null;
        if (c.confirmedAt) {
          return <Button variant="secondary" disabled={busy} onClick={() => void act(() => revokeRetentionClass(c.kind))}>{t('drRevoke')}</Button>;
        }
        const blocked = confirmBlockedReason(view, c.kind, now);
        return (
          <div>
            <Button variant="primary" disabled={busy || blocked !== null} onClick={() => { setDialogError(null); setConfirming(c.kind); }}>
              {t('drConfirm')}
            </Button>
            {blocked ? <p className="u-text-sm muted">{blockedText(blocked, tt)}</p> : null}
          </div>
        );
      },
    },
  ];

  const nsColumns: DataColumn<RetentionNamespaceRow>[] = [
    { key: 'namespace', header: t('drColStore'), rowHeader: true, sortValue: (r) => r.namespace, render: (r) => <code>{r.namespace}</code> },
    { key: 'class', header: t('drColClass'), sortValue: (r) => RETENTION_CLASS_KINDS.indexOf(r.class), render: (r) => classLabel(r.class, tt) },
    { key: 'window', header: t('drColWindow'), sortValue: (r) => r.windowMs, render: (r) => windowText(r.windowMs, tt) },
    { key: 'total', header: t('drColRows'), sortValue: (r) => r.total, render: (r) => formatNumber(r.total) },
    { key: 'expired', header: t('drColExpired'), sortValue: (r) => r.expired ?? -1, render: (r) => (r.expired === null ? t('drNotCounted') : formatNumber(r.expired)) },
    { key: 'held', header: t('drColHeld'), sortValue: (r) => r.heldKept, render: (r) => formatNumber(r.heldKept) },
    {
      key: 'status',
      header: t('drColStatus'),
      sortValue: (r) => nsStatus(r, tt).text,
      render: (r) => { const s = nsStatus(r, tt); return <span className={s.chip}>{s.text}</span>; },
    },
    {
      key: 'keep',
      header: t('drColAction'),
      render: (r) => (
        <Button variant="secondary" disabled={busy} onClick={() => void act(() => setRetentionKeep(r.namespace, !r.keep))}>
          {r.keep ? t('drStopKeeping') : t('drKeepForever')}
        </Button>
      ),
    },
  ];

  const pending = confirming && view ? view.wouldDelete[confirming] ?? 0 : 0;

  return (
    <div className="page-shell" data-walkthrough="data-retention.page">
      <PageHeader eyebrow={t('dhEyebrow')} title={t('drTitle')} lede={t('drLede')} />
      {view === null && !resolved ? (
        <SkeletonRows rows={5} columns={['24%', '12%', '12%', '12%', '20%', '20%']} />
      ) : view === null && denied ? (
        <StateCard title={t('drDeniedTitle')} body={t('drDeniedBody')} action={<Button variant="secondary" onClick={() => void load()}>{t('dhRetry')}</Button>} />
      ) : view === null && error ? (
        <StateCard announce title={t('drLoadFailedTitle')} body={t('drLoadFailedBody')} action={<Button variant="secondary" onClick={() => void load()}>{t('dhRetry')}</Button>} />
      ) : view === null ? (
        <SkeletonRows rows={5} columns={['24%', '12%', '12%', '12%', '20%', '20%']} />
      ) : (
        <>
          {actionError ? <Notice variant="error" announce={actionError}>{actionError}</Notice> : null}
          {view.paused ? (
            <Notice variant="warning" title={t('drPausedTitle')} actions={<Button variant="secondary" disabled={busy} onClick={() => void act(() => setRetentionPaused(false))}>{t('drResume')}</Button>}>
              {t('drPausedBody')}
            </Notice>
          ) : null}
          {view.report ? (
            <p className="u-text-sm muted">{t('drReportAt', { at: formatDateTime(view.report.generatedAt) })}</p>
          ) : (
            <Notice variant="info" title={t('drNoReportTitle')}>{t('drNoReportBody')}</Notice>
          )}
          <section className="surface-card u-mt-3" aria-labelledby="dr-classes">
            <h2 id="dr-classes">{t('drClassesHeading')}</h2>
            <p className="u-text-sm muted">{t('drClassesHelp')}</p>
            <DataTable
              columns={classColumns}
              rows={classes}
              rowKey={(c) => c.kind}
              density="compact"
              stack
              caption={t('drClassesCaption')}
            />
            {!view.paused ? (
              <div className="u-mt-2">
                <Button variant="secondary" disabled={busy} onClick={() => void act(() => setRetentionPaused(true))}>{t('drPause')}</Button>
              </div>
            ) : null}
          </section>
          <section className="surface-card u-mt-3" aria-labelledby="dr-stores">
            <h2 id="dr-stores">{t('drStoresHeading')}</h2>
            <p className="u-text-sm muted">{t('drStoresHelp')}</p>
            <DataTable
              columns={nsColumns}
              rows={view.namespaces}
              rowKey={(r) => r.namespace}
              density="compact"
              stack
              initialSort={{ key: 'expired', dir: 'desc' }}
              caption={t('drStoresCaption', { count: view.namespaces.length })}
              filterable={{ placeholder: t('drFilterPlaceholder'), textOf: (r) => `${r.namespace} ${r.class}` }}
              empty={<p className="u-text-sm">{t('drStoresEmpty')}</p>}
            />
          </section>
        </>
      )}
      {confirming ? (
        <ConfirmDialog
          title={t('drConfirmTitle', { class: classLabel(confirming, tt) })}
          body={t('drConfirmBody', { count: pending, rows: formatNumber(pending) })}
          confirmLabel={t('drConfirm')}
          danger
          busy={busy}
          error={dialogError ?? undefined}
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            const kind = confirming;
            setBusy(true);
            setDialogError(null);
            void confirmRetentionClass(kind, pending)
              .then(async () => { setConfirming(null); await load(); })
              .catch((err: unknown) => setDialogError(err instanceof Error ? err.message : String(err)))
              .finally(() => setBusy(false));
          }}
        />
      ) : null}
    </div>
  );
}
