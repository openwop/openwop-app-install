/**
 * ADR 0175 — a provider's delivery can carry a credential of its own, for answering as
 * the app. It stays with the host: it is dropped before the delivery becomes a run's
 * input or the answer to an open question.
 *
 * Nothing on this host replies with one. Replies go out over the connection's own
 * credential (`channel-ingress/transports.ts`, `messagingOutbound.ts`).
 */

/** Field names, at any depth, in lower case without `_` or `-`: `bot_access_token`,
 *  `accessToken` and `x-token` all end in `token`; `tokens` and `token_type` do not. */
const REPLY_CREDENTIAL = /token$|^(?:responseurls?|triggerid|interactivitypointer|secret)$/;
const isReplyCredential = (key: string): boolean => REPLY_CREDENTIAL.test(key.replace(/[_-]/g, '').toLowerCase());

/** `event` as a run may read it. The words a person wrote are values, so they stay. */
export function withoutReplyCredentials(event: unknown): unknown {
  if (event === undefined || event === null) return null;
  return JSON.parse(JSON.stringify(event, (key, value: unknown) => (isReplyCredential(key) ? undefined : value)));
}
