# ADR 0327 — Conversation-stack decomposition (the god-file program)

Status: Accepted (implemented — Phases 1–3; P3 by correction, see its note)

## Context

The conversation-stack audit (docs/steward/CODEBASE-ASSESSMENT.md 2026-07-09) recorded four
L-effort maintainability gaps and explicitly scheduled them as their own
program: **CS-BE-4** (`handleConversationResolve` — a ~410-line function
braiding validation/idempotency/transcription/authz/routing/dispatch/
streaming/persistence/autotitle inside the 950-line `conversationExchange.ts`),
**CS-FE-3** (`useChatSession.ts`, 1,739 LOC / 32 hooks), **CS-FE-4**
(`ChatSidebar.tsx`, 883 LOC / 33 hooks), and **CS-FE-7** (composer
duplication).

**Corrected finding (this ADR's survey):** the composer WIDGET is already
single-owner — `ChatInput`, composed by `ConversationView` (feed + composer +
interrupt cards), which `EmbeddedChatPanel`/`EmbeddedConversation` reuse per
ADR 0073. The remaining duplication is `ChatSidebar` hand-composing
`MessageFeed`+`ChatInput` in parallel with `ConversationView`'s composition —
so **CS-FE-7 collapses into CS-FE-4** (the sidebar delegating to
`ConversationView` retires both).

These files are the most-exercised surfaces in the app (62 chat FE test files
incl. a 37KB `useChatSession` integration suite; the full exchange/tool-loop/
idempotency/race backend suites). That safety net is what makes a
behavior-preserving decomposition tractable — and why each phase must land as
its OWN PR with the full suites green, not as a batch.

## Decision — the module map

**Invariant for every phase: NO behavior change.** Characterization tests are
added FIRST for any branch the existing suites don't pin (Phase 0 of each PR).
Public exports keep their names/signatures; the old files become thin
composers, never deleted mid-program.

1. **Phase 1 (CS-BE-4)** — `host/conversationExchange.ts` splits into
   `host/exchange/`:
   - `validateTurn.ts` — body/turn/content-parts validation + sanitization
   - `authorizeResolve.ts` — the CS-BE-1 caller-visibility gate + terminal-run
     checks (already a discrete block)
   - `transcribeAudio.ts` — the audio-turn transcription branch
   - `dispatchTurn.ts` — model-target resolution (already ONE resolver via
     ADR 0326/CS-GB-1), tool-loop vs single-completion routing, streaming
   - `persistExchange.ts` — event append + channel mirror + idempotency
     commit/release + autotitle/memory hooks
   `handleConversationResolve` remains the exported orchestrator (~60 lines of
   pipeline). `loadTurns` + the fold cache stay put (fresh, tested, CS-BE-2).

   > **Correction (P1 implementation, 2026-07-10):** two adjustments from the
   > pre-phase architecture review. (1) `loadTurns` did NOT stay put — it moved
   > to `host/exchange/loadTurns.ts` (a leaf), because "staying put" preserved a
   > pre-existing circular import (`conversationExchange ⇄ chatContext`:
   > `composeChatContext` ↔ `loadTurns`); `chatContext` now imports the leaf
   > directly and `conversationExchange` re-exports the same public names. Edges
   > point ONE way (orchestrator → leaves). (2) A sixth/seventh leaf each:
   > `exchange/contentParts.ts` (isContentParts/partHasPayload/asText — three
   > pipeline consumers, so housing them in `validateTurn` would fake a
   > dependency), and the orchestrator is ~490 lines including the verbatim
   > branch comments — the "~60 lines" target was aspiration; the invariant that
   > mattered (no behavior change, one-way edges, ordering visible) held.
   > Characterization bonus: the pass found the interrupts route DROPPING the
   > handler's ADR 0178 `notice` (the BYOK soft-warning never reached the FE) —
   > fixed in the P1 PR with a route-serialization pin
   > (`conversation-exchange-notice.test.ts`).

2. **Phase 2 (CS-FE-3)** — `hooks/useChatSession.ts` splits by concern into
   composed hooks (the reducer + persistence libs already exist as modules):
   - `useTurnTransport` — send/cancel/regenerate + run-SSE subscription
   - `useInterruptResolution` — interrupt cards + resolve plumbing
   - `useTranscriptSync` — voice transcript upsert + newest-refresh
   - `useSessionPersistence` — write-through + backend load + branch/reset
   `useChatSession` keeps its exact return surface (the 37KB integration test
   + multiTab suite are the contract pins).

   > **Correction (P2 implementation, 2026-07-10):** the four-hook map missed a
   > fifth concern — the `@mention` workflow-run machinery (~350 LOC:
   > self-healing run SSE, reopen rehydration, the mount-time stuck/terminal
   > reconcile effect, dispatch/cancel). It became `useWorkflowRunMentions`
   > rather than being folded into `useTurnTransport` (which would have
   > recreated a smaller god-hook). Design notes: a typed internal
   > `ChatSessionCore` (state + ~15 refs + the delta-animation batcher + the
   > localStorage persist effect) is the shared substrate — hooks compose
   > core → persistence → transcriptSync → interrupts → workflowMentions →
   > turnTransport, preserving the original effect-registration order; the
   > `closeWorkflowSub`/`closeAllWorkflowSubs` ref-closures moved into the core
   > (stabilized with useCallback) to break the persistence↔workflow hook
   > cycle; the pre-existing `rehydrateWorkflowRunsRef` indirection carries the
   > load↔workflow edge unchanged. Entry budget 184→185 kB (~0.6 kB of
   > module-boundary overhead, recorded in check-bundle-budget.mjs).

3. **Phase 3 (CS-FE-4 + CS-FE-7)** — `ChatSidebar.tsx` delegates its center
   pane to `ConversationView` (retiring the parallel feed+composer
   composition), keeping only rail/tab/artifact/voice orchestration; target
   ≤300 LOC. `/ux-review` gates the phase (focus order, aria labels, and the
   voice-phase live region must survive the delegation).

   > **Correction (P3 implementation, 2026-07-10): the premise was stale.**
   > Git history disproves the audit's CS-FE-4/FE-7 duplication claim:
   > ChatSidebar has delegated its center pane to `ConversationView` since
   > ADR 0073 Phase 1 (b28d6f34), and the last `MessageFeed` reference left
   > the file in #925 — long before the audit. TabSession delegates likewise.
   > ChatSidebar's 898 LOC are a COMPOSITION ROOT (each concern already lives
   > in an extracted hook — useConversationActions, useComposerModifiers,
   > useChannelRoster, useBoardroomCadence, convene.ts, channelSubmit.ts),
   > so the ≤300 LOC target — derived from removing a feed+composer that
   > doesn't exist — is VOID, and the /ux-review focus/aria/live-region gate
   > premise evaporates with it (no UI structure moves). The one REAL
   > cross-surface duplication the survey found — `channelMessageActions`
   > (reaction/edit/delete, ~40 LOC copy-pasted verbatim between ChatSidebar
   > and TabSession; authz-adjacent, the shared-helper-drift class) — was
   > extracted to `conversations/useChannelMessageActions.ts` per the ADR
   > 0140 parity-hook precedent; both surfaces now compose the one owner.
   > **Re-decomposition trigger (falsifiability):** if a future audit shows
   > the composition root's concerns BRAIDING (e.g. channel state leaking
   > into convene deps such that one can't change without the other), the
   > useChannelSurface/useWorkflowProgressRail split becomes warranted.

