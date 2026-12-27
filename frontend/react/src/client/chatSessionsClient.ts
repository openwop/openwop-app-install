/**
 * Frontend client for the host-extension chat-session routes added
 * in Phase 2C.1. Wraps the seven `/host/openwop-app/chat/sessions/*`
 * endpoints with typed return shapes that mirror the BE's
 * `ChatSessionRecord` + `ChatMessageRecord`.
 *
 * Network errors and non-2xx responses surface as `Error` with the
 * server's `error` code in the message. The collection hook
 * (`useChatSessions`) is responsible for turning these into UI state.
 */

import { authedHeaders, config, fetchOpts } from './config.js';
import { cachedRead } from './requestCache.js';

/** The persistent-conversation types (ADR 0043). Mirrors the backend
 *  `ConversationType`. `channel` is a team-messaging conversation (ADR 0126)
 *  surfaced in the unified chat rail (ADR 0154). `project` slots in later via
 *  the same discriminator. */
export type ConversationType = 'agent' | 'person' | 'group' | 'workspace' | 'channel';

/** A participant subject — the ADR 0041 subjectRef vocabulary, `user:<id>` /
 *  `agent:<id>`. */
export interface ConversationParticipant {
  subjectRef: string;
  role: 'owner' | 'member';
  addedAt: string;
  lastReadAt?: string;
  /** ADR 0192 D6 — the session messageCount at this participant's last read;
   *  unread = header.messageCount − readMessageCount (differencing). */
  readMessageCount?: number;
  /** ADR 0192 D6 — unseen mentions (`@channel`) for this participant; elided
   *  when 0. */
  mentionCount?: number;
  /** ADR 0192 — TRUE on the row that is the CALLER. Derive unread/mention
   *  state from this row, never from the `role === 'owner'` heuristic (wrong
   *  for every non-owner member). */
  isSelf?: boolean;
  /** ADR 0192 D1 — an AGENT member's mention token (what `@` inserts). */
  mentionSlug?: string;
  /** ADR 0192 D1 — an AGENT member's display label at add-time. */
  displayLabel?: string;
}

export interface ChatSessionHeader {
  sessionId: string;
  tenantId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  /** Conversation type (ADR 0043). Legacy sessions project as `agent`.
   *  Optional so the local-storage fallback index (which predates the
   *  conversation model) still type-checks. */
  type?: ConversationType;
  /** The owning user's stable id (ADR 0005), when known. */
  ownerUserId?: string;
  /** Source advisory board when this group was seeded from one (ADR 0040). */
  boardId?: string;
  /** The owning Subject for a container-bound group (ADR 0054 D6) — a
   *  `kind:'project'` Subject for a project's group chat; lets the UI offer
   *  "Convene the team". */
  ownerSubject?: { kind: string; id: string };
  /** Active participants — owner + members. Empty for legacy sessions. */
  participants?: ConversationParticipant[];
  /** ADR 0944 D2 — the client this conversation works for, bound once at
   *  creation. Agents recall that client's shared memory here. `name` is a
   *  display snapshot. */
  client?: { orgId: string; name: string };
  /** ADR 0151 / 1019 — where the title came from: `default` (a placeholder),
   *  `claimed` (the auto-title call is in flight or failed), `auto` (the model named
   *  it), `user` (renamed by a person), `given` (named by its board, project,
   *  channel, …). Absent on old rows and the local fallback index. */
  titleSource?: 'default' | 'claimed' | 'auto' | 'user' | 'given';
}

/** ADR 0195 D3 — the curated reaction vocabulary (mirrors the backend
 *  `REACTION_EMOJI`; the server rejects anything else). Emoji are CONTENT
 *  (a user's expression), not iconography. */
export const REACTION_EMOJI = ['👍', '✅', '👀', '🎉', '❤️', '😄', '🚀', '🤔'] as const;

