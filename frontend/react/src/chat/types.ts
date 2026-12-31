import type { FailedAttemptReference, FailedAttemptHistory, FailureEvidence } from './lib/failedConversationAttempt.js';
/**
 * Chat domain types — extracted from `hooks/useChatSession.ts` so the
 * hook file stays focused on the lifecycle. Imported by MessageBubble,
 * MessageRenderer, MessageFeed, ErrorCard, ChatHeader, etc.
 *
 * Phase 2D preventative split per `plans/openwop-sample-chat-improvements-plan.md`
 * §"Hook decomposition". Keeps `useChatSession.ts` under ~1000 LOC by
 * pulling out ~150 LOC of pure type declarations.
 */

import type { OpenInterrupt } from '../client/interruptsClient.js';

/** A single piece of content within a message. Models that support
 *  multi-modal input (audio, image) accept multiple parts; a pure-text
 *  message has a single text part — equivalent to `content: string`. */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'audio'; mimeType: string; dataBase64: string; durationSeconds?: number }
  // RFC 0055 media.* — host-served `url` preferred; inline `dataBase64`
  // permitted under the host's maxInlineMediaBytes cap. `alt` carries
  // meta.rendering.alt for accessibility (§A7 / §B1).
  | { type: 'image'; mimeType: string; url?: string; dataBase64?: string; alt?: string }
  | { type: 'file'; mimeType: string; url?: string; dataBase64?: string; name?: string };

/** A normalized citation surfaced from a provider's web-search tool result. */
export interface Citation {
  title?: string;
  url: string;
  snippet?: string;
}

/** Open + resolved interrupt history for a workflow run. Captured
 *  by the SSE event handler so the post-resolution decision card can
 *  derive what the human chose without a separate fetch. Both states
 *  live in one record so the FE can render either inline.
 *
 *  Persisted alongside the workflow_run message via localStorage +
 *  the chat_sessions table — survives reload as long as the chat
 *  session does. The BE event log remains the source of truth; this
 *  is a render-time index.
 *
 *  **Storage-footprint note (LOW priority, future compaction):**
 *  every resolved interrupt carries the full `resumeValue` payload
 *  (approval card `comment`, refinement form free-text, etc.). Triple-
 *  AI's one-gate flow is fine; workflows with many HITL gates will
 *  bloat session storage. If a future workflow pattern lights this
 *  up, compaction strategy is: keep the canonical decision shape
 *  (`{decisionLabel, comment, rejected}`) extracted at resolve time
 *  and drop the raw resumeValue once a retention window passes.
 */
export interface InterruptHistoryEntry {
  /** Stable BE-side id; re-renders keep React keys stable. */
  interruptId: string;
  /** Node where the interrupt opened. */
  nodeId: string;
  /** Resume kind per `interrupt-profiles.md` (RFC 0005). Defaults to
   *  `'approval'` when the kind isn't observable (e.g., reload arrives
   *  with the interrupt already resolved and `listOpenInterrupts`
   *  omits resolved rows). */
  kind: 'approval' | 'clarification' | 'refinement' | 'cancellation' | 'external-event' | string;
  /** ISO timestamp of when the interrupt opened. */
  openedAt: string;
  /** ISO timestamp of when the interrupt resolved. Absent while open. */
  resolvedAt?: string;
  /** The user's resume payload. Shape varies by kind; the decision
   *  card renders it defensively via type-guards rather than asserting. */
  resumeValue?: unknown;
}

/** State attached to a `workflow_run` chat message. Tracks the
 *  workflow execution lifecycle for direct `@mention` dispatch
 *  (bypassing the LLM tool-calling path). */
