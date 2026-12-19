/**
 * Conversation auto-titling (ADR 0151) — on the first exchange of a new chat, a cheap
 * LLM names the conversation by its topic (LibreChat `immediate`+`completion`), writing
 * the existing chat-session title and emitting a `openwop-app.conversation.titled` host event the FE
 * consumes live. A BACKEND side-effect feature: no routes, no store of its own (it writes
 * through the existing `chatSessions` title) — this entry DECLARES the toggle default and
 * `registerRoutes` registers the exchange observer (core-shrink S1, ADR 1241): core calls
 * `notifyExchangeObservers` and never imports this feature.
 *
 * Toggle default ON, bucketed per USER (a personal UX preference; per-user opt-out, or a
 * workspace can disable it org-wide via the panel). OFF ⇒ the FE substring placeholder is
 * the title (today's behavior).
 *
 * @see docs/adr/0151-conversation-auto-titling.md
 */
import type { BackendFeature } from '../types.js';
import { AUTOTITLE_TOGGLE_ID } from './binding.js';
import { registerExchangeObserver } from '../../host/exchange/persistExchange.js';
import { chatAutotitleExchangeObserver } from './exchangeObserver.js';

export const chatAutotitleFeature: BackendFeature = {
  id: 'chat-autotitle',
  // Side-effect feature — no backend routes (ADR 0151). The boot hook registers the
  // exchange observer (core-shrink S1); idempotent by id across repeat boots.
  registerRoutes: () => { registerExchangeObserver(chatAutotitleExchangeObserver); },
  toggleDefault: {
    id: AUTOTITLE_TOGGLE_ID,
    label: 'Auto-name conversations',
    description:
      'After the first reply in a new chat, a quick model names the conversation by its '
      + 'topic (in the conversation\'s own language) instead of using the first 60 '
      + 'characters. A chat on your own key is named with that key; a chat on the managed '
      + 'tier counts toward your usage (or uses your workspace\'s default key, if it opted '
      + 'in). Subscription, Copilot and self-hosted chats are never sent anywhere for a '
      + 'name. It names a chat once, and never replaces a name you, or its '
      + 'board, project or channel, gave it. Turn it off to keep the plain substring name.',
    category: 'Chat',
    status: 'on',
    bucketUnit: 'user',
    salt: 'chat-autotitle',
  },
};
