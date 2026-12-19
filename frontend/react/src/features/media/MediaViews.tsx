/**
 * Media asset Card + Row — the two cells of the §4.5 collection-view canon
 * (rule 11) for the Media Library page. The Card fills a `.card-grid`; the Row
 * fills a `.surface-card.list-view`. Both derive their sub-line + chips from the
 * SAME helpers below, so the grid and list views never diverge. Composed from
 * existing primitives — no bespoke CSS. Preserves every asset datum/action:
 * thumbnail/preview (image assets) or a file icon, name, tag chips, the
 * usage/unused badge, and the Delete action.
 */

import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { IconButton } from '../../ui/IconButton.js';
import { ImageIcon, LinkIcon, ListIcon, TrashIcon, PencilIcon, ShieldIcon, BotIcon } from '../../ui/icons/index.js';
import { formatBytes, formatNumber } from '../../i18n/format.js';
import { absoluteServeUrl, type MediaAsset } from './mediaClient.js';

const isImage = (a: MediaAsset): boolean => a.contentType.startsWith('image/');

/** The short format label from the asset content-type — the `png` of `image/png`,
 *  else the full type. Shared by Card + Row. */
export function assetFormat(a: MediaAsset): string {
  const slash = a.contentType.lastIndexOf('/');
  return (slash >= 0 ? a.contentType.slice(slash + 1) : a.contentType).toUpperCase();
}

/** The contextual one-liner from REAL fields — format + human size. Shared by
 *  Card + Row. */
export function assetSubLine(a: MediaAsset): string {
  return `${assetFormat(a)} · ${formatBytes(a.sizeBytes)}`;
}

/** ADR 0818 §5 (MED2-M1) — the alt text a library thumbnail carries: its own
 *  alt text, else `""`. Every thumbnail sits beside its visible file name, so
 *  the name as alt would be read twice; a decorative image is `""` by
 *  definition. A preview WITHOUT a visible caption falls back to the name at
 *  the call site. */
export function assetAlt(a: MediaAsset): string {
  if (a.altTextSource === 'decorative') return '';
  return a.altText ?? '';
}

/** The asset thumbnail (image preview) or a file icon — shared by Card + Row. */
function AssetThumb({ a }: { a: MediaAsset }): JSX.Element {
  return isImage(a) ? (
    <img src={absoluteServeUrl(a.serveUrl)} alt={assetAlt(a)} className="media-thumb-img" />
  ) : (
    <ImageIcon aria-hidden />
  );
}

function AssetUsage({ a, t }: { a: MediaAsset; t: TFunction }): JSX.Element {
  return (
    <span className="u-label-sm">
      {a.usageCount > 0 ? t('usageCount', { count: a.usageCount, used: formatNumber(a.usageCount) }) : t('unused')}
    </span>
  );
}

/** ADR 0363 P1 — an alt-text status chip for image assets (color-never-alone:
 *  the label carries the meaning; the variant only reinforces it). */
function AltStatusChip({ a, t }: { a: MediaAsset; t: TFunction }): JSX.Element | null {
  if (!isImage(a)) return null;
  if (a.altTextSource === 'decorative') return <span className="chip chip--muted">{t('altDecorativeChip')}</span>;
  if (a.altText && a.altText.trim().length > 0) return <span className="chip chip--success">{t('altPresentLabel')}</span>;
  return <span className="chip chip--warning">{t('altMissingLabel')}</span>;
}

/** ADR 0945 P5 — the fidelity status of a generated asset (color-never-alone:
 *  the label carries the meaning). Shown only for assets with a generation
 *  stamp; the cached summary is for display — the publish gate reads the
 *  verdict store. */
export function FidelityChip({ a, t }: { a: MediaAsset; t: TFunction }): JSX.Element | null {
  const g = a.lineage?.grounding;
  if (!g) return null;
  const outcome = g.fidelity?.outcome;
  if (outcome === 'pass') return <span className="chip chip--success">{t('fidelityPass')}</span>;
  if (outcome === 'needs_review') return <span className="chip chip--warning">{t('fidelityReview')}</span>;
  if (outcome === 'fail') return <span className="chip chip--danger">{t('fidelityFail')}</span>;
  return g.productId ? <span className="chip chip--muted">{t('fidelityUnchecked')}</span> : null;
}

function AssetChips({ a, t }: { a: MediaAsset; t: TFunction }): JSX.Element {
  return (
    <>
      <span className="chip chip--muted">{assetFormat(a)}</span>
      {a.lineage?.generatedBy === 'ai' || a.lineage?.grounding ? <span className="chip chip--muted" data-testid="ai-made-chip">{t('aiMadeChip')}</span> : null}
      <FidelityChip a={a} t={t} />
      <AltStatusChip a={a} t={t} />
      {a.tags.map((tag) => (
        <span key={tag} className="chip">{tag}</span>
      ))}
    </>
  );
}