export interface WorkflowRunState {
  slug: string;
  workflowName: string;
  workflowId: string;
  /** Null while POST /v1/runs is in flight, then set. */
  runId: string | null;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  totalNodes: number;
  /** Deduped node ids whose `node.completed` event has been seen. */
  completedNodeIds: string[];
  /** Per-node outputs captured from each `node.completed` event's
   *  `payload.outputs` field. Keyed by nodeId. Lets the bubble surface
   *  the critic summaries / extract results / etc. that the user needs
   *  context for before making an HITL approval decision. Without this
   *  the approval card sits naked ("approve which?") because the
   *  upstream nodes' outputs are discarded. */
  nodeOutputs: Record<string, unknown>;
  /** Deduped node ids whose `node.failed` event has been seen. The
   *  executor may keep running other branches after a failure (error-
   *  routing trigger rules); the bubble surfaces failures via the
   *  terminal `run.failed` event but tracks per-node failures here for
   *  future UI use and progress-bar accuracy. */
  failedNodeIds: string[];
  /** Resolved + currently-open interrupts in the order they appeared.
   *  Feeds the persistent `HitlDecisionCard` rendered inline once the
   *  user has resolved an interrupt — without this, the FE forgets
   *  what the human chose as soon as the open interrupt is cleared. */
  interruptHistory?: InterruptHistoryEntry[];
  /** True when the BE no longer has a run record for `runId` —
   *  account deletion, retention sweep, or a fresh database. The
   *  cards still render from persisted local state, but the
   *  workflow_run bubble surfaces a muted "(run record no longer
   *  available)" footer and the "Open run" / "View" action links
   *  disable themselves to avoid the 404 dead-end.
   *
   *  Set by the hydrate-effect probe in `useChatSession` on session
   *  restore. Persisted alongside the rest of the workflow_run state
   *  so the determination survives subsequent reloads — no re-probing
   *  a known-unavailable run. */
  runUnavailable?: boolean;
  /** ADR 0764 D4 (CHATWF-6) — the live subscription gave up healing (the backend
   *  stayed unreachable past the retry budget). The bubble can no longer claim the
   *  run is "running"; it says updates stopped and links the run. Cleared when a
   *  reload re-attaches. */
  streamLost?: boolean;
  /** ADR 0764 D4 — a cancel request that FAILED. The run's own status is left
   *  alone (it may well still be running); only the failed request is reported. */
  cancelError?: string;
  /** Friendly name of the most recently started node. */
  currentNodeName: string | null;
  /** Node ids that have emitted `node.started` but not yet
   *  `node.completed` / `node.failed` / `node.suspended`. A workflow
   *  can have several nodes running in parallel (fan-out branches in
   *  the screenshot below: Brand-review running alongside the legal-
   *  review interrupt + the compliance branch). `currentNodeName`
   *  only tracks the most-recent start, so it can't drive the per-
   *  step "running" affordance on its own — this set does.
   *
   *  Optional so previously-persisted runs that predate this field
   *  hydrate cleanly; the StepList falls back to a `currentNodeName`
   *  match when `runningNodeIds` is absent. */
  runningNodeIds?: string[];
  /** Map of backend nodeId → friendly name from the builder graph.
   *  Empty for sample workflows where we don't have the SavedWorkflow. */
  nodeNames: Record<string, string>;
  startedAt: string;
  outputs?: Record<string, unknown>;
  /** RFC 0257 (ADR 1027 P3) — set only when the run COMPLETED without reaching
   *  any terminal node: the terminals that were skipped, from `run.completed`.
   *  The completion card then says "no final step ran" instead of a plain
   *  success. Absent when a terminal completed. */
  skippedTerminals?: string[];
  /** `reason` (ADR 0482) carries the machine-readable envelope reason
   *  (e.g. `workflow_budget_exhausted`) so classifiers key on data, not
   *  message text. */
  error?: { code: string; message: string; reason?: string };
}

/** A tool the assistant agent invoked during this turn — built from a
 *  `agent.toolCalled` + matching `agent.toolReturned` pair (RFC 0002 §B).
 *  Rendered as an inline card under the assistant bubble. */
export interface AgentToolCall {
  callId: string;
  toolName: string;
  agentId: string;
  inputs?: unknown;
  outcome?: unknown;
  /** TOCU-6 (ADR 0604) — `message` is OPTIONAL and is NOT set by the host-side
   *  builder. It used to carry one of three hardcoded ENGLISH sentences chosen
   *  in `hooks/chatSession/lib.ts`, which has no `t()` in scope, and
   *  `AgentEventCards` rendered them verbatim on a LIVE path in every locale.
   *  The `code` is the machine fact and the only thing worth storing; the
   *  human sentence is a RENDER concern and is now looked up per-locale at the
   *  card. Kept optional so a future transport that carries a real provider
   *  message can still surface it. */
  error?: { code: string; message?: string };
  startedAt: string;
  /** When set, the toolReturned event has arrived. Card collapses from
   *  "Running…" to a duration badge. */
  finishedAt?: string;
}

/** Control transfer between agents within this turn (RFC 0002 §B,
 *  `agent.handoff`). Rendered as a chevron-separated chip under the
 *  bubble owned by the receiving agent. */
