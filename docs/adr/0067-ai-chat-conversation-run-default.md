# ADR 0067 - AI chat conversation-run default

**Status:** implemented  
**Date:** 2026-06-18  
**PRD:** `docs/ai-chat-a-plus-prd.md`  
**Depends on / composes:** ADR 0043 (Persistent conversations), ADR 0051 (A2UI), RFC 0005 conversation primitives, `host/conversationExchange.ts`, `routes/interrupts.ts`, `routes/chatSessions.ts`.  
**Surface:** existing protocol conversation interrupt/exchange behavior plus host-extension chat-session persistence.  
**RFC gate:** no new RFC if this only completes already-advertised `conversationPrimitive` behavior. Any new event field, endpoint contract, or capability claim requires an OpenWOP RFC before the host advertises it.

## Why this exists

The chat UI has two conversation concepts:

1. the implemented host conversation store from ADR 0043, which owns durable chat sessions, participants, read state, and message pagination; and
2. the RFC 0005 `core.conversationGate` exchange path in `host/conversationExchange.ts`, which reconstructs a suspended run's turns from `conversation.*` events.

The PRD target is an A+ human-in-the-loop chat where a user can reload, continue, inspect, and close a long-lived AI conversation without falling back to a one-run-per-turn transcript wrapper. Current code already has the right seams, but `conversationExchange.ts` still explicitly says BYOK-direct conversation dispatch is not wired and the frontend transport is not the normal production path.

## Feature-refinement audit

| Concept | Existing owner | Decision |
|---|---|---|
| Chat session, title, participants, read markers, paged messages | ADR 0043 host conversation store | Keep as the transcript and IA owner. Do not create a second conversation table. |
| In-flight conversation gate | OpenWOP run interrupt + `core.conversationGate` | Keep as the runtime owner for a suspended conversational run. |
| Agent response dispatch | Existing chat turn/provider path | Reuse it for conversation exchange, including BYOK. |
| Conversation events | Run event log | Keep replay/fork reconstruction event-sourced for the suspended run. |
| Conversation rail | `frontend/react/src/chat/conversations/*` | Keep as the user-facing persistent list. |

The key boundary is that ADR 0043 remains the durable product conversation model, while `core.conversationGate` is the runtime mechanism for a long-lived AI exchange inside a run. They must be linked, not collapsed into competing stores.

## Decision

Make conversation-run transport the default AI chat path only after it reaches parity with per-turn chat:

- BYOK, managed, and mock provider dispatch use the same provider policy and redaction path as `openwop-app.chat.turn`.
- Each exchange carries an idempotency key so a retried POST cannot append duplicate user/assistant turns.
- Conversation event loading supports tailing or cursoring instead of reconstructing from sequence 0 on every UI refresh.
- Closing a conversation intentionally resolves/closes the suspended gate and records a `conversation.closed` event.
- The per-turn path remains as a fallback for one release behind an operational flag, then is retired or kept only for emergency rollback.

The host conversation store remains responsible for the visible session. A conversation-run can be attached to a `conversationId`, but the rail, participants, read state, and messages still come from ADR 0043 routes.

## Data and event contract

The host should treat the runtime conversation state as:

```ts
interface ConversationRuntimeLink {
  tenantId: string;
  conversationId: string;
  runId: string;
  nodeId: string;
  interruptId: string;
  status: 'open' | 'closing' | 'closed' | 'failed';
  openedAt: string;
  closedAt?: string;
  lastEventSeq?: number;
}
```

This can live as a host-extension sidecar if the existing interrupt/run rows cannot answer "which suspended gate backs this visible conversation?" efficiently.

Run events remain the replay-safe source for individual `conversation.opened`, `conversation.exchanged`, and `conversation.closed` turns. The sidecar is an index, not a second transcript.

## Security and replay invariants

- Provider credentials are resolved server-side only and never persisted into conversation events.
- Persisted turns pass through the same free-text bounds and secret-stripping helpers as per-turn chat.
- Replay/fork reads historical conversation events verbatim; it does not re-run the model to regenerate prior turns.
- A closed or terminal run cannot accept a new exchange.
- A stale interrupt token returns an explicit stale/closed response instead of reopening the run.
- Authorization is checked against the visible conversation and the backing run before exchange.

