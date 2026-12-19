/**
 * Core-shrink W2 (ADR 1241 P5 Wave 2) — the chat-owned controls of two features that
 * left core for the non-sellable `chat-extras` grouping, and the ONE gate they read.
 *
 * The controls live in core chat (the Export/Import menu items of `ChatHeader` and
 * each `TabSession`, and the rail's message-search results), so the registry cannot
 * exclude them. Each is shown only while its feature resolves ON for the caller and
 * is not plan-locked. A distribution without the feature registers no toggle, which
 * resolves as not visible, so the control is hidden there too, rather than opening
 * onto a 404.
 */
import { useFeatureAccess, useFeatureLocked, useFeatureVisible } from '../featureToggles/FeatureAccessContext.js';

/** Conversation export (Markdown/JSON) and import. */
export const CHAT_EXPORT_FEATURE = 'chat-export';
/** The rail's message-text search (the title filter is core and always shows). */
export const CONVERSATION_SEARCH_FEATURE = 'conversation-search';

/** Whether the caller may use `featureId`: resolved ON and not plan-locked. */
export function useChatFeatureUsable(featureId: string): boolean {
  const visible = useFeatureVisible();
  const locked = useFeatureLocked();
  return visible(featureId) && !locked(featureId);
}

/** Team channels (core-shrink W3, ADR 1241): left core for the sellable
 *  `team-collaboration` bundle. The `type:'channel'` conversation and its chat surface
 *  stay core chat; the rail's Channels section and its New/Browse actions are
 *  the entry points this gate hides. */
export const CHANNELS_FEATURE = 'channels';

/** Whether the chat shows channels: true unless the toggle read RESOLVED off or
 *  plan-locked. A still-resolving or failed read keeps them, so a workspace that
 *  has channels never sees its Channels section vanish and come back on load. A
 *  distribution without the feature registers no toggle, which resolves off. */
export function useChannelsShown(): boolean {
  const a = useFeatureAccess(CHANNELS_FEATURE);
  if (a.loading || a.resolutionFailed) return true;
  return a.enabled && !a.locked;
}

/** Whether a `?conversation=<id>` deep link may open `wanted` from chat: it must be
 *  in the loaded conversation list, and a channel only while `useChannelsShown()`
 *  (core-shrink W3). Otherwise the link waits exactly as it does for an id that is
 *  not in the list, so a channel's link opens nothing while channels are off, and
 *  opens once they are back on. */
export function deepLinkOpenable(
  sessions: readonly { sessionId: string; type?: string }[],
  wanted: string,
  channelsShown: boolean,
): boolean {
  const target = sessions.find((s) => s.sessionId === wanted);
  if (!target) return false;
  return target.type !== 'channel' || channelsShown;
}