export interface AgentHandoff {
  fromAgentId: string;
  toAgentId: string;
  reason?: string;
  at: string;
}

/** Typed decision the agent produced (RFC 0002 §B, `agent.decided`). */
export interface AgentDecision {
  agentId: string;
  decision: unknown;
  confidence?: number;
  at: string;
}

/** An independent critic's verdict over an actor's result (RFC 0090
 *  `agent.verified`). Content-free by contract — only the verdict, the
 *  target it judged, and optional criteria keys / confidence; never the
 *  result text (the verifier-no-content-leak invariant). */
export interface AgentVerified {
  agentId: string;
  target: string;
  verdict: 'pass' | 'fail' | 'revise';
  criteria?: string[];
  confidence?: number;
  at: string;
}

/** Reasoning trace surfaced from `agent.reasoned` events (RFC 0002).
 *  Rendered above the assistant bubble as a collapsible "Thoughts"
 *  disclosure — Claude.ai / o1 style. The reasoning content is
 *  authoritative once `finishedAt` is set; before that, the disclosure
 *  shows a "Thinking…" pulse. */
export interface ChatMessageThoughts {
  /** Accumulated reasoning text. For Phase 1, set once on
   *  `agent.reasoned`. For Phase 2 streaming, grows incrementally via
   *  `agent.reasoning.delta`. */
  content: string;
  /** Verbosity mode this reasoning was produced under. */
  verbosity?: 'summary' | 'full' | 'off';
  /** AgentRef.agentId of the reasoning agent. */
  agentId?: string;
  /** Wall-clock when the first reasoning chunk arrived. */
  startedAt: string;
  /** Wall-clock when the reasoning block closed. Unset while
   *  in-flight; the disclosure shows a pulsing "Thinking…" state. */
  finishedAt?: string;
  /** Convenience: elapsed time in ms, computed on finalize. */
  durationMs?: number;
}

/** Envelope-reliability + capability-substitution event records, grouped per
 *  assistant turn. Surfaces RFC 0030 / 0031 / 0032 / 0033 events as inline
 *  chips in the assistant bubble. Each row preserves the minimum payload
 *  the corresponding card needs to render; the underlying RunEventDoc is
 *  still available via the live event stream for power users. */
