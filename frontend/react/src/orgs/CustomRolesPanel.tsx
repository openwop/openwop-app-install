/**
 * CustomRolesPanel — the org-defined custom-role builder section of the Orgs
 * admin page, extracted from OrgsPage (GAP-ANALYSIS E11). Presentational;
 * state + handlers stay lifted.
 */

import { Button } from '../ui/Button.js';
import { useEffect, useRef } from 'react';
import type { Dispatch, FormEvent, SetStateAction } from 'react';
import { StateCard } from '../ui/StateCard.js';
import { useTranslation } from 'react-i18next';
import type { CustomRole } from '../client/accessClient.js';
import { PencilIcon, TrashIcon } from '../ui/icons/index.js';
import { NEUTRAL_CHIP } from './orgUi.js';

/** ADR 0942 D13 — the job rights a custom role may carry, in plain words. Every
 *  other scope still shows its id. */
const SCOPE_LABEL_KEYS: Record<string, string> = {
  'host:content:publish': 'scopeContentPublish',
  'host:content:design': 'scopeContentDesign',
  'host:ads:spend': 'scopeAdsSpend',
  'host:comments:write': 'scopeCommentsWrite',
};

/** ADR 0942 D13 — starting points, not built-in roles: they fill the form, and the
 *  person names and adjusts the role before creating it. Each carries `runs:read`,
 *  which Reviews asks for before it shows an item to decide. */
export const ROLE_STARTERS: ReadonlyArray<{ id: 'publisher' | 'reviewer' | 'designer' | 'spender'; scopes: readonly string[] }> = [
  { id: 'publisher', scopes: ['runs:read', 'workspace:read', 'workspace:write', 'host:content:publish'] },
  // Reads, comments and decides reviews; cannot change a page.
  { id: 'reviewer', scopes: ['runs:read', 'workspace:read', 'host:comments:write', 'host:content:publish'] },
  { id: 'designer', scopes: ['runs:read', 'workspace:read', 'workspace:write', 'host:content:design'] },
  { id: 'spender', scopes: ['runs:read', 'workspace:read', 'approvals:respond', 'host:ads:spend'] },
];

const STARTER_LABEL = { publisher: 'roleStarterPublisher', reviewer: 'roleStarterReviewer', designer: 'roleStarterDesigner', spender: 'roleStarterSpender' } as const;

export interface CustomRolesPanelProps {
  customRoles: CustomRole[];
  roleName: string;
  setRoleName: (v: string) => void;
  roleScopes: Set<string>;
  setRoleScopes: Dispatch<SetStateAction<Set<string>>>;
  assignableScopes: string[];
  /** Creates a role, or saves `editingRole` when one is open. */
  onSubmitRole: (e: FormEvent) => void;
  editingRole: CustomRole | null;
  startEditRole: (r: CustomRole) => void;
  cancelEditRole: () => void;
  onDeleteRole: (r: CustomRole) => void;
  can: (scope: string) => boolean;
  toggleStr: (set: Set<string>, id: string) => Set<string>;
}

