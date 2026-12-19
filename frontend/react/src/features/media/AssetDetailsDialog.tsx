/**
 * Campaign Studio MED-01 (part) — edit an asset's tags and marketing details.
 *
 * The library stored a product, angle, background, industry, use case and SKU for an
 * asset, and the selection that picks campaign images reads them, but only the API
 * could set them: the page showed tags and offered no way to change either. This
 * dialog edits both through the existing media PATCH.
 *
 * The PATCH replaces the whole marketing object, so the save sends the stored object
 * with the edited fields laid over it. The fields this dialog does not show (the linked
 * product, shot role, personas, palette) ride through untouched.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Modal } from '../../ui/Modal.js';
import { Notice } from '../../ui/Notice.js';
import { TextField } from '../../ui/Field.js';
import { SaveIcon } from '../../ui/icons/index.js';
import { updateAsset, type MediaAsset, type MediaMarketing } from './mediaClient.js';

/** Mirror the server's bounds (`mediaService` MAX.tags / MAX.tag / MKT_STR). */
export const MAX_TAGS = 24;
export const MAX_TAG_LEN = 48;
export const MAX_DETAIL_LEN = 160;

export const DETAIL_FIELDS = ['product', 'sku', 'angle', 'background', 'industry', 'useCase'] as const;
export type DetailField = typeof DETAIL_FIELDS[number];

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
export function mergeMarketing(stored: MediaMarketing | undefined, edits: Record<DetailField, string>): MediaMarketing | null {
  const next: Record<string, unknown> = { ...(stored ?? {}) };
  for (const k of DETAIL_FIELDS) {
    const v = edits[k].trim();
    if (v) next[k] = v; else delete next[k];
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const parsed = parseTags(tags);
  const tagProblem = parsed.length > MAX_TAGS ? t('detailsTooManyTags', { max: MAX_TAGS })
    : parsed.some((x) => x.length > MAX_TAG_LEN) ? t('detailsTagTooLong', { max: MAX_TAG_LEN })
    : null;

  const save = async (): Promise<void> => {
    if (tagProblem) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await updateAsset(orgId, asset.assetId, { tags: parsed, marketing: mergeMarketing(asset.marketing, fields) });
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
        {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
        <div className="action-bar u-justify-end">
          <Button type="button" variant="secondary" onClick={onClose}>{t('common:cancel')}</Button>
          <Button type="submit" variant="primary" disabled={busy || tagProblem !== null} aria-busy={busy}>
            <SaveIcon aria-hidden /> {busy ? t('common:saving') : t('common:save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
