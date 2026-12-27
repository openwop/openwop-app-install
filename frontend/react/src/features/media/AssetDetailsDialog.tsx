/**
 * Campaign Studio MED-01 (part) — edit an asset's tags and marketing details.
 *
 * The library stored a product, angle, background, industry, use case and SKU for an
 * asset, and the selection that picks campaign images reads them, but only the API
 * could set them: the page showed tags and offered no way to change either. This
 * dialog edits both through the existing media PATCH.
 *
 * The PATCH replaces the whole marketing object, so the save sends the stored object
 * with the edited fields laid over it. The palette, which this dialog does not show,
 * rides through untouched.
 *
 * ADR 0352 D7 (MED-01) adds the personas the asset suits (from campaign briefs, hidden
 * when that feature is off), the product it shows and which shot it is (from commerce,
 * hidden when that is off). A stored persona or product that no longer exists is shown
 * as such and kept until someone clears it, never dropped by opening the dialog.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Modal } from '../../ui/Modal.js';
import { Notice } from '../../ui/Notice.js';
import { SelectField, TextField } from '../../ui/Field.js';
import { SaveIcon } from '../../ui/icons/index.js';
import { useAllFeatureAccess } from '../../featureToggles/FeatureAccessContext.js';
import { listPersonas, type Persona } from '../campaign-brief/campaignBriefClient.js';
import { listProductsPage, type Product } from '../commerce/commerceClient.js';
import { copyWidthsFor, makeSizes } from './imageSizes.js';
import { absoluteServeUrl, updateAsset, type MediaAsset, type MediaMarketing } from './mediaClient.js';

/** Mirror the server's bounds (`mediaService` MAX.tags / MAX.tag / MKT_STR). */
export const MAX_TAGS = 24;
export const MAX_TAG_LEN = 48;
export const MAX_DETAIL_LEN = 160;

export const DETAIL_FIELDS = ['product', 'sku', 'angle', 'background', 'industry', 'useCase'] as const;
export type DetailField = typeof DETAIL_FIELDS[number];

/** Mirror the server (`mediaService` SHOT_ROLES, MKT_LIST_MAX). */
export const SHOT_ROLES = ['hero', 'angle', 'detail', 'packaging', 'label', 'lifestyle'] as const;
export const MAX_PERSONAS = 8;
/** How many active products the picker lists. */
export const PRODUCT_PICK_LIMIT = 100;

/** ADR 0352 D7 — the linked fields: empty string / empty list = none. */
export interface LinkedDetails { productId: string; shotRole: string; personaIds: string[] }