export interface EnvelopeRetryAttempt {
  nodeId: string;
  attempt: number;
  reason: 'schema-violation' | 'truncation' | 'refusal' | string;
  previousError?: string;
  at: string;
}
export interface EnvelopeRetryExhausted {
  nodeId: string;
  totalAttempts: number;
  finalReason: string;
  finalError?: string;
  at: string;
}
export interface EnvelopeRefusal {
  nodeId: string;
  provider: string;
  model: string;
  refusalText?: string;
  safetyCategory?: string;
  at: string;
}
export interface EnvelopeTruncation {
  nodeId: string;
  provider: string;
  model: string;
  stopReason: 'max_tokens' | 'length' | 'stop_sequence' | 'unknown' | string;
  partialPayloadAvailable?: boolean;
  outputTokenCount?: number;
  at: string;
}
export interface EnvelopeNLCoercion {
  nodeId: string;
  originalEnvelopeType: string;
  fallbackCalls?: number;
  at: string;
}
export interface EnvelopeRecovery {
  nodeId: string;
  path: string;
  byteOffset?: number;
  at: string;
}
export interface ModelCapabilitySubstitution {
  nodeId: string;
  originalProvider: string;
  originalModel: string;
  fallbackProvider: string;
  fallbackModel: string;
  missingCapabilities: string[];
  at: string;
}
export interface ModelCapabilityInsufficient {
  nodeId: string;
  provider: string;
  model: string;
  missingCapabilities: string[];
  fallbackAttempted?: boolean;
  at: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'workflow_run';
  /** Message content. `string` is the common case for text-only.
   *  `ContentPart[]` is for multi-modal user turns (audio + text)
   *  or future assistant turns that include non-text artifacts.
   *  For role `workflow_run` this carries a short status summary
   *  ("@slug — running step N of M"); the structured state lives
   *  in `workflowRun` below. */
  content: string | readonly ContentPart[];
  /** Server-stamped author subjectRef (`user:<id>` / `agent:<id>`, ADR
   *  0102/0192) — present on rows loaded from the backend. Multi-party
   *  surfaces (channels/groups) use it for attribution + own-message
   *  alignment; 1:1 surfaces ignore it. */
  authorSubject?: string;
  /** ADR 0195 D3 — the message's public reaction aggregate (multi-party
   *  surfaces only; absent elsewhere). */
  reactions?: ReadonlyArray<{ emoji: string; count: number; mine: boolean }>;
  /** When true, the bubble is receiving streaming deltas. */
  isStreaming?: boolean;
  /** Optional reasoning trace from `agent.reasoned` / Phase 2
   *  streaming deltas. Rendered as a collapsible Thoughts disclosure
   *  above the assistant bubble. */
  thoughts?: ChatMessageThoughts;
  /** Optional agent-event timeline for this turn — tool calls, handoffs,
   *  decisions surfaced from the `agent.*` event family (RFC 0002 §B).
   *  Rendered as a sequence of inline cards below the message content. */
  agentEvents?: {
    toolCalls: AgentToolCall[];
    handoffs: AgentHandoff[];
    decisions: AgentDecision[];
    /** RFC 0090 — independent-critic verdicts (`agent.verified`). */
    verified?: AgentVerified[];
  };
  /** Envelope-reliability + capability-substitution events grouped per turn.
   *  RFC 0030 / 0031 / 0032 / 0033. Rendered by EnvelopeEventsTimeline as
   *  a stack of inline chips between the answer and the agent-events block.
   *  Optional carryReasoning is the RFC 0030 §A reasoning string when the
   *  assistant turn ships one; surfaced as a separate "Why" disclosure. */
  envelopeEvents?: {
    retries: EnvelopeRetryAttempt[];
    retriesExhausted: EnvelopeRetryExhausted[];
    refusals: EnvelopeRefusal[];
    truncations: EnvelopeTruncation[];
    nlCoercions: EnvelopeNLCoercion[];
    recoveries: EnvelopeRecovery[];
    capabilitySubstitutions: ModelCapabilitySubstitution[];
    capabilitiesInsufficient: ModelCapabilityInsufficient[];
  };
  /** RFC 0030 §A envelope.payload.reasoning — a post-hoc explanation the
   *  model ships *with* its structured answer. Distinct from `thoughts`,
   *  which is the thinking-token stream. */
  reasoning?: string;
  /** Open interrupts for this message's run, rendered as inline cards
   *  beneath the bubble. Plural because a workflow with parallel
   *  branches can suspend on several human gates at once (e.g. a
   *  legal + brand + risk review fan-out) — each open interrupt needs
   *  its own card, and resolving one must not strand the others. An
   *  assistant chat turn only ever has zero or one. Deduped by
   *  `interruptId`. */
  activeInterrupts?: OpenInterrupt[];
  /** ADR 1017 D2 — where this assistant turn lives on the wire: the conversation's
   *  backing run and the turn's raw wire message id (before `conversationMessageId`
   *  sanitizes it). The chat asks the server for the artifacts a chat tool saved
   *  during this turn with exactly these two. Set on turns rebuilt from the wire. */
  turnRef?: { conversationRunId: string; turnMessageId: string };
  /** Final-turn metadata for the assistant bubble. */
  meta?: {
    /** Host presentation only; never provider/canonical conversation history. */
    /** In-memory position only, derived from normalized row evidence; grants no retry or event authority. */
    failedAttemptOrder?: { runId: string; turnIndex: number; sequence: number };
    failedAttemptDraft?: { pairId: string; part: 'prompt' | 'error'; runId?: string; turnIndex?: number; sequence?: number; sessionId?: string; evidence?: FailureEvidence };
    failedAttempt?: FailedAttemptReference;
    failedAttemptHistory?: FailedAttemptHistory;
    runId?: string | undefined;
    provider?: string | undefined;
    model?: string | undefined;
    /** System-notice discriminator (backend-stamped). `'voice-degraded'`
     *  upgrades the system banner to the warning treatment + role=alert. */
    kind?: string | undefined;
    inputTokens?: number | undefined;
    outputTokens?: number | undefined;
    /** ADR 0195 D1 — server-stamped when a human edit changed the content. */
    editedAt?: string | undefined;
    /** ADR 0992 D9 — the row came from a conversation import (row meta
     *  `source:'import'`); the bubble labels it and the feed notes the model never saw it. */
    imported?: true | undefined;
    /** ADR 0195 D2 — tombstone markers; the FE detects deletion by
     *  `deletedAt`, never by parsing the content sentinel. */
    deletedAt?: string | undefined;
    deletedBy?: string | undefined;
    /** Error envelope. The required `code` + `message` pair matches
     *  the BE's serialized error shape; the optional `category` /
     *  `action` / `userMessage` fields mirror the BE's
     *  `classifyDispatchError()` output and are populated when the BE
     *  attaches its classifier result to the error envelope or
     *  run-event payload. When absent, `ErrorCard` falls back to
     *  `chat/lib/errorClassify.ts:classifyChatError()`. See the
     *  cross-reference in `errorClassify.ts` for the FE/BE drift
     *  discipline. */
    error?: {
      code: string;
      message: string;
      category?: 'network' | 'auth' | 'rate_limit' | 'quota' | 'timeout' | 'safety' | 'config' | 'unknown';
      action?: 'retry' | 'regenerate' | 'reconfigure' | 'abort' | 'wait' | 'sign_in';
      userMessage?: string;
      retryAfterMs?: number;
      /** The machine-readable envelope reason (ADR 0482), as on the turn error
       *  above; `classifyChatError` reads it (e.g. `managed_unavailable`). */
      reason?: string;
      /** The models this turn really called (`provider/model`), in order. More than one
       *  means it fell back. Absent when none was called, or on the managed tier. */
      modelsCalled?: readonly string[];
    };
    /** Citations from a web-search-enabled turn. */
    citations?: readonly Citation[];
    /** RFC 0055 §B rendering hint — how the producer suggests this turn's
     *  text payload be rendered. Advisory; unknown values fall back to the
     *  default text/markdown rendering. */
    rendering?: {
      display: 'markdown' | 'code' | 'card' | 'image' | 'audio' | 'file';
      mimeType?: string;
      lang?: string;
      alt?: string;
      title?: string;
    };
    /** A7 (ADR 0467 follow-on) — `kind: 'voice-approval-request'` payload: the
     *  held sideband tool call this system notice asks the human to resolve. */
    toolName?: string | undefined;
    callId?: string | undefined;
    fcId?: string | undefined;
    /** Origin marker for turns that didn't come from the text composer.
     *  `voice-realtime` = a spoken turn from an ADR 0141 realtime session
     *  (mirrors the backend sideband's `meta.source`, so a reloaded turn
     *  keeps the same marker). */
    source?: 'voice-realtime';
    /** RCL-UX-1 — this assistant turn drew on the acting caller's own shared
     *  memories (twin borrowed recall; the `openwop-app.conversation.recall-used`
     *  run event). Stamped at merge time and persisted with the message meta,
     *  so a reopened thread keeps the marker. */
    twinRecalled?: boolean;
    /** RCL-UX-2 / RCL-7 — the composition's degradation ledger for the turn
     *  (`openwop-app.conversation.context-degraded` block names). Rendered as
     *  an in-bubble reduced-context notice via `voiceCtxBlockLabels`; stamped
     *  at merge time and persisted with the message meta. */
    degradedBlocks?: string[];
    /** ADR 1003 D5 — how many earlier turns the transcript window left out of
     *  what the model saw for this reply (the
     *  `openwop-app.conversation.context-budgeted` count). Stamped at merge time
     *  like `degradedBlocks`. */
    contextOmittedTurns?: number;
    /** Issue 7729 — while the provider is limiting requests, when (epoch ms) the
     *  server asks again. Set on the in-flight bubble and shown only while it streams. */
    providerWaitUntil?: number;
    /** The model the PROVIDER said served this reply, beside the one asked for (the
     *  `openwop-app.conversation.model-served` event). Stamped at merge time. */
    servedModel?: { requested: string; reported: string };
    /** ADR 0665 D4 — this agent turn carried NO output. Set from the backend's
     *  typed non-contribution turn content, so it survives a reopen the same way
     *  the two markers above do. The bubble renders a muted "did not respond"
     *  line: in a council, a silent advisor read as an agreeing one is the
     *  failure this exists to prevent. */
    noContribution?: true;
    /** ADR 1001 D7 — this agent turn ended with a question card
     *  (`openwop:ask-user`). `askId` is the wire turn id the answer names;
     *  `data` is the host's lifted `ClarificationData`. Set from the run log's
     *  `clarification-requested` event, so it survives a reopen. */
    clarificationAsk?: { askId: string; data: unknown; answered?: boolean };
    /** ADR 1156 — tool calls this agent turn held for approval, each with its card's
     *  outcome once known. Set from the run log's `tool-approval-requested` /
     *  `-settled` events, so it survives a reopen. */
    heldCalls?: Array<{ askId: string; toolName: string; requestedAt: string; outcome?: 'ran' | 'refused' | 'superseded'; reason?: string }>;
    /** ADR 1001 D7 — this user turn skipped an agent's questions; the feed shows
     *  the viewer's localized line instead of the host's English fallback. */
    clarificationSkipped?: boolean;
  };
  /** Structured state for `role: 'workflow_run'` messages. */
  workflowRun?: WorkflowRunState;
  /** ADR 0768 P3 — reply duration in ms, derived from the conversation log's turn
   *  timestamps (see `turnsToBubbles`). The receipt states it only when present. */
  replyMs?: number;
  /** User thumbs-up / thumbs-down feedback recorded via the message-actions
   *  toolbar. Persisted to localStorage with the rest of the session; no
   *  backend wiring yet (signal-only). Absent = no rating given. */
  feedback?: 'positive' | 'negative';
  /** For `role: 'assistant'` — the agent that produced this turn (the
   *  `activeAgentId` routed at send time). Absent ⇒ the default OpenWOP
   *  Assistant. Used to label CROSS-agent turns when composing the provider
   *  history, so a later agent doesn't mistake a prior agent's turn for its own
   *  (or the prior agent's name for the user's). Persisted with the message. */
  agentId?: string;
  /** Persona name of `agentId`, captured at send time so the cross-agent label
   *  (`[Persona]: …`) renders even if the agent is later uninstalled. */
  agentPersona?: string;
  /** The responding agent's @handle (e.g. `andru-carnagie`), captured at send
   *  time. Drives the in-bubble attribution header (avatar + name) so a council
   *  reply isn't an unattributed blob. Humanized for the display name. */
  agentSlug?: string;
  /** ADV-UX-5 / WF-BOA-8 — this `role:'user'` turn was authored by the boardroom
   *  ORCHESTRATOR, not typed by the human. The cadence's hand-off prompts
   *  ("<Persona>, your perspective?", "As chair, synthesize…") go through the
   *  ordinary `send()` path and are DURABLY PERSISTED, so without this flag the
   *  transcript records the user saying words they never said — and RFC 0101's
   *  `speakerId` is explicitly meaningless for `role:'user'`, so nothing else
   *  can carry the attribution. Non-content (the model still sees a normal
   *  trailing user turn); persisted with the message, so **a reopen of this chat
   *  session** sees it (`hooks/chatSession/lib.ts` restores it from the stored
   *  message row).
   *
   *  CORRECTED 2026-08-20 (M6). This used to claim "a reopen, an audit, and a
   *  `:fork` all see it", which the SAME ADR's D4 contradicts. The marker rides
   *  `useTurnTransport.persistTurns` into the chat-session message rows; it never
   *  touches the RFC 0005 `ConversationTurn` (`host/conversation.ts`), which is
   *  what `:fork` replays and what a server-side auditor reads. Only the reopen
   *  half was ever true. Putting it on the durable turn is the recorded residual
   *  beside D4's. */
  orchestrated?: boolean;
  createdAt: string;
}

