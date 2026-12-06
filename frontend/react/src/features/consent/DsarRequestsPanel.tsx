/**
 * ADR 1178 — the data-subject request log, the "what is owed and by when" half of
 * the DSAR console. Lists the workspace's access and erasure requests with their
 * 30-day due date, and logs a request that arrived outside the app (email, post).
 *
 * Answering is done with the Export and Erase buttons in the card above: the
 * backend completes the open request for the same key and kind, so this panel
 * only reads, plus the one "log a request" write. `reloadKey` lets the page
 * refresh it after an export or erasure.
 *
 * Logging is done rarely, so it opens from the header's Log a Request button
 * into the shared `CreateDialog` (issue 5921) instead of sitting above the list.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { CreateDialog } from '../../ui/CreateDialog.js';
import { InlineState } from '../../ui/InlineState.js';
import { SelectField, TextField } from '../../ui/Field.js';
import { toast } from '../../ui/toast.js';
import { useFormat } from '../../i18n/useFormat.js';
import { InboxIcon, PlusIcon } from '../../ui/icons/index.js';
import { ConsentApiError, listDsarRequests, logDsarRequest, type DsarRequestRow } from './consentClient.js';

function UrgencyChip({ r }: { r: DsarRequestRow }): JSX.Element {
  const { t } = useTranslation('consent');
  if (r.status === 'completed') return <span className="chip chip--success">{t('dsarStatusAnswered')}</span>;
  // DSAR-7 — a partly answered request is still owed by its due date, so the
  // deadline comes first when it is close or past.
  if (r.urgency === 'overdue') return <span className="chip chip--danger">{t('dsarStatusOverdue')}</span>;
  if (r.urgency === 'due-soon') return <span className="chip chip--warning">{t('dsarStatusDueSoon')}</span>;
  if (r.status === 'partial') return <span className="chip chip--warning">{t('dsarStatusPartial')}</span>;
  return <span className="chip chip--muted">{t('dsarStatusOpen')}</span>;
}

/** Still owed: open, or partly answered and not closed. A self-serve partial
 *  export is `partial` with urgency `closed`: nobody logged a request, so it
 *  is not owed (ADR 1178 correction, review of #6455). */
function isOwed(r: DsarRequestRow): boolean {
  return r.status === 'open' || (r.status === 'partial' && r.urgency !== 'closed');
}

