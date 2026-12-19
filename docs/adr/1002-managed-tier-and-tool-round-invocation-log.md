# ADR 1002 — managed tier and tool round invocation log

Status: implemented (merged #5362 `cdd0946e6`, live since rev `01079-gzk` 2026-10-29 06:12Z; the recording is NOT yet witnessed in prod, see § Implementation)

> **Whole-outcome status, 2026-11-19 — accepted design ADR 1151.** This ADR's bounded
> adapter safety adoption does not establish completed-upgrade node outcomes.
> The accepted selected-module role floor reuses existing matching source
> terminals; it does not change provider identity or synthesize invocations.
> The old Phase4 script is major1-only in pinned2.49.7, while current major2's
> conditional refusal rule remains normative. A genuine normal-admission v2
> HTTP upgrade journey, mixed-ordinal/current-owner controls and actual gate/
> served evidence remain owed. Issue86 stays open; no1151 phase is implemented
> or native green by this status note.

## Context

A `replay` fork re-executes AI nodes and expects the invocation log to serve
every model response from the source run (ADR 0326 P3a/P3b, ADR 0341). Before
this ADR, three of the four model-call paths in
`backend/typescript/src/aiProviders/aiProvidersHost.ts` never touched the log:

| Path | Recorded | Served on replay |
|---|---|---|
| `callAI`, BYOK | yes | yes |
| `callAI`, managed (`callAIManaged`) | no | no |
| `callAIWithTools`, BYOK | no ("NOT cached") | no |
| `callAIWithTools`, managed (`callAIWithToolsManaged`) | no | no |

The managed short-circuit said why: "Replay determinism does NOT apply: managed
dispatch is for ad-hoc chat, not workflow runs (which keep using BYOK)." That
premise is false. `agentDispatch.ts` resolves agent nodes with
`preferManaged: true`, so an agent node with no pinned credential runs on
`managed:openwop-free`. Every agent turn that has tools goes through
`callAIWithTools`.

So replaying or forking a run with an agent node called the model live. The
replay was not deterministic, it re-ran tools on fresh model output, and on the
managed tier it spent the tenant's free-tier budget.

**Measured in prod, 2026-10-28, read-only.** All 11 managed `provider.usage`
events came from `local.openwop-app.agent-runner`, in 6 runs. A second method,
matching `managed:` in stored run inputs, found 46 runs. None of those runs has
ever been forked or replayed, by either method. All 769 prod forks are
conformance workflows. The join is not blind: it finds 13 replay forks whose
parents carry `mock` usage. So exposure to date is zero, and the defect is
latent.

## Decision

**D1. All three unrecorded paths write to the same invocation log as BYOK
`callAI`.** They use the same key shape `(runId, nodeId, attempt,
invocationId)` and the same identity: `logicalInvocationId` over tenant, run,
node, the logical ordinal from `nextLogicalInvocationOrdinal`, and the RFC 0150
§C v2 semantic digest. For a tools round the digest also covers the tool
definitions (`tools`, which the v2 recipe already defines) and web search, as
`providerOptions['vendor.<provider>.webSearch']`. A provider failure is
recorded as the same failure envelope `callAI` uses, and a replay re-throws it.

**D2. These three paths READ the log only on the replay lane**
(`scope.replayInvocationsFromRunId` set). A live run behaves exactly as it did
before:

- A loop that revisits the same node at the same attempt with an identical
  request calls the provider again. This needs the replay-only read. The
  executor's `beginNodeActivity` rewinds the ordinal to 0 on every re-entry at
  the same attempt (B1, found by the replay-ordinal work), so the identity
  alone cannot tell two such visits apart. This ADR does not change the
  ordinal.
- A retry (a new attempt) calls the provider again. The tool-round docblock
  promised this, and a replay-only read keeps it.

On the replay lane the read order is:

1. the fork's own `(identity, attempt)` record, written by an earlier pass of
   this fork (a resumed replay fork re-enters its nodes);
2. the source run's record, under the source run's identity, recomputed
   because `runId` is in the preimage.

> **PROPOSED CORRECTION 2026-11-18 — explicit replay source misses do not authorize model dispatch (2967).**
> D2's “a miss calls live” policy and the corresponding D4/Consequences text
> below were deliberate historical behavior, not an omitted test assertion.
> The e7284 safety candidate instead throws the genuine host
> `ReplayEffectError` with `replay_source_missing` before provider dispatch
> when an explicit replay source lacks a matching semantic invocation. Deleted,
> erased and changed-request records therefore produce zero fresh calls and
> no new provider record. Matching undeleted source records retain positive
> serving/copy/usage checks; the source recipe and semantic key are not weakened.
>
> The historical real-agent unrecorded-tool witness also relied on one fresh
> model round because it supplied NO model source. With miss suppression it
> correctly stops earlier, so that setup no longer reaches D4's tool guard.
> Proposed setup correction: the SAME real agent/adapter records its actual
> first model round; a fixture-owned observer then throws before the loop
> receives it, producing an explicitly FAILED direct-node setup with no card
> or tool record. Replay serves that real model result and reaches the actual
> unrecorded-tool guard. The typed failure, `retryable:false`, zero-card and
> zero-new-provider-call oracles remain; they are not relaxed.
>
> Root's immutable 2955 characterization remains baseline 26 PASS versus
> e7284 candidate 22 PASS / 4 FAIL. This note and the revised 26-case fixture are
> source proposals, not adopted or native-qualified results. Their distinct
> adapter/tool setup does not prove completed workflow/node-outcome replay,
> HTTP admission, registry version selection, full gate or deployed behavior.
> The separate unchanged 2905 completed-upgrade oracle is unaffected.

### Correction adopted — explicit-source adapter safety (2026-11-18)

Status: Accepted for this bounded host correction. Implementation is private;
the current exact-tree gate, merge, deployment and served regression are pending.
The proposal and its historical qualification above remain recorded as written.
This adoption record supersedes their proposed/unqualified status only for the
adapter safety and corresponding fixture migration described here.

An explicit replay source is never permission to make an unrecorded external
model call. Missing invocation storage, a missing or recipe-mismatched source,
and a source-read failure refuse with the existing sanitized ReplayEffectError
(`replay_source_missing`, network-egress). Across managed plain, managed tools
and BYOK tools, a new replay attempt requires its matching record or refuses.
BYOK plain retains its existing retry-stable lookup of a successful own-run record
before source lookup; this correction does not establish exact-attempt fidelity
for that path. Ordinary live retries and explicit branch execution retain their
dispatch behavior. Matching records retain their existing
tenant checks, copy-on-read, source recipe and usage replay. The existing staged
local mock divergence program remains the narrow local test seam; it does not
authorize external-provider dispatch.

The three historical model-live-on-miss assertions for deletion, erasure and
changed requests are migrated to typed refusal, zero provider calls and no new
provider record. The separate missing-tool case uses a genuine recorded model
round from an explicitly failed direct-node producer so that replay still reaches
the real missing-tool boundary. It preserves the nonretryable failure and zero
card/tool/provider-write assertions. No whole-node outcome oracle is weakened.

The private e7284 adapter body passed the public-adapter19 and fresh-process
missing-log1 cases in2932. Independent one-mechanism removals in2935 made the
actual refusal/read-error assertions fail, and exact restoration passed. The
revised26-case legacy suite passed in3019, its unsafe adapter had three meaningful
failures, and exact restoration passed26 with clean process teardown. Earlier
2955 baseline26 versus original candidate22/4 remains preserved. These receipts
qualify their exact diagnostic compositions, not this new six-path release tree.
The new helper location changes only two import specifiers at the same depth.

This change reuses the existing AI adapter, invocation log and ReplayEffectError;
it adds no route, wire field, capability, error code, registry version or node
role policy. It does not adopt the private manifest role floor or claim published
LLM Phase4/whole-terminal replay conformance. Issue86's completed-upgrade outcome,
mixed ordinal/refusal semantics, normal HTTP admission and served behavior remain
open. The broader architectural contract must be resolved separately rather than
calling a safe refusal a faithful completed replay.

The D2/D4/Consequences text below records the historical live-on-miss decision;
the explicit-source safety correction above takes precedence for current code.

A source hit is copied under the fork's own key, like `callAI`'s
copy-on-read, so a fork of a fork replays from its parent. A miss calls live.
That covers both a node the source never reached and a request that diverged.

BYOK `callAI` keeps its existing read path unchanged, including the live-lane
retry-stable read.

**D3. The served record carries its own `provider.usage` payload.** When it
records a call, the adapter keeps the exact payload it emitted, and a replay
re-emits that payload verbatim. `callAI`'s fallback re-emits the source node's
FIRST `provider.usage` event. For a multi-round node that would repeat round
1's usage for every round. This ADR does not change `callAI`'s re-emit.

**D4. Tool results are recorded and served on replay too. An unrecorded tool
call on a replay fails closed.** (Revised 2026-10-28 after review by the
release manager. The first draft left tool execution unchanged. That was
wrong for two reasons, below.)

*What happens to tools on a replay fork TODAY (before this ADR):* nothing
serves a tool result. The agent node is not ADR 0341-classified (AI nodes are
held back so RFC 0041 §B divergence keeps working). `agent.tool-returned`
carries no result payload (`agentDispatch.ts`, "this host never sets
`outcome`"), so the source's tool results exist nowhere a replay could read.
RRWF-19 (ADR 0772 D6) only made sure a resumed replay keeps
`replaying = true`; it does not serve tool results. Each tool call the model
makes is EXECUTED again:

| Tool class | Today (live model on replay) | P1 as first pushed (served model, live tools) | This revision (D4) |
|---|---|---|---|
| read-only (`crm.list-*`, `kb.search`) | re-runs on current state | re-runs; if state changed, the result differs → round N+1 digest differs → LIVE model call | served from the record; 0 executions |
| read-before-write | the read re-runs; the write re-runs if the new model output asks for it | the write re-runs DETERMINISTICALLY on the recorded call | both served; 0 executions |
| side-effecting, guarded seam (email send, webhook, http, notify, Stripe) | `assertEffectAllowed` throws → `tool_execution_failed` result → model diverges | same throw → the result differs → LIVE model call | served; 0 executions |
| side-effecting, UNGUARDED internal write (`kanban.add-todo`, `email.draft`, `tasks.schedule-*`) | **re-executes: a duplicate card/draft/schedule.** `kanban.add-todo`'s idempotency key folds in `runId`, so a fork mints a new card | **same duplicate, now every time** | served; 0 executions |
| workflow-as-tool child run | `runStarter`/`subRunDispatcher` assert `dispatch` → refused → model diverges | refused → LIVE model call | served; 0 executions, no child |

> **Lane note (measured while writing the P2 witness).** In the agent-runner
> (workflow) lane, `tasks.schedule-followup` and `tasks.schedule-recurring`
> refuse with `conversation_required` BEFORE any write, because
> `agentRunnerNode.ts` builds the tool scope without a `conversationId`. So in
> that lane they cannot leave a `scheduler:job` row behind today. They write
> in the chat lane, which carries a conversation. The P2 witness drives the
> real tools with that writing scope, so its "zero new `scheduler:job` rows"
> is not vacuous. `kanban.add-todo` writes in the run lane (it needs only the
> acting user and the agent), and the node-level witness uses it.

So P1 as first pushed had two defects. It made the unguarded-write duplicate
deterministic. And it did not deliver "zero live model calls" whenever any
tool's replayed result differed from the source's (every guarded effect,
every read of changed state), because the next round's digest then missed.

*Mechanism.* `host/replayToolResults.ts` (new, in the invocation-log seam)
wraps the agent-runner's `executeTool` OUTERMOST, around the ADR 0889
`maybeCaptureExecuteTool` wrap in `agentRunnerNode.ts`, so a served call runs
neither the tool nor the eval capture. It reads its inputs from the ADR 0531
run-effect context. That context gains one field, `replaySourceRunId`, which
the executor sets from the same `replayInvocationsFromRunId` it hands the AI
adapter (`executor.ts`, the `effectCtx` literal). A resumed replay fork
therefore keeps its source (ADR 0772 D6). It makes no change to
`agentDispatch.ts`.
- Identity: the same `logicalInvocationId`, with an ordinal from the same
  per-node allocator (`nextLogicalInvocationOrdinal`). The `providerKey` is a
  sha256 over the canonical `{recipe:'openwop-app.tool-call.v1', name, input}`.
  The model call id is excluded: providers mint call ids, and a served round
  carries the source's ids anyway.
- Live run: execute, then record `{content, isError, errorCode,
  continueTurn}`. A throw is recorded as a failure envelope. The write is
  best-effort, like D1. Results over 1 MB are not recorded, so a replay of
  that call fails closed (below).
- Replay lane: the fork's own record, then the source's (copy-on-read). A hit
  returns the recorded result WITHOUT executing, and a recorded throw
  re-throws. **A miss does not execute, and it FAILS THE NODE** with the typed,
  non-retryable `replay_source_missing`, the code ADR 0341 uses for a
  side-effecting node the source never reached. "A replay never creates a new
  side effect."
  > **CORRECTED 2026-10-28 (release-manager review, before merge).** The first
  > P2 draft returned the miss to the model as a tool error. A model shown a
  > different result than the source's continues LIVE, so the replay then
  > diverged with live calls. `runChatToolLoop` turns every `executeTool`
  > throw into a tool result (only `LeaseLostError` escapes), so the miss
  > cannot be thrown through it without an `agentDispatch.ts` change. Instead,
  > the guard (`createReplayToolGuard`) records the first miss and refuses
  > every later call without executing. It also wraps the node's tools-round
  > call so that no model round runs after a miss (`ReplayToolMissError`;
  > off the replay lane the model call is passed through as-is). The
  > agent-runner then returns `replayMissFailure(miss)`, which also covers a
  > miss in the loop's final round. Witnessed through the REAL agent-runner
  > node: the node fails `replay_source_missing`, files no card, and the model
  > is called once (round 1, itself a D2 miss), never after the refusal.
- Read tools are NOT exempted from the fail-closed miss. The only read/write
  signal, `BuiltinTool.effect`, is documented as "DISPLAY ONLY … never an
  input to gating", and MCP tools carry none. A miss only happens after the
  model has already diverged, so refusing costs fidelity that was already
  lost.
- The ADR 0531 backstop stays underneath as a second line.

*Privacy.*
- **Deletion.** Tool records sit in `invocation_log` under the run's `run_id`,
  like the model records, so `deleteRun` and `deleteAllTenantData` delete them.
  Witnessed for both, with tool and model records: after either delete, a
  replay misses. An undeleted control is served.
- **Tenant.** Every new record (tool, and the D1 model records) is stamped with
  `tenantId`. The tenant is already in the identity preimage, so another
  tenant's record cannot be addressed. The stamp is the explicit second guard.
  A replay read whose record names another tenant is refused: a tool gets
  `replay_tenant_mismatch` and does not execute, and a model call throws
  without dispatching. The record is never copied under the fork's key.
  Witnessed for both lanes.
- **Scrubbing.** Tool records go through `stripSecretsFromPersisted`, the scrub
  the model failure envelopes use. For parity, the new D1 success records do
  too. (BYOK `callAI`'s existing success records are unchanged.) A scrubbed
  result differs from what the source model saw. If a credential shape
  appears, the next served round misses and the replay degrades, which is the
  right side to fail on.
- **Size.** A record over 1 MB (`MAX_RECORDED_TOOL_RESULT_BYTES`, measured
  after the scrub) is not written. Its replay gets `replay_source_missing`
  and does not execute.

**D4a. Ordering inside a node.** Model rounds (D1) and tool calls (D4) draw
ordinals from one allocator, in loop order: round 1, its tool calls, round 2,
and so on. Served rounds reproduce the same tool calls in the same order, so
source and replay allocate identical ordinals.

**D4b. What this ADR needs from the ordinal (B1), and the clarification-cards ADR's API.** ("The clarification-cards ADR" is the B1 owner's ADR on branch `feat/clarification-cards`. It has no number on `main` yet, so it is not cited by number here.)
- *Stability across replay* (needed). Source and fork must allocate the same
  ordinal to the same logical call. Within one visit this holds today.
  Across a mid-body resume it needs the clarification-cards ADR D3.3's
  `peekNodeActivityOrdinal()`/`seedNodeActivity()` (branch
  `feat/clarification-cards`, `a031e9d8f`). Both the source's continuation and
  the fork's seed from the checkpointed cursor, and because D1 and D4 use the
  same allocator, the cursor covers tool calls too. **The API meets this,
  provided the agent-runner seeds before the resumed loop's first model
  round.** That is the clarification-cards ADR's planned call order.
- *Per-visit uniqueness for loop revisits* (REQUIREMENT R1 on the clarification-cards ADR, **met at `fc21f759d`**, see below). Two visits of a
  node at the same attempt (an ADR 0772 loopback) both start at ordinal 0, so
  identical calls share one record and a replay serves the LAST write to both.
  This ADR keeps live runs safe without it: the log is read only on replay
  (D2). `seedNodeActivity` does not solve it, because it is opt-in for resume
  and does not tell a resume of visit k apart from a new visit k+1. **The
  change needed, through the clarification-cards ADR's owner:** have `beginNodeActivity` take
  the executor's ADR 0772 visit ordinal and start each visit's cursor at a
  partitioned base (for example `visit * 2^20`). Visit 0 keeps ordinal k, so
  every existing record still matches. A same-visit resume still rewinds to
  that visit's base, and the base is stable even when a diverged replay makes
  a different number of calls. This ADR does not edit `effectIdentity.ts`.

  > **R1 MET (2026-10-28) by the clarification-cards ADR on `feat/clarification-cards`
  > `fc21f759d01137e89defe1aa227c515a29534cdb`, with one correction this ADR
  > accepts.** The "visit" is NOT the raw ADR 0772 execution ordinal: a retry
  > opens a new execution, and the raw ordinal would break RFC 0150 §B retry
  > stability. `ExecutionOrdinals.visitOf(nodeId)` folds the log instead. The
  > first start is visit 0. A start after a FAILED execution is a retry and
  > keeps the visit. A start after a COMPLETED execution is a revisit (+1). A
  > re-entry to an open execution keeps the visit.
  > `beginNodeActivity(runId, nodeId, attempt, visit = 0)` uses base
  > `visit * 2^20`. A new attempt rewinds to the visit base, and
  > `seedNodeActivity` keeps both the attempt and the base. Visit 0 is
  > byte-identical to main. That meets both needs above: per-visit uniqueness
  > for revisits, and stability across replay. A retry keeps its visit, so
  > D2's "a retry is a new `attempt`, a different key" is unchanged.
  > **Trap, stated so it is not lost:** the executor folds `ExecutionOrdinals`
  > on replay forks ONLY, so a live run always passes visit 0. Today that is
  > harmless. Nothing re-enters a COMPLETED node on this host (there is no
  > loopback; dispatch and supervisor iterate inside one execution), so the
  > "two visits at the same attempt" case is UNREACHABLE today, and so is the
  > "last write served to both visits" limit below. When ADR 0772 loopback
  > lands, the live executor MUST fold ordinals too. Otherwise a live run
  > records visit 1 at base 0 while its replay reads base 2^20, and every
  > revisit's replay misses (fails closed, D4).
  >
  > **REQUIREMENT R1 (as originally addressed to the clarification-cards ADR) (owner of `host/effectIdentity.ts`
  > and the B1 fix).** `beginNodeActivity` MUST take the executor's ADR 0772
  > visit ordinal `v` and set the node's cursor to `v * 2^20`. Visit 0 MUST
  > stay unchanged (cursor 0), so every record written before the change
  > still resolves. A re-entry of the SAME visit (a `SuspendSignal` resume)
  > MUST rewind to that visit's base, never to 0. `seedNodeActivity` (D3.3)
  > composes with it: it moves the cursor within the visit. Until R1 lands,
  > ADR 1002 is correct for live runs (replay-only reads) and for single-visit
  > replays. For a node revisited with identical calls, a replay serves the
  > last write to every visit. The witness to add when R1 lands: a 2-visit
  > loop whose visits make identical calls with different recorded results;
  > the replay serves each visit its own.

**D5. The `mock` tools round is unchanged.** Its scripted programs are RFC 0041
§B divergence injections and must keep reaching the mock on replay.

> **CORRECTION 2026-10-29 (XCH-ENV-9) — a third way to miss the digest: run-
> derived text in a HOST-authored message.** D1's digest covers the request
> messages, and a replay fork has its own runId. So any message the host adds
> to the model's context that carries the runId (or anything derived from it)
> differs between source and fork, the next round's digest misses, and the
> model is called live. This is the same class as the tool-result rows in the
> table above, reached without any tool. #5377 shipped one: the
> `schema.request` answer echoed the host-minted correlationId
> (`<runId>:<nodeId>:schema:<round>`). MEASURED with
> `test/xch-env-9-replay-zero-live-calls.test.ts` (BYOK, real executor, real
> `:fork`): 1 live model call on the replay fork before the fix, 0 after. The
> answer now names only the round; the minted ids stay on the envelope. The
> rule for any host message in the loop: no run, node, fork or clock text. The
> ADR 1001 clarification messages already comply (round and cap only), and
> `test/xch-env-9-replay-stable-echo.test.ts` pins both lanes byte-identical
> across two runIds.

## Alternatives

- **Read on every lane, like BYOK `callAI`.** Rejected. Under B1 a live loop
  revisit with an identical request would be served the earlier visit's
  answer, which changes live behaviour.
- **Put a per-visit discriminator in the identity.** Rejected. It changes the
  RFC 0150 §B preimage, which is the ordinal's job (B1), not this fix's.
- **Mark agent nodes side-effecting (ADR 0341 fast path).** Rejected. That
  serves the whole node outcome and kills RFC 0041 §B divergence, which
  `sideEffects.ts` says AI nodes must keep.
- **Serve model rounds, re-execute tools (P1 as first pushed).** Rejected
  (D4): it made unguarded duplicate writes deterministic, and any differing
  tool result sent the next round live.
- **Gate the replay miss on `BuiltinTool.effect`** (execute reads, refuse
  writes). Rejected: that field is display-only by contract, MCP tools have
  none, and a miss is already a diverged replay.
- **Put tool results on `agent.tool-returned.outcome`** (RFC 0064 §F permits
  it). Rejected for this ADR: that is a wire-visible payload change on every
  tool return, it needs PII/size review for the event log, and the invocation
  log already has the replay key, lifecycle and erasure.

## Consequences

> **Source-frontier and diagnosis correction (2026-11-20, bounded source
> proposal; native 0).** The live-on-model-miss prose below records the earlier
> behavior. The proposed adapter repair refuses missing/unreadable/mismatched
> replay records before provider dispatch, preserving the existing external
> `ReplayEffectError` code and message. Four fixed ADR 0900 reason codes diagnose
> backend unconfigured, lookup failed, recipe mismatch and matching record
> missing. A fixed message and reasonCode are the entire new internal event;
> no request, key, credential, run id or error text is included. A valid hit's
> best-effort fork-copy failure is not a source miss, and a diagnostic sink
> failure cannot replace the refusal. Invalid-record and tenant-mismatch paths
> keep their existing distinct errors.
>
> Current-writer calls with recipe 2 disabled still use modern invocation
> identity. Their useful source controls are not genuine pre-P3 writer proof.
> The plain BYOK same-run historical dual read is retained exactly; a generic
> legacy source-key fallback is not introduced. ADR 0549's dated frontier
> correction records why the old overwriteable, tenant-unstamped key cannot
> prove an arbitrary ordinal/visit mapping. No broader retirement, retention
> change or complete historical-source support is claimed. The current local
> corpus has no RFC 0260 file; existing recipe-2 guards and ADR 1142 are retained
> without inventing a new Accepted RFC status or a wire change.
>
> **Visit explanation correction (same source proposal).** D2/D4b's older text
> about every revisit rewinding to zero and loopbacks being unreachable records
> the earlier mechanism. Current `beginNodeActivity` partitions by
> `visit * 2^20`; the executor supplies the loopback fold's visit on looping runs,
> otherwise the replay execution fold's visit (or zero). Same-visit resume/retry
> keeps its base; a new folded visit does not collide merely because the request
> repeats. Replay-only read policy is retained without asserting the obsolete
> universal collision explanation. This proposal does not change identity code.
>
> > **CORRECTED 2026-12-01 (ADR 1151 integration review) — two sentences above are
> > false on `main`.** (1) "no request, key, credential, run id or error text is
> > included": the #6206 owner decision (`1e806c9a2f`) put `runId`, `nodeId` and
> > `effectKind` on the refusal line, plus the `openwop.effect.blocked` counter and
> > span attribute. The landed diagnosis ADDS the closed `reasonCode` to that same
> > line and keeps those fields; request text, keys, credentials and exception
> > text stay off it (`assertReplayDiagnostic`, exact key set). (2) "a generic
> > legacy source-key fallback is not introduced": D1a (`e8d0a793af`, #6156) added
> > exactly that for BYOK `callAI`. See ADR 0549's matching correction.

- A replay fork of an agent node with tools makes zero live model calls AND
  zero tool executions when the source recorded them, on both tiers. So it
  writes no duplicate card, draft, schedule or transient workflow, starts no
  child run, meters no managed credits and emits no new cost events. A replay
  that diverges (a miss) refuses every unrecorded tool call with
  `replay_source_missing` and calls the model live for the unrecorded rounds.
- Out of scope, recorded as follow-ups. The per-tool trace found
  `workflows.compose-and-run` and `workflows.propose` writing their transient
  draft BEFORE the `dispatch` guard (`workflowComposeTool.ts`); D4 covers the
  agent lane, and the guard order still matters for any other caller. It also
  found `ai.research.web` swallowing the replay refusal into example results,
  and a native-search leg whose dispatch may be unguarded.
- Live runs write one invocation-log row per tool round. The rows live and
  die with their run: `deleteRun` and tenant erasure already delete
  `invocation_log` (`storage/postgres/index.ts`, `storage.ts`), the same as
  the rows `callAI` writes today. Prod volume is low: 2,038 usage events in
  five months. The chat loop's BYOK path (`conversationToolLoop.ts`) uses the
  same adapter without a replay source, so it writes rows that nothing reads
  yet. That is accepted: it costs one row per chat tool round and keeps the
  adapter uniform.
- **Records are DECODED, never cast** (Codex static review of `7fb807c12`,
  which flagged `return result as unknown as T`). A replay read validates the
  stored shape field by field (`decodeAiCallResult`,
  `decodeAiToolCallResult`, `decodeProviderUsage`, `decodeFailureEnvelope`,
  `decodeToolResultRecord`). A record this host did not write fails CLOSED. In
  the model lane that is `replay_record_invalid`, thrown with no dispatch. In
  the tool lane it is a miss: `replay_source_missing`, which fails the node and
  executes nothing. Both are witnessed.
- **The success write is best-effort** (a warning on failure, never a throw).
  A storage hiccup must not fail a live model call that already succeeded and
  was already metered. If the write is lost, that call's replay calls live,
  which is the old behaviour. BYOK `callAI`'s awaited write is unchanged.
- **No installed invocation backend** (a bare adapter outside a booted host)
  means nothing to record or serve, so the three paths dispatch exactly as
  before. BYOK `callAI` still throws there, as it always did.
- Records hold the model's output (text, tool calls, usage), never credentials.
  Failure envelopes go through `stripSecretsFromPersisted`, as before.
- **Within-node replay fidelity under B1: unreachable today.** Two visits
  that share one record would make a replay serve the LAST write to both
  visits. Nothing on this host re-enters a COMPLETED node today, so the case
  cannot occur. the clarification-cards ADR's visit partition (R1, met) closes it for when
  loopback lands, PROVIDED the live executor then folds `ExecutionOrdinals`
  too (the trap recorded in D4b).
- Runs recorded before this change hold no tool-round records. Replaying them
  still calls live, as before. Tool rounds now take ordinals from the same
  per-node counter as `callAI`. In an old run where a node mixed tool rounds
  with a later plain `callAI`, that `callAI`'s replay identity shifts and it
  calls live once.

## Implementation

| Phase | What | Witness |
|---|---|---|
| P1 | D1–D3 in `aiProvidersHost.ts`; corrected the false managed-tier comment | `test/adr1002-managed-and-tools-round-replay.test.ts` |
| P2 | D4: `host/replayToolResults.ts` (`createReplayToolGuard`, `replayMissFailure`); guard in `agentRunnerNode.ts` (outermost executeTool wrap, model-round guard, miss → node failure); `replaySourceRunId` on the run-effect context (`runEffectContext.ts`, `executor.ts`); tenant stamp, check and scrub on the D1 records | `test/adr1002-managed-and-tools-round-replay.test.ts` (20 cases) and `test/run-effect-context.test.ts` (the executor sets `replaySourceRunId` on a replay fork only). The witnesses: a replay of a 2-round, 3-tool agent (a read whose live answer CHANGED, a guarded effect, an unguarded write) makes 0 model calls AND 0 tool executions on both tiers. Through the real agent-runner with `kanban.add-todo`, a live run files one card and the replay files zero. An unrecorded call FAILS THE NODE with `replay_source_missing` and files nothing. The real `tasks.schedule-followup` and `tasks.schedule-recurring` add zero `scheduler:job` rows on replay. Also witnessed: tenant mismatch on both lanes, `deleteRun` and tenant erasure, the scrub, and the 1 MB cap. |

**Post-deploy (2026-10-29, measured read-only by the lead).** Live since rev `01079-gzk` at
`cdd0946e6`, deployed 06:12Z. 0 ERROR entries and 0 replay codes; the live lane is healthy.
**The tool-round invocation-log recording is NOT yet witnessed in prod:** as of 16:20Z there had
been 0 agent tool loops and 0 real-provider `provider.usage` events since the deploy, so nothing
has been recorded or served. That is "not yet witnessed", not clean.

The XCH-ENV-9 correction above (the third fork-miss class: host-authored message text carrying a
runId) was introduced by #5377 and fixed by #5378 `293f5dc71`, which added the general guard
`test/xch-env-9-model-input-run-independent.test.ts`.

## Architecture review (2026-10-28, before code)

Track A (host code), plus the replay half of Track B. No wire change: the
invocation log is host-internal, and `provider.usage` keeps its existing
schema. No RFC is needed.

- **MEDIUM, data lifecycle.** The first draft said the log was TTL-bounded. It
  is not: it is deleted with its run and on tenant erasure. Corrected above.
- **MEDIUM, live behaviour.** An awaited success write could have made a DB
  failure fail a live, already-paid call. The write is now best-effort.
- **LOW, write amplification.** Chat-loop BYOK rounds write rows that are never
  read. Accepted and documented.
- **Pass:** boundaries (one log, one identity, no second store); secrets (the
  record is model output plus usage, credentials are excluded from the digest,
  failure envelopes are stripped); cost (a served round meters no managed
  credits and emits no cost event); resumed replay forks (the executor derives
  the replay source from `run.forkMode`, so resumed passes also read the log).
  No new imports reach the provider modules, so `vi.mock`/`importOriginal`
  order is unchanged.


### Accepted correction — private native Google request identity (2026-11-09)

Direct BYOK Google chat may use a per-loop native owner (ADR0975 correction).
Its actual native contents affect the existing v2 request digest through
namespaced providerOptions containing a protocol version and SHA256 of those
contents; the existing portable/default digest recipe is unchanged. No opaque
parts/signatures enter public messages, results, clarification, metadata or the
InvocationLog. A finite versioned private locator in the EXISTING InvocationLog
references the canonical ordinary result or existing typed failure envelope.
There is no new store or public capability.

Each adapter invocation allocates once, including each existing outer retry;
locator writes/copies share that invocation's ordinal and exact attempt. Query
own legacy+locator before source legacy+locator. Only null/undefined are absent;
malformed present records fail closed. A valid first legacy record pins legacy
behavior for the loop, including existing admitted later miss policy, with
native capture permanently off. A valid native pair pins strict recorded replay;
missing/corrupt pairs never dispatch live. The explicitly accepted optional
private first miss is strict too. This does not change the public legacy miss
policy. Current direct-chat scope supplies no replay source; this decision does
not add a UI replay capability or automatically enable workflow-native replay.

Canonical verified readback precedes locator write/copy. Replay validates finite
schema/version/scope/attempt/ordinal/hash/outcome and rethrows existing recorded
failure classes/codes. Best-effort live record loss does not replace an already
completed answer/error; a later strict native replay refuses missing records.
Fork copies canonical first then locator under its own identity; no alias chains.
Acceptance: root0666 / independent0663, final de1460bc. Tests/runtime still owed.


#### Legacy-pinned mixed-format clarification (root0684, 2026-11-09)

After an old legacy hit selects LEGACY_PINNED, a later legacy miss preserves
legacy lookup/live-on-miss. A native-only locator in a queried origin is still
validated against the finite schema and exact binding, then ignored: no native
canonical read, no opaque history and no switch to native. Query source legacy
or dispatch the permitted legacy miss at the SAME allocated ordinal. Invalid
legacy always refuses; legacy plus ANY present locator in the same origin is
still a format conflict. Malformed/cross-tenant locator never becomes absence.
This clarification does not change default public legacy callbacks or relax a
strict miss after native provenance has been selected. Decision receipt:
`google-native-legacy-pinning-root-clarification-0684/root-decision.json`
SHA256 `914627eb40336d63385ad4f9e1c6f87607236ef7164ba3f43f032f48bac57388`.


**Correction to the immediately preceding 0684 note (root0687, 2026-11-09):**
Ignoring a valid native-only locator before a legacy live miss could write a
legacy record beside that locator, creating a conflict on the next replay.
Therefore the ignored-locator allowance above is superseded: after LEGACY_PINNED,
ANY present native-only locator is incompatible and refuses before canonical
read, provider dispatch or log write. Finite metadata is still validated, and
malformed legacy or paired formats still refuse. Only genuine absence of BOTH
formats across queried origins retains legacy live-on-miss at the same ordinal.
Default public legacy adapter behavior remains unchanged. No aliases are deleted,
rewritten or skipped to conceal the conflict. This source decision is unqualified
until the original/fixed replay controls execute.


**Correction on landing (Codex rescue, openwop-app#6535, 2026-12-06):** the
"legacy live-on-miss" these two notes keep is withdrawn. Main's ADR 1002 refuses
every unrecorded replay provider call, and a legacy-pinned miss is no exception:
genuine absence of BOTH formats is `replay_source_missing`, with no dispatch and
no write, exactly as `viaReplayLane`. A native-first miss stays a strict
`native_record_invalid` refusal. Every LLM record the native lane writes (the
canonical record, and a fork's legacy or canonical copy) carries its ADR 1142
recipe-2 key, the copy carrying the source key verbatim. A source record is
served only on an equal key (D8), so a mismatch is a refused miss. A locator is
lane metadata, not a provider call, and carries no key.
Tests: `google-native-replay.test.ts` (the legacy-pinned miss refusal, and the
"ADR 1142 recipe-2 key on the native lane" cases).
