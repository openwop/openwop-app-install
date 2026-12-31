/**
 * ADR 1251 Phase 3 — which artifact-viewer plugin may show which artifact type in chat.
 *
 * The front-end plugin manifest (RFC 0117) has no field that says which artifact types
 * an `artifact-viewer` is for, so the HOST decides, here: a reviewed list in code, one
 * row per plugin. A plugin not on the list is never offered an artifact, and a listed
 * plugin is offered only its own types. This keeps the decision out of the pack (a pack
 * cannot widen its own reach) and needs no wire change. If a manifest field lands in an
 * RFC later, this list becomes the host's narrowing of it.
 *
 * Off unless `OPENWOP_ARTIFACT_VIEWER_PLUGINS=on` (user decision 2026-12-18: ship behind a
 * switch, off by default). Off, no served plugin carries `artifactTypes`, so the chat
 * workbench never mounts one and twins read as their JSON, as before.
 */

/** `<packName>/<pluginId>` → the artifact type ids it may show. */
export const APPROVED_ARTIFACT_VIEWERS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'vendor.openwop.openflow3d-twin3d-viewer/twin3d-viewer': Object.freeze(['community.openflow3d.canvas.twin3d']),
});

export function artifactViewerPluginsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.OPENWOP_ARTIFACT_VIEWER_PLUGINS ?? '').trim().toLowerCase() === 'on';
}

/** The artifact types this plugin may show in chat; empty when the switch is off or it is not listed. */
export function approvedArtifactTypes(packName: string, pluginId: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!artifactViewerPluginsEnabled(env)) return [];
  return [...(APPROVED_ARTIFACT_VIEWERS[`${packName}/${pluginId}`] ?? [])];
}
