/**
 * ADR 1251 — which served artifact-viewer plugin shows which artifact type in chat.
 *
 * The host decides (`approvedArtifactViewers.ts` on the backend, behind
 * `OPENWOP_ARTIFACT_VIEWER_PLUGINS`, off by default) and says so in each served plugin's
 * `artifactTypes`. This module loads the served list once and answers synchronously for
 * the renderer registry, whose lookup is synchronous. Until the list has loaded, or when
 * it cannot load (UI Plugins off for the tenant, the switch off), no type matches and the
 * workbench shows the artifact as before.
 */
import { listPlugins, type ServedPlugin } from './pluginClient.js';

let byType: Map<string, ServedPlugin> = new Map();
let loading: Promise<void> | null = null;

/** Load the served list once per page. Safe to call often; a failure leaves the index empty. */
export function primeArtifactViewers(load: () => Promise<{ plugins: ServedPlugin[] }> = listPlugins): Promise<void> {
  if (!loading) {
    loading = load()
      .then((list) => {
        const next = new Map<string, ServedPlugin>();
        for (const p of list.plugins) {
          if (p.surface !== 'artifact-viewer' || !p.hostApi.includes('artifact.read')) continue;
          for (const type of p.artifactTypes ?? []) if (!next.has(type)) next.set(type, p);
        }
        byType = next;
      })
      .catch(() => { byType = new Map(); });
  }
  return loading;
}

export function isApprovedViewerType(artifactTypeId: string): boolean {
  return byType.has(artifactTypeId);
}

export function approvedViewerFor(artifactTypeId: string | undefined): ServedPlugin | null {
  return artifactTypeId ? byType.get(artifactTypeId) ?? null : null;
}

/** Tests only. */
export function resetArtifactViewers(): void {
  byType = new Map();
  loading = null;
}