/** Extract the plain-text portion of a message — used by cost calc,
 *  copy-to-clipboard, and persistence-envelope round-trips. */
export function messageText(m: ChatMessage): string {
  if (typeof m.content === 'string') return m.content;
  return m.content
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map((p) => p.text)
    .join('');
}

export interface ChatSession {
  id: string;
  title: string;
  messages: ChatMessage[];
  createdAt: string;
  /** RFC 0005 conversation transport (flag-gated): the long-lived conversation
   *  run backing this session. Persisted so a reload reuses the SAME run and the
   *  agent keeps its server-side context (the suspended run survives restarts).
   *  Absent on the per-turn path or a fresh session; cleared if the run dies. */
  conversationRunId?: string | undefined;
  /** Active-agents lineup for this chat (RFC 0072 §A inventory ids).
   *  Derived from the conversation's participants on open + the `@`-mention
   *  activation (ADR 0043); rendered inline in the Conversations rail. The
   *  chat dispatcher routes through `activeAgentId`
   *  when set (phase D2); when null, the default OpenWOP Assistant
   *  responds. All active agents see the whole shared chat history
   *  (group-chat model). Optional so legacy persisted sessions
   *  (pre-2026-05-28) hydrate cleanly. */
  activeAgents?: {
    /** Ordered lineup. Stable across renders; oldest activations
     *  first so the panel reads as a chat-membership log. */
    lineup: ReadonlyArray<{
      /** Fully-qualified agent id from RFC 0072 §A inventory. */
      agentId: string;
      /** Persona name + persona-slug captured at activation time so
       *  the panel can render the row even if the agent is later
       *  uninstalled (the agentId would 404 against /v1/agents). */
      persona: string;
      slug: string;
      modelClass: string;
      addedAt: string;
    }>;
    /** Currently-routing agentId. Null = default OpenWOP Assistant.
     *  When set, must reference an entry in `lineup`. */
    currentAgentId: string | null;
  };
}