/** Today as `YYYY-MM-DD` in the viewer's own time zone, for the date input's max. */
function todayLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function DsarRequestsPanel({ orgId, reloadKey }: { orgId: string; reloadKey: number }): JSX.Element {
  const { t } = useTranslation('consent');
  const f = useFormat();
  const titleId = useId();
  const [rows, setRows] = useState<DsarRequestRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  // DSAR-8 — each failed read bumps this, so the failed state remounts and is
  // announced again (a second failed Retry is never silent).
  const [failSeq, setFailSeq] = useState(0);
  // DSAR-8 — a re-read in flight: the failed state (and its Retry) stays
  // mounted, aria-disabled, so the focused Retry is never unmounted under focus.
  const [reading, setReading] = useState(false);
  const [kind, setKind] = useState<'access' | 'erasure'>('access');
  const [subjectKey, setSubjectKey] = useState('');
  const [receivedOn, setReceivedOn] = useState('');
  const [logOpen, setLogOpen] = useState(false);
  // DSAR-6 — a refused log names the field it belongs to, next to that field.
  const [fieldError, setFieldError] = useState<{ field: 'subjectKey' | 'receivedOn'; message: string } | null>(null);
  const keyRef = useRef<HTMLInputElement | null>(null);
  const dateRef = useRef<HTMLInputElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  /** DSAR-8 — set by Retry: a successful re-read removes the Retry, so focus
   *  moves to the section heading first. */
  const refocusHeading = useRef(false);

  // DSAR-4 — a failed RE-read keeps the rows it already has: `failed` shows above
  // them, and `rows` is only replaced by a successful read.
  const load = useCallback((): (() => void) => {
    let live = true;
    setReading(true);
    void listDsarRequests(orgId)
      .then((r) => {
        if (!live) return;
        if (refocusHeading.current) { refocusHeading.current = false; headingRef.current?.focus(); }
        setRows(r);
        setFailed(false);
      })
      .catch(() => {
        // DSAR-8 — the heading refocus belongs to the read Retry started; a later
        // unrelated reload must never take focus from where the operator is working.
        refocusHeading.current = false;
        if (live) { setFailed(true); setFailSeq((n) => n + 1); }
      })
      .finally(() => { if (live) setReading(false); });
    return () => { live = false; };
  }, [orgId]);

  // Another workspace's rows must never stand in for this one's, so only an org
  // change clears the list; a `reloadKey` bump re-reads without a loading flash.
  useEffect(() => { setRows(null); }, [orgId]);
  useEffect(() => load(), [load, reloadKey]);

  useEffect(() => {
    if (fieldError?.field === 'subjectKey') keyRef.current?.focus();
    else if (fieldError?.field === 'receivedOn') dateRef.current?.focus();
  }, [fieldError]);

  const openLog = (): void => {
    setKind('access');
    setSubjectKey('');
    setReceivedOn('');
    setFieldError(null);
    setLogOpen(true);
  };

  /** CreateDialog's submit: resolve to close it, `false` to keep it open with the
   *  refusal on its field (DSAR-6), throw to keep it open with the message in it. */
  const onLog = async (): Promise<void | false> => {
    const key = subjectKey.trim();
    if (!key) return false;
    setFieldError(null);
    try {
      // A bare date means the start of that day in the viewer's time zone.
      const receivedAt = receivedOn ? new Date(`${receivedOn}T00:00:00`).toISOString() : undefined;
      await logDsarRequest(orgId, { kind, subjectKey: key, ...(receivedAt ? { receivedAt } : {}) });
      // The dialog closes on resolve and its focus trap returns focus to the
      // Log a Request button (DSAR-8), so the toast announces the result.
      toast.success(t('dsarLogged', { subjectKey: key }));
      load();
    } catch (e) {
      if (e instanceof ConsentApiError && e.code === 'validation_error') {
        if (e.details.field === 'subjectKey') setFieldError({ field: 'subjectKey', message: t('dsarKeyRefused') });
        else if (/future/i.test(e.message)) setFieldError({ field: 'receivedOn', message: t('dsarDateFuture') });
        // DSAR-9 — the server's reason is English; say it in the viewer's language.
        else setFieldError({ field: 'subjectKey', message: t('dsarLogRefused') });
        return false;
      }
      throw new Error(t('dsarLogFailed'));
    }
  };

  // DSAR-5 — a partly answered request is still owed, so it needs action too
  // (not a self-serve partial export, which the backend closes).
  const needAction = rows?.filter(isOwed).length ?? 0;
  const keyInvalid = fieldError?.field === 'subjectKey';
  const dateInvalid = fieldError?.field === 'receivedOn';

  return (
    <section className="surface-card u-gap-2" aria-labelledby={titleId}>
      <div className="u-flex u-flex-wrap u-gap-2 u-items-center u-justify-between">
        <h2 id={titleId} ref={headingRef} tabIndex={-1} className="u-fs-16 u-m-0 u-flex u-gap-1 u-items-center"><InboxIcon /> {t('dsarTitle')}</h2>
        <Button variant="secondary" size="sm" onClick={openLog}><PlusIcon /> {t('dsarLogOpen')}</Button>
      </div>
      <p className="muted u-fs-13 u-m-0">{t('dsarLede')}</p>

      {logOpen ? (
        <CreateDialog
          title={t('dsarLogTitle')}
          submitLabel={<><PlusIcon /> {t('dsarLogButton')}</>}
          canSubmit={!!subjectKey.trim()}
          onSubmit={onLog}
          onClose={() => setLogOpen(false)}
          errorFallback={t('dsarLogFailed')}
        >
          {/* DSAR-1 — each field is the shared Field primitive (`.field`), so the
              hint and error sit under their own input, tied to it by
              aria-describedby, never inside its name (DSAR-2, DSAR-6). */}
          <SelectField
            label={t('dsarKindLabel')}
            value={kind}
            onChange={(e) => setKind(e.target.value === 'erasure' ? 'erasure' : 'access')}
          >
            <option value="access">{t('dsarKindAccess')}</option>
            <option value="erasure">{t('dsarKindErasure')}</option>
          </SelectField>
          <TextField
            ref={keyRef}
            label={t('subjectKeyLabel')}
            value={subjectKey}
            onChange={(e) => { setSubjectKey(e.target.value); if (keyInvalid) setFieldError(null); }}
            placeholder={t('subjectKeyPlaceholder')}
            error={keyInvalid ? fieldError.message : undefined}
          />
          <TextField
            ref={dateRef}
            label={t('dsarReceivedLabel')}
            type="date"
            value={receivedOn}
            max={todayLocal()}
            onChange={(e) => { setReceivedOn(e.target.value); if (dateInvalid) setFieldError(null); }}
            help={t('dsarReceivedHint')}
            error={dateInvalid ? fieldError.message : undefined}
          />
        </CreateDialog>
      ) : null}

      {failed ? (
        <InlineState
          key={failSeq}
          kind="failed"
          message={rows === null ? t('dsarLoadFailed') : t('dsarReloadFailed')}
          announce={rows === null ? t('dsarLoadFailed') : t('dsarReloadFailed')}
          announcePolite
          action={(
            <Button
              variant="secondary"
              size="sm"
              className={reading ? 'is-disabled' : undefined}
              aria-disabled={reading || undefined}
              aria-busy={reading || undefined}
              onClick={() => { if (reading) return; refocusHeading.current = true; load(); }}
            >{t('common:retry')}</Button>
          )}
        />
      ) : null}
      {rows === null ? (
        failed ? null : <InlineState kind="loading" />
      ) : rows.length === 0 ? (
        <InlineState kind="empty" message={t('dsarEmpty')} />
      ) : (
        <>
          <span className="u-label-sm">{t('dsarNeedActionCount', { count: needAction })}</span>
          <ul className="list-plain">
            {rows.map((r) => (
              <li key={r.id} className="list-row">
                <span className="list-row-id list-row-id--static">
                  <span className="list-row-name-wrap">
                    <span className="list-row-name-line u-flex u-flex-wrap u-gap-1 u-items-center">
                      <span className="list-row-name">{r.kind === 'erasure' ? t('dsarKindErasure') : t('dsarKindAccess')}</span>
                      <UrgencyChip r={r} />
                    </span>
                    <span className="list-row-sub u-break-anywhere">
                      {r.subjectKey
                        ? t('dsarSubjectLine', { subjectKey: r.subjectKey })
                        : t('dsarSubjectHashLine', { hash: r.subjectHash })}
                    </span>
                    <span className="list-row-sub">
                      {/* DSAR-7 — a partly answered request is still owed: show its due date. */}
                      {isOwed(r)
                        ? t('dsarOpenLine', { received: f.date(r.receivedAt), due: f.date(r.dueAt), channel: t(`dsarChannel_${r.channel}`) })
                        : t('dsarClosedLine', { received: f.date(r.receivedAt), completed: r.completedAt ? f.date(r.completedAt) : '—', channel: t(`dsarChannel_${r.channel}`) })}
                    </span>
                    {r.status === 'partial' ? <span className="list-row-sub">{t('dsarPartialLine', { count: r.outcome?.failed ?? 0 })}</span> : null}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