## Phased plan

1. **Provider parity.** Refactor `conversationExchange.ts` to call the same dispatch path as normal chat, including BYOK-direct. Add managed, BYOK, and mock tests.
2. **Idempotency and stale safety.** Add exchange keys, duplicate suppression, closed-run checks, and stale token responses.
3. **Runtime link.** Add a small index from `conversationId` to the open gate so reload can resume without scanning run history.
4. **Event tailing.** Add `lastEventSeq` or cursor support for the frontend reconstruction path.
5. **Frontend default.** Flip the default in staging, then production. Keep per-turn fallback for one release.
6. **Retirement checkpoint.** Remove fallback or document it as an emergency-only path after parity and telemetry are clean.

## Acceptance criteria

- Production chat can use conversation-run exchange without setting a dev-only flag.
- Managed, BYOK, and mock providers pass parity tests against per-turn chat.
- Reload reattaches to an open suspended conversation gate.
- Retried exchange requests do not duplicate user or assistant turns.
- Closing the chat records a close event and prevents further exchanges.
- The frontend can tail updates without full replay on every refresh.
- No credential, hidden prompt, or cross-tenant data appears in persisted conversation events.

## Test plan

- Backend route tests for open, exchange, close, reload, terminal-run rejection, stale interrupt, retry idempotency, and provider parity.
- Frontend tests for `conversationTransport`, `useChatSession`, reload recovery, and fallback behavior.
- Manual QA with managed provider, BYOK provider, mock provider, addressed-agent turns, and browser reload during an open gate.

## Alternatives considered

- **Keep per-turn chat as primary.** Rejected because it never becomes a durable orchestration surface; it makes each chat turn a separate run and leaves long-lived gate semantics unused.
- **Use run events as the only visible conversation store.** Rejected because ADR 0043 already owns user-facing conversation IA, participants, read state, and pagination.
- **Create a third conversation runtime.** Rejected as a duplicate system.

## Open questions

- Should the runtime link live in the ADR 0043 conversation meta sidecar or a separate `chat:runtime-link` collection?
- What is the release metric for retiring per-turn fallback: error rate, latency parity, manual QA sign-off, or all three?
- Should closed conversation runs be archived automatically or retained as inspectable runs in the normal run list?

## Implementation record

Phases 1–5 landed together; Phase 6 (fallback retirement) landed 2026-06-21 once parity + telemetry were clean.

| Phase | Change |
|---|---|
| 1 Provider parity | `host/conversationExchange.ts` `dispatchReply` adds the BYOK-direct branch (`resolveSecret({ tenantId })` → `dispatchChat`), keeping mock + managed. An unresolvable key fails closed with `credential_unavailable` (422) instead of the old "not wired" 422. |
| 2 Idempotency & stale safety | New `host/conversationExchangeIdem.ts` (`DurableCollection` CAS claim/commit/release). `ConversationResolve.exchangeKey` short-circuits a retried exchange; a terminal-run guard (`isTerminalRunStatus`) rejects exchange/close on a dead run. |
| 3 Runtime link | **Correction to the open question:** no new sidecar. Reload reuses the session's `conversationRunId` + the existing interrupt store (`listOpenInterrupts(runId)`) — standing up a `conversationId→gate` collection would have been a second source of truth for state the interrupt store already owns. |
| 4 Event tailing | `conversationTransport.fetchTurns(runId, sinceSeq)` returns `{ turns, lastSeq }`; the hook keeps a turn accumulator + cursor and folds only new events. **Correction:** tailing is a frontend read optimization — the backend `loadTurns` still folds full history because the model prompt needs every prior turn, so no `fromSeq` was added to the exchange handler. |
| 5 Frontend default | `conversationChatEnabled()` flipped to ON; the per-turn path is reachable only by explicit opt-out (`VITE_OPENWOP_CHAT_CONVERSATION=false` / `localStorage openwop:chat-conversation = "0"`). |
| 6 Fallback retirement | The conversation primitive is now the SOLE chat transport. Removed `conversationChatEnabled()` + the `send()` per-turn branch + the `VITE_OPENWOP_CHAT_CONVERSATION` flag; deleted `chat/hooks/chatTurnSubscription.ts` and the now-orphaned `chat/lib/composeProviderMessages.ts`. **Backend `openwop-app.chat.turn` workflow definition is KEPT** (`host/index.ts`) so historical/in-flight per-turn runs still replay + `:fork` (the wire contract) — only NEW per-turn sends are gone. Known follow-up (out of scope): aborting a single in-flight conversation `exchange` (`cancel()`/Stop currently no-ops mid-chat — cancelling the long-lived run would tear down the whole thread). |

