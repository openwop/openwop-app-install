/**
 * Appearance → "Workspace logo" (ADR 1193 D6). A workspace admin chooses which of
 * the workspace's brands is its identity, or "Use the app's logo". A brand with no
 * logo is listed but marked "no logo". Save is `PUT …/brand/workspace-identity`
 * (the backend's `host:members:manage` check is the authority; a 403 is said, not
 * hidden), and the signed-in chrome picks the change up at once through
 * `setWorkspaceIdentityBrand`.
 *
 * Renders nothing for a caller who is not a workspace admin (presentation only).
 * A FAILED read withholds the form: "Use the app's logo" shown over a read that
 * failed would let one Save clear a logo the panel never saw.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui/Button.js';
import { Field } from '../ui/Field.js';
import { Notice } from '../ui/Notice.js';
import { Skeleton } from '../ui/Skeleton.js';
import { toast } from '../ui/toast.js';
import { SaveIcon } from '../ui/icons/index.js';
import { ApiError } from '../client/requestJson.js';
import { useEffectiveAccess } from '../client/useEffectiveAccess.js';
import type { EffectiveAccess } from '../client/accessClient.js';
import { BrandLogo } from './BrandLogo.js';
import { setWorkspaceIdentityBrand } from './useWorkspaceIdentity.js';
import { getWorkspaceIdentity, hasLogo, listWorkspaceBrands, type WorkspaceBrandOption } from './workspaceIdentityClient.js';

/** The value the select uses for "Use the app's logo" (never a brand id). */
const APP_LOGO = '';

/** Presentation gate: the scope the PUT requires, or an authority that implies it. */
export function canSetWorkspaceLogo(a: EffectiveAccess): boolean {
  return a.superadmin === true || a.basis === 'tenant-owner' || a.scopes.includes('host:members:manage');
}

type Load =
  | { state: 'loading' }
  | { state: 'failed' }
  | { state: 'ready'; brands: WorkspaceBrandOption[]; savedBrandId: string | null };

export function WorkspaceLogoSection(): JSX.Element | null {
  const { t } = useTranslation('appearance');
  const access = useEffectiveAccess();
  const allowed = canSetWorkspaceLogo(access);
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [reload, setReload] = useState(0);
  const [choice, setChoice] = useState<string>(APP_LOGO);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!allowed) return;
    let live = true;
    setLoad({ state: 'loading' });
    void (async () => {
      try {
        const [brands, current] = await Promise.all([listWorkspaceBrands(), getWorkspaceIdentity()]);
        if (!live) return;
        setLoad({ state: 'ready', brands, savedBrandId: current.brandId });
        setChoice(current.brandId ?? APP_LOGO);
      } catch {
        if (live) setLoad({ state: 'failed' });
      }
    })();
    return () => { live = false; };
  }, [allowed, reload]);

  const selected = useMemo(
    () => (load.state === 'ready' ? load.brands.find((b) => b.id === choice) : undefined),
    [load, choice],
  );

  const save = useCallback(async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const read = await setWorkspaceIdentityBrand(choice === APP_LOGO ? null : choice);
      setLoad((prev) => (prev.state === 'ready' ? { ...prev, savedBrandId: read.brandId } : prev));
      toast.success(t('workspaceLogoSaved'));
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) setSaveError(t('workspaceLogoForbidden'));
      else if (err instanceof ApiError && err.status === 404) setSaveError(t('workspaceLogoBrandGone'));
      else setSaveError(t('workspaceLogoSaveFailed'));
    } finally {
      setSaving(false);
    }
  }, [choice, t]);

  if (!allowed) return null;

  const heading = <h2 className="u-fs-16 u-m-0">{t('workspaceLogoHeading')}</h2>;
  if (load.state === 'loading') {
    return <section className="surface-card u-grid u-gap-3 u-p-4">{heading}<Skeleton /></section>;
  }
  if (load.state === 'failed') {
    return (
      <section className="surface-card u-grid u-gap-3 u-p-4">
        {heading}
        <Notice variant="error">{t('workspaceLogoLoadFailed')}</Notice>
        <Button variant="secondary" className="u-self-start" onClick={() => setReload((n) => n + 1)}>{t('brandRetry')}</Button>
      </section>
    );
  }

  const dirty = (load.savedBrandId ?? APP_LOGO) !== choice;
  const previewSrc = selected?.logo?.markSrc ?? selected?.logo?.lockupSrc;
  const previewDark = selected?.logo?.markSrc ? selected.logo.markSrcDark : selected?.logo?.lockupSrcDark;

  return (
    <section className="surface-card u-grid u-gap-3 u-p-4" aria-labelledby="workspace-logo-heading">
      <h2 id="workspace-logo-heading" className="u-fs-16 u-m-0">{t('workspaceLogoHeading')}</h2>
      <p className="u-m-0 u-fs-13 muted">{t('workspaceLogoHint')}</p>
      <Field label={t('workspaceLogoLabel')} help={load.brands.length === 0 ? t('workspaceLogoNoBrands') : undefined}>
        {(p) => (
          <select {...p} value={choice} disabled={saving} onChange={(e) => { setChoice(e.target.value); setSaveError(null); }}>
            <option value={APP_LOGO}>{t('workspaceLogoUseApp')}</option>
            {load.brands.map((b) => (
              <option key={b.id} value={b.id}>
                {hasLogo(b.logo) ? b.name : t('workspaceLogoNoLogoOption', { name: b.name })}
              </option>
            ))}
          </select>
        )}
      </Field>
      <div className="appearance-preview-surface u-grid u-gap-2 u-p-3">
        <span className="u-label-sm">{t('workspaceLogoPreview')}</span>
        {choice === APP_LOGO ? (
          <span className="u-fs-13 muted">{t('workspaceLogoPreviewApp')}</span>
        ) : previewSrc ? (
          <BrandLogo src={previewSrc} srcDark={previewDark || undefined} imgClassName="appearance-preview-logo" />
        ) : (
          <span className="u-fs-13 muted">{t('workspaceLogoPreviewNone')}</span>
        )}
      </div>
      {saveError ? <Notice variant="error" announce={saveError}>{saveError}</Notice> : null}
      <div className="action-bar">
        <Button variant="primary" disabled={saving || !dirty} onClick={() => void save()}>
          <SaveIcon size={14} /> {saving ? t('saving') : t('workspaceLogoSave')}
        </Button>
      </div>
    </section>
  );
}