/** ADR 0195 D3 — a message's public reaction aggregate (viewer-aware `mine`). */
export interface ReactionAggregate { emoji: string; count: number; mine: boolean }

export interface ChatMessagePersisted {
  messageId: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'system' | 'workflow_run';
  /** Serialized FE ChatMessage payload — the caller parses. */
  content: string;
  meta: string | null;
  createdAt: string;
  /** Server-stamped author subjectRef (ADR 0102/0192) — drives channel
   *  attribution + own-message alignment. Null for legacy/host-written rows. */
  authorSubject?: string | null;
  /** ADR 0195 D3 — present on multi-party threads when the message has
   *  reactions. */
  reactions?: ReactionAggregate[];
}

const PATH = '/host/openwop-app/chat/sessions';

/** ADR 0195 D1 — edit a message in place (author or channel owner; the server
 *  stamps `editedAt` when the content actually changed). */
export async function editChatMessage(sessionId: string, messageId: string, content: string): Promise<void> {
  await http<unknown>(`${PATH}/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}`, {
    method: 'PUT', body: JSON.stringify({ content }),
  });
}

/** ADR 0195 D2 — tombstone-delete a message (author or channel owner). */
export async function deleteChatMessage(sessionId: string, messageId: string): Promise<void> {
  await http<unknown>(`${PATH}/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}`, { method: 'DELETE' });
}

/** ADR 0195 D3 — toggle the caller's reaction. Returns the updated aggregate. */
export async function setMessageReaction(sessionId: string, messageId: string, emoji: string, on: boolean): Promise<ReactionAggregate[]> {
  const res = await http<{ reactions: ReactionAggregate[] }>(
    `${PATH}/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji)}`,
    { method: on ? 'PUT' : 'DELETE' },
  );
  return res.reactions ?? [];
}

async function http<T>(
  path: string,
  init: RequestInit = {},
  check?: () => void,
): Promise<T> {
  check?.();
  const options: RequestInit = {
    ...fetchOpts(init),
    headers: { ...(init.headers ?? {}), ...authedHeaders({ 'content-type': 'application/json' }) },
  };
  check?.(); // Auth/header preparation can synchronously retire an owned load.
  const res = await fetch(`${config.baseUrl}${path}`, options);
  check?.();
  if (res.status === 204) return undefined as unknown as T;
  const body = (await res.json().catch(() => ({}))) as unknown;
  check?.();
  if (!res.ok) {
    const err = body as { error?: string; message?: string };
    throw new Error(`${err.error ?? 'http_error'}: ${err.message ?? `HTTP ${res.status}`}`);
  }
  return body as T;
}

/** `agentId` (ADR 1040 D2) narrows the caller's visible conversations to those
 *  that name this agent as a participant; it never widens what is visible. */
export async function listChatSessions(opts?: { agentId?: string }): Promise<ChatSessionHeader[]> {
  const r = await http<{ sessions: ChatSessionHeader[] }>(opts?.agentId ? `${PATH}?agentId=${encodeURIComponent(opts.agentId)}` : PATH);
  return r.sessions;
}

/** ADR 0776 P2 — the caller's conversations with a run in flight (pending or
 *  running; approvals are the review inbox's). `truncated` ⇒ the answer is a floor. */
export async function listRunningConversations(): Promise<{ conversations: Array<{ conversationId: string; runs: number }>; truncated: boolean }> {
  return http(`${PATH}/running`);
}

/** ADR 0784 P2 — the read/write effect of tools, by the names a turn recorded.
 *  Unknown names are omitted by the server (never guessed). */
export async function getToolEffects(names: readonly string[]): Promise<Record<string, 'read' | 'write'>> {
  if (names.length === 0) return {};
  const r = await http<{ effects: Record<string, 'read' | 'write'> }>(`/host/openwop-app/chat/tool-effects?names=${encodeURIComponent(names.join(','))}`);
  return r.effects ?? {};
}