## Alternatives weighed

- **Big-bang rewrite** — rejected: the audit's own remediation showed drift
  hides in seams; three reviewable PRs with suite gates beat one unreviewable one.
- **Leave as-is (documented debt)** — rejected: both files absorb changes on
  nearly every chat feature; the per-change comprehension tax is the recurring
  cost the A+ bar names.

## Phase record

| Phase | Landed |
|---|---|
| P0 | This ADR (map + invariants + the FE-7→FE-4 collapse finding) |
| P2-slice (landed 2026-07-10) | Channel SSE frames now drive `refreshNewestMessages` (incremental merge — upgraded to adopt lifecycle meta + reactions) instead of `loadSessionFromBackend`'s full session reset; both consumers (ChatSidebar + TabSession) swapped; the redundant FE paged-channel helper deleted (one thread loader). Survey correction: the channel load path was ALREADY paged via the shared loader — the audit's "full-thread refetch per frame" was the session RESET cost, not a full-thread read. The P2 hook split still owns the rest. |
| P1 (landed 2026-07-10) | `host/exchange/{contentParts,loadTurns,validateTurn,authorizeResolve,transcribeAudio,dispatchTurn,persistExchange}.ts`; orchestrator + re-exports in `conversationExchange.ts` (976→~490 LOC, no behavior change); chatContext cycle broken; ADR 0178 notice-drop route fix + pin; 12 pinning suites green |
| P2 (landed 2026-07-10) | `hooks/chatSession/{lib,core,useSessionPersistence,useTranscriptSync,useInterruptResolution,useWorkflowRunMentions,useTurnTransport}.ts`; `useChatSession.ts` 1,754→~165 LOC composer; 22-field return surface frozen (integration 33 tests + full FE suite 1,281 green); budget 185 kB |
| P3 (landed 2026-07-10) | Resolved by correction (premise stale — delegation existed since ADR 0073 P1/#925) + the real fix: `conversations/useChannelMessageActions.ts` one-owner extraction, both surfaces swapped; full FE suite green, entry 184.5 kB |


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


#### Correction — 2026-11-09: conservative late-read correspondence (accepted source direction 0766)

An optional append can commit after its five-second acknowledgement deadline.
The original light refresh deduplicated only by row ID, leaving a local UUID
prompt/error beside the normalized `fa_` row. A later canonical merge retained
both. Commit91f039 and its source reviews are preserved as the earlier state;
this counterexample was source-confirmed, not a paid runtime reproduction.

The existing failed-presentation helper now owns one conservative read
reconciliation: capture session and complete finite event evidence only in the
ephemeral local draft; consume exactly one consistent pair only when a current
normalized live ROW read agrees on every event field, event timestamp and exact
text. Replace at the pair's original anchor and retain the normalized row once.
No stored hash/correlation field, normative event, new write or late-ACK adoption
is introduced. Refresh, canonical merge and older-page insertion reuse that owner.

Different/redacted text, historical/malformed/foreign evidence, multiple matching
pairs and first-ever tombstone-only correspondence remain **unconfirmed and open**:
a deleted row has no text to compare, and event identity alone cannot prove which
browser text was saved. A prior exact live correspondence followed by deletion
stays blank/actionless and cannot resurrect the removed local pair. These limits
remain in total readiness scope; this is not an all-acknowledgement-loss fix.

The read owners fence mounted/auth epoch, load epoch, session and operation before
and after reads, before cursor/persisted-ID/loading/error mutation, and inside
functional updates/finally. Auth invalidation retires only its own older-page
loading state; an obsolete completion cannot clear a newer loader. Ordinary
relative order, streaming state and pagination semantics stay with their existing
owners. Root0766 and independent design0765 authorize source preparation only;
all new and existing app checks remain NOT_RUN until separate qualification.


### Source correction: delayed live reads after a failed-row deletion (2026-11-09)

A lifecycle refresh can return older live content after a newer failed-row tombstone is already in local state. The shared failure merge now normalizes recognized deleted failure rows independently of local-pair correspondence: content is blank and failure/error/retry authority is removed, retaining only a validated private ordering anchor and deletion metadata. Canonical merges apply the same normalization even without a correspondence session. Ordinary deleted workflow/voice rows retain their existing codec semantics. Exact live-event/text correspondence may still consume its matching local pair while the newer tombstone wins; a first-ever tombstone-only response and redacted/different text remain unconfirmed under the existing conservative limits. Authored deferred-refresh, pagination, canonical and helper controls are source-only, not executed qualification.


### Correction — 2026-11-09: run-scoped failed-presentation redaction and output bounds

Focused complement build `5bb20194-0406-484e-b563-f59bce3f581e` failed: the whole backend files ran 98 ordinary cases, with 97 passing and the real-route known-secret containment case failing at line 57. The synthetic value was registered correctly; the existing full structured scrub matches known values as whole strings and credential-shaped substrings, so an ordinary registered value embedded in browser-captured text survived. The earlier job and raw failure remain immutable; frontend and static stages did not run.

After the existing final private-owner/event proof, the host presentation normalizer composes the existing `redactRunSecretsForMemory` primitive with `getRunSecrets(ref.runId)`, then the existing `stripSecretsFromPersisted` shape defense. No shared scrubber behavior, branch/export path, credential resolver, registry or wire contract changes. The added substring pass uses only the verified run's currently registered values, literal longest-first replacement and the existing eight-character floor. This does not reconstruct cleared historical registry entries or promise containment of unknown non-credential-shaped strings. The pre-existing full scrub's whole-value defense remains intact.

Redaction markers can expand text and JSON escapes: normalization refuses output above 32,768 UTF-8 text bytes or 40,960 serialized presentation bytes before writing; it does not truncate. Existing proof, stable ID/dedup, tombstone and canonical exclusion rules remain unchanged. A redacted saved row can differ from the captured local text, so the accepted conservative late-read correspondence remains unconfirmed in that case.

Eight additive real-route controls cover repeated/overlapping/literal values, run scope, whole-value and unknown vendor-shaped defense, the length floor and cleared-registry limitation, and both post-redaction size refusals with zero writes. The original failed case and all prior assertions remain. These changes are source-authored only: no local application checks ran, no focused requalification or canonical gate verdict is claimed.


### Correction — 2026-11-10: load errors and queued send ownership

The c15 focused lifecycle diagnostic on c548 measured an obsolete same-session load failure entering not_found recovery after a newer load, and two original send intents waiting for initial hydration dispatching after auth/load retirement. The existing successful-load epoch check did not guard the error branch; public send captured its owner only after the hydration wait.

Keep the current loader and transport owners. Add the existing captured load-epoch check at the beginning of the load catch, before classification or recovery effects. Capture the initiating send SID/load/auth epoch/operation before awaiting the existing mount promise, then refuse obsolete or unmounted intent before busy/animation/dispatch. Do not adopt a newer owner or replay a retired action. Current not_found recovery remains unchanged. Initial same-instance one-shot hydration does not use the transcript cleanup epoch, preserving its StrictMode re-setup lifetime.

The minimal current-operation comparison makes simultaneously queued intents first-admitted-wins; later meaningful coverage is owed. Load auth/reset/unmount/queued-feedback schedules, never-settling mount reads and exact old-finally promise ownership remain explicitly open. No broad lifecycle-completeness or authenticated/live recovery claim follows. This is host-local ownership correction, not a wire, backend-context, provider or cancellation change.

All actual jobs remain dated. The c15 whole job remains FAILED. These source corrections and the separately reviewed successful-turn fixture corrections require new-head focused qualification. No canonical gate, merge, deployment or broader lifecycle-completeness claim follows.
