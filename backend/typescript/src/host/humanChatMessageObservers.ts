/**
 * ADR 0853 D3 — the seam a feature uses to hear that a PERSON posted a message in
 * a multi-party conversation (a channel post, a turn in a group chat), without
 * core importing the feature. Observers must be CHEAP and non-blocking in the
 * request (enqueue, don't call a model): an observer runs in-request because a
 * detached continuation may never run under CPU throttling (ADR 0699 D1).
 * Fail-soft.
 */
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.humanChatMessageObservers');

export interface HumanChatMessage {
  tenantId: string;
  /** The chat session id (ConversationMeta key). */
  conversationId: string;
  /** Stable per message. */
  messageRef: string;
  text: string;
  authorUserId?: string;
}

type Observer = (m: HumanChatMessage) => Promise<void>;
// ADR 1237 P2 — keyed, so a repeat boot REPLACES its observer instead of appending
// a second one bound to the previous boot's storage (which leaked every booted app
// and ran each event against every earlier storage in the process).
const observers = new Map<string, Observer>();

export function registerHumanChatMessageObserver(key: string, fn: Observer): void {
  observers.set(key, fn);
}

export async function notifyHumanChatMessage(m: HumanChatMessage): Promise<void> {
  for (const fn of observers.values()) {
    try { await fn(m); } catch (err) {
      log.warn('human_chat_message_observer_failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }
}