/** A conversation/message full-text search hit (ADR 0112). */
export interface ConversationSearchHit {
  conversationId: string;
  title: string;
  type?: string;
  /** The best-matching message (absent ⇒ a title-only hit). */
  messageId?: string;
  snippet: string;
  score: number;
  matchedAt?: string;
  role?: string;
}

/** A provider's capability set (ADR 0124 / RFC 0031) for the model selector. */
export interface ModelOption { id: string; label: string; capabilities: string[]; recommended: boolean }
export interface ProviderCapabilities { provider: string; capabilities: string[]; models?: ModelOption[] }

/** Read per-provider model capabilities so the composer can badge/disable a model
 *  by what it supports (vision/tools/long-context). Returns [] on any error — the
 *  selector degrades to "no capability info" rather than blocking the composer. */
export async function fetchModelCapabilities(): Promise<ProviderCapabilities[]> {
  // Tenant-global + immutable within a session, yet fetched from every composer
  // (i.e. every chat tab). Cache 5 min and coalesce concurrent reads so a
  // multi-tab load is one request, not one per tab. The try/catch wraps
  // cachedRead, so a failed load (incl. a 429) is never cached — it self-heals.
  try {
    return await cachedRead('chat.model-capabilities', 300_000, async () => {
      const r = await http<{ providers: ProviderCapabilities[] }>('/host/openwop-app/chat/model-capabilities');
      return r.providers ?? [];
    });
  } catch {
    return [];
  }
}

const SEARCH_PATH = '/host/openwop-app/chat/search';

/** The search route's body (ADR 0997): `truncated` = only the newest matching
 *  messages were examined, so a short list is not proof of absence. */
export interface ConversationSearchResult {
  hits: ConversationSearchHit[];
  truncated: boolean;
}

/** Server-side search over the caller's conversations + messages (ADR 0112, ADR
 *  0997): every word must match. THROWS on failure. It used to return `[]`, which
 *  the rail showed as "no matches" while the search was broken (CSU-2). */
export async function searchChatConversations(q: string, signal?: AbortSignal): Promise<ConversationSearchResult> {
  const query = q.trim();
  if (!query) return { hits: [], truncated: false };
  const r = await http<Partial<ConversationSearchResult>>(
    `${SEARCH_PATH}?q=${encodeURIComponent(query)}`,
    signal ? { signal } : {},
  );
  return { hits: r.hits ?? [], truncated: r.truncated === true };
}

export async function createChatSession(opts?: {
  title?: string;
  sessionId?: string;
  /** Conversation type (ADR 0043). Defaults to `agent` on the backend. */
  type?: ConversationType;
  /** Initial participant subjectRefs; the caller is always added as owner. */
  participants?: string[];
  /** Seed a group from an advisory board (ADR 0040). */
  boardId?: string;
  /** ADR 0944 D2 — bind the new conversation to a client org (checked server-side). */
  clientOrgId?: string;
}, check?: () => void): Promise<ChatSessionHeader> {
  return http<ChatSessionHeader>(PATH, {
    method: 'POST',
    body: JSON.stringify(opts ?? {}),
  }, check);
}

/** Open-or-resume a 1:1 conversation with a single subject (ADR 0043).
 *  Idempotent on the backend via the canonical dmKey — a second open with the
 *  same subjectRef resolves to the SAME conversation rather than forking. */
export async function openConversation(opts: {
  type: 'agent' | 'person';
  subjectRef: string;
  title?: string;
}): Promise<ChatSessionHeader> {
  return http<ChatSessionHeader>('/host/openwop-app/chat/conversations/open', {
    method: 'POST',
    body: JSON.stringify(opts),
  });
}

/** Promote a conversation to the group chat for an advisory board (ADR 0043
 *  Phase 4): type → group, link the board, seed the cohort. Idempotent. */
