/**
 * Workspace sign-on (ADR-1345 P1) — a shared workspace can bring its own SAML
 * provider (Okta, Entra ID, Google Workspace…). This package owns the switch and
 * the admin routes; the connection record is `host/auth/workspaceSso.ts` and the
 * sign-in itself is the existing SAML code (`routes/authSamlSso.ts`).
 */
import type { BackendFeature } from '../types.js';
import { registerWorkspaceSsoOrgDeletedHook, WORKSPACE_SSO_TOGGLE } from '../../host/auth/workspaceSso.js';
import { registerWorkspaceSsoRoutes } from './routes.js';

export const workspaceSsoFeature: BackendFeature = {
  id: WORKSPACE_SSO_TOGGLE,
  registerRoutes: ({ app }) => {
    registerWorkspaceSsoOrgDeletedHook();
    registerWorkspaceSsoRoutes(app);
  },
  toggleDefault: {
    id: WORKSPACE_SSO_TOGGLE,
    label: 'Workspace sign-on',
    description:
      "Lets a shared workspace add its own SAML identity provider, so its people sign in the way their company already does. They can work only in that workspace. Turning this off signs them out.",
    category: 'Admin',
    status: 'off',
    bucketUnit: 'tenant',
    salt: 'workspace-sso',
  },
};
