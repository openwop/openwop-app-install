import { reconcileFailedRead, boundedFailureWait, savedFailureAck, FAILED_ATTEMPT, type FailureEvidence, type FailedSaveOutcome } from '../../lib/failedConversationAttempt.js';
/**
 * Write-through persistence + session lifecycle for the chat session
 * (ADR 0327 P2 — the ADR's `useSessionPersistence`).
 *
 * Owns: lazy backend session creation, best-effort message write-through
 * (append + upsert), reset (branch to a fresh chat), the backend session
 * switch (`loadSessionFromBackend` + the backend-keyed one-shot mount load),
 * reverse pagination (`loadEarlierMessages`), and feedback persistence.
 */

import { encodeMessageForStore } from '../../lib/promoteConversation.js';
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { onAuthChange } from '../../../client/config.js';
import i18n from '../../../i18n/index.js';
import {
  appendChatMessage,
  createChatSession,
  getSessionFeedback,
  getChatSession,
  type ChatSessionHeader,
  type ChatMessagePage,
  listChatSessionMessagesPage,
  updateChatMessage,
} from '../../../client/chatSessionsClient.js';
import { closeConversationSession } from '../../conversationTransport.js';
import { persistSession, freshSession } from '../../lib/chatPersistence.js';
import { chatSessionReducer } from '../../lib/chatSessionReducer.js';
import { setMessageFeedback } from '../../state/messageFeedbackClient.js';
import type { ChatMessage, ChatSession } from '../../types.js';
import type { ChatSessionCore, OwnedDraftSession, DraftHistoryLoadOutcome } from './core.js';
import { MESSAGE_PAGE_SIZE, parsePersistedMessages } from './lib.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function validOwnedHeader(value: unknown, sessionId: string, scope: OwnedDraftSession): value is ChatSessionHeader {
  if (!isRecord(value) || value.sessionId !== sessionId || value.tenantId !== scope.workspaceId
    || typeof value.title !== 'string' || typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string'
    || typeof value.messageCount !== 'number' || !Number.isInteger(value.messageCount) || value.messageCount < 0
    || typeof value.type !== 'string' || !['agent', 'person', 'group', 'workspace', 'channel'].includes(value.type)
    || !Array.isArray(value.participants) || !value.participants.every((row: unknown) => isRecord(row)
      && typeof row.subjectRef === 'string' && (row.role === 'owner' || row.role === 'member') && typeof row.addedAt === 'string')) return false;
  if (value.boardId !== undefined && typeof value.boardId !== 'string') return false;
  if (value.ownerSubject !== undefined && (!isRecord(value.ownerSubject) || typeof value.ownerSubject.kind !== 'string' || typeof value.ownerSubject.id !== 'string')) return false;
  const client = value.client;
  return client === undefined ? scope.clientOrgId === null
    : isRecord(client) && client.orgId === scope.clientOrgId && typeof client.name === 'string';
}
function validOwnedPage(value: unknown): value is ChatMessagePage {
  return isRecord(value) && Array.isArray(value.messages)
    && (value.nextCursor === null || typeof value.nextCursor === 'string')
    && (value.conversationRunId === undefined || typeof value.conversationRunId === 'string')
    && value.messages.every((row: unknown) => isRecord(row) && typeof row.messageId === 'string'
      && typeof row.sessionId === 'string' && typeof row.role === 'string' && ['user', 'assistant', 'system', 'workflow_run'].includes(row.role) && typeof row.content === 'string'
      && (row.meta === null || typeof row.meta === 'string') && typeof row.createdAt === 'string');
}