export function CustomRolesPanel({
  customRoles, roleName, setRoleName, roleScopes, setRoleScopes, assignableScopes,
  onSubmitRole, editingRole, startEditRole, cancelEditRole, onDeleteRole, can, toggleStr,
}: CustomRolesPanelProps): JSX.Element {
  const { t } = useTranslation('orgs');
  const formRef = useRef<HTMLFormElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const editButtons = useRef(new Map<string, HTMLButtonElement>());
  const editingId = editingRole?.roleId;
  // The form sits above the list: opening a role moves focus up to it, and closing it
  // moves focus back to that role, unless the person has already gone elsewhere.
  useEffect(() => {
    if (!editingId) return;
    const buttons = editButtons.current;
    const form = formRef.current;
    nameRef.current?.focus();
    return () => {
      const at = document.activeElement;
      if (!at || at === document.body || form?.contains(at)) buttons.get(editingId)?.focus();
    };
  }, [editingId]);
  return (
    <>
      <h3 className="u-fs-14 u-mt-5 u-flex u-items-center u-gap-2">
        <PencilIcon size={15} /> {t('customRolesHeading')} <span className="customroles-muted">{t('customRolesHeadingSuffix')}</span>
      </h3>
      <p className="customroles-muted">
        {t('customRolesIntro')}
      </p>
      {editingRole ? null : <div className="action-bar u-wrap u-mb-2" role="group" aria-label={t('roleStartersLabel')}>
        <span className="customroles-muted">{t('roleStartersLabel')}</span>
        {ROLE_STARTERS.map((starter) => (
          <Button key={starter.id} variant="quiet" type="button"
            onClick={() => {
              setRoleName(t(STARTER_LABEL[starter.id]));
              setRoleScopes(new Set(starter.scopes.filter((s) => assignableScopes.includes(s))));
            }}
          >
            {t(STARTER_LABEL[starter.id])}
          </Button>
        ))}
      </div>}
      {editingRole ? <p id="custom-role-editing" className="customroles-muted">{t('editingRoleNote', { name: editingRole.name })}</p> : null}
      <form ref={formRef} onSubmit={onSubmitRole} className="action-bar u-wrap u-mb-2">
        <input ref={nameRef} value={roleName} onChange={(e) => setRoleName(e.target.value)} placeholder={t('newRolePlaceholder')} aria-label={t(editingRole ? 'roleNameAriaLabel' : 'newRoleAriaLabel')} aria-describedby={editingRole ? 'custom-role-editing' : undefined} />
        <Button variant="primary"
          type="submit"
          disabled={!roleName.trim() || roleScopes.size === 0 || !can('host:roles:manage')}
          title={can('host:roles:manage') ? undefined : t('createRoleRequiresScope')}
        >
          {editingRole ? t('common:save') : t('createRole')}
        </Button>
        {editingRole ? <Button variant="secondary" onClick={cancelEditRole}>{t('common:cancel')}</Button> : null}
      </form>
      <div className="u-flex u-wrap u-gap-1-5 u-mb-3">
        {assignableScopes.map((s) => (
          <label
            key={s}
            className={`${NEUTRAL_CHIP} customroles-scope-toggle${roleScopes.has(s) ? '' : ' u-dim-unselected'}`}
          >
            <input type="checkbox" checked={roleScopes.has(s)} onChange={() => setRoleScopes((x) => toggleStr(x, s))} className="u-mr-1" />
            {SCOPE_LABEL_KEYS[s] ? <>{t(SCOPE_LABEL_KEYS[s])} <span className="customroles-muted">{s}</span></> : s}
          </label>
        ))}
      </div>
      {customRoles.length === 0 ? (
        <StateCard title={t('noCustomRolesYet')} />
      ) : (
        customRoles.map((r) => (
          <div key={r.roleId} className="surface-card u-mb-2">
            <div className="u-flex u-justify-between u-items-baseline u-gap-2">
              <strong>{r.name}</strong>
              <span className="action-bar">
                <Button
                  ref={(el) => { if (el) editButtons.current.set(r.roleId, el); else editButtons.current.delete(r.roleId); }}
                  variant="secondary" disabled={!can('host:roles:manage')} onClick={() => startEditRole(r)} aria-label={t('editRoleAriaLabel', { name: r.name })}
                >
                  <PencilIcon size={13} />
                </Button>
                <Button variant="secondary" disabled={!can('host:roles:manage')} onClick={() => void onDeleteRole(r)} aria-label={t('deleteRoleAriaLabel', { name: r.name })}>
                  <TrashIcon size={13} />
                </Button>
              </span>
            </div>
            <div className="u-flex u-wrap u-gap-1-5 u-mt-1-5">
              {r.scopes.length === 0 ? (
                <span className="chip chip--muted">{t('noScopes')}</span>
              ) : (
                r.scopes.map((s) => (
                  <span key={s} className={`${NEUTRAL_CHIP} u-fs-11`}>{s}</span>
                ))
              )}
            </div>
          </div>
        ))
      )}
    </>
  );
}
