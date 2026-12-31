import { onAuthChange } from '../../../client/config.js';
import { boundedFailureWait, failureEvidence, mergeFailedPresentations, retryFailedPresentation, failedPresentation, type FailureEvidence, type FailedSaveOutcome } from '../../lib/failedConversationAttempt.js';
/**
 * Turn transport for the chat session (ADR 0327 P2 — the ADR's
 * `useTurnTransport`). Owns the RFC 0005 conversation exchange lifecycle:
 * the wire-turn merge/rebuild, the durable turn mirror, `send` (via the
 * long-lived conversation run + the ADR 0079 delta stream / async settle),
 * `cancel`, `emitSystem`, and `regenerate`.
 */

import { useCallback, useEffect, useRef } from 'react';
import { errorModelsCalledOf, errorReasonOf } from '../../../client/classifyHttpError.js';
import i18n from '../../../i18n/index.js';
import { featureWorkflowName } from '../../../features/featureExtensions.js';
import { formatNumber } from '../../../i18n/format.js';
import { toast } from '../../../ui/toast.js';
import { cancelRun, pollEvents } from '../../../client/runsClient.js';
import { subscribeToRun, type Subscription } from '../../../client/streamsClient.js';
import { setConversationRun } from '../../../client/chatSessionsClient.js';
import type { BYOKActiveConfig } from '../../../byok/lib/useBYOKConfig.js';
import { chatSessionReducer } from '../../lib/chatSessionReducer.js';
import { applyAutoTitle } from '../../lib/applyAutoTitle.js';
import { followAutoTitle } from '../../lib/followAutoTitle.js';
import { useFeatureAccess } from '../../../featureToggles/FeatureAccessContext.js';
import { backendNodeCount } from '../../lib/workflowMentions.js';
import { openConversationSession, sendConversationTurn, fetchTurns, readRunEvents, turnsToBubbles, seedRunState, streamDeltaFromEvent, exchangeSettleSignal, exchangeErrorPayload, toolActivityFromEvent, titledFromEvent, recallUsedFromEvent, contextDegradedFromEvent, contextBudgetedFromEvent, modelServedFromEvent, providerWaitFromEvent, type ServedModelReport, CONVERSATION_GATE_NODE_ID, type ConversationBubble, type ConversationLifetime, type ClarificationState } from '../../conversationTransport.js';
import type { ConversationTurn } from '../../conversationClient.js';
import { WopError, type RunEventDoc } from '@openwop/openwop';
import type { ChatMessage, ContentPart, SendOptions } from '../../types.js';
import { messageText } from '../../types.js';
import type { ChatSessionCore } from './core.js';
import { ASYNC_SETTLE_TIMEOUT_MS, STREAM_FALLBACK_POLL_MS, applyToolActivity, conversationMessageId } from './lib.js';

