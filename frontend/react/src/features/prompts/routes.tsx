/**
 * Prompt library frontend feature (ADR 0116, ADR 0993). Core-shrink W2 (ADR 1241):
 * moved out of the core `chrome/features.tsx` manifest and `src/prompts/` into the
 * non-sellable `chat-extras` grouping, so a distribution that leaves the grouping out
 * ships none of it. The page's nav entry is gated on the `prompts` toggle
 * (`nav.featureId`), and the chat's `/p-<slug>` commands register through the
 * `chatMounts` slot (`extensions.tsx`) only while the toggle is on.
 *
 * The RFC 0028 template primitives the builder and sign-in use (`src/prompts/`:
 * the store client, local prompts, the picker) are not this feature and stay core.
 */
import { lazy } from 'react';
import { FileTextIcon } from '../../ui/icons/index.js';
import type { FeatureRoute } from '../../chrome/featureTypes.js';
import type { FrontendFeature } from '../registry.js';

const PromptLibraryPage = lazy(() => import('./PromptLibraryPage.js').then((m) => ({ default: m.PromptLibraryPage })));

const routes: FeatureRoute[] = [
  {
    path: '/prompts', element: <PromptLibraryPage />, tier: 'admin', archetype: 'admin',
    nav: { group: 'AI & automation', labelKey: 'promptsLabel', icon: FileTextIcon, hintKey: 'promptsHint', featureId: 'prompts' },
  },
];

export const promptsFeature: FrontendFeature = {
  id: 'prompts',
  routes,
  lazyExtensions: () => import('./extensions.js').then((m) => m.extensions),
};
