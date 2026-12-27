/**
 * ADR 1323 D5 (Campaign Studio FRM-05) — "This person sent new details".
 *
 * A form never writes an existing contact by itself: anyone can type another person's
 * address. So the details this contact's own submissions carry, and its record does
 * not, are listed here, one card per submission, and a person accepts each value, all
 * of them, or dismisses the submission. Read on open, for this contact only (the touches
 * precedent: never fanned out across the list). The states are said, never blank.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal } from '../../ui/Modal.js';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { formatDateTime } from '../../i18n/format.js';
import {
  acceptFormSuggestion,
  dismissFormSuggestion,
  getFormSuggestions,
  type Contact,
  type FormSuggestion,
  type FormSuggestionValue,
} from './crmClient.js';
import { CrmRequestError } from './crmRequestError.js';

/** A value as the page shows it. */
function shown(v: string | number | boolean, yes: string, no: string): string {
  return typeof v === 'boolean' ? (v ? yes : no) : String(v);
}

export function ContactFormDetailsModal({ contact, onClose, onChanged }: { contact: Contact; onClose: () => void; onChanged?: (c: Contact) => void }): JSX.Element {
  const { t } = useTranslation('crm');
  const [state, setState] = useState<FormSuggestion[] | 'loading' | 'failed'>('loading');
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'done' | 'failed'; text: string } | null>(null);

  const load = useCallback(() => {
    let live = true;
    getFormSuggestions(contact.contactId)
      .then((r) => { if (live) setState(r); })
      .catch(() => { if (live) setState('failed'); });
    return () => { live = false; };
  }, [contact.contactId]);
  useEffect(() => load(), [load]);

  const act = async (s: FormSuggestion, what: 'all' | 'dismiss' | FormSuggestionValue): Promise<void> => {
    setBusy(s.submissionId);
    setNotice(null);
    try {
      if (what === 'dismiss') {
        await dismissFormSuggestion(contact.contactId, s.submissionId);
        setNotice({ kind: 'done', text: t('formDetailsDismissed') });
      } else {
        const updated = await acceptFormSuggestion(contact.contactId, s.submissionId, s.contactVersion, what === 'all' ? undefined : [what.to]);
        onChanged?.(updated);
        setNotice({ kind: 'done', text: t('formDetailsSaved') });
      }
    } catch (err) {
      setNotice({ kind: 'failed', text: err instanceof CrmRequestError && err.status === 409 ? t('formDetailsStale') : t('formDetailsActionFailed') });
    } finally {
      setBusy(null);
      load();
    }
  };

  const labelOf = (to: string, label: string): string =>
    to.startsWith('custom:') ? label : t(`formDetailsAttr_${to}`, { defaultValue: label });

  const title = t('formDetailsTitle', { name: contact.name });
  return (
    <Modal label={title} onClose={onClose} showClose>
      <div className="u-grid u-gap-3">
        <h2 className="u-fs-16 u-m-0">{title}</h2>
        <p className="muted u-fs-13 u-m-0">{t('formDetailsHint')}</p>
        {notice?.kind === 'failed' ? <InlineState kind="failed" message={notice.text} announce={notice.text} /> : null}
        {notice?.kind === 'done' ? <p className="u-fs-13 u-m-0" role="status">{notice.text}</p> : null}
        {state === 'loading' ? <InlineState kind="loading" message={t('formDetailsLoading')} />
          : state === 'failed' ? <InlineState kind="failed" message={t('formDetailsFailed')} announce={t('formDetailsFailed')} announcePolite />
          : state.length === 0 ? <InlineState kind="empty" message={t('formDetailsNone')} />
          : state.map((s) => (
            <section key={s.submissionId} className="surface-card u-p-3 u-grid u-gap-2" data-testid="form-details-card" aria-labelledby={`fd-${s.submissionId}`}>
              <h3 id={`fd-${s.submissionId}`} className="u-fs-14 u-m-0">{t('formDetailsFrom', { form: s.formTitle, when: formatDateTime(s.submittedAt) })}</h3>
              <ul className="u-grid u-gap-2 u-m-0 u-p-0 u-list-none">
                {s.values.map((v) => (
                  <li key={v.to} className="action-bar" data-testid="form-details-value">
                    <span className="u-fw-600">{labelOf(v.to, v.label)}</span>
                    <span>{shown(v.value, t('formDetailsYes'), t('formDetailsNo'))}</span>
                    <span className="muted u-fs-13">
                      {v.current === undefined ? t('formDetailsNowEmpty') : t('formDetailsNow', { value: shown(v.current, t('formDetailsYes'), t('formDetailsNo')) })}
                    </span>
                    <Button variant="quiet" size="sm" disabled={busy !== null} onClick={() => void act(s, v)}
                      aria-label={t('formDetailsUseLabel', { field: labelOf(v.to, v.label) })}>{t('formDetailsUse')}</Button>
                  </li>
                ))}
              </ul>
              <span className="action-bar">
                <Button size="sm" disabled={busy !== null} onClick={() => void act(s, 'all')}>{t('formDetailsUseAll')}</Button>
                <Button variant="quiet" size="sm" disabled={busy !== null} onClick={() => void act(s, 'dismiss')}>{t('formDetailsDismiss')}</Button>
              </span>
            </section>
          ))}
      </div>
    </Modal>
  );
}
