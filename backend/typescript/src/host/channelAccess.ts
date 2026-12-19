/**
 * Channel access predicates (ADR 0126 / ADR 0154 / ADR 0879) over the core
 * `type:'channel'` conversation (`host/conversationStore.ts`).
 *
 * Core-shrink Wave 3 (ADR 1241 S10): moved here unchanged from
 * `features/channels/channelService.ts`, which re-exports them. The conversation
 * type is host substrate, and so is the answer to "may this caller see or manage
 * this channel". `scheduled-agent-chats` composes channels (ADR 0202 D3) through
 * these reads instead of importing the `channels` feature, so neither bundle needs
 * the other in its build.
 */
import { OpenwopError } from '../types.js';
import { agentRef, getConversationMeta, userRef, type ConversationMeta } from './conversationStore.js';
import { requireChannelWrite, type ChannelAuthority } from './channelAuthority.js';

/** Read a channel's metadata with NO membership check (404 when it is not a channel).
 *  Callers gate it themselves. */
export async function mustGetChannel(tenantId: string, channelId: string): Promise<ConversationMeta> {
  const m = await getConversationMeta(tenantId, channelId);
  if (!m || m.type !== 'channel') throw new OpenwopError('not_found', 'Channel not found.', 404, { channelId });
  return m;
}

/** The owner is authorized for read+management even though they are not stored as a
 *  `participants` entry (createChannel stamps `ownerUserId` only). Exported so the
 *  GET route can return a server-computed `viewerIsOwner` flag — the FE must NOT
 *  reconstruct the backend identity (`ownerUserId` is `oidc:<sub>`/`user:<hash>`,
 *  never the raw client uid). ADR 0154 Phase 2. */
export function isChannelOwner(m: ConversationMeta, callerUserId: string | undefined): boolean {
  return callerUserId !== undefined && !!m.ownerUserId && m.ownerUserId === callerUserId;
}

/** Read a channel's metadata. Membership-gated (CHN-2): the owner or a member may read;
 *  a private channel is 404-masked from everyone else; an undefined caller is denied
 *  (CHN-3, no anon read). */
export async function getChannel(tenantId: string, channelId: string, callerUserId: string | undefined): Promise<ConversationMeta> {
  const m = await mustGetChannel(tenantId, channelId);
  if (!isChannelOwner(m, callerUserId) && (callerUserId === undefined || !canAccessChannel(m, callerUserId))) {
    // 404-mask: a non-member must not learn a private channel exists.
    throw new OpenwopError('not_found', 'Channel not found.', 404, { channelId });
  }
  return m;
}

/** May this caller MANAGE the channel (rename/archive/members/agents/policy, and
 *  delete others' messages)? The owner, or a workspace admin (ADR 0879 D3 — the
 *  manager of last resort), among callers who can see it. Pure: no write gate. */
export function isChannelManager(m: ConversationMeta, callerUserId: string | undefined, authority: ChannelAuthority): boolean {
  if (callerUserId === undefined) return false;
  if (isChannelOwner(m, callerUserId)) return true;
  return authority.isAdmin && canAccessChannel(m, callerUserId);
}

/** Authorize a channel MANAGEMENT op (rename/archive/add-member/remove-member).
 *  Fail-closed (CHN-1): the owner or a workspace admin passes (ADR 0879 D3), and
 *  must also hold `workspace:write` (D1 — a demoted owner keeps the room but cannot
 *  change it). A member who is neither is 403; a private-channel non-member and an
 *  undefined caller are 404-masked. We never fall back to membership for the WRITE,
 *  which would reintroduce the IDOR. The authority is computed from the REQUEST by
 *  the caller (`channelAuthorityOf`) — every caller passes it, including the
 *  scheduled-agent-chats routes. */
export async function assertChannelManage(tenantId: string, channelId: string, callerUserId: string | undefined, authority: ChannelAuthority): Promise<ConversationMeta> {
  const m = await mustGetChannel(tenantId, channelId);
  // "You may see it but can't manage it" (403) vs "you may not know it exists" (404).
  if (callerUserId === undefined || (!isChannelOwner(m, callerUserId) && !canAccessChannel(m, callerUserId))) {
    throw new OpenwopError('not_found', 'Channel not found.', 404, { channelId });
  }
  if (!isChannelManager(m, callerUserId, authority)) {
    throw new OpenwopError('forbidden', 'Only the channel owner or a workspace admin can manage this channel.', 403, { channelId });
  }
  requireChannelWrite(authority);
  return m;
}

/** Is `agentId` an agent MEMBER of this channel? (ADR 0202 D3 — a scheduled channel
 *  post must bind an agent that's actually a member, parity with live dispatch M3.) */
export function isChannelAgentMember(m: ConversationMeta, agentId: string): boolean {
  return (m.participants ?? []).some((p) => p.subjectRef === agentRef(agentId));
}

/** A public channel admits any tenant member; a private channel admits only its
 *  participants. DEFAULT-DENY: an undefined viewer on a private channel is denied. */
export function canAccessChannel(m: ConversationMeta, userId: string | undefined): boolean {
  if (m.channel?.visibility === 'public') return true;
  if (userId === undefined) return false;
  const ref = userRef(userId);
  return (m.participants ?? []).some((p) => p.subjectRef === ref);
}