/** "a, b ,a" → ["a", "b"]: trimmed, blanks and repeats dropped, order kept. */
export function parseTags(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const tag = part.trim();
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

/** The marketing object to save: the stored one with the edited fields laid over it;
 *  a blanked field is removed. `null` (clear) when nothing is left. */
export function mergeMarketing(stored: MediaMarketing | undefined, edits: Record<DetailField, string>, linked?: LinkedDetails): MediaMarketing | null {
  const next: Record<string, unknown> = { ...(stored ?? {}) };
  for (const k of DETAIL_FIELDS) {
    const v = edits[k].trim();
    if (v) next[k] = v; else delete next[k];
  }
  if (linked) {
    if (linked.productId) next.productId = linked.productId; else delete next.productId;
    // A shot role describes a shot OF a product: none without one.
    if (linked.productId && linked.shotRole) next.shotRole = linked.shotRole; else delete next.shotRole;
    if (linked.personaIds.length > 0) next.personaIds = linked.personaIds.slice(0, MAX_PERSONAS); else delete next.personaIds;
  }
  return Object.keys(next).length > 0 ? (next as MediaMarketing) : null;
}

export function AssetDetailsDialog({
  orgId,
  asset,
  onClose,
  onSaved,
}: {
  orgId: string;
  asset: MediaAsset;
  onClose: () => void;
  onSaved: (updated: MediaAsset) => void;
}): JSX.Element {
  const { t } = useTranslation('media');
  const [tags, setTags] = useState(asset.tags.join(', '));
  const [fields, setFields] = useState<Record<DetailField, string>>(() => Object.fromEntries(DETAIL_FIELDS.map((k) => [k, asset.marketing?.[k] ?? ''])) as Record<DetailField, string>);
  const [linked, setLinked] = useState<LinkedDetails>(() => ({
    productId: asset.marketing?.productId ?? '',
    shotRole: asset.marketing?.shotRole ?? '',
    personaIds: asset.marketing?.personaIds ?? [],
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // ADR 1370 D2 — an image from before copies existed, or made by AI, has none yet.
  const [sizes, setSizes] = useState(asset.sizes);
  const [sizesNote, setSizesNote] = useState<'busy' | 'none' | 'failed' | null>(null);
  const addSizes = async (): Promise<void> => {
    setSizesNote('busy');
    try {
      const res = await fetch(absoluteServeUrl(asset.serveUrl), { credentials: 'include' });
      if (!res.ok) throw new Error(String(res.status));
      const updated = await makeSizes(orgId, asset, await res.blob());
      setSizes(updated.sizes);
      setSizesNote(updated.sizes ? null : 'none');
      if (updated.sizes) onSaved(updated);
    } catch {
      setSizesNote('failed');
    }
  };

  const { byId } = useAllFeatureAccess();
  const personasOn = byId['campaign-brief']?.enabled === true;
  const productsOn = byId.commerce?.enabled === true;
  const [personas, setPersonas] = useState<Persona[] | null | 'failed'>(null);
  const [products, setProducts] = useState<{ list: Product[]; more: boolean } | null | 'failed'>(null);
  useEffect(() => {
    if (!personasOn) return undefined;
    let live = true;
    listPersonas(orgId).then((p) => { if (live) setPersonas(p); }, () => { if (live) setPersonas('failed'); });
    return () => { live = false; };
  }, [orgId, personasOn]);
  useEffect(() => {
    if (!productsOn) return undefined;
    let live = true;
    listProductsPage(orgId, { state: 'active', limit: PRODUCT_PICK_LIMIT })
      .then((p) => { if (live) setProducts({ list: p.products, more: Boolean(p.nextCursor) }); }, () => { if (live) setProducts('failed'); });
    return () => { live = false; };
  }, [orgId, productsOn]);

  const togglePersona = (id: string): void => setLinked((cur) => ({
    ...cur,
    personaIds: cur.personaIds.includes(id) ? cur.personaIds.filter((x) => x !== id) : [...cur.personaIds, id],
  }));
  const personaList = Array.isArray(personas) ? personas : [];
  const missingPersonas = Array.isArray(personas) ? linked.personaIds.filter((id) => !personas.some((p) => p.id === id)) : [];
  const productList = products && products !== 'failed' ? products.list : [];
  const productMissing = Boolean(linked.productId) && products !== null && products !== 'failed' && !productList.some((p) => p.productId === linked.productId);
  const personaProblem = linked.personaIds.length > MAX_PERSONAS ? t('detailsTooManyPersonas', { max: MAX_PERSONAS }) : null;

  const parsed = parseTags(tags);
  const tagProblem = parsed.length > MAX_TAGS ? t('detailsTooManyTags', { max: MAX_TAGS })
    : parsed.some((x) => x.length > MAX_TAG_LEN) ? t('detailsTagTooLong', { max: MAX_TAG_LEN })
    : null;

  const save = async (): Promise<void> => {
    if (tagProblem || personaProblem) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await updateAsset(orgId, asset.assetId, { tags: parsed, marketing: mergeMarketing(asset.marketing, fields, linked) });
      onSaved(updated);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : t('detailsSaveError'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal onClose={onClose} label={t('detailsDialogTitle', { name: asset.name })}>
      <form className="u-grid u-gap-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <p className="u-label-sm u-text-muted">{t('detailsDialogHelp')}</p>
        <TextField
          label={t('detailsTags')}
          help={t('detailsTagsHelp')}
          error={tagProblem ?? undefined}
          value={tags}
          disabled={busy}
          onChange={(e) => setTags(e.target.value)}
        />
        {DETAIL_FIELDS.map((k) => (
          <TextField
            key={k}
            label={t(`detailsField_${k}`)}
            value={fields[k]}
            maxLength={MAX_DETAIL_LEN}
            disabled={busy}
            onChange={(e) => setFields({ ...fields, [k]: e.target.value })}
          />
        ))}
        {personasOn ? (
          <fieldset className="u-grid u-gap-1" disabled={busy}>
            <legend className="u-label-sm">{t('detailsPersonas')}</legend>
            {personas === null ? <p className="u-fs-12 muted u-m-0">{t('common:loading')}</p> : null}
            {personas === 'failed' ? <p className="u-fs-12 u-m-0">{t('detailsPersonasFailed')}</p> : null}
            {Array.isArray(personas) && personas.length === 0 && missingPersonas.length === 0 ? <p className="u-fs-12 muted u-m-0">{t('detailsPersonasNone')}</p> : null}
            {personaList.map((p) => (
              <label key={p.id} className="u-flex u-items-center u-gap-1">
                <input type="checkbox" checked={linked.personaIds.includes(p.id)} onChange={() => togglePersona(p.id)} />
                {p.name}{p.role ? <span className="muted">{` · ${p.role}`}</span> : null}
              </label>
            ))}
            {missingPersonas.map((id) => (
              <label key={id} className="u-flex u-items-center u-gap-1">
                <input type="checkbox" checked onChange={() => togglePersona(id)} />
                <span className="muted">{t('detailsPersonaRemoved')}</span>
              </label>
            ))}
            {personaProblem ? <p className="u-fs-12 u-m-0" role="alert">{personaProblem}</p> : <p className="u-fs-12 muted u-m-0">{t('detailsPersonasHelp')}</p>}
          </fieldset>
        ) : null}
        {productsOn ? (
          <>
            <SelectField
              label={t('detailsLinkedProduct')}
              help={products === 'failed' ? t('detailsProductsFailed') : products?.more ? t('detailsProductsFirst', { max: PRODUCT_PICK_LIMIT }) : t('detailsLinkedProductHelp')}
              value={linked.productId}
              disabled={busy || products === null}
              onChange={(e) => setLinked({ ...linked, productId: e.target.value })}
            >
              <option value="">{t('detailsNoProduct')}</option>
              {productMissing ? <option value={linked.productId}>{t('detailsProductRemoved')}</option> : null}
              {products === 'failed' && linked.productId ? <option value={linked.productId}>{t('detailsProductUnknown')}</option> : null}
              {productList.map((p) => <option key={p.productId} value={p.productId}>{p.name}</option>)}
            </SelectField>
            {linked.productId ? (
              <SelectField
                label={t('detailsShotRole')}
                value={linked.shotRole}
                disabled={busy}
                onChange={(e) => setLinked({ ...linked, shotRole: e.target.value })}
              >
                <option value="">{t('detailsShotRoleNone')}</option>
                {SHOT_ROLES.map((r) => <option key={r} value={r}>{t(`detailsShotRole_${r}`)}</option>)}
              </SelectField>
            ) : null}
          </>
        ) : null}
        {sizes ? <p className="u-fs-12 muted u-m-0" role="status">{t('sizesHas', { widths: sizes.map((s) => s.width).join(', ') })}</p>
          : copyWidthsFor(asset).length > 0 ? (
            <div className="u-grid u-gap-1">
              <div><Button type="button" variant="secondary" disabled={busy || sizesNote === 'busy'} aria-busy={sizesNote === 'busy'} onClick={() => void addSizes()}>{t(sizesNote === 'busy' ? 'sizesMaking' : 'sizesMake')}</Button></div>
              <p className="u-fs-12 muted u-m-0">{t('sizesHelp')}</p>
              {sizesNote === 'none' ? <p className="u-fs-12 u-m-0" role="status">{t('sizesNone')}</p> : null}
              {sizesNote === 'failed' ? <Notice variant="error" announce={t('sizesFailed')}>{t('sizesFailed')}</Notice> : null}
            </div>
          ) : null}
        {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
        <div className="action-bar u-justify-end">
          <Button type="button" variant="secondary" onClick={onClose}>{t('common:cancel')}</Button>
          <Button type="submit" variant="primary" disabled={busy || tagProblem !== null || personaProblem !== null} aria-busy={busy}>
            <SaveIcon aria-hidden /> {busy ? t('common:saving') : t('common:save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