export function useSessionPersistence(core: ChatSessionCore) {
  const {
    persist, useCurrentCache, backendKeyed, backendKeyedSessionId, onSessionIdChange, detached, participants, draftAgentSession, ownedSessionRef,
    setSession, setError, setIsSending, setIsHydrating,
    setHasOlderMessages, isLoadingEarlier, setIsLoadingEarlier,
    sessionRef, olderCursorRef, subRef, loadEpochRef, inFlightRunIdRef,
    inFlightAssistantIdRef, conversationRef, conversationTurnsRef,
    conversationCursorRef, rehydrateWorkflowRunsRef, backendSessionsRef,
    persistedIdsRef, didMountLoadRef, mountLoadRef, closeAllWorkflowSubs, captureLifetime, retireSessionWork,
  } = core;

  // `auth` counts identity changes only (never unmounts), so a StrictMode remount does not
  // retire the one real mount-time load (ADR 0327 L1).
  const pageOwner = useRef<{ mounted: boolean; epoch: number; auth: number; operation: number; active: { sessionId: string; load: number; operation: number } | null }>({ mounted: true, epoch: 0, auth: 0, operation: 0, active: null });
  useEffect(() => {
    const ownerRef = pageOwner;
    ownerRef.current.mounted = true;
    const unbind = onAuthChange(() => {
      const active = ownerRef.current.active;
      ownerRef.current.auth++;
      ownerRef.current.epoch++;
      const operation = ++ownerRef.current.operation;
      ownerRef.current.active = null;
      if (active) setIsLoadingEarlier(current => ownerRef.current.mounted && ownerRef.current.operation === operation && sessionRef.current.id === active.sessionId && loadEpochRef.current === active.load ? false : current);
    });
    return () => { ownerRef.current.mounted = false; ownerRef.current.epoch++; ownerRef.current.operation++; ownerRef.current.active = null; unbind(); };
  }, [setIsLoadingEarlier, sessionRef, loadEpochRef]);

  /** Lazily create a session in the BE if we haven't already. Idempotent
   *  against 409 conflicts so a page reload that re-uses a previously-
   *  created sessionId silently no-ops. Errors are logged but never
   *  surface to the UI — write-through is best-effort. */
  const ensureSessionInBackend = useCallback(async (sessionId: string, title: string): Promise<void> => {
    const lifetime = captureLifetime();
    const check = (): void => { if (!lifetime.isCurrent()) throw new Error('chat_session_work_retired'); };
    if (!lifetime.isCurrent()) return;
    if (backendSessionsRef.current.has(sessionId)) return;
    try {
      // ADR 1040 D2 — an agent-scoped embed names its agent on the row it creates.
      await createChatSession({ sessionId, title, ...(participants && participants.length > 0 ? { participants: [...participants] } : {}) }, check);
      if (!lifetime.isCurrent()) return;
      backendSessionsRef.current.add(sessionId);
    } catch (err) {
      if (!lifetime.isCurrent()) return;
      const msg = err instanceof Error ? err.message : '';
      // 409 = the session already exists (e.g., we created it on a
      // previous page load). Treat as success for the dedup cache so
      // subsequent persists don't retry the create.
      if (msg.includes('idempotency_key_conflict')) {
        backendSessionsRef.current.add(sessionId);
      } else {
        // Network down or BE unreachable — leave dedup empty; we'll
        // retry on the next persist. The UI continues to work via
        // localStorage; the drawer just won't reflect this session
        // until connectivity returns.
        console.warn('chat-session BE create failed (write-through degraded)', err);
      }
    }
  }, [backendSessionsRef, participants, captureLifetime]);

  /** Fire-and-forget persist a finalized chat message to BE. Calling
   *  again with the same `msg.id` is a no-op (dedup via
   *  `persistedIdsRef`). Ensures the parent session exists first. */
  const persistMessage = useCallback(async (sessionId: string, title: string, msg: ChatMessage): Promise<void> => {
    const lifetime = captureLifetime();
    const check = (): void => { if (!lifetime.isCurrent()) throw new Error('chat_session_work_retired'); };
    if (!lifetime.isCurrent()) return;
    // Ephemeral mode (persist:false): skip ALL backend history/rail writes — no
    // createChatSession, no appendChatMessage — so an embedded task-scoped chat
    // (ADR 0073) never creates a server-side session record in the user's
    // conversations rail. The live conversation run (sendViaConversation →
    // openConversationSession) is independent of this and still works.
    if (!persist) return;
    // CHAT-2: capture the dedup set instance up front. reset()/
    // loadSessionFromBackend swap `persistedIdsRef.current` for a new Set on a
    // session switch; claiming + rolling back against the captured instance (not
    // `.current`) keeps a mid-flight persist for the OLD session from mutating
    // the NEW session's dedup set on failure.
    const claimedSet = persistedIdsRef.current;
    if (claimedSet.has(msg.id)) return;
    claimedSet.add(msg.id); // claim immediately to dedup concurrent calls
    try {
      await ensureSessionInBackend(sessionId, title);
      if (!lifetime.isCurrent()) { claimedSet.delete(msg.id); return; }
      // One store encoding, shared with the P4 handoff (promoteConversation).
      await appendChatMessage(sessionId, encodeMessageForStore(msg), check);
    } catch (err) {
      // Roll back the dedup claim so a future retry has a chance.
      // The user's session keeps streaming through localStorage; the
      // drawer just won't show this message until the next persist
      // succeeds.
      claimedSet.delete(msg.id);
      if (!lifetime.isCurrent()) return;
      console.warn('chat-message BE persist failed (write-through degraded)', err);
    }
  }, [ensureSessionInBackend, persist, persistedIdsRef, captureLifetime]);

  /** Explicit failed-presentation opt-in, separate from best-effort success mirroring. */
  const persistFailedAttempt = useCallback(async (input: { sessionId: string; messageId: string; text: string; evidence: FailureEvidence; signal: AbortSignal; isCurrent: () => boolean }): Promise<FailedSaveOutcome> => {
    if (!persist || !input.isCurrent()) return { kind: 'unconfirmed' };
    try {
      const row = await boundedFailureWait(appendChatMessage(input.sessionId, {
        messageId: input.messageId, role: 'user',
        content: JSON.stringify({ role: 'user', content: input.text, createdAt: input.evidence.timestamp }),
        meta: JSON.stringify({ kind: FAILED_ATTEMPT, failedAttempt: input.evidence.reference }),
      }, { signal: input.signal }), input.signal);
      if (!row || !input.isCurrent()) return { kind: 'unconfirmed' };
      const message = savedFailureAck(row, input.sessionId, input.evidence);
      return message ? { kind: 'saved', message } : { kind: 'unconfirmed' };
    } catch { return { kind: 'unconfirmed' }; } // No hidden retry, PUT fallback, or false saved claim.
  }, [persist]);

  /** Persist a MUTABLE message (a run-backed `workflow_run` whose state grows
   *  across its lifecycle): append the FIRST time, UPDATE in place thereafter, so a
   *  HITL-suspended / still-running run survives reopen with its node cards + the
   *  interrupt card — not just the terminal snapshot (ADR 0067; the myndhyve
   *  "re-save the message as it evolves" pattern). Dedup-set membership decides
   *  append-vs-update; a first-append 409 (a racing/older session already wrote it)
   *  falls back to update. Best-effort + persisted-mode only. */
  const persistOrUpdateMessage = useCallback(async (sessionId: string, title: string, msg: ChatMessage): Promise<void> => {
    const lifetime = captureLifetime();
    const check = (): void => { if (!lifetime.isCurrent()) throw new Error('chat_session_work_retired'); };
    if (!lifetime.isCurrent()) return;
    if (!persist) return;
    const claimedSet = persistedIdsRef.current;
    const { content, meta: metaStr } = encodeMessageForStore(msg);
    try {
      await ensureSessionInBackend(sessionId, title);
      if (!lifetime.isCurrent()) return;
      if (claimedSet.has(msg.id)) {
        await updateChatMessage(sessionId, msg.id, { content, ...(metaStr ? { meta: metaStr } : {}) }, check);
        return;
      }
      claimedSet.add(msg.id);
      try {
        await appendChatMessage(sessionId, { messageId: msg.id, role: msg.role, content, ...(metaStr ? { meta: metaStr } : {}) }, check);
      } catch (err) {
        if (!lifetime.isCurrent()) return;
        // A duplicate id (a prior write we don't have in this session's dedup set,
        // e.g. after reload) → switch to update; keep the claim so future saves
        // update too. Other errors roll the claim back for a later retry.
        if (err instanceof Error && /idempotency_key_conflict|already exists|\b409\b/.test(err.message)) {
          await updateChatMessage(sessionId, msg.id, { content, ...(metaStr ? { meta: metaStr } : {}) }, check);
        } else {
          claimedSet.delete(msg.id);
          throw err;
        }
      }
    } catch (err) {
      if (!lifetime.isCurrent()) return;
      console.warn('chat-message BE upsert failed (write-through degraded)', err);
    }
  }, [ensureSessionInBackend, persist, persistedIdsRef, captureLifetime]);

  const reset = useCallback(() => {
    if (!captureLifetime().isCurrent()) return;
    retireSessionWork();
    pageOwner.current.operation++; pageOwner.current.active = null; setIsLoadingEarlier(false);
    // ADR 0327 L1 — "New chat" retires any in-flight session load (GRADE-2 newest-wins).
    loadEpochRef.current += 1;
    const owned = ownedSessionRef.current;
    if (owned.scope && owned.alive && owned.scope.isCurrent()) {
      try { owned.scope.onHistoryLoadOutcome({ owner: owned.scope.owner, sessionId: owned.scope.sessionId, epoch: loadEpochRef.current, status: 'retired' }); }
      catch { /* A cache observer cannot prevent the user's reset. */ }
    }
    subRef.current?.close();
    closeAllWorkflowSubs(); // leaving the session — stop its self-healing run subs
    // Close the conversation run for the prior session, if any.
    if (conversationRef.current) {
      void closeConversationSession(conversationRef.current.runId, conversationRef.current.nodeId);
      conversationRef.current = null;
    }
    // Drop the tailing accumulator + cursor so the next conversation starts clean.
    conversationTurnsRef.current = new Map();
    conversationCursorRef.current = 0;
    const fresh: ChatSession = {
      id: crypto.randomUUID(),
      title: i18n.t('chat:newChat'),
      messages: [],
      createdAt: new Date().toISOString(),
    };
    // Clear write-through dedup state. The fresh sessionId has no
    // messages persisted yet; the new title belongs to a session that
    // doesn't exist in BE yet (ensureSessionInBackend will create it
    // on the first send).
    persistedIdsRef.current = new Set();
    // A fresh chat has no backend history to page.
    olderCursorRef.current = null;
    setHasOlderMessages(false);
    if (persist) persistSession(fresh, { writeCurrentCache: useCurrentCache });
    setSession(fresh);
    setError(null);
    setIsSending(false);
    // Backend-keyed tab (ADR 0140): "new chat in this tab" mints a fresh id, so the
    // hook's identity diverges from the bound `sessionId`. Tell the tab container to
    // re-key the tab to the new id — otherwise a later reload/deep-link would reopen
    // the OLD (now-abandoned) conversation. The singleton/ephemeral callers pass no
    // handler, so this is a no-op for them.
    if (backendKeyed) {
      onSessionIdChange?.(fresh.id, 'reset');
      // ONLY a backend-keyed tab eagerly creates the BE row, and only because the
      // re-key above REMOUNTS the tab (key={sessionId}) and re-fires its one-shot
      // mount-load against the new id; without the row that load 404s and triggers
      // the unbounded remount→404→re-key loop guarded in loadSessionFromBackend's
      // not_found recovery. The SINGLETON main chat has no remount, so it does NOT
      // create anything here — it defers to the first send (ensureSessionInBackend
      // runs in sendViaConversation / persistMessage). An unused "New chat" therefore
      // never writes an empty messageCount:0 conversation into the history rail.
      // ADR 1040 D1 — a detached embed is not remounted by its own re-key, so it
      // has no loop to break: the first send creates the row, and an unused
      // "New chat" leaves no empty agent-stamped conversation behind.
      if (persist && !detached) void ensureSessionInBackend(fresh.id, fresh.title);
    }
  }, [ownedSessionRef, loadEpochRef, ensureSessionInBackend, persist, useCurrentCache, backendKeyed, detached, onSessionIdChange, closeAllWorkflowSubs, conversationCursorRef, conversationRef, conversationTurnsRef, olderCursorRef, persistedIdsRef, setError, setHasOlderMessages, setIsSending, setSession, subRef, captureLifetime, retireSessionWork, setIsLoadingEarlier]);

  const ownedOwner = draftAgentSession?.owner;
  const loadOwnedSession = useCallback(async (sessionId: string): Promise<void> => {
    const initial = ownedSessionRef.current, scope = initial.scope;
    if (!scope || scope.owner !== ownedOwner || scope.sessionId !== sessionId || !initial.alive || !scope.isCurrent()) return;
    retireSessionWork();
    setIsLoadingEarlier(false);
    const lifetime = captureLifetime();
    olderCursorRef.current = null; setHasOlderMessages(false);
    const epoch = ++loadEpochRef.current;
    const current = (): boolean => {
      const live = ownedSessionRef.current;
      return lifetime.isCurrent() && live === initial && live.alive && live.owner === scope.owner && live.scope?.owner === scope.owner
        && live.scope.sessionId === sessionId && scope.isCurrent() && live.scope.isCurrent() && loadEpochRef.current === epoch;
    };
    const check = (): void => { if (!current()) throw new Error('chat_session_load_retired'); };
    const notify = (outcome: DraftHistoryLoadOutcome): void => {
      if (!current()) return;
      try { ownedSessionRef.current.scope?.onHistoryLoadOutcome(outcome); }
      catch { /* Fail closed: a broken local observer supplies no admission receipt. */ }
    };
    const read = async (id: string): Promise<{ header: ChatSessionHeader; page: ChatMessagePage }> => {
      check();
      const [header, page] = await Promise.all([
        getChatSession(id, check),
        listChatSessionMessagesPage(id, { limit: MESSAGE_PAGE_SIZE }, check),
      ]);
      check();
      if (!validOwnedHeader(header, id, scope) || !validOwnedPage(page)
        || page.messages.some((row) => row.sessionId !== id)) throw new Error('chat_session_history_response_invalid');
      return { header, page };
    };
    setIsHydrating(true);
    notify({ owner: scope.owner, sessionId, epoch, status: 'loading' });
    subRef.current?.close(); subRef.current = null; closeAllWorkflowSubs();
    inFlightRunIdRef.current = null; inFlightAssistantIdRef.current = null;
    conversationRef.current = null; conversationTurnsRef.current = new Map(); conversationCursorRef.current = 0;
    setIsSending(false); setError(null);
    try {
      const { header, page } = await read(sessionId);
      check();
      // Unique identity proves the loaded state actually committed; default[] cannot.
      const messages = [...parsePersistedMessages(page.messages)];
      const next: ChatSession = {
        id: sessionId, title: header.title, messages, createdAt: header.createdAt,
        ...(page.conversationRunId ? { conversationRunId: page.conversationRunId } : {}),
      };
      olderCursorRef.current = page.nextCursor; setHasOlderMessages(page.nextCursor !== null);
      persistedIdsRef.current = new Set(messages.map((message) => message.id));
      backendSessionsRef.current.add(sessionId);
      if (persist) persistSession(next, { writeCurrentCache: useCurrentCache });
      check();
      setSession((state) => !current() ? state : state.id === sessionId && state.activeAgents ? { ...next, activeAgents: state.activeAgents } : next);
      check(); rehydrateWorkflowRunsRef.current(next); check();
      notify({ owner: scope.owner, sessionId, epoch, status: 'ready', header, messages,
        rawHistoryEmpty: page.messages.length === 0 && page.nextCursor === null, conversationRunId: page.conversationRunId });
      check();
      void getSessionFeedback(sessionId, check).then((ratings) => {
        if (!current() || Object.keys(ratings).length === 0) return;
        setSession((state) => !current() || state.id !== sessionId ? state : { ...state, messages: state.messages.map((message) => {
          const feedback = ratings[message.id] === 'up' ? 'positive' : ratings[message.id] === 'down' ? 'negative' : null;
          return feedback && message.feedback !== feedback ? { ...message, feedback } : message;
        }) });
      }).catch(() => { /* Best effort; no admission or state write on failure. */ });
    } catch (error) {
      if (!current()) return;
      if (error instanceof Error && error.message.startsWith('not_found:') && persist && backendKeyed && !detached) {
        const fresh = freshSession();
        try {
          check();
          // Actual201 omits tenantId: matching ACK is not owned header/history proof.
          const ack = await createChatSession({ sessionId: fresh.id, title: fresh.title,
            ...(scope.clientOrgId ? { clientOrgId: scope.clientOrgId } : {}) }, check);
          check();
          if (!isRecord(ack) || ack.sessionId !== fresh.id || ack.messageCount !== 0) throw new Error('chat_session_create_response_invalid');
          const verified = await read(fresh.id);
          check();
          if (verified.header.messageCount !== 0 || verified.header.type !== 'agent'
            || verified.header.boardId || verified.header.ownerSubject
            || verified.header.participants?.some((row) => row.subjectRef.startsWith('agent:') || row.role !== 'owner')
            || verified.page.messages.length !== 0 || verified.page.nextCursor !== null || verified.page.conversationRunId) {
            throw new Error('chat_session_recovery_not_empty');
          }
          backendSessionsRef.current.add(fresh.id); check();
          // Latest committed choice/draft moves only after ACK + verified raw reads.
          onSessionIdChange?.(fresh.id, 'not_found');
          return;
        } catch {
          if (!current()) return;
          // No unconfirmed409/void-helper success, automatic retry or rollback claim.
          notify({ owner: scope.owner, sessionId, epoch, status: 'failed' });
          setError(i18n.t('common:loadFailed')); return;
        }
      }
      notify({ owner: scope.owner, sessionId, epoch, status: 'failed' });
      setError(i18n.t('common:loadFailed'));
    } finally {
      if (current()) setIsHydrating(false);
    }
  }, [ownedOwner, ownedSessionRef, persist, useCurrentCache, backendKeyed, detached, onSessionIdChange, backendSessionsRef, closeAllWorkflowSubs, conversationCursorRef, conversationRef, conversationTurnsRef, inFlightAssistantIdRef, inFlightRunIdRef, loadEpochRef, olderCursorRef, persistedIdsRef, rehydrateWorkflowRunsRef, setError, setHasOlderMessages, setIsHydrating, setIsSending, setSession, subRef, captureLifetime, retireSessionWork, setIsLoadingEarlier]);

  const loadSessionFromBackend = useCallback(async (sessionId: string) => {
    if (ownedOwner) { await loadOwnedSession(sessionId); return; }
    if (!captureLifetime().isCurrent()) return;
    retireSessionWork();
    pageOwner.current.operation++; pageOwner.current.active = null; setIsLoadingEarlier(false);
    const lifetime = captureLifetime();
    olderCursorRef.current = null; setHasOlderMessages(false);
    // GRADE-2 — load-epoch staleness guard: two overlapping loads (a rapid rail
    // switch, or a stray refresh racing a switch) previously let the SLOWER
    // fetch win — its post-await block replaced the session/subscriptions with
    // the OLD conversation while the rail said the new one. Only the newest
    // call may mutate; older resolutions return silently.
    loadEpochRef.current += 1;
    const epoch = loadEpochRef.current;
    // ADR 0327 L1 — a later load or a reset (each bumps the load epoch), an identity
    // change (bumps the owner epoch) or an unmount retires this load: its late page,
    // error and ratings change nothing.
    const ownerAuth = pageOwner.current.auth;
    const owns = (): boolean => pageOwner.current.mounted && pageOwner.current.auth === ownerAuth && epoch === loadEpochRef.current;
    // Cancel anything in flight on the current session before switching.
    subRef.current?.close();
    subRef.current = null;
    closeAllWorkflowSubs(); // switching sessions — stop the old run's self-healing subs
    inFlightRunIdRef.current = null;
    inFlightAssistantIdRef.current = null;
    // Drop the PRIOR session's conversation run + turn accumulator (do NOT close
    // that run — it belongs to the other chat and stays valid). Without this, the
    // next send would reuse the previous conversation's run (appending into the
    // wrong thread) and merge into its stale turn accumulator. THIS session's own
    // conversationRunId is restored from the load response below, so continuing it
    // reuses its suspended run (server-side context preserved) — not a fresh one.
    conversationRef.current = null;
    conversationTurnsRef.current = new Map();
    conversationCursorRef.current = 0;
    setIsSending(false);
    setError(null);
    try {
      // Load only the most-recent page; older messages page in on demand via
      // `loadEarlierMessages` (ADR 0043 Phase 3b). The thread comes back ASC.
      const page = await listChatSessionMessagesPage(sessionId, { limit: MESSAGE_PAGE_SIZE });
      if (!owns() || !lifetime.isCurrent()) return; // GRADE-2 / ADR 0327 L1 + ADR 1149 lifetime
      const messages = parsePersistedMessages(page.messages);
      olderCursorRef.current = page.nextCursor;
      setHasOlderMessages(page.nextCursor !== null);
      const next: ChatSession = {
        id: sessionId,
        // The drawer holds the authoritative title; on reload we use a
        // placeholder until the next persistSession() picks it up.
        title: i18n.t('chat:savedChat'),
        messages,
        createdAt: page.messages[0]?.createdAt ?? new Date().toISOString(),
        // `activeAgents` deliberately omitted HERE — the lineup is now DERIVED
        // from the conversation's server-side `participants` by the caller
        // (`ChatSidebar.selectConversation` → `activeAgents.setLineup`,
        // ADR 0043), so it reconstructs on any device rather than living only in
        // this session record. Leaving it unset means a fresh load starts empty
        // until that derive runs; same-browser reloads of the CURRENT session
        // still restore instantly via `persistSession` → localStorage.
        //
        // Restore the conversation RUN id (ADR 0067 continuity) recorded
        // server-side: continuing this reopened chat reuses its suspended run
        // (server-side agent context preserved) instead of opening a fresh one.
        ...(page.conversationRunId ? { conversationRunId: page.conversationRunId } : {}),
      };
      // Mark every loaded id as already-persisted so subsequent appends
      // dedup correctly. The session itself is known to exist in BE
      // since we just listed its messages.
      persistedIdsRef.current = new Set(messages.map((m) => m.id));
      backendSessionsRef.current.add(sessionId);
      if (persist) persistSession(next, { writeCurrentCache: useCurrentCache });
      // STRATEGIST-1 / ADR 0140 G3: catalog scoping or a later deliberate
      // agent choice can land while this SAME session's history is loading.
      // Preserve that current choice, not a ref captured before the await.
      // A different conversation still starts without the prior agent lineup.
      setSession((current) => current.id === sessionId && current.activeAgents
        ? { ...next, activeAgents: current.activeAgents }
        : next);
      // Re-attach to any non-terminal workflow_run in the reopened thread so its
      // cards + HITL gate come back live (rebuilt from the log + resumed SSE),
      // not frozen at the persisted snapshot. Via the ref — the real callback is
      // declared below this one.
      rehydrateWorkflowRunsRef.current(next);
      if (!lifetime.isCurrent()) return;
      // Re-display the caller's 👍/👎 on the restored thread (ADR 0102 Phase 3) —
      // feedback lives server-side keyed by the now-unified message id, but the FE
      // never loaded it on open, so it vanished on reopen. Best-effort + guarded
      // against a fast session-switch landing stale ratings on the wrong thread.
      void getSessionFeedback(sessionId).then((ratings) => {
        if (!owns() || !lifetime.isCurrent()) return;
        if (Object.keys(ratings).length === 0) return;
        setSession((s) => (s.id !== sessionId ? s : {
          ...s,
          messages: s.messages.map((m) => {
            const fb = ratings[m.id] === 'up' ? 'positive' : ratings[m.id] === 'down' ? 'negative' : null;
            return fb && m.feedback !== fb ? { ...m, feedback: fb } : m;
          }),
        }));
      }).catch(() => { /* best-effort */ });
    } catch (err) {
      // The error belongs to the initiating load, just like its success response.
      if (!owns() || !lifetime.isCurrent()) return;
      const message = err instanceof Error ? err.message : String(err);
      // A stale session id — the conversation is scoped to a tenant the caller no
      // longer matches (an expired/rotated anon session, a workspace switch, or an
      // identity change). The data is NOT lost, just invisible here. The client
      // prefixes the backend error code, so a missing/invisible session reads as
      // `not_found: chat_session "…" not found.`. Recover by opening a fresh chat
      // (and, in a backend-keyed tab, re-keying it) instead of dead-ending the user
      // on a raw error they can do nothing about.
      if (message.startsWith('not_found:')) {
        backendSessionsRef.current.delete(sessionId);
        persistedIdsRef.current = new Set();
        olderCursorRef.current = null;
        setHasOlderMessages(false);
        const fresh = freshSession();
        if (persist) persistSession(fresh, { writeCurrentCache: useCurrentCache });
        setSession(fresh);
        setError(null);
        if (backendKeyed) {
          // A backend-keyed tab re-keys to the fresh id (otherwise a reload/deep-link
          // reopens the dead conversation). CRITICAL: eagerly create that fresh session
          // server-side first — exactly as reset() does. Re-keying remounts the tab
          // (key={sessionId}), which re-fires this one-shot mount-load against the new
          // id; if that id has no backend row it 404s again and re-keys again — an
          // unbounded remount→404→re-key loop (the "hundreds of 404s"). Creating it up
          // front means the remount's load resolves 200 and the loop terminates.
          if (persist && !detached) void ensureSessionInBackend(fresh.id, fresh.title); // ADR 1040 D1, as in reset()
          onSessionIdChange?.(fresh.id, 'not_found');
        }
        return;
      }
      setError(message);
    } finally {
      // ADR 0327 L3 — when the NEWEST load settles, a retired mount-time hydration no
      // longer gates `send`: the current view is loaded, so a turn may proceed even if
      // the original (superseded) mount read never returns.
      if (epoch === loadEpochRef.current) { mountLoadRef.current = null; setIsHydrating(false); }
    }
  }, [ensureSessionInBackend, persist, useCurrentCache, backendKeyed, detached, onSessionIdChange, mountLoadRef, setIsHydrating, backendSessionsRef, closeAllWorkflowSubs, conversationCursorRef, conversationRef, conversationTurnsRef, inFlightAssistantIdRef, inFlightRunIdRef, loadEpochRef, olderCursorRef, persistedIdsRef, rehydrateWorkflowRunsRef, setError, setHasOlderMessages, setIsSending, setSession, subRef, setIsLoadingEarlier, ownedOwner, loadOwnedSession, captureLifetime, retireSessionWork]);

  // Owned mount hydration follows owner/session lifetime, not an observer
  // callback's identity. A callback refresh must not cancel/retry a create.
  const committedOwnedLoad = useRef<((id: string) => Promise<void>) | null>(null);
  useLayoutEffect(() => { committedOwnedLoad.current = loadOwnedSession; }, [loadOwnedSession]);
  useEffect(() => {
    if (!ownedOwner || !backendKeyedSessionId || didMountLoadRef.current) return;
    const lease = ownedSessionRef.current, load = committedOwnedLoad.current;
    if (!load || !lease.alive || lease.owner !== ownedOwner || !lease.scope?.isCurrent()) return;
    didMountLoadRef.current = true;
    const pending = load(backendKeyedSessionId);
    const epoch = loadEpochRef.current;
    mountLoadRef.current = pending;
    const finish = (): void => {
      const live = ownedSessionRef.current;
      if (mountLoadRef.current !== pending || !live.alive || live.owner !== ownedOwner || loadEpochRef.current !== epoch) return;
      mountLoadRef.current = null; setIsHydrating(false);
    };
    void pending.then(finish, finish);
    return () => { loadEpochRef.current += 1; didMountLoadRef.current = false; };
  }, [ownedOwner, backendKeyedSessionId, didMountLoadRef, ownedSessionRef, loadEpochRef, mountLoadRef, setIsHydrating]);

  // Ordinary singleton/embed/backend-keyed callers keep their existing one-shot.
  useEffect(() => {
    if (ownedOwner || !backendKeyedSessionId || didMountLoadRef.current) return;
    didMountLoadRef.current = true;
    const pending = loadSessionFromBackend(backendKeyedSessionId);
    const lifetime = captureLifetime();
    mountLoadRef.current = pending;
    void pending.finally(() => {
      if (!lifetime.isCurrent() || mountLoadRef.current !== pending) return;
      mountLoadRef.current = null; setIsHydrating(false);
    });
  }, [ownedOwner, backendKeyedSessionId, loadSessionFromBackend, didMountLoadRef, mountLoadRef, setIsHydrating, captureLifetime]);

  /** Page the next-older batch of messages into the loaded thread and PREPEND
   *  them (ADR 0043 Phase 3b). No-op when nothing older remains or a page is
   *  already in flight. New ids are merged into the persisted-id set so a later
   *  append still dedups; ids already present are skipped (idempotent). */
  const loadEarlierMessages = useCallback(async () => {
    const lifetime = captureLifetime();
    if (!lifetime.isCurrent()) return;
    const cursor = olderCursorRef.current;
    if (cursor === null || isLoadingEarlier) return;
    const active = pageOwner.current.active;
    if (active && active.operation === pageOwner.current.operation && active.load === loadEpochRef.current && active.sessionId === sessionRef.current.id) return;
    const owner = { sessionId: sessionRef.current.id, load: loadEpochRef.current, epoch: pageOwner.current.epoch, operation: ++pageOwner.current.operation };
    const owns = () => pageOwner.current.mounted && pageOwner.current.epoch === owner.epoch && pageOwner.current.operation === owner.operation && loadEpochRef.current === owner.load && sessionRef.current.id === owner.sessionId;
    if (!owns()) return;
    pageOwner.current.active = owner;
    setIsLoadingEarlier(current => owns() ? true : current);
    try {
      const page = await listChatSessionMessagesPage(owner.sessionId, { limit: MESSAGE_PAGE_SIZE, before: cursor });
      if (!owns() || !lifetime.isCurrent()) return;
      const older = parsePersistedMessages(page.messages.filter(row => row.sessionId === owner.sessionId));
      if (!owns() || !lifetime.isCurrent()) return;
      olderCursorRef.current = page.nextCursor;
      setHasOlderMessages(current => owns() ? page.nextCursor !== null : current);
      for (const message of older) persistedIdsRef.current.add(message.id);
      if (older.length > 0) setSession(current => {
        if (!owns() || current.id !== owner.sessionId) return current;
        const have = new Set(current.messages.map(message => message.id));
        const fresh = older.filter(message => !have.has(message.id));
        const next = fresh.length > 0 ? [...fresh, ...current.messages] : current.messages;
        const reconciled = reconcileFailedRead(next, older, owner.sessionId);
        return fresh.length > 0 || reconciled !== next ? { ...current, messages: reconciled } : current;
      });
    } catch (err) {
      if (!owns() || !lifetime.isCurrent()) return;
      const message = err instanceof Error ? err.message : String(err);
      setError(current => owns() ? message : current);
    } finally {
      if (owns()) {
        setIsLoadingEarlier(current => owns() ? false : current);
        pageOwner.current.active = null;
      }
    }
  }, [isLoadingEarlier, olderCursorRef, persistedIdsRef, sessionRef, setError, setHasOlderMessages, setIsLoadingEarlier, setSession, captureLifetime, loadEpochRef]);

  const setFeedback = useCallback((messageId: string, feedback: 'positive' | 'negative' | null) => {
    // Optimistic local update for instant UX...
    setSession((s) => chatSessionReducer(s, { type: 'setFeedback', id: messageId, feedback }));
    // ...then persist server-side (ADR 0071) so feedback survives reload + feeds
    // quality metrics — no longer only in local ChatMessage.feedback. Best-effort:
    // a failure (e.g. the session isn't persisted yet) keeps the optimistic state.
    const rating = feedback === 'positive' ? 'up' : feedback === 'negative' ? 'down' : 'neutral';
    void setMessageFeedback(messageId, sessionRef.current.id, rating).catch(() => { /* best-effort */ });
  }, [sessionRef, setSession]);

  return { ensureSessionInBackend, persistFailedAttempt, persistMessage, persistOrUpdateMessage, reset, loadSessionFromBackend, loadEarlierMessages, setFeedback };
}