export function useTurnTransport(
  core: ChatSessionCore,
  deps: {
    persistMessage: (sessionId: string, title: string, msg: ChatMessage) => Promise<void>;
    ensureSessionInBackend: (sessionId: string, title: string) => Promise<void>;
    persistFailedAttempt: (input: { sessionId: string; messageId: string; text: string; evidence: FailureEvidence; signal: AbortSignal; isCurrent: () => boolean }) => Promise<FailedSaveOutcome>;
  },
) {
  const {
    persist, session, setSession, isSending, setIsSending, setThinkingAgentIdState,
    setError, sessionRef, subRef, inFlightRunIdRef, inFlightAssistantIdRef,
    conversationRef, conversationTurnsRef, conversationCursorRef, mountLoadRef, loadEpochRef,
    animation, rehydrateWorkflowRunsRef, captureLifetime,
  } = core;
  const { reset: resetAnimation } = animation;
  const { persistMessage, ensureSessionInBackend, persistFailedAttempt } = deps;
  const failureOwner = useRef({ mounted: true, epoch: 0 });
  const sendOperation = useRef(0);
  const activeConversationSend = useRef<{ operation: number; sessionId: string; load: number; thinkingId?: string; close?: () => void } | null>(null);
  const failedSaveControllers = useRef(new Set<AbortController>());
  const continuity = useRef<{ sessionId: string; runId: string; result: Promise<boolean> } | null>(null);
  // ADR 1238 D5 — Stop for an in-flight CHAT turn: ends this client's wait for
  // the reply. Set by the send that owns the wait, cleared in its finally.
  const stopConversationWait = useRef<{ operation: number; stop: () => void } | null>(null);
  useEffect(() => {
    const ownerRef = failureOwner;
    const abortFailureSaves = () => { for (const controller of failedSaveControllers.current) controller.abort(); failedSaveControllers.current.clear(); };
    ownerRef.current.mounted = true;
    const unbind = onAuthChange(() => {
      ownerRef.current.epoch++;
      abortFailureSaves();
      const active = activeConversationSend.current;
      if (!active || sendOperation.current !== active.operation) return;
      active.close?.(); // This subscription belongs to this operation, never a newer run.
      const ownsView = () => sendOperation.current === active.operation && sessionRef.current.id === active.sessionId && loadEpochRef.current === active.load && !inFlightRunIdRef.current;
      if (inFlightAssistantIdRef.current === active.thinkingId) { resetAnimation(); inFlightAssistantIdRef.current = null; }
      setSession(current => !ownsView() || current.id !== active.sessionId ? current : ({ ...current, messages: current.messages.filter(m => m.id !== active.thinkingId) }));
      setIsSending(current => ownsView() ? false : current);
    });
    return () => {
      ownerRef.current.mounted = false; ownerRef.current.epoch++; abortFailureSaves();
      const active = activeConversationSend.current;
      active?.close?.();
      if (active && inFlightAssistantIdRef.current === active.thinkingId) { resetAnimation(); inFlightAssistantIdRef.current = null; }
      unbind();
    };
  // The animation handle is a fresh object; reset itself is stable.
  }, [resetAnimation, inFlightAssistantIdRef, inFlightRunIdRef, loadEpochRef, sessionRef, setIsSending, setSession]);
  // ADR 1019 D4 — the auto-title follow. Only when the person's `chat-autotitle`
  // toggle is on (the server would not title otherwise); one follow per chat; the
  // in-exchange SSE event and the follow both land through `applyAutoTitle` once.
  const autotitleOn = useFeatureAccess('chat-autotitle').enabled;
  const autotitleOnRef = useRef(autotitleOn);
  autotitleOnRef.current = autotitleOn;
  const titledSessionsRef = useRef<Set<string>>(new Set());
  const titleFollowsRef = useRef<Map<string, () => void>>(new Map());
  useEffect(() => () => {
    for (const cancel of titleFollowsRef.current.values()) cancel();
    titleFollowsRef.current.clear();
  }, []);
  const applyTitleOnce = useCallback((title: string, sessionId: string): void => {
    if (titledSessionsRef.current.has(sessionId)) return;
    titledSessionsRef.current.add(sessionId);
    titleFollowsRef.current.get(sessionId)?.();
    titleFollowsRef.current.delete(sessionId);
    applyAutoTitle(title, setSession, sessionId, sessionRef.current.id === sessionId); // + SR announcement (ATU-1) + rail/tab refresh
  }, [setSession, sessionRef]);

  // Fold tailed turns into the accumulator and rebuild the message list from the
  // wire (the source of truth). Keyed by messageId so a re-fetch is idempotent;
  // sorted by turnIndex so order is wire-authoritative, not arrival order.
  // Pure display rebuild — folds the exchange delta into the accumulator, rebuilds
  // the message list from the wire (source of truth), and RETURNS the messages new
  // to THIS merge so the caller can persist them (the durable write is a separate
  // concern — see `persistTurns`). Each turn's display id is the canonical
  // `conversationMessageId` (sanitized once, here) so the SAME id is used live, in
  // the durable store, and on a later reopen — no per-path id duality.
  // ADV-UX-5 / WF-BOA-8 — ids of user turns the ORCHESTRATOR authored. The merge
  // rebuilds every message from the wire, so an optimistic flag would be erased;
  // recording the id here and re-stamping on every rebuild is what makes the
  // marker survive the merge, the persist (it rides the message's content JSON —
  // no backend change), and a later reopen.
  const orchestratedIdsRef = useRef<Set<string>>(new Set());
  // ISS-021 — the last async `message-error` this hook already surfaced, per run.
  // An errored exchange does not advance the turn cursor (its user turn must stay
  // readable), so without this floor the NEXT exchange's subscribe-from-cursor
  // replayed that same error as its own settle signal: asking a second agent after
  // the first one failed showed the first agent's failure again.
  const consumedErrorRef = useRef<{ runId: string; seq: number } | null>(null);
  // The tool-call cards a turn collected while it streamed (ADR 1017 side fix). They
  // land on the optimistic "thinking" bubble, which the merge below REPLACES with the
  // wire turn, so without this every settled reply lost every tool card it had shown. Same re-stamp-by-id shape
  // as the refs below; bounded the same way.
  const toolEventsRef = useRef<Map<string, NonNullable<ChatMessage['agentEvents']>>>(new Map());
  // RCL-UX-1 — ids of assistant turns that drew on twin borrowed recall (the
  // `recall_used` run event). Same shape and rationale as `orchestratedIdsRef`:
  // the merge rebuilds every message from the wire, so the stamp must be
  // re-applied on every rebuild; the persisted meta carries it across reopens.
  const twinRecalledIdsRef = useRef<Set<string>>(new Set());
  // RCL-UX-2 / RCL-7 — degradation ledgers per assistant-turn id, so the
  // reduced-context notice survives every wire rebuild (same rationale).
  const degradedIdsRef = useRef<Map<string, string[]>>(new Map());
  // ADR 1003 D5 — same re-stamp bookkeeping as `degradedIdsRef`.
  const budgetedIdsRef = useRef<Map<string, number>>(new Map());
  // The provider-reported model per assistant turn; same re-stamp bookkeeping.
  const servedModelRef = useRef<Map<string, ServedModelReport>>(new Map());
  // ADR 1001 D7 — the chat question cards (by canonical message id) and the
  // asks already answered (by wire ask id), folded from the run log on every
  // fetch so the card is re-stamped on each rebuild and survives a reopen.
  const clarifyAsksRef = useRef<Map<string, { askId: string; data: unknown }>>(new Map());
  const clarifyAnsweredRef = useRef<Set<string>>(new Set());
  const clarifySkippedRef = useRef<Set<string>>(new Set());
  // ADR 1156 — held-call cards by canonical message id, and their outcomes by
  // `askId\u0000toolName` (same re-stamp-on-rebuild shape as the asks above).
  const heldCallsRef = useRef<Map<string, Array<{ askId: string; toolName: string; requestedAt: string }>>>(new Map());
  const heldOutcomesRef = useRef<Map<string, { outcome: 'ran' | 'refused' | 'superseded'; reason?: string }>>(new Map());
  const absorbClarification = (state: ClarificationState | undefined): void => {
    if (!state) return;
    for (const h of state.held ?? []) {
      const id = conversationMessageId(h.askId);
      const list = (heldCallsRef.current.get(id) ?? []).filter((x) => x.toolName !== h.toolName);
      boundIdSet(heldCallsRef.current);
      heldCallsRef.current.set(id, [...list, h]);
    }
    for (const st of state.settled ?? []) {
      boundIdSet(heldOutcomesRef.current);
      heldOutcomesRef.current.set(`${st.askId}\u0000${st.toolName}`, { outcome: st.outcome, ...(st.reason ? { reason: st.reason } : {}) });
    }
    for (const a of state.asks) clarifyAsksRef.current.set(conversationMessageId(a.askId), a);
    for (const id of state.answered) clarifyAnsweredRef.current.add(id);
    for (const id of state.skippedTurns) clarifySkippedRef.current.add(conversationMessageId(id));
  };
  const boundIdSet = (set: Set<string> | Map<string, unknown>): void => {
    if (set.size < 1000) return;
    const iter = set.keys();
    for (let i = 0; i < 200; i += 1) {
      const oldest = iter.next();
      if (oldest.done) break;
      set.delete(oldest.value);
    }
  };

  const mergeConversationTurns = useCallback((incoming: readonly ConversationTurn[], orchestrated = false, recallUsed = false, degradedBlocks: string[] | null = null, contextOmittedTurns: number | null = null, servedModel: ServedModelReport | null = null, owns: () => boolean = () => true): ChatMessage[] => {
    if (!owns()) return [];
    // The ids new to THIS merge (the exchange delta), in the canonical scheme.
    const incomingIds = new Set(
      incoming.map((t) => t?.messageId).filter((id): id is string => typeof id === 'string').map(conversationMessageId),
    );
    for (const t of incoming) {
      if (t && typeof t.messageId === 'string') conversationTurnsRef.current.set(t.messageId, t);
    }
    const sorted = [...conversationTurnsRef.current.values()].sort((a, b) => a.turnIndex - b.turnIndex);
    // Keep tool cards across this rebuild (ADR 1017 side fix). (1) A reply already on screen
    // keeps the cards it has, including ones restored from the durable store on reopen
    // (the store keeps the whole message). (2) The in-flight bubble's cards go to THIS
    // exchange's reply: the agent turn right after its newest user turn. Not "the last
    // agent turn": a run the tool ignited is an agent turn too, and sorts after it.
    for (const m of sessionRef.current.messages) {
      if (m.role === 'assistant' && m.agentEvents && m.agentEvents.toolCalls.length > 0 && !toolEventsRef.current.has(m.id)) {
        boundIdSet(toolEventsRef.current);
        toolEventsRef.current.set(m.id, m.agentEvents);
      }
    }
    const inFlightId = inFlightAssistantIdRef.current;
    const inFlight = inFlightId ? sessionRef.current.messages.find((m) => m.id === inFlightId) : undefined;
    if (inFlight?.agentEvents && inFlight.agentEvents.toolCalls.length > 0) {
      const asked = incoming.filter((t) => t?.role === 'user').reduce((max, t) => Math.max(max, t.turnIndex), -1);
      const reply = incoming.find((t) => t?.role === 'agent' && t.turnIndex === asked + 1 && typeof t.messageId === 'string');
      if (reply) {
        boundIdSet(toolEventsRef.current);
        toolEventsRef.current.set(conversationMessageId(reply.messageId), inFlight.agentEvents);
      }
    }
    // Resolve each turn's raw agentId (wire `agent.agentId`/`from`) to its lineup
    // row so the bubble can attribute by name + @handle, not a raw id "blob".
    const lineup = sessionRef.current.activeAgents?.lineup ?? [];
    // ADR 1017 D2 — the conversation run the turns' wire ids belong to (the turnRef).
    const conversationRunId = conversationRef.current?.runId;
    const mapped: ChatMessage[] = turnsToBubbles(sorted).map((b: ConversationBubble) => {
      const rawId = b.agentPersona; // turnsToBubbles set this to agent.agentId ?? from
      const row = rawId ? lineup.find((a) => a.agentId === rawId) : undefined;
      const base = {
        // Canonical id: the wire turn id (`${runId}:gate:0:N:role`) sanitized to the
        // store's pattern — identical live, persisted, and on reopen (no id-flip).
        id: conversationMessageId(b.id), content: b.content, createdAt: new Date().toISOString(),
        ...(b.replyMs !== undefined ? { replyMs: b.replyMs } : {}),
        ...(rawId ? { agentId: rawId } : {}),
        ...(row?.persona ? { agentPersona: row.persona } : {}),
        ...(row?.slug ? { agentSlug: row.slug } : {}),
      };
      // A run an agent tool ignited this turn. Seeded as `running` with only the
      // runId known — `rehydrateWorkflowRuns` then reconciles the authoritative
      // node/terminal state from the run's event log and attaches the live
      // stream, so a run that FAILS (e.g. the Factory's fail-closed refusal of
      // demo research sources) surfaces its error here instead of the agent's
      // narration being the user's only, and possibly false, signal.
      if (b.role === 'workflow_run' && b.runRef) {
        // The dispatching tool names the workflow (host/turnRunDispatch.ts); fall
        // back to its id, then to a translated generic label. Never blank — the
        // bubble header and the rail render this string directly.
        // A translation for this workflow id, when the catalog has one (empty ⇒ fall
        // back to the backend's English display default).
        const localized = b.runRef.workflowId
          ? (i18n.t(`chat:workflowNames.${b.runRef.workflowId}`, { defaultValue: '' })
            || featureWorkflowName(b.runRef.workflowId, i18n.language)) // ADR 1031 P2
          : '';
        const seeded = seedRunState(b.runRef, i18n.t('chat:workflowRunGeneric'), new Date().toISOString(), localized);
        // A run an agent tool ignited: the ownership index knows the step count
        // when the workflow is one the caller owns; otherwise it stays unknown (0).
        const workflowRun = { ...seeded, totalNodes: (b.runRef.workflowId ? backendNodeCount(b.runRef.workflowId) : undefined) ?? seeded.totalNodes };
        return { ...base, role: 'workflow_run' as const, content: workflowRun.workflowName, workflowRun };
      }
      const role = b.role as 'user' | 'assistant';
      // RCL-UX-1/-2 — re-stamp the recall + degradation markers on every
      // rebuild (wire turns carry no meta; the durable message row persists
      // them for reopens).
      const meta: NonNullable<ChatMessage['meta']> = {};
      if (role === 'assistant' && twinRecalledIdsRef.current.has(base.id)) meta.twinRecalled = true;
      const dg = role === 'assistant' ? degradedIdsRef.current.get(base.id) : undefined;
      if (dg) meta.degradedBlocks = dg;
      const omitted = role === 'assistant' ? budgetedIdsRef.current.get(base.id) : undefined;
      if (omitted) meta.contextOmittedTurns = omitted;
      const servedBy = role === 'assistant' ? servedModelRef.current.get(base.id) : undefined;
      if (servedBy) meta.servedModel = servedBy;
      // ADR 0665 D4 — carried on the WIRE TURN itself (not an id set like the two
      // above), so it needs no re-stamp bookkeeping and survives a reopen for free.
      if (role === 'assistant' && b.noContribution) meta.noContribution = true;
      const ask = role === 'assistant' ? clarifyAsksRef.current.get(base.id) : undefined;
      if (ask) meta.clarificationAsk = { ...ask, ...(clarifyAnsweredRef.current.has(ask.askId) ? { answered: true } : {}) };
      if (role === 'user' && clarifySkippedRef.current.has(base.id)) meta.clarificationSkipped = true;
      const held = role === 'assistant' ? heldCallsRef.current.get(base.id) : undefined;
      if (held) meta.heldCalls = held.map((h) => ({ ...h, ...heldOutcomesRef.current.get(`${h.askId}\u0000${h.toolName}`) }));
      const toolEvents = role === 'assistant' ? toolEventsRef.current.get(base.id) : undefined;
      return {
        ...base, role,
        // ADR 1017 D2 — where this reply lives on the wire, for its artifact cards.
        ...(role === 'assistant' && conversationRunId ? { turnRef: { conversationRunId, turnMessageId: b.id } } : {}),
        ...(role === 'user' && orchestratedIdsRef.current.has(base.id) ? { orchestrated: true as const } : {}),
        ...(Object.keys(meta).length > 0 ? { meta } : {}),
        ...(toolEvents ? { agentEvents: toolEvents } : {}),
      };
    });
    if (orchestrated) {
      // The newest INCOMING user turn is this send's hand-off prompt.
      const mine = mapped.filter((m) => m.role === 'user' && incomingIds.has(m.id)).pop();
      if (mine) {
        // M6 rider — BOUNDED. This set is never cleared on `/clear` or a session
        // switch (it is local to this hook; the sibling `conversationTurnsRef` is
        // owned by `core.ts` and cleared from `useSessionPersistence`), so it grew
        // for the life of the mount. It cannot MIS-attribute across sessions —
        // every id embeds the run id (`${runId}:gate:0:N:role`) — so the residual
        // was memory, not correctness. Sets keep insertion order, so the oldest
        // ids go first; a long-lived tab now costs a bounded slice instead of an
        // unbounded one. Dropping an old id only loses the re-stamp on a REBUILD
        // of a turn that far back, and the durable message row still carries it.
        if (orchestratedIdsRef.current.size >= 1000) {
          const iter = orchestratedIdsRef.current.values();
          for (let i = 0; i < 200; i += 1) {
            const oldest = iter.next();
            if (oldest.done) break;
            orchestratedIdsRef.current.delete(oldest.value);
          }
        }
        orchestratedIdsRef.current.add(mine.id);
        mine.orchestrated = true;
      }
    }
    if (recallUsed || degradedBlocks || contextOmittedTurns || servedModel) {
      // The newest INCOMING assistant turn is the reply this exchange's
      // recall_used / context_degraded events describe (one exchange, one
      // assistant turn).
      const mine = mapped.filter((m) => m.role === 'assistant' && incomingIds.has(m.id)).pop();
      if (mine) {
        if (recallUsed) {
          boundIdSet(twinRecalledIdsRef.current);
          twinRecalledIdsRef.current.add(mine.id);
          mine.meta = { ...(mine.meta ?? {}), twinRecalled: true };
        }
        if (degradedBlocks) {
          boundIdSet(degradedIdsRef.current);
          degradedIdsRef.current.set(mine.id, degradedBlocks);
          mine.meta = { ...(mine.meta ?? {}), degradedBlocks };
        }
        if (contextOmittedTurns) {
          boundIdSet(budgetedIdsRef.current);
          budgetedIdsRef.current.set(mine.id, contextOmittedTurns);
          mine.meta = { ...(mine.meta ?? {}), contextOmittedTurns };
        }
        if (servedModel) {
          boundIdSet(servedModelRef.current);
          servedModelRef.current.set(mine.id, servedModel);
          mine.meta = { ...(mine.meta ?? {}), servedModel };
        }
      }
    }
    const mergedSessionId = sessionRef.current.id;
    setSession(s => !owns() || s.id !== mergedSessionId ? s : ({ ...s, messages: mergeFailedPresentations(mapped, s.messages, sorted.map(t => ({ messageId: conversationMessageId(t.messageId), turnIndex: t.turnIndex })), conversationRunId, s.id) }));
    // Attach the live stream to any run bubble this merge introduced. Without
    // this the bubble renders once and then FREEZES at "running" — it would
    // never show completion, failure, or an approval gate, which is the same
    // "the chat says it's fine, reality disagrees" failure the seam removes.
    // `rehydrateWorkflowRuns` is idempotent (it skips already-subscribed runs),
    // so re-running it on every merge is safe.
    if (mapped.some((m) => m.role === 'workflow_run')) {
      rehydrateWorkflowRunsRef.current({ ...sessionRef.current, messages: mapped });
    }
    return mapped.filter((m) => incomingIds.has(m.id) && (m.role === 'user' || m.role === 'assistant'));
  }, [conversationTurnsRef, sessionRef, setSession, rehydrateWorkflowRunsRef, inFlightAssistantIdRef, conversationRef]);

  // Mirror newly-arrived conversation turns into the durable chat-message store so
  // reopening a past chat from the rail (loadSessionFromBackend reads that store)
  // isn't blank. Best-effort, like the @mention workflow_run path; ephemeral
  // (persist:false) chats no-op inside persistMessage; the canonical-id dedup
  // (persistedIdsRef) keeps a re-merge / reload from re-POSTing a stored id (the
  // backend 409s on duplicates). SEQUENTIAL (await each before the next): the store
  // stamps `created_at` server-side and orders by it, so two CONCURRENT appends
  // could land the agent turn before its user turn (a reopened thread would show
  // the reply above the prompt). `msgs` is turnIndex-sorted, so awaiting in order
  // keeps the timestamps monotonic. persistMessage never rejects.
  const persistTurns = useCallback((msgs: readonly ChatMessage[], owns: () => boolean = () => true): void => {
    const lifetime = captureLifetime();
    if (!lifetime.isCurrent()) return;
    if (msgs.length === 0) return;
    const sid = sessionRef.current.id;
    const stitle = sessionRef.current.title;
    void (async () => {
      for (const m of msgs) { if (!owns() || !lifetime.isCurrent()) return; await persistMessage(sid, stitle, m); }
    })();
  }, [persistMessage, sessionRef, captureLifetime]);

  const sendViaConversation = useCallback(async (text: string, config: BYOKActiveConfig, opts?: SendOptions): Promise<void> => {
    // ADR 1149 lifetime (session lease) AND ADR 0327 operation/epoch ownership.
    const lifetime = captureLifetime(), current = lifetime.isCurrent;
    if (!current()) return;
    const initiating = { sessionId: sessionRef.current.id, epoch: failureOwner.current.epoch, load: loadEpochRef.current, operation: sendOperation.current };
    const isCurrent = (runId?: string) => current() && failureOwner.current.mounted && sendOperation.current === initiating.operation && failureOwner.current.epoch === initiating.epoch && loadEpochRef.current === initiating.load && sessionRef.current.id === initiating.sessionId && (!runId || conversationRef.current?.runId === runId);
    const ownedSetSession: typeof setSession = update => setSession(current => {
      if (!isCurrent() || current.id !== initiating.sessionId) return current;
      return typeof update === 'function' ? update(current) : update;
    });
    const failedEvent: { value: FailureEvidence | null } = { value: null };
    let attemptedRunId: string | undefined;
    // Multimodal turn: attachments ride the exchange as ContentPart[] (turn content
    // is opaque on the RFC 0005 wire; the backend passes real parts to dispatch).
    // Text-only stays a plain string. An attachment-only send (voice clip, image,
    // no typed text) is a VALID turn — it previously 422'd because the attachments
    // were silently dropped here and the turn went out with empty content.
    const turnContent: string | ContentPart[] = opts?.attachments?.length
      ? [...(text.trim().length > 0 ? [{ type: 'text' as const, text }] : []), ...opts.attachments]
      : text;
    const optimistic: ChatMessage = {
      id: crypto.randomUUID(), role: 'user', content: turnContent, createdAt: new Date().toISOString(),
      ...(opts?.orchestrated ? { orchestrated: true } : {}),
    };
    // The conversation `exchange` is synchronous and can run for tens of seconds
    // (a reasoning advisor), so show an optimistic "thinking" bubble attributed
    // to the addressed agent — otherwise the feed freezes with no who/what. It's
    // replaced by the real turn on success (mergeConversationTurns rebuilds from
    // the wire) and removed in the catch on failure.
    const thinkingId = crypto.randomUUID();
    const active = activeConversationSend.current;
    if (active?.operation === initiating.operation) active.thinkingId = thinkingId;
    const thinkingRow = opts?.activeAgentId ? sessionRef.current.activeAgents?.lineup.find((a) => a.agentId === opts.activeAgentId) : undefined;
    const thinking: ChatMessage = {
      id: thinkingId, role: 'assistant', content: '', isStreaming: true, createdAt: new Date().toISOString(),
      ...(opts?.activeAgentId ? { agentId: opts.activeAgentId } : {}),
      ...(thinkingRow?.persona ? { agentPersona: thinkingRow.persona } : {}),
      ...(thinkingRow?.slug ? { agentSlug: thinkingRow.slug } : {}),
    };
    // ADR 1019 D4 — the chat this turn belongs to, and whether it is the chat's first
    // turn (the only one the server titles).
    const titleSessionId = sessionRef.current.id;
    const firstOfChat = sessionRef.current.messages.length === 0;
    ownedSetSession((s) => ({ ...s, title: s.messages.length === 0 ? text.slice(0, 60) : s.title, messages: [...s.messages, optimistic, thinking] }));
    // Stable idempotency key for THIS send: a double-submit / retry reuses it so
    // the backend returns the existing turns instead of duplicating them (ADR 0067).
    const exchangeKey = crypto.randomUUID();
    // ADR 0079 §Phase 2 — tail the run SSE so the reply's `output.chunk`
    // deltas type into the optimistic bubble live, then reconcile to the wire turn.
    let streamSub: Subscription | null = null;
    // ADR 0079 §Phase 3 — fallback timer for the async settle-wait (cleared in finally).
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    // The SSE→poll fallback's timer (cleared in finally; `stopped` ends the loop).
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let disposed = false;
    let cancelWait: (() => void) | undefined;
    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      stopped = true;
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      if (pollTimer !== undefined) clearTimeout(pollTimer);
      try { streamSub?.close(); } finally { cancelWait?.(); }
    };
    const disown = lifetime.own(dispose);
    try {
      if (!current()) return;
      // ADR 0079 §Phase 3 — when the backend runs the exchange async, the POST
      // acks BEFORE the reply is emitted (so it rides the SSE past the ~60s CDN
      // ceiling). Resolve `settled` when the agent's authoritative turn — or a
      // terminal error — lands on the stream; the post-ack branch awaits it.
      let resolveSettle: ((s: 'agent' | 'error' | 'cancelled') => void) | null = null;
      const settled = new Promise<'agent' | 'error' | 'cancelled'>((res) => { resolveSettle = (v) => { stopped = true; res(v); }; });
      cancelWait = () => { resolveSettle?.('error'); };
      // ADR 1238 D5 — Stop pressed during this turn (before the send, or before
      // or after the ack). Set first, so Stop also works while an old chat is being read.
      const stopRequested = { value: false };
      stopConversationWait.current = {
        operation: initiating.operation,
        stop: () => { stopRequested.value = true; resolveSettle?.('cancelled'); },
      };
      const showStopped = (stoppedRunId?: string): void => ownedSetSession((s) => ({
        ...s,
        messages: s.messages.map((m) => m.id === thinkingId ? {
          ...m, isStreaming: false,
          meta: { ...(m.meta ?? {}), error: { code: 'cancelled', message: i18n.t('chat:stoppedByUser') }, ...(stoppedRunId ? { runId: stoppedRunId } : {}) },
        } : m),
      }));
      // Reuse this session's open conversation run across reloads (the suspended
      // run survives restarts) so the agent keeps server-side context. Only open
      // a NEW one when neither the in-memory ref nor the persisted id exists —
      // opening with the SAME provider/model/credential the per-turn chat uses.
      if (!conversationRef.current) {
        const persistedRunId = sessionRef.current.conversationRunId;
        if (persistedRunId) {
          // Reload recovery: seed the turn accumulator + cursor from the run's
          // events so the first exchange tails forward (and dedups) instead of
          // rescanning. Silent (no setSession) — the persisted local thread stays
          // visible until the exchange rebuilds it from the wire.
          // A failed read fails the send, before anything is posted: with the cursor
          // short of the log's end an older failure would answer the new message. The
          // run is adopted only after the read, so trying again reads again.
          if (conversationCursorRef.current === 0 && conversationTurnsRef.current.size === 0) {
            const reading: ConversationLifetime = { isCurrent: () => current() && !stopRequested.value, own: (cleanup) => lifetime.own(cleanup) };
            const hydrated = await Promise.race([fetchTurns(persistedRunId, 0, reading), settled.then(() => null)]);
            if (!isCurrent()) return;
            if (!hydrated) { showStopped(); return; }
            absorbClarification(hydrated.clarification);
            conversationCursorRef.current = hydrated.lastSeq;
            for (const t of hydrated.turns) {
              if (t && typeof t.messageId === 'string') conversationTurnsRef.current.set(t.messageId, t);
            }
          }
          conversationRef.current = { runId: persistedRunId, nodeId: CONVERSATION_GATE_NODE_ID };
        } else {
          const opened = await openConversationSession({ provider: config.provider, model: config.model, credentialRef: config.credentialRef, chatSessionId: sessionRef.current.id, ...(opts?.webSearch ? { webSearch: true } : {}), ...(opts?.activeAgentId ? { agentScope: opts.activeAgentId } : {}) }, lifetime);
          if (!isCurrent()) return;
          conversationRef.current = opened;
          const openedRunId = opened.runId;
          conversationTurnsRef.current = new Map();
          conversationCursorRef.current = 0;
          ownedSetSession((s) => ({ ...s, conversationRunId: openedRunId }));
          // Persist the run id server-side (ADR 0067 continuity) so reopening the
          // chat on another device / after the local blob is gone reuses THIS
          // suspended run instead of orphaning it. Ensure the session row exists
          // first (the PUT 404s on an unknown session); both calls are idempotent.
          // Best-effort + persisted-mode only (ephemeral chats keep no BE record).
          if (persist) {
            const sid = sessionRef.current.id;
            const stitle = sessionRef.current.title;
            const result = (async () => {
              if (!isCurrent(openedRunId)) return false;
              await ensureSessionInBackend(sid, stitle);
              if (!isCurrent(openedRunId)) return false;
              try { await setConversationRun(sid, openedRunId, () => { if (!isCurrent(openedRunId)) throw new Error('chat_session_work_retired'); }); return true; }
              catch (e) { console.warn('[chat] failed to persist conversationRunId (reopen continuity degraded)', e); return false; }
            })();
            continuity.current = { sessionId: sid, runId: openedRunId, result };
          }
        }
      }
      if (!isCurrent()) return;
      if (stopRequested.value) { showStopped(); return; } // stopped before anything was sent
      const { runId, nodeId } = conversationRef.current;
      if (!current()) return;
      attemptedRunId = runId;
      // Stream this exchange's deltas into the optimistic thinking bubble. The
      // animation batcher flushes into `inFlightAssistantIdRef`; point it at the
      // placeholder. Guard on `sequence > startSeq` because the run SSE replays
      // from seq 0 on connect — without it, a prior exchange's deltas would
      // re-type into this bubble. Best-effort: the exchange below reconciles the
      // authoritative turn regardless, so a missed/closed stream just means no
      // live tokens, never a wrong reply.
      inFlightAssistantIdRef.current = thinkingId;
      const startSeq = conversationCursorRef.current;
      // Holder (not a bare `let`) so control-flow analysis re-widens it after the
      // `await` below — a bare let assigned only inside the closure narrows to `null`.
      const asyncErr: { value: ReturnType<typeof exchangeErrorPayload> | null } = { value: null };
      // ISS-021 — an error at or below the floor was already shown for an earlier exchange.
      const errorFloor = consumedErrorRef.current?.runId === runId ? consumedErrorRef.current.seq : -1;
      const takeError = (ev: { type?: string; sequence?: number; payload?: unknown }): boolean => {
        if (typeof ev.sequence !== 'number' || ev.sequence <= errorFloor) return false;
        failedEvent.value = failureEvidence(ev, runId, nodeId, startSeq);
        asyncErr.value = exchangeErrorPayload(ev);
        consumedErrorRef.current = { runId, seq: ev.sequence };
        return true;
      };
      // RCL-UX-1 — holder (same narrowing rationale as `asyncErr`): flipped by
      // the event stream, read after the awaits below to stamp the reply.
      const recallUsed = { value: false };
      // RCL-UX-2 / RCL-7 — the turn's degradation ledger, stamped onto the
      // settled reply so the acting user finally sees what the model was told.
      const degraded = { value: null as string[] | null };
      // ADR 1003 D5 — the window's omitted-turn count for this exchange.
      const budgeted = { value: null as number | null };
      const servedModel = { value: null as ServedModelReport | null };
      // The poll fallback for a stream that can no longer deliver the settle signal
      // (it errored, or it ended on its idle/absolute timer). Idempotent.
      const startPollFallback = (): void => {
        if (stopped || pollTimer !== undefined) return;
        let cursor = startSeq;
        const tick = async () => {
          if (stopped) return;
          try {
            const page = await pollEvents(runId, cursor);
            for (const ev of page.events) {
              if (typeof ev.sequence === 'number' && ev.sequence > cursor) cursor = ev.sequence;
              const signal = exchangeSettleSignal(ev, startSeq);
              if (signal === 'error') { if (takeError(ev)) resolveSettle?.('error'); }
              else if (signal === 'agent') resolveSettle?.('agent');
            }
          } catch { /* transient — the next tick retries; the settle timeout still bounds the wait */ }
          if (!stopped) pollTimer = setTimeout(() => { void tick(); }, STREAM_FALLBACK_POLL_MS);
        };
        pollTimer = setTimeout(() => { void tick(); }, 0);
      };
      streamSub = subscribeToRun(runId, {
        modes: ['updates'],
        onEvent: (ev) => {
          if (stopped || !isCurrent(runId)) return;
          const delta = streamDeltaFromEvent(ev, startSeq);
          if (delta !== null) { animation.push(delta); return; }
          // RCL-UX-1 — this exchange drew on the caller's shared memories.
          if (recallUsedFromEvent(ev, startSeq)) { recallUsed.value = true; return; }
          const degradedBlocks = contextDegradedFromEvent(ev, startSeq);
          if (degradedBlocks) { degraded.value = degradedBlocks; return; }
          const omittedTurns = contextBudgetedFromEvent(ev, startSeq);
          if (omittedTurns) { budgeted.value = omittedTurns; return; }
          const servedReport = modelServedFromEvent(ev, startSeq);
          if (servedReport) { servedModel.value = servedReport; return; }
          // Issue 7729 — say it on the in-flight bubble, which the settled reply replaces.
          const waitMs = providerWaitFromEvent(ev, startSeq);
          if (waitMs !== null) {
            const providerWaitUntil = Date.now() + waitMs;
            ownedSetSession((s) => ({ ...s, messages: s.messages.map((m) => (m.id === thinkingId ? { ...m, meta: { ...m.meta, providerWaitUntil } } : m)) }));
            return;
          }
          // ADR 0089 Phase 2 — render the agent's live tool progress into the
          // in-flight bubble's existing `agentEvents.toolCalls` cards.
          const activity = toolActivityFromEvent(ev, startSeq);
          if (activity) { applyToolActivity(thinkingId, activity, ownedSetSession); return; }
          // ADR 0151 — the auto-titler named this conversation; swap the substring
          // placeholder live. A manual rename ('user' provenance) is never emitted,
          // so this only ever replaces a default/auto title.
          const autoTitle = titledFromEvent(ev, startSeq);
          if (autoTitle) { applyTitleOnce(autoTitle, titleSessionId); return; }
          const signal = exchangeSettleSignal(ev, startSeq);
          if (signal === 'error') { if (takeError(ev)) resolveSettle?.('error'); }
          else if (signal === 'agent') resolveSettle?.('agent');
        },
        // The stream can fail outright — a 429 from the per-tenant SSE cap
        // (`host/sseChannel.ts`), a dropped proxy. Live tokens are best-effort,
        // but the SETTLE signal is not: without it an async exchange waited the
        // full ASYNC_SETTLE_TIMEOUT_MS on "Thinking…" though the reply had landed
        // (MEASURED prod 2026-10-09: every stream 429'd and the bubble hung).
        // So poll the run's events and read them with the same settle rule.
        onError: () => { startPollFallback(); },
        // ISS-066 (casavoga #887) — the stream also ENDS without an error: its idle
        // timer (30 s, reset only by a yielded event; the 15 s heartbeat is an SSE
        // comment and yields nothing) aborts it and the reader returns. A turn whose
        // next event is > 30 s away — a provider that took ~54 s to answer 503 — then
        // lost its settle signal: the typed error landed on the log and "Thinking…"
        // ran the full 180 s into "The reply timed out". Same fallback.
        onTimeout: () => { startPollFallback(); },
      });
      if (!current()) { streamSub.close(); return; }
      if (active?.operation === initiating.operation) { active.close = dispose; } // one idempotent shutdown (ADR 1149 dispose) for A1's auth/unmount paths
      // Tail from the cursor: fetch only events past what we've folded, then merge.
      const { turns, lastSeq, notice, clarification } = await sendConversationTurn(
        runId, nodeId,
        { content: turnContent, exchangeKey, ...(opts?.activeAgentId ? { to: opts.activeAgentId } : {}), ...(opts?.webSearch !== undefined ? { webSearch: opts.webSearch } : {}), ...(opts?.model ? { model: opts.model } : {}), ...(opts?.provider ? { provider: opts.provider } : {}), ...(opts?.permissionMode ? { permissionMode: opts.permissionMode } : {}), ...(opts?.clarificationAnswer ? { clarificationAnswer: opts.clarificationAnswer } : {}) },
        conversationCursorRef.current,
        lifetime,
      );
      if (!isCurrent(runId)) return;
      absorbClarification(clarification);
      // The answer is in flight: hide its card at once (the wire confirms it).
      if (opts?.clarificationAnswer) clarifyAnsweredRef.current.add(opts.clarificationAnswer.askId);
      // ADR 0178 — the turn SUCCEEDED but the org is approaching its BYOK daily
      // spend cap. Surface a non-blocking, dismissible warning toast (never block
      // the turn); auto-coalesced so a run of near-cap turns shows one toast.
      if (notice?.code === 'byok_budget_warning') {
        toast.warning(i18n.t('chat:byokBudgetWarning', {
          usedPct: Math.round(notice.usedPct),
          cap: formatNumber(notice.cap),
        }));
      }
      // XCH-GRP-3 — the mentioned agent declared a DEEP investigation, but this
      // room spent its deep-run budget for the window, so the turn degraded to a
      // normal reply. The answer still arrived; say why there's no run bubble
      // (a silent degrade would read as "the investigation just didn't happen").
      if (notice?.code === 'deep_run_budget_exceeded') {
        toast.info(i18n.t('chat:deepRunBudgetExceeded', { limit: notice.limit }));
      }
      // A "synchronous" exchange is one whose authoritative AGENT turn is already
      // on the wire — detect THAT, not `lastSeq > cursor`. Under the async path
      // (ADR 0079 §Phase 3 / the ADR 0089 tool loop) the POST acks BEFORE the
      // reply, but transient `output.chunk` deltas have already bumped the
      // sequence; the old `lastSeq > cursor` heuristic mis-read those chunks as a
      // completed turn, advanced the cursor past them, and merged an EMPTY turn
      // set — silently dropping that reply. Across a board cadence (one exchange
      // per advisor) several replies (and the opening question) vanished this way.
      const hasNewAgentTurn = turns.some(
        (t) => t.role === 'agent' && !conversationTurnsRef.current.has(t.messageId),
      );
      if (hasNewAgentTurn) {
        // Synchronous exchange (default) — the user+agent turns are already on
        // the wire; reconcile immediately.
        animation.flush();
        conversationCursorRef.current = lastSeq;
        persistTurns(mergeConversationTurns(turns, opts?.orchestrated === true, recallUsed.value, degraded.value, budgeted.value, servedModel.value, () => isCurrent(runId)), () => isCurrent(runId));
      } else {
        // Async ack — the reply lands later on the SSE. Wait for the settle
        // signal (or a generous timeout matching the backend dispatch budget)
        // BEFORE refetching + merging, so the optimistic user/thinking bubbles
        // aren't erased by a merge over a still-empty wire. NOTE: the cursor is
        // deliberately NOT advanced here — the refetch below must restart from the
        // SAME cursor so it re-reads past the transient chunk events and captures
        // the authoritative `conversation.exchanged` turns.
        let outcome = stopRequested.value ? 'cancelled' as const : await Promise.race([
          settled,
          new Promise<'timeout'>((res) => { settleTimer = setTimeout(() => res('timeout'), ASYNC_SETTLE_TIMEOUT_MS); }),
        ]);
        if (!isCurrent(runId)) return;
        animation.flush();
        if (outcome === 'timeout') {
          // ADR 1238 D4 — no terminal event reached this client in time. Read the
          // turn's events once, to the end, before giving up: a typed failure the stream never
          // delivered (the server deadline writes one) is the better answer. When a later
          // page fails, the pages already read are still looked through.
          const events: RunEventDoc[] = [];
          try { await readRunEvents(runId, startSeq, lifetime, events); } catch { /* look at what was read */ }
          if (!isCurrent(runId)) return;
          for (const ev of events) {
            if (exchangeSettleSignal(ev, startSeq) === 'error' && takeError(ev)) { outcome = 'error'; break; }
          }
        }
        if (outcome === 'cancelled') {
          // ADR 1238 D5 — Stop ends this client's wait. The server turn is bounded
          // by its own deadline; nothing on the wire can abort it (see the ADR).
          showStopped(runId);
          return;
        }
        if (outcome === 'error') {
          // No POST 4xx to catch — rethrow the terminal event so the shared
          // catch below renders the classified error bubble (preserving the code
          // and, ADR 1238, the reason the card keys on).
          const reason = asyncErr.value?.reason;
          const called = asyncErr.value?.modelsCalled;
          throw Object.assign(new Error(asyncErr.value?.message ?? i18n.t('chat:replyFailed')), { code: asyncErr.value?.code, ...(reason || called ? { details: { ...(reason ? { reason } : {}), ...(called ? { modelsCalled: called } : {}) } } : {}) });
        }
        const tail = await fetchTurns(runId, conversationCursorRef.current, lifetime);
        if (!isCurrent(runId)) return;
        absorbClarification(tail.clarification);
        // A newer sequence may contain only tool/chunk progress, or a replay
        // of a reply already folded. Neither makes this exchange canonical.
        // Keep its submitted user/progress via the existing error path instead
        // of rebuilding the thread from prior turns and silently erasing it.
        const hasFreshReply = tail.turns.some(
          (turn) => turn.role === 'agent' && !conversationTurnsRef.current.has(turn.messageId),
        );
        if (tail.lastSeq <= conversationCursorRef.current || !hasFreshReply) {
          // ADR 1238 D4 — typed, so the card offers Retry instead of "went wrong".
          throw Object.assign(new Error(i18n.t('chat:replyTimedOut')), { code: 'reply_timed_out' });
        }
        conversationCursorRef.current = tail.lastSeq;
        persistTurns(mergeConversationTurns(tail.turns, opts?.orchestrated === true, recallUsed.value, degraded.value, budgeted.value, servedModel.value, () => isCurrent(runId)), () => isCurrent(runId));
      }
      // ADR 1019 D4 — the server names a chat AFTER its first exchange is durable, so
      // the title usually arrives after this exchange's stream has closed. Follow the
      // header until it settles (bounded; persisted chats only — an ephemeral chat
      // has no server row).
      if (firstOfChat && persist && autotitleOnRef.current
          && !titledSessionsRef.current.has(titleSessionId) && !titleFollowsRef.current.has(titleSessionId)) {
        const cancelTitle = followAutoTitle(titleSessionId, (t) => { if (current()) applyTitleOnce(t, titleSessionId); });
        titleFollowsRef.current.set(titleSessionId, cancelTitle);
        lifetime.own(cancelTitle);
      }
    } catch (err) {
      if (!isCurrent(attemptedRunId)) return;
      const message = err instanceof Error ? err.message : String(err);
      // Preserve the wire error CODE so the ErrorCard classifier fires the right
      // card + CTA (e.g. credential_unavailable → "Open BYOK settings"). Without
      // this, every exchange error collapsed to a generic "Something went wrong".
      // Prefer the wire envelope code; fall back to the `.code` an async terminal
      // (`openwop-app.ai.message-error`) rethrow carries (no WopError envelope in that path).
      const code = err instanceof WopError
        ? err.envelope?.error
        : (err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : undefined);
      setError(current => isCurrent() ? message : current);
      // Self-heal ONLY when the run itself is dead (closed/cancelled/gone) so the
      // NEXT send opens fresh. Gate on the actual wire CODE — not a message regex:
      // a credential_unavailable message literally contains "expired", which the
      // old regex misread as a dead run and needlessly tore down the conversation.
      // `interrupt_not_found` joins them: the gate this conversation would resume
      // is not there, so the bound run cannot take another turn either way.
      const DEAD_RUN_CODES = new Set(['interrupt_already_resolved', 'interrupt_gone', 'interrupt_not_found', 'run_not_found']);
      // ADR 1001 R12 — the codeless fallback (older servers) never reads a 409 as
      // dead: a 409 is a refusal against a live run (e.g. an in-flight duplicate).
      const status = err instanceof WopError ? err.status : undefined;
      const isDeadRun = code ? DEAD_RUN_CODES.has(code) : status !== 409 && /resolved|gone|not.?found/i.test(message);
      if (isDeadRun) {
        conversationRef.current = null;
        conversationTurnsRef.current = new Map();
        conversationCursorRef.current = 0;
        ownedSetSession((s) => ({ ...s, conversationRunId: undefined }));
      }
      // Mirror the per-turn path's error UX: keep the user's message and append
      // an assistant error bubble (ErrorCard classifies the code, e.g. a BYOK
      // prompt), rather than leaving a dangling user turn with no reply.
      const reason = errorReasonOf(err);
      const modelsCalled = errorModelsCalledOf(err);
      const errBubble: ChatMessage = {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: '',
        createdAt: new Date().toISOString(),
        // The envelope's machine-readable cause (e.g. the free tier's daily
        // allowance), so the card can say what happened instead of "went wrong".
        meta: { kind: 'failed-attempt-unsaved', failedAttemptDraft: { pairId: optimistic.id, part: 'error', ...(attemptedRunId ? { runId: attemptedRunId } : {}), ...(failedEvent.value ? { turnIndex: failedEvent.value.reference.turnIndex, sequence: failedEvent.value.reference.sequence, ...(persist && !opts?.attachments?.length && typeof turnContent === 'string' ? { sessionId: initiating.sessionId, evidence: failedEvent.value } : {}) } : {}) }, error: { code: code ?? 'conversation_exchange_failed', message, ...(reason ? { reason } : {}), ...(modelsCalled ? { modelsCalled } : {}) } },
      };
      // Drop the optimistic "thinking" bubble (the reply never landed) and append
      // the error bubble, keeping the user's message.
      ownedSetSession((s) => {
        const progress = s.messages.find(m => m.id === thinkingId)?.agentEvents;
        return { ...s, messages: [...s.messages.filter(m => m.id !== thinkingId).map(m => m.id === optimistic.id ? { ...m, meta: { ...m.meta, kind: 'failed-attempt-unsaved', failedAttemptDraft: { ...errBubble.meta?.failedAttemptDraft, pairId: optimistic.id, part: 'prompt' as const } } } : m), { ...errBubble, ...(progress ? { agentEvents: progress } : {}) }] };
      });
      // Only confirmed durable async failures are eligible. No timeout/no-event inference.
      const evidence = failedEvent.value;
      if (persist && evidence && attemptedRunId && !opts?.attachments?.length && typeof turnContent === 'string') {
        const saveController = new AbortController();
        failedSaveControllers.current.add(saveController);
        try {
          const bound = continuity.current;
          const ready = !bound || bound.sessionId !== initiating.sessionId || bound.runId !== attemptedRunId ? true : await boundedFailureWait(bound.result, saveController.signal);
          if (ready && isCurrent(attemptedRunId)) {
            const outcome = await persistFailedAttempt({ sessionId: initiating.sessionId, messageId: optimistic.id, text: turnContent, evidence, signal: saveController.signal, isCurrent: () => isCurrent(attemptedRunId) });
            if (outcome.kind === 'saved' && isCurrent(attemptedRunId)) {
              ownedSetSession(current => {
                if (current.id !== initiating.sessionId || !isCurrent(attemptedRunId)) return current;
                if (current.messages.some(m => (m.id === optimistic.id || m.id === outcome.message.id) && m.meta?.deletedAt)) return current;
                const messages = current.messages.filter(m => m.id !== optimistic.id && m.id !== thinkingId && m.id !== errBubble.id && m.id !== outcome.message.id);
                // The saved row's card is rebuilt from fixed copy. Keep naming what was
                // called while the person is looking at the failure.
                const savedError = outcome.message.meta?.error;
                const shown = modelsCalled && savedError
                  ? { ...outcome.message, meta: { ...outcome.message.meta, error: { ...savedError, modelsCalled } } }
                  : outcome.message;
                return { ...current, messages: [...messages, shown] };
              });
            }
          }
        } finally { saveController.abort(); failedSaveControllers.current.delete(saveController); }
      }
    } finally {
      // Always tear down the delta stream + release the animation target.
      if (stopConversationWait.current?.operation === initiating.operation) stopConversationWait.current = null;
      dispose(); disown();
      if (current() && inFlightAssistantIdRef.current === thinkingId && sendOperation.current === initiating.operation) inFlightAssistantIdRef.current = null;
    }
    // `animation` is the token batcher from useApplyAnimation; its push/flush are
    // stable useCallbacks and the object is only used synchronously during a send,
    // so it's intentionally not a dependency (adding the fresh-each-render object
    // would recreate this handler every render for no behavioral gain).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mergeConversationTurns, persistTurns, persist, ensureSessionInBackend, persistFailedAttempt, applyTitleOnce, captureLifetime]);

  const send = useCallback(async (text: string, config: BYOKActiveConfig, opts?: SendOptions) => {
    const lifetime = captureLifetime();
    if (!lifetime.isCurrent()) return;
    // Backend-keyed tab (ADR 0140): if a turn is fired before the one-shot mount-load
    // has hydrated the thread, wait for it. Otherwise this send would open a fresh
    // conversation run that `loadSessionFromBackend` then resets (it nulls
    // `conversationRef`), stranding the turn against the wrong run.
    const intent = { sessionId: sessionRef.current.id, load: loadEpochRef.current, epoch: failureOwner.current.epoch, operation: sendOperation.current };
    const ownsIntent = () => failureOwner.current.mounted && failureOwner.current.epoch === intent.epoch && loadEpochRef.current === intent.load && sessionRef.current.id === intent.sessionId && sendOperation.current === intent.operation;
    if (!ownsIntent()) return;
    const hydration = mountLoadRef.current;
    if (hydration) await hydration;
    if (!ownsIntent() || !lifetime.isCurrent()) return;
    const owner = { operation: ++sendOperation.current, sessionId: intent.sessionId, load: intent.load };
    activeConversationSend.current = owner;
    resetAnimation(); // No previous operation's buffered tail may acquire this new target.
    setIsSending(true);
    setThinkingAgentIdState(opts?.activeAgentId ?? null);
    setError(null);

    // The RFC 0005 conversation primitive is the SOLE chat transport. The
    // per-turn `openwop-app.chat.turn` fallback was retired in ADR 0067 Phase 6
    // (parity + telemetry clean); the backend workflow is kept ONLY so historical
    // per-turn runs still replay/fork (the wire contract), not for new sends.
    try { await sendViaConversation(text, config, opts); }
    finally {
      const ownsBusy = () => lifetime.isCurrent() && failureOwner.current.mounted && sendOperation.current === owner.operation && sessionRef.current.id === owner.sessionId && loadEpochRef.current === owner.load && !inFlightRunIdRef.current;
      setIsSending(current => ownsBusy() ? false : current);
      if (activeConversationSend.current?.operation === owner.operation) activeConversationSend.current = null;
    }
  }, [sendViaConversation, mountLoadRef, setError, setIsSending, setThinkingAgentIdState, resetAnimation, sessionRef, loadEpochRef, inFlightRunIdRef, captureLifetime]);

  const cancel = useCallback(async () => {
    const lifetime = captureLifetime();
    if (!lifetime.isCurrent()) return;
    // NOTE: `inFlightRunIdRef` is populated only by the @mention workflow-run path
    // (`runWorkflowMention`); `sendViaConversation` does not set it (cancelling the
    // long-lived conversation run would tear down the whole thread, not the one
    // in-flight exchange). ADR 1238 D5 — for a chat turn, Stop ends the client's
    // wait instead (the send renders the stopped bubble); the server turn stays
    // bounded by its own deadline.
    const runId = inFlightRunIdRef.current;
    if (!runId) { stopConversationWait.current?.stop(); return; }
    // Close the SSE subscription immediately so further deltas don't
    // arrive after the user clicked Stop. Flush any buffered animation
    // tail first so it lands in the bubble. The BE's cancelRun call
    // races in parallel — whichever finishes first wins.
    animation.flush();
    subRef.current?.close();
    subRef.current = null;
    try {
      await cancelRun(runId, 'cancelled by user from chat');
    } catch (err) {
      if (!lifetime.isCurrent()) return;
      // Cancel failed (run already terminal, network blip, etc.) —
      // still surface a friendly cancellation in the bubble.
      setError(err instanceof Error ? err.message : String(err));
    }
    if (!lifetime.isCurrent()) return;
    const assistantId = inFlightAssistantIdRef.current;
    if (assistantId) {
      setSession((s) => ({
        ...s,
        messages: s.messages.map((m) => m.id === assistantId ? {
          ...m,
          isStreaming: false,
          meta: { ...(m.meta ?? {}), error: { code: 'cancelled', message: i18n.t('chat:stoppedByUser') }, runId: runId },
        } : m),
      }));
    }
    inFlightRunIdRef.current = null;
    inFlightAssistantIdRef.current = null;
    setIsSending(false);
    // animation's methods are ref-backed useCallbacks (stable); cancel reads
    // only refs + setIsSending. No reactive deps. (GAP-ANALYSIS code-review)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [captureLifetime]);

  const emitSystem = useCallback((content: string) => {
    const msg: ChatMessage = {
      id: crypto.randomUUID(),
      role: 'system',
      content,
      createdAt: new Date().toISOString(),
    };
    setSession((s) => chatSessionReducer(s, { type: 'appendMessage', message: msg }));
  }, [setSession]);

  // `send` is declared above but referenced in the regenerate closure;
  // keep this useCallback inside the hook so it picks up the latest
  // `session`/`send` bindings on each render.
  //
  // APPEND, don't replace (architect verdict): the RFC 0005 conversation run is an
  // append-only, linear log (turns are immutable; replay re-folds them), and the
  // spec deliberately rejected in-conversation branching for v1.x (RFC 0005 §195).
  // The old slice-and-replace fought that grain — it dropped the assistant bubble
  // LOCALLY while the run event log + the chat-message store kept it, so the turn
  // resurfaced on the next merge (live) and on hydration (reload). "Try again" is
  // therefore a fresh exchange of the same prompt, APPENDED — correct across every
  // persistence/restore/hydration path, no drift, no tombstone, no wire change.
  // (True "compare answers" is the spec's sibling-conversation mechanism — a
  // separate future feature, not this button.)
  const regenerate = useCallback(async (messageId: string, config: BYOKActiveConfig) => {
    if (isSending) return; // a turn is already in flight
    const candidate = session.messages.find(m => m.id === messageId);
    if (candidate?.meta?.deletedAt) return;
    if (candidate && failedPresentation(candidate)) {
      if (retryFailedPresentation(candidate)) await send(messageText(candidate), config);
      return;
    }
    const idx = session.messages.findIndex((m) => m.id === messageId);
    if (idx < 1) return;
    const assistant = session.messages[idx];
    const prior = session.messages[idx - 1];
    if (!assistant || assistant.role !== 'assistant') return;
    if (!prior || prior.role !== 'user') return;
    const priorText = messageText(prior);
    if (!priorText) return;
    await send(priorText, config);
  }, [isSending, session.messages, send]);

  return { send, cancel, emitSystem, regenerate };
}
