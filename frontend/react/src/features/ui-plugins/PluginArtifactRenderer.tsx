/**
 * ADR 1251 — a `community.*` artifact in the chat workbench, beside the workflow result
 * that produced it: in the artifact-viewer plugin the host approved for its type (for
 * example the openflow3d 3D twin viewer), or as its text when there is none.
 *
 * The frame reads only this artifact, from the content the workbench already holds
 * (`PluginFrame` `localArtifact`): no host read path is opened, and the plugin cannot
 * ask for any other artifact. Isolation is `PluginFrame`'s unchanged sandbox.
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Notice } from '../../ui/index.js';
import type { ArtifactRendererProps } from '../../chat/artifacts/rendererRegistry.js';
import { PluginFrame } from './PluginFrame.js';
import { approvedViewerFor, primeArtifactViewers } from './artifactViewerIndex.js';

export function PluginArtifactRenderer({ artifact, content }: ArtifactRendererProps): JSX.Element | null {
  const { t } = useTranslation('ui-plugins');
  const [primed, setPrimed] = useState(false);
  useEffect(() => {
    let alive = true;
    void primeArtifactViewers().then(() => { if (alive) setPrimed(true); });
    return () => { alive = false; };
  }, []);
  const plugin = primed ? approvedViewerFor(artifact.artifactTypeId) : null;
  const parsed = useMemo((): { ok: true; payload: unknown } | { ok: false } => {
    try { return { ok: true, payload: JSON.parse(content) as unknown }; } catch { return { ok: false }; }
  }, [content]);
  const local = useMemo(
    () => (parsed.ok ? { payload: parsed.payload, version: artifact.latestRevisionId ?? '1' } : undefined),
    [parsed, artifact.latestRevisionId],
  );
  if (!primed) return <div className="muted" role="status" aria-busy="true">{t('chatViewerLoading')}</div>;
  // No approved viewer (the host's switch is off, or none is listed for this type): the
  // artifact's own text.
  if (!plugin) return <pre className="msgrender-code-pre"><code>{content}</code></pre>;
  if (!local) return <Notice variant="warning">{t('chatViewerBadContent')}</Notice>;
  return (
    <PluginFrame
      plugin={plugin}
      artifactId={artifact.artifactId}
      title={`${t('chatViewerTitle')}: ${artifact.title}`}
      loadingLabel={t('chatViewerLoading')}
      errorLabel={t('chatViewerError')}
      localArtifact={local}
    />
  );
}