/** Per-turn options for send(). */
export interface SendOptions {
  /** Audio / image / file attachments. Bundled into the user message as
   *  ContentPart[]; provider dispatchers convert per-provider. */
  attachments?: readonly ContentPart[] | undefined;
  /** Enable provider-native web search for this turn (anthropic / openai
   *  / google all support; gated per-model via providers.json `webSearch`). */
  webSearch?: boolean | undefined;
  /** Per-exchange model switch (ADR 0124) — the in-chat selector overrides the
   *  run's model/provider for THIS turn only. Host-internal (not a wire change);
   *  the backend applies it at highest precedence (override > route stamp > inputs). */
  model?: string | undefined;
  provider?: string | undefined;
  /** Workflow-bound tools the chat node can dispatch via the Anthropic
   *  tools API (anthropic provider only — gated upstream). Each entry
   *  is { workflowId, name, description }; the chat responder node
   *  turns these into Anthropic tool definitions and dispatches the
   *  named workflow on tool_use. */
  tools?: ReadonlyArray<{ workflowId: string; name: string; description: string }> | undefined;
  /** Per-exchange permission mode (ADR 0150) — the composer Safe/Bypass switch. `'bypass'`
   *  lets the agent run consequential tools (code-exec, file-write, egress) WITHOUT an approval
   *  card; `'safe'` (default) gates them. Host-internal (not a wire change). */
  permissionMode?: 'safe' | 'bypass' | undefined;
  /** ADR 1001 D7 — this send answers the agent's question card. The host
   *  builds the turn's content from these answers (the text is only the
   *  optimistic bubble). Host-internal resume field, not a wire change. */
  clarificationAnswer?: { askId: string; answers: unknown } | undefined;
  /** Fully-qualified agent id from RFC 0072 §A inventory when an
   *  agent is the currently-routing voice for this chat. The
   *  chat-responder resolves the agent's `systemPrompt` from the
   *  AgentRegistry and prepends it before the user turn so the LLM
   *  takes on the agent's persona. Undefined means "default
   *  OpenWOP Assistant" — the chat-responder's existing system-prompt
   *  resolution path runs unchanged. */
  activeAgentId?: string | undefined;
  /** Explicit retrieval query for the agent's bound knowledge (ADR 0043 Phase
   *  5B). When set, the chat responder retrieves against THIS text instead of
   *  the latest user turn — the boardroom cadence (Phase 5A) passes the user's
   *  original question so each advisor retrieves against the real topic, not the
   *  "<persona>, your perspective?" hand-off prompt. Absent ⇒ latest user turn. */
  knowledgeQuery?: string | undefined;
  /** ADV-UX-5 / WF-BOA-8 — this send is an ORCHESTRATOR-authored hand-off, not
   *  something the human typed. Marks the resulting user turn `orchestrated`.
   *
   *  ADR 0608 D7 (`CPWF-2`) — CORRECTED 2026-08-24. This used to end "so the
   *  durable transcript stops attributing it to them", which is the claim the
   *  `ChatMessage.orchestrated` doc twenty lines up had ALREADY been corrected for
   *  — the correction was made at one site and not at its twin, so the false
   *  sentence survived where a reader of the OPTION (rather than of the field)
   *  would meet it. The marker reaches the chat-session message row's opaque
   *  content blob, never the RFC 0005 `ConversationTurn` that `:fork` replays;
   *  `grep -rn 'orchestrated' backend/typescript/src` → 0 hits. Fixing that is an
   *  `../openwop` RFC 0005 change, not a host change. */
  orchestrated?: boolean | undefined;
}
