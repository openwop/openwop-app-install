/**
 * Team channels / real-time messaging (ADR 0126, backlog B18). A channel is a new
 * conversation `type:'channel'` over the existing conversation store — NOT a second
 * chat system. v1 local-host, presence-free (presence/typing/receipts + cross-host
 * are RFC-gated).
 *
 * Core-shrink Wave 3 (ADR 1241 P5): channels left core for the sellable
 * `team-collaboration` bundle. It has a toggle again (`channels`, default ON, ADR 1106
 * D3.4), because a bundle member must be a toggle id (ADR 0820 §1); the id came OFF
 * `RETIRED_TOGGLE_IDS` (ADR 0820 §8.2). Every lane resolves it (ADR 1106 D3.5): each
 * channel route through `requireFeatureEnabled` (404 when off), the
 * `openwop:channels.list` tool through `resolveFeatureAccess`, the scheduled-chat
 * CHANNEL routes, and the scheduled-chat fire gate for a channel target. The chat hides its channel controls and rail section while it
 * is off. What stays on: the membership-loss cascade below (hygiene on core
 * conversation rows). The `type:'channel'` conversation, its access predicates
 * (`host/channelAccess.ts`) and the agent-label resolver are host substrate.
 * (Before this, ADR 0820 §8.6: the toggle had been removed at graduation, ADR 0134.)
 *
 * @see docs/adr/0126-team-channels-realtime-messaging.md
 * @see docs/adr/0192-channels-ux-identity-parity.md
 */
import type { BackendFeature } from '../types.js';
import { CHANNELS_LABEL, registerChannelRoutes } from './routes.js';
import { registerChannelsAgentTools } from './agentTools.js';
import { onMemberAuthorityLost, isWorkspaceRootPair } from '../../host/accessControlService.js';
import { relinquishChannelSubject } from '../../host/conversationStore.js';

export const channelsFeature: BackendFeature = {
  id: 'channels',
  registerRoutes: (deps) => {
    registerChannelRoutes(deps);
    registerChannelsAgentTools(); // XCH-HOLE-7 (round 3) — openwop:channels.list (ADR 0308 seam)
    // ADR 0879 D4 (S4) — leaving the WORKSPACE leaves its channels: every roster row
    // that is theirs goes, and ownership is relinquished (a re-invite restores
    // neither a private room nor manage rights; workspace admins manage the room
    // afterwards). Only a ROOT removal counts — leaving a sub-org is not leaving the
    // workspace. Hygiene, like the push precedent: the per-request membership check
    // and the stream re-check (D5) are the guard if this hook fails.
    onMemberAuthorityLost('channels.membership', async (lost) => {
      if (lost.reason !== 'removed' || !isWorkspaceRootPair(lost.orgId, lost.tenantId)) return 0;
      return relinquishChannelSubject(lost.tenantId, lost.subject);
    });
    // The agent-label resolver (ADR 0192 D2) that used to be registered here is the
    // host default now (`host/subjectDisplay.ts` registryAgentLabels; core-shrink
    // Wave 3, ADR 1241 S10): it serves non-channel display too.
  },
  // Core-shrink W3 (ADR 1241) — default ON, so no workspace changes. The id is spelled
  // literally (= CHANNELS_TOGGLE) so gen-distribution's toggle catalog sees it.
  toggleDefault: {
    id: 'channels',
    label: CHANNELS_LABEL,
    description:
      'Team channels in the chat: named rooms where people and agents talk together, with members, mentions and scheduled agent posts. Turn OFF to hide channels from the chat and refuse the channel routes and chat tool; the messages stay stored and come back when it is turned on again.',
    category: 'Chat',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'channels',
  },
};
