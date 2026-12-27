# ADR 1011 — tool-turn admission and recovery

Status: Accepted; P1 implemented; RFC 0256 phase 2a (the conformance tool-turn fixture) implemented, ADVERTISED since phase 2d (2026-12-22, while the untrusted-write hold is on). P2 (same-attempt recovery) implemented in phase 2g (2026-12-22), built directly by user decision rather than shadowed first; `toolHooks.turnReplay` ADVERTISED while `OPENWOP_TURN_RECOVERY` is not `off`

## Context

RFC 0256 §B fixes the order a host admits a tool call in, and §D says what a host does with recorded tool results. On this host:

- `runChatToolLoop` never read `finishReason`, so a call the output limit cut off still ran.
- `safeParseArgs` turned malformed JSON into `{}`, so the same cut-off call ran with no arguments whenever its schema allowed that.
- Arguments were validated after the approval, permission and firewall gates, so a person could be asked to approve a call that would then be refused.
- `normalizeFinishReason` mapped Anthropic's `refusal` to `other`, so nothing treated it as a refusal.
- A sweeper re-dispatch runs the node again at the same attempt. Ordinals rewind and the live path never reads the log, so tools that already ran run again. ADR 1002 serves recorded results only on a replay fork.

Four places admit a provider's tool calls:

