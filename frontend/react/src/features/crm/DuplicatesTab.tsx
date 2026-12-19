/**
 * Campaign Studio CRM-06 — review duplicate contacts, merge them, and undo a merge.
 *
 * The server has found exact-email duplicates, merged contacts and reversed
 * merges since ADR 0209 and ADR 0264. No screen started any of it.
 *
 * - Nothing is read until "Find duplicates" is pressed: the search reads every
 *   contact in the workspace.
 * - A group shows its contacts side by side. The user chooses which one to keep;
 *   the others are merged into it one at a time, after a confirmation that names
 *   them. A merge that fails stops the rest, and the page says which contact it
 *   was and that the ones merged before it stand.
 * - Every merge made here is listed with an Undo, which calls the server's own
 *   reversal. The id it needs comes from the merge record, re-read after merging.
 * - "Duplicate" here means the same email. Near matches are not looked for.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { InlineState } from '../../ui/InlineState.js';
import { Notice } from '../../ui/Notice.js';
import { StateCard } from '../../ui/StateCard.js';
import { announce } from '../../ui/announce.js';
import { formatDate } from '../../i18n/format.js';
import {
  listContactMergeEvents, listDuplicateContacts, mergeContact, unmergeContact,
  type Contact, type ContactDuplicateGroup,
} from './crmClient.js';
import { crmActionError } from './crmUiHelpers.js';

type Load = { kind: 'idle' } | { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; groups: ContactDuplicateGroup[] };
/** A merge made on this screen that can still be undone. `mergeEventId` is absent
 *  when the record could not be read back; the merge still happened. */
export interface DoneMerge { survivorName: string; sourceName: string; sourceId: string; survivorId: string; mergeEventId?: string | undefined }

/** The oldest contact is offered as the one to keep: it is the likeliest to hold history. */
export function defaultSurvivor(contacts: Contact[]): string {
  return [...contacts].sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))[0]?.contactId ?? '';
}

