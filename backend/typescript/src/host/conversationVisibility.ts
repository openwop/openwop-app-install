/**
 * Conversation READ-visibility predicate (ADR 0043 Phase 6 + ADR 0054 subject
 * access) — the single source of truth for "may this user see this conversation".
 *
 * Extracted from `routes/chatSessions.ts` (ADR 0112) so a SECOND consumer — the
 * conversation-search feature — gates results through the EXACT same rule instead
 * of a drifting copy. `chatSessions.ts` re-exports nothing new; it now imports
 * these. Keep this the only home for the predicate.
 */
import type { ConversationMeta } from './conversationStore.js';
import { getConversationMeta, userRef } from './conversationStore.js';
import { resolveSubjectAccess, levelSatisfies } from './subjectAccess.js';

/** Owner-or-participant visibility (ADR 0043 Phase 6). A conversation is visible
 *  to the acting user iff they own it OR are a participant.
 *
 *  Back-compat: a legacy conversation with NO recorded owner (created before the
 *  conversation model) stays tenant-visible — those predate ownership. An OWNED
 *  conversation is hidden from an anonymous (no-userId) caller — fail-closed,
 *  since an anon caller can never be its owner/participant. */
export function isVisibleTo(meta: ConversationMeta | null, userId: string | undefined): boolean {
  // ADR 0195 gate correction #3 — channel semantics live HERE (the one
  // predicate), not in per-route branches: a PUBLIC channel is visible to any
  // AUTHENTICATED tenant caller (mirroring `canAccessChannel`'s read/post
  // grant, which lets a tenant member post without joining — the chat-sessions
  // family must agree so that member can edit/react to their own post); a
  // PRIVATE channel stays owner-or-participant. An archived channel keeps its
  // membership visibility (history stays readable; writes are gated at the
  // routes). Anonymous callers stay denied (CHN-3).
  if (meta?.type === 'channel' && meta.channel) {
    if (!userId) return false;
    if (meta.channel.visibility === 'public') return true;
    if (meta.ownerUserId === userId) return true;
    return meta.participants.some((p) => p.subjectRef === userRef(userId));
  }
  if (!meta || !meta.ownerUserId) return true; // legacy / unowned — tenant-visible
  if (!userId) return false; // owned conversation, unattributable caller → deny
  if (meta.ownerUserId === userId) return true;
  return meta.participants.some((p) => p.subjectRef === userRef(userId));
}

/** RAIL-LIST scope (ADR 0195 companion to the channel-aware predicate above):
 *  visibility answers "may this caller READ it by id"; the conversation LIST is
 *  a narrower DISPLAY question. A public channel is readable by any tenant
 *  member (above) but only rail-listed for its members/owner — otherwise every
 *  public channel would flood every member's rail, contradicting ADR 0154
 *  ("the rail only lists channels you're in"; browse is the discovery
 *  surface). Non-channel conversations list wherever they're visible. */
export function isRailListed(meta: ConversationMeta | null, userId: string | undefined): boolean {
  if (meta?.type === 'channel') {
    if (!userId) return false;
    if (meta.ownerUserId === userId) return true;
    return meta.participants.some((p) => p.subjectRef === userRef(userId));
  }
  return true; // non-channels: the visibility predicate is the only gate
}

/** Membership-aware READ visibility (ADR 0054). When a conversation is bound to a
 *  Subject whose access is org/membership-scoped (a project group chat), THAT ACL
 *  is authoritative — members read; non-members AND a removed owner are denied —
 *  superseding the ADR 0043 participant/owner heuristic. A subject with no
 *  registered resolution (`null` — agents, DMs, personal boards) falls back to the
 *  participant gate, identical to before. */
export async function isVisibleToAsync(
  meta: ConversationMeta | null,
  tenantId: string,
  userId: string | undefined,
  /** ADR 0839 D1 — the caller as `req.userId ?? principalId`, the spelling every other
   *  HTTP door hands the subject seam. Only the seam reads it, and only when `userId` is
   *  absent: an anonymous demo session or an `owk_` key has no canonical user but IS a
   *  principal the seam can resolve (the key through its issuer). Without it the seam,
   *  which now refuses an absent caller, would lock a demo visitor out of their own
   *  project's chat. The participant/owner rule below still sees only `userId`. */
  principal?: string,
): Promise<boolean> {
  if (meta?.ownerSubject) {
    const level = await resolveSubjectAccess(tenantId, meta.ownerSubject, userId ?? principal);
    if (level !== null) return levelSatisfies(level, 'read');
  }
  return isVisibleTo(meta, userId);
}

/** ADR 0834 D3 — authority over a conversation's tool asks (the bypass switch, an
 *  approval) is held by the principal the tools ACT AS, and by no one else. Visibility
 *  is not enough: a participant can read and post, but tools run as the run's
 *  `actingUserId` (the owner), so a participant's bypass or approval would spend the
 *  owner's authority.
 *
 *  Both sides MUST use the `req.userId ?? principalId` derivation — the one
 *  `routes/runs.ts` stamps as `actingUserId` and `chatSessions` stamps as
 *  `ownerUserId`. The canonical `resolveCallerUser(req).userId` is a DIFFERENT key on
 *  personal-tenant bearer lanes (the two-identity-keys trap); comparing it here would
 *  refuse the owner or, worse, match the wrong human. No principal on either side ⇒
 *  no authority (fail-safe). */
export function toolAuthorityHolds(callerPrincipal: string | undefined, actingPrincipal: string | undefined): boolean {
  return typeof callerPrincipal === 'string' && callerPrincipal.length > 0
    && typeof actingPrincipal === 'string' && actingPrincipal.length > 0
    && callerPrincipal === actingPrincipal;
}

/**
 * Is this turn between one person and their agents only? True when whoever is asking IS the
 * person the tools act as, and nobody else can read the conversation. A tool that would
 * show or record something private to a person needs both: a participant can post into the
 * owner's conversation, and in a shared room the reply is read by everyone. A conversation
 * with no record is tenant-visible, so it never counts.
 */
export async function isPrivateTurn(o: {
  tenantId: string; conversationId: string | undefined; callerPrincipal: string | undefined; actingUserId: string | undefined;
}): Promise<boolean> {
  if (!o.conversationId || !toolAuthorityHolds(o.callerPrincipal, o.actingUserId)) return false;
  const meta = await getConversationMeta(o.tenantId, o.conversationId);
  if (!meta || meta.type === 'channel' || meta.client || meta.ownerUserId !== o.actingUserId) return false;
  if (meta.ownerSubject && (await resolveSubjectAccess(o.tenantId, meta.ownerSubject, o.actingUserId)) !== null) return false;
  const me = userRef(o.actingUserId!);
  return meta.participants.every((p) => p.subjectRef === me || p.subjectRef.startsWith('agent:'));
}
