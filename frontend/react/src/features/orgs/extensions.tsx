/**
 * Org invitations — declarations only a lazy surface reads (ADR 1031 P2): the
 * members-panel section `orgs/MembersPanel` renders above its add-member controls.
 * The section itself is a separate lazy chunk, loaded when the panel renders.
 */
import { lazy, Suspense } from 'react';
import type { FeatureLazyExtensions, OrgMemberSectionProps } from '../registry.js';

const InvitesSection = lazy(() => import('./InvitesSection.js').then((m) => ({ default: m.InvitesSection })));

function InvitesMemberSection(props: OrgMemberSectionProps): JSX.Element {
  return <Suspense fallback={null}><InvitesSection {...props} /></Suspense>;
}

export const extensions: FeatureLazyExtensions = {
  orgMemberSections: [{ id: 'orgs.invites', component: InvitesMemberSection }],
};