export function MediaAssetCard({
  asset: a,
  onDelete,
  onShowUsage,
  onEditAltText,
  onEditDetails,
  onShowProvenance,
  onMarkAi,
  deleting = false,
}: {
  asset: MediaAsset;
  /** ADR 0945 P5 — open the provenance drawer (generated assets only). */
  onShowProvenance?: () => void;
  /** MED-07 — record that this asset is AI-made (offered only while it is not). */
  onMarkAi?: () => void;
  onDelete: () => void;
  /** Open the "used by" list (ADR 0206 B4 usage refs). */
  onShowUsage?: () => void;
  /** ADR 0363 P1 — open the alt-text editor (image assets only). */
  onEditAltText?: () => void;
  /** MED-01 — open the tags and marketing details editor (any asset). */
  onEditDetails?: () => void;
  /** ADR 0818 §5 — the delete is reading usage before it asks: the trigger is busy. */
  deleting?: boolean;
}): JSX.Element {
  const { t } = useTranslation('media');
  return (
    <div className="surface-card u-gap-2 u-p-2">
      <div className="media-thumb">
        <AssetThumb a={a} />
      </div>
      <span className="media-asset-name" title={a.name}>{a.name}</span>
      <div className="u-flex u-wrap u-gap-1">
        <AssetChips a={a} t={t} />
      </div>
      <div className="action-bar u-justify-between">
        <AssetUsage a={a} t={t} />
        <span className="u-flex u-gap-1">
          {onEditDetails ? <IconButton label={t('detailsEditLabel')} icon={<ListIcon />} className="btn-ghost" onClick={onEditDetails} /> : null}
          {onEditAltText && isImage(a) ? <IconButton label={t('altEditLabel')} icon={<PencilIcon />} className="btn-ghost" onClick={onEditAltText} /> : null}
          {onShowProvenance && a.lineage?.grounding ? <IconButton label={t('provenanceLabel')} icon={<ShieldIcon />} className="btn-ghost" onClick={onShowProvenance} /> : null}
          {onMarkAi && a.lineage?.generatedBy !== 'ai' && !a.lineage?.grounding ? <IconButton label={t('markAiLabel')} icon={<BotIcon />} className="btn-ghost" onClick={onMarkAi} /> : null}
          {onShowUsage ? <IconButton label={t('usedByLabel')} icon={<LinkIcon />} className="btn-ghost" onClick={onShowUsage} /> : null}
          <IconButton label={t('deleteAssetLabel')} icon={<TrashIcon />} className="btn-ghost" onClick={onDelete} disabled={deleting} aria-busy={deleting || undefined} />
        </span>
      </div>
    </div>
  );
}

export function MediaAssetRow({
  asset: a,
  onDelete,
  onShowUsage,
  onEditAltText,
  onEditDetails,
  onShowProvenance,
  onMarkAi,
  deleting = false,
}: {
  asset: MediaAsset;
  /** ADR 0945 P5 — open the provenance drawer (generated assets only). */
  onShowProvenance?: () => void;
  /** MED-07 — record that this asset is AI-made (offered only while it is not). */
  onMarkAi?: () => void;
  onDelete: () => void;
  /** Open the "used by" list (ADR 0206 B4 usage refs). */
  onShowUsage?: () => void;
  /** ADR 0363 P1 — open the alt-text editor (image assets only). */
  onEditAltText?: () => void;
  /** MED-01 — open the tags and marketing details editor (any asset). */
  onEditDetails?: () => void;
  /** ADR 0818 §5 — the delete is reading usage before it asks: the trigger is busy. */
  deleting?: boolean;
}): JSX.Element {
  const { t } = useTranslation('media');
  return (
    <div className="list-row">
      <div className="list-row-id">
        <ImageIcon size={18} aria-hidden />
        <span className="list-row-name-wrap">
          <span className="list-row-name-line">
            <span className="list-row-name">{a.name}</span>
          </span>
          <span className="list-row-sub">{assetSubLine(a)}</span>
        </span>
      </div>
      <div className="list-row-meta">
        <AssetChips a={a} t={t} />
        <AssetUsage a={a} t={t} />
      </div>
      <div className="list-row-actions action-bar">
        {onEditDetails ? <IconButton label={t('detailsEditLabel')} icon={<ListIcon />} className="btn-ghost" onClick={onEditDetails} /> : null}
        {onEditAltText && isImage(a) ? <IconButton label={t('altEditLabel')} icon={<PencilIcon />} className="btn-ghost" onClick={onEditAltText} /> : null}
        {onShowProvenance && a.lineage?.grounding ? <IconButton label={t('provenanceLabel')} icon={<ShieldIcon />} className="btn-ghost" onClick={onShowProvenance} /> : null}
          {onMarkAi && a.lineage?.generatedBy !== 'ai' && !a.lineage?.grounding ? <IconButton label={t('markAiLabel')} icon={<BotIcon />} className="btn-ghost" onClick={onMarkAi} /> : null}
        {onShowUsage ? <IconButton label={t('usedByLabel')} icon={<LinkIcon />} className="btn-ghost" onClick={onShowUsage} /> : null}
        <IconButton label={t('deleteAssetLabel')} icon={<TrashIcon />} className="btn-ghost" onClick={onDelete} disabled={deleting} aria-busy={deleting || undefined} />
      </div>
    </div>
  );
}
