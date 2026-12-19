import { lazy, Suspense } from 'react';
import type { FeatureLazyExtensions } from '../registry.js';

const ProjectLedgerTab = lazy(() => import('./ProjectLedgerTab.js').then((m) => ({ default: m.ProjectLedgerTab })));
const MessageDecisionDialog = lazy(() => import('./recordDecision.js').then((m) => ({ default: m.MessageDecisionDialog })));
const ChannelLedgerPanel = lazy(() => import('./ChannelLedgerPanel.js').then((m) => ({ default: m.ChannelLedgerPanel })));

/** Core-shrink W2c (ADR 1241) — loaded with the surfaces that read it (the project
 *  page, the chat), never in the entry chunk. Each surface shows these only while
 *  the `team-intent-ledger` toggle is on and the plan entitles it. */
export const extensions: FeatureLazyExtensions = {
  projectTabs: [{
    key: 'ledger',
    label: 'Ledger',
    labelKey: 'tabLedger',
    labelNamespace: 'projects',
    afterHostTab: 'overview',
    render: ({ project, canWrite }) => (
      <Suspense fallback={null}><ProjectLedgerTab project={project} canWrite={canWrite} /></Suspense>
    ),
  }],
  chatDecisionRecorders: [{
    id: 'team-ledger',
    resolveTarget: async (ctx) => (await import('./recordDecision.js')).resolveDecisionTarget(ctx),
    Dialog: MessageDecisionDialog,
  }],
  channelMemberPanels: [{ id: 'team-ledger', component: ChannelLedgerPanel }],
};
