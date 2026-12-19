/**
 * Org invitations frontend feature (ADR 0004; core-shrink Wave 1, ADR 1241 U1).
 *
 * Organizations, members and roles are the core access-control UI (`src/orgs`).
 * This feature owns only the email-token invitation flow, and reaches the shell
 * through the registry so a distribution without `orgs` ships none of it:
 *   - the public accept page at `/invitations/accept` (trailing slash tolerated,
 *     the same match App.tsx used before this move), in the bare PublicShell;
 *   - the "Invite by email" section of an org's members panel, declared as a lazy
 *     extension (`extensions.tsx`) that `orgs/MembersPanel` reads.
 * Neither is toggle-gated here: the backend gates every invitation route on the
 * `orgs` toggle, and the members section hides itself when the toggle is off.
 */
import { lazy } from 'react';
import type { FrontendFeature } from '../registry.js';

const InviteAcceptPage = lazy(() => import('./InviteAcceptPage.js').then((m) => ({ default: m.InviteAcceptPage })));

/** Trailing-slash tolerant (review F7): a near-miss must not 404 into AppGate. */
export const isInviteAcceptPath = (pathname: string): boolean => pathname.replace(/\/+$/, '') === '/invitations/accept';

export const orgsFeature: FrontendFeature = {
  id: 'orgs',
  routes: [],
  publicRoutes: [{ match: isInviteAcceptPath, render: () => <InviteAcceptPage /> }],
  lazyExtensions: () => import('./extensions.js').then((m) => m.extensions),
};
