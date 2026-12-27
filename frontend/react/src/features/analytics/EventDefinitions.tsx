/**
 * ADR 1282 (Campaign Studio ANL-01) — the event list on the Analytics page: the events
 * this client's site sends, each versioned; the app's own events (built in); the
 * customer-data event types (read-only, managed in Customer data); and what the site
 * sent in the last 30 days that the list does not cover.
 *
 * Editing needs write access (the server refuses otherwise; the controls are hidden).
 * Strict mode, which makes the site's intake REFUSE events the list does not cover, is
 * an admin's switch and asks before turning on: refused events are lost visitor data.
 * Every save names the version it edited; a peer's newer version is reported, never
 * overwritten.
 *
 * It loads when opened, like the tracking check beside it: most visits to the Analytics
 * page are for the numbers, and the page already makes many reads.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Field } from '../../ui/Field.js';
import { InlineState } from '../../ui/InlineState.js';
import { Modal } from '../../ui/Modal.js';
import { Notice } from '../../ui/Notice.js';
import { confirm } from '../../ui/confirm.js';
import { toast } from '../../ui/toast.js';
import { formatDate, formatNumber, formatRelativeTime } from '../../i18n/format.js';
import { useOrgEffectiveAccess } from '../../client/useEffectiveAccess.js';
import {
  EVENT_CATEGORIES, EventDefinitionError, getEventDefinitions, getEventDefinitionVersions, retireEventDefinition, saveEventDefinition, setEventListStrict,
  type EventCategory, type EventDefinition, type EventDefinitionDraft, type EventDefinitionsView, type EventPropDef, type EventPropType,
} from './analyticsClient.js';

/** A translate function with keys built at run time (the typed `t` widened). */
type LooseT = (k: string, o?: Record<string, unknown>) => string;

type Load = { kind: 'idle' } | { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; view: EventDefinitionsView };
type Editing = { draft: EventDefinitionDraft; nameKey?: string; version: number };
const PROP_TYPES: readonly EventPropType[] = ['string', 'number', 'boolean'];

