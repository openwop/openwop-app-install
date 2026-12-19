import { lazy } from 'react';
import type { FeatureLazyExtensions } from '../registry.js';

const AgentCompactionPanel = lazy(() => import('./AgentCompactionPanel.js').then((m) => ({ default: m.AgentCompactionPanel })));

/** Core-shrink Wave 1 (ADR 1241) — loaded with the surfaces that read it (the agent
 *  workspace), never in the entry chunk. The workspace renders the panel only while
 *  the `tool-output-compaction` toggle is on and the plan entitles it. */
export const extensions: FeatureLazyExtensions = {
  agentInstructionsPanels: [{
    key: 'compaction',
    render: (p) => <AgentCompactionPanel {...p} />,
  }],
};
