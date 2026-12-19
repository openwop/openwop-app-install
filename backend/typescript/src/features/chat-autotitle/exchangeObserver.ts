/**
 * ADR 0151 — the chat-autotitle exchange observer (core-shrink S1, ADR 1241 Wave 0).
 *
 * This body lived in `host/exchange/persistExchange.ts`, which imported the binding
 * directly and pinned this feature into core. It moved here unchanged; the feature
 * registers it through `registerExchangeObserver` (see `feature.ts`), and the host
 * calls it at the same point (`conversationExchange.ts`, after the settled
 * notification) with the same arguments.
 */
import { getEventLog } from '../../executor/eventLog.js';
import { stripSecretsFromPersisted } from '../../byok/ephemeralRunSecrets.js';
import type { ExchangeCompletedEvent, ExchangeObserver } from '../../host/exchange/persistExchange.js';
import { maybeAutotitleOnFirstExchange } from './binding.js';

/** ADR 0151 — first-exchange auto-titling. Fire-and-forget + FAIL-CLOSED inside
 *  the binding (no chat session / toggle off / already titled / manual rename ⇒
 *  no-op), so it never blocks the turn and runs at most once per conversation.
 *  Emits `openwop-app.conversation.titled` on the run log so the FE rail/tab updates live. */
export function autotitleAfterExchange(input: ExchangeCompletedEvent): void {
  const { run, chatSessionId, conversationId, nodeId, userText, replyText, storage, served, firstExchange } = input;
  const actingUserId = run.metadata?.['actingUserId'];
  const credentialRef = (run.inputs as { credentialRef?: unknown } | undefined)?.credentialRef;
  const log = getEventLog();
  maybeAutotitleOnFirstExchange({
    tenantId: run.tenantId,
    userId: typeof actingUserId === 'string' && actingUserId.length > 0 ? actingUserId : undefined,
    chatSessionId,
    firstExchange,
    credentialRef: typeof credentialRef === 'string' ? credentialRef : undefined,
    served,
    userText,
    replyText,
    storage,
    onTitled: (title) => {
      void log.append({
        runId: run.runId, nodeId, type: 'openwop-app.conversation.titled',
        payload: stripSecretsFromPersisted({ conversationId, ...(chatSessionId ? { chatSessionId } : {}), title }),
      }).catch(() => { /* best-effort title event */ });
    },
  });
}

/** The observer `feature.ts` registers. Id = the feature id. */
export const chatAutotitleExchangeObserver: ExchangeObserver = {
  id: 'chat-autotitle',
  afterExchange: autotitleAfterExchange,
};
