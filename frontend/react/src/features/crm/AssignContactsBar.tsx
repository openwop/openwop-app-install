/**
 * ADR 1256 D5 — the bulk bar a workspace admin sees above the selected contacts:
 * choose a client, assign (or move) every selected contact to it, and be told what
 * happened to each. The server re-checks the admin right and writes each contact on
 * its own, so a partial result is reported as one, never as a success, and the contacts
 * that were not assigned stay selected.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { toast } from '../../ui/toast.js';
import { announce } from '../../ui/announce.js';
import { assignContacts, type Contact } from './crmClient.js';
import type { Org } from './crmOrgClient.js';
import { crmActionError } from './crmUiHelpers.js';

export function AssignContactsBar({ rows, orgs, onDone }: {
  rows: Contact[];
  orgs: Org[] | null;
  /** The contacts that were not assigned, to keep selected. */
  onDone: (left: string[]) => void;
}): JSX.Element {
  const { t } = useTranslation('crm');
  const [orgId, setOrgId] = useState('');
  const [busy, setBusy] = useState(false);
  const moving = rows.filter((c) => c.orgId && c.orgId !== orgId).length;

  const run = async (): Promise<void> => {
    if (!orgId) return;
    setBusy(true);
    try {
      const results = await assignContacts(rows.map((c) => c.contactId), orgId);
      const changed = results.filter((r) => r.outcome === 'assigned' || r.outcome === 'moved').length;
      const missing = results.filter((r) => r.outcome === 'not_found').length;
      // ADR 1256 P3 — the client already has a contact at that address: nothing changed.
      const conflicts = results.filter((r) => r.outcome === 'conflict').length;
      // Its client's copy of the person's no did not fit on a full suppression list: not moved.
      const listFull = results.filter((r) => r.outcome === 'refusal_not_kept').length;
      const name = orgs?.find((o) => o.orgId === orgId)?.name ?? orgId;
      const message = [
        missing > 0 ? t('assignPartial', { count: changed, name, missing }) : t('assignDone', { count: changed, name }),
        ...(conflicts > 0 ? [t('assignConflicts', { count: conflicts, name })] : []),
        ...(listFull > 0 ? [t('assignListFull', { count: listFull })] : []),
      ].join(' ');
      if (missing > 0 || conflicts > 0 || listFull > 0) toast.error(message); else toast.success(message);
      announce(message);
      onDone(results.filter((r) => r.outcome === 'conflict' || r.outcome === 'refusal_not_kept' || r.outcome === 'not_found').map((r) => r.contactId));
    } catch (err) {
      toast.error(crmActionError(err, 'assignFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="action-bar">
      <label className="u-flex u-items-center u-gap-2">
        <span className="u-label-sm">{t('assignToLabel', { count: rows.length })}</span>
        <select value={orgId} onChange={(e) => setOrgId(e.target.value)} disabled={busy || orgs === null}>
          <option value="">{t('assignChooseClient')}</option>
          {(orgs ?? []).map((o) => <option key={o.orgId} value={o.orgId}>{o.name}</option>)}
        </select>
      </label>
      <Button variant="primary" size="sm" disabled={busy || !orgId} onClick={() => void run()}>{t('assignAction')}</Button>
      {moving > 0 ? <span className="muted u-fs-12">{t('assignMovesNote', { count: moving })}</span> : null}
    </span>
  );
}
