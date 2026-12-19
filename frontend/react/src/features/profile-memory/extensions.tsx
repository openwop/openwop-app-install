import { lazy } from 'react';
import type { FeatureLazyExtensions } from '../registry.js';

const ProfileMemoryTab = lazy(() => import('./ProfileMemoryTab.js').then((m) => ({ default: m.ProfileMemoryTab })));
const ProfileKnowledgeTab = lazy(() => import('./ProfileKnowledgeTab.js').then((m) => ({ default: m.ProfileKnowledgeTab })));

/** Core-shrink W2 (ADR 1241) — loaded with the surfaces that read it (My Profile), never
 *  in the entry chunk. The page lists the tabs only while the `profile-memory` toggle is
 *  on and the plan entitles it. Same keys and order as when the page owned them. */
export const extensions: FeatureLazyExtensions = {
  profileTabs: [
    { key: 'memory', label: 'Memory', labelKey: 'tabMemory', render: () => <ProfileMemoryTab /> },
    { key: 'knowledge', label: 'Knowledge', labelKey: 'tabKnowledge', render: () => <ProfileKnowledgeTab /> },
  ],
};