**Idempotency key placement (correction to "Each exchange carries an idempotency key"):** the key lives ONLY in the host-ext sidecar, never on the `conversation.exchanged` event payload — stamping it on a normative RFC 0005 event would be a wire-shape change requiring an OpenWOP RFC. This keeps the work host-only as the RFC gate intends.

Tests: `backend/test/conversation-exchange.test.ts` (idempotent-retry no-duplicate; BYOK `credential_unavailable` fail-closed), `frontend conversationTransport.test.ts` (turn→bubble mapping + streaming guards), `useChatSession.integration.test.tsx` (Phase 6: pins the conversation send path — lazy-open + run reuse, wire-turn rebuild, error-bubble-preserves-user-turn; the @mention `workflow_run` block still pins the createRun + SSE lifecycle).


## Correction — multimodal attachments were dropped by the conversation transport (2026-07-03)

Phase 6 made the RFC 0005 conversation primitive the SOLE chat transport, but the
attachment path was never ported from the retired per-turn `chat.turn` workflow: the
frontend's `sendViaConversation` ignored `opts.attachments` (the exchange body carried
`content: text` only), and the backend's `conversationExchange` treated turn content as
text (`asText`/`sanitizeFreeText` + text-only `turnsToMessages`). Net effect: every
attachment in main chat was silently dropped, and an attachment-only send (a voice clip
with no typed text) 422'd — "Conversation exchange requires a non-empty turn.content."

Fixed end-to-end. Turn content is OPAQUE on the RFC 0005 wire, so this is host behavior,
not a wire change:
- **Frontend** composes `content: ContentPart[]` when attachments are present (text part
  first when non-blank); the transport type widened accordingly.
- **Backend** `isContentParts` VALIDATES the dispatch `ContentPart` shape (field-typed per
  variant; malformed arrays fall through to the JSON text projection). Validation accepts
  a turn with ≥1 payload-bearing part (`partHasPayload`) — audio-only is valid; a blank
  parts array or blank string still 422s. The STORED turn keeps the real parts
  (`sanitizeFreeTextDeep` redacts pasted keys inside text parts), and `turnsToMessages`
  hands the model the actual parts — the existing dispatchers already convert
  per-provider (audio→inlineData / Gemini File API, image→image_url, ADR 0111).
- **`asText` is parts-aware**: text parts join; media parts become `[audio attachment]`
  markers — so transcripts / scaffolds / memory extraction / knowledge queries never
  stringify base64 into a prompt. `userText` (routing, channel mirror, agent-loop task)
  stays this text projection.

**Honest residue:** the `@agent` loop path consumes `userText` (the text projection), so
an attachment addressed *to a named agent* reaches it as an `[audio attachment]` marker,
not bytes — multimodal agent-loop dispatch is a follow-up seam. Default (agentless) chat
gets the real bytes via `turnsToMessages`.

## RT-10 — voice-clip turns: transcript-on-the-user-turn + parts-aware bubbles (2026-07-03)

Two defects surfaced by the first real voice-clip send after the multimodal correction:
1. **The "wall of base64".** The reconciled user bubble rendered the raw parts JSON: the
   frontend fold (`turnsToBubbles`) projected ALL turn content through `asText`
   (JSON.stringify for non-strings). Fixed: a validated `ContentPart[]` passes through
   VERBATIM (MessageRenderer already renders text/audio/image/file parts — the optimistic
   bubble always did); malformed arrays still fall back to the text projection. The
   persisted round-trip (whole-envelope JSON) already preserved arrays.