export function EventDefinitions({ orgId }: { orgId: string }): JSX.Element {
  const { t } = useTranslation('analytics');
  const scopes = useOrgEffectiveAccess(orgId)?.scopes ?? [];
  const canEdit = scopes.includes('workspace:write');
  const canSetStrict = scopes.includes('host:members:manage');
  const [load, setLoad] = useState<Load>({ kind: 'idle' });
  const [editing, setEditing] = useState<Editing | null>(null);
  const [history, setHistory] = useState<{ name: string; versions: EventDefinition[] | 'loading' | 'failed' } | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  const reload = useCallback(() => {
    const mine = ++seq.current;
    setLoad((cur) => (cur.kind === 'ready' ? cur : { kind: 'loading' }));
    getEventDefinitions(orgId)
      .then((view) => { if (seq.current === mine) setLoad({ kind: 'ready', view }); })
      .catch(() => { if (seq.current === mine) setLoad({ kind: 'failed' }); });
  }, [orgId]);
  // A different client on the same page starts closed again.
  useEffect(() => { seq.current++; setLoad({ kind: 'idle' }); setEditing(null); setHistory(null); }, [orgId]);

  const toggleStrict = async (on: boolean): Promise<void> => {
    if (on && !(await confirm({ title: t('eventsStrictConfirmTitle'), body: t('eventsStrictConfirmBody'), confirmLabel: t('eventsStrictConfirmOk'), danger: true }))) return;
    setBusy(true);
    try {
      await setEventListStrict(orgId, on);
      toast.success(on ? t('eventsStrictOn') : t('eventsStrictOff'));
      reload();
    } catch (err) {
      toast.error(err instanceof EventDefinitionError && err.status === 403 ? t('eventsStrictAdminOnly') : t('eventsSaveFailed'));
    } finally { setBusy(false); }
  };

  const retire = async (d: EventDefinition): Promise<void> => {
    if (!(await confirm({ title: t('eventsRetireTitle', { name: d.name }), body: t('eventsRetireBody'), confirmLabel: t('eventsRetire') }))) return;
    try {
      await retireEventDefinition(orgId, d.nameKey, d.version);
      toast.success(t('eventsRetired', { name: d.name }));
    } catch (err) {
      toast.error(err instanceof EventDefinitionError && err.reason === 'version_conflict' ? t('eventsConflict') : t('eventsSaveFailed'));
    }
    reload();
  };

  const openHistory = (d: EventDefinition): void => {
    setHistory({ name: d.name, versions: 'loading' });
    getEventDefinitionVersions(orgId, d.nameKey)
      .then((versions) => setHistory((h) => (h && h.name === d.name ? { name: d.name, versions } : h)))
      .catch(() => setHistory((h) => (h && h.name === d.name ? { name: d.name, versions: 'failed' } : h)));
  };

  const heading = (
    <header className="u-flex u-items-center u-gap-2">
      <h2 id="event-list-heading" className="u-label-sm u-m-0">{t('eventsHeading')}</h2>
      {load.kind === 'idle' ? (
        <Button variant="secondary" size="sm" className="u-ml-auto" onClick={() => { setLoad({ kind: 'loading' }); reload(); }}>{t('eventsOpen')}</Button>
      ) : canEdit && load.kind === 'ready' ? (
        <Button variant="secondary" size="sm" className="u-ml-auto" onClick={() => setEditing({ draft: { name: '', category: 'custom', props: [] }, version: 0 })}>{t('eventsAdd')}</Button>
      ) : null}
    </header>
  );

  if (load.kind !== 'ready') {
    return (
      <section className="surface-card u-flex u-flex-col u-gap-2 u-p-4" aria-labelledby="event-list-heading">
        {heading}
        {load.kind === 'idle' ? <p className="u-m-0 u-fs-12 muted">{t('eventsIdleHint')}</p> : load.kind === 'loading'
          ? <InlineState kind="loading" message={t('eventsLoading')} />
          : <InlineState kind="failed" message={t('eventsLoadFailed')} announce={t('eventsLoadFailed')} announcePolite action={<Button variant="quiet" size="sm" onClick={reload}>{t('eventsRetry')}</Button>} />}
      </section>
    );
  }
  const { view } = load;
  const own = view.definitions;

  return (
    <section className="surface-card u-flex u-flex-col u-gap-3 u-p-4" aria-labelledby="event-list-heading">
      {heading}
      <p className="u-m-0 u-fs-12 muted">{own.length ? t('eventsHint') : t('eventsHintEmpty')}</p>

      <label className="u-flex u-gap-2 u-items-center u-fs-13">
        <input type="checkbox" checked={view.strict} disabled={!canSetStrict || busy || own.length === 0} onChange={(e) => void toggleStrict(e.target.checked)} />
        <span>{t('eventsStrictLabel')}</span>
      </label>
      <p className="u-m-0 u-fs-12 muted">{!canSetStrict ? t('eventsStrictAdminHint') : own.length === 0 ? t('eventsStrictNeedsList') : t('eventsStrictHint')}</p>
      {view.strict ? <Notice variant="warning">{t('eventsStrictNotice')}</Notice> : null}

      {view.problems.length ? (
        <div className="u-flex u-flex-col u-gap-1">
          <h3 className="u-label-sm u-m-0">{t('eventsProblemsHeading')}</h3>
          <table className="data-table" aria-label={t('eventsProblemsHeading')}>
            <thead><tr><th scope="col">{t('eventsColName')}</th><th scope="col">{t('eventsColProblem')}</th><th scope="col">{t('eventsColLastSeen')}</th><th scope="col"><span className="sr-only">{t('eventsColActions')}</span></th></tr></thead>
            <tbody>
              {view.problems.map((p) => (
                <tr key={p.nameKey} data-problem={p.nameKey}>
                  <td>{p.nameKey === '*other*' ? <em>{t('eventsOtherNames')}</em> : <code>{p.name}</code>}</td>
                  <td className="u-fs-13">
                    {[
                      p.unlisted ? t('eventsProblemUnlisted', { count: p.unlisted, n: formatNumber(p.unlisted) }) : '',
                      p.retired ? t('eventsProblemRetired', { count: p.retired, n: formatNumber(p.retired) }) : '',
                      p.mismatch ? t('eventsProblemMismatch', { count: p.mismatch, n: formatNumber(p.mismatch) }) : '',
                    ].filter(Boolean).join(' · ')}
                    {p.lastMissing?.length ? <div className="muted">{t('eventsMissing', { props: p.lastMissing.join(', ') })}</div> : null}
                    {p.lastWrongType?.length ? <div className="muted">{t('eventsWrongType', { props: p.lastWrongType.join(', ') })}</div> : null}
                    {p.refused ? <div><span className="chip chip--warning">{t('eventsRefused', { count: p.refused, n: formatNumber(p.refused) })}</span></div> : null}
                  </td>
                  <td className="u-fs-13">{formatRelativeTime(p.lastSeen)}</td>
                  <td>
                    {canEdit && p.unlisted && p.nameKey !== '*other*' && !own.some((d) => d.nameKey === p.nameKey) ? (
                      <Button variant="quiet" size="sm" onClick={() => setEditing({ draft: { name: p.name, category: 'custom', props: [] }, version: 0 })}>{t('eventsAddThis')}</Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : own.length ? <p className="u-m-0 u-fs-12 muted">{t('eventsNoProblems')}</p> : null}

      <div className="u-flex u-flex-col u-gap-1">
        <h3 className="u-label-sm u-m-0">{t('eventsOwnHeading')}</h3>
        {own.length === 0 ? <p className="u-m-0 u-fs-13 muted">{t('eventsOwnEmpty')}</p> : (
          <table className="data-table" aria-label={t('eventsOwnHeading')}>
            <thead><tr><th scope="col">{t('eventsColName')}</th><th scope="col">{t('eventsColCategory')}</th><th scope="col">{t('eventsColProps')}</th><th scope="col">{t('eventsColVersion')}</th><th scope="col"><span className="sr-only">{t('eventsColActions')}</span></th></tr></thead>
            <tbody>
              {own.map((d) => (
                <tr key={d.nameKey} data-definition={d.nameKey}>
                  <td>
                    <code>{d.name}</code>{d.status === 'retired' ? <> <span className="chip chip--muted">{t('eventsRetiredChip')}</span></> : null}
                    {d.description ? <div className="u-fs-12 muted">{d.description}</div> : null}
                  </td>
                  <td>{t(`eventsCategory_${d.category}`)}</td>
                  <td className="u-fs-13">{propsSummary(d.props, t as LooseT)}</td>
                  <td><span className="chip">{t('eventsVersion', { v: d.version })}</span></td>
                  <td className="u-flex u-gap-1">
                    <Button variant="quiet" size="sm" onClick={() => openHistory(d)} aria-label={t('eventsHistoryOf', { name: d.name })}>{t('eventsHistory')}</Button>
                    {canEdit && d.status === 'active' ? (
                      <>
                        <Button variant="quiet" size="sm" aria-label={t('eventsEditOf', { name: d.name })}
                          onClick={() => setEditing({ draft: { name: d.name, category: d.category, ...(d.description ? { description: d.description } : {}), props: d.props.map((p) => ({ ...p })) }, nameKey: d.nameKey, version: d.version })}>{t('eventsEdit')}</Button>
                        <Button variant="quiet" size="sm" aria-label={t('eventsRetireOf', { name: d.name })} onClick={() => void retire(d)}>{t('eventsRetire')}</Button>
                      </>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <details>
        <summary className="u-fs-13">{t('eventsBuiltInHeading', { count: view.builtIn.length })}</summary>
        <ul className="u-list-none u-p-0 u-m-0 u-grid u-gap-1 u-mt-2">
          {view.builtIn.map((b) => (
            <li key={b.nameKey} className="u-fs-13">
              <code>{b.name}</code> · {t(`eventsCategory_${b.category}`)} · <span className="muted">{b.note === 'server' ? t('eventsBuiltInServer') : t('eventsBuiltInBeacon')}</span>
            </li>
          ))}
        </ul>
      </details>

      <details>
        <summary className="u-fs-13">{t('eventsCustomerHeading', { count: view.customerData.length })}</summary>
        <p className="u-m-0 u-mt-2 u-fs-12 muted">{view.customerDataUnavailable ? t('eventsCustomerUnavailable') : t('eventsCustomerHint')}</p>
        {view.customerData.length ? (
          <ul className="u-list-none u-p-0 u-m-0 u-grid u-gap-1 u-mt-1">
            {view.customerData.map((c) => <li key={c.eventType} className="u-fs-13"><code>{c.eventType}</code> <span className="chip">{t('eventsVersion', { v: c.version })}</span></li>)}
          </ul>
        ) : null}
      </details>

      {editing ? (
        <DefinitionEditor orgId={orgId} editing={editing} limits={view.limits}
          onClose={() => setEditing(null)}
          onSaved={(d) => { setEditing(null); toast.success(t('eventsSaved', { name: d.name, v: d.version })); reload(); }}
          onConflict={reload} />
      ) : null}
      {history ? (
        <Modal label={t('eventsHistoryTitle', { name: history.name })} onClose={() => setHistory(null)} showClose>
          <h2 className="u-label-sm u-m-0">{t('eventsHistoryTitle', { name: history.name })}</h2>
          {history.versions === 'loading' ? <InlineState kind="loading" message={t('eventsLoading')} />
            : history.versions === 'failed' ? <InlineState kind="failed" message={t('eventsLoadFailed')} />
              : (
                <ol className="u-list-none u-p-0 u-m-0 u-grid u-gap-2" aria-label={t('eventsHistoryTitle', { name: history.name })}>
                  {history.versions.map((v) => (
                    <li key={v.version} className="u-fs-13" data-version={v.version}>
                      <span className="chip">{t('eventsVersion', { v: v.version })}</span>{' '}
                      {v.status === 'retired' ? <span className="chip chip--muted">{t('eventsRetiredChip')}</span> : null}{' '}
                      <span className="muted">{formatDate(v.createdAt)}</span>
                      <div>{t(`eventsCategory_${v.category}`)} · {propsSummary(v.props, t as LooseT)}</div>
                      {v.description ? <div className="muted">{v.description}</div> : null}
                    </li>
                  ))}
                </ol>
              )}
        </Modal>
      ) : null}
    </section>
  );
}

function propsSummary(props: EventPropDef[], t: LooseT): string {
  if (!props.length) return t('eventsNoProps');
  return props.map((p) => `${p.name}: ${t(`eventsType_${p.type}`)}${p.required ? ` (${t('eventsRequired')})` : ''}`).join(', ');
}

function DefinitionEditor({ orgId, editing, limits, onClose, onSaved, onConflict }: {
  orgId: string; editing: Editing; limits: EventDefinitionsView['limits'];
  onClose: () => void; onSaved: (d: EventDefinition) => void; onConflict: () => void;
}): JSX.Element {
  const { t } = useTranslation('analytics');
  const [draft, setDraft] = useState<EventDefinitionDraft>(editing.draft);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ field?: string; message: string } | null>(null);
  const isNew = !editing.nameKey;
  const title = isNew ? t('eventsAddTitle') : t('eventsEditTitle', { name: editing.draft.name, v: editing.version });

  const setProp = (ix: number, patch: Partial<EventPropDef>): void => setDraft((d) => ({ ...d, props: d.props.map((p, i) => (i === ix ? { ...p, ...patch } : p)) }));
  const save = async (): Promise<void> => {
    setSaving(true); setError(null);
    try {
      const body: EventDefinitionDraft = { name: draft.name.trim(), category: draft.category, props: draft.props.map((p) => ({ ...p, name: p.name.trim() })), ...(draft.description?.trim() ? { description: draft.description.trim() } : {}) };
      onSaved(await saveEventDefinition(orgId, body, editing.version, editing.nameKey));
    } catch (err) {
      if (err instanceof EventDefinitionError && err.reason === 'version_conflict') { setError({ message: t('eventsConflict') }); onConflict(); }
      else if (err instanceof EventDefinitionError && err.reason === 'built_in') setError({ field: 'name', message: t('eventsBuiltInTaken') });
      else if (err instanceof EventDefinitionError && err.status === 400) setError({ ...(err.field ? { field: err.field } : {}), message: err.message });
      else setError({ message: t('eventsSaveFailed') });
    } finally { setSaving(false); }
  };

  return (
    <Modal label={title} onClose={onClose} showClose>
      <form className="u-flex u-flex-col u-gap-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <h2 className="u-label-sm u-m-0">{title}</h2>
        <Field label={t('eventsFieldName')} required help={isNew ? t('eventsFieldNameHelp') : t('eventsFieldNameFixed')} error={error?.field === 'name' ? error.message : undefined}>
          {(w) => <input {...w} className="ui-input" value={draft.name} maxLength={limits.name} readOnly={!isNew} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} />}
        </Field>
        <Field label={t('eventsFieldCategory')} error={error?.field === 'category' ? error.message : undefined}>
          {(w) => (
            <select {...w} className="ui-input" value={draft.category} onChange={(e) => setDraft((d) => ({ ...d, category: e.target.value as EventCategory }))}>
              {EVENT_CATEGORIES.map((c) => <option key={c} value={c}>{t(`eventsCategory_${c}`)}</option>)}
            </select>
          )}
        </Field>
        <Field label={t('eventsFieldDescription')} error={error?.field === 'description' ? error.message : undefined}>
          {(w) => <textarea {...w} className="ui-input" rows={2} maxLength={limits.description} value={draft.description ?? ''} onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))} />}
        </Field>
        <fieldset className="u-flex u-flex-col u-gap-2 u-m-0 u-p-0 u-border-0">
          <legend className="u-label-sm">{t('eventsFieldProps')}</legend>
          {draft.props.length === 0 ? <p className="u-m-0 u-fs-12 muted">{t('eventsFieldPropsEmpty')}</p> : null}
          {draft.props.map((p, ix) => (
            <div key={ix} className="u-flex u-gap-2 u-items-center" data-prop-row={ix}>
              <input className="ui-input" aria-label={t('eventsPropName', { n: ix + 1 })} value={p.name} maxLength={limits.propName} onChange={(e) => setProp(ix, { name: e.target.value })} />
              <select className="ui-input u-w-auto" aria-label={t('eventsPropType', { n: ix + 1 })} value={p.type} onChange={(e) => setProp(ix, { type: e.target.value as EventPropType })}>
                {PROP_TYPES.map((ty) => <option key={ty} value={ty}>{t(`eventsType_${ty}`)}</option>)}
              </select>
              <label className="u-flex u-gap-1 u-items-center u-fs-13">
                <input type="checkbox" checked={p.required} onChange={(e) => setProp(ix, { required: e.target.checked })} />
                <span>{t('eventsRequired')}</span>
              </label>
              <Button variant="quiet" size="sm" aria-label={t('eventsPropRemove', { n: ix + 1 })} onClick={() => setDraft((d) => ({ ...d, props: d.props.filter((_, i) => i !== ix) }))}>{t('eventsRemove')}</Button>
            </div>
          ))}
          {error?.field === 'props' ? <p className="u-m-0 u-fs-12" role="alert">{error.message}</p> : null}
          <div>
            <Button variant="quiet" size="sm" disabled={draft.props.length >= limits.props} onClick={() => setDraft((d) => ({ ...d, props: [...d.props, { name: '', type: 'string', required: false }] }))}>{t('eventsPropAdd')}</Button>
          </div>
        </fieldset>
        {error && !['name', 'category', 'description', 'props'].includes(error.field ?? '') ? <Notice variant="error">{error.message}</Notice> : null}
        <div className="u-flex u-gap-2 u-justify-end">
          <Button variant="quiet" onClick={onClose}>{t('eventsCancel')}</Button>
          <Button type="submit" variant="primary" disabled={saving || !draft.name.trim()}>{isNew ? t('eventsAddSave') : t('eventsSaveVersion', { v: editing.version + 1 })}</Button>
        </div>
      </form>
    </Modal>
  );
}