export async function attachBoardToConversation(
  sessionId: string,
  opts: { boardId: string; participants: string[] },
): Promise<ChatSessionHeader> {
  return http<ChatSessionHeader>(
    `/host/openwop-app/chat/sessions/${encodeURIComponent(sessionId)}/board`,
    { method: 'POST', body: JSON.stringify(opts) },
  );
}

/** Open-or-resume the single Workspace conversation for the caller (ADR 0043
 *  Phase 6 — W-A): a `type:'workspace'` chat routed to the tenant's assistant.
 *  Lives on the assistant feature's surface (it resolves the assistant agent).
 *  Throws (with `not_found`) when no workspace assistant is configured. */
export async function openWorkspaceConversation(): Promise<ChatSessionHeader> {
  return http<ChatSessionHeader>('/host/openwop-app/assistant/workspace-conversation', { method: 'POST' });
}

export async function listConversationParticipants(sessionId: string): Promise<ConversationParticipant[]> {
  const r = await http<{ participants: ConversationParticipant[] }>(
    `/host/openwop-app/chat/sessions/${encodeURIComponent(sessionId)}/participants`,
  );
  return r.participants;
}

export async function addConversationParticipant(sessionId: string, subjectRef: string): Promise<ConversationParticipant[]> {
  const r = await http<{ participants: ConversationParticipant[] }>(
    `/host/openwop-app/chat/sessions/${encodeURIComponent(sessionId)}/participants`,
    { method: 'PUT', body: JSON.stringify({ subjectRef }) },
  );
  return r.participants;
}

export async function removeConversationParticipant(sessionId: string, subjectRef: string): Promise<ConversationParticipant[]> {
  const r = await http<{ participants: ConversationParticipant[] }>(
    `/host/openwop-app/chat/sessions/${encodeURIComponent(sessionId)}/participants/${encodeURIComponent(subjectRef)}`,
    { method: 'DELETE' },
  );
  return r.participants;
}

/** Mark the caller's read position in a conversation (ADR 0043 Phase 3). */
export async function markConversationRead(sessionId: string): Promise<void> {
  await http<void>(`/host/openwop-app/chat/sessions/${encodeURIComponent(sessionId)}/read`, {
    method: 'POST',
  });
}

export async function getChatSession(sessionId: string, check?: () => void): Promise<ChatSessionHeader> {
  return http<ChatSessionHeader>(`/host/openwop-app/chat/sessions/${encodeURIComponent(sessionId)}`, {}, check);
}

export async function renameChatSession(sessionId: string, title: string): Promise<ChatSessionHeader> {
  return http<ChatSessionHeader>(
    `/host/openwop-app/chat/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    },
  );
}

export async function deleteChatSession(sessionId: string): Promise<void> {
  await http<void>(`/host/openwop-app/chat/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  });
}

/** Branch a conversation at a settled turn (ADR 0117) — returns the new child
 *  conversation (seeded with the parent's first `fromSeq` messages). Omit
 *  `fromSeq` to branch from the end. The caller navigates to the child. */
export async function branchConversation(sessionId: string, fromSeq?: number): Promise<ChatSessionHeader> {
  return http<ChatSessionHeader>(`/host/openwop-app/chat/sessions/${encodeURIComponent(sessionId)}/branch`, {
    method: 'POST',
    body: JSON.stringify(fromSeq === undefined ? {} : { fromSeq }),
  });
}

export async function listChatSessionMessages(sessionId: string): Promise<ChatMessagePersisted[]> {
  const r = await http<{ messages: ChatMessagePersisted[] }>(
    `/host/openwop-app/chat/sessions/${encodeURIComponent(sessionId)}/messages`,
  );
  return r.messages;
}

export interface ChatMessagePage {
  messages: ChatMessagePersisted[];
  /** Cursor to fetch the next OLDER page, or null at the start of history
   *  (ADR 0043 Phase 3b). Pass it back as `before`. */
  nextCursor: string | null;
  /** The conversation RUN id backing this chat, if recorded server-side
   *  (ADR 0067 continuity). The client restores it on open so continuing the
   *  chat reuses the same suspended run instead of opening a fresh one. */
  conversationRunId?: string;
}

