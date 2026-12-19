import { lazy } from 'react';
import type { FeatureLazyExtensions } from '../registry.js';

const TaskDeckButton = lazy(() => import('./TaskDeckPanel.js').then((m) => ({ default: m.TaskDeckButton })));

/** Core-shrink W1c (ADR 1241) — loaded with the surfaces that read it (the chat
 *  header), never in the entry chunk. The header renders the button only while the
 *  `task-deck` toggle is on and the plan entitles it. */
export const extensions: FeatureLazyExtensions = {
  chatHeaderActions: [{
    id: 'run-deck',
    render: () => <TaskDeckButton />,
  }],
};
