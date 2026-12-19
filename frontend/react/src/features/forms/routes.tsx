import { lazy } from 'react';
import { ClipboardIcon } from '../../ui/icons/index.js';
import type { FeatureRoute } from '../../chrome/featureTypes.js';
import type { FrontendFeature } from '../registry.js';
import { matchFormFillId } from './fillRoute.js';

const FormsPage = lazy(() => import('./FormsPage.js').then((m) => ({ default: m.FormsPage })));
const FormDetailPage = lazy(() => import('./FormDetailPage.js').then((m) => ({ default: m.FormDetailPage })));
// ADR 0331 — the hosted public form fill page at `/f/:formId`. Declared through the ADR 0630 `publicRoutes`
// seam (core-shrink S8) so App.tsx never imports it.
const PublicFormPage = lazy(() => import('./PublicFormPage.js').then((mm) => ({ default: mm.PublicFormPage })));

const routes: FeatureRoute[] = [
  {
    path: '/forms',
    element: <FormsPage />,
    tier: 'workspace', archetype: 'standard-index',
    nav: {
      // ADR 0330 — forms is the standalone capture primitive; it sits with the
      // authoring cluster (Workflows/Documents/Comments) in the Workspace section,
      // not under CRM.
      group: 'Workspace',
      labelKey: 'formsLabel',
      icon: ClipboardIcon,
      order: 20,
      hintKey: 'formsHint',
      featureId: 'forms',
    },
  },
  // ADR 0519 — the builder lives at the form's OWN URL (§4.5 rule 12), not
  // stacked under the collection behind a `?form=` mirror. No `nav` entry: a
  // detail route is reached from its collection, never from the rail.
  { path: '/forms/:formId', element: <FormDetailPage />, tier: 'workspace', archetype: 'detail' },
];

export const formsFeature: FrontendFeature = {
  id: 'forms',
  routes,
  publicRoutes: [{ match: (p) => matchFormFillId(p) !== null, render: ({ pathname }) => <PublicFormPage formId={matchFormFillId(pathname)!} /> }],
};