/** Reverse-paginated message fetch (ADR 0043 Phase 3b): the most-recent `limit`
 *  messages (ASC), or — with `before` — the `limit` messages older than that
 *  cursor. Backs "load earlier messages" without loading the whole thread. */
export async function listChatSessionMessagesPage(
  sessionId: string,
  opts: { limit: number; before?: string },
  check?: () => void,
): Promise<ChatMessagePage> {
  const params = new URLSearchParams({ limit: String(opts.limit) });
  if (opts.before) params.set('before', opts.before);
  return http<ChatMessagePage>(
    `/host/openwop-app/chat/sessions/${encodeURIComponent(sessionId)}/messages?${params.toString()}`,
    {}, check,
  );
}

export async function appendChatMessage(
  sessionId: string,
  msg: { messageId: string; role: string; content: string; meta?: string },
  // ADR 1149 passes a bare work-retirement check; ADR 0327's failed-attempt save passes { signal }.
  options?: { signal?: AbortSignal; check?: () => void } | (() => void),
): Promise<ChatMessagePersisted> {
  return http<ChatMessagePersisted>(
    `/host/openwop-app/chat/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      method: 'POST',
      ...(typeof options === 'object' && options.signal ? { signal: options.signal } : {}),
      body: JSON.stringify(msg),
    }, typeof options === 'function' ? options : options?.check,
  );
}

/** Update an existing message's content in place (ADR 0067) — a run-backed
 *  `workflow_run` message's state (node cards + HITL card) grows across its
 *  lifecycle, so it's re-saved as it evolves rather than appended. 404 if the
 *  message doesn't exist yet (caller falls back to append). */
export async function updateChatMessage(
  sessionId: string,
  messageId: string,
  body: { content: string; meta?: string },
  check?: () => void,
): Promise<void> {
  await http<void>(
    `/host/openwop-app/chat/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}`,
    { method: 'PUT', body: JSON.stringify(body) }, check,
  );
}

/** The caller's 👍/👎 across a whole session (ADR 0102 Phase 3) — so reopening a
 *  chat re-displays feedback in one round-trip. Maps `messageId → rating`
 *  (`up`/`down`/`neutral`). Best-effort; the caller merges onto restored messages. */
export async function getSessionFeedback(sessionId: string, check?: () => void): Promise<Record<string, 'up' | 'down' | 'neutral'>> {
  const r = await http<{ feedback?: Record<string, 'up' | 'down' | 'neutral'> }>(
    `/host/openwop-app/chat/sessions/${encodeURIComponent(sessionId)}/feedback`, {}, check,
  );
  return r.feedback ?? {};
}

/** ADR 0777 — ask the server to bind an embedded conversation to the entity
 *  beside it. The server checks the caller may read it; a refusal (404) means
 *  NOT bound. Resolves true only when the server accepted. */
export async function setConversationFocus(sessionId: string, focus: { kind: string; id: string; part?: string }): Promise<boolean> {
  try {
    await http<unknown>(
      `/host/openwop-app/chat/sessions/${encodeURIComponent(sessionId)}/focus`,
      { method: 'PUT', body: JSON.stringify(focus) },
    );
    return true;
  } catch {
    return false;
  }
}

/** Record the conversation RUN id backing a chat (ADR 0067 continuity) so a
 *  later open reuses the same suspended run. Best-effort; 204 No Content. */
export async function setConversationRun(sessionId: string, conversationRunId: string, check?: () => void): Promise<void> {
  await http<void>(
    `/host/openwop-app/chat/sessions/${encodeURIComponent(sessionId)}/conversation-run`,
    { method: 'PUT', body: JSON.stringify({ conversationRunId }) }, check,
  );
}