export function DuplicatesTab(): JSX.Element {
  const { t } = useTranslation('crm');
  const [load, setLoad] = useState<Load>({ kind: 'idle' });
  const [keep, setKeep] = useState<Record<string, string>>({});
  const [confirming, setConfirming] = useState<ContactDuplicateGroup | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<DoneMerge[]>([]);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const find = useCallback(async (): Promise<void> => {
    setLoad({ kind: 'loading' });
    try {
      const groups = await listDuplicateContacts();
      if (!alive.current) return;
      setKeep(Object.fromEntries(groups.map((g) => [g.key, defaultSurvivor(g.contacts)])));
      setLoad({ kind: 'ready', groups });
    } catch { if (alive.current) setLoad({ kind: 'failed' }); }
  }, []);

  const survivorOf = (g: ContactDuplicateGroup): Contact | undefined => g.contacts.find((c) => c.contactId === keep[g.key]);

  const merge = async (g: ContactDuplicateGroup): Promise<void> => {
    const survivor = survivorOf(g);
    if (!survivor) return;
    setBusy(true); setError(null);
    const made: DoneMerge[] = [];
    let failedName = '';
    let failure: unknown;
    for (const source of g.contacts.filter((c) => c.contactId !== survivor.contactId)) {
      try {
        await mergeContact(survivor.contactId, source.contactId);
        made.push({ survivorName: survivor.name, sourceName: source.name, sourceId: source.contactId, survivorId: survivor.contactId });
      } catch (e) { failedName = source.name; failure = e; break; }
    }
    // The undo needs the merge record's id, which the merge call does not return.
    if (made.length > 0) {
      try {
        const events = await listContactMergeEvents();
        for (const m of made) m.mergeEventId = events.find((ev) => ev.survivorId === m.survivorId && ev.sourceId === m.sourceId && !ev.unmergedAt)?.mergeEventId;
      } catch { /* the merges stand; they are listed without an Undo */ }
    }
    if (!alive.current) return;
    setBusy(false);
    if (made.length > 0) {
      setDone((cur) => [...made, ...cur]);
      announce(t('duplicatesMerged', { count: made.length, name: survivor.name }));
    }
    // The dialog closes either way: after a partial merge its group is out of date,
    // and a second press would try to merge a contact that is already gone. The
    // failure is said on the page, above the re-read groups.
    setConfirming(null);
    if (failedName) setError(t('duplicatesMergeFailed', { name: failedName, reason: crmActionError(failure, 'actionFailed') }));
    void find();
  };

  const undo = async (m: DoneMerge): Promise<void> => {
    if (!m.mergeEventId) return;
    setBusy(true); setError(null);
    try {
      await unmergeContact(m.mergeEventId);
      if (!alive.current) return;
      setDone((cur) => cur.filter((x) => x.mergeEventId !== m.mergeEventId));
      announce(t('duplicatesUndone', { name: m.sourceName }));
      void find();
    } catch (e) {
      if (alive.current) setError(t('duplicatesUndoFailed', { name: m.sourceName, reason: crmActionError(e, 'actionFailed') }));
    } finally { if (alive.current) setBusy(false); }
  };

  const confirmSurvivor = confirming ? survivorOf(confirming) : undefined;
  const confirmOthers = confirming && confirmSurvivor ? confirming.contacts.filter((c) => c.contactId !== confirmSurvivor.contactId) : [];

  return (
    <div className="u-grid u-gap-3" data-testid="crm-duplicates">
      <div className="surface-card u-p-4 u-grid u-gap-2">
        <p className="u-m-0">{t('duplicatesIntro')}</p>
        <div><Button variant="primary" disabled={load.kind === 'loading' || busy} onClick={() => void find()}>{t(load.kind === 'idle' ? 'duplicatesFind' : 'duplicatesFindAgain')}</Button></div>
      </div>
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}

      {done.length > 0 ? (
        <section className="surface-card u-p-4 u-grid u-gap-2" aria-labelledby="crm-duplicates-done">
          <h3 id="crm-duplicates-done" className="u-m-0 u-fs-16">{t('duplicatesDoneHeading')}</h3>
          <ul className="u-m-0 u-p-0 u-list-none u-grid u-gap-1">
            {done.map((m) => (
              <li key={`${m.survivorId}:${m.sourceId}`} className="u-flex u-gap-2 u-items-center u-flex-wrap" data-testid="crm-duplicates-done-row">
                <span>{t('duplicatesDoneRow', { source: m.sourceName, survivor: m.survivorName })}</span>
                {m.mergeEventId
                  ? <Button variant="link" disabled={busy} aria-label={t('duplicatesUndoAria', { name: m.sourceName })} onClick={() => void undo(m)}>{t('duplicatesUndo')}</Button>
                  : <span className="u-fs-12 muted">{t('duplicatesUndoUnavailable')}</span>}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {load.kind === 'loading' ? <InlineState kind="loading" message={t('duplicatesLoading')} /> : null}
      {load.kind === 'failed' ? (
        <InlineState kind="failed" announce={t('duplicatesLoadFailed')} message={t('duplicatesLoadFailed')}
          action={<Button variant="secondary" size="sm" onClick={() => void find()}>{t('duplicatesRetry')}</Button>} />
      ) : null}
      {load.kind === 'ready' && load.groups.length === 0 ? <StateCard title={t('duplicatesNoneTitle')} body={t('duplicatesNoneBody')} /> : null}
      {load.kind === 'ready' ? load.groups.map((g) => (
        <section key={g.key} className="surface-card u-p-4 u-grid u-gap-2" aria-label={t('duplicatesGroupAria', { email: g.key })} data-testid="crm-duplicates-group">
          <h3 className="u-m-0 u-fs-16">{g.key} <span className="chip chip--muted">{t('duplicatesGroupCount', { count: g.contacts.length })}</span></h3>
          <fieldset className="u-grid u-gap-2 u-m-0 u-p-0 u-border-0">
            <legend className="u-label-sm">{t('duplicatesKeepLegend')}</legend>
            <div className="u-flex u-gap-3 u-flex-wrap">
              {g.contacts.map((c) => (
                <label key={c.contactId} className="surface-card u-p-3 u-grid u-gap-1" data-testid="crm-duplicates-contact">
                  <span className="u-iflex u-gap-2 u-items-center">
                    {/* The name is the radio's name; the details are its description, so a
                        screen reader hears "Ana Ruiz", then what sets this record apart. */}
                    <input type="radio" name={`keep-${g.key}`} aria-label={c.name} aria-describedby={`dup-${c.contactId}`}
                      checked={keep[g.key] === c.contactId} onChange={() => setKeep((cur) => ({ ...cur, [g.key]: c.contactId }))} />
                    <strong aria-hidden="true">{c.name}</strong>
                  </span>
                  <span id={`dup-${c.contactId}`} className="u-grid u-gap-1 u-fs-12 muted">
                    <span>{c.company || t('duplicatesNoCompany')}</span>
                    <span>{c.phone || t('duplicatesNoPhone')}</span>
                    <span>{c.createdAt ? t('duplicatesAdded', { when: formatDate(c.createdAt) }) : t('duplicatesAddedUnknown')}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <div><Button variant="secondary" disabled={busy || !survivorOf(g)} onClick={() => setConfirming(g)}>{t('duplicatesMerge', { count: g.contacts.length - 1 })}</Button></div>
        </section>
      )) : null}

      {confirming && confirmSurvivor ? (
        <ConfirmDialog
          title={t('duplicatesConfirmTitle', { name: confirmSurvivor.name })}
          body={t('duplicatesConfirmBody', { names: confirmOthers.map((c) => c.name).join(', '), count: confirmOthers.length })}
          confirmLabel={t('duplicatesConfirm')}
          busy={busy}
          onConfirm={() => void merge(confirming)}
          onCancel={() => setConfirming(null)}
        />
      ) : null}
    </div>
  );
}
