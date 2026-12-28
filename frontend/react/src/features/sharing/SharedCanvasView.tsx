/**
 * ADR 1380 — the public view of a canvas shared under its own type id. The owning feature
 * supplies the viewer (`FeatureLazyExtensions.sharedCanvasViewers`); this only finds it.
 * Its own lazy chunk, because it loads every feature's extension module.
 */
import { Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import { Skeleton } from '../../ui/Skeleton.js';
import { StateCard } from '../../ui/StateCard.js';
import { LinkIcon } from '../../ui/icons/index.js';
import { featureSharedCanvasViewers } from '../featureExtensions.js';

export function SharedCanvasView({ canvasTypeId, title, state }: { canvasTypeId: string; title: string; state: Record<string, unknown> }): JSX.Element {
  const { t } = useTranslation('sharing');
  const Viewer = featureSharedCanvasViewers().find((v) => v.canvasTypeId === canvasTypeId)?.component;
  if (!Viewer) return <StateCard icon={<LinkIcon size={28} />} title={t('publicNoViewerTitle')} body={t('publicNoViewerBody')} />;
  return <Suspense fallback={<Skeleton />}><Viewer title={title} state={state} /></Suspense>;
}
