import { lazy } from 'react';
import { DatabaseIcon } from '../../ui/icons/index.js';
import type { FeatureRoute } from '../../chrome/featureTypes.js';
import type { FrontendFeature } from '../registry.js';

const KnowledgeBasePage = lazy(() => import('./KnowledgeBasePage.js').then((m) => ({ default: m.KnowledgeBasePage })));

const routes: FeatureRoute[] = [
  {
    // ADR 1309 D1 — back in the workspace tier, so an editor or viewer can open it
    // (a citation link to `/kb?…&passage=` reached only admins before). The admin
    // shell admitted only `isAdminCaller`, while the routes only ever asked for
    // `workspace:read`/`write`. Same path and same group label, so saved links and
    // menu settings keep working. Controls stay gated per org by `useKbOrgAccess`.
    // KB is always-on (ADR 0010/0024 graduation), so the nav entry is ungated.
    path: '/kb',
    element: <KnowledgeBasePage />,
    tier: 'workspace', archetype: 'standard-index',
    nav: {
      group: 'Data & knowledge',
      labelKey: 'kbLabel',
      icon: DatabaseIcon,
      hintKey: 'kbHint',
      
    },
  },
];

export const kbFeature: FrontendFeature = { id: 'kb', routes };
