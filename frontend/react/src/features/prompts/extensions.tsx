import { lazy } from 'react';
import type { FeatureLazyExtensions } from '../registry.js';

// The `/prompts` page spotlight (the page walkthrough's one step) registers with the
// feature that owns the page (the ownership idiom), from this lazy chunk, so the entry
// chunk pays nothing. Moved out of `walkthroughs/corePageSpotlights.ts` (core-shrink W2).
void import('../../walkthroughs/pageSpotlight.js').then((m) => m.registerPageSpotlight('prompts.page.view', '/prompts', 'prompts.page'));

const PromptCommandsMount = lazy(() => import('./PromptCommandsMount.js').then((m) => ({ default: m.PromptCommandsMount })));

/** Core-shrink W2 (ADR 1241) — loaded with the surfaces that read it (the chat), never
 *  in the entry chunk. The chat mounts the `/p-<slug>` command registration only while
 *  the `prompts` toggle is on and the plan entitles it, and unmounts it (removing the
 *  commands) when that stops being true. */
export const extensions: FeatureLazyExtensions = {
  chatMounts: [{
    id: 'prompt-commands',
    render: () => <PromptCommandsMount />,
  }],
};
