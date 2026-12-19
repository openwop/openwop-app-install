/**
 * Conversation export + import (ADR 0119, backlog B9). Read-only transcript
 * rendering (markdown/JSON) over the existing chat store — no new transcript store.
 * Phase 2 ships the export route over the Phase-1 renderer.
 *
 * Core-shrink W2 (ADR 1241 P5 Wave 2): the product half left core for the non-sellable
 * `chat-extras` grouping. The host half it depended on (the ONE conversation-read
 * predicate and the transcript renderer) moved to `host/` first (S10, #6733), so
 * nothing in core imports this package. It has a toggle again (`chat-export`, default
 * ON, ADR 1106 D3.4), because a bundle member must be a toggle id (ADR 0820 §1); the id
 * came OFF `RETIRED_TOGGLE_IDS` (ADR 0820 §8.2). Every lane resolves it (ADR 1106
 * D3.5): both routes through `requireFeatureEnabled` (404 when off) and the
 * `openwop:conversations.export-document` tool through `resolveFeatureAccess`. The
 * frontend hides the Export and Import menu items while it is off.
 *
 * @see docs/adr/0119-conversation-export-import.md
 */
import type { BackendFeature } from '../types.js';
import { CHAT_EXPORT_LABEL, registerChatExportRoutes } from './routes.js';
import { registerChatExportAgentTools } from './agentTools.js';

export const chatExportFeature: BackendFeature = {
  id: 'chat-export',
  registerRoutes: (deps) => {
    registerChatExportRoutes(deps);
    // A6 (chat-first port) — the `openwop:conversations.export-document` agent
    // tool: igniting the ADR 0119 Phase-3 export helper. Registered here (the
    // same feature-init seam documents uses); the tool re-checks the `documents`
    // toggle per tenant and enforces ADR 0043 conversation READ visibility.
    registerChatExportAgentTools();
  },
  // Core-shrink W2 (ADR 1241) — default ON, so no workspace changes. The id is spelled
  // literally (= CHAT_EXPORT_TOGGLE) so gen-distribution's toggle catalog sees it.
  toggleDefault: {
    id: 'chat-export',
    label: CHAT_EXPORT_LABEL,
    description:
      'Download a conversation as Markdown or JSON, import one from an export file, and let the assistant save a conversation as a draft document. Turn OFF to hide Export and Import in the chat menu and to refuse the export and import routes and the save-as-document chat tool; conversations are not affected.',
    category: 'Chat',
    status: 'on',
    bucketUnit: 'tenant',
    salt: 'chat-export',
  },
};
