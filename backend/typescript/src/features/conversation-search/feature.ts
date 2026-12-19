/**
 * Conversation & message full-text search (ADR 0112, backlog B1). A read-only,
 * DERIVED lexical index over the existing ADR 0043 conversation/message store —
 * NOT a second chat store. Rides the host `db.search` surface (RFC 0018), lazily
 * rebuilt from durable rows; results are always post-filtered through the shared
 * ADR 0043 visibility predicate (search scope is one person's conversation corpus).
 *
 * Core-shrink W2 (ADR 1241 P5 Wave 2): left core for the non-sellable `chat-extras`
 * grouping, after chat-export's transcript renderer moved to `host/` (S10, #6733). It
 * has a toggle again (`conversation-search`, default ON, ADR 1106 D3.4), because a
 * bundle member must be a toggle id (ADR 0820 §1); the id came OFF
 * `RETIRED_TOGGLE_IDS` (ADR 0820 §8.2). Every lane resolves it (ADR 1106 D3.5): the
 * search route through `requireFeatureEnabled` (404 when off) and the
 * `openwop:conversations.search` tool through `resolveFeatureAccess`. The chat rail
 * keeps its title filter and hides the message results while it is off.
 *
 * @see docs/adr/0112-conversation-full-text-search.md
 */
import type { BackendFeature } from '../types.js';
import { registerConversationSearchAgentTools } from './agentTools.js';
import { CONVERSATION_SEARCH_LABEL, registerConversationSearchRoutes } from './routes.js';

export const conversationSearchFeature: BackendFeature = {
  id: 'conversation-search',
  registerRoutes: (deps) => {
    registerConversationSearchRoutes(deps);
    registerConversationSearchAgentTools(deps.storage); // XCH-HOLE-5 (Wave 4) — openwop:conversations.search (ADR 0308 seam)
  },
  // Core-shrink W2 (ADR 1241) — default ON, so no workspace changes. The id is spelled
  // literally (= CONVERSATION_SEARCH_TOGGLE) so gen-distribution's toggle catalog sees it.
  toggleDefault: {
    id: 'conversation-search',
    label: CONVERSATION_SEARCH_LABEL,
    description:
      'Search the text of your own conversations and messages from the chat list, and let the assistant find where something was discussed. Turn OFF to keep only the title filter in the chat list and to refuse the search route and chat tool; conversations are not affected.',
    category: 'Chat',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'conversation-search',
  },
};
