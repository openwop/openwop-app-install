/**
 * Campaign Studio MED-07 (part) — a person records that an uploaded file is AI-made.
 *
 * The server has accepted the marker since ADR 0229, and the publish check reads
 * it, but no screen could set it: an AI image made elsewhere and uploaded here
 * went out with no AI label.
 *
 * The confirmation says what the mark does, because it cannot be undone:
 * publishing adds an AI label where the destination needs one, and an asset
 * linked to a catalog product is held back from publishing.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { markAssetAiMade, type MediaAsset } from './mediaClient.js';

/** AI-made by the asset's own record: a stated marker or a generation stamp. */
export function isAiMade(a: MediaAsset): boolean {
  return a.lineage?.generatedBy === 'ai' || !!a.lineage?.grounding;
}

export function MarkAiDialog({ orgId, asset, onClose, onSaved }: {
  orgId: string; asset: MediaAsset; onClose: () => void; onSaved: (updated: MediaAsset) => void;
}): JSX.Element {
  const { t } = useTranslation('media');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const linked = !!asset.marketing?.productId;

  const save = async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      const updated = await markAssetAiMade(orgId, asset);
      // The server is the record: say "marked" only if it says so.
      if (!isAiMade(updated)) { setError(t('markAiNotKept')); return; }
      onSaved(updated);
      onClose();
    } catch { setError(t('markAiFailed')); }
    finally { setBusy(false); }
  };

  return (
    <ConfirmDialog
      title={t('markAiTitle', { name: asset.name })}
      body={`${t('markAiBody')}${linked ? ` ${t('markAiBodyProduct')}` : ''}`}
      confirmLabel={t('markAiConfirm')}
      busy={busy}
      {...(error ? { error } : {})}
      onConfirm={() => void save()}
      onCancel={onClose}
    />
  );
}