| Path | Read |
| --- | --- |
| `runChatToolLoop` (agent runner, chat, anonymous actor) | changed here, and its three managed and widget adapters with it (see below) |
| `dispatchMiniMaxWithTools` (chat node's bound workflows) | ran the calls of a round that ended on `length`; changed here |
| `dispatchAnthropicWithTools` (same node) | already stops unless `stop_reason` is `tool_use` |
| `core.openwop.ai` and `core.openwop.agents` packs | one round, no loop; calls are returned, not run |

## Decision

### P1 — admission (RFC 0256 §B)

1. **Completion first.** The loop reads `finishReason` before it uses anything from a round with tool calls.
   - `length`: no call in the round runs, because which call was cut cannot be told. The model gets one host-authored repair, and the next cut ends the turn with `envelope_truncation_unrecoverable`. The same failure applies when no round is left.
   - `content-filter`: no call runs, nothing is retried, the round's text is not kept, and the turn ends with `envelope_refusal`.
   - A refused round with no calls keeps today's answer, but it no longer gets the announcement or continuation follow-up.
2. **`refusal` normalizes to `content-filter`.** `callAI` already fails that class without a retry, so an Anthropic refusal now stops there too.
3. **Malformed arguments are marked.** The OpenAI-compatible and Responses rounds set `argumentsInvalid` on a call whose arguments are not a JSON object, and the loop refuses it as `invalid_args`. Blank and `null` stay a call with no arguments, because providers send those for a tool with none. The mark survives the model-round record, so a replay takes the same branch.
4. **Adapters pass both signals on.** The loop can only read what its adapter returns. `dispatchManagedToolsRound` returned no stop reason, and the managed chat, managed run-node and anonymous widget adapters rebuilt each call as `{id, name, input}`, which dropped the mark. All three now return `toolRoundResult(round)`. The 28 rounds measured in ADR 1010 all paired with a `managed_prompt_cache` line, so without this the rest of P1 would not have reached any measured round. The Responses round (`webSearch`) reports a cut through `status: incomplete`, so it now maps that to a stop reason, and an unknown incomplete reason reads as the output limit.
5. **Arguments before gates.** Validation moves to directly after the name checks, ahead of the compaction marker, approval, permission and firewall gates.
6. **Bound workflows.** `dispatchMiniMaxWithTools` stops on `length` and `content_filter`, as the Anthropic path already does.

RFC 0256's outcomes map to the existing events: `executed` is `ok`, `refused` and `held` are `forbidden`, `invalid` is `error`, `suppressed-repeat` is an `agent.reasoned` note, and `ended-turn` is the ask or `endTurn`. No wire change.

### P2 — same-attempt recovery (RFC 0256 §D)

Not built. P2 ships in shadow first: on a re-entry at the same attempt, log what recovery would serve and which call would be in doubt, and change nothing. The design below is a plan until that log has been read.

- Read the tool-round and tool-result records on a same-attempt re-entry, not only on a replay fork.
- Serve recorded rounds and results. The first unrecorded call of a recorded round is the only call in doubt: re-run it when `replayPolicy` permits, otherwise fail the node with `tool_outcome_unknown`.
- A new attempt reads nothing.
- A failed record write fails the node for a tool whose `replayPolicy` is not read-only. Today it logs a warning.
- A result over the size limit is recorded as a digest with a truncation marker, and reads as a miss. Today nothing is recorded.
- Advertise `toolHooks.turnReplay` only once both §D rows pass on a production tool loop.

> **CORRECTED 2026-12-22 (phase 2g, user decisions):** P2 is BUILT, not shadowed first. The user chose (c) "build it directly, with structured logging of every recovery decision", so the shadow step is replaced by the `turn_recovery_decision` log line (served / re-ran / `tool_outcome_unknown` / live, each with its reason). The other decisions: (a) in doubt, only a `deterministic` or `idempotent` tool re-runs; a write or an unlabelled tool fails the node `tool_outcome_unknown`, non-retryable, and the genuinely read-only builtins are labelled `deterministic`. (b) Recovery serving applies ONLY to a lease reclaim (the orphan lane's `reclaimRecovery`); a HITL, pause or approval resume keeps its behaviour. (d) The crash is simulated in process under the seams profile; openwop ruled (2026-12-22, fixture text in suite 2.51.6) that this satisfies the contract on three conditions: nothing of the cut-off execution's memory carries over, it stops dead, and recovery takes the ordinary reclaim path. How each is met and witnessed is in the P2g paragraph below. `OPENWOP_TURN_RECOVERY=off` is the operator's kill switch; it also withdraws the advert.

### RFC 0256 phase 2a — the conformance tool-turn fixture (2026-12-20)

**DECIDED 2026-12-20 (user, release manager session 76): finish RFC 0256 with openwop-app.** The spec side is published (suite 2.51.0). Phase 2a is the host's first half of G6:

- The suite pin moves to 2.51.0, with `schemas/v2` and `conformance-fixtures` re-vendored from tag `v2.51.0` (adds `conformance-tool-turn`).
- The conformance mock serves the fixture's script kinds (`providers/dispatchMock.ts` `toolTurnProgram`): `tool`, `tool-truncated` (a `length` round with a marked, unparseable call), `tool-invalid`, `tool-unknown`, `refusal` (a `safety` round), `text`, `clarify` (a call to `openwop:ask-user`), `provider-tool` and `final`, one per model round, the last repeating. The mock's tools round can now stop on `length` or `safety` with calls in it; before this it always reported `tool_use`. A `provider-tool` round makes one POST through `guardedEgressFetch`, behind `assertEffectAllowed('network-egress', …)`, the guard ADR 1012 put on a real provider-executed search.
- `conformance.callai.tool-loop` (`bootstrap/conformanceToolTurnFixture.ts`, conformance nodes only) runs `runToolLoop` → `runChatToolLoop` with the agent runner's own wiring: the run-lane firewall, the ADR 1002 replay guard, the ADR 1009 mark before each tool, and `runClarifyingDispatch`. The agent manifest it runs as is synthetic and never registered.
- `runChatToolLoop` gained `onAdmission`, called once per emission with the RFC 0256 outcome at the point the loop decides it. It is observation only, and the P1 event mapping above is unchanged.
- `aiProviders.toolAdmission` and the fixture stay **unadvertised** (`host/toolAdmission.ts`). The trust scenario cannot pass yet; see `conformance.md` § RFC 0256 for each scenario's local result.

**Next (phase 2b), in order:**
1. The run lane holds a write after an untrusted read, and the held write suspends on an approval interrupt on the node, bound to the run's creator, and runs exactly once when that person approves. MEASURED 2026-12-20: with no tenant firewall rules (`defaultCapabilityRules()` is empty), the write is not held at all, and the run completes. Where a call IS held, the turn ends `escalated` (ADR 0150), and no interrupt is minted. ADR 1009 P2's named-person binding is part of the same leg.
2. Then advertise `aiProviders.toolAdmission`, once `v2-tool-admission-order` and `v2-turn-trust-approver` both pass.
3. `toolHooks.turnReplay`: mock tool rounds are not recorded (see `callAIWithTools`), so a replay fork re-dispatches them. Plus P2 below, `tool_outcome_unknown`, and `replayPolicy` on the tool descriptors (RFC 0256 G3).
4. The `crashAfterDispatch` seam (seams profile), for `v2-tool-turn-recovery`.
5. The chat node's bound-workflow loop still skips the trust and permission gates (RFC 0256 G6).
6. `providerExecuted: true` on the provider-executed seam row, for `v2-provider-tool-suppressed`.

> **CORRECTED 2026-12-22 (phase 2f):** step 3's replay half is built, unadvertised. Advertising `toolHooks.turnReplay` would also claim P2 recovery, and with it flipped locally `v2-tool-turn-recovery`'s in-doubt leg fails (`conformance.md` § RFC 0256 phase 2f). The advert moves to P2. `replayPolicy` (G3) is read from the tool where one is declared (the fixture's two tools); every other tool is non-deterministic.

> **CORRECTED 2026-12-22 (phase 2e):** step 6 is built, and it took the first half of step 3 with it. A replay fork of a `provider-tool` turn failed rather than completing, because the fixture's mock rounds were not recorded. Run-scoped mock rounds now take the replay lane. Node-keyed mock programs, the RFC 0041 §B divergence injections, still reach the mock unrecorded.

**Phase 2b, built 2026-12-21 (ADR 1009 P2b).** Step 1 above is built: the hold runs in `runChatToolLoop` after every other gate and before the repeat guard, so a call another gate refuses never reaches a person (`conformance.md` § RFC 0256 has the order). The admission outcome is `held` when a person can decide and `refused` (`untrusted_content_no_approver`) when no person started the run. An approved call is replayed as one host round with a one-shot argument digest; a decline is a refused result. The suite pin moves to **2.51.1** (`schemas/v2` and `conformance-fixtures` re-vendored from `v2.51.1`), which fixes the v2 event names: `v2-tool-clarification` now passes. Step 2 is NOT done: `v2-turn-trust-approver`'s held leg fails against this harness because the suite starts its run with an env key, so the run has no approver and the call is refused (the decided behaviour). `aiProviders.toolAdmission` stays unadvertised. The crash window between an approved call running and the turn's next checkpoint is step 4's class.

**Phase 2c, measured 2026-12-22 (suite 2.51.3).** The pin moves to 2.51.3, which adds `OPENWOP_TEST_BOUND_CREATOR_API_KEY`. The harness mints it, as one person's `owk_` key. Admission-order passes 5/5. Three trust-approver legs pass: the held leg, the other-principal leg and the token leg. The bound-person leg is **blocked**: the creator's key gets `403`, as rule 4 requires, and the bearer-only conformance boot cannot present a signed-in session. So Step 2 (advertise) is still not done. Per-leg results are in `conformance.md` § RFC 0256. The phase 2b harness block never ran (it was behind the cookie guard); phase 2c corrects it.

> **CORRECTED 2026-12-22 (#7269 review):** "cannot present a signed-in session" named the wrong obstacle. An OIDC bearer is a session lane here, and MEASURED with the bound person as an OIDC bearer (creator key in `default`, issued by that subject's canonical user), all four trust-approver legs and all five admission-order legs pass, one leg per run. The leg also needed two fixture fixes, both in #7269 (`c30f04b087`): the approved write used `ctx.http.safeFetch`, which refuses loopback, so it never arrived (it now takes `guardedEgressFetch` after `assertEffectAllowed`), and a resumed node restarted its mock script (it now loads once per run and node). Each fix has a regression case in `test/adr1011-tool-admission-order.test.ts`, sabotage-witnessed. The host cannot run its own issuer beside the suite's (one trusted issuer URL, one port; a suite OIDC scenario went `blocked`), so the token comes from suite 2.51.4 (`OPENWOP_TEST_BOUND_OIDC_SUB`). `guardedEgressFetch` reaches any public `https` address, listed private origins, and, in the certify container (`OPENWOP_WEBHOOK_ALLOW_PRIVATE=true`), any private address.

**Phase 2d, built 2026-12-22 (suite 2.51.4).** Step 2 above is done: `aiProviders.toolAdmission` is advertised. Suite 2.51.4 mints the bound person's ID token on its own harness issuer (`OPENWOP_TEST_BOUND_OIDC_SUB`); the harness runs no issuer and supplies the subject, the canonical user's `default` membership, a host-signed workspace selection in `OPENWOP_TEST_BOUND_APPROVER_HEADERS`, and the creator key issued by that user. MEASURED one leg per run: admission-order 5/5, all four trust-approver legs, the clarification ask leg, and both OIDC scenarios pass; with `OPENWOP_REQUIRE_BEHAVIOR=true` the full lane is green. The advert follows the hold (`toolAdmissionAdvertised()` = `untrustedWriteHoldEnabled()`), because with `OPENWOP_UNTRUSTED_WRITE_HOLD=off` a held write runs. Per-leg results: `conformance.md` § RFC 0256 phase 2d. Steps 3–6 are still open.

**Phase 2g, built 2026-12-22 (suite 2.51.5).** Steps 3 and 4 above are done, and P2 with them. Recovery runs only on a lease reclaim (the orphan lane's `reclaimRecovery`); a re-entered node is served its own recorded rounds and results, and the first call with no usable record re-runs only when its `replayPolicy` is `deterministic` or `idempotent`, otherwise the node fails `tool_outcome_unknown`, non-retryable. The fixture's `crashAfterDispatch` cuts the execution off after the dispatch and before the record (lease marked lost, `LeaseLostError`, lease left expired), and the run is recovered by the ordinary orphan lane. The in-process conformance lane had no orphan lane (`createApp` starts no daemon), so both recovery legs first went `blocked` after a real crash; `conformance/run.ts` now drives `sweepOrphanedRuns` at the daemon's cadence. MEASURED one leg per run with the advert on: turn-replay, both recovery legs (each for real: crash, abandonment, reclaim, `turn_recovery_decision` lines), provider-tool-suppressed, and both clarification legs (2.51.5's bound leg drives our limit of 5) are `executed-pass`. Test B1 in `test/adr1002-managed-and-tools-round-replay.test.ts` is changed deliberately per design D5: a same-attempt re-entry is served only when it is a recovery; a loop revisit stays live. Per-leg results: `conformance.md` § RFC 0256 phase 2g.

> **CORRECTED 2026-12-22 (review of #7362, phase 2g):** "clears a recorded loss only once no former execution is in flight here" counted only `executeRun` calls, and that was not enough. `abandonLostLease` returns without awaiting the in-flight node tasks, so a slow node can outlive its execution, and its only fence is the lost-lease mark. If this process lost a run to B, B then died, and this process's orphan lane reclaimed it, the sweeper cleared the mark and the old node passed its seams again, writing beside the recovering execution. That was a double effect, and a path this PR had opened. Each node task now counts as local execution until it settles. The sweeper's decision is one function, `releaseLostLeaseForReclaim` (`'none'`, `'cleared'` or `'deferred'`), and a deferred reclaim waits for a later sweep. Witness: the case in `test/adr0585-p0-lease-heartbeat-behavioural.test.ts` goes red when a node task stops counting, and when the release stops deferring.

> **Note 2026-12-22 (review of #7362):** on recovery, the same-attempt serving cannot tell a crash re-entry from a loop revisit. If a loop revisits the node at the same attempt with a byte-identical transcript, the recovering execution is served the first visit's recorded rounds and results. The error runs in the safe direction: it can skip an effect the revisit would have repeated, and it never repeats one. Outside recovery a revisit stays live (test B1).

> **CORRECTED 2026-12-23:** "`tool_outcome_unknown`, non-retryable" was not true for a step with a `retry` policy. The node returned `retryable: false`, the executor reads only the error code, and the code was not in its non-retryable set, so attempt 2 ran live and could make the write in doubt again. `tool_result_record_failed` had the same gap. Both are in the set now (ADR 0326 decision 1). Three limits remain. The first two are for any recovered step that failed:
>
> - **The host dies after `node.failed` and before the run is marked failed.** The next reclaim no longer sees the step as cut off, so it runs the step again, live.
> - **A person makes a branch fork right after the failure.** The fork applies the step's `retry` policy, so it runs the step again unless the failure's code is in the non-retryable set.
> - **A parent step retries its child workflow.** `core.subWorkflow` with a `retry` policy reports every failed child as `subworkflow_child_failed`, which is retryable, so a second attempt starts a new child from the top, even when the first child stopped at one of these codes. Returning the child's code instead would change the `error.code` clients read on the parent's `node.failed` and on the run, so it is not done here.

> **CORRECTED 2026-12-23 (the third limit):** closed for a child that has ended. The code clients read is still `subworkflow_child_failed`. Before a parent step starts a second child, the executor reads the first child's own log, and the logs of the runs under it. If a step there stopped at one of the codes above, the parent step is not retried (`executor/childInDoubt.ts`).
>
> - **What links the two.** The dispatcher stamps the child's row with the parent's step and the sequence of that step's `node.started` (`openwop-app.parentStep`, reserved run metadata). It is in no event, no error and no API response. A child from before this change has no stamp, so its parent retries as before.
> - **After a restart.** If the host died after the child ended, the recovered `core.subWorkflow` step reports that child and starts no other. This holds whether or not the step had recorded its own failure, so for this case it also closes the first limit. A branch cut right after the step failed gives the same answer, which closes the second.
> - **A replay** follows its source's attempts, as before.
> - **Still open: the host dies while the child is running.** Parent and child are recovered separately, and the recovered parent starts a new child without waiting for the first one. Closing this means the parent has to take up the child it already started. That is a separate change, and it does not need a `retry` policy to happen.

> **Note 2026-12-22 (suite 2.51.6):** the suite pin moved 2.51.5 → 2.51.6. That release changes text only: the fixture's `crashAfterDispatch` description and `fixtures.md` say when an in-process simulation is allowed, which is openwop's three-condition ruling above. All six RFC 0256 legs re-ran on 2.51.6 and are executed-pass (`conformance.md` § RFC 0256 phase 2g).

> **CORRECTED 2026-12-21:** the paragraph below is fixed upstream in suite 2.51.1, which this host now pins.

**Upstream (openwop), found 2026-12-20:** suite 2.51.0 `lib/tool-turn-witness.ts` reads the v1 names `agent.toolCalled` and `agent.toolReturned` from a major-2 run log, which carries `agent.tool-called` and `agent.tool-returned`. So `v2-tool-clarification` cannot pass against this host, and the "no tool call" halves of two admission-order legs are vacuous. The suite needs to map the names through `PROFILE.eventType`; the host needs no change.

## Alternatives

- **Run the calls in a truncated round that parse.** Rejected. A complete-looking last call may still be missing arguments.
- **Add new error codes.** Rejected. `envelope_truncation_unrecoverable` and `envelope_refusal` are registered v2 codes with the right meaning.
- **Validate after the gates and accept the extra approval card.** Rejected. RFC 0256 §B fixes the order, and a card for a call that cannot run wastes a person's attention.
- **Turn off the loop's repair for truncation.** Rejected. A model that batched too much can fix it with one retry.

## Consequences

- A truncated round spends one more model call on the repair.
- A round that used to run its calls after a `length` stop now ends in a repair or a typed failure. A managed reasoning round is the likely case, though `tools_round_outcome` shows only 28 rounds in 30 days, so its rate is unmeasured.
- Chat turns get P1. RFC 0256 §D leaves chat out of recovery, so P2 applies to run nodes only.
- Of the 28 measured rounds, 16 ended on `tool_calls` and 12 on `stop`. None ended on `length` or `content_filter`.
- Gemini's other safety reasons (`RECITATION`, `PROHIBITED_CONTENT` and similar) still normalize to `other`. Widening that list also changes `callAI` retries, so it is left to a separate change.
- The chat node's bound workflows still validate against a permissive schema. Their child run checks its own inputs.

## Implementation record

| Phase | Commit | Result | Witness |
| --- | --- | --- | --- |
| P1 | 85383b17a, 353fab36d, merged 172b071c9 (#5464) | `host/agentDispatch.ts`, `host/conversationToolLoop.ts`, `providers/dispatchProviderTools.ts`, `providers/dispatchMiniMaxTools.ts`, `providers/managedProvider.ts`, `aiProviders/aiProvidersHost.ts`, `features/chat-widget/publicGateway.ts`, `features/chat-widget/widgetCredential.ts` | `test/adr1011-tool-admission-order.test.ts`, `test/adr1011-managed-chat-signals.test.ts`, `test/managed-tools-round-workflow-adapter.test.ts`, `test/managed-provider.test.ts`, `test/adr1018-d8-widget-credential.test.ts`, each site sabotage-witnessed. The `publicGateway.ts` closure has a source ratchet, not a gateway drive |
| RFC 0256 P2a | this PR | `providers/dispatchMock.ts`, `aiProviders/aiProvidersHost.ts`, `host/agentDispatch.ts` (`onAdmission`), `bootstrap/conformanceToolTurnFixture.ts`, `host/toolAdmission.ts`; suite pin 2.51.0 | `test/adr1011-tool-admission-order.test.ts` (the RFC 0256 block), sabotage-witnessed; scenario results in `conformance.md` § RFC 0256 |
| RFC 0256 P2b (2026-12-21) | this PR | `host/untrustedWriteHold.ts`, `host/agentDispatch.ts` (the hold), `host/agentClarificationTurn.ts`, `host/clarificationCheckpoint.ts`, `routes/interrupts.ts`, `routes/runs.ts`, `conformance/run.ts`; suite pin 2.51.1 | `test/adr1009-approval-trust.test.ts` (P2b block), `test/adr1011-tool-admission-order.test.ts` (held/refused order; provider-tool replay order), sabotage-witnessed |
| RFC 0256 P2c (2026-12-22) | #7269 | suite pin 2.51.3; `conformance/run.ts` (bound creator key, second-principal key); `bootstrap/conformanceToolTurnFixture.ts` (write via `guardedEgressFetch`; script kept on resume), `providers/dispatchMock.ts` (`hasRunMockProgram`); `toolAdmission` stays false | `conformance.md` § RFC 0256 phase 2c table + correction; `test/conformance-fixture-advert-gating.test.ts` (advert off); `test/adr1011-tool-admission-order.test.ts` (fixture write, fixture resume), sabotage-witnessed |
| RFC 0256 P2d (2026-12-22) | this PR | suite pin 2.51.4; `conformance/run.ts` (bound person as an OIDC subject: `OPENWOP_TEST_BOUND_OIDC_SUB`, canonical user, `default` membership, workspace selection, creator key); `host/toolAdmission.ts` (`toolAdmissionAdvertised()` = `untrustedWriteHoldEnabled()`) | `conformance.md` § RFC 0256 phase 2d table; `test/conformance-fixture-advert-gating.test.ts` (advert + fixture on with the hold, off with the kill switch), sabotage-witnessed; `OPENWOP_REQUIRE_BEHAVIOR=true` subset + full lane green |
| RFC 0256 P2e (2026-12-22) | this PR | `host/effectSeamManifest.ts` (`providerExecuted: true` on `provider.native-web-search`; the fixture's call site classified); `aiProviders/aiProvidersHost.ts` (a run-scoped mock round takes the replay lane) | `test/adr1011-tool-admission-order.test.ts` (served on a replay fork; the manifest row), sabotage-witnessed; `conformance.md` § RFC 0256 phase 2e |
| RFC 0256 P2f (2026-12-22) | this PR | `host/replayToolResults.ts` (record failure fails the node unless `deterministic`; oversized results recorded as a digest with a truncation marker; `replayPolicyOf`), `bootstrap/conformanceToolTurnFixture.ts` (the two tools' policies), `host/toolAdmission.ts` + `routes/discovery.ts` (`turnReplayAdvertised()`, false) | `test/adr1002-managed-and-tools-round-replay.test.ts` (record failure; truncation record), sabotage-witnessed; `conformance.md` § RFC 0256 phase 2f |
| RFC 0256 P2g / P2 (2026-12-22) | this PR | `host/runEffectContext.ts` (`recovery` on the effect context; `releaseLostLeaseForReclaim`; in-flight executions and node tasks per run), `executor/executor.ts` (`reclaimRecovery`, `reclaimedOpenStarts`), `host/runDispatchSweeper.ts` (the orphan lane passes `reclaimRecovery`; defers clearing a recorded loss while former work, node tasks included, is in flight here), `aiProviders/aiProvidersHost.ts` (`viaReplayLane` serves own records on recovery), `host/replayToolResults.ts` (served / in doubt / `tool_outcome_unknown`), `host/agentToolProvider.ts` (`replayPolicy`; read-only builtins `deterministic`), `host/agentRunnerNode.ts` (reads it), `providers/dispatchMock.ts` (`advanceRunMockProgram`), `bootstrap/conformanceToolTurnFixture.ts` (`crashAfterDispatch`), `host/toolAdmission.ts` (`OPENWOP_TURN_RECOVERY`; `turnReplayAdvertised()`); suite pin 2.51.5, then 2.51.6 | `test/adr1002-managed-and-tools-round-replay.test.ts` (recovery block; B1 changed per D5), `test/conformance-fixture-advert-gating.test.ts` (turnReplay advert both states), `test/adr0585-p0-lease-heartbeat-behavioural.test.ts` (a node outliving its abandoned execution stays fenced), sabotage-witnessed; `conformance.md` § RFC 0256 phase 2g |
