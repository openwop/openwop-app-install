import { lazy } from 'react';
import { PlugIcon } from '../../ui/icons/index.js';
import type { FeatureRoute } from '../../chrome/featureTypes.js';
import type { FrontendFeature } from '../registry.js';
import { registerArtifactRenderer } from '../../chat/artifacts/rendererRegistry.js';

const UiPluginsPage = lazy(() => import('./UiPluginsPage.js').then((m) => ({ default: m.UiPluginsPage })));

// ADR 1251 — a third-party (`community.*`) type: shown in the artifact-viewer plugin the
// host approved for it, if any (none unless the host's OPENWOP_ARTIFACT_VIEWER_PLUGINS
// switch is on), otherwise as its JSON. The served list loads on first use, not at boot.
// Registered here, as films does, so the import boundary keeps it out of distributions that
// exclude ui-plugins. A main-frame renderer for an exact type id still wins (PR #7678, D3).
registerArtifactRenderer({
  match: (id) => id.startsWith('community.'),
  editable: false,
  Component: lazy(() => import('./PluginArtifactRenderer.js').then((m) => ({ default: m.PluginArtifactRenderer }))),
});

const routes: FeatureRoute[] = [
  {
    path: '/ui-plugins',
    element: <UiPluginsPage />,
    // Admin tier (product ruling 2026-07-06): an extensibility/operator surface,
    // and 'Developer' was already ordered as an admin-tier group in GROUP_ORDER.
    tier: 'admin', archetype: 'admin',
    nav: {
      group: 'Developer',
      labelKey: 'uiPluginsLabel',
      icon: PlugIcon,
      hintKey: 'uiPluginsHint',
      featureId: 'ui-plugins',
    },
  },
];

export const uiPluginsFeature: FrontendFeature = { id: 'ui-plugins', routes };
