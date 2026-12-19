import { lazy } from 'react';
import type { FeatureLazyExtensions } from '../registry.js';

const AssistantControlPanels = lazy(() => import('./AssistantControlPanels.js').then((m) => ({ default: m.AssistantControlPanels })));

/** Core-shrink Wave 2 (ADR 1241) — loaded with the surfaces that read it (the agent
 *  workspace), never in the entry chunk. The workspace renders the panels only while
 *  the `assistant` feature is visible and the plan entitles it; the panels themselves
 *  show only on an agent holding the `assistant` capability (AST-UX-2). */
export const extensions: FeatureLazyExtensions = {
  agentOverviewPanels: [{
    key: 'assistant-controls',
    render: (p) => <AssistantControlPanels {...p} />,
  }],
};
