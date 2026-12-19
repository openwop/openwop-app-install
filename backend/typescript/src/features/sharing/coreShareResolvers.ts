/**
 * Core-shrink S2 (ADR 1241 Wave 0) — the two share resolvers SHARING owns
 * itself, because they read host stores rather than a product feature:
 * `conversation` (the core chat store, RFC 0005) and `collab_invite` (host
 * external collaborators, ADR 0958 / ADR 1099). Registered when this module is
 * imported, which `sharingService.ts` does, so they exist wherever sharing does.
 * Moved VERBATIM from the closed `RESOLVERS` map.
 */
import { registerShareResolver, shareResourceNotFound, ORG_SCOPED_ENTITLEMENT, SHARE_DESCR_MAX } from './shareResolverRegistry.js';
import { OpenwopError } from '../../types.js';
import { getOrg } from '../../host/accessControlService.js';
import { anySurfaceAdmits, getCollaborator } from '../../host/externalCollaborators.js';
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import { messageView, transcriptToMarkdown } from '../../host/transcriptRenderer.js';
import { getConversationMeta } from '../../host/conversationStore.js';

/** ADR 0122 Phase 3 — keep only messages created at-or-before the snapshot marker
 *  (the link's mint time). No marker ⇒ all messages (back-compat). */
function snapshotMessages<T extends { createdAt: string }>(messages: readonly T[], snapshotAt: string | undefined): T[] {
  if (!snapshotAt) return [...messages];
  return messages.filter((m) => m.createdAt <= snapshotAt);
}

/** Register `conversation` and `collab_invite` (idempotent). */
export function registerCoreShareResolvers(): void {
  // ADR 0122 — a read-only public conversation snapshot. The projection is the
  // ADR 0119 transcript render (no parallel renderer); read-only (no composer).
  // Phase 1: validate = exists-in-tenant; the owner-only-mint gate is Phase 2.
  registerShareResolver('conversation', {
    // SHARE-1 — null: conversations are the CORE chat primitive (RFC 0005), a
    // host-owned store with no feature toggle of its own. Same reasoning as
    // `cms_page`; the owner-only mint gate (`createLink`) is what bounds this
    // type, not a toggle.
    toggleId: null,
    async validate(tenantId, _orgId, resourceId) {
      if (!(await hostExtStorage().getChatSession(tenantId, resourceId))) throw shareResourceNotFound(resourceId);
    },
    // ADR 0122 Phase 2 — a conversation is OWNER-scoped (not org-scoped): only the
    // conversation owner may publish it, not any tenant member with
    // workspace:write; and (ADR 0887 D2) only the owner reads its title on the
    // owner list. An unowned (legacy) conversation stays publishable (consistent
    // with the ADR 0043 visibility model; SHWF-14 / ADR 0887 OQ-3). Moved here
    // from `createLink` by ADR 0887 D1.
    async entitlement(tenantId, _orgId, resourceId, subject) {
      const meta = await getConversationMeta(tenantId, resourceId);
      if (meta?.ownerUserId && meta.ownerUserId !== subject) {
        return new OpenwopError('forbidden', 'Only the conversation owner may share it.', 403, { resourceId });
      }
      return null;
    },
    async load(tenantId, _orgId, resourceId, opts) {
      const session = await hostExtStorage().getChatSession(tenantId, resourceId);
      if (!session) return null;
      // ADR 0122 Phase 3 — snapshot-up-to-marker: expose ONLY messages that existed
      // when the link was minted; turns added to the conversation afterwards stay
      // private (the public link can't leak the live thread forward).
      const messages = snapshotMessages(await hostExtStorage().listChatSessionMessages(resourceId), opts?.snapshotAt);
      return {
        kind: 'conversation',
        title: session.title,
        messageCount: messages.length,
        // Read-only rendered transcript (markdown). Untrusted content stays inert
        // (rendered as text/fenced blocks by the renderer; the public view is
        // composer-less).
        markdown: transcriptToMarkdown(session, [...messages]),
      };
    },
    async card(tenantId, _orgId, resourceId, opts) {
      const session = await hostExtStorage().getChatSession(tenantId, resourceId);
      if (!session) return null;
      const messages = snapshotMessages(await hostExtStorage().listChatSessionMessages(resourceId), opts?.snapshotAt);
      // ADR 0992 D1 — the stored row is the SPA's JSON envelope; describe it by its
      // text, never by the raw envelope (which can carry run state and tokens).
      const first = messages[0] ? messageView(messages[0]).text : '';
      return { title: session.title || 'Conversation', description: first.slice(0, SHARE_DESCR_MAX) };
    },
  });
  // ADR 0958 D2 — the single-use invite a vendor, freelancer or client
  // stakeholder accepts while signed in to THEIR OWN account. A CAPABILITY link:
  // `load` shows who the invite is for (never the email); accepting is a signed-in
  // POST that re-checks everything (`campaign-ops/collaboration`). The
  // sub-toggle `campaign-ops.external-collab` is AND-gated in that route; this
  // gate is the parent feature, on the LINK's tenant.
  //
  // CORRECTED (ADR 1099 P0b): an invite no longer belongs to campaign-ops. It is
  // gated by the collaboration SURFACES (`anySurfaceAdmits`, the same check the
  // accept route makes): some surface's switch AND org rule, on the LINK's tenant
  // and org. For campaign-ops (the default surface) that is still its two toggles
  // plus an active client, so nothing changes where campaign-ops is the only
  // surface; a kind with its own surface (a firm with no campaign-ops) can now
  // invite. `toggleId: null` because no single toggle owns the type, not because
  // it is ungated.
  registerShareResolver('collab_invite', {
    toggleId: null,
    async validate(tenantId, orgId, resourceId) {
      const c = await getCollaborator(tenantId, orgId, resourceId);
      if (!c || c.status !== 'invited' || !(await anySurfaceAdmits(tenantId, orgId))) throw new OpenwopError('not_found', 'Invite not found.', 404, {});
    },
    async load(tenantId, orgId, resourceId) {
      if (!(await anySurfaceAdmits(tenantId, orgId))) return null;
      const c = await getCollaborator(tenantId, orgId, resourceId);
      if (!c || c.status !== 'invited') return null;
      const org = await getOrg(orgId);
      return { kind: 'collab_invite', collaboratorKind: c.kind, displayName: c.displayName, ...(org && org.tenantId === tenantId ? { clientName: org.name } : {}) };
    },
    async card() {
      return null; // a private invite: no social preview
    },
    entitlement: ORG_SCOPED_ENTITLEMENT, // system-minted (visitor lane) — never re-checked (ADR 0887 D1 step 1)
  });
}

registerCoreShareResolvers();
