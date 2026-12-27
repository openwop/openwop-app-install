/**
 * ADR 0330 addition A1 (Campaign Studio FRM-11) — who a form tells about a new
 * response, and whether they also get an email.
 *
 * No one ticked means the form's creator, as before. Only members who have signed in
 * (a `subject`) can be told; the server checks each one's access again when it sends,
 * so someone who left is skipped. The email goes only to a person who turned email
 * notifications on in their own settings, to the address they saved there; the hint
 * says so, because the form cannot turn that on for anyone.
 */
import { useEffect, useId, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { listMembers, type OrgMember } from '../../client/accessClient.js';
import { getAlertEmailStatus, type FormDef } from './formsClient.js';

export const MAX_ALERT_USERS = 10;

export function FormAlertPeople({ orgId, formId, saved, selected, email, onChange }: {
  orgId: string;
  formId: string;
  /** The saved form: the email status is read for what is saved, not the draft. */
  saved: Pick<FormDef, 'alertUserIds' | 'alertEmail' | 'createdBy'> | null;
  selected: readonly string[];
  email: boolean;
  onChange: (next: { alertUserIds: string[]; alertEmail: boolean }) => void;
}): JSX.Element {
  const { t } = useTranslation('forms');
  const id = useId();
  const [members, setMembers] = useState<OrgMember[] | 'loading' | 'failed'>('loading');
  useEffect(() => {
    let live = true;
    listMembers(orgId)
      .then((m) => { if (live) setMembers(m.filter((x) => !!x.subject)); })
      .catch(() => { if (live) setMembers('failed'); });
    return () => { live = false; };
  }, [orgId]);

  // Whose email copy will not be sent because their own email notifications are off.
  const savedKey = saved?.alertEmail ? `${(saved.alertUserIds ?? []).join(',')}|${saved.createdBy}` : '';
  const [emailOff, setEmailOff] = useState<string[]>([]);
  const [emailStatusFailed, setEmailStatusFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setEmailStatusFailed(false);
    if (!savedKey) { setEmailOff([]); return undefined; }
    getAlertEmailStatus(orgId, formId)
      .then((people) => { if (live) setEmailOff(people.filter((p) => !p.emailOn).map((p) => p.userId)); })
      .catch(() => { if (live) { setEmailOff([]); setEmailStatusFailed(true); } });
    return () => { live = false; };
  }, [orgId, formId, savedKey]);
  const nameOf = (userId: string): string => (Array.isArray(members) ? members.find((m) => m.subject === userId)?.displayName : undefined) ?? userId;

  const toggle = (subject: string, on: boolean): void => {
    const next = on ? [...selected.filter((s) => s !== subject), subject] : selected.filter((s) => s !== subject);
    onChange({ alertUserIds: next, alertEmail: email });
  };
  const full = selected.length >= MAX_ALERT_USERS;
  return (
    <fieldset className="u-grid u-gap-1" aria-describedby={`${id}-hint`}>
      <legend className="u-label-sm u-fw-600">{t('alertPeopleTitle')}</legend>
      <p id={`${id}-hint`} className="u-label-sm muted u-m-0">
        {selected.length ? t('alertPeopleHint', { max: MAX_ALERT_USERS }) : t('alertPeopleDefault')}
      </p>
      {members === 'loading' ? <p className="u-label-sm muted u-m-0">{t('alertPeopleLoading')}</p>
        : members === 'failed' ? <p className="u-label-sm muted u-m-0" role="status">{t('alertPeopleFailed')}</p>
        : members.map((m) => {
          const on = selected.includes(m.subject!);
          return (
            <label key={m.memberId} className="u-label-sm u-flex u-gap-1 u-items-center">
              <input type="checkbox" checked={on} disabled={!on && full} onChange={(e) => toggle(m.subject!, e.target.checked)} />
              {m.displayName}{m.email ? <span className="muted"> · {m.email}</span> : null}
            </label>
          );
        })}
      {/* Ids the list no longer shows (a member removed since) stay visible until cleared. */}
      {Array.isArray(members) ? selected.filter((s) => !members.some((m) => m.subject === s)).map((s) => (
        <label key={s} className="u-label-sm u-flex u-gap-1 u-items-center">
          <input type="checkbox" checked onChange={() => toggle(s, false)} />
          {t('alertPeopleUnknown', { id: s })}
        </label>
      )) : null}
      <label className="u-label-sm u-flex u-gap-1 u-items-center">
        <input type="checkbox" checked={email} aria-describedby={`${id}-email`} onChange={(e) => onChange({ alertUserIds: [...selected], alertEmail: e.target.checked })} />
        {t('alertEmail')}
      </label>
      <p id={`${id}-email`} className="u-label-sm muted u-m-0">{t('alertEmailHint')}</p>
      {email && emailOff.length ? (
        <p className="u-label-sm u-m-0" role="status">{t('alertEmailOff', { names: emailOff.map(nameOf).join(', ') })}</p>
      ) : null}
      {email && emailStatusFailed ? <p className="u-label-sm u-m-0" role="status">{t('alertEmailStatusFailed')}</p> : null}
    </fieldset>
  );
}
