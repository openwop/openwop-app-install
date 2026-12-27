/**
 * ADR 1285 (Campaign Studio KNO-13) — who may read a knowledge collection or document,
 * and which brands it belongs to.
 *
 * The summary always shows: "Everyone in the workspace" or "Only: <roles> (owners and
 * admins always)", and "Every brand" or the brand names. Editing loads the org's roles
 * and brands on demand.
 *
 *  - Access needs `host:members:manage` (the role managers): `canRestrict`.
 *  - Brands need write access: `canEditBrands`. Brands decide which campaign drafts may
 *    ground on the text; they never hide it from a person.
 *  - A role or brand that has since been deleted still shows, as "removed", so an admin
 *    can clear it. It grants nothing.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { Notice } from '../../ui/Notice.js';
import { toast } from '../../ui/toast.js';
import { LockIcon } from '../../ui/icons/index.js';
import { getAccessOptions, type AccessOptions } from './kbClient.js';

export interface AccessTarget {
  restrictedTo?: string[] | undefined;
  brands?: string[] | undefined;
}

export function AccessAndBrands({ orgId, kind, value, canRestrict, canEditBrands, saveAccess, saveBrands, onSaved }: {
  orgId: string;
  kind: 'collection' | 'document';
  value: AccessTarget;
  canRestrict: boolean;
  canEditBrands: boolean;
  saveAccess: (restrictedTo: string[] | null) => Promise<AccessTarget>;
  saveBrands: (brands: string[] | null) => Promise<AccessTarget>;
  onSaved: (next: AccessTarget) => void;
}): JSX.Element {
  const { t } = useTranslation('kb');
  const [options, setOptions] = useState<AccessOptions | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [editing, setEditing] = useState(false);
  const [restricted, setRestricted] = useState(value.restrictedTo !== undefined);
  const [roles, setRoles] = useState<string[]>(value.restrictedTo ?? []);
  const [brands, setBrands] = useState<string[]>(value.brands ?? []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const roleName = (id: string): string => options?.roles.find((r) => r.roleId === id)?.name ?? (options ? t('accessRemovedRole') : id);
  const brandName = (id: string): string => options?.brands.find((b) => b.brandId === id)?.name ?? (options ? t('accessRemovedBrand') : id);

  const load = (): void => {
    setLoadFailed(false);
    getAccessOptions(orgId).then(setOptions).catch(() => setLoadFailed(true));
  };
  const open = (): void => {
    setRestricted(value.restrictedTo !== undefined);
    setRoles(value.restrictedTo ?? []);
    setBrands(value.brands ?? []);
    setError(null);
    setEditing(true);
    if (!options) load();
  };
  // The summary names roles and brands once the options are loaded; before, it counts them.
  const accessText = value.restrictedTo === undefined
    ? t('accessEveryone')
    : value.restrictedTo.length === 0
      ? t('accessAdminsOnly')
      : options ? t('accessOnly', { roles: value.restrictedTo.map(roleName).join(', ') }) : t('accessOnlyCount', { count: value.restrictedTo.length });
  const brandText = !value.brands || value.brands.length === 0
    ? (kind === 'collection' ? t('brandsEvery') : t('brandsInherit'))
    : options ? value.brands.map(brandName).join(', ') : t('brandsCount', { count: value.brands.length });

  const save = async (): Promise<void> => {
    setSaving(true); setError(null);
    let next: AccessTarget = { ...value };
    try {
      const wantAccess = restricted ? roles : null;
      // Each field is taken from the saved row as it is, absent included: a cleared list
      // comes back with no field at all, and spreading it would keep the old value.
      if (canRestrict && JSON.stringify(wantAccess) !== JSON.stringify(value.restrictedTo ?? null)) next = { ...next, restrictedTo: (await saveAccess(wantAccess)).restrictedTo };
      const wantBrands = brands.length ? brands : null;
      if (canEditBrands && JSON.stringify(wantBrands) !== JSON.stringify(value.brands ?? null)) next = { ...next, brands: (await saveBrands(wantBrands)).brands };
      onSaved({ restrictedTo: next.restrictedTo, brands: next.brands });
      toast.success(t('accessSaved'));
      setEditing(false);
    } catch {
      setError(t('accessSaveFailed'));
    } finally { setSaving(false); }
  };
  const toggle = (list: string[], id: string): string[] => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  const canEdit = canRestrict || canEditBrands;
  const headingId = `kb-access-${kind}`;

  return (
    <section className="u-flex u-flex-col u-gap-1" aria-labelledby={headingId}>
      <h3 id={headingId} className="sr-only">{t('accessHeading')}</h3>
      <div className="u-flex u-items-center u-gap-2 u-wrap u-fs-13">
        {value.restrictedTo !== undefined ? <LockIcon size={13} aria-hidden /> : null}
        <span data-testid="kb-access-summary">{t('accessLabel')}: {accessText}</span>
        <span className="muted">·</span>
        <span data-testid="kb-brands-summary">{t('brandsLabel')}: {brandText}</span>
        {canEdit && !editing ? <Button variant="quiet" size="sm" onClick={open}>{t('accessEdit')}</Button> : null}
      </div>
      {editing ? (
        <form className="surface-card u-flex u-flex-col u-gap-2 u-p-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          {loadFailed ? <InlineState kind="failed" message={t('accessOptionsFailed')} announce={t('accessOptionsFailed')} announcePolite action={<Button variant="quiet" size="sm" onClick={load}>{t('common:retry')}</Button>} />
            : !options ? <InlineState kind="loading" message={t('accessOptionsLoading')} />
              : (
                <>
                  {canRestrict ? (
                    <fieldset className="u-flex u-flex-col u-gap-1">
                      <legend className="u-label-sm">{t('accessWho', { kind: t(`accessKind_${kind}`) })}</legend>
                      <label className="u-flex u-gap-2 u-items-center"><input type="radio" name={`${headingId}-who`} checked={!restricted} onChange={() => setRestricted(false)} /> {t('accessEveryone')}</label>
                      <label className="u-flex u-gap-2 u-items-center"><input type="radio" name={`${headingId}-who`} checked={restricted} onChange={() => setRestricted(true)} /> {t('accessOnlyThese')}</label>
                      {restricted ? (
                        <div className="u-flex u-flex-col u-gap-1 u-ml-3" role="group" aria-label={t('accessRolesGroup')}>
                          {options.roles.map((r) => (
                            <label key={r.roleId} className="u-flex u-gap-2 u-items-center"><input type="checkbox" checked={roles.includes(r.roleId)} onChange={() => setRoles(toggle(roles, r.roleId))} /> {r.name}</label>
                          ))}
                          {roles.filter((id) => !options.roles.some((r) => r.roleId === id)).map((id) => (
                            <label key={id} className="u-flex u-gap-2 u-items-center muted"><input type="checkbox" checked onChange={() => setRoles(toggle(roles, id))} /> {t('accessRemovedRole')}</label>
                          ))}
                          <p className="u-m-0 u-fs-12 muted">{t('accessAdminsAlways')}</p>
                        </div>
                      ) : null}
                    </fieldset>
                  ) : null}
                  {canEditBrands ? (
                    <fieldset className="u-flex u-flex-col u-gap-1">
                      <legend className="u-label-sm">{t('brandsWhich')}</legend>
                      {options.brands.length === 0 ? <p className="u-m-0 u-fs-12 muted">{t('brandsNone')}</p> : options.brands.map((b) => (
                        <label key={b.brandId} className="u-flex u-gap-2 u-items-center"><input type="checkbox" checked={brands.includes(b.brandId)} onChange={() => setBrands(toggle(brands, b.brandId))} /> {b.name}{b.archived ? <span className="muted"> ({t('brandsArchived')})</span> : null}</label>
                      ))}
                      {brands.filter((id) => !options.brands.some((b) => b.brandId === id)).map((id) => (
                        <label key={id} className="u-flex u-gap-2 u-items-center muted"><input type="checkbox" checked onChange={() => setBrands(toggle(brands, id))} /> {t('accessRemovedBrand')}</label>
                      ))}
                      <p className="u-m-0 u-fs-12 muted">{kind === 'collection' ? t('brandsHintCollection') : t('brandsHintDocument')}</p>
                    </fieldset>
                  ) : null}
                  {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
                  <div className="u-flex u-gap-2">
                    <Button type="submit" variant="primary" size="sm" disabled={saving}>{t('accessSave')}</Button>
                    <Button variant="quiet" size="sm" onClick={() => setEditing(false)}>{t('common:cancel')}</Button>
                  </div>
                </>
              )}
        </form>
      ) : null}
    </section>
  );
}
