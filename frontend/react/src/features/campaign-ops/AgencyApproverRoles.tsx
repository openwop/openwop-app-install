/**
 * Campaign Studio GOV-01 (user decision 2026-12-18) — name the custom roles that
 * may cast the agency's vote for ONE client, beside owner, admin and editor.
 *
 * Shown on a client whose changes need both the client and the agency. The roles
 * are read when the control is opened, not when the page loads. A role that
 * cannot both answer approvals and edit the client's work is listed but cannot
 * be ticked, with the reason: an approved change is written under the agency
 * voter, so the voter must be able to write it. The server refuses the same.
 *
 * Saving closes this client's open reviews (the list of who votes is frozen into
 * a review when it opens), and the control says so before the save.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { CheckboxField } from '../../ui/Field.js';
import { InlineState } from '../../ui/InlineState.js';
import { Notice } from '../../ui/Notice.js';
import { listOrgRoles, type CustomRole } from '../../client/accessClient.js';
import { updateClient, CampaignOpsError, type ClientAccount } from './campaignOpsClient.js';

/** What a named role must carry (mirrors the server's AGENCY_APPROVER_ROLE_SCOPES). */
export const REQUIRED_SCOPES: readonly string[] = ['approvals:respond', 'workspace:write'];
export const canVoteForAgency = (role: Pick<CustomRole, 'scopes'>): boolean =>
  REQUIRED_SCOPES.every((s) => (role.scopes as readonly string[]).includes(s));

type Load = { kind: 'closed' } | { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; roles: CustomRole[] };

export function AgencyApproverRoles({ client, onClientChanged }: { client: ClientAccount; onClientChanged: (c: ClientAccount) => void }): JSX.Element {
  const { t } = useTranslation('campaign-ops');
  const named = client.agencyApproverRoles ?? [];
  const [load, setLoad] = useState<Load>({ kind: 'closed' });
  const [picked, setPicked] = useState<Set<string>>(new Set(named));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const open = async (): Promise<void> => {
    setLoad({ kind: 'loading' }); setError(null); setSaved(false); setPicked(new Set(named));
    try { setLoad({ kind: 'ready', roles: (await listOrgRoles(client.orgId)).customRoles }); }
    catch { setLoad({ kind: 'failed' }); }
  };

  const save = async (): Promise<void> => {
    setBusy(true); setError(null); setSaved(false);
    try {
      const next = await updateClient(client.orgId, { agencyApproverRoles: [...picked] });
      onClientChanged(next);
      setPicked(new Set(next.agencyApproverRoles ?? []));
      setSaved(true);
    } catch (e) {
      setError(e instanceof CampaignOpsError && e.message ? e.message : t('agencyRolesSaveFailed'));
    } finally { setBusy(false); }
  };

  const toggle = (roleId: string, on: boolean): void => {
    setSaved(false);
    setPicked((prev) => { const n = new Set(prev); if (on) n.add(roleId); else n.delete(roleId); return n; });
  };
  const changed = picked.size !== named.length || named.some((r) => !picked.has(r));

  return (
    <div className="u-grid u-gap-2" data-testid="agency-approver-roles">
      <p className="u-m-0 u-fw-600 u-fs-13">{t('agencyRolesTitle')}</p>
      <p className="u-m-0 u-fs-13 u-text-muted">{named.length === 0 ? t('agencyRolesNone') : t('agencyRolesCount', { count: named.length })}</p>
      {load.kind === 'closed' ? <div><Button size="sm" variant="secondary" onClick={() => void open()}>{t('agencyRolesChoose')}</Button></div> : null}
      {load.kind === 'loading' ? <InlineState kind="loading" message={t('agencyRolesLoading')} /> : null}
      {load.kind === 'failed' ? (
        <InlineState kind="failed" announce={t('agencyRolesLoadFailed')} message={t('agencyRolesLoadFailed')}
          action={<Button size="sm" variant="secondary" onClick={() => void open()}>{t('agencyRolesRetry')}</Button>} />
      ) : null}
      {load.kind === 'ready' ? (
        <>
          {load.roles.length === 0 ? <p className="u-m-0 u-fs-13">{t('agencyRolesNoCustom')}</p> : (
            <ul className="u-list-plain u-grid u-gap-1 u-m-0">
              {load.roles.map((r) => {
                const ok = canVoteForAgency(r);
                return (
                  <li key={r.roleId}>
                    <CheckboxField label={r.name} checked={picked.has(r.roleId)} disabled={busy || (!ok && !picked.has(r.roleId))}
                      onChange={(e) => toggle(r.roleId, e.target.checked)} {...(ok ? {} : { help: t('agencyRolesCannot') })} />
                  </li>
                );
              })}
            </ul>
          )}
          {named.filter((id) => !load.roles.some((r) => r.roleId === id)).map((id) => (
            <CheckboxField key={id} label={t('agencyRolesGone')} checked={picked.has(id)} disabled={busy} onChange={(e) => toggle(id, e.target.checked)} />
          ))}
          <p className="u-m-0 u-fs-12 u-text-muted">{t('agencyRolesClosesReviews')}</p>
          <div><Button size="sm" variant="primary" loading={busy} disabled={busy || !changed} onClick={() => void save()}>{t('agencyRolesSave')}</Button></div>
        </>
      ) : null}
      {saved ? <Notice variant="success" announce={t('agencyRolesSaved')}>{t('agencyRolesSaved')}</Notice> : null}
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
    </div>
  );
}