2. **The model parroted the clip.** An audio-only turn gave the model nothing but audio and
   no task, so it replied with the transcription itself. Fixed host-side: an audio-parts
   turn with no typed text is TRANSCRIBED first (`transcribeTurnAudio` — the shared
   `mediaTranscriptionPrompts` constants through the SAME `dispatchReply`
   provider/key/budget path as the reply), and the transcript becomes a leading text part
   of the USER's turn. The bubble shows the spoken words (+ the audio player), `userText`
   (routing / knowledge / channel mirror) gets real text, and the model ANSWERS the words.
   Fail-soft: transcription failure (no audio-capable provider, missing key, mock) leaves
   the turn audio-only — the model still hears the raw audio (prior behavior). Cost: one
   extra model call per voice-clip turn, on the same budget accounting as the reply.


### Correction — 2026-11-09: failed-attempt presentation (accepted source direction)

The dispatch-first canonical conversation contract remains unchanged: a failed
exchange does not fabricate a user/agent turn pair and releases its existing
exchange claim. A persisted private self-owned chat may explicitly retain one
**noncanonical, browser-captured failed attempt** through the existing host chat
message append/codec/merge owner, only for text and a verified durable asynchronous
`openwop-app.ai.message-error` with `internal_error`. Session/run identity alone
is not persistence consent: `persist:false` callers also stamp session IDs.

The reserved row-metadata marker is normalized server-side against the owned
session/run and exact existing event, with 32 KiB text / 4 KiB metadata / 256-event
interval bounds and secret scrubbing. The event is verified; the submitted text
remains browser-attested. No normative event field or new API shape is added.
Generic POST/PUT cannot forge or rewrite the marker. DELETE tombstones dominate
all display/actions; a branch carries historical provenance only, import cannot
mint authority, and promotion/model history exclude these presentation rows.

Saving reports an actual saved/not-saved result, never success from a swallowed
write failure. Pending continuity binding is awaited without rebinding an old run;
owner/load/session epochs fence stale work. Timeouts, synchronous errors, missing
or ambiguous event evidence remain visibly unsaved/recoverable in this initial
scope. There is no automatic provider retry or claim of rolled-back tool effects.

Accepted by root decision 0729 and independent design review 0728; source and
runtime qualification are separate. This note records accepted implementation
direction, **not an implemented/qualified or deployed claim**.


#### Source-review correction — 2026-11-09: bounded proof, truthful save, ordering and ownership

The initial implementation proves the **complete event prefix through the error**
within 256 events, independently of the browser cursor, as well as the original
256-event interval check. It refuses longer prefixes rather than overlooking a
canonical turn before that cursor. Long-history and no-event failures remain
outside this narrow retention path; no all-failures claim follows.

“Not saved” above is superseded for an unknown acknowledgement by **Save
unconfirmed**: an append may have committed before its acknowledgement was lost.
Optional continuity and failure-save waits are each bounded to five seconds;
append cancellation and late-ack ownership checks do not retry the provider or
undo an already-issued write. Normalized current rows expose the existing fresh
Retry action; unsaved text stays recoverable without a dead Retry button, while
historical and deleted rows offer no Retry.

Canonical reconciliation merges against current functional state. Presentation
units group a local prompt/error pair, order events within a run, and use total
run/anchor keys across groups. A deleted normalized row retains only a private
in-memory position anchor derived from its existing row reference: no recovered
words, failure action, event authority or new persisted field. An old operation
cannot apply queued state, animate, merge, or clear a newer operation's target or
busy state after a session/load/auth ownership change. Shared export/search uses
only finite recognized row metadata after tombstone handling, labeling captured
and historical text; imports retain their existing untrusted whitelist.

These are accepted source-review repairs and authored test obligations, not
executed checks or deployed behavior. Earlier frozen proposals/review findings
remain preserved.
